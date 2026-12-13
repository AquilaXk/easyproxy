import { describe, expect, test } from "bun:test";
import {
  createGrokUpstreamEnvelopeEchoBlockRewrite,
  responsesRequestMayReplayToolOutput,
  stripGrokUpstreamEnvelopeEchoFromResponsesJson,
  type GrokUpstreamEnvelopeEchoOptions,
} from "../../src/server/grok-upstream-envelope-echo";
import { isXaiGrokCliResponsesDestination } from "../../src/providers/xai-transport";
import { repoPath } from "../helpers/repo-root";
import { relaySseWithBlockRewrite } from "../../src/server/sse-payload-rewrite";
import { ToolEnvelopeEchoFilter, stripToolEnvelopeEcho } from "../../src/lib/tool-envelope-echo-filter";
import { createTestTranslatorBudget } from "../helpers/responses/translator-budget";
import { TranslatorBudgetExceededError } from "../../src/lib/translator-budget";
import { deliverPassthroughResponse } from "../../src/server/responses/passthrough-delivery";

const frame = (type: string, fields: Record<string, unknown>): string =>
  `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`;

async function relay(
  input: string,
  onCompleted?: (response: Record<string, unknown>) => void,
  options?: GrokUpstreamEnvelopeEchoOptions,
) {
  const bytes = new TextEncoder().encode(input);
  const body = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(bytes); controller.close(); } });
  const output = await new Response(relaySseWithBlockRewrite(
    body, createGrokUpstreamEnvelopeEchoBlockRewrite(onCompleted, options), createTestTranslatorBudget(),
  )).text();
  return output.split(/\n\n/).filter(Boolean).map(block => JSON.parse(block.split("\ndata: ")[1]!) as Record<string, unknown>);
}

const snapshot = (text: string) => ({
  id: "resp_echo", status: "completed", model: "grok-4.6",
  output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }],
});

