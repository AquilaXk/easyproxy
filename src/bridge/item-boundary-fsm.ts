import type { AdapterEvent, EpxMessagePhase } from "../types";

/**
 * Shared item-boundary state machine for streaming `AdapterEvent` sequences.
 *
 * Both `src/bridge/sse.ts` (Responses SSE) and `src/protocols/encoders/adapter-events.ts`
 * (direct Chat / Messages wire encoders) drive the same adapter event vocabulary. Keeping
 * open-item closing and signature-flush rules in one place prevents the two stream drivers
 * from drifting on item boundaries, hidden-reasoning flushing, or terminal cleanup.
 */
export interface ItemBoundaryTarget {
  hasOpenMessage(): boolean;
  hasOpenReasoning(): boolean;
  hasOpenRawReasoning(): boolean;
  hasHiddenRawReasoning(): boolean;
  hasOpenToolCall(): boolean;
  hasOpenWebSearch(): boolean;
  hasPendingSignature(): boolean;
  closeMessage(inferredPhase?: EpxMessagePhase): void;
  closeReasoning(): void;
  closeRawReasoning(): void;
  flushHiddenRawReasoning(): void;
  flushHiddenReasoningEnvelope(): void;
  flushKiroRedactedReasoning(): void;
  closeToolCall(): void;
  failToolCall(): void;
  closeWebSearch(status: "completed" | "failed"): void;
  clearPendingRawReasoningForToolCall?(): void;
  onBeforeTerminalEnvelopeFlush?(): void;
}

export type ItemBoundaryTransition =
  | { readonly kind: "assistant_boundary" }
  | { readonly kind: "progress_thinking" }
  | {
      readonly kind: "text_delta";
      readonly hasText: boolean;
      readonly phaseChanged: boolean;
      readonly closeMessageOnHiddenRaw: boolean;
    }
  | {
      readonly kind: "thinking_delta";
      readonly hidden: boolean;
      readonly hasText: boolean;
      readonly closeMessageWhenHidden: boolean;
    }
  | { readonly kind: "redacted_thinking"; readonly closeOpenToolCall: boolean }
  | { readonly kind: "reasoning_raw_delta" }
  | { readonly kind: "tool_call_start"; readonly onBeforeToolCallClose?: () => void }
  | { readonly kind: "web_search_begin" }
  | { readonly kind: "terminal_done"; readonly truncated: boolean }
  | { readonly kind: "terminal_incomplete" }
  | { readonly kind: "terminal_error"; readonly flushEnvelope?: boolean }
  | { readonly kind: "terminal_close"; readonly closeMessage: boolean; readonly flushEnvelope?: boolean };

/**
 * A `thinking_signature` update belongs to the active thinking block; the next
 * non-signature, non-heartbeat semantic event closes that block (or flushes its
 * hidden envelope).
 */
export function flushPendingSignatureBeforeEvent(
  target: ItemBoundaryTarget,
  eventType: AdapterEvent["type"],
): void {
  if (!target.hasPendingSignature()) return;
  if (eventType === "thinking_signature" || eventType === "heartbeat") return;
  if (target.hasOpenReasoning()) target.closeReasoning();
  else target.flushHiddenReasoningEnvelope();
}

/**
 * Execute the shared item-boundary close/flush sequence for an incoming event
 * or terminal condition. Exhaustive over `ItemBoundaryTransition`.
 */
