import { expandInferenceSearchSendBudget } from "../inference/context";
import { formatClientRetryAfter } from "../../lib/client-retry-after";
import { mapSpendLedgerStorageError } from "./spend-storage-error";
import { responsesTimeoutProvider, type ResponsesRequestContext, type ResponsesAdmissionState } from "./core-options";
import type { PreparedResponsesRequest } from "./request-prepare";
import type { ResponsesTransport } from "./request-transport";
import type { ResponsesSidecarAuth } from "./request-sidecar-auth";
import type { ResponsesEffects } from "./response-effects";
import type { ResponsesSendBudget } from "./request-send-budget";
import type { ResponsesCompletionPolicy } from "./completion-policy";
import { linkAbortSignal, runTurnAdapterSseResponses } from "./core-lifetime";
import { createAdapterEventQueue, preflightAdapterEvents, classifyZeroOutputTokenLimit, isContentEvent, DEFAULT_MAX_REASONING_HOLD_MS, type AdapterEventPreflight } from "../../adapters/run-turn-queue";
import {
  bindRouteReasoningReplayScope,
  adapterNeedsForcedContinuation,
  adapterNeedsToolCallContinuation,
  adapterResponseReachedServingTerminal,
} from "./core-replay";
import { noteAttemptRecoveryWithheld, sealRequestAttemptIdentity, recordAttemptCredentialSource } from "../request-log";
import { sealCredentialRefusal } from "../credential-recovery-attempt";
import { credentialRecoveryStatus } from "../request-log-attempt-recovery";
import { releaseProviderRequestSlot, waitForProviderRequestSlot, RequestPacingQueueOverloadError, type ProviderRequestSlot } from "../../providers/request-pacing";
import type { AdapterEventQueue } from "../../adapters/run-turn-queue";
import type { AttemptRecoveryKind } from "../../usage/log";
import { providerFetch } from "./fetch-helpers";
import { assignNativeLogConversationId, normalizeLogConversationId } from "../request-log-conversation";
import { normalizeDeclaredToolName, type AdapterEvent, type EpxProviderContinuationState } from "../../types";
import { adapterFailureFromMessage, SEND_BUDGET_EXHAUSTED_CODE, SPEND_LEDGER_STORAGE_UNAVAILABLE_CODE, type EpxErrorPayload } from "../../lib/errors";
import { SendBudgetExhaustedError, markResponseNonReplayable } from "../../lib/upstream-retry";
import { hasKeyPoolFailover, rotateProviderTransportOn401, rotateProviderTransportOn429 } from "../../providers/key-failover";
import {
  hasEligibleGenericOAuthFailoverTarget,
  isGenericOAuthFailoverEnabled,
  rotateGenericOAuthAccountOn429,
  rotateGenericOAuthAccountOnRefusal,
  failoverAccountSnapshot,
} from "../../oauth/generic-account-failover";
import { isCreditOrBudgetExhaustedRefusal } from "../../lib/credit-budget-refusal";
import { OAuthAccountPausedError, OAuthTokenRefreshBusyError, publicOAuthAuthenticationErrorMessage, type OAuthAccessSnapshot } from "../../oauth/index";
import { tryAlternateAfterTerminalRefresh } from "../../oauth/kiro-terminal-failover";
import { resolveWireProtocolOverride } from "../adapter-resolve";
import { formatErrorResponse, bridgeToResponsesSSE, buildResponseJSON } from "../../bridge";
import { redactSecretString } from "../../lib/redact";
import { adapterFailureFromEvent } from "../../bridge/internal";
import { resolveClientRetryAfter } from "../../lib/retry-after";
import { DEFAULT_STALL_TIMEOUT_SEC, providerStallTimeoutSec, resolveStallTimeoutSec } from "../../stall-timeout";
import { jsonUtf8Bytes } from "../../lib/json-byte-size";
import { isTranslatorBudgetExceededError } from "../../lib/translator-budget";
import {
  guardEmptyCompletionEventStream,
  observeEmptyCompletion,
  emptyCompletionNotice,
} from "./empty-completion-guard";
import { rememberResponseState } from "../../responses/state";
import { trackStreamLifetime } from "../lifecycle";
import { awaitThoughtSignatureDurability } from "../../responses/thought-signature-replay";
import { undeclaredToolCallMessage } from "../responses-undeclared-tool-guard";
import { currentTurnToolBridgeMaps, emptyToolCatalogRefusal, guardEmptyToolCatalogEvents, guardEmptyToolCatalogStream } from "../../lib/empty-tool-catalog";
// LOCAL PATCH (runturn-websearch)
import { planWebSearch } from "../../web-search";
import { runTurnWebSearchInitialParsed, runTurnWebSearchIterationLimit, runTurnWebSearchLoop } from "../../web-search/run-turn-loop";
import { stripReplayedSearchPairs } from "../../web-search/sidecar-search-replay";
import { WEB_SEARCH_TOOL_NAME } from "../../web-search/synthetic-tool";
import { orderDevinMessagesOutput } from "../../claude/devin-output-order";
import { unboundPoolSpendRefusalMessage } from "../workflow-refusal";
import { claudeUsagePreflight } from "../../adapters/claude-cli/usage-admission";
import { responsesHasInstructionImage } from "../../adapters/claude-cli/instruction-images";

// COUPLING: top-level fields route binding or adapters write during a turn;
// mirrored in both directions around iteration-local shallow copies of `parsed`.
const RUNTURN_WS_ROUTE_STATE_KEYS = [
  "_cursorIdentityScope",
  "_cursorConversationId",
  "_cursorClientThreadId",
  "_kiroAuthContext",
  "_zedAuthContext",
  "_providerContinuation",
  "_providerContinuationOwner",
  "_providerContinuationCandidate",
  "_stripReasoningEncryptedContent",
  "_stripNativeCompactionEncryptedContent",
  "_nativeReasoningRetention",
  "_nativeReasoningRetainedAcrossRoute",
  "_dropForeignReasoningItemIds",
  "_reasoningReplayScope",
] as const;

type RunTurnRequestContext = Pick<ResponsesRequestContext, "req" | "options" | "logCtx" | "config">;
type RunTurnRequestState = Pick<
  PreparedResponsesRequest,
  | "parsed"
  | "route"
  | "subagentFallbackSelected"
  | "selectedForwardHeaders"
  | "translatorBudget"
  | "inboundWire"
  | "toolBridgeMaps"
  | "clientToolCatalogRestriction"
  | "rememberKiroDeliveredFinalAnswer"
  | "responseStateOptions"
>;
type RunTurnTransportState = Pick<
  ResponsesTransport,
  | "selectionIsCurrent"
  | "adapterBindings"
  | "runTurnAdapter"
  | "refreshRunTurnAdapter"
  | "replayOAuthCredentialSnapshot"
  | "genericFailoverAccountId"
  | "genericFailovers"
  | "genericFailoverLimit"
  | "applyFailoverSnapshot"
  | "refreshResolvedOAuthSelection"
  | "isOAuth401ReplayProvider"
  | "sentOAuthSnapshot"
  | "resolveSelectionAdapter"
  | "adapter"
  | "noteRoutedAttemptSend"
  | "commitRunTurnAttemptSend"
  | "bindKeyUsageFromBridge"
>;
type RunTurnSidecarState = Pick<ResponsesSidecarAuth, "routedCompaction" | "openAiSidecar">;
type RunTurnResponseEffects = Pick<
  ResponsesEffects,
  | "cancelResponseCompletion"
  | "commitReasoningReplayServingRoute"
  | "continuationStateForResponse"
  | "notifyResponseComplete"
