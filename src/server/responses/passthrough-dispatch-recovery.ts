import { bindOAuthSnapshotToProvider } from "../../lib/provider-egress";
import { providerAffinityGenerationIsCurrent } from "../../providers/api-key-selection";
import { markProxyError } from "../../lib/client-error-body";
import { CodexInstallationIdUnavailableError } from "../../codex/installation-id";
import {
  recoverAutoPausedAccount,
  rotatePassthroughKeyOn429,
  shouldAttemptPassthroughGenericFailover,
  pickPassthroughGenericFailoverAccount,
} from "./passthrough-key-rotation";
import { createAutoPauseRefreshErrorMapper } from "./account-auto-pause-recovery";
import { adoptCodexWsStage, capturePassthroughAffinity } from "./passthrough-observations";
import { recordDistributedResponseFailure } from "../../providers/api-key-response-ownership";
import { nativeResponseControlEligible } from "./native-response-control";
import type { ResponsesRequestContext, ResponsesAdmissionState } from "./core-options";
import type { PreparedResponsesRequest } from "./request-prepare";
import type { ResponsesTransport } from "./request-transport";
import type { ResponsesEffects } from "./response-effects";
import { transientSendCapFor, type ResponsesSendBudget } from "./request-send-budget";
import { isCanonicalOpenAiForwardProvider } from "../../providers/openai-tiers";
import { releaseCodexAuthContextProbeLease, createCodexAuthDispatchGuard, type CodexAuthContext } from "../../codex/auth-context";
import { formatErrorResponse } from "../../bridge";
import { redactSecretString } from "../../lib/redact";
import type { AdapterRequest } from "../../adapters/base";
import { resolveProviderTransport } from "../../providers/xai-transport";
import { noteAttemptRecoveryWithheld, type RequestLogContext } from "../request-log";
import { fetchWithHeaderTimeout, providerFetch, safeHostLabel } from "./fetch-helpers";
import { clientCancelledResponse } from "./core-errors";
import {
  usesCodexForwardPoolAuth,
  codexWsQuotaObserver,
  codexPoolAccountModel400Denial,
  shouldRetryCodexPoolAccountQuota,
  shouldRetryCodexPoolAccountTransient,
  retryCodexPoolOnAlternateAccount,
  type PoolPreOutputRefusals,
  type subscriptionPreOutputRefusalHold,
} from "./core-codex-account";
import type { createNativeContinuationDispatch } from "./native-continuation-send";
import { codexAuthContextLogLabel } from "../../codex/account-label";
import { clearCodexModelDenialEvidence, recordCodexModelDenialEvidence } from "../../codex/model-entitlements";
import { codexWsSocketDeathStage, isCodexWsUpstreamResponse } from "./codex-ws-wire";
import { capturePhysicalSendRecovery } from "./codex-ws-send-accounting";
import {
  SendBudgetExhaustedError,
  errorDestinationLabel,
  fetchWithTransientRetry,
  applyUpstreamRecoveryInit,
  isNonReplayableResponse,
  isConnectionResetError,
  settleOperatorReplacement,
  refetchAfterProtocolSafeReset,
  replayRefusalResponse,
  retainPacedRetryResponse,
  prepareSameTarget429Wait,
  sleepWithAbort,
} from "../../lib/upstream-retry";
import { captureAccountAutoPauseAttempt, wasAccountAutoPaused, wasPermanentAccountRefusal } from "../../oauth/account-auto-pause";
import { recordCodexUpstreamOutcome } from "../../codex/routing";
import type { OpaqueBlobRecoveryGuard } from "./core-opaque-recovery";
import {
  rateLimitRetryPolicyFor,
  rateLimitRetryDelayMs,
  transientRetryPolicyFor,
} from "../../providers/key-failover";
import {
  hasOutboundFlexServiceTier,
  recoverPassthroughEffortAndConfigRepairs,
  recoverPassthroughFlexTierDowngrade,
} from "./adapter-terminal-recovery";
import type { AttemptRecoveryKind } from "../../usage/log";
import { resolveWireProtocolOverride } from "../adapter-resolve";
import { refreshPoolForwardAuth, refreshNativeMainForwardAuth, withClaudeNativeSession } from "./core-auth";
import { bindRouteReasoningReplayScope } from "./core-replay";
import type { OAuthAccessSnapshot } from "../../oauth";
import { publicOAuthErrorPresentation, OAuthTokenRefreshBusyError, publicOAuthAuthenticationErrorMessage } from "../../oauth";
import { resolveCopilotApiBaseUrl } from "../../oauth/github-copilot";
import {
  hasEligibleGenericOAuthFailoverTarget,
  isGenericOAuthFailoverEnabled,
  rotateGenericOAuthAccountOn429,
  failoverAccountSnapshot,
} from "../../oauth/generic-account-failover";
import {
  attemptOpaqueBlobRecovery,
  isEncryptedFunctionOutputRejection,
  retainedReasoningStreamCandidate,
  retainedReasoningStreamRejection,
  outboundResponsesBodyCarriesEncryptedFunctionOutput,
  resetStreamedOpaqueBlobLogContext,
  consoleGoUploadRejectionBody,
  CONSOLE_GO_UPLOAD_RETRY_DELAY_MS,
} from "./core-opaque-recovery";
import { preflightComboStreamResponse } from "./combo-stream-preflight";
import type { RequestFailureStage } from "../../lib/request-failure-model";
import { UnsafePhysicalReplacement } from "./reset-replay";
import type { createNativeReplayGuard } from "./native-replay-guard";
import { ENCRYPTED_FUNCTION_OUTPUT_REJECTION } from "../../lib/errors";
import { isTransientConsoleGoUploadRejection } from "../../providers/opencode-zen-rate-limit";
import { isResetReplacementStream, selectPassthroughResetResponse } from "./passthrough-completion";
import type { physicalSendAccounting } from "./deferred-send-reporter";

/** Transfer an uncommitted Copilot exchange to the existing translated pipeline without new admission. */
export interface PassthroughAdapterHandoff { kind: "adapter-handoff" }

export type PassthroughCredentialReplay = ReturnType<ResponsesTransport["createCredentialReplayAttempt"]>;