describe("xAI Responses upstream tool-envelope echoes", () => {
  test.each([true, false])("JSON delivery refuses overflow only for armed requests (armed=%s)", async armed => {
    const raw = `[Tool Result]${" ".repeat(64 * 1024)}\nprivate-fixture`;
    const request = new Request("http://127.0.0.1/v1/responses", { method: "POST" });
    const budget = createTestTranslatorBudget();
    let remembered = 0;
    type Args = Parameters<typeof deliverPassthroughResponse>;
    try {
      const result = await deliverPassthroughResponse(
        { req: request, config: { providers: {} }, logCtx: { model: "", provider: "" }, options: {} } as Args[0],
        { authCtx: { kind: "none" } } as Args[1],
        { parsed: { stream: false, modelId: "grok-4.6", _rawBody: armed ? { previous_response_id: "fixture_previous" } : {} },
          clientRequestedStream: false, translatorBudget: budget, route: {
            provider: { adapter: "openai-responses", baseUrl: "https://api.x.ai/v1" },
            providerName: "fixture", modelId: "grok-4.6", staticPolicy: { model: {} },
          } } as Args[2],
        { requestBindings: new Map() } as Args[3], {},
        { plaintextV2AgentMessageToolNames: new Set(), plaintextV2AgentMessageAliasedToolNames: new Set(),
          routedMuseToolNameAliases: new Map(), routedNamespaceToolAliases: new Map(),
          commitReasoningReplayServingRoute() {}, recordTerminalOutcomes: false,
        } as Args[5],
        { upstreamResponse: Response.json(snapshot(raw)), upstream: new AbortController(), request, connectMs: 0,
          imageGenCallAliases: new Map(), selfNamedNamespaceScrubAuthorization: new Set(), authorizedBareNamespaceToolAliases: new Map(),
          routedCustomToolNames: new Set(), routedCustomToolRepairNames: new Set(), declaredWireToolNames: new Set(),
          routedToolSearchNames: new Set(), functionRepairSchemas: new Map(), declaredNamelessClientCallTypes: new Set(),
          providerExecutedCallTypes: new Set(), declaredBareWireToolNames: new Set(), recoverableBareCustomWireToolNames: new Set(),
          undeclaredToolGuardActive: true, rememberPassthroughResponse: true, rememberPassthroughResponseChecked() { remembered++; },
          noteInspectedPayload() {}, normalizeFunctionCompletionJson: (value: string) => value, outboundRequestBody: "{}",
        } as Args[6],
      );
      expect(result.status).toBe(armed ? 502 : 200);
      const body = await result.json();
      if (armed) {
        expect(body).toMatchObject({ error: { type: "upstream_error", code: "translation_buffer_limit" } });
        expect(JSON.stringify(body)).not.toContain("private-fixture");
      } else expect(body).toEqual(snapshot(raw));
      expect(remembered).toBe(armed ? 0 : 1);
    } finally { budget.dispose(); }
  });

  test("pending-marker overflow fails the relay before a completed snapshot can be stored", async () => {
    const raw = `[Tool Result]${"\u2003".repeat(64 * 1024)}\nprivate-fixture`;
    let cached: Record<string, unknown> | undefined;
    await expect(relay([
      frame("response.output_text.delta", { delta: "[Tool Result]" }),
      frame("response.output_text.delta", { delta: raw.slice("[Tool Result]".length) }),
      frame("response.completed", { response: snapshot(raw) }),
    ].join(""), response => { cached = response; })).rejects.toThrow(TranslatorBudgetExceededError);
    expect(cached).toBeUndefined();
  });

  test("split marker after prose is withheld from deltas, done, terminal and continuation", async () => {
    const raw = "Done.\n  [Tool Result]\nsecret\n";
    let cached: Record<string, unknown> | undefined;
    const events = await relay([
      frame("response.output_text.delta", { output_index: 0, content_index: 0, delta: "Done.\n  [Tool " }),
      frame("response.output_text.delta", { output_index: 0, content_index: 0, delta: "Result]\nsecret\n" }),
      frame("response.output_text.done", { output_index: 0, content_index: 0, text: raw }),
      frame("response.completed", { response: snapshot(raw) }),
    ].join(""), response => { cached = response; });
    const deltas = events.filter(event => event.type === "response.output_text.delta").map(event => event.delta).join("");
    expect(deltas).toBe("Done.\n");
    expect(events.find(event => event.type === "response.output_text.done")?.text).toBe(deltas);
    const completed = events.find(event => event.type === "response.completed")?.response;
    expect(completed).toEqual(snapshot(deltas));
    expect(cached).toEqual(snapshot(deltas));
  });

  test("false prefixes are emitted as prose and a harmless EOF suffix is flushed", async () => {
    const text = "[Tool usage] is documentation.\n[Tool ordinary prose\n[Too";
    const events = await relay([
      frame("response.output_text.delta", { delta: "[Tool" }),
      frame("response.output_text.delta", { delta: " usage] is documentation.\n[Tool" }),
      frame("response.output_text.delta", { delta: " ordinary prose\n[Too" }),
      frame("response.completed", { response: snapshot(text) }),
    ].join(""));
    expect(events.filter(event => event.type === "response.output_text.delta").map(event => event.delta).join(""))
      .toBe(text);
    expect(events.find(event => event.type === "response.completed")?.response).toEqual(snapshot(text));
  });

  // A marker inside a fenced code block is an example the model is showing, not an echo. Before
  // the fence was tracked, this whole answer was cut after its second line.
  test("markers inside a fenced code block are kept and an echo after the fence is still removed", async () => {
    const kept = "Here is the markdown:\n```text\n[Tool Result]\nvalid code\n```\n~~~\n[tool_result]\n~~~\n";
    const raw = `${kept}[Tool Result]\nsecret\n`;
    const events = await relay([
      frame("response.output_text.delta", { output_index: 0, content_index: 0, delta: "Here is the markdown:\n``" }),
      frame("response.output_text.delta", { output_index: 0, content_index: 0, delta: "`text\n[Tool Res" }),
      frame("response.output_text.delta", { output_index: 0, content_index: 0, delta: raw.slice("Here is the markdown:\n```text\n[Tool Res".length) }),
      frame("response.completed", { response: snapshot(raw) }),
    ].join(""));
    const deltas = events.filter(event => event.type === "response.output_text.delta").map(event => event.delta).join("");
    expect(deltas).toBe(kept);
    expect(events.find(event => event.type === "response.completed")?.response).toEqual(snapshot(kept));
  });

  test("truncated marker at EOF is removed from non-streaming JSON", () => {
    const result = JSON.parse(stripGrokUpstreamEnvelopeEchoFromResponsesJson(
      JSON.stringify(snapshot("Safe.\n[Tool Result")),
    ));
    expect(result).toEqual(snapshot("Safe.\n"));
  });

  test("a terminal [DONE] flushes a harmless partial prefix", () => {
    const rewrite = createGrokUpstreamEnvelopeEchoBlockRewrite();
    expect(rewrite(frame("response.output_text.delta", { delta: "[Too" }).trimEnd())).toEqual([]);
    const flushed = rewrite("data: [DONE]");
    expect(flushed).toHaveLength(2);
    expect(JSON.parse(flushed[0]!.split("\ndata: ")[1]!).delta).toBe("[Too");
    expect(flushed[1]).toBe("data: [DONE]");
  });

  test("public incremental streams preserve repeated tokens like 'ha' + 'ha'", async () => {
    const remembered: Record<string, unknown>[] = [];
    const events = await relay([
      frame("response.output_text.delta", { output_index: 0, content_index: 0, delta: "ha" }),
      frame("response.output_text.delta", { output_index: 0, content_index: 0, delta: "ha" }),
      frame("response.output_text.done", { output_index: 0, content_index: 0, text: "haha" }),
      frame("response.output_item.done", {
        output_index: 0,
        item: { type: "message", role: "assistant", content: [{ type: "output_text", text: "haha" }] },
      }),
      frame("response.completed", { response: snapshot("haha") }),
    ].join(""), response => remembered.push(response));
    expect(events.filter(event => event.type === "response.output_text.delta").map(event => event.delta))
      .toEqual(["ha", "ha"]);
    expect(events.find(event => event.type === "response.output_text.done")?.text).toBe("haha");
    const item = events.find(event => event.type === "response.output_item.done")?.item as { content: { text: string }[] };
    expect(item.content[0]?.text).toBe("haha");
    expect(events.find(event => event.type === "response.completed")?.response).toEqual(snapshot("haha"));
    expect(remembered).toEqual([snapshot("haha")]);
  });

  test("a repeated full-text delta is kept once in the stream and the terminal snapshot", async () => {
    const paragraph = "The baseline does not yet include the overview page or API.\n\n\n";
    const repeated = paragraph.repeat(12);
    const events = await relay([
      ...Array.from({ length: 12 }, () => frame("response.output_text.delta", {
        output_index: 0, content_index: 0, delta: paragraph,
      })),
      frame("response.output_text.done", { output_index: 0, content_index: 0, text: repeated }),
      frame("response.output_item.done", {
        output_index: 0,
        item: { type: "message", role: "assistant", content: [{ type: "output_text", text: repeated }] },
      }),
      frame("response.completed", { response: snapshot(repeated) }),
    ].join(""), undefined, { collapseCumulativeDeltas: true });
    const deltas = events.filter(event => event.type === "response.output_text.delta").map(event => event.delta);
    expect(deltas).toEqual([paragraph]);
    expect(events.find(event => event.type === "response.output_text.done")?.text).toBe(paragraph);
    const item = events.find(event => event.type === "response.output_item.done")?.item as { content: { text: string }[] };
    expect(item.content[0]?.text).toBe(paragraph);
    expect(events.find(event => event.type === "response.completed")?.response).toEqual(snapshot(paragraph));
  });

  test("a cumulative snapshot contributes only the unseen suffix", async () => {
    const full = "The baseline does not yet include the overview page or API.";
    const events = await relay([
      frame("response.output_text.delta", { output_index: 0, content_index: 0, delta: full.slice(0, 12) }),
      frame("response.output_text.delta", { output_index: 0, content_index: 0, delta: full.slice(0, 28) }),
      frame("response.output_text.delta", { output_index: 0, content_index: 0, delta: full }),
      frame("response.output_text.done", { output_index: 0, content_index: 0, text: full.repeat(3) }),
      frame("response.completed", { response: snapshot(full.repeat(3)) }),
    ].join(""), undefined, { collapseCumulativeDeltas: true });
    expect(events.filter(event => event.type === "response.output_text.delta").map(event => event.delta).join(""))
      .toBe(full);
    expect(events.find(event => event.type === "response.output_text.done")?.text).toBe(full);
    expect(events.find(event => event.type === "response.completed")?.response).toEqual(snapshot(full));
  });

  test("an incremental copy of an earlier sentence survives after other text", async () => {
    const sentence = "Keep the branch local.";
    const middle = " Run only verification next.";
    const events = await relay([
      frame("response.output_text.delta", { delta: sentence }),
      frame("response.output_text.delta", { delta: middle }),
      frame("response.output_text.delta", { delta: sentence }),
      frame("response.completed", { response: snapshot(sentence + middle + sentence) }),
    ].join(""), undefined, { collapseCumulativeDeltas: true });
    expect(events.filter(event => event.type === "response.output_text.delta").map(event => event.delta).join(""))
      .toBe(sentence + middle + sentence);
  });

  test("separate output parts do not share the snapshot cursor", async () => {
    const events = await relay([
      frame("response.output_text.delta", { output_index: 0, content_index: 0, delta: "A" }),
      frame("response.output_text.delta", { output_index: 1, content_index: 0, delta: "A" }),
    ].join(""), undefined, { collapseCumulativeDeltas: true });
    expect(events.filter(event => event.type === "response.output_text.delta").map(event => event.delta))
      .toEqual(["A", "A"]);
  });

  test("a cumulative snapshot still strips a tool envelope without repeating the prose", async () => {
    const raw = "Done.\n  [Tool Result]\nsecret\n";
    const events = await relay([
      frame("response.output_text.delta", { output_index: 0, content_index: 0, delta: "" }),
      frame("response.output_text.delta", { output_index: 0, content_index: 0, delta: "Done.\n  [Tool " }),
      frame("response.output_text.delta", { output_index: 0, content_index: 0, delta: raw }),
      frame("response.output_text.delta", { output_index: 0, content_index: 0, delta: raw }),
      frame("response.completed", { response: snapshot(raw) }),
    ].join(""), undefined, { collapseCumulativeDeltas: true });
    expect(events.filter(event => event.type === "response.output_text.delta").map(event => event.delta).join(""))
      .toBe("Done.\n");
    expect(events.find(event => event.type === "response.completed")?.response).toEqual(snapshot("Done.\n"));
  });

  test("cumulative snapshot collapsing releases seen buffer once an echo matches and bounds retained bytes against translatorBudget", async () => {
    const budget = createTestTranslatorBudget({ maxTurnBytes: 256 });
    try {
      const rewrite = createGrokUpstreamEnvelopeEchoBlockRewrite(undefined, {
        collapseCumulativeDeltas: true,
        translatorBudget: budget,
      });
      // Normal delta charges seen bytes; matching a tool envelope releases them immediately.
      expect(rewrite(frame("response.output_text.delta", { output_index: 0, content_index: 0, delta: "Done.\n" }).trimEnd())).toHaveLength(1);
      expect(budget.snapshot().currentBytes).toBeGreaterThan(0);
      expect(rewrite(frame("response.output_text.delta", { output_index: 0, content_index: 0, delta: "Done.\n[Tool Result]\nsecret\n" }).trimEnd())).toEqual([]);
      expect(budget.snapshot().currentBytes).toBe(0);
      // Huge post-echo deltas are dropped without charging or overflowing the budget.
      expect(rewrite(frame("response.output_text.delta", { output_index: 0, content_index: 0, delta: "x".repeat(4096) }).trimEnd())).toEqual([]);
      expect(budget.snapshot().currentBytes).toBe(0);
      rewrite.dispose?.();
    } finally {
      budget.dispose();
    }

    // Exceeding translatorBudget on cumulative seen text fails closed and releases on dispose.
    const smallBudget = createTestTranslatorBudget({ maxTurnBytes: 64 });
    try {
      const rewrite = createGrokUpstreamEnvelopeEchoBlockRewrite(undefined, {
        collapseCumulativeDeltas: true,
        translatorBudget: smallBudget,
      });
      expect(() => rewrite(frame("response.output_text.delta", {
        output_index: 0, content_index: 0, delta: "a".repeat(128),
      }).trimEnd())).toThrow(TranslatorBudgetExceededError);
      rewrite.dispose?.();
      expect(smallBudget.snapshot().currentBytes).toBe(0);
    } finally {
      smallBudget.dispose();
    }

    // Teardown via dispose releases retained seen bytes when a stream is cancelled mid-turn.
    const cancelBudget = createTestTranslatorBudget({ maxTurnBytes: 256 });
    try {
      const rewrite = createGrokUpstreamEnvelopeEchoBlockRewrite(undefined, {
        collapseCumulativeDeltas: true,
        translatorBudget: cancelBudget,
      });
      rewrite(frame("response.output_text.delta", { output_index: 0, content_index: 0, delta: "hello world" }).trimEnd());
      expect(cancelBudget.snapshot().currentBytes).toBeGreaterThan(0);
      rewrite.dispose?.();
      expect(cancelBudget.snapshot().currentBytes).toBe(0);
    } finally {
      cancelBudget.dispose();
    }
  });
});