>;
type RunTurnSendBudgetState = Pick<
  ResponsesSendBudget,
  | "adapterDispatchBudget"
  | "noteAdapterPhysicalSend"
  | "noteAdapterRecoveryWithheld"
  | "reserveCredentialHop"
  | "pendingHopPermit"
  | "dispatchSidecarSend"
>;
type RunTurnCompletionPolicy = Pick<ResponsesCompletionPolicy, "emptyCompletionGuardEnabled">;
type RunTurnErrorEvent = Extract<AdapterEvent, { type: "error" }>;
type RunTurnKeyBinding = Extract<NonNullable<ReturnType<RunTurnTransportState["adapterBindings"]["get"]>>, { kind: "api-key" }>;
type RunTurnWebSearchPlan = ReturnType<typeof planWebSearch>;
type RunTurnToolMaps = ReturnType<typeof currentTurnToolBridgeMaps<RunTurnRequestState["toolBridgeMaps"]>>;

interface RunTurnRuntime {
  requestContext: RunTurnRequestContext;
  admissionState: ResponsesAdmissionState;
  requestState: RunTurnRequestState;
  transportState: RunTurnTransportState;
  sidecarState: RunTurnSidecarState;
  responseEffects: RunTurnResponseEffects;
  sendBudgetState: RunTurnSendBudgetState;
  completionPolicy: RunTurnCompletionPolicy;
  wsPlan: RunTurnWebSearchPlan;
  wsFirstParsed: PreparedResponsesRequest["parsed"];
  runTurnAbort: AbortController;
  cleanupRunTurnAbort: () => void;
  releaseSearchProbeLease: () => void;
  devinProducers: Set<AbortController>;
  queue: AdapterEventQueue;
  initialPacingSlot: ProviderRequestSlot;
  failedKeyBindings: WeakMap<RunTurnErrorEvent, RunTurnKeyBinding>;
  failedKeys: Set<string>;
  keyAttemptLimit: number;
  lastKeyFailure: RunTurnErrorEvent | undefined;
  authRecoveryRefusal: Response | undefined;
  oauth401ReplayAttempted: boolean;
  runTurnAttemptSeq: number;
  clientToolCatalog: RunTurnRequestState["clientToolCatalogRestriction"] | undefined;
  toolMaps: RunTurnToolMaps;
  enforceDeclaredToolNames: boolean;
  grokDevinPreflight: boolean;
}

function mirrorRunTurnRouteState(
  source: PreparedResponsesRequest["parsed"],
  target: PreparedResponsesRequest["parsed"],
): void {
  const routeState: Record<string, unknown> = {};
  for (const key of RUNTURN_WS_ROUTE_STATE_KEYS) routeState[key] = source[key];
  Object.assign(target, routeState);
}

function attachPendingPermitCleanup(
  sendBudgetState: RunTurnSendBudgetState,
  pendingPermit: RunTurnSendBudgetState["pendingHopPermit"],
  attemptPromise: Promise<void>,
): void {
  if (!pendingPermit) return;
  const releaseIfUnclaimed = () => {
    if (sendBudgetState.pendingHopPermit !== pendingPermit) return;
    sendBudgetState.pendingHopPermit = undefined;
    pendingPermit.release();
  };
  void attemptPromise.then(releaseIfUnclaimed, releaseIfUnclaimed);
}

function teardownAbortedRunTurn(rt: RunTurnRuntime): void {
  rt.responseEffects.cancelResponseCompletion();
  rt.runTurnAbort.abort();
  rt.queue.close();
  rt.cleanupRunTurnAbort();
  rt.releaseSearchProbeLease();
}

function orderRunTurnMessagesOutput(
  rt: RunTurnRuntime,
  source: AsyncIterable<AdapterEvent>,
): AsyncIterable<AdapterEvent> {
  const { inboundWire, translatorBudget } = rt.requestState;
  if (inboundWire !== "anthropic" || rt.transportState.runTurnAdapter.name !== "devin" || rt.sidecarState.routedCompaction) {
    return source;
  }
  return orderDevinMessagesOutput(source, translatorBudget, rt.runTurnAbort.signal, () => {
    for (const producer of rt.devinProducers) producer.abort();
  });
}

function isRunTurnFailoverArmed(rt: RunTurnRuntime): boolean {
  const { config } = rt.requestContext;
  const { route } = rt.requestState;
  return (
    route.provider.authMode === "oauth"
    || (rt.transportState.runTurnAdapter.name === "qoder" && hasKeyPoolFailover(route.provider))
    || !!(rt.transportState.genericFailoverAccountId && isGenericOAuthFailoverEnabled(config, route.providerName))
  );
}

async function preflightClaudeCliRunTurn(
  requestContext: RunTurnRequestContext,
  requestState: RunTurnRequestState,
  transportState: RunTurnTransportState,
  responseEffects: RunTurnResponseEffects,
  releaseSearchProbeLease: () => void,
): Promise<Response | undefined> {
  if (transportState.runTurnAdapter.name !== "claude-cli") return undefined;
  const { options } = requestContext;
  const { parsed } = requestState;
  if (
    options.chatInstructionImage
    || options.responsesInstructionImage
    || responsesHasInstructionImage(parsed._rawBody)
    || parsed.context.messages.some(message =>
      message.role === "developer"
      && Array.isArray(message.content)
      && message.content.some(part => part.type === "image"),
    )
  ) {
    responseEffects.cancelResponseCompletion();
    releaseSearchProbeLease();
    const refusal = new Response(JSON.stringify({ error: {
      type: "invalid_request_error", code: "unsupported_input_modality", param: null,
      message: "Claude Code CLI does not support images in developer instructions.",
    } }), { status: 400, headers: { "Content-Type": "application/json" } });
    markResponseNonReplayable(refusal);
    return refusal;
  }
  let usage: Awaited<ReturnType<typeof claudeUsagePreflight>>;
  try {
    usage = await claudeUsagePreflight(parsed.modelId);
  } catch (error) {
    // The outer cleanup does not own the sidecar's probe lease: hand it back before rethrowing.
    releaseSearchProbeLease();
    throw error;
  }
  if (usage.state !== "exhausted") return undefined;
  responseEffects.cancelResponseCompletion();
  releaseSearchProbeLease();
  const refusal = new Response(JSON.stringify({ error: {
    type: "rate_limit_error", code: "claude_subscription_cooldown", param: null,
    message: usage.message ?? "Claude subscription usage is exhausted.",
  } }), {
    status: 429,
    headers: {
      "Content-Type": "application/json",
      ...(usage.resetAt ? { "Retry-After": formatClientRetryAfter(Math.max(1, Math.ceil((usage.resetAt - Date.now()) / 1000)))! } : {}),
    },
  });
  markResponseNonReplayable(refusal);
  return refusal;
}

function planRunTurnWebSearch(
  requestContext: RunTurnRequestContext,
  requestState: RunTurnRequestState,
  transportState: RunTurnTransportState,
  sidecarState: RunTurnSidecarState,
  releaseSearchProbeLease: () => void,
): RunTurnWebSearchPlan {
  const { config, options } = requestContext;
  const { parsed, route } = requestState;
  let wsPlan: RunTurnWebSearchPlan;
  try {
    wsPlan = !sidecarState.routedCompaction
      ? planWebSearch(config, parsed, false, route.provider, route.modelId, sidecarState.openAiSidecar, {
          admission: options.admission,
          codexAuthPolicy: options.codexAuthPolicy,
          providerName: route.providerName,
          routedTransport: "runTurn",
        })
      : undefined;
  } catch (error) {
    releaseSearchProbeLease();
    throw error;
  }
  if (!wsPlan) stripReplayedSearchPairs(parsed);
  const iterationSendLimit = transportState.runTurnAdapter.hostedIterationSendLimit;
  if (wsPlan && iterationSendLimit && !options.comboAttempt && !options.comboInitialSend) {
    expandInferenceSearchSendBudget(
      options.sendBudget,
      runTurnWebSearchIterationLimit(wsPlan.maxSearches) * iterationSendLimit,
    );
  }
  return wsPlan;
}