export interface PassthroughRecoveryContext {
  requestContext: Pick<ResponsesRequestContext, "config" | "logCtx" | "options" | "req">;
  admissionState: ResponsesAdmissionState;
  requestState: Pick<
    PreparedResponsesRequest,
    | "route"
    | "parsed"
    | "translatorBudget"
    | "selectedForwardHeaders"
    | "inboundWire"
    | "substituteMainCredential"
    | "callerAuthHeaders"
    | "subagentFallbackAccountId"
  >;
  transportState: Pick<
    ResponsesTransport,
    | "adapter"
    | "genericFailoverAccountId"
    | "oauthDispatch"
    | "recoverAutoPausedSelection"
    | "resolveSelectionAdapter"
    | "resolveCopilotSelection"
    | "copilotRefusalResponse"
    | "oauth401ReplayAttempted"
    | "isOAuth401ReplayProvider"
    | "sentOAuthSnapshot"
    | "refreshResolvedOAuthSelection"
    | "replayOAuthCredentialSnapshot"
    | "genericFailovers"
    | "genericFailoverLimit"
    | "applyFailoverSnapshot"
    | "noteRoutedAttemptSend"
    | "createCredentialReplayAttempt"
  >;
  responseEffects: Pick<ResponsesEffects, "refreshRequestToolAliases" | "plaintextV2AgentMessageToolNames">;
  sendBudgetState: Pick<
    ResponsesSendBudget,
    | "remainingTransientSendBudget"
    | "sendBudgetExhausted"
    | "ambiguousResendSpent"
    | "reserveCredentialHop"
    | "pendingHopPermit"
    | "workflowRootId"
    | "sendsUsed"
    | "targetSendsUsed"
    | "compactHandoffSendCeiling"
    | "noteTargetSends"
    | "adapterSendBudget"
  >;
  codexWsCaller: string | undefined;
  upstream: AbortController;
  cleanupUpstreamAbort: () => void;
  upstreamRequestsStream: boolean;
  canonicalBufferedJson: boolean;
  connectMs: number;
  sendConnectMs: () => number;
  transientSendPolicy: () => ReturnType<typeof transientRetryPolicyFor>;
  reserveRetrySpend: () => boolean;
  transientSendAttempts: () => number;
  configuredTransientSendBudgetExhausted: () => boolean;
  replayGuard: ReturnType<typeof createNativeReplayGuard>;
  recordPhysicalSend: ReturnType<typeof createNativeReplayGuard>["sendHandler"];
  ambiguousResend: () => { selfContained: boolean } | undefined;
  claimRecoveryResend: (stage: RequestFailureStage) => boolean;
  claimPreHeaderResend: () => boolean;
  copilotSendAccounting: (permit?: ResponsesSendBudget["pendingHopPermit"]) => ReturnType<typeof physicalSendAccounting>;
  sendAmbiguousReplacement: (signal?: AbortSignal) => Promise<Response>;
  refuseOversizedOutboundBody: (builtRequest: AdapterRequest, refusalAuthCtx?: CodexAuthContext) => Response | undefined;
  transportFailureResponse: (err: unknown, replay?: PassthroughCredentialReplay) => Response | PassthroughAdapterHandoff;
  bindRefreshedAdapter: (refreshedAdapter: ResponsesTransport["adapter"], publishAttempt?: boolean) => void;
  handoffToChat: (refreshedAdapter: ResponsesTransport["adapter"], replay?: PassthroughCredentialReplay) => PassthroughAdapterHandoff;
  refreshUndeclaredToolGuard: (builtRequest: AdapterRequest) => void;
  adoptObservedResponse: <T extends Response>(response: T) => T;
  onContinuationDispatch: ReturnType<typeof createNativeContinuationDispatch>;
  preOutputRefusals: PoolPreOutputRefusals;
  preOutputRefusalHold: () => ReturnType<typeof subscriptionPreOutputRefusalHold>;
  fetchCredentialReplay: (
    commit: PassthroughCredentialReplay,
    adapter: string,
    notify?: () => void,
    retryFrom?: Response,
  ) => Promise<Response>;
  rebuildAndRefetch: (
    recovery: AttemptRecoveryKind,
    preserveFailureResponse?: Response,
    staged?: PassthroughCredentialReplay,
  ) => Promise<Response | { failed: Response | PassthroughAdapterHandoff }>;
  getRequest: () => AdapterRequest;
  setRequest: (req: AdapterRequest) => void;
  getPassthroughEstimate: () => number | undefined;
  getLastDistributedResponse: () => Response | undefined;
  responseRef: { current: Response };
  state: {
    oauth401ReplayAttempted: boolean;
    codex401ReplayKind: "main" | "stored" | null;
    pool401OutcomeSettled: boolean;
    rateLimitRetries: number;
  };
}

type RecoveryStepOutcome =
  | { kind: "noop" }
  | { kind: "continue" }
  | { kind: "break" }
  | { kind: "return"; response: Response | PassthroughAdapterHandoff };