export function applyItemBoundaryTransition(
  target: ItemBoundaryTarget,
  transition: ItemBoundaryTransition,
): void {
  switch (transition.kind) {
    case "assistant_boundary":
      if (target.hasOpenMessage()) target.closeMessage("commentary");
      if (target.hasOpenReasoning()) target.closeReasoning();
      if (target.hasOpenRawReasoning()) target.closeRawReasoning();
      target.flushHiddenRawReasoning();
      target.clearPendingRawReasoningForToolCall?.();
      if (target.hasOpenToolCall()) target.closeToolCall();
      target.flushHiddenReasoningEnvelope();
      return;

    case "progress_thinking":
      target.clearPendingRawReasoningForToolCall?.();
      if (target.hasOpenMessage()) target.closeMessage("commentary");
      if (target.hasOpenReasoning()) target.closeReasoning();
      if (target.hasOpenRawReasoning()) target.closeRawReasoning();
      target.flushHiddenRawReasoning();
      target.flushHiddenReasoningEnvelope();
      if (target.hasOpenToolCall()) target.closeToolCall();
      return;

    case "text_delta":
      if (target.hasOpenReasoning()) target.closeReasoning();
      if (target.hasOpenRawReasoning()) target.closeRawReasoning();
      if (transition.closeMessageOnHiddenRaw && target.hasOpenMessage() && target.hasHiddenRawReasoning()) {
        target.closeMessage("commentary");
      }
      target.flushHiddenRawReasoning();
      if (transition.hasText) target.clearPendingRawReasoningForToolCall?.();
      if (target.hasOpenToolCall()) target.closeToolCall();
      if (transition.phaseChanged && target.hasOpenMessage()) target.closeMessage("commentary");
      return;

    case "thinking_delta":
      if (transition.hidden) {
        if (transition.closeMessageWhenHidden && target.hasOpenMessage()) target.closeMessage("commentary");
        target.flushHiddenRawReasoning();
        target.clearPendingRawReasoningForToolCall?.();
        return;
      }
      if (target.hasOpenMessage()) target.closeMessage("commentary");
      if (target.hasOpenRawReasoning()) target.closeRawReasoning();
      target.flushHiddenRawReasoning();
      if (transition.hasText) target.clearPendingRawReasoningForToolCall?.();
      if (target.hasOpenToolCall()) target.closeToolCall();
      return;

    case "redacted_thinking":
      if (target.hasOpenMessage()) target.closeMessage("commentary");
      if (target.hasOpenReasoning()) target.closeReasoning();
      if (target.hasOpenRawReasoning()) target.closeRawReasoning();
      target.flushHiddenRawReasoning();
      if (transition.closeOpenToolCall && target.hasOpenToolCall()) target.closeToolCall();
      return;

    case "reasoning_raw_delta":
      if (target.hasOpenMessage()) target.closeMessage("commentary");
      if (target.hasOpenReasoning()) target.closeReasoning();
      if (target.hasOpenToolCall()) target.closeToolCall();
      return;

    case "tool_call_start":
      if (target.hasOpenMessage()) target.closeMessage("commentary");
      if (target.hasOpenReasoning()) target.closeReasoning();
      if (target.hasOpenRawReasoning()) target.closeRawReasoning();
      target.flushHiddenRawReasoning();
      transition.onBeforeToolCallClose?.();
      if (target.hasOpenToolCall()) target.closeToolCall();
      return;

    case "web_search_begin":
      if (target.hasOpenMessage()) target.closeMessage("commentary");
      if (target.hasOpenReasoning()) target.closeReasoning();
      if (target.hasOpenRawReasoning()) target.closeRawReasoning();
      target.flushHiddenRawReasoning();
      if (target.hasOpenToolCall()) target.closeToolCall();
      if (target.hasOpenWebSearch()) target.closeWebSearch("completed");
      return;

    case "terminal_done":
      if (target.hasOpenMessage()) target.closeMessage(transition.truncated ? undefined : "final_answer");
      if (target.hasOpenReasoning()) target.closeReasoning();
      if (target.hasOpenRawReasoning()) target.closeRawReasoning();
      target.flushHiddenRawReasoning();
      if (target.hasOpenToolCall()) {
        if (transition.truncated) target.failToolCall();
        else target.closeToolCall();
      }
      if (target.hasOpenWebSearch()) target.closeWebSearch(transition.truncated ? "failed" : "completed");
      target.onBeforeTerminalEnvelopeFlush?.();
      target.flushHiddenReasoningEnvelope();
      target.flushKiroRedactedReasoning();
      return;

    case "terminal_incomplete":
      if (target.hasOpenMessage()) target.closeMessage();
      if (target.hasOpenReasoning()) target.closeReasoning();
      if (target.hasOpenRawReasoning()) target.closeRawReasoning();
      target.flushHiddenRawReasoning();
      if (target.hasOpenToolCall()) target.failToolCall();
      if (target.hasOpenWebSearch()) target.closeWebSearch("failed");
      target.onBeforeTerminalEnvelopeFlush?.();
      target.flushHiddenReasoningEnvelope();
      return;

    case "terminal_error":
      if (target.hasOpenMessage()) target.closeMessage();
      if (target.hasOpenReasoning()) target.closeReasoning();
      if (target.hasOpenRawReasoning()) target.closeRawReasoning();
      target.flushHiddenRawReasoning();
      if (target.hasOpenToolCall()) target.failToolCall();
      if (target.hasOpenWebSearch()) target.closeWebSearch("failed");
      target.onBeforeTerminalEnvelopeFlush?.();
      if (transition.flushEnvelope) target.flushHiddenReasoningEnvelope();
      return;

    case "terminal_close":
      if (transition.closeMessage) {
        if (target.hasOpenMessage()) target.closeMessage();
        if (target.hasOpenReasoning()) target.closeReasoning();
        if (target.hasOpenRawReasoning()) target.closeRawReasoning();
      }
      target.flushHiddenRawReasoning();
      if (target.hasOpenToolCall()) target.failToolCall();
      if (target.hasOpenWebSearch()) target.closeWebSearch("failed");
      target.onBeforeTerminalEnvelopeFlush?.();
      if (transition.flushEnvelope) target.flushHiddenReasoningEnvelope();
      return;

    default: {
      const _exhaustive: never = transition;
      return _exhaustive;
    }
  }
}
