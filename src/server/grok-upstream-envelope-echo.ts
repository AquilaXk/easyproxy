import { Buffer } from "node:buffer";
import { ToolEnvelopeEchoFilter, stripToolEnvelopeEcho } from "../lib/tool-envelope-echo-filter";
import { responsesCompletionError } from "../lib/errors";
import {
  TRANSLATOR_MAX_TURN_BYTES,
  TranslatorBudgetExceededError,
  isTranslatorBudgetExceededError,
  type TranslatorBudget,
} from "../lib/translator-budget";
import { replaceSseDataPayload, sseDataPayload, type SseBlockRewrite } from "./sse-payload-rewrite";

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function outputText(value: unknown, replacement?: (index: number, content: number, text: string) => string): void {
  if (!record(value) || !Array.isArray(value.output)) return;
  value.output.forEach((item: unknown, index: number) => {
    if (!record(item) || !Array.isArray(item.content)) return;
    item.content.forEach((part: unknown, content: number) => {
      if (record(part) && part.type === "output_text" && typeof part.text === "string") {
        part.text = replacement?.(index, content, part.text) ?? stripToolEnvelopeEcho(part.text);
      }
    });
  });
}

/**
 * The echo only appears when the model has seen a replayed tool envelope: a tool call or tool output
 * in this request's input, or a stored conversation continued through previous_response_id (its history
 * lives upstream and may hold tool results). A first turn with neither is never filtered, so a
 * legitimate answer that starts a line with "[Tool Result]" reaches the client intact.
 */
export function responsesRequestMayReplayToolOutput(rawBody: unknown): boolean {
  if (!record(rawBody)) return false;
  if (typeof rawBody.previous_response_id === "string" && rawBody.previous_response_id !== "") return true;
  if (!Array.isArray(rawBody.input)) return false;
  // A tool call counts too: xAI's paired tool-result repair answers a dangling call with a synthetic
  // output on the outbound request, so the model sees a tool result the caller never sent.
  return rawBody.input.some(item => record(item) && typeof item.type === "string" && /_call(_output)?$/.test(item.type));
}

/** Completed non-streaming Responses bodies use the same line-aware marker rule. */
export function stripGrokUpstreamEnvelopeEchoFromResponsesJson(json: string): string {
  try {
    const value = JSON.parse(json) as unknown;
    outputText(value);
    return JSON.stringify(value);
  } catch (error) {
    // Returning the original JSON after a filter refusal would publish the held envelope.
    if (isTranslatorBudgetExceededError(error)) throw error;
    return json;
  }
}

type TextState = {
  filter: ToolEnvelopeEchoFilter | null;
  delivered: string;
  /** Raw upstream text already accepted for this output part, before echo stripping. */
  seen: string;
  /** UTF-8 bytes currently retained in `seen` and charged to `translatorBudget` when provided. */
  seenBytes: number;
  lastDeltaBlock: string;
  lastDeltaEvent: Record<string, unknown>;
};

/**
 * xAI's OAuth Responses stream repeats the current answer as each output_text delta, or sends
 * the text so far. A delta that begins with the raw text already seen contributes only its
 * unseen suffix. A delta that does not is a real increment and is kept whole, so a later copy
 * of an earlier sentence still survives once other text has been seen.
 */
function novelUpstreamDelta(seen: string, delta: string): string {
  return seen.length > 0 && delta.startsWith(seen) ? delta.slice(seen.length) : delta;
}

export type GrokUpstreamEnvelopeEchoOptions = {
  /**
   * Strip upstream `[Tool Result]` / `[tool_result]` envelope echoes. Defaults to `true`
   * when omitted; set to `false` on first turns that only need cumulative-delta collapsing
   * so legitimate prose starting with a marker stays intact.
   */
  stripEnvelopeEcho?: boolean;
  /**
   * Collapse repeated or cumulative `output_text.delta` snapshots to their unseen suffix.
   * Opt-in only for xAI's Grok CLI OAuth proxy (`cli-chat-proxy.grok.com`); public xAI
   * API hosts emit standard incremental deltas where repeated tokens must be preserved.
   */
  collapseCumulativeDeltas?: boolean;
  /** Turn-scoped budget for cumulative `seen` buffers (fails closed on overflow). */
  translatorBudget?: TranslatorBudget;
};

// COUPLING: matches MAX_COMPLETED_OUTPUT_ITEMS in src/server/relay.ts; caps per-turn text parts fail-closed.
const MAX_TRACKED_TEXT_PARTS = 256;