function mapRunTurnAttemptError(rt: RunTurnRuntime, err: unknown): RunTurnErrorEvent {
  const { logCtx } = rt.requestContext;
  if (err instanceof OAuthAccountPausedError) {
    const message = publicOAuthAuthenticationErrorMessage(err);
    rt.authRecoveryRefusal ??= formatErrorResponse(403, "permission_error", message);
    return { type: "error", status: 403, errorType: "permission_error", message };
  }
  const storageRefusal = mapSpendLedgerStorageError(err, logCtx);
  if (storageRefusal) return { type: "error", ...storageRefusal };
  if (err instanceof RequestPacingQueueOverloadError) {
    return {
      type: "error",
      status: 429,
      errorType: "rate_limit_error",
      retryable: true,
      message: err.message,
    };
  }
  if (err instanceof SendBudgetExhaustedError) {
    // A structured terminal prevents SSE clients from seeing an inferred 502 and retrying.
    return {
      type: "error",
      status: 429,
      errorType: "rate_limit_error",
      code: SEND_BUDGET_EXHAUSTED_CODE,
      message: unboundPoolSpendRefusalMessage(logCtx) ?? err.message,
    };
  }
  return {
    type: "error",
    message: err instanceof Error ? err.message : String(err),
  };
}

async function refreshRunTurnSelection(rt: RunTurnRuntime): Promise<boolean> {
  const { logCtx } = rt.requestContext;
  const { parsed, route } = rt.requestState;
  const { selectionIsCurrent, adapterBindings, refreshRunTurnAdapter } = rt.transportState;
  if (selectionIsCurrent(adapterBindings.get(rt.transportState.runTurnAdapter))) return false;
  await refreshRunTurnAdapter(parsed);
  bindRouteReasoningReplayScope({
    parsed,
    providerName: route.providerName,
    provider: route.provider,
    adapterName: rt.transportState.runTurnAdapter.name,
    oauthCredentialSnapshot: rt.transportState.replayOAuthCredentialSnapshot,
  });
  sealRequestAttemptIdentity(logCtx.activeAttempt, logCtx.provider, rt.transportState.runTurnAdapter.name, logCtx.accountLogLabel);
  return true;
}

async function executeRunTurnAttempt(
  rt: RunTurnRuntime,
  targetQueue: AdapterEventQueue,
  recovery?: AttemptRecoveryKind,
  pacingSlotAcquired = false,
  turnParsed: PreparedResponsesRequest["parsed"] = rt.requestState.parsed,
  preacquiredSlot?: ProviderRequestSlot,
): Promise<void> {
  const { options, logCtx } = rt.requestContext;
  const { parsed, route, inboundWire, translatorBudget } = rt.requestState;
  const { adapterBindings } = rt.transportState;
  const { adapterDispatchBudget, noteAdapterPhysicalSend, noteAdapterRecoveryWithheld } = rt.sendBudgetState;
  const { routedCompaction } = rt.sidecarState;

  const attemptSeq = ++rt.runTurnAttemptSeq;
  if (attemptSeq === 1 && options.comboInitialSend) options.comboInitialSend.producerOwned = true;
  let pacingSlot = preacquiredSlot;
  let sentKeyBinding: RunTurnKeyBinding | undefined;
  const emit = (event: AdapterEvent) => {
    if (event.type === "error" && sentKeyBinding) rt.failedKeyBindings.set(event, sentKeyBinding);
    options.onCompactionRecoveryAdapterEvent?.(event);
    targetQueue.push(event);
  };
  let producerAbort = rt.runTurnAbort;
  let cleanupProducerAbort: (() => void) | undefined;
  try {
    if (!pacingSlotAcquired) {
      pacingSlot = await waitForProviderRequestSlot(route.providerName, route.provider, route.modelId, rt.runTurnAbort.signal);
    }
    const selectionChanged = await refreshRunTurnSelection(rt);
    const selectedBinding = adapterBindings.get(rt.transportState.runTurnAdapter);
    if (rt.lastKeyFailure && selectedBinding?.kind === "api-key" && rt.failedKeys.has(selectedBinding.provider.apiKey ?? "")) {
      emit(rt.lastKeyFailure);
      return;
    }
    if (selectionChanged) {
      releaseProviderRequestSlot(pacingSlot);
      pacingSlot = undefined;
      pacingSlot = await waitForProviderRequestSlot(route.providerName, route.provider, route.modelId, rt.runTurnAbort.signal);
    }
    mirrorRunTurnRouteState(parsed, turnParsed);
    const reportsOwnSends = rt.transportState.runTurnAdapter.reportsPhysicalSends === true;
    const credentialReplay = credentialRecoveryStatus(recovery) !== undefined;
    let published = false;
    if (!reportsOwnSends && !credentialReplay) rt.transportState.noteRoutedAttemptSend(logCtx.usageLogInputTokens, recovery);
    const publishAttempt = () => {
      if (published) return;
      rt.transportState.commitRunTurnAttemptSend(turnParsed, recovery);
      published = true;
    };
    const publishReplacement = !reportsOwnSends && credentialReplay ? publishAttempt : undefined;
    const runTurnProviderFetch = providerFetch(
      route.provider,
      options.codexWsRuntimeIdentity,
      {
        providerName: route.providerName,
        modelId: route.modelId,
        pacingSlotAcquired: true,
        pacingSlot,
        turnScopedPacing: true,
        onPhysicalDispatch: publishReplacement,
      },
    );
    if (inboundWire === "anthropic" && rt.transportState.runTurnAdapter.name === "devin" && !routedCompaction) {
      producerAbort = new AbortController();
      cleanupProducerAbort = linkAbortSignal(producerAbort, rt.runTurnAbort.signal);
      rt.devinProducers.add(producerAbort);
    }
    await rt.transportState.runTurnAdapter.runTurn?.(
      turnParsed,
      {
        headers: rt.requestState.selectedForwardHeaders,
        inboundTransport: options.inboundTransport,
        agyAcpUnattendedHttpTurn: options.agyAcpUnattendedHttpTurn,
        abortSignal: producerAbort.signal,
        comboAttempt: options.comboAttempt === true,
        ...(rt.requestState.subagentFallbackSelected ? { subagentFallback: true } : {}),
        ...(options.internalDecisionCall ? { internalDecisionCall: true } : {}),
        translatorBudget,
        ...(logCtx.otlpSpan?.traceparent ? { otlpTraceparent: logCtx.otlpSpan.traceparent } : {}),
        providerFetch: runTurnProviderFetch,
        pacingSlot,
        onGuardedDispatch: publishReplacement,
        ...(adapterDispatchBudget ? { sendBudget: adapterDispatchBudget } : {}),
        onPhysicalSend: send => {
          const binding = adapterBindings.get(rt.transportState.runTurnAdapter);
          if (!sentKeyBinding && binding?.kind === "api-key") sentKeyBinding = binding;
          if (reportsOwnSends) publishAttempt();
          noteAdapterPhysicalSend(logCtx.usageLogInputTokens, send);
        },
        onRecoveryWithheld: noteAdapterRecoveryWithheld,
      },
      emit,
    );
    // Only the latest dispatch may merge adapter-written route state back onto `parsed`
    // so an abandoned 429-rotated attempt cannot overwrite the rotated account's rebind.
    if (attemptSeq === rt.runTurnAttemptSeq) {
      mirrorRunTurnRouteState(turnParsed, parsed);
    }
  } catch (err) {
    emit(mapRunTurnAttemptError(rt, err));
  } finally {
    if (attemptSeq === 1) options.comboInitialSend?.permit.release();
    rt.devinProducers.delete(producerAbort);
    cleanupProducerAbort?.();
    releaseProviderRequestSlot(pacingSlot);
    assignNativeLogConversationId(logCtx, normalizeLogConversationId(parsed._cursorConversationId));
    targetQueue.close();
  }
}

