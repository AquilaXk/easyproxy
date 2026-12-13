import { describe, expect, spyOn, test } from "bun:test";
import { createAnthropicAdapter } from "../../src/adapters/anthropic";
import { createGoogleAdapter } from "../../src/adapters/google";
import { createOpenAIChatAdapter } from "../../src/adapters/openai-chat";
import { createResponsesPassthroughAdapter } from "../../src/adapters/openai-responses/passthrough";
import { fetchExec } from "../../src/adapters/cursor/native-exec-network";
import { create, fromBinary } from "@bufbuild/protobuf";
import { AgentClientMessageSchema, ExecServerMessageSchema, FetchArgsSchema } from "../../src/adapters/cursor/gen/agent_pb";
import { readBoundedResponseJson } from "../../src/lib/bounded-body";
import {
  createTranslatorBudget,
  TRANSLATOR_MAX_SSE_EVENT_BYTES,
  TRANSLATOR_MAX_TURN_BYTES,
} from "../../src/lib/translator-budget";
import { createAdapterTierMetadata } from "../../src/providers/fastwire";
import {
  streamNativeFromChat,
  type NativeStreamTranslator,
} from "../../src/server/native-chat-bridge";
import type { NativeFinalLog, NativeFinalOutcome } from "../../src/server/native-final-log";
import type { EpxProviderConfig } from "../../src/types";
import { createTestTranslatorBudget } from "../helpers/responses/translator-budget";

const anthropicProvider = {
  adapter: "anthropic",
  baseUrl: "https://example.test/v1",
  apiKey: "k",
  authMode: "key",
} as EpxProviderConfig;

const openAIChatProvider = {
  adapter: "openai-chat",
  baseUrl: "https://example.test/v1",
  apiKey: "k",
  authMode: "key",
} as EpxProviderConfig;

function createTrackingTierMetadata() {
  const tier = createAdapterTierMetadata(
    {
      capability: true,
      eligibility: "eligible",
      demandDecision: "force-fast",
      callerTier: "priority",
      fastWire: {
        kind: "service-tier",
        canonicalToWire: { priority: "priority" },
        foreignCallerTiers: "verbatim",
      },
    },
    { kind: "set", value: "priority" },
    "service-tier",
    "priority",
  )!;
  const markSpy = spyOn(tier, "markResponseUnparseable");
  return { tier, markSpy };
}

function createIncrementalByteStream(
  totalChunks: number,
  chunkBytes: number,
  fillByte = 0x20,
): {
  stream: ReadableStream<Uint8Array>;
  chunksEmitted: () => number;
  cancelled: () => boolean;
} {
  const reusableChunk = new Uint8Array(chunkBytes).fill(fillByte);
  let emitted = 0;
  let wasCancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (emitted >= totalChunks) {
        controller.close();
        return;
      }
      emitted += 1;
      controller.enqueue(reusableChunk);
    },
    cancel() {
      wasCancelled = true;
    },
  });
  return {
    stream,
    chunksEmitted: () => emitted,
    cancelled: () => wasCancelled,
  };
}

