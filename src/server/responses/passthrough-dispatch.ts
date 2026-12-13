import { clientFacingModelText } from "../../lib/error-destination";
import { markProxyError } from "../../lib/client-error-body";
import { CodexInstallationIdUnavailableError } from "../../codex/installation-id";
import { passthroughBuildErrorResponse } from "./passthrough-build-error";
import { physicalSendAccounting } from "./deferred-send-reporter";
import { adoptCodexWsStage } from "./passthrough-observations";
import { spendLedgerStorageErrorResponse } from "./spend-storage-error";
import { requestPacingOverloadResponse } from "./pacing-overload";
import { recordDistributedResponseFailure } from "../../providers/api-key-response-ownership";
import { createSteeringSettingsNormalizer } from "./native-steering-policy";
import { nativeResponseControlEligible } from "./native-response-control";
import { resolveContextPrincipal } from "../auth-cors";
import { NativeInjectionReplay } from "./native-injection-replay";
import { NativeSteeringReplay } from "./native-steering-replay";
import type {
  ResponsesRequestContext,
  ResponsesAdmissionState,
  PassthroughAdmissionState,
} from "./core-options";
import type { PreparedResponsesRequest } from "./request-prepare";
import { CopilotAutoAdapterHandoff, type ResponsesTransport } from "./request-transport";
import type { ResponsesEffects } from "./response-effects";
import { transientSendCapFor, type ResponsesSendBudget } from "./request-send-budget";
import { renewMainQuotaDispatchForAttempt } from "../../codex/main-account-cache";
import { isCanonicalOpenAiForwardProvider } from "../../providers/openai-tiers";
import { isLocalUpstream } from "../../lib/local-upstream";
import { resolveConnectTimeoutMs } from "../../stall-timeout";
import { codexSafetyBufferingFilterOptions, createTerminalStatusTracker } from "../relay";
import { imageGenToolCallAliases } from "../responses-image-gen-repair";
import { rememberResponseState, isBodyNonPersistable } from "../../responses/state";
import {
  currentTurnWireToolCatalogBody,
  hasExplicitEmptyToolCatalog,
  hasExplicitWireToolCatalog,
  collectDeclaredWireToolNames,
  collectDeclaredBareWireToolNames,
  collectDeclaredBareCustomWireToolNames,
  collectDeclaredNamelessClientCallTypes,
  collectProviderExecutedCallTypes,
  undeclaredToolCallName,
  undeclaredToolCallNameInResponse,
  normalizeDefaultNamespaceInResponse,
  type ProviderExecutedCallType,
} from "../responses-undeclared-tool-guard";
import { collectSelfNamedNamespaceScrubAuthorization } from "../responses-self-named-namespace-scrub";
import {
  releaseCodexAuthContextProbeLease,
  unwrapUpstreamRetryEvidenceError,
  codexProbeLeaseId,
  codexProbeQuotaScope,
  codexTransientProbeGrant,
  createCodexAuthDispatchGuard,
  type CodexAuthContext,
} from "../../codex/auth-context";
import { restoreRoutedNamespaceCalls } from "../../responses/namespace-tool-compat";
import { restoreRoutedCustomCalls } from "../../responses/custom-tool-compat";
import { formatErrorResponse, type ResponsesTerminalStatus } from "../../bridge";
import { redactSecretString } from "../../lib/redact";
import { collectFunctionCallRepairSchemas, repairFunctionCallsInJson } from "../../responses/function-call-compat";
import { authorizedBareNamespaceToolAliases as authorizedBareNamespaceAliases } from "./bare-namespace-aliases";
import { outboundToolScope } from "./outbound-request-body";
import { hasResponsesSnapshotRepair, repairResponsesSnapshotJson } from "../responses-snapshot-repair";
import { backfillResponsesFieldsJson } from "./responses-field-backfill";
import type { AdapterRequest } from "../../adapters/base";
import { isXaiResponsesDestination } from "../../providers/xai-transport";
import { CODE_MODE_EXEC_TOOL_NAME } from "../../types";
import { hasPassiveAccountQuota, recordPassiveAccountQuota } from "../../providers/quota";
import { isMuseSubscriptionUsagePayload, parseMuseSubscriptionUsage } from "../../providers/muse-subscription-usage";
import { restoreMuseToolNames } from "../../responses/muse-tool-name-alias";
import { restorePlaintextV2AgentMessageCalls } from "../../responses/plaintext-v2-agent-messages";
import {
  recordAdapterReasoning,
  recordAdapterTier,
  sealRequestAttemptIdentity,
  recordAttemptCredentialSource,
} from "../request-log";
import { credentialRecoveryStatus } from "../request-log-attempt-recovery";
import {
  upstreamHostHealthKey,
  normalizeUpstreamHostCircuitThreshold,
  disableUpstreamHostCircuitForKey,
  acquireUpstreamHostAdmission,
  resetUpstreamHostHealth,
  releaseUpstreamHostAdmission,
  recordUpstreamHostFailure,
} from "../../codex/upstream-host-health";
import {
  safeOriginLabel,
  fetchWithHeaderTimeout,
  providerFetch,
  safeHostLabel,
  codexWsAdmittedCaller,
} from "./fetch-helpers";
import { classifyPoolRecoveryDispatch } from "../../routing/probe-lease";
import { anthropicPoolCooldownResponse, clientCancelledResponse } from "./core-errors";
import {
  upstreamHostCircuitOpenResponse,
  usesCodexForwardPoolAuth,
  codexWsQuotaObserver,
  PoolPreOutputRefusals,
  subscriptionPreOutputRefusalHold,
} from "./core-codex-account";
import { codexWsReceiptMode, capturePhysicalSendRecovery } from "./codex-ws-send-accounting";
import { linkAbortSignal } from "./core-lifetime";
import { checkOutboundBodySize, describeOutboundBodyRefusal } from "./outbound-body-guard";
import { streamingContextOverflowResponse } from "./context-overflow";
import {
  SendBudgetExhaustedError,
  errorDestinationLabel,
  fetchWithTransientRetry,
  applyUpstreamRecoveryInit,
  isNonReplayableResponse,
} from "../../lib/upstream-retry";
import { mapCodexAuthContextErrorToResponse } from "./codex-auth-error";
import { classifyTransportFailureKind, transportErrorCode } from "../../lib/upstream-reachability";
import { captureAccountAutoPauseAttempt } from "../../oauth/account-auto-pause";
import { codexFailureWindowOutcomeMeta, recordCodexUpstreamOutcome } from "../../codex/routing";
import { describeUpstreamConnectFailure } from "./upstream-error";
import { createProviderOfflineResendWait } from "../../lib/offline-resend";
import { transientRetryPolicyFor } from "../../providers/key-failover";
import { hasOutboundFlexServiceTier } from "./adapter-terminal-recovery";
import type { AttemptRecoveryKind } from "../../usage/log";
import { resolveWireProtocolOverride } from "../adapter-resolve";
import { bindRouteReasoningReplayScope } from "./core-replay";
import {
  publicOAuthErrorPresentation,
  OAuthAccountPausedError,
  OAuthLoginRequiredError,
  publicOAuthAuthenticationErrorMessage,
} from "../../oauth";
import { AnthropicAccountCooldownError } from "../../oauth/anthropic-routing";
import type { RequestFailureStage } from "../../lib/request-failure-model";
import { ambiguousResendAllowanceFor, ambiguousResendAuthorizer } from "./reset-replay";
import { createNativeReplayGuard } from "./native-replay-guard";
import { unboundPoolSpendRefusalResponse } from "../workflow-refusal";
import { createNativeContinuationDispatch } from "./native-continuation-send";
import { guardPassthroughCompletion, parseOutboundRequestBody } from "./passthrough-completion";
import {
  runPassthroughRecoveryLoop,
  type PassthroughCredentialReplay,
  type PassthroughRecoveryContext,
} from "./passthrough-dispatch-recovery";

/** Transfer an uncommitted Copilot exchange to the existing translated pipeline without new admission. */
export interface PassthroughAdapterHandoff { kind: "adapter-handoff" }

