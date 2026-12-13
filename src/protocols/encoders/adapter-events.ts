import type { EpxProviderOpaqueToolCallMetadata } from "../../types";
import { markProxyError, isProxyError } from "../../lib/client-error-body";
import { RingDeque } from "../../lib/ring-buffer";
import type { AdapterEvent, AnthropicServerBlocks, EpxMessagePhase, EpxProviderContinuationState, EpxUsage } from "../../types";
import { normalizeDeclaredToolName } from "../../types";
import { coerceIntegerToolArguments } from "../../lib/tool-argument-integers";
import { classifyError, isCyberPolicyCode, type EpxErrorPayload } from "../../lib/errors";
import { redactSecretString } from "../../lib/redact";
import { isTranslatorBudgetExceededError, type TranslatorBudget } from "../../lib/translator-budget";
import { createCitationMarkerFilter, type CitationMarkerFilter } from "../../responses/citation-markers";
import { isTruncatedStopReason, truncationReasonFor } from "../../responses/truncated-stop-reason";
import { safeWebSearchSources } from "../../web-search/sources";
import { resolveStallTimeoutSec } from "../../stall-timeout";
import type { RelayedEventObservation } from "../../usage/attempt-delivery";
import {
  adapterFailureFromEvent,
  toolCallArgumentsCouldBeJson,
  toolCallArgumentsUsable,
  uuid,
} from "../../bridge/internal";
import {
  applyItemBoundaryTransition,
  flushPendingSignatureBeforeEvent,
  type ItemBoundaryTarget,
} from "../../bridge/item-boundary-fsm";

const ADAPTER_EVENTS_TEXT_ENCODER = new TextEncoder();

export type ClientToolKind = "function" | "custom" | "tool_search";

export interface ClientToolCall {
  itemId: string;
  callId: string;
  /** Request-visible name: declared-name normalized, namespace mapping applied. */
  name: string;
  kind: ClientToolKind;
}

export interface ClientWebSearch {
  itemId: string;
  status: "completed" | "failed";
  queries: string[];
  sources: { url: string; title?: string }[];
  anthropic?: AnthropicServerBlocks;
}

/**
 * How the turn ended, in the shape the bridge's terminal Responses frame had. The caller builds
 * its request-log view from it; the writers map it to the client's finish/stop reason.
 */
export interface EncodedTerminal {
  status: "completed" | "incomplete" | "failed";
  usage?: EpxUsage;
  /** Whether the bridged terminal carried a usage object (`usage: null` otherwise). */
  usageOnWire: boolean;
  endTurn?: boolean;
  incomplete?: { reason: string; message?: string; retryable?: boolean };
  error?: EpxErrorPayload;
  retryable?: boolean;
  /** Translator-budget overflow: one bounded error frame and nothing else. */
  overflow?: true;
  /** A `done` event: the bridge handed this response to `onCompletedResponse`. */
  completedResponse: boolean;
  providerState?: EpxProviderContinuationState;
  /** Whether the bridge reported `usage` through `onUsage` for this terminal. */
  reportUsage: boolean;
  /** Whether the bridge awaited thought-signature durability before this terminal. */
  durable: boolean;
}

const encoderTransportFailures = new WeakSet<object>();
const originalErrorEvidence = new WeakMap<object, { status?: number; type?: string; code?: string; message: string }>();

/** Original adapter fields for a client writer; terminal classification stays independent. */
export function encoderOriginalErrorEvidence(terminal: EncodedTerminal) {
  return originalErrorEvidence.get(terminal);
}

export function isEncoderTransportFailure(terminal: EncodedTerminal): boolean {
  return encoderTransportFailures.has(terminal);
}

/** Frame output owned by the driver: budget reservation, delivery release and relay counts. */
export interface ClientFrameSink {
  readonly budget: TranslatorBudget;
  emit(text: string, observation?: RelayedEventObservation, onAdmitted?: () => void, admissionText?: string): void;
  /** Admit every frame before exposing any of them. */
  emitBatch(frames: { text: string; observation?: RelayedEventObservation }[]): void;
  /** A fixed, bounded frame that must reach the client even when the budget is exhausted. */
  emitBounded(text: string, onAdmitted?: () => void): void;
  /** A transport keepalive; it counts as neither wire activity nor a relayed event. */
  emitKeepalive(text: string): void;
  desiredSize(): number;
}

