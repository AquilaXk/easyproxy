import { createPoolRetryHarness, POOL_RETRY_MODEL } from "../helpers/codex/codex-pool-retry";
import { waitForNativeMainStartupGate } from "../../src/codex/native-profile-startup";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { logsFromApiBody } from "../helpers/server/logs-api";
import { timeoutGatedErrorBody } from "../helpers/server/timeout-gated-error-body";
import { abortableSseUpstream } from "../helpers/responses/abortable-sse-upstream";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveCodexAccountCredential } from "../../src/codex/account-store";
import { getTrackedCodexWebSocketCountForAccount } from "../../src/codex/websocket-registry";
import { INTERNAL_DEADLINE_MS, SERVER_BUDGET_MS } from "../helpers/test-budget";
import { clearAccountNeedsReauth, clearAccountQuota, getAccountQuota, isAccountNeedsReauth, markAccountNeedsReauth, updateAccountQuota } from "../../src/codex/auth-api";
import {
  CODEX_THREAD_AFFINITY_IDLE_TTL_MS,
  clearCodexUpstreamHealth,
  clearThreadAccountMap,
  getCodexQuotaHealthSnapshot,
  getCodexUpstreamHealth,
  isCodexAccountSoftAvoided,
  recordCodexUpstreamOutcome,
} from "../../src/codex/routing";
import { loadConfig, saveConfig } from "../../src/config";
import { spendLedgerOwnerSnapshot } from "../../src/lib/spend-ledger-owner";
import { settleServerAuthFixture, managementHeaders, startManagementServerFixture, type ManagementServerFixture } from "../helpers/server/server-auth-fixture";
import { clearUpstreamHostHealth, getUpstreamHostHealth, recordUpstreamHostFailure, upstreamHostHealthKey } from "../../src/codex/upstream-host-health";
import { deriveProviderPresets } from "../../src/providers/derive";
import { MAIN_CODEX_ACCOUNT_ID } from "../../src/codex/main-account";
import {
  assertServerAuthConfig,
  corsHeaders,
  disableResponsesRequestTimeout,
  hasValidApiAuth,
  isApiAuthRequired,
  isLoopbackHostname,
  resolveGuiFilePath,
  rootFallbackPayload,
  safeConfigDTO,
  startServer,
} from "../../src/server";
import { clearRequestLogsForTests, getRequestLogEntries } from "../../src/server/request-log";
import { setRelayPlatformForTests } from "../../src/server/responses/passthrough-delivery";
import { acquireOwnedSpendHome } from "../helpers/server/owned-spend-home";
import { readUsageEntries } from "../../src/usage/log";
import { handleManagementAPI } from "../../src/server/management-api";
import { handleResponses, handleResponsesCompact } from "../../src/server/responses";
import type { EpxConfig } from "../../src/types";
import { fakeChatGptJwt } from "../helpers/codex/fake-chatgpt-jwt";
import { installIsolatedCodexHome, type IsolatedCodexHome } from "../helpers/codex/isolated-codex-home";
import { ownedServiceHomeInspection } from "../helpers/server/owned-service-home-inspection";
import { configuredAdminToken } from "../../src/lib/admin-secrets";
import { SYSTEM_RESTART_CAPABILITY_VERSION } from "../../src/lib/system-restart-contract";
import { LOCAL_PROVIDER_RELOAD_CAPABILITY_VERSION } from "../../src/lib/local-provider-reload-contract";
import { LOCAL_ASIDE_SYNC_CAPABILITY_VERSION } from "../../src/lib/local-aside-sync-contract";
import { GUI_PAIR_CAPABILITY_VERSION } from "../../src/lib/gui-pair-capability";
import { resetCodexModelEntitlementCacheForTests } from "../../src/codex/model-entitlements";
import { getDebugLogEntries } from "../../src/lib/debug-log-buffer";
import { setDebugSettings } from "../../src/lib/debug-settings";
import { watchdogMs } from "../helpers/ci-watchdog";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { serverAuthConfig as config } from "../helpers/server/server-auth-config";
import { POOL_RETRY_TEST_DIR, redirectCanonicalCodexTo } from "../helpers/providers/pool-retry-harness";
const previousApiToken = process.env.EASYPROXY_API_AUTH_TOKEN;
const previousEasyproxyHome = process.env.EASYPROXY_HOME;
const originalGlobalFetch = globalThis.fetch;
const originalGlobalWebSocket = globalThis.WebSocket;
// A per-run directory, not a fixed path. This used to be
// join(import.meta.dir, ".tmp-server-auth-test"), the exact same literal that
// management-provider-validation.test.ts also declared, and both files delete and
// recreate it while pointing EASYPROXY_HOME there. `bun test --isolate` gives each file
// its own module registry but shares one process and one filesystem, so whichever run was
// mid-test when the other wiped the directory lost its config and credentials and started
// answering 401 where the test expected the upstream's original 400. That also breaks two
// concurrent runs of THIS file alone, which a rename could not fix. mkdtempSync matches the
// isolation convention already used by tests/helpers/isolated-codex-home.ts.
const TEST_DIR = mkdtempSync(join(tmpdir(), "epx-server-auth-"));
let isolatedCodexHome: IsolatedCodexHome | null = null;
let managementFixture: ManagementServerFixture | null = null;

const REMOTE_CATALOG_BYTES = '{"models":[{"slug":"fixture/model","display_name":"Fixture Model","priority":1,"visibility":"list","base_instructions":"Fixture instructions","input_modalities":["text"]}]}';
const REMOTE_DATA_KEY = "epx_data_remote_catalog";

function remoteCatalogConfig(keyId = "remote-key"): EpxConfig {
  return {
    ...config("0.0.0.0"),
    port: 0,
    apiKeys: [{ id: keyId, name: "remote", key: REMOTE_DATA_KEY, createdAt: "2026-08-28T00:00:00.000Z" }],
  };
}

function writeRemoteCatalog(): void {
  if (!isolatedCodexHome) throw new Error("isolated Codex home is not installed");
  writeFileSync(join(isolatedCodexHome.path, "easyproxy-catalog.json"), REMOTE_CATALOG_BYTES);
}

const canonicalDirect = {
  adapter: "openai-responses",
  baseUrl: "https://chatgpt.com/backend-api/codex",
  authMode: "forward",
  codexAccountMode: "direct",
} as const;

function poolProviders(): EpxConfig["providers"] {
  return {
    openai: { ...canonicalDirect, codexAccountMode: "pool" },
  };
}

function stubModelDiscoveryFor(...origins: string[]): void {
  const allowed = new Set(origins);
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const requestUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(requestUrl);
    if (allowed.has(url.origin) && url.pathname.endsWith("/models")) {
      return Promise.resolve(Response.json({ data: [] }));
    }
    return originalGlobalFetch(input, init);
  }) as typeof fetch;
}

beforeEach(() => {
  isolatedCodexHome = installIsolatedCodexHome("epx-server-auth-codex-");
});

afterEach(async () => {
  if (managementFixture) {
    await managementFixture.close();
    managementFixture = null;
  }
  globalThis.fetch = originalGlobalFetch;
  globalThis.WebSocket = originalGlobalWebSocket;
  if (previousApiToken === undefined) delete process.env.EASYPROXY_API_AUTH_TOKEN;
  else process.env.EASYPROXY_API_AUTH_TOKEN = previousApiToken;
  await settleServerAuthFixture(TEST_DIR, isolatedCodexHome?.path);
  if (previousEasyproxyHome === undefined) delete process.env.EASYPROXY_HOME;
  else process.env.EASYPROXY_HOME = previousEasyproxyHome;
  isolatedCodexHome?.restore();
  isolatedCodexHome = null;
  if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
  if (existsSync(POOL_RETRY_TEST_DIR)) removeTreeWithRetry(POOL_RETRY_TEST_DIR);
});

const { startPoolRetryHarness, stopPoolRetryHarness, rejectionResponse, expectOriginal400, unsupportedModelBody } =
  createPoolRetryHarness({ testDir: POOL_RETRY_TEST_DIR, originalFetch: originalGlobalFetch,
    redirectCanonicalCodexTo, canonicalDirect });