type PassthroughRequestContext = Pick<ResponsesRequestContext, "config" | "logCtx" | "options" | "req">;
type PassthroughRequestState = Pick<
  PreparedResponsesRequest,
  | "route"
  | "toolBridgeMaps"
  | "parsed"
  | "translatorBudget"
  | "responseStateOptions"
  | "selectedForwardHeaders"
  | "clientRequestedStream"
  | "inboundWire"
  | "clientDeclaredEmptyToolCatalog"
  | "substituteMainCredential"
  | "callerAuthHeaders"
  | "subagentFallbackAccountId"
>;
type PassthroughTransportState = Pick<
  ResponsesTransport,
  | "adapter"
  | "genericFailoverAccountId"
  | "passiveQuotaWriterGeneration"
  | "oauthDispatch"
  | "recoverAutoPausedSelection"
  | "resolveSelectionAdapter"
  | "resolveCopilotSelection"
  | "copilotRefusalResponse"
  | "oauth401ReplayAttempted"
  | "activeAdapter"
  | "runTurnAdapter"
  | "invalidateSameTargetRequest"
  | "isOAuth401ReplayProvider"
  | "sentOAuthSnapshot"
  | "refreshResolvedOAuthSelection"
  | "replayOAuthCredentialSnapshot"
  | "genericFailovers"
  | "genericFailoverLimit"
  | "applyFailoverSnapshot"
  | "noteRoutedAttemptSend"
  | "createCredentialReplayAttempt"
  | "credentialReplayHandoff"
  | "deferPhysicalAttribution"
  | "selectionIsCurrent"
  | "requestBindings"
>;
type PassthroughResponseEffects = Pick<
  ResponsesEffects,
  | "refreshRequestToolAliases"
  | "routedMuseToolNameAliases"
  | "plaintextV2AgentMessageToolNames"
  | "routedNamespaceToolAliases"
  | "plaintextV2AgentMessageAliasedToolNames"
  | "notifyResponseComplete"
>;
type PassthroughSendBudgetState = Pick<
  ResponsesSendBudget,
  | "remainingTransientSendBudget"
  | "noteTransientSends"
  | "transientSendReporter"
  | "continuationSendReporter"
  | "recoverySendAllowance"
  | "recoveryClassFor"
  | "sendBudgetExhausted"
  | "claimAmbiguousResend"
  | "ambiguousResendSpent"
  | "reserveCredentialHop"
  | "pendingHopPermit"
  | "workflowRootId"
  | "sendsUsed"
  | "targetSendsUsed"
  | "compactHandoffSendCeiling"
  | "noteTargetSends"
  | "initialSendAllowance"
  | "noteInitialDispatch"
  | "adapterSendBudget"
>;