/** One method per Responses frame a Chat or Messages converter reacts to. */
export interface ClientWireWriter {
  start(): void;
  /** Wire silence while awaiting upstream (the bridge's heartbeat frame). */
  heartbeat(): void;
  text(delta: string): void;
  messageDone(): void;
  reasoning(delta: string, itemId: string, channel: "summary" | "raw"): void;
  /** `hidden`: the signature covers thinking text the client was not shown (the bridge's `txt`). */
  reasoningDone(item: { itemId: string; signature?: string; redacted?: string[]; hidden?: true }): void;
  /**
   * An Anthropic progress update: `text` is shown as content and is also the signed thinking
   * block's text. Optional — a writer without it renders the update as ordinary text.
   */
  progressThinking?(text: string, signature: string): void;
  toolStart(call: ClientToolCall): void;
  toolArgsDelta(itemId: string, delta: string): void;
  toolArgsDone(itemId: string, args: string): void;
  toolDone(call: ClientToolCall & { arguments: string; status: "completed" | "incomplete"; providerMetadata?: EpxProviderOpaqueToolCallMetadata }): void;
  webSearchDone(search: ClientWebSearch): void;
  terminal(terminal: EncodedTerminal): void;
  overflow(): void;
  /** Client cancellation: release anything the writer still holds. */
  dispose(): void;
}

export interface ClientEncodeHooks {
  /** First non-empty text or reasoning delta (TTFT), as the bridge reports it. */
  onFirstOutput?(): void;
  /** Before the terminal frames: the caller's fold, durability barrier and effects. */
  beforeTerminal?(terminal: EncodedTerminal): void | Promise<void>;
  /** After the terminal frames were admitted; called at most once. */
  afterTerminal?(terminal: EncodedTerminal): void;
  /** The bridge's `onCancel`: at the terminal and on client cancel, at most once. */
  stopUpstream?(): void;
  onClientCancel?(): void;
  onRelayed?(observation: RelayedEventObservation): void;
}

export interface AdapterEventEncodeOptions {
  translatorBudget: TranslatorBudget;
  hideThinkingSummary?: boolean;
  /** Chat client delivery only, independent of upstream thinking/summary configuration. */
  chatRawReasoningVisible?: boolean;
  /** Provider policy: suppress raw content-channel reasoning, keep provider-authored summaries. */
  hideRawReasoning?: boolean;
  toolNsMap?: ReadonlyMap<string, { namespace: string; name: string; freeform?: true }>;
  declaredToolNames?: ReadonlySet<string>;
  toolParameterSchemas?: ReadonlyMap<string, Record<string, unknown>>;
  freeformToolNames?: ReadonlySet<string>;
  toolSearchToolNames?: ReadonlySet<string>;
  stallTimeoutSec?: number;
  /**
   * Operator-trusted local upstream (loopback / private / `.local` / `.lan`): an unset budget
   * resolves to disabled there instead of the 300 s default, matching the bridge (#5876).
   */
  localUpstream?: boolean;
  /** Wire-silence heartbeat and stall tick; the bridge's 2 s default. */
  heartbeatMs?: number;
  hooks?: ClientEncodeHooks;
  /** Test seam for the beat and keepalive timers. */
  timers?: {
    setInterval: (handler: () => void, ms: number) => unknown;
    clearInterval: (id: unknown) => void;
  };
}

type OpenToolCall = ClientToolCall & {
  args: string;
  argsBytes: number;
  namespace?: string;
  providerMetadata?: EpxProviderOpaqueToolCallMetadata;
};

/**
 * Explicit stream lifecycle FSM replacing overlapping boolean flags
 * (`closed`, `clientCancelled`, `terminated`, `terminalSettled`, `stepping`,
 * `gated`, `handlingOverflow`, `readingUpstream`).
 */
type StreamLifecycle =
  | { readonly state: "gated" }
  | { readonly state: "stepping"; readonly readingUpstream: boolean }
  | { readonly state: "overflowing" }
  | { readonly state: "terminated"; readonly settled: boolean; readonly controllerClosed: boolean }
  | { readonly state: "sink_closed" }
  | { readonly state: "cancelled" };

/**
 * Explicit upstream iterator & cancellation ownership FSM replacing
 * (`iteratorStarted`, `iteratorReturned`, `upstreamDone`, `upstreamStopped`).
 */
type UpstreamLifecycle = "idle" | "pulling" | "exhausted" | "stopped";

type FirstOutputState = "pending" | "reported";

type ThinkingEnvelopeState =
  | { readonly state: "empty" }
  | { readonly state: "hidden_seen" }
  | { readonly state: "pending"; signature?: string; redacted: string[]; hidden: boolean };

interface HeartbeatActivity {
  upstream: "idle" | "active";
  wire: "idle" | "active";
  stallTicks: number;
}

function canEnqueueFrame(lc: StreamLifecycle): boolean {
  switch (lc.state) {
    case "gated":
    case "stepping":
    case "overflowing":
      return true;
    case "terminated":
      return !lc.controllerClosed;
    case "sink_closed":
    case "cancelled":
      return false;
    default: {
      const _exhaustive: never = lc;
      return _exhaustive;
    }
  }
}

function isStreamEnded(lc: StreamLifecycle): boolean {
  switch (lc.state) {
    case "gated":
    case "stepping":
      return false;
    case "overflowing":
    case "terminated":
    case "sink_closed":
    case "cancelled":
      return true;
    default: {
      const _exhaustive: never = lc;
      return _exhaustive;
    }
  }
}