async function tryPassthroughCodex401Replay(ctx: PassthroughRecoveryContext): Promise<RecoveryStepOutcome> {
  const { config, logCtx, options, req } = ctx.requestContext;
  const { route, parsed, translatorBudget, inboundWire, substituteMainCredential } = ctx.requestState;
  const { admissionState, transportState, sendBudgetState, upstream } = ctx;
  const current = ctx.responseRef.current;
  if (
    current.status !== 401
    || wasPermanentAccountRefusal(current)
    || !usesCodexForwardPoolAuth(admissionState.authCtx, route.provider)
    || ctx.state.codex401ReplayKind !== null
  ) return { kind: "noop" };

  ctx.state.codex401ReplayKind = admissionState.authCtx.kind === "pool" ? "stored" : "main";
  const canReplay = (ctx.transientSendPolicy() === null && sendBudgetState.adapterSendBudget?.explicitSendCeiling === undefined)
    || sendBudgetState.remainingTransientSendBudget(ctx.transientSendAttempts()) > 0;
  const commit = canReplay ? transportState.createCredentialReplayAttempt(current.status, "oauth-401") : undefined;
  const retryFrom = canReplay && ctx.reserveRetrySpend() ? await retainPacedRetryResponse(current, upstream.signal) : undefined;
  if (canReplay && !retryFrom) {
    try { void current.body?.cancel().catch(() => {}); } catch { /* already consumed */ }
  }
  const poolAuthCtx = admissionState.authCtx.kind === "pool" ? admissionState.authCtx : undefined;
  const poolReplay = poolAuthCtx
    ? await refreshPoolForwardAuth({ req, config, route, authCtx: poolAuthCtx, substituteMainCredential, options, logCtx: canReplay ? logCtx : undefined })
    : undefined;
  const replay = poolReplay
    ?? await refreshNativeMainForwardAuth({ req, config, route, authCtx: admissionState.authCtx, substituteMainCredential, options });
  if (poolAuthCtx && poolReplay && !poolReplay.ok && poolReplay.quarantine) {
    recordCodexUpstreamOutcome(config, poolAuthCtx.accountId, 401, {
      threadId: poolAuthCtx.affinityKey,
      fixedAccount: poolAuthCtx.fixedAccount,
      modelId: route.modelId,
      writerGeneration: poolAuthCtx.writerGeneration,
      credentialGeneration: poolReplay.quarantineGeneration ?? poolAuthCtx.generation,
    });
  }
  if (!commit) {
    if (!replay.ok) void replay.response.body?.cancel().catch(() => {});
    if (upstream.signal.aborted || req.signal.aborted) {
      void current.body?.cancel().catch(() => {});
      upstream.abort();
      releaseCodexAuthContextProbeLease(admissionState.authCtx);
      return { kind: "return", response: clientCancelledResponse() };
    }
    ctx.state.pool401OutcomeSettled = true;
    return { kind: "break" };
  }
  if (!replay.ok) {
    void retryFrom?.body?.cancel().catch(() => undefined);
    upstream.abort();
    releaseCodexAuthContextProbeLease(admissionState.authCtx);
    return { kind: "return", response: replay.response };
  }
  const rejectedAuthCtx = admissionState.authCtx;
  const rejectedAccountLabel = logCtx.accountLogLabel;
  const rejectedProvider = route.provider;
  admissionState.authCtx = replay.authCtx;
  if (retryFrom) logCtx.accountLogLabel = codexAuthContextLogLabel(replay.authCtx, config);
  route.provider = replay.provider;
  ctx.requestState.selectedForwardHeaders = withClaudeNativeSession(replay.headers, replay.provider, options.claudeNativeSessionId);
  const replayAdapter = transportState.resolveSelectionAdapter(
    resolveWireProtocolOverride(route.providerName, route.modelId, replay.provider, inboundWire, route.staticPolicy),
    config.cacheRetention,
  );
  if (!("passthrough" in replayAdapter) || !replayAdapter.passthrough) {
    upstream.abort();
    return { kind: "return", response: formatErrorResponse(502, "upstream_error", "Native main refresh changed the provider wire unexpectedly") };
  }
  bindRouteReasoningReplayScope({
    parsed,
    providerName: route.providerName,
    provider: replay.provider,
    adapterName: replayAdapter.name,
    codexAuthContext: admissionState.authCtx,
    forwardHeaders: ctx.requestState.selectedForwardHeaders,
  });
  let builtReq = ctx.getRequest();
  try {
    builtReq = await replayAdapter.buildRequest(parsed, {
      headers: ctx.requestState.selectedForwardHeaders,
      providerName: route.providerName,
      translatorBudget,
      ...(logCtx.otlpSpan?.traceparent ? { otlpTraceparent: logCtx.otlpSpan.traceparent } : {}),
    });
    ctx.setRequest(builtReq);
    ctx.responseEffects.refreshRequestToolAliases(builtReq);
    ctx.refreshUndeclaredToolGuard(builtReq);
    const replayBodyRefusal = ctx.refuseOversizedOutboundBody(builtReq);
    if (replayBodyRefusal) return { kind: "return", response: replayBodyRefusal };
    let replayNotified = false;
    ctx.responseRef.current = await ctx.fetchCredentialReplay(commit, replayAdapter.name, () => {
      if (ctx.state.codex401ReplayKind === "stored" && !replayNotified) {
        replayNotified = true;
        options.onStoredPool401ReplayDispatched?.();
      }
    }, retryFrom);
  } catch (err) {
    return { kind: "return", response: ctx.transportFailureResponse(err) };
  } finally {
    builtReq.releaseBodyObservation?.();
  }
  if (retryFrom && ctx.responseRef.current === retryFrom) {
    admissionState.authCtx = rejectedAuthCtx;
    logCtx.accountLogLabel = rejectedAccountLabel;
    route.provider = rejectedProvider;
    releaseCodexAuthContextProbeLease(replay.authCtx);
    ctx.state.pool401OutcomeSettled = true;
    return { kind: "break" };
  }
  return { kind: "continue" };
}