function createPassthroughCatalogAndInspector(
  requestContext: PassthroughRequestContext,
  requestState: PassthroughRequestState,
  transportState: PassthroughTransportState,
  responseEffects: PassthroughResponseEffects,
  initialRequest: AdapterRequest,
  clientToolAuthorizationBody: ReturnType<typeof currentTurnWireToolCatalogBody>,
  rememberPassthroughResponse: ((response: { id?: unknown; output?: unknown; status?: unknown }) => void) | undefined,
) {
  const { options } = requestContext;
  const { route, toolBridgeMaps, parsed, inboundWire, clientDeclaredEmptyToolCatalog } = requestState;
  const { passiveQuotaWriterGeneration } = transportState;
  const { notifyResponseComplete } = responseEffects;

  const replayedInputPrefixLength = parsed._replayPrefixLen ?? 0;
  const selfNamedNamespaceScrubAuthorization = collectSelfNamedNamespaceScrubAuthorization(
    clientToolAuthorizationBody,
    toolBridgeMaps.bareCustomToolNames,
    toolBridgeMaps.bareFunctionToolNames,
  );
  const clientExplicitWireToolCatalog = hasExplicitWireToolCatalog(clientToolAuthorizationBody);
  const clientDeclaredWireToolNames = collectDeclaredWireToolNames(clientToolAuthorizationBody);
  const clientDeclaredBareWireToolNames = collectDeclaredBareWireToolNames(clientToolAuthorizationBody);
  const clientDeclaredBareCustomWireToolNames = collectDeclaredBareCustomWireToolNames(clientToolAuthorizationBody);
  const clientDeclaredNamelessCallTypes = collectDeclaredNamelessClientCallTypes(clientToolAuthorizationBody);
  const providerExecutedCallTypes = new Set<ProviderExecutedCallType>();
  const routedCustomToolNames = new Set<string>();
  const routedCustomToolRepairNames = new Set<string>();
  const routedToolSearchNames = new Set<string>();

  const functionRepairSchemas = isCanonicalOpenAiForwardProvider(route.provider)
    ? new Map()
    : collectFunctionCallRepairSchemas(clientToolAuthorizationBody);
  if (!isCanonicalOpenAiForwardProvider(route.provider)) {
    for (const name of initialRequest.convertedRoutedCustomToolNames ?? []) {
      if (toolBridgeMaps.freeformToolNames.has(name) || toolBridgeMaps.toolNsMap.get(name)?.freeform === true) {
        routedCustomToolNames.add(name);
      }
    }
    for (const name of initialRequest.routedCustomToolRepairNames ?? []) {
      if (toolBridgeMaps.freeformToolNames.has(name) || toolBridgeMaps.toolNsMap.get(name)?.freeform === true) {
        routedCustomToolRepairNames.add(name);
      }
    }
  }
  const recoverableBareCustomWireToolNames = new Set(
    [...clientDeclaredBareCustomWireToolNames].filter(name => routedCustomToolNames.has(name)),
  );
  for (const name of initialRequest.convertedRoutedToolSearchNames ?? []) {
    routedToolSearchNames.add(name);
  }

  let outboundRequestScope: Record<string, unknown> | undefined;
  const declaredWireToolNames = new Set<string>();
  const declaredBareWireToolNames = new Set<string>();
  const declaredNamelessClientCallTypes = new Set<string>();
  const authorizedBareNamespaceToolAliases = authorizedBareNamespaceAliases(toolBridgeMaps.toolNsMap);
  const restoreAuthorizedBareNamespaceToolCalls = (value: unknown): unknown =>
    restoreRoutedNamespaceCalls(value, authorizedBareNamespaceToolAliases).value;
  const normalizeFunctionCompletionJson = (text: string): string => {
    const snapshot = hasResponsesSnapshotRepair(route.provider.responsesSnapshotRepair)
      ? repairResponsesSnapshotJson(text, outboundRequestScope)
      : text;
    return repairFunctionCallsInJson(backfillResponsesFieldsJson(snapshot), functionRepairSchemas);
  };
  let undeclaredToolGuardActive = false;

  const refreshUndeclaredToolGuard = (builtRequest: AdapterRequest): void => {
    const outboundRequestBody = parseOutboundRequestBody(builtRequest.body, builtRequest);
    outboundRequestScope = outboundToolScope(outboundRequestBody);
    providerExecutedCallTypes.clear();
    if (isXaiResponsesDestination(route.provider)) {
      for (const callType of collectProviderExecutedCallTypes(clientToolAuthorizationBody)) {
        providerExecutedCallTypes.add(callType);
      }
      const currentOutboundCatalog = { tools: outboundRequestBody?.tools };
      for (const callType of collectProviderExecutedCallTypes(currentOutboundCatalog)) {
        providerExecutedCallTypes.add(callType);
      }
    }
    declaredWireToolNames.clear();
    declaredBareWireToolNames.clear();
    if (replayedInputPrefixLength === 0) {
      for (const name of collectDeclaredWireToolNames(outboundRequestBody)) declaredWireToolNames.add(name);
      for (const name of collectDeclaredBareWireToolNames(outboundRequestBody)) declaredBareWireToolNames.add(name);
    }
    for (const name of clientDeclaredWireToolNames) declaredWireToolNames.add(name);
    for (const name of clientDeclaredBareWireToolNames) declaredBareWireToolNames.add(name);
    declaredNamelessClientCallTypes.clear();
    if (replayedInputPrefixLength === 0) {
      for (const callType of collectDeclaredNamelessClientCallTypes(outboundRequestBody)) declaredNamelessClientCallTypes.add(callType);
    }
    for (const callType of clientDeclaredNamelessCallTypes) declaredNamelessClientCallTypes.add(callType);
    if (replayedInputPrefixLength === 0) {
      for (const name of toolBridgeMaps.declaredToolNames) {
        if (name === CODE_MODE_EXEC_TOOL_NAME && !clientDeclaredWireToolNames.has(CODE_MODE_EXEC_TOOL_NAME)) continue;
        declaredWireToolNames.add(name);
      }
    }
    undeclaredToolGuardActive = (
      inboundWire === "responses"
        ? declaredWireToolNames.size > 0 || clientDeclaredNamelessCallTypes.size > 0 || clientExplicitWireToolCatalog
        : clientDeclaredEmptyToolCatalog || hasExplicitEmptyToolCatalog(clientToolAuthorizationBody)
    ) && route.provider.authMode !== "forward";
    options.nativeControl?.configureToolAuthorization?.(
      undeclaredToolGuardActive,
      declaredWireToolNames,
      declaredBareWireToolNames,
      declaredNamelessClientCallTypes,
      providerExecutedCallTypes,
    );
  };
  refreshUndeclaredToolGuard(initialRequest);

  let inspectionSawUndeclaredTool = false;
  let inspectedTerminal: ResponsesTerminalStatus | null = null;
  let inspectedCompletionSeen = false;
  let firstTerminalAllowsRecall = false;
  const inspectedTerminalStatus = createTerminalStatusTracker();
  const passiveQuotaObserved = hasPassiveAccountQuota(route.providerName) && route.provider.authMode === "oauth";

  const rememberPassthroughResponseChecked = (
    response: { id?: unknown; output?: unknown; status?: unknown; model?: unknown },
  ) => {
    if (inspectionSawUndeclaredTool) return;
    const restored = restoreRoutedCustomCalls(
      restoreAuthorizedBareNamespaceToolCalls(
        restoreRoutedNamespaceCalls(
          restoreMuseToolNames(response, responseEffects.routedMuseToolNameAliases).value,
          responseEffects.routedNamespaceToolAliases,
        ).value,
      ),
      routedCustomToolNames,
      routedCustomToolRepairNames,
      declaredWireToolNames,
    ).value;
    const normalizedResponse = (functionRepairSchemas.size > 0
      ? JSON.parse(normalizeFunctionCompletionJson(JSON.stringify(restored)))
      : restored) as { id?: unknown; output?: unknown; status?: unknown };
    const plaintextRestore = restorePlaintextV2AgentMessageCalls(
      normalizedResponse,
      responseEffects.plaintextV2AgentMessageToolNames,
      responseEffects.plaintextV2AgentMessageAliasedToolNames,
    );
    if (plaintextRestore.overflowed) return;
    const restoredResponse = plaintextRestore.value as typeof normalizedResponse;
    if (
      undeclaredToolGuardActive
      && undeclaredToolCallNameInResponse(
        restoredResponse,
        declaredWireToolNames,
        declaredNamelessClientCallTypes,
        providerExecutedCallTypes,
        declaredBareWireToolNames,
        recoverableBareCustomWireToolNames,
      ) !== undefined
    ) return;
    const normalizedReplayResponse = (undeclaredToolGuardActive
      ? normalizeDefaultNamespaceInResponse(restoredResponse, declaredWireToolNames, declaredBareWireToolNames).value
      : restoredResponse) as typeof restoredResponse;
    rememberPassthroughResponse?.(normalizedReplayResponse);
    const firstCompletion = !inspectedCompletionSeen;
    inspectedCompletionSeen = true;
    if (firstCompletion && (inspectedTerminal === null || firstTerminalAllowsRecall)) {
      if (typeof response.model === "string" && response.model.trim()) {
        notifyResponseComplete({
          status: response.status,
          model: parsed._responseModelId !== undefined && parsed._responseModelId !== parsed.modelId
            ? parsed._responseModelId
            : response.model,
        });
      }
    }
  };

  const noteInspectedPayload = (payload: unknown) => {
    const terminal = inspectedTerminalStatus(payload);
    if (inspectedTerminal === null && terminal !== null) {
      inspectedTerminal = terminal;
      if (
        terminal === "completed" && payload && typeof payload === "object"
        && "response" in payload && payload.response && typeof payload.response === "object"
        && !Array.isArray(payload.response) && "model" in payload.response
      ) {
        firstTerminalAllowsRecall = typeof payload.response.model === "string" && payload.response.model.trim().length > 0;
      }
    }
    if (passiveQuotaObserved && isMuseSubscriptionUsagePayload(payload)) {
      const quota = parseMuseSubscriptionUsage(payload);
      const servingAccountId = transportState.genericFailoverAccountId;
      if (quota && servingAccountId) {
        recordPassiveAccountQuota(route.providerName, servingAccountId, quota, passiveQuotaWriterGeneration);
      }
    }
    if (
      undeclaredToolGuardActive && !inspectionSawUndeclaredTool && undeclaredToolCallName(
        restoreAuthorizedBareNamespaceToolCalls(restoreMuseToolNames(payload, responseEffects.routedMuseToolNameAliases).value),
        declaredWireToolNames,
        declaredNamelessClientCallTypes,
        providerExecutedCallTypes,
        declaredBareWireToolNames,
        recoverableBareCustomWireToolNames,
      ) !== undefined
    ) {
      inspectionSawUndeclaredTool = true;
    }
    if (
      responseEffects.plaintextV2AgentMessageToolNames.size === 0 && !rememberPassthroughResponse
      && terminal === "completed" && inspectedTerminal === "completed" && payload && typeof payload === "object"
      && "response" in payload && payload.response && typeof payload.response === "object"
      && !Array.isArray(payload.response)
    ) {
      rememberPassthroughResponseChecked(payload.response as Record<string, unknown>);
    }
  };

  return {
    selfNamedNamespaceScrubAuthorization,
    providerExecutedCallTypes,
    routedCustomToolNames,
    routedCustomToolRepairNames,
    routedToolSearchNames,
    functionRepairSchemas,
    recoverableBareCustomWireToolNames,
    declaredWireToolNames,
    declaredBareWireToolNames,
    declaredNamelessClientCallTypes,
    authorizedBareNamespaceToolAliases,
    normalizeFunctionCompletionJson,
    refreshUndeclaredToolGuard,
    noteInspectedPayload,
    rememberPassthroughResponseChecked,
    getOutboundRequestScope: () => outboundRequestScope,
    setOutboundRequestScope: (value: Record<string, unknown> | undefined) => { outboundRequestScope = outboundToolScope(value); },
    getUndeclaredToolGuardActive: () => undeclaredToolGuardActive,
    setUndeclaredToolGuardActive: (value: boolean) => { undeclaredToolGuardActive = value; },
  };
}

function admitPassthroughHostCircuit(
  requestContext: PassthroughRequestContext,
  admissionState: ResponsesAdmissionState,
  nativeHostState: PassthroughAdmissionState,
  route: PreparedResponsesRequest["route"],
  requestUrl: string,
): { actualHostKey: string; hostCircuitEnabled: boolean; settleObservedHostResponse: () => void } | Response {
  const { config, options } = requestContext;
  const actualHostKey = upstreamHostHealthKey(route.providerName, safeOriginLabel(requestUrl));
  const hostKey = route.provider.authMode === "forward" ? actualHostKey : null;
  const hostCircuitEnabled = hostKey !== null && normalizeUpstreamHostCircuitThreshold(config.upstreamHostCircuitThreshold) > 0;
  if (hostKey !== null && !hostCircuitEnabled) disableUpstreamHostCircuitForKey(actualHostKey);
  if (nativeHostState.lease && nativeHostState.lease.key !== hostKey) {
    return formatErrorResponse(502, "upstream_error", "Provider host changed after circuit admission");
  }
  if (options.abortSignal?.aborted) {
    releaseCodexAuthContextProbeLease(admissionState.authCtx);
    return clientCancelledResponse();
  }
  if (!nativeHostState.lease && hostCircuitEnabled) {
    const admission = acquireUpstreamHostAdmission(hostKey!, config.upstreamHostCircuitThreshold);
    if (admission.kind === "blocked") {
      releaseCodexAuthContextProbeLease(admissionState.authCtx);
      return upstreamHostCircuitOpenResponse(admission.retryAfterSeconds);
    }
    nativeHostState.lease = admission.lease;
  }
  const settleObservedHostResponse = (): void => {
    if (hostCircuitEnabled) resetUpstreamHostHealth(actualHostKey, nativeHostState.lease);
    else resetUpstreamHostHealth(actualHostKey);
    nativeHostState.lease = null;
  };
  return { actualHostKey, hostCircuitEnabled, settleObservedHostResponse };
}

