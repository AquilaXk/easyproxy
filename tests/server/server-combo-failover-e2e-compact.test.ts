import { registerComboForcedEffortCases } from "../helpers/combos/combo-forced-effort-cases";
import { registerComboToolRoutingCases } from "../helpers/combos/combo-tool-routing-cases";
import { comboProviderFactory } from "../helpers/combos/combo-provider";
import { registerComboContextOverflowCases } from "../helpers/combos/combo-context-overflow-cases";
import { registerComboContextHeadroomCases } from "../helpers/combos/combo-context-headroom-cases";
import { sessionLaneIdFromRequest } from "../../src/server/request-log-conversation";
import { afterAll, afterEach, beforeEach, describe, expect, mock, setDefaultTimeout, test } from "bun:test";
import { logsFromApiBody } from "../helpers/server/logs-api";
import { managementFetch as fetch, ManagementRequest as Request } from "../helpers/server/management-auth";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clearComboSelectionState,
  clearComboTargetCooldowns,
  isComboTargetInCooldown,
} from "../../src/combos";
import { readConfigDiagnostics, saveConfig } from "../../src/config";
import type { ProviderAdapter } from "../../src/adapters/base";
import { handleManagementAPI } from "../../src/server/management-api";
import { saveCredential } from "../../src/oauth/store";
import { XAI_OAUTH_DISCOVERY_URL } from "../../src/oauth/xai";
import { XAI_GROK_CLI_BASE_URL } from "../../src/providers/xai-transport";
import type { AdapterEvent, EpxConfig, EpxProviderConfig, EpxProviderContinuationState } from "../../src/types";
import { installIsolatedCodexHome, type IsolatedCodexHome } from "../helpers/codex/isolated-codex-home";
import { clearRequestLogsForTests, hydrateRequestLogsFromDisk, httpStatusForRequestLogTerminal, inspectResponseLogSsePayload, type RequestLogContext } from "../../src/server/request-log";
import { responseWithDeferredRequestLog } from "../../src/server/relay";
import { readUsageEntries } from "../../src/usage/log";
import { saveCodexAccountCredential } from "../../src/codex/account-store";
import {
  clearCodexUpstreamHealth,
  formatCodexProviderForLog,
  getCodexUpstreamHealth,
  getCodexQuotaHealthSnapshot,
  codexQuotaScopeForModel,
} from "../../src/codex/routing";
import { clearAccountQuota, getAccountQuota } from "../../src/codex/quota";
import { startServer } from "../../src/server";
import { fakeChatGptJwt } from "../helpers/codex/fake-chatgpt-jwt";
import { catalogConvergenceFactory } from "../helpers/codex/catalog-convergence";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { chatErrorStream, chatStream, chatSuccess, chatTruncatedZeroOutputStream, responsesSuccess } from "../helpers/combos/combo-failover-upstream";
import { acquireOwnedSpendHome } from "../helpers/server/owned-spend-home";
import { heldResponse } from "../helpers/server/held-response";
import {
  clearResponseStateForTests,
  flushResponseState,
  responseStatePersistPendingForTests,
} from "../../src/responses/state";
import { clearCursorThreadContinuityForTests } from "../../src/adapters/cursor/thread-continuity";
import { COMPACT_PROMPT, encodeCompactionSummary } from "../../src/responses/compaction";
import { clearKeyCooldowns } from "../../src/providers/key-failover";
import { consumeComboFailure, createChildPassthroughCallbackGate } from "../../src/server/responses/core";
import { clearComboRecallForTests, recallComboForLane, reconcileComboRecall } from "../../src/server/responses/combo-session-recall";
import { captureConfigGeneration } from "../../src/lib/state-store-sweeper";

// Full-suite Windows load: startServer + combo rename/delete management flows exceed the
// default 5s per-test budget (same flake class as 810fa115 / claude-management-api).
setDefaultTimeout(30_000);

// `mock.module` outlives this file: Bun keeps both overrides below for every file that runs after
// this one in the same process. These are spread snapshots of the real modules, taken before them.
const actualResolver = { ...(await import("../../src/server/adapter-resolve")) };
const actualResolveAdapter = actualResolver.resolveAdapter;
const actualRetry = { ...(await import("../../src/lib/upstream-retry")) };
const actualFetchWithTransientRetry = actualRetry.fetchWithTransientRetry;
const { createCursorAdapter } = await import("../../src/adapters/cursor");
import type { CursorTransportFactory } from "../../src/adapters/cursor/transport";
let customRunTurn: NonNullable<ProviderAdapter["runTurn"]> | undefined;
let customFetchResponse: NonNullable<ProviderAdapter["fetchResponse"]> | undefined;
const provider = comboProviderFactory(() => customFetchResponse);
let customTransientResponse: (() => Promise<Response>) | undefined;
let customUsageEstimate: ((model: string) => number | undefined) | undefined;
let customCursorTransportFactory: CursorTransportFactory | undefined;

mock.module("../../src/server/adapter-resolve", () => ({
  ...actualResolver,
  resolveAdapter(provider: EpxProviderConfig, cacheRetention?: "none" | "short" | "long") {
    if (provider.adapter === "cursor" && customCursorTransportFactory) {
      // Real cursor adapter (adapter.name === "cursor") over a fake transport, so server-level
      // tests can drive the genuine continuation/persistence policy without a live socket.
      return createCursorAdapter(provider, { createTransport: customCursorTransportFactory });
    }
    if (
      provider.adapter === "test-run-turn"
      || provider.adapter === "test-kiro"
      || provider.adapter === "test-owned"
    ) {
      const adapter: ProviderAdapter = {
        name: provider.adapter === "test-kiro" ? "kiro" : provider.adapter,
        buildRequest: () => ({ url: provider.baseUrl, method: "POST", headers: {}, body: "" }),
        async *parseStream(): AsyncGenerator<AdapterEvent> {
          yield { type: "error", message: "test runTurn adapter does not use parseStream" };
        },
        async runTurn(parsed, incoming, emit) {
          if (!customRunTurn) throw new Error("custom runTurn not installed");
          await customRunTurn(parsed, incoming, emit);
        },
      };
      return adapter;
    }
    if (provider.adapter === "test-response") {
      const base = actualResolveAdapter({ ...provider, adapter: "openai-chat" }, cacheRetention);
      return {
        ...base,
        name: "test-response",
        async buildRequest(parsed, options) {
          const request = await base.buildRequest(parsed, options);
          const estimate = customUsageEstimate?.(parsed.modelId);
          return estimate === undefined
            ? request
            : { ...request, usageLog: { inputTokens: estimate } };
        },
        async fetchResponse(request, context) {
          if (!customFetchResponse) throw new Error("custom fetchResponse not installed");
          return context!.executor!(request.url, { method: request.method, headers: request.headers,
            body: request.body, signal: context?.abortSignal });
        },
      };
    }
    return actualResolveAdapter(provider, cacheRetention);
  },
}));

mock.module("../../src/lib/upstream-retry", () => ({
  ...actualRetry,
  fetchWithTransientRetry(
    ...args: Parameters<typeof actualFetchWithTransientRetry>
  ): ReturnType<typeof actualFetchWithTransientRetry> {
    if (customTransientResponse) return customTransientResponse();
    return actualFetchWithTransientRetry(...args);
  },
}));