function adoptRunTurnAccount(
  rt: RunTurnRuntime,
  admittedSnapshot: Pick<OAuthAccessSnapshot, "accountId" | "generation">,
): boolean {
  const { config, logCtx } = rt.requestContext;
  const { parsed, route, inboundWire } = rt.requestState;
  parsed._cursorIdentityScope = undefined;
  parsed._cursorConversationId = undefined;
  if (parsed._providerContinuation?.cursor) {
    const { cursor: _discardedCursor, ...otherProviderState } = parsed._providerContinuation;
    parsed._providerContinuation = otherProviderState;
  }
  const rotatedProvider = resolveWireProtocolOverride(
    route.providerName,
    route.modelId,
    route.provider,
    inboundWire,
    route.staticPolicy,
  );
  const rotatedAdapter = rt.transportState.resolveSelectionAdapter(rotatedProvider, config.cacheRetention);
  if (!rotatedAdapter.runTurn) return false;
  rt.transportState.runTurnAdapter = rotatedAdapter;
  bindRouteReasoningReplayScope({
    parsed,
    providerName: route.providerName,
    provider: rotatedProvider,
    adapterName: rotatedAdapter.name,
    oauthCredentialSnapshot: {
      accountId: admittedSnapshot.accountId,
      generation: admittedSnapshot.generation,
    },
    codexAuthContext: rt.admissionState.authCtx,
    forwardHeaders: rt.requestState.selectedForwardHeaders,
  });
  sealRequestAttemptIdentity(logCtx.activeAttempt, logCtx.provider, rotatedAdapter.name, logCtx.accountLogLabel);
  recordAttemptCredentialSource(logCtx.activeAttempt, route.providerName, route.provider, rotatedAdapter.name);
  return true;
}

function refuseLocalAuthRecovery(rt: RunTurnRuntime, error: RunTurnErrorEvent, cause: unknown): boolean {
  const cancelled = rt.runTurnAbort.signal.aborted;
  if (!cancelled && !(cause instanceof OAuthTokenRefreshBusyError) && !(cause instanceof OAuthAccountPausedError)) return false;
  const status = cancelled ? 499 : cause instanceof OAuthTokenRefreshBusyError ? 503 : 403;
  const errorType = cancelled ? "client_cancelled" : status === 503 ? "server_error" : "permission_error";
  const message = cancelled ? "Client cancelled request" : publicOAuthAuthenticationErrorMessage(cause);
  Object.assign(error, { status, errorType, message, code: undefined, retryable: status === 503 });
  rt.authRecoveryRefusal = formatErrorResponse(status, errorType, message, status === 503 ? { retryAfter: "1" } : undefined);
  return true;
}

async function recoverRunTurnAdapterOnPreflight401(rt: RunTurnRuntime, error: RunTurnErrorEvent): Promise<boolean> {
  const { config, logCtx } = rt.requestContext;
  const { route } = rt.requestState;
  const sent = rt.transportState.sentOAuthSnapshot;
  const status = error.status ?? adapterFailureFromMessage(error.message).httpStatus;
  if (status !== 401 || !rt.transportState.isOAuth401ReplayProvider || !sent || rt.oauth401ReplayAttempted) return false;
  rt.oauth401ReplayAttempted = true;
  if (error.usage) rt.transportState.bindKeyUsageFromBridge(error.usage);
  sealCredentialRefusal(logCtx, status, "oauth-401");
  const hop = rt.sendBudgetState.reserveCredentialHop("auth-recovery", `${route.providerName}|${route.modelId}|runturn-oauth-401`);
  if (!hop.allowed) return false;
  try {
    let admitted: OAuthAccessSnapshot | null;
    try {
      admitted = await rt.transportState.applyFailoverSnapshot(await rt.transportState.refreshResolvedOAuthSelection(sent));
    } catch (err) {
      if (refuseLocalAuthRecovery(rt, error, err)) {
        hop.permit?.release();
        return false;
      }
      const alternate = rt.transportState.genericFailovers < rt.transportState.genericFailoverLimit
        ? await tryAlternateAfterTerminalRefresh(config, route.providerName, sent.accountId, sent.generation)
        : null;
      admitted = alternate ? await rt.transportState.applyFailoverSnapshot(alternate) : null;
      if (admitted) rt.transportState.genericFailovers += 1;
      else Object.assign(error, { errorType: "authentication_error", message: publicOAuthAuthenticationErrorMessage(err) });
    }
    if (!admitted || !adoptRunTurnAccount(rt, admitted)) {
      hop.permit?.release();
      return false;
    }
    rt.sendBudgetState.pendingHopPermit = hop.permit;
    return true;
  } catch (err) {
    if (!refuseLocalAuthRecovery(rt, error, err)) {
      Object.assign(error, { errorType: "authentication_error", message: publicOAuthAuthenticationErrorMessage(err) });
    }
    hop.permit?.release();
    return false;
  }
}

async function recoverRunTurnKey(rt: RunTurnRuntime, error: RunTurnErrorEvent): Promise<AttemptRecoveryKind | undefined> {
  const { config, logCtx } = rt.requestContext;
  const { parsed, route } = rt.requestState;
  const binding = rt.failedKeyBindings.get(error);
  if (
    error.apiKeyRecovery !== true
    || (error.status !== 401 && error.status !== 429)
    || !binding
    || rt.runTurnAbort.signal.aborted
    || !hasKeyPoolFailover(route.provider)
    || rt.failedKeys.size >= rt.keyAttemptLimit
  ) return undefined;
  const failed = binding.provider;
  if (!failed.apiKey || !failed._apiKeyAttempt || rt.failedKeys.has(failed.apiKey)) return undefined;
  const recovery: AttemptRecoveryKind = error.status === 401 ? "key-401" : "key-429";
  sealCredentialRefusal(logCtx, error.status, recovery);
  const hop = rt.sendBudgetState.reserveCredentialHop("auth-recovery", `${route.providerName}|${route.modelId}|runturn-key-${error.status}`);
  if (!hop.allowed) return undefined;
  rt.failedKeys.add(failed.apiKey);
  rt.lastKeyFailure = error;
  try {
    const rotate = error.status === 401 ? rotateProviderTransportOn401 : rotateProviderTransportOn429;
    const rotated = rotate(config, route.providerName, failed, {
      attemptedKey: failed.apiKey,
      attemptedSelection: failed._apiKeyAttempt,
      promptCacheKey: parsed.options.promptCacheKey,
    });
    if (!rotated || rt.failedKeys.size >= rt.keyAttemptLimit || rt.failedKeys.has(rotated.apiKey ?? "") || rt.runTurnAbort.signal.aborted) {
      hop.permit?.release();
      return undefined;
    }
    route.provider = rotated;
    const adapter = await rt.transportState.refreshRunTurnAdapter(parsed);
    if (!adapter.runTurn || rt.failedKeys.has(route.provider.apiKey ?? "") || rt.runTurnAbort.signal.aborted) {
      hop.permit?.release();
      return undefined;
    }
    bindRouteReasoningReplayScope({
      parsed,
      providerName: route.providerName,
      provider: route.provider,
      adapterName: adapter.name,
      forwardHeaders: rt.requestState.selectedForwardHeaders,
    });
    sealRequestAttemptIdentity(logCtx.activeAttempt, logCtx.provider, adapter.name, logCtx.accountLogLabel);
    recordAttemptCredentialSource(logCtx.activeAttempt, route.providerName, route.provider, adapter.name);
    rt.sendBudgetState.pendingHopPermit = hop.permit;
    return recovery;
  } catch {
    hop.permit?.release();
    return undefined;
  }
}