function mapPassthroughTransportFailure(params: {
  err: unknown;
  replay?: PassthroughCredentialReplay;
  requestContext: PassthroughRequestContext;
  admissionState: ResponsesAdmissionState;
  nativeHostState: PassthroughAdmissionState;
  route: PreparedResponsesRequest["route"];
  transportState: PassthroughTransportState;
  upstream: AbortController;
  cleanupUpstreamAbort: () => void;
  lastDistributedResponse: Response | undefined;
  actualHostKey: string;
  hostCircuitEnabled: boolean;
  connectMs: number;
  bindRefreshedAdapter: (refreshedAdapter: ResponsesTransport["adapter"], publishAttempt?: boolean) => void;
  handoffToChat: (refreshedAdapter: ResponsesTransport["adapter"], replay?: PassthroughCredentialReplay) => PassthroughAdapterHandoff;
}): Response | PassthroughAdapterHandoff {
  const {
    err, replay, requestContext, admissionState, nativeHostState, route, transportState,
    upstream, cleanupUpstreamAbort, lastDistributedResponse, actualHostKey, hostCircuitEnabled,
    connectMs, bindRefreshedAdapter, handoffToChat,
  } = params;
  const { config, logCtx, options, req } = requestContext;
  cleanupUpstreamAbort();
  upstream.abort();
  const releaseLeases = () => {
    releaseUpstreamHostAdmission(nativeHostState.lease);
    nativeHostState.lease = null;
    releaseCodexAuthContextProbeLease(admissionState.authCtx);
  };
  if (options.abortSignal?.aborted || req.signal.aborted) {
    releaseLeases();
    return clientCancelledResponse();
  }
  if (lastDistributedResponse) recordDistributedResponseFailure(lastDistributedResponse, config, route.providerName, options.abortSignal);
  if (err instanceof SendBudgetExhaustedError) {
    logCtx.terminalSource = "synthetic";
    releaseLeases();
    return unboundPoolSpendRefusalResponse(logCtx)
      ?? markProxyError(formatErrorResponse(429, "request_send_budget_exhausted", err.message));
  }
  const refusal = unwrapUpstreamRetryEvidenceError(err);
  if (refusal instanceof CopilotAutoAdapterHandoff) {
    bindRefreshedAdapter(refusal.adapter, !replay);
    return handoffToChat(refusal.adapter, replay);
  }
  const pacingRefusal = requestPacingOverloadResponse(refusal);
  if (pacingRefusal) logCtx.terminalSource = "synthetic";
  const localDispatchRefusal = pacingRefusal ?? transportState.copilotRefusalResponse(refusal);
  if (localDispatchRefusal) {
    releaseLeases();
    return localDispatchRefusal;
  }
  if (refusal instanceof OAuthAccountPausedError || refusal instanceof OAuthLoginRequiredError || refusal instanceof AnthropicAccountCooldownError) {
    releaseLeases();
    if (refusal instanceof OAuthLoginRequiredError) {
      return markProxyError(formatErrorResponse(401, "authentication_error", publicOAuthAuthenticationErrorMessage(refusal)), publicOAuthErrorPresentation(refusal));
    }
    if (refusal instanceof AnthropicAccountCooldownError) {
      return anthropicPoolCooldownResponse(refusal, { comboAttempt: options.comboAttempt, logCtx });
    }
    return markProxyError(formatErrorResponse(403, "permission_error", publicOAuthAuthenticationErrorMessage(refusal)), publicOAuthErrorPresentation(refusal));
  }
  const localRefusal = spendLedgerStorageErrorResponse(err, logCtx) ?? mapCodexAuthContextErrorToResponse(refusal, {
    now: Date.now(),
    accountSelector: route.codexAccountNamespace,
  });
  if (localRefusal) {
    releaseLeases();
    return localRefusal;
  }
  const outcome = classifyTransportFailureKind(err);
  if (outcome === "connect_neutral") {
    if (hostCircuitEnabled) {
      recordUpstreamHostFailure(actualHostKey, {
        code: transportErrorCode(err),
        threshold: config.upstreamHostCircuitThreshold,
        lease: nativeHostState.lease,
      });
    } else {
      recordUpstreamHostFailure(actualHostKey, { code: transportErrorCode(err) });
    }
    nativeHostState.lease = null;
  } else {
    releaseUpstreamHostAdmission(nativeHostState.lease);
    nativeHostState.lease = null;
  }
  if (usesCodexForwardPoolAuth(admissionState.authCtx, route.provider)) {
    recordCodexUpstreamOutcome(config, admissionState.authCtx.accountId, outcome, {
      ...codexFailureWindowOutcomeMeta(admissionState.authCtx),
      threadId: admissionState.authCtx.affinityKey,
      fixedAccount: admissionState.authCtx.fixedAccount,
      modelId: route.modelId,
      probeLeaseId: codexProbeLeaseId(admissionState.authCtx),
      probeQuotaScope: codexProbeQuotaScope(admissionState.authCtx),
      transientProbe: codexTransientProbeGrant(admissionState.authCtx),
      writerGeneration: admissionState.authCtx.writerGeneration,
    });
  }
  const msg = outcome === "timeout"
    ? `Provider connect timeout after ${connectMs}ms`
    : describeUpstreamConnectFailure(err, connectMs);
  return formatErrorResponse(502, "upstream_error", msg);
}

interface PassthroughExecutorDeps {
  requestContext: PassthroughRequestContext;
  admissionState: ResponsesAdmissionState;
  nativeHostState: PassthroughAdmissionState;
  requestState: PassthroughRequestState;
  transportState: PassthroughTransportState;
  responseEffects: PassthroughResponseEffects;
  sendBudgetState: PassthroughSendBudgetState;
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
  replayGuard: ReturnType<typeof createNativeReplayGuard>;
  recordPhysicalSend: ReturnType<typeof createNativeReplayGuard>["sendHandler"];
  claimPreHeaderResend: () => boolean;
  copilotSendAccounting: (permit?: ResponsesSendBudget["pendingHopPermit"]) => ReturnType<typeof physicalSendAccounting>;
  refuseOversizedOutboundBody: (builtRequest: AdapterRequest, refusalAuthCtx?: CodexAuthContext) => Response | undefined;
  transportFailureResponse: (err: unknown, replay?: PassthroughCredentialReplay) => Response | PassthroughAdapterHandoff;
  refreshUndeclaredToolGuard: (builtRequest: AdapterRequest) => void;
  adoptObservedResponse: <T extends Response>(response: T) => T;
  onContinuationDispatch: ReturnType<typeof createNativeContinuationDispatch>;
  preOutputRefusals: PoolPreOutputRefusals;
  preOutputRefusalHold: () => ReturnType<typeof subscriptionPreOutputRefusalHold>;
  getRequest: () => AdapterRequest;
  setRequest: (next: AdapterRequest) => void;
  getPassthroughEstimate: () => number | undefined;
  setPassthroughEstimate: (next: number | undefined) => void;
}