afterAll(() => {  // Put the real modules back for every later file in the same process.
  mock.module("../../src/server/adapter-resolve", () => actualResolver);
  mock.module("../../src/lib/upstream-retry", () => actualRetry);
});

const { handleResponses } = await import("../../src/server/responses");
const { handleResponsesCompact } = await import("../../src/server/responses/compact");
type HandleOptions = NonNullable<Parameters<typeof handleResponses>[3]>;

const TOKEN_ENDPOINT = "https://auth.x.ai/oauth/token";
const XAI_CHAT_ENDPOINT = `${XAI_GROK_CLI_BASE_URL}/chat/completions`;

let testDir = "";
let previousHome: string | undefined;
let previousCursorToken: string | undefined;
let isolatedCodexHome: IsolatedCodexHome | null = null;
let originalFetch: typeof fetch;
let originalNow: () => number;
const servers: Array<ReturnType<typeof Bun.serve>> = [];

// A case that calls a handler directly never takes the writer lease startServer takes, so its
// dispatch is refused. Taken at the dispatch helpers rather than file-wide: the cases that do
// start a real server already own it, and this only ever adds a reference on the same home.
let releaseSpendHome: (() => void) | undefined;
const takeSpendHome = (): void => { releaseSpendHome ??= acquireOwnedSpendHome(); };
// Every turn these helpers hand back. A row that asserts only on a status leaves a
// transformed body unread, and cancelling those before the listeners stop is what keeps a
// reader from settling against the journal after its lease is gone.
const pendingTurns: Response[] = [];
function trackTurn(response: Response): Response { pendingTurns.push(response); return response; }

beforeEach(() => {
  originalFetch = globalThis.fetch;
  originalNow = Date.now;
  previousHome = process.env.EASYPROXY_HOME;
  previousCursorToken = process.env.EASYPROXY_CURSOR_TEST_TOKEN;
  delete process.env.EASYPROXY_CURSOR_TEST_TOKEN;
  isolatedCodexHome = installIsolatedCodexHome("epx-combo-030-codex-");
  testDir = mkdtempSync(join(tmpdir(), "epx-combo-030-"));
  process.env.EASYPROXY_HOME = testDir;
  clearComboSelectionState();
  clearComboRecallForTests();
  clearComboTargetCooldowns();
  clearKeyCooldowns();
  clearCodexUpstreamHealth();
  customRunTurn = undefined;
  customFetchResponse = undefined;
  customTransientResponse = undefined;
  customUsageEstimate = undefined;
  customCursorTransportFactory = undefined;
  clearRequestLogsForTests();
  clearResponseStateForTests();
  clearCursorThreadContinuityForTests();
});

afterEach(async () => {
  let responseStatePending = true;
  let cancelFailure: unknown;
  try {
    // Rows that assert only on a status leave a transformed body unread. Cancelling those first
    // means no reader is still attached when the listeners stop and the lease is given back. A
    // cancel that throws fails the case rather than being swallowed, but not before every other
    // turn and the listeners below have had their chance to close.
    for (const turn of pendingTurns.splice(0)) {
      if (turn.bodyUsed || !turn.body || turn.body.locked) continue;
      try { await turn.body.cancel(); }
      catch (error) { cancelFailure ??= error; }
    }
    for (const server of servers.splice(0)) await server.stop(true);
    await flushResponseState();
    responseStatePending = responseStatePersistPendingForTests();
  } finally {
    // After the listeners are stopped and the response state is flushed, both of which can
    // still account against the journal, and before the home below is removed.
    releaseSpendHome?.();
    releaseSpendHome = undefined;
    clearResponseStateForTests();
    clearCursorThreadContinuityForTests();
    globalThis.fetch = originalFetch;
    Date.now = originalNow;
    if (previousHome === undefined) delete process.env.EASYPROXY_HOME;
    else process.env.EASYPROXY_HOME = previousHome;
    if (previousCursorToken === undefined) delete process.env.EASYPROXY_CURSOR_TEST_TOKEN;
    else process.env.EASYPROXY_CURSOR_TEST_TOKEN = previousCursorToken;
    isolatedCodexHome?.restore();
    isolatedCodexHome = null;
    if (testDir) removeTreeWithRetry(testDir);
    clearComboSelectionState();
    clearComboRecallForTests();
    clearComboTargetCooldowns();
    clearKeyCooldowns();
    clearCodexUpstreamHealth();
    clearRequestLogsForTests();
  }
  if (cancelFailure !== undefined) throw cancelFailure;
  expect(responseStatePending).toBe(false);
});

function serve(handler: (request: Request) => Response | Promise<Response>) {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler });
  servers.push(server);
  return server;
}

function baseUrl(server: ReturnType<typeof Bun.serve>): string {
  return `${server.url.toString().replace(/\/$/, "")}/v1`;
}

function comboConfig(
  providers: EpxConfig["providers"],
  targets = Object.keys(providers).map((name, index) => ({ provider: name, model: `m${index + 1}` })),
  extra: Partial<NonNullable<EpxConfig["combos"]>[string]> = {},
): EpxConfig {
  return {
    port: 0,
    defaultProvider: Object.keys(providers)[0]!,
    providers,
    combos: { free: { strategy: "failover", targets, ...extra } },
  };
}

async function post(
  config: EpxConfig,
  raw: Record<string, unknown> = {},
  options: HandleOptions = {},
  headers: Record<string, string> = {},
): Promise<Response> {
  takeSpendHome();
  return trackTurn(await handleResponses(new Request("http://localhost/v1/responses", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ model: "combo/free", input: "hello", stream: false, ...raw }),
  }), config, { model: "", provider: "" }, options));
}

let loggedRequestSequence = 0;

async function postLogged(
  config: EpxConfig,
  raw: Record<string, unknown> = {},
  options: HandleOptions = {},
  headers: Record<string, string> = {},
): Promise<Response> {
  const logCtx: RequestLogContext = { model: "", provider: "" };
  const start = Date.now();
  takeSpendHome();
  const response = await handleResponses(new Request("http://localhost/v1/responses", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ model: "combo/free", input: "hello", stream: false, ...raw }),
  }), config, logCtx, options);
  loggedRequestSequence += 1;
  return trackTurn(responseWithDeferredRequestLog(
    response,
    `combo-test-${loggedRequestSequence}`,
    start,
    logCtx,
  ));
}

async function postModelLogged(
  config: EpxConfig,
  model: string,
  raw: Record<string, unknown> = {},
  options: HandleOptions = {},
  headers: Record<string, string> = {},
): Promise<Response> {
  const logCtx: RequestLogContext = { model: "", provider: "" };
  const start = Date.now();
  takeSpendHome();
  const response = await handleResponses(new Request("http://localhost/v1/responses", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ model, input: "hello", stream: false, ...raw }),
  }), config, logCtx, options);
  loggedRequestSequence += 1;
  return trackTurn(responseWithDeferredRequestLog(
    response,
    `direct-test-${loggedRequestSequence}`,
    start,
    logCtx,
  ));
}

async function latestAttemptReceipts(config: EpxConfig) {
  const response = await management(config, "GET", "/api/logs?tail=1");
  const logs = logsFromApiBody(await response!.json());
  const usage = readUsageEntries();
  return { log: logs[0]!, usage: usage.at(-1)! };
}

