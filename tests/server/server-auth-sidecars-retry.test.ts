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


describe("server local API auth (sidecars and retries)", () => {
  test("internal web-search and vision never forward a non-ChatGPT bearer as Direct sidecar auth", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    process.env.EASYPROXY_API_AUTH_TOKEN = "dedicated-x-key";
    const outbound: Array<{ url: string; authorization: string | null }> = [];
    globalThis.fetch = (async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      outbound.push({ url, authorization: new Headers(init?.headers).get("authorization") });
      return new Response("unexpected", { status: 500 });
    }) as typeof fetch;
    saveConfig({
      port: 0,
      hostname: "0.0.0.0",
      defaultProvider: "routed",
      openaiProviderTierVersion: 2,
      apiKeys: [{ id: "bearer", name: "Bearer admission", key: "bearer-admission-secret", createdAt: "2026-07-17" }],
      providers: {
        routed: {
          adapter: "openai-chat",
          baseUrl: "https://routed.example/v1",
          apiKey: "routed-key",
          noVisionModels: ["text-model"],
        },
        openai: canonicalDirect,
      },
    });
    const server = startServer(0);
    try {
      for (const authorization of [
        "Bearer bearer-admission-secret",
        "Bearer sk-provider-secret",
      ]) {
        for (const body of [
          { model: "routed/text-model", input: "search", tools: [{ type: "web_search" }] },
          {
            model: "routed/text-model",
            input: [{ type: "message", role: "user", content: [{ type: "input_image", image_url: "data:image/png;base64,aGk=" }] }],
          },
        ]) {
          const response = await originalGlobalFetch(`http://127.0.0.1:${server.port}/v1/responses`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-easyproxy-api-key": "dedicated-x-key",
              authorization,
              "chatgpt-account-id": "acct-forged",
            },
            body: JSON.stringify(body),
          });
          expect(response.status).toBe(500);
        }
      }
      expect(outbound).toHaveLength(4);
      expect(outbound.every(row => row.url.startsWith("https://routed.example/"))).toBe(true);
      expect(outbound.every(row => row.authorization === "Bearer routed-key")).toBe(true);
    } finally {
      globalThis.fetch = originalGlobalFetch;
      await server.stop(true);
    }
  });

  test("internal vision sidecar still accepts a canonical ChatGPT bearer for Direct sidecar auth", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    process.env.EASYPROXY_API_AUTH_TOKEN = "dedicated-x-key";
    const outbound: Array<{ url: string; authorization: string | null; accountId: string | null }> = [];
    globalThis.fetch = (async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      outbound.push({
        url,
        authorization: new Headers(init?.headers).get("authorization"),
        accountId: new Headers(init?.headers).get("chatgpt-account-id"),
      });
      if (url.startsWith("https://chatgpt.com/backend-api/codex")) {
        return new Response([
          `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "caption" })}`,
          "",
          "data: [DONE]",
          "",
          "",
        ].join("\n"), { headers: { "content-type": "text/event-stream" } });
      }
      return new Response(JSON.stringify({
        id: "chatcmpl-sidecar",
        object: "chat.completion",
        choices: [{ index: 0, message: { role: "assistant", content: "done" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }), { headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    saveConfig({
      port: 0,
      hostname: "0.0.0.0",
      defaultProvider: "routed",
      openaiProviderTierVersion: 2,
      providers: {
        routed: {
          adapter: "openai-chat",
          baseUrl: "https://routed.example/v1",
          apiKey: "routed-key",
          noVisionModels: ["text-model"],
        },
        openai: canonicalDirect,
      },
    });
    const server = startServer(0);
    try {
      const token = fakeChatGptJwt({ chatgpt_account_id: "acct-direct" });
      const response = await originalGlobalFetch(`http://127.0.0.1:${server.port}/v1/responses`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-easyproxy-api-key": "dedicated-x-key",
          authorization: `Bearer ${token}`,
          "chatgpt-account-id": "acct-direct",
        },
        body: JSON.stringify({
          model: "routed/text-model",
          input: [{ type: "message", role: "user", content: [{ type: "input_image", image_url: "data:image/png;base64,aGk=" }] }],
        }),
      });
      expect(response.status).toBe(200);
      const chatgptCalls = outbound.filter(row => row.url.startsWith("https://chatgpt.com/backend-api/codex"));
      expect(chatgptCalls).toHaveLength(1);
      expect(chatgptCalls.every(row => row.authorization === `Bearer ${token}`)).toBe(true);
      expect(chatgptCalls.every(row => row.accountId === "acct-direct")).toBe(true);
    } finally {
      globalThis.fetch = originalGlobalFetch;
      await server.stop(true);
    }
  });

  test("expired thread affinity returns 409 before HTTP passthrough and WS resolves auth per frame", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    clearCodexUpstreamHealth();
    clearThreadAccountMap();
    clearAccountNeedsReauth("pool-a");
    clearAccountQuota();

    let upstreamRequests = 0;
    const upstream = Bun.serve({
      port: 0,
      fetch() {
        upstreamRequests += 1;
        return Response.json({ id: "resp_test", object: "response", status: "completed", output: [] });
      },
    });
    redirectCanonicalCodexTo(upstream.url.toString());
    const now = 1_800_000_000_000;
    saveConfig({
      port: 0,
      defaultProvider: "openai",
      openaiProviderTierVersion: 2,
      websockets: true,
      providers: poolProviders(),
      codexAccounts: [
        { id: "main", email: "main@example.test", isMain: true },
        { id: "pool-a", email: "pool@example.test", isMain: false, chatgptAccountId: "acct-pool-a" },
      ],
      activeCodexAccountId: "pool-a",
    } as EpxConfig);
    saveCodexAccountCredential("pool-a", {
      accessToken: "pool-access-token",
      refreshToken: "pool-refresh-token",
      expiresAt: now + CODEX_THREAD_AFFINITY_IDLE_TTL_MS + 10 * 60_000,
      chatgptAccountId: "acct-pool-a",
    });
    const originalNow = Date.now;
    // Pin the clock BEFORE startServer, not after. `startServer` returns synchronously but
    // arms an async pool-quota prime (src/server/index.ts:2054-2064) that outlives its
    // return, and that prime decides staleness with `Date.now() - quota.updatedAt >=
    // POOL_CACHE_TTL` (src/codex/auth-api.ts:1334-1337), where a MISSING entry is stale too.
    // Seeding the quota after the pin is what actually keeps the prime quiet: a seed written
    // before the pin stamps `updatedAt` with the real clock, which reads as months of cache
    // age against this 2027 `now` and sends the prime off to fetch and rotate the credential
    // out from under the assertions.
    Date.now = () => now;
    updateAccountQuota("pool-a", 10, 5);
    const server = startServer(0);
    try {
      for (const threadId of ["expired-http", "expired-compact", "expired-ws"]) {
        const response = await fetch(new URL("/v1/responses", server.url), {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: "Bearer inbound-main-token",
            "x-codex-parent-thread-id": threadId,
          },
          body: JSON.stringify({ model: "gpt-test", input: "hello", stream: false }),
        });
        expect(response.status).toBe(200);
      }
      expect(upstreamRequests).toBe(3);

      Date.now = () => now + CODEX_THREAD_AFFINITY_IDLE_TTL_MS + 1;
      const httpResponse = await fetch(new URL("/v1/responses", server.url), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer inbound-main-token",
          "x-codex-parent-thread-id": "expired-compact",
        },
        body: JSON.stringify({ model: "gpt-test", input: "hello", stream: false }),
      });
      expect(httpResponse.status).toBe(409);

      const compactResponse = await fetch(new URL("/v1/responses/compact", server.url), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer inbound-main-token",
          "x-codex-parent-thread-id": "expired-http",
        },
        body: JSON.stringify({ model: "gpt-test", input: [] }),
      });
      expect(compactResponse.status).toBe(409);

      const wsUrl = new URL("/v1/responses", server.url);
      wsUrl.protocol = "ws:";
      const ws = new WebSocket(wsUrl, {
        headers: {
          authorization: "Bearer inbound-main-token",
          "x-codex-parent-thread-id": "expired-ws",
        },
      } as unknown as string[]);
      const wsFailure = new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("websocket affinity timeout")), watchdogMs(1000));
        ws.addEventListener("open", () => {
          ws.send(JSON.stringify({ type: "response.create", model: "gpt-test", input: "hello" }));
        }, { once: true });
        ws.addEventListener("message", event => {
          const text = typeof event.data === "string" ? event.data : "";
          if (!text.includes("409") && !text.includes("affinity")) return;
          clearTimeout(timer);
          resolve(text);
          ws.close();
        });
        ws.addEventListener("error", () => reject(new Error("websocket failed to open")), { once: true });
      });
      expect(await wsFailure).toContain("409");
      expect(upstreamRequests).toBe(3);
    } finally {
      Date.now = originalNow;
      await server.stop(true);
      await upstream.stop(true);
    }
  });

  test("websocket passthrough refreshes pool auth for each response.create turn", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    clearCodexUpstreamHealth();
    clearThreadAccountMap();
    clearAccountNeedsReauth("pool-a");

    const seenAuth: Array<string | null> = [];
    const upstream = Bun.serve({
      port: 0,
      fetch(req) {
        seenAuth.push(req.headers.get("authorization"));
        return new Response(
          'event: response.completed\ndata: {"type":"response.completed","response":{"id":"r","status":"completed","output":[]}}\n\n',
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    redirectCanonicalCodexTo(upstream.url.toString());
    const now = 1_800_000_000_000;
    saveConfig({
      port: 0,
      defaultProvider: "openai",
      openaiProviderTierVersion: 2,
      websockets: true,
      providers: poolProviders(),
      codexAccounts: [
        { id: "main", email: "main@example.test", isMain: true },
        { id: "pool-a", email: "pool@example.test", isMain: false, chatgptAccountId: "acct-pool-a" },
      ],
      codexAccountNamespaces: { "ws-refresh": "pool-a" },
      activeCodexAccountId: "pool-a",
    } as EpxConfig);
    const originalNow = Date.now;
    const originalFetch = globalThis.fetch;
    // Both the clock and the fetch stub go up before `startServer`. The async pool-quota
    // prime it arms (src/server/index.ts:2054-2064) reads the clock AND fetches, so leaving
    // either real for the width of two dynamic `import()` resolutions is what made this test
    // fail on loaded CI runners while passing locally: the prime judged `pool-a` stale
    // against a 2027 clock versus a `updatedAt` stamped in real time, then refreshed the
    // credential before the first turn was served — so `seenAuth[0]` was already the new
    // token. The failure diff was always the first element, never the second.
    Date.now = () => now;
    // Seed the credential and quota AFTER the clock is pinned.
    //
    // Both writes stamp real time when they run before the pin: `updateAccountQuota` sets
    // `updatedAt: Date.now()`, and `saveCodexAccountCredential` sets `replacedAt`. The
    // startup pool-quota prime then compares those stamps
    // against this 2027 `now` and judges stale — so it refreshes the credential before the
    // first turn is served and `seenAuth[0]` is already the new token. Pinning the clock
    // and the fetch stub first (#3139) closed the window for the prime's own reads, but not
    // for a timestamp written before either was in place, which is why this kept flaking on
    // loaded runners after that fix.
    saveCodexAccountCredential("pool-a", {
      accessToken: "old-access-token",
      refreshToken: "old-refresh-token",
      expiresAt: now + 120_000,
      chatgptAccountId: "acct-pool-a",
    });
    updateAccountQuota("pool-a", 10, 5);
    globalThis.fetch = (async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url === "https://auth.openai.com/oauth/token") {
          return new Response(JSON.stringify({
            access_token: "new-access-token",
            refresh_token: "new-refresh-token",
            expires_in: 3600,
          }), { status: 200 });
        }
        return originalFetch(input, init);
    }) as typeof fetch;
    const server = startServer(0);
    const wsUrl = new URL("/v1/responses", server.url);
    wsUrl.protocol = "ws:";
    try {
      const ws = new WebSocket(wsUrl);
      const waitForOpen = new Promise<void>((resolve, reject) => {
        ws.addEventListener("open", () => resolve(), { once: true });
        ws.addEventListener("error", () => reject(new Error("websocket failed to open")), { once: true });
      });
      const waitForTerminal = () => new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("websocket terminal timeout")), watchdogMs(1000));
        const onMessage = (event: MessageEvent) => {
          const text = typeof event.data === "string" ? event.data : "";
          if (text.includes('"type":"response.completed"')) {
            clearTimeout(timer);
            ws.removeEventListener("message", onMessage);
            resolve();
          }
        };
        ws.addEventListener("message", onMessage);
      });

      await waitForOpen;
      ws.send(JSON.stringify({ type: "response.create", model: "ws-refresh/gpt-test", input: "hello" }));
      await waitForTerminal();
      Date.now = () => now + 180_000;
      ws.send(JSON.stringify({ type: "response.create", model: "ws-refresh/gpt-test", input: "again" }));
      await waitForTerminal();
      ws.close();

      expect(seenAuth).toEqual(["Bearer old-access-token", "Bearer new-access-token"]);
      const logs = logsFromApiBody(await fetch(new URL("/api/logs?tail=2", server.url), { headers: managementHeaders() }).then(r => r.json()));
      expect(logs.map(entry => entry.status)).toEqual([200, 200]);
    } finally {
      Date.now = originalNow;
      globalThis.fetch = originalFetch;
      await server.stop(true);
      await upstream.stop(true);
    }
  });

  test("websocket routed adapter records completed usage in request logs", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;

    const upstream = Bun.serve({
      port: 0,
      fetch() {
        return new Response([
          'event: message_start\n',
          'data: {"type":"message_start","message":{"usage":{"input_tokens":20,"cache_read_input_tokens":3,"cache_creation_input_tokens":2}}}\n\n',
          'event: content_block_delta\n',
          'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"hi"}}\n\n',
          'event: message_delta\n',
          'data: {"type":"message_delta","usage":{"output_tokens":4}}\n\n',
          'event: message_stop\n',
          'data: {"type":"message_stop"}\n\n',
        ].join(""), { headers: { "content-type": "text/event-stream" } });
      },
    });
    saveConfig({
      port: 0,
      defaultProvider: "anthropic-test",
      websockets: true,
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
    const wsUrl = new URL("/v1/responses", server.url);
    wsUrl.protocol = "ws:";
    try {
      const ws = new WebSocket(wsUrl);
      const waitForOpen = new Promise<void>((resolve, reject) => {
        ws.addEventListener("open", () => resolve(), { once: true });
        ws.addEventListener("error", () => reject(new Error("websocket failed to open")), { once: true });
      });
      const waitForTerminal = () => new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("websocket terminal timeout")), watchdogMs(1000));
        const onMessage = (event: MessageEvent) => {
          const text = typeof event.data === "string" ? event.data : "";
          if (text.includes('"type":"response.completed"')) {
            clearTimeout(timer);
            ws.removeEventListener("message", onMessage);
            resolve();
          }
        };
        ws.addEventListener("message", onMessage);
      });

      await waitForOpen;
      ws.send(JSON.stringify({ type: "response.create", model: "anthropic-test/claude-fable-5", input: "hello" }));
      await waitForTerminal();
      ws.close();

      const logs = logsFromApiBody(await fetch(new URL("/api/logs?tail=1", server.url), { headers: managementHeaders() }).then(r => r.json()));
      expect(logs.at(-1)).toMatchObject({
        status: 200,
        terminalStatus: "completed",
        closeReason: "terminal",
        usageStatus: "reported",
        // inputTokens (25) is already inclusive of cache read (3) + write (2); total = 25 + 4
        totalTokens: 29,
        usage: {
          inputTokens: 25,
          outputTokens: 4,
          cachedInputTokens: 3,
          cacheCreationInputTokens: 2,
        },
      });
    } finally {
      await server.stop(true);
      await upstream.stop(true);
    }
  });

  test("Activation A: allow-listed 400 retries once on another eligible pool account", async () => {
    setDebugSettings({ debug: true });
    const harness = await startPoolRetryHarness(accountId => accountId === "acct-pool-a"
      ? rejectionResponse(unsupportedModelBody())
      : Response.json({ id: "retry-success", status: "completed", output: [] }));
    try {
      const response = await harness.request();
      expect(response.status).toBe(200);
      expect((await response.json() as { id: string }).id).toBe("retry-success");
      expect(harness.dispatches).toEqual(["acct-pool-a", "acct-pool-b"]);
      expect(getCodexUpstreamHealth("pool-a")).toBeNull();
      expect(getCodexUpstreamHealth("pool-b")).toBeNull();
      expect(harness.config.activeCodexAccountId).toBe("pool-a");
      const affinity = getDebugLogEntries()
        .map(entry => entry.line)
        .filter(line => line.startsWith("[epx:codex:affinity] "))
        .map(line => JSON.parse(line.slice("[epx:codex:affinity] ".length)) as {
          status: number;
          authKind: string;
          credentialSubstituted: boolean;
        });
      expect(affinity).toEqual([
        expect.objectContaining({ status: 400, authKind: "pool", credentialSubstituted: true }),
        expect.objectContaining({ status: 200, authKind: "pool", credentialSubstituted: true }),
      ]);
    } finally {
      await stopPoolRetryHarness(harness);
    }
  });

  test("Astra error-envelope refusal recovers once and avoids the refused account next turn", async () => {
    const model = "gpt-6-astra";
    const body = JSON.stringify({ error: { type: "invalid_request_error", code: "invalid_request_error",
      message: `The '${model}' model is not supported when using Codex with a ChatGPT account.` } });
    const harness = await startPoolRetryHarness(accountId => accountId === "acct-pool-a"
      ? rejectionResponse(body)
      : Response.json({ id: "alternate-success", status: "completed", output: [] }));
    try {
      const first = await harness.request({ model });
      expect(first.status).toBe(200);
      expect((await first.json() as { id: string }).id).toBe("alternate-success");
      expect(harness.dispatches).toEqual(["acct-pool-a", "acct-pool-b"]);
      const next = await harness.request({ model });
      expect(next.status).toBe(200);
      await next.text();
      expect(harness.dispatches).toEqual(["acct-pool-a", "acct-pool-b", "acct-pool-b"]);
      expect(harness.config.activeCodexAccountId).toBe("pool-a");
    } finally { await stopPoolRetryHarness(harness); }
  });

  test("Astra error-envelope refusal can recover to the request-owned main account", async () => {
    const model = "gpt-6-astra";
    const body = JSON.stringify({ error: { type: "invalid_request_error",
      message: `The '${model}' model is not supported when using Codex with a ChatGPT account.` } });
    const seen: Array<{ account: string; authorization: string | null }> = [];
    const harness = await startPoolRetryHarness((account, request) => {
      seen.push({ account, authorization: request.headers.get("authorization") });
      return account === "acct-pool-a" ? rejectionResponse(body)
        : Response.json({ id: "main-success", status: "completed", output: [] });
    }, { secondAccount: false });
    try {
      const response = await harness.request({ model, headers: { "chatgpt-account-id": "acct-caller-main" } });
      expect(response.status).toBe(200);
      expect((await response.json() as { id: string }).id).toBe("main-success");
      expect(seen).toEqual([
        { account: "acct-pool-a", authorization: "Bearer pool-a-token" },
        { account: "acct-caller-main", authorization: "Bearer inbound-token" },
      ]);
      expect(loadConfig().activeCodexAccountId).toBe("pool-a");
    } finally { await stopPoolRetryHarness(harness); }
  });

  test("Astra error-envelope recovery still stops after one refused alternate", async () => {
    const model = "gpt-6-astra";
    const body = JSON.stringify({ error: { type: "invalid_request_error",
      message: `The '${model}' model is not supported when using Codex with a ChatGPT account.` } });
    const harness = await startPoolRetryHarness(() => rejectionResponse(body));
    try {
      await expectOriginal400(await harness.request({ model }), body);
      expect(harness.dispatches).toEqual(["acct-pool-a", "acct-pool-b"]);
    } finally { await stopPoolRetryHarness(harness); }
  });

  test("#2097: account-gated model selection skips an unentitled active Pool account", async () => {
    const model = "gpt-daybreak-blue-latest";
    const harness = await startPoolRetryHarness(
      accountId => Response.json({ id: accountId, status: "completed", output: [] }),
      {
        modelRosterByAccount: {
          "acct-pool-a": ["gpt-5.6-sol"],
          "acct-pool-b": ["gpt-5.6-sol", model],
        },
      },
    );
    try {
      const response = await harness.request({ model });
      expect(response.status).toBe(200);
      expect((await response.json() as { id: string }).id).toBe("acct-pool-b");
      expect(harness.dispatches).toEqual(["acct-pool-b"]);
    } finally {
      await stopPoolRetryHarness(harness);
    }
  });

  test("#2097: Daybreak keeps its entitlement identity but uses the stable wire model", async () => {
    const model = "gpt-daybreak-blue-latest";
    let upstreamBody: Record<string, unknown> | undefined;
    const harness = await startPoolRetryHarness(
      async (_accountId, request) => {
        upstreamBody = await request.json() as Record<string, unknown>;
        return Response.json(
          { id: "canonical-wire-success", status: "completed", output: [], usage: { input_tokens: 1000, output_tokens: 100 } },
          { headers: { "openai-model": "gpt-5.6-sol" } },
        );
      },
      {
        secondAccount: false,
        modelRosterByAccount: { "acct-pool-a": ["gpt-5.6-sol", model] },
      },
    );
    try {
      const response = await harness.request({
        model,
        extraBody: { prompt_cache_retention: "24h" },
      });
      expect(response.status).toBe(200);
      expect(upstreamBody?.model).toBe("gpt-5.6-sol");
      expect(upstreamBody).not.toHaveProperty("prompt_cache_retention");
      expect(harness.dispatches).toEqual(["acct-pool-a"]);

      const logs = logsFromApiBody(await fetch(new URL("/api/logs?tail=1", harness.server.url), { headers: managementHeaders() }).then(r => r.json()));
      expect(logs.at(-1)).toMatchObject({
        model: "gpt-daybreak-blue-latest",
        status: 200,
      });
      expect(logs.at(-1)?.resolvedModel).toBeUndefined();
      expect(logs.at(-1)?.displayMetrics?.cost?.kind).toBe("value");
    } finally {
      await stopPoolRetryHarness(harness);
    }
  });

  test("#2097: Daybreak compact uses the stable wire model without retention", async () => {
    const model = "gpt-daybreak-blue-latest";
    let upstreamBody: Record<string, unknown> | undefined;
    let upstreamUrl = "";
    const harness = await startPoolRetryHarness(
      async (_accountId, request) => {
        upstreamUrl = request.url;
        upstreamBody = await request.json() as Record<string, unknown>;
        return new Response([
          'event: response.output_item.done',
          'data: {"type":"response.output_item.done","output_index":0,"item":{"type":"compaction","encrypted_content":"gAAAAAB-test-opaque"}}',
          '',
          'event: response.completed',
          'data: {"type":"response.completed","response":{"status":"completed","output":[]}}',
          '',
          'data: [DONE]',
          '',
        ].join("\n"), {
          headers: { "content-type": "text/event-stream" },
        });
      },
      {
        secondAccount: false,
        modelRosterByAccount: { "acct-pool-a": ["gpt-5.6-sol", model] },
      },
    );
    try {
      const response = await harness.request({
        model,
        path: "/v1/responses/compact",
        extraBody: { prompt_cache_retention: "24h" },
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        output: [{ type: "compaction", encrypted_content: "gAAAAAB-test-opaque" }],
      });
      expect(upstreamUrl).toEndWith("/responses");
      expect(upstreamBody?.model).toBe("gpt-5.6-sol");
      expect(upstreamBody?.stream).toBe(true);
      expect(upstreamBody).not.toHaveProperty("prompt_cache_retention");
      expect(harness.dispatches).toEqual(["acct-pool-a"]);
    } finally {
      await stopPoolRetryHarness(harness);
    }
    // Same budget as the other harness cases in this file: this one starts a real server and
    // was left on Bun's 5s default, so it timed out at 5003ms under full-suite parallel load
    // while passing 3/3 in isolation on two machines. A server-backed case measured against a
    // default meant for pure unit tests is a load flake, not a signal.
  }, { timeout: SERVER_BUDGET_MS });

  test("#2097: a confirmed entitled account survives two transient unsupported-model 400s in place", async () => {
    const model = "gpt-daybreak-blue-latest";
    let attempts = 0;
    const harness = await startPoolRetryHarness(
      () => ++attempts <= 2
        ? rejectionResponse(unsupportedModelBody(model))
        : Response.json({ id: "same-account-success", status: "completed", output: [] }),
      {
        secondAccount: false,
        modelRosterByAccount: { "acct-pool-a": ["gpt-5.6-sol", model] },
      },
    );
    try {
      const response = await harness.request({ model });
      expect(response.status).toBe(200);
      expect((await response.json() as { id: string }).id).toBe("same-account-success");
      expect(harness.dispatches).toEqual(["acct-pool-a", "acct-pool-a", "acct-pool-a"]);
    } finally {
      await stopPoolRetryHarness(harness);
    }
  });

  test("#2097: an exact account-gated selector may retry only its confirmed account in place", async () => {
    const model = "gpt-daybreak-blue-latest";
    let attempts = 0;
    const harness = await startPoolRetryHarness(
      () => ++attempts <= 2
        ? rejectionResponse(unsupportedModelBody(model))
        : Response.json({ id: "same-exact-account-success", status: "completed", output: [] }),
      {
        accountMode: "direct",
        activeAccountId: "pool-b",
        accountNamespaces: { side: "pool-a" },
        modelRosterByAccount: { "acct-pool-a": ["gpt-5.6-sol", model] },
      },
    );
    try {
      const response = await harness.request({ model: `side/${model}`, callerBearer: false });
      expect(response.status).toBe(200);
      expect((await response.json() as { id: string }).id).toBe("same-exact-account-success");
      expect(harness.dispatches).toEqual(["acct-pool-a", "acct-pool-a", "acct-pool-a"]);
      expect(loadConfig().activeCodexAccountId).toBe("pool-b");
    } finally {
      await stopPoolRetryHarness(harness);
    }
  });

  test("#2097: repeated gated-model rejection remains bounded at eight total sends", async () => {
    const model = "gpt-daybreak-blue-latest";
    const body = unsupportedModelBody(model);
    const harness = await startPoolRetryHarness(
      () => rejectionResponse(body),
      {
        secondAccount: false,
        modelRosterByAccount: { "acct-pool-a": ["gpt-5.6-sol", model] },
      },
    );
    try {
      const response = await harness.request({ model });
      expect(response.status).toBe(400);
      expect(await response.text()).toBe(body);
      expect(harness.dispatches).toEqual(Array(8).fill("acct-pool-a"));
    } finally {
      await stopPoolRetryHarness(harness);
    }
  });

  test("an explicit five-send cap includes the initial sends and gated-model recovery", async () => {
    const model = "gpt-daybreak-blue-latest";
    const body = unsupportedModelBody(model);
    let sends = 0;
    const harness = await startPoolRetryHarness(
      () => ++sends <= 2
        ? Response.json({ error: { code: "server_is_overloaded" } }, { status: 503, headers: { "Retry-After": "0" } })
        : rejectionResponse(body),
      {
        secondAccount: false,
        modelRosterByAccount: { "acct-pool-a": ["gpt-5.6-sol", model] },
        transientRetryAttempts: 5,
      },
    );
    try {
      const response = await harness.request({ model });
      expect(response.status).toBe(400);
      expect(await response.text()).toBe(body);
      expect(harness.dispatches).toEqual(Array(5).fill("acct-pool-a"));
    } finally {
      await stopPoolRetryHarness(harness);
    }
  });

  test("an explicit one-send cap preserves a Pool quota refusal without rotating", async () => {
    const refusal = { error: { code: "usage_limit_reached", message: "Usage limit reached" } };
    const harness = await startPoolRetryHarness(account => account === "acct-pool-a"
      ? Response.json(refusal, { status: 429, headers: { "Retry-After": "600" } })
      : Response.json({ id: "alternate", status: "completed", output: [] }), { transientRetryAttempts: 1 });
    try {
      const response = await harness.request();
      expect(harness.dispatches).toEqual(["acct-pool-a"]);
      expect(response.status).toBe(429);
      expect(await response.json()).toEqual(refusal);
    } finally {
      await stopPoolRetryHarness(harness);
    }
  });

  test("an explicit one-send cap preserves a Pool 401 without replaying the request", async () => {
    const refusal = { error: { code: "invalid_token", message: "Credential rejected" } };
    const harness = await startPoolRetryHarness(() => Response.json(refusal, { status: 401 }),
      { transientRetryAttempts: 1 });
    try {
      const response = await harness.request();
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual(refusal);
      expect(harness.dispatches).toEqual(["acct-pool-a"]);
    } finally {
      await stopPoolRetryHarness(harness);
    }
  });

  test("#2097: an account-gated model with no confirmed grant fails before upstream dispatch", async () => {
    const model = "gpt-daybreak-blue-latest";
    const harness = await startPoolRetryHarness(
      () => Response.json({ id: "must-not-dispatch" }),
      {
        modelRosterByAccount: {
          "acct-pool-a": ["gpt-5.6-sol"],
          "acct-pool-b": ["gpt-5.6-sol"],
        },
      },
    );
    try {
      const response = await harness.request({ model });
      // No roster carries this model, so the failure is an unsupported selection rather than a
      // credential problem: 400 invalid_request_error, not the 401 invalid_api_key this used to
      // report. What the case actually pins is the empty dispatch list below.
      expect(response.status).toBe(400);
      expect(await response.text()).toContain("No eligible Codex account supports this model");
      expect(harness.dispatches).toEqual([]);
    } finally {
      await stopPoolRetryHarness(harness);
    }
  });

  test.each([400, 402, 429])("exact account selector preserves the original %d without switching accounts", async status => {
    const body = status === 400
      ? unsupportedModelBody()
      : JSON.stringify({ error: { message: "rate limited" } });
    const harness = await startPoolRetryHarness(() => new Response(body, {
      status,
      headers: {
        "content-type": "application/json",
        "x-exact-response": "original",
        ...(status === 400 ? {} : { "retry-after": "60" }),
      },
    }), {
      accountMode: "direct",
      activeAccountId: "pool-b",
      accountNamespaces: { side: "pool-a" },
    });
    try {
      const response = await harness.request({ model: `side/${POOL_RETRY_MODEL}`, callerBearer: false });
      expect(response.status).toBe(status);
      expect(response.headers.get("x-exact-response")).toBe("original");
      expect(await response.text()).toBe(body);
      expect(harness.dispatches).toEqual(["acct-pool-a"]);
      expect(loadConfig().activeCodexAccountId).toBe("pool-b");
      if (status !== 400) {
        const cooldown = await (await harness.request({ model: `side/${POOL_RETRY_MODEL}`, callerBearer: false })).text();
        expect(cooldown).toContain("selector (side)");
        expect(cooldown).not.toContain("pool-a");
        expect(harness.dispatches).toEqual(["acct-pool-a"]);
      }

      const entry = getRequestLogEntries().findLast(log => log.requestedModel === `side/${POOL_RETRY_MODEL}`);
      expect(entry?.provider).toBe("openai-side");
      const serialized = JSON.stringify(entry);
      for (const privateValue of ["pool-a", "acct-pool-a", "pool-a-token", "pool-a-refresh"]) {
        expect(serialized).not.toContain(privateValue);
      }
    } finally {
      await stopPoolRetryHarness(harness);
    }
  });

  test("inline vision sidecar preserves an exact account binding", async () => {
    const caption = "caption from the exact account";
    const imageBytes = "ZXhhY3QtYWNjb3VudC1pbWFnZQ==";
    const upstreamBodies: string[] = [];
    const authorizationHeaders: Array<string | null> = [];
    const harness = await startPoolRetryHarness(async (_accountId, request) => {
      authorizationHeaders.push(request.headers.get("authorization"));
      upstreamBodies.push(await request.text());
      if (upstreamBodies.length === 1) {
        return new Response([
          `data: ${JSON.stringify({ type: "response.output_text.delta", delta: caption })}`,
          "",
          "data: [DONE]",
          "",
          "",
        ].join("\n"), { headers: { "content-type": "text/event-stream" } });
      }
      return Response.json({ id: "exact-vision", status: "completed", output: [] });
    }, {
      activeAccountId: "pool-b",
      accountNamespaces: { side: "pool-a" },
      noVisionModels: [POOL_RETRY_MODEL],
    });
    try {
      const response = await originalGlobalFetch(new URL("/v1/responses", harness.server.url), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: `side/${POOL_RETRY_MODEL}`,
          stream: false,
          input: [{
            type: "message",
            role: "user",
            content: [{ type: "input_image", image_url: `data:image/png;base64,${imageBytes}` }],
          }],
        }),
      });

      expect(response.status).toBe(200);
      expect(harness.dispatches).toEqual(["acct-pool-a", "acct-pool-a"]);
      expect(authorizationHeaders).toEqual(["Bearer pool-a-token", "Bearer pool-a-token"]);
      expect(upstreamBodies).toHaveLength(2);
      expect(upstreamBodies[0]).toContain(imageBytes);
      expect(JSON.parse(upstreamBodies[0]) as { model?: string }).not.toMatchObject({ model: POOL_RETRY_MODEL });
      expect(JSON.parse(upstreamBodies[1]) as { model?: string }).toMatchObject({ model: POOL_RETRY_MODEL });
      expect(loadConfig().activeCodexAccountId).toBe("pool-b");
    } finally {
      await stopPoolRetryHarness(harness);
    }
  });

  test("shared quota cooldown blocks exact-account requests before inline vision dispatch", async () => {
    const sidecarModel = "gpt-5.6-sol";
    const upstreamModels: string[] = [];
    const harness = await startPoolRetryHarness(async (_accountId, request) => {
      const body = await request.json() as { model?: string };
      upstreamModels.push(body.model ?? "missing");
      if (body.model === sidecarModel) {
        return new Response([
          `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "unexpected sidecar dispatch" })}`,
          "",
          "data: [DONE]",
          "",
          "",
        ].join("\n"), { headers: { "content-type": "text/event-stream" } });
      }
      return Response.json({ id: "exact-vision-cooldown", status: "completed", output: [] });
    }, {
      activeAccountId: "pool-b",
      accountNamespaces: { side: "pool-a" },
      noVisionModels: [POOL_RETRY_MODEL],
      visionSidecarModel: sidecarModel,
    });
    try {
      const now = Date.now();
      recordCodexUpstreamOutcome(harness.config, "pool-a", 429, {
        now,
        resetAt: now + 60_000,
        modelId: sidecarModel,
        fixedAccount: true,
      });

      const response = await originalGlobalFetch(new URL("/v1/responses", harness.server.url), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: `side/${POOL_RETRY_MODEL}`,
          stream: false,
          input: [{
            type: "message",
            role: "user",
            content: [{ type: "input_image", image_url: "data:image/png;base64,Y29vbGRvd24=" }],
          }],
        }),
      });

      expect(response.status).toBe(429);
      expect(harness.dispatches).toEqual([]);
      expect(upstreamModels).toEqual([]);
      expect(loadConfig().activeCodexAccountId).toBe("pool-b");
    } finally {
      await stopPoolRetryHarness(harness);
    }
  });

  test("compact and WebSocket transports preserve an exact account binding", async () => {
    const wireModels: string[] = [];
    const authorizationHeaders: string[] = [];
    const harness = await startPoolRetryHarness(async (_accountId, request) => {
      const body = await request.json() as { model?: string };
      wireModels.push(body.model ?? "missing");
      authorizationHeaders.push(request.headers.get("authorization") ?? "missing");
      if (request.url.endsWith("/responses/compact")) {
        return Response.json({ output: [] });
      }
      return new Response(
        'event: response.completed\ndata: {"type":"response.completed","response":{"id":"exact-ws","status":"completed","output":[]}}\n\n',
        { headers: { "content-type": "text/event-stream" } },
      );
    }, {
      accountMode: "direct",
      activeAccountId: "pool-b",
      accountNamespaces: { side: "pool-a" },
      websockets: true,
      forwardApiKey: "configured-forward-key",
    });
    let ws: WebSocket | undefined;
    try {
      const compact = await harness.request({
        model: `side/${POOL_RETRY_MODEL}`,
        path: "/v1/responses/compact",
        callerBearer: false,
      });
      expect(compact.status).toBe(200);
      expect(authorizationHeaders).toEqual(["Bearer pool-a-token"]);

      const wsUrl = new URL("/v1/responses", harness.server.url);
      wsUrl.protocol = "ws:";
      ws = new WebSocket(wsUrl);
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("exact websocket timed out")),
          INTERNAL_DEADLINE_MS,
        );
        ws.addEventListener("open", () => {
          ws.send(JSON.stringify({ type: "response.create", model: `side/${POOL_RETRY_MODEL}`, input: "hello" }));
        }, { once: true });
        ws.addEventListener("message", event => {
          if (!String(event.data).includes("response.completed")) return;
          clearTimeout(timer);
          resolve();
        });
        ws.addEventListener("error", () => reject(new Error("exact websocket failed")), { once: true });
      });

      expect(harness.dispatches).toEqual(["acct-pool-a", "acct-pool-a"]);
      expect(authorizationHeaders).toEqual(["Bearer pool-a-token", "Bearer pool-a-token"]);
      expect(wireModels).toEqual([POOL_RETRY_MODEL, POOL_RETRY_MODEL]);
      expect(loadConfig().activeCodexAccountId).toBe("pool-b");
    } finally {
      ws?.close();
      await stopPoolRetryHarness(harness);
    }
  }, { timeout: SERVER_BUDGET_MS });

  test("translated Chat Completions and Claude Messages preserve an exact account binding", async () => {
    const wireModels: string[] = [];
    const authorizationHeaders: string[] = [];
    const harness = await startPoolRetryHarness(async (_accountId, request) => {
      const body = await request.json() as { model?: string };
      wireModels.push(body.model ?? "missing");
      authorizationHeaders.push(request.headers.get("authorization") ?? "missing");
      return Response.json({
        id: "resp_exact_translated",
        object: "response",
        status: "completed",
        model: POOL_RETRY_MODEL,
        output: [{
          id: "msg_exact_translated",
          type: "message",
          status: "completed",
          role: "assistant",
          content: [{ type: "output_text", text: "ok", annotations: [] }],
        }],
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      });
    }, {
      accountMode: "direct",
      activeAccountId: "pool-b",
      accountNamespaces: { side: "pool-a" },
    });
    try {
      const cases = [
        {
          path: "/v1/chat/completions",
          headers: {},
          body: {
            model: `side/${POOL_RETRY_MODEL}`,
            messages: [{ role: "user", content: "hello" }],
          },
        },
        {
          path: "/v1/messages",
          headers: { "anthropic-version": "2023-06-01" },
          body: {
            model: `side/${POOL_RETRY_MODEL}`,
            max_tokens: 32,
            messages: [{ role: "user", content: "hello" }],
          },
        },
      ] as const;

      for (const { path, headers, body } of cases) {
        const response = await originalGlobalFetch(new URL(path, harness.server.url), {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body: JSON.stringify(body),
        });
        expect(response.status).toBe(200);
        await response.arrayBuffer();
      }

      expect(harness.dispatches).toEqual(["acct-pool-a", "acct-pool-a"]);
      expect(authorizationHeaders).toEqual(["Bearer pool-a-token", "Bearer pool-a-token"]);
      expect(wireModels).toEqual([POOL_RETRY_MODEL, POOL_RETRY_MODEL]);
      expect(loadConfig().activeCodexAccountId).toBe("pool-b");
    } finally {
      await stopPoolRetryHarness(harness);
    }
  }, { timeout: SERVER_BUDGET_MS });

  test.each([
    ["paused", { pausedAccountIds: ["pool-a"] }, "Selected Codex account is unavailable"],
    ["reauth", { reauthAccountIds: ["pool-a"] }, "Selected Codex account needs reauthentication"],
    ["missing credential", { omitCredentialAccountIds: ["pool-a"] }, "Selected Codex account is unavailable"],
  ] as const)("WebSocket exact-account %s failures stay 401 and never fall back", async (_state, options, expectedMessage) => {
    const harness = await startPoolRetryHarness(
      () => Response.json({ id: "unexpected-dispatch", status: "completed", output: [] }),
      {
        accountMode: "direct",
        activeAccountId: "pool-b",
        accountNamespaces: { side: "pool-a" },
        websockets: true,
        ...options,
      },
    );
    const wsUrl = new URL("/v1/responses", harness.server.url);
    wsUrl.protocol = "ws:";
    const ws = new WebSocket(wsUrl);
    try {
      const frame = await new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("exact websocket auth failure timed out")),
          INTERNAL_DEADLINE_MS,
        );
        ws.addEventListener("open", () => {
          ws.send(JSON.stringify({ type: "response.create", model: `side/${POOL_RETRY_MODEL}`, input: "hello" }));
        }, { once: true });
        ws.addEventListener("message", event => {
          const candidate = JSON.parse(String(event.data)) as Record<string, unknown>;
          if (candidate.type !== "error") return;
          clearTimeout(timer);
          resolve(candidate);
        });
        ws.addEventListener("error", () => reject(new Error("exact websocket auth failure failed")), { once: true });
      });

      expect(frame).toMatchObject({
        type: "error",
        status: 401,
        error: { type: "authentication_error", message: expectedMessage },
      });
      const serialized = JSON.stringify(frame);
      for (const privateValue of ["pool-a", "acct-pool-a", "pool-a-token", "pool-a@example.test"]) {
        expect(serialized).not.toContain(privateValue);
      }
      expect(harness.dispatches).toEqual([]);
      expect(loadConfig().activeCodexAccountId).toBe("pool-b");
      expect(getCodexUpstreamHealth("pool-a")).toBeNull();
      expect(getCodexUpstreamHealth("pool-b")).toBeNull();
    } finally {
      ws.close();
      await stopPoolRetryHarness(harness);
    }
  }, { timeout: SERVER_BUDGET_MS });

  test("WebSocket exact-account cooldown errors expose only the public selector and never dispatch another account", async () => {
    const harness = await startPoolRetryHarness(
      () => Response.json({ id: "unexpected-dispatch", status: "completed", output: [] }),
      {
        accountMode: "direct",
        activeAccountId: "pool-b",
        accountNamespaces: { side: "pool-a" },
        websockets: true,
      },
    );
    recordCodexUpstreamOutcome(harness.config, "pool-a", 429, {
      retryAfter: "60",
      fixedAccount: true,
    });
    const wsUrl = new URL("/v1/responses", harness.server.url);
    wsUrl.protocol = "ws:";
    const ws = new WebSocket(wsUrl);
    try {
      const frame = await new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("exact websocket cooldown timed out")),
          INTERNAL_DEADLINE_MS,
        );
        ws.addEventListener("open", () => {
          ws.send(JSON.stringify({ type: "response.create", model: `side/${POOL_RETRY_MODEL}`, input: "hello" }));
        }, { once: true });
        ws.addEventListener("message", event => {
          const candidate = JSON.parse(String(event.data)) as Record<string, unknown>;
          if (candidate.type !== "error") return;
          clearTimeout(timer);
          resolve(candidate);
        });
        ws.addEventListener("error", () => reject(new Error("exact websocket cooldown failed")), { once: true });
      });

      expect(frame).toMatchObject({
        type: "error",
        status: 429,
        error: { type: "rate_limit_error" },
      });
      const message = String((frame.error as { message?: unknown }).message);
      expect(message).toContain("selector (side)");
      expect(message).toContain("pinned to that selector");
      for (const privateValue of ["pool-a", "acct-pool-a", "pool-a-token", "pool-a@example.test"]) {
        expect(message).not.toContain(privateValue);
      }
      expect(harness.dispatches).toEqual([]);
      expect(loadConfig().activeCodexAccountId).toBe("pool-b");
      expect(getCodexUpstreamHealth("pool-b")).toBeNull();
    } finally {
      ws.close();
      await stopPoolRetryHarness(harness);
    }
  }, { timeout: SERVER_BUDGET_MS });

  test("#584: pre-stream 429 retries once on another eligible pool account", async () => {
    const harness = await startPoolRetryHarness(accountId => accountId === "acct-pool-a"
      ? new Response(JSON.stringify({ error: { message: "rate limited" } }), {
        status: 429,
        headers: { "content-type": "application/json", "retry-after": "60" },
      })
      : Response.json({ id: "quota-failover-success", status: "completed", output: [] }));
    try {
      const response = await harness.request();
      expect(response.status).toBe(200);
      expect((await response.json() as { id: string }).id).toBe("quota-failover-success");
      expect(harness.dispatches).toEqual(["acct-pool-a", "acct-pool-b"]);
      expect(getCodexUpstreamHealth("pool-a")).toMatchObject({ cooldownUntil: expect.any(Number) });
      // Server persists the rotated active account; the harness snapshot may be stale.
      expect(loadConfig().activeCodexAccountId).toBe("pool-b");
    } finally {
      await stopPoolRetryHarness(harness);
    }
  });

  test("canonical buffered Pool retry remains HTTP-only and relays an alternate 307", async () => {
    const redirectTarget = "https://dead.invalid/alternate";
    const harness = await startPoolRetryHarness(accountId => accountId === "acct-pool-a"
      ? new Response(JSON.stringify({ error: { message: "rate limited" } }), {
        status: 429,
        headers: { "content-type": "application/json", "retry-after": "60" },
      })
      : new Response(null, { status: 307, headers: { location: redirectTarget } }));
    const fixtureWebSocket = globalThis.WebSocket;
    let upstreamWebSocketAttempts = 0;
    globalThis.WebSocket = new Proxy(fixtureWebSocket, {
      construct(target, args, newTarget) {
        const url = new URL(String(args[0]));
        if (url.protocol === "wss:" && url.hostname === "chatgpt.com") upstreamWebSocketAttempts += 1;
        return Reflect.construct(target, args, newTarget);
      },
    });
    try {
      const response = await harness.request({ redirect: "manual" });
      expect(response.status).toBe(307);
      expect(response.headers.get("location")).toBe(redirectTarget);
      expect(harness.dispatches).toEqual(["acct-pool-a", "acct-pool-b"]);
      expect(upstreamWebSocketAttempts).toBe(0);
    } finally {
      globalThis.WebSocket = fixtureWebSocket;
      await stopPoolRetryHarness(harness);
    }
  });

  test.each([429, 402] as const)(
    "a pre-stream %i from the only Pool account retries once with the validated caller main",
    async rejection => {
      setDebugSettings({ debug: true });
      const model = "gpt-daybreak-blue-latest";
      const observed: Array<{ authorization: string | null; accountId: string | null }> = [];
      const harness = await startPoolRetryHarness((_accountId, request) => {
        observed.push({
          authorization: request.headers.get("authorization"),
          accountId: request.headers.get("chatgpt-account-id"),
        });
        if (observed.length === 1) {
          return new Response(JSON.stringify({ error: { message: "pool account unavailable" } }), {
            status: rejection,
            headers: { "content-type": "application/json", "retry-after": "60" },
          });
        }
        return Response.json({ id: "caller-main-success", status: "completed", output: [] });
      }, {
        secondAccount: false,
        modelRosterByAccount: {
          "acct-pool-a": [model],
          "acct-caller-main": [model],
        },
      });
      try {
        const response = await harness.request({
          model,
          headers: { "chatgpt-account-id": "acct-caller-main" },
        });
        if (response.status !== 200) {
          throw new Error(`caller-main retry returned ${response.status}: ${await response.text()}; dispatches=${JSON.stringify(harness.dispatches)}; observed=${JSON.stringify(observed)}`);
        }
        expect((await response.json() as { id: string }).id).toBe("caller-main-success");
        expect(observed).toEqual([
          { authorization: "Bearer pool-a-token", accountId: "acct-pool-a" },
          { authorization: "Bearer inbound-token", accountId: "acct-caller-main" },
        ]);
        expect(harness.dispatches).toEqual(["acct-pool-a", "acct-caller-main"]);
        expect(loadConfig().activeCodexAccountId).toBe("pool-a");
        const affinity = getDebugLogEntries()
          .map(entry => entry.line)
          .filter(line => line.startsWith("[epx:codex:affinity] "))
          .map(line => JSON.parse(line.slice("[epx:codex:affinity] ".length)) as {
            status: number;
            authKind: string;
            credentialSubstituted: boolean;
          });
        expect(affinity.slice(-2)).toEqual([
          expect.objectContaining({ status: rejection, authKind: "pool", credentialSubstituted: true }),
          expect.objectContaining({ status: 200, authKind: "main", credentialSubstituted: false }),
        ]);
      } finally {
        await stopPoolRetryHarness(harness);
      }
    },
    { timeout: SERVER_BUDGET_MS },
  );

  test.each([429, 402] as const)(
    "compact %i from the only Pool account retries once with the validated caller main",
    async rejection => {
      const model = "gpt-daybreak-blue-latest";
      const observed: Array<{ authorization: string | null; accountId: string | null }> = [];
      const harness = await startPoolRetryHarness((_accountId, request) => {
        observed.push({
          authorization: request.headers.get("authorization"),
          accountId: request.headers.get("chatgpt-account-id"),
        });
        if (observed.length === 1) {
          return new Response(JSON.stringify({ error: { message: "pool account unavailable" } }), {
            status: rejection,
            headers: { "content-type": "application/json", "retry-after": "60" },
          });
        }
        return new Response([
          "event: response.output_item.done",
          'data: {"type":"response.output_item.done","output_index":0,"item":{"type":"compaction","encrypted_content":"gAAAAAB-caller-main"}}',
          "",
          "event: response.completed",
          'data: {"type":"response.completed","response":{"status":"completed","output":[]}}',
          "",
          "data: [DONE]",
          "",
        ].join("\n"), {
          headers: { "content-type": "text/event-stream" },
        });
      }, {
        secondAccount: false,
        modelRosterByAccount: {
          "acct-pool-a": [model],
          "acct-caller-main": [model],
        },
      });
      try {
        const response = await harness.request({
          model,
          path: "/v1/responses/compact",
          headers: { "chatgpt-account-id": "acct-caller-main" },
        });
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({
          output: [{ type: "compaction", encrypted_content: "gAAAAAB-caller-main" }],
        });
        expect(observed).toEqual([
          { authorization: "Bearer pool-a-token", accountId: "acct-pool-a" },
          { authorization: "Bearer inbound-token", accountId: "acct-caller-main" },
        ]);
        expect(harness.dispatches).toEqual(["acct-pool-a", "acct-caller-main"]);
        expect(loadConfig().activeCodexAccountId).toBe("pool-a");
      } finally {
        await stopPoolRetryHarness(harness);
      }
    },
    { timeout: SERVER_BUDGET_MS },
  );

});
