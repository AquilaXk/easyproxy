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


describe("server combo failover 030 activation matrix (stream and cross-adapter)", () => {
  test("connection exception reaches the backup exactly once", async () => {
    let bHits = 0;
    const b = serve(() => {
      bHits += 1;
      return chatSuccess("connected backup", "m2");
    });
    const config = comboConfig({
      a: provider("openai-chat", "http://127.0.0.1:1/v1", "key-a"),
      b: provider("openai-chat", baseUrl(b), "key-b"),
    });
    config.connectTimeoutMs = 250;
    const response = await post(config);
    expect(response.status).toBe(200);
    expect(bHits).toBe(1);
    expect(JSON.stringify(await response.json())).toContain("connected backup");
  });

  test("Azure passthrough 403 hops into ordinary openai-chat", async () => {
    const hits: string[] = [];
    const a = serve(() => {
      hits.push("azure");
      return Response.json({ error: { message: "permission denied" } }, { status: 403 });
    });
    const b = serve(() => {
      hits.push("chat");
      return chatSuccess("chat backup", "m2");
    });
    const config = comboConfig({
      a: provider("azure", baseUrl(a), "azure-key"),
      b: provider("openai-chat", baseUrl(b), "key-b"),
    });
    const response = await post(config);
    expect(response.status).toBe(200);
    expect(hits).toEqual(["azure", "chat"]);
  });

  test("cross-adapter chat 503 to Responses 200 returns the exact backup response", async () => {
    const a = serve(() => Response.json({ error: { message: "down" } }, { status: 503 }));
    const exact = responsesSuccess("raw backup", "m2");
    let bBody: Record<string, unknown> | undefined;
    const b = serve(async request => {
      bBody = await request.json() as Record<string, unknown>;
      return Response.json(exact);
    });
    const config = comboConfig({
      a: provider("openai-chat", baseUrl(a), "key-a"),
      b: provider("openai-responses", baseUrl(b), "key-b"),
    });
    const response = await post(config);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(exact);
    expect(bBody?.model).toBe("m2");
  });

  test("Cursor runTurn first-event error hops before stream commit", async () => {
    let bHits = 0;
    const b = serve(() => {
      bHits += 1;
      return chatStream("cursor backup");
    });
    const config = comboConfig({
      a: { adapter: "cursor", baseUrl: "https://api2.cursor.sh", models: ["m1"] },
      b: provider("openai-chat", baseUrl(b), "key-b"),
    });
    const response = await post(config, { stream: true });
    expect(response.status).toBe(200);
    expect(JSON.stringify(await collectSse(response))).toContain("cursor backup");
    expect(bHits).toBe(1);
  });

  test("runTurn combo attempts retain requested effort without adapter wire metadata", async () => {
    customRunTurn = async (parsed, _incoming, emit) => {
      if (parsed.modelId === "m1") {
        emit({ type: "error", message: "first target unavailable" });
        return;
      }
      emit({ type: "text_delta", text: "runTurn backup" });
      emit({ type: "done" });
    };
    const config = comboConfig({
      a: provider("test-run-turn", "https://a.test/v1", "key-a"),
      b: provider("test-run-turn", "https://b.test/v1", "key-b"),
    });

    const response = await postLogged(config, {
      reasoning: { effort: "high" },
    });
    expect(response.status).toBe(200);
    expect(JSON.stringify(await response.json())).toContain("runTurn backup");
    const { log, usage } = await latestAttemptReceipts(config);

    for (const receipt of [log, usage]) {
      expect(receipt).toMatchObject({
        attempts: [
          { ordinal: 1, provider: "a", requestedEffort: "high" },
          { ordinal: 2, provider: "b", requestedEffort: "high" },
        ],
      });
      for (const attempt of receipt.attempts as Array<Record<string, unknown>>) {
        expect(attempt).not.toHaveProperty("effectiveEffort");
        expect(attempt).not.toHaveProperty("reasoningWireField");
        expect(attempt).not.toHaveProperty("reasoningWireValue");
      }
    }
  });

  test("hosted web-search eager model failure hops through the loop path", async () => {
    const modelHits: Array<{ model?: string; hasWebTool: boolean; authorization: string | null; account: string | null }> = [];
    const routed = serve(async request => {
      const body = await request.json() as { model?: string; tools?: Array<{ type?: string }> };
      modelHits.push({
        model: body.model,
        hasWebTool: body.tools?.some(tool => tool.type === "function") ?? false,
        authorization: request.headers.get("authorization"),
        account: request.headers.get("chatgpt-account-id"),
      });
      if (body.model === "m1") {
        return Response.json({ error: { message: "loop unavailable" } }, { status: 503 });
      }
      return chatStream("web loop backup");
    });
    const config = comboConfig({
      a: provider("openai-chat", baseUrl(routed), "key-a"),
      b: provider("openai-chat", baseUrl(routed), "key-b"),
      openai: {
        adapter: "openai-responses",
        baseUrl: "https://chatgpt.com/backend-api/codex",
        authMode: "forward",
        codexAccountMode: "direct",
      },
    }, [
      { provider: "a", model: "m1" },
      { provider: "b", model: "m2" },
    ]);
    config.webSearchSidecar = { enabled: true, backend: "openai" };
    const models: string[] = [];
    const response = await post(config, {
      stream: true,
      tools: [{ type: "web_search" }],
    }, { onResponseComplete: model => models.push(model) }, {
      session_id: "web-search-recall",
      authorization: `Bearer ${fakeChatGptJwt({ chatgpt_account_id: "acct-combo-search" })}`,
      "chatgpt-account-id": "acct-combo-search",
    });
    expect(response.status).toBe(200);
    expect(JSON.stringify(await collectSse(response))).toContain("web loop backup");
    expect(modelHits.map(hit => hit.model)).toEqual(["m1", "m2"]);
    expect(modelHits.every(hit => hit.hasWebTool)).toBe(true);
    expect(modelHits.map(hit => hit.authorization)).toEqual(["Bearer key-a", "Bearer key-b"]);
    expect(modelHits.every(hit => hit.account === null)).toBe(true);
    expect(models).toEqual(["m2"]);
    expect(recallComboForLane(config, sessionLaneIdFromRequest(new Headers({ session_id: "web-search-recall" })), "m2")).toBe("free");
  });

  test.each(["valid", "chat-valid", "mismatched-account", "proxy-secret", "joined-proxy-secret", "explicit-null", "org-only-jwt"])("Combo sidecar auth stays off primary wires: %s", async authKind => {
    const valid = authKind === "valid" || authKind === "chat-valid";
    const nativeToken = fakeChatGptJwt({ chatgpt_account_id: "acct-scoped-sidecar" });
    // A generic organizations claim is not OpenAI-domain evidence for a sidecar snapshot.
    const token = authKind === "proxy-secret" ? `epx_data_${nativeToken}`
      : authKind === "joined-proxy-secret" ? `${nativeToken}, Bearer epx_data_embedded`
      : authKind === "org-only-jwt" ? fakeChatGptJwt({ organizations: [{ id: "org-foreign" }] }) : nativeToken;
    const sidecarHits: Array<{ authorization: string | null; account: string | null }> = [];
    const primaryHits: Array<{ model?: string; authorization: string | null; account: string | null; webTool: boolean }> = [];
    let requestedSearch = false;
    const sidecar = serve(request => {
      sidecarHits.push({ authorization: request.headers.get("authorization"), account: request.headers.get("chatgpt-account-id") });
      return new Response(
        'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"synthetic web result"}\n\n'
          + 'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed"}}\n\n',
        { headers: { "content-type": "text/event-stream" } },
      );
    });
    const routed = serve(async request => {
      const body = await request.json() as { model?: string; tools?: Array<{ type?: string; function?: { name?: string } }> };
      const tool = body.tools?.find(tool => tool.type === "function")?.function?.name;
      primaryHits.push({ model: body.model, authorization: request.headers.get("authorization"), account: request.headers.get("chatgpt-account-id"), webTool: !!tool });
      if (body.model === "m1") return Response.json({ error: { message: "try next model" } }, { status: 503 });
      if (tool && !requestedSearch) {
        requestedSearch = true;
        return new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_search", type: "function", function: { name: tool, arguments: '{"query":"synthetic query"}' } }] }, finish_reason: null }] })}\n\n`
          + 'data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n',
        { headers: { "content-type": "text/event-stream" } });
      }
      return chatStream("scoped sidecar complete");
    });
    globalThis.fetch = (async (input, init) => {
      const url = new URL(input instanceof globalThis.Request ? input.url : String(input));
      if (url.origin === "https://chatgpt.com" && url.pathname === "/backend-api/codex/responses") {
        return originalFetch(sidecar.url, init);
      }
      if (url.hostname !== "127.0.0.1" && url.hostname !== "localhost") throw new Error("unexpected external request");
      return originalFetch(input, init);
    }) as typeof globalThis.fetch;
    const config = comboConfig({
      a: provider("openai-chat", baseUrl(routed), "key-a"),
      b: provider("openai-chat", baseUrl(routed), "key-b"),
      openai: { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward", codexAccountMode: "direct" },
    }, [{ provider: "a", model: "m1" }, { provider: "b", model: "m2" }]);
    config.webSearchSidecar = { enabled: true, backend: "openai" };
    const headers = {
      authorization: `Bearer ${token}`,
      "chatgpt-account-id": authKind === "mismatched-account" ? "other-account"
        : authKind === "org-only-jwt" ? "org-foreign" : "acct-scoped-sidecar",
    };
    takeSpendHome();
    const response = authKind === "chat-valid"
      ? await (await import("../../src/server/chat-completions")).handleChatCompletions(new Request("http://localhost/v1/chat/completions", {
        method: "POST", headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify({ model: "combo/free", messages: [{ role: "user", content: "search" }], stream: true, tools: [{ type: "web_search" }] }),
      }), config, { model: "", provider: "" })
      : await post(config, { stream: true, tools: [{ type: "web_search" }] }, authKind === "explicit-null" ? { openAiSidecarAuth: null } : {}, headers);
    expect(response.status).toBe(200);
    expect(JSON.stringify(await collectSse(response))).toContain("scoped sidecar complete");
    expect(sidecarHits).toEqual(valid
      ? [{ authorization: `Bearer ${nativeToken}`, account: "acct-scoped-sidecar" }] : []);
    expect(primaryHits.map(hit => hit.authorization)).toEqual(valid
      ? ["Bearer key-a", "Bearer key-b", "Bearer key-b"] : ["Bearer key-a", "Bearer key-b"]);
    expect(primaryHits.every(hit => hit.account === null)).toBe(true);
    expect(primaryHits.every(hit => hit.webTool === valid)).toBe(true);
  });

  registerComboContextOverflowCases({
    serve, baseUrl, chatSuccess, chatStream, provider, comboConfig, post, collectSse,
  });

  registerComboContextHeadroomCases({ serve, baseUrl, chatSuccess, provider, comboConfig, post });

  test("429 Retry-After 120 keeps A cooling at 60 seconds and restores it at 120", async () => {
    const t0 = Date.parse("2026-07-18T00:00:00.000Z");
    let now = t0;
    Date.now = () => now;
    let aHits = 0;
    let bHits = 0;
    const a = serve(() => {
      aHits += 1;
      if (aHits === 1) {
        return Response.json({ error: { message: "rate limited" } }, {
          status: 429,
          headers: { "retry-after": "120" },
        });
      }
      return chatSuccess("a recovered", "m1");
    });
    const b = serve(() => {
      bHits += 1;
      return chatSuccess("b backup", "m2");
    });
    const config = comboConfig({
      a: provider("openai-chat", baseUrl(a), "key-a"),
      b: provider("openai-chat", baseUrl(b), "key-b"),
    });
    expect((await post(config)).status).toBe(200);
    now = t0 + 60_000;
    expect((await post(config)).status).toBe(200);
    expect(aHits).toBe(1);
    now = t0 + 120_000;
    expect((await post(config)).status).toBe(200);
    expect(aHits).toBe(2);
    expect(bHits).toBe(2);
  });

  test("waits in the hop-level path when later targets are already cooling", async () => {
    const t0 = Date.parse("2026-07-18T00:00:00.000Z");
    Date.now = () => t0;
    let aHits = 0;
    let bHits = 0;
    let cHits = 0;
    const a = serve(() => {
      aHits += 1;
      return Response.json({ error: { message: "rate limited" } }, { status: 429 });
    });
    const b = serve(() => {
      bHits += 1;
      return bHits === 1
        ? Response.json({ error: { message: "rate limited" } }, { status: 429 })
        : chatSuccess("first cooled target recovered", "m2");
    });
    const c = serve(() => {
      cHits += 1;
      return Response.json({ error: { message: "rate limited" } }, { status: 429 });
    });
    const providers = {
      a: provider("openai-chat", baseUrl(a), "key-a"),
      b: provider("openai-chat", baseUrl(b), "key-b"),
      c: provider("openai-chat", baseUrl(c), "key-c"),
    };
    const cooldown = { cooldownMs: 200, waitForCooldownMs: 1_000 };

    // The prior request only includes B and C, so it cools those targets while A remains
    // eligible for the fresh request below.
    const prior = await post(comboConfig(providers, [
      { provider: "b", model: "m2" },
      { provider: "c", model: "m3" },
    ], cooldown));
    expect(prior.status).toBe(429);
    await prior.text();
    expect([aHits, bHits, cHits]).toEqual([0, 1, 1]);

    const warnings: unknown[][] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => { warnings.push(args); };
    try {
      const fresh = await post(comboConfig(providers, [
        { provider: "a", model: "m1" },
        { provider: "b", model: "m2" },
        { provider: "c", model: "m3" },
      ], cooldown));
      expect(fresh.status).toBe(200);
      expect(await fresh.text()).toContain("first cooled target recovered");
    } finally {
      console.warn = originalWarn;
    }

    expect([aHits, bHits, cHits]).toEqual([1, 2, 1]);
    expect(warnings
      .filter(args => String(args[0]).includes("all targets cooling, waiting"))
      .map(args => args[0]))
      .toEqual(["[combo] combo 1: all targets cooling, waiting 200ms for target 2 (b)"]);
  });

  test("returns immediate 503 when all targets cool and the wait budget is unset", async () => {
    const t0 = Date.parse("2026-07-18T00:00:00.000Z");
    Date.now = () => t0;
    let aHits = 0;
    let bHits = 0;
    let cHits = 0;
    const a = serve(() => {
      aHits += 1;
      return Response.json({ error: { message: "rate limited" } }, { status: 429 });
    });
    const b = serve(() => {
      bHits += 1;
      return Response.json({ error: { message: "rate limited" } }, { status: 429 });
    });
    const c = serve(() => {
      cHits += 1;
      return Response.json({ error: { message: "rate limited" } }, { status: 429 });
    });
    const config = comboConfig({
      a: provider("openai-chat", baseUrl(a), "key-a"),
      b: provider("openai-chat", baseUrl(b), "key-b"),
      c: provider("openai-chat", baseUrl(c), "key-c"),
    }, [
      { provider: "a", model: "m1" },
      { provider: "b", model: "m2" },
      { provider: "c", model: "m3" },
    ], { cooldownMs: 200 });

    const exhausted = await post(config);
    expect(exhausted.status).toBe(429);
    await exhausted.text();
    expect([aHits, bHits, cHits]).toEqual([1, 1, 1]);

    const unavailable = await post(config);
    expect(unavailable.status).toBe(503);
    const unavailableBody = await unavailable.text(); expect(unavailableBody).toContain("No available targets for combo"); expect(unavailableBody).not.toContain("No available targets for combo: free");
    expect([aHits, bHits, cHits]).toEqual([1, 1, 1]);
  });

  test("single-target combo with waitForCooldownMs waits and retries on failure", async () => {
    let hits = 0;
    const upstream = serve(() => {
      hits += 1;
      return hits === 1
        ? Response.json({ error: { message: "service unavailable" } }, { status: 503 })
        : chatSuccess("single target recovered", "m1");
    });
    const providers = {
      a: provider("openai-chat", baseUrl(upstream), "key-a"),
    };
    const cooldown = { cooldownMs: 50, waitForCooldownMs: 500 };
    const response = await post(comboConfig(providers, [
      { provider: "a", model: "m1" },
    ], cooldown));
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("single target recovered");
    expect(hits).toBe(2);
  });

  test("single-target combo with waitForCooldownMs stops after one retry when upstream fails continuously", async () => {
    let hits = 0;
    const upstream = serve(() => {
      hits += 1;
      return Response.json({ error: { message: "service unavailable" } }, { status: 503 });
    });
    const providers = {
      a: provider("openai-chat", baseUrl(upstream), "key-a"),
    };
    const cooldown = { cooldownMs: 50, waitForCooldownMs: 500 };
    const response = await post(comboConfig(providers, [
      { provider: "a", model: "m1" },
    ], cooldown));
    expect(response.status).toBe(503);
    expect(hits).toBe(2);
  });

  test("single-target combo with unset waitForCooldownMs fails immediately on 503", async () => {
    let hits = 0;
    const upstream = serve(() => {
      hits += 1;
      return Response.json({ error: { message: "service unavailable" } }, { status: 503 });
    });
    const providers = {
      a: provider("openai-chat", baseUrl(upstream), "key-a"),
    };
    const response = await post(comboConfig(providers, [
      { provider: "a", model: "m1" },
    ], { cooldownMs: 50 }));
    expect(response.status).toBe(503);
    expect(hits).toBe(1);
  });

  test("a past Retry-After date remains immediate through response consumption", async () => {
    const now = Date.parse("2026-07-18T00:00:00.000Z");
    const failure = await consumeComboFailure(Response.json({ error: { message: "rate limited" } }, {
      status: 429,
      headers: { "retry-after": new Date(now - 1_000).toUTCString() },
    }), undefined, now);
    expect(failure.retryAfter).toBe("0");
    expect(failure.response.headers.get("retry-after")).toBe("0");
  });

  test("body-confirmed quota inside a 5xx still cools the target for its reset window", async () => {
    // consumeComboFailure used to forward x-codex-*-reset-at only when the RAW status was
    // 402/429, so an upstream that wrapped a quota refusal in a 5xx lost the window it had
    // just advertised: the target fell back to the configured cooldownMs and came back up
    // long before the quota did. shouldRetryCodexPoolAccountQuota already treats a
    // body-confirmed quota message inside a 5xx as quota, and this is the same normalization
    // applied to the cooldown path. One target only, so nothing masks the cooldown by
    // failing over.
    const t0 = Date.parse("2026-07-18T00:00:00.000Z");
    Date.now = () => t0;
    const resetAt = Math.floor((t0 + 3 * 60 * 60_000) / 1000);
    let hits = 0;
    const a = serve(() => {
      hits += 1;
      return Response.json({ error: { message: "You exceeded your current quota" } }, {
        status: 503,
        headers: { "x-codex-primary-reset-at": String(resetAt) },
      });
    });
    const config = comboConfig(
      { a: provider("openai-chat", baseUrl(a), "key-a") },
      [{ provider: "a", model: "m1" }],
      { cooldownMs: 200 },
    );

    const response = await post(config);
    expect(response.status).toBe(503);
    await response.text();
    expect(hits).toBe(1);

    const target = { provider: "a", model: "m1" };
    // The configured 200ms cooldown would have expired here; the advertised window has not.
    expect(isComboTargetInCooldown("free", target, t0 + 60_000)).toBe(true);
    expect(isComboTargetInCooldown("free", target, t0 + 9 * 60_000)).toBe(true);
    // Reset metadata cannot extend the existing ten-minute combo cooldown ceiling.
    expect(isComboTargetInCooldown("free", target, t0 + 10 * 60_000)).toBe(false);
  });

  test("disabled image input rejects the request before any combo target is called", async () => {
    let hits = 0;
    const a = serve(() => {
      hits += 1;
      return chatSuccess("unexpected", "m1");
    });
    const config = comboConfig({ a: provider("openai-chat", baseUrl(a), "key-a") }, undefined, {
      imageInput: "disabled",
    });
    const response = await post(config, {
      input: [{ role: "user", content: [{ type: "input_image", image_url: "data:image/png;base64,aGVsbG8=" }] }],
    });
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("does not accept image input");
    expect(hits).toBe(0);
  });

  test("disabled image input ignores tool schemas that only mention input_image", async () => {
    let hits = 0;
    const bodies: Array<Record<string, unknown>> = [];
    const a = serve(async request => {
      hits += 1;
      bodies.push(await request.json() as Record<string, unknown>);
      return chatSuccess("text only", "m1");
    });
    const config = comboConfig({ a: provider("openai-chat", baseUrl(a), "key-a") }, undefined, {
      imageInput: "disabled",
    });
    const response = await post(config, {
      input: [{ role: "user", content: "describe without images" }],
      tools: [{
        type: "function",
        name: "classify",
        parameters: {
          type: "object",
          properties: {
            part: { type: "string", enum: ["input_image", "input_text"] },
            example: { type: "input_image" },
          },
        },
      }],
      metadata: { sample: { type: "input_image" } },
    });
    expect(response.status).toBe(200);
    expect(hits).toBe(1);
    // openai-chat upstream receives the bare model id after concrete routing.
    expect(bodies[0]?.model).toBe("m1");
  });

  test("disabled image input rejects unavailable previous_response_id before dispatch", async () => {
    let hits = 0;
    const a = serve(() => {
      hits += 1;
      return chatSuccess("unexpected", "m1");
    });
    const config = comboConfig({ a: provider("openai-chat", baseUrl(a), "key-a") }, undefined, {
      imageInput: "disabled",
    });
    const response = await post(config, {
      previous_response_id: "resp_missing_local_state",
      input: [{ role: "user", content: "continue" }],
    });
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("Continuation state is unavailable");
    expect(hits).toBe(0);
  });

  test("disabled image input expands text-only previous_response_id exactly once before child dispatch", async () => {
    const { rememberResponseState } = await import("../../src/responses/state");
    rememberResponseState(
      { model: "combo/free", input: [{ role: "user", content: "earlier text" }] },
      {
        id: "resp_combo_text_prev",
        status: "completed",
        output: [{ type: "message", role: "assistant", content: "ack" }],
      },
    );
    const bodies: Array<Record<string, unknown>> = [];
    const a = serve(async request => {
      bodies.push(await request.json() as Record<string, unknown>);
      return chatSuccess("continued", "m1");
    });
    const config = comboConfig({ a: provider("openai-chat", baseUrl(a), "key-a") }, undefined, {
      imageInput: "disabled",
    });
    const response = await post(config, {
      previous_response_id: "resp_combo_text_prev",
      input: [{ role: "user", content: "next turn" }],
    });
    expect(response.status).toBe(200);
    expect(bodies).toHaveLength(1);
    const child = bodies[0]!;
    // Parent already expanded; child must not keep previous_response_id (would double-prepend).
    expect(child.previous_response_id).toBeUndefined();
    const inputText = JSON.stringify(child.input ?? child.messages ?? child);
    expect(inputText.split("earlier text")).toHaveLength(2);
    expect(inputText.split("next turn")).toHaveLength(2);
  });

  test("combo continuation expansion respects the client task scope", async () => {
    const { rememberResponseState } = await import("../../src/responses/state");
    rememberResponseState(
      { model: "combo/free", input: "legacy private history" },
      {
        id: "resp_combo_legacy_unscoped",
        status: "completed",
        output: [{ type: "message", role: "assistant", content: "legacy reply" }],
      },
    );
    rememberResponseState(
      { model: "combo/free", input: "scoped private history" },
      {
        id: "resp_combo_scoped",
        status: "completed",
        output: [{ type: "message", role: "assistant", content: "scoped reply" }],
      },
      undefined,
      { clientThreadId: "combo-task" },
    );
    const bodies: Array<Record<string, unknown>> = [];
    const a = serve(async request => {
      bodies.push(await request.json() as Record<string, unknown>);
      return chatSuccess("continued", "m1");
    });
    const config = comboConfig({ a: provider("openai-chat", baseUrl(a), "key-a") });
    const headers = { "x-codex-parent-thread-id": "combo-task" };
    const legacyResponse = await post(config, {
      previous_response_id: "resp_combo_legacy_unscoped",
      input: "fresh scoped input",
    }, {}, headers);
    const fullInput = [{ role: "user", content: "complete history" }, { role: "user", content: "current turn" }];
    const fullMismatch = await post(config, {
      previous_response_id: "resp_combo_scoped",
      input: fullInput,
    }, {}, { "x-codex-parent-thread-id": "other-task" });
    const genericError = {
      error: { message: "Continuation state is unavailable or corrupt; resend the full conversation without previous_response_id.",
        type: "invalid_request_error", code: "previous_response_not_found" },
    };
    expect(legacyResponse.status).toBe(400);
    expect(await legacyResponse.json()).toEqual(genericError);
    expect(fullMismatch.status).toBe(400);
    expect(await fullMismatch.json()).toEqual(genericError);
    expect(bodies).toHaveLength(0);
    const retried = await post(config, { input: fullInput }, {}, { "x-codex-parent-thread-id": "other-task" });
    const scopedResponse = await post(config, {
      previous_response_id: "resp_combo_scoped",
      input: "continue scoped task",
    }, {}, headers);
    const legacyUnscoped = await post(config, { previous_response_id: "resp_combo_legacy_unscoped",
      input: "legacy continuation" });
    expect([retried.status, scopedResponse.status, legacyUnscoped.status]).toEqual([200, 200, 200]);
    expect(bodies).toHaveLength(3);
    expect(JSON.stringify(bodies[0])).toContain("complete history");
    expect(JSON.stringify(bodies[1])).toContain("scoped private history");
    expect(JSON.stringify(bodies[2])).toContain("legacy private history");
  });

  test("combo child preserves replay provenance for compaction and generated guidance", async () => {
    const { rememberResponseState } = await import("../../src/responses/state");
    const { multiAgentGuidanceText, PROACTIVE_MULTI_AGENT_MODE_TEXT } = await import("../../src/server/responses/collaboration");
    const guidance = `<multi_agent_mode>${PROACTIVE_MULTI_AGENT_MODE_TEXT}</multi_agent_mode>`;
    const tools = ["spawn_agent", "send_input"].map(name => ({
      type: "function",
      name,
      namespace: "multi_agent_v1",
      description: "Collaborate on work",
      parameters: { type: "object", properties: {} },
    }));
    rememberResponseState(
      {
        model: "combo/free",
        input: [
          { type: "context_compaction" },
          {
            type: "message",
            role: "developer",
            content: [{ type: "input_text", text: guidance }],
          },
          { type: "message", role: "user", content: "prior task" },
        ],
        reasoning: { effort: "max" },
        tools,
      },
      {
        id: "resp_combo_replay_provenance",
        status: "completed",
        output: [{
          id: "msg_combo_replay_provenance",
          type: "message",
          role: "assistant",
          content: "prior answer",
        }],
      },
      undefined,
      { clientThreadId: "combo-provenance-task" },
    );

    let observed: {
      replayPrefixLength: number;
      contextCompactionBoundary: boolean | undefined;
      generatedGuidance: string | null;
      taggedGuidance: string[];
    } | undefined;
    const guidanceOptions = { multiAgentGuidanceEnabled: true };
    const config = comboConfig({
      a: provider("test-run-turn", "https://a.test/v1", "key-a"),
    });
    Object.assign(config, guidanceOptions);
    customRunTurn = async (parsed, _incoming, emit) => {
      const rawInput = (parsed._rawBody as { input?: unknown[] } | undefined)?.input ?? [];
      const taggedGuidance = rawInput.flatMap(item => {
        if (!item || typeof item !== "object" || Array.isArray(item)) return [];
        const record = item as Record<string, unknown>;
        if (record.type !== "message" || record.role !== "developer" || !Array.isArray(record.content)) return [];
        return record.content.flatMap(part => !!part && typeof part === "object"
          && !Array.isArray(part)
          && (part as Record<string, unknown>).type === "input_text"
          && typeof (part as Record<string, unknown>).text === "string"
          && ((part as Record<string, unknown>).text as string).startsWith("<multi_agent_mode>")
          && ((part as Record<string, unknown>).text as string).endsWith("</multi_agent_mode>")
          ? [(part as Record<string, unknown>).text as string]
          : []);
      });
      observed = {
        replayPrefixLength: parsed._replayPrefixLen ?? 0,
        contextCompactionBoundary: parsed._contextCompactionBoundary,
        generatedGuidance: await multiAgentGuidanceText(parsed, guidanceOptions),
        taggedGuidance,
      };
      emit({ type: "text_delta", text: "continued" });
      emit({ type: "done" });
    };

    const response = await post(config, {
      previous_response_id: "resp_combo_replay_provenance",
      input: [{ type: "message", role: "user", content: "current turn" }],
      reasoning: { effort: "max" },
      tools,
    }, {}, { "x-codex-parent-thread-id": "combo-provenance-task" });

    expect(response.status).toBe(200);
    expect(observed).toEqual({
      replayPrefixLength: expect.any(Number),
      contextCompactionBoundary: undefined,
      generatedGuidance: guidance,
      taggedGuidance: [guidance],
    });
    expect(observed!.replayPrefixLength).toBeGreaterThan(0);
  });

  test("combo failover dispatches the one parent-validated continuation snapshot", async () => {
    const { clearResponseStateForTests, rememberResponseState } = await import("../../src/responses/state");
    rememberResponseState(
      { model: "combo/free", input: [{ role: "user", content: "stable prior history" }] },
      {
        id: "resp_combo_stable_snapshot",
        status: "completed",
        output: [{ type: "message", role: "assistant", content: "stable prior answer" }],
      },
    );
    const a = serve(() => {
      clearResponseStateForTests();
      return Response.json({ error: { message: "retry" } }, { status: 503 });
    });
    let backupParsed: {
      previousResponseId?: string;
      replayPrefixLength: number;
      rawInput: unknown[];
    } | undefined;
    customRunTurn = async (parsed, _incoming, emit) => {
      backupParsed = {
        previousResponseId: parsed.previousResponseId,
        replayPrefixLength: parsed._replayPrefixLen ?? 0,
        rawInput: (parsed._rawBody as { input?: unknown[] } | undefined)?.input ?? [],
      };
      emit({ type: "text_delta", text: "continued" });
      emit({ type: "done" });
    };
    const config = comboConfig({
      a: provider("openai-chat", baseUrl(a), "key-a"),
      b: provider("test-run-turn", "https://b.test/v1", "key-b"),
    });

    const response = await post(config, {
      previous_response_id: "resp_combo_stable_snapshot",
      input: [{ role: "user", content: "stable current turn" }],
    });

    expect(response.status).toBe(200);
    expect(backupParsed?.previousResponseId).toBe("resp_combo_stable_snapshot");
    expect(backupParsed?.replayPrefixLength).toBeGreaterThan(0);
    const requestText = JSON.stringify(backupParsed?.rawInput);
    expect(backupParsed?.rawInput).toHaveLength(3);
    expect(requestText.split("stable prior history")).toHaveLength(2);
    expect(requestText.split("stable prior answer")).toHaveLength(2);
    expect(requestText.split("stable current turn")).toHaveLength(2);
  });

  test("combo keeps an explicitly empty provider-state snapshot across failover", async () => {
    const { previousResponseProviderState, rememberResponseState } = await import("../../src/responses/state");
    customRunTurn = async (_parsed, _incoming, emit) => {
      emit({ type: "text_delta", text: "seed" });
      emit({ type: "done", providerState: { kiro: { conversationId: "late-owned-state" } } });
    };
    const config = comboConfig({
      b: provider("test-owned", "https://provider-b.test/v1", "key-b"),
    }, [{ provider: "b", model: "m2" }]);
    const seed = await post(config, { input: "seed owner" });
    expect(seed.status).toBe(200);
    const seedJson = await seed.json() as { id: string };
    const ownedState = previousResponseProviderState(seedJson.id);
    expect(ownedState?.__epxOwner?.providerName).toBe("b");

    config.providers.a = provider("test-owned", "https://provider-a.test/v1", "key-a");
    config.combos!.free!.targets = [
      { provider: "a", model: "m1" },
      { provider: "b", model: "m2" },
    ];
    let backupObserved: string | undefined;
    customRunTurn = async (parsed, _incoming, emit) => {
      if (parsed.modelId === "m1") {
        rememberResponseState(
          { model: "combo/free", input: "late state" },
          {
            id: "resp_combo_late_provider_state",
            status: "completed",
            output: [{ type: "message", role: "assistant", content: "late" }],
          },
          ownedState,
          { force: true },
        );
        emit({ type: "error", message: "retry elsewhere", status: 503, retryable: true });
        return;
      }
      backupObserved = parsed._providerContinuation?.kiro?.conversationId;
      emit({ type: "text_delta", text: "backup" });
      emit({ type: "done" });
    };

    const response = await post(config, {
      previous_response_id: "resp_combo_late_provider_state",
      input: "continue",
    });

    expect(response.status).toBe(200);
    expect(backupObserved).toBeUndefined();
  });

  test("combo response state deep-merges provider-private payloads generically", async () => {
    const { previousResponseProviderState } = await import("../../src/responses/state");
    let turn = 0;
    customRunTurn = async (_parsed, _incoming, emit) => {
      turn += 1;
      emit({ type: "text_delta", text: `turn-${turn}` });
      emit({
        type: "done",
        providerState: turn === 1
          ? {
              cursor: { checkpointRef: "opaque-ref" },
              future: {
                stable: "keep",
                changed: "old",
                metadata: {
                  stable: "keep-nested",
                  changed: "old-nested",
                  list: ["old"],
                  scalar: "old",
                },
              },
            }
          : {
              cursor: { checkpointUsable: true },
              future: {
                changed: "new",
                metadata: {
                  changed: "new-nested",
                  list: ["new"],
                  scalar: 42,
                },
              },
            },
      });
    };
    const config = comboConfig({
      a: provider("test-owned", "https://provider-a.test/v1", "key-a"),
    }, [{ provider: "a", model: "m1" }]);

    const first = await post(config, { input: "seed future provider state" });
    expect(first.status).toBe(200);
    const firstJson = await first.json() as { id: string };
    const second = await post(config, {
      previous_response_id: firstJson.id,
      input: "update future provider state",
    });
    expect(second.status).toBe(200);
    const secondJson = await second.json() as { id: string };

    const stored = previousResponseProviderState(secondJson.id);
    expect(stored?.future).toEqual({
      stable: "keep",
      changed: "new",
      metadata: {
        stable: "keep-nested",
        changed: "new-nested",
        list: ["new"],
        scalar: 42,
      },
    });
    expect(stored?.cursor).toEqual({ checkpointRef: "opaque-ref", checkpointUsable: true });
    expect(stored?.__epxOwner?.providerName).toBe("a");
  });

  test("combo child retains the local id without inheriting unbound provider state", async () => {
    const { rememberResponseState } = await import("../../src/responses/state");
    rememberResponseState(
      { model: "combo/free", input: "prior target turn" },
      {
        id: "resp_combo_unbound_provider_state",
        status: "completed",
        output: [{ type: "message", role: "assistant", content: "prior target answer" }],
      },
      {
        cursor: { conversationId: "cursor_owned_by_another_target" },
        kiro: { conversationId: "kiro_owned_by_another_target" },
      },
    );
    let observed: {
      previousResponseId?: string;
      providerContinuation: unknown;
      cursorConversationId: unknown;
    } | undefined;
    customRunTurn = async (parsed, _incoming, emit) => {
      observed = {
        previousResponseId: parsed.previousResponseId,
        providerContinuation: parsed._providerContinuation,
        cursorConversationId: parsed._cursorConversationId,
      };
      emit({ type: "text_delta", text: "continued" });
      emit({ type: "done" });
    };
    const config = comboConfig({
      a: provider("test-run-turn", "https://a.test/v1", "key-a"),
    });

    const response = await post(config, {
      previous_response_id: "resp_combo_unbound_provider_state",
      input: [{ role: "user", content: "continue" }],
    });

    expect(response.status).toBe(200);
    expect(observed?.previousResponseId).toBe("resp_combo_unbound_provider_state");
    expect(observed?.providerContinuation).toBeUndefined();
    expect(observed?.cursorConversationId).toBeUndefined();
  });

  test("combo rejects malformed provider-continuation owner metadata", async () => {
    const { rememberResponseState } = await import("../../src/responses/state");
    rememberResponseState(
      { model: "combo/free", input: "prior target turn" },
      {
        id: "resp_combo_malformed_provider_owner",
        status: "completed",
        output: [{ type: "message", role: "assistant", content: "prior target answer" }],
      },
      {
        __epxOwner: {
          version: 2,
          providerName: "a",
          providerDestinationIdentity: `destination:${"a".repeat(64)}`,
          adapterName: "kiro",
          modelId: "m1",
          credentialIdentity: `key:${"b".repeat(64)}`,
        },
        kiro: { conversationId: "must-not-restore" },
      } as unknown as EpxProviderContinuationState,
    );
    let observed: string | undefined;
    customRunTurn = async (parsed, _incoming, emit) => {
      observed = parsed._providerContinuation?.kiro?.conversationId;
      emit({ type: "text_delta", text: "continued" });
      emit({ type: "done", providerState: { kiro: { conversationId: "fresh" } } });
    };
    const config = comboConfig({
      a: provider("test-kiro", "https://kiro-a.test/v1", "key-a"),
    });

    const response = await post(config, {
      previous_response_id: "resp_combo_malformed_provider_owner",
      input: "continue",
    });

    expect(response.status).toBe(200);
    expect(observed).toBeUndefined();
  });

  test("same Kiro combo target and credential retain the provider conversation id", async () => {
    const seen: Array<string | undefined> = [];
    customRunTurn = async (parsed, _incoming, emit) => {
      const conversationId = parsed._providerContinuation?.kiro?.conversationId;
      seen.push(conversationId);
      emit({ type: "text_delta", text: "continued" });
      emit({
        type: "done",
        providerState: { kiro: { conversationId: conversationId ?? "kiro-owned-conversation" } },
      });
    };
    const config = comboConfig({
      a: provider("test-kiro", "https://kiro-a.test/v1", "key-a"),
    });

    const first = await post(config, { store: false, input: "first" });
    expect(first.status).toBe(200);
    const firstJson = await first.json() as { id: string };
    const second = await post(config, {
      store: false,
      previous_response_id: firstJson.id,
      input: "second",
    });

    expect(second.status).toBe(200);
    expect(seen).toEqual([undefined, "kiro-owned-conversation"]);
  });

  test("same Cursor combo target without a parent-thread header retains its conversation id", async () => {
    const seen: string[] = [];
    customCursorTransportFactory = () => ({
      async *run(request) {
        seen.push(request.conversationId);
        yield { type: "text", text: "cursor ok" };
        yield { type: "done", usage: { inputTokens: 10, outputTokens: 2, estimated: true } };
      },
      writeClient() {},
      close() {},
    });
    const config = comboConfig(
      { cursortest: provider("cursor", "https://api2.cursor.sh", "fake-cursor-token") },
      [{ provider: "cursortest", model: "composer-2" }],
    );

    const first = await post(config, { store: false, input: "first" });
    expect(first.status).toBe(200);
    const firstJson = await first.json() as { id: string };
    const second = await post(config, {
      store: false,
      previous_response_id: firstJson.id,
      input: "second",
    });

    expect(second.status).toBe(200);
    expect(seen).toHaveLength(2);
    expect(seen[1]).toBe(seen[0]);
  });

  test("combo failover to another provider does not inherit provider continuation state", async () => {
    const seen: Array<{ model: string; conversationId?: string }> = [];
    customRunTurn = async (parsed, _incoming, emit) => {
      const conversationId = parsed._providerContinuation?.kiro?.conversationId;
      seen.push({ model: parsed.modelId, ...(conversationId ? { conversationId } : {}) });
      emit({ type: "text_delta", text: "first" });
      emit({ type: "done", providerState: { kiro: { conversationId: "kiro-provider-a" } } });
    };
    const config = comboConfig({
      a: provider("test-kiro", "https://kiro-a.test/v1", "key-a"),
    });
    const first = await post(config, { store: false, input: "first" });
    expect(first.status).toBe(200);
    const firstJson = await first.json() as { id: string };

    config.providers.b = provider("test-owned", "https://provider-b.test/v1", "key-b");
    config.combos!.free!.targets = [
      { provider: "a", model: "m1" },
      { provider: "b", model: "m2" },
    ];
    customRunTurn = async (parsed, _incoming, emit) => {
      const conversationId = parsed._providerContinuation?.kiro?.conversationId;
      seen.push({ model: parsed.modelId, ...(conversationId ? { conversationId } : {}) });
      if (parsed.modelId === "m1") {
        emit({ type: "error", message: "retry elsewhere", status: 503, retryable: true });
        return;
      }
      emit({ type: "text_delta", text: "backup" });
      emit({ type: "done", providerState: { kiro: { conversationId: "provider-b" } } });
    };

    const second = await post(config, {
      store: false,
      previous_response_id: firstJson.id,
      input: "second",
    });

    expect(second.status).toBe(200);
    expect(seen.slice(1)).toEqual([
      { model: "m1", conversationId: "kiro-provider-a" },
      { model: "m2" },
    ]);
  });

  test("same provider with a different credential does not inherit provider continuation state", async () => {
    const seen: Array<string | undefined> = [];
    customRunTurn = async (parsed, _incoming, emit) => {
      const conversationId = parsed._providerContinuation?.kiro?.conversationId;
      seen.push(conversationId);
      emit({ type: "text_delta", text: "continued" });
      emit({
        type: "done",
        providerState: { kiro: { conversationId: conversationId ?? "credential-one-conversation" } },
      });
    };
    const config = comboConfig({
      a: provider("test-kiro", "https://kiro-a.test/v1", "credential-one"),
    });
    const first = await post(config, { store: false, input: "first" });
    expect(first.status).toBe(200);
    const firstJson = await first.json() as { id: string };

    config.providers.a!.apiKey = "credential-two";
    const second = await post(config, {
      store: false,
      previous_response_id: firstJson.id,
      input: "second",
    });

    expect(second.status).toBe(200);
    expect(seen).toEqual([undefined, undefined]);
  });

  test.each(["provider", "destination", "adapter", "model"] as const)(
    "continuation owner rejects an exact %s mismatch",
    async mismatch => {
      const seen: Array<string | undefined> = [];
      customRunTurn = async (parsed, _incoming, emit) => {
        const conversationId = parsed._providerContinuation?.kiro?.conversationId;
        seen.push(conversationId);
        emit({ type: "text_delta", text: "continued" });
        emit({
          type: "done",
          providerState: { kiro: { conversationId: conversationId ?? "owned-conversation" } },
        });
      };
      const config = comboConfig({
        a: provider("test-kiro", "https://kiro-a.test/v1", "credential-one"),
      });
      const first = await post(config, { store: false, input: "first" });
      expect(first.status).toBe(200);
      const firstJson = await first.json() as { id: string };

      if (mismatch === "provider") {
        config.providers.b = provider("test-kiro", "https://kiro-a.test/v1", "credential-one");
        config.combos!.free!.targets = [{ provider: "b", model: "m1" }];
      } else if (mismatch === "destination") {
        config.providers.a!.baseUrl = "https://kiro-b.test/v1";
      } else if (mismatch === "adapter") {
        // Keep provider, destination, credential, and model fixed so only the adapter owner
        // component changes. The first test-kiro turn already persisted the owned state.
        config.providers.a!.adapter = "test-owned";
      } else {
        config.combos!.free!.targets = [{ provider: "a", model: "m2" }];
      }
      const second = await post(config, {
        store: false,
        previous_response_id: firstJson.id,
        input: "second",
      });

      expect(second.status).toBe(200);
      expect(seen).toEqual([undefined, undefined]);
    },
  );

  test("disabled image input rejects an image restored from previous_response_id before dispatch", async () => {
    const { rememberResponseState } = await import("../../src/responses/state");
    rememberResponseState(
      {
        model: "combo/free",
        input: [{
          role: "user",
          content: [{ type: "input_image", image_url: "data:image/png;base64,aGVsbG8=" }],
        }],
      },
      {
        id: "resp_combo_image_prev",
        status: "completed",
        output: [{ type: "message", role: "assistant", content: "image received" }],
      },
    );
    let hits = 0;
    const a = serve(() => {
      hits += 1;
      return chatSuccess("unexpected", "m1");
    });
    const config = comboConfig({ a: provider("openai-chat", baseUrl(a), "key-a") }, undefined, {
      imageInput: "disabled",
    });
    const response = await post(config, {
      previous_response_id: "resp_combo_image_prev",
      input: [{ role: "user", content: "continue" }],
    });

    expect(response.status).toBe(400);
    expect(await response.text()).toContain("does not accept image input");
    expect(hits).toBe(0);
  });

  test("fresh child reparsing recomputes vision and effort per target", async () => {
    const bodies: Array<{ provider: string; body: Record<string, unknown> }> = [];
    const a = serve(async request => {
      bodies.push({ provider: "a", body: await request.json() as Record<string, unknown> });
      return Response.json({ error: { message: "retry" } }, { status: 503 });
    });
    const b = serve(async request => {
      bodies.push({ provider: "b", body: await request.json() as Record<string, unknown> });
      return chatSuccess("vision backup", "m2");
    });
    const config = comboConfig({
      a: provider("openai-chat", baseUrl(a), "key-a", {
        noVisionModels: ["m1"],
        reasoningEfforts: ["low"],
      }),
      b: provider("openai-chat", baseUrl(b), "key-b", {
        reasoningEfforts: ["low", "high"],
        modelInputModalities: { m2: ["text", "image"] },
      }),
    }, undefined, { defaultEffort: "high" });
    const response = await post(config, {
      input: [{
        role: "user",
        content: [
          { type: "input_text", text: "inspect" },
          { type: "input_image", image_url: "data:image/png;base64,aGVsbG8=" },
        ],
      }],
    });
    expect(response.status).toBe(200);
    expect(JSON.stringify(bodies[0]!.body)).not.toContain("data:image/png");
    expect(JSON.stringify(bodies[1]!.body)).toContain("data:image/png");
    // #3108: the combo default is resolved against each target's ladder rather than
    // dropped on an exact-membership miss. This combo's advertised default IS "low" —
    // the catalog intersects member ladders (a: ["low"], b: ["low","high"]) to ["low"]
    // and effectiveComboDefault("high", ["low"]) yields "low" — so sending "low" to the
    // first target is what the served catalog promised. Previously nothing was sent and
    // the provider default silently applied.
    expect(bodies[0]!.body.reasoning_effort).toBe("low");
    expect(bodies[1]!.body.reasoning_effort).toBe("high");

    clearComboSelectionState();
    clearComboTargetCooldowns();
    bodies.length = 0;
    const owned = await post(config, { reasoning: { effort: "low" } });
    expect(owned.status).toBe(200);
    expect(bodies.map(row => row.body.reasoning_effort)).toEqual(["low", "low"]);
  });

  registerComboForcedEffortCases({
    serve, baseUrl, chatSuccess, chatStream, provider, comboConfig, post, latestAttemptReceipts,
  });

  test("bare third-party defaultModel keeps max off the native clamp path", async () => {
    const seen: Array<Record<string, unknown>> = [];
    customFetchResponse = async request => {
      const body = JSON.parse(String(request.body)) as Record<string, unknown>;
      seen.push(body);
      return chatSuccess("ok", String(body.model ?? "glm-5.2-fast-preview"));
    };
    const config: EpxConfig = {
      port: 0,
      defaultProvider: "bailian",
      providers: {
        bailian: provider("test-response", "https://test.invalid/v1", "key-b", {
          defaultModel: "glm-5.2-fast-preview",
          modelReasoningEfforts: { "glm-5.2-fast-preview": ["low", "medium", "high", "xhigh", "max"] },
        }),
      },
    };

    const bare = await postModelLogged(config, "glm-5.2-fast-preview", { reasoning: { effort: "max" } });
    expect(bare.status).toBe(200);
    await bare.text();
    expect(seen[0]!.reasoning_effort).toBe("max");
    let { log, usage } = await latestAttemptReceipts(config);
    expect(log).toMatchObject({
      provider: "bailian",
      requestedModel: "glm-5.2-fast-preview",
      requestedEffort: "max",
      resolvedModel: "glm-5.2-fast-preview",
    });
    expect(usage).toMatchObject({
      provider: "bailian",
      requestedModel: "glm-5.2-fast-preview",
      requestedEffort: "max",
      resolvedModel: "glm-5.2-fast-preview",
    });

    seen.length = 0;
    const prefixed = await postModelLogged(config, "bailian/glm-5.2-fast-preview", { reasoning: { effort: "max" } });
    expect(prefixed.status).toBe(200);
    await prefixed.text();
    expect(seen[0]!.reasoning_effort).toBe("max");
    ({ log, usage } = await latestAttemptReceipts(config));
    expect(log).toMatchObject({
      provider: "bailian",
      requestedModel: "bailian/glm-5.2-fast-preview",
      requestedEffort: "max",
      resolvedModel: "glm-5.2-fast-preview",
    });
    expect(usage).toMatchObject({
      provider: "bailian",
      requestedModel: "bailian/glm-5.2-fast-preview",
      requestedEffort: "max",
      resolvedModel: "glm-5.2-fast-preview",
    });
  });

});
