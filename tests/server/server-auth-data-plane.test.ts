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


describe("server local API auth (data plane and pairing)", () => {
  test("#584: Retry-After cools the first account even when its account retry fails", async () => {
    const harness = await startPoolRetryHarness(accountId => accountId === "acct-pool-a"
      ? new Response(JSON.stringify({ error: { message: "rate limited" } }), {
        status: 429,
        headers: { "content-type": "application/json", "retry-after": "60" },
      })
      : new Response(JSON.stringify({ error: { message: "upstream unavailable" } }), {
        status: 503,
        headers: { "content-type": "application/json" },
      }));
    try {
      const response = await harness.request();
      expect(response.status).toBe(503);
      expect(harness.dispatches).toEqual(["acct-pool-a", "acct-pool-b"]);
      const health = getCodexUpstreamHealth("pool-a");
      expect(health).toMatchObject({
        cooldownSource: "retry-after",
      });
      expect(health?.cooldownUntil).toBeGreaterThan(Date.now());
    } finally {
      await stopPoolRetryHarness(harness);
    }
  }, { timeout: SERVER_BUDGET_MS });

  test("combo reset deferral still cools the first account when its account retry succeeds", async () => {
    const harness = await startPoolRetryHarness(
      accountId => accountId === "acct-pool-a"
        ? new Response(JSON.stringify({ error: { message: "rate limited" } }), {
          status: 429,
          headers: {
            "content-type": "application/json",
            "x-codex-primary-reset-at": String(Math.floor(Date.now() / 1000) + 3600),
          },
        })
        : Response.json({ id: "combo-account-retry-success", status: "completed", output: [] }),
      {
        combos: {
          quota: {
            strategy: "failover",
            targets: [
              { provider: "openai", model: POOL_RETRY_MODEL },
              { provider: "openai", model: `${POOL_RETRY_MODEL}-fallback` },
            ],
          },
        },
      },
    );
    try {
      const response = await harness.request({ model: "combo/quota" });
      expect(response.status).toBe(200);
      expect((await response.json() as { id: string }).id).toBe("combo-account-retry-success");
      expect(harness.dispatches).toEqual(["acct-pool-a", "acct-pool-b"]);
      expect(getCodexQuotaHealthSnapshot("pool-a", "shared")).toMatchObject({
        cooldownUntil: expect.any(Number),
        cooldownSource: "reset-derived",
        quotaScope: "shared",
      });
      expect(loadConfig().activeCodexAccountId).toBe("pool-b");
    } finally {
      await stopPoolRetryHarness(harness);
    }
  }, { timeout: SERVER_BUDGET_MS });

  test("combo reset deferral preserves the first account when its account retry also fails", async () => {
    const harness = await startPoolRetryHarness(
      async (accountId, request) => {
        const body = await request.json() as { model?: string };
        if (body.model === `${POOL_RETRY_MODEL}-fallback`) {
          return Response.json({ id: "combo-later-model-success", status: "completed", output: [] });
        }
        if (accountId === "acct-pool-a") {
          return new Response(JSON.stringify({ error: { message: "rate limited" } }), {
            status: 429,
            headers: {
              "content-type": "application/json",
              "x-codex-primary-reset-at": String(Math.floor(Date.now() / 1000) + 3600),
            },
          });
        }
        return new Response(JSON.stringify({ error: { message: "retry later" } }), {
          status: 429,
          headers: { "content-type": "application/json", "retry-after": "60" },
        });
      },
      {
        combos: {
          quota: {
            strategy: "failover",
            targets: [
              { provider: "openai", model: POOL_RETRY_MODEL },
              { provider: "openai", model: `${POOL_RETRY_MODEL}-fallback` },
            ],
          },
        },
      },
    );
    try {
      const response = await harness.request({ model: "combo/quota" });
      expect(response.status).toBe(200);
      expect((await response.json() as { id: string }).id).toBe("combo-later-model-success");
      expect(harness.dispatches).toEqual(["acct-pool-a", "acct-pool-b", "acct-pool-a"]);
      expect(getCodexQuotaHealthSnapshot("pool-a", "shared")).toBeNull();
    } finally {
      await stopPoolRetryHarness(harness);
    }
  }, { timeout: SERVER_BUDGET_MS });

  test("#584: pre-stream 429 with one eligible account preserves the original 429", async () => {
    const body = JSON.stringify({ error: { message: "rate limited" } });
    const harness = await startPoolRetryHarness(
      () => new Response(body, {
        status: 429,
        headers: { "content-type": "application/json", "retry-after": "60", "x-pool-retry-test": "original" },
      }),
      { secondAccount: false },
    );
    try {
      const response = await harness.request();
      expect(response.status).toBe(429);
      expect(response.headers.get("x-pool-retry-test")).toBe("original");
      expect(await response.text()).toBe(body);
      expect(harness.dispatches).toEqual(["acct-pool-a"]);
    } finally {
      await stopPoolRetryHarness(harness);
    }
  });

  test("#584: streamed pre-stream 429 retries before SSE relay", async () => {
    const harness = await startPoolRetryHarness(accountId => accountId === "acct-pool-a"
      ? new Response(JSON.stringify({ error: { message: "rate limited" } }), {
        status: 429,
        headers: { "content-type": "application/json", "retry-after": "30" },
      })
      : new Response(
        'event: response.completed\ndata: {"type":"response.completed","response":{"id":"from-b","status":"completed","output":[]}}\n\n',
        { headers: { "content-type": "text/event-stream" } },
      ));
    try {
      const text = await (await harness.request({ stream: true })).text();
      expect(harness.dispatches).toEqual(["acct-pool-a", "acct-pool-b"]);
      expect(text).toContain('"id":"from-b"');
      expect(loadConfig().activeCodexAccountId).toBe("pool-b");
    } finally {
      await stopPoolRetryHarness(harness);
    }
  });

  test("Activation B: allow-listed 400 with one eligible account preserves the original response", async () => {
    const body = unsupportedModelBody();
    const harness = await startPoolRetryHarness(() => rejectionResponse(body), { secondAccount: false });
    try {
      await expectOriginal400(await harness.request(), body);
      expect(harness.dispatches).toEqual(["acct-pool-a"]);
      expect(getCodexUpstreamHealth("pool-a")).toBeNull();
      expect(harness.config.activeCodexAccountId).toBe("pool-a");
    } finally {
      await stopPoolRetryHarness(harness);
    }
  });

  test("Activation C: malformed-input 400 never authorizes a pool retry", async () => {
    const body = JSON.stringify({ detail: "Invalid request: malformed tool schema" });
    const harness = await startPoolRetryHarness(() => rejectionResponse(body));
    try {
      await expectOriginal400(await harness.request(), body);
      expect(harness.dispatches).toEqual(["acct-pool-a"]);
      expect(getCodexUpstreamHealth("pool-a")).toBeNull();
      expect(getCodexUpstreamHealth("pool-b")).toBeNull();
      expect(isAccountNeedsReauth("pool-a")).toBe(false);
      expect(isAccountNeedsReauth("pool-b")).toBe(false);
    } finally {
      await stopPoolRetryHarness(harness);
    }
  });

  test("Activation D: second allow-listed 400 is returned without a third dispatch", async () => {
    const bodyA = unsupportedModelBody();
    const bodyB = `${unsupportedModelBody()}\n`;
    const harness = await startPoolRetryHarness(accountId => rejectionResponse(
      accountId === "acct-pool-a" ? bodyA : bodyB,
      { "x-pool-retry-test": accountId },
    ));
    try {
      const response = await harness.request();
      expect(response.status).toBe(400);
      expect(response.headers.get("x-pool-retry-test")).toBe("acct-pool-b");
      expect(await response.text()).toBe(bodyB);
      expect(harness.dispatches).toEqual(["acct-pool-a", "acct-pool-b"]);
      expect(getCodexUpstreamHealth("pool-a")).toBeNull();
      expect(getCodexUpstreamHealth("pool-b")).toBeNull();
    } finally {
      await stopPoolRetryHarness(harness);
    }
  });

  test("Activation E: both stream modes retry only before response relay construction", async () => {
    // The relay decision only, not the whole process. A global platform override also changes
    // state-directory identity, which is lowercased on win32 and so names a different directory
    // on a case-sensitive filesystem: the server's own writer lease stopped matching and the
    // retry was refused before it could reach the second account.
    setRelayPlatformForTests("win32");
    try {
      for (const streamMode of ["legacy-tee", "eager-relay"] as const) {
        const positive = await startPoolRetryHarness(accountId => accountId === "acct-pool-a"
          ? rejectionResponse(unsupportedModelBody())
          : new Response(
              'event: response.completed\ndata: {"type":"response.completed","response":{"id":"from-b","status":"completed","output":[]}}\n\n',
              { headers: { "content-type": "text/event-stream" } },
            ), { streamMode });
        try {
          const text = await (await positive.request({ stream: true })).text();
          expect(positive.dispatches).toEqual(["acct-pool-a", "acct-pool-b"]);
          expect(text).toContain('"id":"from-b"');
        } finally {
          await stopPoolRetryHarness(positive);
        }

        const failedDetail = unsupportedModelBody().slice(10, -1);
        const negative = await startPoolRetryHarness(() => new Response(
          `event: response.failed\ndata: {"type":"response.failed","response":{"status":"failed","error":{"message":${JSON.stringify(failedDetail)}}}}\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        ), { streamMode });
        try {
          const text = await (await negative.request({ stream: true })).text();
          expect(negative.dispatches).toEqual(["acct-pool-a"]);
          expect(text).toContain("response.failed");
          expect(text).toContain("not supported when using Codex");
        } finally {
          await stopPoolRetryHarness(negative);
        }
      }
    } finally {
      setRelayPlatformForTests(undefined);
    }
  }, { timeout: SERVER_BUDGET_MS });

  // #2398 changed what the caller sees here, and this test had to move with it.
  //
  // The invariant this test exists for is unchanged and still asserted: an oversized 400
  // must NOT authorize a pool retry, so exactly one account is dispatched and neither
  // account is marked unhealthy. What changed is the body. Relaying 65 KiB of
  // attacker-controlled bytes back to the client is precisely what #2398 stopped, so the
  // caller now gets #452's bounded status-only JSON instead of the original prefix
  // (pinned from the other side by "oversized passthrough errors become bounded
  // status-only JSON" in tests/codex-integration/issue-452-empty-503.test.ts).
  //
  // The upstream's own headers still survive, which is what keeps pool-retry diagnostics
  // honest — that part is still checked below.
  test("oversized 400 body never authorizes a pool retry", async () => {
    const hostileSuffix = "x".repeat(65_536);
    const body = `${unsupportedModelBody()}${hostileSuffix}`;
    const harness = await startPoolRetryHarness(() => rejectionResponse(body));
    try {
      const response = await harness.request();
      expect(response.status).toBe(400);
      const text = await response.text();
      expect(text).not.toContain(hostileSuffix);
      expect(text.length).toBeLessThan(1_024);

      expect(harness.dispatches).toEqual(["acct-pool-a"]);
      expect(getCodexUpstreamHealth("pool-a")).toBeNull();
      expect(getCodexUpstreamHealth("pool-b")).toBeNull();
    } finally {
      await stopPoolRetryHarness(harness);
    }
  });

  // Release the suffix only after real inspection timed out, independent of header latency.
  test("stalled 400 body timeout never authorizes a pool retry", async () => {
    const prefix = unsupportedModelBody().slice(0, -1);
    const body = prefix + "}";
    const stalled = timeoutGatedErrorBody(prefix, "}");
    let harness: PoolRetryHarness | undefined;
    try {
      harness = await startPoolRetryHarness(() => rejectionResponse(stalled.stream()));
      const response = await harness.request();
      expect(response.status).toBe(400);
      expect(response.headers.get("x-pool-retry-test")).toBe("original");
      expect(await response.text()).toBe(body);
      expect(stalled.observedTimeouts()).toBeGreaterThan(0);
      expect(harness.dispatches).toEqual(["acct-pool-a"]);
    } finally {
      stalled.restore();
      if (harness) await stopPoolRetryHarness(harness);
    }
  }, { timeout: SERVER_BUDGET_MS });

  // Same windows-latest contention budget as the stalled-body case above: abort
  // teardown and harness stop can exceed Bun's default 5s under runner load.
  test("aborted 400 inspection never authorizes a pool retry", async () => {
    let releaseDispatch!: () => void;
    const dispatched = new Promise<void>(resolve => { releaseDispatch = resolve; });
    const harness = await startPoolRetryHarness(() => {
      releaseDispatch();
      return rejectionResponse(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(unsupportedModelBody().slice(0, -1)));
        },
      }));
    });
    const controller = new AbortController();
    try {
      const pending = harness.request({ signal: controller.signal });
      await dispatched;
      controller.abort(new DOMException("test abort", "AbortError"));
      await expect(pending).rejects.toThrow();
      expect(harness.dispatches).toEqual(["acct-pool-a"]);
    } finally {
      await stopPoolRetryHarness(harness);
    }
  }, { timeout: SERVER_BUDGET_MS });

  test("invalid JSON 400 never authorizes a pool retry", async () => {
    const body = '{"detail":';
    const harness = await startPoolRetryHarness(() => rejectionResponse(body));
    try {
      await expectOriginal400(await harness.request(), body);
      expect(harness.dispatches).toEqual(["acct-pool-a"]);
    } finally {
      await stopPoolRetryHarness(harness);
    }
  }, { timeout: SERVER_BUDGET_MS });

  test("missing or non-string detail never authorizes a pool retry", async () => {
    const bodies = ["{}", '{"detail":null}', '{"detail":400}', '{"detail":{"message":"unsupported"}}'];
    let nextBody = 0;
    const harness = await startPoolRetryHarness(() => rejectionResponse(bodies[nextBody++]!));
    try {
      for (const body of bodies) {
        const priorDispatches = harness.dispatches.length;
        await expectOriginal400(await harness.request(), body);
        expect(harness.dispatches.slice(priorDispatches)).toEqual(["acct-pool-a"]);
      }
      expect(nextBody).toBe(bodies.length);
    } finally {
      await stopPoolRetryHarness(harness);
    }
  });

  test("wrong model id in exact sentence never authorizes a pool retry", async () => {
    const body = unsupportedModelBody("other-model");
    const harness = await startPoolRetryHarness(() => rejectionResponse(body));
    try {
      await expectOriginal400(await harness.request(), body);
      expect(harness.dispatches).toEqual(["acct-pool-a"]);
    } finally {
      await stopPoolRetryHarness(harness);
    }
  });

  test("normalization near-misses never authorize a pool retry", async () => {
    const exact = `The '${POOL_RETRY_MODEL}' model is not supported when using Codex with a ChatGPT account.`;
    const cases = [
      exact.slice(0, -1),
      exact.replaceAll("'", "\u2019"),
      `prefix ${exact}`,
      `${exact} suffix`,
      exact.replace("ChatGPT account.", "ChatGPT account"),
    ];
    const negativeBodies = cases.map(detail => JSON.stringify({ detail }));
    let nextNegative = 0;
    const negative = await startPoolRetryHarness(() => rejectionResponse(negativeBodies[nextNegative++]!));
    try {
      for (const body of negativeBodies) {
        const priorDispatches = negative.dispatches.length;
        await expectOriginal400(await negative.request(), body);
        expect(negative.dispatches.slice(priorDispatches)).toEqual(["acct-pool-a"]);
      }
      expect(nextNegative).toBe(negativeBodies.length);
    } finally {
      await stopPoolRetryHarness(negative);
    }
    const positive = await startPoolRetryHarness(accountId => accountId === "acct-pool-a"
      ? rejectionResponse(JSON.stringify({ detail: `  THE   '${POOL_RETRY_MODEL}' MODEL IS NOT SUPPORTED\nWHEN USING CODEX WITH A CHATGPT ACCOUNT.  ` }))
      : Response.json({ id: "normalized", status: "completed", output: [] }));
    try {
      expect((await (await positive.request()).json() as { id: string }).id).toBe("normalized");
      expect(positive.dispatches).toEqual(["acct-pool-a", "acct-pool-b"]);
    } finally {
      await stopPoolRetryHarness(positive);
    }
  }, 12_000);

  test("valid JSON wrong top-level shape never authorizes a pool retry", async () => {
    // One harness, five bodies — same reason as the sibling above. Each
    // startPoolRetryHarness() wipes and recreates its EASYPROXY_HOME directory, binds a server, and
    // redirects global fetch; five of those did not fit Bun's 5s default on a
    // Windows runner, and the request still in flight when the budget expired
    // raced the next test through that same global fetch.
    const bodies = ['"string"', "42", "true", "null", '["detail"]'];
    let nextBody = 0;
    const harness = await startPoolRetryHarness(() => rejectionResponse(bodies[nextBody++]!));
    try {
      for (const body of bodies) {
        const priorDispatches = harness.dispatches.length;
        await expectOriginal400(await harness.request(), body);
        expect(harness.dispatches.slice(priorDispatches)).toEqual(["acct-pool-a"]);
      }
      expect(nextBody).toBe(bodies.length);
    } finally {
      await stopPoolRetryHarness(harness);
    }
  });

  test("alternate account resolution failure preserves the original 400", async () => {
    const body = unsupportedModelBody();
    const harness = await startPoolRetryHarness(() => rejectionResponse(body));
    markAccountNeedsReauth("pool-b");
    try {
      await expectOriginal400(await harness.request(), body);
      expect(harness.dispatches).toEqual(["acct-pool-a"]);
      expect(getCodexUpstreamHealth("pool-a")).toBeNull();
    } finally {
      await stopPoolRetryHarness(harness);
    }
  });

  test("retry-dispatch transport failure records only B and never triple-dispatches", async () => {
    const harness = await startPoolRetryHarness(() => rejectionResponse(unsupportedModelBody()));
    const redirectedFetch = globalThis.fetch;
    globalThis.fetch = (async (input, init) => {
      const accountId = new Headers(init?.headers).get("chatgpt-account-id");
      if (accountId === "acct-pool-b") {
        harness.dispatches.push(accountId);
        throw new Error("synthetic retry connect failure");
      }
      return redirectedFetch(input, init);
    }) as typeof fetch;
    try {
      const response = await harness.request();
      expect(response.status).toBe(502);
      expect(harness.dispatches).toEqual(["acct-pool-a", "acct-pool-b"]);
      expect(getCodexUpstreamHealth("pool-a")).toBeNull();
      expect(getCodexUpstreamHealth("pool-b")).toMatchObject({
        consecutiveFailures: 1,
        lastFailureStatus: 0,
      });
    } finally {
      await stopPoolRetryHarness(harness);
    }
  });

  test("WS-REBIND-01: successful retry migrates the WebSocket registry from A to B", async () => {
    const registrySnapshots: Array<[number, number]> = [];
    const harness = await startPoolRetryHarness(accountId => {
      registrySnapshots.push([
        getTrackedCodexWebSocketCountForAccount("pool-a"),
        getTrackedCodexWebSocketCountForAccount("pool-b"),
      ]);
      return accountId === "acct-pool-a"
        ? rejectionResponse(unsupportedModelBody())
        : new Response(
            'event: response.completed\ndata: {"type":"response.completed","response":{"id":"ws-b","status":"completed","output":[]}}\n\n',
            { headers: { "content-type": "text/event-stream" } },
          );
    });
    harness.config.websockets = true;
    saveConfig(harness.config);
    await harness.server.stop(true);
    harness.server = startServer(0);
    const wsUrl = new URL("/v1/responses", harness.server.url);
    wsUrl.protocol = "ws:";
    const ws = new WebSocket(wsUrl);
    try {
      await new Promise<void>((resolve, reject) => {
        ws.addEventListener("open", () => {
          ws.send(JSON.stringify({ type: "response.create", model: POOL_RETRY_MODEL, input: "hello" }));
        }, { once: true });
        ws.addEventListener("message", event => {
          if (String(event.data).includes("response.completed")) resolve();
        });
        ws.addEventListener("error", () => reject(new Error("websocket retry failed")), { once: true });
        // This 1s was the real cause of WS-REBIND-01 failing at 748ms on windows-latest:
        // an internal deadline, not Bun's test budget, which is why it died far too fast
        // to look like a timeout. The test stops and restarts a real server, opens a real
        // WebSocket, and waits for a two-hop retry across accounts — a second of that on a
        // contended runner is optimistic. The assertions below are unchanged; only the
        // room to reach them grew.
        setTimeout(() => reject(new Error("websocket retry timed out")), INTERNAL_DEADLINE_MS);
      });
      expect(harness.dispatches).toEqual(["acct-pool-a", "acct-pool-b"]);
      expect(registrySnapshots).toEqual([[1, 0], [0, 1]]);
      expect(getTrackedCodexWebSocketCountForAccount("pool-a")).toBe(0);
      expect(getTrackedCodexWebSocketCountForAccount("pool-b")).toBe(1);
    } finally {
      ws.close();
      await stopPoolRetryHarness(harness);
    }
  }, { timeout: 30_000 });

  test("passthrough connect failure records selected pool account health", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    clearCodexUpstreamHealth();
    clearThreadAccountMap();
    clearAccountNeedsReauth("pool-a");

    redirectCanonicalCodexTo("http://127.0.0.1:9/");
    saveConfig({
      port: 0,
      defaultProvider: "openai",
      openaiProviderTierVersion: 2,
      providers: poolProviders(),
      codexAccounts: [
        { id: "main", email: "main@example.test", isMain: true },
        { id: "pool-a", email: "pool@example.test", isMain: false, chatgptAccountId: "acct-pool-a" },
      ],
      activeCodexAccountId: "pool-a",
      upstreamFailoverThreshold: 3,
      connectTimeoutMs: 200,
    } as EpxConfig);
    saveCodexAccountCredential("pool-a", {
      accessToken: "pool-access-token",
      refreshToken: "pool-refresh-token",
      expiresAt: Date.now() + 5 * 60_000,
      chatgptAccountId: "acct-pool-a",
    });
    // Known low quota keeps "pool-a" the deterministic active (this case tests
    // failure-health recording, not the all-unknown rotation added in Phase 10).
    updateAccountQuota("pool-a", 10, 5);

    const server = startServer(0);
    try {
      const response = await fetch(new URL("/v1/responses", server.url), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer inbound-main-token",
        },
        body: JSON.stringify({ model: "gpt-test", input: "hello", stream: false }),
      });

      expect(response.status).toBe(502);
      // #914: a dead-port refusal is pre-connection — host-wide, not account
      // evidence. Account health stays untouched; the (provider, host) ledger
      // records the failure instead, under whichever refusal code this Bun's fetch
      // raised: 1.4.0 says ConnectionRefused, 1.4.3 says ECONNREFUSED, and
      // PRE_CONNECT_REACHABILITY_CODES classifies both alike.
      expect(getCodexUpstreamHealth("pool-a")).toBeNull();
      expect(getUpstreamHostHealth(upstreamHostHealthKey("openai", "https://chatgpt.com")))
        .toMatchObject({ consecutiveFailures: 1, lastFailureCode: expect.stringMatching(/^(?:ConnectionRefused|ECONNREFUSED)$/) });
    } finally {
      await server.stop(true);
    }
  });

  test("passthrough pool send relays a 307 with Location and records no health evidence (#914)", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    clearCodexUpstreamHealth();
    clearThreadAccountMap();
    clearAccountNeedsReauth("pool-a");
    clearUpstreamHostHealth();

    // The upstream answers 307 -> dead.invalid. Manual redirects must relay it
    // (with Location) instead of following into a dead-host rejection.
    const redirectTarget = "https://dead.invalid/x";
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const requestUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const url = new URL(requestUrl);
      if (url.hostname === "chatgpt.com") {
        // The test would only reach this branch if the proxy wrongly followed
        // the redirect itself — fail loudly instead of hanging on dead.invalid.
        expect(url.hostname).not.toBe("dead.invalid");
        return new Response(null, { status: 307, headers: { location: redirectTarget } });
      }
      return originalGlobalFetch(input, init);
    }) as typeof fetch;

    saveConfig({
      port: 0,
      defaultProvider: "openai",
      openaiProviderTierVersion: 2,
      providers: poolProviders(),
      codexAccounts: [
        { id: "main", email: "main@example.test", isMain: true },
        { id: "pool-a", email: "pool@example.test", isMain: false, chatgptAccountId: "acct-pool-a" },
      ],
      activeCodexAccountId: "pool-a",
      upstreamFailoverThreshold: 3,
      connectTimeoutMs: 200,
    } as EpxConfig);
    saveCodexAccountCredential("pool-a", {
      accessToken: "pool-access-token",
      refreshToken: "pool-refresh-token",
      expiresAt: Date.now() + 5 * 60_000,
      chatgptAccountId: "acct-pool-a",
    });
    updateAccountQuota("pool-a", 10, 5);

    // Seed a pre-connection streak: the 307 is also a real HTTP response and
    // must clear it.
    const hostKey = upstreamHostHealthKey("openai", "https://chatgpt.com");
    recordUpstreamHostFailure(hostKey, { code: "ECONNREFUSED" });

    const server = startServer(0);
    try {
      const response = await originalGlobalFetch(new URL("/v1/responses", server.url), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer inbound-main-token",
        },
        body: JSON.stringify({ model: "gpt-test", input: "hello", stream: false }),
        redirect: "manual",
      });

      expect(response.status).toBe(307);
      expect(response.headers.get("location")).toBe(redirectTarget);
      // Neutral class: no account streak, no soft-avoid, no rotation, and the
      // real response cleared the seeded host streak.
      expect(getCodexUpstreamHealth("pool-a")).toBeNull();
      expect(isCodexAccountSoftAvoided("pool-a")).toBe(false);
      expect(getUpstreamHostHealth(hostKey)).toBeNull();
    } finally {
      await server.stop(true);
    }
  });

  test("passthrough SSE terminal failure is recorded without clearing health on initial 200", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    clearCodexUpstreamHealth();
    clearThreadAccountMap();
    clearAccountNeedsReauth("pool-a");

    const upstream = Bun.serve({
      port: 0,
      fetch() {
        return new Response(
          'event: response.failed\ndata: {"type":"response.failed","response":{"status":"failed"}}\n\n',
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    redirectCanonicalCodexTo(upstream.url.toString());
    const cfg = {
      port: 0,
      defaultProvider: "openai",
      openaiProviderTierVersion: 2,
      providers: poolProviders(),
      codexAccounts: [
        { id: "main", email: "main@example.test", isMain: true },
        { id: "pool-a", email: "pool@example.test", isMain: false, chatgptAccountId: "acct-pool-a" },
      ],
      activeCodexAccountId: "pool-a",
      upstreamFailoverThreshold: 3,
    } as EpxConfig;
    saveConfig(cfg);
    saveCodexAccountCredential("pool-a", {
      accessToken: "pool-access-token",
      refreshToken: "pool-refresh-token",
      expiresAt: Date.now() + 5 * 60_000,
      chatgptAccountId: "acct-pool-a",
    });
    updateAccountQuota("pool-a", 10, 5);
    recordCodexUpstreamOutcome(cfg, "pool-a", 503);
    recordCodexUpstreamOutcome(cfg, "pool-a", 503);

    const server = startServer(0);
    try {
      const response = await fetch(new URL("/v1/responses", server.url), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer inbound-main-token",
        },
        body: JSON.stringify({ model: "gpt-test", input: "hello", stream: true }),
      });

      expect(response.status).toBe(200);
      await response.text();
      expect(getCodexUpstreamHealth("pool-a")).toMatchObject({
        consecutiveFailures: 3,
        lastFailureStatus: 502,
      });
      const logs = logsFromApiBody(await fetch(new URL("/api/logs?tail=1", server.url), { headers: managementHeaders() }).then(r => r.json()));
      expect(logs.at(-1)).toMatchObject({
        status: 502,
        errorCode: "upstream_server_error",
        terminalStatus: "failed",
        closeReason: "terminal",
      });
    } finally {
      await server.stop(true);
      await upstream.stop(true);
    }
  }, { timeout: SERVER_BUDGET_MS });

  test("passthrough SSE cyber terminal is logged as 400 cyber_policy", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    clearRequestLogsForTests();

    const message = "This content was flagged for possible cybersecurity risk. To get authorized for security work, join the Trusted Access for Cyber program.";
    const upstream = Bun.serve({
      port: 0,
      fetch() {
        return new Response([
          "event: response.failed",
          `data: ${JSON.stringify({
            type: "response.failed",
            response: {
              status: "failed",
              error: { type: "invalid_request_error", code: "cyber_policy", message },
            },
          })}`,
          "",
          "",
        ].join("\n"), { headers: { "content-type": "text/event-stream" } });
      },
    });
    redirectCanonicalCodexTo(upstream.url.toString());
    saveConfig({
      port: 0,
      defaultProvider: "openai",
      openaiProviderTierVersion: 2,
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
      expiresAt: Date.now() + 5 * 60_000,
      chatgptAccountId: "acct-pool-a",
    });

    const server = startServer(0);
    try {
      const response = await fetch(new URL("/v1/responses", server.url), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer inbound-main-token",
        },
        body: JSON.stringify({ model: "gpt-test", input: "hello", stream: true }),
      });

      expect(response.status).toBe(200);
      expect(await response.text()).toContain("response.failed");
      const logs = logsFromApiBody(await fetch(new URL("/api/logs?tail=1", server.url), { headers: managementHeaders() }).then(r => r.json()));
      expect(logs.at(-1)).toMatchObject({
        status: 400,
        errorCode: "cyber_policy",
        terminalStatus: "failed",
        closeReason: "terminal",
        upstreamCondition: "request_rejected",
        attempts: [expect.objectContaining({ status: 400, errorCode: "cyber_policy" })],
      });
      expect(JSON.stringify(logs.at(-1))).not.toContain(message);
    } finally {
      await server.stop(true);
      await upstream.stop(true);
      clearRequestLogsForTests();
    }
  });

  test("native passthrough SSE records completed usage without pool terminal tracking", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;

    const upstream = Bun.serve({
      port: 0,
      fetch() {
        return new Response(
          [
            "event: response.completed",
            'data: {"type":"response.completed","response":{"status":"completed","model":"gpt-5.5","usage":{"input_tokens":11,"output_tokens":7,"input_tokens_details":{"cached_tokens":3},"output_tokens_details":{"reasoning_tokens":2}}}}',
            "",
            "",
          ].join("\n"),
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    saveConfig({
      port: 0,
      defaultProvider: "test-openai",
      providers: {
        "test-openai": {
          adapter: "openai-responses",
          baseUrl: upstream.url.toString(),
          allowPrivateNetwork: true,
          apiKey: "provider-key",
          defaultModel: "gpt-5.5",
        },
      },
    } as EpxConfig);

    const server = startServer(0);
    try {
      const response = await fetch(new URL("/v1/responses", server.url), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "test-openai/gpt-5.5", input: "hello", stream: true }),
      });

      expect(response.status).toBe(200);
      await response.text();
      const logs = logsFromApiBody(await fetch(new URL("/api/logs?tail=1", server.url), { headers: managementHeaders() }).then(r => r.json()));
      expect(logs.at(-1)).toMatchObject({
        status: 200,
        terminalStatus: "completed",
        closeReason: "terminal",
        usageStatus: "reported",
        totalTokens: 18,
        usage: {
          inputTokens: 11,
          outputTokens: 7,
          cachedInputTokens: 3,
          reasoningOutputTokens: 2,
        },
      });

      const usage = await fetch(new URL("/api/usage?range=all&surface=codex", server.url), { headers: managementHeaders() }).then(r => r.json()) as {
        surface: string;
        summary: { requests: number; reportedRequests: number; totalTokens: number };
        models: Array<{ provider: string; model: string; reportedRequests: number; totalTokens: number }>;
      };
      expect(usage.surface).toBe("codex");
      expect(usage.summary).toMatchObject({ requests: 1, reportedRequests: 1, totalTokens: 18 });
      expect(usage.models.at(-1)).toMatchObject({
        provider: "test-openai",
        model: "gpt-5.5",
        reportedRequests: 1,
        totalTokens: 18,
      });

      const claudeUsage = await fetch(new URL("/api/usage?range=all&surface=claude", server.url), { headers: managementHeaders() }).then(r => r.json()) as {
        surface: string;
        summary: { requests: number };
      };
      expect(claudeUsage.surface).toBe("claude");
      expect(claudeUsage.summary.requests).toBe(0);
    } finally {
      await server.stop(true);
      await upstream.stop(true);
    }
  });

  test("passthrough SSE client cancel aborts the upstream request", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;

    let releaseAbort!: () => void;
    const upstreamAborted = new Promise<void>(resolve => { releaseAbort = resolve; });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "https://upstream.example/backend-api/codex/v1/responses") {
        return abortableSseUpstream(
          'event: response.created\ndata: {"type":"response.created"}\n\n', init?.signal, releaseAbort,
        );
      }
      return originalFetch(input, init);
    }) as typeof fetch;
    saveConfig({
      port: 0,
      defaultProvider: "test-openai",
      providers: {
        "test-openai": {
          adapter: "openai-responses",
          baseUrl: "https://upstream.example/backend-api/codex",
          apiKey: "provider-key",
          defaultModel: "gpt-test",
        },
      },
    } as EpxConfig);

    const server = startServer(0);
    try {
      const clientAbort = new AbortController();
      const response = await fetch(new URL("/v1/responses", server.url), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "test-openai/gpt-test", input: "hello", stream: true }),
        signal: clientAbort.signal,
      });
      expect(response.status).toBe(200);
      const requestId = response.headers.get("x-easyproxy-request-id");
      const reader = response.body!.getReader();
      const first = await reader.read();
      expect(first.done).toBe(false);
      clientAbort.abort("client gone");
      await reader.cancel("client gone").catch(() => {});

      await Promise.race([
        upstreamAborted,
        new Promise((_, reject) => setTimeout(() => reject(new Error("upstream was not aborted")), 500)),
      ]);
      // A real fetch body settles on abort; await accounting before deleting its home.
      const deadline = Date.now() + INTERNAL_DEADLINE_MS;
      while (!getRequestLogEntries().some(entry => entry.requestId === requestId) && Date.now() < deadline) await Bun.sleep(5);
      expect(getRequestLogEntries().find(entry => entry.requestId === requestId)).toMatchObject({ status: 499, closeReason: "client_cancel" });
    } finally {
      globalThis.fetch = originalFetch;
      await server.stop(true);
    }
  });

  test("native passthrough caller abort logs cancellation without penalizing the pool", async () => {
    const enc = new TextEncoder();
    const harness = await startPoolRetryHarness(() => new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(enc.encode('data: {"type":"response.output_text.delta","delta":"hello"}\n\n'));
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    ), { secondAccount: false, streamMode: "legacy-tee" });
    const caller = new AbortController();
    try {
      const response = await harness.request({ stream: true, signal: caller.signal });
      expect(response.status).toBe(200);
      const requestId = response.headers.get("x-easyproxy-request-id");
      const reader = response.body!.getReader();
      expect((await reader.read()).done).toBe(false);
      // Abort the HTTP request, without calling response.body.cancel(): the
      // incoming request signal may reach upstream before the body cancel hook.
      caller.abort();
      await expect(reader.read()).rejects.toThrow();
      const deadline = Date.now() + INTERNAL_DEADLINE_MS;
      while (!getRequestLogEntries().some(entry => entry.requestId === requestId) && Date.now() < deadline) {
        await Bun.sleep(5);
      }
      const logs = getRequestLogEntries().filter(entry => entry.requestId === requestId);
      expect(logs).toHaveLength(1);
      expect(logs[0]).toMatchObject({ status: 499, closeReason: "client_cancel" });
      expect(logs[0]?.attempts?.[0]).toMatchObject({ status: 499 });
      expect(logs[0]?.attempts?.[0]?.streamAborted).not.toBe(true);
      expect(readUsageEntries().filter(entry => entry.requestId === requestId)).toMatchObject([
        { status: 499, closeReason: "client_cancel" },
      ]);
      expect(getCodexUpstreamHealth("pool-a")?.consecutiveFailures ?? 0).toBe(0);
      expect(harness.dispatches).toEqual(["acct-pool-a"]);
    } finally {
      caller.abort();
      await stopPoolRetryHarness(harness);
    }
  }, { timeout: SERVER_BUDGET_MS });

  test("native passthrough upstream reset still logs 502 and penalizes the pool", async () => {
    const harness = await startPoolRetryHarness(() => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"type":"response.output_text.delta","delta":"hello"}\n\n'));
      },
    }), { headers: { "content-type": "text/event-stream" } }), { secondAccount: false, streamMode: "legacy-tee" });
    try {
      const response = await harness.request({ stream: true });
      const requestId = response.headers.get("x-easyproxy-request-id");
      const reader = response.body!.getReader();
      expect((await reader.read()).done).toBe(false);
      // Reset the owned upstream socket after its first chunk. Throwing from a
      // fixture stream instead makes Bun's server sink report an uncaught error.
      await harness.upstream.stop(true);
      while (!(await reader.read()).done) { /* drain the synthetic failed terminal */ }
      const deadline = Date.now() + INTERNAL_DEADLINE_MS;
      while (!getRequestLogEntries().some(entry => entry.requestId === requestId) && Date.now() < deadline) {
        await Bun.sleep(5);
      }
      const logs = getRequestLogEntries().filter(entry => entry.requestId === requestId);
      expect(logs).toHaveLength(1);
      expect(logs[0]).toMatchObject({ status: 502, closeReason: "terminal", terminalStatus: "failed" });
      expect(logs[0]?.attempts?.[0]).toMatchObject({ status: 502, streamAborted: true });
      expect(getCodexUpstreamHealth("pool-a")?.consecutiveFailures).toBe(1);
      expect(harness.dispatches).toEqual(["acct-pool-a"]);
    } finally {
      await stopPoolRetryHarness(harness);
    }
  }, { timeout: SERVER_BUDGET_MS });

  test("non-forward generated stream does not mutate active pool health", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    clearCodexUpstreamHealth();
    clearThreadAccountMap();
    clearAccountNeedsReauth("pool-a");

    const upstream = Bun.serve({
      port: 0,
      fetch() {
        return new Response(
          [
            'data: {"choices":[{"delta":{"content":"par"}}]}\n\n',
            'data: {"error":{"message":"upstream failed","code":"server_error"}}\n\n',
          ].join(""),
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    saveConfig({
      port: 0,
      defaultProvider: "test-openai",
      providers: {
        "test-openai": {
          adapter: "openai-chat",
          baseUrl: `${upstream.url}v1`,
          allowPrivateNetwork: true,
          apiKey: "provider-key",
          defaultModel: "gpt-test",
        },
      },
      codexAccounts: [
        { id: "main", email: "main@example.test", isMain: true },
        { id: "pool-a", email: "pool@example.test", isMain: false, chatgptAccountId: "acct-pool-a" },
      ],
      activeCodexAccountId: "pool-a",
      upstreamFailoverThreshold: 3,
    } as EpxConfig);
    saveCodexAccountCredential("pool-a", {
      accessToken: "pool-access-token",
      refreshToken: "pool-refresh-token",
      expiresAt: Date.now() + 5 * 60_000,
      chatgptAccountId: "acct-pool-a",
    });

    const server = startServer(0);
    try {
      const response = await fetch(new URL("/v1/responses", server.url), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer inbound-main-token",
        },
        body: JSON.stringify({ model: "test-openai/gpt-test", input: "hello", stream: true }),
      });

      expect(response.status).toBe(200);
      const text = await response.text();
      expect(text).toContain("response.failed");
      expect(getCodexUpstreamHealth("pool-a")).toBeNull();
    } finally {
      await server.stop(true);
      await upstream.stop(true);
    }
  });
});

describe("GET /v1/catalog remote data plane", () => {
  test("management and data-plane routes return byte-identical catalog bodies", async () => {
    saveConfig(remoteCatalogConfig());
    writeRemoteCatalog();
    const server = startServer(0);
    try {
      const management = await fetch(new URL("/api/catalog", server.url), { headers: managementHeaders() });
      const remote = await fetch(new URL("/v1/catalog", server.url), {
        headers: { "x-easyproxy-api-key": REMOTE_DATA_KEY },
      });
      const managementBytes = new Uint8Array(await management.arrayBuffer());
      const remoteBytes = new Uint8Array(await remote.arrayBuffer());
      expect(management.status).toBe(200);
      expect(remote.status).toBe(200);
      expect(remoteBytes).toEqual(managementBytes);
      expect(new TextDecoder().decode(remoteBytes)).toBe(REMOTE_CATALOG_BYTES);
      // Management ETag spelling is hex, per the shipped catalogEtag() in
      // src/server/catalog-download.ts. An earlier revision of this phase used a
      // "sha256-<base64url>" spelling from its own serializer, which no longer exists.
      const expectedEtag = `"${createHash("sha256").update(remoteBytes).digest("hex")}"`;
      // The bytes are identical across planes, but the caching contract is not: the
      // management route may carry a validator because its representation does not vary by
      // data-key identity, while this one must not. Asserting the management ETag here keeps
      // the byte-identity claim honest without implying the remote route offers one.
      expect(management.headers.get("etag")).toBe(expectedEtag);
      expect(remote.headers.get("etag")).toBeNull();
      expect(remote.headers.get("cache-control")).toBe("no-store");
      expect(remote.headers.get("x-easyproxy-key-id")).toBe("remote-key");
    } finally {
      await server.stop(true);
    }
  });

  test("admission accepts configured dedicated and bearer keys, and rejects every foreign class", async () => {
    saveConfig(remoteCatalogConfig());
    writeRemoteCatalog();
    const server = startServer(0);
    try {
      const cases = [
        [{ "x-easyproxy-api-key": REMOTE_DATA_KEY }, 200, "remote-key"],
        [{ authorization: `Bearer ${REMOTE_DATA_KEY}` }, 200, "remote-key"],
        // Accepted, matching /v1/models and the AUTH_MATRIX row this route shipped with in
        // #809. An earlier revision of this phase rejected x-api-key here for least-privilege
        // reasons, but this route forwards no caller credential upstream, so the header
        // carries no extra authority — and rejecting it 401s Anthropic-SDK clients holding a
        // perfectly valid data credential. The narrowing was a behavior regression against
        // shipped code, not a hardening.
        [{ "x-api-key": REMOTE_DATA_KEY }, 200, "remote-key"],
        [{ authorization: "Bearer foreign-key" }, 401, null],
        [{ authorization: `Bearer ${configuredAdminToken() ?? "missing-admin"}` }, 401, null],
        [{ "x-easyproxy-api-key": REMOTE_DATA_KEY, origin: "https://attacker.test" }, 403, null],
        [{}, 401, null],
      ] as const;
      for (const [headers, status, keyId] of cases) {
        const response = await fetch(new URL("/v1/catalog", server.url), { headers });
        expect(response.status).toBe(status);
        expect(response.headers.get("x-easyproxy-key-id")).toBe(keyId);
      }
    } finally {
      await server.stop(true);
    }
  });

  test("environment-token and loopback admission never emit a configured key id", async () => {
    process.env.EASYPROXY_API_AUTH_TOKEN = "environment-catalog-token";
    saveConfig(remoteCatalogConfig());
    writeRemoteCatalog();
    const remote = startServer(0);
    try {
      const response = await fetch(new URL("/v1/catalog", remote.url), {
        headers: { "x-easyproxy-api-key": "environment-catalog-token" },
      });
      expect(response.status).toBe(200);
      expect(response.headers.get("x-easyproxy-key-id")).toBeNull();
    } finally {
      await remote.stop(true);
    }

    const loopbackConfig = remoteCatalogConfig();
    loopbackConfig.hostname = "127.0.0.1";
    saveConfig(loopbackConfig);
    const loopback = startServer(0);
    try {
      const response = await fetch(new URL("/v1/catalog", loopback.url));
      expect(response.status).toBe(200);
      expect(response.headers.get("x-easyproxy-key-id")).toBeNull();
    } finally {
      await loopback.stop(true);
    }
  });

  test("an unsafe configured key id is omitted with one id-free warning", async () => {
    const unsafeId = "unsafe key id";
    saveConfig(remoteCatalogConfig(unsafeId));
    writeRemoteCatalog();
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    const server = startServer(0);
    try {
      const response = await fetch(new URL("/v1/catalog", server.url), {
        headers: { "x-easyproxy-api-key": REMOTE_DATA_KEY },
      });
      expect(response.status).toBe(200);
      expect(response.headers.get("x-easyproxy-key-id")).toBeNull();
      // Other subsystems (config repair, provider migration) may warn during startup;
      // this contract is about the remote-catalog warning specifically: exactly one,
      // and it never echoes the unsafe id.
      const remoteCatalogWarns = warnSpy.mock.calls
        .map(call => call.map(String).join(" "))
        .filter(line => line.includes("[remote-catalog]"));
      expect(remoteCatalogWarns).toHaveLength(1);
      expect(remoteCatalogWarns[0]).not.toContain(unsafeId);
      expect(warnSpy.mock.calls.flat().map(String).join(" ")).not.toContain(unsafeId);
    } finally {
      await server.stop(true);
      warnSpy.mockRestore();
    }
  });

  test("no conditional request can elicit a 304, and no validator is offered to build one from", async () => {
    // The response body varies by key identity, so a shared strong validator would let a
    // store revalidate one identity's representation for another. The route therefore
    // carries no ETag at all: there is nothing for a client to send back, and every
    // If-None-Match spelling — including ones that would match a validator if one existed —
    // gets the full body. An earlier revision of this phase asserted the opposite here.
    saveConfig(remoteCatalogConfig());
    writeRemoteCatalog();
    const server = startServer(0);
    try {
      const first = await fetch(new URL("/v1/catalog", server.url), {
        headers: { "x-easyproxy-api-key": REMOTE_DATA_KEY },
      });
      expect(first.status).toBe(200);
      expect(first.headers.get("etag")).toBeNull();
      expect(first.headers.get("cache-control")).toBe("no-store");

      for (const validator of ['"sha256-anything"', 'W/"sha256-anything"', '"stale", "other"', "*", "malformed"]) {
        const response = await fetch(new URL("/v1/catalog", server.url), {
          headers: { "x-easyproxy-api-key": REMOTE_DATA_KEY, "if-none-match": validator },
        });
        expect(response.status).toBe(200);
        expect(await response.text()).toBe(REMOTE_CATALOG_BYTES);
        expect(response.headers.get("etag")).toBeNull();
        expect(response.headers.get("cache-control")).toBe("no-store");
      }
    } finally {
      await server.stop(true);
    }
  });

  test("method and path matching stay exact ahead of the unknown-v1 guard", async () => {
    saveConfig(remoteCatalogConfig());
    writeRemoteCatalog();
    const server = startServer(0);
    try {
      for (const [path, method] of [
        ["/v1/catalog", "POST"],
        ["/v1/catalog/", "GET"],
        ["/v1/does-not-exist", "GET"],
      ] as const) {
        const response = await fetch(new URL(path, server.url), {
          method,
          headers: { "x-easyproxy-api-key": REMOTE_DATA_KEY },
        });
        expect(response.status).toBe(404);
        expect(response.headers.get("content-type")).toContain("application/json");
        expect(await response.json()).toMatchObject({ error: { code: "not_found" } });
        expect(response.headers.get("x-easyproxy-key-id")).toBeNull();
      }
    } finally {
      await server.stop(true);
    }
  });
});

describe("POST /easyproxy-session pairing body bound", () => {
  // This endpoint is reachable without a credential, so the body bound has to hold against a
  // caller who controls the framing. The pre-check reads Content-Length, which the caller
  // chooses: omit it and `Number(null ?? "0")` is 0, or send chunked and there is no header
  // to read. Both used to pass the check and reach `req.text()`, which buffers whatever
  // arrives — an unauthenticated caller decided how much memory the process spent.

  test("a chunked body with no Content-Length is bounded rather than buffered whole", async () => {
    saveConfig(remoteCatalogConfig());
    const server = startServer(0);
    try {
      // 512 KiB against a 4 KiB limit, streamed so no Content-Length is sent. The stream
      // reports how many chunks the server actually pulled: a bounded read stops early, an
      // unbounded one drains all of them.
      const chunkCount = 128;
      const chunkBytes = 4 * 1024;
      let pulled = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (pulled >= chunkCount) {
            controller.close();
            return;
          }
          pulled += 1;
          controller.enqueue(new Uint8Array(chunkBytes).fill(0x61));
        },
      });

      const response = await fetch(new URL("/easyproxy-session", server.url), {
        method: "POST",
        headers: { "content-type": "application/json", Origin: "http://localhost" },
        body,
        // Required by fetch for a streaming request body.
        duplex: "half",
      } as RequestInit & { duplex: "half" });

      expect(response.status).toBe(413);
      // The bound is what stopped it, not the peer running out of data.
      expect(pulled).toBeLessThan(chunkCount);
    } finally {
      await server.stop(true);
    }
  });

  test("a body exactly at the limit is still accepted for parsing", async () => {
    saveConfig(remoteCatalogConfig());
    const server = startServer(0);
    try {
      // Exactly 4096 bytes of valid JSON: the bound must reject over-limit bodies without
      // also rejecting one that sits on the limit.
      const filler = "a".repeat(4096 - '{"grant":""}'.length);
      const atLimit = `{"grant":"${filler}"}`;
      expect(Buffer.byteLength(atLimit)).toBe(4096);

      const response = await fetch(new URL("/easyproxy-session", server.url), {
        method: "POST",
        headers: { "content-type": "application/json", Origin: "http://localhost" },
        body: atLimit,
      });

      // 401, not 413: the body was read and parsed, and the grant simply does not exist.
      expect(response.status).toBe(401);
    } finally {
      await server.stop(true);
    }
  });
});