async function rotateRunTurnAdapterOnPreflight429(rt: RunTurnRuntime, error: RunTurnErrorEvent): Promise<boolean> {
  const { config, logCtx } = rt.requestContext;
  const { route } = rt.requestState;
  if (error.code === SEND_BUDGET_EXHAUSTED_CODE) return false;
  const status = error.status ?? adapterFailureFromMessage(error.message).httpStatus;
  const isBillingRefusal = (status === 400 || status === 402 || status === 403 || status === 422)
    && isCreditOrBudgetExhaustedRefusal({ status, code: error.code, type: error.errorType, message: error.message });
  if (
    (status !== 429 && !isBillingRefusal)
    || !rt.transportState.genericFailoverAccountId
    || rt.transportState.genericFailovers >= rt.transportState.genericFailoverLimit
    || !isGenericOAuthFailoverEnabled(config, route.providerName)
  ) return false;
  const recoveryKind = isBillingRefusal ? "oauth-account-403" : "oauth-account-429";
  const hop = rt.sendBudgetState.reserveCredentialHop(
    "auth-recovery",
    `${route.providerName}|${route.modelId}|runturn-${recoveryKind}`,
  );
  if (!hop.allowed) {
    if (hasEligibleGenericOAuthFailoverTarget(
      route.providerName, rt.transportState.genericFailoverAccountId, Date.now(), route.modelId,
    )) noteAttemptRecoveryWithheld(logCtx.activeAttempt, "rotation-send-budget");
    return false;
  }
  const nextAccountId = isBillingRefusal
    ? rotateGenericOAuthAccountOnRefusal(
        config, route.providerName, rt.transportState.genericFailoverAccountId, "billing", null, Date.now(), route.modelId,
      )
    : rotateGenericOAuthAccountOn429(
        config, route.providerName, rt.transportState.genericFailoverAccountId, null, Date.now(), route.modelId,
      );
  if (!nextAccountId) {
    hop.permit?.release();
    return false;
  }
  sealCredentialRefusal(logCtx, status, recoveryKind);
  try {
    const snapshot = await failoverAccountSnapshot(route.providerName, nextAccountId);
    rt.transportState.genericFailovers += 1;
    const admittedSnapshot = await rt.transportState.applyFailoverSnapshot(snapshot);
    if (!admittedSnapshot || !adoptRunTurnAccount(rt, admittedSnapshot)) {
      hop.permit?.release();
      return false;
    }
    rt.sendBudgetState.pendingHopPermit = hop.permit;
    return true;
  } catch {
    hop.permit?.release();
    return false;
  }
}

async function recoverRunTurnAdapterOnPreflightError(
  rt: RunTurnRuntime,
  error: RunTurnErrorEvent,
): Promise<AttemptRecoveryKind | undefined> {
  const keyRecovery = await recoverRunTurnKey(rt, error);
  if (keyRecovery) return keyRecovery;
  if (await recoverRunTurnAdapterOnPreflight401(rt, error)) return "oauth-401";
  if (await rotateRunTurnAdapterOnPreflight429(rt, error)) return "oauth-account-429";
  return undefined;
}

function streamAfterRunTurnPreflight(
  rt: RunTurnRuntime,
  initialSource: AsyncIterable<AdapterEvent>,
  replayParsed: PreparedResponsesRequest["parsed"],
  initiallyReplayUnsafe: boolean,
): AsyncIterable<AdapterEvent> {
  return (async function* () {
    let source = initialSource;
    let replayUnsafe = initiallyReplayUnsafe;
    let firstMeaningfulSeen = false;
    while (true) {
      let rotated = false;
      for await (const event of source) {
        if (!firstMeaningfulSeen && event.type === "heartbeat") {
          replayUnsafe ||= event.replayUnsafe === true;
          yield event;
          continue;
        }
        const recovery = !firstMeaningfulSeen && !replayUnsafe && event.type === "error"
          ? await recoverRunTurnAdapterOnPreflightError(rt, event)
          : undefined;
        if (recovery) {
          const retryQueue = createAdapterEventQueue({ onBacklogExceeded: () => rt.runTurnAbort.abort() });
          const pendingPermit = rt.sendBudgetState.pendingHopPermit;
          const retryAttempt = executeRunTurnAttempt(rt, retryQueue, recovery, false, replayParsed);
          attachPendingPermitCleanup(rt.sendBudgetState, pendingPermit, retryAttempt);
          source = retryQueue.stream();
          rotated = true;
          break;
        }
        firstMeaningfulSeen = true;
        yield event;
      }
      if (!rotated) return;
    }
  })();
}

async function preflightRunTurnFailover(
  rt: RunTurnRuntime,
  firstSource: AsyncIterable<AdapterEvent>,
  replayParsed: PreparedResponsesRequest["parsed"] = rt.wsFirstParsed,
  deadlineAt?: number,
): Promise<AsyncIterable<AdapterEvent>> {
  let source = firstSource;
  let latestRetryAttempt: Promise<void> | undefined;
  let deferPendingPermitCleanup = false;
  try {
    while (true) {
      const preflight = await preflightAdapterEvents(source, undefined, {
        ...(deadlineAt === undefined ? {} : { maxWaitMs: deadlineAt - Date.now() }),
        honorReady: replayParsed.stream,
      });
      if (preflight.timedOut) {
        const pendingPermit = rt.sendBudgetState.pendingHopPermit;
        if (pendingPermit && latestRetryAttempt) {
          deferPendingPermitCleanup = true;
          attachPendingPermitCleanup(rt.sendBudgetState, pendingPermit, latestRetryAttempt);
        }
        return streamAfterRunTurnPreflight(rt, preflight.stream, replayParsed, preflight.replayUnsafe);
      }
      if (preflight.ready) return streamAfterRunTurnPreflight(rt, preflight.stream, replayParsed, preflight.replayUnsafe);
      const recovery = preflight.replayUnsafe || !preflight.error
        ? undefined
        : await recoverRunTurnAdapterOnPreflightError(rt, preflight.error);
      if (!recovery) return preflight.stream;
      const retryQueue = createAdapterEventQueue({ onBacklogExceeded: () => rt.runTurnAbort.abort() });
      latestRetryAttempt = executeRunTurnAttempt(rt, retryQueue, recovery, false, replayParsed);
      void latestRetryAttempt;
      source = retryQueue.stream();
    }
  } finally {
    if (!deferPendingPermitCleanup) rt.sendBudgetState.pendingHopPermit = undefined;
  }
}

