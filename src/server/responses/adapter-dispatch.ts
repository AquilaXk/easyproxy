import { projectLocalModelRefusalLog, recordUpstreamProviderErrorDetail } from "../request-log-failure-detail";
import { providerAffinityGenerationIsCurrent } from "../../providers/api-key-selection";
import { clientFacingModelText } from "../../lib/error-destination";
import { createAnthropicImageRecovery, recoverAdapterImageContext, retainAdapterFailureResponse } from "./image-context-recovery";
import { responsesSpendTarget } from "./request-spend-target";
import { bindAdapterResponseSpend } from "./request-spend";
import { markProxyError, isProxyError } from "../../lib/client-error-body";
import { adapterBuildRefusal } from "./passthrough-build-error";
import { createAutoPauseRefreshErrorMapper, recoverAutoPausedAccount } from "./account-auto-pause-recovery";
import { wasAccountAutoPaused } from "../../oauth/account-auto-pause";
import { effectiveAccountAutoPause } from "../../config/account-auto-pause-revisions";
import { bindAnthropicRejectionResponse } from "../../adapters/anthropic-rejection-memo";
import { hostedAdvisorCredentials } from "../../adapters/anthropic/advisor-tool";
import { deferPhysicalSendReporter } from "./deferred-send-reporter";
import { spendLedgerStorageErrorResponse } from "./spend-storage-error";
import { authorizeResendForRecovery } from "../../lib/request-resend-gate";
import { ambiguousResendAllowanceFor, selfContainedResponsesBody } from "./reset-replay";
import { transientSendCapFor, type ResponsesSendBudget } from "./request-send-budget";
import { CODEX_TEXT_GUARDED_BUDGET_POLICY } from "../../lib/request-execution-budget";
import { sanitizeNonReplayableUpstreamError } from "./non-replayable-error";
import { isLocalUpstream } from "../../lib/local-upstream";
import { providerConnectTimeoutMs, providerStallTimeoutSec, resolveConnectTimeoutMs, resolveStallTimeoutMs } from "../../stall-timeout";
import { responsesTimeoutProvider, type ResponsesRequestContext, type ResponsesAdmissionState } from "./core-options";
import type { PreparedResponsesRequest } from "./request-prepare";
import type { ResponsesTransport } from "./request-transport";
import type { ResponsesEffects } from "./response-effects";
import { linkAbortSignal } from "./core-lifetime";
import type { AdapterRequest } from "../../adapters/base";
import { formatErrorResponse } from "../../bridge";
import {
  recordAdapterReasoning,
  recordAdapterTier,
  sealRequestAttemptIdentity,
  recordAttemptCredentialSource,
} from "../request-log";
import { credentialRecoveryStatus } from "../request-log-attempt-recovery";
import { anthropicPoolCooldownResponse, clientCancelledResponse, readDisplaySafeErrorText } from "./core-errors";
import { isTranslatorBudgetExceededError } from "../../lib/translator-budget";
import { redactSecretString } from "../../lib/redact";
import { readCreditOrBudgetExhaustedResponse } from "../../lib/credit-budget-refusal";
import { rewriteUpstreamPolicyRefusal } from "./policy-refusal";
import { HostedAdvisorSpendRefusal } from "./policy-request-scope";
import { withProviderRequestSlot } from "../../providers/request-pacing";
import { providerFetch, fetchWithHeaderTimeout, safeHostLabel } from "./fetch-helpers";
import { isAnthropicBillingKeyPool } from "../../providers/anthropic-billing-recovery";
import {
  transientRetryPolicyFor,
  resetReplayPolicyFor,
  rateLimitRetryPolicyFor,
  rateLimitRetryDelayMs,
} from "../../providers/key-failover";
import {
  fetchWithTransientRetry,
  fetchWithResetRetry,
  isNonReplayableResponse,
  isSameTargetRetryHold,
  applyUpstreamRecoveryInit,
  SendBudgetExhaustedError,
  errorDestinationLabel,
  UpstreamRetryEvidenceError,
  prepareSameTarget429Wait,
  RESET_RETRY_MAX_ATTEMPTS,
} from "../../lib/upstream-retry";
import { describeUpstreamConnectFailure } from "./upstream-error";
import { createProviderOfflineResendWait } from "../../lib/offline-resend";
import type { OpaqueBlobRecoveryGuard } from "./core-opaque-recovery";
import type { AttemptRecoveryKind } from "../../usage/log";
import { publicOAuthErrorPresentation, OAuthAccountPausedError, OAuthLoginRequiredError, publicOAuthAuthenticationErrorMessage } from "../../oauth";
import { classifyKiroRefusal } from "../../adapters/kiro-refusal";
import { normalizeFinalKiroHttpError } from "../../adapters/kiro-retry";
import { noteKiroMonthlyRefusal } from "../../providers/kiro-usage";
import { persistKiroAccountState } from "../../providers/kiro-account-state-disk";
import { isXaiGrokOAuth, isXaiLegacyPrivacyError, xaiPrivacyModeRefusal } from "../../providers/xai-privacy-mode";
import { isXaiResponsesDestination } from "../../providers/xai-transport";
import { resolveWireProtocolOverride } from "../adapter-resolve";
import { bindRouteReasoningReplayScope } from "./core-replay";
import { AnthropicAccountCooldownError } from "../../oauth/anthropic-routing";
import {
  isGenericOAuthFailoverEnabled,
  rotateGenericOAuthAccountOn429,
  rotateGenericOAuthAccountOnRefusal,
  quarantineKiroSuspendedAccount,
  failoverAccountSnapshot,
} from "../../oauth/generic-account-failover";
import {
  attemptOpaqueBlobRecovery,
  anthropicFastRefused,
} from "./core-opaque-recovery";
import { createAnthropicThinkingRecovery } from "./anthropic-thinking-recovery";
import { consumeComboFailure } from "./core-combo-failure";
import { streamingContextOverflowResponse, jsonContextOverflowResponse, lateAttributionLimitResponse } from "./context-overflow";
import { OllamaLateAttributionBudgetError } from "../../adapters/ollama-native";
import { cancelBodyOnAbort } from "../../lib/abort";
import { createCodexAuthDispatchGuard, releaseCodexAuthContextProbeLease, unwrapUpstreamRetryEvidenceError } from "../../codex/auth-context";
import { isCanonicalOpenAiForwardProvider } from "../../providers/openai-tiers";
import { mapCodexAuthContextErrorToResponse } from "./codex-auth-error";
import { chargeWorkflowSends } from "../../lib/workflow-budget";
import { hasWorkflowSendObserver } from "../../lib/request-execution-budget";
import { adapterSendBudgetRefusal } from "../workflow-refusal";
import { AdmissionModelDeniedError, admissionModelDeniedResponse, projectAdmissionModelDeniedLog } from "../admission-model-scope";
import { rejectAnthropicPerMessageEffort } from "../../adapters/anthropic/per-message-effort";
import {
  recoverAnthropicBillingKeyPool,
  recoverApiKeyPool401,
  recoverApiKeyPool429,
  type KeyPoolRecoveryContext,
} from "./adapter-key-pool-recovery";
import {
  recoverAnthropicOAuthPool,
  recoverOAuth401Replay,
  type OAuthRecoveryContext,
} from "./adapter-oauth-recovery";
import {
  buildAdapterLocalTerminalResponse,
  formatAdapterTerminalUpstreamErrorResponse,
  hasOutboundFlexServiceTier,
  isFlexUnavailableRefusal,
  retryAdapterImageTier,
  retryConsoleGoUploadRejection,
  retryReasoningEffortDowngrade,
  stripFlexServiceTierForStandardRetry,
} from "./adapter-terminal-recovery";

type AdapterRequestContext = Pick<ResponsesRequestContext, "options" | "config" | "logCtx" | "req">;
type AdapterRequestState = Pick<
  PreparedResponsesRequest,
  | "parsed"
  | "toolBridgeMaps"
  | "translatorBudget"
  | "completedToolBlocks"
  | "selectedForwardHeaders"
  | "route"
  | "inboundWire"
  | "clientRequestedStream"
  | "subagentQuotaFailureModel"
  | "subagentFallbackAccountId"
>;
type AdapterTransportState = Pick<
  ResponsesTransport,
  | "activeAdapter"
  | "adapter"
  | "pinAnthropicImageRecovery"
  | "sameTargetRequest"
  | "sameTargetParsed"
  | "sameTargetToken"
  | "transportToken"
  | "oauthDispatch"
  | "recoverAutoPausedSelection"
  | "imageTierBias"
  | "oauth401ReplayAttempted"
  | "isOAuth401ReplayProvider"
  | "sentOAuthSnapshot"
  | "refreshResolvedOAuthSelection"
  | "replayOAuthCredentialSnapshot"
  | "invalidateSameTargetRequest"
  | "resolveSelectionAdapter"
  | "resolveCopilotSelection"
  | "copilotRefusalResponse"
  | "anthropicInstance"
  | "currentAnthropicRouteDecision"
  | "anthropicRouteDecision"
  | "anthropicPoolAccountId"
  | "anthropicPoolFailovers"
  | "anthropicSessionKey"
  | "commitResolvedOAuthSelection"
  | "genericFailoverAccountId"
  | "genericFailovers"
  | "genericFailoverLimit"
  | "anthropicFailoverLimit"
  | "applyFailoverSnapshot"
  | "noteRoutedAttemptSend"
  | "attemptSendDeferred"
  | "deferPhysicalAttribution"
  | "commitAdapterAttemptSend"
  | "createCredentialReplayAttempt"
  | "credentialReplayHandoff"