function sendPassthroughAmbiguousReplacement(
  deps: PassthroughExecutorDeps,
  signal: AbortSignal = deps.upstream.signal,
): Promise<Response> {
  const { config, options } = deps.requestContext;
  const { route, parsed } = deps.requestState;
  const { admissionState, transportState } = deps;
  const request = deps.getRequest();
  if (admissionState.authCtx.kind === "main" && admissionState.authCtx.mainQuotaDispatch) {
    admissionState.authCtx.mainQuotaDispatch = renewMainQuotaDispatchForAttempt(admissionState.authCtx.mainQuotaDispatch);
  }
  const accounting = deps.copilotSendAccounting();
  const report = accounting.report;
  let started = false;
  const run = () => fetchWithHeaderTimeout(
    request.url,
    applyUpstreamRecoveryInit({ method: request.method, headers: request.headers, body: request.body }, "connection-reset"),
    signal,
    deps.sendConnectMs(),
    true,
    providerFetch(route.provider, options.codexWsRuntimeIdentity, {
      httpOnly: true,
      providerName: route.providerName,
      modelId: route.modelId,
      dispatchOverride: transportState.oauthDispatch(request, parsed, "passthrough"),
      onPhysicalDispatch: deps.recordPhysicalSend(() => {
        transportState.noteRoutedAttemptSend(deps.getPassthroughEstimate(), "connection-reset");
        if (accounting.onPhysicalDispatch) accounting.onPhysicalDispatch();
        else if (report.beforeSend?.(deps.reserveRetrySpend()) === false) throw new SendBudgetExhaustedError(errorDestinationLabel(request.url));
        started = true;
      }),
      beforeDispatch: headers => {
        if (signal.aborted) throw signal.reason;
        if (!transportState.selectionIsCurrent(transportState.requestBindings.get(request))) {
          throw new Error("Credential selection changed before pre-output stream recovery");
        }
        if (isCanonicalOpenAiForwardProvider(route.provider)) {
          createCodexAuthDispatchGuard(admissionState.authCtx, options.codexAuthPolicy ?? config, route.modelId, options.admission, options.visionDescribeTerminal === true)?.(headers);
        }
      },
    }),
    route.provider.authMode === "forward",
  );
  return (report.execute ? report.execute(run) : run()).finally(() => {
    try { if (started) report(1); }
    finally { report.close?.(); }
  });
}

async function dispatchInitialPassthroughRequest(
  deps: PassthroughExecutorDeps,
): Promise<{ ok: true; response: Response } | { ok: false; result: Response | PassthroughAdapterHandoff }> {
  const { config, options, req } = deps.requestContext;
  const { route, parsed } = deps.requestState;
  const { admissionState, transportState, responseEffects, sendBudgetState, upstream } = deps;
  const request = deps.getRequest();
  const initialAccounting = codexWsReceiptMode(sendBudgetState.adapterSendBudget, Boolean(options.comboInitialSend))
    ? { report: sendBudgetState.transientSendReporter(undefined, true), onPhysicalDispatch: sendBudgetState.noteInitialDispatch }
    : deps.copilotSendAccounting();
  try {
    const response = await fetchWithTransientRetry(
      recovery => {
        if (recovery === undefined) classifyPoolRecoveryDispatch("initial");
        transportState.noteRoutedAttemptSend(deps.getPassthroughEstimate(), recovery);
        return fetchWithHeaderTimeout(
          request.url,
          applyUpstreamRecoveryInit({ method: request.method, headers: request.headers, body: request.body }, recovery),
          upstream.signal,
          deps.sendConnectMs(),
          deps.upstreamRequestsStream,
          providerFetch(route.provider, options.codexWsRuntimeIdentity, {
            httpOnly: deps.canonicalBufferedJson,
            codexWsCaller: deps.codexWsCaller,
            captureCodexWsRecovery: capturePhysicalSendRecovery,
            onRecoveryPhysicalDispatch: deps.recordPhysicalSend(),
            nativeControl: nativeResponseControlEligible(route.provider, options.nativeControl)
              && options.inboundTransport === "websocket"
              && !options.comboAttempt
              && responseEffects.plaintextV2AgentMessageToolNames.size === 0
              ? options.nativeControl
              : undefined,
            dispatchOverride: transportState.oauthDispatch(request, parsed, "passthrough"),
            providerName: route.providerName,
            modelId: route.modelId,
            onPhysicalDispatch: deps.recordPhysicalSend(initialAccounting.onPhysicalDispatch),
            onContinuationDispatch: deps.onContinuationDispatch,
            accountAutoPause: (name, provider, headers) => captureAccountAutoPauseAttempt(name, provider, { config, codex: admissionState.authCtx }, headers),
            onCodexWsQuota: codexWsQuotaObserver(admissionState.authCtx, route.provider, route.modelId),
            beforeDispatch: isCanonicalOpenAiForwardProvider(route.provider)
              ? createCodexAuthDispatchGuard(admissionState.authCtx, options.codexAuthPolicy ?? config, route.modelId, options.admission, options.visionDescribeTerminal === true)
              : undefined,
            preOutputRefusalHold: deps.preOutputRefusalHold(),
          }),
          route.provider.authMode === "forward",
        ).then(deps.adoptObservedResponse).then(deps.preOutputRefusals.observe);
      },
      {
        abortSignal: upstream.signal,
        label: safeHostLabel(request.url),
        destination: errorDestinationLabel(request.url),
        attempts: sendBudgetState.initialSendAllowance(deps.transientSendAttempts()),
        reserveRetrySpend: deps.reserveRetrySpend,
        flexTierSent: hasOutboundFlexServiceTier(request.body, parsed),
        onSendsConsumed: initialAccounting.report,
        claimAmbiguousResend: deps.claimPreHeaderResend,
        offlineWait: options.comboAttempt ? undefined : createProviderOfflineResendWait(route.providerName, route.provider, request.url, config.offlineResendWaitSec),
      },
    );
    return { ok: true, response };
  } catch (err) {
    deps.preOutputRefusals.recordOnLocalExit(err, options.abortSignal?.aborted === true || req.signal.aborted, config, admissionState.authCtx, route.provider, route.modelId);
    return { ok: false, result: deps.transportFailureResponse(err) };
  } finally {
    request.releaseBodyObservation?.();
  }
}

function executePassthroughCredentialReplay(
  deps: PassthroughExecutorDeps,
  commit: PassthroughCredentialReplay,
  adapter: string,
  notify?: () => void,
  retryFrom?: Response,
): Promise<Response> {
  const { config, options } = deps.requestContext;
  const { route, parsed } = deps.requestState;
  const { admissionState, transportState, responseEffects, sendBudgetState, upstream } = deps;
  const request = deps.getRequest();
  const accounting = deps.copilotSendAccounting();
  return fetchWithTransientRetry(
    recovery => fetchWithHeaderTimeout(
      request.url,
      applyUpstreamRecoveryInit({ method: request.method, headers: request.headers, body: request.body }, recovery),
      upstream.signal,
      deps.sendConnectMs(),
      deps.upstreamRequestsStream,
      providerFetch(route.provider, options.codexWsRuntimeIdentity, {
        httpOnly: deps.canonicalBufferedJson,
        codexWsCaller: deps.codexWsCaller,
        captureCodexWsRecovery: capturePhysicalSendRecovery,
        onRecoveryPhysicalDispatch: deps.recordPhysicalSend(() => commit(request, adapter)),
        nativeControl: nativeResponseControlEligible(route.provider, options.nativeControl)
          && options.inboundTransport === "websocket"
          && !options.comboAttempt
          && responseEffects.plaintextV2AgentMessageToolNames.size === 0
          ? options.nativeControl
          : undefined,
        dispatchOverride: transportState.oauthDispatch(request, parsed, "passthrough", true),
        onPhysicalDispatch: deps.recordPhysicalSend(() => {
          upstream.signal.throwIfAborted();
          accounting.onPhysicalDispatch?.();
          notify?.();
          commit(request, adapter, recovery);
          deps.setPassthroughEstimate(request.usageLog?.inputTokens);
        }),
        providerName: route.providerName,
        modelId: route.modelId,
        onContinuationDispatch: deps.onContinuationDispatch,
        accountAutoPause: (name, provider, headers) => captureAccountAutoPauseAttempt(name, provider, { config, codex: admissionState.authCtx }, headers),
        onCodexWsQuota: codexWsQuotaObserver(admissionState.authCtx, route.provider, route.modelId),
        beforeDispatch: isCanonicalOpenAiForwardProvider(route.provider)
          ? createCodexAuthDispatchGuard(admissionState.authCtx, options.codexAuthPolicy ?? config, route.modelId, options.admission, options.visionDescribeTerminal === true)
          : undefined,
      }),
      route.provider.authMode === "forward",
    ).then(deps.adoptObservedResponse),
    {
      abortSignal: upstream.signal,
      label: safeHostLabel(request.url),
      destination: errorDestinationLabel(request.url),
      attempts: sendBudgetState.remainingTransientSendBudget(deps.transientSendAttempts()),
      flexTierSent: hasOutboundFlexServiceTier(request.body, parsed),
      reserveRetrySpend: deps.reserveRetrySpend,
      retryFrom,
      onSendsConsumed: accounting.report,
      claimAmbiguousResend: deps.claimPreHeaderResend,
    },
  );
}