function dispatchRunTurnSearchIteration(
  rt: RunTurnRuntime,
  iterParsed: PreparedResponsesRequest["parsed"],
): AsyncIterable<AdapterEvent> {
  const iterQueue = createAdapterEventQueue({ onBacklogExceeded: () => rt.runTurnAbort.abort() });
  void executeRunTurnAttempt(rt, iterQueue, undefined, false, iterParsed);
  const stream = iterQueue.stream();
  if (!isRunTurnFailoverArmed(rt)) return orderRunTurnMessagesOutput(rt, stream);
  return orderRunTurnMessagesOutput(rt, (async function* () {
    yield* await preflightRunTurnFailover(rt, stream, iterParsed);
  })());
}

function createRunTurnRetrySource(rt: RunTurnRuntime): AsyncIterable<AdapterEvent> {
  const retryQueue = createAdapterEventQueue({ onBacklogExceeded: () => rt.runTurnAbort.abort() });
  void executeRunTurnAttempt(rt, retryQueue, "empty-completion");
  return orderRunTurnMessagesOutput(rt, retryQueue.stream());
}

function classifyRunTurnUndeclaredFirstTool(rt: RunTurnRuntime, event: AdapterEvent): RunTurnErrorEvent | undefined {
  const { options } = rt.requestContext;
  const zeroOutputLimit = options.comboAttempt
    ? classifyZeroOutputTokenLimit(event, { allowCompactionWithContent: rt.sidecarState.routedCompaction })
    : undefined;
  if (zeroOutputLimit) return zeroOutputLimit;
  if (rt.wsPlan && event.type === "tool_call_start" && event.name === WEB_SEARCH_TOOL_NAME) return undefined;
  const emptyCatalogRefusal = emptyToolCatalogRefusal(event, rt.clientToolCatalog);
  if (emptyCatalogRefusal) return emptyCatalogRefusal;
  if (!rt.enforceDeclaredToolNames || event.type !== "tool_call_start") return undefined;
  const effectiveName = normalizeDeclaredToolName(event.name, rt.toolMaps.declaredToolNames, undefined, rt.toolMaps.bareCustomToolNames);
  if (rt.toolMaps.declaredToolNames.has(effectiveName)) return undefined;
  return {
    type: "error",
    status: 502,
    errorType: "upstream_error",
    message: undeclaredToolCallMessage(),
  };
}

function buildGrokRateLimitResponse(rt: RunTurnRuntime, preflight: AdapterEventPreflight): Response | undefined {
  if (preflight.replayUnsafe || preflight.error?.status !== 429 || preflight.error.code === SEND_BUDGET_EXHAUSTED_CODE) {
    return undefined;
  }
  const { httpStatus, error } = adapterFailureFromEvent(preflight.error);
  rt.transportState.bindKeyUsageFromBridge(preflight.error.usage);
  teardownAbortedRunTurn(rt);
  return formatErrorResponse(httpStatus, error.type, error.message, {
    code: error.code,
    retryAfter: resolveClientRetryAfter({ status: httpStatus, message: error.message }),
  });
}

function buildRunTurnComboFailureResponse(
  errorEvent: RunTurnErrorEvent | undefined,
  storageRefusal: boolean,
  upstreamCode: string | null,
  replayUnsafe: boolean,
): Response {
  const classified = adapterFailureFromEvent(errorEvent ?? {
    type: "error", status: 502, message: "Adapter ended before producing a response",
  });
  const failure = formatErrorResponse(
    storageRefusal ? 503 : classified.httpStatus,
    storageRefusal ? SPEND_LEDGER_STORAGE_UNAVAILABLE_CODE : classified.error.type,
    redactSecretString(classified.error.message),
    { code: classified.error.code, classified: true, upstreamCode },
  );
  if (replayUnsafe) markResponseNonReplayable(failure);
  return failure;
}

function buildWebSearchLoopOptions(rt: RunTurnRuntime, wsPlan: NonNullable<RunTurnWebSearchPlan>) {
  return {
    dispatchSidecarSend: rt.sendBudgetState.dispatchSidecarSend,
    parsed: rt.requestState.parsed,
    plan: wsPlan,
    translatorBudget: rt.requestState.translatorBudget,
    emptyCompletionRetry: rt.completionPolicy.emptyCompletionGuardEnabled,
    forwardProvider: wsPlan.forwardSidecar?.provider,
    forwardHeaders: wsPlan.forwardSidecar?.headers ?? rt.requestState.selectedForwardHeaders,
    ...(wsPlan.exaConfigured ? { exaApiKey: rt.requestContext.config.webSearchSidecar?.exaApiKey } : {}),
    recordSidecarOutcome: wsPlan.forwardSidecar?.recordOutcome,
    abortSignal: rt.runTurnAbort.signal,
    dispatch: (iterParsed: PreparedResponsesRequest["parsed"]) => dispatchRunTurnSearchIteration(rt, iterParsed),
  };
}

