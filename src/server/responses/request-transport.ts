import { publicOAuthErrorPresentation } from "../../oauth";
import { bindOAuthSnapshotToProvider } from "../../lib/provider-egress";
import { observeProviderFailureEvent } from "../request-log-failure-detail";
import { markProxyError } from "../../lib/client-error-body";
import { formatClientRetryAfter } from "../../lib/client-retry-after";
import { SendBudgetExhaustedError, errorDestinationText, providerErrorDestinationLabel } from "../../lib/upstream-retry";
import { appendLoadedToolDefinitions, toolLoadingModelMatches } from "../../claude/inbound-tool-loading";
import { applyChatToolDispatch } from "../../claude/chat-tool-dispatch";
import { isRec } from "../../claude/inbound-records";
import { isOpenCodeGoResponsesUrl } from "../../adapters/opencode-go-additional-tools";
import { buildResponsesTransport } from "../../adapters/openai-responses/transport";
import { anthropicBillingPhysicalFetch } from "../../providers/anthropic-billing-ownership";
import { passiveKeyPhysicalFetch } from "../../providers/passive-key-observation";
import { captureCurrentPhysicalSendUsage, rebindPhysicalSend, recordCurrentPhysicalSendUsage } from "../../lib/request-execution-budget";
import { withMissingCreditReading } from "../../usage/credit-billing";
import { anthropicModelQuotaFor } from "../../oauth/anthropic-model-quota";
import { anthropicRatePolicyFor } from "../../oauth/anthropic-rate-limit-policy";
import { configuredAnthropicInstance } from "../../providers/anthropic-instance";
import { anthropicApiKeyForRequest, resolveAnthropicMessagesUrl } from "../../adapters/anthropic";
import { effectiveAnthropicCacheRetention } from "../../adapters/anthropic/cache-retention";
import { hostedAdvisorCredentials, stripHostedAdvisorBeta } from "../../adapters/anthropic/advisor-tool";
import { bindAnthropicRefusalCredentialForSend } from "../../oauth/anthropic-account-refusal";
import { captureAnthropicPhysicalSendOwnership, anthropicPhysicalSendOwnershipIsCurrent, type AnthropicPhysicalSendOwnership } from "../../oauth/anthropic-send-ownership";
import { responsesTimeoutProvider, type ResponsesRequestContext, type ResponsesAdmissionState } from "./core-options";
import type { PreparedResponsesRequest } from "./request-prepare";
import type { OAuthAccessSnapshot } from "../../oauth";
import {
  captureOAuthAccountSelection,
  commitOAuthAccountSelection,
  getAccountCredentialWithStatus,
  credentialGeneration,
  getAccountSet,
} from "../../oauth/store";
import { refreshKiroAccountModelsDetached } from "../../providers/kiro-model-catalog";
import type { ProviderAdapter, AdapterRequest } from "../../adapters/base";
import { copyVertexRequestAuthority, hasVertexRequestAuthority, vertexRequestAuthorityIsCurrent } from "../../lib/gcp-adc";
import { registerProviderResponseProvenance, releaseProviderRequestSlot, waitForProviderRequestSlot, type ProviderRequestSlot } from "../../providers/request-pacing";
import type { AnthropicImageRecoveryPin } from "./anthropic-image-context";
import type { AdapterEvent, EpxParsedRequest, EpxProviderConfig, EpxUsage } from "../../types";
import type { AnthropicAccountSelectionReason } from "../../oauth/anthropic-routing";
import { resolveAnthropicModelRouteForInstance, routeCandidates, type AnthropicRouteDecision } from "../../oauth/anthropic-model-routes";
import {
  anthropicRoutingFor,
  ANTHROPIC_POOL_MAX_FAILOVERS_PER_REQUEST,
  AnthropicAccountCooldownError,
  formatAnthropicProviderForLog,
} from "../../oauth/anthropic-routing";
import {
  OAuthAccountPausedError,
  OAuthTokenRefreshBusyError,
  getValidAccessSnapshotForAccount,
  forceRefreshOAuthAccessSnapshot,
  getValidAccessTokenSnapshot,
  OAuthLoginRequiredError,
  publicOAuthAuthenticationErrorMessage,
  UnsupportedOAuthProviderError,
} from "../../oauth";
import {
  GENERIC_OAUTH_MAX_ACCOUNTS_PER_REQUEST,
  GENERIC_OAUTH_MAX_FAILOVERS_PER_REQUEST,
  eligibleFailoverAccounts,
  forgetGenericFailoverRoster,
  isGenericFailoverProvider,
  isProactivePreferenceEnabled,
  preferredInitialAccount,
  refusalAwareInitialKiroAccount,
  noteGenericPoolSelection,
} from "../../oauth/generic-account-failover";
import { admitGenericSessionAccount, bindGenericSessionAccount, genericSessionAccount, genericSessionAccountEligible, genericSessionAffinityEnabled, preferredGenericSessionAccount } from "../../oauth/generic-session-affinity";
import { oauthSessionKeyFromParts } from "../../oauth/session-affinity-key";
import { resolveContextPrincipal } from "../auth-cors";
import { tryKiroAlternateAfterTerminalRefresh } from "../../oauth/kiro-terminal-failover";
import { expandInferenceOAuthSendBudget, fundChatGptRetryAttempts } from "../inference/context";
import { stampOAuthAccountLabel, stampApiKeyAccountLabel, usesApiKeyAccount } from "../../providers/label";
import { apiKeyAccountLogLabel, oauthAccountLogLabel } from "../../codex/account-label";
import { bindResponsesHostedAdvisorSpendTarget, bindResponsesSpendTarget, responsesSpendTarget } from "./request-spend-target";
import { isXaiResponsesDestination, resolveProviderTransport } from "../../providers/xai-transport";
import { captureRouteStaticPolicy } from "../../router";
import { CopilotAutoHttpError, resolveCopilotAuto } from "../../providers/github-copilot-auto";
import { HostedAdvisorSpendRefusal, PolicyCandidateUnavailableError, MandatoryToolChoiceUnavailableError, mandatoryToolChoiceUnavailableResponse, policyCandidateRefusalResponse } from "./policy-request-scope";
import { chatCanPreserveMandatoryToolChoice } from "./combo-required-tool-contract";
import {
  AdmissionModelDeniedError,
  admissionModelDeniedResponse, projectAdmissionModelDeniedLog,
  assertRouteAllowedByScope,
} from "../admission-model-scope";
import { renameRoutedIdentityInContext } from "../../adapters/identity";
import { resolveCopilotApiBaseUrl } from "../../oauth/github-copilot";
import {
  providerAffinityGenerationIsCurrent,
  providerApiKeySelectionIsCurrent,
  resolveCurrentProviderApiKeyTransport,
} from "../../providers/api-key-selection";
import { isProviderApiKeyPaused, ProviderApiKeyPausedError } from "../../providers/api-key-pause";
import { resolveAdapter, resolveWireProtocolOverride } from "../adapter-resolve";
import { applyReasoningDisplayPolicy } from "./core-normalize";
import { codexWsExecutorBinding, fetchWithHeaderTimeout, physicalSendGuardInit, physicalSendObserverInit, providerFetch, sendWithConnectionPolicy } from "./fetch-helpers";
import { providerConnectTimeoutMs, resolveConnectTimeoutMs } from "../../stall-timeout";
import { isLocalUpstream } from "../../lib/local-upstream";
import { deepSeekImageFileBody, needsDeepSeekImageFiles } from "./deepseek-image-files";
import type { ProviderFetchOptions } from "./fetch-helpers";
import { captureConfigGeneration } from "../../lib/state-store-sweeper";
import { recordAnthropicAccountQuotaFromHeadersForInstance, hasPassiveAccountQuota } from "../../providers/quota";
import { checkOutboundBodySize, describeOutboundBodyRefusal } from "./outbound-body-guard";
import { formatErrorResponse } from "../../bridge";
import { bindRouteReasoningReplayScope } from "./core-replay";
import { affinityLaneFromRequest, assignNativeLogConversationId, normalizeLogConversationId, sessionIdHeaderFromRequest } from "../request-log-conversation";
import { redactSecretString } from "../../lib/redact";
import { captureAccountAutoPauseAttempt } from "../../oauth/account-auto-pause";
import { selectProactiveApiKeyTransport, transientRetryPolicyFor } from "../../providers/key-failover";
import { distributedKeyPhysicalFetch, hasConflictingApiKeyHeaders } from "../../providers/api-key-response-ownership";
import { isCanonicalOpenAiForwardProvider } from "../../providers/openai-tiers";
import { providerConsumesCallerAuthorization } from "../../providers/caller-authorization";
import { releaseCodexAuthContextProbeLease, stripCodexRuntimeProviderFields } from "../../codex/auth-context";
import {
  beginRequestAttempt,
  sealRequestAttemptIdentity,
  recordAttemptCredentialSource,
  recordAdapterReasoning,
  recordAdapterTier,
  recordAdapterTierMetadata,
  recordAttemptRequestedEffort,
  noteProviderAttemptSend,
  recordKeyAttemptUsage,
  rebindCacheDiagnosticBody,
  type RequestLogContext,
} from "../request-log";
import { recordKeyAttemptFailure } from "../request-log-key-failure";
import { sealCredentialRefusal } from "../credential-recovery-attempt";
import { sealedCredentialRefusals } from "../request-log-attempt-recovery";
import type { AttemptRecoveryKind } from "../../usage/log";
import { bindAttemptDeliveryRecorder } from "../../usage/attempt-delivery";
import { observeResponseSendReadings } from "../../lib/response-send-readings";
import { resolvePassiveRouteSubjectId } from "../passive-route-linker";
import { anthropicPoolCooldownResponse, clientCancelledResponse } from "./core-errors";
import { acquireAccountLease, KIRO_ACCOUNT_WAIT_MS } from "../../oauth/kiro-account-load";

type CopilotInferenceReceipt = {
  attempt: NonNullable<RequestLogContext["activeAttempt"]>;
  ordinal: number;
  sendCount: number;
};
const copilotInferenceReceipts = new WeakMap<Response, CopilotInferenceReceipt>();
registerProviderResponseProvenance(copilotInferenceReceipts);

/** Return a renewed Chat wire to the native owner before sending inference. */
export class CopilotAutoAdapterHandoff extends Error {
  constructor(readonly adapter: ProviderAdapter) {
    super("Copilot Auto dispatch requires the Chat adapter");
  }
}

type ImageDispatchPin = { current(): boolean; matches(target: string, headers: Headers): boolean };
const imageRefusals = new WeakMap<Response, AnthropicImageRecoveryPin | null>();
registerProviderResponseProvenance(imageRefusals);

type TransportRequestContext = Pick<ResponsesRequestContext, "config" | "logCtx" | "options" | "req">;
type TransportRequestState = Pick<
  PreparedResponsesRequest,
  | "route"
  | "parsed"
  | "inboundWire"
  | "selectedForwardHeaders"
  | "translatorBudget"
  | "completedToolBlocks"
  | "inboundSelector"
  | "admissionScope"
>;
type DispatchBinding =
  | { kind: "oauth"; selection: NonNullable<ReturnType<typeof captureOAuthAccountSelection>>; snapshot: OAuthAccessSnapshot }
  | { kind: "api-key"; provider: EpxProviderConfig };

interface TransportRuntime {
  requestContext: TransportRequestContext;
  admissionState: ResponsesAdmissionState;
  requestState: TransportRequestState;
  deferPhysicalAttribution: boolean;
  copilotCandidate: { model: string; adapter: string; accountLogLabel?: string } | undefined;
  genericAffinityMode: ReturnType<typeof genericSessionAffinityEnabled>;
  anthropicInstance: ReturnType<typeof configuredAnthropicInstance>;
  anthropicRouting: ReturnType<typeof anthropicRoutingFor> | undefined;
  anthropicQuota: ReturnType<typeof anthropicModelQuotaFor> | undefined;
  anthropicRatePolicy: ReturnType<typeof anthropicRatePolicyFor> | undefined;
  authorizedAnthropicTarget: string | undefined;
  anthropicAdmissionIsCurrent: () => boolean;
  requireAnthropicAdmission: () => void;
  currentAnthropicRouteDecision: () => AnthropicRouteDecision | null;
  kiroCap: number | undefined;
  kiroLoadEnabled: boolean;
  isOAuth401ReplayProvider: boolean;
  sentOAuthSnapshot: OAuthAccessSnapshot | undefined;
  oauth401ReplayAttempted: boolean;
  replayOAuthCredentialSnapshot: Pick<OAuthAccessSnapshot, "accountId" | "generation"> | undefined;
  anthropicPoolAccountId: string | null;
  anthropicPoolFailovers: number;
  anthropicRouteDecision: AnthropicRouteDecision | null;
  anthropicSlowMode: boolean;
  genericFailoverAccountId: string | null;
  genericFailovers: number;
  oauthSelection: ReturnType<typeof captureOAuthAccountSelection>;
  anthropicManualSelectionGeneration: ReturnType<NonNullable<ReturnType<typeof anthropicRoutingFor>>["captureAnthropicManualSelectionGeneration"]> | undefined;
  servingOAuthSnapshot: OAuthAccessSnapshot | undefined;
  hostedAdvisorSpendGuard: ((request: EpxParsedRequest, provider: EpxProviderConfig, finalRefusal?: HostedAdvisorSpendRefusal) => void) | undefined;
  hostedAdvisorCredentialWithheld: boolean;
  adapter: ProviderAdapter;
  activeAdapter: ProviderAdapter;
  runTurnAdapter: ProviderAdapter;
  sameTargetRequest: AdapterRequest | undefined;
  sameTargetParsed: EpxParsedRequest | undefined;
  sameTargetToken: number;
  transportToken: number;
  imageTierBias: number;
  requestBindings: WeakMap<AdapterRequest, DispatchBinding>;
  capturedImagePins: WeakSet<AnthropicImageRecoveryPin>;
  imageHistoryPins: WeakMap<AnthropicImageRecoveryPin["owner"], (request: AdapterRequest) => ImageDispatchPin>;
  hostedAdvisorDispatches: WeakMap<AdapterRequest, {
    credential: NonNullable<ReturnType<typeof hostedAdvisorCredentials.get>>;
    rebuild: (refusal: HostedAdvisorSpendRefusal, signal: AbortSignal) => Promise<AdapterRequest>;
  }>;
  adapterBindings: WeakMap<ProviderAdapter, DispatchBinding>;
  rawRunTurns: WeakMap<ProviderAdapter, NonNullable<ProviderAdapter["runTurn"]>>;
  passiveQuotaWriterGeneration: number;
  copilotRequestedModel: string;
  copilotSessionExpiresAt: number;
  copilotNegotiationRefreshed: boolean;
  copilotAutoAdapter: EpxProviderConfig["adapter"] | undefined;
  copilotConfiguredWire: { adapter: EpxProviderConfig["adapter"]; responsesPath?: string; chatCompletionsPath?: string; apiVersion?: string } | undefined;
  pendingKeySend: { estimate: number | undefined; recovery?: AttemptRecoveryKind } | undefined;
  credentialReplayHandoff: ((request: AdapterRequest, adapter: string, transportRecovery?: AttemptRecoveryKind) => void) | undefined;
  guardedOAuthAttemptOrdinal: number | undefined;
  attemptsMissingCredit: Set<number>;
  anthropicSessionKey: string | null;
  genericSessionKey: string | null;
}