async function executePassthroughRebuildAndRefetch(
  deps: PassthroughExecutorDeps,
  responseRef: { current: Response },
  recovery: AttemptRecoveryKind,
  preserveFailureResponse?: Response,
  staged?: PassthroughCredentialReplay,
): Promise<Response | { failed: Response | PassthroughAdapterHandoff }> {
  const { config, logCtx, options, req } = deps.requestContext;
  const { route, parsed, translatorBudget, inboundWire } = deps.requestState;
  const { admissionState, transportState, responseEffects, sendBudgetState, upstream } = deps;
  const replay = staged ?? (
    credentialRecoveryStatus(recovery) === undefined
      ? undefined
      : transportState.createCredentialReplayAttempt(responseRef.current.status, recovery)
  );
  const retryAdapter = transportState.resolveSelectionAdapter(
    resolveWireProtocolOverride(route.providerName, route.modelId, route.provider, inboundWire, route.staticPolicy),
    config.cacheRetention,
  );
  if (!("passthrough" in retryAdapter) || !retryAdapter.passthrough) {
    upstream.abort();
    return { failed: formatErrorResponse(502, "upstream_error", "Recovery changed the provider wire unexpectedly") };
  }
  let request = deps.getRequest();
  try {
    if (recovery !== "console-go-upload-retry") {
      request = await retryAdapter.buildRequest(parsed, {
        headers: deps.requestState.selectedForwardHeaders,
        providerName: route.providerName,
        translatorBudget,
        ...(logCtx.otlpSpan?.traceparent ? { otlpTraceparent: logCtx.otlpSpan.traceparent } : {}),
      });
      deps.setRequest(request);
    }
    responseEffects.refreshRequestToolAliases(request);
    if (!replay) { recordAdapterReasoning(logCtx, request); recordAdapterTier(logCtx, request); }
  } catch (err) {
    if (err instanceof CodexInstallationIdUnavailableError) return { failed: deps.transportFailureResponse(err) };
    upstream.abort();
    if (options.abortSignal?.aborted) return { failed: clientCancelledResponse() };
    const msg = err instanceof Error ? err.message : String(err);
    return { failed: formatErrorResponse(400, "invalid_request_error", redactSecretString(msg)) };
  }
  const estimate = typeof request.usageLog?.inputTokens === "number" ? request.usageLog.inputTokens : undefined;
  deps.setPassthroughEstimate(estimate);
  deps.refreshUndeclaredToolGuard(request);
  if (!replay) {
    if (estimate !== undefined) logCtx.usageLogInputTokens = estimate;
    if (!transportState.deferPhysicalAttribution) {
      logCtx.providerAdapter = retryAdapter.name;
      sealRequestAttemptIdentity(logCtx.activeAttempt, logCtx.provider, retryAdapter.name, logCtx.accountLogLabel);
    }
    recordAttemptCredentialSource(logCtx.activeAttempt, route.providerName, route.provider, retryAdapter.name);
  }
  const rebuiltBodyRefusal = deps.refuseOversizedOutboundBody(request);
  if (rebuiltBodyRefusal) return { failed: rebuiltBodyRefusal };
  const allowance = sendBudgetState.recoverySendAllowance(
    deps.transientSendAttempts(),
    sendBudgetState.recoveryClassFor(recovery),
    `${route.providerName}|${route.modelId}|${recovery}`,
    { allowFinalRecoveryReserve: deps.transientSendPolicy() === null && !deps.reserveRetrySpend() },
  );
  if (recovery === "empty-completion") allowance.attempts = Math.min(1, allowance.attempts);
  if (preserveFailureResponse && allowance.attempts < 1) {
    request.releaseBodyObservation?.();
    return { failed: preserveFailureResponse };
  }
  const recoveryAccounting = deps.copilotSendAccounting(allowance.permit);
  try {
    return await fetchWithTransientRetry(
      innerRecovery => {
        if (!recoveryAccounting.onPhysicalDispatch && allowance.permit && !allowance.permit.use()) {
          throw new SendBudgetExhaustedError(errorDestinationLabel(request.url));
        }
        if (!replay) transportState.noteRoutedAttemptSend(estimate, innerRecovery ?? recovery);
        return fetchWithHeaderTimeout(
          request.url,
          applyUpstreamRecoveryInit({ method: request.method, headers: request.headers, body: request.body }, innerRecovery),
          upstream.signal,
          deps.sendConnectMs(),
          deps.upstreamRequestsStream,
          providerFetch(route.provider, options.codexWsRuntimeIdentity, {
            httpOnly: deps.canonicalBufferedJson,
            codexWsCaller: deps.codexWsCaller,
            captureCodexWsRecovery: capturePhysicalSendRecovery,
            onRecoveryPhysicalDispatch: deps.recordPhysicalSend(),
            nativeControl: nativeResponseControlEligible(route.provider, options.nativeControl)
              && options.inboundTransport === "websocket"
              && !options.comboAttempt
              && responseEffects.plaintextV2AgentMessageToolNames.size === 0
              ? options.nativeControl
              : undefined,
            dispatchOverride: transportState.oauthDispatch(request, parsed, "passthrough", Boolean(replay)),
            onPhysicalDispatch: deps.recordPhysicalSend(() => {
              recoveryAccounting.onPhysicalDispatch?.();
              replay?.(request, retryAdapter.name, innerRecovery);
            }),
            providerName: route.providerName,
            modelId: route.modelId,
            onContinuationDispatch: deps.onContinuationDispatch,
            accountAutoPause: (name, provider, headers) => captureAccountAutoPauseAttempt(name, provider, { config, codex: admissionState.authCtx }, headers),
            onCodexWsQuota: codexWsQuotaObserver(admissionState.authCtx, route.provider, route.modelId),
            beforeDispatch: isCanonicalOpenAiForwardProvider(route.provider)
              ? createCodexAuthDispatchGuard(admissionState.authCtx, options.codexAuthPolicy ?? config, route.modelId, options.admission, options.visionDescribeTerminal === true)
              : undefined,
          }),
          route.provider.authMode === "forward",
        ).then(deps.adoptObservedResponse);
      },
      {
        abortSignal: upstream.signal,
        label: safeHostLabel(request.url),
        destination: errorDestinationLabel(request.url),
        attempts: allowance.attempts,
        flexTierSent: hasOutboundFlexServiceTier(request.body, parsed),
        reserveRetrySpend: deps.reserveRetrySpend,
        retryFrom: deps.reserveRetrySpend() ? preserveFailureResponse : undefined,
        onSendsConsumed: recoveryAccounting.report,
        claimAmbiguousResend: recovery === "empty-completion" ? undefined : deps.claimPreHeaderResend,
      },
    );
  } catch (err) {
    if (preserveFailureResponse && err instanceof SendBudgetExhaustedError && !options.abortSignal?.aborted && !req.signal.aborted) {
      return { failed: preserveFailureResponse };
    }
    return { failed: deps.transportFailureResponse(err, replay) };
  } finally {
    allowance.permit?.release();
    request.releaseBodyObservation?.();
  }
}