async function executeStreamingRunTurn(rt: RunTurnRuntime): Promise<Response> {
  const { config, options, logCtx } = rt.requestContext;
  const { parsed, route, translatorBudget, rememberKiroDeliveredFinalAnswer, responseStateOptions } = rt.requestState;
  const { routedCompaction } = rt.sidecarState;
  const { cancelResponseCompletion, commitReasoningReplayServingRoute, continuationStateForResponse, notifyResponseComplete } = rt.responseEffects;
  const { toolNsMap, declaredToolNames, toolParameterSchemas, freeformToolNames, bareCustomToolNames, toolSearchToolNames } = rt.toolMaps;

  try {
    void executeRunTurnAttempt(rt, rt.queue, undefined, true, rt.wsFirstParsed, rt.initialPacingSlot);
    let eventSource: AsyncIterable<AdapterEvent> = rt.queue.stream();
    const stallTimeoutSec = rt.wsPlan?.stallTimeoutSec ?? providerStallTimeoutSec(config, responsesTimeoutProvider(options, route.provider));
    const keyPoolPreflight = rt.transportState.runTurnAdapter.name === "qoder"
      && route.provider.authMode !== "oauth" && hasKeyPoolFailover(route.provider);
    const preflightDeadlineAt = rt.grokDevinPreflight || keyPoolPreflight
      ? Date.now() + (resolveStallTimeoutSec(stallTimeoutSec) || DEFAULT_STALL_TIMEOUT_SEC) * 1_000
      : undefined;
    if (isRunTurnFailoverArmed(rt)) {
      eventSource = await preflightRunTurnFailover(rt, eventSource, rt.wsFirstParsed, preflightDeadlineAt);
    }
    if (rt.authRecoveryRefusal) {
      teardownAbortedRunTurn(rt);
      return rt.authRecoveryRefusal;
    }
    if (rt.grokDevinPreflight) {
      const preflight = await preflightAdapterEvents(eventSource, undefined, {
        maxWaitMs: (preflightDeadlineAt ?? Date.now()) - Date.now(),
      });
      eventSource = preflight.stream;
      const refusal = buildGrokRateLimitResponse(rt, preflight);
      if (refusal) return refusal;
    }
    if (options.comboAttempt) {
      const preflight = await preflightAdapterEvents(
        eventSource,
        event => classifyRunTurnUndeclaredFirstTool(rt, event),
        { honorReady: false, bufferCompaction: routedCompaction, maxReasoningHoldMs: DEFAULT_MAX_REASONING_HOLD_MS },
      );
      if (preflight.error || preflight.empty) {
        if (preflight.error?.usage) rt.transportState.bindKeyUsageFromBridge(preflight.error.usage);
        rt.runTurnAbort.abort();
        rt.queue.close();
        const failure = buildRunTurnComboFailureResponse(
          preflight.error,
          preflight.error?.code === SPEND_LEDGER_STORAGE_UNAVAILABLE_CODE,
          preflight.error?.code ?? null,
          preflight.replayUnsafe,
        );
        rt.releaseSearchProbeLease();
        return failure;
      }
      eventSource = preflight.stream;
    }
    eventSource = orderRunTurnMessagesOutput(rt, eventSource);
    if (rt.wsPlan) {
      eventSource = runTurnWebSearchLoop(eventSource, buildWebSearchLoopOptions(rt, rt.wsPlan));
    }
    const guardedSource = rt.completionPolicy.emptyCompletionGuardEnabled && !rt.wsPlan
      ? guardEmptyCompletionEventStream({
          firstEvents: eventSource,
          continuation: () => createRunTurnRetrySource(rt),
        })
      : observeEmptyCompletion(eventSource, () => {
          console.warn(emptyCompletionNotice(route.providerName, route.modelId));
        });
    const sseStream = bridgeToResponsesSSE(
      guardEmptyToolCatalogStream(guardedSource, rt.clientToolCatalog, translatorBudget),
      parsed._responseModelId ?? parsed.modelId,
      toolNsMap,
      freeformToolNames,
      toolSearchToolNames,
      () => {
        cancelResponseCompletion();
        rt.runTurnAbort.abort();
        rt.queue.close();
      },
      2_000,
      {
        translatorBudget,
        proxyErrorContext: logCtx,
        replayCacheScope: parsed._reasoningReplayScope,
        ...(options.forceEmptyResponseId ? { responseId: "" } : {}),
        stallTimeoutSec,
        hideThinkingSummary: parsed.options.hideThinkingSummary,
        chatRawReasoningVisible: options.chatRawReasoningVisible,
        hideRawReasoning: parsed.options.hideRawReasoning,
        rawReasoningAsSummary: parsed.options.rawReasoningAsSummary,
        declaredToolNames,
        bareCustomToolNames,
        enforceDeclaredToolNames: rt.enforceDeclaredToolNames,
        terminalRefusalAsFailed: rt.enforceDeclaredToolNames,
        escapeMemoryCitationTags: rt.enforceDeclaredToolNames,
        toolParameterSchemas,
        ...(options.onFirstOutput ? { onFirstOutput: options.onFirstOutput } : {}),
        ...(routedCompaction ? { compaction: true, compactionRetention: parsed._compactionRetention } : {}),
        completeOnMaxOutputTokens: config.completeOnMaxOutputTokens === true && rt.enforceDeclaredToolNames,
        textFormat: parsed.options.textFormat,
        ...(logCtx.surface === "grok" ? { heartbeatStyle: "comment" as const } : {}),
        onUsage: usage => {
          rt.transportState.bindKeyUsageFromBridge(usage);
        },
        onCompletedResponse: (response: Record<string, unknown>, providerState?: EpxProviderContinuationState) => {
          commitReasoningReplayServingRoute();
          rememberKiroDeliveredFinalAnswer(rt.transportState.adapter.name, response);
          if (!routedCompaction) {
            rememberResponseState(
              parsed._rawBody,
              response,
              continuationStateForResponse(providerState),
              {
                ...responseStateOptions(adapterNeedsForcedContinuation(rt.transportState.adapter.name)),
                retainForToolContinuation: adapterNeedsToolCallContinuation(rt.transportState.adapter.name),
              },
            );
          }
          notifyResponseComplete(response);
        },
      },
    );
    const bridgeTurnAc = new AbortController();
    const trackedSse = trackStreamLifetime(sseStream, bridgeTurnAc, rt.releaseSearchProbeLease, options.turnAdmissionLease);
    const response = new Response(trackedSse, {
      headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", "Connection": "keep-alive", "X-Accel-Buffering": "no" },
    });
    runTurnAdapterSseResponses.add(response);
    return response;
  } catch (error) {
    rt.releaseSearchProbeLease();
    throw error;
  }
}

function classifyBufferedComboFailure(rt: RunTurnRuntime, events: AdapterEvent[]): Response | undefined {
  if (!rt.requestContext.options.comboAttempt) return undefined;
  const firstMeaningfulIndex = events.findIndex(event => event.type !== "heartbeat");
  const firstMeaningful = firstMeaningfulIndex === -1 ? undefined : events[firstMeaningfulIndex];
  const replayUnsafe = events.some(event => event.type === "heartbeat" && event.replayUnsafe === true);
  const sawContent = events.some(isContentEvent);
  const terminalEvent = [...events].reverse().find(event => event.type === "done" || event.type === "incomplete");
  const zeroOutputLimit = (!sawContent || rt.sidecarState.routedCompaction) && terminalEvent
    ? classifyZeroOutputTokenLimit(terminalEvent, { allowCompactionWithContent: rt.sidecarState.routedCompaction })
    : undefined;
  const classifiedError = !replayUnsafe
    ? (zeroOutputLimit ?? (firstMeaningful ? classifyRunTurnUndeclaredFirstTool(rt, firstMeaningful) : undefined))
    : undefined;
  if (firstMeaningful && firstMeaningful.type !== "error" && !classifiedError) return undefined;
  if (classifiedError?.usage) rt.transportState.bindKeyUsageFromBridge(classifiedError.usage);
  const errorEvent = classifiedError ?? (firstMeaningful?.type === "error" ? firstMeaningful : undefined);
  const storageRefusal = firstMeaningful?.type === "error" && firstMeaningful.code === SPEND_LEDGER_STORAGE_UNAVAILABLE_CODE;
  const upstreamCode = classifiedError?.code ?? (firstMeaningful?.type === "error" ? firstMeaningful.code : null) ?? null;
  return buildRunTurnComboFailureResponse(errorEvent, storageRefusal, upstreamCode, replayUnsafe);
}