async function expectCancelledAttemptReceipt(
  config: EpxConfig,
  expected: { provider: string; model: string; adapter: string },
): Promise<void> {
  const { log, usage } = await latestAttemptReceipts(config);
  for (const receipt of [log, usage]) {
    expect(receipt).toMatchObject({
      provider: "combo",
      model: "combo/free",
      attempts: [{ ...expected, status: 499 }],
    });
    expect((receipt.attempts as unknown[])).toHaveLength(1);
  }
}

interface SseFrame {
  event?: string;
  data: Record<string, unknown>;
}

async function collectSse(response: Response): Promise<SseFrame[]> {
  const text = await response.text();
  return text.split("\n\n").flatMap(block => {
    if (!block.trim()) return [];
    let event: string | undefined;
    let data = "";
    for (const line of block.split("\n")) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      if (line.startsWith("data:")) data += line.slice(5).trim();
    }
    if (!data || data === "[DONE]") return [];
    try {
      return [{ ...(event ? { event } : {}), data: JSON.parse(data) as Record<string, unknown> }];
    } catch {
      return [];
    }
  });
}

async function management(
  config: EpxConfig,
  method: string,
  path: string,
  body?: unknown,
): Promise<Response | null> {
  const request = new Request(`http://localhost${path}`, {
    method,
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return handleManagementAPI(request, new URL(request.url), config, {
    createManagementConvergeCodex: catalogConvergenceFactory(),
  });
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

async function within<T>(promise: Promise<T>, ms = 2_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function heldNativeTerminal(payload: Record<string, unknown>) {
  const release = deferred();
  const encoder = new TextEncoder();
  const upstream = serve(() => new Response(new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(encoder.encode(`event: response.output_text.delta\ndata: ${JSON.stringify({
        type: "response.output_text.delta", item_id: "msg_late", output_index: 0,
        content_index: 0, delta: "already visible",
      })}\n\n`));
      await release.promise;
      controller.enqueue(encoder.encode(`event: ${payload.type}\ndata: ${JSON.stringify(payload)}\n\n`));
      controller.close();
    },
  }), { headers: { "content-type": "text/event-stream" } }));
  return { upstream, release: release.resolve };
}


describe("server combo failover 030 activation matrix (compact and capability)", () => {
  test("xAI 401 refresh stays within one target and succeeds without backup", async () => {
    await saveCredential("xai", {
      access: "xai-old",
      refresh: "xai-refresh",
      expires: Date.now() + 3_600_000,
      accountId: "acct-xai",
      source: "oauth",
    });
    let refreshHits = 0;
    let backupHits = 0;
    const auth: string[] = [];
    globalThis.fetch = (async (input, init) => {
      const url = typeof input === "object" && input !== null && "url" in input ? String((input as Request).url) : String(input);
      if (url === XAI_OAUTH_DISCOVERY_URL) {
        return Response.json({ authorization_endpoint: "https://auth.x.ai/oauth/authorize", token_endpoint: TOKEN_ENDPOINT });
      }
      if (url === TOKEN_ENDPOINT) {
        refreshHits += 1;
        return Response.json({ access_token: "xai-fresh", refresh_token: "xai-refresh-2", expires_in: 3600 });
      }
      if (url === XAI_CHAT_ENDPOINT) {
        const bearer = new Headers(init?.headers).get("authorization") ?? "";
        auth.push(bearer);
        return bearer === "Bearer xai-old"
          ? Response.json({ error: { message: "rejected" } }, { status: 401 })
          : chatSuccess("xai refreshed", "grok");
      }
      return originalFetch(input, init);
    }) as typeof fetch;
    const backup = serve(() => {
      backupHits += 1;
      return chatSuccess("unused");
    });
    const config = comboConfig({
      xai: { adapter: "openai-chat", baseUrl: "https://api.x.ai/v1", authMode: "oauth" },
      b: provider("openai-chat", baseUrl(backup), "key-b"),
    }, [{ provider: "xai", model: "grok" }, { provider: "b", model: "m2" }]);
    expect((await post(config)).status).toBe(200);
    expect(refreshHits).toBe(1);
    expect(auth).toEqual(["Bearer xai-old", "Bearer xai-fresh"]);
    expect(backupHits).toBe(0);
  });

  test("backup 401 never triggers xAI refresh or receives an xAI bearer", async () => {
    for (const includeC of [false, true]) {
      clearComboSelectionState();
      clearComboTargetCooldowns();
      await saveCredential("xai", {
        access: "xai-live",
        refresh: "xai-refresh",
        expires: Date.now() + 3_600_000,
        accountId: "acct-xai",
        source: "oauth",
      });
      let refreshHits = 0;
      const backupAuth: string[] = [];
      const captured = new Set<string>();
      globalThis.fetch = (async (input, init) => {
        const url = input instanceof Request ? input.url : String(input);
        const headers = new Headers(init?.headers);
        captured.add(JSON.stringify([...headers.entries()]));
        if (typeof init?.body === "string") captured.add(init.body);
        if (url === XAI_OAUTH_DISCOVERY_URL) {
          return Response.json({ authorization_endpoint: "https://auth.x.ai/oauth/authorize", token_endpoint: TOKEN_ENDPOINT });
        }
        if (url === TOKEN_ENDPOINT) {
          refreshHits += 1;
          return Response.json({ access_token: "xai-refreshed-secret", refresh_token: "refresh", expires_in: 3600 });
        }
        if (url === XAI_CHAT_ENDPOINT) {
          return Response.json({ error: { message: "xai unavailable" } }, { status: 503 });
        }
        if (url.includes("/b/v1/chat/completions")) {
          backupAuth.push(headers.get("authorization") ?? "");
          return Response.json({ error: { message: "backup key rejected" } }, { status: 401 });
        }
        if (url.includes("/c/v1/chat/completions")) return chatSuccess("third target", "m3");
        return originalFetch(input, init);
      }) as typeof fetch;
      const local = serve(request => originalFetch(request));
      const root = local.url.toString().replace(/\/$/, "");
      const providers: EpxConfig["providers"] = {
        xai: { adapter: "openai-chat", baseUrl: "https://api.x.ai/v1", authMode: "oauth" },
        b: provider("openai-chat", `${root}/b/v1`, "key-b"),
        ...(includeC ? { c: provider("openai-chat", `${root}/c/v1`, "key-c") } : {}),
      };
      const targets = [
        { provider: "xai", model: "grok" },
        { provider: "b", model: "m2" },
        ...(includeC ? [{ provider: "c", model: "m3" }] : []),
      ];
      const response = await post(comboConfig(providers, targets));
      expect(response.status).toBe(includeC ? 200 : 401);
      expect(refreshHits).toBe(0);
      expect(backupAuth).toEqual(["Bearer key-b"]);
      expect([...captured].join("\n")).not.toContain("xai-refreshed-secret");
      expect([...captured].filter(value => value.includes("/b/")).join("\n")).not.toContain("xai-live");
      globalThis.fetch = originalFetch;
      await local.stop(true);
      servers.splice(servers.indexOf(local), 1);
    }
  });

  test("committed runTurn heartbeat text error never replays on backup", async () => {
    let aHits = 0;
    let bHits = 0;
    customRunTurn = async (_parsed, _incoming, emit) => {
      aHits += 1;
      emit({ type: "heartbeat" });
      emit({ type: "text_delta", text: "once" });
      emit({ type: "error", message: "late failure" });
    };
    const b = serve(() => {
      bHits += 1;
      return chatStream("duplicate");
    });
    const config = comboConfig({
      a: provider("test-run-turn", "test://run-turn", "key-a"),
      b: provider("openai-chat", baseUrl(b), "key-b"),
    });
    const response = await post(config, { stream: true });
    const frames = await collectSse(response);
    expect(aHits).toBe(1);
    expect(bHits).toBe(0);
    expect(frames.filter(frame => frame.event === "response.output_text.delta"))
      .toEqual([expect.objectContaining({ data: expect.objectContaining({ delta: "once" }) })]);
    expect(frames.filter(frame => frame.event === "response.failed")).toHaveLength(1);
    expect(frames.some(frame => frame.event === "response.completed")).toBe(false);
  });

  test("runTurn control-only late errors stay on the adapter-owned stream", async () => {
    let aHits = 0;
    let bHits = 0;
    customRunTurn = async (_parsed, _incoming, emit) => {
      aHits += 1;
      // preflightAdapterEvents commits this custom transport at its first
      // non-heartbeat event even though the bridge emits no visible output.
      emit({ type: "assistant_boundary" });
      emit({ type: "error", message: "late runTurn failure" });
    };
    const b = serve(() => {
      bHits += 1;
      return chatStream("must not replay");
    });
    const config = comboConfig({
      a: provider("test-run-turn", "test://run-turn", "key-a"),
      b: provider("openai-chat", baseUrl(b), "key-b"),
    });
    const response = await post(config, { stream: true });
    const frames = await collectSse(response);
    expect(aHits).toBe(1);
    expect(bHits).toBe(0);
    expect(frames.filter(frame => frame.event === "response.failed")).toHaveLength(1);
    expect(frames.some(frame => frame.event === "response.output_text.delta")).toBe(false);
  });

  test("PATCH-disable-all returns combo_unavailable without any fallback hit", async () => {
    let aHits = 0;
    let bHits = 0;
    let cHits = 0;
    const a = serve(() => { aHits += 1; return chatSuccess("a"); });
    const b = serve(() => { bHits += 1; return chatSuccess("b"); });
    const c = serve(() => { cHits += 1; return chatSuccess("default"); });
    const config: EpxConfig = {
      port: 0,
      defaultProvider: "c",
      providers: {
        a: provider("openai-chat", baseUrl(a), "key-a"),
        b: provider("openai-chat", baseUrl(b), "key-b"),
        c: provider("openai-chat", baseUrl(c), "key-c"),
      },
    };
    saveConfig(config);
    expect((await management(config, "PUT", "/api/combos", {
      id: "free",
      combo: { targets: [{ provider: "a", model: "m1" }, { provider: "b", model: "m2" }] },
    }))?.status).toBe(200);
    expect((await management(config, "PATCH", "/api/providers?name=a", { disabled: true }))?.status).toBe(200);
    expect((await management(config, "PATCH", "/api/providers?name=b", { disabled: true }))?.status).toBe(200);
    const reloaded = readConfigDiagnostics().config;
    const response = await post(reloaded);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      error: { type: "server_error", code: "combo_unavailable" },
    });
    expect([aHits, bHits, cHits]).toEqual([0, 0, 0]);
  });

  test("existence gate preserves physical combo provider and unknown routeModel 404", async () => {
    let physicalHits = 0;
    let memberHits = 0;
    let defaultHits = 0;
    let physicalModel = "";
    const physical = serve(async request => {
      physicalHits += 1;
      physicalModel = (await request.json() as { model?: string }).model ?? "";
      return chatSuccess("physical combo", "model");
    });
    const physicalConfig: EpxConfig = {
      port: 0,
      defaultProvider: "combo",
      providers: { combo: provider("openai-chat", baseUrl(physical), "key-combo") },
    };
    const physicalResponse = await post(physicalConfig, { model: "combo/model" });
    expect(physicalResponse.status).toBe(200);
    expect(physicalHits).toBe(1);
    expect(physicalModel).toBe("model");

    const member = serve(() => { memberHits += 1; return chatSuccess("member"); });
    const fallback = serve(() => { defaultHits += 1; return chatSuccess("default"); });
    const unknownConfig: EpxConfig = {
      port: 0,
      defaultProvider: "fallback",
      providers: {
        member: provider("openai-chat", baseUrl(member), "key-member"),
        fallback: provider("openai-chat", baseUrl(fallback), "key-fallback"),
      },
      combos: { free: { targets: [{ provider: "member", model: "m1" }] } },
    };
    const unknown = await post(unknownConfig, { model: "combo/missing" });
    expect(unknown.status).toBe(404);
    expect([memberHits, defaultHits]).toEqual([0, 0]);
  });

  test("failed passthrough child callbacks stay buffered and only B finalizes", async () => {
    const terminalFrame = (status: "failed" | "completed") => [
      `event: response.${status}`,
      `data: ${JSON.stringify({ type: `response.${status}`, response: {
        id: `resp_${status}`, status, model: status === "completed" ? "final-b" : "failed-a", output: [],
        ...(status === "failed" ? { error: { code: "rate_limit_exceeded", message: "discarded quota failure" } } : {}),
      } })}`,
      "",
      "",
    ].join("\n");
    const a = serve(() => new Response(terminalFrame("failed"), {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    }));
    const b = serve(() => new Response(terminalFrame("completed"), {
      headers: { "content-type": "text/event-stream" },
    }));
    const config = comboConfig({
      a: provider("openai-responses", baseUrl(a), "key-a"),
      b: provider("openai-responses", baseUrl(b), "key-b"),
    });
    const finalized = deferred();
    const statuses: string[] = [];
    const models: string[] = [];
    const completed = deferred();
    let cancels = 0;
    const parent: RequestLogContext = { model: "", provider: "" };
    const snapshots: RequestLogContext[] = [];
    takeSpendHome();
    const response = trackTurn(await handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST", headers: { "content-type": "application/json", session_id: "hop-recall" },
      body: JSON.stringify({ model: "combo/free", input: "hello", stream: true }),
    }), config, parent, {
      onResponseComplete: model => { models.push(model); completed.resolve(); },
      onNativePassthroughTerminal: status => {
        statuses.push(status);
        snapshots.push({ ...parent });
        finalized.resolve();
      },
      onNativePassthroughCancel: () => { cancels += 1; },
    }));
    expect(response.status).toBe(200);
    await response.text();
    await within(finalized.promise);
    await within(completed.promise);
    expect(models).toEqual(["final-b"]);
    expect(recallComboForLane(config, sessionLaneIdFromRequest(new Headers({ session_id: "hop-recall" })), "final-b")).toBe("free");
    expect(recallComboForLane(config, sessionLaneIdFromRequest(new Headers({ session_id: "hop-recall" })), "m1")).toBeUndefined();
    expect(statuses).toEqual(["completed"]);
    expect(cancels).toBe(0);
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]).toMatchObject({ provider: "combo", model: "combo/free", resolvedModel: "m2" });
    for (const field of ["terminalHttpStatus", "terminalIncompleteReason", "terminalErrorCode", "upstreamError"] as const) {
      expect(snapshots[0]![field]).toBeUndefined();
    }
    expect(parent.attempts).toMatchObject([
      { provider: "a", model: "m1", status: 429 },
      { provider: "b", model: "m2" },
    ]);
  });

  test("a metadata-less committed child preserves independently inspected parent metadata and scope", async () => {
    const held = heldNativeTerminal({
      type: "response.incomplete",
      response: { ...responsesSuccess("already visible", "m1"), status: "incomplete" },
    });
    const config = comboConfig({ a: provider("openai-responses", baseUrl(held.upstream), "key-a") });
    config.streamMode = "legacy-tee";
    const parent: RequestLogContext = { model: "", provider: "" };
    const finalized = deferred();
    const observed: Array<{ status: number; log: RequestLogContext }> = [];
    try {
      takeSpendHome();
      const response = await within(handleResponses(new Request("http://localhost/v1/responses", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "combo/free", input: "hello", stream: true }),
      }), config, parent, {
        onNativePassthroughTerminal: status => {
          observed.push({ status: httpStatusForRequestLogTerminal(status, parent), log: { ...parent } });
          finalized.resolve();
        },
      }));
      expect(response.status).toBe(200);
      expect(observed).toHaveLength(0);
      const parentTrace = parent.routeDecision;
      const parentAttempts = parent.attempts;
      parent.firstOutputMs = 17;
      // Scope-boundary regression, not a claim about WS scheduling: the WS
      // bridge can inspect into its parent log independently of child inspection.
      // Populate that state through the real inspector after preflight committed;
      // the held child terminal deliberately defines none of these four fields.
      inspectResponseLogSsePayload(parent, JSON.stringify({
        type: "response.incomplete",
        response: {
          incomplete_details: { reason: "usage_limit_reached" },
          error: { message: "parent-observed quota" },
        },
      }));
      expect(parent.terminalHttpStatus).toBe(429);
      held.release();
      expect(await within(response.text())).toContain("response.incomplete");
      await within(finalized.promise);
      expect(observed).toHaveLength(1);
      expect(observed[0]).toMatchObject({
        status: 429,
        log: {
          provider: "combo", model: "combo/free", requestedModel: "combo/free",
          resolvedModel: "m1", comboId: "free", firstOutputMs: 17,
          terminalHttpStatus: 429, terminalIncompleteReason: "usage_limit_reached",
          upstreamError: "parent-observed quota",
        },
      });
      expect(observed[0]!.log.routeDecision).toBe(parentTrace);
      expect(observed[0]!.log.attempts).toBe(parentAttempts);
    } finally {
      held.release();
    }
  });

  test("connect cancellation wins with 499, no backup, warning, or cooldown", async () => {
    let bHits = 0;
    const a = heldResponse(serve);
    const b = serve(() => { bHits += 1; return chatSuccess("must not run"); });
    const config = comboConfig({
      a: provider("openai-chat", baseUrl(a.server), "key-a"),
      b: provider("openai-chat", baseUrl(b), "key-b"),
    });
    const abort = new AbortController();
    const warnings: unknown[][] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => { warnings.push(args); };
    try {
      const pending = postLogged(config, {}, { abortSignal: abort.signal });
      await within(a.started, 10_000);
      abort.abort(new DOMException("client closed", "AbortError"));
      const response = await within(pending, 10_000);
      expect(response.status).toBe(499);
      expect(await response.json()).toMatchObject({ error: { code: "client_cancelled" } });
      await expectCancelledAttemptReceipt(config, { provider: "a", model: "m1", adapter: "openai-chat" });
      expect(bHits).toBe(0);
      expect(warnings.some(row => String(row[0]).includes("[combo]"))).toBe(false);
      expect(isComboTargetInCooldown("free", { provider: "a", model: "m1" })).toBe(false);
    } finally {
      abort.abort();
      a.release();
      console.warn = originalWarn;
    }
  });

  test("failure-body cancellation wins before cooldown or backup", async () => {
    const bodyRead = deferred();
    const bodyCancelled = deferred();
    let cancelled = 0;
    let bHits = 0;
    customFetchResponse = async request => {
      const body = JSON.parse(String(request.body)) as { model?: string };
      if (body.model === "m2") {
        bHits += 1;
        return chatSuccess("must not run");
      }
      let pulls = 0;
      return new Response(new ReadableStream<Uint8Array>({
        pull(controller) {
          pulls += 1;
          if (pulls === 1) controller.enqueue(new TextEncoder().encode("partial"));
          else bodyRead.resolve();
        },
        cancel() {
          cancelled += 1;
          bodyCancelled.resolve();
        },
      }), { status: 429, headers: { "content-type": "application/json" } });
    };
    const config = comboConfig({
      a: provider("test-response", "https://test.invalid/v1", "key-a"),
      b: provider("test-response", "https://test.invalid/v1", "key-b"),
    });
    const abort = new AbortController();
    const pending = postLogged(config, {}, { abortSignal: abort.signal });
    await bodyRead.promise;
    abort.abort(new DOMException("client closed", "AbortError"));
    const response = await pending;
    expect(response.status).toBe(499);
    await response.text();
    await expectCancelledAttemptReceipt(config, { provider: "a", model: "m1", adapter: "test-response" });
    expect(bHits).toBe(0);
    await within(bodyCancelled.promise);
    expect(cancelled).toBe(1);
    expect(isComboTargetInCooldown("free", { provider: "a", model: "m1" })).toBe(false);
  });

  test("200 resolved after abort returns 499 with zero success accounting or callback publication", async () => {
    const started = deferred();
    let waitForAbort = true;
    const models: string[] = [];
    customFetchResponse = async (request, context) => {
      const model = (JSON.parse(String(request.body)) as { model?: string }).model ?? "";
      models.push(model);
      if (waitForAbort) {
        started.resolve();
        await new Promise<void>(resolve => {
          if (context?.abortSignal?.aborted) resolve();
          else context?.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
        });
      }
      return chatSuccess(`ok ${model}`, model);
    };
    const config = comboConfig({
      a: provider("test-response", "https://test.invalid/v1", "key-a"),
      b: provider("test-response", "https://test.invalid/v1", "key-b"),
    }, undefined, { strategy: "round-robin", stickyLimit: 2 });
    const abort = new AbortController();
    let authPublications = 0;
    const pending = postLogged(config, {}, {
      abortSignal: abort.signal,
      onCodexAuthContextResolved: () => { authPublications += 1; },
    });
    await started.promise;
    abort.abort();
    const cancelledResponse = await pending;
    expect(cancelledResponse.status).toBe(499);
    await cancelledResponse.text();
    await expectCancelledAttemptReceipt(config, { provider: "a", model: "m1", adapter: "test-response" });
    expect(authPublications).toBe(0);

    waitForAbort = false;
    for (let i = 0; i < 3; i++) expect((await post(config)).status).toBe(200);
    expect(models).toEqual(["m1", "m1", "m1", "m2"]);
  });

  test("direct child status 499 is retained exactly once without backup", async () => {
    let bHits = 0;
    customFetchResponse = async request => {
      const model = (JSON.parse(String(request.body)) as { model?: string }).model;
      if (model === "m2") {
        bHits += 1;
        return chatSuccess("must not run", "m2");
      }
      return Response.json({ error: { code: "client_cancelled" } }, { status: 499 });
    };
    const config = comboConfig({
      a: provider("test-response", "https://test.invalid/v1", "key-a"),
      b: provider("test-response", "https://test.invalid/v1", "key-b"),
    });
    const response = await postLogged(config);
    expect(response.status).toBe(499);
    await response.text();
    expect(bHits).toBe(0);
    await expectCancelledAttemptReceipt(config, { provider: "a", model: "m1", adapter: "test-response" });
  });

  test("oversized ordinary failure is canceled once, leaks no prefix, and advances", async () => {
    const hostile = `hostile-prefix-${"x".repeat(70_000)}`;
    let reads = 0;
    let cancels = 0;
    customFetchResponse = async request => {
      const model = (JSON.parse(String(request.body)) as { model?: string }).model;
      if (model === "m2") return chatSuccess("safe backup", "m2");
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          reads += 1;
          controller.enqueue(new TextEncoder().encode(hostile));
        },
        cancel() { cancels += 1; },
      }), { status: 429, headers: { "content-type": "application/json" } });
    };
    const config = comboConfig({
      a: provider("test-response", "https://test.invalid/v1", "key-a"),
      b: provider("test-response", "https://test.invalid/v1", "key-b"),
    });
    const response = await postLogged(config);
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).toContain("safe backup");
    expect(text).not.toContain("hostile-prefix");
    expect(reads).toBe(1);
    expect(cancels).toBe(1);
    const attempt = (await latestAttemptReceipts(config)).usage.attempts?.[0];
    expect(attempt).toMatchObject({ provider: "a", status: 429, usageStatus: "unreported" });
    expect(attempt).not.toHaveProperty("usage");
  });

  test("stalled passthrough JSON is canceled at five seconds and advances once", async () => {
    let reads = 0;
    let cancels = 0;
    let bHits = 0;
    const cancelled = deferred();
    customTransientResponse = async () => new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          reads += 1;
          controller.enqueue(new TextEncoder().encode("hostile-stalled-prefix"));
        },
        cancel() {
          cancels += 1;
          cancelled.resolve();
        },
      }), { status: 429, headers: { "content-type": "application/json" } });
    const b = serve(() => {
      bHits += 1;
      return chatSuccess("bounded backup", "m2");
    });
    const config = comboConfig({
      a: provider("openai-responses", "https://stalled.test/v1", "key-a"),
      b: provider("openai-chat", baseUrl(b), "key-b"),
    });
    const started = performance.now();
    const response = await postLogged(config);
    const elapsed = performance.now() - started;
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).toContain("bounded backup");
    expect(text).not.toContain("hostile-stalled-prefix");
    await within(cancelled.promise);
    expect([reads, cancels, bHits]).toEqual([1, 1, 1]);
    expect(elapsed).toBeGreaterThanOrEqual(4_500);
    const attempt = (await latestAttemptReceipts(config)).usage.attempts?.[0];
    expect(attempt).toMatchObject({ provider: "a", status: 429, usageStatus: "unreported" });
    expect(attempt).not.toHaveProperty("usage");
  }, 10_000);
});