describe("Responses request identity handoff", () => {
  test("returns the generated request id and overwrites an upstream value", async () => {
    const harness = await startPoolRetryHarness(() => Response.json({
      id: "resp_request_identity",
      object: "response",
      status: "completed",
      output: [],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    }, {
      headers: { "x-easyproxy-request-id": "upstream-spoofed-value" },
    }), { secondAccount: false });
    try {
      const response = await harness.request({
        headers: { "x-easyproxy-request-id": "caller-injected-value" },
      });
      const requestId = response.headers.get("x-easyproxy-request-id");
      expect(requestId).toMatch(/^epx-[a-f0-9]{32}$/);
      expect(requestId).not.toBe("upstream-spoofed-value");
      expect(requestId).not.toBe("caller-injected-value");
      await response.text();
      expect(getRequestLogEntries().filter(entry => entry.requestId === requestId)).toHaveLength(1);
      expect(readUsageEntries().filter(entry => entry.requestId === requestId)).toHaveLength(1);
    } finally {
      await stopPoolRetryHarness(harness);
    }
  }, { timeout: SERVER_BUDGET_MS });

  test("names the request id in Access-Control-Expose-Headers so browser JS can read it", async () => {
    const harness = await startPoolRetryHarness(() => Response.json({
      id: "resp_request_identity_expose",
      object: "response",
      status: "completed",
      output: [],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    }), { secondAccount: false });
    try {
      const response = await harness.request();
      const requestId = response.headers.get("x-easyproxy-request-id");
      expect(requestId).toMatch(/^epx-[a-f0-9]{32}$/);

      // The header being present above is not enough: cross-origin JavaScript may read only
      // the CORS-safelisted response headers plus whatever the expose-list names, so without
      // this the id ships on every response and no browser caller can ever see it.
      const exposed = (response.headers.get("Access-Control-Expose-Headers") ?? "")
        .split(",")
        .map(name => name.trim().toLowerCase());
      expect(exposed).toContain("x-easyproxy-request-id");
      await response.text();
    } finally {
      await stopPoolRetryHarness(harness);
    }
  }, { timeout: SERVER_BUDGET_MS });

  test("binds the same generated request id on a streaming terminal", async () => {
    let releaseTerminal!: () => void;
    let terminalReleased = false;
    const terminalGate = new Promise<void>(resolve => {
      releaseTerminal = () => {
        terminalReleased = true;
        resolve();
      };
    });
    const createdPayload = JSON.stringify({
      type: "response.created",
      response: { id: "resp_request_identity_sse", object: "response", status: "in_progress", output: [] },
    });
    const completedPayload = JSON.stringify({
      type: "response.completed",
      response: {
        id: "resp_request_identity_sse",
        object: "response",
        status: "completed",
        output: [],
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      },
    });
    const encoder = new TextEncoder();
    const harness = await startPoolRetryHarness(() => new Response(
      new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(encoder.encode(`event: response.created\ndata: ${createdPayload}\n\n`));
          await terminalGate;
          controller.enqueue(encoder.encode(`event: response.completed\ndata: ${completedPayload}\n\n`));
          controller.close();
        },
      }),
      { headers: { "content-type": "text/event-stream", "x-easyproxy-request-id": "upstream-spoofed-value" } },
    ), { secondAccount: false });
    try {
      const response = await harness.request({ stream: true });
      const requestId = response.headers.get("x-easyproxy-request-id");
      expect(requestId).toMatch(/^epx-[a-f0-9]{32}$/);
      expect(requestId).not.toBe("upstream-spoofed-value");
      const reader = response.body!.getReader();
      const first = await reader.read();
      expect(new TextDecoder().decode(first.value)).toContain("response.created");
      expect(terminalReleased).toBe(false);
      releaseTerminal();
      while (!(await reader.read()).done) { /* drain */ }
      expect(getRequestLogEntries().filter(entry => entry.requestId === requestId)).toHaveLength(1);
      expect(readUsageEntries().filter(entry => entry.requestId === requestId)).toHaveLength(1);
    } finally {
      await stopPoolRetryHarness(harness);
    }
  }, { timeout: SERVER_BUDGET_MS });

  test("binds the same generated request id on an upstream error", async () => {
    const harness = await startPoolRetryHarness(() => Response.json(
      { error: { type: "upstream_error", message: "bounded test error" } },
      {
        status: 503,
        headers: { "x-easyproxy-request-id": "upstream-spoofed-value" },
      },
    ), { secondAccount: false });
    try {
      const response = await harness.request();
      const requestId = response.headers.get("x-easyproxy-request-id");
      expect(requestId).toMatch(/^epx-[a-f0-9]{32}$/);
      expect(requestId).not.toBe("upstream-spoofed-value");
      await response.text();
      expect(getRequestLogEntries().filter(entry => entry.requestId === requestId)).toHaveLength(1);
      expect(readUsageEntries().filter(entry => entry.requestId === requestId)).toHaveLength(1);
    } finally {
      await stopPoolRetryHarness(harness);
    }
  }, { timeout: SERVER_BUDGET_MS });

  test("does not issue a request id before authentication and origin admission", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    process.env.EASYPROXY_API_AUTH_TOKEN = "local-secret";
    clearRequestLogsForTests();
    saveConfig({ ...config("0.0.0.0"), port: 0 });

    const server = startServer(0);
    const url = `http://127.0.0.1:${server.port}/v1/responses`;
    const body = JSON.stringify({ model: "gpt-test", input: "hello" });
    try {
      const missingAuth = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      });
      expect(missingAuth.status).toBe(401);
      expect(missingAuth.headers.get("x-easyproxy-request-id")).toBeNull();

      const rejectedOrigin = await fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-easyproxy-api-key": "local-secret",
          origin: "https://attacker.test",
        },
        body,
      });
      expect(rejectedOrigin.status).toBe(403);
      expect(rejectedOrigin.headers.get("x-easyproxy-request-id")).toBeNull();
      expect(getRequestLogEntries()).toHaveLength(0);
      expect(readUsageEntries()).toHaveLength(0);
    } finally {
      await server.stop(true);
    }
  }, { timeout: SERVER_BUDGET_MS });
});