async function tryPassthroughOAuth401Replay(ctx: PassthroughRecoveryContext): Promise<RecoveryStepOutcome> {
  const { config, logCtx, options, req } = ctx.requestContext;
  const { route, parsed, translatorBudget, inboundWire } = ctx.requestState;
  const { admissionState, transportState, sendBudgetState, upstream } = ctx;
  const current = ctx.responseRef.current;
  if (
    current.status !== 401
    || wasPermanentAccountRefusal(current)
    || !transportState.isOAuth401ReplayProvider
    || !transportState.sentOAuthSnapshot
    || ctx.state.oauth401ReplayAttempted
    || sendBudgetState.sendBudgetExhausted(ctx.transientSendAttempts())
  ) return { kind: "noop" };

  ctx.state.oauth401ReplayAttempted = transportState.oauth401ReplayAttempted = true;
  const commit = transportState.createCredentialReplayAttempt(current.status, "oauth-401");
  try { void current.body?.cancel().catch(() => {}); } catch { /* already consumed/closed */ }
  let refreshed: OAuthAccessSnapshot;
  try {
    refreshed = await transportState.refreshResolvedOAuthSelection(transportState.sentOAuthSnapshot);
  } catch (err) {
    upstream.abort();
    releaseCodexAuthContextProbeLease(admissionState.authCtx);
    if (options.abortSignal?.aborted || req.signal.aborted) return { kind: "return", response: clientCancelledResponse() };
    if (err instanceof OAuthTokenRefreshBusyError) {
      return { kind: "return", response: markProxyError(formatErrorResponse(503, "server_error", publicOAuthAuthenticationErrorMessage(err), { retryAfter: "1" }), publicOAuthErrorPresentation(err)) };
    }
    return { kind: "return", response: markProxyError(formatErrorResponse(401, "authentication_error", publicOAuthAuthenticationErrorMessage(err)), publicOAuthErrorPresentation(err)) };
  }
  if (route.providerName === "kiro") parsed._kiroAuthContext = { ...(refreshed.kiro ?? {}) };
  const baseRouteProvider = route.provider;
  let refreshedProvider = bindOAuthSnapshotToProvider(
    resolveProviderTransport(
      route.providerName,
      bindOAuthSnapshotToProvider(baseRouteProvider, refreshed, { setApiKey: true }),
      parsed.options.promptCacheKey,
      route.providerName === "github-copilot" ? resolveCopilotApiBaseUrl(refreshed.apiBaseUrl) : undefined,
    ),
    refreshed,
    { baseProvider: baseRouteProvider },
  );
  try {
    await transportState.resolveCopilotSelection(parsed, false, refreshedProvider);
  } catch (err) {
    return { kind: "return", response: ctx.transportFailureResponse(err) };
  }
  refreshedProvider = route.provider;
  if (route.providerName !== "github-copilot") {
    transportState.sentOAuthSnapshot = refreshed;
    transportState.replayOAuthCredentialSnapshot = { accountId: refreshed.accountId, generation: refreshed.generation };
  }
  const refreshedAdapter = transportState.resolveSelectionAdapter(
    resolveWireProtocolOverride(route.providerName, route.modelId, refreshedProvider, inboundWire, route.staticPolicy),
    config.cacheRetention,
  );
  ctx.bindRefreshedAdapter(refreshedAdapter, false);
  if (!("passthrough" in refreshedAdapter) || !refreshedAdapter.passthrough) {
    if (route.providerName === "github-copilot" && refreshedAdapter.name === "openai-chat") {
      return { kind: "return", response: ctx.handoffToChat(refreshedAdapter, commit) };
    }
    upstream.abort();
    return { kind: "return", response: formatErrorResponse(502, "upstream_error", "OAuth refresh changed the provider wire unexpectedly") };
  }
  let builtReq: AdapterRequest;
  try {
    builtReq = await refreshedAdapter.buildRequest(parsed, {
      headers: ctx.requestState.selectedForwardHeaders,
      providerName: route.providerName,
      translatorBudget,
      ...(logCtx.otlpSpan?.traceparent ? { otlpTraceparent: logCtx.otlpSpan.traceparent } : {}),
    });
    ctx.setRequest(builtReq);
    ctx.responseEffects.refreshRequestToolAliases(builtReq);
  } catch (err) {
    if (err instanceof CodexInstallationIdUnavailableError) return { kind: "return", response: ctx.transportFailureResponse(err) };
    upstream.abort();
    if (options.abortSignal?.aborted) return { kind: "return", response: clientCancelledResponse() };
    const msg = err instanceof Error ? err.message : String(err);
    return { kind: "return", response: formatErrorResponse(400, "invalid_request_error", redactSecretString(msg)) };
  }
  ctx.refreshUndeclaredToolGuard(builtReq);
  const refreshedBodyRefusal = ctx.refuseOversizedOutboundBody(builtReq);
  if (refreshedBodyRefusal) return { kind: "return", response: refreshedBodyRefusal };
  try {
    ctx.responseRef.current = await ctx.fetchCredentialReplay(commit, refreshedAdapter.name);
  } catch (err) {
    return { kind: "return", response: ctx.transportFailureResponse(err, commit) };
  } finally {
    builtReq.releaseBodyObservation?.();
  }
  return { kind: "noop" };
}

async function tryPassthroughGenericOAuthFailover(ctx: PassthroughRecoveryContext): Promise<RecoveryStepOutcome> {
  const { config, logCtx, options } = ctx.requestContext;
  const { route, parsed, inboundWire } = ctx.requestState;
  const { transportState, sendBudgetState } = ctx;
  const current = ctx.responseRef.current;
  if (
    !await shouldAttemptPassthroughGenericFailover(current, options.abortSignal)
    || isNonReplayableResponse(current)
    || !transportState.genericFailoverAccountId
    || transportState.genericFailovers >= transportState.genericFailoverLimit
    || !isGenericOAuthFailoverEnabled(config, route.providerName)
  ) return { kind: "noop" };

  const recoveryKind = current.status === 429 ? "oauth-account-429" : "oauth-account-403";
  const hop = sendBudgetState.reserveCredentialHop("auth-recovery", `${route.providerName}|${route.modelId}|${recoveryKind}`, true);
  if (!hop.allowed) {
    if (hasEligibleGenericOAuthFailoverTarget(route.providerName, transportState.genericFailoverAccountId, Date.now(), route.modelId)) {
      noteAttemptRecoveryWithheld(logCtx.activeAttempt, "rotation-send-budget");
    }
    return { kind: "noop" };
  }
  let transferred = false;
  try {
    const nextAccountId = current.status === 429
      ? rotateGenericOAuthAccountOn429(
          config, route.providerName, transportState.genericFailoverAccountId, current.headers.get("retry-after"), Date.now(), route.modelId,
        )
      : pickPassthroughGenericFailoverAccount(
          config, route.providerName, transportState.genericFailoverAccountId, current, route.modelId,
        );
    let snapshot: OAuthAccessSnapshot | undefined;
    let commit: PassthroughCredentialReplay | undefined;
    if (nextAccountId) {
      commit = transportState.createCredentialReplayAttempt(current.status, recoveryKind);
      try { snapshot = await failoverAccountSnapshot(route.providerName, nextAccountId); }
      catch { /* Keep the original 429 body readable when the next credential is unavailable. */ }
    }
    if (snapshot && await transportState.applyFailoverSnapshot(snapshot)) {
      transportState.genericFailovers += 1;
      route.provider = resolveProviderTransport(
        route.providerName, route.provider, parsed.options.promptCacheKey, transportState.sentOAuthSnapshot?.apiBaseUrl,
      );
      const rotatedAdapter = transportState.resolveSelectionAdapter(
        resolveWireProtocolOverride(route.providerName, route.modelId, route.provider, inboundWire, route.staticPolicy),
        config.cacheRetention,
      );
      ctx.bindRefreshedAdapter(rotatedAdapter, false);
      try { void current.body?.cancel().catch(() => {}); } catch { /* already closed */ }
      sendBudgetState.pendingHopPermit = hop.permit;
      if (route.providerName === "github-copilot" && rotatedAdapter.name === "openai-chat") {
        transferred = true;
        return { kind: "return", response: ctx.handoffToChat(rotatedAdapter, commit) };
      }
      const result = await ctx.rebuildAndRefetch(recoveryKind, undefined, commit);
      sendBudgetState.pendingHopPermit = undefined;
      if ("failed" in result) return { kind: "return", response: result.failed };
      ctx.responseRef.current = result;
      return { kind: "continue" };
    }
  } catch (err) {
    try { void current.body?.cancel().catch(() => {}); } catch { /* already closed */ }
    return { kind: "return", response: ctx.transportFailureResponse(err) };
  } finally {
    if (!transferred) {
      if (sendBudgetState.pendingHopPermit === hop.permit) sendBudgetState.pendingHopPermit = undefined;
      hop.permit?.release();
    }
  }
  return { kind: "noop" };
}