describe("cursor conversation continuity across store:false chains", () => {
  function fakeCursorTransportFactory(seenConversationIds: string[]): CursorTransportFactory {
    return () => ({
      async *run(request) {
        seenConversationIds.push(request.conversationId);
        yield { type: "text", text: "cursor ok" };
        yield { type: "done", usage: { inputTokens: 10, outputTokens: 2, estimated: true } };
      },
      writeClient() {},
      close() {},
    });
  }

  async function postCursor(config: EpxConfig, raw: Record<string, unknown>): Promise<Response> {
    takeSpendHome();
    return trackTurn(await handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ stream: false, store: false, ...raw }),
    }), config, { model: "", provider: "" }, {}));
  }

  function cursorConfig(): EpxConfig {
    return {
      port: 0,
      // Registry forces authMode=oauth for the canonical "cursor" name; a non-registry
      // provider name keeps key auth so the fake transport is reachable without a login.
      defaultProvider: "cursortest",
      providers: {
        cursortest: provider("cursor", "https://api2.cursor.sh", "fake-cursor-token"),
      },
    };
  }

  test("ownerless legacy Cursor state fails closed before adapter dispatch", async () => {
    const { rememberResponseState } = await import("../../src/responses/state");
    rememberResponseState(
      { model: "cursortest/composer-2", input: "legacy" },
      {
        id: "resp_cursor_ownerless_legacy",
        status: "completed",
        output: [{ type: "message", role: "assistant", content: "legacy reply" }],
      },
      { cursor: { conversationId: "legacy-cursor-conversation" } },
      { force: true },
    );
    const seen: string[] = [];
    customCursorTransportFactory = fakeCursorTransportFactory(seen);

    const response = await postCursor(cursorConfig(), {
      model: "cursortest/composer-2",
      previous_response_id: "resp_cursor_ownerless_legacy",
      input: "continue",
    });

    expect(response.status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0]).not.toBe("legacy-cursor-conversation");
  });

  test("store:false chain reuses the SAME cursor conversationId (native model)", async () => {
    const seen: string[] = [];
    customCursorTransportFactory = fakeCursorTransportFactory(seen);
    const config = cursorConfig();

    const first = await postCursor(config, { model: "cursortest/composer-2", input: "hello" });
    expect(first.status).toBe(200);
    const firstJson = await first.json() as { id: string };
    expect(seen).toHaveLength(1);

    const second = await postCursor(config, {
      model: "cursortest/composer-2",
      previous_response_id: firstJson.id,
      input: [{ role: "user", content: "continue" }],
    });
    expect(second.status).toBe(200);
    expect(seen).toHaveLength(2);
    // The whole point of forced continuation: the second turn continues the SAME
    // Cursor conversation instead of minting a fresh id (which would miss the
    // context-usage carry-forward and report output-delta-sized totals).
    expect(seen[1]).toBe(seen[0]);
  });

  test("external-model toolResult continuation preserves and persists the same id", async () => {
    const seen: string[] = [];
    customCursorTransportFactory = fakeCursorTransportFactory(seen);
    const config = cursorConfig();

    const first = await postCursor(config, { model: "cursortest/grok-4.5", input: "use tools" });
    expect(first.status).toBe(200);
    const firstJson = await first.json() as { id: string };
    expect(seen).toHaveLength(1);

    const second = await postCursor(config, {
      model: "cursortest/grok-4.5",
      previous_response_id: firstJson.id,
      input: [{ type: "function_call_output", call_id: "call_x", output: "tool says hi" }],
    });
    expect(second.status).toBe(200);
    expect(seen).toHaveLength(2);
    expect(seen[1]).toBe(seen[0]);

    const secondJson = await second.json() as { id: string };
    const { previousResponseProviderState } = await import("../../src/responses/state");
    expect(previousResponseProviderState(secondJson.id)?.cursor?.conversationId).toBe(seen[1]);
  });

  test("external store:false full-history turns reuse the client thread identity", async () => {
    const seen: string[] = [];
    customCursorTransportFactory = fakeCursorTransportFactory(seen);
    const config = cursorConfig();
    takeSpendHome();
    const postThreadTurn = async (input: unknown) => trackTurn(await handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-codex-parent-thread-id": "desktop-thread-external",
      },
      body: JSON.stringify({
        model: "cursortest/grok-4.5",
        input,
        stream: false,
        store: false,
        prompt_cache_key: "shared-cache-key",
      }),
    }), config, { model: "", provider: "" }, {}));

    expect((await postThreadTurn("start")).status).toBe(200);
    expect((await postThreadTurn([
      { role: "user", content: "start" },
      { role: "assistant", content: "working" },
      { type: "function_call_output", call_id: "call_x", output: "tool result" },
    ])).status).toBe(200);

    expect(seen).toHaveLength(2);
    expect(seen[1]).toBe(seen[0]);
  });

  test("Desktop session and thread headers retain Cursor ownership without a parent-thread header", async () => {
    const seen: string[] = [];
    customCursorTransportFactory = fakeCursorTransportFactory(seen);
    const config = cursorConfig();
    takeSpendHome();
    const postDesktopTurn = async (input: unknown) => trackTurn(await handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "session-id": "desktop-session-owner",
        "thread-id": "desktop-thread-owner",
      },
      body: JSON.stringify({
        model: "cursortest/grok-4.5",
        input,
        stream: false,
        store: false,
      }),
    }), config, { model: "", provider: "" }, {}));

    expect((await postDesktopTurn("start")).status).toBe(200);
    expect((await postDesktopTurn([
      { role: "user", content: "start" },
      { role: "assistant", content: "working" },
      { role: "user", content: "continue" },
    ])).status).toBe(200);

    expect(seen).toHaveLength(2);
    expect(seen[1]).toBe(seen[0]);
  });

  test("native composer reuses conversationId across store:false turns via parent thread id", async () => {
    const seen: string[] = [];
    customCursorTransportFactory = fakeCursorTransportFactory(seen);
    const config = cursorConfig();
    takeSpendHome();
    const postThreadTurn = async (input: unknown) => trackTurn(await handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-codex-parent-thread-id": "desktop-thread-native",
      },
      body: JSON.stringify({
        model: "cursortest/composer-2.5",
        input,
        stream: false,
        store: false,
        prompt_cache_key: "shared-cache-key",
      }),
    }), config, { model: "", provider: "" }, {}));

    expect((await postThreadTurn("hello")).status).toBe(200);
    expect((await postThreadTurn([
      { role: "user", content: "hello" },
      { role: "assistant", content: "cursor ok" },
      { role: "user", content: "continue" },
    ])).status).toBe(200);

    expect(seen).toHaveLength(2);
    expect(seen[1]).toBe(seen[0]);
  });
});

