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

describe("server combo failover 030 activation matrix", () => {
  test("recall completion has an independent gate slot and publishes once only on commit", () => {
    const calls: string[] = [];
    const gate = createChildPassthroughCallbackGate({
      onNativePassthroughTerminal: status => calls.push(status),
      onResponseComplete: model => calls.push(model),
    });
    gate.onTerminal("completed");
    gate.onResponseComplete("final-model");
    expect(calls).toEqual([]);
    gate.commit();
    gate.commit();
    gate.onResponseComplete("duplicate-model");
    expect(calls).toEqual(["completed", "final-model"]);
  });

  for (const rejection of ["discard", "failed", "incomplete", "cancel"] as const) {
    test(`recall gate drops pre-commit completion on ${rejection}`, () => {
      const models: string[] = [];
      const gate = createChildPassthroughCallbackGate({ onResponseComplete: model => models.push(model) });
      gate.onResponseComplete("unaccepted-model");
      if (rejection === "discard") gate.discard();
      else if (rejection === "cancel") gate.onCancel();
      else gate.onTerminal(rejection);
      gate.commit();
      gate.onResponseComplete("late-model");
      expect(models).toEqual([]);
    });
  }

  for (const wire of ["native", "chat", "runTurn"] as const) {
    for (const stream of [false, true]) {
      for (const terminal of ["completed", "failed", "incomplete"] as const) {
        test(`${wire} ${stream ? "SSE" : "JSON"} ${terminal} B replaces A only after completed response`, async () => {
          const encode = (events: Array<Record<string, unknown>>) => events.map(event =>
            `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
          const upstream = serve(async request => {
            const body = await request.json() as { model: string; stream?: boolean };
            if (body.model === "m1") return Response.json(responsesSuccess("A", "m1"));
            if (wire === "native") {
              const response = { ...responsesSuccess("B output", "final-b"), status: terminal };
              return stream ? new Response(encode([
                { type: "response.output_text.delta", delta: "B output", item_id: "msg_b", output_index: 0, content_index: 0 },
                { type: `response.${terminal}`, response },
              ]), { headers: { "content-type": "text/event-stream" } }) : Response.json(response);
            }
            if (stream) {
              if (terminal === "failed") return chatErrorStream("failed after output", "B output");
              return new Response([
                `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "B output" }, finish_reason: null }] })}\n\n`,
                `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: terminal === "incomplete" ? "length" : "stop" }] })}\n\n`,
                "data: [DONE]\n\n",
              ].join(""), { headers: { "content-type": "text/event-stream" } });
            }
            if (terminal === "failed") return Response.json({ error: { message: "failed B" } });
            return Response.json({ choices: [{ index: 0, message: { role: "assistant", content: "B output" }, finish_reason: terminal === "incomplete" ? "length" : "stop" }] });
          });
          customRunTurn = async (_parsed, _incoming, emit) => {
            emit({ type: "text_delta", text: "B output" });
            if (terminal === "failed") emit({ type: "error", message: "failed after output" });
            else emit({ type: "done", ...(terminal === "incomplete" ? { stopReason: "length" } : {}) });
          };
          const config = comboConfig({
            a: provider("openai-responses", baseUrl(upstream), "key-a"),
            b: provider(wire === "native" ? "openai-responses" : wire === "chat" ? "openai-chat" : "test-run-turn", baseUrl(upstream), "key-b"),
          });
          config.combos = {
            alpha: { targets: [{ provider: "a", model: "m1" }] },
            beta: { targets: [{ provider: "b", model: "m2" }] },
          };
          const headers = { session_id: "terminal-recall" };
          const a = await post(config, { model: "combo/alpha" }, {}, headers);
          expect(await a.json()).toMatchObject({ status: "completed", model: "m1" });
          expect(recallComboForLane(config, sessionLaneIdFromRequest(new Headers({ session_id: "terminal-recall" })), "m1")).toBe("alpha");
          const models: string[] = [];
          const completed = deferred();
          const b = await post(config, { model: "combo/beta", stream }, {
            onResponseComplete: model => { models.push(model); completed.resolve(); },
          }, headers);
          const body = await b.text();
          if (terminal === "completed") {
            await within(completed.promise);
            const expected = wire === "native" ? "final-b" : "m2";
            expect(body).toContain(`"model":"${expected}"`);
            expect(models).toEqual([expected]);
            expect(recallComboForLane(config, sessionLaneIdFromRequest(new Headers({ session_id: "terminal-recall" })), expected)).toBe("beta");
            expect(recallComboForLane(config, sessionLaneIdFromRequest(new Headers({ session_id: "terminal-recall" })), "m1")).toBeUndefined();
          } else {
            expect(models).toEqual([]);
            expect(recallComboForLane(config, sessionLaneIdFromRequest(new Headers({ session_id: "terminal-recall" })), "m1")).toBe("alpha");
          }
        });
      }
    }
  }

  for (const recordTerminalOutcomes of [true, false]) {
    for (const scenario of ["completed", "missing-model", "empty-model", "failed-first", "incomplete-first", "undeclared-tool"] as const) {
      test(`native SSE recall ${scenario} with terminal recording ${recordTerminalOutcomes}`, async () => {
        const upstream = serve(() => {
          const response = responsesSuccess("B", "final-b");
          if (scenario === "missing-model") delete response.model;
          if (scenario === "empty-model") response.model = "";
          const events: Array<Record<string, unknown>> = [{ type: "response.output_text.delta", delta: "B", item_id: "msg_b", output_index: 0, content_index: 0 }];
          if (scenario === "failed-first" || scenario === "incomplete-first") {
            const status = scenario === "failed-first" ? "failed" : "incomplete";
            events.push({ type: `response.${status}`, response: { ...response, status } });
          }
          if (scenario === "undeclared-tool") events.push({
            type: "response.output_item.added", output_index: 0,
            item: { type: "function_call", id: "fc_bad", call_id: "bad", name: "not_declared", arguments: "{}" },
          });
          // Empty terminal output cannot erase an earlier rejected tool call.
          events.push({ type: "response.completed", response: { ...response, output: [] } });
          return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
            headers: { "content-type": "text/event-stream" },
          });
        });
        const seed = serve(() => Response.json(responsesSuccess("A", "m1")));
        const config = comboConfig({
          a: provider("openai-responses", baseUrl(seed), "key-a"),
          b: provider("openai-responses", baseUrl(upstream), "key-b"),
        });
        config.combos = {
          alpha: { targets: [{ provider: "a", model: "m1" }] },
          beta: { targets: [{ provider: "b", model: "m2" }] },
        };
        const headers = { session_id: "native-sticky" };
        await (await post(config, { model: "combo/alpha" }, {}, headers)).text();
        const completed = deferred();
        const models: string[] = [];
        const response = await post(config, { model: "combo/beta", stream: true, tools: [] }, {
          recordTerminalOutcomes,
          onResponseComplete: model => { models.push(model); completed.resolve(); },
        }, headers);
        await response.text();
        if (scenario === "completed") {
          await within(completed.promise);
          expect(models).toEqual(["final-b"]);
          expect(recallComboForLane(config, sessionLaneIdFromRequest(new Headers({ session_id: "native-sticky" })), "final-b")).toBe("beta");
        } else {
          expect(models).toEqual([]);
          expect(recallComboForLane(config, sessionLaneIdFromRequest(new Headers({ session_id: "native-sticky" })), "m1")).toBe("alpha");
        }
      });
    }
  }

  for (const streamMode of ["legacy-tee", "eager-relay"] as const) {
    for (const recordTerminalOutcomes of [true, false]) {
      for (const firstModel of [undefined, "", "missing-response", "null-response"] as const) {
        test(`native ${streamMode} ignores hidden completion after ${firstModel === undefined ? "missing-model" : firstModel || "empty-model"} with recording ${recordTerminalOutcomes}`, async () => {
          const seed = serve(() => Response.json(responsesSuccess("A", "m1")));
          const upstream = serve(() => {
            const first = responsesSuccess("first", "ignored");
            if (firstModel === undefined) delete first.model;
            else if (firstModel === "") first.model = firstModel;
            const firstEvent: Record<string, unknown> = { type: "response.completed", response: first };
            if (firstModel === "missing-response") delete firstEvent.response;
            else if (firstModel === "null-response") firstEvent.response = null;
            const events = [
              { type: "response.output_text.delta", delta: "B", item_id: "msg_b", output_index: 0, content_index: 0 },
              firstEvent,
              { type: "response.completed", response: responsesSuccess("hidden", "final-b") },
            ];
            return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
              headers: { "content-type": "text/event-stream" },
            });
          });
          const config = comboConfig({
            a: provider("openai-responses", baseUrl(seed), "key-a"),
            b: provider("openai-responses", baseUrl(upstream), "key-b"),
          });
          config.streamMode = streamMode;
          config.combos = {
            alpha: { targets: [{ provider: "a", model: "m1" }] },
            beta: { targets: [{ provider: "b", model: "m2" }] },
          };
          const headers = { session_id: "first-terminal-recall" };
          const lane = sessionLaneIdFromRequest(new Headers(headers));
          await (await post(config, { model: "combo/alpha" }, {}, headers)).text();
          expect(recallComboForLane(config, lane, "m1")).toBe("alpha");
          const completedModels: string[] = [];
          const response = await post(config, { model: "combo/beta", stream: true }, {
            recordTerminalOutcomes, onResponseComplete: model => { completedModels.push(model); },
          }, headers);
          const wire = await response.text();
          expect(wire).not.toContain("final-b");
          expect(completedModels).toEqual([]);
          expect(recallComboForLane(config, lane, "m1")).toBe("alpha");
          expect(recallComboForLane(config, lane, "final-b")).toBeUndefined();
        });
      }
    }
  }

  test("native output before cancellation preserves A and cannot record late B completion", async () => {
    const seed = serve(() => Response.json(responsesSuccess("A", "m1")));
    const held = heldNativeTerminal({ type: "response.completed", response: responsesSuccess("B", "final-b") });
    const config = comboConfig({
      a: provider("openai-responses", baseUrl(seed), "key-a"),
      b: provider("openai-responses", baseUrl(held.upstream), "key-b"),
    });
    config.combos = {
      alpha: { targets: [{ provider: "a", model: "m1" }] },
      beta: { targets: [{ provider: "b", model: "m2" }] },
    };
    const headers = { session_id: "cancel-recall" };
    await (await post(config, { model: "combo/alpha" }, {}, headers)).text();
    const abort = new AbortController();
    const models: string[] = [];
    const response = await post(config, { model: "combo/beta", stream: true }, {
      abortSignal: abort.signal, onResponseComplete: model => models.push(model),
    }, headers);
    expect(recallComboForLane(config, sessionLaneIdFromRequest(new Headers({ session_id: "cancel-recall" })), "m1")).toBe("alpha");
    abort.abort();
    held.release();
    await response.text().catch(() => undefined);
    expect(models).toEqual([]);
    expect(recallComboForLane(config, sessionLaneIdFromRequest(new Headers({ session_id: "cancel-recall" })), "m1")).toBe("alpha");
  });

  test("a held completed response cannot resurrect recall across combo delete and recreate", async () => {
    const seed = serve(() => Response.json(responsesSuccess("A", "m1")));
    const held = heldNativeTerminal({ type: "response.completed", response: responsesSuccess("B", "final-b") });
    const config = comboConfig({
      a: provider("openai-responses", baseUrl(seed), "key-a"),
      b: provider("openai-responses", baseUrl(held.upstream), "key-b"),
    });
    config.combos = {
      alpha: { targets: [{ provider: "a", model: "m1" }] },
      beta: { targets: [{ provider: "b", model: "m2" }] },
    };
    const headers = { session_id: "recreated-recall" };
    await (await post(config, { model: "combo/alpha" }, {}, headers)).text();
    const completed = deferred();
    const response = await post(config, { model: "combo/beta", stream: true }, {
      onResponseComplete: () => completed.resolve(),
    }, headers);
    const generation = captureConfigGeneration();
    delete config.combos.beta;
    const owners = {
      generation: generation + 1,
      providerNames: new Set(["a", "b"]), comboIds: new Set(["alpha"]), comboTargets: new Set(["alpha::a/m1"]),
      codexAccountIds: new Set<string>(), oauthAccountKeys: new Set<string>(), configRoots: new Set<string>(),
    };
    reconcileComboRecall(owners);
    config.combos.beta = { targets: [{ provider: "b", model: "m2" }] };
    reconcileComboRecall({
      ...owners, generation: generation + 2,
      comboIds: new Set(["alpha", "beta"]), comboTargets: new Set(["alpha::a/m1", "beta::b/m2"]),
    });
    held.release();
    await response.text();
    await within(completed.promise);
    expect(recallComboForLane(config, sessionLaneIdFromRequest(new Headers({ session_id: "recreated-recall" })), "m1")).toBe("alpha");
    expect(recallComboForLane(config, sessionLaneIdFromRequest(new Headers({ session_id: "recreated-recall" })), "final-b")).toBeUndefined();
  });

  for (const media of ["image", "video"] as const) {
    test(`${media} bridge completion records the final response model`, async () => {
      const tools: string[] = [];
      const routed = serve(async request => {
        const body = await request.json() as { tools?: Array<{ function?: { name?: string } }> };
        tools.push(...(body.tools ?? []).map(tool => tool.function?.name ?? ""));
        return chatStream("media bridge answer");
      });
      const config = comboConfig({
        a: provider("openai-chat", baseUrl(routed), "key-a"),
        xai: provider("openai-chat", "https://api.x.ai/v1", "synthetic-xai-key"),
      }, [{ provider: "a", model: "m1" }]);
      config.images = media === "image" ? { bridgeEnabled: true } : { videoBridgeEnabled: true };
      const models: string[] = [];
      const response = await post(config, {
        stream: true, ...(media === "image" ? { tools: [{ type: "image_generation" }] } : {}),
      }, { onResponseComplete: model => models.push(model) }, { session_id: "media-recall" });
      const frames = await collectSse(response);
      expect(tools).toContain(media === "image" ? "image_gen" : "video_gen");
      expect(frames.some(frame => frame.event === "response.completed")).toBe(true);
      expect(models).toEqual(["m1"]);
      expect(recallComboForLane(config, sessionLaneIdFromRequest(new Headers({ session_id: "media-recall" })), "m1")).toBe("free");
    });
  }

  test("dispatches a selected concrete target despite a shadowing combo alias", async () => {
    const hits: string[] = [];
    const a = serve(async request => {
      const body = await request.json() as { model?: string; messages?: Array<{ content?: string }> };
      hits.push(`a:${body.model}:${body.messages?.[0]?.content}`);
      return chatSuccess("intended", "m1");
    });
    const b = serve(async request => {
      const body = await request.json() as { model?: string; messages?: Array<{ content?: string }> };
      hits.push(`b:${body.model}:${body.messages?.[0]?.content}`);
      return chatSuccess("shadow", "m2");
    });
    const config = comboConfig({
      a: provider("openai-chat", baseUrl(a), "key-a"),
      b: provider("openai-chat", baseUrl(b), "key-b"),
    }, [{ provider: "a", model: "m1" }]);
    config.defaultProvider = "b";
    config.combos!.shadow = {
      alias: "a/m1",
      targets: [{ provider: "b", model: "m2" }],
    };

    const response = await post(config, { input: "SECRET_PROMPT_X" });

    expect(response.status).toBe(200);
    expect(JSON.stringify(await response.json())).toContain("intended");
    expect(hits).toEqual(["a:m1:SECRET_PROMPT_X"]);
  });

  test.each([400, 422])("monthly quota then Orca HTTP %s free-prompt cap continues to a healthy third provider", async status => {
    const hits: string[] = [];
    const go = serve(async request => {
      const body = await request.json() as { model?: string };
      hits.push(`go:${body.model}`);
      return Response.json({
        error: { type: "GoUsageLimitError", message: "Monthly usage limit reached. Resets in 14 days." },
      }, { status: 429 });
    });
    const orca = serve(async request => {
      const body = await request.json() as { model?: string };
      hits.push(`orca:${body.model}`);
      return Response.json({ error: {
        message: "This prompt is longer than the free tier allows for a single request.",
        type: "invalid_request_error",
        code: "free_rate_limited",
        metadata: { reason: "err_free_prompt_cap" },
      } }, { status });
    });
    const backup = serve(async request => {
      const body = await request.json() as { model?: string };
      hits.push(`backup:${body.model}`);
      return chatSuccess("healthy fallback", "m3");
    });
    const config = comboConfig({
      a: provider("openai-chat", baseUrl(go), "key-a"),
      b: provider("openai-chat", baseUrl(orca), "key-b"),
      c: provider("openai-chat", baseUrl(backup), "key-c"),
    }, [
      { provider: "a", model: "m1" },
      { provider: "b", model: "m2" },
      { provider: "c", model: "m3" },
    ]);

    const response = await post(config);
    expect(response.status).toBe(200);
    expect(JSON.stringify(await response.json())).toContain("healthy fallback");
    expect(hits).toEqual(["go:m1", "orca:m2", "backup:m3"]);
    expect(isComboTargetInCooldown("free", { provider: "b", model: "m2" })).toBe(false);
  });

  test("ordinary openai-chat 503 hops to backup for non-stream and stream", async () => {
    const hits: string[] = [];
    const a = serve(async request => {
      hits.push(`a:${(await request.json() as { stream?: boolean }).stream}`);
      return Response.json({ error: { message: "overloaded" } }, { status: 503 });
    });
    const b = serve(async request => {
      const body = await request.json() as { stream?: boolean };
      hits.push(`b:${body.stream}`);
      return body.stream ? chatStream("stream backup") : chatSuccess("json backup", "m2");
    });
    const config = comboConfig({
      a: provider("openai-chat", baseUrl(a), "key-a"),
      b: provider("openai-chat", baseUrl(b), "key-b"),
    });

    const unary = await post(config);
    expect(unary.status).toBe(200);
    expect(JSON.stringify(await unary.json())).toContain("json backup");
    clearComboTargetCooldowns();
    clearComboSelectionState();
    const streaming = await post(config, { stream: true });
    expect(streaming.status).toBe(200);
    expect(JSON.stringify(await collectSse(streaming))).toContain("stream backup");
    expect(hits).toEqual(["a:false", "b:false", "a:true", "b:true"]);
  });

  test("zero-output terminal SSE failure hops before committing the child stream", async () => {
    const hits: string[] = [];
    const a = serve(() => {
      hits.push("a");
      return chatErrorStream("service busy, please try again later");
    });
    const b = serve(() => {
      hits.push("b");
      return chatStream("stream backup");
    });
    const config = comboConfig({
      a: provider("openai-chat", baseUrl(a), "key-a"),
      b: provider("openai-chat", baseUrl(b), "key-b"),
    });

    const response = await postLogged(config, { stream: true });
    expect(response.status).toBe(200);
    expect(JSON.stringify(await collectSse(response))).toContain("stream backup");
    expect(hits).toEqual(["a", "b"]);

    const { log, usage } = await latestAttemptReceipts(config);
    for (const receipt of [log, usage]) {
      expect(receipt).toMatchObject({
        provider: "combo",
        model: "combo/free",
        resolvedModel: "m2",
        attempts: [
          { ordinal: 1, provider: "a", model: "m1", status: 502 },
          { ordinal: 2, provider: "b", model: "m2", status: 200 },
        ],
      });
      expect(receipt.attempts[0]).not.toHaveProperty("firstOutputMs");
    }
  });

  test("zero-output adapter EOF hops to the next combo target", async () => {
    const hits: string[] = [];
    const a = serve(() => {
      hits.push("a");
      return chatTruncatedZeroOutputStream();
    });
    const b = serve(() => {
      hits.push("b");
      return chatStream("stream backup after adapter eof");
    });
    const config = comboConfig({
      a: provider("openai-chat", baseUrl(a), "key-a"),
      b: provider("openai-chat", baseUrl(b), "key-b"),
    });

    const response = await postLogged(config, { stream: true });
    expect(response.status).toBe(200);
    expect(JSON.stringify(await collectSse(response))).toContain("stream backup after adapter eof");
    expect(hits).toEqual(["a", "b"]);

    const { log, usage } = await latestAttemptReceipts(config);
    for (const receipt of [log, usage]) {
      expect(receipt).toMatchObject({
        provider: "combo",
        model: "combo/free",
        resolvedModel: "m2",
        attempts: [
          { ordinal: 1, provider: "a", model: "m1", status: 502 },
          { ordinal: 2, provider: "b", model: "m2", status: 200 },
        ],
      });
      expect(receipt.attempts[0]).not.toHaveProperty("firstOutputMs");
    }
  });

  for (const scenario of [
    {
      name: "quota incomplete", status: "incomplete", logStatus: 429,
      details: { incomplete_details: { reason: "usage_limit_reached" }, error: { message: "quota exhausted after output" } },
      message: "quota exhausted after output",
    },
    {
      name: "normal output limit", status: "incomplete", logStatus: 200,
      details: { incomplete_details: { reason: "max_output_tokens" }, error: { message: "output limit reached" } },
      message: "output limit reached",
    },
    {
      name: "policy refusal", status: "failed", logStatus: 400,
      details: { error: { code: "cyber_policy", message: "blocked by cyber policy" } },
      message: "blocked by cyber policy",
    },
  ]) {
    test(`late committed native ${scenario.name} reaches the HTTP combo log`, async () => {
      const held = heldNativeTerminal({
        type: `response.${scenario.status}`,
        response: { ...responsesSuccess("already visible", "m1"), status: scenario.status, ...scenario.details },
      });
      let backupHits = 0;
      const backup = serve(() => { backupHits++; return chatStream("must not replay"); });
      const config = comboConfig({
        a: provider("openai-responses", baseUrl(held.upstream), "key-a"),
        b: provider("openai-chat", baseUrl(backup), "key-b"),
      });
      config.streamMode = "legacy-tee";
      saveConfig(config);
      const server = startServer(0);
      try {
        const response = await within(fetch(new URL("/v1/responses", server.url), {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "combo/free", input: "hello", stream: true }),
        }));
        expect(response.status).toBe(200);
        const reader = response.body!.getReader();
        const decoder = new TextDecoder();
        let text = "";
        while (!text.includes("already visible")) {
          const chunk = await within(reader.read());
          expect(chunk.done).toBe(false);
          text += decoder.decode(chunk.value, { stream: true });
        }
        // Client-visible content proves preflight committed and copied childLog.
        // There is still no terminal to inspect, so no finalized parent receipt.
        expect(logsFromApiBody(await (await fetch(new URL("/api/logs?tail=1", server.url))).json())).toHaveLength(0);
        held.release();
        for (;;) {
          const chunk = await within(reader.read());
          if (chunk.done) break;
          text += decoder.decode(chunk.value, { stream: true });
        }
        expect(text).toContain(`response.${scenario.status}`);
        expect(backupHits).toBe(0);
        const logs = logsFromApiBody(await (await fetch(new URL("/api/logs?tail=1", server.url))).json());
        expect(logs).toHaveLength(1);
        expect(logs[0]).toMatchObject({
          provider: "combo", model: "combo/free", resolvedModel: "m1",
          status: scenario.logStatus, terminalStatus: scenario.status,
          closeReason: "terminal",
        });
        // A failed row keeps a closed condition (a successful output-limit stop has none); the
        // upstream message stays on the request context.
        if (scenario.logStatus >= 400) expect(logs[0]!.upstreamCondition).toBeDefined();
        else expect(logs[0]!.upstreamCondition).toBeUndefined();
        expect(JSON.stringify(logs[0])).not.toContain(scenario.message);
        expect(logs[0]!.attempts).toMatchObject([{ provider: "a", model: "m1", status: scenario.logStatus }]);
        expect(logs[0]!.attempts).toHaveLength(1);
        if (scenario.status === "failed") expect(logs[0]!.errorCode).toBe("cyber_policy");
      } finally {
        held.release();
        await server.stop(true);
      }
    });
  }

  test("terminal SSE failure after output stays on the first target and never replays", async () => {
    const hits: string[] = [];
    const a = serve(() => {
      hits.push("a");
      return chatErrorStream("late service failure", "already visible");
    });
    const b = serve(() => {
      hits.push("b");
      return chatStream("must not replay");
    });
    const config = comboConfig({
      a: provider("openai-chat", baseUrl(a), "key-a"),
      b: provider("openai-chat", baseUrl(b), "key-b"),
    });

    const response = await post(config, { stream: true });
    expect(response.status).toBe(200);
    const frames = await collectSse(response);
    expect(JSON.stringify(frames)).toContain("already visible");
    expect(frames.some(frame => frame.data.type === "response.failed")).toBe(true);
    expect(JSON.stringify(frames)).not.toContain("must not replay");
    expect(hits).toEqual(["a"]);
  });

  test("model-lifecycle 410 hops once and cools only the dead combo target", async () => {
    const hits: string[] = [];
    const a = serve(() => {
      hits.push("a");
      return Response.json({
        error: {
          type: "invalid_request_error",
          code: "model_end_of_life",
          message: "The model 'm1' has reached its end of life and is no longer available.",
        },
      }, { status: 410 });
    });
    const b = serve(() => {
      hits.push("b");
      return chatSuccess("lifecycle backup", "m2");
    });
    const targets = [
      { provider: "a", model: "m1" },
      { provider: "b", model: "m2" },
    ];
    const config = comboConfig({
      a: provider("openai-chat", baseUrl(a), "key-a"),
      b: provider("openai-chat", baseUrl(b), "key-b"),
    }, targets);

    const response = await postLogged(config);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("lifecycle backup");
    expect(isComboTargetInCooldown("free", targets[0]!)).toBe(true);
    const { log, usage } = await latestAttemptReceipts(config);
    for (const receipt of [log, usage]) {
      expect(receipt.attempts).toMatchObject([
        { ordinal: 1, provider: "a", model: "m1", status: 410 },
        { ordinal: 2, provider: "b", model: "m2", status: 200 },
      ]);
    }

    clearComboSelectionState();
    const retry = await post(config);
    expect(retry.status).toBe(200);
    expect(await retry.text()).toContain("lifecycle backup");
    expect(hits).toEqual(["a", "b", "b"]);
  });

  test("persists one logical A503 to B200 request with ordered physical usage", async () => {
    const a = serve(() => Response.json({
      error: { message: "overloaded" },
      usage: { input_tokens: 7, output_tokens: 1, total_tokens: 8 },
    }, { status: 503 }));
    const b = serve(() => chatSuccess("logged backup", "m2"));
    const config = comboConfig({
      a: provider("openai-chat", baseUrl(a), "key-a"),
      b: provider("openai-chat", baseUrl(b), "key-b"),
    });
    const response = await postLogged(config);
    expect(response.status).toBe(200);
    await response.text();
    const { log, usage } = await latestAttemptReceipts(config);

    for (const receipt of [log, usage]) {
      expect(receipt).toMatchObject({
        provider: "combo",
        model: "combo/free",
        requestedModel: "combo/free",
        resolvedModel: "m2",
        attempts: [
          { ordinal: 1, provider: "a", model: "m1", status: 503, usage: { inputTokens: 7, outputTokens: 1 } },
          { ordinal: 2, provider: "b", model: "m2", status: 200, usage: { inputTokens: 2, outputTokens: 1 } },
        ],
      });
    }
  });

  test("persists one immutable combo route trace, not the child route trace", async () => {
    const a = serve(() => chatSuccess("winner", "m1"));
    const b = serve(() => chatSuccess("backup", "m2"));
    const config = comboConfig({
      a: provider("openai-chat", baseUrl(a), "key-a"),
      b: provider("openai-chat", baseUrl(b), "key-b"),
    });
    const response = await postLogged(config);
    expect(response.status).toBe(200);
    await response.text();
    const { log, usage } = await latestAttemptReceipts(config);
    for (const receipt of [log, usage]) {
      expect(receipt.routeDecision).toBeDefined();
      expect(receipt.routeDecision.routeKind).toBe("combo");
      expect(receipt.routeDecision.requestedModel).toBe("combo/free");
      expect(receipt.routeDecision.candidates).toHaveLength(2);
      expect(receipt.routeDecision.selected).toMatchObject({
        provider: "a",
        model: "m1",
        reason: "combo-pick",
      });
      // Selection trace stays immutable: exactly one physical attempt happened
      // and the trace still describes the combo decision, not the child route.
      expect(receipt.attempts).toHaveLength(1);
      expect(receipt.attempts![0]).toMatchObject({ provider: "a", model: "m1" });
    }
  });

  test("terminal combo failure keeps the combo trace through child adoption", async () => {
    const a = serve(() => Response.json({ error: { message: "overloaded" } }, { status: 503 }));
    const b = serve(() => Response.json({ error: { message: "overloaded" } }, { status: 503 }));
    const config = comboConfig({
      a: provider("openai-chat", baseUrl(a), "key-a"),
      b: provider("openai-chat", baseUrl(b), "key-b"),
    });
    const response = await postLogged(config);
    expect(response.status).toBeGreaterThanOrEqual(500);
    await response.text();
    const { log, usage } = await latestAttemptReceipts(config);
    for (const receipt of [log, usage]) {
      expect(receipt.routeDecision).toBeDefined();
      expect(receipt.routeDecision.routeKind).toBe("combo");
      expect(receipt.routeDecision.selected).toMatchObject({
        provider: "a",
        model: "m1",
        reason: "combo-pick",
      });
      expect(receipt.attempts).toHaveLength(2);
    }
  });

  test("preserves distinct failed and winning reasoning wires through restart hydration", async () => {
    const bodies: Array<{ provider: string; effort?: unknown }> = [];
    const a = serve(async request => {
      const body = await request.json() as Record<string, unknown>;
      bodies.push({ provider: "a", effort: body.reasoning_effort });
      return Response.json({ error: { message: "overloaded" } }, { status: 503 });
    });
    const b = serve(async request => {
      const body = await request.json() as Record<string, unknown>;
      bodies.push({ provider: "b", effort: body.reasoning_effort });
      return chatSuccess("mapped backup", "m2");
    });
    const config = comboConfig({
      a: provider("openai-chat", baseUrl(a), "key-a", {
        reasoningEfforts: ["low", "high"],
        reasoningEffortMap: { max: "low" },
      }),
      b: provider("openai-chat", baseUrl(b), "key-b", {
        reasoningEfforts: ["low", "high"],
        reasoningEffortMap: { max: "high" },
      }),
    });

    const response = await postLogged(config, { reasoning: { effort: "max" } });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("mapped backup");
    expect(bodies).toEqual([
      { provider: "a", effort: "low" },
      { provider: "b", effort: "high" },
    ]);

    const expectMappedReceipt = (receipt: Record<string, unknown>) => {
      expect(receipt).toMatchObject({
        provider: "combo",
        model: "combo/free",
        requestedEffort: "max",
        effectiveEffort: "high",
        reasoningWireField: "reasoning_effort",
        reasoningWireValue: "high",
        attempts: [
          {
            ordinal: 1,
            provider: "a",
            status: 503,
            requestedEffort: "max",
            effectiveEffort: "low",
            reasoningWireField: "reasoning_effort",
            reasoningWireValue: "low",
          },
          {
            ordinal: 2,
            provider: "b",
            status: 200,
            requestedEffort: "max",
            effectiveEffort: "high",
            reasoningWireField: "reasoning_effort",
            reasoningWireValue: "high",
          },
        ],
      });
    };

    const { log, usage } = await latestAttemptReceipts(config);
    expectMappedReceipt(log);
    expectMappedReceipt(usage);
    expect(log).not.toHaveProperty("upstreamError");

    clearRequestLogsForTests();
    expect(hydrateRequestLogsFromDisk()).toBe(1);
    const hydratedResponse = await management(config, "GET", "/api/logs?tail=1");
    const hydrated = logsFromApiBody(await hydratedResponse!.json());
    expect(hydrated).toHaveLength(1);
    expectMappedReceipt(hydrated[0]!);
  });

  test("adaptive combo normalizes unknown and empty target capability before the upstream wire", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const upstream = serve(async request => {
      bodies.push(await request.json() as Record<string, unknown>);
      return chatSuccess("normalized", "m1");
    });
    const request = {
      reasoning: { effort: "xhigh", summary: "concise" },
      reasoning_effort: "xhigh",
      thinking_budget: 8192,
      thinking: { type: "enabled" },
    };

    const unknownResponse = await post(
      comboConfig(
        { a: provider("openai-chat", baseUrl(upstream), "key-a") },
        undefined,
        { reasoningEffortMode: "adaptive" },
      ),
      request,
    );
    expect(unknownResponse.status).toBe(200);

    const emptyResponse = await post(
      comboConfig(
        { a: provider("openai-chat", baseUrl(upstream), "key-a", { reasoningEfforts: [] }) },
        undefined,
        { reasoningEffortMode: "adaptive" },
      ),
      request,
    );
    expect(emptyResponse.status).toBe(200);

    const knownResponse = await post(
      comboConfig(
        { a: provider("openai-chat", baseUrl(upstream), "key-a", {
          reasoningEfforts: ["low", "medium", "high", "xhigh"],
        }) },
        undefined,
        { reasoningEffortMode: "adaptive" },
      ),
      request,
    );
    expect(knownResponse.status).toBe(200);

    expect(bodies).toHaveLength(3);
    for (const body of bodies.slice(0, 2)) {
      expect(body).not.toHaveProperty("reasoning_effort");
      expect(body).not.toHaveProperty("thinking_budget");
      expect(body).not.toHaveProperty("thinking");
    }
    expect(bodies[2]!.reasoning_effort).toBe("xhigh");
  });

  test("adaptive Responses combo preserves summary after removing unsupported controls", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const upstream = serve(async request => {
      bodies.push(await request.json() as Record<string, unknown>);
      return Response.json(responsesSuccess("normalized", "m1"));
    });
    for (const reasoningEfforts of [undefined, [], ["high", "xhigh"]]) {
      const response = await post(comboConfig({
        a: provider("openai-responses", baseUrl(upstream), "key-a", {
          ...(reasoningEfforts === undefined ? {} : { reasoningEfforts }),
          modelSupportsReasoningSummaries: { m1: true },
        }),
      }, undefined, { reasoningEffortMode: "adaptive" }), {
        reasoning: { effort: "xhigh", summary: "concise" },
        reasoning_effort: "xhigh", thinking_budget: 8192, thinking: { type: "enabled" },
      });
      expect(response.status).toBe(200);
    }
    expect(bodies).toHaveLength(3);
    for (const body of bodies.slice(0, 2)) {
      expect(body.reasoning).toEqual({ summary: "concise" });
      expect(body).not.toHaveProperty("reasoning_effort");
      expect(body).not.toHaveProperty("thinking_budget");
      expect(body).not.toHaveProperty("thinking");
    }
    expect(bodies[2]!.reasoning).toMatchObject({ effort: "xhigh", summary: "concise" });
  });

  test("all-target exhaustion promotes the final attempt reasoning wire to the logical row", async () => {
    const a = serve(() => Response.json({ error: { message: "first overloaded" } }, { status: 503 }));
    const b = serve(() => Response.json({ error: { message: "last overloaded" } }, { status: 503 }));
    const config = comboConfig({
      a: provider("openai-chat", baseUrl(a), "key-a", {
        reasoningEfforts: ["low", "high"],
        reasoningEffortMap: { max: "low" },
      }),
      b: provider("openai-chat", baseUrl(b), "key-b", {
        reasoningEfforts: ["low", "high"],
        reasoningEffortMap: { max: "high" },
      }),
    });

    const response = await postLogged(config, { reasoning: { effort: "max" } });
    expect(response.status).toBe(503);
    await response.text();
    const { log, usage } = await latestAttemptReceipts(config);

    for (const receipt of [log, usage]) {
      expect(receipt).toMatchObject({
        provider: "combo",
        model: "combo/free",
        requestedEffort: "max",
        effectiveEffort: "high",
        reasoningWireField: "reasoning_effort",
        reasoningWireValue: "high",
        attempts: [
          { provider: "a", status: 503, effectiveEffort: "low", reasoningWireValue: "low" },
          { provider: "b", status: 503, effectiveEffort: "high", reasoningWireValue: "high" },
        ],
      });
    }
  });

  test("bare alias runs full failover and preserves structural combo log identity", async () => {
    const targetBodies: Array<{ provider: string; model?: unknown }> = [];
    const a = serve(async request => {
      const body = await request.json() as { model?: unknown };
      targetBodies.push({ provider: "a", model: body.model });
      return Response.json({ error: { message: "overloaded" } }, { status: 503 });
    });
    const b = serve(async request => {
      const body = await request.json() as { model?: unknown };
      targetBodies.push({ provider: "b", model: body.model });
      return chatSuccess("alias backup", "m2");
    });
    const config = comboConfig({
      a: provider("openai-chat", baseUrl(a), "key-a"),
      b: provider("openai-chat", baseUrl(b), "key-b"),
    }, undefined, { alias: "deepseek-v4-flash" });
    const response = await postLogged(config, { model: "deepseek-v4-flash" });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("alias backup");
    expect(targetBodies).toEqual([
      { provider: "a", model: "m1" },
      { provider: "b", model: "m2" },
    ]);
    const { log, usage } = await latestAttemptReceipts(config);
    for (const receipt of [log, usage]) {
      expect(receipt).toMatchObject({
        provider: "combo",
        model: "deepseek-v4-flash",
        requestedModel: "deepseek-v4-flash",
        attempts: [
          { ordinal: 1, provider: "a", model: "m1", status: 503 },
          { ordinal: 2, provider: "b", model: "m2", status: 200 },
        ],
      });
    }
  });

  test("ordinary /v1/models restores a non-OpenAI selector after combo alias rename and deletion", async () => {
    const selector = "deepseek/deepseek-chat";
    const combo = {
      strategy: "failover" as const,
      targets: [{ provider: "deepseek", model: "deepseek-chat" }],
      alias: selector,
    };
    const config = comboConfig({
      deepseek: provider("openai-chat", "http://127.0.0.1:1/v1", "key-deepseek", {
        liveModels: false,
        models: ["deepseek-chat"],
        modelContextWindows: { "deepseek-chat": 128_000 },
        modelMaxOutputTokens: { "deepseek-chat": 64_000 },
      }),
    }, combo.targets, { alias: combo.alias });
    saveConfig(config);
    const server = startServer(0);
    try {
      const publicRows = async () => {
        const response = await fetch(new URL("/v1/models", server.url));
        expect(response.status).toBe(200);
        const payload = await response.json() as {
          data: Array<{
            id: string;
            owned_by: string;
            is_combo?: boolean;
            capabilities?: { max_output_tokens?: number };
          }>;
        };
        return payload.data;
      };
      const updateAlias = async (alias: string) => fetch(new URL("/api/combos", server.url), {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: "free", combo: { ...combo, alias } }),
      });

      // Rows also carry api_types/capabilities for Cursor local-agent discovery; match the
      // combo-relevant shape and keep is_combo presence/absence explicit.
      const initialRows = (await publicRows()).filter(model => model.id === selector);
      expect(initialRows).toHaveLength(1);
      expect(initialRows[0]).toMatchObject({ id: selector, object: "model", created: 0, owned_by: "openai", is_combo: true });
      expect(initialRows[0]!.capabilities?.max_output_tokens).toBe(64_000);

      const renamed = await updateAlias("fast-chat");
      expect(renamed.status).toBe(200);
      const renamedRows = await publicRows();
      const renamedSelectorRows = renamedRows.filter(model => model.id === selector);
      expect(renamedSelectorRows).toHaveLength(1);
      expect(renamedSelectorRows[0]).toMatchObject({ id: selector, object: "model", created: 0, owned_by: "deepseek" });
      expect(renamedSelectorRows[0]!.capabilities?.max_output_tokens).toBe(64_000);
      expect(renamedSelectorRows[0].is_combo).toBeUndefined();
      const renamedAliasRows = renamedRows.filter(model => model.id === "fast-chat");
      expect(renamedAliasRows).toHaveLength(1);
      expect(renamedAliasRows[0]).toMatchObject({ id: "fast-chat", object: "model", created: 0, owned_by: "openai", is_combo: true });

      const restored = await updateAlias(selector);
      expect(restored.status).toBe(200);
      const deleted = await fetch(new URL("/api/combos?id=free", server.url), { method: "DELETE" });
      expect(deleted.status).toBe(200);
      const deletedRows = await publicRows();
      const deletedSelectorRows = deletedRows.filter(model => model.id === selector);
      expect(deletedSelectorRows).toHaveLength(1);
      expect(deletedSelectorRows[0]).toMatchObject({ id: selector, object: "model", created: 0, owned_by: "deepseek" });
      expect(deletedSelectorRows[0]!.capabilities?.max_output_tokens).toBe(64_000);
      expect(deletedSelectorRows[0].is_combo).toBeUndefined();
      expect(deletedRows.some(model => model.is_combo === true)).toBe(false);
    } finally {
      await server.stop(true);
    }
  }, 60_000);

  test("ordinary /v1/models preserves raw nested selectors while an exact combo alias wins", async () => {
    const config = comboConfig({
      a: provider("openai-chat", "http://127.0.0.1:1/v1", "key-a", {
        liveModels: false,
        models: ["vendor/model", "vendor-model"],
        modelContextWindows: { "vendor/model": 128_000, "vendor-model": 128_000 },
      }),
    }, [{ provider: "a", model: "vendor/model" }], { alias: "a/vendor-model" });
    saveConfig(config);
    const server = startServer(0);
    try {
      const response = await fetch(new URL("/v1/models", server.url));
      expect(response.status).toBe(200);
      const payload = await response.json() as {
        data: Array<{ id: string; owned_by: string; is_combo?: boolean }>;
      };
      const vendorRows = payload.data.filter(model => model.id.startsWith("a/vendor")).sort((a, b) => a.id.localeCompare(b.id));
      expect(vendorRows).toHaveLength(2);
      expect(vendorRows[0]).toMatchObject({ id: "a/vendor-model", object: "model", created: 0, owned_by: "openai", is_combo: true });
      expect(vendorRows[1]).toMatchObject({ id: "a/vendor/model", object: "model", created: 0, owned_by: "a" });
      expect(vendorRows[1].is_combo).toBeUndefined();
    } finally {
      await server.stop(true);
    }
  });

  test("streaming failover records request-relative parent TTFT and attempt-relative attempt TTFT", async () => {
    // A fails after a real delay so parent TTFT (request-relative) must exceed
    // the successful B attempt's own TTFT (attempt-relative) — WP4 separation.
    const A_DELAY_MS = 120;
    const a = serve(async () => {
      await new Promise(resolve => setTimeout(resolve, A_DELAY_MS));
      return Response.json({ error: { message: "overloaded" } }, { status: 503 });
    });
    const b = serve(() => chatStream("ttft backup"));
    const config = comboConfig({
      a: provider("openai-chat", baseUrl(a), "key-a"),
      b: provider("openai-chat", baseUrl(b), "key-b"),
    });
    const response = await postLogged(config, { stream: true });
    expect(response.status).toBe(200);
    await response.text();
    const { log, usage } = await latestAttemptReceipts(config);
    for (const receipt of [log, usage]) {
      const parentTtft = receipt.firstOutputMs as number;
      expect(typeof parentTtft).toBe("number");
      expect(parentTtft).toBeGreaterThanOrEqual(A_DELAY_MS);
      const attempts = receipt.attempts as Array<Record<string, unknown>>;
      expect(attempts).toHaveLength(2);
      // failed attempt A produced no output: unset
      expect(attempts[0]).not.toHaveProperty("firstOutputMs");
      // successful attempt B: attempt-relative, strictly smaller than the parent value
      const attemptTtft = attempts[1]!.firstOutputMs as number;
      expect(typeof attemptTtft).toBe("number");
      expect(attemptTtft).toBeGreaterThanOrEqual(0);
      expect(attemptTtft).toBeLessThan(parentTtft);
    }
  });

  test("non-streaming failover leaves firstOutputMs unset", async () => {
    const a = serve(() => Response.json({ error: { message: "overloaded" } }, { status: 503 }));
    const b = serve(() => chatSuccess("json backup", "m2"));
    const config = comboConfig({
      a: provider("openai-chat", baseUrl(a), "key-a"),
      b: provider("openai-chat", baseUrl(b), "key-b"),
    });
    const response = await postLogged(config);
    expect(response.status).toBe(200);
    await response.text();
    const { log, usage } = await latestAttemptReceipts(config);
    for (const receipt of [log, usage]) {
      expect(receipt).not.toHaveProperty("firstOutputMs");
      const attempts = receipt.attempts as Array<Record<string, unknown>>;
      for (const attempt of attempts) expect(attempt).not.toHaveProperty("firstOutputMs");
    }
  });

  test("seals a Codex pool child to its safe account label and final wire adapter", async () => {
    const rawAccountId = "raw-pool-account-id";
    const config = comboConfig({
      openai: {
        adapter: "openai-responses",
        baseUrl: "https://chatgpt.com/backend-api/codex",
        authMode: "forward",
        codexAccountMode: "pool",
      },
    }, [{ provider: "openai", model: "gpt-5.6-luna" }]);
    config.codexAccounts = [{
      id: rawAccountId,
      email: "pool@example.test",
      isMain: false,
      logLabel: "pabc123",
    }];
    config.activeCodexAccountId = rawAccountId;
    config.autoSwitchThreshold = 0;
    saveCodexAccountCredential(rawAccountId, {
      accessToken: "pool-access-token",
      refreshToken: "pool-refresh-token",
      expiresAt: Date.now() + 300_000,
      chatgptAccountId: "acct-pool-safe",
    });
    customTransientResponse = async () => Response.json(responsesSuccess("pool success", "gpt-5.6-luna"));

    const response = await postLogged(config);
    expect(response.status).toBe(200);
    await response.text();

    const expectedProvider = formatCodexProviderForLog("openai", rawAccountId, config);
    const { log, usage } = await latestAttemptReceipts(config);
    for (const receipt of [log, usage]) {
      expect(receipt).toMatchObject({
        provider: "combo",
        model: "combo/free",
        attempts: [{
          provider: expectedProvider,
          adapter: "openai-responses",
          status: 200,
        }],
      });
      expect(JSON.stringify(receipt)).not.toContain(rawAccountId);
      expect(JSON.stringify(receipt)).not.toContain("acct-pool-safe");
    }
  });

  test("records one account-health failure for one zero-output native terminal", async () => {
    const rawAccountId = "combo-terminal-account";
    const config = comboConfig({
      openai: {
        adapter: "openai-responses",
        baseUrl: "https://chatgpt.com/backend-api/codex",
        authMode: "forward",
        codexAccountMode: "pool",
      },
    }, [{ provider: "openai", model: "gpt-5.6-luna" }]);
    config.codexAccounts = [{
      id: rawAccountId,
      email: "combo-terminal@example.test",
      isMain: false,
      logLabel: "pterm001",
    }];
    config.activeCodexAccountId = rawAccountId;
    config.upstreamFailoverThreshold = 3;
    config.streamMode = "legacy-tee";
    saveCodexAccountCredential(rawAccountId, {
      accessToken: "combo-terminal-access",
      refreshToken: "combo-terminal-refresh",
      expiresAt: Date.now() + 300_000,
      chatgptAccountId: "acct-combo-terminal",
    });
    customTransientResponse = async () => new Response([
      "event: response.created",
      'data: {"type":"response.created","response":{"id":"resp_failed","status":"in_progress"}}',
      "",
      "event: response.failed",
      'data: {"type":"response.failed","response":{"id":"resp_failed","status":"failed","error":{"type":"server_error","code":"upstream_server_error","message":"busy"}}}',
      "",
      "",
    ].join("\n"), { headers: { "content-type": "text/event-stream" } });

    const response = await post(config, { stream: true });
    expect(response.status).toBe(502);
    expect(getCodexUpstreamHealth(rawAccountId)).toMatchObject({
      consecutiveFailures: 1,
      lastFailureStatus: 502,
    });
  });

  test("a stale explicit Spark combo target cannot publish quota before ordinary fallback", async () => {
    const rawAccountId = "combo-reset-account";
    const config = comboConfig({
      openai: {
        adapter: "openai-responses",
        baseUrl: "https://chatgpt.com/backend-api/codex",
        authMode: "forward",
        codexAccountMode: "pool",
      },
    }, [
      { provider: "openai", model: "gpt-5.3-codex-spark" },
      { provider: "openai", model: "gpt-5.6-luna" },
    ]);
    config.codexAccounts = [{
      id: rawAccountId,
      email: "combo-reset@example.test",
      isMain: false,
      logLabel: "preset01",
    }];
    config.activeCodexAccountId = rawAccountId;
    config.autoSwitchThreshold = 0;
    saveCodexAccountCredential(rawAccountId, {
      accessToken: "combo-reset-access",
      refreshToken: "combo-reset-refresh",
      expiresAt: Date.now() + 300_000,
      chatgptAccountId: "acct-combo-reset",
    });
    // A manually saved target can still dispatch; retirement removes native support and evidence.
    expect(codexQuotaScopeForModel("gpt-5.3-codex-spark")).toBe("shared");
    let calls = 0;
    customTransientResponse = async () => {
      calls += 1;
      if (calls === 2) {
        expect(getAccountQuota(rawAccountId)).toBeNull();
        expect(getCodexQuotaHealthSnapshot(rawAccountId, "shared")).toBeNull();
      }
      return calls === 1
        ? Response.json(
          { error: { message: "spark quota window exhausted", type: "rate_limit_error" } },
          {
            status: 429,
            headers: {
              "x-codex-primary-reset-at": String(Math.floor(Date.now() / 1000) + 3600),
              "x-codex-primary-used-percent": "100",
              "x-codex-primary-window-minutes": "300",
              "x-codex-secondary-used-percent": "100",
              "x-codex-secondary-window-minutes": "10080",
            },
          },
        )
        : Response.json(responsesSuccess("model fallback succeeded", "gpt-5.6-luna"));
    };

    try {
      const response = await postLogged(config);
      expect(response.status).toBe(200);
      await response.text();
      expect(calls).toBe(2);
      expect(getCodexUpstreamHealth(rawAccountId)?.cooldownUntil).toBeUndefined();
      expect(getAccountQuota(rawAccountId)).toBeNull();
    } finally {
      clearAccountQuota();
    }
  });

  test("a retired Spark response still enforces account-wide Retry-After during combo failover", async () => {
    const rawAccountId = "combo-retry-after-account";
    const config = comboConfig({
      openai: {
        adapter: "openai-responses",
        baseUrl: "https://chatgpt.com/backend-api/codex",
        authMode: "forward",
        codexAccountMode: "pool",
      },
    }, [
      { provider: "openai", model: "gpt-5.3-codex-spark" },
      { provider: "openai", model: "gpt-5.6-luna" },
    ]);
    config.codexAccounts = [{
      id: rawAccountId,
      email: "combo-retry-after@example.test",
      isMain: false,
      logLabel: "pretry01",
    }];
    config.activeCodexAccountId = rawAccountId;
    config.autoSwitchThreshold = 0;
    saveCodexAccountCredential(rawAccountId, {
      accessToken: "combo-retry-after-access",
      refreshToken: "combo-retry-after-refresh",
      expiresAt: Date.now() + 300_000,
      chatgptAccountId: "acct-combo-retry-after",
    });
    let calls = 0;
    customTransientResponse = async () => {
      calls += 1;
      return calls === 1
        ? Response.json(
          { error: { message: "retry later", type: "rate_limit_error" } },
          {
            status: 429,
            headers: {
              "retry-after": "120",
              "x-codex-primary-reset-at": String(Math.floor(Date.now() / 1000) + 3600),
            },
          },
        )
        : Response.json(responsesSuccess("must not reach second upstream", "gpt-5.6-luna"));
    };

    const response = await postLogged(config);
    expect(response.status).toBe(429);
    await response.text();
    expect(calls).toBe(1);
    expect(getCodexUpstreamHealth(rawAccountId)?.cooldownSource).toBe("retry-after");
    for (const scope of ["shared", "reserve"] as const) {
      expect(getCodexQuotaHealthSnapshot(rawAccountId, scope)?.cooldownSource).toBe("retry-after");
    }
  });

  test("a retired Spark reset leaves the same account usable on a later ordinary request", async () => {
    const rawAccountId = "retired-reset-account";
    const config = comboConfig({
      openai: {
        adapter: "openai-responses",
        baseUrl: "https://chatgpt.com/backend-api/codex",
        authMode: "forward",
        codexAccountMode: "pool",
      },
    }, [
      { provider: "openai", model: "gpt-5.3-codex-spark" },
    ]);
    config.codexAccounts = [{
      id: rawAccountId,
      email: "pool@example.test",
      isMain: false,
      logLabel: "pspark1",
    }];
    config.activeCodexAccountId = rawAccountId;
    config.autoSwitchThreshold = 0;
    saveCodexAccountCredential(rawAccountId, {
      accessToken: "pool-access-token",
      refreshToken: "pool-refresh-token",
      expiresAt: Date.now() + 300_000,
      chatgptAccountId: "acct-pool-spark",
    });

    const resetAt = Math.floor((Date.now() + 4 * 24 * 60 * 60_000) / 1000);
    let upstreamCalls = 0;
    customTransientResponse = async () => {
      upstreamCalls += 1;
      if (upstreamCalls === 1) {
        return Response.json({ error: { message: "Spark quota exhausted" } }, {
          status: 429,
          headers: { "x-codex-primary-reset-at": String(resetAt) },
        });
      }
      return Response.json(responsesSuccess("Shared-native fallback", "gpt-5.5"));
    };

    // A single target cannot defer its outcome to another combo candidate.
    const retired = await post(config);
    expect(retired.status).toBe(429);
    await retired.text();
    expect(upstreamCalls).toBe(1);
    expect(getCodexUpstreamHealth(rawAccountId)).toBeNull();
    expect(getCodexQuotaHealthSnapshot(rawAccountId, "shared")).toBeNull();
    expect(getCodexQuotaHealthSnapshot(rawAccountId, "reserve")).toBeNull();
    expect(config.activeCodexAccountId).toBe(rawAccountId);

    const ordinary = await post(config, { model: "openai/gpt-5.5" });
    expect(ordinary.status).toBe(200);
    expect(upstreamCalls).toBe(2);
    expect(await ordinary.json()).toMatchObject({ model: "gpt-5.5" });
  });

  test("keeps a failed estimate on A without overwriting B reported usage", async () => {
    customUsageEstimate = model => model === "m1" ? 41 : undefined;
    customFetchResponse = async request => {
      const model = (JSON.parse(String(request.body)) as { model?: string }).model;
      return model === "m1"
        ? Response.json({ error: { message: "down" } }, { status: 503 })
        : chatSuccess("estimate backup", "m2");
    };
    const config = comboConfig({
      a: provider("test-response", "https://test.invalid/v1", "key-a"),
      b: provider("test-response", "https://test.invalid/v1", "key-b"),
    });
    const response = await postLogged(config);
    await response.text();
    const { usage } = await latestAttemptReceipts(config);
    expect(usage.attempts).toMatchObject([
      { provider: "a", usageStatus: "estimated", inputTokenEstimate: 41, usage: { inputTokens: 41, outputTokens: 0, estimated: true } },
      { provider: "b", usageStatus: "reported", usage: { inputTokens: 2, outputTokens: 1 } },
    ]);
  });

  test("captures ordinary failed usage from its original bounded body exactly once", async () => {
    let ordinaryReads = 0;
    customFetchResponse = async () => new Response(new ReadableStream<Uint8Array>({
      pull(controller) {
        ordinaryReads += 1;
        controller.enqueue(new TextEncoder().encode(JSON.stringify({
          error: { message: "ordinary failed" },
          usage: { input_tokens: 11, output_tokens: 2, total_tokens: 13 },
        })));
        controller.close();
      },
    }), { status: 503, headers: { "content-type": "application/json" } });
    const ordinaryConfig = comboConfig({
      a: provider("test-response", "https://test.invalid/v1", "key-a"),
    });
    const ordinary = await postLogged(ordinaryConfig);
    const ordinaryBody = await ordinary.json() as Record<string, unknown>;
    expect(ordinaryBody).not.toHaveProperty("usage");
    expect(ordinaryReads).toBe(1);
    expect((await latestAttemptReceipts(ordinaryConfig)).usage.attempts?.[0]?.usage)
      .toEqual({ inputTokens: 11, outputTokens: 2, totalTokens: 13 });
  });

  test("captures passthrough failed usage from its original bounded body exactly once", async () => {
    let passthroughReads = 0;
    let passthroughResponses = 0;
    customTransientResponse = async () => {
      passthroughResponses += 1;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
        controller.enqueue(new TextEncoder().encode(JSON.stringify({
          error: { message: "passthrough failed" },
          usage: { input_tokens: 17, output_tokens: 3, total_tokens: 20 },
        })));
        controller.close();
        },
      });
      const response = new Response(body, { status: 503, headers: { "content-type": "application/json" } });
      Object.defineProperty(response, "body", {
        configurable: true,
        get() {
          passthroughReads += 1;
          return body;
        },
      });
      return response;
    };
    const passthroughConfig = comboConfig({
      a: provider("openai-responses", "https://passthrough.test/v1", "key-a"),
    });
    const passthrough = await postLogged(passthroughConfig);
    expect(passthrough.status).toBe(503);
    const passthroughBody = await passthrough.json() as Record<string, unknown>;
    expect(passthroughBody).not.toHaveProperty("usage");
    expect(passthroughResponses).toBe(1);
    expect(passthroughReads).toBe(1);
    expect((await latestAttemptReceipts(passthroughConfig)).usage.attempts?.[0]?.usage)
      .toEqual({ inputTokens: 17, outputTokens: 3, totalTokens: 20 });
  });

  test("provider-local key retry keeps separate attempts and the latest estimate on the selected key", async () => {
    const estimates = [10, 25];
    customUsageEstimate = () => estimates.shift();
    let calls = 0;
    customFetchResponse = async () => {
      calls += 1;
      return calls === 1
        ? Response.json({ error: { message: "rotate" } }, { status: 429 })
        : chatSuccess("rotated", "m1");
    };
    const pool = [
      { id: "k1", key: "key-alpha-000111222333", addedAt: 1 },
      { id: "k2", key: "key-beta-444555666777", addedAt: 2 },
    ];
    const config = comboConfig({
      a: provider("test-response", "https://test.invalid/v1", pool[0]!.key, { apiKeyPool: pool }),
    });
    saveConfig(config);
    const response = await postLogged(config);
    expect(response.status).toBe(200);
    await response.text();
    const attempts = (await latestAttemptReceipts(config)).usage.attempts;
    expect(attempts).toHaveLength(2);
    expect(attempts?.[0]).toMatchObject({ sendCount: 1, usageStatus: "unreported" });
    const attempt = attempts?.[1];
    expect(attempt).toMatchObject({
      provider: "a",
      model: "m1",
      sendCount: 1,
      inputTokenEstimate: 25,
      recoveryKinds: ["key-429"],
    });
  });

});