async function tryPassthroughSameTarget429Retry(
  ctx: PassthroughRecoveryContext,
  rateLimitPolicy: ReturnType<typeof rateLimitRetryPolicyFor>,
): Promise<RecoveryStepOutcome> {
  const { config, options } = ctx.requestContext;
  const { route, parsed } = ctx.requestState;
  const { admissionState, transportState, sendBudgetState, upstream } = ctx;
  while (
    ctx.responseRef.current.status === 429
    && !isNonReplayableResponse(ctx.responseRef.current)
    && rateLimitPolicy !== null
    && providerAffinityGenerationIsCurrent(config, route.providerName, route.provider)
    && ctx.state.rateLimitRetries < rateLimitPolicy.attempts
    && !sendBudgetState.sendBudgetExhausted(ctx.transientSendAttempts())
  ) {
    ctx.state.rateLimitRetries += 1;
    const retryAfterHeader = ctx.responseRef.current.headers.get("retry-after");
    const retryFrom = ctx.reserveRetrySpend() ? await retainPacedRetryResponse(ctx.responseRef.current, upstream.signal) : undefined;
    try {
      for await (const _ of prepareSameTarget429Wait({
        body: retryFrom ? null : ctx.responseRef.current.body,
        signal: options.abortSignal,
        delayMs: rateLimitRetryDelayMs(rateLimitPolicy, retryAfterHeader, Date.now()),
      })) {
        // pre-stream: no stall watchdog to feed
      }
    } catch {
      upstream.abort();
      return { kind: "return", response: clientCancelledResponse() };
    }
    if (options.abortSignal?.aborted || upstream.signal.aborted) {
      upstream.abort();
      return { kind: "return", response: clientCancelledResponse() };
    }
    const request = ctx.getRequest();
    const failoverAccounting = ctx.copilotSendAccounting();
    try {
      ctx.responseRef.current = await fetchWithTransientRetry(
        recovery => {
          transportState.noteRoutedAttemptSend(ctx.getPassthroughEstimate(), recovery ?? "rate-limit-429");
          return fetchWithHeaderTimeout(
            request.url,
            applyUpstreamRecoveryInit({ method: request.method, headers: request.headers, body: request.body }, recovery),
            upstream.signal,
            ctx.sendConnectMs(),
            ctx.upstreamRequestsStream,
            providerFetch(route.provider, options.codexWsRuntimeIdentity, {
              httpOnly: ctx.canonicalBufferedJson,
              codexWsCaller: ctx.codexWsCaller,
              captureCodexWsRecovery: capturePhysicalSendRecovery,
              onRecoveryPhysicalDispatch: ctx.recordPhysicalSend(),
              nativeControl: nativeResponseControlEligible(route.provider, options.nativeControl)
                && options.inboundTransport === "websocket"
                && !options.comboAttempt
                && ctx.responseEffects.plaintextV2AgentMessageToolNames.size === 0
                ? options.nativeControl
                : undefined,
              dispatchOverride: transportState.oauthDispatch(request, parsed, "passthrough"),
              onPhysicalDispatch: ctx.recordPhysicalSend(failoverAccounting.onPhysicalDispatch),
              providerName: route.providerName,
              modelId: route.modelId,
              onContinuationDispatch: ctx.onContinuationDispatch,
              accountAutoPause: (name, provider, headers) => captureAccountAutoPauseAttempt(name, provider, { config, codex: admissionState.authCtx }, headers),
              onCodexWsQuota: codexWsQuotaObserver(admissionState.authCtx, route.provider, route.modelId),
              beforeDispatch: isCanonicalOpenAiForwardProvider(route.provider)
                ? createCodexAuthDispatchGuard(admissionState.authCtx, options.codexAuthPolicy ?? config, route.modelId, options.admission, options.visionDescribeTerminal === true)
                : undefined,
            }),
            route.provider.authMode === "forward",
          ).then(ctx.adoptObservedResponse);
        },
        {
          abortSignal: upstream.signal,
          label: safeHostLabel(request.url),
          destination: errorDestinationLabel(request.url),
          attempts: sendBudgetState.remainingTransientSendBudget(ctx.transientSendAttempts()),
          flexTierSent: hasOutboundFlexServiceTier(request.body, parsed),
          reserveRetrySpend: ctx.reserveRetrySpend,
          retryFrom,
          onSendsConsumed: failoverAccounting.report,
          claimAmbiguousResend: ctx.claimPreHeaderResend,
        },
      );
    } catch (err) {
      return { kind: "return", response: ctx.transportFailureResponse(err) };
    }
    if (retryFrom && ctx.responseRef.current === retryFrom) return { kind: "break" };
  }
  return { kind: "noop" };
}

