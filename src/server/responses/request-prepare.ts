import { selectResponseReplayOwner } from "./replay-owner";
import { reservePreDispatchApiKeyHold } from "../api-key-budget-estimate";
import { isPlaintextV2AgentMessagesEnabled } from "../../config/multi-agent-surface";
import { projectLocalModelRefusalLog } from "../request-log-failure-detail";
import { attributePhysicalAttempt } from "../request-log-failure-attribution";
import { failLinkTurnExpansion, markLinkTurnMissing, observeLinkTurnExpansion } from "../link-turn";
import { inputAdmissionRefusalMessage } from "./input-admission";
import { clientFacingModelLabel, clientFacingModelText } from "../../lib/error-destination";
import { markProxyError } from "../../lib/client-error-body";
import { RetiredProviderError } from "../../providers/retired-google-antigravity";
import { completeClaudeBridgePoolIdentity } from "../claude-bridge-pool-session";
import type { ResponsesRequestContext, ResponsesAdmissionState, ResponsesDispatchers } from "./core-options";
import { addProtocolEntryReason } from "../../protocols/trace";
import { admitsHostedAdvisor, scopedAnthropicServerTools } from "../messages-native-scope";
import { advisorServerToolDestination } from "../../adapters/anthropic/advisor-tool";
import { capturePolicyRequestRoute, assertPolicyNormalizedRoute, recordPolicyPreparedDestination, policyCandidateRefusalResponse, markPolicyCandidateRefusal, MandatoryToolChoiceUnavailableError, mandatoryToolChoiceUnavailableResponse } from "./policy-request-scope";
import {
  agentTaskRecoveryConfig,
  restoreCachedEncryptedAgentTasks,
  recoverEncryptedAgentTaskWithResult,
} from "./agent-task-recovery";
import { admitParsedJsonRequestBody, readJsonRequestBody, resolveInboundBodyLimitBytes, takeParsedRequestBody } from "../request-decompress";
import {
  clientCancelledResponse,
  decodeRequestErrorResponse,
  comboUnavailable,
  unreadableEncryptedAgentTaskResponse,
} from "./core-errors";
import { parseSyntheticRowId } from "../fast-row";
import { resolveComboId, comboIdFromRawBody, comboExclusion, NoAvailableComboTargetsError, pickComboTarget } from "../../combos";
import { INTERCEPT_TARGET_UNAVAILABLE_CODE, interceptTargetUnavailableResponse, resolveChosenTarget, resolveShadowCallTarget } from "./shadow-target-availability";
import {
  MEMORY_MODEL_TARGET_UNAVAILABLE_CODE,
  configuredMemoryModel,
  detectMemoryModelPhase,
  memoryModelRouteReason,
  memoryModelTargetUnavailableResponse,
} from "./memory-models";
import { recallComboForLane } from "./combo-session-recall";
import {
  sessionLaneIdFromRequest,
  conversationIdFromResponsesRequest,
  assignNativeLogConversationId,
  fillHermesLogConversationFallback,
  nativeLogConversationIdFromHeaders,
  sessionIdHeaderFromRequest,
  reasoningReplayConversationIdFromResponsesRequest,
} from "../request-log-conversation";
import { contextPrincipalIdOf, resolveContextPrincipal } from "../auth-cors";
import { responseTurnMembership } from "./turn-membership";
import { resolveSkillsSnapshotScopeKey, snapshotSkillsCatalogInBody } from "./skills-snapshot";
import {
  isShadowSourceModel,
  shadowCallPreservesSelectedModel,
  shadowSourceModelPrefix,
  shouldInterceptShadowCall,
} from "../../lib/shadow-call";
import { sanitizeLogMetadataString } from "../../lib/redact";
import {
  hasUnreadableEncryptedAgentTask,
  sanitizeEncryptedContentInPlace,
  stripAgentMessageCiphertextInPlace,
} from "./encrypted-payload";
import {
  codexPoolAffinityKey,
  codexRequestAffinityKey,
  previewCodexPoolLineage,
  applyCodexAuthContextToProvider,
  releaseCodexAuthContextProbeLease,
  hasCallerCodexBearer,
  requestOwnedMainPinState,
  requestOwnedMainCredentialIsLive,
} from "../../codex/auth-context";
import {
  copyPreviousResponseReplayProvenance,
  expandPreviousResponseInput,
  previousResponseRestoredPrefixLength,
  previousResponseReplayFailure,
  markBodyNonPersistable,
  previousResponseProviderState,
} from "../../responses/state";
import { formatErrorResponse } from "../../bridge";
import { chatCanPreserveMandatoryToolChoice } from "./combo-required-tool-contract";
import { mapCodexAuthContextErrorToResponse } from "./codex-auth-error";
import type { EpxParsedRequest } from "../../types";
import { buildToolBridgeMaps } from "./collaboration";
import { parseRequest } from "../../responses/parser";
import { responsesHasFileImage, responsesHasInstructionImage } from "../../adapters/claude-cli/instruction-images";
import { anthropicSessionKeyFromParts } from "../../oauth/anthropic-routing";
import { configuredAnthropicInstance } from "../../providers/anthropic-instance";
import { isTranslatorBudgetExceededError } from "../../lib/translator-budget";
import { cloneMutableJsonGraph } from "../../lib/mutable-json-copy";
import {
  applyOutboundPayloadHygiene,
  OUTBOUND_SECRET_BLOCKED_MESSAGE,
  sanitizeExpandedPreviousResponsePrefix,
} from "../outbound-payload-hygiene";
import { hasPluginGuardrails, hasRouteAdvisors } from "../../plugins/lifecycle-hooks";
import { adviseModelSelectorWithPlugins, checkPluginPreRequestGuardrail } from "../plugin-request-hooks";
import { bindTurnTerminationScope, rememberDeliveredFinalAnswer } from "../../responses/turn-termination";
import { beginRequestAttempt, cacheDiagnosticsObserving, finishRequestAttempt, markLocalRequestLogRefusal, noteAttemptSend, noteCodexSelectionAffinity, observeCacheDiagnosticContextTokens, observeCacheDiagnosticInbound, rebindCacheDiagnosticBody, requestLogSpeedLabel, readConfiguredCodexServiceTier, usageFromResponsesPayload } from "../request-log";
import type { PersistedUsageAttempt } from "../../usage/log";
import type { RouteResult } from "../../router";
import {
  captureRouteStaticPolicy,
  previewRouteModel,
  routeConcreteModel,
  routeCompactionModel,
  routeModel,
  NoEligiblePolicyCandidateError,
  AnthropicSecondaryInstanceUnavailableError,
} from "../../router";
import { evidenceFromBody } from "../../routing/request-evidence";
import { resolvePolicyProfileId } from "../../routing/profile";
import { OPENAI_CODEX_PROVIDER_ID, isCanonicalOpenAiForwardProvider } from "../../providers/openai-tiers";
import { resolveNativeReasoningRetention } from "../../config/schema/native-reasoning-retention";
import { isThreadSpawnRequest, resolveCappedEffort, supportedLadderFor } from "../effort-policy";
import {
  resolveSubagentFallbackChain,
  maybePrimeSubagentQuota,
  applySubagentModelFallback,
} from "../../codex/subagent-model-fallback";
import { codexAccountSelectionForTurn } from "../lifecycle";
import { isNativeMainTrafficBlocked } from "../../codex/native-profile-startup";
import type {
  SubagentPoolAccountPreview,
  SubagentModelEligibleAccountIds,
} from "../../codex/subagent-model-fallback";
import {
  codexRouteCredentialDomainHeaders,
  codexRouteCredentialOwnership,
  mainHardLockFallbackCallerCheck,
  resolveResponsesCodexAuth,
  withClaudeNativeSession,
} from "./core-auth";
import {
  resolveSubagentFallbackModelEligibility,
  canPassThroughEncryptedV2AgentTask,
  applyFinalRouteRequestNormalization,
  previewXaiOauthWireModel,
} from "./core-normalize";
import {
  cachedDeniedCodexAccountIdsForModel,
  resolveCodexModelEntitlements,
} from "../../codex/model-entitlements";
import { MAIN_CODEX_ACCOUNT_ID } from "../../codex/main-account";
import {
  previewCodexAccountForRequest,
  codexQuotaScopeForModel,
  formatCodexProviderForLog,
} from "../../codex/routing";
import { isInjectionDebugEnabled } from "../../lib/debug-settings";
import { injectionDebugLog } from "../../lib/injection-debug-log";
import { slugsEquivalent } from "../../providers/slug-codec";
import type { AgentTaskRecoveryFailureReason } from "./agent-task-recovery";
import { resolveWireProtocolOverride } from "../adapter-resolve";
import { hasUnmappedRoutedCustomToolOutput } from "../../responses/custom-tool-compat";
import { PROVIDER_OWNED_CONTINUATION_WIRES, resolvedAdapterWire } from "../../responses/continuation-ownership";
import {
  isCodexReserveHelperUnsupported,
  isCodexReserveOptInMissing,
  CODEX_RESERVE_HELPER_UNSUPPORTED_MESSAGE,
  CODEX_RESERVE_OPT_IN_REQUIRED_MESSAGE,
} from "../../codex/loopback-target";
import { checkComboTargetInputAdmission, checkInputAdmission, estimateInputTokenBreakdown } from "./input-admission";
import {
  admissionMayUseMeteredComboTargets,
  admissionModelDeniedResponse, projectAdmissionModelDeniedLog,
  AdmissionModelDeniedError,
  assertRouteAllowedByScope,
  resolveAdmissionModelScope,
  routeAllowedByScope,
} from "../admission-model-scope";
import { nativeContextLimits } from "../../codex/catalog";
import type { ClientToolCatalogRestriction } from "../../lib/empty-tool-catalog";
import {
  currentTurnWireToolCatalogBody,
  hasExplicitEmptyToolCatalog,
  collectDeclaredWireToolNames,
  collectTranslatedHostedToolNames,
  collectDeclaredBareCustomWireToolNames,
} from "../responses-undeclared-tool-guard";
import { streamingContextOverflowResponse } from "./context-overflow";
import {
  preAuthUpstreamHostCircuitKey,
  upstreamHostCircuitOpenResponse,
  applyCodexAccountGatedWireNormalization,
  codexLogAccountId,
} from "./core-codex-account";
import { acquireUpstreamHostAdmission } from "../../codex/upstream-host-health";
import { applyCompactionRoutingOverride, compactionRoutingKeepsProviderIdentity } from "./compaction-routing";
import { applyMainHardLockFallbackOverride } from "./main-hard-lock-routing";
import { FallbackRefusedError, guardFallbackHop } from "../../routing/fallback-policy";
import { codexAuthContextLogLabel } from "../../codex/account-label";
import {
  conversationStateBindingFromAuth,
  applyAccountChangeConversationStateScrub,
  accountChangeFileReferenceRefusal,
  conversationCarriesUploadedFiles,
} from "./account-change-state";