describe("createAnthropicAdapter.parseResponse bounds", () => {
  const adapter = createAnthropicAdapter(anthropicProvider);

  test("rejects Content-Length > 32 MiB before reading body and marks tier unparseable", async () => {
    const source = createIncrementalByteStream(40, 1024 * 1024);
    const response = new Response(source.stream, {
      status: 200,
      headers: {
        "content-type": "application/json",
        "content-length": String(TRANSLATOR_MAX_TURN_BYTES + 1),
      },
    });
    const { tier, markSpy } = createTrackingTierMetadata();
    const events = await adapter.parseResponse!(response, createTestTranslatorBudget(), tier);
    await Promise.resolve();

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "error", status: 502, errorType: "upstream_error" });
    expect((events[0] as Extract<typeof events[number], { type: "error" }>).message).toContain(
      String(TRANSLATOR_MAX_TURN_BYTES),
    );
    expect(source.chunksEmitted()).toBe(0);
    expect(source.cancelled()).toBe(true);
    expect(markSpy).toHaveBeenCalledTimes(1);
    expect(tier.outcome.fastOutcome).toBe("unknown");
    expect(tier.outcome.confirmation).toBe("unknown");
  });

  test("rejects unframed chunked stream exceeding 32 MiB and marks tier unparseable", async () => {
    const source = createIncrementalByteStream(40, 1024 * 1024);
    const response = new Response(source.stream, {
      status: 200,
      headers: { "content-type": "application/json" },
    });
    expect(response.headers.get("content-length")).toBeNull();

    const { tier, markSpy } = createTrackingTierMetadata();
    const events = await adapter.parseResponse!(response, createTestTranslatorBudget(), tier);
    await Promise.resolve();

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "error", status: 502, errorType: "upstream_error" });
    expect((events[0] as Extract<typeof events[number], { type: "error" }>).message).toContain(
      String(TRANSLATOR_MAX_TURN_BYTES),
    );
    // 32 chunks fit within 32 MiB; chunk 33 triggers the byte cap (with at most 1 stream read-ahead chunk).
    expect(source.chunksEmitted()).toBeGreaterThanOrEqual(33);
    expect(source.chunksEmitted()).toBeLessThanOrEqual(34);
    expect(source.cancelled()).toBe(true);
    expect(markSpy).toHaveBeenCalledTimes(1);
    expect(tier.outcome.fastOutcome).toBe("unknown");
    expect(tier.outcome.confirmation).toBe("unknown");
  });

  test("rejects > 256-depth JSON and marks tier unparseable", async () => {
    const deepJson = `${'{"a":'.repeat(257)}{}${"}".repeat(257)}`;
    const response = new Response(deepJson, {
      status: 200,
      headers: { "content-type": "application/json" },
    });
    const { tier, markSpy } = createTrackingTierMetadata();
    const events = await adapter.parseResponse!(response, createTestTranslatorBudget(), tier);

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "error", status: 502, errorType: "upstream_error" });
    expect((events[0] as Extract<typeof events[number], { type: "error" }>).message).toContain("256");
    expect(markSpy).toHaveBeenCalledTimes(1);
    expect(tier.outcome.fastOutcome).toBe("unknown");
    expect(tier.outcome.confirmation).toBe("unknown");
  });

  test("rejects invalid JSON and marks tier unparseable", async () => {
    const response = new Response("{not valid json", {
      status: 200,
      headers: { "content-type": "application/json" },
    });
    const { tier, markSpy } = createTrackingTierMetadata();
    const events = await adapter.parseResponse!(response, createTestTranslatorBudget(), tier);

    expect(events).toEqual([{
      type: "error",
      message: "anthropic response was not valid JSON",
      status: 502,
      errorType: "upstream_error",
    }]);
    expect(markSpy).toHaveBeenCalledTimes(1);
    expect(tier.outcome.fastOutcome).toBe("unknown");
    expect(tier.outcome.confirmation).toBe("unknown");
  });
});