async function tryPassthroughCodexPoolAlternateRetry(
  ctx: PassthroughRecoveryContext,
  captureAffinityResponse: (
    response: Response,
    captureAuthCtx?: CodexAuthContext,
    captureRequest?: AdapterRequest,
    credentialSubstituted?: boolean,
  ) => void,
): Promise<RecoveryStepOutcome> {
  const { config, logCtx, options } = ctx.requestContext;
  const { route, parsed, callerAuthHeaders } = ctx.requestState;
  const { admissionState, sendBudgetState, upstream } = ctx;
  const current = ctx.responseRef.current;
  if (!usesCodexForwardPoolAuth(admissionState.authCtx, route.provider)) return { kind: "noop" };

  let poolRetryOutcome: number | undefined;
  if (current.ok) {
    const gen = admissionState.authCtx.kind === "pool" ? admissionState.authCtx.generation : undefined;
    clearCodexModelDenialEvidence(admissionState.authCtx.accountId, route.modelId, gen);
    clearCodexModelDenialEvidence(admissionState.authCtx.accountId, parsed.modelId, gen);
  }
  const model400Denial = await codexPoolAccountModel400Denial(current, route.modelId, options.abortSignal, parsed.modelId);
  if (wasAccountAutoPaused(current)) {
    poolRetryOutcome = current.status;
  } else if (model400Denial !== undefined) {
    recordCodexModelDenialEvidence(
      admissionState.authCtx.accountId,
      model400Denial,
      admissionState.authCtx.kind === "pool" ? admissionState.authCtx.generation : undefined,
    );
    poolRetryOutcome = 400;
  } else if (!admissionState.authCtx.fixedAccount && await shouldRetryCodexPoolAccountQuota(current, options.abortSignal)) {
    poolRetryOutcome = current.status >= 500 ? 429 : current.status;
  } else if (!admissionState.authCtx.fixedAccount && shouldRetryCodexPoolAccountTransient(current)) {
    poolRetryOutcome = current.status;
  }
  if (poolRetryOutcome === undefined) return { kind: "noop" };

  const storedReplaySpent = ctx.state.codex401ReplayKind === "stored" && !wasAccountAutoPaused(current);
  const retry = await retryCodexPoolOnAlternateAccount({
    callerAuthHeaders,
    config,
    route,
    parsed,
    logCtx,
    options: { ...options, workflowRootId: sendBudgetState.workflowRootId },
    firstAuthCtx: admissionState.authCtx,
    firstResponse: current,
    outcomeStatus: poolRetryOutcome,
    configuredSendsRemaining: ctx.transientSendPolicy()
      ? ctx.transientSendAttempts()
      : sendBudgetState.compactHandoffSendCeiling === undefined
        ? undefined
        : Math.max(0, sendBudgetState.compactHandoffSendCeiling - sendBudgetState.sendsUsed),
    sameAccountOnly: storedReplaySpent,
    upstream,
    connectMs: ctx.connectMs,
    stream: ctx.upstreamRequestsStream,
    httpOnly: ctx.canonicalBufferedJson,
    preOutputRefusalHold: ctx.preOutputRefusalHold(),
    onPhysicalSend: (retryRequest, body) => {
      sendBudgetState.noteTargetSends(1);
      ctx.replayGuard.record(retryRequest, body);
    },
    onResponse: (response, retryAuthCtx, retryRequest) => {
      adoptCodexWsStage(response, logCtx);
      captureAffinityResponse(response, retryAuthCtx, retryRequest, retryAuthCtx.kind !== "main");
    },
  });
  if (retry.kind === "transport") {
    admissionState.authCtx = retry.authCtx;
    return { kind: "return", response: ctx.transportFailureResponse(retry.error) };
  }
  if (retry.kind === "retried") {
    admissionState.authCtx = retry.authCtx;
    ctx.setRequest(retry.request);
    ctx.responseEffects.refreshRequestToolAliases(retry.request);
    ctx.refreshUndeclaredToolGuard(retry.request);
    ctx.responseRef.current = retry.upstreamResponse;
    ctx.requestState.selectedForwardHeaders = retry.selectedForwardHeaders;
    ctx.requestState.subagentFallbackAccountId = retry.authCtx.accountId;
  }
  return { kind: "noop" };
}

async function tryPassthroughStreamedFunctionOutputRecovery(
  ctx: PassthroughRecoveryContext,
  opaqueBlobRecoveryGuard: OpaqueBlobRecoveryGuard,
): Promise<RecoveryStepOutcome> {
  const { logCtx, options } = ctx.requestContext;
  const { parsed } = ctx.requestState;
  const { transportState, sendBudgetState, upstream } = ctx;
  const current = ctx.responseRef.current;
  const request = ctx.getRequest();
  const recoveryContentType = current.headers.get("content-type")?.toLowerCase() ?? "";
  const candidate = current.ok
    && !!current.body
    && (recoveryContentType.includes("text/event-stream") || (!recoveryContentType && ctx.upstreamRequestsStream))
    && !opaqueBlobRecoveryGuard.attempted
    && !ctx.configuredTransientSendBudgetExhausted()
    && (outboundResponsesBodyCarriesEncryptedFunctionOutput(request.body)
      || (!sendBudgetState.ambiguousResendSpent && retainedReasoningStreamCandidate(parsed, request.body)));
  if (!candidate) return { kind: "noop" };

  const preflightLog: RequestLogContext = { model: logCtx.model, provider: logCtx.provider };
  const preflight = await preflightComboStreamResponse(
    current,
    preflightLog,
    payload => {
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
      const type = (payload as { type?: unknown }).type;
      const decryptRejection = (type === "error" || type === "response.failed" || type === "response.incomplete")
        && isEncryptedFunctionOutputRejection(JSON.stringify(payload));
      if (decryptRejection) preflightLog.upstreamError = ENCRYPTED_FUNCTION_OUTPUT_REJECTION;
      return decryptRejection || (!sendBudgetState.ambiguousResendSpent && retainedReasoningStreamRejection(payload, parsed, request.body, preflightLog));
    },
    { allowMissingContentType: !recoveryContentType && ctx.upstreamRequestsStream, replayReadErrors: true },
  );
  if (options.abortSignal?.aborted) return { kind: "return", response: ctx.transportFailureResponse(options.abortSignal.reason) };
  ctx.responseRef.current = preflight.response;
  if (preflight.kind === "failed") {
    if (!ctx.configuredTransientSendBudgetExhausted() && !sendBudgetState.ambiguousResendSpent) {
      const streamedOpaqueRecovery = await attemptOpaqueBlobRecovery({
        response: ctx.responseRef.current,
        outboundBody: request.body,
        adapterName: transportState.adapter.name,
        parsed,
        guard: opaqueBlobRecoveryGuard,
        signal: upstream.signal,
        preserveResponse: ctx.reserveRetrySpend(),
      }, ctx.rebuildAndRefetch);
      if (streamedOpaqueRecovery.kind === "failed") return { kind: "return", response: streamedOpaqueRecovery.response };
      if (streamedOpaqueRecovery.kind === "recovered") {
        resetStreamedOpaqueBlobLogContext(logCtx);
        ctx.responseRef.current = streamedOpaqueRecovery.response;
        return { kind: "continue" };
      }
    }
    logCtx.upstreamError = preflightLog.upstreamError;
    logCtx.terminalHttpStatus = preflightLog.terminalHttpStatus;
    logCtx.terminalErrorCode = preflightLog.terminalErrorCode;
    logCtx.terminalIncompleteReason = preflightLog.terminalIncompleteReason;
    if (sendBudgetState.ambiguousResendSpent) ctx.responseRef.current = settleOperatorReplacement(ctx.responseRef.current);
  }
  return { kind: "noop" };
}