function kiroCapacityResponse(): Response {
  return markProxyError(new Response(JSON.stringify({ error: {
    type: "server_error", code: "account_capacity", message: "Kiro account capacity is temporarily full; retry shortly.",
  } }), { status: 503, headers: { "content-type": "application/json", "retry-after": "1" } }));
}

function attemptSendDeferredOnRuntime(rt: TransportRuntime): boolean {
  const { route } = rt.requestState;
  return usesApiKeyAccount(route.provider)
    || (route.providerName === "github-copilot" && route.provider.authMode !== "forward");
}

function noteRoutedAttemptSendOnRuntime(rt: TransportRuntime, estimate: number | undefined, recovery?: AttemptRecoveryKind): void {
  if (attemptSendDeferredOnRuntime(rt)) rt.pendingKeySend = { estimate, recovery };
  else noteProviderAttemptSend(rt.requestContext.logCtx, rt.requestState.route.providerName, rt.requestState.route.provider, estimate, recovery);
}

function commitRoutedAttemptSendOnRuntime(
  rt: TransportRuntime,
  estimate: number | undefined,
  recovery?: AttemptRecoveryKind,
  resolved = rt.copilotCandidate,
): void {
  const { logCtx } = rt.requestContext;
  if (rt.copilotCandidate) {
    logCtx.model = rt.copilotCandidate.model;
    logCtx.providerAdapter = rt.copilotCandidate.adapter;
    if (rt.copilotCandidate.accountLogLabel) logCtx.accountLogLabel = rt.copilotCandidate.accountLogLabel;
    else delete logCtx.accountLogLabel;
    if (rt.servingOAuthSnapshot) {
      rt.genericFailoverAccountId = rt.servingOAuthSnapshot.accountId;
      rt.sentOAuthSnapshot = rt.servingOAuthSnapshot;
    }
  }
  noteProviderAttemptSend(logCtx, rt.requestState.route.providerName, rt.requestState.route.provider, estimate, recovery, resolved);
}

function commitKeyAttemptSendOnRuntime(rt: TransportRuntime): void {
  if (!attemptSendDeferredOnRuntime(rt)) return;
  const pending = rt.pendingKeySend;
  rt.pendingKeySend = undefined;
  commitRoutedAttemptSendOnRuntime(rt, pending?.estimate ?? rt.requestContext.logCtx.usageLogInputTokens, pending?.recovery);
}

function bindPassiveSubjectOnRuntime(rt: TransportRuntime, adapterName: string, model: string): void {
  const { config, logCtx } = rt.requestContext;
  const attempt = logCtx.activeAttempt;
  if (!attempt || sealedCredentialRefusals.has(attempt)) return;
  const subject = resolvePassiveRouteSubjectId(config, rt.requestState.route.providerName, model, rt.requestState.route.provider, rt.requestState.inboundWire, adapterName);
  if (subject) attempt.labRouteSubjectId = subject;
  else delete attempt.labRouteSubjectId;
}

function markMissingCreditOnRuntime(rt: TransportRuntime, attempt: TransportRequestContext["logCtx"]["activeAttempt"]): void {
  if (attempt?.usage && rt.attemptsMissingCredit.has(attempt.ordinal)) {
    attempt.usage = withMissingCreditReading(attempt.usage);
  }
}

function selectionIsCurrentOnRuntime(rt: TransportRuntime, binding: DispatchBinding | undefined): boolean {
  const { config } = rt.requestContext;
  const { route } = rt.requestState;
  if (!rt.anthropicAdmissionIsCurrent()) return false;
  if (route.provider.authMode === "forward") return true;
  if (!binding) return false;
  if (binding.kind === "api-key") return providerApiKeySelectionIsCurrent(config, route.providerName, binding.provider);
  if (binding.snapshot.provider !== route.providerName) return false;
  if (rt.anthropicInstance) {
    rt.anthropicRouteDecision = rt.currentAnthropicRouteDecision();
    const now = Date.now();
    const normalOk = (!rt.anthropicRouteDecision || routeCandidates(rt.anthropicRouting!.getEligibleAnthropicAccounts(now, route.modelId), rt.anthropicRouteDecision).includes(binding.snapshot.accountId))
      && !rt.anthropicRouting!.getAnthropicAccountHealthSnapshot(binding.snapshot.accountId, now);
    const slowOk = rt.anthropicSlowMode
      && routeCandidates(rt.anthropicRouting!.getSlowFallbackEligibleAccounts(config, now, route.modelId), rt.anthropicRouteDecision).includes(binding.snapshot.accountId);
    if (!normalOk && !slowOk) return false;
  }
  const selected = captureOAuthAccountSelection(route.providerName);
  const row = getAccountCredentialWithStatus(route.providerName, binding.snapshot.accountId);
  return selected?.accountId === binding.selection.accountId && selected?.revision === binding.selection.revision
    && !!row && !row.paused && !row.needsReauth && row.credential.expires > Date.now()
    && (rt.anthropicInstance === undefined || !rt.anthropicRatePolicy!.anthropicRatePauseUntil(binding.snapshot.accountId) && !rt.anthropicQuota!.anthropicFamilyRejected(binding.snapshot.accountId, route.modelId))
    && (!rt.genericAffinityMode
      || genericSessionAccountEligible(config, route.providerName, binding.snapshot.accountId, route.modelId, Date.now(), true))
    && credentialGeneration(row.credential) === binding.snapshot.generation;
}

async function commitResolvedOAuthSelectionOnRuntime(
  rt: TransportRuntime,
  candidate: OAuthAccessSnapshot,
  proactive = false,
  anthropicReason?: AnthropicAccountSelectionReason,
): Promise<OAuthAccessSnapshot | null> {
  const { config } = rt.requestContext;
  const { route } = rt.requestState;
  const maxSelectionAttempts = 3;
  for (let attempt = 0; attempt < maxSelectionAttempts; attempt++) {
    rt.requireAnthropicAdmission();
    if (candidate.provider !== route.providerName) return null;
    if (rt.anthropicInstance) rt.anthropicRouteDecision = rt.currentAnthropicRouteDecision();
    if (!rt.oauthSelection) return null;
    const proactiveEnabled = rt.anthropicInstance !== undefined
      ? rt.anthropicRouting!.isAnthropicAccountPoolEnabled(config)
      : (config.providers[route.providerName]?.oauthAccountFailover?.enabled
        ?? config.oauthAccountFailover?.enabled) === true;
    if (proactive && candidate.accountId !== rt.oauthSelection.accountId && !proactiveEnabled) {
      rt.oauthSelection = captureOAuthAccountSelection(route.providerName);
      if (!rt.oauthSelection) return null;
      candidate = rt.anthropicInstance !== undefined
        ? await rt.anthropicRouting!.getAnthropicPoolAccessSnapshot(rt.oauthSelection.accountId)
        : await getValidAccessSnapshotForAccount(route.providerName, rt.oauthSelection.accountId, { requireUsableAccount: true });
    }
    rt.requireAnthropicAdmission();
    if (candidate.provider !== route.providerName) return null;
    if (rt.anthropicInstance) rt.anthropicRouteDecision = rt.currentAnthropicRouteDecision();
    if (rt.anthropicRouteDecision && !rt.anthropicRouting!.isAnthropicAccountSelectionAdmissible(candidate.accountId, config, Date.now(), route.modelId, rt.anthropicRouteDecision)) return null;
    if (rt.anthropicRouting && rt.anthropicManualSelectionGeneration !== rt.anthropicRouting.captureAnthropicManualSelectionGeneration()) return null;
    const committed = rt.genericAffinityMode
      ? admitGenericSessionAccount(config, route.providerName, rt.oauthSelection, candidate, route.modelId, rt.genericAffinityMode)
      : await commitOAuthAccountSelection(route.providerName, candidate.accountId, {
          expectedSelection: rt.oauthSelection,
          expectedCredentialGeneration: candidate.generation,
          requireUsableAccount: true,
        });
    rt.requireAnthropicAdmission();
    if (rt.anthropicRouting && rt.anthropicManualSelectionGeneration !== rt.anthropicRouting.captureAnthropicManualSelectionGeneration()) return null;
    if (committed) {
      if (rt.anthropicInstance) rt.anthropicRouteDecision = rt.currentAnthropicRouteDecision();
      if (rt.anthropicInstance !== undefined && !rt.anthropicRouting!.commitAnthropicSelectionRouting(
        candidate.accountId,
        rt.oauthSelection,
        committed,
        {
          config,
          sessionKey: rt.anthropicSessionKey,
          reason: anthropicReason,
          expectedCredentialGeneration: candidate.generation,
          routeDecision: rt.anthropicRouteDecision,
          model: route.modelId,
        },
      )) return null;
      rt.oauthSelection = committed;
      rt.servingOAuthSnapshot = candidate;
      bindGenericSessionAccount(config, route.providerName, rt.genericSessionKey, candidate.accountId, route.modelId);
      if (rt.anthropicInstance) rt.replayOAuthCredentialSnapshot = { accountId: candidate.accountId, generation: candidate.generation };
      forgetGenericFailoverRoster(route.providerName);
      return candidate;
    }
    const previousSelection = rt.oauthSelection;
    rt.oauthSelection = captureOAuthAccountSelection(route.providerName);
    if (!rt.oauthSelection) return null;
    const selectionChanged = rt.oauthSelection.accountId !== previousSelection.accountId
      || rt.oauthSelection.revision !== previousSelection.revision;
    const revisedAnthropic = rt.anthropicInstance !== undefined
      ? rt.anthropicRouting!.resolveAnthropicAccountForSession(rt.anthropicSessionKey, config, Date.now(), rt.anthropicRouteDecision, route.modelId)
      : null;
    const revisedAnthropicId = revisedAnthropic?.accountId;
    if (rt.anthropicInstance !== undefined && !revisedAnthropicId) return null;
    if (revisedAnthropic) {
      anthropicReason = revisedAnthropic.reason;
      rt.anthropicSlowMode = revisedAnthropic.slowMode === true;
    }
    const genericAccountId = rt.genericAffinityMode && !selectionChanged
      ? (genericSessionAccountEligible(config, route.providerName, candidate.accountId, route.modelId, Date.now(), true)
          ? candidate.accountId
          : (preferredGenericSessionAccount(config, route.providerName, rt.genericSessionKey, route.modelId) ?? rt.oauthSelection.accountId))
      : rt.oauthSelection.accountId;
    if (!genericAccountId && !rt.anthropicInstance) return null;
    candidate = rt.anthropicInstance !== undefined
      ? await rt.anthropicRouting!.getAnthropicPoolAccessSnapshot(revisedAnthropicId ?? rt.oauthSelection.accountId)
      : await getValidAccessSnapshotForAccount(route.providerName, genericAccountId!, { requireUsableAccount: true });
  }
  return null;
}

async function refreshResolvedOAuthSelectionOnRuntime(
  rt: TransportRuntime,
  sent: OAuthAccessSnapshot,
): Promise<OAuthAccessSnapshot> {
  const { options, req, logCtx } = rt.requestContext;
  const { route } = rt.requestState;
  const current = captureOAuthAccountSelection(route.providerName);
  const candidate = (current?.accountId === sent.accountId
    || (rt.genericAffinityMode && current?.revision === rt.oauthSelection?.revision
      && current?.accountId === rt.oauthSelection?.accountId && rt.servingOAuthSnapshot?.accountId === sent.accountId))
    ? await forceRefreshOAuthAccessSnapshot(sent)
    : sent;
  const admitted = await commitResolvedOAuthSelectionOnRuntime(rt, candidate);
  if (!admitted) throw new Error("OAuth selection changed during credential recovery");
  if (rt.kiroLoadEnabled && options.accountLoad?.lease?.accountId !== admitted.accountId) {
    const signal = options.abortSignal ?? req.signal;
    const replayLease = await acquireAccountLease("kiro", admitted.accountId, {
      maxConcurrentPerAccount: rt.kiroCap,
      signal,
    });
    if (!replayLease || !options.accountLoad || options.accountLoad.cancelled || signal.aborted) {
      replayLease?.release();
      throw new Error("Kiro replay account capacity is full");
    }
    options.accountLoad.lease?.release();
    options.accountLoad.lease = replayLease;
  }
  if (route.providerName !== "github-copilot") {
    rt.genericFailoverAccountId = admitted.accountId;
    stampOAuthAccountLabel(logCtx, route.providerName, route.provider, admitted.accountId);
  }
  return admitted;
}

function copilotRefusalResponseOnRuntime(rt: TransportRuntime, error: unknown): Response | undefined {
  const { options, logCtx } = rt.requestContext;
  if (error instanceof AdmissionModelDeniedError) return admissionModelDeniedResponse(projectAdmissionModelDeniedLog(error, logCtx));
  if (error instanceof PolicyCandidateUnavailableError) {
    if (options.comboAttempt || options.policyRequestScope?.eligibility) return policyCandidateRefusalResponse(error);
    return mandatoryToolChoiceUnavailableResponse();
  }
  if (!(error instanceof CopilotAutoHttpError) || ![401, 403, 429].includes(error.status)) return undefined;
  const response = markProxyError(
    formatErrorResponse(error.status, error.status === 429 ? "rate_limit_error" : "authentication_error", error.message),
    "copilot",
  );
  const advice = formatClientRetryAfter(error.retryAfter);
  if (advice !== undefined) response.headers.set("retry-after", advice);
  return response;
}