describe("createOpenAIChatAdapter.parseResponse bounds", () => {
  const adapter = createOpenAIChatAdapter(openAIChatProvider);

  test("rejects Content-Length > 32 MiB before reading body and marks tier unparseable", async () => {
    const source = createIncrementalByteStream(40, 1024 * 1024);
    const response = new Response(source.stream, {
      status: 200,
      headers: {
        "content-type": "application/json",
        "content-length": String(TRANSLATOR_MAX_TURN_BYTES + 1),
      },
    });
    const { tier, markSpy } = createTrackingTierMetadata();
    const events = await adapter.parseResponse!(response, createTestTranslatorBudget(), tier);
    await Promise.resolve();

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "error", status: 502, errorType: "upstream_error" });
    expect((events[0] as Extract<typeof events[number], { type: "error" }>).message).toContain(
      String(TRANSLATOR_MAX_TURN_BYTES),
    );
    expect(source.chunksEmitted()).toBe(0);
    expect(source.cancelled()).toBe(true);
    expect(markSpy).toHaveBeenCalledTimes(1);
    expect(tier.outcome.fastOutcome).toBe("unknown");
    expect(tier.outcome.confirmation).toBe("unknown");
  });

  test("rejects unframed chunked stream exceeding 32 MiB and marks tier unparseable", async () => {
    const source = createIncrementalByteStream(40, 1024 * 1024);
    const response = new Response(source.stream, {
      status: 200,
      headers: { "content-type": "application/json" },
    });
    expect(response.headers.get("content-length")).toBeNull();

    const { tier, markSpy } = createTrackingTierMetadata();
    const events = await adapter.parseResponse!(response, createTestTranslatorBudget(), tier);
    await Promise.resolve();

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "error", status: 502, errorType: "upstream_error" });
    expect((events[0] as Extract<typeof events[number], { type: "error" }>).message).toContain(
      String(TRANSLATOR_MAX_TURN_BYTES),
    );
    expect(source.chunksEmitted()).toBeGreaterThanOrEqual(33);
    expect(source.chunksEmitted()).toBeLessThanOrEqual(34);
    expect(source.cancelled()).toBe(true);
    expect(markSpy).toHaveBeenCalledTimes(1);
    expect(tier.outcome.fastOutcome).toBe("unknown");
    expect(tier.outcome.confirmation).toBe("unknown");
  });

  test("rejects > 256-depth JSON and marks tier unparseable", async () => {
    const deepJson = `${'{"a":'.repeat(257)}{}${"}".repeat(257)}`;
    const response = new Response(deepJson, {
      status: 200,
      headers: { "content-type": "application/json" },
    });
    const { tier, markSpy } = createTrackingTierMetadata();
    const events = await adapter.parseResponse!(response, createTestTranslatorBudget(), tier);

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "error", status: 502, errorType: "upstream_error" });
    expect((events[0] as Extract<typeof events[number], { type: "error" }>).message).toContain("256");
    expect(markSpy).toHaveBeenCalledTimes(1);
    expect(tier.outcome.fastOutcome).toBe("unknown");
    expect(tier.outcome.confirmation).toBe("unknown");
  });

  test("rejects invalid JSON and marks tier unparseable", async () => {
    const response = new Response("{not valid json", {
      status: 200,
      headers: { "content-type": "application/json" },
    });
    const { tier, markSpy } = createTrackingTierMetadata();
    const events = await adapter.parseResponse!(response, createTestTranslatorBudget(), tier);

    expect(events).toEqual([{
      type: "error",
      message: "upstream response was not valid JSON",
      status: 502,
      errorType: "upstream_error",
    }]);
    expect(markSpy).toHaveBeenCalledTimes(1);
    expect(tier.outcome.fastOutcome).toBe("unknown");
    expect(tier.outcome.confirmation).toBe("unknown");
  });

  test("rejects non-record JSON (null) and marks tier unparseable", async () => {
    const response = new Response("null", {
      status: 200,
      headers: { "content-type": "application/json" },
    });
    const { tier, markSpy } = createTrackingTierMetadata();
    const events = await adapter.parseResponse!(response, createTestTranslatorBudget(), tier);

    expect(events).toEqual([{
      type: "error",
      message: "upstream response was not a JSON object",
      status: 502,
      errorType: "upstream_error",
    }]);
    expect(markSpy).toHaveBeenCalledTimes(1);
    expect(tier.outcome.fastOutcome).toBe("unknown");
    expect(tier.outcome.confirmation).toBe("unknown");
  });
});