async function tryPassthroughWsSocketDeathReplacement(ctx: PassthroughRecoveryContext): Promise<RecoveryStepOutcome> {
  const { sendBudgetState, upstream } = ctx;
  const request = ctx.getRequest();
  const socketDeathStage = codexWsSocketDeathStage(ctx.responseRef.current);
  if (
    !socketDeathStage
    || upstream.signal.aborted
    || sendBudgetState.remainingTransientSendBudget(ctx.transientSendAttempts()) <= 0
    || !ctx.claimRecoveryResend(socketDeathStage)
  ) return { kind: "noop" };

  console.warn(`[upstream-retry] codex websocket died before any Responses event (${safeHostLabel(request.url)}); using one replacement over HTTP`);
  let replacement: Response | undefined;
  let unsafeReplacement = false;
  while (!replacement) {
    try {
      replacement = await ctx.sendAmbiguousReplacement().then(ctx.adoptObservedResponse);
    } catch (err) {
      if (upstream.signal.aborted) return { kind: "return", response: ctx.transportFailureResponse(err) };
      if (ctx.reserveRetrySpend() && err instanceof SendBudgetExhaustedError) return { kind: "break" };
      if (err instanceof UnsafePhysicalReplacement) { unsafeReplacement = true; break; }
      if (
        isConnectionResetError(err)
        && sendBudgetState.remainingTransientSendBudget(ctx.transientSendAttempts()) > 0
        && ctx.claimPreHeaderResend()
      ) continue;
      break;
    }
  }
  if (unsafeReplacement) return { kind: "break" };
  try { void ctx.responseRef.current.body?.cancel().catch(() => {}); } catch { /* already consumed/closed */ }
  ctx.responseRef.current = replacement ? settleOperatorReplacement(replacement) : replayRefusalResponse();
  return { kind: "continue" };
}