function copilotNegotiationBaseOnRuntime(rt: TransportRuntime, provider: EpxProviderConfig): EpxProviderConfig {
  if (!rt.copilotConfiguredWire) return provider;
  const headers = new Headers(provider.headers);
  headers.delete("Copilot-Session-Token");
  if (rt.copilotConfiguredWire.apiVersion === undefined) headers.delete("X-GitHub-Api-Version");
  else headers.set("X-GitHub-Api-Version", rt.copilotConfiguredWire.apiVersion);
  const base: EpxProviderConfig = { ...provider, adapter: rt.copilotConfiguredWire.adapter, headers: Object.fromEntries(headers) };
  if (rt.copilotConfiguredWire.responsesPath === undefined) delete base.responsesPath;
  else base.responsesPath = rt.copilotConfiguredWire.responsesPath;
  if (rt.copilotConfiguredWire.chatCompletionsPath === undefined) delete base.chatCompletionsPath;
  else base.chatCompletionsPath = rt.copilotConfiguredWire.chatCompletionsPath;
  return base;
}

async function resolveCopilotSelectionOnRuntime(
  rt: TransportRuntime,
  requestParsed: EpxParsedRequest,
  insideDispatch = false,
  candidateProvider: EpxProviderConfig = rt.requestState.route.provider,
): Promise<void> {
  const { options, req } = rt.requestContext;
  const { route, parsed, inboundWire } = rt.requestState;
  if (route.providerName !== "github-copilot" || candidateProvider.authMode === "forward") {
    route.provider = candidateProvider;
    return;
  }
  let provider = candidateProvider;
  rt.copilotConfiguredWire ??= {
    adapter: provider.adapter,
    responsesPath: provider.responsesPath,
    chatCompletionsPath: provider.chatCompletionsPath,
    apiVersion: new Headers(provider.headers).get("X-GitHub-Api-Version") ?? undefined,
  };
  const negotiate = () => {
    const binding: DispatchBinding = rt.oauthSelection && rt.servingOAuthSnapshot
      ? { kind: "oauth", selection: { ...rt.oauthSelection }, snapshot: rt.servingOAuthSnapshot }
      : { kind: "api-key", provider: { ...provider } };
    return resolveCopilotAuto(
      copilotNegotiationBaseOnRuntime(rt, provider),
      rt.copilotRequestedModel,
      requestParsed,
      options.abortSignal ?? req.signal,
      () => selectionIsCurrentOnRuntime(rt, binding),
      !insideDispatch,
    );
  };
  let selected: Awaited<ReturnType<typeof resolveCopilotAuto>>;
  try {
    selected = await negotiate();
  } catch (error) {
    if (
      !(error instanceof CopilotAutoHttpError) || error.status !== 401 || rt.copilotNegotiationRefreshed
      || rt.oauth401ReplayAttempted || provider.authMode !== "oauth" || !rt.servingOAuthSnapshot
    ) throw error;
    rt.copilotNegotiationRefreshed = true;
    const refreshed = await refreshResolvedOAuthSelectionOnRuntime(rt, rt.servingOAuthSnapshot);
    provider = resolveProviderTransport(
      route.providerName,
      { ...provider, apiKey: refreshed.accessToken },
      parsed.options.promptCacheKey,
      resolveCopilotApiBaseUrl(refreshed.apiBaseUrl),
    );
    selected = await negotiate();
  }
  assertRouteAllowedByScope(rt.requestState.admissionScope, rt.requestState.inboundSelector, {
    providerName: route.providerName,
    modelId: selected.modelId,
  });
  const staticPolicy = captureRouteStaticPolicy(
    route.providerName, selected.modelId, selected.provider, route.staticPolicy.effectiveAlias, inboundWire,
  );
  const autoAdapter = selected.auto ? selected.provider.adapter : undefined;
  const negotiatedWire = autoAdapter === undefined
    ? resolveWireProtocolOverride(route.providerName, selected.modelId, selected.provider, inboundWire, staticPolicy)
    : { ...selected.provider, adapter: autoAdapter };
  if (
    negotiatedWire.adapter === "openai-chat"
    && !chatCanPreserveMandatoryToolChoice(requestParsed._rawBody, negotiatedWire, selected.modelId, requestParsed.context.tools ?? [])
  ) {
    throw new MandatoryToolChoiceUnavailableError();
  }
  rt.copilotSessionExpiresAt = selected.expiresAt ?? Infinity;
  route.provider = selected.provider;
  route.modelId = selected.modelId;
  route.staticPolicy = staticPolicy;
  rt.copilotAutoAdapter = autoAdapter;
  for (const target of new Set([parsed, requestParsed])) {
    target.modelId = selected.modelId;
    applyReasoningDisplayPolicy(target, negotiatedWire, inboundWire);
    if (target._rawBody && typeof target._rawBody === "object") {
      (target._rawBody as { model?: string }).model = selected.modelId;
    }
    target.context = renameRoutedIdentityInContext(target.context, selected.modelId);
  }
  const identity: { accountLogLabel?: string } = {};
  stampApiKeyAccountLabel(identity, route.providerName, route.provider);
  stampOAuthAccountLabel(identity, route.providerName, route.provider, rt.servingOAuthSnapshot?.accountId);
  rt.copilotCandidate = { model: selected.modelId, adapter: negotiatedWire.adapter, ...identity };
  if (rt.servingOAuthSnapshot) {
    rt.genericFailoverAccountId = rt.servingOAuthSnapshot.accountId;
    rt.sentOAuthSnapshot = rt.servingOAuthSnapshot;
    rt.replayOAuthCredentialSnapshot = { accountId: rt.servingOAuthSnapshot.accountId, generation: rt.servingOAuthSnapshot.generation };
  }
}

async function applyFailoverSnapshotOnRuntime(
  rt: TransportRuntime,
  snapshot: OAuthAccessSnapshot,
  retryParsed: EpxParsedRequest = rt.requestState.parsed,
  insideDispatch = false,
): Promise<OAuthAccessSnapshot | null> {
  const { config, options, req, logCtx } = rt.requestContext;
  const { route, parsed } = rt.requestState;
  rt.requireAnthropicAdmission();
  if (snapshot.provider !== route.providerName) return null;
  const signal = options.abortSignal ?? req.signal;
  let speculative = rt.kiroLoadEnabled && options.accountLoad?.lease?.accountId !== snapshot.accountId
    ? await acquireAccountLease("kiro", snapshot.accountId, { maxConcurrentPerAccount: rt.kiroCap, signal })
    : null;
  if (speculative && (options.accountLoad?.cancelled || signal.aborted)) { speculative.release(); return null; }
  if (rt.kiroLoadEnabled && options.accountLoad?.lease?.accountId !== snapshot.accountId && !speculative) return null;
  let committed: OAuthAccessSnapshot | null;
  try {
    committed = await commitResolvedOAuthSelectionOnRuntime(rt, snapshot);
  } catch (error) {
    speculative?.release();
    throw error;
  }
  if (!committed) { speculative?.release(); return null; }
  if (speculative && (options.accountLoad?.cancelled || signal.aborted)) { speculative.release(); return null; }
  if (rt.kiroLoadEnabled && committed.accountId !== (speculative?.accountId ?? options.accountLoad?.lease?.accountId)) {
    speculative?.release();
    speculative = await acquireAccountLease("kiro", committed.accountId, { maxConcurrentPerAccount: rt.kiroCap, signal });
    if (speculative && (options.accountLoad?.cancelled || signal.aborted)) { speculative.release(); return null; }
    if (!speculative) return null;
  }
  if (speculative && options.accountLoad) {
    options.accountLoad.lease?.release();
    options.accountLoad.lease = speculative;
  }
  snapshot = committed;
  const baseRouteProvider = route.provider;
  let rotatedProvider: EpxProviderConfig = bindOAuthSnapshotToProvider(
    { ...baseRouteProvider, apiKey: snapshot.accessToken },
    snapshot,
    { baseProvider: baseRouteProvider },
  );
  if (route.providerName === "github-copilot") {
    rotatedProvider = bindOAuthSnapshotToProvider(
      resolveProviderTransport(
        route.providerName,
        rotatedProvider,
        parsed.options.promptCacheKey,
        resolveCopilotApiBaseUrl(snapshot.apiBaseUrl),
      ) as EpxProviderConfig,
      snapshot,
      { baseProvider: baseRouteProvider },
    );
  }
  await resolveCopilotSelectionOnRuntime(rt, retryParsed, insideDispatch, rotatedProvider);
  if (route.providerName === "github-copilot" && rt.servingOAuthSnapshot) snapshot = rt.servingOAuthSnapshot;
  if (route.providerName === "kiro") {
    const kiroContext = { ...(snapshot.kiro ?? {}) };
    parsed._kiroAuthContext = kiroContext;
    if (retryParsed !== parsed) retryParsed._kiroAuthContext = { ...kiroContext };
  }
  if (route.providerName === "workbuddy-ai") {
    parsed._workbuddyAuthContext = snapshot.workbuddy;
    if (retryParsed !== parsed) retryParsed._workbuddyAuthContext = snapshot.workbuddy;
  }
  if (route.providerName === "zed") {
    const zedContext = { userId: snapshot.providerUserId ?? "" };
    parsed._zedAuthContext = zedContext;
    if (retryParsed !== parsed) retryParsed._zedAuthContext = { ...zedContext };
  }
  if (!rt.deferPhysicalAttribution) stampOAuthAccountLabel(logCtx, route.providerName, route.provider, snapshot.accountId);
  if (rt.anthropicInstance !== undefined) {
    rt.anthropicPoolAccountId = snapshot.accountId;
    rt.anthropicSlowMode = rt.anthropicRouting
      ? !routeCandidates(rt.anthropicRouting.getEligibleAnthropicAccounts(Date.now(), route.modelId), rt.anthropicRouteDecision).includes(snapshot.accountId)
        && rt.anthropicRouting.getSlowFallbackEligibleAccounts(config, Date.now(), route.modelId).includes(snapshot.accountId)
      : false;
    route.provider = {
      ...route.provider,
      ...(rt.anthropicSlowMode ? { _anthropicSlowMode: true } : { _anthropicSlowMode: undefined }),
    };
    logCtx.provider = formatAnthropicProviderForLog(rt.anthropicInstance, snapshot.accountId, config);
  } else if (!rt.deferPhysicalAttribution) {
    rt.genericFailoverAccountId = snapshot.accountId;
  }
  if (!rt.deferPhysicalAttribution) rt.sentOAuthSnapshot = snapshot;
  rt.replayOAuthCredentialSnapshot = { accountId: snapshot.accountId, generation: snapshot.generation };
  return snapshot;
}

function wrapAdapterUsageAndParsers(
  rt: TransportRuntime,
  resolved: ProviderAdapter,
  provider: EpxProviderConfig,
): (event: AdapterEvent, response: object) => void {
  const { logCtx } = rt.requestContext;
  const { translatorBudget } = rt.requestState;
  const observedResponses = new WeakSet<object>();
  const parserOwnsUsage = (): boolean => usesApiKeyAccount(provider) || rt.guardedOAuthAttemptOrdinal !== undefined;
  const observeUsage = (event: AdapterEvent, response: object): void => {
    if (parserOwnsUsage() && "usage" in event && event.usage && !observedResponses.has(response)) {
      observedResponses.add(response);
      recordKeyAttemptUsage(logCtx, event.usage);
      markMissingCreditOnRuntime(rt, logCtx.activeAttempt);
    }
  };
  const observeLeg = (response: object) => {
    const recordSpend = logCtx.spendTracker?.captureRoutedSendUsage?.();
    const ordinal = logCtx.activeAttempt?.ordinal;
    let reported = false;
    let readings = 0;
    const releaseReadings = observeResponseSendReadings(response, reading => {
      recordSpend?.(reading ?? null, readings === 0 ? "issuing" : "newest");
      readings++;
    });
    const end = (): void => {
      releaseReadings();
      if (reported || ordinal === undefined || !parserOwnsUsage()) return;
      rt.attemptsMissingCredit.add(ordinal);
      const live = logCtx.activeAttempt;
      markMissingCreditOnRuntime(
        rt,
        live?.ordinal === ordinal ? live : logCtx.attempts?.find(attempt => attempt !== live && attempt.ordinal === ordinal),
      );
    };
    return {
      event(event: AdapterEvent): void {
        if (!reported && "usage" in event && event.usage) {
          reported = true;
          if (readings === 0) recordSpend?.(event.usage);
        }
        if (event.type === "done" || event.type === "incomplete" || event.type === "error") end();
      },
      end,
    };
  };
  const delivery = bindAttemptDeliveryRecorder(translatorBudget, () => {
    const attempt = logCtx.activeAttempt;
    return attempt && !sealedCredentialRefusals.has(attempt) ? attempt : undefined;
  });
  const observeEvent = (event: AdapterEvent, response: object): void => {
    delivery.noteAdapterEvent();
    observeUsage(event, response);
    observeProviderFailureEvent(logCtx, event);
  };
  const parseStream = resolved.parseStream.bind(resolved);
  resolved.parseStream = async function* (...args) {
    const leg = observeLeg(args[0]);
    try {
      for await (const event of parseStream(...args)) {
        observeEvent(event, args[0]);
        leg.event(event);
        yield event;
      }
    } finally {
      leg.end();
    }
  };
  if (resolved.parseResponse) {
    const parseResponse = resolved.parseResponse.bind(resolved);
    resolved.parseResponse = async (...args) => {
      const leg = observeLeg(args[0]);
      const events = await parseResponse(...args);
      events.forEach(event => { observeEvent(event, args[0]); leg.event(event); });
      leg.end();
      return events;
    };
  }
  return observeEvent;
}