>;
type AdapterResponseEffects = Pick<ResponsesEffects, "cancelResponseCompletion" | "notifyResponseComplete" | "refreshRequestToolAliases">;
type AdapterSendBudgetState = Pick<
  ResponsesSendBudget,
  | "adapterSendBudget"
  | "adapterDispatchBudget"
  | "noteAdapterPhysicalSend"
  | "noteAdapterRecoveryWithheld"
  | "imageRecoverySendReporter"
  | "remainingTransientSendBudget"
  | "transientSendReporter"
  | "recoverySendAllowance"
  | "recoveryClassFor"
  | "sendBudgetExhausted"
  | "reserveCredentialHop"
  | "pendingHopPermit"
  | "workflowRootId"
  | "claimAmbiguousResend"
  | "sendsUsed"
  | "targetSendsUsed"
  | "compactHandoffSendCeiling"
  | "initialSendAllowance"
  | "noteInitialDispatch"
>;
type CredentialReplay = ReturnType<AdapterTransportState["createCredentialReplayAttempt"]>;
type RebuildAndRefetchFn = (
  recovery: AttemptRecoveryKind,
  onDispatch?: () => void,
  preserveFailureResponse?: Response,
  staged?: CredentialReplay,
) => Promise<Response | { failed: Response }>;
type RecoveryOutcome =
  | { kind: "noop" }
  | { kind: "continue"; response: Response }
  | { kind: "break"; response: Response }
  | { kind: "return"; response: Response };

interface AdapterDispatchRuntime {
  requestContext: AdapterRequestContext;
  admissionState: ResponsesAdmissionState;
  requestState: AdapterRequestState;
  transportState: AdapterTransportState;
  responseEffects: AdapterResponseEffects;
  sendBudgetState: AdapterSendBudgetState;
  upstream: AbortController;
  cleanupUpstreamAbort: () => void;
  connectTimeoutMs: () => number | undefined;
  connectMs: number;
  sendConnectMs: () => number;
  claimPreHeaderResend: () => boolean;
  resolveRotatedCopilotSelection: (provider?: AdapterRequestState["route"]["provider"]) => Promise<Response | undefined>;
  imageRecovery: ReturnType<typeof createAnthropicImageRecovery> | undefined;
  autoPauseEnabled: boolean;
  billingPoolRequest: boolean;
  shouldDeferGenericSend: (request: AdapterRequest) => boolean;
  recoveryFlags: { billingRecoveryActive: boolean; oauth401ReplayAttempted: boolean };
  reserveCompactRetrySpend: () => boolean;
  callerBoundedBudget: boolean;
  genericRefetchCountsSends: () => boolean;
  responseRef: { current: Response };
  retainFailureResponse: () => Promise<Response>;
  rateLimitPolicy: ReturnType<typeof rateLimitRetryPolicyFor>;
  rateLimitState: { retries: number };
  thinkingSignatureRecovery: ReturnType<typeof createAnthropicThinkingRecovery>;
  opaqueBlobRecoveryGuard: OpaqueBlobRecoveryGuard;
  rebuildAndRefetch: RebuildAndRefetchFn;
}

function mapAdapterDispatchFailure(
  rt: Pick<AdapterDispatchRuntime, "requestContext" | "admissionState" | "requestState" | "sendBudgetState" | "upstream" | "cleanupUpstreamAbort" | "connectMs">,
  err: unknown,
): Response {
  const { options, logCtx } = rt.requestContext;
  const { route } = rt.requestState;
  rt.cleanupUpstreamAbort();
  rt.upstream.abort();
  if (options.abortSignal?.aborted) return clientCancelledResponse();
  const storageRefusal = spendLedgerStorageErrorResponse(err, logCtx);
  if (storageRefusal) {
    releaseCodexAuthContextProbeLease(rt.admissionState.authCtx);
    return storageRefusal;
  }
  const refusal = err instanceof UpstreamRetryEvidenceError ? err.cause : err;
  if (refusal instanceof HostedAdvisorSpendRefusal) return refusal.response();
  if (refusal instanceof AdmissionModelDeniedError) {
    releaseCodexAuthContextProbeLease(rt.admissionState.authCtx);
    return admissionModelDeniedResponse(projectAdmissionModelDeniedLog(refusal, logCtx));
  }
  const codexRefusal = mapCodexAuthContextErrorToResponse(unwrapUpstreamRetryEvidenceError(err), {
    now: Date.now(),
    accountSelector: route.codexAccountNamespace,
  });
  if (codexRefusal) {
    releaseCodexAuthContextProbeLease(rt.admissionState.authCtx);
    return codexRefusal;
  }
  if (refusal instanceof OAuthAccountPausedError) {
    return markProxyError(formatErrorResponse(403, "permission_error", publicOAuthAuthenticationErrorMessage(refusal)), publicOAuthErrorPresentation(refusal));
  }
  if (refusal instanceof OAuthLoginRequiredError) {
    return markProxyError(formatErrorResponse(401, "authentication_error", publicOAuthAuthenticationErrorMessage(refusal)), publicOAuthErrorPresentation(refusal));
  }
  if (refusal instanceof AnthropicAccountCooldownError) {
    return anthropicPoolCooldownResponse(refusal, { comboAttempt: options.comboAttempt, logCtx });
  }
  if (err instanceof SendBudgetExhaustedError) {
    return adapterSendBudgetRefusal(logCtx, rt.sendBudgetState.workflowRootId, err.message);
  }
  return formatErrorResponse(502, "upstream_error", describeUpstreamConnectFailure(err, rt.connectMs));
}

async function buildInitialAdapterRequest(
  requestContext: AdapterRequestContext,
  admissionState: ResponsesAdmissionState,
  requestState: AdapterRequestState,
  transportState: AdapterTransportState,
  responseEffects: AdapterResponseEffects,
  upstream: AbortController,
  cleanupUpstreamAbort: () => void,
  handoffReplay: AdapterTransportState["credentialReplayHandoff"],
): Promise<{ builtInitialRequest: AdapterRequest; inputTokenEstimate: number | undefined } | Response> {
  const { options, logCtx } = requestContext;
  const { parsed, route, translatorBudget } = requestState;
  let initialRequest: AdapterRequest | undefined;
  try {
    initialRequest = await transportState.activeAdapter.buildRequest(parsed, {
      headers: requestState.selectedForwardHeaders,
      completedToolBlocks: requestState.completedToolBlocks,
      providerName: route.providerName,
      translatorBudget,
      abortSignal: upstream.signal,
      ...(logCtx.otlpSpan?.traceparent ? { otlpTraceparent: logCtx.otlpSpan.traceparent } : {}),
    });
    responseEffects.refreshRequestToolAliases(initialRequest);
    if (!handoffReplay && !transportState.activeAdapter.fetchResponse) {
      recordAdapterReasoning(logCtx, initialRequest);
      recordAdapterTier(logCtx, initialRequest);
    }
    const inputTokenEstimate = typeof initialRequest.usageLog?.inputTokens === "number"
      ? initialRequest.usageLog.inputTokens
      : undefined;
    if (!handoffReplay && inputTokenEstimate !== undefined) logCtx.usageLogInputTokens = inputTokenEstimate;
    return { builtInitialRequest: initialRequest, inputTokenEstimate };
  } catch (err) {
    initialRequest?.releaseBodyObservation?.();
    cleanupUpstreamAbort();
    upstream.abort();
    if (options.abortSignal?.aborted) return clientCancelledResponse();
    if (err instanceof OllamaLateAttributionBudgetError) return lateAttributionLimitResponse();
    if (isTranslatorBudgetExceededError(err)) {
      return formatErrorResponse(413, "request_too_large", "request translation buffer exceeded the safe limit", {
        code: "translation_buffer_limit",
      });
    }
    const buildRefusal = adapterBuildRefusal(err, admissionState.authCtx, route.codexAccountNamespace);
    if (buildRefusal) return buildRefusal;
    const msg = err instanceof Error ? err.message : String(err);
    return formatErrorResponse(400, "invalid_request_error", redactSecretString(msg));
  }
}