import { redactHostedImageDisplayPaths } from "../responses-hosted-image-display";
import { eagerCodexToolCatalogSurface, warnEagerCodexToolCatalog } from "./codex-tool-catalog";
import { codexTurnStartsNewHistory } from "../../adapters/anthropic/per-message-effort";

type PrepareRequestContext = Pick<ResponsesRequestContext, "options" | "config" | "req" | "logCtx">;
type CaptureRoutePolicyFn = (candidate: RouteResult, captureRequestPolicy?: boolean) => RouteResult;

const REPARSED_KEPT_KEYS: readonly (keyof EpxParsedRequest)[] = [
  "_plaintextV2Decision",
  "_plaintextV2EverPrepared",
  "_previousResponseInputExpanded",
  "_providerContinuation",
  "_providerContinuationCandidate",
  "_providerContinuationOwner",
  "_cursorConversationId",
  "_clientThreadId",
  "_codexOwnThreadId",
  "_promptCacheKeyIsSharedCohort",
  "_cursorClientThreadId",
  "_reasoningReplayScope",
  "_nativeReasoningRetention",
  "_cursorIsolateConversation",
  "_codexNewHistory",
  "_proxyOwnedSystemPrompt",
];

function selectorTargetsSecondaryAnthropic(config: ResponsesRequestContext["config"], selector: string): boolean {
  const slash = selector.indexOf("/");
  if (slash <= 0) return false;
  const qualifier = selector.slice(0, slash);
  if (Object.hasOwn(config.providers, qualifier)) return qualifier === "anthropic2";
  return qualifier === "anthropic2"
    || config.providers.anthropic2?.alias?.trim().toLowerCase() === qualifier.toLowerCase();
}

function mapRouteResolutionError(
  err: unknown,
  logCtx: ResponsesRequestContext["logCtx"],
  allowSecondaryAndRetired = false,
): Response {
  if (allowSecondaryAndRetired && err instanceof AnthropicSecondaryInstanceUnavailableError) {
    return markProxyError(formatErrorResponse(401, "authentication_error", err.message));
  }
  const policyRefusal = policyCandidateRefusalResponse(err);
  if (policyRefusal) return policyRefusal;
  if (err instanceof AdmissionModelDeniedError) return admissionModelDeniedResponse(projectAdmissionModelDeniedLog(err, logCtx));
  if (err instanceof NoAvailableComboTargetsError) {
    return comboUnavailable(err.comboId, undefined, err.exclusion);
  }
  if (err instanceof NoEligiblePolicyCandidateError) {
    logCtx.routeDecision = err.trace;
  }
  const refusal = formatErrorResponse(404, "invalid_request_error", err instanceof Error ? err.message : String(err));
  return allowSecondaryAndRetired && err instanceof RetiredProviderError ? markProxyError(refusal) : refusal;
}

function buildCodexPreviewSelectionContext(
  requestContext: PrepareRequestContext,
  route: RouteResult,
  credentialDomainWasRewritten: boolean,
  parsedRawBody: unknown,
  selectionAdmission: ReturnType<NonNullable<ReturnType<typeof codexAccountSelectionForTurn>>> | undefined,
) {
  const { req, config, options } = requestContext;
  const authHeaders = codexRouteCredentialDomainHeaders(req, route, options, credentialDomainWasRewritten, config);
  const requestScopedMainCredential = codexRouteCredentialOwnership(authHeaders, config, route, options).requestScopedMainCredential
    && hasCallerCodexBearer(authHeaders);
  const nativeMainRecoveryBlocked = isNativeMainTrafficBlocked();
  const nativeMainReadsForbidden = requestScopedMainCredential
    || nativeMainRecoveryBlocked
    || selectionAdmission?.mainProfileDraining === true;
  const requestOwnedMainPin = requestOwnedMainPinState(
    authHeaders,
    config,
    options.codexAuthPolicy ?? config,
    requestScopedMainCredential,
    route.codexAccountId,
    codexQuotaScopeForModel(route.modelId),
  ).preserve;
  const requestOwnedMainCredentialLive = requestOwnedMainCredentialIsLive({
    preserveRequestOwnedMainPin: requestOwnedMainPin,
    requestScopedMainCredential,
    nativeMainTrafficBlocked: nativeMainRecoveryBlocked,
    mainProfileDraining: selectionAdmission?.mainProfileDraining === true,
    callerOwnsCooledPoolSubscription: false,
  });
  const selectionOptions = {
    nativeMainSelectionOnly: !nativeMainRecoveryBlocked && selectionAdmission?.mainProfileDraining === true,
    requestOwnedMainCredential: requestScopedMainCredential,
    isMainAccountTokenLive: requestScopedMainCredential ? () => requestOwnedMainCredentialLive : undefined,
    retainAccountForUploadedFiles: conversationCarriesUploadedFiles(parsedRawBody),
  };
  return { authHeaders, requestScopedMainCredential, nativeMainReadsForbidden, selectionOptions };
}

async function readAndHygienizeInboundBody(
  requestContext: PrepareRequestContext,
  concreteSelection: boolean,
): Promise<{ body: unknown; inboundHygieneDone: boolean; inboundSelector: ReturnType<typeof clientFacingModelLabel> } | Response> {
  const { options, config, req, logCtx } = requestContext;
  const inboundWire = options.inboundWire ?? "responses";
  const translatorBudget = options.translatorBudget;
  let body: unknown;
  try {
    const limit = resolveInboundBodyLimitBytes(config.maxInboundBodyBytes);
    const attached = takeParsedRequestBody(req);
    body = attached
      ? admitParsedJsonRequestBody(attached.body, limit, translatorBudget, req, attached.knownSerializedBytes)
      : await readJsonRequestBody(req, translatorBudget, limit);
  } catch (err) {
    if (options.abortSignal?.aborted || req.signal.aborted) return clientCancelledResponse();
    return decodeRequestErrorResponse(err, "responses");
  }
  if (body !== null && typeof body === "object") {
    const bodyRec = !Array.isArray(body) ? (body as Record<string, unknown>) : undefined;
    const inputProtected = bodyRec !== undefined && Array.isArray(bodyRec.input)
      && (Object.isFrozen(bodyRec.input) || !Object.isExtensible(bodyRec.input));
    if (Object.isFrozen(body) || !Object.isExtensible(body) || inputProtected) {
      const cloned = cloneMutableJsonGraph(body, 1_000_000, 2048);
      if (cloned.limitExceeded) {
        return formatErrorResponse(413, "request_too_large", "Request body exceeds safe nesting or node bounds");
      }
      body = cloned.value;
    }
  }
  options.responsesInstructionImage ||= responsesHasInstructionImage(body);
  options.responsesFileImage ||= responsesHasFileImage(body);
  const originalSelector = options.mainHardLockFallbackOverride?.sourceModel ?? options.compactionRoutingOverride?.sourceModel
    ?? (options.comboAttempt || options.policyFallbackCandidate || options.internalDecisionCall || options.memoryModelPhase
      || options.visionDescribeTerminal || options.shadowCallIntercepted ? undefined
      : body && typeof body === "object" ? (body as { model?: unknown }).model : undefined);
  options.clientModelLabel ??= clientFacingModelLabel(originalSelector);
  const inboundSelector = options.clientModelLabel;
  body = redactHostedImageDisplayPaths(body);
  let inboundHygieneDone = options.outboundPayloadHygieneApplied === true || concreteSelection;
  if (!inboundHygieneDone) {
    const hygiene = applyOutboundPayloadHygiene(body, config, logCtx, { skipCacheBreakpoints: true, requestHeaders: req.headers });
    if (hygiene.blocked) return formatErrorResponse(400, "invalid_request_error", OUTBOUND_SECRET_BLOCKED_MESSAGE);
    body = hygiene.body;
    logCtx.piiMaskCtx?.maskPayloadStringsInPlace(body);
    inboundHygieneDone = true;
    if (hasPluginGuardrails()) {
      const modelStr = body && typeof body === "object" && typeof (body as { model?: unknown }).model === "string"
        ? (body as { model: string }).model
        : "";
      const guard = await checkPluginPreRequestGuardrail({
        protocol: inboundWire,
        model: modelStr,
        body,
        apiKeyId: logCtx.apiKeyId,
      });
      if (guard.blocked) {
        markLocalRequestLogRefusal(logCtx, "plugin_guardrail_blocked");
        logCtx.errorCode = "plugin_guardrail_blocked";
        logCtx.apiKeyBudgetLease?.releaseUnused();
        return formatErrorResponse(guard.status, "invalid_request_error", guard.reason);
      }
    }
    if (hasRouteAdvisors() && body && typeof body === "object" && !Array.isArray(body) && typeof (body as { model?: unknown }).model === "string") {
      const advised = await adviseModelSelectorWithPlugins({
        protocol: inboundWire,
        requestedModel: (body as { model: string }).model,
        config,
        apiKeyId: logCtx.apiKeyId,
      });
      if (advised !== (body as { model: string }).model) {
        (body as { model: string }).model = advised;
      }
    }
  }
  observeCacheDiagnosticInbound(
    logCtx,
    body,
    req.headers,
    options.promptCacheKeyIsSharedCohort === true
      ? "system-derived"
      : options.promptCacheKeyIsSharedCohort === false ? "metadata-derived" : "caller",
    contextPrincipalIdOf(options.admission),
  );
  return { body, inboundHygieneDone, inboundSelector };
}

async function applyPreComboRoutingRewrites(
  requestContext: PrepareRequestContext,
  requestDispatchers: ResponsesDispatchers,
  body: unknown,
  inboundHygieneDone: boolean,
  inboundWire: NonNullable<ResponsesRequestContext["options"]["inboundWire"]>,
  concreteSelection: boolean,
): Promise<
  | {
      memoryModelPhase: ReturnType<typeof detectMemoryModelPhase> | undefined;
      memoryModelTarget: ReturnType<typeof configuredMemoryModel> | undefined;
      memoryModelApplies: boolean;
      shadowCallMatches: boolean;
      threadSpawn: boolean;
      preserveShadowModel: boolean;
    }
  | Response