describe("combo compact failover", () => {
  function compactRequest(body: Record<string, unknown>): Request {
    return new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  async function postCompactLogged(config: EpxConfig): Promise<Response> {
    const logCtx: RequestLogContext = { model: "", provider: "" };
    const start = Date.now();
    takeSpendHome();
    const response = await handleResponsesCompact(compactRequest({
      model: "combo/free",
      stream: false,
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "earlier turn" }] }],
    }), config, logCtx);
    loggedRequestSequence += 1;
    return trackTurn(responseWithDeferredRequestLog(response, `combo-compact-${loggedRequestSequence}`, start, logCtx));
  }

  function canonicalPoolConfig(
    targets: Array<{ provider: string; model: string }>,
    backupUrl?: string,
  ): { config: EpxConfig } {
    const config = comboConfig({
      "openai-apikey": {
        adapter: "openai-responses",
        baseUrl: "https://api.openai.com/v1",
        authMode: "key",
        apiKey: "combo-compact-key",
      },
      backup: provider("openai-chat", backupUrl ?? "http://127.0.0.1:9", "key-b"),
    }, targets);
    return { config };
  }

  test("native-capable first target 429 hops compact to the backup target", async () => {
    const childBodies: Array<Record<string, unknown>> = [];
    const b = serve(async request => {
      childBodies.push(JSON.parse(await request.text()) as Record<string, unknown>);
      return chatStream("compact backup");
    });
    const { config } = canonicalPoolConfig([
      { provider: "openai-apikey", model: "gpt-5.6-luna" },
      { provider: "backup", model: "m1" },
    ], baseUrl(b));
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const url = typeof input === "object" && input !== null && "url" in input ? String((input as Request).url) : String(input);
      if (url.includes("api.openai.com")) {
        return Response.json({ error: { message: "rate limited" } }, { status: 429 });
      }
      return originalFetch(input as RequestInfo, init);
    }) as typeof fetch;

    const response = await postCompactLogged(config);
    expect(response.status).toBe(200);
    const json = await response.json() as { output?: unknown[] };
    expect(JSON.stringify(json.output)).toContain("compact backup");

    // The backup child received the synthetic summarizer turn as SSE, with the
    // summarizer prompt present in its chat wire body.
    expect(childBodies).toHaveLength(1);
    expect(childBodies[0]!.stream).toBe(true);
    expect(JSON.stringify(childBodies[0]!.messages)).toContain("CONTEXT CHECKPOINT COMPACTION");

    const { log } = await latestAttemptReceipts(config);
    const attempts = log.attempts as Array<Record<string, unknown>>;
    expect(attempts).toHaveLength(2);
    expect(attempts[0]).toMatchObject({
      provider: "openai-apikey",
      adapter: "openai-responses",
      status: 429,
    });
    expect(attempts[1]).toMatchObject({ provider: "backup", adapter: "openai-chat", status: 200 });
  });

  test("account-gated first target failover decodes the backup epx1 compaction", async () => {
    const b = serve(() => chatStream("mixed combo backup summary"));
    const { config } = canonicalPoolConfig([
      { provider: "openai-apikey", model: "gpt-daybreak-blue-latest" },
      { provider: "backup", model: "m1" },
    ], baseUrl(b));
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const url = typeof input === "object" && input !== null && "url" in input ? String((input as Request).url) : String(input);
      if (url.includes("api.openai.com")) {
        return Response.json({ error: { message: "rate limited" } }, { status: 429 });
      }
      return originalFetch(input as RequestInfo, init);
    }) as typeof fetch;

    const response = await postCompactLogged(config);
    expect(response.status).toBe(200);
    const json = await response.json() as { output?: unknown[] };
    expect(JSON.stringify(json.output)).toContain("mixed combo backup summary");
    expect(JSON.stringify(json.output)).not.toContain("epx1:");
  });

  test("combo compact runs the synthetic turn as SSE so a canonical child can serve it", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const { config } = canonicalPoolConfig([{ provider: "openai-apikey", model: "gpt-5.6-luna" }]);
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const url = typeof input === "object" && input !== null && "url" in input
        ? String((input as Request).url)
        : String(input);
      if (!url.includes("api.openai.com")) {
        return originalFetch(input as RequestInfo, init);
      }
      // Only the codex/responses child turn is under test; side probes (e.g. the
      // wham/usage quota check) just get a tolerated non-2xx.
      if (!url.includes("api.openai.com/v1/responses")) {
        return Response.json({ error: { message: "probe not under test" } }, { status: 403 });
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      bodies.push(body);
      // Canonical ChatGPT Responses rejects non-streaming turns; a stream:false child
      // request would strand every canonical-only combo here before the SSE coercion.
      if (body.stream !== true) {
        return Response.json({ error: { message: "non-streaming turns are rejected" } }, { status: 400 });
      }
      const completed = {
        type: "response.completed",
        response: {
          id: "resp_compact",
          status: "completed",
          output: [{ type: "compaction", encrypted_content: "gAAAAABm-native-openai-ciphertext" }],
        },
      };
      return new Response([
        "event: response.created",
        'data: {"type":"response.created","response":{"id":"resp_compact","status":"in_progress"}}',
        "",
        `event: ${completed.type}`,
        `data: ${JSON.stringify(completed)}`,
        "",
        "",
      ].join("\n"), { headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch;

    const response = await postCompactLogged(config);
    expect(response.status).toBe(200);
    const json = await response.json() as { output?: unknown[] };
    expect(json.output).toEqual([expect.objectContaining({
      type: "compaction", encrypted_content: "gAAAAABm-native-openai-ciphertext",
    })]);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]!.stream).toBe(true);
    expect(JSON.stringify(bodies[0]!.input)).toContain("CONTEXT CHECKPOINT COMPACTION");
  });

  test("native compact rejects an empty ciphertext item", async () => {
    const { config } = canonicalPoolConfig([{ provider: "openai-apikey", model: "gpt-5.6-luna" }]);
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const url = typeof input === "object" && input !== null && "url" in input
        ? String((input as Request).url)
        : String(input);
      if (!url.includes("api.openai.com/v1/responses")) {
        return Response.json({ error: { message: "probe not under test" } }, { status: 403 });
      }
      const completed = {
        type: "response.completed",
        response: {
          id: "resp_compact_empty",
          status: "completed",
          output: [{ type: "compaction", encrypted_content: "" }],
        },
      };
      return new Response([
        `event: ${completed.type}`,
        `data: ${JSON.stringify(completed)}`,
        "",
        "",
      ].join("\n"), { headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch;

    const response = await postCompactLogged(config);
    expect(response.status).toBe(502);
    expect(await response.text()).toContain("empty summary");
  });
});