async function dispatchInitialAdapterRequest(
  rt: Omit<AdapterDispatchRuntime, "responseRef" | "retainFailureResponse" | "rateLimitPolicy" | "rateLimitState" | "thinkingSignatureRecovery" | "opaqueBlobRecoveryGuard" | "rebuildAndRefetch">,
  builtInitialRequest: AdapterRequest,
  inputTokenEstimate: number | undefined,
  handoffReplay: AdapterTransportState["credentialReplayHandoff"],
): Promise<Response | { failed: Response }> {
  const { options, config, logCtx } = rt.requestContext;
  const { parsed, route } = rt.requestState;
  const { transportState, sendBudgetState, upstream } = rt;
  const initialRecovery = route.providerName === "github-copilot"
    ? sendBudgetState.pendingHopPermit?.sendClass === "auth-recovery"
      ? "oauth-account-429"
      : transportState.oauth401ReplayAttempted ? "oauth-401" : undefined
    : undefined;
  let handoffPermit: ResponsesSendBudget["pendingHopPermit"];
  try {
    if (transportState.activeAdapter.fetchResponse) {
      let published = false;
      const publish = (): void => {
        if (published) return;
        if (handoffReplay) handoffReplay(builtInitialRequest, transportState.activeAdapter.name);
        else transportState.commitAdapterAttemptSend(builtInitialRequest, transportState.activeAdapter.name, initialRecovery);
        published = true;
      };
      const producer = sendBudgetState.adapterDispatchBudget?.beginSpendProducer?.();
      try {
        return await withProviderRequestSlot(route.providerName, route.provider, route.modelId, upstream.signal, pacingSlot =>
          transportState.activeAdapter.fetchResponse!(builtInitialRequest, {
            kiroPreferAccountFailover: route.providerName === "kiro" && isGenericOAuthFailoverEnabled(config, "kiro"),
            abortSignal: upstream.signal,
            timeoutMs: rt.sendConnectMs(),
            sendBudget: sendBudgetState.adapterDispatchBudget,
            onPhysicalSend: send => {
              if (transportState.activeAdapter.reportsPhysicalSends) publish();
              sendBudgetState.noteAdapterPhysicalSend(inputTokenEstimate, send);
            },
            onRecoveryWithheld: sendBudgetState.noteAdapterRecoveryWithheld,
            stream: parsed.stream,
            executor: providerFetch(route.provider, options.codexWsRuntimeIdentity, {
              pacingSlotAcquired: true,
              pacingSlot,
              dispatchOverride: transportState.oauthDispatch(builtInitialRequest, parsed, "adapter", true),
              onPhysicalDispatch: publish,
              providerName: route.providerName,
              modelId: route.modelId,
              beforeDispatch: isCanonicalOpenAiForwardProvider(route.provider)
                ? createCodexAuthDispatchGuard(rt.admissionState.authCtx, options.codexAuthPolicy ?? config, route.modelId, options.admission, options.visionDescribeTerminal === true)
                : undefined,
            }),
          }),
        );
      } finally {
        producer?.close();
      }
    }

    const transientPolicy = transientRetryPolicyFor(route.provider);
    const resetPolicy = resetReplayPolicyFor(route.provider);
    if (
      route.providerName === "github-copilot"
      && sendBudgetState.adapterSendBudget
      && sendBudgetState.pendingHopPermit?.sendClass === "auth-recovery"
    ) {
      const original = sendBudgetState.pendingHopPermit;
      sendBudgetState.pendingHopPermit = undefined;
      original.release();
      const decision = sendBudgetState.adapterSendBudget.reserveDispatch({
        sendClass: original.sendClass,
        targetKey: `${route.providerName}|${builtInitialRequest.url}|${route.modelId}`,
        countedExternally: true,
      });
      if (!decision.allowed) throw new SendBudgetExhaustedError(errorDestinationLabel(builtInitialRequest.url));
      handoffPermit = decision.permit;
    }
    const compactPrepaid = handoffPermit ?? (options.compactionRecoveryAttempted ? sendBudgetState.pendingHopPermit : undefined);
    if (compactPrepaid) sendBudgetState.pendingHopPermit = undefined;
    let compactPrepaidUsed = false;
    const receiptMode = !sendBudgetState.adapterSendBudget?.spendEnforced
      && Boolean(options.comboInitialSend || compactPrepaid);
    const initialSendCap = transientPolicy || resetPolicy || (options.comboAttempt && route.provider.adapter === "google")
      ? transientSendCapFor(transientPolicy?.attempts, (options.comboAttempt || compactPrepaid) ? 0 : sendBudgetState.sendsUsed)
      : transportState.anthropicInstance && !options.comboAttempt && !compactPrepaid && !rt.autoPauseEnabled
        ? RESET_RETRY_MAX_ATTEMPTS
        : 1;
    const fetchWithRetryPolicy = (route.provider.adapter === "google" || transientPolicy)
      ? fetchWithTransientRetry
      : fetchWithResetRetry;
    const initialReporter = sendBudgetState.transientSendReporter(compactPrepaid ?? options.comboDispatchPermit);
    const deferredInitial = !receiptMode && rt.shouldDeferGenericSend(builtInitialRequest)
      ? deferPhysicalSendReporter(initialReporter)
      : undefined;
    try {
      return await fetchWithRetryPolicy(
        recovery => {
          sendBudgetState.adapterSendBudget?.startRequest?.(responsesSpendTarget(logCtx, route.providerName));
          if (!deferredInitial && !receiptMode && compactPrepaid && !compactPrepaidUsed) {
            if (!compactPrepaid.use()) throw new SendBudgetExhaustedError(errorDestinationLabel(builtInitialRequest.url));
            compactPrepaidUsed = true;
          }
          if (!handoffReplay) transportState.noteRoutedAttemptSend(inputTokenEstimate, recovery ?? initialRecovery);
          return fetchWithHeaderTimeout(
            builtInitialRequest.url,
            applyUpstreamRecoveryInit({
              method: builtInitialRequest.method,
              headers: builtInitialRequest.headers,
              body: builtInitialRequest.body,
            }, recovery),
            upstream.signal,
            rt.sendConnectMs(),
            parsed.stream,
            providerFetch(route.provider, options.codexWsRuntimeIdentity, {
              dispatchOverride: transportState.oauthDispatch(builtInitialRequest, parsed, "adapter", Boolean(handoffReplay)),
              providerName: route.providerName,
              modelId: route.modelId,
              onPhysicalDispatch: () => {
                if (deferredInitial) {
                  if (!deferredInitial.beforeDispatch()) throw new SendBudgetExhaustedError(errorDestinationLabel(builtInitialRequest.url));
                  if (compactPrepaid && !compactPrepaidUsed) {
                    if (!compactPrepaid.use()) throw new SendBudgetExhaustedError(errorDestinationLabel(builtInitialRequest.url));
                    compactPrepaidUsed = true;
                  }
                }
                if (receiptMode) {
                  sendBudgetState.noteInitialDispatch(compactPrepaid && !compactPrepaidUsed ? compactPrepaid : undefined);
                  compactPrepaidUsed = true;
                }
                handoffReplay?.(builtInitialRequest, transportState.activeAdapter.name, recovery);
              },
              beforeDispatch: isCanonicalOpenAiForwardProvider(route.provider)
                ? createCodexAuthDispatchGuard(rt.admissionState.authCtx, options.codexAuthPolicy ?? config, route.modelId, options.admission, options.visionDescribeTerminal === true)
                : undefined,
            }),
          );
        },
        {
          abortSignal: upstream.signal,
          label: safeHostLabel(builtInitialRequest.url),
          destination: errorDestinationLabel(builtInitialRequest.url),
          claimAmbiguousResend: rt.claimPreHeaderResend,
          reserveRetrySpend: rt.reserveCompactRetrySpend,
          flexTierSent: hasOutboundFlexServiceTier(builtInitialRequest.body, parsed),
          offlineWait: options.comboAttempt ? undefined : createProviderOfflineResendWait(route.providerName, route.provider, builtInitialRequest.url, config.offlineResendWaitSec),
          ...(sendBudgetState.workflowRootId || sendBudgetState.adapterSendBudget?.spendEnforced || options.comboDispatchPermit || rt.callerBoundedBudget || transientPolicy || resetPolicy || compactPrepaid || options.comboAttempt
            || transportState.anthropicInstance || rt.billingPoolRequest || rt.autoPauseEnabled || rt.imageRecovery
            ? {
                ...(transientPolicy || resetPolicy || compactPrepaid || options.comboAttempt || rt.callerBoundedBudget || transportState.anthropicInstance || rt.autoPauseEnabled
                  ? { attempts: Math.min(initialSendCap, sendBudgetState.initialSendAllowance(initialSendCap) + (compactPrepaid ? 1 : 0)) }
                  : {}),
                ...(receiptMode ? {} : { onSendsConsumed: deferredInitial?.report ?? initialReporter }),
              }
            : {}),
        },
      );
    } finally {
      compactPrepaid?.release();
    }
  } catch (err) {
    return { failed: mapAdapterDispatchFailure(rt, err) };
  } finally {
    handoffPermit?.release();
    builtInitialRequest.releaseBodyObservation?.();
  }
}

async function resolveOrBuildAdapterRetryRequest(
  rt: AdapterDispatchRuntime,
  recovery: AttemptRecoveryKind,
  preserveFailureResponse: Response | undefined,
  replay: CredentialReplay | undefined,
): Promise<{ retryRequest: AdapterRequest } | { failed: Response }> {
  const { options, logCtx } = rt.requestContext;
  const { parsed, route, translatorBudget } = rt.requestState;
  const { transportState, upstream, cleanupUpstreamAbort } = rt;
  if (
    transportState.sameTargetRequest !== undefined
    && transportState.sameTargetParsed === parsed
    && transportState.sameTargetToken === transportState.transportToken
  ) {
    return { retryRequest: transportState.sameTargetRequest };
  }
  try {
    const retryRequest = await transportState.activeAdapter.buildRequest(parsed, {
      headers: rt.requestState.selectedForwardHeaders,
      completedToolBlocks: rt.requestState.completedToolBlocks,
      providerName: route.providerName,
      translatorBudget,
      abortSignal: upstream.signal,
      ...(logCtx.otlpSpan?.traceparent ? { otlpTraceparent: logCtx.otlpSpan.traceparent } : {}),
      ...(transportState.imageTierBias > 0 ? { imageTierBias: transportState.imageTierBias } : {}),
    });
    if (!replay && !transportState.activeAdapter.fetchResponse) {
      recordAdapterReasoning(logCtx, retryRequest);
      recordAdapterTier(logCtx, retryRequest);
    }
    transportState.sameTargetRequest = retryRequest;
    transportState.sameTargetParsed = parsed;
    transportState.sameTargetToken = transportState.transportToken;
    return { retryRequest };
  } catch (err) {
    const buildRefusal = options.abortSignal?.aborted
      ? undefined
      : adapterBuildRefusal(err, rt.admissionState.authCtx, route.codexAccountNamespace, () => {
          cleanupUpstreamAbort();
          upstream.abort();
        });
    if (buildRefusal) return { failed: buildRefusal };
    if (preserveFailureResponse && recovery !== "image-413" && recovery !== "reasoning-effort-downgrade" && !options.abortSignal?.aborted) {
      return { failed: preserveFailureResponse };
    }
    cleanupUpstreamAbort();
    upstream.abort();
    if (options.abortSignal?.aborted) return { failed: clientCancelledResponse() };
    if (err instanceof OllamaLateAttributionBudgetError) return { failed: lateAttributionLimitResponse() };
    if (isTranslatorBudgetExceededError(err)) {
      return {
        failed: formatErrorResponse(413, "request_too_large", "request translation buffer exceeded the safe limit", {
          code: "translation_buffer_limit",
        }),
      };
    }
    const msg = err instanceof Error ? err.message : String(err);
    return { failed: formatErrorResponse(400, "invalid_request_error", redactSecretString(msg)) };
  }
}