function wrapAdapterRequestWithBindingAndUploads(
  rt: TransportRuntime,
  resolved: ProviderAdapter,
  binding: DispatchBinding | undefined,
): void {
  const { options, req } = rt.requestContext;
  const { route } = rt.requestState;
  const build = resolved.buildRequest.bind(resolved);
  const fileProvider = route.provider;
  const fileProviderName = route.providerName;
  const fileConsentGeneration = captureConfigGeneration();
  resolved.buildRequest = async (requestParsed, incoming) => {
    const guardedIncoming = incoming
      ? {
          ...incoming,
          beforePhysicalSend: () => {
            incoming.beforePhysicalSend?.();
            if (!selectionIsCurrentOnRuntime(rt, binding)) throw new Error("Credential selection changed before auxiliary send");
          },
        }
      : incoming;
    const request = await build(requestParsed, guardedIncoming);
    if (binding) rt.requestBindings.set(request, binding);
    const allowedImageFileModels = fileProvider.modelCapabilities
      ? Object.entries(fileProvider.modelCapabilities)
          .filter(([, cap]) => cap?.deepseekImageFiles === true)
          .map(([model]) => model)
      : [];
    if (allowedImageFileModels.includes(request.outboundModelId ?? requestParsed.modelId) && needsDeepSeekImageFiles(request)) {
      const consentModel = request.outboundModelId ?? requestParsed.modelId;
      try {
        const uploadFetch = providerFetch(fileProvider, options.codexWsRuntimeIdentity, {
          httpOnly: true,
          providerName: fileProviderName,
          modelId: requestParsed.modelId,
          beforeDispatch: () => {
            if (!selectionIsCurrentOnRuntime(rt, binding)) throw new Error("Credential selection changed before image upload");
            if (captureConfigGeneration() !== fileConsentGeneration
              || fileProvider.modelCapabilities?.[consentModel]?.deepseekImageFiles !== true) {
              throw new Error("DeepSeek image file consent changed before image upload");
            }
          },
        });
        const uploadSignal = incoming.abortSignal ?? options.abortSignal ?? req.signal;
        const pacedUpload: typeof fetch = incoming.dispatchPacingHeld
          ? (async (input, init) => {
              const slot = await waitForProviderRequestSlot(
                fileProviderName, fileProvider, requestParsed.modelId, init?.signal ?? uploadSignal, { concurrency: false },
              );
              try { return await uploadFetch.unpacedFetch!(input, init); }
              finally { releaseProviderRequestSlot(slot); }
            }) as typeof fetch
          : uploadFetch;
        const body = await deepSeekImageFileBody(request, pacedUpload, uploadSignal, {
          allowedModels: allowedImageFileModels,
          budget: incoming.translatorBudget,
        });
        if (body !== undefined) {
          request.releaseBodyObservation?.();
          request.body = body;
          const headers = new Headers(request.headers);
          headers.delete("content-length");
          request.headers = Object.fromEntries(headers);
          request.releaseBodyObservation = incoming.translatorBudget.observeExternallyCapped(
            "passthrough_serialization",
            Buffer.byteLength(body, "utf8"),
          );
        }
      } catch (error) {
        request.releaseBodyObservation?.();
        throw error;
      }
    }
    return request;
  };
}

function resolveSelectionAdapterOnRuntime(
  rt: TransportRuntime,
  provider: EpxProviderConfig,
  retention = effectiveAnthropicCacheRetention(rt.requestContext.config, rt.requestState.route.modelId),
): ProviderAdapter {
  const { config, options, logCtx } = rt.requestContext;
  const { route, parsed, inboundWire } = rt.requestState;
  if (rt.copilotAutoAdapter) provider = { ...provider, adapter: rt.copilotAutoAdapter };
  const resolved = resolveAdapter(provider, retention ?? effectiveAnthropicCacheRetention(config, route.modelId), route.providerName);
  const discovery = options.anthropicToolLoadingSource;
  const directToolLoadingRoute = inboundWire === "anthropic"
    && !options.comboAttempt && !route.combo && route.routeKind !== "combo" && route.routeKind !== "policy"
    && !options.policyFallbackCandidate && !options.policyRequestScope?.eligibility;
  const wireModel = `${route.providerName}/${parsed._wireModelOverride ?? route.modelId}`;
  const appendOnly = discovery && directToolLoadingRoute && provider.adapter === "openai-responses"
    && toolLoadingModelMatches(config.claudeCode?.appendOnlyToolLoadingModels, wireModel);
  const chatDispatch = discovery && directToolLoadingRoute && provider.adapter === "openai-chat"
    && toolLoadingModelMatches(config.claudeCode?.chatToolDispatchModels, wireModel);
  if (chatDispatch) applyChatToolDispatch(resolved, discovery);
  if (appendOnly) {
    const buildWithOriginalCatalog = resolved.buildRequest.bind(resolved);
    resolved.buildRequest = (requestParsed, incoming) => {
      const destination = buildResponsesTransport(provider, incoming).url;
      if (isOpenCodeGoResponsesUrl(destination) || isXaiResponsesDestination({ baseUrl: destination })) {
        return buildWithOriginalCatalog(requestParsed, incoming);
      }
      const original = requestParsed._rawBody;
      const projected = isRec(original) ? appendLoadedToolDefinitions(original, discovery) : original;
      if (projected === original) return buildWithOriginalCatalog(requestParsed, incoming);
      rebindCacheDiagnosticBody(projected, logCtx.cacheDiagnosticDraft);
      return buildWithOriginalCatalog({ ...requestParsed, _rawBody: projected }, incoming);
    };
  }
  const buildWithHostedAdvisorPolicy = resolved.buildRequest.bind(resolved);
  resolved.buildRequest = (requestParsed, incoming) => {
    rt.hostedAdvisorSpendGuard?.(requestParsed, provider);
    const built = buildWithHostedAdvisorPolicy(requestParsed, incoming);
    if (resolved.name !== "anthropic") return built;
    return Promise.resolve(built).then(request => {
      const credential = hostedAdvisorCredentials.get(request);
      if (credential) {
        rt.hostedAdvisorDispatches.set(request, {
          credential,
          rebuild: async (refusal, signal) => {
            if (!rt.hostedAdvisorSpendGuard) throw refusal;
            rt.hostedAdvisorSpendGuard(requestParsed, provider, refusal);
            rt.hostedAdvisorCredentialWithheld = true;
            const rebuilt = await buildWithHostedAdvisorPolicy(requestParsed, { ...incoming, abortSignal: signal });
            if (hostedAdvisorCredentials.has(rebuilt)) throw refusal;
            return rebuilt;
          },
        });
      }
      return request;
    });
  };
  if (route.provider.authMode === "forward") return resolved;
  const binding: DispatchBinding | undefined = route.provider.authMode === "oauth"
    ? rt.oauthSelection && rt.servingOAuthSnapshot
      ? { kind: "oauth", selection: { ...rt.oauthSelection }, snapshot: rt.servingOAuthSnapshot }
      : undefined
    : { kind: "api-key", provider: { ...route.provider } };
  if (binding) rt.adapterBindings.set(resolved, binding);
  const observeEvent = wrapAdapterUsageAndParsers(rt, resolved, provider);
  wrapAdapterRequestWithBindingAndUploads(rt, resolved, binding);
  if (resolved.runTurn) {
    const runTurn = resolved.runTurn.bind(resolved);
    rt.rawRunTurns.set(resolved, (requestParsed, incoming, emit) => {
      const response = {};
      return runTurn(requestParsed, incoming, event => { observeEvent(event, response); emit(event); });
    });
    resolved.runTurn = (requestParsed, incoming, emit) => runSelectedTurnOnRuntime(rt, resolved, requestParsed, incoming, emit);
  }
  return resolved;
}

async function refreshDispatchAdapterOnRuntime(rt: TransportRuntime, requestParsed: EpxParsedRequest): Promise<ProviderAdapter> {
  const { config } = rt.requestContext;
  const { route, inboundWire } = rt.requestState;
  rt.requireAnthropicAdmission();
  if (route.provider.authMode === "oauth") {
    let candidate = rt.servingOAuthSnapshot;
    if (rt.anthropicInstance === undefined && candidate && getAccountSet(route.providerName)?.accounts.find(row => row.id === candidate!.accountId)?.paused) {
      rt.oauthSelection = captureOAuthAccountSelection(route.providerName);
      candidate = rt.oauthSelection
        ? await getValidAccessSnapshotForAccount(route.providerName, rt.oauthSelection.accountId, { requireUsableAccount: true })
        : undefined;
    }
    if (rt.anthropicInstance !== undefined) {
      rt.oauthSelection = captureOAuthAccountSelection(route.providerName);
      const accountId = await rt.anthropicRouting!.resolveAnthropicDispatchAccountId(config, rt.anthropicSessionKey, rt.anthropicRouteDecision, route.modelId);
      candidate = await rt.anthropicRouting!.getAnthropicPoolAccessSnapshot(accountId);
    }
    if (
      rt.genericAffinityMode
      && (!candidate || !genericSessionAccountEligible(config, route.providerName, candidate.accountId, route.modelId, Date.now(), true))
    ) {
      const accountId = preferredGenericSessionAccount(config, route.providerName, rt.genericSessionKey, route.modelId)
        ?? captureOAuthAccountSelection(route.providerName)?.accountId;
      candidate = accountId
        ? await getValidAccessSnapshotForAccount(route.providerName, accountId, { requireUsableAccount: true })
        : undefined;
    }
    if (!candidate || !await applyFailoverSnapshotOnRuntime(rt, candidate, requestParsed, true)) {
      if (rt.anthropicInstance !== undefined) {
        await rt.anthropicRouting!.resolveAnthropicDispatchAccountId(config, rt.anthropicSessionKey, rt.anthropicRouteDecision, route.modelId);
      }
      throw new Error("OAuth account selection changed before dispatch");
    }
  } else {
    if (!providerAffinityGenerationIsCurrent(config, route.providerName, route.provider)) {
      throw new Error("Provider affinity selection is no longer available");
    }
    let current = resolveCurrentProviderApiKeyTransport(config, route.providerName, route.provider);
    if (
      !current
      && (route.provider._apiKeyAttempt?.distributed || (route.provider.requestPacing?.enabled
        && (route.provider.requestPacing.keys || route.provider.requestPacing.keySelection === "round-robin")))
    ) {
      const fresh = resolveCurrentProviderApiKeyTransport(config, route.providerName, { ...route.provider, _apiKeyAttempt: undefined });
      if (fresh) current = selectProactiveApiKeyTransport(config, route.providerName, fresh) ?? fresh;
    }
    if (!current) {
      if (isProviderApiKeyPaused(config.providers[route.providerName])) throw new ProviderApiKeyPausedError();
      throw new Error("API key selection is unavailable before dispatch");
    }
    if (route.provider.googleMode === "vertex" || current.googleMode === "vertex") {
      const freshPolicy = captureRouteStaticPolicy(route.providerName, route.modelId, current, route.staticPolicy.effectiveAlias, inboundWire);
      if (freshPolicy.model.adapter !== route.staticPolicy.model.adapter) throw new Error("Vertex model wire changed before dispatch");
    }
    await resolveCopilotSelectionOnRuntime(rt, requestParsed, true, current);
  }
  rt.adapter = rt.activeAdapter = rt.runTurnAdapter = resolveSelectionAdapterOnRuntime(
    rt,
    resolveWireProtocolOverride(route.providerName, route.modelId, route.provider, inboundWire, route.staticPolicy),
  );
  rt.transportToken += 1;
  return rt.adapter;
}

async function refreshRunTurnAdapterOnRuntime(rt: TransportRuntime, requestParsed: EpxParsedRequest): Promise<ProviderAdapter> {
  requestParsed._cursorIdentityScope = undefined;
  requestParsed._cursorConversationId = undefined;
  if (requestParsed._providerContinuation?.cursor) {
    const { cursor: _oldCursor, ...rest } = requestParsed._providerContinuation;
    requestParsed._providerContinuation = rest;
  }
  return refreshDispatchAdapterOnRuntime(rt, requestParsed);
}

async function runSelectedTurnOnRuntime(
  rt: TransportRuntime,
  selectedAdapter: ProviderAdapter,
  ...[requestParsed, incoming, emit]: Parameters<NonNullable<ProviderAdapter["runTurn"]>>
): Promise<void> {
  const { config, options } = rt.requestContext;
  const { route } = rt.requestState;
  const producer = options.sendBudget && "beginSpendProducer" in options.sendBudget
    ? (options.sendBudget as import("../../lib/request-execution-budget").RequestExecutionBudget).beginSpendProducer?.()
    : undefined;
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      incoming.abortSignal?.throwIfAborted();
      const selectionRefreshed = !selectionIsCurrentOnRuntime(rt, rt.adapterBindings.get(selectedAdapter));
      if (attempt === 0 && selectionRefreshed) releaseProviderRequestSlot(incoming.pacingSlot);
      if (selectionRefreshed) selectedAdapter = await refreshRunTurnAdapterOnRuntime(rt, requestParsed);
      const binding = rt.adapterBindings.get(selectedAdapter);
      const run = rt.rawRunTurns.get(selectedAdapter);
      if (!run) throw new Error("Selected provider no longer supports this turn transport");
      let sent = false;
      let refused = false;
      let attemptSlot: ProviderRequestSlot | undefined;
      try {
        attemptSlot = attempt === 0 && !selectionRefreshed && incoming.pacingSlot
          ? incoming.pacingSlot
          : await waitForProviderRequestSlot(route.providerName, route.provider, route.modelId, incoming.abortSignal);
        incoming.abortSignal?.throwIfAborted();
        if (!selectionIsCurrentOnRuntime(rt, binding)) {
          refused = true;
          throw new Error("Account selection changed before turn admission");
        }
        const beforeCredentialSend = (): void => {
          incoming.abortSignal?.throwIfAborted();
          incoming.beforeCredentialSend?.();
          if (!selectionIsCurrentOnRuntime(rt, binding)) {
            refused = !sent;
            throw new Error("Account selection changed before turn dispatch");
          }
        };
        const beforePhysicalSend = (): void => {
          incoming.abortSignal?.throwIfAborted();
          if (sent) {
            if (binding?.kind === "api-key" && (binding.provider._apiKeyAttempt?.distributed || binding.provider._apiKeyAttempt?.cacheAffinity)
              && !selectionIsCurrentOnRuntime(rt, binding)) throw new Error("API key became unavailable during the turn");
            return;
          }
          beforeCredentialSend();
          incoming.beforePhysicalSend?.();
        };
        const fetch = providerFetch(route.provider, options.codexWsRuntimeIdentity, {
          providerName: route.providerName,
          modelId: route.modelId,
          pacingSlotAcquired: true,
          pacingSlot: attemptSlot,
          turnScopedPacing: true,
          accountAutoPause: (name, provider, headers) => captureAccountAutoPauseAttempt(
            name, provider, { config, oauth: binding?.kind === "oauth" ? binding.snapshot : undefined }, headers,
          ),
          beforeDispatch: beforePhysicalSend,
          onPhysicalDispatch: () => {
            sent = true;
            if (incoming.onGuardedDispatch) incoming.onGuardedDispatch();
            else if (!selectedAdapter.reportsPhysicalSends) commitKeyAttemptSendOnRuntime(rt);
          },
        });
        await run(requestParsed, {
          ...incoming,
          pacingSlot: attemptSlot,
          providerFetch: fetch,
          beforePhysicalSend,
          beforeCredentialSend,
          onPhysicalSend: send => { sent = true; incoming.onPhysicalSend?.(send); },
        }, event => { if (!refused) emit(event); });
      } catch (error) {
        if (!refused) throw error;
      } finally {
        releaseProviderRequestSlot(attemptSlot);
      }
      if (!refused) return;
      if (attempt < 2) selectedAdapter = await refreshRunTurnAdapterOnRuntime(rt, requestParsed);
    }
    throw new Error("Account selection changed repeatedly before turn dispatch");
  } finally {
    producer?.close();
  }
}