describe("server local API auth", () => {
  test("canonical HTTP fixture refuses only its native upstream WebSocket", () => {
    const delegated: unknown[][] = [];
    globalThis.WebSocket = new Proxy(originalGlobalWebSocket, {
      construct(_target, args) {
        delegated.push(args);
        return {};
      },
    });
    redirectCanonicalCodexTo("http://127.0.0.1:1");

    for (const path of ["/backend-api/codex", "/backend-api/codex/responses"]) {
      expect(() => new WebSocket(`wss://chatgpt.com${path}`))
        .toThrow("HTTP-only Codex fixture rejects native upstream WebSocket");
    }
    const protocols = ["fixture"];
    const urls = [
      "ws://127.0.0.1:1/v1/responses",
      "ws://chatgpt.com/backend-api/codex/responses",
      "wss://chatgpt.com/backend-api/codex-other",
      "wss://other.example/backend-api/codex/responses",
    ];
    for (const url of urls) new WebSocket(url, protocols);
    expect(delegated).toEqual(urls.map(url => [url, protocols]));
    expect(WebSocket.OPEN).toBe(originalGlobalWebSocket.OPEN);
  });

  test("responses timeout helper disables Bun request timeout when available", () => {
    const req = new Request("http://localhost/v1/responses", { method: "POST" });
    const calls: Array<[Request, number]> = [];
    const server = {
      timeout(request: Request, seconds: number) {
        calls.push([request, seconds]);
      },
    };

    expect(disableResponsesRequestTimeout(req, server)).toBe(true);
    expect(calls).toEqual([[req, 0]]);
  });

  test("responses timeout helper is safe when the runtime hook is unavailable", () => {
    const req = new Request("http://localhost/v1/responses", { method: "POST" });

    expect(disableResponsesRequestTimeout(req, undefined)).toBe(false);
    expect(disableResponsesRequestTimeout(req, {
      timeout() {
        throw new Error("unsupported");
      },
    })).toBe(false);
  });

  test("compact keeps the idle guard until a valid request body is complete", async () => {
    let bodyController!: ReadableStreamDefaultController<Uint8Array>;
    const readerWaiting = Promise.withResolvers<void>();
    let readRequests = 0;
    const body = new ReadableStream<Uint8Array>({
      start(controller) { bodyController = controller; },
      pull(controller) {
        if (readRequests++ === 0) controller.enqueue(new TextEncoder().encode('{"model":"fixture/gpt-test","input":['));
        else readerWaiting.resolve();
      },
    }, { highWaterMark: 0 });
    const cfg = config();
    cfg.defaultProvider = "fixture";
    cfg.providers = { fixture: { ...cfg.providers.openai!, disabled: true } };
    const request = new Request("http://localhost/v1/responses/compact", {
      method: "POST", headers: { "content-type": "application/json" }, body,
    });
    let accepted = 0;
    const result = handleResponsesCompact(request, cfg, { model: "unknown", provider: "unknown" }, undefined, undefined, {
      onRequestBodyRead: () => { accepted++; },
    });
    await readerWaiting.promise;
    expect(accepted).toBe(0);
    bodyController.enqueue(new TextEncoder().encode(']}'));
    bodyController.close();
    expect((await result).status).toBe(404);
    expect(accepted).toBe(1);
  });

  for (const body of ["{", "[]", "{}", '{"model":0}', '{"model":""}']) {
    test(`compact does not release idle protection for rejected body ${body}`, async () => {
      let accepted = false;
      const request = new Request("http://localhost/v1/responses/compact", {
        method: "POST", headers: { "content-type": "application/json" }, body,
      });
      const response = await handleResponsesCompact(request, config(), { model: "unknown", provider: "unknown" }, undefined, undefined, {
        onRequestBodyRead: () => { accepted = true; },
      });
      expect(response.status).toBe(400);
      expect(accepted).toBe(false);
    });
  }

  test("responses handler keeps the request timeout until the body is fully accepted", async () => {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start(value) {
        controller = value;
      },
    });
    const cfg = config();
    cfg.defaultProvider = "fixture";
    cfg.providers = {
      fixture: { ...cfg.providers.openai!, disabled: true },
    };
    const req = new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });
    let accepted = false;
    const responsePromise = handleResponses(req, cfg, {
      model: "unknown",
      provider: "unknown",
    }, {
      onRequestBodyRead: () => {
        accepted = true;
      },
    });

    controller.enqueue(new TextEncoder().encode('{"model":"fixture/gpt-test","input":"hello"'));
    await Bun.sleep(10);
    expect(accepted).toBe(false);

    controller.enqueue(new TextEncoder().encode("}"));
    controller.close();
    const response = await responsePromise;
    expect(accepted).toBe(true);
    expect(response.status).toBe(404);
  });

  test("responses handler classifies an aborted pending body as client cancellation", async () => {
    let bodyController!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start(value) {
        bodyController = value;
      },
    });
    const abortController = new AbortController();
    const req = new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
      signal: abortController.signal,
    });
    let accepted = false;
    const responsePromise = handleResponses(req, config(), {
      model: "unknown",
      provider: "unknown",
    }, {
      abortSignal: abortController.signal,
      onRequestBodyRead: () => {
        accepted = true;
      },
    });

    bodyController.enqueue(new TextEncoder().encode('{"model":"openai/gpt-test","input":"hello"'));
    await Bun.sleep(10);
    expect(accepted).toBe(false);

    abortController.abort();
    const response = await responsePromise;
    expect(response.status).toBe(499);
    expect(accepted).toBe(false);
  });

  test("responses handler accepts a combo body exactly once across failover children", async () => {
    const upstreamModels: string[] = [];
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const body = await request.json() as { model?: string };
        upstreamModels.push(body.model ?? "missing");
        return Response.json({ error: { message: "rate limited; try the next combo target" } }, {
          status: 429,
          headers: { "retry-after": "1" },
        });
      },
    });
    const baseUrl = `${upstream.url.toString().replace(/\/$/, "")}/v1`;
    const cfg: EpxConfig = {
      port: 0,
      defaultProvider: "first",
      providers: {
        first: { adapter: "openai-responses", baseUrl, apiKey: "first-key", allowPrivateNetwork: true },
        second: { adapter: "openai-responses", baseUrl, apiKey: "second-key", allowPrivateNetwork: true },
      },
      combos: {
        request_timeout: {
          strategy: "failover",
          targets: [
            { provider: "first", model: "first-model" },
            { provider: "second", model: "second-model" },
          ],
        },
      },
    };
    let acceptedCount = 0;

    const releaseSpendHome = acquireOwnedSpendHome();
    try {
      const response = await handleResponses(new Request("http://localhost/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "combo/request_timeout", input: "hello", stream: false }),
      }), cfg, { model: "unknown", provider: "unknown" }, {
        onRequestBodyRead: () => {
          acceptedCount += 1;
        },
      });

      expect(response.status).toBe(429);
      expect(acceptedCount).toBe(1);
      expect(upstreamModels).toEqual(["first-model", "second-model"]);
      await response.text();
    } finally {
      await upstream.stop(true);
      releaseSpendHome();
    }
  });

  test("loopback hostnames do not require easyproxy API auth", () => {
    expect(isLoopbackHostname(undefined)).toBe(true);
    expect(isLoopbackHostname("")).toBe(true);
    expect(isLoopbackHostname("localhost")).toBe(true);
    expect(isLoopbackHostname("127.0.0.1")).toBe(true);
    expect(isLoopbackHostname("::1")).toBe(true);
    expect(isApiAuthRequired(config())).toBe(false);
    expect(isApiAuthRequired(config("127.0.0.1"))).toBe(false);
  });

  test("non-loopback binding requires env token before startup", () => {
    delete process.env.EASYPROXY_API_AUTH_TOKEN;
    expect(isApiAuthRequired(config("0.0.0.0"))).toBe(true);
    expect(() => assertServerAuthConfig(config("0.0.0.0"))).toThrow("EASYPROXY_API_AUTH_TOKEN");

    process.env.EASYPROXY_API_AUTH_TOKEN = "local-secret";
    expect(() => assertServerAuthConfig(config("0.0.0.0"))).not.toThrow();
  });

  test("auth header must match env token when non-loopback auth is required", () => {
    process.env.EASYPROXY_API_AUTH_TOKEN = "local-secret";
    const cfg = config("0.0.0.0");

    expect(hasValidApiAuth(new Request("http://localhost/api/config"), cfg)).toBe(false);
    expect(hasValidApiAuth(new Request("http://localhost/api/config", {
      headers: { "x-easyproxy-api-key": "wrong" },
    }), cfg)).toBe(false);
    expect(hasValidApiAuth(new Request("http://localhost/api/config", {
      headers: { "x-easyproxy-api-key": "local-secret" },
    }), cfg)).toBe(true);
  });

  test("loopback remains allowed even when env token exists", () => {
    process.env.EASYPROXY_API_AUTH_TOKEN = "local-secret";
    expect(hasValidApiAuth(new Request("http://localhost/api/config"), config("127.0.0.1"))).toBe(true);
  });

  test("CORS preflight permits the easyproxy API key header", () => {
    const allowed = corsHeaders()["Access-Control-Allow-Headers"];
    expect(allowed).toContain("X-EasyProxy-API-Key");
    expect(allowed).toContain("ChatGPT-Account-Id");
  });

  test("CORS preflight echoes vendor SDK request headers only for an allowed origin (#1773)", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    saveConfig(config("127.0.0.1"));

    const server = startServer(0);
    const loopbackOrigin = `http://127.0.0.1:${server.port}`;
    const stainless = "x-stainless-lang, x-stainless-runtime, x-stainless-retry-count";
    try {
      // Every browser-SDK inbound route must answer the same preflight contract; a route that
      // omits one Stainless header blocks the real request before it is ever sent.
      for (const path of ["/v1/messages", "/v1/responses", "/v1/chat/completions"]) {
        const res = await fetch(new URL(path, server.url), {
          method: "OPTIONS",
          headers: {
            origin: loopbackOrigin,
            "access-control-request-method": "POST",
            "access-control-request-headers": `content-type, ${stainless}`,
          },
        });
        expect(res.status).toBe(204);
        const allowed = (res.headers.get("access-control-allow-headers") ?? "").toLowerCase();
        for (const header of stainless.split(",").map(h => h.trim())) {
          expect(allowed).toContain(header);
        }
        // The static contract survives alongside the echoed headers, and content-type is not
        // duplicated just because the caller also asked for it.
        expect(allowed).toContain("x-easyproxy-api-key");
        expect(allowed.split(",").filter(h => h.trim() === "content-type")).toHaveLength(1);
        expect(res.headers.get("vary")).toContain("Access-Control-Request-Headers");
      }

      // A rejected origin never reaches the echo: it is refused before any allow-list is built.
      const rejected = await fetch(new URL("/v1/responses", server.url), {
        method: "OPTIONS",
        headers: {
          origin: "https://attacker.test",
          "access-control-request-method": "POST",
          "access-control-request-headers": "x-stainless-lang",
        },
      });
      expect(rejected.status).toBe(403);
      expect((rejected.headers.get("access-control-allow-headers") ?? "").toLowerCase())
        .not.toContain("x-stainless-lang");
    } finally {
      await server.stop(true);
    }
  });

  test("safeConfigDTO redacts provider secrets and exposes booleans", () => {
    const unsafe = config("127.0.0.1");
    unsafe.openaiProviderTierVersion = 1;
    unsafe.codexAccountNamespaces = { side: "private-account-id" };
    Object.assign(unsafe.providers.openai as unknown as Record<string, unknown>, {
      apiKeyPool: [{ id: "pool-id", key: "pool-secret", label: "private-pool-label" }],
      modelMaxInputTokens: { "gpt-test": 1000 },
      codexAccountMode: "pool",
      reasoningWireFormat: "gateway-object",
      virtualModels: { "gpt-test-pro": { wireModelId: "gpt-test", reasoningMode: "pro" } },
      codexAuthContext: { accessToken: "runtime-token" },
      selectedForwardHeaders: { authorization: "Bearer runtime-token" },
      sidecarOutcomeRecorder: "recorder-runtime",
      _codexAccountOverride: { accessToken: "override-token" },
      _codexAccountRequired: true,
    });
    const dto = safeConfigDTO(unsafe) as {
      providers: Record<string, Record<string, unknown>>;
    };
    const serialized = JSON.stringify(dto);
    for (const forbidden of [
      "sk-secret-value", "provider-secret", "openaiProviderTierVersion",
      "apiKeyPool", "pool-secret", "private-pool-label", "modelMaxInputTokens",
      "virtualModels", "codexAuthContext", "selectedForwardHeaders",
      "sidecarOutcomeRecorder", "recorder-runtime", "_codexAccountOverride",
      "_codexAccountRequired", "runtime-token", "override-token",
      "codexAccountNamespaces", "private-account-id",
    ]) expect(serialized).not.toContain(forbidden);
    expect(dto.providers.openai).toMatchObject({
      adapter: "openai-chat",
      baseUrl: "https://api.example.test/v1",
      defaultModel: "gpt-test",
      hasApiKey: true,
      hasHeaders: true,
      codexAccountMode: "pool",
      reasoningWireFormat: "gateway-object",
    });
    expect(dto.providers.openai).not.toHaveProperty("apiKey");
    expect(dto.providers.openai).not.toHaveProperty("headers");
    expect(dto.providers.openai.disabled).toBeUndefined();
  });

  test("safeConfigDTO preserves reasoning placeholder policies without adjacent secrets", () => {
    const dto = safeConfigDTO({
      ...config("127.0.0.1"),
      providers: {
        required: {
          adapter: "openai-chat",
          baseUrl: "https://user:password@example.test/v1?token=url-secret",
          apiKey: "required-api-secret",
          headers: { Authorization: "Bearer required-header-secret" },
          requiresReasoningPlaceholderModels: ["deepseek-reasoner"],
        },
        optedOut: {
          adapter: "openai-chat",
          baseUrl: "https://example.test/v1",
          apiKey: "opt-out-api-secret",
          headers: { "X-Private-Key": "opt-out-header-secret" },
          requiresReasoningPlaceholderModels: [],
        },
      },
    } as EpxConfig) as {
      providers: Record<string, Record<string, unknown>>;
    };

    expect(dto.providers.required.requiresReasoningPlaceholderModels).toEqual(["deepseek-reasoner"]);
    expect(dto.providers.optedOut.requiresReasoningPlaceholderModels).toEqual([]);
    expect(dto.providers.required).not.toHaveProperty("apiKey");
    expect(dto.providers.required).not.toHaveProperty("headers");
    expect(dto.providers.optedOut).not.toHaveProperty("apiKey");
    expect(dto.providers.optedOut).not.toHaveProperty("headers");
    const serialized = JSON.stringify(dto);
    for (const secret of [
      "password",
      "url-secret",
      "required-api-secret",
      "required-header-secret",
      "opt-out-api-secret",
      "opt-out-header-secret",
    ]) expect(serialized).not.toContain(secret);
  });

  test("safeConfigDTO exposes keyOptional for saved free-tier providers", () => {
    const dto = safeConfigDTO({
      ...config("127.0.0.1"),
      providers: {
        "mimo-free": {
          adapter: "mimo-free",
          baseUrl: "https://api.xiaomimimo.com/api/free-ai/openai/chat",
          authMode: "key",
          keyOptional: true,
        },
      },
    } as EpxConfig) as {
      providers: Record<string, Record<string, unknown>>;
    };

    expect(dto.providers["mimo-free"]).toMatchObject({
      adapter: "mimo-free",
      authMode: "key",
      keyOptional: true,
      hasApiKey: false,
    });
  });

  test("safeConfigDTO strips URL-embedded provider secrets", () => {
    const dto = safeConfigDTO({
      ...config("127.0.0.1"),
      providers: {
        leaky: {
          adapter: "openai-chat",
          baseUrl: "https://user:pass@example.test/v1?token=secret#frag",
          apiKey: "sk-secret-value",
        },
      },
    } as EpxConfig) as { providers: Record<string, { baseUrl: string }> };

    expect(dto.providers.leaky.baseUrl).toBe("https://example.test/v1");
    expect(JSON.stringify(dto)).not.toContain("pass");
    expect(JSON.stringify(dto)).not.toContain("secret");
  });

  test("safeConfigDTO does not echo malformed provider URLs back to the GUI", () => {
    const dto = safeConfigDTO({
      ...config("127.0.0.1"),
      providers: {
        malformed: {
          adapter: "openai-chat",
          baseUrl: "not a url with pasted-token-sk-secret",
        },
        file: {
          adapter: "openai-chat",
          baseUrl: "file:///tmp/sk-secret",
        },
      },
    } as EpxConfig) as { providers: Record<string, { baseUrl: string }> };

    expect(dto.providers.malformed.baseUrl).toBe("(invalid URL)");
    expect(dto.providers.file.baseUrl).toBe("(invalid URL)");
    expect(JSON.stringify(dto)).not.toContain("pasted-token-sk-secret");
    expect(JSON.stringify(dto)).not.toContain("/tmp/sk-secret");
  });

  test("root fallback explains missing dashboard build", () => {
    expect(rootFallbackPayload()).toMatchObject({
      status: "ok",
      service: "easyproxy",
      dashboard: { available: false },
      endpoints: {
        health: "/healthz",
        models: "/v1/models",
        responses: "/v1/responses",
        chatCompletions: "/v1/chat/completions",
        management: "/api/*",
      },
    });
  });

  test("GUI static file resolver stays inside gui/dist", () => {
    const root = join(TEST_DIR, "gui", "dist");

    expect(resolveGuiFilePath(root, "/")).toBe(join(root, "index.html"));
    expect(resolveGuiFilePath(root, "/assets/app.js")).toBe(join(root, "assets", "app.js"));
    expect(resolveGuiFilePath(root, "/../config.json")).toBeNull();
    expect(resolveGuiFilePath(root, "/%2e%2e/config.json")).toBeNull();
    expect(resolveGuiFilePath(root, "/..%2fconfig.json")).toBeNull();
    expect(resolveGuiFilePath(root, "/%00")).toBeNull();
  });

  test("/v1/models requires API auth and local Origin on non-loopback bindings", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    process.env.EASYPROXY_API_AUTH_TOKEN = "local-secret";
    saveConfig({
      port: 0,
      hostname: "0.0.0.0",
      defaultProvider: "chatgpt",
      providers: {
        chatgpt: {
          adapter: "openai-responses",
          baseUrl: "https://chatgpt.com/backend-api/codex",
          authMode: "forward",
        },
      },
    } as EpxConfig);

    const server = startServer(0);
    const modelsUrl = `http://127.0.0.1:${server.port}/v1/models`;
    try {
      const missingAuth = await fetch(modelsUrl);
      expect(missingAuth.status).toBe(401);

      const badOrigin = await fetch(modelsUrl, {
        headers: { "x-easyproxy-api-key": "local-secret", origin: "https://attacker.test" },
      });
      expect(badOrigin.status).toBe(403);

      const ok = await fetch(modelsUrl, {
        headers: { "x-easyproxy-api-key": "local-secret" },
      });
      expect(ok.status).toBe(200);
      expect(await ok.json()).toHaveProperty("data");

      const sameOrigin = await fetch(modelsUrl, {
        headers: { "x-easyproxy-api-key": "local-secret", origin: new URL(modelsUrl).origin },
      });
      expect(sameOrigin.status).toBe(200);
    } finally {
      await server.stop(true);
    }
  }, 15_000);

  test("safeConfigDTO exposes the freeTier badge flag (WP040)", async () => {
    const { safeConfigDTO } = await import("../../src/server/auth-cors");
    const dto = safeConfigDTO({
      port: 0,
      defaultProvider: "nvidia",
      providers: {
        nvidia: { adapter: "openai-chat", baseUrl: "https://integrate.api.nvidia.com/v1", freeTier: true },
        venice: { adapter: "openai-chat", baseUrl: "https://api.venice.ai/api/v1" },
      },
    } as EpxConfig) as { providers: Record<string, { freeTier?: boolean }> };
    expect(dto.providers.nvidia.freeTier).toBe(true);
    expect(dto.providers.venice.freeTier).toBeUndefined();
  });
  test("management GET rejects non-local Origin even with a valid API key", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    process.env.EASYPROXY_API_AUTH_TOKEN = "local-secret";
    saveConfig({
      ...config("0.0.0.0"),
      port: 0,
    });

    const server = startServer(0);
    try {
      const response = await fetch(`http://127.0.0.1:${server.port}/api/config`, {
        headers: managementHeaders({ origin: "https://attacker.test" }),
      });
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ error: "cross-origin request blocked" });

      const ok = await fetch(`http://127.0.0.1:${server.port}/api/config`, {
        headers: managementHeaders({ origin: `http://127.0.0.1:${server.port}` }),
      });
      expect(ok.status).toBe(200);
    } finally {
      await server.stop(true);
    }
  });

  test("/api/system/memory stays gated while /healthz exposes only bounded capability metadata (#314 WP3)", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    process.env.EASYPROXY_API_AUTH_TOKEN = "local-secret";
    saveConfig({
      ...config("0.0.0.0"),
      port: 0,
    });

    const server = startServer(0);
    try {
      const missing = await fetch(`http://127.0.0.1:${server.port}/api/system/memory`);
      expect(missing.status).toBe(401);

      const ok = await fetch(`http://127.0.0.1:${server.port}/api/system/memory`, {
        headers: managementHeaders(),
      });
      expect(ok.status).toBe(200);
      const body = await ok.json() as { rss?: number; bunVersion?: string };
      expect(body.rss).toBeGreaterThan(0);
      expect(body.bunVersion).toBe(Bun.version);

      // /healthz must NOT gain memory/runtime introspection — it is unauthenticated.
      const health = await fetch(`http://127.0.0.1:${server.port}/healthz`);
      expect(health.status).toBe(200);
      const healthBody = await health.json() as Record<string, unknown>;
      // EPX-2: the opaque Home instance id is the one identity field, present once the install
      // identity exists and always in its fixed random shape.
      if ("instanceId" in healthBody) expect(healthBody.instanceId).toMatch(/^home_[0-9a-f]{32}$/);
      expect(Object.keys(healthBody).filter(key => key !== "instanceId").sort()).toEqual([
        "asideSyncCapability",
        "guiPairCapability",
        "pid",
        "port",
        "providerReloadCapability",
        "restartCapability",
        "service",
        "status",
        "uptime",
        "version",
      ]);
      expect(healthBody.restartCapability).toBe(SYSTEM_RESTART_CAPABILITY_VERSION);
      expect(healthBody.providerReloadCapability).toBe(LOCAL_PROVIDER_RELOAD_CAPABILITY_VERSION);
      expect(healthBody.asideSyncCapability).toBe(LOCAL_ASIDE_SYNC_CAPABILITY_VERSION);
      expect(healthBody.guiPairCapability).toBe(GUI_PAIR_CAPABILITY_VERSION);
      expect("rss" in healthBody).toBe(false);
    } finally {
      await server.stop(true);
    }
  });

  test("OPTIONS preflight rejects non-local Origin before CORS headers are trusted", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    saveConfig(config("127.0.0.1"));

    const server = startServer(0);
    const loopbackOrigin = `http://127.0.0.1:${server.port}`;
    try {
      const rejected = await fetch(new URL("/api/settings", server.url), {
        method: "OPTIONS",
        headers: {
          origin: "https://attacker.test",
          "access-control-request-method": "GET",
        },
      });
      expect(rejected.status).toBe(403);

      const accepted = await fetch(new URL("/api/settings", server.url), {
        method: "OPTIONS",
        headers: {
          origin: loopbackOrigin,
          "access-control-request-method": "GET",
        },
      });
      expect(accepted.status).toBe(204);
      expect(accepted.headers.get("access-control-allow-origin")).toBe(loopbackOrigin);
      const allowedHeaders = accepted.headers.get("access-control-allow-headers") ?? "";
      expect(allowedHeaders).toContain("X-EasyProxy-GUI-Origin");
      expect(allowedHeaders).toContain("X-EasyProxy-CSRF-Token");
      expect(allowedHeaders).not.toContain("X-Unrelated-Custom-Header");
    } finally {
      await server.stop(true);
    }
  });

  test("extension allowlist gates preflight and data-plane requests by authority", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    const extensionOrigin = "chrome-extension://modkelfkcfjpgbfmnbnllalkiogfofh";
    saveConfig({
      ...config("127.0.0.1"),
      corsAllowOrigins: [extensionOrigin],
    });
    stubModelDiscoveryFor("https://api.example.test");

    const server = startServer(0);
    const modelsUrl = new URL("/v1/models", server.url);
    try {
      const preflight = await fetch(modelsUrl, {
        method: "OPTIONS",
        headers: {
          origin: extensionOrigin,
          "access-control-request-method": "GET",
        },
      });
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get("access-control-allow-origin")).toBe(extensionOrigin);

      const accepted = await fetch(modelsUrl, { headers: { origin: extensionOrigin } });
      expect(accepted.status).toBe(200);
      expect(accepted.headers.get("access-control-allow-origin")).toBe(extensionOrigin);

      const rejected = await fetch(modelsUrl, {
        headers: { origin: "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
      });
      expect(rejected.status).toBe(403);

      // The management plane shares isExtraAllowedOrigin: the configured extension gets
      // its preflight echoed, any other extension is refused before reaching /api/*.
      const managementUrl = new URL("/api/settings", server.url);
      const managementPreflight = await fetch(managementUrl, {
        method: "OPTIONS",
        headers: {
          origin: extensionOrigin,
          "access-control-request-method": "GET",
        },
      });
      expect(managementPreflight.status).toBe(204);
      expect(managementPreflight.headers.get("access-control-allow-origin")).toBe(extensionOrigin);
      expect(managementPreflight.headers.get("access-control-allow-headers")).toContain("X-EasyProxy-GUI-Origin");
      expect(managementPreflight.headers.get("access-control-allow-headers")).toContain("X-EasyProxy-CSRF-Token");

      const managementUnrelated = await fetch(managementUrl, {
        method: "OPTIONS",
        headers: {
          origin: extensionOrigin,
          "access-control-request-method": "GET",
          "access-control-request-headers": "X-Unrelated-Custom-Header",
        },
      });
      expect(managementUnrelated.status).toBe(204);
      expect(managementUnrelated.headers.get("access-control-allow-headers")).not.toContain("X-Unrelated-Custom-Header");

      const dataPlaneDynamic = await fetch(modelsUrl, {
        method: "OPTIONS",
        headers: {
          origin: extensionOrigin,
          "access-control-request-method": "GET",
          "access-control-request-headers": "X-Unrelated-Custom-Header",
        },
      });
      expect(dataPlaneDynamic.status).toBe(204);
      expect(dataPlaneDynamic.headers.get("access-control-allow-headers")).toContain("X-Unrelated-Custom-Header");

      const managementRejected = await fetch(managementUrl, {
        method: "OPTIONS",
        headers: {
          origin: "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          "access-control-request-method": "GET",
        },
      });
      expect(managementRejected.status).toBe(403);
      expect(managementRejected.headers.get("access-control-allow-origin")).not.toBe(
        "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      );
    } finally {
      await server.stop(true);
    }
  });

  test("loopback management API rejects host-header same-origin rebinding", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    saveConfig(config("127.0.0.1"));

    const server = startServer(0);
    try {
      const attackerOrigin = `http://attacker.test:${server.port}`;
      const response = await fetch(`http://127.0.0.1:${server.port}/api/config`, {
        headers: {
          host: `attacker.test:${server.port}`,
          origin: attackerOrigin,
          "x-easyproxy-api-key": configuredAdminToken() ?? "missing-admin-token",
        },
      });
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ error: "cross-origin request blocked" });
    } finally {
      await server.stop(true);
    }
  });

  describe("management CORS fixture", () => {
    beforeEach(async () => {
      managementFixture = await startManagementServerFixture(TEST_DIR, config("127.0.0.1"));
    });

    test("management CORS echoes validated loopback Origin and covers delegated codex-auth responses", async () => {
      const fixture = managementFixture!;
      const origin = `http://127.0.0.1:${fixture.server.port}`;
      await fixture.run(async () => {
        const settings = await fetch(new URL("/api/settings", fixture.server.url), {
          headers: managementHeaders({ origin }), signal: fixture.signal,
        });
        expect(settings.status).toBe(200);
        expect(settings.headers.get("access-control-allow-origin")).toBe(origin);
        expect(settings.headers.get("vary")).toContain("Origin");
        await settings.text();

        const active = await fetch(new URL("/api/codex-auth/active", fixture.server.url), {
          headers: managementHeaders({ origin }), signal: fixture.signal,
        });
        expect(active.status).toBe(200);
        expect(active.headers.get("access-control-allow-origin")).toBe(origin);
        await active.text();
      });
    });

    test("management CORS fixture cancellation settles its body and releases the real spend lease", async () => {
      const fixture = managementFixture!;
      let aborted = false;
      let settled = false;
      const entered = Promise.withResolvers<void>();
      const work = fixture.run(async () => {
        const response = abortableSseUpstream("data: pending\n\n", fixture.signal, () => { aborted = true; });
        const reading = response.text();
        entered.resolve();
        try { await reading; } finally { settled = true; }
      });
      await entered.promise;
      expect(spendLedgerOwnerSnapshot().ownership).toBe("held");
      const stopped = fixture.close();
      expect(fixture.close()).toBe(stopped);
      await stopped;
      await work;
      expect(aborted).toBe(true);
      expect(settled).toBe(true);
      expect(spendLedgerOwnerSnapshot().ownership).toBe("unheld");
    });
  });

  describe("non-loopback management fixture", () => {
    beforeEach(async () => {
      process.env.EASYPROXY_API_AUTH_TOKEN = "local-secret";
      managementFixture = await startManagementServerFixture(TEST_DIR, { ...config("0.0.0.0"), port: 0 });
    });

    test("non-loopback management API allows same-origin GUI requests with API token", async () => {
      const fixture = managementFixture!;
      const server = fixture.server;
      const origin = `http://lan.example.test:${server.port}`;
      await fixture.run(async () => {
        const missing = await fetch(`http://127.0.0.1:${server.port}/api/settings`, {
          headers: { host: `lan.example.test:${server.port}`, origin },
          signal: fixture.signal,
        });
        expect(missing.status).toBe(401);
        await missing.text();

        const ok = await fetch(`http://127.0.0.1:${server.port}/api/settings`, {
          headers: managementHeaders({ host: `lan.example.test:${server.port}`, origin }),
          signal: fixture.signal,
        });
        expect(ok.status).toBe(200);
        expect(ok.headers.get("access-control-allow-origin")).toBe(origin);
        await ok.text();
      });
    });
  });

  test("websocket upgrade rejects hostile Origin even with a valid API token", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    process.env.EASYPROXY_API_AUTH_TOKEN = "local-secret";
    saveConfig({
      ...config("0.0.0.0"),
      port: 0,
      websockets: true,
    });

    const server = startServer(0);
    try {
      const response = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = httpRequest({
          hostname: "127.0.0.1",
          port: server.port,
          path: "/v1/responses",
          method: "GET",
          headers: {
            authorization: "Bearer inbound-main-token",
            connection: "Upgrade",
            upgrade: "websocket",
            origin: "https://attacker.test",
            "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
            "sec-websocket-version": "13",
            "x-easyproxy-api-key": "local-secret",
          },
        }, incoming => {
          let body = "";
          incoming.setEncoding("utf8");
          incoming.on("data", chunk => {
            body += chunk;
          });
          incoming.on("end", () => {
            resolve({ status: incoming.statusCode ?? 0, body });
          });
        });
        req.setTimeout(5_000, () => {
          req.destroy(new Error("hostile websocket handshake timed out"));
        });
        req.on("upgrade", (incoming, socket) => {
          socket.destroy();
          resolve({ status: incoming.statusCode ?? 0, body: "" });
        });
        req.on("error", reject);
        req.end();
      });
      expect(response.status).toBe(403);
      expect(JSON.parse(response.body)).toMatchObject({
        error: { code: "origin_rejected" },
      });
    } finally {
      await server.stop(true);
    }
  });

  test("websocket upgrade returns 426 when the WS transport is disabled", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    delete process.env.EASYPROXY_API_AUTH_TOKEN;
    saveConfig({ ...config(), port: 0, websockets: false });

    const server = startServer(0);
    try {
      // codex-rs maps a connect-time 426 to a clean session-scoped HTTP fallback
      // (WebsocketStreamOutcome::FallbackToHttp) — this must NOT accept the socket.
      const response = await fetch(new URL("/v1/responses", server.url), {
        method: "GET",
        headers: {
          connection: "Upgrade",
          upgrade: "websocket",
        },
      });
      expect(response.status).toBe(426);
      expect(await response.json()).toMatchObject({
        error: { type: "upgrade_required" },
      });
    } finally {
      await server.stop(true);
    }
  });

  test("after a 426'd upgrade the same client can immediately fall back to HTTP POST", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    delete process.env.EASYPROXY_API_AUTH_TOKEN;

    const upstream = Bun.serve({
      port: 0,
      fetch() {
        return Response.json({
          id: "chatcmpl-fb", object: "chat.completion",
          choices: [{ index: 0, message: { role: "assistant", content: "http fallback ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 2, completion_tokens: 2, total_tokens: 4 },
        });
      },
    });
    saveConfig({
      port: 0, websockets: false, defaultProvider: "routed-fb",
      providers: {
        "routed-fb": { adapter: "openai-chat", baseUrl: `http://127.0.0.1:${upstream.port}/v1`, allowPrivateNetwork: true, apiKey: "key-fb-000111222333" },
      },
    } as never);

    const server = startServer(0);
    try {
      // codex-rs FallbackToHttp: the 426 must leave the connection/session fully usable for HTTP.
      const upgrade = await fetch(new URL("/v1/responses", server.url), {
        method: "GET",
        headers: { connection: "Upgrade", upgrade: "websocket" },
      });
      expect(upgrade.status).toBe(426);
      const post = await fetch(new URL("/v1/responses", server.url), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "routed-fb/some-model", input: "hello", stream: false }),
      });
      expect(post.status).toBe(200);
      const json = await post.json() as { output?: { type: string; content?: { text?: string }[] }[] };
      expect(json.output?.find(o => o.type === "message")?.content?.[0]?.text).toBe("http fallback ok");
    } finally {
      await server.stop(true);
      upstream.stop(true);
    }
  });

  test("compact v1 on a routed model propagates a summarizer failure instead of fabricating history", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    delete process.env.EASYPROXY_API_AUTH_TOKEN;

    const upstream = Bun.serve({
      port: 0,
      fetch() {
        return new Response(JSON.stringify({ error: { message: "summarizer exploded" } }), {
          status: 500, headers: { "content-type": "application/json" },
        });
      },
    });
    saveConfig({
      port: 0, defaultProvider: "routed-cmp",
      providers: {
        "routed-cmp": { adapter: "openai-chat", baseUrl: `http://127.0.0.1:${upstream.port}/v1`, allowPrivateNetwork: true, apiKey: "key-cmp-000111222333" },
      },
    } as never);

    const server = startServer(0);
    try {
      const response = await fetch(new URL("/v1/responses/compact", server.url), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "routed-cmp/some-model",
          input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "long history" }] }],
        }),
      });
      expect(response.ok).toBe(false);
      const body = await response.json() as { error?: { message?: string } };
      expect(body.error?.message ?? "").toContain("500");
    } finally {
      await server.stop(true);
      upstream.stop(true);
    }
  });

  test("unknown /v1/* paths return JSON 404, never GUI index.html", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    delete process.env.EASYPROXY_API_AUTH_TOKEN;
    saveConfig({ ...config(), port: 0 });

    const server = startServer(0);
    try {
      // Unsupported codex-rs endpoint clients (memories/*, realtime/*) must get a clean 404
      // instead of a 200 HTML page that fails serde with a confusing decode error.
      // (/v1/images/* and /v1/alpha/search are real relay routes covered by dedicated tests.)
      for (const path of ["/v1/realtime/sessions", "/v1/memories/trace_summarize"]) {
        const response = await fetch(new URL(path, server.url), { method: "POST" });
        expect(response.status).toBe(404);
        expect(response.headers.get("content-type")).toContain("application/json");
      }
    } finally {
      await server.stop(true);
    }
  });

  test("POST /v1/responses/compact on a routed model returns v1 replacement history", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    delete process.env.EASYPROXY_API_AUTH_TOKEN;

    const upstream = Bun.serve({
      port: 0,
      fetch() {
        // Anthropic non-stream response carrying the summarizer's text.
        return Response.json({
          content: [{ type: "text", text: "compact summary body" }],
          usage: { input_tokens: 10, output_tokens: 5 },
        });
      },
    });
    saveConfig({
      port: 0,
      defaultProvider: "anthropic-test",
      providers: {
        "anthropic-test": {
          adapter: "anthropic",
          baseUrl: upstream.url.toString().replace(/\/$/, ""),
          allowPrivateNetwork: true,
          apiKey: "provider-key",
          defaultModel: "claude-fable-5",
        },
      },
    } as EpxConfig);

    const server = startServer(0);
    try {
      const response = await fetch(new URL("/v1/responses/compact", server.url), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "anthropic-test/claude-fable-5",
          input: [
            { type: "message", role: "user", content: [{ type: "input_text", text: "original ask" }] },
            { type: "message", role: "assistant", content: [{ type: "output_text", text: "work done" }] },
          ],
          instructions: "base instructions",
        }),
      });
      expect(response.status).toBe(200);
      const json = await response.json() as { output: { type: string; role?: string; content?: { text: string }[] }[] };
      expect(Array.isArray(json.output)).toBe(true);
      // Retained real user message + summary user message; codex-rs installs this as history.
      expect(json.output[0]).toMatchObject({ type: "message", role: "user" });
      expect(json.output[0].content?.[0].text).toBe("original ask");
      const last = json.output[json.output.length - 1];
      expect(last.role).toBe("user");
      expect(last.content?.[0].text).toContain("compact summary body");
      // No epx1 envelope may leak into v1 output.
      expect(JSON.stringify(json)).not.toContain("epx1:");
    } finally {
      await server.stop(true);
      await upstream.stop(true);
    }
  });

  // Windows CI under the full suite can spend >1s opening WS turns and >5s on this
  // multi-server matrix; tight budgets flake as "tier websocket timeout" and cascade
  // into the next test via a late fetch restore (502 instead of the mocked 500).
  /**
   * This matrix points EASYPROXY_HOME at its own temp dir, so the service
   * installed on the developer's machine is not evidence about it.
   * See tests/helpers/owned-service-home.ts.
   */
  const inspectNativeCodexOwnership = ownedServiceHomeInspection("OpenAI option auth matrix test");

  test("OpenAI option auth matrix keeps direct, pool, and API credentials independent", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    clearThreadAccountMap();
    clearCodexUpstreamHealth();
    process.env.EASYPROXY_API_AUTH_TOKEN = "local-secret";

    const seen: Array<{ host: string; authorization: string | null; chatgptAccountId: string | null }> = [];
    const upstream = Bun.serve({
      port: 0,
      fetch(req) {
        const observed = {
          host: req.headers.get("x-test-original-host") ?? "",
          authorization: req.headers.get("authorization"),
          chatgptAccountId: req.headers.get("chatgpt-account-id"),
        };
        seen.push(observed);
        const status = observed.authorization === "Bearer caller-invalid-401"
          ? 401
          : observed.authorization === "Bearer caller-invalid-403"
            ? 403
            : observed.authorization === "Bearer caller-quota-429"
              ? 429
              : observed.authorization === "Bearer caller-transient-500"
                ? 500
                : 200;
        const quotaHeaders = observed.authorization === "Bearer caller-quota-headers"
          || observed.authorization === "Bearer caller-quota-429"
          ? {
              "x-codex-primary-used-percent": "100",
              "x-codex-primary-window-minutes": "300",
              "x-codex-primary-reset-at": "1900000000",
            }
          : observed.authorization === "Bearer caller-transient-500"
            ? { "retry-after": "0" }
            : undefined;
        return Response.json(
          { id: "resp_tier", object: "response", status: "completed", output: [] },
          { status, headers: quotaHeaders },
        );
      },
    });
    let whamRequests = 0;
    const matrixFetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const requestUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const url = new URL(requestUrl);
      if (url.hostname === "chatgpt.com" && url.pathname.startsWith("/backend-api/wham/")) {
        whamRequests += 1;
        return Promise.resolve(Response.json({ rate_limit: { primary_window: { used_percent: 10 } } }));
      }
      if (url.hostname === "chatgpt.com" || url.hostname === "api.openai.com") {
        const headers = new Headers(init?.headers);
        headers.set("x-test-original-host", url.hostname);
        const prefix = url.hostname === "chatgpt.com" ? "/backend-api/codex" : "";
        return originalGlobalFetch(new URL(`${url.pathname.slice(prefix.length)}${url.search}`, upstream.url), { ...init, headers });
      }
      return originalGlobalFetch(input, init);
    }) as typeof fetch;
    // Keep native WSS inside this HTTP fixture instead of contacting chatgpt.com.
    redirectCanonicalCodexTo(upstream.url.toString());
    globalThis.fetch = matrixFetch;
    const request = (server: ReturnType<typeof startServer>, headers?: HeadersInit, model = "gpt-test") => {
      const requestHeaders = new Headers(headers);
      requestHeaders.set("content-type", "application/json");
      requestHeaders.set("x-easyproxy-api-key", "local-secret");
      return fetch(new URL("/v1/responses", server.url), {
        method: "POST",
        headers: requestHeaders,
        body: JSON.stringify({ model, input: "hello", stream: false }),
      });
    };
    const compact = (server: ReturnType<typeof startServer>, headers?: HeadersInit, model = "gpt-test") => {
      const requestHeaders = new Headers(headers);
      requestHeaders.set("content-type", "application/json");
      requestHeaders.set("x-easyproxy-api-key", "local-secret");
      return fetch(new URL("/v1/responses/compact", server.url), {
        method: "POST",
        headers: requestHeaders,
        body: JSON.stringify({ model, input: [] }),
      });
    };
    const wsTurn = (server: ReturnType<typeof startServer>, headers?: Record<string, string>, model = "gpt-test") => {
      const url = new URL("/v1/responses", server.url);
      url.protocol = "ws:";
      const ws = new WebSocket(url, { headers: { "x-easyproxy-api-key": "local-secret", ...(headers ?? {}) } } as unknown as string[]);
      return new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("tier websocket timeout")), watchdogMs(20_000));
        ws.addEventListener("open", () => {
          ws.send(JSON.stringify({ type: "response.create", model, input: "hello" }));
        }, { once: true });
        ws.addEventListener("message", event => {
          clearTimeout(timer);
          const text = typeof event.data === "string" ? event.data : "";
          ws.close();
          resolve(text);
        }, { once: true });
        ws.addEventListener("error", () => reject(new Error("tier websocket failed")), { once: true });
      });
    };
    try {
      const directConfig = {
        port: 0,
        hostname: "0.0.0.0",
        websockets: true,
        defaultProvider: "openai",
        openaiProviderTierVersion: 2,
        providers: { openai: canonicalDirect },
        codexAccounts: [{ id: "direct-unusable", email: "pool@example.test", isMain: false }],
        activeCodexAccountId: "direct-unusable",
      } as EpxConfig;
      saveCodexAccountCredential("direct-unusable", {
        accessToken: "unusable-pool-token",
        refreshToken: "unusable-pool-refresh",
        expiresAt: Date.now() + 300_000,
        chatgptAccountId: "unusable-pool-account",
      });
      updateAccountQuota("direct-unusable", 99);
      markAccountNeedsReauth("direct-unusable");
      recordCodexUpstreamOutcome(directConfig, "direct-unusable", 429, { retryAfter: "60" });
      saveConfig(directConfig);
      const direct = startServer(0, { inspectNativeCodexOwnership });
      const directBaseline = {
        config: readFileSync(join(TEST_DIR, "config.json"), "utf8"),
        accounts: readFileSync(join(TEST_DIR, "codex-accounts.json"), "utf8"),
        quota: structuredClone(getAccountQuota("direct-unusable")),
        health: structuredClone(getCodexUpstreamHealth("direct-unusable")),
        reauth: isAccountNeedsReauth("direct-unusable"),
        active: loadConfig().activeCodexAccountId,
        whamRequests,
      };
      try {
        expect((await request(direct)).status).toBe(401);
        expect((await compact(direct)).status).toBe(401);
        expect(await wsTurn(direct)).toContain("401");
        expect(seen).toHaveLength(0);
        const directSeenStart = seen.length;
        expect((await request(direct, { authorization: "Bearer caller-codex" })).status).toBe(200);
        expect((await compact(direct, { authorization: "Bearer caller-codex" })).status).toBe(200);
        expect(await wsTurn(direct, { authorization: "Bearer caller-codex" })).toContain("resp_tier");
        expect(seen.slice(directSeenStart)).toEqual(Array.from({ length: 3 }, () => ({
          host: "chatgpt.com",
          authorization: "Bearer caller-codex",
          chatgptAccountId: null,
        })));
        expect(readFileSync(join(TEST_DIR, "config.json"), "utf8")).toBe(directBaseline.config);
        expect(readFileSync(join(TEST_DIR, "codex-accounts.json"), "utf8")).toBe(directBaseline.accounts);
        expect(getAccountQuota("direct-unusable")).toEqual(directBaseline.quota);
        expect(getCodexUpstreamHealth("direct-unusable")).toEqual(directBaseline.health);
        expect(isAccountNeedsReauth("direct-unusable")).toBe(directBaseline.reauth);
        expect(loadConfig().activeCodexAccountId).toBe(directBaseline.active);
        expect(whamRequests).toBe(directBaseline.whamRequests);
      } finally {
        await direct.stop(true);
      }

      const mainOnlyConfig = (): EpxConfig => ({
        port: 0,
        websockets: true,
        defaultProvider: "openai",
        openaiProviderTierVersion: 2,
        providers: poolProviders(),
        codexAccounts: [],
        autoSwitchThreshold: 0,
      });
      const writeMainToken = (accessToken: string) => writeFileSync(
        join(isolatedCodexHome!.path, "auth.json"),
        JSON.stringify({ tokens: { access_token: accessToken, account_id: "main-account" } }),
      );
      const expiredPayload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) - 60 })).toString("base64url");
      for (const state of ["expired", "reauth", "cooldown"] as const) {
        clearAccountNeedsReauth(MAIN_CODEX_ACCOUNT_ID);
        clearCodexUpstreamHealth();
        const cfg = mainOnlyConfig();
        writeMainToken(state === "expired" ? `header.${expiredPayload}.signature` : "opaque-live-main-token");
        saveConfig(cfg);
        const before = seen.length;
        const unusableMain = startServer(0, { inspectNativeCodexOwnership });
        try {
          await waitForNativeMainStartupGate();
          if (state === "reauth") markAccountNeedsReauth(MAIN_CODEX_ACCOUNT_ID);
          if (state === "cooldown") recordCodexUpstreamOutcome(cfg, MAIN_CODEX_ACCOUNT_ID, 429, { retryAfter: "60" });
          expect((await request(unusableMain)).status).toBe(401);
          expect((await compact(unusableMain)).status).toBe(401);
          expect(await wsTurn(unusableMain)).toContain("401");
          expect(seen).toHaveLength(before);
        } finally {
          await unusableMain.stop(true);
        }
      }
      clearAccountNeedsReauth(MAIN_CODEX_ACCOUNT_ID);
      clearCodexUpstreamHealth();
      clearAccountQuota();
      rmSync(join(isolatedCodexHome!.path, "auth.json"), { force: true });

      const nativeCallerConfig = {
        ...mainOnlyConfig(),
        hostname: "0.0.0.0",
      } as EpxConfig;
      saveConfig(nativeCallerConfig);
      const beforeNativeCaller = seen.length;
      const nativeCaller = startServer(0, { inspectNativeCodexOwnership });
      try {
        await waitForNativeMainStartupGate();

        expect((await request(nativeCaller, {
          authorization: "Bearer local-secret",
          "chatgpt-account-id": "must-not-forward",
        })).status).toBe(401);
        expect(seen).toHaveLength(beforeNativeCaller);
        writeMainToken("opaque-file-main-token");

        const fileMainBaseline = {
          reauth: isAccountNeedsReauth(MAIN_CODEX_ACCOUNT_ID),
          quota: structuredClone(getAccountQuota(MAIN_CODEX_ACCOUNT_ID)),
          health: structuredClone(getCodexUpstreamHealth(MAIN_CODEX_ACCOUNT_ID)),
          active: loadConfig().activeCodexAccountId,
        };
        const expectFileMainUnchanged = () => {
          expect(isAccountNeedsReauth(MAIN_CODEX_ACCOUNT_ID)).toBe(fileMainBaseline.reauth);
          expect(getAccountQuota(MAIN_CODEX_ACCOUNT_ID)).toEqual(fileMainBaseline.quota);
          expect(getCodexUpstreamHealth(MAIN_CODEX_ACCOUNT_ID)).toEqual(fileMainBaseline.health);
          expect(loadConfig().activeCodexAccountId).toBe(fileMainBaseline.active);
        };
        const isolatedCallerFailures = [
          ["caller-invalid-401", 401],
          ["caller-invalid-403", 403],
          ["caller-quota-429", 429],
          ["caller-transient-500", 500],
        ] as const;
        for (const [token, status] of isolatedCallerFailures) {
          const headers = {
            authorization: `Bearer ${token}`,
            "chatgpt-account-id": `${token}-account`,
          };
          expect((await request(nativeCaller, headers)).status).toBe(status);
          expect((await compact(nativeCaller, headers)).status).toBe(status);
          expect(await wsTurn(nativeCaller, headers)).toContain(String(status));
          expectFileMainUnchanged();
        }
        const quotaOnlyHeaders = {
          authorization: "Bearer caller-quota-headers",
          "chatgpt-account-id": "caller-quota-headers-account",
        };
        expect((await request(nativeCaller, quotaOnlyHeaders)).status).toBe(200);
        expect((await compact(nativeCaller, quotaOnlyHeaders)).status).toBe(200);
        expect(await wsTurn(nativeCaller, quotaOnlyHeaders)).toContain("resp_tier");
        expectFileMainUnchanged();

        markAccountNeedsReauth(MAIN_CODEX_ACCOUNT_ID);

        const nativeHeaders = {
          authorization: "Bearer caller-keyring-token",
          "chatgpt-account-id": "caller-keyring-account",
        };
        const beforeHealthyNativeCaller = seen.length;
        expect((await request(nativeCaller, nativeHeaders)).status).toBe(200);
        expect((await compact(nativeCaller, nativeHeaders)).status).toBe(200);
        expect(seen.slice(beforeHealthyNativeCaller)).toEqual(Array.from({ length: 2 }, () => ({
          host: "chatgpt.com",
          authorization: "Bearer caller-keyring-token",
          chatgptAccountId: "caller-keyring-account",
        })));
        expect(isAccountNeedsReauth(MAIN_CODEX_ACCOUNT_ID)).toBe(true);
      } finally {
        await nativeCaller.stop(true);
        clearAccountNeedsReauth(MAIN_CODEX_ACCOUNT_ID);
        rmSync(join(isolatedCodexHome!.path, "auth.json"), { force: true });
      }

      saveConfig({
        port: 0,
        hostname: "0.0.0.0",
        websockets: true,
        defaultProvider: "openai",
        openaiProviderTierVersion: 2,
        providers: poolProviders(),
        codexAccounts: [{ id: "pool-a", email: "pool@example.test", isMain: false, chatgptAccountId: "acct-pool-a" }],
        activeCodexAccountId: "pool-a",
        autoSwitchThreshold: 0,
      } as EpxConfig);
      const beforeMissingPool = seen.length;
      const missingPool = startServer(0, { inspectNativeCodexOwnership });
      try {
        expect((await request(missingPool)).status).toBe(401);
        expect((await compact(missingPool)).status).toBe(401);
        expect(await wsTurn(missingPool)).toContain("401");
        expect(seen).toHaveLength(beforeMissingPool);
      } finally {
        await missingPool.stop(true);
      }
      clearAccountNeedsReauth("pool-a");
      saveCodexAccountCredential("pool-a", {
        accessToken: "pool-access-token",
        refreshToken: "pool-refresh-token",
        expiresAt: Date.now() + 300_000,
        chatgptAccountId: "acct-pool-a",
      });
      const cooldownCfg = {
        ...poolProviders(),
      };
      recordCodexUpstreamOutcome({
        port: 0,
        defaultProvider: "openai",
        providers: cooldownCfg,
      } as EpxConfig, "pool-a", 429, { retryAfter: "60" });
      const beforeCooldown = seen.length;
      const cooledMulti = startServer(0, { inspectNativeCodexOwnership });
      try {
        expect((await compact(cooledMulti)).status).toBe(429);
        expect(seen).toHaveLength(beforeCooldown);
      } finally {
        await cooledMulti.stop(true);
      }
      clearCodexUpstreamHealth();
      const multi = startServer(0, { inspectNativeCodexOwnership });
      try {
        expect((await request(multi, { authorization: "Bearer local-secret" })).status).toBe(200);
        expect((await compact(multi, { authorization: "Bearer local-secret" })).status).toBe(200);
        expect(await wsTurn(multi, { authorization: "Bearer local-secret" })).toContain("resp_tier");
        expect(seen.at(-1)).toEqual({
          host: "chatgpt.com",
          authorization: "Bearer pool-access-token",
          chatgptAccountId: "acct-pool-a",
        });
      } finally {
        await multi.stop(true);
      }

      saveConfig({
        port: 0,
        hostname: "0.0.0.0",
        websockets: true,
        defaultProvider: "openai-apikey",
        openaiProviderTierVersion: 2,
        providers: {
          openai: { ...canonicalDirect, disabled: true },
          "openai-apikey": { adapter: "openai-responses", baseUrl: "https://api.openai.com/v1", apiKey: "sk-platform" },
        },
      } as EpxConfig);
      const api = startServer(0, { inspectNativeCodexOwnership });
      try {
        expect((await request(api, { authorization: "Bearer local-secret" }, "openai-apikey/gpt-test")).status).toBe(200);
        expect((await compact(api, { authorization: "Bearer local-secret" }, "openai-apikey/gpt-test")).status).toBe(200);
        expect(await wsTurn(api, { authorization: "Bearer local-secret" }, "openai-apikey/gpt-test")).toContain("resp_tier");
        expect(seen.at(-1)).toEqual({
          host: "api.openai.com",
          authorization: "Bearer sk-platform",
          chatgptAccountId: null,
        });
      } finally {
        await api.stop(true);
      }

      saveCodexAccountCredential("pool-b", {
        accessToken: "pool-b-access-token",
        refreshToken: "pool-b-refresh-token",
        expiresAt: Date.now() + 300_000,
        chatgptAccountId: "acct-pool-b",
      });
      saveConfig({
        port: 0,
        hostname: "0.0.0.0",
        websockets: true,
        defaultProvider: "openai",
        openaiProviderTierVersion: 2,
        providers: {
          openai: { ...canonicalDirect, codexAccountMode: "pool" },
          "openai-apikey": { adapter: "openai-responses", baseUrl: "https://api.openai.com/v1", apiKey: "sk-platform" },
        },
        codexAccounts: [
          { id: "pool-a", email: "a@example.test", isMain: false, chatgptAccountId: "acct-pool-a" },
          { id: "pool-b", email: "b@example.test", isMain: false, chatgptAccountId: "acct-pool-b" },
        ],
        activeCodexAccountId: "pool-a",
        autoSwitchThreshold: 0,
      } as EpxConfig);
      clearAccountNeedsReauth("pool-a");
      clearAccountNeedsReauth("pool-b");
      const sequential = startServer(0);
      const wsUrl = new URL("/v1/responses", sequential.url);
      wsUrl.protocol = "ws:";
      const beforeHandshake = seen.length;
      const ws = new WebSocket(wsUrl, {
        headers: {
          "x-easyproxy-api-key": "local-secret",
          authorization: "Bearer caller-codex",
        },
      } as unknown as string[]);
      const opened = new Promise<void>((resolve, reject) => {
        ws.addEventListener("open", () => resolve(), { once: true });
        ws.addEventListener("error", () => reject(new Error("sequential websocket failed to open")), { once: true });
      });
      const sendFrame = async (model: string) => {
        const before = seen.length;
        const message = new Promise<string>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error(`sequential websocket timeout: ${model}`)), watchdogMs(5_000));
          const onMessage = (event: MessageEvent) => {
            const value = typeof event.data === "string" ? event.data : "";
            if (!value.includes('"type":"response.completed"')) return;
            clearTimeout(timer);
            ws.removeEventListener("message", onMessage);
            resolve(value);
          };
          ws.addEventListener("message", onMessage);
        });
        ws.send(JSON.stringify({ type: "response.create", model, input: "hello" }));
        expect(await message).toContain("resp_tier");
        expect(seen).toHaveLength(before + 1);
      };
      try {
        await opened;
        expect(seen).toHaveLength(beforeHandshake); // handshake performs no upstream request

        await sendFrame("openai/gpt-test");
        expect(seen.at(-1)?.authorization).toBe("Bearer pool-access-token");
        expect(getTrackedCodexWebSocketCountForAccount("pool-a")).toBe(1);
        await sendFrame("openai-apikey/gpt-test");
        expect(seen.at(-1)?.authorization).toBe("Bearer sk-platform");
        expect(getTrackedCodexWebSocketCountForAccount("pool-a")).toBe(0);
        await sendFrame("openai/gpt-test");
        expect(seen.at(-1)?.authorization).toBe("Bearer pool-access-token");

        const switched = await fetch(new URL("/api/codex-auth/active", sequential.url), {
          method: "PUT",
          headers: managementHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({ accountId: "pool-b" }),
        });
        expect(switched.status).toBe(200);
        await sendFrame("openai/gpt-test");
        expect(seen.at(-1)?.authorization).toBe("Bearer pool-b-access-token");
        expect(getTrackedCodexWebSocketCountForAccount("pool-b")).toBe(1);
      } finally {
        ws.close();
        await sequential.stop(true);
      }
    } finally {
      // Only clear our mock if a later/timeout race has not already replaced it.
      // afterEach always restores originalGlobalFetch once this test settles.
      if (globalThis.fetch === matrixFetch) globalThis.fetch = originalGlobalFetch;
      await upstream.stop(true);
    }
  }, { timeout: SERVER_BUDGET_MS });

});