describe("ToolEnvelopeEchoFilter fenced code", () => {
  const fence = "\x60\x60\x60";
  const bothWays = (text: string): string => {
    const whole = stripToolEnvelopeEcho(text);
    const filter = new ToolEnvelopeEchoFilter();
    let split = "";
    for (const char of text) split += filter.feed(char);
    split += filter.finish();
    expect(split).toBe(whole);
    return whole;
  };

  test("a longer opener is closed only by a matching run, not by an inner shorter fence", () => {
    const text = "x\n\x60\x60\x60\x60md\n" + fence + "\n[Tool Result]\ncode\n" + fence + "\n\x60\x60\x60\x60\nafter";
    expect(bothWays(text)).toBe(text);
  });

  test("a fence line with an info string does not close the open block", () => {
    const text = "x\n" + fence + "\n" + fence + "js\n[Tool Result]\ncode\n" + fence + "\nafter";
    expect(bothWays(text)).toBe(text);
  });

  test("an echo pasted into a block that never closes is dropped from the marker line", () => {
    expect(bothWays(fence + "ts\nconst a = 1;\n[Tool Result]\nsecret")).toBe(fence + "ts\nconst a = 1;\n");
    expect(bothWays(fence + "ts\nconst a = 1;\n")).toBe(fence + "ts\nconst a = 1;\n");
  });

  test("an echo after a closed block is still removed", () => {
    expect(bothWays("a\n" + fence + "\ncode\n" + fence + "\n[Tool Result]\nsecret")).toBe("a\n" + fence + "\ncode\n" + fence + "\n");
  });

  test("a closing fence that ends the stream without a newline releases the held code", () => {
    const text = "Intro\n" + fence + "text\n[Tool Result]\nvalid code\n" + fence;
    expect(bothWays(text)).toBe(text);
  });

  test("a closed block settles an overflow even when the closer is what overflows the hold", () => {
    for (const filler of [65_519, 65_520, 65_521, 70_000]) {
      const text = fence + "\n[Tool Result]\n" + "x".repeat(filler) + "\n" + fence + "\n";
      const filter = new ToolEnvelopeEchoFilter();
      expect(filter.feed(text) + filter.finish()).toBe(text);
      expect(filter.unverifiedMarker).toBe(false);
    }
  });

  test("the hold inside a block is bounded and releases a long block as code", () => {
    const text = fence + "\n[Tool Result]\n" + "x".repeat(70_000) + "\n";
    const filter = new ToolEnvelopeEchoFilter();
    expect(filter.feed(text)).toBe(text);
    expect(filter.finish()).toBe("");
    expect(filter.matched).toBe(false);
    expect(filter.unverifiedMarker).toBe(true);
  });
});