async function executeCurrentOAuthDispatchAttempt(
  rt: TransportRuntime,
  wireRequest: AdapterRequest,
  requestParsed: EpxParsedRequest,
  owner: "adapter" | "passthrough",
  explicitAttemptCommit: boolean,
  pinned: ImageDispatchPin | undefined,
  stripAdvisorBeta: boolean,
  advisorRebuilt: boolean,
  destination: Parameters<NonNullable<ProviderFetchOptions["dispatchOverride"]>>[0],
  dispatchInit: Parameters<NonNullable<ProviderFetchOptions["dispatchOverride"]>>[1],
  execute: Parameters<NonNullable<ProviderFetchOptions["dispatchOverride"]>>[2],
): Promise<{ response: Response } | { rebuildHostedAdvisor: () => Promise<AdapterRequest> }> {
  const { config, options, logCtx, req } = rt.requestContext;
  const { route } = rt.requestState;
  const ws = codexWsExecutorBinding(execute);
  const fetchImpl = (route.provider as EpxProviderConfig & { fetch?: typeof globalThis.fetch }).fetch ?? ws?.http ?? execute;
  const binding = rt.requestBindings.get(wireRequest);
  const hostedAdvisor = rt.hostedAdvisorDispatches.get(wireRequest);
  const advisorCredential = hostedAdvisor?.credential;
  const advisorRefusal = advisorCredential && new HostedAdvisorSpendRefusal("credential-binding");
  const vertexAuthority = hasVertexRequestAuthority(wireRequest);
  const snapshot = rt.anthropicInstance !== undefined && binding?.kind === "oauth" ? binding.snapshot : undefined;
  const target = destination instanceof Request ? destination.url : String(destination);
  if (rt.authorizedAnthropicTarget && target !== rt.authorizedAnthropicTarget) {
    throw new OAuthLoginRequiredError(rt.anthropicInstance!);
  }
  const recoveryOwner = owner === "adapter" && route.provider.adapter === "anthropic"
    && route.provider.anthropicImageContextRecovery === true ? requestParsed._providerContinuationOwner : undefined;
  const expectedHeaders = recoveryOwner ? new Headers(wireRequest.headers) : undefined;
  const expectedKey = binding?.kind === "oauth" ? binding.snapshot.accessToken : binding?.provider.apiKey;
  const bearer = binding?.kind === "oauth" || route.provider.apiKeyTransport === "bearer";
  const carriesSelectedKey = !!expectedKey && (bearer
    ? expectedHeaders?.get("authorization") === `Bearer ${expectedKey}` && !expectedHeaders.has("x-api-key")
    : expectedHeaders?.get("x-api-key") === expectedKey && !expectedHeaders.has("authorization"));
  const recoveryGeneration = recoveryOwner ? captureConfigGeneration() : undefined;
  const recoveryProvider = route.provider;
  const configuredProvider = recoveryOwner ? config.providers[route.providerName] : undefined;
  const configuredBase = configuredProvider?.baseUrl;
  const wireUrl = wireRequest.url;
  const wireMatches = (finalTarget: string, finalHeaders: Headers): boolean =>
    finalTarget === wireUrl && expectedHeaders !== undefined
    && finalHeaders.get("authorization") === expectedHeaders.get("authorization")
    && finalHeaders.get("x-api-key") === expectedHeaders.get("x-api-key")
    && !finalHeaders.has("api-key") && !finalHeaders.has("cookie");
  const recoveryCurrent = (): boolean => recoveryGeneration === captureConfigGeneration()
    && route.provider === recoveryProvider && config.providers[route.providerName] === configuredProvider
    && configuredProvider?.baseUrl === configuredBase && configuredProvider?.anthropicImageContextRecovery === true
    && resolveAnthropicMessagesUrl(recoveryProvider) === wireUrl && selectionIsCurrentOnRuntime(rt, binding);
  let imageOwnerMatched = false;
  const writerGeneration = snapshot ? captureConfigGeneration() : 0;
  const sentHeaders = snapshot ? new Headers(dispatchInit.headers) : undefined;
  const ownsBearer = snapshot !== undefined
    && sentHeaders?.get("authorization") === `Bearer ${snapshot.accessToken}`
    && !sentHeaders?.has("x-api-key");
  const releaseFamily = snapshot ? rt.anthropicQuota!.claimAnthropicFamilyRevalidation(snapshot.accountId, route.modelId) : () => {};
  if (!releaseFamily) throw new AnthropicAccountCooldownError(1);
  const observeAutoPause = captureAccountAutoPauseAttempt(
    route.providerName,
    binding?.kind === "api-key" ? binding.provider : route.provider,
    { config, oauth: binding?.kind === "oauth" ? binding.snapshot : undefined },
    new Headers(dispatchInit.headers),
  );
  let response: Response | undefined;
  let copilotReceipt: CopilotInferenceReceipt | undefined;
  let physicalOwner: AnthropicPhysicalSendOwnership | null = null;
  let rebuildHostedAdvisor: (() => Promise<AdapterRequest>) | undefined;
  try {
    rt.requireAnthropicAdmission();
    if (!rebindPhysicalSend(options.sendBudget, responsesSpendTarget(logCtx, route.providerName))) throw new SendBudgetExhaustedError();
    if (snapshot) {
      physicalOwner = captureAnthropicPhysicalSendOwnership(snapshot);
      if (!physicalOwner || !anthropicPhysicalSendOwnershipIsCurrent(physicalOwner)) {
        throw new OAuthLoginRequiredError(rt.anthropicInstance!);
      }
      rt.sentOAuthSnapshot = snapshot;
      rt.passiveQuotaWriterGeneration = writerGeneration;
    }
    const deferredCopilotNote = route.providerName === "github-copilot" && route.provider.authMode !== "forward";
    const deferAttemptNote = deferredCopilotNote || advisorCredential !== undefined || pinned !== undefined;
    if (!explicitAttemptCommit && !deferAttemptNote) commitKeyAttemptSendOnRuntime(rt);
    const physicalFetch = ((input, physicalInit) => ws?.provider === route.provider ? execute(input, physicalInit) : sendWithConnectionPolicy(
      passiveKeyPhysicalFetch(
        distributedKeyPhysicalFetch(
          anthropicBillingPhysicalFetch(fetchImpl, route.providerName, route.provider),
          route.providerName,
          route.provider,
          target,
        ),
        config,
        route.providerName,
        route.provider,
      ),
      input,
      {
        ...physicalInit,
        redirect: "manual",
        ...physicalSendObserverInit(
          observeAutoPause,
          target,
          (!explicitAttemptCommit && deferAttemptNote) || pinned
            ? () => {
                if (!explicitAttemptCommit) commitKeyAttemptSendOnRuntime(rt);
                if (pinned) recordCurrentPhysicalSendUsage(null);
              }
            : undefined,
          deferredCopilotNote
            ? () => {
                const attempt = logCtx.activeAttempt;
                if (attempt?.sendCount) copilotReceipt = { attempt, ordinal: attempt.ordinal, sendCount: attempt.sendCount };
              }
            : undefined,
        ),
        ...(pinned || recoveryOwner || vertexAuthority || advisorCredential || stripAdvisorBeta
          ? physicalSendGuardInit((finalTarget, finalHeaders) => {
              if (pinned && (!pinned.current() || !pinned.matches(finalTarget, finalHeaders))) {
                throw new Error("Anthropic image recovery destination or credential changed before dispatch");
              }
              if (vertexAuthority && (!selectionIsCurrentOnRuntime(rt, binding) || !vertexRequestAuthorityIsCurrent(wireRequest, finalTarget, finalHeaders))) {
                throw new Error("Vertex credential authority changed before dispatch");
              }
              if (advisorCredential && (stripAdvisorBeta || !selectionIsCurrentOnRuntime(rt, binding)
                || finalHeaders.get(advisorCredential.header) !== advisorCredential.value
                || hasConflictingApiKeyHeaders(finalHeaders.keys(), advisorCredential.header))) throw advisorRefusal;
              if (stripAdvisorBeta) stripHostedAdvisorBeta(finalHeaders);
              imageOwnerMatched = wireMatches(finalTarget, finalHeaders);
            })
          : {}),
      },
      { providerName: route.providerName, provider: route.provider },
    )) as typeof globalThis.fetch;
    const connectTimeoutMs = providerConnectTimeoutMs(config, owner === "passthrough" ? undefined : responsesTimeoutProvider(options, route.provider));
    response = await fetchWithHeaderTimeout(
      target,
      dispatchInit,
      dispatchInit.signal ?? options.abortSignal ?? req.signal,
      resolveConnectTimeoutMs(connectTimeoutMs, { localUpstream: isLocalUpstream(target) }),
      requestParsed.stream,
      physicalFetch,
    );
  } catch (error) {
    if (pinned || !advisorRefusal || error !== advisorRefusal || !hostedAdvisor || advisorRebuilt) throw error;
    const signal = dispatchInit.signal ?? options.abortSignal ?? req.signal;
    rebuildHostedAdvisor = async () => {
      signal.throwIfAborted();
      const rebuilt = await hostedAdvisor.rebuild(advisorRefusal, signal);
      if (binding) rt.requestBindings.set(rebuilt, binding);
      return rebuilt;
    };
  } finally {
    releaseFamily();
  }
  if (rebuildHostedAdvisor) return { rebuildHostedAdvisor };
  if (response && ownsBearer && snapshot && physicalOwner) {
    try {
      const current = getAccountCredentialWithStatus(rt.anthropicInstance!, snapshot.accountId);
      if (
        anthropicPhysicalSendOwnershipIsCurrent(physicalOwner)
        && snapshot.provider === rt.anthropicInstance && current && !current.needsReauth
        && current.credential.access === snapshot.accessToken
        && credentialGeneration(current.credential) === snapshot.generation
      ) {
        bindAnthropicRefusalCredentialForSend(response, physicalOwner);
        recordAnthropicAccountQuotaFromHeadersForInstance(
          rt.anthropicInstance!, snapshot.accountId, response.headers, writerGeneration, response.status, route.modelId, snapshot.generation, physicalOwner.credentialKey,
        );
      }
    } catch { /* best-effort observation cannot fail the response */ }
  }
  const finalResponse = response!;
  const recoveryRefusal = !pinned && finalResponse.status === 413 && binding && imageOwnerMatched
    && recoveryOwner && carriesSelectedKey;
  const recordFailureSpend = !finalResponse.ok && (pinned || recoveryRefusal) ? captureCurrentPhysicalSendUsage() : undefined;
  const failureUsage = finalResponse.ok
    ? undefined
    : await recordKeyAttemptFailure(logCtx, finalResponse, dispatchInit.signal ?? options.abortSignal, recordFailureSpend !== undefined);
  if (failureUsage && pinned) recordFailureSpend?.(failureUsage);
  let observed = finalResponse;
  if (observeAutoPause) observed = await observeAutoPause(observed);
  if (recoveryRefusal && observed.status === 413) {
    const immutableRequest = { ...wireRequest, headers: { ...wireRequest.headers } };
    const bindImageHistory = (wire: AdapterRequest): ImageDispatchPin => ({
      current: () => recoveryCurrent() && rt.requestBindings.get(wire) === binding && wireMatches(wire.url, new Headers(wire.headers)),
      matches: wireMatches,
    });
    const pin: AnthropicImageRecoveryPin = {
      owner: recoveryOwner,
      request: immutableRequest,
      isCurrent: recoveryCurrent,
      recordRefusalSpend: recordFailureSpend && (() => recordFailureSpend(failureUsage ?? null)),
      dispatchOverride: (wire, input) => createOAuthDispatchOnRuntime(rt, wire, input, "adapter", false, bindImageHistory(wire))!,
    };
    rt.imageHistoryPins.set(recoveryOwner, bindImageHistory);
    rt.capturedImagePins.add(pin);
    imageRefusals.set(observed, imageRefusals.has(observed) ? null : pin);
  }
  if (copilotReceipt) copilotInferenceReceipts.set(observed, copilotReceipt);
  return { response: observed };
}