/** Drive `events` through `writer` as a pull-based byte stream. */
export function encodeAdapterEventStream(
  events: AsyncIterable<AdapterEvent>,
  createWriter: (sink: ClientFrameSink) => ClientWireWriter,
  options: AdapterEventEncodeOptions & { keepaliveMs?: number },
): ReadableStream<Uint8Array> {
  const budget = options.translatorBudget;
  const hooks = options.hooks ?? {};
  const heartbeatMs = options.heartbeatMs ?? 2_000;
  const setTimer = options.timers?.setInterval ?? ((handler: () => void, ms: number) => setInterval(handler, ms));
  const clearTimer = options.timers?.clearInterval ?? ((id: unknown) => clearInterval(id as ReturnType<typeof setInterval>));
  let localUpstream = options.localUpstream;
  const textEncoder = ADAPTER_EVENTS_TEXT_ENCODER;

  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let lifecycle: StreamLifecycle = { state: "gated" };
  let upstream: UpstreamLifecycle = "idle";
  let firstOutput: FirstOutputState = "pending";
  let terminalHookSettled = false;
  let emittedFrames = 0;
  const activity: HeartbeatActivity = { upstream: "idle", wire: "idle", stallTicks: 0 };
  let beat: unknown;
  let keepalive: unknown;
  const queuedFrameBytes = new RingDeque<number>();
  const liveTransientScope = { kind: "live_transient" } as const;

  const markSinkClosed = () => {
    if (lifecycle.state === "cancelled") return;
    if (lifecycle.state === "terminated") {
      lifecycle = { state: "terminated", settled: lifecycle.settled, controllerClosed: true };
      return;
    }
    lifecycle = { state: "sink_closed" };
  };

  const relayed = (observation?: RelayedEventObservation) => {
    try { hooks.onRelayed?.(observation ?? {}); } catch { /* counters never break the stream */ }
  };

  const enqueueCharged = (
    text: string,
    observation?: RelayedEventObservation,
    isWireActivity = true,
    onAdmitted?: () => void,
    admissionText: string = text,
  ): void => {
    if (!canEnqueueFrame(lifecycle)) return;
    const frame = textEncoder.encode(text);
    const admittedBytes = admissionText === text ? frame.byteLength : Buffer.byteLength(admissionText);
    const reservation = budget.reserveTransient(admittedBytes, liveTransientScope);
    try {
      controller.enqueue(frame);
    } catch {
      reservation.release();
      markSinkClosed();
      return;
    }
    reservation.commitRetained();
    queuedFrameBytes.push(admittedBytes);
    emittedFrames++;
    if (isWireActivity) {
      activity.wire = "active";
      relayed(observation);
    }
    onAdmitted?.();
  };

  const sink: ClientFrameSink = {
    budget,
    emit: (text, observation, onAdmitted, admissionText) => enqueueCharged(text, observation, true, onAdmitted, admissionText),
    emitBatch: frames => {
      if (!canEnqueueFrame(lifecycle)) return;
      const staged: {
        frame: Uint8Array;
        reservation: ReturnType<TranslatorBudget["reserveTransient"]>;
        observation?: RelayedEventObservation;
      }[] = [];
      try {
        for (const { text, observation } of frames) {
          const frame = textEncoder.encode(text);
          staged.push({
            frame,
            reservation: budget.reserveTransient(frame.byteLength, liveTransientScope),
            ...(observation ? { observation } : {}),
          });
        }
      } catch (error) {
        for (const entry of staged) entry.reservation.release();
        throw error;
      }
      for (const entry of staged) {
        if (!canEnqueueFrame(lifecycle)) {
          entry.reservation.release();
          continue;
        }
        try {
          controller.enqueue(entry.frame);
        } catch {
          entry.reservation.release();
          markSinkClosed();
          continue;
        }
        entry.reservation.commitRetained();
        queuedFrameBytes.push(entry.frame.byteLength);
        emittedFrames++;
        relayed(entry.observation);
      }
      activity.wire = "active";
    },
    emitBounded: (text, onAdmitted) => {
      if (!canEnqueueFrame(lifecycle)) return;
      try {
        controller.enqueue(textEncoder.encode(text));
        emittedFrames++;
        relayed({ terminal: true });
        onAdmitted?.();
      } catch {
        markSinkClosed();
      }
    },
    emitKeepalive: text => enqueueCharged(text, undefined, false),
    desiredSize: () => controller.desiredSize ?? 0,
  };
  const writer = createWriter(sink);

  const releaseDeliveredFrame = () => {
    const bytes = queuedFrameBytes.shift();
    if (bytes !== undefined) budget.releaseRetained(bytes, liveTransientScope);
  };
  const stopTimers = () => {
    if (beat !== undefined) clearTimer(beat);
    if (keepalive !== undefined) clearTimer(keepalive);
    beat = undefined;
    keepalive = undefined;
  };
  const closeController = () => {
    if (!canEnqueueFrame(lifecycle)) return;
    markSinkClosed();
    try { controller.close(); } catch { /* already closed */ }
  };

  // Iterator ownership: a return() before the first next() never enters the
  // generator, so its finally blocks could not cancel a prepared upstream body.
  const it = events[Symbol.asyncIterator]();
  const stopUpstreamOnce = () => {
    if (upstream === "stopped") return;
    const wasIdle = upstream === "idle";
    upstream = "stopped";
    try { hooks.stopUpstream?.(); } catch { /* cancellation must not strand the client stream */ }
    const finishReturn = () => {
      try { void it.return?.()?.catch(() => {}); } catch { /* best-effort cleanup */ }
    };
    if (wasIdle) {
      try { void it.next().then(finishReturn, () => {}).catch(() => {}); } catch { /* best-effort */ } // NOSONAR: it.next() can throw synchronously; the returned promise has its own .catch
      return;
    }
    finishReturn();
  };

  const settleTerminal = (terminal: EncodedTerminal) => {
    if (terminalHookSettled || lifecycle.state === "cancelled") return;
    terminalHookSettled = true;
    try { hooks.afterTerminal?.(terminal); } catch { /* terminal bookkeeping never breaks the stream */ }
  };

  const runBeforeTerminalSync = (terminal: EncodedTerminal) => {
    try { void Promise.resolve(hooks.beforeTerminal?.(terminal)).catch(() => {}); } catch { /* best-effort */ }
  };

  const reportFirstOutput = (event: AdapterEvent) => {
    if (firstOutput === "reported") return;
    const nonEmpty = event.type === "text_delta" ? event.text.length > 0
      : event.type === "thinking_delta" ? event.thinking.length > 0
      : event.type === "reasoning_raw_delta" ? event.text.length > 0
      : false;
    if (!nonEmpty) return;
    firstOutput = "reported";
    try { hooks.onFirstOutput?.(); } catch { /* metrics must not break the stream */ }
  };

  // Open-item state driven through the shared item-boundary FSM.
  let currentMsg: { phase?: EpxMessagePhase; citationFilter: CitationMarkerFilter } | null = null;
  let currentReasoning: { itemId: string } | null = null;
  let currentRawReasoning: { itemId: string } | null = null;
  let thinkingEnvelope: ThinkingEnvelopeState = { state: "empty" };
  let hiddenRawBytes = 0;
  let pendingKiroRedacted: string | undefined;
  let currentToolCall: OpenToolCall | null = null;
  let currentWebSearch: { itemId: string; eventId: string } | null = null;

  const takeReasoningEnvelope = (): { signature?: string; redacted?: string[]; hidden: boolean } | undefined => {
    if (thinkingEnvelope.state !== "pending") {
      thinkingEnvelope = { state: "empty" };
      return undefined;
    }
    const { signature, redacted, hidden } = thinkingEnvelope;
    thinkingEnvelope = { state: "empty" };
    if (!signature && redacted.length === 0) return undefined;
    return {
      ...(signature ? { signature } : {}),
      ...(redacted.length > 0 ? { redacted } : {}),
      hidden,
    };
  };

  const closeCurrentMessage = () => {
    if (!currentMsg) return;
    const trailing = currentMsg.citationFilter.flush();
    if (trailing) writer.text(trailing);
    writer.messageDone();
    currentMsg = null;
  };
  const closeCurrentReasoning = () => {
    if (!currentReasoning) return;
    const envelope = takeReasoningEnvelope();
    writer.reasoningDone({
      itemId: currentReasoning.itemId,
      ...(envelope?.signature ? { signature: envelope.signature } : {}),
      ...(envelope?.redacted ? { redacted: envelope.redacted } : {}),
    });
    currentReasoning = null;
  };
  const closeCurrentRawReasoning = () => {
    if (!currentRawReasoning) return;
    writer.reasoningDone({ itemId: currentRawReasoning.itemId });
    currentRawReasoning = null;
  };
  const flushHiddenReasoningEnvelope = () => {
    const envelope = takeReasoningEnvelope();
    if (!envelope) return;
    writer.reasoningDone({
      itemId: `rs_${uuid()}`,
      ...(envelope.signature ? { signature: envelope.signature } : {}),
      ...(envelope.redacted ? { redacted: envelope.redacted } : {}),
      ...(envelope.hidden ? { hidden: true as const } : {}),
    });
  };
  const flushHiddenRawReasoning = () => {
    if (hiddenRawBytes === 0) return;
    hiddenRawBytes = 0;
    writer.reasoningDone({ itemId: `rs_${uuid()}` });
  };
  const flushKiroRedactedReasoning = () => {
    if (!pendingKiroRedacted) return;
    pendingKiroRedacted = undefined;
    writer.reasoningDone({ itemId: `rs_${uuid()}` });
  };
  const closeCurrentToolCall = () => {
    if (!currentToolCall) return;
    const call = currentToolCall;
    const argsStr = coerceIntegerToolArguments(
      call.args || "{}",
      options.toolParameterSchemas?.get(call.name),
      call.namespace === undefined ? call.name : undefined,
    );
    if (call.kind === "function") writer.toolArgsDone(call.itemId, argsStr);
    writer.toolDone({
      itemId: call.itemId,
      callId: call.callId,
      name: call.name,
      kind: call.kind,
      arguments: call.kind === "function" ? argsStr : call.args,
      status: "completed",
      ...(call.providerMetadata ? { providerMetadata: call.providerMetadata } : {}),
    });
    budget.closeCall(call.callId);
    currentToolCall = null;
  };
  const failCurrentToolCall = () => {
    if (!currentToolCall) return;
    const call = currentToolCall;
    writer.toolDone({
      itemId: call.itemId,
      callId: call.callId,
      name: call.name,
      kind: call.kind,
      arguments: call.args || "{}",
      status: "incomplete",
    });
    budget.closeCall(call.callId);
    currentToolCall = null;
  };
  const closeCurrentWebSearch = (
    status: "completed" | "failed",
    queries: string[],
    sources?: { url: string; title?: string }[],
    anthropic?: AnthropicServerBlocks,
  ) => {
    if (!currentWebSearch) return;
    writer.webSearchDone({
      itemId: currentWebSearch.itemId,
      status,
      queries,
      sources: sources ?? [],
      ...(anthropic ? { anthropic } : {}),
    });
    currentWebSearch = null;
  };

  const boundaryTarget: ItemBoundaryTarget = {
    hasOpenMessage: () => currentMsg !== null,
    hasOpenReasoning: () => currentReasoning !== null,
    hasOpenRawReasoning: () => currentRawReasoning !== null,
    hasHiddenRawReasoning: () => hiddenRawBytes > 0,
    hasOpenToolCall: () => currentToolCall !== null,
    hasOpenWebSearch: () => currentWebSearch !== null,
    hasPendingSignature: () => thinkingEnvelope.state === "pending" && thinkingEnvelope.signature !== undefined,
    closeMessage: () => closeCurrentMessage(),
    closeReasoning: closeCurrentReasoning,
    closeRawReasoning: closeCurrentRawReasoning,
    flushHiddenRawReasoning,
    flushHiddenReasoningEnvelope,
    flushKiroRedactedReasoning,
    closeToolCall: closeCurrentToolCall,
    failToolCall: failCurrentToolCall,
    closeWebSearch: status => closeCurrentWebSearch(status, []),
  };

  const appendToolArgs = (call: OpenToolCall, fragment: string) => {
    const nextBytes = call.argsBytes + Buffer.byteLength(fragment);
    const scope = { kind: "tool_args" as const, ...(call.callId ? { callId: call.callId } : {}) };
    const reservation = budget.reserveTransient(nextBytes, scope);
    try {
      const value = call.args + fragment;
      reservation.commitRetained();
      budget.releaseRetained(call.argsBytes, scope);
      call.args = value;
      call.argsBytes = nextBytes;
    } catch (error) {
      reservation.release();
      throw error;
    }
  };

  const terminateForOverflow = () => {
    if (isStreamEnded(lifecycle)) return;
    lifecycle = { state: "overflowing" };
    if (currentToolCall) {
      budget.closeCall(currentToolCall.callId);
      currentToolCall = null;
    }
    currentWebSearch = null;
    const terminal: EncodedTerminal = {
      status: "failed",
      error: adapterFailureFromEvent({
        type: "error",
        status: 502,
        errorType: "upstream_error",
        code: "translation_buffer_limit",
        message: "upstream translation buffer exceeded the safe limit",
      }).error,
      usageOnWire: false,
      overflow: true,
      completedResponse: false,
      reportUsage: false,
      durable: false,
    };
    runBeforeTerminalSync(terminal);
    try { writer.overflow(); } catch { /* bounded frame is best-effort once client is gone */ }
    settleTerminal(terminal);
    stopUpstreamOnce();
    stopTimers();
    closeController();
    lifecycle = { state: "terminated", settled: terminalHookSettled, controllerClosed: true };
  };

  const cleanupForTermination = (action: () => void): boolean => {
    try {
      action();
      return !isStreamEnded(lifecycle);
    } catch (error) {
      if (!isTranslatorBudgetExceededError(error)) throw error;
      terminateForOverflow();
      return false;
    }
  };

  const deliverTerminal = async (terminal: EncodedTerminal): Promise<void> => {
    await hooks.beforeTerminal?.(terminal);
    writer.terminal(terminal);
    settleTerminal(terminal);
  };

  const deliverTerminalGuarded = async (terminal: EncodedTerminal): Promise<boolean> => {
    try {
      await deliverTerminal(terminal);
      return true;
    } catch (error) {
      if (isTranslatorBudgetExceededError(error)) terminateForOverflow();
      return false;
    }
  };

  const stall = () => {
    if (!cleanupForTermination(() => applyItemBoundaryTransition(boundaryTarget, { kind: "terminal_close", closeMessage: true }))) {
      return;
    }
    const terminal: EncodedTerminal = {
      status: "incomplete",
      incomplete: { reason: "upstream_stall_timeout" },
      usageOnWire: false,
      completedResponse: false,
      reportUsage: false,
      durable: false,
    };
    markProxyError(terminal);
    runBeforeTerminalSync(terminal);
    try {
      writer.terminal(terminal);
    } catch (error) {
      if (isTranslatorBudgetExceededError(error)) terminateForOverflow();
      return;
    }
    settleTerminal(terminal);
    stopUpstreamOnce();
    stopTimers();
    closeController();
    lifecycle = { state: "terminated", settled: terminalHookSettled, controllerClosed: true };
  };

  const processAdapterEvent = (event: AdapterEvent): EncodedTerminal | "overflow" | undefined => {
    activity.upstream = "active";
    activity.stallTicks = 0;
    if (event.type !== "heartbeat" && event.type !== "thinking_signature" && event.type !== "kiro_redacted_reasoning") {
      activity.wire = "active";
    }
    reportFirstOutput(event);
    flushPendingSignatureBeforeEvent(boundaryTarget, event.type);

    switch (event.type) {
      case "assistant_boundary":
        applyItemBoundaryTransition(boundaryTarget, { kind: "assistant_boundary" });
        return undefined;

      case "text_delta": {
        if (event.anthropicThinkingSignature && writer.progressThinking) {
          applyItemBoundaryTransition(boundaryTarget, { kind: "progress_thinking" });
          writer.progressThinking(event.text, event.anthropicThinkingSignature);
          writer.text(event.text);
          writer.messageDone();
          return undefined;
        }
        applyItemBoundaryTransition(boundaryTarget, {
          kind: "text_delta",
          hasText: event.text.length > 0,
          phaseChanged: currentMsg !== null && event.phase !== undefined && currentMsg.phase !== event.phase,
          closeMessageOnHiddenRaw: false,
        });
        if (!currentMsg) {
          currentMsg = { citationFilter: createCitationMarkerFilter(), ...(event.phase ? { phase: event.phase } : {}) };
        }
        const visible = currentMsg.citationFilter.push(event.text);
        if (visible) writer.text(visible);
        return undefined;
      }

      case "thinking_delta": {
        if (options.hideThinkingSummary) {
          if (event.thinking.length > 0) {
            if (thinkingEnvelope.state === "empty") thinkingEnvelope = { state: "hidden_seen" };
            else if (thinkingEnvelope.state === "pending") thinkingEnvelope.hidden = true;
          }
          applyItemBoundaryTransition(boundaryTarget, {
            kind: "thinking_delta",
            hidden: true,
            hasText: event.thinking.length > 0,
            closeMessageWhenHidden: false,
          });
          return undefined;
        }
        applyItemBoundaryTransition(boundaryTarget, {
          kind: "thinking_delta",
          hidden: false,
          hasText: event.thinking.length > 0,
          closeMessageWhenHidden: false,
        });
        if (!currentReasoning) currentReasoning = { itemId: `rs_${uuid()}` };
        writer.reasoning(event.thinking, currentReasoning.itemId, "summary");
        return undefined;
      }

      case "thinking_signature": {
        if (thinkingEnvelope.state === "pending") {
          thinkingEnvelope.signature = event.signature;
        } else {
          thinkingEnvelope = {
            state: "pending",
            signature: event.signature,
            redacted: [],
            hidden: thinkingEnvelope.state === "hidden_seen",
          };
        }
        return undefined;
      }

      case "redacted_thinking": {
        applyItemBoundaryTransition(boundaryTarget, { kind: "redacted_thinking", closeOpenToolCall: true });
        if (thinkingEnvelope.state === "pending") {
          thinkingEnvelope.redacted.push(event.data);
        } else {
          thinkingEnvelope = {
            state: "pending",
            redacted: [event.data],
            hidden: thinkingEnvelope.state === "hidden_seen",
          };
        }
        flushHiddenReasoningEnvelope();
        return undefined;
      }

      case "kiro_redacted_reasoning":
        pendingKiroRedacted = event.data;
        return undefined;

      case "reasoning_raw_delta": {
        if (!(options.chatRawReasoningVisible ?? !options.hideThinkingSummary) || options.hideRawReasoning) {
          hiddenRawBytes += Buffer.byteLength(event.text);
          return undefined;
        }
        applyItemBoundaryTransition(boundaryTarget, { kind: "reasoning_raw_delta" });
        if (!currentRawReasoning) currentRawReasoning = { itemId: `rs_${uuid()}` };
        writer.reasoning(event.text, currentRawReasoning.itemId, "raw");
        return undefined;
      }

      case "tool_call_start": {
        applyItemBoundaryTransition(boundaryTarget, { kind: "tool_call_start" });
        const effectiveName = normalizeDeclaredToolName(event.name, options.declaredToolNames);
        const mapped = options.toolNsMap?.get(effectiveName);
        const name = mapped?.name ?? effectiveName;
        const toolSearch = options.toolSearchToolNames?.has(name) ?? false;
        const freeform = !toolSearch && (mapped
          ? mapped.freeform === true
          : (options.freeformToolNames?.has(name) ?? false));
        const kind: ClientToolKind = toolSearch ? "tool_search" : freeform ? "custom" : "function";
        const itemId = `${toolSearch ? "tsc" : freeform ? "ctc" : "fc"}_${uuid()}`;
        const call: ClientToolCall = { itemId, callId: event.id, name, kind };
        writer.toolStart(call);
        currentToolCall = {
          ...call,
          args: "",
          argsBytes: 0,
          ...(mapped ? { namespace: mapped.namespace } : {}),
          ...(event.providerMetadata ? { providerMetadata: event.providerMetadata } : {}),
        };
        budget.openCall(event.id);
        return undefined;
      }

      case "tool_call_delta": {
        if (!currentToolCall) return undefined;
        appendToolArgs(currentToolCall, event.arguments);
        if (currentToolCall.kind === "function" && toolCallArgumentsCouldBeJson(currentToolCall.args)) {
          writer.toolArgsDelta(currentToolCall.itemId, event.arguments);
        }
        return undefined;
      }

      case "tool_call_end": {
        if (event.incomplete) { failCurrentToolCall(); return undefined; }
        if (currentToolCall && currentToolCall.kind === "function" && !toolCallArgumentsUsable(currentToolCall.args)) {
          failCurrentToolCall();
          return {
            status: "failed",
            error: classifyError(502, "upstream_error", "upstream stream produced malformed tool call arguments"),
            usageOnWire: false,
            completedResponse: false,
            reportUsage: false,
            durable: false,
          };
        }
        closeCurrentToolCall();
        return undefined;
      }

      case "web_search_call_begin":
        applyItemBoundaryTransition(boundaryTarget, { kind: "web_search_begin" });
        currentWebSearch = { itemId: `ws_${uuid()}`, eventId: event.id };
        return undefined;

      case "web_search_call_end": {
        if (!currentWebSearch || currentWebSearch.eventId !== event.id) {
          if (currentWebSearch) closeCurrentWebSearch("completed", []);
          currentWebSearch = { itemId: `ws_${uuid()}`, eventId: event.id };
        }
        closeCurrentWebSearch(event.status ?? "completed", event.queries, safeWebSearchSources(event.sources), event.anthropic);
        return undefined;
      }

      case "done": {
        const truncated = isTruncatedStopReason(event.stopReason);
        applyItemBoundaryTransition(boundaryTarget, { kind: "terminal_done", truncated });
        const truncation = truncationReasonFor(event.stopReason);
        return {
          status: truncation ? "incomplete" : "completed",
          ...(truncation ? { incomplete: { reason: truncation } } : {}),
          ...(event.usage ? { usage: event.usage } : {}),
          usageOnWire: true,
          ...(event.endTurn !== undefined ? { endTurn: event.endTurn } : {}),
          completedResponse: true,
          ...(event.providerState ? { providerState: event.providerState } : {}),
          reportUsage: true,
          durable: true,
        };
      }

      case "incomplete": {
        applyItemBoundaryTransition(boundaryTarget, { kind: "terminal_incomplete" });
        const terminal: EncodedTerminal = {
          status: "incomplete",
          incomplete: {
            reason: truncationReasonFor(event.reason) ?? event.reason,
            ...(event.message ? { message: event.message } : {}),
            ...(event.retryable !== undefined ? { retryable: event.retryable } : {}),
          },
          ...(event.usage ? { usage: event.usage } : {}),
          usageOnWire: true,
          ...(event.endTurn !== undefined ? { endTurn: event.endTurn } : {}),
          completedResponse: false,
          reportUsage: true,
          durable: true,
        };
        if (isProxyError(event)) markProxyError(terminal);
        return terminal;
      }

      case "error": {
        if (event.code === "translation_buffer_limit") return "overflow";
        applyItemBoundaryTransition(boundaryTarget, { kind: "terminal_error" });
        const failure = adapterFailureFromEvent(event);
        const retryable = isCyberPolicyCode(failure.error.code) ? false : event.retryable;
        const terminal: EncodedTerminal = {
          status: "failed",
          error: failure.error,
          ...(event.usage ? { usage: event.usage } : {}),
          usageOnWire: event.usage !== undefined,
          ...(retryable !== undefined ? { retryable } : {}),
          completedResponse: false,
          reportUsage: event.usage !== undefined,
          durable: true,
        };
        originalErrorEvidence.set(terminal, { status: event.status, type: event.errorType, code: event.code, message: event.message });
        return terminal;
      }

      default:
        return undefined;
    }
  };

  const step = async (): Promise<void> => {
    if (lifecycle.state !== "gated") return;
    lifecycle = { state: "stepping", readingUpstream: false };
    const emittedAtStart = emittedFrames;
    try {
      while (lifecycle.state === "stepping" && emittedFrames === emittedAtStart) {
        if (upstream === "idle") upstream = "pulling";
        lifecycle = { state: "stepping", readingUpstream: true };
        const next = await it.next();
        if (lifecycle.state !== "stepping") return;
        lifecycle = { state: "stepping", readingUpstream: false };
        if (next.done) {
          if (upstream !== "stopped") upstream = "exhausted";
          break;
        }
        const outcome = processAdapterEvent(next.value);
        if (outcome === "overflow") {
          terminateForOverflow();
          return;
        }
        if (outcome) {
          await deliverTerminal(outcome);
          stopUpstreamOnce();
          lifecycle = { state: "terminated", settled: terminalHookSettled, controllerClosed: false };
          break;
        }
      }
    } catch (err) {
      if (isTranslatorBudgetExceededError(err)) {
        terminateForOverflow();
        return;
      }
      const failedDuringUpstreamRead = lifecycle.state === "stepping" && lifecycle.readingUpstream;
      if (!isStreamEnded(lifecycle)) {
        if (!cleanupForTermination(() => applyItemBoundaryTransition(boundaryTarget, { kind: "terminal_close", closeMessage: false }))) {
          return;
        }
        const failure = classifyError(500, "proxy_error", redactSecretString(err instanceof Error ? err.message : String(err)));
        const terminal: EncodedTerminal = {
          status: "failed",
          error: failure,
          usageOnWire: false,
          ...(isCyberPolicyCode(failure.code) ? { retryable: false } : {}),
          completedResponse: false,
          reportUsage: false,
          durable: false,
        };
        if (failedDuringUpstreamRead) encoderTransportFailures.add(terminal);
        try {
          if (!await deliverTerminalGuarded(terminal)) return;
        } catch { /* a failing hook on the failure path must not throw into the pull */ }
        stopUpstreamOnce();
        lifecycle = { state: "terminated", settled: terminalHookSettled, controllerClosed: false };
      }
    }

    if (lifecycle.state === "stepping" && upstream !== "exhausted") {
      lifecycle = { state: "gated" };
      return;
    }
    stopTimers();
    if (lifecycle.state === "stepping") {
      if (!cleanupForTermination(() => applyItemBoundaryTransition(boundaryTarget, { kind: "terminal_close", closeMessage: true }))) {
        return;
      }
      const terminal: EncodedTerminal = {
        status: "incomplete",
        incomplete: { reason: "adapter_eof" },
        usageOnWire: true,
        completedResponse: false,
        reportUsage: true,
        durable: true,
      };
      markProxyError(terminal);
      try {
        if (!await deliverTerminalGuarded(terminal)) return;
      } catch { /* see the catch path above */ }
      lifecycle = { state: "terminated", settled: terminalHookSettled, controllerClosed: false };
    }
    closeController();
  };

  return new ReadableStream<Uint8Array>({
    start(streamController) {
      controller = streamController;
      try {
        writer.start();
      } catch (error) {
        if (isTranslatorBudgetExceededError(error)) terminateForOverflow();
        else throw error;
      }
      if (lifecycle.state === "stepping") lifecycle = { state: "gated" };
      beat = setTimer(() => {
        if (lifecycle.state !== "stepping") return;
        if (localUpstream !== options.localUpstream) {
          localUpstream = options.localUpstream;
          activity.stallTicks = 0;
        }
        const maxStallTicks = Math.ceil((resolveStallTimeoutSec(options.stallTimeoutSec, { localUpstream }) * 1000) / heartbeatMs);
        if (activity.upstream === "active") {
          activity.upstream = "idle";
          activity.stallTicks = 0;
        } else if (maxStallTicks > 0 && ++activity.stallTicks >= maxStallTicks) {
          stall();
          return;
        }
        if (activity.wire === "active") {
          activity.wire = "idle";
          return;
        }
        try { writer.heartbeat(); } catch { /* a keepalive never fails the stream */ }
      }, heartbeatMs);
      if (options.keepaliveMs !== undefined && options.keepaliveMs > 0) {
        keepalive = setTimer(() => {
          if (lifecycle.state !== "gated" && lifecycle.state !== "stepping") return;
          try { writer.heartbeat(); } catch { /* the read loop is ending anyway */ }
        }, options.keepaliveMs);
      }
    },
    pull() {
      releaseDeliveredFrame();
      return step();
    },
    cancel() {
      lifecycle = { state: "cancelled" };
      stopTimers();
      stopUpstreamOnce();
      while (queuedFrameBytes.length > 0) releaseDeliveredFrame();
      if (currentToolCall) {
        budget.closeCall(currentToolCall.callId);
        currentToolCall = null;
      }
      try { writer.dispose(); } catch { /* best-effort release */ }
      try { hooks.onClientCancel?.(); } catch { /* bookkeeping never throws into cancel */ }
    },
  });
}