function configureNativePassthroughControl(
  requestContext: PassthroughRequestContext,
  requestState: PassthroughRequestState,
): {
  codexSafetyBufferingOptions: ReturnType<typeof codexSafetyBufferingFilterOptions> | undefined;
  upstreamRequestsStream: boolean;
  canonicalBufferedJson: boolean;
  imageGenCallAliases: Map<string, { namespace: string; name: string }>;
  rememberPassthroughResponse: ((response: { id?: unknown; output?: unknown; status?: unknown }) => void) | undefined;
} {
  const { config, options, req } = requestContext;
  const { route, toolBridgeMaps, parsed, translatorBudget, responseStateOptions, clientRequestedStream } = requestState;
  const codexSafetyBufferingOptions = isCanonicalOpenAiForwardProvider(route.provider)
    ? codexSafetyBufferingFilterOptions(config)
    : undefined;
  const upstreamRequestsStream = parsed.stream === true || isCanonicalOpenAiForwardProvider(route.provider);
  const canonicalBufferedJson = clientRequestedStream !== true && isCanonicalOpenAiForwardProvider(route.provider);
  const imageGenCallAliases = route.provider.authMode === "forward"
    ? new Map<string, { namespace: string; name: string }>()
    : imageGenToolCallAliases(toolBridgeMaps.toolNsMap, parsed._rawBody, translatorBudget);
  const passthroughRecordEligible = parsed._compactionRequest !== true
    && (!parsed.previousResponseId || parsed._previousResponseInputExpanded === true);
  const rememberPassthroughResponse = passthroughRecordEligible
    ? (response: { id?: unknown; output?: unknown; status?: unknown }) =>
        rememberResponseState(parsed._rawBody, response, undefined, responseStateOptions(true))
    : undefined;
  if (
    options.nativeControl && nativeResponseControlEligible(route.provider, options.nativeControl)
    && options.inboundTransport === "websocket" && !options.comboAttempt
  ) {
    const body = parsed._rawBody as Record<string, unknown>;
    if (options.nativeControl.kind === "steering") {
      options.nativeControl.normalizeContinuation = createSteeringSettingsNormalizer(parsed, route, config, req.headers);
    }
    const Replay = options.nativeControl.kind === "injection" ? NativeInjectionReplay : NativeSteeringReplay;
    options.nativeControl.replayFactory = () => new Replay(body.input, (input, response) => {
      if (passthroughRecordEligible && !isBodyNonPersistable(body)) {
        rememberResponseState({ ...body, input }, response, undefined, responseStateOptions(true));
      }
    });
  }
  if (parsed.previousResponseId && !parsed._previousResponseInputExpanded) {
    console.warn(
      `[responses] previous_response_id ${parsed.previousResponseId} not found in local replay state `
      + `(model ${parsed.modelId}); forwarding without it — earlier turns may be missing from this request`,
    );
  }
  return {
    codexSafetyBufferingOptions,
    upstreamRequestsStream,
    canonicalBufferedJson,
    imageGenCallAliases,
    rememberPassthroughResponse,
  };
}