function createOAuthDispatchOnRuntime(
  rt: TransportRuntime,
  wireRequest: AdapterRequest,
  requestParsed = rt.requestState.parsed,
  owner: "adapter" | "passthrough" = "adapter",
  explicitAttemptCommit = false,
  imagePin?: ImageDispatchPin,
): ProviderFetchOptions["dispatchOverride"] {
  const { config, options, logCtx, req } = rt.requestContext;
  const { route, translatorBudget } = rt.requestState;
  const priorImageOwner = requestParsed._anthropicImageOwner;
  const pinned = imagePin ?? (priorImageOwner ? rt.imageHistoryPins.get(priorImageOwner)?.(wireRequest) : undefined);
  if (priorImageOwner && (!pinned || route.provider.authMode === "forward")) {
    throw new Error("Anthropic image context has no dispatch authority");
  }
  const stripWithheldAdvisorBeta = () => rt.hostedAdvisorCredentialWithheld
    || (route.provider.adapter === "anthropic" && options.hostedAdvisorSpendScope?.optionalWithheld === true);
  if (route.provider.authMode === "forward" && !rt.hostedAdvisorDispatches.has(wireRequest) && !stripWithheldAdvisorBeta()) {
    return undefined;
  }
  return async (input, init, execute, reacquirePacing) => {
    let destination = input;
    let dispatchInit = init;
    let pacingChanged = false;
    let advisorRebuilt = false;
    for (let attempt = 0; attempt < 3 + Number(advisorRebuilt); attempt++) {
      let rebuildHostedAdvisor: (() => Promise<AdapterRequest>) | undefined;
      if (pacingChanged) {
        if (!reacquirePacing) throw new Error("Refreshed dispatch requires pacing readmission");
        await reacquirePacing(route.provider, route.modelId);
        pacingChanged = false;
      }
      if (pinned && !pinned.current()) throw new Error("Anthropic image recovery owner changed before dispatch");
      if (
        selectionIsCurrentOnRuntime(rt, rt.requestBindings.get(wireRequest))
        && vertexRequestAuthorityIsCurrent(wireRequest)
        && rt.copilotSessionExpiresAt > Date.now() + 1000
      ) {
        const outcome = await executeCurrentOAuthDispatchAttempt(
          rt, wireRequest, requestParsed, owner, explicitAttemptCommit, pinned, stripWithheldAdvisorBeta(), advisorRebuilt, destination, dispatchInit, execute,
        );
        if ("response" in outcome) return outcome.response;
        rebuildHostedAdvisor = outcome.rebuildHostedAdvisor;
      }

      let rebuilt: AdapterRequest;
      if (rebuildHostedAdvisor) {
        rebuilt = await rebuildHostedAdvisor();
        advisorRebuilt = true;
      } else {
        if (pinned || requestParsed._anthropicImageOwner) {
          throw new Error("Anthropic image recovery account changed before dispatch");
        }
        let nextAdapter: ProviderAdapter;
        try {
          nextAdapter = await refreshDispatchAdapterOnRuntime(rt, requestParsed);
        } catch (error) {
          if (error instanceof AdmissionModelDeniedError) throw error;
          const refusal = copilotRefusalResponseOnRuntime(rt, error);
          if (refusal) return refusal;
          throw error;
        }
        if (owner === "passthrough" && route.providerName === "github-copilot" && nextAdapter.name === "openai-chat") {
          throw new CopilotAutoAdapterHandoff(nextAdapter);
        }
        bindRouteReasoningReplayScope({
          parsed: requestParsed,
          providerName: route.providerName,
          provider: route.provider,
          adapterName: nextAdapter.name,
          oauthCredentialSnapshot: rt.replayOAuthCredentialSnapshot,
        });
        rebuilt = await nextAdapter.buildRequest(requestParsed, {
          completedToolBlocks: rt.requestState.completedToolBlocks,
          headers: rt.requestState.selectedForwardHeaders,
          providerName: route.providerName,
          translatorBudget,
          abortSignal: dispatchInit.signal ?? options.abortSignal ?? req.signal,
          dispatchPacingHeld: true,
          ...(logCtx.otlpSpan?.traceparent ? { otlpTraceparent: logCtx.otlpSpan.traceparent } : {}),
          ...(rt.imageTierBias > 0 ? { imageTierBias: rt.imageTierBias } : {}),
        });
      }
      const bodySize = checkOutboundBodySize(rebuilt.body, config.maxUpstreamBodyBytes);
      if (!bodySize.admitted) {
        rebuilt.releaseBodyObservation?.();
        return markProxyError(formatErrorResponse(413, "outbound_body_too_large", describeOutboundBodyRefusal(bodySize)), "outbound");
      }
      let refreshedBody: BodyInit | null | undefined = rebuilt.body;
      if (
        route.provider.adapter === "google" && route.provider.googleMode === "vertex"
        && typeof dispatchInit.body === "string" && dispatchInit.body !== wireRequest.body
      ) {
        if (rebuilt.body !== wireRequest.body) throw new Error("Vertex request changed during schema repair");
        refreshedBody = dispatchInit.body;
      }
      const headers = new Headers(dispatchInit.headers);
      for (const name of Object.keys(wireRequest.headers)) headers.delete(name);
      for (const [name, value] of Object.entries(rebuilt.headers)) headers.set(name, value);
      if (rebuildHostedAdvisor) headers.delete("content-length");
      wireRequest.releaseBodyObservation?.();
      Object.assign(wireRequest, rebuilt);
      copyVertexRequestAuthority(rebuilt, wireRequest);
      const hostedAdvisor = rt.hostedAdvisorDispatches.get(rebuilt);
      if (hostedAdvisor) rt.hostedAdvisorDispatches.set(wireRequest, hostedAdvisor);
      else rt.hostedAdvisorDispatches.delete(wireRequest);
      const binding = rt.requestBindings.get(rebuilt);
      if (binding) rt.requestBindings.set(wireRequest, binding);
      else rt.requestBindings.delete(wireRequest);
      rt.sameTargetRequest = wireRequest;
      rt.sameTargetParsed = requestParsed;
      rt.sameTargetToken = rt.transportToken;
      destination = rebuilt.url;
      dispatchInit = { ...dispatchInit, method: rebuilt.method, headers, body: refreshedBody };
      pacingChanged = !rebuildHostedAdvisor && route.provider.requestPacing?.enabled === true
        && (!!route.provider.requestPacing.keys || route.provider.requestPacing.keySelection === "round-robin");
    }
    throw new Error("OAuth account selection changed repeatedly before dispatch");
  };
}

async function resolveInitialOAuthCredentialOnRuntime(rt: TransportRuntime): Promise<Response | undefined> {
  const { config, options, req, logCtx } = rt.requestContext;
  const { route, parsed } = rt.requestState;
  if (route.provider.authMode !== "oauth") return undefined;
  try {
    if (rt.anthropicInstance !== undefined && rt.anthropicRouting!.isAnthropicAccountPoolEnabled(config)) {
      const routeResult = resolveAnthropicModelRouteForInstance(rt.anthropicInstance, config, route.modelId);
      if (routeResult.error) return markProxyError(formatErrorResponse(400, "invalid_request_error", "Invalid Anthropic model routes"));
      rt.anthropicRouteDecision = routeResult.decision;
      const selection = rt.anthropicRouting!.resolveAnthropicAccountForSession(
        rt.anthropicSessionKey, config, Date.now(), rt.anthropicRouteDecision, route.modelId,
      );
      if (!selection.accountId) {
        if (selection.reason === "paused") {
          return markProxyError(formatErrorResponse(403, "permission_error", "Anthropic OAuth accounts are paused. Resume an account in account settings and retry."));
        }
        if (rt.anthropicRouteDecision) console.warn(`[${rt.anthropicInstance}-pool] route:#${rt.anthropicRouteDecision.position} ${selection.reason}; answering locally`);
        if (selection.reason === "all-cooled") {
          return anthropicPoolCooldownResponse(
            rt.anthropicRouting!.anthropicPoolCooldownError(Date.now(), rt.anthropicRouteDecision, route.modelId),
            { comboAttempt: options.comboAttempt, logCtx },
          );
        }
        return markProxyError(formatErrorResponse(
          401,
          "authentication_error",
          rt.anthropicRouteDecision ? "No eligible Anthropic OAuth account for this model route" : "No eligible Anthropic OAuth account available",
        ));
      }
      rt.anthropicSlowMode = selection.slowMode === true;
      const admitted = await commitResolvedOAuthSelectionOnRuntime(
        rt, await rt.anthropicRouting!.getAnthropicPoolAccessSnapshot(selection.accountId), true, selection.reason,
      );
      if (!admitted) return markProxyError(formatErrorResponse(409, "conflict_error", "OAuth account selection changed; retry the request"));
      rt.anthropicPoolAccountId = admitted.accountId;
      if (rt.anthropicRouteDecision) console.info(`[${rt.anthropicInstance}-pool] route:#${rt.anthropicRouteDecision.position} ${selection.reason}`);
      route.provider = { ...route.provider, apiKey: admitted.accessToken, ...(rt.anthropicSlowMode ? { _anthropicSlowMode: true } : {}) };
      logCtx.provider = formatAnthropicProviderForLog(rt.anthropicInstance, admitted.accountId, config);
      return undefined;
    }

    const refusalAwareId = route.providerName === "kiro" && rt.oauthSelection?.accountId
      ? refusalAwareInitialKiroAccount(config, rt.oauthSelection.accountId, Date.now(), route.modelId)
      : null;
    const affinityAccountId = genericSessionAccount(config, route.providerName, rt.genericSessionKey, route.modelId);
    const proposedAccountId = affinityAccountId
      ?? preferredGenericSessionAccount(config, route.providerName, rt.genericSessionKey, route.modelId)
      ?? refusalAwareId
      ?? (isGenericFailoverProvider(route.providerName, route.provider) ? preferredInitialAccount(config, route.providerName, Date.now(), route.modelId) : null);
    const preferredAccountId = rt.genericAffinityMode && proposedAccountId === rt.oauthSelection?.accountId ? null : proposedAccountId;
    let safetyAlternateId: string | null = !affinityAccountId && preferredAccountId === refusalAwareId ? refusalAwareId : null;
    let resolved: OAuthAccessSnapshot;
    if (preferredAccountId) {
      try {
        resolved = await getValidAccessSnapshotForAccount(route.providerName, preferredAccountId, { requireUsableAccount: true });
      } catch {
        forgetGenericFailoverRoster(route.providerName);
        safetyAlternateId = null;
        resolved = await getValidAccessTokenSnapshot(route.providerName);
      }
    } else {
      const failedId = route.providerName === "kiro" ? rt.oauthSelection?.accountId : undefined;
      const failedRow = failedId ? getAccountCredentialWithStatus("kiro", failedId) : null;
      const failedGeneration = failedRow ? credentialGeneration(failedRow.credential) : undefined;
      try {
        if (rt.anthropicInstance === "anthropic2") {
          const accountId = rt.oauthSelection?.accountId;
          if (!accountId) throw new OAuthLoginRequiredError(rt.anthropicInstance);
          resolved = await rt.anthropicRouting!.getAnthropicPoolAccessSnapshot(accountId);
        } else {
          resolved = await getValidAccessTokenSnapshot(route.providerName);
        }
      } catch (error) {
        if (route.providerName !== "kiro" || !(error instanceof OAuthLoginRequiredError) || !failedId || !failedGeneration) throw error;
        const alternate = await tryKiroAlternateAfterTerminalRefresh(config, failedId, failedGeneration);
        if (!alternate) throw error;
        resolved = alternate;
        safetyAlternateId = alternate.accountId;
      }
    }
    const admitted = await commitResolvedOAuthSelectionOnRuntime(rt, resolved, safetyAlternateId === null);
    if (!admitted) return markProxyError(formatErrorResponse(409, "conflict_error", "OAuth account selection changed; retry the request"));
    if (safetyAlternateId && admitted.accountId !== safetyAlternateId) {
      return markProxyError(formatErrorResponse(409, "conflict_error", "OAuth account selection changed; retry the request"));
    }
    if (rt.kiroLoadEnabled) {
      const transportSignal = options.abortSignal ?? req.signal;
      const lease = await acquireAccountLease("kiro", admitted.accountId, {
        maxConcurrentPerAccount: rt.kiroCap,
        waitMs: KIRO_ACCOUNT_WAIT_MS,
        signal: transportSignal,
      });
      if (!lease) return transportSignal.aborted ? clientCancelledResponse() : kiroCapacityResponse();
      if (options.accountLoad?.cancelled || transportSignal.aborted) {
        lease.release();
        return clientCancelledResponse();
      }
      if (options.accountLoad) options.accountLoad.lease = lease;
      else lease.release();
    }
    if (route.providerName === "kiro") {
      const account = getAccountSet("kiro")?.accounts.find(row => row.id === admitted.accountId);
      if (account) refreshKiroAccountModelsDetached(account, route.provider);
    }
    resolved = admitted;
    route.provider = bindOAuthSnapshotToProvider(route.provider, resolved, { setApiKey: true });
    if (route.providerName !== "github-copilot") {
      rt.replayOAuthCredentialSnapshot = { accountId: resolved.accountId, generation: resolved.generation };
      if (rt.isOAuth401ReplayProvider) rt.sentOAuthSnapshot = resolved;
      stampOAuthAccountLabel(logCtx, route.providerName, route.provider, resolved.accountId);
    }
    if (isGenericFailoverProvider(route.providerName, route.provider)) {
      if (route.providerName !== "github-copilot") rt.genericFailoverAccountId = resolved.accountId;
      if (!affinityAccountId || affinityAccountId !== resolved.accountId) {
        noteGenericPoolSelection(config, route.providerName, resolved.accountId, route.modelId);
      }
    }
    if (rt.anthropicInstance !== undefined && rt.anthropicRouting!.hasAnthropicFailoverQuorum()) {
      rt.anthropicPoolAccountId = resolved.accountId;
    }
    if (hasPassiveAccountQuota(route.providerName)) {
      rt.passiveQuotaWriterGeneration = captureConfigGeneration();
    }
    if (route.providerName === "kiro") parsed._kiroAuthContext = { ...(resolved.kiro ?? {}) };
    if (route.providerName === "workbuddy-ai") parsed._workbuddyAuthContext = resolved.workbuddy;
    if (route.providerName === "zed") parsed._zedAuthContext = { userId: resolved.providerUserId ?? "" };
    return undefined;
  } catch (err) {
    if (err instanceof UnsupportedOAuthProviderError) {
      const safeProviderName = redactSecretString(errorDestinationText(providerErrorDestinationLabel(route.providerName)));
      return markProxyError(formatErrorResponse(
        400,
        "invalid_request_error",
        `${redactSecretString(err.message)}. Remove or reconfigure provider '${safeProviderName}' in the EasyProxy configuration.`,
      ), "config");
    }
    if (err instanceof OAuthTokenRefreshBusyError) {
      return options.abortSignal?.aborted || req.signal.aborted
        ? clientCancelledResponse()
        : markProxyError(formatErrorResponse(503, "server_error", err.message, { retryAfter: "1" }));
    }
    if (err instanceof OAuthAccountPausedError) {
      return markProxyError(formatErrorResponse(403, "permission_error", publicOAuthAuthenticationErrorMessage(err)), publicOAuthErrorPresentation(err));
    }
    return markProxyError(formatErrorResponse(401, "authentication_error", publicOAuthAuthenticationErrorMessage(err)), publicOAuthErrorPresentation(err));
  }
}

async function finalizeInitialAdapterAndBudgetOnRuntime(rt: TransportRuntime): Promise<
  | { adapterProvider: EpxProviderConfig; isPassthrough: boolean; genericFailoverLimit: number; anthropicFailoverLimit: number }
  | Response