> {
  const { options, config, req, logCtx } = requestContext;
  if (!concreteSelection && !options.compactionRoutingOverride && inboundWire === "responses") {
    options.compactionRoutingOverride = applyCompactionRoutingOverride(body, req.headers, config, {
      endpoint: "responses",
      transport: options.inboundTransport,
    });
  }
  const memoryModelPhase = options.internalDecisionCall ? undefined : options.memoryModelPhase
    ?? ((config.memoryModels?.extract || config.memoryModels?.consolidation)
      && !concreteSelection && !options.compactionRoutingOverride && inboundWire === "responses"
      ? detectMemoryModelPhase(body, req.headers, { transport: options.inboundTransport }) ?? undefined
      : undefined);
  const memoryModelTarget = memoryModelPhase ? configuredMemoryModel(config, memoryModelPhase) : undefined;
  const memoryModelApplies = memoryModelTarget !== undefined && !concreteSelection;
  options.onRequestBodyParsed?.(body);

  const comboRows = !concreteSelection && body && typeof body === "object" && !Array.isArray(body)
    && typeof (body as { model?: unknown }).model === "string"
    ? parseSyntheticRowId((body as { model: string }).model, config)
    : { fastRow: null, effortRow: null };
  const comboEffortRow = comboRows.effortRow;
  if (comboRows.fastRow) {
    const raw = body as Record<string, unknown>;
    raw.model = comboRows.fastRow.baseId;
    raw.service_tier = "priority";
  }
  if (comboEffortRow) {
    const raw = body as Record<string, unknown>;
    raw.model = comboEffortRow.baseId;
    const rawReasoning = raw.reasoning;
    raw.reasoning = {
      ...(rawReasoning && typeof rawReasoning === "object" && !Array.isArray(rawReasoning)
        ? rawReasoning as Record<string, unknown>
        : {}),
      effort: comboEffortRow.effort,
    };
  }
  const isCompactionTrigger = body !== null && typeof body === "object" && !Array.isArray(body)
    && Array.isArray((body as { input?: unknown }).input)
    && ((body as { input: unknown[] }).input).some((item: unknown) =>
      typeof item === "object" && item !== null && (item as { type?: string }).type === "compaction_trigger");
  if (!concreteSelection && !options.compactionRoutingOverride && body && typeof body === "object" && !Array.isArray(body)) {
    const rawModel = (body as { model?: unknown }).model;
    if (typeof rawModel === "string" && !rawModel.includes("/") && isCompactionTrigger
      && !comboRows.fastRow && !comboEffortRow && !resolveComboId(config, rawModel)) {
      const recalledComboId = recallComboForLane(config, sessionLaneIdFromRequest(req.headers), rawModel);
      if (recalledComboId) (body as Record<string, unknown>).model = `combo/${recalledComboId}`;
    }
  }

  let memoryModelComboRouted = false;
  if (memoryModelApplies && memoryModelTarget && body && typeof body === "object" && !Array.isArray(body)) {
    const memoryComboId = resolveComboId(config, memoryModelTarget.model);
    if (memoryComboId && Object.hasOwn(config.combos ?? {}, memoryComboId)) {
      memoryModelComboRouted = true;
      (body as Record<string, unknown>).model = memoryModelTarget.model;
    }
  }

  let shadowCallIntercepted = false;
  let shadowCallMatches = false;
  const threadSpawn = isThreadSpawnRequest(req.headers);
  const preserveShadowModel = shadowCallPreservesSelectedModel(body, req.headers, options.inboundTransport);
  if (
    !concreteSelection && !options.compactionRoutingOverride && !options.internalDecisionCall
    && !preserveShadowModel && !memoryModelApplies && body && typeof body === "object" && !Array.isArray(body)
  ) {
    const shadowIntercept = config.shadowCallIntercept;
    const rawShadowModel = (body as { model?: unknown }).model;
    if (
      shadowIntercept?.enabled && shadowIntercept.model && typeof rawShadowModel === "string"
      && isShadowSourceModel(rawShadowModel, shadowIntercept.sourceModels)
    ) {
      shadowCallMatches = true;
      const shadowComboId = resolveComboId(config, shadowIntercept.model);
      if (shadowComboId && Object.hasOwn(config.combos ?? {}, shadowComboId)) {
        shadowCallIntercepted = true;
        (body as Record<string, unknown>).model = shadowIntercept.model;
        logCtx.shadowCallRewrittenFrom = sanitizeLogMetadataString(
          shadowSourceModelPrefix(rawShadowModel, shadowIntercept.sourceModels),
        );
      }
    }
  }

  if (
    !concreteSelection && !options.compactionRoutingOverride && !isCompactionTrigger && !options.internalDecisionCall
    && !shadowCallIntercepted && !shadowCallMatches && !memoryModelApplies && !threadSpawn && inboundWire === "responses"
  ) {
    try {
      options.mainHardLockFallbackOverride = await applyMainHardLockFallbackOverride(
        body, config, undefined, mainHardLockFallbackCallerCheck(req, config, options), options.admission,
      );
    } catch (error) {
      if (options.abortSignal?.aborted || req.signal.aborted) return clientCancelledResponse();
      if (error instanceof FallbackRefusedError) return error.response;
      const mapped = mapCodexAuthContextErrorToResponse(error, { now: Date.now() });
      if (mapped) return mapped;
      throw error;
    }
  }

  const comboId = !concreteSelection ? comboIdFromRawBody(body, config) : null;
  if (options.internalDecisionCall && comboId && config.combos?.[comboId]?.strategy === "jev") {
    return markProxyError(formatErrorResponse(400, "invalid_request_error", "A JEV decision model cannot be a JEV combo"));
  }
  if (comboId && Object.hasOwn(config.combos ?? {}, comboId)) {
    options.onRequestBodyRead?.();
    return requestDispatchers.handleComboResponses(req, body, comboId, config, logCtx, {
      ...options,
      outboundPayloadHygieneApplied: inboundHygieneDone,
      shadowCallIntercepted,
      memoryModelPhase: memoryModelComboRouted ? memoryModelPhase : undefined,
      onRequestBodyRead: undefined,
    });
  }
  return { memoryModelPhase, memoryModelTarget, memoryModelApplies, shadowCallMatches, threadSpawn, preserveShadowModel };
}

function expandInboundPreviousResponse(
  requestContext: PrepareRequestContext,
  initialBody: unknown,
  inboundHygieneDone: boolean,
  inboundWire: NonNullable<ResponsesRequestContext["options"]["inboundWire"]>,
  concreteSelection: boolean,
  memoryModelApplies: boolean,
  shadowCallMatches: boolean,
) {
  const { options, config, req, logCtx } = requestContext;
  let body = initialBody;
  const unreadableEncryptedAgentTask = hasUnreadableEncryptedAgentTask((body as { input?: unknown } | undefined)?.input);
  const inboundClientThreadId = req.headers.get("x-codex-parent-thread-id")?.trim() || undefined;
  const inboundOwnThreadId = req.headers.get("thread-id")?.trim() || undefined;
  const replayPrincipal = options.replayPrincipal
    ? options.replayPrincipal.clientPrincipalId
    : resolveContextPrincipal(req, config, options.admission);
  const strictReplay = options.plaintextV2Decision ?? isPlaintextV2AgentMessagesEnabled(config);
  const { replayOwnerKey, replayConnectionScope } = selectResponseReplayOwner(strictReplay, replayPrincipal, inboundOwnThreadId, options);
  const replayThreadId = strictReplay ? inboundOwnThreadId : inboundClientThreadId;
  const cursorClientThreadId = codexPoolAffinityKey(req.headers);
  const originalBody = body;

  if (options.comboReplaySnapshot) {
    copyPreviousResponseReplayProvenance(options.comboReplaySnapshot.sourceBody, body);
  } else {
    body = expandPreviousResponseInput(body, replayThreadId, replayOwnerKey);
    const replayFailure = previousResponseReplayFailure(body);
    if (replayFailure?.reason === "scope_mismatch") {
      console.warn("[easyproxy] refusing continuation because the client task scope does not match replay state");
    }
    if (replayFailure) {
      failLinkTurnExpansion(options.linkTurn, req, logCtx, body, replayFailure.reason);
      const { code } = replayFailure;
      if (strictReplay) {
        logCtx.errorCode = code;
        if (logCtx.attempts?.some(attempt => attempt.sendCount > 0)) logCtx.terminalSource = "synthetic";
        else markLocalRequestLogRefusal(logCtx, code);
        const { model, reasoning } = body as { model?: unknown; reasoning?: unknown };
        try {
          const parsed = parseRequest({ model, reasoning });
          logCtx.requestedModel ??= options.mainHardLockFallbackOverride?.sourceModel
            ?? options.compactionRoutingOverride?.sourceModel ?? parsed.modelId;
          logCtx.requestedEffort ??= parsed.options.reasoning;
          if (
            !concreteSelection && !memoryModelApplies && !shadowCallMatches
            && !resolveComboId(config, parsed.modelId) && !resolvePolicyProfileId(config, parsed.modelId)
          ) {
            const preview = previewRouteModel(config, parsed.modelId);
            if (isCanonicalOpenAiForwardProvider(preview.provider)) {
              logCtx.provider = preview.providerName;
              logCtx.model = preview.modelId;
              logCtx.routeDecision = preview.routeDecision;
            }
          }
        } catch { /* Unavailable attribution does not change the replay refusal. */ }
      }
      return markProxyError(formatErrorResponse(
        400,
        code,
        "Continuation state is unavailable or corrupt; resend the full conversation without previous_response_id.",
      ));
    }
    const expandedHygiene = sanitizeExpandedPreviousResponsePrefix(
      body,
      originalBody,
      previousResponseRestoredPrefixLength(body),
      config,
      logCtx,
      inboundHygieneDone,
    );
    if (expandedHygiene.blocked) {
      return formatErrorResponse(400, "invalid_request_error", OUTBOUND_SECRET_BLOCKED_MESSAGE);
    }
    body = expandedHygiene.body;
  }

  const previousResponseInputExpanded = options.comboReplaySnapshot?.previousResponseInputExpanded
    ?? (body !== originalBody && typeof (body as { previous_response_id?: unknown }).previous_response_id === "string");
  if (!options.comboReplaySnapshot) {
    observeLinkTurnExpansion(
      options.linkTurn,
      req,
      logCtx,
      body,
      previousResponseInputExpanded
        ? "chained"
        : body && typeof body === "object" && typeof (body as { previous_response_id?: unknown }).previous_response_id === "string"
          ? "unexpanded"
          : "none",
    );
  }
  options.responsesInstructionImage ||= responsesHasInstructionImage(body);
  options.responsesFileImage ||= responsesHasFileImage(body);
  if (inboundWire === "responses" && !concreteSelection) {
    warnEagerCodexToolCatalog(body, req.headers, {
      surface: eagerCodexToolCatalogSurface(body, options.compactionRecoveryKind),
      replayPrefixLength: previousResponseRestoredPrefixLength(body),
      logicalRequest: logCtx,
    });
  }
  const rewritten = sanitizeEncryptedContentInPlace(
    (body as { input?: unknown } | undefined)?.input,
    { preserveUnknownOpaqueSlots: true },
  );
  if (rewritten > 0) {
    console.warn(`[easyproxy] rewrote ${rewritten} plaintext encrypted_content part(s) to input_text (spawn-message compatibility)`);
  }
  const skillsSnapshotScopeKey = resolveSkillsSnapshotScopeKey({
    req,
    config,
    admission: options.admission,
    promptCacheKeyIsSharedCohort: options.promptCacheKeyIsSharedCohort,
  });
  const commitSkillsSnapshot = snapshotSkillsCatalogInBody(body, skillsSnapshotScopeKey, config);
  const turnMembership = responseTurnMembership(req, config, options.admission);
  if (turnMembership && body && typeof body === "object" && "input" in body && Array.isArray(body.input)) {
    body.input = turnMembership.normalize(body.input);
  }

  return {
    body,
    unreadableEncryptedAgentTask,
    inboundClientThreadId,
    inboundOwnThreadId,
    strictReplay,
    replayOwnerKey,
    replayConnectionScope,
    cursorClientThreadId,
    previousResponseInputExpanded,
    commitSkillsSnapshot,
    turnMembership,
  };
}