async function executeAdapterRebuildAndRefetch(
  rt: AdapterDispatchRuntime,
  recovery: AttemptRecoveryKind,
  onDispatch?: () => void,
  preserveFailureResponse?: Response,
  staged?: CredentialReplay,
): Promise<Response | { failed: Response }> {
  const { options, config, logCtx } = rt.requestContext;
  const { parsed, route } = rt.requestState;
  const { transportState, sendBudgetState, upstream, cleanupUpstreamAbort } = rt;

  const replay = staged ?? (
    !logCtx.activeAttempt?.sendCount || credentialRecoveryStatus(recovery) === undefined
      ? undefined
      : transportState.createCredentialReplayAttempt(rt.responseRef.current.status, recovery)
  );
  let replacementAdmitted = false;
  let dispatchConfirmed = false;
  let fastDowngradeWorkflowCharged = false;
  const chargeFastDowngradeWorkflowSend = (): void => {
    if ((recovery !== "anthropic-fast-downgrade" && recovery !== "flex-tier-downgrade") || fastDowngradeWorkflowCharged) return;
    fastDowngradeWorkflowCharged = true;
    if (!sendBudgetState.adapterSendBudget || !hasWorkflowSendObserver(sendBudgetState.adapterSendBudget)) {
      chargeWorkflowSends(sendBudgetState.workflowRootId, 1);
    }
  };

  const built = await resolveOrBuildAdapterRetryRequest(rt, recovery, preserveFailureResponse, replay);
  if ("failed" in built) return built;
  const { retryRequest } = built;

  rt.responseEffects.refreshRequestToolAliases(retryRequest);
  const retryEstimate = typeof retryRequest.usageLog?.inputTokens === "number"
    ? retryRequest.usageLog.inputTokens
    : undefined;
  if (!replay) {
    if (retryEstimate !== undefined) logCtx.usageLogInputTokens = retryEstimate;
    if (!transportState.deferPhysicalAttribution) {
      logCtx.providerAdapter = transportState.activeAdapter.name;
      sealRequestAttemptIdentity(logCtx.activeAttempt, logCtx.provider, transportState.activeAdapter.name, logCtx.accountLogLabel);
    }
    recordAttemptCredentialSource(logCtx.activeAttempt, route.providerName, route.provider, transportState.activeAdapter.name);
  }

  try {
    try {
      if (transportState.activeAdapter.fetchResponse) {
        const publish = () => {
          if (dispatchConfirmed) return;
          upstream.signal.throwIfAborted();
          onDispatch?.();
          dispatchConfirmed = true;
          if (replay) replay(retryRequest, transportState.activeAdapter.name);
          else transportState.commitAdapterAttemptSend(retryRequest, transportState.activeAdapter.name, recovery);
          replacementAdmitted = true;
        };
        const producer = sendBudgetState.adapterDispatchBudget?.beginSpendProducer?.();
        try {
          return await withProviderRequestSlot(route.providerName, route.provider, route.modelId, upstream.signal, pacingSlot =>
            transportState.activeAdapter.fetchResponse!(retryRequest, {
              kiroPreferAccountFailover: route.providerName === "kiro" && isGenericOAuthFailoverEnabled(config, "kiro"),
              abortSignal: upstream.signal,
              timeoutMs: rt.sendConnectMs(),
              sendBudget: sendBudgetState.adapterDispatchBudget,
              onPhysicalSend: send => {
                if (transportState.activeAdapter.reportsPhysicalSends) publish();
                sendBudgetState.noteAdapterPhysicalSend(retryEstimate, send);
                chargeFastDowngradeWorkflowSend();
              },
              onRecoveryWithheld: sendBudgetState.noteAdapterRecoveryWithheld,
              stream: parsed.stream,
              executor: providerFetch(route.provider, options.codexWsRuntimeIdentity, {
                pacingSlotAcquired: true,
                pacingSlot,
                dispatchOverride: transportState.oauthDispatch(retryRequest, parsed, "adapter", true),
                onPhysicalDispatch: publish,
                providerName: route.providerName,
                modelId: route.modelId,
                beforeDispatch: isCanonicalOpenAiForwardProvider(route.provider)
                  ? createCodexAuthDispatchGuard(rt.admissionState.authCtx, options.codexAuthPolicy ?? config, route.modelId, options.admission, options.visionDescribeTerminal === true)
                  : undefined,
              }),
            }),
          );
        } finally {
          producer?.close();
        }
      }

      const refetchTransientPolicy = transientRetryPolicyFor(route.provider);
      const refetchWithPolicy = (route.provider.adapter === "google" || refetchTransientPolicy)
        ? fetchWithTransientRetry
        : fetchWithResetRetry;
      const helperCountsSends = rt.genericRefetchCountsSends();
      const prepaid = sendBudgetState.pendingHopPermit;
      const configuredTotal = refetchTransientPolicy?.attempts;
      const refetchCap = transientSendCapFor(configuredTotal, sendBudgetState.targetSendsUsed);
      const prepaidLastSlot = helperCountsSends && configuredTotal !== undefined && prepaid
        && refetchCap > 0 && sendBudgetState.remainingTransientSendBudget(refetchCap) === 0;
      if (prepaidLastSlot) sendBudgetState.pendingHopPermit = undefined;
      const refetchAllowance = helperCountsSends
        ? prepaidLastSlot
          ? { attempts: 1, permit: prepaid }
          : sendBudgetState.recoverySendAllowance(
              refetchCap,
              sendBudgetState.recoveryClassFor(recovery),
              `${route.providerName}|${route.modelId}|${recovery}`,
              { allowFinalRecoveryReserve: configuredTotal === undefined },
            )
        : undefined;
      let refetchPermitUsed = false;
      const refetchReporter = refetchAllowance ? sendBudgetState.transientSendReporter(refetchAllowance.permit) : undefined;
      const deferredRefetch = refetchReporter && (rt.shouldDeferGenericSend(retryRequest) || options.comboAttempt)
        ? deferPhysicalSendReporter(refetchReporter)
        : undefined;
      const pendingKeyMetadata = !replay && deferredRefetch && transportState.attemptSendDeferred();
      try {
        const response = await refetchWithPolicy(
          recoveryKind => {
            sendBudgetState.adapterSendBudget?.startRequest?.(responsesSpendTarget(logCtx, route.providerName));
            if (pendingKeyMetadata) transportState.noteRoutedAttemptSend(retryEstimate, recoveryKind ?? recovery);
            const confirmDispatch = () => {
              if (refetchAllowance?.permit && !refetchPermitUsed && (!onDispatch || refetchAllowance.permit !== prepaid)) {
                if (!refetchAllowance.permit.use()) throw new SendBudgetExhaustedError(errorDestinationLabel(retryRequest.url));
                refetchPermitUsed = true;
              }
              if (!replay && !pendingKeyMetadata) transportState.noteRoutedAttemptSend(retryEstimate, recoveryKind ?? recovery);
              if (!dispatchConfirmed) {
                onDispatch?.();
                dispatchConfirmed = true;
              }
              if (preserveFailureResponse) replacementAdmitted = true;
              if (!refetchAllowance) chargeFastDowngradeWorkflowSend();
            };
            if (!deferredRefetch && !replay) confirmDispatch();
            return fetchWithHeaderTimeout(
              retryRequest.url,
              applyUpstreamRecoveryInit({
                method: retryRequest.method,
                headers: retryRequest.headers,
                body: retryRequest.body,
              }, recoveryKind),
              upstream.signal,
              rt.sendConnectMs(),
              parsed.stream,
              providerFetch(route.provider, options.codexWsRuntimeIdentity, {
                dispatchOverride: transportState.oauthDispatch(retryRequest, parsed, "adapter", Boolean(replay)),
                onPhysicalDispatch: () => {
                  if (replay) upstream.signal.throwIfAborted();
                  if (deferredRefetch && !deferredRefetch.beforeDispatch()) {
                    throw new SendBudgetExhaustedError(errorDestinationLabel(retryRequest.url));
                  }
                  if (deferredRefetch || replay) confirmDispatch();
                  replay?.(retryRequest, transportState.activeAdapter.name, recoveryKind);
                },
                providerName: route.providerName,
                modelId: route.modelId,
                beforeDispatch: isCanonicalOpenAiForwardProvider(route.provider)
                  ? createCodexAuthDispatchGuard(rt.admissionState.authCtx, options.codexAuthPolicy ?? config, route.modelId, options.admission, options.visionDescribeTerminal === true)
                  : undefined,
              }),
            );
          },
          {
            abortSignal: upstream.signal,
            label: safeHostLabel(retryRequest.url),
            destination: errorDestinationLabel(retryRequest.url),
            claimAmbiguousResend: rt.claimPreHeaderResend,
            reserveRetrySpend: rt.reserveCompactRetrySpend,
            flexTierSent: hasOutboundFlexServiceTier(retryRequest.body, parsed),
            ...(refetchAllowance
              ? { attempts: refetchAllowance.attempts, onSendsConsumed: deferredRefetch?.report ?? refetchReporter }
              : {}),
          },
        );
        if (parsed._anthropicImageOwner && sendBudgetState.adapterSendBudget?.spendEnforced) {
          bindAdapterResponseSpend(response, refetchReporter?.recordUsage);
        }
        return response;
      } finally {
        refetchAllowance?.permit?.release();
      }
    } finally {
      retryRequest.releaseBodyObservation?.();
    }
  } catch (err) {
    const storageRefusal = !options.abortSignal?.aborted && spendLedgerStorageErrorResponse(err, logCtx);
    if (storageRefusal) {
      cleanupUpstreamAbort();
      upstream.abort();
      releaseCodexAuthContextProbeLease(rt.admissionState.authCtx);
      return { failed: storageRefusal };
    }
    const scopeRefusal = unwrapUpstreamRetryEvidenceError(err);
    if (!options.abortSignal?.aborted && (scopeRefusal instanceof AdmissionModelDeniedError || scopeRefusal instanceof HostedAdvisorSpendRefusal)) {
      cleanupUpstreamAbort();
      upstream.abort();
      releaseCodexAuthContextProbeLease(rt.admissionState.authCtx);
      return {
        failed: scopeRefusal instanceof HostedAdvisorSpendRefusal
          ? scopeRefusal.response()
          : admissionModelDeniedResponse(projectAdmissionModelDeniedLog(scopeRefusal, logCtx)),
      };
    }
    const codexRefusal = !options.abortSignal?.aborted && mapCodexAuthContextErrorToResponse(unwrapUpstreamRetryEvidenceError(err), {
      now: Date.now(),
      accountSelector: route.codexAccountNamespace,
    });
    if (codexRefusal) {
      cleanupUpstreamAbort();
      upstream.abort();
      releaseCodexAuthContextProbeLease(rt.admissionState.authCtx);
      return { failed: codexRefusal };
    }
    if (
      preserveFailureResponse
      && (recovery !== "reasoning-effort-downgrade" || err instanceof SendBudgetExhaustedError)
      && !replacementAdmitted
      && !options.abortSignal?.aborted
    ) {
      return { failed: preserveFailureResponse };
    }
    return { failed: mapAdapterDispatchFailure(rt, err) };
  }
}