describe("thinking-summary defaults follow the serving combo route", () => {
  for (const firstVisible of [true, false]) for (const summary of [undefined, "none", "auto"]) {
    test(`fallback from ${firstVisible} with summary=${summary}`, async () => {
      const observed: Array<[string, boolean | undefined]> = [];
      customRunTurn = async (parsed, _incoming, emit) => {
        observed.push([parsed.modelId, parsed.options.hideThinkingSummary]);
        if (parsed.modelId === "m1") {
          emit({ type: "error", message: "provider unavailable", status: 503, retryable: true });
          return;
        }
        emit({ type: "thinking_delta", thinking: "Actual provider summary" });
        emit({ type: "text_delta", text: "Final fallback answer" });
        emit({ type: "done" });
      };
      const config = comboConfig({
        a: provider("test-run-turn", "https://a.test/v1", "key-a", { showThinkingSummary: firstVisible }),
        b: provider("test-run-turn", "https://b.test/v1", "key-b", { showThinkingSummary: !firstVisible }),
      });
      const response = await post(config, { ...(summary ? { reasoning: { summary } } : {}) });
      const output = JSON.stringify(await response.json());
      expect(response.status).toBe(200);
      expect(observed).toEqual([
        ["m1", summary === "none" || (!summary && !firstVisible)],
        ["m2", summary === "none" || (!summary && firstVisible)],
      ]);
      expect(output.includes("Actual provider summary")).toBe(summary === "auto" || (!summary && !firstVisible));
      expect(output).toContain("Final fallback answer");
    });
  }
});