function parseAndAnnotateRequest(
  requestContext: PrepareRequestContext,
  body: unknown,
  inboundWire: NonNullable<ResponsesRequestContext["options"]["inboundWire"]>,
  replay: {
    inboundClientThreadId: string | undefined;
    inboundOwnThreadId: string | undefined;
    strictReplay: boolean;
    replayOwnerKey: ReturnType<typeof selectResponseReplayOwner>["replayOwnerKey"];
    replayConnectionScope: ReturnType<typeof selectResponseReplayOwner>["replayConnectionScope"];
    cursorClientThreadId: string | undefined;
    previousResponseInputExpanded: boolean;
  },
) {
  const { options, config, req, logCtx } = requestContext;
  const translatorBudget = options.translatorBudget;
  let parsed: EpxParsedRequest;
  let toolBridgeMaps: ReturnType<typeof buildToolBridgeMaps>;
  let clientToolCatalogRestriction: ClientToolCatalogRestriction | undefined;
  let hadSyntheticEffortRow = false;
  try {
    parsed = parseRequest(body);
    parsed._nativeReasoningRetention = resolveNativeReasoningRetention(config);
    const currentCatalog = currentTurnWireToolCatalogBody(parsed._rawBody, parsed._replayPrefixLen);
    const translatedHostedNames = collectTranslatedHostedToolNames(currentCatalog);
    clientToolCatalogRestriction = {
      declaredToolNames: new Set([...collectDeclaredWireToolNames(currentCatalog), ...translatedHostedNames]),
      bareCustomToolNames: collectDeclaredBareCustomWireToolNames(currentCatalog),
      canonicalToolNames: new Set([...collectDeclaredWireToolNames(currentCatalog, { canonicalOnly: true }), ...translatedHostedNames]),
      enforceDeclaredToolNames: (inboundWire === "responses" && (parsed._replayPrefixLen ?? 0) > 0)
        || options.clientDeclaredEmptyToolCatalog === true
        || hasExplicitEmptyToolCatalog(currentCatalog),
    };
    if (options.inboundWire === "anthropic") {
      parsed._nativeReasoningReplay = options.nativeReasoningReplay;
      parsed._nativeReasoningMint = options.nativeReasoningMint;
      parsed._anthropicServerTools = options.anthropicServerTools;
      if (options.anthropicHostedAdvisorSelection) {
        parsed.options.explicitRootFunctionChoices = [];
        parsed.options.explicitClientToolChoices = [];
      }
      parsed._anthropicServerReplay = options.anthropicServerReplay;
      parsed._anthropicSystemCachePrefix = options.anthropicSystemCachePrefix;
      parsed._anthropicSystemCachePrefixControl = options.anthropicSystemCachePrefixControl;
      parsed._anthropicInbound = true;
      if (parsed.options.textFormat?.type === "json_schema") parsed._structuredOutputConformance = true;
    }
    if (options.advisorInternal || options.internalSidecarCall || options.internalDecisionCall) {
      parsed._proxyOwnedSystemPrompt = true;
    }
    parsed._codexNewHistory = codexTurnStartsNewHistory(body, req.headers, options.inboundTransport);
    parsed._promptCacheKeyIsSharedCohort = options.promptCacheKeyIsSharedCohort;
    rebindCacheDiagnosticBody(parsed._rawBody, logCtx.cacheDiagnosticDraft);

    const { fastRow, effortRow } = parseSyntheticRowId(parsed.modelId, config);
    hadSyntheticEffortRow = Boolean(effortRow);
    if (fastRow) {
      parsed.modelId = fastRow.baseId;
      parsed.options.serviceTier = "priority";
      const raw = parsed._rawBody as Record<string, unknown>;
      raw.model = fastRow.baseId;
      raw.service_tier = "priority";
    }
    if (effortRow) {
      parsed.modelId = effortRow.baseId;
      parsed.options.reasoning = effortRow.effort;
      const raw = parsed._rawBody as Record<string, unknown>;
      const rawReasoning = raw.reasoning;
      raw.model = effortRow.baseId;
      raw.reasoning = {
        ...(rawReasoning && typeof rawReasoning === "object" && !Array.isArray(rawReasoning)
          ? rawReasoning as Record<string, unknown>
          : {}),
        effort: effortRow.effort,
      };
    }
    if (options.comboReplaySnapshot?.recoveredPlaintext) markBodyNonPersistable(parsed._rawBody);
    toolBridgeMaps = buildToolBridgeMaps(parsed, translatorBudget);
    if (replay.previousResponseInputExpanded) parsed._previousResponseInputExpanded = true;
    const providerContinuationCandidate = options.comboReplaySnapshot
      ? options.comboReplaySnapshot.providerContinuation
      : previousResponseProviderState(parsed.previousResponseId);
    if (providerContinuationCandidate) parsed._providerContinuationCandidate = providerContinuationCandidate;
    if (replay.inboundOwnThreadId) parsed._codexOwnThreadId = replay.inboundOwnThreadId;
    if (replay.inboundClientThreadId) {
      parsed._clientThreadId = replay.inboundClientThreadId;
    } else if (
      options.inboundWire === "anthropic"
      && options.promptCacheKeyIsSharedCohort !== true
      && typeof parsed.options.promptCacheKey === "string"
      && parsed.options.promptCacheKey.trim().length > 0
    ) {
      const normalizedCacheKey = anthropicSessionKeyFromParts({
        promptCacheKey: parsed.options.promptCacheKey,
        promptCacheKeyIsSharedCohort: false,
      });
      if (normalizedCacheKey) parsed._reasoningReplayScope = { clientThreadId: normalizedCacheKey };
    }
    if (replay.cursorClientThreadId) parsed._cursorClientThreadId = replay.cursorClientThreadId;
    if (options.shadowCallIntercepted === true) parsed._cursorIsolateConversation = true;
    if (options.memoryModelPhase !== undefined) {
      parsed._memoryModelPhase = options.memoryModelPhase;
      parsed._cursorIsolateConversation = true;
    }
  } catch (err) {
    if (isTranslatorBudgetExceededError(err)) {
      return markProxyError(formatErrorResponse(413, "request_too_large", "request translation buffer exceeded the safe limit", {
        code: "translation_buffer_limit",
      }));
    }
    return formatErrorResponse(400, "invalid_request_error", err instanceof Error ? err.message : String(err));
  }

  parsed._plaintextV2Decision = replay.strictReplay;
  options.onRequestBodyRead?.();
  const responseStateOptions = (force = false) => ({
    replayOwnerKey: replay.replayOwnerKey,
    ...(replay.replayConnectionScope ? { connectionScope: replay.replayConnectionScope } : {}),
    compiledPlaintext: parsed._plaintextV2EverPrepared === true,
    ...(force ? { force: true } : {}),
    ...((replay.strictReplay ? replay.inboundOwnThreadId : parsed._clientThreadId)
      ? { clientThreadId: replay.strictReplay ? replay.inboundOwnThreadId : parsed._clientThreadId }
      : {}),
  });
  const resolvedConversationId = conversationIdFromResponsesRequest({
    clientThreadId: parsed._clientThreadId,
    sessionIdHeader: sessionIdHeaderFromRequest(req.headers),
    threadIdHeader: req.headers.get("thread-id"),
    cursorConversationId: parsed._cursorConversationId,
  });
  bindTurnTerminationScope(parsed, resolvedConversationId);
  const rememberKiroDeliveredFinalAnswer = (adapterName: string, response: unknown): void => {
    if (adapterName === "kiro") rememberDeliveredFinalAnswer(parsed, response);
  };
  if (!parsed._reasoningReplayScope) {
    const reasoningReplayConversationId = reasoningReplayConversationIdFromResponsesRequest({
      clientThreadId: parsed._clientThreadId,
      threadIdHeader: req.headers.get("thread-id"),
      cursorConversationId: parsed._cursorConversationId,
      sessionIdHeader: sessionIdHeaderFromRequest(req.headers),
    });
    if (reasoningReplayConversationId) parsed._reasoningReplayScope = { clientThreadId: reasoningReplayConversationId };
  }
  if (parsed._reasoningReplayScope) {
    const clientPrincipalId = options.replayPrincipal
      ? options.replayPrincipal.clientPrincipalId
      : resolveContextPrincipal(req, config, options.admission);
    parsed._reasoningReplayScope = { ...parsed._reasoningReplayScope, clientPrincipalId };
  }
  assignNativeLogConversationId(logCtx, resolvedConversationId ?? nativeLogConversationIdFromHeaders(req.headers));
  fillHermesLogConversationFallback(logCtx, req.headers);
  logCtx.requestedModel = options.mainHardLockFallbackOverride?.sourceModel
    ?? options.compactionRoutingOverride?.sourceModel ?? parsed.modelId;
  logCtx.requestedEffort = parsed.options.reasoning;
  if (typeof parsed.options.maxOutputTokens === "number" && parsed.options.maxOutputTokens > 0) {
    logCtx.spendOutputCeilingTokens = Math.trunc(parsed.options.maxOutputTokens);
  }
  logCtx.callerServiceTier = sanitizeLogMetadataString(parsed.options.serviceTier);
  logCtx.requestedServiceTier = parsed.options.serviceTier;
  logCtx.requestedSpeedLabel = requestLogSpeedLabel(parsed.options.serviceTier);
  logCtx.configuredServiceTier = readConfiguredCodexServiceTier();
  logCtx.configuredSpeedLabel = requestLogSpeedLabel(logCtx.configuredServiceTier);

  return {
    parsed,
    toolBridgeMaps,
    clientToolCatalogRestriction,
    hadSyntheticEffortRow,
    responseStateOptions,
    resolvedConversationId,
    rememberKiroDeliveredFinalAnswer,
  };
}