describe("streamNativeFromChat SSE frame byte bounds", () => {
  test("aborts cleanly and emits translator failure frames when upstream emits > 32 MiB without newline", async () => {
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const source = createIncrementalByteStream(40, 1024 * 1024, 0x61); // 'a' without '\n'

    const commits: NativeFinalOutcome[] = [];
    const finalLog: NativeFinalLog = {
      innerSettled: () => true,
      waitForInner: async () => true,
      commit(outcome) {
        commits.push(outcome);
        return true;
      },
    };

    const failureMessages: string[] = [];
    let chunkCalls = 0;
    let terminalCalls = 0;
    let disposeCalls = 0;
    const translator: NativeStreamTranslator = {
      contentType: "application/x-ndjson",
      chunk() {
        chunkCalls += 1;
        return [];
      },
      terminal() {
        terminalCalls += 1;
        return { ok: true, frames: () => [] };
      },
      failure(message) {
        failureMessages.push(message);
        return [encoder.encode(`${JSON.stringify({ error: message })}\n`)];
      },
      dispose() {
        disposeCalls += 1;
      },
    };

    const controller = new AbortController();
    const response = streamNativeFromChat(translator, source.stream, finalLog, controller.signal);
    const bodyText = await Promise.race([
      response.text(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("streamNativeFromChat did not terminate")), 5_000),
      ),
    ]);

    expect(response.status).toBe(200);
    expect(TRANSLATOR_MAX_SSE_EVENT_BYTES).toBe(32 * 1024 * 1024);
    // 32 * 1 MiB fits; chunk 33 pushes pending over 32 MiB and aborts without waiting for chunk 35..40.
    expect(source.chunksEmitted()).toBeGreaterThanOrEqual(33);
    expect(source.chunksEmitted()).toBeLessThanOrEqual(34);
    expect(source.cancelled()).toBe(true);
    expect(chunkCalls).toBe(0);
    expect(terminalCalls).toBe(0);
    expect(disposeCalls).toBe(1);
    expect(failureMessages).toEqual(["upstream stream failed"]);
    expect(decoder.decode(encoder.encode(bodyText))).toBe(
      `${JSON.stringify({ error: "upstream stream failed" })}\n`,
    );
    expect(commits).toEqual([{ status: 502, terminalStatus: "failed", closeReason: "terminal" }]);
  });
});