> {
  const { config, options, req, logCtx } = rt.requestContext;
  const { route, parsed, inboundWire } = rt.requestState;
  const affinityLane = affinityLaneFromRequest(req, logCtx, config, options.admission, options.replayPrincipal);
  if (affinityLane) logCtx.affinityLane = affinityLane;
  let proactiveKeyProvider: EpxProviderConfig | null;
  try {
    proactiveKeyProvider = selectProactiveApiKeyTransport(
      config,
      route.providerName,
      route.provider,
      parsed.options.promptCacheKey,
      Date.now(),
      { lane: affinityLane, model: route.modelId, log: logCtx, continuation: parsed.context.messages.at(-1)?.role === "toolResult" },
    );
  } catch (err) {
    if (err instanceof OAuthAccountPausedError) {
      return markProxyError(formatErrorResponse(403, "permission_error", publicOAuthAuthenticationErrorMessage(err)), publicOAuthErrorPresentation(err));
    }
    throw err;
  }
  if (proactiveKeyProvider) route.provider = proactiveKeyProvider;
  if (isProviderApiKeyPaused(route.provider)) {
    const err = new ProviderApiKeyPausedError();
    return markProxyError(formatErrorResponse(403, "permission_error", publicOAuthAuthenticationErrorMessage(err)), publicOAuthErrorPresentation(err));
  }
  route.provider = resolveProviderTransport(
    route.providerName,
    route.provider,
    parsed.options.promptCacheKey,
    route.providerName === "github-copilot" && route.provider.authMode === "oauth"
      ? resolveCopilotApiBaseUrl(rt.servingOAuthSnapshot?.apiBaseUrl)
      : undefined,
  );
  try {
    await resolveCopilotSelectionOnRuntime(rt, parsed);
  } catch (error) {
    if ((options.abortSignal ?? req.signal).aborted) return clientCancelledResponse();
    const refusal = copilotRefusalResponseOnRuntime(rt, error);
    if (refusal) return refusal;
    return markProxyError(formatErrorResponse(502, "provider_error", "GitHub Copilot Auto negotiation failed; retry or check your Copilot account permissions."));
  }
  let adapterProvider = resolveWireProtocolOverride(route.providerName, route.modelId, route.provider, inboundWire, route.staticPolicy);
  if (rt.copilotAutoAdapter) adapterProvider = { ...adapterProvider, adapter: rt.copilotAutoAdapter };
  const stripClaudeMainAuth = options.stripClaudeMainAuthForNoncanonicalForward === true
    && !isCanonicalOpenAiForwardProvider(adapterProvider)
    && ((adapterProvider.adapter === "openai-responses" && adapterProvider.authMode === "forward")
      || providerConsumesCallerAuthorization(adapterProvider));
  if (stripClaudeMainAuth) {
    releaseCodexAuthContextProbeLease(rt.admissionState.authCtx);
    rt.admissionState.authCtx = { kind: "main", accountId: null };
    route.provider = stripCodexRuntimeProviderFields(route.provider);
    adapterProvider = stripCodexRuntimeProviderFields(adapterProvider);
    rt.requestState.selectedForwardHeaders = new Headers(rt.requestState.selectedForwardHeaders);
    rt.requestState.selectedForwardHeaders.delete("authorization");
    rt.requestState.selectedForwardHeaders.delete("chatgpt-account-id");
    delete route.codexAccountMode;
    delete route.codexAccountId;
    delete route.codexAccountNamespace;
    logCtx.provider = route.providerName;
    delete logCtx.accountLogLabel;
  }
  rt.adapter = resolveSelectionAdapterOnRuntime(rt, adapterProvider, config.cacheRetention);
  bindRouteReasoningReplayScope({
    parsed,
    providerName: route.providerName,
    provider: adapterProvider,
    adapterName: rt.adapter.name,
    oauthCredentialSnapshot: rt.replayOAuthCredentialSnapshot,
    codexAuthContext: rt.admissionState.authCtx,
    forwardHeaders: rt.requestState.selectedForwardHeaders,
  });
  assignNativeLogConversationId(logCtx, normalizeLogConversationId(parsed._cursorConversationId));
  if (!rt.deferPhysicalAttribution) logCtx.providerAdapter = rt.adapter.name;
  if (!options.comboAttempt && !logCtx.activeAttempt) {
    const attempt = beginRequestAttempt(
      (logCtx.attempts?.length ?? 0) + 1,
      logCtx.provider,
      route.modelId,
      rt.adapter.name,
    );
    logCtx.activeAttempt = attempt;
    logCtx.activeAttemptStartedAt = Date.now();
    (logCtx.attempts ??= []).push(attempt);
  }
  if (!rt.deferPhysicalAttribution) sealRequestAttemptIdentity(logCtx.activeAttempt, logCtx.provider, rt.adapter.name, logCtx.accountLogLabel);
  recordAttemptCredentialSource(logCtx.activeAttempt, route.providerName, adapterProvider, rt.adapter.name);
  rt.runTurnAdapter = rt.adapter;
  if (rt.adapter.runTurn) {
    recordAdapterTierMetadata(logCtx, rt.adapter.tierLogForRunTurn?.(parsed));
  }
  if (logCtx.activeAttempt && !logCtx.activeAttempt.labRouteSubjectId) {
    const passiveSubjectId = resolvePassiveRouteSubjectId(
      config, route.providerName, route.modelId, adapterProvider, inboundWire, rt.adapter.name,
    );
    if (passiveSubjectId) logCtx.activeAttempt.labRouteSubjectId = passiveSubjectId;
  }
  const isPassthrough = "passthrough" in rt.adapter && !!rt.adapter.passthrough;
  const rawInput = (parsed._rawBody as { input?: unknown }).input;
  if (!isPassthrough && Array.isArray(rawInput) && rawInput.some(
    item => item !== null && typeof item === "object" && item.type === "computer_call_output",
  )) {
    return markProxyError(formatErrorResponse(
      400,
      "invalid_request_error",
      "computer_call_output requires a Responses passthrough route; send screenshots as user input_image content on translated routes.",
    ));
  }
  const fundingAccountId = rt.deferPhysicalAttribution && isGenericFailoverProvider(route.providerName, route.provider)
    ? rt.servingOAuthSnapshot?.accountId
    : rt.genericFailoverAccountId;
  const genericRosterSize = fundingAccountId
    ? new Set([fundingAccountId, ...eligibleFailoverAccounts(route.providerName, Date.now())]).size
    : 0;
  const fundedAccounts = Math.min(genericRosterSize, GENERIC_OAUTH_MAX_ACCOUNTS_PER_REQUEST);
  const genericFailoverLimit = Math.max(GENERIC_OAUTH_MAX_FAILOVERS_PER_REQUEST, fundedAccounts - 1);
  const anthropicRosterSize = rt.anthropicRouting && rt.anthropicPoolAccountId
    ? new Set([
        rt.anthropicPoolAccountId,
        ...rt.anthropicRouting.getEligibleAnthropicAccounts(Date.now(), route.modelId),
        ...rt.anthropicRouting.getSlowFallbackEligibleAccounts(config, Date.now(), route.modelId),
      ]).size
    : 0;
  const anthropicFundedAccounts = Math.min(anthropicRosterSize, GENERIC_OAUTH_MAX_ACCOUNTS_PER_REQUEST);
  const anthropicFailoverLimit = Math.max(ANTHROPIC_POOL_MAX_FAILOVERS_PER_REQUEST, anthropicFundedAccounts - 1);
  if (fundingAccountId || rt.anthropicPoolAccountId) {
    expandInferenceOAuthSendBudget(options.sendBudget, Math.max(fundedAccounts, anthropicFundedAccounts));
  } else if (isPassthrough && !options.comboAttempt && isCanonicalOpenAiForwardProvider(route.provider)) {
    const policy = transientRetryPolicyFor(route.provider);
    if (policy) fundChatGptRetryAttempts(options.sendBudget, policy.attempts);
  }
  return { adapterProvider, isPassthrough, genericFailoverLimit, anthropicFailoverLimit };
}

function createTransportRuntime(
  requestContext: TransportRequestContext,
  admissionState: ResponsesAdmissionState,
  requestState: TransportRequestState,
): TransportRuntime | Response {
  const { config, logCtx, options, req } = requestContext;
  const { route, parsed } = requestState;
  const deferPhysicalAttribution = route.providerName === "github-copilot" && route.provider.authMode !== "forward";
  bindResponsesSpendTarget(logCtx);
  const genericAffinityMode = genericSessionAffinityEnabled(config, route.providerName);
  const anthropicInstance = route.provider.authMode === "oauth"
    ? configuredAnthropicInstance(config, route.providerName)
    : undefined;
  if (route.providerName === "anthropic2" && route.provider.authMode === "oauth" && !anthropicInstance) {
    return markProxyError(formatErrorResponse(401, "authentication_error", "Anthropic Pool 2 requires an enabled builtin OAuth provider"));
  }
  const anthropicRouting = anthropicInstance ? anthropicRoutingFor(anthropicInstance) : undefined;
  const anthropicQuota = anthropicInstance ? anthropicModelQuotaFor(anthropicInstance) : undefined;
  const anthropicRatePolicy = anthropicInstance ? anthropicRatePolicyFor(anthropicInstance) : undefined;
  const authorizedAnthropicTarget = anthropicInstance === "anthropic2" ? resolveAnthropicMessagesUrl(route.provider) : undefined;
  const anthropicAdmissionIsCurrent = (): boolean => {
    if (!anthropicInstance) return true;
    if (configuredAnthropicInstance(config, route.providerName) !== anthropicInstance || route.provider.authMode !== "oauth") return false;
    if (anthropicInstance !== "anthropic2") return true;
    try {
      return resolveAnthropicMessagesUrl(config.providers[anthropicInstance]!) === authorizedAnthropicTarget
        && resolveAnthropicMessagesUrl(route.provider) === authorizedAnthropicTarget;
    } catch { return false; }
  };
  if (!anthropicAdmissionIsCurrent()) {
    return markProxyError(formatErrorResponse(401, "authentication_error", "Anthropic Pool 2 provider target changed; retry the request"));
  }
  const requireAnthropicAdmission = (): void => {
    if (!anthropicAdmissionIsCurrent()) throw new OAuthLoginRequiredError(anthropicInstance!);
  };
  const currentAnthropicRouteDecision = (): AnthropicRouteDecision | null => {
    requireAnthropicAdmission();
    if (!anthropicInstance || !anthropicRouting?.isAnthropicAccountPoolEnabled(config)) return null;
    const result = resolveAnthropicModelRouteForInstance(anthropicInstance, config, route.modelId);
    if (result.error) throw new Error("Invalid Anthropic model route configuration");
    return result.decision;
  };
  const rawKiroCap = route.providerName === "kiro" && route.provider.authMode === "oauth"
    ? config.providers.kiro?.oauthAccountFailover?.maxConcurrentPerAccount
    : undefined;
  const kiroCap = typeof rawKiroCap === "number" && Number.isInteger(rawKiroCap) && rawKiroCap >= 1 && rawKiroCap <= 100
    ? rawKiroCap
    : undefined;
  const kiroLoadEnabled = route.providerName === "kiro" && route.provider.authMode === "oauth"
    && (kiroCap !== undefined || (config.pool?.kernel === true
      && config.providers.kiro?.oauthAccountFailover?.strategy === "least-loaded"
      && isProactivePreferenceEnabled(config, "kiro", Date.now())));

  const isOAuth401ReplayProvider = (
    route.providerName === "xai"
    || route.providerName === "github-copilot"
    || route.providerName === "kiro"
    || route.providerName === "cursor"
    || route.providerName === "orcarouter-oauth"
    || route.providerName === "devin"
    || route.providerName === "workbuddy-ai"
    || route.providerName === "dsh-account"
  ) && route.provider.authMode === "oauth";

  const oauthSessionKey = route.provider.authMode === "oauth"
    ? oauthSessionKeyFromParts({
        sessionIdHeader: sessionIdHeaderFromRequest(req.headers),
        threadIdHeader: req.headers.get("thread-id"),
        promptCacheKey: typeof parsed.options.promptCacheKey === "string" ? parsed.options.promptCacheKey : null,
        clientThreadId: typeof parsed._clientThreadId === "string" ? parsed._clientThreadId : null,
        promptCacheKeyIsSharedCohort: options.promptCacheKeyIsSharedCohort === true,
      })
    : null;
  const anthropicSessionKey = anthropicInstance ? oauthSessionKey : null;
  const genericSessionKey = genericAffinityMode && oauthSessionKey
    ? JSON.stringify([resolveContextPrincipal(req, config, options.admission) ?? "loopback", oauthSessionKey])
    : null;

  return {
    requestContext,
    admissionState,
    requestState,
    deferPhysicalAttribution,
    copilotCandidate: undefined,
    genericAffinityMode,
    anthropicInstance,
    anthropicRouting,
    anthropicQuota,
    anthropicRatePolicy,
    authorizedAnthropicTarget,
    anthropicAdmissionIsCurrent,
    requireAnthropicAdmission,
    currentAnthropicRouteDecision,
    kiroCap,
    kiroLoadEnabled,
    isOAuth401ReplayProvider,
    sentOAuthSnapshot: undefined,
    oauth401ReplayAttempted: false,
    replayOAuthCredentialSnapshot: undefined,
    anthropicPoolAccountId: null,
    anthropicPoolFailovers: 0,
    anthropicRouteDecision: null,
    anthropicSlowMode: false,
    genericFailoverAccountId: null,
    genericFailovers: 0,
    oauthSelection: route.provider.authMode === "oauth" ? captureOAuthAccountSelection(route.providerName) : null,
    anthropicManualSelectionGeneration: anthropicRouting?.captureAnthropicManualSelectionGeneration(),
    servingOAuthSnapshot: undefined,
    hostedAdvisorSpendGuard: undefined,
    hostedAdvisorCredentialWithheld: false,
    sameTargetRequest: undefined,
    sameTargetParsed: undefined,
    sameTargetToken: 0,
    transportToken: 0,
    imageTierBias: 0,
    requestBindings: new WeakMap<AdapterRequest, DispatchBinding>(),
    capturedImagePins: new WeakSet<AnthropicImageRecoveryPin>(),
    imageHistoryPins: new WeakMap<AnthropicImageRecoveryPin["owner"], (request: AdapterRequest) => ImageDispatchPin>(),
    hostedAdvisorDispatches: new WeakMap(),
    adapterBindings: new WeakMap<ProviderAdapter, DispatchBinding>(),
    rawRunTurns: new WeakMap<ProviderAdapter, NonNullable<ProviderAdapter["runTurn"]>>(),
    passiveQuotaWriterGeneration: 0,
    copilotRequestedModel: route.modelId,
    copilotSessionExpiresAt: Infinity,
    copilotNegotiationRefreshed: false,
    copilotAutoAdapter: undefined,
    copilotConfiguredWire: undefined,
    pendingKeySend: undefined,
    credentialReplayHandoff: undefined,
    guardedOAuthAttemptOrdinal: undefined,
    attemptsMissingCredit: new Set<number>(),
    anthropicSessionKey,
    genericSessionKey,
  } as TransportRuntime;
}