function resolveInitialRequestRoute(
  requestContext: PrepareRequestContext,
  parsed: EpxParsedRequest,
  inboundWire: NonNullable<ResponsesRequestContext["options"]["inboundWire"]>,
  policyScope: NonNullable<ResponsesRequestContext["options"]["policyRequestScope"]>,
  concreteSelection: boolean,
  hadSyntheticEffortRow: boolean,
  inboundSelector: ReturnType<typeof clientFacingModelLabel>,
  preCombo: {
    memoryModelPhase: ReturnType<typeof detectMemoryModelPhase> | undefined;
    memoryModelTarget: ReturnType<typeof configuredMemoryModel> | undefined;
    memoryModelApplies: boolean;
    preserveShadowModel: boolean;
  },
) {
  const { options, config, req, logCtx } = requestContext;
  let credentialDomainWasRewritten = false;
  const inboundRoutingSelector = options.mainHardLockFallbackOverride?.sourceModel ?? parsed.modelId;
  const explicitlyRequestsSecondary = selectorTargetsSecondaryAnthropic(config, inboundRoutingSelector);
  const secondaryProvider = config.providers.anthropic2;
  if (
    explicitlyRequestsSecondary
    && (!secondaryProvider || secondaryProvider.disabled === true
      || (secondaryProvider.authMode === "oauth" && configuredAnthropicInstance(config, "anthropic2") !== "anthropic2"))
  ) {
    return markProxyError(formatErrorResponse(401, "authentication_error", "Anthropic Pool 2 requires an enabled configured provider"));
  }
  const admissionScope = options.admissionScope ?? resolveAdmissionModelScope(config, options.admission);

  const captureInboundRoutePolicy: CaptureRoutePolicyFn = (candidate: RouteResult, captureRequestPolicy = true): RouteResult => {
    if (candidate.combo?.target.metered && !admissionMayUseMeteredComboTargets(
      config, options.admission, config.combos?.[candidate.combo.comboId],
    )) {
      const pick = pickComboTarget(config, candidate.combo.comboId, {
        eligible: target => !target.metered,
        allowCooldownReprobe: false,
      });
      if (!pick) {
        throw new NoAvailableComboTargetsError(candidate.combo.comboId, comboExclusion(config, candidate.combo.comboId, target => !target.metered));
      }
      const routed = routeConcreteModel(config, `${pick.target.provider}/${pick.target.model}`);
      candidate = { ...routed, combo: pick, routeKind: "combo", routeReason: routed.routeReason === "blocked-model-redirect" ? "blocked-model-redirect" : "combo-pick" };
    }
    if (captureRequestPolicy) capturePolicyRequestRoute(policyScope, candidate);
    candidate.staticPolicy = captureRouteStaticPolicy(
      candidate.providerName,
      candidate.modelId,
      candidate.provider,
      candidate.staticPolicy.effectiveAlias,
      inboundWire,
    );
    assertRouteAllowedByScope(admissionScope, inboundSelector, {
      providerName: candidate.providerName,
      modelId: previewXaiOauthWireModel(parsed, candidate, config, inboundWire),
    });
    return candidate;
  };

  let route: RouteResult;
  try {
    const routeInbound = (modelId: string) => {
      const scenarioContext = options.scenarioMatchOverride
        ? { body: undefined, override: options.scenarioMatchOverride }
        : { body: parsed._rawBody, headers: req.headers, isCompaction: parsed._compactionRequest === true };
      const resolved = concreteSelection
        ? routeConcreteModel(config, modelId)
        : parsed._compactionRequest === true
          ? routeCompactionModel(config, modelId, evidenceFromBody(parsed._rawBody), scenarioContext)
          : routeModel(config, modelId, evidenceFromBody(parsed._rawBody), scenarioContext);
      const operatorRedirect = resolved.routeReason === "blocked-model-redirect" && resolved.credentialDomainRewrite === true;
      if (selectorTargetsSecondaryAnthropic(config, modelId) && resolved.providerName !== "anthropic2" && !operatorRedirect) {
        throw new Error("Anthropic Pool 2 selector cannot use the default provider");
      }
      return resolved;
    };
    const resolveRoute = (modelId: string) => captureInboundRoutePolicy(routeInbound(modelId));
    let memoryRoute: RouteResult | undefined;
    if (preCombo.memoryModelApplies && preCombo.memoryModelPhase && preCombo.memoryModelTarget) {
      const memoryTarget = resolveChosenTarget(preCombo.memoryModelTarget.model, resolveRoute);
      if ("unavailable" in memoryTarget) {
        logCtx.errorCode = MEMORY_MODEL_TARGET_UNAVAILABLE_CODE;
        return memoryModelTargetUnavailableResponse(preCombo.memoryModelPhase);
      }
      credentialDomainWasRewritten = true;
      parsed.modelId = preCombo.memoryModelTarget.model;
      if (parsed._rawBody && typeof parsed._rawBody === "object") {
        (parsed._rawBody as { model?: string }).model = preCombo.memoryModelTarget.model;
      }
      parsed._memoryModelPhase = preCombo.memoryModelPhase;
      parsed._cursorIsolateConversation = true;
      memoryRoute = memoryTarget.route;
    }

    const shadowCfg = config.shadowCallIntercept;
    let shadowRoute: RouteResult | undefined;
    if (
      !concreteSelection && !memoryRoute && !options.memoryModelPhase && !options.compactionRoutingOverride
      && !options.mainHardLockFallbackOverride && !options.internalDecisionCall && !preCombo.preserveShadowModel
      && shadowCfg?.enabled && shadowCfg.model && isShadowSourceModel(parsed.modelId, shadowCfg.sourceModels)
    ) {
      const sourcePrefix = shadowSourceModelPrefix(parsed.modelId, shadowCfg.sourceModels)!;
      let sourceIdentity = { providerName: OPENAI_CODEX_PROVIDER_ID, modelId: sourcePrefix };
      try {
        const resolvedSource = routeConcreteModel(config, parsed.modelId);
        sourceIdentity = { providerName: resolvedSource.providerName, modelId: sourcePrefix };
      } catch { /* Native Codex helper calls remain OpenAI-owned without an enabled OpenAI route. */ }
      const target = resolveShadowCallTarget(shadowCfg.model, modelId => captureInboundRoutePolicy(routeInbound(modelId), false));
      if ("unavailable" in target) {
        logCtx.shadowCallRewrittenFrom = sanitizeLogMetadataString(sourcePrefix);
        logCtx.errorCode = INTERCEPT_TARGET_UNAVAILABLE_CODE;
        return interceptTargetUnavailableResponse(shadowCfg.model, target.unavailable);
      }
      if (shouldInterceptShadowCall(parsed.modelId, shadowCfg.sourceModels, sourceIdentity, target.route)) {
        credentialDomainWasRewritten = true;
        const originalModel = parsed.modelId;
        parsed.modelId = shadowCfg.model;
        if (parsed._rawBody && typeof parsed._rawBody === "object") {
          (parsed._rawBody as { model?: string }).model = shadowCfg.model;
        }
        logCtx.shadowCallRewrittenFrom = sanitizeLogMetadataString(shadowSourceModelPrefix(originalModel, shadowCfg.sourceModels));
        parsed._cursorIsolateConversation = true;
        shadowRoute = capturePolicyRequestRoute(policyScope, target.route);
      }
    }

    if (parsed._compactionRequest === true || options.compactionRoutingOverride) parsed._cursorIsolateConversation = true;
    route = memoryRoute ?? shadowRoute ?? resolveRoute(
      options.policyFallbackCandidate
        ? `${options.policyFallbackCandidate.provider}/${options.policyFallbackCandidate.model}`
        : parsed.modelId,
    );
    if (route.credentialDomainRewrite) credentialDomainWasRewritten = true;

    const hardLockProfileTrace = options.mainHardLockFallbackOverride ? route.routeDecision?.profile : undefined;
    if (hardLockProfileTrace && options.mainHardLockFallbackOverride) {
      const override = options.mainHardLockFallbackOverride;
      const hop = guardFallbackHop(config, {
        site: "routing-profile",
        route: override.sourceModel,
        aliases: [`policy/${hardLockProfileTrace.id}`],
        from: { provider: OPENAI_CODEX_PROVIDER_ID, model: override.sourceModel },
        to: { provider: route.providerName, model: route.modelId },
        trigger: "hard_lock",
        admission: options.admission,
      });
      if (!hop.ok) return hop.response;
      hop.commit();
    }
    if (parsed._memoryModelPhase) {
      const reason = memoryModelRouteReason(parsed._memoryModelPhase);
      route.routeReason = reason;
      if (route.routeDecision) {
        route.routeDecision = { ...route.routeDecision, selected: { ...route.routeDecision.selected, reason } };
      }
    }
    if (
      (options.compactionRoutingOverride && !compactionRoutingKeepsProviderIdentity(config, options.compactionRoutingOverride, route))
      || options.mainHardLockFallbackOverride
    ) {
      credentialDomainWasRewritten = true;
      parsed._stripReasoningEncryptedContent = true;
      parsed._stripNativeCompactionEncryptedContent = true;
      if (parsed._compactionRequest === true) parsed._portableCompaction = true;
    }
    if (
      options.compactionRecoveryKind === "compaction-v1" && parsed._compactionRequest === true
      && route.provider.adapter === "openai-responses" && route.provider.supportsNativeCompactionTrigger === true
      && !isCanonicalOpenAiForwardProvider(route.provider)
    ) {
      parsed._portableCompaction = true;
    }
    logCtx.routeDecision = route.routeDecision;
    logCtx.policyEligibility = route.policyEligibility;
    if (route.scenarioMatch?.effort && !hadSyntheticEffortRow) {
      const resolvedScenarioEffort = resolveCappedEffort(route.scenarioMatch.effort, supportedLadderFor(route));
      if (resolvedScenarioEffort !== null) {
        parsed.options.reasoning = resolvedScenarioEffort;
        logCtx.requestedEffort = resolvedScenarioEffort;
        if (parsed._rawBody && typeof parsed._rawBody === "object" && !Array.isArray(parsed._rawBody)) {
          const raw = parsed._rawBody as Record<string, unknown>;
          const prevReasoning = raw.reasoning && typeof raw.reasoning === "object" && !Array.isArray(raw.reasoning)
            ? (raw.reasoning as Record<string, unknown>)
            : {};
          raw.reasoning = { ...prevReasoning, effort: resolvedScenarioEffort };
        }
      }
    }
  } catch (err) {
    return mapRouteResolutionError(err, logCtx, true);
  }

  return { route, credentialDomainWasRewritten, inboundSelector, admissionScope, captureInboundRoutePolicy };
}