describe("Wave 1 fail-closed bounded parsing and retained budget hygiene", () => {
  test("readBoundedResponseJson rejects oversized Content-Length, oversized stream, and deep nesting", async () => {
    const oversizedHeader = new Response("{}", { headers: { "content-length": String(512 * 1024) } });
    await expect(readBoundedResponseJson(oversizedHeader, { maxBytes: 1024 })).rejects.toThrow("exceeded 1024 bytes");

    const oversizedStream = new Response(JSON.stringify({ x: "a".repeat(2048) }));
    await expect(readBoundedResponseJson(oversizedStream, { maxBytes: 1024 })).rejects.toThrow("exceeded 1024 bytes");

    const deepJson = `${"[".repeat(300)}1${"]".repeat(300)}`;
    await expect(readBoundedResponseJson(new Response(deepJson))).rejects.toThrow("nesting depth");

    expect(await readBoundedResponseJson<{ ok: boolean }>(Response.json({ ok: true }))).toEqual({ ok: true });
  });

  test("openai-responses passthrough parseResponse rejects deep JSON and releases retained budget on error/incomplete", async () => {
    const adapter = createResponsesPassthroughAdapter({
      adapter: "openai-responses",
      baseUrl: "https://example.test/v1",
      apiKey: "k",
      authMode: "key",
    } as EpxProviderConfig);

    const deepBudget = createTranslatorBudget();
    try {
      const deepJson = `${"[".repeat(300)}1${"]".repeat(300)}`;
      const deepEvents = await adapter.parseResponse!(new Response(deepJson), deepBudget);
      expect(deepEvents).toEqual([{ type: "error", message: expect.stringContaining("nesting depth") }]);
      expect(deepBudget.snapshot().currentBytes).toBe(0);
    } finally { deepBudget.dispose(); }

    for (const body of [
      { status: "failed", error: { message: "boom" } },
      { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } },
      { output: [] },
    ]) {
      const budget = createTranslatorBudget();
      try {
        await adapter.parseResponse!(Response.json(body), budget);
        expect(budget.snapshot().currentBytes).toBe(0);
      } finally { budget.dispose(); }
    }

    const okBudget = createTranslatorBudget();
    try {
      const okWire = JSON.stringify({
        id: "resp_ok",
        status: "completed",
        metadata: { padding: "x".repeat(40_000) },
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "short summary" }] }],
      });
      const events = await adapter.parseResponse!(new Response(okWire), okBudget);
      expect(events[0]).toEqual({ type: "text_delta", text: "short summary" });
      // Normal buffered compaction preserves the wire byte charge until the turn disposes the budget.
      expect(okBudget.snapshot().currentBytes).toBe(Buffer.byteLength(okWire, "utf8"));
    } finally { okBudget.dispose(); }
    expect(okBudget.snapshot().currentBytes).toBe(0);
  });

  test("google parseResponse rejects deep JSON and releases retained_collectors budget on oversized stream", async () => {
    const adapter = createGoogleAdapter({
      adapter: "google",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      apiKey: "k",
      authMode: "key",
    } as EpxProviderConfig);

    const deepBudget = createTranslatorBudget();
    try {
      const deepJson = `${"{".repeat(0)}${"[".repeat(300)}1${"]".repeat(300)}`;
      const events = await adapter.parseResponse!(new Response(deepJson), deepBudget);
      expect(events).toEqual([{ type: "error", message: expect.stringContaining("nesting depth") }]);
      expect(deepBudget.snapshot().currentBytes).toBe(0);
    } finally { deepBudget.dispose(); }

    const oversizeBudget = createTranslatorBudget({ maxTurnBytes: 64 * 1024 * 1024 });
    try {
      const source = createIncrementalByteStream(34, 1024 * 1024, 0x61);
      const events = await adapter.parseResponse!(new Response(source.stream), oversizeBudget);
      expect(events).toEqual([{ type: "error", message: expect.stringContaining("google response too large") }]);
      expect(oversizeBudget.snapshot().currentBytes).toBe(0);
    } finally { oversizeBudget.dispose(); }
  });

  test("cursor native fetchExec rejects non-http(s) URLs, forbids redirects, and caps body size", async () => {
    const badSchemeMsg = create(ExecServerMessageSchema, {
      id: 1,
      message: { case: "fetchArgs", value: create(FetchArgsSchema, { url: "file:///etc/passwd" }) },
    });
    const badSchemeOut = fromBinary(AgentClientMessageSchema, await fetchExec(badSchemeMsg));
    expect(badSchemeOut.message.case).toBe("execClientMessage");
    if (badSchemeOut.message.case === "execClientMessage") {
      expect(badSchemeOut.message.value.message.case).toBe("fetchResult");
      if (badSchemeOut.message.value.message.case === "fetchResult") {
        expect(badSchemeOut.message.value.message.value.result.case).toBe("error");
        if (badSchemeOut.message.value.message.value.result.case === "error") {
          expect(badSchemeOut.message.value.message.value.result.value.error).toContain("unsupported URL protocol");
        }
      }
    }

    let seenInit: RequestInit | undefined;
    const hugeMsg = create(ExecServerMessageSchema, {
      id: 2,
      message: { case: "fetchArgs", value: create(FetchArgsSchema, { url: "https://example.test/huge" }) },
    });
    const hugeOut = fromBinary(AgentClientMessageSchema, await fetchExec(hugeMsg, {
      fetch: (async (_input: RequestInfo | URL, init?: RequestInit) => {
        seenInit = init;
        return new Response(new Uint8Array(5 * 1024 * 1024).fill(0x61));
      }) as typeof fetch,
    }));
    expect(seenInit?.redirect).toBe("error");
    expect(seenInit?.signal).toBeDefined();
    expect(hugeOut.message.case).toBe("execClientMessage");
    if (hugeOut.message.case === "execClientMessage") {
      expect(hugeOut.message.value.message.case).toBe("fetchResult");
      if (hugeOut.message.value.message.case === "fetchResult") {
        expect(hugeOut.message.value.message.value.result.case).toBe("error");
        if (hugeOut.message.value.message.value.result.case === "error") {
          expect(hugeOut.message.value.message.value.result.value.error).toContain("exceeded");
        }
      }
    }
  });
});