/** Prepares and recovers one native Responses exchange before client commitment. */
export async function preparePassthroughExchange(
  requestContext: PassthroughRequestContext,
  admissionState: ResponsesAdmissionState,
  nativeHostState: PassthroughAdmissionState,
  requestState: PassthroughRequestState,
  transportState: PassthroughTransportState,
  responseEffects: PassthroughResponseEffects,
  sendBudgetState: PassthroughSendBudgetState,
) {
  const { config, logCtx, options, req } = requestContext;
  const codexWsCaller = codexWsAdmittedCaller(options.replayPrincipal, () => resolveContextPrincipal(req, config, options.admission));
  const { route, parsed, translatorBudget, clientRequestedStream } = requestState;
  const { refreshRequestToolAliases } = responseEffects;
  const { transientSendReporter, claimAmbiguousResend } = sendBudgetState;

  const {
    codexSafetyBufferingOptions,
    upstreamRequestsStream,
    canonicalBufferedJson,
    imageGenCallAliases,
    rememberPassthroughResponse,
  } = configureNativePassthroughControl(requestContext, requestState);

  const clientToolAuthorizationBody = currentTurnWireToolCatalogBody(parsed._rawBody, parsed._replayPrefixLen ?? 0);
  let request: Awaited<ReturnType<typeof transportState.adapter.buildRequest>>;
  try {
    request = await transportState.adapter.buildRequest(parsed, {
      headers: requestState.selectedForwardHeaders,
      providerName: route.providerName,
      translatorBudget,
      ...(logCtx.otlpSpan?.traceparent ? { otlpTraceparent: logCtx.otlpSpan.traceparent } : {}),
    });
  } catch (error) {
    releaseCodexAuthContextProbeLease(admissionState.authCtx);
    const refusal = passthroughBuildErrorResponse(error, route.codexAccountNamespace);
    if (refusal) return refusal;
    throw error;
  }
  refreshRequestToolAliases(request);
  const catalog = createPassthroughCatalogAndInspector(
    requestContext, requestState, transportState, responseEffects, request, clientToolAuthorizationBody, rememberPassthroughResponse,
  );
  recordAdapterReasoning(logCtx, request);
  recordAdapterTier(logCtx, request);

  const hostAdmission = admitPassthroughHostCircuit(requestContext, admissionState, nativeHostState, route, request.url);
  if (hostAdmission instanceof Response) return hostAdmission;
  const { actualHostKey, hostCircuitEnabled, settleObservedHostResponse } = hostAdmission;

  let lastDistributedResponse: Response | undefined;
  const adoptObservedResponse = <T extends Response>(response: T): T => {
    if (!isNonReplayableResponse(response)) lastDistributedResponse = response.status === 401 || response.status === 429 ? response : undefined;
    settleObservedHostResponse();
    adoptCodexWsStage(response, logCtx);
    return response;
  };
  let passthroughEstimate = typeof request.usageLog?.inputTokens === "number" ? request.usageLog.inputTokens : undefined;
  if (passthroughEstimate !== undefined) logCtx.usageLogInputTokens = passthroughEstimate;

  const upstream = new AbortController();
  const cleanupUpstreamAbort = linkAbortSignal(upstream, options.abortSignal ?? req.signal);
  const sendConnectMs = () => route.provider.authMode === "forward"
    ? resolveConnectTimeoutMs(config.connectTimeoutMs, { localUpstream: isLocalUpstream(request.url) })
    : 0;
  const connectMs = resolveConnectTimeoutMs(config.connectTimeoutMs, { localUpstream: isLocalUpstream(route.provider.baseUrl) });
  const transientSendPolicy = () => transientRetryPolicyFor(route.provider);
  const { compactHandoffSendCeiling } = sendBudgetState;
  const reserveRetrySpend = () => sendBudgetState.adapterSendBudget?.spendEnforced === true
    && (compactHandoffSendCeiling !== undefined || isCanonicalOpenAiForwardProvider(route.provider) && transientSendPolicy() !== null);
  const transientSendAttempts = (): number => transientSendCapFor(transientSendPolicy()?.attempts, sendBudgetState.targetSendsUsed);
  const configuredTransientSendBudgetExhausted = (): boolean => transientSendPolicy() !== null && transientSendAttempts() === 0;
  const replayGuard = createNativeReplayGuard({
    providerExecuted: () => isXaiResponsesDestination(route.provider) && collectProviderExecutedCallTypes(clientToolAuthorizationBody).size > 0,
    parsed,
    currentRequest: () => request,
  });
  const recordPhysicalSend = replayGuard.sendHandler;
  const ambiguousResend = () => ambiguousResendAllowanceFor(route.provider, replayGuard.isSelfContained, claimAmbiguousResend);
  const authorizeAmbiguousResend = ambiguousResendAuthorizer(ambiguousResend, () => safeHostLabel(request.url));
  const claimRecoveryResend = (stage: RequestFailureStage): boolean => {
    const allowed = authorizeAmbiguousResend(stage);
    if (allowed) replayGuard.authorize();
    return allowed;
  };
  const claimPreHeaderResend = (): boolean => claimRecoveryResend("pre-header");
  const copilotSendAccounting = (permit?: Parameters<typeof transientSendReporter>[0]) => physicalSendAccounting(
    transientSendReporter(permit),
    route.providerName === "github-copilot" && route.provider.authMode !== "forward"
      ? { permit, destination: () => errorDestinationLabel(request.url) }
      : undefined,
  );
  const refuseOversizedOutboundBody = (
    builtRequest: AdapterRequest,
    refusalAuthCtx: CodexAuthContext = admissionState.authCtx,
  ): Response | undefined => {
    const result = checkOutboundBodySize(builtRequest.body, config.maxUpstreamBodyBytes);
    if (result.admitted) return undefined;
    builtRequest.releaseBodyObservation?.();
    upstream.abort();
    releaseUpstreamHostAdmission(nativeHostState.lease);
    nativeHostState.lease = null;
    releaseCodexAuthContextProbeLease(refusalAuthCtx);
    logCtx.errorCode = "outbound_body_too_large";
    console.warn(
      `[responses] refused an oversized outbound body: bytes=${result.bytes} limit=${result.limit} `
      + `input_images=${result.imageCount} image_bytes=${result.imageBytes} `
      + `model=${JSON.stringify(clientFacingModelText(options.clientModelLabel))}`,
    );
    if (clientRequestedStream) {
      return streamingContextOverflowResponse(clientFacingModelText(options.clientModelLabel), translatorBudget);
    }
    return formatErrorResponse(413, "outbound_body_too_large", describeOutboundBodyRefusal(result));
  };

  const bindRefreshedAdapter = (refreshedAdapter: typeof transportState.adapter, publishAttempt = true) => {
    bindRouteReasoningReplayScope({
      parsed,
      providerName: route.providerName,
      provider: route.provider,
      adapterName: refreshedAdapter.name,
      oauthCredentialSnapshot: transportState.replayOAuthCredentialSnapshot,
    });
    if (!publishAttempt) return;
    if (!transportState.deferPhysicalAttribution) {
      logCtx.providerAdapter = refreshedAdapter.name;
      sealRequestAttemptIdentity(logCtx.activeAttempt, logCtx.provider, refreshedAdapter.name, logCtx.accountLogLabel);
    }
    recordAttemptCredentialSource(logCtx.activeAttempt, route.providerName, route.provider, refreshedAdapter.name);
  };
  const handoffToChat = (refreshedAdapter: typeof transportState.adapter, replay?: PassthroughCredentialReplay): PassthroughAdapterHandoff => {
    transportState.credentialReplayHandoff = replay;
    cleanupUpstreamAbort();
    upstream.abort();
    transportState.adapter = transportState.activeAdapter = transportState.runTurnAdapter = refreshedAdapter;
    transportState.invalidateSameTargetRequest();
    return { kind: "adapter-handoff" as const };
  };
  const transportFailureResponse = (err: unknown, replay?: PassthroughCredentialReplay) => mapPassthroughTransportFailure({
    err, replay, requestContext, admissionState, nativeHostState, route, transportState, upstream,
    cleanupUpstreamAbort, lastDistributedResponse, actualHostKey, hostCircuitEnabled, connectMs, bindRefreshedAdapter, handoffToChat,
  });

  const initialBodyRefusal = refuseOversizedOutboundBody(request);
  if (initialBodyRefusal) return initialBodyRefusal;
  const preOutputRefusals = new PoolPreOutputRefusals();
  const preOutputRefusalHold = () => subscriptionPreOutputRefusalHold(admissionState.authCtx, route.provider, connectMs, options.comboAttempt);
  const onContinuationDispatch = createNativeContinuationDispatch(sendBudgetState, logCtx);

  const executorDeps: PassthroughExecutorDeps = {
    requestContext,
    admissionState,
    nativeHostState,
    requestState,
    transportState,
    responseEffects,
    sendBudgetState,
    codexWsCaller,
    upstream,
    cleanupUpstreamAbort,
    upstreamRequestsStream,
    canonicalBufferedJson,
    connectMs,
    sendConnectMs,
    transientSendPolicy,
    reserveRetrySpend,
    transientSendAttempts,
    replayGuard,
    recordPhysicalSend,
    claimPreHeaderResend,
    copilotSendAccounting,
    refuseOversizedOutboundBody,
    transportFailureResponse,
    refreshUndeclaredToolGuard: catalog.refreshUndeclaredToolGuard,
    adoptObservedResponse,
    onContinuationDispatch,
    preOutputRefusals,
    preOutputRefusalHold,
    getRequest: () => request,
    setRequest: next => { request = next; },
    getPassthroughEstimate: () => passthroughEstimate,
    setPassthroughEstimate: next => { passthroughEstimate = next; },
  };

  const initialAttempt = await dispatchInitialPassthroughRequest(executorDeps);
  if (!initialAttempt.ok) return initialAttempt.result;

  const responseRef = { current: initialAttempt.response };
  const rebuildAndRefetch = (recovery: AttemptRecoveryKind, preserveFailureResponse?: Response, staged?: PassthroughCredentialReplay) =>
    executePassthroughRebuildAndRefetch(executorDeps, responseRef, recovery, preserveFailureResponse, staged);

  const recoveryCtx: PassthroughRecoveryContext = {
    requestContext,
    admissionState,
    requestState,
    transportState,
    responseEffects,
    sendBudgetState,
    codexWsCaller,
    upstream,
    cleanupUpstreamAbort,
    upstreamRequestsStream,
    canonicalBufferedJson,
    connectMs,
    sendConnectMs,
    transientSendPolicy,
    reserveRetrySpend,
    transientSendAttempts,
    configuredTransientSendBudgetExhausted,
    replayGuard,
    recordPhysicalSend,
    ambiguousResend,
    claimRecoveryResend,
    claimPreHeaderResend,
    copilotSendAccounting,
    sendAmbiguousReplacement: signal => sendPassthroughAmbiguousReplacement(executorDeps, signal),
    refuseOversizedOutboundBody,
    transportFailureResponse,
    bindRefreshedAdapter,
    handoffToChat,
    refreshUndeclaredToolGuard: catalog.refreshUndeclaredToolGuard,
    adoptObservedResponse,
    onContinuationDispatch,
    preOutputRefusals,
    preOutputRefusalHold,
    fetchCredentialReplay: (commit, adapter, notify, retryFrom) =>
      executePassthroughCredentialReplay(executorDeps, commit, adapter, notify, retryFrom),
    rebuildAndRefetch,
    getRequest: () => request,
    setRequest: next => { request = next; },
    getPassthroughEstimate: () => passthroughEstimate,
    getLastDistributedResponse: () => lastDistributedResponse,
    responseRef,
    state: {
      oauth401ReplayAttempted: transportState.oauth401ReplayAttempted,
      codex401ReplayKind: null,
      pool401OutcomeSettled: false,
      rateLimitRetries: 0,
    },
  };

  const recoveryTerminal = await runPassthroughRecoveryLoop(recoveryCtx);
  if (recoveryTerminal) return recoveryTerminal;

  const upstreamResponse = await guardPassthroughCompletion(
    responseRef.current, request, config, upstream.signal, logCtx, rebuildAndRefetch,
  );
  const localUpstream = isLocalUpstream(request.url);

  return {
    kind: undefined,
    codexSafetyBufferingOptions,
    imageGenCallAliases,
    routedCustomToolNames: catalog.routedCustomToolNames,
    routedCustomToolRepairNames: catalog.routedCustomToolRepairNames,
    routedToolSearchNames: catalog.routedToolSearchNames,
    rememberPassthroughResponse,
    selfNamedNamespaceScrubAuthorization: catalog.selfNamedNamespaceScrubAuthorization,
    providerExecutedCallTypes: catalog.providerExecutedCallTypes,
    get request(): Awaited<ReturnType<typeof transportState.adapter.buildRequest>> { return request; },
    set request(value: Awaited<ReturnType<typeof transportState.adapter.buildRequest>>) { request = value; },
    functionRepairSchemas: catalog.functionRepairSchemas,
    get outboundRequestBody(): Record<string, unknown> | undefined { return catalog.getOutboundRequestScope(); },
    set outboundRequestBody(value: Record<string, unknown> | undefined) { catalog.setOutboundRequestScope(value); },
    declaredWireToolNames: catalog.declaredWireToolNames,
    declaredBareWireToolNames: catalog.declaredBareWireToolNames,
    recoverableBareCustomWireToolNames: catalog.recoverableBareCustomWireToolNames,
    declaredNamelessClientCallTypes: catalog.declaredNamelessClientCallTypes,
    authorizedBareNamespaceToolAliases: catalog.authorizedBareNamespaceToolAliases,
    normalizeFunctionCompletionJson: catalog.normalizeFunctionCompletionJson,
    get undeclaredToolGuardActive(): boolean { return catalog.getUndeclaredToolGuardActive(); },
    set undeclaredToolGuardActive(value: boolean) { catalog.setUndeclaredToolGuardActive(value); },
    noteInspectedPayload: catalog.noteInspectedPayload,
    rememberPassthroughResponseChecked: catalog.rememberPassthroughResponseChecked,
    upstream,
    connectMs: resolveConnectTimeoutMs(config.connectTimeoutMs, { localUpstream }),
    localUpstream,
    upstreamResponse,
    pool401OutcomeSettled: recoveryCtx.state.pool401OutcomeSettled,
    terminalOutcomeRecorded: preOutputRefusals.outcomeRecorded,
  };
}

export type PassthroughExchange = Exclude<Awaited<ReturnType<typeof preparePassthroughExchange>>, Response | PassthroughAdapterHandoff>;