describe("optional-control rejection failover regression", () => {
  for (const stream of [false, true]) {
    test.each(["user", "reasoning.effort"])(`429 -> optional %s 400 -> 200, stream=${stream}`, async parameter => {
      const hits: string[] = [];
      const first = serve(() => {
        hits.push("quota");
        return Response.json({ error: { type: "rate_limit_error", message: "Rate limit exceeded" } }, { status: 429 });
      });
      const incompatible = serve(async request => {
        hits.push("incompatible");
        const raw = await request.json() as Record<string, unknown>;
        expect(raw.user).toBe("synthetic-client");
        const error = parameter === "user"
          ? { type: "invalid_request_error", message: "Unsupported parameter: user" }
          : { type: "invalid_request_error", code: "unsupported_value", param: "reasoning.effort",
            message: "Unsupported value: 'none' is not supported with this model. Supported values are: 'low', 'medium', 'high', and 'xhigh'." };
        return Response.json({ error }, { status: 400 });
      });
      const backup = serve(() => {
        hits.push("backup");
        return stream ? chatStream("recovered optional control") : chatSuccess("recovered optional control", "m3");
      });
      const config = comboConfig({
        a: provider("openai-chat", baseUrl(first), "key-a"),
        b: provider("openai-responses", baseUrl(incompatible), "key-b"),
        c: provider("openai-chat", baseUrl(backup), "key-c"),
      });
      const response = await post(config, {
        stream, user: "synthetic-client", prompt_cache_key: "synthetic-cache",
        reasoning: { effort: "none" },
      });
      const text = await response.text();
      expect(response.status).toBe(200);
      expect(text).toContain("recovered optional control");
      expect(text).not.toContain("Unsupported parameter");
      expect(text).not.toContain("Unsupported value");
      expect(hits).toEqual(["quota", "incompatible", "backup"]);
      expect(isComboTargetInCooldown("free", { provider: "b", model: "m2" })).toBe(false);
    });
  }

  registerComboToolRoutingCases({ serve, baseUrl, provider, comboConfig, post });
});

