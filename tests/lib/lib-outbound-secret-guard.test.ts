import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getDefaultConfig, loadConfig } from "../../src/config";
import { validateConfigCandidate } from "../../src/config/diagnostics";
import {
  inspectAndApplyOutboundSecretGuard,
  isSafeLinearSecretPattern,
  MAX_SECRET_SCAN_BYTES,
  MAX_SECRET_SCAN_DEPTH,
} from "../../src/lib/outbound-secret-guard";
import { handleChatCompletions } from "../../src/server/chat-completions";
import { handleClaudeMessages } from "../../src/server/claude-messages";
import { handleResponsesCompact } from "../../src/server/responses/compact";
import { handleManagementAPI } from "../../src/server/management-api";
import { ANTHROPIC_ERROR_CODES, OPENAI_ERROR_CODES } from "../../src/lib/client-error-body";
import { normalizeLogErrorCode } from "../../src/usage/error-detail";
import {
  applyOutboundPayloadHygiene,
  getOutboundHygieneStats,
  resetOutboundHygieneStatsForTests,
} from "../../src/server/outbound-payload-hygiene";
import { saveConfig } from "../../src/config";
import { ManagementRequest } from "../helpers/server/management-auth";
import { removeTreeWithRetry } from "../helpers/remove-tree";

// Construct synthetic token shapes dynamically so source files never contain literal credential strings.
const fakeGhToken = () => ["ghp", "1234567890abcdefghij123456"].join("_");
const fakeOpenAiKey = () => ["sk", "proj", "1234567890abcdefghijklmnop"].join("-");
const fakeAnthropicKey = () => ["sk", "ant", "api03", "abcdefghijklmnopqrstuvwxyz"].join("-");
const fakeAwsKey = () => "AKIA" + "IOSFODNN7EXAMPLE";
const fakeGoogleKey = () => "AIza" + "SyDaGmWKa4JsXZ-HjGw7ISLn_3namBG6623";
const fakeEpxToken = () => ["epx", "data", "0123456789abcdef01"].join("_");
const fakePemKey = () => [
  "-----BEGIN RSA " + "PRIVATE KEY-----",
  "MIIBOgIBAAJBALe",
  "-----END RSA " + "PRIVATE KEY-----",
].join("\n");