describe("xAI echo filter arming", () => {
  // A first turn has never seen a replayed envelope, so its text is delivered untouched.
  test("arms only for a replayed tool output or a stored-conversation continuation", () => {
    expect(responsesRequestMayReplayToolOutput({ input: "hi" })).toBe(false);
    expect(responsesRequestMayReplayToolOutput({ input: [{ type: "message", role: "user", content: "hi" }] })).toBe(false);
    expect(responsesRequestMayReplayToolOutput({
      input: [{ type: "function_call", call_id: "c1", name: "exec", arguments: "{}" }, { type: "function_call_output", call_id: "c1", output: "ok" }],
    })).toBe(true);
    expect(responsesRequestMayReplayToolOutput({ input: [{ type: "custom_tool_call_output", call_id: "c1", output: "ok" }] })).toBe(true);
    // A dangling call gets a synthetic output from the paired tool-result repair before it is sent.
    expect(responsesRequestMayReplayToolOutput({ input: [{ type: "function_call", call_id: "c1", name: "exec", arguments: "{}" }] })).toBe(true);
    expect(responsesRequestMayReplayToolOutput({ previous_response_id: "resp_1", input: "next" })).toBe(true);
    expect(responsesRequestMayReplayToolOutput(undefined)).toBe(false);
  });

  test("native passthrough delivery gates the filter on the request, not the host alone", async () => {
    const source = await Bun.file(repoPath("src/server/responses/passthrough-delivery.ts")).text();
    expect(source).toMatch(/isXaiResponsesDestination\(route\.provider\)\n\s+&& responsesRequestMayReplayToolOutput\(parsed\._rawBody\)/);
    expect(source).toContain("collapseCumulativeDeltas: isXaiGrokCliResponsesDestination(route.provider)");
  });

  test("native passthrough delivery collapses cumulative deltas on cli-chat-proxy.grok.com but preserves repeated incremental tokens on api.x.ai", async () => {
    const sse = [
      frame("response.output_text.delta", { output_index: 0, content_index: 0, delta: "ha" }),
      frame("response.output_text.delta", { output_index: 0, content_index: 0, delta: "ha" }),
      frame("response.output_text.done", { output_index: 0, content_index: 0, text: "haha" }),
      frame("response.completed", { response: snapshot("haha") }),
      "data: [DONE]\n\n",
    ].join("");
    const runFor = async (baseUrl: string) => {
      const request = new Request("http://127.0.0.1/v1/responses", { method: "POST" });
      const budget = createTestTranslatorBudget();
      type Args = Parameters<typeof deliverPassthroughResponse>;
      try {
        const bytes = new TextEncoder().encode(sse);
        const upstreamBody = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(bytes); controller.close(); } });
        const upstreamResponse = new Response(upstreamBody, { status: 200, headers: { "content-type": "text/event-stream" } });
        const result = await deliverPassthroughResponse(
          { req: request, config: { providers: {} }, logCtx: { model: "", provider: "" }, options: {} } as Args[0],
          { authCtx: { kind: "none" } } as Args[1],
          { parsed: { stream: true, modelId: "grok-4.6", _rawBody: { previous_response_id: "fixture_previous" } },
            clientRequestedStream: true, translatorBudget: budget, route: {
              provider: { adapter: "openai-responses", baseUrl },
              providerName: "xai", modelId: "grok-4.6", staticPolicy: { model: {} },
            } } as Args[2],
          { requestBindings: new Map() } as Args[3], {},
          { plaintextV2AgentMessageToolNames: new Set(), plaintextV2AgentMessageAliasedToolNames: new Set(),
            routedMuseToolNameAliases: new Map(), routedNamespaceToolAliases: new Map(),
            commitReasoningReplayServingRoute() {}, recordTerminalOutcomes: false,
          } as Args[5],
          { upstreamResponse, upstream: new AbortController(), request, connectMs: 0,
            imageGenCallAliases: new Map(), selfNamedNamespaceScrubAuthorization: new Set(), authorizedBareNamespaceToolAliases: new Map(),
            routedCustomToolNames: new Set(), routedCustomToolRepairNames: new Set(), declaredWireToolNames: new Set(),
            routedToolSearchNames: new Set(), functionRepairSchemas: new Map(), declaredNamelessClientCallTypes: new Set(),
            providerExecutedCallTypes: new Set(), declaredBareWireToolNames: new Set(), recoverableBareCustomWireToolNames: new Set(),
            undeclaredToolGuardActive: false, rememberPassthroughResponse: false, rememberPassthroughResponseChecked() {},
            noteInspectedPayload() {}, normalizeFunctionCompletionJson: (value: string) => value, outboundRequestBody: "{}",
          } as Args[6],
        );
        const text = await result.text();
        expect(budget.snapshot().currentBytes).toBe(0);
        return text.split(/\n\n/).filter(block => block.includes("data: {"))
          .map(block => JSON.parse(block.split("\ndata: ")[1]!) as Record<string, unknown>);
      } finally { budget.dispose(); }
    };

    const cliEvents = await runFor("https://cli-chat-proxy.grok.com/v1");
    expect(cliEvents.filter(event => event.type === "response.output_text.delta").map(event => event.delta)).toEqual(["ha"]);
    expect(cliEvents.find(event => event.type === "response.output_text.done")?.text).toBe("ha");

    const publicEvents = await runFor("https://api.x.ai/v1");
    expect(publicEvents.filter(event => event.type === "response.output_text.delta").map(event => event.delta)).toEqual(["ha", "ha"]);
    expect(publicEvents.find(event => event.type === "response.output_text.done")?.text).toBe("haha");
  });

  test("native passthrough delivery collapses cumulative deltas on cli-chat-proxy.grok.com on first turns without stripping legitimate markers", async () => {
    const text = "[Tool Result]\nKeep this legitimate documentation example.";
    const sse = [
      frame("response.output_text.delta", { output_index: 0, content_index: 0, delta: text.slice(0, 14) }),
      frame("response.output_text.delta", { output_index: 0, content_index: 0, delta: text }),
      frame("response.output_text.delta", { output_index: 0, content_index: 0, delta: text }),
      frame("response.output_text.done", { output_index: 0, content_index: 0, text: text.repeat(2) }),
      frame("response.output_item.done", {
        output_index: 0,
        item: { type: "message", role: "assistant", content: [{ type: "output_text", text: text.repeat(2) }] },
      }),
      frame("response.completed", { response: snapshot(text.repeat(2)) }),
      "data: [DONE]\n\n",
    ].join("");
    const runFirstTurn = async (baseUrl: string) => {
      const request = new Request("http://127.0.0.1/v1/responses", { method: "POST" });
      const budget = createTestTranslatorBudget();
      const remembered: unknown[] = [];
      type Args = Parameters<typeof deliverPassthroughResponse>;
      try {
        const bytes = new TextEncoder().encode(sse);
        const upstreamBody = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(bytes); controller.close(); } });
        const upstreamResponse = new Response(upstreamBody, { status: 200, headers: { "content-type": "text/event-stream" } });
        const result = await deliverPassthroughResponse(
          { req: request, config: { providers: {} }, logCtx: { model: "", provider: "" }, options: {} } as Args[0],
          { authCtx: { kind: "none" } } as Args[1],
          { parsed: { stream: true, modelId: "grok-4.6", _rawBody: { input: "Show an example of a tool result marker." } },
            clientRequestedStream: true, translatorBudget: budget, route: {
              provider: { adapter: "openai-responses", baseUrl },
              providerName: "xai", modelId: "grok-4.6", staticPolicy: { model: {} },
            } } as Args[2],
          { requestBindings: new Map() } as Args[3], {},
          { plaintextV2AgentMessageToolNames: new Set(), plaintextV2AgentMessageAliasedToolNames: new Set(),
            routedMuseToolNameAliases: new Map(), routedNamespaceToolAliases: new Map(),
            commitReasoningReplayServingRoute() {}, recordTerminalOutcomes: false,
          } as Args[5],
          { upstreamResponse, upstream: new AbortController(), request, connectMs: 0,
            imageGenCallAliases: new Map(), selfNamedNamespaceScrubAuthorization: new Set(), authorizedBareNamespaceToolAliases: new Map(),
            routedCustomToolNames: new Set(), routedCustomToolRepairNames: new Set(), declaredWireToolNames: new Set(),
            routedToolSearchNames: new Set(), functionRepairSchemas: new Map(), declaredNamelessClientCallTypes: new Set(),
            providerExecutedCallTypes: new Set(), declaredBareWireToolNames: new Set(), recoverableBareCustomWireToolNames: new Set(),
            undeclaredToolGuardActive: false, rememberPassthroughResponse: true,
            rememberPassthroughResponseChecked(value: unknown) { remembered.push(value); },
            noteInspectedPayload() {}, normalizeFunctionCompletionJson: (value: string) => value, outboundRequestBody: "{}",
          } as Args[6],
        );
        const body = await result.text();
        expect(budget.snapshot().currentBytes).toBe(0);
        const events = body.split(/\n\n/).filter(block => block.includes("data: {"))
          .map(block => JSON.parse(block.split("\ndata: ")[1]!) as Record<string, unknown>);
        return { events, remembered };
      } finally { budget.dispose(); }
    };

    const cli = await runFirstTurn("https://cli-chat-proxy.grok.com/v1");
    expect(cli.events.filter(event => event.type === "response.output_text.delta").map(event => event.delta).join(""))
      .toBe(text);
    expect(cli.events.find(event => event.type === "response.output_text.done")?.text).toBe(text);
    const cliItem = cli.events.find(event => event.type === "response.output_item.done")?.item as { content: { text: string }[] };
    expect(cliItem.content[0]?.text).toBe(text);
    expect(cli.events.find(event => event.type === "response.completed")?.response).toMatchObject(snapshot(text));
    expect(cli.remembered).toHaveLength(1);
    expect(cli.remembered[0]).toMatchObject(snapshot(text));

    // On public api.x.ai first turns, neither echo stripping nor cumulative collapsing runs.
    const pub = await runFirstTurn("https://api.x.ai/v1");
    expect(pub.events.filter(event => event.type === "response.output_text.delta").map(event => event.delta))
      .toEqual([text.slice(0, 14), text, text]);
    expect(pub.events.find(event => event.type === "response.output_text.done")?.text).toBe(text.repeat(2));
  });

  test("non-streaming JSON first turn on cli-chat-proxy.grok.com keeps legitimate tool-result markers intact", async () => {
    const text = "[Tool Result]\nLegitimate JSON first-turn output.";
    const request = new Request("http://127.0.0.1/v1/responses", { method: "POST" });
    const budget = createTestTranslatorBudget();
    const remembered: unknown[] = [];
    type Args = Parameters<typeof deliverPassthroughResponse>;
    try {
      const result = await deliverPassthroughResponse(
        { req: request, config: { providers: {} }, logCtx: { model: "", provider: "" }, options: {} } as Args[0],
        { authCtx: { kind: "none" } } as Args[1],
        { parsed: { stream: false, modelId: "grok-4.6", _rawBody: { input: "Show an example." } },
          clientRequestedStream: false, translatorBudget: budget, route: {
            provider: { adapter: "openai-responses", baseUrl: "https://cli-chat-proxy.grok.com/v1" },
            providerName: "xai", modelId: "grok-4.6", staticPolicy: { model: {} },
          } } as Args[2],
        { requestBindings: new Map() } as Args[3], {},
        { plaintextV2AgentMessageToolNames: new Set(), plaintextV2AgentMessageAliasedToolNames: new Set(),
          routedMuseToolNameAliases: new Map(), routedNamespaceToolAliases: new Map(),
          commitReasoningReplayServingRoute() {}, recordTerminalOutcomes: false,
        } as Args[5],
        { upstreamResponse: Response.json(snapshot(text)), upstream: new AbortController(), request, connectMs: 0,
          imageGenCallAliases: new Map(), selfNamedNamespaceScrubAuthorization: new Set(), authorizedBareNamespaceToolAliases: new Map(),
          routedCustomToolNames: new Set(), routedCustomToolRepairNames: new Set(), declaredWireToolNames: new Set(),
          routedToolSearchNames: new Set(), functionRepairSchemas: new Map(), declaredNamelessClientCallTypes: new Set(),
          providerExecutedCallTypes: new Set(), declaredBareWireToolNames: new Set(), recoverableBareCustomWireToolNames: new Set(),
          undeclaredToolGuardActive: true, rememberPassthroughResponse: true,
          rememberPassthroughResponseChecked(value: unknown) { remembered.push(value); },
          noteInspectedPayload() {}, normalizeFunctionCompletionJson: (value: string) => value, outboundRequestBody: "{}",
        } as Args[6],
      );
      expect(result.status).toBe(200);
      expect(await result.json()).toEqual(snapshot(text));
      expect(remembered).toEqual([snapshot(text)]);
    } finally { budget.dispose(); }
  });

  test("collapse-only mode with empty delta preserves output_text.done text when no non-empty delta arrives", async () => {
    const text = "[Tool Result]\nDirect done payload.";
    const events = await relay([
      frame("response.output_text.delta", { output_index: 0, content_index: 0, delta: "" }),
      frame("response.output_text.done", { output_index: 0, content_index: 0, text }),
      frame("response.completed", { response: snapshot(text) }),
    ].join(""), undefined, { stripEnvelopeEcho: false, collapseCumulativeDeltas: true });
    expect(events.filter(event => event.type === "response.output_text.delta")).toEqual([]);
    expect(events.find(event => event.type === "response.output_text.done")?.text).toBe(text);
    expect(events.find(event => event.type === "response.completed")?.response).toEqual(snapshot(text));
  });

  test("response.incomplete aligns collapsed output_text, releases retained budget, and skips completion callback", async () => {
    const budget = createTestTranslatorBudget({ maxTurnBytes: 4096 });
    const completed: Record<string, unknown>[] = [];
    try {
      const rewrite = createGrokUpstreamEnvelopeEchoBlockRewrite(response => completed.push(response), {
        stripEnvelopeEcho: false,
        collapseCumulativeDeltas: true,
        translatorBudget: budget,
      });
      const text = "Partial answer before max_output_tokens";
      expect(rewrite(frame("response.output_text.delta", { output_index: 0, content_index: 0, delta: text.slice(0, 14) }).trimEnd())).toHaveLength(1);
      expect(rewrite(frame("response.output_text.delta", { output_index: 0, content_index: 0, delta: text }).trimEnd())).toHaveLength(1);
      expect(rewrite(frame("response.output_text.delta", { output_index: 0, content_index: 0, delta: text }).trimEnd())).toEqual([]);
      expect(budget.snapshot().currentBytes).toBeGreaterThan(0);
      const incompleteBlocks = rewrite(frame("response.incomplete", {
        response: {
          id: "resp_inc", status: "incomplete", model: "grok-4.6",
          incomplete_details: { reason: "max_output_tokens" },
          output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: text.repeat(2) }] }],
        },
      }).trimEnd());
      expect(budget.snapshot().currentBytes).toBe(0);
      expect(completed).toEqual([]);
      const incomplete = JSON.parse(incompleteBlocks[0]!.split("\ndata: ")[1]!) as {
        type: string; response: { output: { content: { text: string }[] }[] };
      };
      expect(incomplete.type).toBe("response.incomplete");
      expect(incomplete.response.output[0]?.content[0]?.text).toBe(text);
      rewrite.dispose?.();
    } finally {
      budget.dispose();
    }
  });

  test("adversarial distinct text-part flood fails closed with TranslatorBudgetExceededError", () => {
    const budget = createTestTranslatorBudget();
    try {
      const rewrite = createGrokUpstreamEnvelopeEchoBlockRewrite(undefined, {
        stripEnvelopeEcho: false,
        collapseCumulativeDeltas: true,
        translatorBudget: budget,
      });
      for (let i = 0; i < 256; i++) {
        rewrite(frame("response.output_text.delta", { output_index: i, content_index: 0, delta: "x" }).trimEnd());
      }
      expect(() => rewrite(frame("response.output_text.delta", { output_index: 256, content_index: 0, delta: "x" }).trimEnd()))
        .toThrow(TranslatorBudgetExceededError);
      rewrite.dispose?.();
      expect(budget.snapshot().currentBytes).toBe(0);
    } finally {
      budget.dispose();
    }
  });

  test("combo required-tool stream guard converts unfulfilled cli-chat-proxy first turn to response.failed without corrupting event framing", async () => {
    const runComboFirstTurn = async (includeToolCall: boolean) => {
      const text = "Checking ping.";
      const output = includeToolCall
        ? [
          { type: "message", role: "assistant", content: [{ type: "output_text", text: text.repeat(2) }] },
          { type: "function_call", id: "fc_1", call_id: "call_1", name: "ping", arguments: "{}", status: "completed" },
        ]
        : [{ type: "message", role: "assistant", content: [{ type: "output_text", text: text.repeat(2) }] }];
      const sse = [
        frame("response.output_text.delta", { output_index: 0, content_index: 0, delta: text.slice(0, 8) }),
        frame("response.output_text.delta", { output_index: 0, content_index: 0, delta: text }),
        frame("response.output_text.delta", { output_index: 0, content_index: 0, delta: text }),
        ...(includeToolCall ? [frame("response.output_item.done", { output_index: 1, item: output[1] })] : []),
        frame("response.completed", { response: { id: "resp_combo", status: "completed", model: "grok-4.6", output } }),
        "data: [DONE]\n\n",
      ].join("");
      const rawBody = {
        input: "Call ping.",
        tool_choice: "required",
        tools: [{ type: "function", name: "ping", parameters: { type: "object", properties: {} } }],
      };
      const outboundRequestBody = JSON.stringify(rawBody);
      const request = new Request("http://127.0.0.1/v1/responses", { method: "POST" });
      const adapterRequest = { url: "https://cli-chat-proxy.grok.com/v1/responses", method: "POST", headers: {}, body: outboundRequestBody };
      const budget = createTestTranslatorBudget();
      const remembered: unknown[] = [];
      type Args = Parameters<typeof deliverPassthroughResponse>;
      try {
        const bytes = new TextEncoder().encode(sse);
        const upstreamBody = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(bytes); controller.close(); } });
        const upstreamResponse = new Response(upstreamBody, { status: 200, headers: { "content-type": "text/event-stream" } });
        const result = await deliverPassthroughResponse(
          { req: request, config: { providers: {} }, logCtx: { model: "", provider: "" }, options: { comboAttempt: true } } as Args[0],
          { authCtx: { kind: "none" } } as Args[1],
          { parsed: { stream: true, modelId: "grok-4.6", _rawBody: rawBody },
          clientRequestedStream: true, translatorBudget: budget, route: {
            provider: { adapter: "openai-responses", baseUrl: "https://cli-chat-proxy.grok.com/v1" },
            providerName: "xai", modelId: "grok-4.6", staticPolicy: { model: {} },
          } } as Args[2],
          { requestBindings: new Map() } as Args[3], {},
          { plaintextV2AgentMessageToolNames: new Set(), plaintextV2AgentMessageAliasedToolNames: new Set(),
            routedMuseToolNameAliases: new Map(), routedNamespaceToolAliases: new Map(),
            commitReasoningReplayServingRoute() {}, recordTerminalOutcomes: false,
          } as Args[5],
          { upstreamResponse, upstream: new AbortController(), request: adapterRequest, connectMs: 0,
            imageGenCallAliases: new Map(), selfNamedNamespaceScrubAuthorization: new Set(), authorizedBareNamespaceToolAliases: new Map(),
            routedCustomToolNames: new Set(), routedCustomToolRepairNames: new Set(), declaredWireToolNames: new Set(["ping"]),
            routedToolSearchNames: new Set(), functionRepairSchemas: new Map(), declaredNamelessClientCallTypes: new Set(),
            providerExecutedCallTypes: new Set(), declaredBareWireToolNames: new Set(), recoverableBareCustomWireToolNames: new Set(),
            undeclaredToolGuardActive: false, rememberPassthroughResponse: true,
            rememberPassthroughResponseChecked(value: unknown) { remembered.push(value); },
            noteInspectedPayload() {}, normalizeFunctionCompletionJson: (value: string) => value, outboundRequestBody,
          } as Args[6],
        );
        const raw = await result.text();
        expect(budget.snapshot().currentBytes).toBe(0);
        return { raw, remembered };
      } finally { budget.dispose(); }
    };

    const failed = await runComboFirstTurn(false);
    expect(failed.remembered).toEqual([]);
    expect(failed.raw).toContain("event: response.failed\n");
    expect(failed.raw).not.toContain("event: response.completed\n");
    const failedEvent = failed.raw.split(/\n\n/).filter(block => block.includes("data: {"))
      .map(block => JSON.parse(block.split("\ndata: ")[1]!) as Record<string, any>)
      .find(event => event.type === "response.failed");
    expect(failedEvent).toMatchObject({
      type: "response.failed",
      response: { status: "failed", error: { code: "required_tool_contract_unsatisfied", retryable: false } },
    });

    const fulfilled = await runComboFirstTurn(true);
    expect(fulfilled.remembered).toHaveLength(1);
    expect(fulfilled.raw).toContain("event: response.completed\n");
    expect(fulfilled.raw).not.toContain("event: response.failed\n");
    const completedEvent = fulfilled.raw.split(/\n\n/).filter(block => block.includes("data: {"))
      .map(block => JSON.parse(block.split("\ndata: ")[1]!) as Record<string, any>)
      .find(event => event.type === "response.completed");
    expect(completedEvent?.response?.output?.[0]?.content?.[0]?.text).toBe("Checking ping.");
  });

  test("cumulative snapshot collapsing is scoped strictly to the Grok CLI OAuth proxy host", () => {
    expect(isXaiGrokCliResponsesDestination({ baseUrl: "https://cli-chat-proxy.grok.com/v1" })).toBe(true);
    expect(isXaiGrokCliResponsesDestination({ baseUrl: "https://cli-chat-proxy.grok.com:443/v1" })).toBe(true);
    expect(isXaiGrokCliResponsesDestination({ baseUrl: "https://api.x.ai/v1" })).toBe(false);
    expect(isXaiGrokCliResponsesDestination({ baseUrl: "https://us.api.x.ai/v1" })).toBe(false);
    expect(isXaiGrokCliResponsesDestination({ baseUrl: "http://cli-chat-proxy.grok.com/v1" })).toBe(false);
    expect(isXaiGrokCliResponsesDestination({ baseUrl: "https://cli-chat-proxy.grok.com:8443/v1" })).toBe(false);
    expect(isXaiGrokCliResponsesDestination({ baseUrl: "https://cli-chat-proxy.grok.com.evil.test/v1" })).toBe(false);
    expect(isXaiGrokCliResponsesDestination({ baseUrl: "not-a-url" })).toBe(false);
  });
});