/** Owns live credential selection and adapter bindings for one request. */
export async function prepareResponsesTransport(
  requestContext: TransportRequestContext,
  admissionState: ResponsesAdmissionState,
  requestState: TransportRequestState,
) {
  const { config, logCtx, options } = requestContext;
  const { route, parsed } = requestState;
  const rt = createTransportRuntime(requestContext, admissionState, requestState);
  if (rt instanceof Response) return rt;
  const { deferPhysicalAttribution, anthropicInstance, isOAuth401ReplayProvider, currentAnthropicRouteDecision, anthropicSessionKey } = rt;

  if (deferPhysicalAttribution) {
    bindResponsesSpendTarget(logCtx, () => ({
      poolId: logCtx.spendPoolId ?? route.providerName,
      identityId: rt.copilotCandidate ? rt.copilotCandidate.accountLogLabel : logCtx.accountLogLabel,
    }));
  }
  bindResponsesHostedAdvisorSpendTarget(logCtx, (provider = route.provider) => {
    const apiKey = provider.adapter === "anthropic" ? anthropicApiKeyForRequest(provider) : undefined;
    return {
      poolId: logCtx.spendPoolId ?? route.providerName,
      identityId: apiKey !== undefined
        ? apiKeyAccountLogLabel(route.providerName, provider._apiKeyAttempt?.reference ? provider._apiKeyAttempt : { reference: apiKey })
        : anthropicInstance && rt.servingOAuthSnapshot ? oauthAccountLogLabel(rt.servingOAuthSnapshot.accountId, rt.servingOAuthSnapshot.provider)
        : logCtx.accountLogLabel,
    };
  });

  const initialOAuthRefusal = await resolveInitialOAuthCredentialOnRuntime(rt);
  if (initialOAuthRefusal) return initialOAuthRefusal;

  const finalized = await finalizeInitialAdapterAndBudgetOnRuntime(rt);
  if (finalized instanceof Response) return finalized;

  return {
    genericFailoverLimit: finalized.genericFailoverLimit,
    anthropicFailoverLimit: finalized.anthropicFailoverLimit,
    isOAuth401ReplayProvider,
    get sentOAuthSnapshot(): OAuthAccessSnapshot | undefined { return rt.sentOAuthSnapshot; },
    set sentOAuthSnapshot(value: OAuthAccessSnapshot | undefined) { rt.sentOAuthSnapshot = value; },
    get replayOAuthCredentialSnapshot(): Pick<OAuthAccessSnapshot, "accountId" | "generation"> | undefined { return rt.replayOAuthCredentialSnapshot; },
    set replayOAuthCredentialSnapshot(value: Pick<OAuthAccessSnapshot, "accountId" | "generation"> | undefined) { rt.replayOAuthCredentialSnapshot = value; },
    get anthropicRouteDecision(): AnthropicRouteDecision | null { return rt.anthropicRouteDecision; },
    get anthropicInstance() { return anthropicInstance; },
    currentAnthropicRouteDecision,
    get anthropicPoolAccountId(): string | null { return rt.anthropicPoolAccountId; },
    set anthropicPoolAccountId(value: string | null) { rt.anthropicPoolAccountId = value; },
    get anthropicPoolFailovers(): number { return rt.anthropicPoolFailovers; },
    set anthropicPoolFailovers(value: number) { rt.anthropicPoolFailovers = value; },
    get genericFailoverAccountId(): string | null { return rt.genericFailoverAccountId; },
    set genericFailoverAccountId(value: string | null) { rt.genericFailoverAccountId = value; },
    get genericFailovers(): number { return rt.genericFailovers; },
    set genericFailovers(value: number) { rt.genericFailovers = value; },
    get oauth401ReplayAttempted(): boolean { return rt.oauth401ReplayAttempted; },
    set oauth401ReplayAttempted(value: boolean) { rt.oauth401ReplayAttempted = value; },
    get adapter(): ProviderAdapter { return rt.adapter; },
    set adapter(value: ProviderAdapter) { rt.adapter = value; },
    get activeAdapter(): ProviderAdapter { return rt.activeAdapter; },
    set activeAdapter(value: ProviderAdapter) { rt.activeAdapter = value; },
    get runTurnAdapter(): ProviderAdapter { return rt.runTurnAdapter; },
    set runTurnAdapter(value: ProviderAdapter) { rt.runTurnAdapter = value; },
    get sameTargetRequest(): AdapterRequest | undefined { return rt.sameTargetRequest; },
    set sameTargetRequest(value: AdapterRequest | undefined) { rt.sameTargetRequest = value; },
    get sameTargetParsed(): EpxParsedRequest | undefined { return rt.sameTargetParsed; },
    set sameTargetParsed(value: EpxParsedRequest | undefined) { rt.sameTargetParsed = value; },
    get sameTargetToken(): number { return rt.sameTargetToken; },
    set sameTargetToken(value: number) { rt.sameTargetToken = value; },
    get transportToken(): number { return rt.transportToken; },
    set transportToken(value: number) { rt.transportToken = value; },
    get imageTierBias(): number { return rt.imageTierBias; },
    set imageTierBias(value: number) { rt.imageTierBias = value; },
    invalidateSameTargetRequest: (): void => { rt.transportToken += 1; },
    requestBindings: rt.requestBindings,
    adapterBindings: rt.adapterBindings,
    commitResolvedOAuthSelection: (candidate: OAuthAccessSnapshot, proactive?: boolean, anthropicReason?: AnthropicAccountSelectionReason) =>
      commitResolvedOAuthSelectionOnRuntime(rt, candidate, proactive, anthropicReason),
    refreshResolvedOAuthSelection: (sent: OAuthAccessSnapshot) => refreshResolvedOAuthSelectionOnRuntime(rt, sent),
    get passiveQuotaWriterGeneration(): number { return rt.passiveQuotaWriterGeneration; },
    applyFailoverSnapshot: (snapshot: OAuthAccessSnapshot, retryParsed?: EpxParsedRequest, insideDispatch?: boolean) =>
      applyFailoverSnapshotOnRuntime(rt, snapshot, retryParsed, insideDispatch),
    selectionIsCurrent: (binding: DispatchBinding | undefined) => selectionIsCurrentOnRuntime(rt, binding),
    resolveSelectionAdapter: (provider: EpxProviderConfig, retention?: Parameters<typeof resolveSelectionAdapterOnRuntime>[2]) =>
      resolveSelectionAdapterOnRuntime(rt, provider, retention),
    initialAdapterProvider: finalized.adapterProvider,
    get hostedAdvisorSpendGuard() { return rt.hostedAdvisorSpendGuard; },
    set hostedAdvisorSpendGuard(guard: TransportRuntime["hostedAdvisorSpendGuard"]) { rt.hostedAdvisorSpendGuard = guard; },
    resolveCopilotSelection: (requestParsed: EpxParsedRequest, insideDispatch?: boolean, candidateProvider?: EpxProviderConfig) =>
      resolveCopilotSelectionOnRuntime(rt, requestParsed, insideDispatch, candidateProvider),
    copilotRefusalResponse: (error: unknown) => copilotRefusalResponseOnRuntime(rt, error),
    isCurrentInferenceResponse: (response: Response): boolean => {
      if (route.providerName !== "github-copilot" || route.provider.authMode === "forward") return true;
      const receipt = copilotInferenceReceipts.get(response);
      const attempt = logCtx.activeAttempt;
      return receipt !== undefined && receipt.attempt === attempt
        && receipt.ordinal === attempt.ordinal && receipt.sendCount === attempt.sendCount;
    },
    refreshRunTurnAdapter: (requestParsed: EpxParsedRequest) => refreshRunTurnAdapterOnRuntime(rt, requestParsed),
    oauthDispatch: (wireRequest: AdapterRequest, requestParsed?: EpxParsedRequest, owner?: "adapter" | "passthrough", explicitAttemptCommit?: boolean, imagePin?: ImageDispatchPin) =>
      createOAuthDispatchOnRuntime(rt, wireRequest, requestParsed, owner, explicitAttemptCommit, imagePin),
    pinAnthropicImageRecovery: (response: Response): AnthropicImageRecoveryPin | undefined => {
      const pin = imageRefusals.get(response);
      return pin && rt.capturedImagePins.has(pin) && pin.isCurrent() ? pin : undefined;
    },
    noteRoutedAttemptSend: (estimate: number | undefined, recovery?: AttemptRecoveryKind) => noteRoutedAttemptSendOnRuntime(rt, estimate, recovery),
    createCredentialReplayAttempt: (status: number, recovery: AttemptRecoveryKind) => {
      sealCredentialRefusal(logCtx, status, recovery);
      let dispatched = false;
      return (request: AdapterRequest, adapterName: string, transportRecovery?: AttemptRecoveryKind): void => {
        const estimate = request.usageLog?.inputTokens;
        const identity = rt.copilotCandidate ?? { model: route.modelId, adapter: adapterName };
        if (!dispatched) rt.pendingKeySend = undefined;
        commitRoutedAttemptSendOnRuntime(rt, estimate, dispatched ? transportRecovery : recovery, identity);
        if (dispatched) return;
        logCtx.providerAdapter = identity.adapter;
        logCtx.usageLogInputTokens = estimate;
        bindPassiveSubjectOnRuntime(rt, identity.adapter, identity.model);
        recordAdapterReasoning(logCtx, request);
        recordAdapterTier(logCtx, request);
        dispatched = true;
      };
    },
    commitRunTurnAttemptSend: (requestParsed: EpxParsedRequest, recovery?: AttemptRecoveryKind): void => {
      const selected = rt.runTurnAdapter;
      rt.pendingKeySend = undefined;
      commitRoutedAttemptSendOnRuntime(rt, logCtx.usageLogInputTokens, recovery, { model: route.modelId, adapter: selected.name });
      logCtx.providerAdapter = selected.name;
      bindPassiveSubjectOnRuntime(rt, selected.name, route.modelId);
      recordAttemptRequestedEffort(logCtx);
      recordAdapterTierMetadata(logCtx, selected.tierLogForRunTurn?.(requestParsed));
    },
    commitAdapterAttemptSend: (request: AdapterRequest, adapterName: string, recovery?: AttemptRecoveryKind): void => {
      const estimate = request.usageLog?.inputTokens;
      rt.pendingKeySend = undefined;
      const identity = rt.copilotCandidate ?? { model: route.modelId, adapter: adapterName };
      commitRoutedAttemptSendOnRuntime(rt, estimate, recovery, identity);
      logCtx.providerAdapter = identity.adapter;
      logCtx.usageLogInputTokens = estimate;
      recordAdapterReasoning(logCtx, request);
      recordAdapterTier(logCtx, request);
    },
    get credentialReplayHandoff() { return rt.credentialReplayHandoff; },
    set credentialReplayHandoff(value: TransportRuntime["credentialReplayHandoff"]) { rt.credentialReplayHandoff = value; },
    attemptSendDeferred: () => attemptSendDeferredOnRuntime(rt),
    deferPhysicalAttribution,
    commitKeyAttemptSend: () => commitKeyAttemptSendOnRuntime(rt),
    recoverAutoPausedSelection: async (requestParsed: EpxParsedRequest): Promise<boolean> => {
      if (route.provider.authMode === "forward") return false;
      const available = route.provider.authMode === "oauth"
        ? getAccountSet(route.providerName)?.accounts.some(row => !row.paused && !row.needsReauth)
        : !isProviderApiKeyPaused(config.providers[route.providerName]) && !!config.providers[route.providerName]?.apiKey;
      if (!available) return false;
      await refreshDispatchAdapterOnRuntime(rt, requestParsed);
      for (const replayParsed of new Set([parsed, requestParsed])) {
        bindRouteReasoningReplayScope({
          parsed: replayParsed,
          providerName: route.providerName,
          provider: route.provider,
          adapterName: rt.activeAdapter.name,
          oauthCredentialSnapshot: rt.replayOAuthCredentialSnapshot,
          forwardHeaders: requestState.selectedForwardHeaders,
        });
      }
      return true;
    },
    bindKeyUsageFromBridge: (usage: EpxUsage | undefined): void => {
      logCtx.usageFromBridge = true;
      if (logCtx.activeAttempt && sealedCredentialRefusals.has(logCtx.activeAttempt)) return;
      if (usesApiKeyAccount(route.provider)) {
        if (!logCtx.activeAttempt?.usage && usage) recordKeyAttemptUsage(logCtx, usage);
        markMissingCreditOnRuntime(rt, logCtx.activeAttempt);
        logCtx.usage = logCtx.activeAttempt?.usage;
      } else if (rt.guardedOAuthAttemptOrdinal !== undefined && logCtx.activeAttempt?.ordinal !== rt.guardedOAuthAttemptOrdinal) {
        markMissingCreditOnRuntime(rt, logCtx.activeAttempt);
        logCtx.usage = logCtx.activeAttempt?.usage;
      } else if (usage) {
        logCtx.usage = usage;
        if (logCtx.activeAttempt) logCtx.activeAttempt.usage = usage;
      }
      options.onBridgeUsageBound?.();
    },
    trackGuardedOAuthAttemptUsage: (): void => {
      if (route.provider.authMode === "oauth") rt.guardedOAuthAttemptOrdinal = logCtx.activeAttempt?.ordinal;
    },
    anthropicSessionKey,
    isPassthrough: finalized.isPassthrough,
  };
}

export type ResponsesTransport = Exclude<Awaited<ReturnType<typeof prepareResponsesTransport>>, Response>;