async function applyInitialSubagentFallback(
  requestContext: PrepareRequestContext,
  parsed: EpxParsedRequest,
  route: RouteResult,
  credentialDomainWasRewritten: boolean,
  inboundWire: NonNullable<ResponsesRequestContext["options"]["inboundWire"]>,
  threadSpawn: boolean,
  unreadableEncryptedAgentTask: boolean,
  hasUnexpandedPreviousResponse: boolean,
  captureInboundRoutePolicy: CaptureRoutePolicyFn,
) {
  const { options, config, req, logCtx } = requestContext;
  const initialSubagentFallbackChain = threadSpawn && !options.comboAttempt
    ? resolveSubagentFallbackChain(parsed, config)
    : null;
  const previewSelectionAdmission = threadSpawn
    && !options.comboAttempt
    && (route.codexAccountId === undefined || initialSubagentFallbackChain !== null)
    ? codexAccountSelectionForTurn(options.turnAdmissionLease)?.()
    : undefined;
  const preview = buildCodexPreviewSelectionContext(
    requestContext, route, credentialDomainWasRewritten, parsed._rawBody, previewSelectionAdmission,
  );
  let subagentFallbackAccountId = config.activeCodexAccountId ?? null;
  let subagentFallbackSelected = false;
  let subagentFallbackAccountPreview: SubagentPoolAccountPreview | undefined;
  let subagentFallbackModelEligibleAccountIdsForModel: SubagentModelEligibleAccountIds | undefined;
  let subagentQuotaFailureModel = parsed.modelId;
  const poolLineage = previewCodexPoolLineage(preview.authHeaders, options.codexAuthPolicy ?? config, {
    accountId: route.codexAccountId,
    modelId: route.modelId,
    admission: options.admission,
    requestScopedMainCredential: preview.requestScopedMainCredential,
  });

  try {
    if (
      threadSpawn
      && route.codexAccountId === undefined
      && !(hasUnexpandedPreviousResponse && isCanonicalOpenAiForwardProvider(route.provider))
    ) {
      await maybePrimeSubagentQuota(config, Date.now(), { nativeMainReadsForbidden: preview.nativeMainReadsForbidden });
    }
    if (
      threadSpawn
      && !options.comboAttempt
      && (route.codexAccountId === undefined || initialSubagentFallbackChain !== null)
    ) {
      subagentFallbackModelEligibleAccountIdsForModel = await resolveSubagentFallbackModelEligibility({
        config,
        fallbackChain: initialSubagentFallbackChain,
        nativeMainReadsForbidden: preview.nativeMainReadsForbidden,
        resolver: options.resolveCodexModelEntitlements ?? resolveCodexModelEntitlements,
      });
      const fallbackNow = Date.now();
      subagentFallbackAccountPreview = (modelId, previewNow, modelEligibleAccountIds) => previewCodexAccountForRequest(
        codexRequestAffinityKey(preview.authHeaders, config, options.codexAuthPolicy ?? config, {
          accountId: route.codexAccountId,
          modelId,
          admission: options.admission,
          requestScopedMainCredential: preview.requestScopedMainCredential,
        }) ?? null,
        config,
        previewNow,
        codexQuotaScopeForModel(modelId),
        {
          ...preview.selectionOptions,
          modelEligibleAccountIds,
          deniedModelAccountIds: cachedDeniedCodexAccountIdsForModel(modelId, previewNow, {
            excludeAccountIds: preview.nativeMainReadsForbidden ? new Set([MAIN_CODEX_ACCOUNT_ID]) : undefined,
          }),
        },
        modelId,
        poolLineage,
      );
      const previewAccountId = route.codexAccountId ?? subagentFallbackAccountPreview(
        route.modelId,
        fallbackNow,
        subagentFallbackModelEligibleAccountIdsForModel?.(route.modelId),
      );
      subagentFallbackAccountId = previewAccountId ?? config.activeCodexAccountId ?? null;
      const fallback = applySubagentModelFallback(
        parsed,
        req.headers,
        config,
        previewAccountId,
        fallbackNow,
        unreadableEncryptedAgentTask,
        preview.selectionOptions,
        subagentFallbackAccountPreview,
        subagentFallbackModelEligibleAccountIdsForModel,
        initialSubagentFallbackChain,
        candidateRoute => canPassThroughEncryptedV2AgentTask(candidateRoute, inboundWire),
        options.admission,
      );
      if (fallback?.refusal) return fallback.refusal;
      if (fallback) {
        if (fallback.to !== fallback.from) subagentFallbackSelected = true;
        (logCtx as unknown as Record<string, unknown>).subagentModelFallbackFrom = fallback.from;
        (logCtx as unknown as Record<string, unknown>).subagentModelFallbackTo = fallback.to;
        if (isInjectionDebugEnabled()) {
          injectionDebugLog(`[easyproxy] subagent model fallback ${fallback.from} -> ${fallback.to}`);
        }
      }
      subagentQuotaFailureModel = fallback?.to ?? parsed.modelId;
      if (fallback?.to && !slugsEquivalent(fallback.to, route.modelId)) {
        try {
          route = captureInboundRoutePolicy(routeModel(config, fallback.to, evidenceFromBody(parsed._rawBody)));
          credentialDomainWasRewritten = true;
          logCtx.routeDecision = route.routeDecision;
          logCtx.policyEligibility = route.policyEligibility;
        } catch (err) {
          return mapRouteResolutionError(err, logCtx);
        }
      }
    }
  } finally {
    previewSelectionAdmission?.release();
  }
  return {
    route,
    credentialDomainWasRewritten,
    subagentFallbackAccountId,
    subagentFallbackSelected,
    subagentFallbackModelEligibleAccountIdsForModel,
    subagentQuotaFailureModel,
  };
}

async function recoverUnreadableEncryptedAgentTasks(
  requestContext: PrepareRequestContext,
  state: {
    body: unknown;
    parsed: EpxParsedRequest;
    route: RouteResult;
    credentialDomainWasRewritten: boolean;
    inboundWire: NonNullable<ResponsesRequestContext["options"]["inboundWire"]>;
    unreadableEncryptedAgentTask: boolean;
    hasUnexpandedPreviousResponse: boolean;
    resolvedConversationId: string | undefined;
    parentThreadId: string | null;
    subagentFallbackSelected: boolean;
    subagentQuotaFailureModel: string;
    subagentFallbackModelEligibleAccountIdsForModel: SubagentModelEligibleAccountIds | undefined;
    captureInboundRoutePolicy: CaptureRoutePolicyFn;
  },
) {
  const { options, config, req, logCtx } = requestContext;
  const agentTaskRecovery = agentTaskRecoveryConfig(config);
  let { parsed, route, credentialDomainWasRewritten, unreadableEncryptedAgentTask, subagentFallbackSelected, subagentQuotaFailureModel } = state;
  let recoveryFailureReason: AgentTaskRecoveryFailureReason | undefined;
  let recoveryAttempts: PersistedUsageAttempt[] | undefined;

  if (
    state.inboundWire !== "responses"
    || !agentTaskRecovery
    || isCanonicalOpenAiForwardProvider(route.provider)
    || options.comboAttempt
    || canPassThroughEncryptedV2AgentTask(route, state.inboundWire)
  ) {
    return { parsed, route, credentialDomainWasRewritten, unreadableEncryptedAgentTask, subagentFallbackSelected, subagentQuotaFailureModel, recoveryFailureReason, recoveryAttempts };
  }

  let recovered = restoreCachedEncryptedAgentTasks(
    req, (state.body as { input?: unknown } | undefined)?.input, config, { parentThreadId: state.parentThreadId },
  ) > 0;
  unreadableEncryptedAgentTask = hasUnreadableEncryptedAgentTask((state.body as { input?: unknown } | undefined)?.input);
  if (unreadableEncryptedAgentTask) {
    try {
      const result = await recoverEncryptedAgentTaskWithResult(
        req,
        (state.body as { input?: unknown } | undefined)?.input,
        agentTaskRecovery,
        config,
        {
          parentThreadId: state.parentThreadId,
          abortSignal: options.abortSignal,
          onSend: state.hasUnexpandedPreviousResponse ? ({ model, status, durationMs, usage }) => {
            const attempts = recoveryAttempts ??= [];
            const ordinal = (logCtx.attempts?.length ?? 0) + attempts.length + 1;
            const attempt = beginRequestAttempt(ordinal, OPENAI_CODEX_PROVIDER_ID, model, "openai-responses");
            noteAttemptSend(attempt, undefined);
            finishRequestAttempt(attempt, status ?? 502, durationMs, usageFromResponsesPayload(usage));
            if (status === undefined) {
              attempt.failureStage = "pre-header";
              attempt.failureCause = "transport-ambiguous";
            } else {
              attributePhysicalAttempt(attempt);
            }
            attempts.push(attempt);
          } : undefined,
        },
      );
      recovered = result.recovered;
      recoveryFailureReason = result.recovered ? undefined : result.reason;
    } catch {
      recovered = false;
      recoveryFailureReason = undefined;
    }
  }

  if (recovered) {
    unreadableEncryptedAgentTask = hasUnreadableEncryptedAgentTask((state.body as { input?: unknown } | undefined)?.input);
    if (!unreadableEncryptedAgentTask) {
      try {
        const reparsed = parseRequest(state.body);
        for (const key of REPARSED_KEPT_KEYS) {
          if (parsed[key] !== undefined) {
            (reparsed as unknown as Record<string, unknown>)[key] = parsed[key];
          }
        }
        bindTurnTerminationScope(reparsed, state.resolvedConversationId);
        parsed = reparsed;
        markBodyNonPersistable(parsed._rawBody);

        const recoverySelectionAdmission = codexAccountSelectionForTurn(options.turnAdmissionLease)?.();
        let fallback: ReturnType<typeof applySubagentModelFallback>;
        try {
          const recoveryPreview = buildCodexPreviewSelectionContext(
            requestContext, route, credentialDomainWasRewritten, parsed._rawBody, recoverySelectionAdmission,
          );
          const recoveryNow = Date.now();
          const recoveryAccountPreview: SubagentPoolAccountPreview = (modelId, previewNow, modelEligibleAccountIds) => previewCodexAccountForRequest(
            codexRequestAffinityKey(recoveryPreview.authHeaders, config, options.codexAuthPolicy ?? config, {
              accountId: route.codexAccountId,
              modelId,
              admission: options.admission,
              requestScopedMainCredential: recoveryPreview.requestScopedMainCredential,
            }) ?? null,
            config,
            previewNow,
            codexQuotaScopeForModel(modelId),
            {
              ...recoveryPreview.selectionOptions,
              modelEligibleAccountIds,
              deniedModelAccountIds: cachedDeniedCodexAccountIdsForModel(modelId, previewNow, {
                excludeAccountIds: recoveryPreview.nativeMainReadsForbidden ? new Set([MAIN_CODEX_ACCOUNT_ID]) : undefined,
              }),
            },
            modelId,
            previewCodexPoolLineage(recoveryPreview.authHeaders, options.codexAuthPolicy ?? config, {
              accountId: route.codexAccountId,
              modelId,
              admission: options.admission,
              requestScopedMainCredential: recoveryPreview.requestScopedMainCredential,
            }),
          );
          const recoveryPreviewAccountId = recoveryAccountPreview(
            parsed.modelId,
            recoveryNow,
            state.subagentFallbackModelEligibleAccountIdsForModel?.(parsed.modelId),
          );
          fallback = applySubagentModelFallback(
            parsed,
            req.headers,
            config,
            recoveryPreviewAccountId,
            recoveryNow,
            false,
            recoveryPreview.selectionOptions,
            recoveryAccountPreview,
            state.subagentFallbackModelEligibleAccountIdsForModel,
            undefined,
            undefined,
            options.admission,
          );
        } finally {
          recoverySelectionAdmission?.release();
        }
        if (fallback?.refusal) return fallback.refusal;
        if (fallback) {
          if (fallback.to !== fallback.from) subagentFallbackSelected = true;
          (logCtx as unknown as Record<string, unknown>).subagentModelFallbackFrom = fallback.from;
          (logCtx as unknown as Record<string, unknown>).subagentModelFallbackTo = fallback.to;
          if (isInjectionDebugEnabled()) {
            injectionDebugLog(`[easyproxy] subagent model fallback ${fallback.from} -> ${fallback.to}`);
          }
        }
        subagentQuotaFailureModel = fallback?.to ?? parsed.modelId;
        if (fallback?.to && !slugsEquivalent(fallback.to, route.modelId)) {
          try {
            route = state.captureInboundRoutePolicy(routeModel(config, fallback.to, evidenceFromBody(parsed._rawBody)));
            credentialDomainWasRewritten = true;
            logCtx.routeDecision = route.routeDecision;
            logCtx.policyEligibility = route.policyEligibility;
          } catch (err) {
            return mapRouteResolutionError(err, logCtx);
          }
        }
      } catch {
        unreadableEncryptedAgentTask = true;
      }
    }
  }

  return { parsed, route, credentialDomainWasRewritten, unreadableEncryptedAgentTask, subagentFallbackSelected, subagentQuotaFailureModel, recoveryFailureReason, recoveryAttempts };
}