async function executeBufferedRunTurn(rt: RunTurnRuntime): Promise<Response> {
  const { config, options } = rt.requestContext;
  const { parsed, translatorBudget, rememberKiroDeliveredFinalAnswer, responseStateOptions } = rt.requestState;
  const { routedCompaction } = rt.sidecarState;
  const { commitReasoningReplayServingRoute, continuationStateForResponse, notifyResponseComplete } = rt.responseEffects;
  const { toolNsMap, declaredToolNames, toolParameterSchemas, freeformToolNames, bareCustomToolNames, toolSearchToolNames } = rt.toolMaps;

  try {
    await executeRunTurnAttempt(rt, rt.queue, undefined, true, rt.wsFirstParsed, rt.initialPacingSlot);
    const firstAttemptEvents = await rt.queue.collect();
    let runTurnEvents: AdapterEvent[] = firstAttemptEvents;
    if (isRunTurnFailoverArmed(rt)) {
      runTurnEvents = [];
      for await (const event of await preflightRunTurnFailover(
        rt,
        (async function* () { yield* firstAttemptEvents; })(),
      )) runTurnEvents.push(event);
    }
    if (rt.authRecoveryRefusal) {
      teardownAbortedRunTurn(rt);
      return rt.authRecoveryRefusal;
    }
    if (rt.grokDevinPreflight) {
      const preflight = await preflightAdapterEvents(
        (async function* () { yield* runTurnEvents; })(), undefined, { honorReady: false },
      );
      const refusal = buildGrokRateLimitResponse(rt, preflight);
      if (refusal) return refusal;
    }
    let events: AdapterEvent[];
    if (rt.completionPolicy.emptyCompletionGuardEnabled && !rt.wsPlan) {
      events = [];
      for await (const event of guardEmptyCompletionEventStream({
        firstEvents: (async function* () { yield* runTurnEvents; })(),
        continuation: () => createRunTurnRetrySource(rt),
      })) events.push(event);
    } else {
      events = runTurnEvents;
    }
    let searchOutputBytes = 0;
    try {
      if (rt.wsPlan) {
        const searched: AdapterEvent[] = [];
        let retainedReplayUnsafe = false;
        for await (const event of runTurnWebSearchLoop(
          (async function* () { yield* events; })(),
          buildWebSearchLoopOptions(rt, rt.wsPlan),
        )) {
          if (event.type === "heartbeat") {
            if (!event.replayUnsafe || retainedReplayUnsafe) continue;
            retainedReplayUnsafe = true;
          }
          if (event.type === "error" && event.code === "translation_buffer_limit") rt.runTurnAbort.abort();
          const bytes = jsonUtf8Bytes(event) + 1;
          translatorBudget.chargeRetained(bytes, { kind: "retained_collectors" });
          searchOutputBytes += bytes;
          searched.push(event);
        }
        events = searched;
      }
      events = guardEmptyToolCatalogEvents(events, rt.clientToolCatalog, translatorBudget);
      const comboFailure = classifyBufferedComboFailure(rt, events);
      if (comboFailure) return comboFailure;
      let providerState: EpxProviderContinuationState | undefined;
      const json = buildResponseJSON(events, parsed._responseModelId ?? parsed.modelId, {
        translatorBudget,
        replayCacheScope: parsed._reasoningReplayScope,
        hideThinkingSummary: parsed.options.hideThinkingSummary,
        chatRawReasoningVisible: options.chatRawReasoningVisible,
        hideRawReasoning: parsed.options.hideRawReasoning,
        rawReasoningAsSummary: parsed.options.rawReasoningAsSummary,
        toolNsMap,
        declaredToolNames,
        enforceDeclaredToolNames: rt.enforceDeclaredToolNames,
        escapeMemoryCitationTags: rt.enforceDeclaredToolNames,
        toolParameterSchemas,
        freeformToolNames,
        bareCustomToolNames,
        toolSearchToolNames,
        ...(routedCompaction ? { compaction: true, compactionRetention: parsed._compactionRetention } : {}),
        completeOnMaxOutputTokens: config.completeOnMaxOutputTokens === true && rt.enforceDeclaredToolNames,
        textFormat: parsed.options.textFormat,
        onProviderState: state => { providerState = state; },
        onUsage: usage => {
          rt.transportState.bindKeyUsageFromBridge(usage);
        },
      });
      if (!routedCompaction) {
        rememberKiroDeliveredFinalAnswer(rt.transportState.adapter.name, json);
        rememberResponseState(
          parsed._rawBody,
          json,
          continuationStateForResponse(providerState),
          {
            ...responseStateOptions(adapterNeedsForcedContinuation(rt.transportState.adapter.name)),
            retainForToolContinuation: adapterNeedsToolCallContinuation(rt.transportState.adapter.name),
          },
        );
      }
      await awaitThoughtSignatureDurability();
      if (adapterResponseReachedServingTerminal(events, json)) {
        commitReasoningReplayServingRoute();
      }
      notifyResponseComplete(json);
      const response = new Response(JSON.stringify(json), {
        status: (json.error as EpxErrorPayload | undefined)?.code === SPEND_LEDGER_STORAGE_UNAVAILABLE_CODE ? 503 : 200,
        headers: { "Content-Type": "application/json" },
      });
      runTurnAdapterSseResponses.add(response);
      return response;
    } catch (error) {
      if (!isTranslatorBudgetExceededError(error)) throw error;
      rt.runTurnAbort.abort();
      return formatErrorResponse(502, "upstream_error", "upstream translation buffer exceeded the safe limit", {
        code: "translation_buffer_limit",
      });
    } finally {
      translatorBudget.releaseRetained(searchOutputBytes, { kind: "retained_collectors" });
    }
  } finally {
    rt.releaseSearchProbeLease();
  }
}

/** One responsibility of the Responses request pipeline; state owners are explicit. */
export async function executeResponsesRunTurn(
  requestContext: RunTurnRequestContext,
  admissionState: ResponsesAdmissionState,
  requestState: RunTurnRequestState,
  transportState: RunTurnTransportState,
  sidecarState: RunTurnSidecarState,
  responseEffects: RunTurnResponseEffects,
  sendBudgetState: RunTurnSendBudgetState,
  completionPolicy: RunTurnCompletionPolicy,
): Promise<Response> {
  const { req, options, logCtx } = requestContext;
  const { parsed, route, inboundWire, toolBridgeMaps } = requestState;
  const releaseSearchProbeLease = (): void => {
    sidecarState.openAiSidecar?.releaseProbeLease?.();
  };

  const claudeCliRefusal = await preflightClaudeCliRunTurn(
    requestContext, requestState, transportState, responseEffects, releaseSearchProbeLease,
  );
  if (claudeCliRefusal) return claudeCliRefusal;

  const wsPlan = planRunTurnWebSearch(requestContext, requestState, transportState, sidecarState, releaseSearchProbeLease);
  const runTurnAbort = new AbortController();
  const cleanupRequestAbort = linkAbortSignal(runTurnAbort, req.signal);
  const cleanupOptionAbort = linkAbortSignal(runTurnAbort, options.abortSignal);
  const cleanupRunTurnAbort = (): void => { cleanupRequestAbort(); cleanupOptionAbort(); };
  const queue = createAdapterEventQueue({ onBacklogExceeded: () => runTurnAbort.abort() });

  let initialPacingSlot: ProviderRequestSlot;
  try {
    initialPacingSlot = await waitForProviderRequestSlot(route.providerName, route.provider, route.modelId, runTurnAbort.signal);
  } catch (error) {
    cleanupRunTurnAbort();
    queue.close();
    releaseSearchProbeLease();
    throw error;
  }

  const clientToolCatalog = requestState.clientToolCatalogRestriction && route.provider.authMode !== "forward"
    ? requestState.clientToolCatalogRestriction
    : undefined;
  const runtime: RunTurnRuntime = {
    requestContext,
    admissionState,
    requestState,
    transportState,
    sidecarState,
    responseEffects,
    sendBudgetState,
    completionPolicy,
    wsPlan,
    wsFirstParsed: wsPlan ? runTurnWebSearchInitialParsed(parsed) : parsed,
    runTurnAbort,
    cleanupRunTurnAbort,
    releaseSearchProbeLease,
    devinProducers: new Set<AbortController>(),
    queue,
    initialPacingSlot,
    failedKeyBindings: new WeakMap<RunTurnErrorEvent, RunTurnKeyBinding>(),
    failedKeys: new Set<string>(),
    keyAttemptLimit: route.provider.apiKeyPool?.length ?? 0,
    lastKeyFailure: undefined,
    authRecoveryRefusal: undefined,
    oauth401ReplayAttempted: false,
    runTurnAttemptSeq: 0,
    clientToolCatalog,
    toolMaps: currentTurnToolBridgeMaps(toolBridgeMaps, clientToolCatalog),
    enforceDeclaredToolNames: inboundWire !== "chat" && inboundWire !== "anthropic",
    grokDevinPreflight: !options.comboAttempt && logCtx.surface === "grok" && inboundWire === "responses"
      && transportState.runTurnAdapter.name === "devin",
  };

  return parsed.stream
    ? executeStreamingRunTurn(runtime)
    : executeBufferedRunTurn(runtime);
}