describe("image-capability rejection failover regression", () => {
  test("429 -> model-scoped image 400 -> healthy target does not abort the turn", async () => {
    const hits: string[] = [];
    const quota = serve(() => {
      hits.push("quota");
      return Response.json({ error: { type: "rate_limit_error", message: "Rate limit exceeded" } }, { status: 429 });
    });
    const textOnly = serve(() => {
      hits.push("text-only");
      return Response.json({ error: {
        type: "invalid_request_error", code: null, param: "input",
        message: "Model 'gpt-5.3-codex-spark' does not support image inputs. Try again with a vision model.",
      } }, { status: 400 });
    });
    const vision = serve(() => {
      hits.push("vision");
      return chatSuccess("vision fallback recovered", "m3");
    });
    const config = comboConfig({
      a: provider("openai-chat", baseUrl(quota), "key-a"),
      b: provider("openai-responses", baseUrl(textOnly), "key-b"),
      c: provider("openai-chat", baseUrl(vision), "key-c"),
    });
    const response = await post(config, {
      input: [{ type: "message", role: "user", content: [
        { type: "input_text", text: "inspect this" },
        { type: "input_image", image_url: "data:image/png;base64,AA==" },
      ] }],
    });
    const text = await response.text();
    expect(response.status).toBe(200);
    expect(text).toContain("vision fallback recovered");
    expect(text).not.toContain("does not support image inputs");
    expect(hits).toEqual(["quota", "text-only", "vision"]);
    expect(isComboTargetInCooldown("free", { provider: "b", model: "m2" })).toBe(false);
  });
});