function validateEncryptedTasksAndContinuation(
  requestContext: PrepareRequestContext,
  body: unknown,
  parsed: EpxParsedRequest,
  route: RouteResult,
  inboundWire: NonNullable<ResponsesRequestContext["options"]["inboundWire"]>,
  unreadableEncryptedAgentTask: boolean,
  recoveryFailureReason: AgentTaskRecoveryFailureReason | undefined,
  recoveryAttempts: PersistedUsageAttempt[] | undefined,
  hasUnexpandedPreviousResponse: boolean,
): Response | undefined {
  const { options, logCtx } = requestContext;
  if (options.abortSignal?.aborted) return clientCancelledResponse();

  if (inboundWire === "responses" && isCanonicalOpenAiForwardProvider(route.provider)) {
    const rewritten = sanitizeEncryptedContentInPlace((body as { input?: unknown } | undefined)?.input);
    if (rewritten > 0) {
      console.warn(`[easyproxy] rewrote ${rewritten} non-Fernet encrypted_content part(s) before canonical native replay`);
    }
  }

  const finalRouteCanPassThroughEncryptedTask = !options.comboAttempt && canPassThroughEncryptedV2AgentTask(route, inboundWire);
  if (
    (route.combo !== undefined || !isCanonicalOpenAiForwardProvider(route.provider))
    && !finalRouteCanPassThroughEncryptedTask
    && unreadableEncryptedAgentTask
  ) {
    return unreadableEncryptedAgentTaskResponse(recoveryFailureReason);
  }

  if (inboundWire === "responses" && !finalRouteCanPassThroughEncryptedTask) {
    const wireProvider = resolveWireProtocolOverride(route.providerName, route.modelId, route.provider, inboundWire, route.staticPolicy);
    if (wireProvider.adapter === "openai-responses" && !isCanonicalOpenAiForwardProvider(wireProvider)) {
      const repaired = stripAgentMessageCiphertextInPlace((body as { input?: unknown } | undefined)?.input);
      if (repaired > 0) {
        console.warn(`[easyproxy] replaced ciphertext in ${repaired} replayed agent message(s) with an omission marker; the selected provider cannot read native ChatGPT ciphertext`);
      }
    }
  }

  if (hasUnexpandedPreviousResponse && isCanonicalOpenAiForwardProvider(route.provider)) {
    markLinkTurnMissing(logCtx);
    const code = "previous_response_not_found";
    logCtx.provider = route.providerName;
    logCtx.model = route.modelId;
    logCtx.errorCode = code;
    if (recoveryAttempts) (logCtx.attempts ??= []).push(...recoveryAttempts);
    if (logCtx.attempts?.some(attempt => attempt.sendCount > 0)) logCtx.terminalSource = "synthetic";
    else markLocalRequestLogRefusal(logCtx, code);
    return markProxyError(formatErrorResponse(
      400,
      code,
      "Continuation state is unavailable or corrupt; resend the full conversation without previous_response_id.",
    ));
  }

  if (hasUnexpandedPreviousResponse) {
    const continuationProvider = resolveWireProtocolOverride(route.providerName, route.modelId, route.provider, inboundWire, route.staticPolicy);
    const continuationWire = resolvedAdapterWire(continuationProvider.adapter);
    const upstreamOwnsOmittedHistory = continuationWire === "openai-responses"
      ? !(continuationProvider.statelessResponses === true || hasUnmappedRoutedCustomToolOutput(parsed._rawBody, continuationProvider.supportsResponsesCustomTools))
      : continuationWire === undefined || PROVIDER_OWNED_CONTINUATION_WIRES.has(continuationWire);
    if (!upstreamOwnsOmittedHistory) {
      markLinkTurnMissing(logCtx);
      return markProxyError(formatErrorResponse(
        400,
        "previous_response_not_found",
        "Continuation state is unavailable or corrupt; resend the full conversation without previous_response_id.",
      ));
    }
  }
  return undefined;
}

async function normalizeAndAdmitFinalRoute(
  requestContext: PrepareRequestContext,
  admissionState: ResponsesAdmissionState,
  parsed: EpxParsedRequest,
  route: RouteResult,
  inboundWire: NonNullable<ResponsesRequestContext["options"]["inboundWire"]>,
  policyScope: NonNullable<ResponsesRequestContext["options"]["policyRequestScope"]>,
  inboundSelector: ReturnType<typeof clientFacingModelLabel>,
  admissionScope: ReturnType<typeof resolveAdmissionModelScope>,
  clientRequestedStream: boolean,
): Promise<Response | undefined> {
  const { options, config, req, logCtx } = requestContext;
  const translatorBudget = options.translatorBudget;
  const admittedPolicyRoute = { providerName: route.providerName, modelId: route.modelId };
  await applyFinalRouteRequestNormalization({
    parsed,
    route,
    config,
    req,
    logCtx,
    inboundWire,
    inboundTransport: options.inboundTransport,
    claudeGoAffinity: options.claudeGoAffinity,
    droidDefaultEffort: options.droidDefaultEffort,
  });
  try {
    assertPolicyNormalizedRoute(policyScope, admittedPolicyRoute, route);
    const copilotNegotiationPending = route.providerName === "github-copilot" && route.provider.authMode !== "forward";
    if (
      !options.anthropicHostedAdvisorSelection && !copilotNegotiationPending && route.provider.adapter === "openai-chat"
      && !chatCanPreserveMandatoryToolChoice(parsed._rawBody, route.provider, route.modelId, parsed.context.tools ?? [])
    ) {
      if (policyScope.eligibility || options.comboAttempt) throw new MandatoryToolChoiceUnavailableError();
      return mandatoryToolChoiceUnavailableResponse();
    }
  } catch (error) {
    const policyRefusal = policyCandidateRefusalResponse(error);
    if (policyRefusal) return policyRefusal;
    throw error;
  }

  const scopedDestination = parsed._wireModelOverride === undefined
    ? route
    : { providerName: route.providerName, modelId: parsed._wireModelOverride };
  if (
    options.compactionRoutingOverride || options.mainHardLockFallbackOverride || options.clientResponseModelLabel
    || options.internalDecisionCall || options.memoryModelPhase || options.visionDescribeTerminal
    || options.policyFallbackCandidate || parsed._memoryModelPhase || logCtx.shadowCallRewrittenFrom
    || route.scenarioMatch !== undefined
  ) {
    parsed._responseModelId = clientFacingModelText(options.clientResponseModelLabel ?? inboundSelector);
  }
  if (!routeAllowedByScope(admissionScope, scopedDestination)) {
    return admissionModelDeniedResponse(projectAdmissionModelDeniedLog(new AdmissionModelDeniedError(inboundSelector, scopedDestination), logCtx));
  }

  const serverTools = parsed._anthropicServerTools;
  const scopedServerTools = scopedAnthropicServerTools(admissionScope, route, serverTools);
  if (serverTools && scopedServerTools && scopedServerTools.length !== serverTools.length) {
    parsed._anthropicServerTools = scopedServerTools;
    if (advisorServerToolDestination(route.provider)) addProtocolEntryReason(logCtx, "advisor-tool-outside-model-scope");
  }
  if (options.anthropicHostedAdvisorSelection) {
    if (options.anthropicHostedAdvisorSelection === "ambiguous") {
      return markProxyError(formatErrorResponse(400, "invalid_request_error",
        "The hosted Advisor tool_choice is ambiguous because multiple tools are named advisor."));
    }
    if (!admitsHostedAdvisor(route.provider, scopedServerTools, parsed.context.tools)) {
      return markPolicyCandidateRefusal(markProxyError(formatErrorResponse(400, "invalid_request_error",
        "The selected hosted Advisor tool is unavailable for this route or model scope.")));
    }
  }
  if (route.codexAccountNamespace) logCtx.provider = `${route.providerName}-${route.codexAccountNamespace}`;
  if (options.abortSignal?.aborted) return clientCancelledResponse();

  if (
    isCanonicalOpenAiForwardProvider(route.provider)
    && isCodexReserveHelperUnsupported(options.codexAuthPolicy ?? config, route.modelId, options.admission, options.visionDescribeTerminal === true)
  ) {
    return markProxyError(formatErrorResponse(400, "invalid_request_error", CODEX_RESERVE_HELPER_UNSUPPORTED_MESSAGE));
  }
  if (
    inboundWire === "responses"
    && options.visionDescribeTerminal !== true
    && isCanonicalOpenAiForwardProvider(route.provider)
    && isCodexReserveOptInMissing(options.codexAuthPolicy ?? config, route.modelId, options.admission)
  ) {
    return markProxyError(formatErrorResponse(400, "invalid_request_error", CODEX_RESERVE_OPT_IN_REQUIRED_MESSAGE));
  }

  if (cacheDiagnosticsObserving() && logCtx.cacheDiagnosticDraft) {
    observeCacheDiagnosticContextTokens(logCtx, estimateInputTokenBreakdown(parsed, parsed.modelId, route.provider));
  }
  if (parsed._compactionRequest !== true) {
    const inputAdmission = options.comboAttempt && options.comboContextDegraded !== true
      ? checkComboTargetInputAdmission(parsed, route.provider, route.providerName, parsed.modelId, nativeContextLimits(config))
      : checkInputAdmission(parsed, route.provider, route.providerName, parsed.modelId, nativeContextLimits(config));
    if (!inputAdmission.admitted) {
      projectLocalModelRefusalLog(logCtx, inboundSelector);
      if (clientRequestedStream && !options.comboAttempt) {
        return streamingContextOverflowResponse(clientFacingModelText(inboundSelector), translatorBudget);
      }
      return markProxyError(formatErrorResponse(413, "input_admission_refused", inputAdmissionRefusalMessage(inputAdmission, inboundSelector)), "input");
    }
  }
  const preAuthHostKey = preAuthUpstreamHostCircuitKey(route, config);
  if (preAuthHostKey) {
    const admission = acquireUpstreamHostAdmission(preAuthHostKey, config.upstreamHostCircuitThreshold);
    if (admission.kind === "blocked") return upstreamHostCircuitOpenResponse(admission.retryAfterSeconds);
    admissionState.pendingHostAdmissionLease = admission.lease;
  }
  return undefined;
}