/** Keep xAI text deltas, done events, terminal snapshots and replay state in agreement. */
export function createGrokUpstreamEnvelopeEchoBlockRewrite(
  onCompletedResponse?: (response: Record<string, unknown>) => void,
  options?: GrokUpstreamEnvelopeEchoOptions,
): SseBlockRewrite {
  const stripEnvelopeEcho = options?.stripEnvelopeEcho !== false;
  const collapseCumulativeDeltas = options?.collapseCumulativeDeltas === true;
  const translatorBudget = options?.translatorBudget;
  const states = new Map<string, TextState>();
  let totalSeenBytes = 0;
  let totalDeliveredBytes = 0;
  let disposed = false;
  let errorCompletionSeen = false;
  const key = (output: unknown, content: unknown): string =>
    `${typeof output === "number" ? output : 0}:${typeof content === "number" ? content : 0}`;
  const releaseSeen = (state: TextState): void => {
    if (state.seenBytes > 0) {
      translatorBudget?.releaseRetained(state.seenBytes, { kind: "retained_collectors" });
      totalSeenBytes = Math.max(0, totalSeenBytes - state.seenBytes);
      state.seenBytes = 0;
    }
    state.seen = "";
  };
  const retainSeen = (state: TextState, novel: string): void => {
    const addedBytes = Buffer.byteLength(novel, "utf8");
    if (addedBytes === 0) return;
    if (totalSeenBytes + addedBytes > TRANSLATOR_MAX_TURN_BYTES) {
      throw new TranslatorBudgetExceededError("retained_collectors", TRANSLATOR_MAX_TURN_BYTES);
    }
    translatorBudget?.chargeRetained(addedBytes, { kind: "retained_collectors" });
    totalSeenBytes += addedBytes;
    state.seenBytes += addedBytes;
    state.seen += novel;
  };
  const recordDelivered = (state: TextState, chunk: string): void => {
    const addedBytes = Buffer.byteLength(chunk, "utf8");
    if (addedBytes === 0) return;
    if (totalDeliveredBytes + addedBytes > TRANSLATOR_MAX_TURN_BYTES) {
      releaseSeen(state);
      throw new TranslatorBudgetExceededError("retained_collectors", TRANSLATOR_MAX_TURN_BYTES);
    }
    totalDeliveredBytes += addedBytes;
    state.delivered += chunk;
  };
  const flush = (state: TextState): string[] => {
    releaseSeen(state);
    if (!state.filter) return [];
    const suffix = state.filter.finish();
    if (!suffix) return [];
    recordDelivered(state, suffix);
    return [replaceSseDataPayload(state.lastDeltaBlock, JSON.stringify({ ...state.lastDeltaEvent, delta: suffix }))];
  };
  const rewrite = (block: string): readonly string[] => {
    const payload = sseDataPayload(block);
    if (payload === null) return [block];
    if (payload === "[DONE]") return [...[...states.values()].flatMap(flush), block];
    let event: unknown;
    try { event = JSON.parse(payload); } catch { return [block]; }
    if (!record(event) || typeof event.type !== "string") return [block];
    errorCompletionSeen ||= responsesCompletionError(event) != null;
    if (event.type === "response.output_text.delta" && typeof event.delta === "string") {
      const id = key(event.output_index, event.content_index);
      let state = states.get(id);
      if (!state && event.delta.length === 0) return [];
      if (!state) {
        if (states.size >= MAX_TRACKED_TEXT_PARTS) {
          throw new TranslatorBudgetExceededError("retained_collectors", TRANSLATOR_MAX_TURN_BYTES);
        }
        state = {
          filter: stripEnvelopeEcho ? new ToolEnvelopeEchoFilter() : null,
          delivered: "",
          seen: "",
          seenBytes: 0,
          lastDeltaBlock: "",
          lastDeltaEvent: event,
        };
        states.set(id, state);
      }
      if (state.filter?.matched) return [];
      const novel = collapseCumulativeDeltas ? novelUpstreamDelta(state.seen, event.delta) : event.delta;
      if (collapseCumulativeDeltas) {
        if (novel.length === 0) return [];
        retainSeen(state, novel);
      }
      state.lastDeltaBlock = block;
      state.lastDeltaEvent = event;
      let delta: string;
      if (state.filter) {
        try {
          delta = state.filter.feed(novel);
        } catch (error) {
          releaseSeen(state);
          throw error;
        }
        if (state.filter.matched) releaseSeen(state);
      } else {
        delta = novel;
      }
      recordDelivered(state, delta);
      if (!delta) return [];
      return [replaceSseDataPayload(block, JSON.stringify({ ...event, delta }))];
    }
    if (event.type === "response.output_text.done") {
      const state = states.get(key(event.output_index, event.content_index));
      if (!state) {
        if (!stripEnvelopeEcho || typeof event.text !== "string") return [block];
        event.text = stripToolEnvelopeEcho(event.text);
        return [replaceSseDataPayload(block, JSON.stringify(event))];
      }
      const pending = flush(state);
      event.text = state.delivered;
      return [...pending, replaceSseDataPayload(block, JSON.stringify(event))];
    }
    if (event.type === "response.output_item.done" && record(event.item)) {
      const index = typeof event.output_index === "number" ? event.output_index : 0;
      const pending: string[] = [];
      if (Array.isArray(event.item.content)) {
        event.item.content.forEach((part: unknown, content: number) => {
          if (!record(part) || part.type !== "output_text" || typeof part.text !== "string") return;
          const state = states.get(key(index, content));
          if (state) { pending.push(...flush(state)); part.text = state.delivered; }
          else if (stripEnvelopeEcho) part.text = stripToolEnvelopeEcho(part.text);
        });
      }
      return [...pending, replaceSseDataPayload(block, JSON.stringify(event))];
    }
    if ((event.type === "response.completed" || event.type === "response.incomplete") && record(event.response)) {
      const pending = [...states.values()].flatMap(flush);
      outputText(event.response, (index, content, text) =>
        states.get(key(index, content))?.delivered ?? (stripEnvelopeEcho ? stripToolEnvelopeEcho(text) : text));
      if (event.type === "response.completed" && !errorCompletionSeen) onCompletedResponse?.(event.response);
      return [...pending, replaceSseDataPayload(block, JSON.stringify(event))];
    }
    return [block];
  };
  return Object.assign(rewrite, {
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const state of states.values()) releaseSeen(state);
      states.clear();
      totalDeliveredBytes = 0;
    },
  });
}