async function tryPerMessageEffortRecovery(
  rt: AdapterDispatchRuntime,
  guard: { attempted: boolean },
): Promise<RecoveryOutcome> {
  const { options } = rt.requestContext;
  const { parsed, route } = rt.requestState;
  const { transportState, sendBudgetState, upstream } = rt;
  const response = rt.responseRef.current;
  const perMessageEffortRejection = await rejectAnthropicPerMessageEffort(parsed, response, upstream.signal);
  if (!perMessageEffortRejection.unsupported || guard.attempted || isNonReplayableResponse(response)) {
    return { kind: "noop" };
  }
  const adapterOwnsDispatch = transportState.activeAdapter.fetchResponse !== undefined;
  const hop = sendBudgetState.reserveCredentialHop(
    "repair",
    `${route.providerName}|${route.modelId}|reasoning-effort-downgrade`,
    !adapterOwnsDispatch && rt.genericRefetchCountsSends(),
  );
  if (!hop.allowed) return { kind: "noop" };
  guard.attempted = true;
  const refusal = (options.comboAttempt || rt.reserveCompactRetrySpend() || rt.callerBoundedBudget || sendBudgetState.workflowRootId !== undefined)
    ? await rt.retainFailureResponse()
    : undefined;
  transportState.invalidateSameTargetRequest();
  if (!refusal) {
    try { void rt.responseRef.current.body?.cancel().catch(() => {}); } catch { /* already consumed/closed */ }
  }
  sendBudgetState.pendingHopPermit = hop.permit;
  let result: Response | { failed: Response };
  try {
    result = await rt.rebuildAndRefetch("reasoning-effort-downgrade", () => {
      if (!adapterOwnsDispatch && hop.permit?.use() === false) throw new SendBudgetExhaustedError();
    }, refusal);
  } finally {
    sendBudgetState.pendingHopPermit = undefined;
  }
  if ("failed" in result) {
    hop.permit?.release();
    return { kind: "return", response: result.failed };
  }
  if (refusal && refusal !== result) {
    try { void refusal.body?.cancel().catch(() => {}); } catch { /* already closed */ }
  }
  return { kind: "continue", response: result };
}

async function tryAnthropicFastDowngradeRecovery(
  rt: AdapterDispatchRuntime,
  guard: { attempted: boolean },
): Promise<RecoveryOutcome> {
  const { parsed, route } = rt.requestState;
  const { transportState, sendBudgetState, upstream } = rt;
  if (!await anthropicFastRefused(
    rt.responseRef.current,
    transportState.sameTargetRequest,
    transportState.activeAdapter.name,
    guard.attempted,
    upstream.signal,
  )) return { kind: "noop" };
  const adapterOwnsDispatch = transportState.activeAdapter.fetchResponse !== undefined;
  const hop = sendBudgetState.reserveCredentialHop(
    "repair",
    `${route.providerName}|${route.modelId}|anthropic-fast-downgrade`,
    !adapterOwnsDispatch && rt.genericRefetchCountsSends(),
  );
  if (!hop.allowed) return { kind: "noop" };
  guard.attempted = true;
  parsed.options.tierDecision = { kind: "drop" };
  parsed.options.serviceTier = undefined;
  if (parsed.options.tierObservation) {
    parsed.options.tierObservation = { ...parsed.options.tierObservation, upstreamDeclinedFast: true };
  }
  transportState.invalidateSameTargetRequest();
  try { void rt.responseRef.current.body?.cancel().catch(() => {}); } catch { /* already consumed/closed */ }
  sendBudgetState.pendingHopPermit = hop.permit;
  let result: Response | { failed: Response };
  try {
    result = await rt.rebuildAndRefetch("anthropic-fast-downgrade", () => {
      if (!adapterOwnsDispatch && hop.permit?.use() === false) throw new SendBudgetExhaustedError();
    });
  } finally {
    sendBudgetState.pendingHopPermit = undefined;
  }
  if ("failed" in result) {
    hop.permit?.release();
    return { kind: "return", response: result.failed };
  }
  return { kind: "continue", response: result };
}

async function tryFlexTierDowngradeRecovery(
  rt: AdapterDispatchRuntime,
  guard: { attempted: boolean },
): Promise<RecoveryOutcome> {
  const { options } = rt.requestContext;
  const { parsed, route } = rt.requestState;
  const { transportState, sendBudgetState, upstream } = rt;
  const flexConfiguredPolicy = transientRetryPolicyFor(route.provider);
  const flexConfiguredExhausted = flexConfiguredPolicy !== null
    && transientSendCapFor(flexConfiguredPolicy.attempts, sendBudgetState.targetSendsUsed) === 0;
  if (
    guard.attempted
    || flexConfiguredExhausted
    || isNonReplayableResponse(rt.responseRef.current)
    || !await isFlexUnavailableRefusal(
      rt.responseRef.current,
      transportState.sameTargetRequest?.body,
      parsed,
      guard.attempted,
      upstream.signal,
    )
  ) return { kind: "noop" };
  const adapterOwnsDispatch = transportState.activeAdapter.fetchResponse !== undefined;
  const hop = sendBudgetState.reserveCredentialHop(
    "transient",
    `${route.providerName}|${route.modelId}|flex-tier-downgrade`,
    !adapterOwnsDispatch && rt.genericRefetchCountsSends(),
  );
  if (!hop.allowed) return { kind: "noop" };
  guard.attempted = true;
  const prevTierDecision = parsed.options.tierDecision;
  const prevServiceTier = parsed.options.serviceTier;
  const prevRawBody = parsed._rawBody;
  const refusal = (
    options.comboAttempt
    || rt.reserveCompactRetrySpend()
    || rt.callerBoundedBudget
    || sendBudgetState.workflowRootId !== undefined
  )
    ? await rt.retainFailureResponse()
    : undefined;
  stripFlexServiceTierForStandardRetry(parsed);
  transportState.invalidateSameTargetRequest();
  if (!refusal) {
    try { void rt.responseRef.current.body?.cancel().catch(() => {}); } catch { /* already consumed/closed */ }
  }
  sendBudgetState.pendingHopPermit = hop.permit;
  let result: Response | { failed: Response };
  try {
    result = await rt.rebuildAndRefetch("flex-tier-downgrade", () => {
      if (!adapterOwnsDispatch && hop.permit?.use() === false) throw new SendBudgetExhaustedError();
    }, refusal);
  } finally {
    sendBudgetState.pendingHopPermit = undefined;
  }
  if ("failed" in result) {
    parsed.options.tierDecision = prevTierDecision;
    parsed.options.serviceTier = prevServiceTier;
    parsed._rawBody = prevRawBody;
    hop.permit?.release();
    return { kind: "return", response: result.failed };
  }
  if (refusal && refusal !== result) {
    try { void refusal.body?.cancel().catch(() => {}); } catch { /* already closed */ }
  }
  return { kind: "continue", response: result };
}

async function trySameTarget429RetryLoop(rt: AdapterDispatchRuntime): Promise<RecoveryOutcome> {
  const { config, options } = rt.requestContext;
  const { route } = rt.requestState;
  const { sendBudgetState, upstream, cleanupUpstreamAbort } = rt;
  while (
    rt.responseRef.current.status === 429
    && !isSameTargetRetryHold(rt.responseRef.current)
    && rt.rateLimitPolicy !== null
    && providerAffinityGenerationIsCurrent(config, route.providerName, route.provider)
    && rt.rateLimitState.retries < rt.rateLimitPolicy.attempts
    && !sendBudgetState.sendBudgetExhausted()
  ) {
    rt.rateLimitState.retries += 1;
    const retryAfterHeader = rt.responseRef.current.headers.get("retry-after");
    const preceding = rt.reserveCompactRetrySpend() ? await rt.retainFailureResponse() : undefined;
    try {
      for await (const _ of prepareSameTarget429Wait({
        body: preceding ? null : rt.responseRef.current.body,
        signal: options.abortSignal,
        delayMs: rateLimitRetryDelayMs(rt.rateLimitPolicy, retryAfterHeader, Date.now()),
      })) {
        // pre-stream: no stall watchdog to feed
      }
    } catch {
      cleanupUpstreamAbort();
      upstream.abort();
      return { kind: "return", response: clientCancelledResponse() };
    }
    if (options.abortSignal?.aborted || upstream.signal.aborted) {
      cleanupUpstreamAbort();
      upstream.abort();
      return { kind: "return", response: clientCancelledResponse() };
    }
    const result = await rt.rebuildAndRefetch("rate-limit-429", undefined, preceding);
    if ("failed" in result) return { kind: "return", response: result.failed };
    void preceding?.body?.cancel().catch(() => undefined);
    rt.responseRef.current = result;
    if (
      isNonReplayableResponse(rt.responseRef.current)
      || ([400, 402, 403, 422].includes(rt.responseRef.current.status) && !sendBudgetState.sendBudgetExhausted())
    ) {
      return { kind: "continue", response: rt.responseRef.current };
    }
  }
  return { kind: "noop" };
}