export async function runPassthroughRecoveryLoop(
  ctx: PassthroughRecoveryContext,
): Promise<Response | PassthroughAdapterHandoff | undefined> {
  const { config, logCtx, options, req } = ctx.requestContext;
  const { route, parsed, substituteMainCredential } = ctx.requestState;
  const { admissionState, transportState, sendBudgetState, upstream, cleanupUpstreamAbort } = ctx;

  const opaqueBlobRecoveryGuard: OpaqueBlobRecoveryGuard = { attempted: false };
  const configurationUpdateRepairGuard = { attempted: false };
  const flexTierDowngradeGuard = { attempted: false };
  const reasoningEffortDowngradeGuard = { attempted: false };
  const consoleGoUploadRetryGuard = { attempted: false };
  const rateLimitPolicy = rateLimitRetryPolicyFor(route.provider);

  const captureAffinityResponse = (
    response: Response,
    captureAuthCtx: CodexAuthContext = admissionState.authCtx,
    captureRequest: AdapterRequest = ctx.getRequest(),
    credentialSubstituted = substituteMainCredential || captureAuthCtx.kind === "pool" || captureAuthCtx.kind === "main-pool",
  ): void => {
    capturePassthroughAffinity(response, req.headers, captureRequest.headers, captureAuthCtx, route, parsed.modelId, credentialSubstituted);
  };

  passthroughRecovery: for (;;) {
    const flexOutcome = await recoverPassthroughFlexTierDowngrade({
      upstreamResponse: ctx.responseRef.current,
      outboundBody: ctx.getRequest().body,
      parsed,
      guard: flexTierDowngradeGuard,
      signal: upstream.signal,
      configuredBudgetExhausted: ctx.configuredTransientSendBudgetExhausted(),
      shouldRetainFailure: ctx.reserveRetrySpend() || sendBudgetState.adapterSendBudget !== undefined || sendBudgetState.workflowRootId !== undefined,
      isComboAttempt: Boolean(options.comboAttempt),
      rebuildAndRefetch: ctx.rebuildAndRefetch,
    });
    if (flexOutcome.kind === "return") return flexOutcome.response;
    if (flexOutcome.kind === "continue") { ctx.responseRef.current = flexOutcome.response; continue passthroughRecovery; }

    if (wasAccountAutoPaused(ctx.responseRef.current) && route.provider.authMode !== "forward") {
      const recovered = await recoverAutoPausedAccount({
        requestKey: transportState,
        reserve: sendBudgetState.reserveCredentialHop,
        remaining: transientSendCapFor(transientRetryPolicyFor(route.provider)?.attempts, sendBudgetState.targetSendsUsed),
        mapRefreshError: createAutoPauseRefreshErrorMapper(
          ctx.responseRef.current,
          upstream,
          cleanupUpstreamAbort,
          transportState.copilotRefusalResponse,
          () => (options.abortSignal ?? req.signal).aborted,
          clientCancelledResponse,
        ),
        refresh: () => transportState.recoverAutoPausedSelection(parsed),
        refetch: () => ctx.rebuildAndRefetch("oauth-account-429"),
        setPermit: permit => { sendBudgetState.pendingHopPermit = permit; },
      });
      if (!recovered) break;
      if ("failed" in recovered) return recovered.failed;
      ctx.responseRef.current = recovered;
      continue passthroughRecovery;
    }

    const codex401 = await tryPassthroughCodex401Replay(ctx);
    if (codex401.kind === "return") return codex401.response;
    if (codex401.kind === "break") break passthroughRecovery;
    if (codex401.kind === "continue") continue passthroughRecovery;

    if (ctx.state.codex401ReplayKind !== null && ctx.responseRef.current.status === 401 && !wasPermanentAccountRefusal(ctx.responseRef.current)) {
      break;
    }

    const oauth401 = await tryPassthroughOAuth401Replay(ctx);
    if (oauth401.kind === "return") return oauth401.response;

    const genericFailover = await tryPassthroughGenericOAuthFailover(ctx);
    if (genericFailover.kind === "return") return genericFailover.response;
    if (genericFailover.kind === "continue") continue passthroughRecovery;

    const sameTarget429 = await tryPassthroughSameTarget429Retry(ctx, rateLimitPolicy);
    if (sameTarget429.kind === "return") return sameTarget429.response;
    if (sameTarget429.kind === "break") break passthroughRecovery;

    const keyRotation = await rotatePassthroughKeyOn429({
      config,
      route,
      parsed,
      response: ctx.responseRef.current,
      adapterName: transportState.adapter.name,
      signal: upstream.signal,
      budgetSpent: () => sendBudgetState.sendBudgetExhausted(ctx.transientSendAttempts()),
      refetch: recovery => ctx.rebuildAndRefetch(recovery),
    });
    if (keyRotation) {
      if ("failed" in keyRotation) return keyRotation.failed;
      ctx.responseRef.current = keyRotation;
      continue passthroughRecovery;
    }

    recordDistributedResponseFailure(ctx.getLastDistributedResponse() ?? ctx.responseRef.current, config, route.providerName, options.abortSignal);
    captureAffinityResponse(ctx.responseRef.current);

    const poolRetry = await tryPassthroughCodexPoolAlternateRetry(ctx, captureAffinityResponse);
    if (poolRetry.kind === "return") return poolRetry.response;

    ctx.responseRef.current = ctx.preOutputRefusals.restore(ctx.responseRef.current);

    if (!ctx.configuredTransientSendBudgetExhausted()) {
      const opaqueBlobRecovery = await attemptOpaqueBlobRecovery({
        response: ctx.responseRef.current,
        outboundBody: ctx.getRequest().body,
        adapterName: transportState.adapter.name,
        parsed,
        guard: opaqueBlobRecoveryGuard,
        signal: upstream.signal,
        preserveResponse: ctx.reserveRetrySpend(),
      }, ctx.rebuildAndRefetch);
      if (opaqueBlobRecovery.kind === "failed") return opaqueBlobRecovery.response;
      if (opaqueBlobRecovery.kind === "recovered") {
        ctx.responseRef.current = opaqueBlobRecovery.response;
        continue passthroughRecovery;
      }
    }

    const streamedFn = await tryPassthroughStreamedFunctionOutputRecovery(ctx, opaqueBlobRecoveryGuard);
    if (streamedFn.kind === "return") return streamedFn.response;
    if (streamedFn.kind === "continue") continue passthroughRecovery;

    if (!consoleGoUploadRetryGuard.attempted) {
      const uploadRejectionBody = await consoleGoUploadRejectionBody(ctx.responseRef.current, consoleGoUploadRetryGuard.attempted, upstream.signal);
      if (
        uploadRejectionBody !== undefined
        && !ctx.configuredTransientSendBudgetExhausted()
        && isTransientConsoleGoUploadRejection({
          status: ctx.responseRef.current.status,
          errorBody: uploadRejectionBody,
          outboundUrl: ctx.getRequest().url,
        })
      ) {
        consoleGoUploadRetryGuard.attempted = true;
        try { void ctx.responseRef.current.body?.cancel().catch(() => {}); } catch { /* already consumed/closed */ }
        if (!upstream.signal.aborted) {
          try { await sleepWithAbort(CONSOLE_GO_UPLOAD_RETRY_DELAY_MS, upstream.signal); }
          catch { return clientCancelledResponse(); }
        }
        if (upstream.signal.aborted) return clientCancelledResponse();
        const result = await ctx.rebuildAndRefetch("console-go-upload-retry");
        if ("failed" in result) return result.failed;
        ctx.responseRef.current = result;
        continue passthroughRecovery;
      }
    }

    const effortRepairOutcome = await recoverPassthroughEffortAndConfigRepairs({
      upstreamResponse: ctx.responseRef.current,
      outboundBody: ctx.getRequest().body,
      outboundUrl: ctx.getRequest().url,
      parsed,
      provider: route.provider,
      configRepairGuard: configurationUpdateRepairGuard,
      effortDowngradeGuard: reasoningEffortDowngradeGuard,
      signal: upstream.signal,
      configuredBudgetExhausted: ctx.configuredTransientSendBudgetExhausted(),
      reserveRetrySpend: ctx.reserveRetrySpend(),
      comboAttempt: options.comboAttempt,
      rebuildAndRefetch: ctx.rebuildAndRefetch,
    });
    if (effortRepairOutcome.kind === "return") return effortRepairOutcome.response;
    if (effortRepairOutcome.kind === "continue") { ctx.responseRef.current = effortRepairOutcome.response; continue passthroughRecovery; }

    const wsDeath = await tryPassthroughWsSocketDeathReplacement(ctx);
    if (wsDeath.kind === "return") return wsDeath.response;
    if (wsDeath.kind === "break") break passthroughRecovery;
    if (wsDeath.kind === "continue") continue passthroughRecovery;

    const streamRecoveryContentType = ctx.responseRef.current.headers.get("content-type")?.toLowerCase() ?? "";
    const protocolRecoveryCandidate = ctx.responseRef.current.ok
      && !!ctx.responseRef.current.body
      && !isNonReplayableResponse(ctx.responseRef.current)
      && !isCodexWsUpstreamResponse(ctx.responseRef.current)
      && !(options.nativeControl && options.inboundTransport === "websocket")
      && ctx.ambiguousResend()?.selfContained === true
      && sendBudgetState.remainingTransientSendBudget(ctx.transientSendAttempts()) > 0
      && (streamRecoveryContentType.includes("text/event-stream") || (!streamRecoveryContentType && ctx.upstreamRequestsStream));
    if (protocolRecoveryCandidate) {
      const request = ctx.getRequest();
      ctx.responseRef.current = await selectPassthroughResetResponse(
        ctx.responseRef.current,
        admissionState,
        { model: logCtx.model, provider: logCtx.provider },
        (error, stage, signal, accepts) => refetchAfterProtocolSafeReset(
          (innerSignal = upstream.signal) => ctx.sendAmbiguousReplacement(innerSignal).then(ctx.adoptObservedResponse),
          error,
          {
            abortSignal: AbortSignal.any([upstream.signal, signal]),
            label: safeHostLabel(request.url),
            destination: errorDestinationLabel(request.url),
            attempts: sendBudgetState.remainingTransientSendBudget(ctx.transientSendAttempts()),
            authorize: () => ctx.claimRecoveryResend(stage),
            acceptResponse: candidate => accepts(candidate) && isResetReplacementStream(candidate, ctx.upstreamRequestsStream),
          },
        ),
        {
          request,
          config,
          signal: upstream.signal,
          allowMissingContentType: !streamRecoveryContentType && ctx.upstreamRequestsStream,
          delivery: ctx.canonicalBufferedJson ? "buffered-json" : options.comboAttempt ? "combo-child" : "direct-stream",
        },
      );
    }
    break;
  }

  return undefined;
}