describe("outbound-secret-guard", () => {
  test("passes payloads untouched when mode is off", () => {
    const token = fakeGhToken();
    const payload = { input: [{ role: "user", content: token }] };
    const result = inspectAndApplyOutboundSecretGuard(payload, { mode: "off" });
    expect(result.blocked).toBe(false);
    expect(result.matches).toBe(0);
    expect(payload.input[0]!.content).toBe(token);
  });

  test("redacts multiple secret formats in-place when mode is redact", () => {
    const awsKey = fakeAwsKey();
    const payload = {
      input: [
        {
          role: "user",
          content: [
            `openai=${fakeOpenAiKey()}`,
            `anth=${fakeAnthropicKey()}`,
            `gh=${fakeGhToken()}`,
            `aws=${awsKey}`,
            `gcp=${fakeGoogleKey()}`,
            `epx=${fakeEpxToken()}`,
            `pem=${fakePemKey()}`,
          ].join(" "),
        },
      ],
    };

    const result = inspectAndApplyOutboundSecretGuard(payload, { mode: "redact" });
    expect(result.blocked).toBe(false);
    expect(result.matches).toBeGreaterThanOrEqual(7);
    expect(result.redactions).toBeGreaterThanOrEqual(7);
    expect(result.findings).toEqual(
      expect.arrayContaining(["openai_key", "anthropic_key", "github_token", "aws_access_key", "google_api_key", "easyproxy_token", "pem_private_key"]),
    );
    const sanitized = payload.input[0]!.content;
    expect(sanitized).toContain("[REDACTED:openai_key]");
    expect(sanitized).toContain("[REDACTED:anthropic_key]");
    expect(sanitized).toContain("[REDACTED:github_token]");
    expect(sanitized).toContain("[REDACTED:aws_access_key]");
    expect(sanitized).toContain("[REDACTED:google_api_key]");
    expect(sanitized).toContain("[REDACTED:easyproxy_token]");
    expect(sanitized).toContain("[REDACTED:pem_private_key]");
    expect(sanitized).not.toContain(awsKey);
  });

  test("redacts and blocks admin, session, and pair easyproxy tokens", () => {
    const adminToken = ["epx", "admin", "0123456789abcdef01"].join("_");
    const sessionToken = ["epx", "session", "0123456789abcdef01"].join("_");
    const pairToken = ["epx", "pair", "0123456789abcdef01"].join("_");

    for (const token of [adminToken, sessionToken, pairToken]) {
      const blocked = inspectAndApplyOutboundSecretGuard({ input: token }, { mode: "block" });
      expect(blocked.blocked).toBe(true);
      expect(blocked.matches).toBe(1);
      expect(blocked.findings).toContain("easyproxy_token");

      const payload = { input: `auth=${token}` };
      const redacted = inspectAndApplyOutboundSecretGuard(payload, { mode: "redact" });
      expect(redacted.blocked).toBe(false);
      expect(redacted.redactions).toBe(1);
      expect(payload.input).toBe("auth=[REDACTED:easyproxy_token]");
    }
  });

  test("blocks request without mutating payload when mode is block", () => {
    const secret = fakeOpenAiKey();
    const payload = { input: secret };
    const result = inspectAndApplyOutboundSecretGuard(payload, { mode: "block" });
    expect(result.blocked).toBe(true);
    expect(result.matches).toBe(1);
    expect(result.redactions).toBe(0);
    expect(payload.input).toBe(secret);
  });

  test("fails closed in block mode when byte or depth traversal limits are exceeded and handles cycles", () => {
    let deep: Record<string, unknown> = { text: "safe" };
    for (let i = 0; i <= MAX_SECRET_SCAN_DEPTH + 2; i += 1) {
      deep = { child: deep };
    }
    const deepBlock = inspectAndApplyOutboundSecretGuard(deep, { mode: "block" });
    expect(deepBlock.blocked).toBe(true);
    expect(deepBlock.limitExceeded).toBe(true);
    expect(deepBlock.findings).toContain("scan_budget_exceeded");

    const huge = { chunk1: "A".repeat(MAX_SECRET_SCAN_BYTES / 2 + 1024), chunk2: "B".repeat(MAX_SECRET_SCAN_BYTES / 2 + 1024) };
    const byteBlock = inspectAndApplyOutboundSecretGuard(huge, { mode: "block" });
    expect(byteBlock.blocked).toBe(true);
    expect(byteBlock.limitExceeded).toBe(true);

    const cyclic: Record<string, unknown> = { text: `token ${fakeEpxToken()}` };
    cyclic.self = cyclic;
    const cyclicRedact = inspectAndApplyOutboundSecretGuard(cyclic, { mode: "redact" });
    expect(cyclicRedact.blocked).toBe(false);
    expect(cyclic.text).toBe("token [REDACTED:easyproxy_token]");
  });

  test("degrades malformed persisted outboundSecretGuard fail-closed to block and rejects invalid writes", () => {
    const prevHome = process.env.EASYPROXY_HOME;
    const home = mkdtempSync(join(tmpdir(), "epx-secret-guard-cfg-"));
    try {
      process.env.EASYPROXY_HOME = home;
      writeFileSync(join(home, "config.json"), JSON.stringify({
        ...getDefaultConfig(),
        providers: {
          custom: { adapter: "openai-chat", baseUrl: "https://example.invalid/v1", apiKey: "k-valid", models: ["m"] },
        },
        outboundSecretGuard: { mode: "blokc" },
      }), "utf8");
      const loaded = loadConfig();
      expect(loaded.outboundSecretGuard).toEqual({ mode: "block" });
      expect(loaded.providers.custom?.baseUrl).toBe("https://example.invalid/v1");
    } finally {
      if (prevHome === undefined) delete process.env.EASYPROXY_HOME;
      else process.env.EASYPROXY_HOME = prevHome;
      removeTreeWithRetry(home);
    }

    const badGuard = validateConfigCandidate({ ...getDefaultConfig(), outboundSecretGuard: { mode: "blokc" } });
    expect(badGuard.ok).toBe(false);
    const badCompress = validateConfigCandidate({ ...getDefaultConfig(), toolOutputCompression: { minChars: 10 } });
    expect(badCompress.ok).toBe(false);
    const badBudget = validateConfigCandidate({
      ...getDefaultConfig(),
      apiKeys: [{ id: "k1", name: "k1", key: "epx_data_valid_key_123456", createdAt: new Date().toISOString(), rpmLimit: 0 }],
    });
    expect(badBudget.ok).toBe(false);
    const badTokenZero = validateConfigCandidate({
      ...getDefaultConfig(),
      apiKeys: [{ id: "k1", name: "k1", key: "epx_data_valid_key_123456", createdAt: new Date().toISOString(), dailyTokenLimit: 0 }],
    });
    expect(badTokenZero.ok).toBe(false);
    const badTokenOver = validateConfigCandidate({
      ...getDefaultConfig(),
      apiKeys: [{ id: "k1", name: "k1", key: "epx_data_valid_key_123456", createdAt: new Date().toISOString(), dailyTokenLimit: 10_000_000_001 }],
    });
    expect(badTokenOver.ok).toBe(false);
  });

  test("blocks secrets before upstream dispatch on native chat, messages, and compact lanes", async () => {
    const origFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      return new Response("unexpected", { status: 500 });
    }) as unknown as typeof fetch;

    try {
      const secret = fakeOpenAiKey();
      const baseConfig = {
        ...getDefaultConfig(),
        outboundSecretGuard: { mode: "block" as const },
        providers: {
          openai: { adapter: "openai-responses" as const, baseUrl: "https://api.openai.com/v1", apiKey: "k-oai", models: ["gpt-5.3-codex"] },
          "openai-chat": { adapter: "openai-chat" as const, baseUrl: "https://chat.example.invalid/v1", apiKey: "k-chat", models: ["gpt-4o"] },
          anthropic: { adapter: "anthropic" as const, baseUrl: "https://api.anthropic.com", apiKey: "k-ant", models: ["claude-sonnet-4-5"] },
        },
      };

      const chatRes = await handleChatCompletions(
        new Request("http://127.0.0.1/v1/chat/completions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "openai-chat/gpt-4o", messages: [{ role: "user", content: `leak ${secret}` }] }),
        }),
        baseConfig,
        { model: "gpt-4o", provider: "openai-chat" },
      );
      expect(chatRes.status).toBe(400);
      const chatText = await chatRes.text();
      expect(chatText).not.toContain(secret);
      expect(JSON.parse(chatText)).toMatchObject({
        error: { type: "invalid_request_error", code: "outbound_secret_guard" },
      });

      const msgRes = await handleClaudeMessages(
        new Request("http://127.0.0.1/v1/messages", {
          method: "POST",
          headers: { "content-type": "application/json", "x-api-key": "k-ant" },
          body: JSON.stringify({ model: "anthropic/claude-sonnet-4-5", max_tokens: 16, messages: [{ role: "user", content: `leak ${secret}` }] }),
        }),
        baseConfig,
        { model: "claude-sonnet-4-5", provider: "anthropic" },
      );
      expect(msgRes.status).toBe(400);
      const msgText = await msgRes.text();
      expect(msgText).not.toContain(secret);
      expect(JSON.parse(msgText)).toMatchObject({
        type: "error",
        error: { type: "invalid_request_error", code: "outbound_secret_guard" },
      });

      const compactRes = await handleResponsesCompact(
        new Request("http://127.0.0.1/v1/responses/compact", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "gpt-5.3-codex", input: [{ role: "user", content: `leak ${secret}` }] }),
        }),
        baseConfig,
        { model: "gpt-5.3-codex", provider: "openai" },
      );
      expect(compactRes.status).toBe(400);
      const compactText = await compactRes.text();
      expect(compactText).not.toContain(secret);
      expect(JSON.parse(compactText)).toMatchObject({
        error: { type: "invalid_request_error" },
      });
      expect(OPENAI_ERROR_CODES.has("outbound_secret_guard")).toBe(true);
      expect(ANTHROPIC_ERROR_CODES.has("outbound_secret_guard")).toBe(true);
      expect(normalizeLogErrorCode("outbound_secret_guard", 400)).toBe("outbound_secret_guard");
      expect(fetchCalls).toBe(0);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("16K-bit pair bitmap skips benign payloads and rejects O(1) oversized strings fail-closed", () => {
    const clean = { input: [{ role: "user", content: "ordinary prompt ".repeat(4000) }] };
    const cleanRes = inspectAndApplyOutboundSecretGuard(clean, { mode: "block" });
    expect(cleanRes.blocked).toBe(false);
    expect(cleanRes.matches).toBe(0);

    // Every rule prefix + multi-byte non-ASCII neighbors still match through the bitmap prefilter.
    const slackToken = ["xoxb", "1234567890", "abcdefghij"].join("-");
    const unicodePayload = { text: `한글과 함께 ${slackToken} 포함` };
    expect(inspectAndApplyOutboundSecretGuard(unicodePayload, { mode: "block" }).blocked).toBe(true);

    // O(1) length reject before byte measurement when string.length exceeds MAX_SECRET_SCAN_BYTES.
    const huge = { giant: "a".repeat(MAX_SECRET_SCAN_BYTES + 1) };
    const overRes = inspectAndApplyOutboundSecretGuard(huge, { mode: "block" });
    expect(overRes.blocked).toBe(true);
    expect(overRes.limitExceeded).toBe(true);
  });

  test("GET and PUT /api/gateway-guardrails persist validated policy and report live hygiene counters", async () => {
    resetOutboundHygieneStatsForTests();
    const prevHome = process.env.EASYPROXY_HOME;
    const home = mkdtempSync(join(tmpdir(), "epx-guardrails-route-"));
    process.env.EASYPROXY_HOME = home;
    try {
      const cfg = getDefaultConfig();
      saveConfig(cfg);

      applyOutboundPayloadHygiene(
        {
          input: [
            { role: "user", content: `leak ${fakeGhToken()}` },
          ],
        },
        { outboundSecretGuard: { mode: "redact" }, toolOutputCompression: { enabled: true, minChars: 1024 } },
      );
      applyOutboundPayloadHygiene(
        {
          input: [
            { type: "function_call_output", output: "log line\n".repeat(400) },
          ],
        },
        { outboundSecretGuard: { mode: "redact" }, toolOutputCompression: { enabled: true, minChars: 512, headChars: 120, tailChars: 120 } },
      );

      // Mode "off" does not increment scannedRequests.
      applyOutboundPayloadHygiene(
        { input: [{ role: "user", content: "ordinary" }] },
        { outboundSecretGuard: { mode: "off" } },
      );

      const getRes = await handleManagementAPI(
        new ManagementRequest("http://127.0.0.1/api/gateway-guardrails"),
        new URL("http://127.0.0.1/api/gateway-guardrails"),
        cfg,
      );
      expect(getRes?.status).toBe(200);
      const getBody = await getRes!.json() as {
        outboundSecretGuard: { mode: string };
        toolOutputCompression: { enabled: boolean; minChars: number; stripAnsi: boolean };
        stats: ReturnType<typeof getOutboundHygieneStats>;
      };
      expect(getBody.toolOutputCompression.stripAnsi).toBe(true);
      expect(getBody.stats.scannedRequests).toBe(2);
      expect(getBody.stats.secretDetections).toBe(1);
      expect(getBody.stats.compressedToolOutputs).toBe(1);
      expect(getBody.stats.savedChars).toBeGreaterThan(0);

      const badPut = await handleManagementAPI(
        new ManagementRequest("http://127.0.0.1/api/gateway-guardrails", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ unknownField: true }),
        }),
        new URL("http://127.0.0.1/api/gateway-guardrails"),
        cfg,
      );
      expect(badPut?.status).toBe(400);

      const putRes = await handleManagementAPI(
        new ManagementRequest("http://127.0.0.1/api/gateway-guardrails", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            outboundSecretGuard: { mode: "block" },
            toolOutputCompression: { enabled: true, minChars: 2048, headChars: 512, tailChars: 512, stripAnsi: true },
          }),
        }),
        new URL("http://127.0.0.1/api/gateway-guardrails"),
        cfg,
      );
      expect(putRes?.status).toBe(200);
      expect(cfg.outboundSecretGuard?.mode).toBe("block");
      expect(cfg.toolOutputCompression?.stripAnsi).toBe(true);

      const clearRes = await handleManagementAPI(
        new ManagementRequest("http://127.0.0.1/api/gateway-guardrails", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ outboundSecretGuard: null, toolOutputCompression: null }),
        }),
        new URL("http://127.0.0.1/api/gateway-guardrails"),
        cfg,
      );
      expect(clearRes?.status).toBe(200);
      expect("outboundSecretGuard" in cfg).toBe(false);
      expect("toolOutputCompression" in cfg).toBe(false);
    } finally {
      resetOutboundHygieneStatsForTests();
      if (prevHome === undefined) delete process.env.EASYPROXY_HOME;
      else process.env.EASYPROXY_HOME = prevHome;
      removeTreeWithRetry(home);
    }
  });

  test("redacts every rule family including Slack and GitHub fine-grained tokens while leaving benign 64KB prose untouched", () => {
    const slackToken = ["xoxb", "123456789012", "abcdefghijklmnop"].join("-");
    const fineGhToken = ["github", "pat", "11AAAAAA0123456789abcdef"].join("_");
    const benign = "routine configuration documentation without secret tokens or key headers\n".repeat(950);
    const benignPayload = { input: benign };
    const benignResult = inspectAndApplyOutboundSecretGuard(benignPayload, { mode: "redact" });
    expect(benignResult.blocked).toBe(false);
    expect(benignResult.matches).toBe(0);
    expect(benignResult.redactions).toBe(0);
    expect(benignPayload.input).toBe(benign);

    const payload = {
      input: [
        benign.slice(0, 2048),
        `oa=${fakeOpenAiKey()}`,
        `an=${fakeAnthropicKey()}`,
        `gh=${fineGhToken}`,
        `aw=${fakeAwsKey()}`,
        `go=${fakeGoogleKey()}`,
        `ep=${fakeEpxToken()}`,
        `sl=${slackToken}`,
        `pm=${fakePemKey()}`,
      ].join(" "),
    };
    const result = inspectAndApplyOutboundSecretGuard(payload, { mode: "redact" });
    expect(result.blocked).toBe(false);
    expect(result.matches).toBeGreaterThanOrEqual(8);
    expect(result.redactions).toBeGreaterThanOrEqual(8);
    expect(result.findings).toEqual(
      expect.arrayContaining([
        "openai_key",
        "anthropic_key",
        "github_token",
        "aws_access_key",
        "google_api_key",
        "easyproxy_token",
        "slack_token",
        "pem_private_key",
      ]),
    );
    expect(payload.input).toContain("[REDACTED:slack_token]");
    expect(payload.input).toContain("[REDACTED:github_token]");
    expect(payload.input).not.toContain(slackToken);
    expect(payload.input).not.toContain(fineGhToken);
  });

  test("POST /api/gateway-guardrails/dry-run evaluates redaction, blocking, and compression without mutating config or hygieneStats", async () => {
    const prevHome = process.env.EASYPROXY_HOME;
    const home = mkdtempSync(join(tmpdir(), "epx-guardrails-dryrun-"));
    process.env.EASYPROXY_HOME = home;
    resetOutboundHygieneStatsForTests();
    try {
      const cfg = {
        ...getDefaultConfig(),
        outboundSecretGuard: { mode: "off" as const },
        toolOutputCompression: { enabled: false, minChars: 12_000, headChars: 4_000, tailChars: 4_000, stripAnsi: true },
      };
      saveConfig(cfg);
      const beforeStats = { ...getOutboundHygieneStats() };

      const redactSample = `token=${fakeOpenAiKey()} slack=${["xoxb", "123456789012", "abcdefghijklmnop"].join("-")}`;
      const redactRes = await handleManagementAPI(
        new ManagementRequest("http://127.0.0.1/api/gateway-guardrails/dry-run", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: redactSample, outboundSecretGuard: { mode: "redact" } }),
        }),
        new URL("http://127.0.0.1/api/gateway-guardrails/dry-run"),
        cfg,
      );
      expect(redactRes?.status).toBe(200);
      expect(redactRes?.headers.get("cache-control")).toBe("no-store");
      const redactBody = await redactRes!.json() as Record<string, unknown>;
      expect(redactBody).toMatchObject({
        blocked: false,
        limitExceeded: false,
        matches: 2,
        redactions: 2,
        compressedItems: 0,
        originalChars: redactSample.length,
        savedChars: 0,
      });
      expect(redactBody.findings).toEqual(expect.arrayContaining(["openai_key", "slack_token"]));
      expect(String(redactBody.previewText)).toContain("[REDACTED:openai_key]");
      expect(String(redactBody.previewText)).not.toContain(fakeOpenAiKey());
      expect(redactBody.outputChars).toBe(String(redactBody.previewText).length);

      const blockRes = await handleManagementAPI(
        new ManagementRequest("http://127.0.0.1/api/gateway-guardrails/dry-run", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            text: `secret=${fakeAwsKey()}`,
            outboundSecretGuard: { mode: "block" },
            toolOutputCompression: { enabled: true, minChars: 512, headChars: 64, tailChars: 64 },
          }),
        }),
        new URL("http://127.0.0.1/api/gateway-guardrails/dry-run"),
        cfg,
      );
      expect(blockRes?.status).toBe(200);
      const blockBody = await blockRes!.json() as Record<string, unknown>;
      expect(blockBody).toEqual({
        blocked: true,
        limitExceeded: false,
        matches: 1,
        redactions: 0,
        findings: ["aws_access_key"],
        compressedItems: 0,
        originalChars: `secret=${fakeAwsKey()}`.length,
        outputChars: 0,
        savedChars: 0,
        previewText: "",
      });
      expect(JSON.stringify(blockBody)).not.toContain(fakeAwsKey());

      const ansiLines = Array.from({ length: 120 }, (_, i) => `\x1b[31mline-${i} ${"x".repeat(20)}\x1b[0m`).join("\n");
      const compRes = await handleManagementAPI(
        new ManagementRequest("http://127.0.0.1/api/gateway-guardrails/dry-run", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            text: ansiLines,
            outboundSecretGuard: { mode: "off" },
            toolOutputCompression: { enabled: true, minChars: 512, headChars: 80, tailChars: 80, stripAnsi: true },
          }),
        }),
        new URL("http://127.0.0.1/api/gateway-guardrails/dry-run"),
        cfg,
      );
      expect(compRes?.status).toBe(200);
      const compBody = await compRes!.json() as Record<string, unknown>;
      expect(compBody.blocked).toBe(false);
      expect(compBody.compressedItems).toBe(1);
      expect(compBody.originalChars).toBe(ansiLines.length);
      expect(Number(compBody.savedChars)).toBeGreaterThan(0);
      expect(Number(compBody.outputChars)).toBeLessThan(ansiLines.length);
      expect(String(compBody.previewText)).not.toContain("\x1b[");

      // Fail-closed 400 and 413 checks
      for (const badBody of [
        null,
        { text: 123 },
        { text: "ok", extra: true },
        { text: "ok", outboundSecretGuard: null },
        { text: "ok", outboundSecretGuard: { mode: "invalid" } },
        { text: "ok", toolOutputCompression: null },
        { text: "ok", toolOutputCompression: { minChars: 10 } },
      ]) {
        const badRes = await handleManagementAPI(
          new ManagementRequest("http://127.0.0.1/api/gateway-guardrails/dry-run", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(badBody),
          }),
          new URL("http://127.0.0.1/api/gateway-guardrails/dry-run"),
          cfg,
        );
        expect(badRes?.status).toBe(400);
      }

      const tooLargeRes = await handleManagementAPI(
        new ManagementRequest("http://127.0.0.1/api/gateway-guardrails/dry-run", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: "a".repeat(65_537) }),
        }),
        new URL("http://127.0.0.1/api/gateway-guardrails/dry-run"),
        cfg,
      );
      expect(tooLargeRes?.status).toBe(413);

      // Dry-run leaves live config and hygieneStats completely untouched.
      expect(cfg.outboundSecretGuard).toEqual({ mode: "off" });
      expect(cfg.toolOutputCompression?.enabled).toBe(false);
      expect(getOutboundHygieneStats()).toEqual(beforeStats);
    } finally {
      resetOutboundHygieneStatsForTests();
      if (prevHome === undefined) delete process.env.EASYPROXY_HOME;
      else process.env.EASYPROXY_HOME = prevHome;
      removeTreeWithRetry(home);
    }
  });

  test("redacts writable sibling properties and elements after partial CoW cloning without leaking or mutating cloned originals", () => {
    const k1 = fakeOpenAiKey();
    const k2 = fakeGhToken();

    const sharedObj: Record<string, unknown> = {};
    Object.defineProperty(sharedObj, "secret1", {
      value: k1,
      writable: false,
      enumerable: true,
      configurable: true,
    });
    sharedObj.secret2 = k2;
    const objResult = inspectAndApplyOutboundSecretGuard({ x: sharedObj }, { mode: "redact" });
    expect(objResult.redactions).toBe(2);
    const outObj = (objResult.body as { x: { secret1: string; secret2: string } }).x;
    expect(outObj.secret1).toBe("[REDACTED:openai_key]");
    expect(outObj.secret2).toBe("[REDACTED:github_token]");
    expect(sharedObj.secret1).toBe(k1);
    expect(sharedObj.secret2).toBe(k2);

    const sharedArr: unknown[] = [];
    Object.defineProperty(sharedArr, 0, {
      value: k1,
      writable: false,
      enumerable: true,
      configurable: true,
    });
    sharedArr[1] = k2;
    const arrResult = inspectAndApplyOutboundSecretGuard({ list: sharedArr }, { mode: "redact" });
    expect(arrResult.redactions).toBe(2);
    const outArr = (arrResult.body as { list: string[] }).list;
    expect(outArr[0]).toBe("[REDACTED:openai_key]");
    expect(outArr[1]).toBe("[REDACTED:github_token]");
    expect(sharedArr[0]).toBe(k1);
    expect(sharedArr[1]).toBe(k2);

    // Reverse order (writable before non-writable) also redacts both properties in result.body.
    const reverseObj: Record<string, unknown> = { first: k2 };
    Object.defineProperty(reverseObj, "second", {
      value: k1,
      writable: false,
      enumerable: true,
      configurable: true,
    });
    const reverseResult = inspectAndApplyOutboundSecretGuard({ x: reverseObj }, { mode: "redact" });
    expect(reverseResult.redactions).toBe(2);
    const reverseOut = (reverseResult.body as { x: { first: string; second: string } }).x;
    expect(reverseOut.first).toBe("[REDACTED:github_token]");
    expect(reverseOut.second).toBe("[REDACTED:openai_key]");
    expect(reverseObj.second).toBe(k1);

    // Root-level extensible object & array with non-writable first secret + writable second secret + self cycle.
    const rootObj: Record<string, unknown> = {};
    Object.defineProperty(rootObj, "secret1", {
      get: () => k1,
      enumerable: true,
      configurable: true,
    });
    rootObj.secret2 = k2;
    rootObj.self = rootObj;
    const rootObjResult = inspectAndApplyOutboundSecretGuard(rootObj, { mode: "redact" });
    expect(rootObjResult.redactions).toBe(2);
    const clonedRootObj = rootObjResult.body as { secret1: string; secret2: string; self: unknown };
    expect(clonedRootObj).not.toBe(rootObj);
    expect(clonedRootObj.secret1).toBe("[REDACTED:openai_key]");
    expect(clonedRootObj.secret2).toBe("[REDACTED:github_token]");
    expect(clonedRootObj.self).toBe(clonedRootObj);
    expect(rootObj.secret1).toBe(k1);
    expect(rootObj.secret2).toBe(k2);
    expect(rootObj.self).toBe(rootObj);

    const rootArr: unknown[] = [];
    Object.defineProperty(rootArr, 0, {
      value: k1,
      writable: false,
      enumerable: true,
      configurable: true,
    });
    rootArr[1] = k2;
    const rootArrResult = inspectAndApplyOutboundSecretGuard(rootArr, { mode: "redact" });
    expect(rootArrResult.redactions).toBe(2);
    const clonedRootArr = rootArrResult.body as string[];
    expect(clonedRootArr).not.toBe(rootArr);
    expect(clonedRootArr[0]).toBe("[REDACTED:openai_key]");
    expect(clonedRootArr[1]).toBe("[REDACTED:github_token]");
    expect(rootArr[0]).toBe(k1);
    expect(rootArr[1]).toBe(k2);
  });

  test("redacts and blocks Claude OAuth, Anthropic Admin, and OpenAI service-account keys", () => {
    const claudeOat = ["sk", "ant", "oat01", "abcdefghijklmnopqrstuvwxyz0123456789"].join("-");
    const claudeOrt = ["sk", "ant", "ort01", "abcdefghijklmnopqrstuvwxyz0123456789"].join("-");
    const anthropicAdmin = ["sk", "ant", "admin01", "abcdefghijklmnopqrstuvwxyz0123456789"].join("-");
    const openaiSvcAcct = ["sk", "svcacct", "abcdefghijklmnopqrstuvwxyz0123456789"].join("-");

    for (const [token, expectedKind] of [
      [claudeOat, "anthropic_key"],
      [claudeOrt, "anthropic_key"],
      [anthropicAdmin, "anthropic_key"],
      [openaiSvcAcct, "openai_key"],
    ] as const) {
      const blocked = inspectAndApplyOutboundSecretGuard({ input: `key=${token}` }, { mode: "block" });
      expect(blocked.blocked).toBe(true);
      expect(blocked.findings).toContain(expectedKind);

      const payload = { input: `key=${token}` };
      const redacted = inspectAndApplyOutboundSecretGuard(payload, { mode: "redact" });
      expect(redacted.blocked).toBe(false);
      expect(redacted.redactions).toBe(1);
      expect(payload.input).toBe(`key=[REDACTED:${expectedKind}]`);
    }
  });

  test("exempts verified >8 MiB binary Base64 media from MAX_SECRET_SCAN_BYTES while still scanning text/secrets and blocking spoofed media", () => {
    const bigB64 = "AAAA".repeat(Math.ceil((MAX_SECRET_SCAN_BYTES + 4096) / 4));
    const secret = fakeOpenAiKey();

    // 1. Oversized data:image URL before user text secret: does NOT trip scan_budget_exceeded and still redacts/blocks real text secret.
    const dataUrlPayload = {
      input: [
        { type: "input_image", image_url: `data:image/png;base64,${bigB64}` },
        { type: "input_text", text: `leak ${secret}` },
      ],
    };
    const redactDataUrl = inspectAndApplyOutboundSecretGuard(structuredClone(dataUrlPayload), { mode: "redact" });
    expect(redactDataUrl.blocked).toBe(false);
    expect(redactDataUrl.limitExceeded).toBe(false);
    expect(redactDataUrl.redactions).toBe(1);
    expect(((redactDataUrl.body as typeof dataUrlPayload).input[1] as { text: string }).text).toBe("leak [REDACTED:openai_key]");

    const blockDataUrl = inspectAndApplyOutboundSecretGuard(dataUrlPayload, { mode: "block" });
    expect(blockDataUrl.blocked).toBe(true);
    expect(blockDataUrl.limitExceeded).toBe(false);
    expect(blockDataUrl.findings).toEqual(["openai_key"]);

    // 2. Clean Anthropic source.base64, Gemini inlineData, Responses file_data, input_audio.data >8 MiB pass without scan_budget_exceeded.
    const multimodalSafe = {
      messages: [
        { role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/jpeg", data: bigB64 } }] },
      ],
      contents: [
        { role: "user", parts: [{ inlineData: { mimeType: "image/webp", data: bigB64 } }] },
      ],
      input: [
        { role: "user", content: [{ type: "input_file", filename: "spec.pdf", file_data: bigB64 }] },
        { role: "user", content: [{ type: "input_audio", input_audio: { format: "wav", data: bigB64 } }] },
      ],
    };
    const safeBlockRes = inspectAndApplyOutboundSecretGuard(multimodalSafe, { mode: "block" });
    expect(safeBlockRes.blocked).toBe(false);
    expect(safeBlockRes.limitExceeded).toBe(false);

    // 3. Adversarial bypass checks: data:text/plain;base64, media_type text/plain, or raw secrets hidden inside media fields fail closed / get caught.
    const textDataUrl = inspectAndApplyOutboundSecretGuard(
      { input: [{ type: "input_file", file_data: `data:text/plain;base64,${bigB64}` }] },
      { mode: "block" },
    );
    expect(textDataUrl.blocked).toBe(true);
    expect(textDataUrl.limitExceeded).toBe(true);
    expect(textDataUrl.findings).toContain("scan_budget_exceeded");

    const textSource = inspectAndApplyOutboundSecretGuard(
      { messages: [{ role: "user", content: [{ type: "document", source: { type: "base64", media_type: "text/plain", data: bigB64 } }] }] },
      { mode: "block" },
    );
    expect(textSource.blocked).toBe(true);
    expect(textSource.limitExceeded).toBe(true);

    const secretInsideSpoofedImage = inspectAndApplyOutboundSecretGuard(
      { contents: [{ role: "user", parts: [{ inlineData: { mimeType: "image/png", data: `${bigB64.slice(0, 512)}-${secret}` } }] }] },
      { mode: "redact" },
    );
    expect(secretInsideSpoofedImage.redactions).toBe(1);
    expect(JSON.stringify(secretInsideSpoofedImage.body)).toContain("[REDACTED:openai_key]");

    // 4. Secret or oversized padding smuggled inside binary data: URL header parameters is caught/blocked.
    const anthSecret = fakeAnthropicKey();
    const headerSecretBlock = inspectAndApplyOutboundSecretGuard(
      { input: [{ type: "input_image", image_url: `data:image/png;name=${anthSecret};base64,${"A".repeat(256)}` }] },
      { mode: "block" },
    );
    expect(headerSecretBlock.blocked).toBe(true);
    expect(headerSecretBlock.findings).toContain("anthropic_key");

    const headerSecretRedact = inspectAndApplyOutboundSecretGuard(
      { input: [{ type: "input_image", image_url: `data:image/png;name=${anthSecret};base64,${"A".repeat(256)}` }] },
      { mode: "redact" },
    );
    expect(headerSecretRedact.blocked).toBe(false);
    expect(headerSecretRedact.redactions).toBe(1);
    expect(JSON.stringify(headerSecretRedact.body)).toContain("[REDACTED:anthropic_key]");
    expect(JSON.stringify(headerSecretRedact.body)).not.toContain(anthSecret);

    const headerPaddingBlock = inspectAndApplyOutboundSecretGuard(
      { input: [{ type: "input_image", image_url: `data:image/png;pad=${"x".repeat(MAX_SECRET_SCAN_BYTES + 1024)};base64,${"A".repeat(256)}` }] },
      { mode: "block" },
    );
    expect(headerPaddingBlock.blocked).toBe(true);
    expect(headerPaddingBlock.limitExceeded).toBe(true);
    expect(headerPaddingBlock.findings).toContain("scan_budget_exceeded");

    const spoofedMimeBlock = inspectAndApplyOutboundSecretGuard(
      { input: [{ type: "input_image", image_url: `data:image-notbinary/plain;base64,${bigB64}` }] },
      { mode: "block" },
    );
    expect(spoofedMimeBlock.blocked).toBe(true);
    expect(spoofedMimeBlock.limitExceeded).toBe(true);
  });

  test("catches pure-alphanumeric AWS and Google keys hidden in verified binary Base64 media while still exempting >8 MiB clean media from scan byte budget", () => {
    const awsKey = fakeAwsKey();
    const googleAlnumKey = "AIza" + "SyDaGmWKa4JsXZ0HjGw7ISLn13namBG6623";
    const openAiKey = fakeOpenAiKey();
    const pad = "A".repeat(256);

    // 1. data:image/png;base64,... with AWS AKIA... & Google AIza... (pure alnum, no '-'/'_') in object & array containers
    const mediaWithAws = `data:image/png;base64,${pad}+${awsKey}+${pad}`;
    const mediaWithGoogle = `data:image/png;base64,${pad}/${googleAlnumKey}/${pad}`;

    for (const [label, payload, expectedFinding] of [
      ["object image_url AWS", { input: [{ type: "input_image", image_url: mediaWithAws }] }, "aws_access_key"],
      ["array data URL Google", { urls: [mediaWithGoogle] }, "google_api_key"],
      ["file_data AWS", { input: [{ type: "input_file", filename: "scan.png", mime_type: "image/png", file_data: `${pad}+${awsKey}+${pad}` }] }, "aws_access_key"],
      ["file_data Google", { input: [{ type: "input_file", filename: "scan.pdf", mime_type: "application/pdf", file_data: `${pad}/${googleAlnumKey}/${pad}` }] }, "google_api_key"],
    ] as const) {
      const blockedRes = inspectAndApplyOutboundSecretGuard(payload, { mode: "block" });
      expect(blockedRes.blocked, label).toBe(true);
      expect(blockedRes.limitExceeded, label).toBe(false);
      expect(blockedRes.findings, label).toContain(expectedFinding);

      const cloneInput = structuredClone(payload);
      const redactedRes = inspectAndApplyOutboundSecretGuard(cloneInput, { mode: "redact" });
      expect(redactedRes.blocked, label).toBe(false);
      expect(redactedRes.redactions, label).toBe(1);
      expect(redactedRes.findings, label).toContain(expectedFinding);
      const serialized = JSON.stringify(redactedRes.body);
      expect(serialized, label).toContain(`[REDACTED:${expectedFinding}]`);
      expect(serialized, label).not.toContain(expectedFinding === "aws_access_key" ? awsKey : googleAlnumKey);
    }

    // 2. Clean >8 MiB binary Base64 image does NOT exhaust MAX_SECRET_SCAN_BYTES, so sibling text secrets are still redacted/blocked
    const overBudgetCleanImage = `data:image/png;base64,${"B".repeat(MAX_SECRET_SCAN_BYTES + 65_536)}`;
    const mixedRedact = inspectAndApplyOutboundSecretGuard(
      {
        input: [
          { type: "input_image", image_url: overBudgetCleanImage },
          { type: "input_text", text: `token=${openAiKey}` },
        ],
      },
      { mode: "redact" },
    );
    expect(mixedRedact.limitExceeded).toBe(false);
    expect(mixedRedact.redactions).toBe(1);
    expect(mixedRedact.findings).toEqual(["openai_key"]);
    const mixedRedactJson = JSON.stringify(mixedRedact.body);
    expect(mixedRedactJson).not.toContain(openAiKey);
    expect(mixedRedactJson).toContain("[REDACTED:openai_key]");

    const mixedBlock = inspectAndApplyOutboundSecretGuard(
      {
        input: [
          { type: "input_image", image_url: overBudgetCleanImage },
          { type: "input_text", text: `token=${openAiKey}` },
        ],
      },
      { mode: "block" },
    );
    expect(mixedBlock.blocked).toBe(true);
    expect(mixedBlock.limitExceeded).toBe(false);
    expect(mixedBlock.findings).toEqual(["openai_key"]);

    // 3. >8 MiB verified binary Base64 image containing an embedded AWS key is still blocked and redacted without limitExceeded
    const overBudgetTaintedImage = `data:image/png;base64,${"B".repeat(MAX_SECRET_SCAN_BYTES + 1024)}+${awsKey}+${pad}`;
    const largeSecretBlock = inspectAndApplyOutboundSecretGuard(
      { input: [{ type: "input_image", image_url: overBudgetTaintedImage }] },
      { mode: "block" },
    );
    expect(largeSecretBlock.blocked).toBe(true);
    expect(largeSecretBlock.limitExceeded).toBe(false);
    expect(largeSecretBlock.findings).toEqual(["aws_access_key"]);

    const largeSecretRedact = inspectAndApplyOutboundSecretGuard(
      { input: [{ type: "input_image", image_url: overBudgetTaintedImage }] },
      { mode: "redact" },
    );
    expect(largeSecretRedact.blocked).toBe(false);
    expect(largeSecretRedact.limitExceeded).toBe(false);
    expect(largeSecretRedact.redactions).toBe(1);
    expect(largeSecretRedact.findings).toEqual(["aws_access_key"]);
    const largeSecretRedactedUrl = ((largeSecretRedact.body as { input: Array<{ image_url: string }> }).input[0]!).image_url;
    expect(largeSecretRedactedUrl).toContain("[REDACTED:aws_access_key]");
    expect(largeSecretRedactedUrl).not.toContain(awsKey);
  });

  test("detects expanded secret catalog, respects allowlist, and rejects ReDoS custom rules fail-closed", () => {
    const samples: Array<[string, string]> = [
      ["stripe_key", ["sk", "live", "AbCdEfGh123456789012"].join("_")],
      ["stripe_key", ["rk", "live", "AbCdEfGh123456789012"].join("_")],
      ["gitlab_token", ["glpat", "AbCdEfGh12345678901234"].join("-")],
      ["huggingface_token", ["hf", "AbCdEfGh12345678901234"].join("_")],
      ["npm_token", ["npm", "AbCdEfGh12345678901234"].join("_")],
      ["pypi_token", ["pypi", "AbCdEfGh12345678901234567890123456"].join("-")],
      ["jwt_token", [["eyJ", "hbGciOiJIUzI1NiJ9"].join(""), ["eyJ", "zdWIiOiIxMjM0NTY3ODkwIn0"].join(""), "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c"].join(".")],
      ["database_uri", ["postgres", "://", "admin", ":", "s3cr3tP4ss", "@db.example.test:5432/app"].join("")],
      ["aws_access_key", ["ASIA", "IOSFODNN7EXAMPLE"].join("")],
      ["sendgrid_key", ["SG", "abcdefghijklmnop12", "1234567890123456789012"].join(".")],
      ["stripe_webhook_secret", ["whsec", "AbCdEfGh123456789012345678"].join("_")],
    ];
    for (const [kind, token] of samples) {
      const res = inspectAndApplyOutboundSecretGuard({ text: `val=${token}` }, { mode: "redact" });
      expect(res.findings).toContain(kind);
      expect((res.body as { text: string }).text).toBe(`val=[REDACTED:${kind}]`);
    }

    // Allowlist exempts specific matching prefix/token while still blocking other secrets.
    const allowedStripe = ["sk", "live", "TestFixtureAllowlisted001"].join("_");
    const allowRes = inspectAndApplyOutboundSecretGuard(
      { text: allowedStripe },
      { mode: "block", allowlist: [allowedStripe] },
    );
    expect(allowRes.blocked).toBe(false);
    expect(allowRes.matches).toBe(0);

    // ReDoS-prone custom patterns are rejected fail-closed; valid linear custom rules work.
    expect(isSafeLinearSecretPattern("(a+)+$")).toBe(false);
    expect(isSafeLinearSecretPattern("([a-z]+)*b")).toBe(false);
    expect(isSafeLinearSecretPattern("(a|a)+$")).toBe(false);
    expect(isSafeLinearSecretPattern("(a?)+$")).toBe(false);
    expect(isSafeLinearSecretPattern("((?:a|b))+")).toBe(false);
    expect(isSafeLinearSecretPattern("(a+){2}")).toBe(false);
    expect(isSafeLinearSecretPattern("(a|a){10}")).toBe(false);
    expect(isSafeLinearSecretPattern("\\w+\\w+")).toBe(false);
    expect(isSafeLinearSecretPattern("\\d+\\d+")).toBe(false);
    expect(isSafeLinearSecretPattern("a+a+")).toBe(false);
    expect(isSafeLinearSecretPattern("[a-z]+[a-z0-9]+")).toBe(false);
    expect(isSafeLinearSecretPattern(".*.+")).toBe(false);
    expect(isSafeLinearSecretPattern("a+b?a+")).toBe(false);
    expect(isSafeLinearSecretPattern("\\w{2,}\\w{2,}")).toBe(false);
    expect(isSafeLinearSecretPattern("\\w+?\\w+")).toBe(false);
    expect(isSafeLinearSecretPattern("(?:\\w+)\\w+")).toBe(false);
    expect(isSafeLinearSecretPattern("\\w+(?:\\w+)")).toBe(false);
    expect(isSafeLinearSecretPattern("\\w+\\b\\w+")).toBe(false);
    expect(isSafeLinearSecretPattern("\\x41+\\x41+")).toBe(false);
    expect(isSafeLinearSecretPattern("\\u0041+\\u0041+")).toBe(false);
    expect(isSafeLinearSecretPattern("\\cA+\\cA+")).toBe(false);
    expect(isSafeLinearSecretPattern("a+b{0}a+")).toBe(false);
    expect(isSafeLinearSecretPattern("a+(?:)a+")).toBe(false);
    expect(isSafeLinearSecretPattern("a+()a+")).toBe(false);
    expect(isSafeLinearSecretPattern("a+(?:b|)a+")).toBe(false);
    expect(isSafeLinearSecretPattern("a+(?:|b)a+")).toBe(false);
    expect(isSafeLinearSecretPattern("a+(?:\\b)a+")).toBe(false);
    expect(isSafeLinearSecretPattern("(?:a+(?:))a+")).toBe(false);
    expect(isSafeLinearSecretPattern("a+(?:(?:)a+)")).toBe(false);
    expect(isSafeLinearSecretPattern("(?:)+")).toBe(false);
    expect(isSafeLinearSecretPattern("(?:a{0})+")).toBe(false);
    expect(isSafeLinearSecretPattern("a{5000}")).toBe(false);
    expect(isSafeLinearSecretPattern("abc)")).toBe(false);
    expect(isSafeLinearSecretPattern("(?=foo)bar")).toBe(false);
    expect(isSafeLinearSecretPattern("(foo)\\1")).toBe(false);
    expect(isSafeLinearSecretPattern("\\b(?:FOO|BAR)_[A-Z0-9]{12}\\b")).toBe(true);
    expect(isSafeLinearSecretPattern("\\bMYCO_[A-Z0-9]{12}\\b")).toBe(true);
    expect(isSafeLinearSecretPattern("\\bMYCO_[A-Z]{4}[0-9]{12}\\b")).toBe(true);
    expect(isSafeLinearSecretPattern("\\bMYCO_[A-Z]{4}[0-9]{12,}\\b")).toBe(true);
    expect(isSafeLinearSecretPattern("\\bSG\\.[A-Za-z0-9_-]{16,}\\.[A-Za-z0-9_-]{20,}")).toBe(true);
    expect(isSafeLinearSecretPattern("(?:[A-Z0-9]{4}-){3}[A-Z0-9]{4}")).toBe(true);

    const customRes = inspectAndApplyOutboundSecretGuard(
      { text: "token=MYCO_ABCDEF123456" },
      {
        mode: "redact",
        customRules: [
          { kind: "bad_redos", pattern: "(a+)+$" },
          { kind: "corp_token", pattern: "\\bMYCO_[A-Z0-9]{12}\\b" },
        ],
      },
    );
    expect(customRes.findings).toEqual(["custom:corp_token"]);
    expect((customRes.body as { text: string }).text).toBe("token=[REDACTED:custom:corp_token]");
  });

  test("turn-scoped PII reversible masking masks email/phone/Luhn cards, avoids false positives, restores across split chunks, and wipes on dispose", async () => {
    const { createPiiMaskTurnContext, passesLuhnCheck } = await import("../../src/lib/pii-reversible-mask");
    const fakeVisa = ["4111", "1111", "1111", "1111"].join("-");
    const nonLuhn16 = ["4111", "1111", "1111", "1112"].join("-");
    expect(passesLuhnCheck("4111111111111111")).toBe(true);
    expect(passesLuhnCheck("4111111111111112")).toBe(false);

    // Disabled by default (strictly opt-in).
    const offCtx = createPiiMaskTurnContext();
    expect(offCtx.enabled).toBe(false);
    expect(offCtx.maskText("Contact alice@example.com").maskedCount).toBe(0);

    const ctx = createPiiMaskTurnContext({ enabled: true });
    const prompt = `Email alice@example.com or +1 (415) 555-0199 with card ${fakeVisa}. Non-PII: date 2026-12-13, ip 127.0.0.1, id ${nonLuhn16}. Repeat alice@example.com.`;
    const masked = ctx.maskText(prompt);
    expect(masked.maskedCount).toBe(4);
    expect(ctx.entityCount).toBe(3);
    expect(masked.text).toContain("[PII_EMAIL_1]");
    expect(masked.text).toContain("[PII_PHONE_1]");
    expect(masked.text).toContain("[PII_CARD_1]");
    expect(masked.text).not.toContain("alice@example.com");
    expect(masked.text).not.toContain("555-0199");
    expect(masked.text).not.toContain(fakeVisa);
    // False positives must remain untouched.
    expect(masked.text).toContain("2026-12-13");
    expect(masked.text).toContain("127.0.0.1");
    expect(masked.text).toContain(nonLuhn16);

    // Exact round-trip restore + streaming chunk-boundary restore across split placeholder tokens.
    expect(ctx.restoreText(masked.text)).toBe(prompt);
    const restorer = ctx.createStreamRestorer();
    const chunks = ["Hello ", "[PII_EM", "AIL_1", "] and [PII_", "PHONE_1] (", "[PII_CARD_1", "])!"];
    let restoredStream = "";
    for (const chunk of chunks) restoredStream += restorer.push(chunk);
    restoredStream += restorer.flush();
    expect(restoredStream).toBe(`Hello alice@example.com and +1 (415) 555-0199 (${fakeVisa})!`);

    // Dispose wipes reverse table immediately.
    ctx.dispose();
    expect(ctx.entityCount).toBe(0);
    expect(ctx.restoreText("[PII_EMAIL_1]")).toBe("[PII_EMAIL_1]");
  });

  test("PII masking preserves ISO timestamps, catches preceded cards, handles frozen/cyclic/base64 payloads, and restores live HTTP streams", async () => {
    const { createPiiMaskTurnContext, wrapResponseWithPiiRestore } = await import("../../src/lib/pii-reversible-mask");
    const fakeVisa = ["4532", "0151", "1283", "0366"].join("-");

    const ctx = createPiiMaskTurnContext({ enabled: true });
    // Timestamps must never be corrupted as phone numbers.
    const tsRes = ctx.maskText("Log at 2026-12-13 15:07:30 UTC");
    expect(tsRes.maskedCount).toBe(0);
    expect(tsRes.text).toBe("Log at 2026-12-13 15:07:30 UTC");

    // Cards preceded by another numeric token must still be caught.
    const cardRes = ctx.maskText(`Order 1234 ${fakeVisa}`);
    expect(cardRes.maskedCount).toBe(1);
    expect(cardRes.text).toBe("Order 1234 [PII_CARD_1]");

    // Frozen, cyclic, and base64 image payloads must not throw or corrupt binary media.
    const frozenSub = Object.freeze({ text: "frozen@example.com" });
    const cyclic: Record<string, unknown> = {
      frozenSub,
      image: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJ",
      user: "Reach bob@example.com",
    };
    cyclic.self = cyclic;
    const maskedPayloadCount = ctx.maskPayloadStringsInPlace(cyclic);
    expect(maskedPayloadCount).toBe(1);
    expect(cyclic.user).toBe("Reach [PII_EMAIL_1]");
    expect(cyclic.image).toBe("data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJ");

    // Streaming response wrapper restores split tokens, strips stale Content-Length, and disposes on EOF.
    const encoder = new TextEncoder();
    const sseStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"text":"Hi [PII_EM'));
        controller.enqueue(encoder.encode('AIL_1] card [PII_CARD_1]"}\n\n'));
        controller.close();
      },
    });
    const wrapped = wrapResponseWithPiiRestore(
      new Response(sseStream, {
        status: 200,
        headers: { "content-type": "text/event-stream", "content-length": "10" },
      }),
      ctx,
    );
    expect(wrapped.headers.get("content-length")).toBeNull();
    expect(await wrapped.text()).toBe(`data: {"text":"Hi bob@example.com card ${fakeVisa}"}\n\n`);
    expect(ctx.entityCount).toBe(0);

    // Non-2xx responses are returned untouched and dispose the PII context immediately.
    const errCtx = createPiiMaskTurnContext({ enabled: true });
    errCtx.maskText("alice@example.com");
    const errRes = new Response('{"error":"[PII_EMAIL_1]"}', { status: 400 });
    const unwrappedErr = wrapResponseWithPiiRestore(errRes, errCtx);
    expect(unwrappedErr).toBe(errRes);
    expect(errCtx.entityCount).toBe(0);
  });

  test("notification hub enforces http(s) scheme even with allowPrivateNetwork, handles NaN timings, and dedupes command-only sinks accurately", async () => {
    const {
      dispatchOperationalNotification,
      resetNotificationCooldownsForTests,
    } = await import("../../src/notifications/hub");
    const { notificationsSchema } = await import("../../src/config/schema/leaf-validators");
    resetNotificationCooldownsForTests();

    const fileRes = await dispatchOperationalNotification(
      { type: "secret_guard_blocked", findings: ["openai_key"], detectedAt: 1000 },
      { enabled: true, webhookUrl: "file:///etc/passwd", allowPrivateNetwork: true, cooldownMs: Number.NaN, timeoutMs: Number.NaN },
    );
    expect(fileRes).toEqual([{ sink: "webhook", ok: false, reason: "blocked-destination" }]);

    // Command-only sink dedup reports sink: "command" (not "webhook").
    resetNotificationCooldownsForTests();
    const cmdCfg = { enabled: true, command: [process.execPath, "-e", "process.exit(0)"], cooldownMs: 60_000 };
    const first = await dispatchOperationalNotification(
      { type: "combo_all_targets_cooled", comboId: "c1", cooledCount: 2, detectedAt: 2000 },
      cmdCfg,
      { now: 2000 },
    );
    expect(first).toEqual([{ sink: "command", ok: true }]);
    const second = await dispatchOperationalNotification(
      { type: "combo_all_targets_cooled", comboId: "c1", cooledCount: 2, detectedAt: 2001 },
      cmdCfg,
      { now: 2001 },
    );
    expect(second).toEqual([{ sink: "command", ok: true, reason: "deduped" }]);

    expect(notificationsSchema.safeParse({ enabled: true, webhookUrl: "file:///etc/passwd" }).success).toBe(false);
    expect(notificationsSchema.safeParse({ enabled: true, webhookUrl: "https://hooks.example.test/epx", events: ["secret_guard_blocked"] }).success).toBe(true);
  });

  test("wrapResponseWithPiiRestore preserves SSE event: frames on pending token flush (Anthropic/Responses/Chat, LF & CRLF)", async () => {
    const { createPiiMaskTurnContext, wrapResponseWithPiiRestore } = await import("../../src/lib/pii-reversible-mask");
    const parseSseFrames = (raw: string, eol: "\n" | "\r\n") => raw
      .split(`${eol}${eol}`)
      .filter(block => block.length > 0)
      .map(block => {
        const lines = block.split(eol);
        const events = lines.filter(l => l.startsWith("event:")).map(l => l.slice(6).trim());
        const dataLines = lines.filter(l => l.startsWith("data:")).map(l => (l.startsWith("data: ") ? l.slice(6) : l.slice(5)));
        return { events, data: dataLines.join("\n") };
      });

    for (const eol of ["\n", "\r\n"] as const) {
      for (const trailing of ["[", "[P", "[PI", "[PII", "[PII_"]) {
        // 1. Anthropic Messages SSE
        const aCtx = createPiiMaskTurnContext({ enabled: true });
        aCtx.maskText("alice@example.com");
        const aRaw = [
          `event: content_block_delta${eol}data: ${JSON.stringify({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Hi [PII_EM" } })}`,
          `event: content_block_delta${eol}data: ${JSON.stringify({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: `AIL_1] end ${trailing}` } })}`,
          `event: content_block_stop${eol}data: ${JSON.stringify({ type: "content_block_stop", index: 1 })}`,
          `event: message_delta${eol}data: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" } })}`,
          `event: message_stop${eol}data: ${JSON.stringify({ type: "message_stop" })}`,
        ].join(`${eol}${eol}`) + `${eol}${eol}`;
        const aWrapped = wrapResponseWithPiiRestore(
          new Response(aRaw, { status: 200, headers: { "content-type": "text/event-stream" } }),
          aCtx,
        );
        const aOut = await aWrapped.text();
        const aFrames = parseSseFrames(aOut, eol);
        expect(aFrames.every(f => f.events.length === 1)).toBe(true);
        expect(aFrames.map(f => f.events[0])).toEqual([
          "content_block_delta",
          "content_block_delta",
          "content_block_delta",
          "content_block_stop",
          "message_delta",
          "message_stop",
        ]);
        const aDeltaText = aFrames
          .filter(f => f.events[0] === "content_block_delta")
          .map(f => {
            const parsed = JSON.parse(f.data) as { index: number; delta: { text: string } };
            expect(parsed.index).toBe(1);
            return parsed.delta.text;
          })
          .join("");
        expect(aDeltaText).toBe(`Hi alice@example.com end ${trailing}`);
        expect(JSON.parse(aFrames[3]!.data)).toEqual({ type: "content_block_stop", index: 1 });
        expect(JSON.parse(aFrames[5]!.data)).toEqual({ type: "message_stop" });

        // 2. OpenAI Responses SSE
        const rCtx = createPiiMaskTurnContext({ enabled: true });
        rCtx.maskText("bob@example.com");
        const rRaw = [
          `event: response.output_text.delta${eol}data: ${JSON.stringify({ type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: "Mail [PII_EM" })}`,
          `event: response.output_text.delta${eol}data: ${JSON.stringify({ type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: `AIL_1] ${trailing}` })}`,
          `event: response.output_text.done${eol}data: ${JSON.stringify({ type: "response.output_text.done", item_id: "msg_1", output_index: 0, content_index: 0, text: `Mail [PII_EMAIL_1] ${trailing}` })}`,
          `event: response.completed${eol}data: ${JSON.stringify({ type: "response.completed", response: { status: "completed" } })}`,
        ].join(`${eol}${eol}`) + `${eol}${eol}`;
        const rWrapped = wrapResponseWithPiiRestore(
          new Response(rRaw, { status: 200, headers: { "content-type": "text/event-stream" } }),
          rCtx,
        );
        const rOut = await rWrapped.text();
        const rFrames = parseSseFrames(rOut, eol);
        expect(rFrames.every(f => f.events.length === 1)).toBe(true);
        expect(rFrames.map(f => f.events[0])).toEqual([
          "response.output_text.delta",
          "response.output_text.delta",
          "response.output_text.delta",
          "response.output_text.done",
          "response.completed",
        ]);
        const rDeltaText = rFrames
          .filter(f => f.events[0] === "response.output_text.delta")
          .map(f => {
            const parsed = JSON.parse(f.data) as { item_id?: string; delta: string };
            expect(parsed.item_id).toBe("msg_1");
            return parsed.delta;
          })
          .join("");
        expect(rDeltaText).toBe(`Mail bob@example.com ${trailing}`);
        expect((JSON.parse(rFrames[3]!.data) as { text: string }).text).toBe(`Mail bob@example.com ${trailing}`);
        expect((JSON.parse(rFrames[4]!.data) as { type: string }).type).toBe("response.completed");
      }

      // 3. OpenAI Chat Completions SSE with trailing partial token before [DONE]
      const cCtx = createPiiMaskTurnContext({ enabled: true });
      cCtx.maskText("carol@example.com");
      const cRaw = [
        `data: ${JSON.stringify({ object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: "Hi [PII_EMAIL_1] [P" }, finish_reason: null }] })}`,
        `data: [DONE]`,
      ].join(`${eol}${eol}`) + `${eol}${eol}`;
      const cOut = await wrapResponseWithPiiRestore(
        new Response(cRaw, { status: 200, headers: { "content-type": "text/event-stream" } }),
        cCtx,
      ).text();
      const cFrames = parseSseFrames(cOut, eol);
      expect(cFrames).toHaveLength(3);
      expect(cFrames[2]!.data).toBe("[DONE]");
      const cText = cFrames
        .slice(0, 2)
        .map(f => (JSON.parse(f.data) as { choices: Array<{ delta: { content: string } }> }).choices[0]!.delta.content)
        .join("");
      expect(cText).toBe("Hi carol@example.com [P");
    }
  });

  test("finalizePiiRestoreResponse preserves Response WeakSet/WeakMap markers and prevents duplicate request logging", async () => {
    const { createPiiMaskTurnContext } = await import("../../src/lib/pii-reversible-mask");
    const { finalizePiiRestoreResponse } = await import("../../src/server/responses/core-lifetime");
    const {
      isNativePassthroughSseResponse,
      markNativePassthroughSseResponse,
      isEagerRelaySseResponse,
      markEagerRelaySseResponse,
      isPreinspectedJsonResponse,
      markPreinspectedJsonResponse,
      responseWithDeferredRequestLog,
    } = await import("../../src/server/relay");
    const { attachResponseToolOwnership, responseToolOwnership } = await import("../../src/server/responses/response-tool-ownership");
    const { attachClientWireLog, clientWireLogOf, clientWireOf, createClientWireLog, markClientWire } = await import("../../src/server/inference/client-wire");
    const { isNonReplayableResponse, markResponseNonReplayable } = await import("../../src/lib/upstream-retry");

    const ctx = createPiiMaskTurnContext({ enabled: true });
    ctx.maskText("dave@example.com");
    const wireLog = createClientWireLog();
    const raw = new Response('event: response.completed\ndata: {"type":"response.completed","text":"[PII_EMAIL_1]"}\n\n', {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
    markNativePassthroughSseResponse(raw);
    markEagerRelaySseResponse(raw);
    markPreinspectedJsonResponse(raw);
    markResponseNonReplayable(raw);
    attachResponseToolOwnership(raw, new Set(["web_search"]));
    markClientWire(raw, "responses");
    attachClientWireLog(raw, wireLog);

    const wrapped = finalizePiiRestoreResponse(raw, ctx);
    expect(wrapped).not.toBe(raw);
    expect(isNativePassthroughSseResponse(wrapped)).toBe(true);
    expect(isEagerRelaySseResponse(wrapped)).toBe(true);
    expect(isPreinspectedJsonResponse(wrapped)).toBe(true);
    expect(isNonReplayableResponse(wrapped)).toBe(true);
    expect(responseToolOwnership(wrapped)).toEqual(new Set(["web_search"]));
    expect(clientWireOf(wrapped)).toBe("responses");
    expect(clientWireLogOf(wrapped)).toBe(wireLog);

    // responseWithDeferredRequestLog must recognize nativePassthroughSse and NOT wrap or emit a second log.
    let deferredLogs = 0;
    const afterLog = responseWithDeferredRequestLog(
      wrapped,
      "req-pii-marker-1",
      Date.now(),
      { model: "m", provider: "p" },
      () => { deferredLogs += 1; },
    );
    expect(afterLog).toBe(wrapped);
    const bodyText = await afterLog.text();
    expect(bodyText).toContain("dave@example.com");
    expect(deferredLogs).toBe(0);
  });

  test("live HTTP /v1/messages and /v1/responses SSE PII restore preserves event: frames and logs each turn once", async () => {
    const { startServer } = await import("../../src/server");
    const { clearRequestLogsForTests, getRequestLogEntries } = await import("../../src/server/request-log");
    const { installIsolatedCodexHome } = await import("../helpers/codex/isolated-codex-home");
    const prevHome = process.env.EASYPROXY_HOME;
    const home = mkdtempSync(join(tmpdir(), "epx-pii-live-sse-"));
    const codexHome = installIsolatedCodexHome("epx-pii-live-codex-");
    process.env.EASYPROXY_HOME = home;
    clearRequestLogsForTests();

    const upstreamRequests: Array<{ path: string; body: string }> = [];
    const upstreamSrv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        const body = await req.text();
        upstreamRequests.push({ path: url.pathname, body });
        if (url.pathname.endsWith("/messages")) {
          const sse = [
            `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "claude-sonnet-4-5", content: [], usage: { input_tokens: 5, output_tokens: 1 } } })}`,
            `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}`,
            `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Reply [PII_EM" } })}`,
            `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "AIL_1] [P" } })}`,
            `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}`,
            `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 4 } })}`,
            `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}`,
          ].join("\n\n") + "\n\n";
          return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
        }
        const sse = [
          `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_1", status: "in_progress", model: "gpt-test" } })}`,
          `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", item_id: "item_1", output_index: 0, content_index: 0, delta: "Reach [PII_EM" })}`,
          `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", item_id: "item_1", output_index: 0, content_index: 0, delta: "AIL_1] [PI" })}`,
          `event: response.output_text.done\ndata: ${JSON.stringify({ type: "response.output_text.done", item_id: "item_1", output_index: 0, content_index: 0, text: "Reach [PII_EMAIL_1] [PI" })}`,
          `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_1", status: "completed", model: "gpt-test", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Reach [PII_EMAIL_1] [PI" }] }], usage: { input_tokens: 5, output_tokens: 4, total_tokens: 9 } } })}`,
        ].join("\n\n") + "\n\n";
        return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
      },
    });

    const cfg = {
      ...getDefaultConfig(),
      hostname: "127.0.0.1",
      websockets: true,
      piiMasking: { enabled: true },
      providers: {
        anth: {
          adapter: "anthropic" as const,
          authMode: "key" as const,
          baseUrl: `http://127.0.0.1:${upstreamSrv.port}/v1`,
          allowPrivateNetwork: true,
          apiKey: "test-anth-key",
          models: ["claude-sonnet-4-5"],
        },
        oai: {
          adapter: "openai-responses" as const,
          authMode: "key" as const,
          baseUrl: `http://127.0.0.1:${upstreamSrv.port}/v1`,
          allowPrivateNetwork: true,
          apiKey: "test-oai-key",
          models: ["gpt-test"],
        },
      },
    };
    saveConfig(cfg);
    const server = startServer(0);
    const base = `http://127.0.0.1:${server.port}`;
    try {
      // 1. Live /v1/messages native SSE
      const msgRes = await fetch(`${base}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
        body: JSON.stringify({
          model: "anth/claude-sonnet-4-5",
          max_tokens: 64,
          stream: true,
          messages: [{ role: "user", content: "Mail eve@example.com" }],
        }),
      });
      expect(msgRes.status).toBe(200);
      const msgWire = await msgRes.text();
      expect(upstreamRequests[0]?.body).toContain("[PII_EMAIL_1]");
      expect(upstreamRequests[0]?.body).not.toContain("eve@example.com");
      const msgBlocks = msgWire.split("\n\n").filter(Boolean);
      const msgEventNames = msgBlocks.map(b => b.split("\n").filter(l => l.startsWith("event:")));
      expect(msgEventNames.every(ev => ev.length === 1)).toBe(true);
      expect(msgEventNames.map(ev => ev[0]).filter(ev => ev !== "event: ping")).toEqual([
        "event: message_start",
        "event: content_block_start",
        "event: content_block_delta",
        "event: content_block_delta",
        "event: content_block_delta",
        "event: content_block_stop",
        "event: message_delta",
        "event: message_stop",
      ]);
      expect(msgWire).toContain("eve@example.com");
      expect(msgWire).not.toContain("[PII_EMAIL_1]");

      // 2. Live /v1/responses native passthrough SSE (must preserve nativePassthroughSse marker -> 1 log entry!)
      clearRequestLogsForTests();
      const respRes = await fetch(`${base}/v1/responses`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "oai/gpt-test",
          stream: true,
          input: [{ role: "user", content: "Ping frank@example.com" }],
        }),
      });
      expect(respRes.status).toBe(200);
      const respWire = await respRes.text();
      expect(upstreamRequests[1]?.body).toContain("[PII_EMAIL_1]");
      expect(upstreamRequests[1]?.body).not.toContain("frank@example.com");
      const respBlocks = respWire.split("\n\n").filter(b => b.length > 0 && b.trim() !== "data: [DONE]" && !b.startsWith(":"));
      const respEventNames = respBlocks.map(b => b.split("\n").filter(l => l.startsWith("event:")));
      expect(respEventNames.every(ev => ev.length === 1)).toBe(true);
      expect(respEventNames.map(ev => ev[0])).toEqual([
        "event: response.created",
        "event: response.output_text.delta",
        "event: response.output_text.delta",
        "event: response.output_text.delta",
        "event: response.output_text.done",
        "event: response.completed",
      ]);
      expect(respWire).toContain("frank@example.com");
      expect(respWire).not.toContain("[PII_EMAIL_1]");
      expect(getRequestLogEntries()).toHaveLength(1);

      // 3. Live WebSocket /v1/responses turn with piiMasking enabled (split token + trailing partial flush)
      clearRequestLogsForTests();
      const wsEvents = await new Promise<Array<Record<string, unknown>>>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${server.port}/v1/responses`);
        const received: Array<Record<string, unknown>> = [];
        const timer = setTimeout(() => {
          ws.close();
          reject(new Error("timed out waiting for WebSocket PII turn"));
        }, 10_000);
        ws.addEventListener("open", () => {
          ws.send(JSON.stringify({
            type: "response.create",
            model: "oai/gpt-test",
            input: [{ role: "user", content: "Ping grace@example.com" }],
          }));
        });
        ws.addEventListener("message", ev => {
          const parsed = JSON.parse(String(ev.data)) as Record<string, unknown>;
          received.push(parsed);
          if (parsed.type === "response.completed" || parsed.type === "error") {
            clearTimeout(timer);
            ws.close();
            resolve(received);
          }
        });
        ws.addEventListener("error", err => {
          clearTimeout(timer);
          reject(err);
        });
      });
      expect(upstreamRequests[2]?.body).toContain("[PII_EMAIL_1]");
      expect(upstreamRequests[2]?.body).not.toContain("grace@example.com");
      const wsText = wsEvents
        .filter(e => e.type === "response.output_text.delta")
        .map(e => String(e.delta ?? ""))
        .join("");
      expect(wsText).toBe("Reach grace@example.com [PI");
      const wsCompleted = wsEvents.find(e => e.type === "response.completed");
      expect(wsCompleted).toBeDefined();
      expect(JSON.stringify(wsCompleted)).toContain("grace@example.com");
      expect(JSON.stringify(wsCompleted)).not.toContain("[PII_EMAIL_1]");
      expect(getRequestLogEntries()).toHaveLength(1);
    } finally {
      await server.stop(true);
      await upstreamSrv.stop(true);
      clearRequestLogsForTests();
      codexHome.restoreEnvironment();
      if (prevHome === undefined) delete process.env.EASYPROXY_HOME;
      else process.env.EASYPROXY_HOME = prevHome;
      removeTreeWithRetry(home);
      removeTreeWithRetry(codexHome.path);
    }
  });

  test("computeResponseCacheKey incorporates full 64-hex SHA-256 credential hash", async () => {
    const { createHash } = await import("node:crypto");
    const { computeResponseCacheKey } = await import("../../src/cache/response-cache");
    const cred = "fixture-full-sha256-credential-material";
    const payload = { input: "hello", model: "m1" };
    const fullCredHash = createHash("sha256").update(cred).digest("hex");
    expect(fullCredHash).toHaveLength(64);
    const expected = createHash("sha256")
      .update("epx-cache-v1\0/v1/embeddings\0https://api.example/v1/embeddings\0tenant-1\0")
      .update(fullCredHash)
      .update('\0prov\0m1\0{"input":"hello","model":"m1"}')
      .digest("hex");
    const actual = computeResponseCacheKey({
      endpoint: "/v1/embeddings",
      endpointUrl: "https://api.example/v1/embeddings",
      tenantId: "tenant-1",
      credentialMaterial: cred,
      providerName: "prov",
      modelId: "m1",
      payload,
    });
    expect(actual).toBe(expected);
  });

  test("wrapResponseWithPiiRestore handles empty data: keepalives, Anthropic block/type switches, Responses item switches, multi-line data:, and [DONE] protocol fidelity", async () => {
    const { createPiiMaskTurnContext, wrapResponseWithPiiRestore } = await import("../../src/lib/pii-reversible-mask");
    const { attachComboFailureEvidence, comboFailureEvidence } = await import("../../src/lib/client-error-body");
    const { finalizePiiRestoreResponse } = await import("../../src/server/responses/core-lifetime");

    // 1. Empty data: keepalive mid-token must NOT drop pending [PII
    {
      const ctx = createPiiMaskTurnContext({ enabled: true });
      ctx.maskText("Contact alice@example.com");
      const sse = [
        `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hi [PII" } })}`,
        "data: ",
        `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "_EMAIL_1]" } })}`,
      ].join("\n\n") + "\n\n";
      const out = await wrapResponseWithPiiRestore(new Response(sse, { headers: { "content-type": "text/event-stream" } }), ctx).text();
      expect(out).toContain("alice@example.com");
      expect(out).not.toContain("_EMAIL_1]");
    }

    // 2. Anthropic content_block_start for index 1 and non-text delta must flush index 0 pending text onto index 0 BEFORE the next event
    {
      const ctx = createPiiMaskTurnContext({ enabled: true });
      ctx.maskText("Contact alice@example.com");
      const sse = [
        `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "arr[" } })}`,
        `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "t1", name: "lookup", input: {} } })}`,
        `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 2, delta: { type: "text_delta", text: "note[P" } })}`,
        `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"q":"[PII_EMAIL_1]"}' } })}`,
        `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}`,
      ].join("\n\n") + "\n\n";
      const out = await wrapResponseWithPiiRestore(new Response(sse, { headers: { "content-type": "text/event-stream" } }), ctx).text();
      const frames = out.split("\n\n").filter(Boolean).map(b => {
        const lines = b.split("\n");
        return {
          event: lines.find(l => l.startsWith("event:"))?.slice(6).trim(),
          data: JSON.parse(lines.filter(l => l.startsWith("data:")).map(l => l.slice(5).trim()).join("\n")) as Record<string, unknown>,
        };
      });
      expect(frames.map(f => `${f.event}:${f.data.index ?? ""}:${(f.data.delta as Record<string, unknown> | undefined)?.type ?? f.data.type}`)).toEqual([
        "content_block_delta:0:text_delta",
        "content_block_delta:0:text_delta",
        "content_block_start:1:content_block_start",
        "content_block_delta:2:text_delta",
        "content_block_delta:2:text_delta",
        "content_block_delta:1:input_json_delta",
        "message_stop::message_stop",
      ]);
      expect((frames[1]!.data.delta as { text: string }).text).toBe("[");
      expect((frames[4]!.data.delta as { text: string }).text).toBe("[P");
      expect((frames[5]!.data.delta as { partial_json: string }).partial_json).toBe('{"q":"alice@example.com"}');
    }

    // 3. Responses item switch, function_call_arguments.delta, multi-line data:, and [DONE]
    {
      const ctx = createPiiMaskTurnContext({ enabled: true });
      ctx.maskText("Contact bob@example.com");
      const sse = [
        `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", item_id: "item_1", output_index: 0, content_index: 0, delta: "first[" })}`,
        `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", item_id: "item_2", output_index: 1, content_index: 0, delta: "second[P" })}`,
        `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({ type: "response.function_call_arguments.delta", item_id: "call_1", output_index: 2, delta: '{"email":"[PII_EMAIL_1]"}' })}`,
        `event: response.completed\ndata: {"type":"response.completed",\ndata: "response":{"output_text":"[PII_EMAIL_1]"}}`,
      ].join("\n\n") + "\n\n";
      const out = await wrapResponseWithPiiRestore(new Response(sse, { headers: { "content-type": "text/event-stream" } }), ctx).text();
      const blocks = out.split("\n\n").filter(Boolean);
      // Every non-event line in every frame must be properly prefixed with `data: `.
      for (const block of blocks) {
        const lines = block.split("\n");
        expect(lines.every(l => l.startsWith("event: ") || l.startsWith("data: "))).toBe(true);
      }
      const frames = blocks.map(b => {
        const lines = b.split("\n");
        return {
          event: lines.find(l => l.startsWith("event:"))?.slice(6).trim(),
          data: JSON.parse(lines.filter(l => l.startsWith("data:")).map(l => l.slice(6)).join("\n")) as Record<string, unknown>,
        };
      });
      expect(frames[1]!.event).toBe("response.output_text.delta");
      expect(frames[1]!.data).toEqual({ type: "response.output_text.delta", delta: "[", item_id: "item_1", output_index: 0, content_index: 0 });
      expect(frames[3]!.event).toBe("response.output_text.delta");
      expect(frames[3]!.data).toEqual({ type: "response.output_text.delta", delta: "[P", item_id: "item_2", output_index: 1, content_index: 0 });
      expect(frames[4]!.event).toBe("response.function_call_arguments.delta");
      expect(frames[4]!.data.delta).toBe('{"email":"bob@example.com"}');
      expect(frames[5]!.event).toBe("response.completed");
      expect((frames[5]!.data.response as { output_text: string }).output_text).toBe("bob@example.com");
    }

    // 4. [DONE] in Responses stream emits response.output_text.delta (not chat.completion.chunk)
    {
      const ctx = createPiiMaskTurnContext({ enabled: true });
      ctx.maskText("Contact carol@example.com");
      const sse = [
        `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", item_id: "item_9", output_index: 0, content_index: 0, delta: "end[PI" })}`,
        "data: [DONE]",
      ].join("\n\n") + "\n\n";
      const out = await wrapResponseWithPiiRestore(new Response(sse, { headers: { "content-type": "text/event-stream" } }), ctx).text();
      expect(out).not.toContain("chat.completion.chunk");
      expect(out).toContain("event: response.output_text.delta");
      expect(out).toContain('"delta":"[PI"');
      expect(out).toContain("data: [DONE]");
    }

    // 5. finalizePiiRestoreResponse carries comboFailureEvidence across Response wrapping
    {
      const ctx = createPiiMaskTurnContext({ enabled: true });
      ctx.maskText("Contact dan@example.com");
      const src = attachComboFailureEvidence(
        new Response(JSON.stringify({ text: "[PII_EMAIL_1]" }), { status: 200, headers: { "content-type": "application/json" } }),
        "combo-evidence-payload",
      );
      const wrapped = finalizePiiRestoreResponse(src, ctx);
      expect(comboFailureEvidence(wrapped)).toBe("combo-evidence-payload");
      expect(await wrapped.text()).toContain("dan@example.com");
    }
  });
});