async function tryKiroOAuthRefusalFailover(rt: AdapterDispatchRuntime): Promise<RecoveryOutcome> {
  const { config } = rt.requestContext;
  const { parsed, route, inboundWire } = rt.requestState;
  const { transportState, sendBudgetState, upstream } = rt;
  while (
    (rt.responseRef.current.status === 429 || rt.responseRef.current.status === 400 || rt.responseRef.current.status === 403)
    && transportState.genericFailoverAccountId
  ) {
    const refusal = classifyKiroRefusal(
      rt.responseRef.current.status,
      await readDisplaySafeErrorText(rt.responseRef.current.clone(), upstream.signal, ""),
    );
    if (refusal.kind === "other") break;
    const sent = transportState.sentOAuthSnapshot;
    const monthlyCooldownMs = refusal.kind === "monthly_quota" && sent
      ? noteKiroMonthlyRefusal(sent.accountId, sent.generation, Date.now())
      : undefined;
    if (monthlyCooldownMs !== undefined) persistKiroAccountState();
    if (refusal.kind === "suspended") {
      quarantineKiroSuspendedAccount(transportState.genericFailoverAccountId, sent?.generation);
    }
    if (transportState.genericFailovers >= transportState.genericFailoverLimit || !isGenericOAuthFailoverEnabled(config, "kiro")) break;
    const adapterOwnsDispatch = transportState.activeAdapter.fetchResponse !== undefined;
    const hop = sendBudgetState.reserveCredentialHop(
      "auth-recovery",
      `${route.providerName}|${route.modelId}|adapter-recovery-oauth-429`,
      !adapterOwnsDispatch && rt.genericRefetchCountsSends(),
    );
    if (!hop.allowed) break;
    const nextAccountId = rotateGenericOAuthAccountOnRefusal(
      config,
      route.providerName,
      transportState.genericFailoverAccountId,
      refusal.kind,
      rt.responseRef.current.headers.get("retry-after"),
      Date.now(),
      route.modelId,
      monthlyCooldownMs,
    );
    if (!nextAccountId) {
      hop.permit?.release();
      break;
    }
    const replay = transportState.createCredentialReplayAttempt(rt.responseRef.current.status, "oauth-account-429");
    try {
      const snapshot = await failoverAccountSnapshot(route.providerName, nextAccountId);
      if (!await transportState.applyFailoverSnapshot(snapshot)) {
        hop.permit?.release();
        break;
      }
      transportState.genericFailovers += 1;
      transportState.invalidateSameTargetRequest();
      transportState.activeAdapter = transportState.resolveSelectionAdapter(
        resolveWireProtocolOverride(route.providerName, route.modelId, route.provider, inboundWire, route.staticPolicy),
        config.cacheRetention,
      );
      bindRouteReasoningReplayScope({
        parsed,
        providerName: route.providerName,
        provider: route.provider,
        adapterName: transportState.activeAdapter.name,
        oauthCredentialSnapshot: transportState.replayOAuthCredentialSnapshot,
      });
      sendBudgetState.pendingHopPermit = hop.permit;
      let result: Response | { failed: Response };
      try {
        result = await rt.rebuildAndRefetch("oauth-account-429", () => {
          if (!adapterOwnsDispatch && hop.permit?.use() === false) throw new SendBudgetExhaustedError();
        }, rt.responseRef.current, replay);
      } finally {
        sendBudgetState.pendingHopPermit = undefined;
      }
      if ("failed" in result) {
        hop.permit?.release();
        if (result.failed !== rt.responseRef.current) return { kind: "return", response: result.failed };
        break;
      }
      try { void rt.responseRef.current.body?.cancel().catch(() => {}); } catch { /* already consumed/closed */ }
      rt.responseRef.current = result;
      if (isNonReplayableResponse(rt.responseRef.current)) return { kind: "continue", response: rt.responseRef.current };
    } catch {
      hop.permit?.release();
      break;
    }
  }
  return { kind: "noop" };
}

async function tryGenericOAuthRefusalFailover(rt: AdapterDispatchRuntime): Promise<RecoveryOutcome> {
  const { config, options, logCtx } = rt.requestContext;
  const { parsed, route, inboundWire } = rt.requestState;
  const { transportState, sendBudgetState, upstream, cleanupUpstreamAbort } = rt;
  while (
    (rt.responseRef.current.status === 429
      || ((rt.responseRef.current.status === 400 || rt.responseRef.current.status === 402 || rt.responseRef.current.status === 403 || rt.responseRef.current.status === 422)
        && await readCreditOrBudgetExhaustedResponse(rt.responseRef.current, upstream.signal)))
    && transportState.genericFailoverAccountId
    && transportState.genericFailovers < transportState.genericFailoverLimit
    && isGenericOAuthFailoverEnabled(config, route.providerName)
  ) {
    const adapterOwnsDispatch = transportState.activeAdapter.fetchResponse !== undefined;
    const recoveryKind = rt.responseRef.current.status === 429 ? "oauth-account-429" : "oauth-account-403";
    const refusalKind = rt.responseRef.current.status === 429 ? "rate" : "billing";
    const hop = sendBudgetState.reserveCredentialHop(
      "auth-recovery",
      `${route.providerName}|${route.modelId}|adapter-recovery-${recoveryKind}`,
      !adapterOwnsDispatch && rt.genericRefetchCountsSends(),
    );
    if (!hop.allowed) break;
    const nextAccountId = refusalKind === "billing"
      ? rotateGenericOAuthAccountOnRefusal(
          config,
          route.providerName,
          transportState.genericFailoverAccountId,
          "billing",
          rt.responseRef.current.headers.get("retry-after"),
          Date.now(),
          route.modelId,
        )
      : rotateGenericOAuthAccountOn429(
          config,
          route.providerName,
          transportState.genericFailoverAccountId,
          rt.responseRef.current.headers.get("retry-after"),
          Date.now(),
          route.modelId,
        );
    if (!nextAccountId) {
      hop.permit?.release();
      break;
    }
    try { void rt.responseRef.current.body?.cancel().catch(() => {}); } catch { /* already consumed/closed */ }
    try {
      const snapshot = await failoverAccountSnapshot(route.providerName, nextAccountId);
      transportState.genericFailovers += 1;
      if (!await transportState.applyFailoverSnapshot(snapshot)) {
        hop.permit?.release();
        break;
      }
      transportState.invalidateSameTargetRequest();
      transportState.activeAdapter = transportState.resolveSelectionAdapter(
        resolveWireProtocolOverride(route.providerName, route.modelId, route.provider, inboundWire, route.staticPolicy),
        config.cacheRetention,
      );
      bindRouteReasoningReplayScope({
        parsed,
        providerName: route.providerName,
        provider: route.provider,
        adapterName: transportState.activeAdapter.name,
        oauthCredentialSnapshot: transportState.replayOAuthCredentialSnapshot,
      });
      sendBudgetState.pendingHopPermit = hop.permit;
      let result: Response | { failed: Response };
      try {
        result = await rt.rebuildAndRefetch(recoveryKind, () => {
          if (!adapterOwnsDispatch && hop.permit?.use() === false) throw new SendBudgetExhaustedError();
        });
      } finally {
        sendBudgetState.pendingHopPermit = undefined;
      }
      if ("failed" in result) {
        hop.permit?.release();
        return { kind: "return", response: result.failed };
      }
      rt.responseRef.current = result;
      if (isNonReplayableResponse(rt.responseRef.current)) return { kind: "continue", response: rt.responseRef.current };
    } catch (err) {
      const scopeRefusal = unwrapUpstreamRetryEvidenceError(err);
      if (!options.abortSignal?.aborted && scopeRefusal instanceof AdmissionModelDeniedError) {
        hop.permit?.release();
        cleanupUpstreamAbort();
        upstream.abort();
        releaseCodexAuthContextProbeLease(rt.admissionState.authCtx);
        return { kind: "return", response: admissionModelDeniedResponse(projectAdmissionModelDeniedLog(scopeRefusal, logCtx)) };
      }
      hop.permit?.release();
      break;
    }
  }
  return { kind: "noop" };
}