async function resolveAndApplyFinalCodexAuth(
  requestContext: PrepareRequestContext,
  admissionState: ResponsesAdmissionState,
  parsed: EpxParsedRequest,
  route: RouteResult,
  credentialDomainWasRewritten: boolean,
  policyScope: NonNullable<ResponsesRequestContext["options"]["policyRequestScope"]>,
  poolAffinityKey: string | null,
) {
  const { options, config, req, logCtx } = requestContext;
  const finalAuth = await resolveResponsesCodexAuth(
    req,
    config,
    route,
    options,
    credentialDomainWasRewritten,
    conversationCarriesUploadedFiles(parsed._rawBody),
  );
  if (!finalAuth.ok) return finalAuth.response;
  admissionState.authCtx = finalAuth.authCtx;
  const selectedForwardHeaders = withClaudeNativeSession(finalAuth.headers, route.provider, options.claudeNativeSessionId);
  const callerAuthHeaders = withClaudeNativeSession(finalAuth.callerAuthHeaders, route.provider, options.claudeNativeSessionId);
  const substituteMainCredential = finalAuth.substituteMainCredential;

  try {
    route.provider = applyCodexAuthContextToProvider(route.provider, admissionState.authCtx, route.codexAccountMode);
  } catch (error) {
    releaseCodexAuthContextProbeLease(admissionState.authCtx);
    if (options.abortSignal?.aborted || req.signal.aborted) return clientCancelledResponse();
    const mapped = mapCodexAuthContextErrorToResponse(error, { now: Date.now(), accountSelector: route.codexAccountNamespace });
    if (mapped) return mapped;
    throw error;
  }
  applyCodexAccountGatedWireNormalization(parsed, route, logCtx);
  try {
    recordPolicyPreparedDestination(policyScope, route.providerName, parsed._wireModelOverride ?? parsed.modelId);
  } catch (error) {
    const policyRefusal = policyCandidateRefusalResponse(error);
    if (policyRefusal) return policyRefusal;
    throw error;
  }
  logCtx.provider = route.codexAccountNamespace
    ? `${route.providerName}-${route.codexAccountNamespace}`
    : formatCodexProviderForLog(route.providerName, codexLogAccountId(admissionState.authCtx), config);
  logCtx.accountLogLabel = codexAuthContextLogLabel(admissionState.authCtx, config);
  noteCodexSelectionAffinity(logCtx, admissionState.authCtx);

  const binding = conversationStateBindingFromAuth(admissionState.authCtx, poolAffinityKey);
  if (binding) {
    const refusal = accountChangeFileReferenceRefusal({
      body: parsed._rawBody,
      bindingKey: binding.bindingKey,
      servingAccountId: binding.accountId,
    });
    if (refusal) return refusal;
    applyAccountChangeConversationStateScrub({
      body: parsed._rawBody,
      headers: selectedForwardHeaders,
      parsed,
      preserveReasoningEncryptedContent: isCanonicalOpenAiForwardProvider(route.provider)
        && parsed._nativeReasoningRetention?.accountSwitch === true,
      bindingKey: binding.bindingKey,
      servingAccountId: binding.accountId,
      logCtx,
    });
  }

  const identityScope = codexLogAccountId(admissionState.authCtx);
  if (identityScope) parsed._cursorIdentityScope = identityScope;
  const subagentFallbackAccountId = admissionState.authCtx.kind === "pool" || admissionState.authCtx.kind === "main-pool"
    ? admissionState.authCtx.accountId
    : config.activeCodexAccountId ?? null;

  return { selectedForwardHeaders, callerAuthHeaders, substituteMainCredential, subagentFallbackAccountId };
}

/** Parses, selects, and admits one request without changing the dispatch policy. */
export async function prepareResponsesRequest(
  requestContext: PrepareRequestContext,
  admissionState: ResponsesAdmissionState,
  requestDispatchers: ResponsesDispatchers,
) {
  const { options, config, req, logCtx } = requestContext;
  const policyScope = options.policyRequestScope ?? { triedDestinations: new Set<string>() };
  const concreteSelection = options.comboAttempt || options.policyFallbackCandidate !== undefined;
  const inboundWire = options.inboundWire ?? "responses";
  const translatorBudget = options.translatorBudget;

  const inbound = await readAndHygienizeInboundBody(requestContext, concreteSelection);
  if (inbound instanceof Response) return inbound;

  const preCombo = await applyPreComboRoutingRewrites(
    requestContext, requestDispatchers, inbound.body, inbound.inboundHygieneDone, inboundWire, concreteSelection,
  );
  if (preCombo instanceof Response) return preCombo;

  const expanded = expandInboundPreviousResponse(
    requestContext, inbound.body, inbound.inboundHygieneDone, inboundWire, concreteSelection, preCombo.memoryModelApplies, preCombo.shadowCallMatches,
  );
  if (expanded instanceof Response) return expanded;

  const annotated = parseAndAnnotateRequest(requestContext, expanded.body, inboundWire, expanded);
  if (annotated instanceof Response) return annotated;

  let { parsed } = annotated;
  const initialRoute = resolveInitialRequestRoute(
    requestContext, parsed, inboundWire, policyScope, concreteSelection, annotated.hadSyntheticEffortRow, inbound.inboundSelector, preCombo,
  );
  if (initialRoute instanceof Response) return initialRoute;

  const budgetHoldRefusal = await reservePreDispatchApiKeyHold({
    req,
    config,
    logCtx,
    providerName: initialRoute.route.providerName,
    modelId: initialRoute.route.modelId,
    maxOutputTokens: parsed.options.maxOutputTokens,
    anthropicSurface: options.inboundWire === "anthropic",
  });
  if (budgetHoldRefusal) return budgetHoldRefusal;

  const hasUnexpandedPreviousResponse = !!parsed.previousResponseId && parsed._previousResponseInputExpanded !== true;
  const parentThreadId = req.headers.get("x-codex-parent-thread-id")?.trim() ?? null;
  const poolAffinityKey = codexPoolAffinityKey(completeClaudeBridgePoolIdentity(req.headers, options)) ?? null;

  const fallbackResult = await applyInitialSubagentFallback(
    requestContext,
    parsed,
    initialRoute.route,
    initialRoute.credentialDomainWasRewritten,
    inboundWire,
    preCombo.threadSpawn,
    expanded.unreadableEncryptedAgentTask,
    hasUnexpandedPreviousResponse,
    initialRoute.captureInboundRoutePolicy,
  );
  if (fallbackResult instanceof Response) return fallbackResult;

  const recoveryResult = await recoverUnreadableEncryptedAgentTasks(requestContext, {
    body: expanded.body,
    parsed,
    route: fallbackResult.route,
    credentialDomainWasRewritten: fallbackResult.credentialDomainWasRewritten,
    inboundWire,
    unreadableEncryptedAgentTask: expanded.unreadableEncryptedAgentTask,
    hasUnexpandedPreviousResponse,
    resolvedConversationId: annotated.resolvedConversationId,
    parentThreadId,
    subagentFallbackSelected: fallbackResult.subagentFallbackSelected,
    subagentQuotaFailureModel: fallbackResult.subagentQuotaFailureModel,
    subagentFallbackModelEligibleAccountIdsForModel: fallbackResult.subagentFallbackModelEligibleAccountIdsForModel,
    captureInboundRoutePolicy: initialRoute.captureInboundRoutePolicy,
  });
  if (recoveryResult instanceof Response) return recoveryResult;
  parsed = recoveryResult.parsed;
  const route = recoveryResult.route;

  const continuationRefusal = validateEncryptedTasksAndContinuation(
    requestContext,
    expanded.body,
    parsed,
    route,
    inboundWire,
    recoveryResult.unreadableEncryptedAgentTask,
    recoveryResult.recoveryFailureReason,
    recoveryResult.recoveryAttempts,
    hasUnexpandedPreviousResponse,
  );
  if (continuationRefusal) return continuationRefusal;

  const clientRequestedStream = parsed.stream;
  const admissionRefusal = await normalizeAndAdmitFinalRoute(
    requestContext,
    admissionState,
    parsed,
    route,
    inboundWire,
    policyScope,
    initialRoute.inboundSelector,
    initialRoute.admissionScope,
    clientRequestedStream,
  );
  if (admissionRefusal) return admissionRefusal;

  const finalAuth = await resolveAndApplyFinalCodexAuth(
    requestContext,
    admissionState,
    parsed,
    route,
    recoveryResult.credentialDomainWasRewritten,
    policyScope,
    poolAffinityKey,
  );
  if (finalAuth instanceof Response) return finalAuth;

  let selectedForwardHeaders = finalAuth.selectedForwardHeaders;
  let subagentFallbackAccountId = finalAuth.subagentFallbackAccountId;
  expanded.commitSkillsSnapshot?.();

  return {
    inboundWire,
    ...(expanded.turnMembership ? { turnMembership: expanded.turnMembership } : {}),
    ...(expanded.turnMembership && inboundWire === "responses" && parsed.stream && !parsed._compactionRequest ? { completedToolBlocks: true as const } : {}),
    clientDeclaredEmptyToolCatalog: options.clientDeclaredEmptyToolCatalog === true,
    clientToolCatalogRestriction: annotated.clientToolCatalogRestriction,
    inboundSelector: initialRoute.inboundSelector,
    admissionScope: initialRoute.admissionScope,
    advisorAdmissionPolicy: options.advisorAdmissionPolicy,
    translatorBudget,
    parsed,
    toolBridgeMaps: annotated.toolBridgeMaps,
    responseStateOptions: annotated.responseStateOptions,
    rememberKiroDeliveredFinalAnswer: annotated.rememberKiroDeliveredFinalAnswer,
    route,
    get selectedForwardHeaders(): typeof selectedForwardHeaders {
      return selectedForwardHeaders;
    },
    set selectedForwardHeaders(value: typeof selectedForwardHeaders) {
      selectedForwardHeaders = value;
    },
    get subagentFallbackAccountId(): typeof subagentFallbackAccountId {
      return subagentFallbackAccountId;
    },
    set subagentFallbackAccountId(value: typeof subagentFallbackAccountId) {
      subagentFallbackAccountId = value;
    },
    subagentQuotaFailureModel: recoveryResult.subagentQuotaFailureModel,
    subagentFallbackSelected: recoveryResult.subagentFallbackSelected,
    poolAffinityKey,
    clientRequestedStream,
    substituteMainCredential: finalAuth.substituteMainCredential,
    callerAuthHeaders: finalAuth.callerAuthHeaders,
  };
}

export type PreparedResponsesRequest = Exclude<Awaited<ReturnType<typeof prepareResponsesRequest>>, Response>;