async function runAdapterRecoveryLoop(rt: AdapterDispatchRuntime): Promise<Response | undefined> {
  const { options, req, logCtx } = rt.requestContext;
  const { parsed, route } = rt.requestState;
  const { transportState, sendBudgetState, upstream, cleanupUpstreamAbort } = rt;
  const imageRetryState = { imageRetryAttempted: false };
  const consoleGoUploadRetryGuard = { attempted: false };
  const reasoningEffortDowngradeGuard = { attempted: false };
  const perMessageEffortRepairGuard = { attempted: false };
  const anthropicFastDowngradeGuard = { attempted: false };
  const flexTierDowngradeGuard = { attempted: false };
  const keyPoolRecoveryCtx: KeyPoolRecoveryContext = {
    requestContext: rt.requestContext,
    requestState: rt.requestState,
    transportState,
    sendBudgetState,
    upstream,
    cleanupUpstreamAbort,
    billingPoolRequest: rt.billingPoolRequest,
    recoveryFlags: rt.recoveryFlags,
    resolveRotatedCopilotSelection: rt.resolveRotatedCopilotSelection,
    rebuildAndRefetch: rt.rebuildAndRefetch,
  };
  const oauthRecoveryCtx: OAuthRecoveryContext = {
    requestContext: rt.requestContext,
    admissionState: rt.admissionState,
    requestState: rt.requestState,
    transportState,
    sendBudgetState,
    upstream,
    cleanupUpstreamAbort,
    recoveryFlags: rt.recoveryFlags,
    genericRefetchCountsSends: rt.genericRefetchCountsSends,
    resolveRotatedCopilotSelection: rt.resolveRotatedCopilotSelection,
    rebuildAndRefetch: rt.rebuildAndRefetch,
  };

  recovery: for (;;) {
    if (wasAccountAutoPaused(rt.responseRef.current) && route.provider.authMode !== "forward") {
      const recovered = await recoverAutoPausedAccount({
        requestKey: transportState,
        reserve: sendBudgetState.reserveCredentialHop,
        remaining: transientSendCapFor(transientRetryPolicyFor(route.provider)?.attempts, sendBudgetState.targetSendsUsed),
        mapRefreshError: createAutoPauseRefreshErrorMapper(
          rt.responseRef.current,
          upstream,
          cleanupUpstreamAbort,
          transportState.copilotRefusalResponse,
          () => (options.abortSignal ?? req.signal).aborted,
          clientCancelledResponse,
        ),
        refresh: () => transportState.recoverAutoPausedSelection(parsed),
        refetch: () => rt.rebuildAndRefetch("oauth-account-429"),
        setPermit: permit => { sendBudgetState.pendingHopPermit = permit; },
      });
      if (!recovered) break;
      if ("failed" in recovered) return recovered.failed;
      rt.responseRef.current = recovered;
      continue recovery;
    }

    const perMessageEffortOutcome = await tryPerMessageEffortRecovery(rt, perMessageEffortRepairGuard);
    if (perMessageEffortOutcome.kind === "return") return perMessageEffortOutcome.response;
    if (perMessageEffortOutcome.kind === "continue") { rt.responseRef.current = perMessageEffortOutcome.response; continue recovery; }

    if (isNonReplayableResponse(rt.responseRef.current)) {
      try {
        return await sanitizeNonReplayableUpstreamError(
          rt.responseRef.current,
          upstream.signal,
          isXaiGrokOAuth(route.providerName, route.provider) ? logCtx : undefined,
        );
      } finally {
        cleanupUpstreamAbort();
      }
    }
    bindAnthropicRejectionResponse(transportState.sameTargetRequest, rt.responseRef.current);
    if (await rt.thinkingSignatureRecovery.prepareHttp(rt.responseRef.current, transportState.activeAdapter.name)) {
      try { void rt.responseRef.current.body?.cancel().catch(() => {}); } catch { /* closed */ }
      transportState.invalidateSameTargetRequest();
      const result = await rt.rebuildAndRefetch("opaque-blob-rejection");
      if ("failed" in result) return result.failed;
      rt.responseRef.current = result;
      continue recovery;
    }

    const oauth401Outcome = await recoverOAuth401Replay(oauthRecoveryCtx, rt.responseRef.current);
    if (oauth401Outcome.kind === "return") return oauth401Outcome.response;
    rt.responseRef.current = oauth401Outcome.response;
    if (oauth401Outcome.kind === "continue") continue recovery;

    const key401Outcome = await recoverApiKeyPool401(keyPoolRecoveryCtx, rt.responseRef.current);
    if (key401Outcome.kind === "return") return key401Outcome.response;
    rt.responseRef.current = key401Outcome.response;
    if (key401Outcome.kind === "continue") continue recovery;

    const billingKeyOutcome = await recoverAnthropicBillingKeyPool(keyPoolRecoveryCtx, rt.responseRef.current);
    if (billingKeyOutcome.kind === "return") return billingKeyOutcome.response;
    rt.responseRef.current = billingKeyOutcome.response;
    if (billingKeyOutcome.kind === "continue") continue recovery;

    const fastDowngradeOutcome = await tryAnthropicFastDowngradeRecovery(rt, anthropicFastDowngradeGuard);
    if (fastDowngradeOutcome.kind === "return") return fastDowngradeOutcome.response;
    if (fastDowngradeOutcome.kind === "continue") { rt.responseRef.current = fastDowngradeOutcome.response; continue recovery; }

    const flexDowngradeOutcome = await tryFlexTierDowngradeRecovery(rt, flexTierDowngradeGuard);
    if (flexDowngradeOutcome.kind === "return") return flexDowngradeOutcome.response;
    if (flexDowngradeOutcome.kind === "continue") { rt.responseRef.current = flexDowngradeOutcome.response; continue recovery; }

    const sameTarget429Outcome = await trySameTarget429RetryLoop(rt);
    if (sameTarget429Outcome.kind === "return") return sameTarget429Outcome.response;
    if (sameTarget429Outcome.kind === "continue") continue recovery;

    const key429Outcome = await recoverApiKeyPool429(keyPoolRecoveryCtx, rt.responseRef.current);
    if (key429Outcome.kind === "return") return key429Outcome.response;
    rt.responseRef.current = key429Outcome.response;
    if (key429Outcome.kind === "continue") continue recovery;

    const anthropicPoolOutcome = await recoverAnthropicOAuthPool(oauthRecoveryCtx, rt.responseRef.current);
    if (anthropicPoolOutcome.kind === "return") return anthropicPoolOutcome.response;
    rt.responseRef.current = anthropicPoolOutcome.response;
    if (anthropicPoolOutcome.kind === "continue") continue recovery;

    const oauthFailoverOutcome = route.providerName === "kiro"
      ? await tryKiroOAuthRefusalFailover(rt)
      : await tryGenericOAuthRefusalFailover(rt);
    if (oauthFailoverOutcome.kind === "return") return oauthFailoverOutcome.response;
    if (oauthFailoverOutcome.kind === "continue") continue recovery;

    const opaqueBlobRecovery = await attemptOpaqueBlobRecovery({
      response: rt.responseRef.current,
      outboundBody: transportState.sameTargetRequest?.body,
      adapterName: transportState.activeAdapter.name,
      parsed,
      guard: rt.opaqueBlobRecoveryGuard,
      signal: upstream.signal,
    }, recoveryKind => {
      transportState.invalidateSameTargetRequest();
      return rt.rebuildAndRefetch(recoveryKind);
    });
    if (opaqueBlobRecovery.kind === "failed") return opaqueBlobRecovery.response;
    if (opaqueBlobRecovery.kind === "recovered") {
      rt.responseRef.current = opaqueBlobRecovery.response;
      continue recovery;
    }

    if (rt.imageRecovery && rt.responseRef.current.status === 413) {
      const recovered = await recoverAdapterImageContext(
        rt.imageRecovery, rt.responseRef.current, parsed, transportState, upstream.signal, rt.responseEffects.refreshRequestToolAliases,
      );
      if (!recovered) {
        cleanupUpstreamAbort();
        return clientCancelledResponse();
      }
      rt.responseRef.current = recovered;
      break recovery;
    }

    const imageTierOutcome = await retryAdapterImageTier(
      rt.responseRef.current, parsed, transportState, imageRetryState, rt.retainFailureResponse, rt.rebuildAndRefetch,
    );
    if (imageTierOutcome.kind === "return") return imageTierOutcome.response;
    rt.responseRef.current = imageTierOutcome.response;
    if (imageTierOutcome.kind === "break") break recovery;
    if (imageTierOutcome.kind === "continue") continue recovery;

    const consoleGoOutcome = await retryConsoleGoUploadRejection(
      rt.responseRef.current, transportState, upstream, cleanupUpstreamAbort, consoleGoUploadRetryGuard, rt.rebuildAndRefetch,
    );
    if (consoleGoOutcome.kind === "return") return consoleGoOutcome.response;
    if (consoleGoOutcome.kind === "continue") { rt.responseRef.current = consoleGoOutcome.response; continue recovery; }

    const effortDowngradeOutcome = await retryReasoningEffortDowngrade(
      rt.responseRef.current, rt.requestContext, rt.requestState, transportState, upstream,
      reasoningEffortDowngradeGuard, rt.retainFailureResponse, rt.rebuildAndRefetch,
    );
    if (effortDowngradeOutcome.kind === "return") return effortDowngradeOutcome.response;
    rt.responseRef.current = effortDowngradeOutcome.response;
    if (effortDowngradeOutcome.kind === "break") break recovery;
    if (effortDowngradeOutcome.kind === "continue") continue recovery;
    break;
  }
  return undefined;
}

async function finalizeAdapterTerminalFailure(rt: AdapterDispatchRuntime): Promise<Response> {
  const { options, logCtx } = rt.requestContext;
  const { route, clientRequestedStream, translatorBudget } = rt.requestState;
  const { upstream, cleanupUpstreamAbort } = rt;
  if (route.providerName === "kiro") {
    rt.responseRef.current = await normalizeFinalKiroHttpError(rt.responseRef.current, upstream.signal);
  }
  const grokOAuth = isXaiGrokOAuth(route.providerName, route.provider);
  if (options.comboAttempt) {
    const failure = await consumeComboFailure(
      rt.responseRef.current, options.abortSignal, Date.now(), logCtx, !isProxyError(rt.responseRef.current), grokOAuth,
    ).finally(cleanupUpstreamAbort);
    options.onConsumedComboFailure?.(failure);
    return failure.response;
  }
  let errorText: string;
  try {
    errorText = await readDisplaySafeErrorText(rt.responseRef.current, upstream.signal, "unknown error");
  } finally {
    cleanupUpstreamAbort();
  }
  if (grokOAuth && isXaiLegacyPrivacyError(rt.responseRef.current.status, errorText)) return xaiPrivacyModeRefusal(logCtx);
  if (!isProxyError(rt.responseRef.current)) {
    recordUpstreamProviderErrorDetail(logCtx, rt.responseRef.current.status, errorText, rt.responseRef.current);
  }
  if (rt.responseRef.current.status === 413) {
    if (options.clientModelLabel) projectLocalModelRefusalLog(logCtx, options.clientModelLabel);
    return clientRequestedStream
      ? streamingContextOverflowResponse(clientFacingModelText(options.clientModelLabel), translatorBudget)
      : jsonContextOverflowResponse();
  }
  const policyRefusal = rewriteUpstreamPolicyRefusal({
    status: rt.responseRef.current.status,
    errorText,
    stream: clientRequestedStream,
    modelId: clientFacingModelText(options.clientModelLabel),
    destinationIsXai: isXaiResponsesDestination(route.provider),
    translatorBudget,
    turnAdmissionLease: options.turnAdmissionLease,
  });
  if (policyRefusal) return policyRefusal;
  return formatAdapterTerminalUpstreamErrorResponse(
    rt.responseRef.current,
    errorText,
    rt.requestContext,
    rt.admissionState,
    rt.requestState,
    rt.transportState,
  );
}

/** One responsibility of the Responses request pipeline; state owners are explicit. */
export async function prepareAdapterExchange(
  requestContext: AdapterRequestContext,
  admissionState: ResponsesAdmissionState,
  requestState: AdapterRequestState,
  transportState: AdapterTransportState,
  responseEffects: AdapterResponseEffects,
  sendBudgetState: AdapterSendBudgetState,
) {
  const { options, config, logCtx, req } = requestContext;
  const { parsed, route } = requestState;
  let selfContainedJudgment: boolean | undefined;
  const requestIsSelfContained = (): boolean => selfContainedJudgment ??= selfContainedResponsesBody(parsed._rawBody);
  const claimPreHeaderResend = (): boolean => authorizeResendForRecovery(
    "pre-header",
    "connection-reset",
    ambiguousResendAllowanceFor(route.provider, requestIsSelfContained, sendBudgetState.claimAmbiguousResend),
  ).allowed;
  const upstream = new AbortController();
  const cleanupUpstreamAbort = linkAbortSignal(upstream, options.abortSignal);
  const resolveRotatedCopilotSelection = async (provider = route.provider): Promise<Response | undefined> => {
    try {
      await transportState.resolveCopilotSelection(parsed, false, provider);
    } catch (error) {
      cleanupUpstreamAbort();
      upstream.abort();
      if ((options.abortSignal ?? req.signal).aborted) return clientCancelledResponse();
      return transportState.copilotRefusalResponse(error)
        ?? formatErrorResponse(502, "upstream_error", "GitHub Copilot Auto negotiation failed.");
    }
  };

  const localUpstream = isLocalUpstream(route.provider.baseUrl);
  const connectTimeoutMs = () => providerConnectTimeoutMs(config, responsesTimeoutProvider(options, route.provider));
  const connectMs = resolveConnectTimeoutMs(connectTimeoutMs(), { localUpstream });
  const sendConnectMs = () => route.provider.authMode === "forward"
    ? resolveConnectTimeoutMs(connectTimeoutMs(), { localUpstream: isLocalUpstream(route.provider.baseUrl) })
    : 0;
  transportState.activeAdapter = transportState.adapter;
  const handoffReplay = transportState.credentialReplayHandoff;
  transportState.credentialReplayHandoff = undefined;

  const localTerminal = transportState.activeAdapter.localTerminal?.(parsed);
  if (localTerminal) {
    return buildAdapterLocalTerminalResponse(localTerminal.reason, requestContext, requestState, responseEffects, upstream, cleanupUpstreamAbort);
  }

  const initialBuilt = await buildInitialAdapterRequest(
    requestContext, admissionState, requestState, transportState, responseEffects, upstream, cleanupUpstreamAbort, handoffReplay,
  );
  if (initialBuilt instanceof Response) return initialBuilt;
  const { builtInitialRequest, inputTokenEstimate } = initialBuilt;

  transportState.sameTargetRequest = builtInitialRequest;
  transportState.sameTargetParsed = parsed;
  transportState.sameTargetToken = transportState.transportToken;

  const imageRecovery = route.provider.anthropicImageContextRecovery === true && transportState.activeAdapter.name === "anthropic"
    ? createAnthropicImageRecovery(requestContext, requestState, transportState, sendBudgetState, connectMs)
    : undefined;
  const autoPauseEnabled = effectiveAccountAutoPause(config.providers[route.providerName]) !== undefined;
  const billingPoolRequest = isAnthropicBillingKeyPool(route.provider);
  const shouldDeferGenericSend = (request: AdapterRequest) =>
    billingPoolRequest
    || (route.providerName === "github-copilot" && route.provider.authMode !== "forward")
    || hostedAdvisorCredentials.has(request);
  const recoveryFlags = {
    billingRecoveryActive: false,
    oauth401ReplayAttempted: transportState.oauth401ReplayAttempted,
  };
  const reserveCompactRetrySpend = () =>
    sendBudgetState.compactHandoffSendCeiling !== undefined && sendBudgetState.adapterSendBudget?.spendEnforced === true;
  const callerBoundedBudget = sendBudgetState.adapterSendBudget !== undefined && (
    sendBudgetState.adapterSendBudget.explicitSendCeiling !== undefined
    || sendBudgetState.adapterSendBudget.policy.maxTotalModelSends < CODEX_TEXT_GUARDED_BUDGET_POLICY.maxTotalModelSends
  );
  const genericRefetchCountsSends = () =>
    !!sendBudgetState.workflowRootId || options.comboAttempt === true || callerBoundedBudget
    || sendBudgetState.adapterSendBudget?.spendEnforced === true
    || transientRetryPolicyFor(route.provider) !== null || resetReplayPolicyFor(route.provider) !== null
    || !!transportState.anthropicInstance || billingPoolRequest || recoveryFlags.billingRecoveryActive
    || autoPauseEnabled || imageRecovery !== undefined;

  const baseRuntime = {
    requestContext,
    admissionState,
    requestState,
    transportState,
    responseEffects,
    sendBudgetState,
    upstream,
    cleanupUpstreamAbort,
    connectTimeoutMs,
    connectMs,
    sendConnectMs,
    claimPreHeaderResend,
    resolveRotatedCopilotSelection,
    imageRecovery,
    autoPauseEnabled,
    billingPoolRequest,
    shouldDeferGenericSend,
    recoveryFlags,
    reserveCompactRetrySpend,
    callerBoundedBudget,
    genericRefetchCountsSends,
  };

  const initialResult = await dispatchInitialAdapterRequest(baseRuntime, builtInitialRequest, inputTokenEstimate, handoffReplay);
  if (!(initialResult instanceof Response)) return initialResult.failed;

  const responseRef = { current: initialResult };
  const opaqueBlobRecoveryGuard: OpaqueBlobRecoveryGuard = { attempted: false };
  const thinkingSignatureRecovery = createAnthropicThinkingRecovery(
    parsed, upstream.signal, opaqueBlobRecoveryGuard, () => !sendBudgetState.sendBudgetExhausted(), logCtx,
  );
  const rateLimitPolicy = rateLimitRetryPolicyFor(route.provider);
  const rateLimitState = { retries: 0 };

  const runtime: AdapterDispatchRuntime = {
    ...baseRuntime,
    responseRef,
    retainFailureResponse: async () => (responseRef.current = (await retainAdapterFailureResponse(responseRef.current, upstream.signal)).response),
    rateLimitPolicy,
    rateLimitState,
    thinkingSignatureRecovery,
    opaqueBlobRecoveryGuard,
    rebuildAndRefetch: (recovery, onDispatch, preserveFailureResponse, staged) =>
      executeAdapterRebuildAndRefetch(runtime, recovery, onDispatch, preserveFailureResponse, staged),
  };

  if (!responseRef.current.ok) {
    const recoveredTerminal = await runAdapterRecoveryLoop(runtime);
    if (recoveredTerminal) return recoveredTerminal;
    if (!responseRef.current.ok) return finalizeAdapterTerminalFailure(runtime);
  }

  bindAnthropicRejectionResponse(transportState.sameTargetRequest, responseRef.current);
  cancelBodyOnAbort(responseRef.current.body, upstream.signal);

  const refetchThinkingSignature = () => {
    transportState.invalidateSameTargetRequest();
    return runtime.rebuildAndRefetch("opaque-blob-rejection");
  };

  return {
    upstream,
    cleanupUpstreamAbort,
    get connectMs() { return resolveConnectTimeoutMs(connectTimeoutMs(), { localUpstream: this.localUpstream }); },
    get stallTimeoutMs() { return resolveStallTimeoutMs(providerStallTimeoutSec(config, responsesTimeoutProvider(options, route.provider)), { localUpstream: this.localUpstream }); },
    get localUpstream() { return isLocalUpstream(transportState.sameTargetRequest?.url ?? route.provider.baseUrl); },
    upstreamResponse: responseRef.current,
    thinkingSignatureRecovery,
    refetchThinkingSignature,
    rateLimitPolicy,
    get rateLimitRetries(): number {
      return rateLimitState.retries;
    },
    set rateLimitRetries(value: number) {
      rateLimitState.retries = value;
    },
  };
}

export type AdapterExchange = Exclude<Awaited<ReturnType<typeof prepareAdapterExchange>>, Response>;
