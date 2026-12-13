import { advisorPlanRootConfig } from "./advisor-plan-slot";
import { reservePreDispatchApiKeyHold } from "../api-key-budget-estimate";
import { admitsHostedAdvisor, scopedAnthropicServerTools } from "../messages-native-scope";
import { selectResponseReplayOwner } from "./replay-owner";
import { isPlaintextV2AgentMessagesEnabled } from "../../config/multi-agent-surface";
import { clientFacingModelLabel, clientFacingModelText } from "../../lib/error-destination";
import { markProxyError } from "../../lib/client-error-body";
import { effectiveAzureOutputBudget } from "../../adapters/azure";
import { buildResponsesTransport } from "../../adapters/openai-responses/transport";
import { isMetaAiResponsesDestination } from "../../responses/muse-tool-name-alias";
import { chatCanPreserveMandatoryToolChoice, hasMandatoryToolChoice } from "./combo-required-tool-contract";
import { resolveWireProtocolOverride } from "../adapter-resolve";
import { parseSyntheticRowId } from "../fast-row";
import { resolveOpenAiVirtualModel } from "../../providers/openai-virtual-models";
import { comboCooldownRetryAfterSeconds } from "../../combos/failover";
import { fallbackTriggerForStatus, guardFallbackHop } from "../../routing/fallback-policy";
import { isDeclaredReasoningEffort } from "../../reasoning-effort";
import {
  admissionMayUseMeteredComboTargets,
  admissionModelDeniedResponse,
  AdmissionModelDeniedError,
  intersectAdmissionModelScopes,
  projectAdmissionModelDeniedLog,
  resolveAdmissionModelScope,
  routeAllowedByScope,
} from "../admission-model-scope";
import { failLinkTurnExpansion, markLinkTurnMissing, observeLinkTurnExpansion } from "../link-turn";
import {
  CODEX_TEXT_GUARDED_BUDGET_POLICY,
  deriveRequestExecutionBudget,
  isRequestExecutionBudget,
} from "../../lib/request-execution-budget";
import type { RequestExecutionBudgetPolicy, RequestExecutionBudget } from "../../lib/request-execution-budget";
import type { EpxConfig } from "../../types";
import type { RequestLogContext } from "../request-log";
import type { HandleResponsesOptions, ResponsesDispatchers } from "./core-options";
import type { TranslatorBudget } from "../../lib/translator-budget";
import { OUTBOUND_SECRET_BLOCKED_MESSAGE, sanitizeExpandedPreviousResponsePrefix } from "../outbound-payload-hygiene";
import {
  getCombo,
  comboRequestHasImageInput,
  pickComboTarget,
  pickComboTargetWithWait,
  targetKey,
  isComboTargetInCooldown,
  snapshotComboQuotaCooldowns,
  comboExclusion,
  comboUnavailableDiagnostics,
  comboTargetUnavailableCause,
  comboTargetSkipTrigger,
  JEV_PROVIDER_ID,
  type ComboPick,
  type JevCandidate,
  type JevDecision,
} from "../../combos";
import { formatErrorResponse } from "../../bridge";
import { SEND_BUDGET_EXHAUSTED_CODE } from "../../lib/errors";
import {
  expandPreviousResponseInput,
  previousResponseRestoredPrefixLength,
  previousResponseReplayFailure,
  previousResponseProviderState,
} from "../../responses/state";
import { hasUnreadableEncryptedAgentTask } from "./encrypted-payload";
import { eagerCodexToolCatalogSurface, warnEagerCodexToolCatalog } from "./codex-tool-catalog";
import { comboCapabilityGate } from "../../combos/request-capability";
import { snapshotComboAdmission, snapshotComboAdmissionProvider } from "./combo-admission-snapshot";
import { canDescribeComboImages } from "./request-sidecar-auth";
import { captureRouteStaticPolicy, routeConcreteModel, comboRouteDecisionTrace } from "../../router";
import { memoryModelRouteReason } from "./memory-models";
import { baseProviderLabel } from "../../providers/label";
import { getAccountSet } from "../../oauth/store";
import { anthropicRefusalCredentialIsCurrent } from "../../oauth/anthropic-account-refusal";
import { configuredAnthropicInstance } from "../../providers/anthropic-instance";
import { isAnthropicBillingFailure } from "../../providers/anthropic-billing-refusal";
import { anthropicRoutingFor, formatAnthropicProviderForLog } from "../../oauth/anthropic-routing";
import { codexAccountLogLabel, oauthAccountLogLabel } from "../../codex/account-label";
import { isGenericFailoverProvider, rotateGenericOAuthAccountOn429 } from "../../oauth/generic-account-failover";
import { codexQuotaScopeForModel, getCodexQuotaHealthSnapshot } from "../../codex/routing";
import { MAIN_CODEX_ACCOUNT_ID } from "../../codex/account-id";
import { providerCodexAccountMode } from "../../providers/registry";
import { isCanonicalOpenAiForwardProvider, OPENAI_CODEX_PROVIDER_ID } from "../../providers/openai-tiers";
import type { AgentTaskRecoveryFailureReason } from "./agent-task-recovery";
import {
  agentTaskRecoveryConfig,
  discardEncryptedAgentTaskRecovery,
  recoverEncryptedAgentTaskWithResult,
} from "./agent-task-recovery";
import { isThreadSpawnRequest } from "../effort-policy";
import { jevChoiceEfforts } from "./jev-combo-choice";
import { isPlainObject } from "../../lib/plain-data";
import {
  clientCancelledResponse,
  comboUnavailable,
  comboUnavailableResponse,
  targetIncompatibleResponse,
  unreadableEncryptedAgentTaskResponse,
} from "./core-errors";
import {
  reasoningReplayConversationIdFromResponsesRequest,
  sessionIdHeaderFromRequest,
  sessionLaneIdFromRequest,
} from "../request-log-conversation";
import { recallComboTurnEffortForLane, type ComboTurnEffort } from "./combo-session-recall";
import { COMBO_TOOL_LOOP_PIN_REASON, toolLoopPinnedPick } from "./combo-tool-loop-pin";
import { JEV_SESSION_PIN_ROUTE_REASON, jevSessionPinScope } from "./jev-session-pin";
import { streamingContextOverflowResponse, jsonContextOverflowResponse } from "./context-overflow";
import { mandatoryResponsesReasoningReplayUnavailable } from "./core-replay";
import { createComboProtocolLanes } from "./core-combo-native";
import { resolveContextPrincipal } from "../auth-cors";
import {
  adoptFailedComboChildLog,
  buildExhaustedComboFailureResponse,
  dispatchSingleComboTargetAttempt,
  resolveJevComboSelection,
  type ComboFailureState,
  type ComboRuntimeContext,
} from "./core-combo-execution";

/**
 * Sends one combo target may run on its own before the ladder moves on. A target is a whole
 * request as far as its own provider is concerned, so this is the guarded profile's base
 * allowance rather than a separate number to keep in sync.
 */
export const COMBO_TARGET_BASE_SENDS = CODEX_TEXT_GUARDED_BUDGET_POLICY.baseSendAllowance;

export function cooledPoolAccountLabel(config: EpxConfig, providerName: string, modelId: string, label: string | undefined): string | undefined {
  if (!label) return undefined;
  const instance = configuredAnthropicInstance(config, providerName);
  if (instance && config.providers[providerName]?.authMode === "oauth") {
    const matches = getAccountSet(instance)?.accounts.filter(account =>
      formatAnthropicProviderForLog(instance, account.id) === label) ?? [];
    return matches.length === 1 && anthropicRoutingFor(instance).getAnthropicAccountHealthSnapshot(matches[0]!.id) ? label : undefined;
  }
  const provider = config.providers[providerName];
  if (!provider || !isCanonicalOpenAiForwardProvider(provider)) return undefined;
  const quotaScope = codexQuotaScopeForModel(modelId);
  // The main account logs as `<provider>-main` and is not a `codexAccounts` entry (#8880). In pool
  // mode the pool rotates past a cooled main itself, so its 429 is account evidence exactly like a
  // pool account's, and parking the target would black out the siblings and main's own recovery for
  // the upstream Retry-After (up to 24h). Direct mode serves main without that check, so there the
  // target cooldown stays the only guard against re-sending to a spent account.
  if (label === `${providerName}-main`) {
    return providerCodexAccountMode(providerName, provider) === "pool"
      && getCodexQuotaHealthSnapshot(MAIN_CODEX_ACCOUNT_ID, quotaScope) ? label : undefined;
  }
  const matches = (config.codexAccounts ?? []).filter(account =>
    `${providerName}-${codexAccountLogLabel(account)}` === label);
  return matches.length === 1
    && getCodexQuotaHealthSnapshot(matches[0]!.id, quotaScope)
    ? label : undefined;
}

/**
 * True only for the Anthropic OAuth pool's OWN "all accounts cooled" 429. Its Retry-After is the
 * earliest per-account cooldown restated (`getAnthropicPoolRetryAfterSeconds`), which the pool
 * keeps enforcing locally, so it must not also park the combo target: an account added, resumed or
 * cleared a minute later would otherwise sit ignored until the target expired, up to the 24h
 * server-delay ceiling.
 *
 * Provenance, not just current state: the target must be the OAuth pool, no account may have been
 * identified for the failure, and the pool must be holding the wait right now. An upstream 429 on
 * a pool account always cools and names that account, and an API-key provider never qualifies, so
 * a genuine upstream Retry-After still parks the target in full.
 */
export function isAnthropicPoolLocalRefusal(
  config: EpxConfig,
  providerName: string,
  status: number,
  failedAccount: string | undefined,
  now = Date.now(),
): boolean {
  const instance = configuredAnthropicInstance(config, providerName);
  return instance !== undefined
    && config.providers[providerName]?.authMode === "oauth"
    && status === 429
    && failedAccount === undefined
    && anthropicRoutingFor(instance).getEligibleAnthropicAccounts(now).length === 0
    && anthropicRoutingFor(instance).getAnthropicPoolRetryAfterSeconds(now) !== null;
}

/**
 * A combo's execution policy is DECLARED by the combo, not inherited from the single-target
 * profile.
 *
 * `maxTargetTransitions: 1` and `maxAlternateTargetSends: 1` describe an account move, and
 * applying them to a combo would refuse the second hop of a three-target combo -- which is why
 * combo was left off `reserveDispatch` when the per-request split landed. The transitions a
 * combo may make are exactly the targets it declares minus the one it starts on. What stays
 * capped is the TOTAL: the first target's full ladder, one send for every further declared
 * target, and the one shared final-recovery reserve. A one-target combo reduces to the guarded
 * profile exactly, and a three-target combo whose every target fails hard reaches upstream six
 * times instead of the twelve #4546 measured.
 */
export function comboExecutionBudgetPolicy(declaredTargets: number): RequestExecutionBudgetPolicy {
  const targets = Math.max(1, Math.trunc(declaredTargets));
  const hops = targets - 1;
  const reserve = CODEX_TEXT_GUARDED_BUDGET_POLICY.finalRecoveryAllowance;
  const total = COMBO_TARGET_BASE_SENDS + hops + reserve;
  return {
    maxTotalModelSends: total,
    baseSendAllowance: total - reserve,
    finalRecoveryAllowance: reserve,
    maxAlternateTargetSends: Math.max(1, hops),
    maxTargetTransitions: Math.max(1, hops),
  };
}

/**
 * A budget scope that keeps its own recovery ledgers but spends the SAME request-wide counter.
 *
 * The sharing has to happen inside the factory. Redefining `used` as an accessor onto the parent
 * only shared what callers read from the outside: `remainingBaseSends`, the total check and the
 * reserve test all consult the factory's own private counter, which an overridden property
 * cannot reach. Each derived scope therefore admitted dispatches as though the request had spent
 * nothing, and the per-target holdback below -- expressed against `maxTotalModelSends` -- had
 * nothing to hold back from.
 *
 * `deriveRequestExecutionBudget` binds the scope to the parent's real ledger, including pending
 * externally-counted bookings and the durable-spend observer, all of which must travel together.
 * A pending booking is a send already counted in the total and waiting for its reporter, and the
 * observer books by watching that same counter move (#4707) -- so a scope that spent the counter
 * without carrying the observer would move it without booking, and this combo's child sends
 * would go missing from the spend ledger. The reserve, alternate-target and transition ledgers
 * stay per-scope on purpose: a combo target's account failover is its own recovery decision,
 * while the request total still bounds every target together.
 */
export function deriveSendBudgetScope(
  parent: RequestExecutionBudget,
  policy: RequestExecutionBudgetPolicy,
): RequestExecutionBudget {
  return deriveRequestExecutionBudget(parent, policy);
}

/**
 * The ladder one combo target may run, expressed as an allowance on the request-wide counter.
 *
 * `used + COMBO_TARGET_BASE_SENDS` gives this target its own ladder from wherever the request
 * already stands, and the clamp holds back one send for each target still declared after it: a
 * first target that 5xx-streaks must not eat the send the last declared target is entitled to.
 * That guarantee is the difference between a per-target policy and a shared pool the first
 * target drains.
 */
export function comboTargetSendBudget(
  comboScope: RequestExecutionBudget,
  targetsDeclaredAfterThisOne: number,
): RequestExecutionBudget {
  const policy = comboScope.policy;
  const heldForLaterTargets = Math.max(0, targetsDeclaredAfterThisOne);
  const ceiling = Math.max(1, policy.maxTotalModelSends - heldForLaterTargets);
  return deriveSendBudgetScope(comboScope, {
    maxTotalModelSends: policy.maxTotalModelSends,
    baseSendAllowance: Math.min(ceiling, comboScope.used + COMBO_TARGET_BASE_SENDS),
    finalRecoveryAllowance: policy.finalRecoveryAllowance,
    // Within one target the account-move shape is unchanged: three same-account sends plus one
    // alternate is the recovery live traffic depends on, and a combo does not widen it.
    maxAlternateTargetSends: CODEX_TEXT_GUARDED_BUDGET_POLICY.maxAlternateTargetSends,
    maxTargetTransitions: CODEX_TEXT_GUARDED_BUDGET_POLICY.maxTargetTransitions,
  });
}

export interface JevComboChoice {
  pick: ComboPick;
  candidate: JevCandidate;
}

/** Enumerate this request's eligible targets without reserving another recovery pass. */
export function eligibleJevComboChoices(
  config: EpxConfig,
  comboId: string,
  eligible: (target: NonNullable<ReturnType<typeof getCombo>>["targets"][number]) => boolean,
  now: number,
  cooldownReprobeTargets?: ComboPick["cooldownReprobeTargets"],
): JevComboChoice[] {
  const combo = getCombo(config, comboId);
  if (!combo) return [];
  const excluded = new Set<string>();
  const choices: JevComboChoice[] = [];
  const reserved = cooldownReprobeTargets ? Object.entries(cooldownReprobeTargets) : undefined;
  while (excluded.size < combo.targets.length) {
    const pick = pickComboTarget(config, comboId, {
      exclude: excluded, eligible, now, allowCooldownReprobe: false, cooldownReprobeTargets: reserved,
    });
    if (!pick) break;
    const key = targetKey(pick.target);
    excluded.add(key);
    // The TypeSafe row owns a decision credential, not an inference transport.
    if (pick.target.provider === JEV_PROVIDER_ID) continue;
    const identity = jevChoiceEfforts(config, pick.target, combo.decisionQuotaSignals === true);
    if (!identity) continue;
    choices.push({
      pick: { ...pick, attempted: [key] },
      candidate: {
        key,
        provider: pick.target.provider,
        model: pick.target.model,
        ...identity,
        modelProfile: pick.target.modelProfile,
      },
    });
  }
  // #5691: the synchronous pick above does not defer emergency-only targets, so apply the
  // same rule here — withhold them from JEV while any normal target is offered, never when
  // they are all that remains.
  if (combo.cooldownWaitPolicy === "before-last-resort" && choices.some(choice => !choice.pick.target.lastResort)) {
    return choices.filter(choice => !choice.pick.target.lastResort);
  }
  return choices;
}

interface PreparedComboBody {
  body: unknown;
  unresolvedPrevious: boolean;
  inboundClientThreadId: string | undefined;
  strictReplay: boolean;
  comboReplaySnapshot: ComboRuntimeContext["comboReplaySnapshot"];
}

function prepareComboBodyAndReplay(
  req: Request,
  rawBody: unknown,
  config: EpxConfig,
  logCtx: RequestLogContext,
  options: HandleResponsesOptions & { translatorBudget: TranslatorBudget },
  replayPrincipal: { clientPrincipalId: string | undefined },
): PreparedComboBody | Response {
  const inboundClientThreadId = req.headers.get("x-codex-parent-thread-id")?.trim() || undefined;
  const inboundOwnThreadId = req.headers.get("thread-id")?.trim() || undefined;
  const strictReplay = options.plaintextV2Decision ?? isPlaintextV2AgentMessagesEnabled(config);
  const { replayOwnerKey } = selectResponseReplayOwner(strictReplay, replayPrincipal.clientPrincipalId, inboundOwnThreadId, options);
  let body = expandPreviousResponseInput(rawBody, strictReplay ? inboundOwnThreadId : inboundClientThreadId, replayOwnerKey);
  const replayFailure = previousResponseReplayFailure(body);
  if (replayFailure?.reason === "scope_mismatch") {
    console.warn("[easyproxy] refusing continuation because the client task scope does not match replay state");
  }
  if (replayFailure) {
    failLinkTurnExpansion(options.linkTurn, req, logCtx, body, replayFailure.reason);
    return formatErrorResponse(400, "previous_response_not_found", "Continuation state is unavailable or corrupt; resend the full conversation without previous_response_id.");
  }
  const expandedHygiene = sanitizeExpandedPreviousResponsePrefix(body, rawBody, previousResponseRestoredPrefixLength(body), config, logCtx, options.outboundPayloadHygieneApplied === true);
  if (expandedHygiene.blocked) return formatErrorResponse(400, "invalid_request_error", OUTBOUND_SECRET_BLOCKED_MESSAGE);
  body = expandedHygiene.body;
  const requestedPreviousId = typeof (rawBody as { previous_response_id?: unknown } | null)?.previous_response_id === "string"
    ? (rawBody as { previous_response_id: string }).previous_response_id
    : "";
  const unresolvedPrevious = requestedPreviousId.trim().length > 0 && body === rawBody;
  observeLinkTurnExpansion(options.linkTurn, req, logCtx, body,
    requestedPreviousId.trim().length > 0 ? (unresolvedPrevious ? "unexpanded" : "chained") : "none");
  if ((options.inboundWire ?? "responses") === "responses") {
    warnEagerCodexToolCatalog(body, req.headers, {
      surface: eagerCodexToolCatalogSurface(body, options.compactionRecoveryKind),
      replayPrefixLength: previousResponseRestoredPrefixLength(body),
      logicalRequest: logCtx,
    });
  }
  const comboReplaySnapshot: ComboRuntimeContext["comboReplaySnapshot"] = {
    sourceBody: body,
    previousResponseInputExpanded: body !== rawBody
      && typeof (body as { previous_response_id?: unknown }).previous_response_id === "string",
    providerContinuation: body !== rawBody && requestedPreviousId
      ? previousResponseProviderState(requestedPreviousId)
      : undefined,
    recoveredPlaintext: false,
  };
  return { body, unresolvedPrevious, inboundClientThreadId, strictReplay, comboReplaySnapshot };
}

async function evaluateComboCapability(params: {
  req: Request;
  body: unknown;
  combo: NonNullable<ReturnType<typeof getCombo>>;
  config: EpxConfig;
  logCtx: RequestLogContext;
  options: HandleResponsesOptions & { translatorBudget: TranslatorBudget };
  admissionSnapshot: ReturnType<typeof snapshotComboAdmission>;
  comboVisionSidecar: { settings: ReturnType<typeof snapshotComboAdmission>["vision"] };
  admissionScope: ReturnType<typeof resolveAdmissionModelScope>;
  unresolvedPrevious: boolean;
  capabilityCandidate: (target: NonNullable<ReturnType<typeof getCombo>>["targets"][number]) => boolean;
  unservableImageResponse: () => Response;
  warnComboImageOmission: () => void;
}) {
  const {
    req, body, combo, config, logCtx, options, admissionSnapshot, comboVisionSidecar,
    admissionScope, unresolvedPrevious, capabilityCandidate, unservableImageResponse, warnComboImageOmission,
  } = params;
  if (combo.imageInput === "disabled" && unresolvedPrevious) {
    markLinkTurnMissing(logCtx);
    return formatErrorResponse(
      400,
      "previous_response_not_found",
      "Continuation state is unavailable or corrupt; resend the full conversation without previous_response_id.",
    );
  }
  if (combo.imageInput === "disabled" && comboRequestHasImageInput(body)) {
    return formatErrorResponse(400, "invalid_request_error", "This combo does not accept image input");
  }
  const resolveCapabilityRoute = (target: Pick<(typeof combo.targets)[number], "provider" | "model">) => {
    try {
      const route = routeConcreteModel(config, `${target.provider}/${target.model}`);
      const provider = resolveWireProtocolOverride(route.providerName, route.modelId, route.provider, options.inboundWire);
      return { ...route, provider };
    } catch {
      return undefined;
    }
  };
  const capability = await comboCapabilityGate(
    {
      providers: admissionSnapshot.providers,
      customModels: admissionSnapshot.customModels,
      providerContextCaps: admissionSnapshot.providerContextCaps,
      visionSidecar: admissionSnapshot.vision,
    },
    combo,
    body,
    target => {
      const route = resolveCapabilityRoute(target);
      return route && {
        providerName: route.providerName,
        modelId: route.modelId,
        codexAccountId: route.codexAccountId,
        provider: snapshotComboAdmissionProvider(route.provider),
      };
    },
    (target, route, parsed) => capabilityCandidate(target)
      && (!admissionScope || !!route && routeAllowedByScope(admissionScope, route))
      && (options.anthropicHostedAdvisorSelection !== "selected" || !!route && admitsHostedAdvisor(
        route.provider, scopedAnthropicServerTools(admissionScope, route, options.anthropicServerTools), parsed?.context.tools,
      )),
    (route, parsed) => canDescribeComboImages(
      { config, req, options: { ...options, admissionScope, comboVisionSidecar } }, route, parsed),
  );
  if (capability.unservable === "audio") {
    return formatErrorResponse(400, "invalid_request_error", "No target of this combo can accept audio input");
  }
  if (capability.unservable && combo.onUnservable === "reject") {
    return capability.unservable === "context"
      ? formatErrorResponse(400, "invalid_request_error", "No target of this combo has a context window large enough for this request")
      : unservableImageResponse();
  }
  if (capability.unservable === "image") warnComboImageOmission();
  if (capability.unservable === "context") console.warn("[easyproxy] combo has no target whose context window fits; sending to the largest");
  return capability;
}

interface PreparedComboSetup {
  rt: ComboRuntimeContext;
  onlyMuseToolIncompatible: () => boolean;
  inboundClientThreadId: string | undefined;
  encryptedTaskRecoveryAdmitted: boolean;
  getRecoveryFailureReason: () => AgentTaskRecoveryFailureReason | undefined;
}

async function prepareComboRuntimeContext(
  req: Request,
  rawBody: unknown,
  comboId: string,
  config: EpxConfig,
  logCtx: RequestLogContext,
  options: HandleResponsesOptions & { translatorBudget: TranslatorBudget },
  requestDispatchers: ResponsesDispatchers,
): Promise<PreparedComboSetup | Response> {
  const clientModelLabel = options.clientModelLabel ?? clientFacingModelLabel(undefined);
  const responseModel = clientFacingModelText(clientModelLabel);
  const requestedModel = options.mainHardLockFallbackOverride?.sourceModel
    ?? (typeof (rawBody as { model?: unknown } | null)?.model === "string"
      ? (rawBody as { model: string }).model
      : `combo/${comboId}`);
  if (requestedModel !== responseModel) options = { ...options, clientResponseModelLabel: clientModelLabel };
  Object.assign(logCtx, {
    requestedModel: responseModel,
    model: responseModel,
    provider: "combo",
    comboId,
  });
  const combo = getCombo(config, comboId);
  if (!combo) return formatErrorResponse(404, "invalid_request_error", "Unknown combo");

  const admissionSnapshot = snapshotComboAdmission(config, comboId);
  const comboVisionSidecar = { settings: admissionSnapshot.vision };
  const liveConfig = advisorPlanRootConfig(config);
  const replayPrincipal = options.replayPrincipal
    ?? { clientPrincipalId: resolveContextPrincipal(req, config, options.admission) };
  const admissionScope = options.admissionScope ?? resolveAdmissionModelScope(config, options.admission);
  const currentAdmissionScope = () => intersectAdmissionModelScopes(admissionScope,
    resolveAdmissionModelScope(liveConfig, options.admission));
  const protocolLanes = createComboProtocolLanes({
    source: options.protocolSource,
    req,
    config,
    logCtx,
    admissionScope,
    droidDefaultEffort: options.droidDefaultEffort,
    comboId,
    targets: combo.targets,
  });
  const comboSendScope = isRequestExecutionBudget(options.sendBudget)
    ? deriveSendBudgetScope(options.sendBudget, comboExecutionBudgetPolicy(combo.targets.length))
    : undefined;

  const preparedBody = prepareComboBodyAndReplay(req, rawBody, config, logCtx, options, replayPrincipal);
  if (preparedBody instanceof Response) return preparedBody;
  const { body, unresolvedPrevious, inboundClientThreadId, strictReplay, comboReplaySnapshot } = preparedBody;

  const maySpendOnTarget = (target: (typeof combo.targets)[number]): boolean =>
    !target.metered || admissionMayUseMeteredComboTargets(liveConfig, options.admission, liveConfig.combos?.[comboId]);
  const mayUseTarget = (target: (typeof combo.targets)[number]): boolean =>
    maySpendOnTarget(target) && (combo.strategy !== "jev" || target.provider !== JEV_PROVIDER_ID);

  const reasoningReplayConversationId = reasoningReplayConversationIdFromResponsesRequest({
    clientThreadId: inboundClientThreadId,
    threadIdHeader: req.headers.get("thread-id"),
    sessionIdHeader: sessionIdHeaderFromRequest(req.headers),
  });
  const reasoningReplayEligible = (target: (typeof combo.targets)[number]): boolean => {
    try {
      const route = routeConcreteModel(config, `${target.provider}/${target.model}`);
      return !mandatoryResponsesReasoningReplayUnavailable({
        body,
        clientThreadId: reasoningReplayConversationId,
        clientPrincipalId: replayPrincipal.clientPrincipalId,
        providerName: route.providerName,
        provider: route.provider,
        adapterName: route.provider.adapter,
        modelId: route.modelId,
      });
    } catch {
      return true;
    }
  };

  const unreadableEncryptedAgentTask = hasUnreadableEncryptedAgentTask(
    (body as { input?: unknown } | undefined)?.input,
  );
  const canDecryptUnreadableAgentTask = (target: (typeof combo.targets)[number]): boolean => {
    const provider = config.providers[target.provider];
    if (!provider || provider.disabled === true) return false;
    try {
      const route = routeConcreteModel(config, `${target.provider}/${target.model}`);
      return isCanonicalOpenAiForwardProvider(route.provider);
    } catch {
      return false;
    }
  };
  let comboPayloadReadable = false;
  const payloadEligible = (target: (typeof combo.targets)[number]): boolean =>
    comboPayloadReadable || !unreadableEncryptedAgentTask || canDecryptUnreadableAgentTask(target);

  const museToolEligible = (target: (typeof combo.targets)[number]): boolean => {
    if (!hasMandatoryToolChoice(body)) return true;
    try {
      const selector = `${target.provider}/${target.model}`;
      const { fastRow, effortRow } = parseSyntheticRowId(selector, config);
      const route = routeConcreteModel(config, fastRow?.baseId ?? effortRow?.baseId ?? selector);
      const modelId = resolveOpenAiVirtualModel(route.providerName, route.modelId)?.wireModelId ?? route.modelId;
      const inboundWire = options.inboundWire ?? "responses";
      const policy = captureRouteStaticPolicy(route.providerName, modelId, route.provider,
        route.staticPolicy.effectiveAlias, inboundWire);
      const provider = resolveWireProtocolOverride(route.providerName, modelId, route.provider, inboundWire, policy);
      if (route.providerName === "github-copilot" && provider.authMode !== "forward") return true;
      return provider.adapter === "openai-chat"
        ? chatCanPreserveMandatoryToolChoice(body, provider, modelId)
        : provider.adapter !== "openai-responses"
          || !isMetaAiResponsesDestination(buildResponsesTransport(provider, { headers: req.headers }).url);
    } catch {
      return true;
    }
  };
  const onlyMuseToolIncompatible = (): boolean => {
    const enabled = combo.targets.filter(target => config.providers[target.provider]?.disabled !== true);
    return enabled.length > 0 && enabled.every(target => !museToolEligible(target));
  };
  const unsupportedToolChoice = (attempted: number) => comboUnavailableDiagnostics(combo.targets.length, attempted,
    combo.targets.map(target => comboTargetUnavailableCause(config, comboId, target, museToolEligible) ?? "unsupported"));
  const capabilityCandidate = (target: (typeof combo.targets)[number]): boolean =>
    mayUseTarget(target) && museToolEligible(target) && reasoningReplayEligible(target) && (protocolLanes?.pickable(target) ?? true);
  const unservableImageResponse = (): Response =>
    markProxyError(formatErrorResponse(400, "invalid_request_error", "No target of this combo can accept image input"));
  const warnComboImageOmission = (): void =>
    console.warn("[easyproxy] combo has no image-capable target; images will be omitted");
  const capability = await evaluateComboCapability({
    req,
    body,
    combo,
    config,
    logCtx,
    options,
    admissionSnapshot,
    comboVisionSidecar,
    admissionScope,
    unresolvedPrevious,
    capabilityCandidate,
    unservableImageResponse,
    warnComboImageOmission,
  });
  if (capability instanceof Response) return capability;

  const state: ComboFailureState = {
    lastFailure: null,
    comboTargetsDispatched: 0,
    lastFailedChildLog: undefined,
    lastFailedTarget: undefined,
    lastFailedRetryAfter: undefined,
    lastFailureClassifiesOverflow: false,
    zeroOutputLimitFailure: undefined,
    lastFailureUpstreamCode: undefined,
    localAdmissionRefusals: [],
    toolChoiceRefusalsOnly: undefined,
    quotaFailure: undefined,
    quotaFailedChildLog: undefined,
    contextFailure: undefined,
    xaiPrivacyFailure: undefined,
    storedPool401ReplayDispatched: false,
    omittingImages: capability.unservable === "image",
    visionRejectedTargets: new Set<string>(),
  };

  const useImageDegradation = (target: (typeof combo.targets)[number]): boolean =>
    payloadEligible(target) && capabilityCandidate(target) && capability.imageDegradationEligible(target);
  const recoveryEligible = (target: (typeof combo.targets)[number]): boolean =>
    capabilityCandidate(target) && (state.omittingImages && capability.unservable !== "image"
      ? capability.imageDegradationEligible(target)
      : !state.visionRejectedTargets.has(targetKey(target)) && capability.eligible(target));
  const targetEligible = (target: (typeof combo.targets)[number]): boolean =>
    payloadEligible(target) && recoveryEligible(target);
  const onlyReplayIncompatibleTargetsRemain = (excluded: Iterable<string> = []): boolean => {
    const excludedKeys = new Set(excluded);
    const remaining = combo.targets.filter(target => {
      const provider = config.providers[target.provider];
      return provider?.disabled !== true
        && !excludedKeys.has(targetKey(target))
        && payloadEligible(target);
    });
    return remaining.length > 0 && remaining.every(target => !reasoningReplayEligible(target));
  };

  let encryptedTaskRecoveryAttempted = false;
  let recoveryFailureReason: AgentTaskRecoveryFailureReason | undefined;
  const recovery = agentTaskRecoveryConfig(config);
  const encryptedTaskRecoveryAdmitted = (options.inboundWire ?? "responses") === "responses"
    && isThreadSpawnRequest(req.headers) && !!recovery && !options.comboAttempt;
  const recoverUnreadableEncryptedTask = async (): Promise<boolean> => {
    if (encryptedTaskRecoveryAttempted) return false;
    encryptedTaskRecoveryAttempted = true;
    if (!encryptedTaskRecoveryAdmitted || !recovery) {
      discardEncryptedAgentTaskRecovery(req, (body as { input?: unknown } | undefined)?.input, config, { parentThreadId: inboundClientThreadId });
      return false;
    }
    let recovered = false;
    try {
      const result = await recoverEncryptedAgentTaskWithResult(
        req, (body as { input?: unknown } | undefined)?.input, recovery, config,
        { parentThreadId: inboundClientThreadId, abortSignal: options.abortSignal },
      );
      recovered = result.recovered;
      recoveryFailureReason = result.recovered ? undefined : result.reason;
    } catch {
      recovered = false;
      recoveryFailureReason = undefined;
    }
    if (!recovered || hasUnreadableEncryptedAgentTask((body as { input?: unknown } | undefined)?.input)) {
      discardEncryptedAgentTaskRecovery(req, (body as { input?: unknown } | undefined)?.input, config, { parentThreadId: inboundClientThreadId });
      return false;
    }
    comboPayloadReadable = true;
    comboReplaySnapshot.recoveredPlaintext = true;
    return true;
  };

  const pickWithWait: ComboRuntimeContext["pickWithWait"] = pickOptions => pickComboTargetWithWait(config, comboId, {
    ...pickOptions,
    eligible: target => maySpendOnTarget(target) && (pickOptions.eligible?.(target) ?? true),
    waitForCooldownMs: combo.waitForCooldownMs,
    abortSignal: options.abortSignal,
  });

  const jevPin = options.compactionRoutingOverride || options.mainHardLockFallbackOverride
    ? undefined
    : jevSessionPinScope({ combo, comboId, admission: options.admission, lane: sessionLaneIdFromRequest(req.headers) });

  const originalReasoning = body && typeof body === "object" && !Array.isArray(body)
    ? (body as { reasoning?: unknown }).reasoning
    : undefined;
  const originalRequestedEffortValue = originalReasoning && typeof originalReasoning === "object" && !Array.isArray(originalReasoning)
    ? (originalReasoning as { effort?: unknown }).effort
    : undefined;
  const originalRequestedEffort = typeof originalRequestedEffortValue === "string"
    && isDeclaredReasoningEffort(originalRequestedEffortValue)
    ? originalRequestedEffortValue
    : undefined;
  const wantsStream = (rawBody as { stream?: unknown } | null)?.stream === true
    || (body as { stream?: unknown } | null)?.stream === true;

  const rt: ComboRuntimeContext = {
    req,
    rawBody,
    body,
    comboId,
    combo,
    config,
    logCtx,
    options,
    requestDispatchers,
    clientModelLabel,
    responseModel,
    requestedModel,
    admissionSnapshot,
    comboVisionSidecar,
    replayPrincipal,
    strictReplay,
    currentAdmissionScope,
    protocolLanes,
    comboSendScope,
    comboReplaySnapshot,
    capability,
    jevPin,
    originalRequestedEffort,
    wantsStream,
    unreadableEncryptedAgentTask,
    isComboPayloadReadable: () => comboPayloadReadable,
    maySpendOnTarget,
    targetEligible,
    recoveryEligible,
    useImageDegradation,
    onlyReplayIncompatibleTargetsRemain,
    unsupportedToolChoice,
    unservableImageResponse,
    warnComboImageOmission,
    recoverUnreadableEncryptedTask,
    pickWithWait,
    quotaCooldownSnapshot: snapshotComboQuotaCooldowns(config, comboId),
    state,
  };
  return {
    rt,
    onlyMuseToolIncompatible,
    inboundClientThreadId,
    encryptedTaskRecoveryAdmitted,
    getRecoveryFailureReason: () => recoveryFailureReason,
  };
}

interface InitialComboSelection {
  pick: ComboPick;
  jevDecision: JevDecision | undefined;
  failedPinEffortDecision: JevDecision | undefined;
  toolLoopTurnEffort: ComboTurnEffort | undefined;
  pendingHopCommit: (() => void) | undefined;
}

async function selectInitialComboPick(setup: PreparedComboSetup): Promise<InitialComboSelection | Response> {
  const { rt, onlyMuseToolIncompatible, inboundClientThreadId, encryptedTaskRecoveryAdmitted, getRecoveryFailureReason } = setup;
  const { req, body, comboId, combo, config, logCtx, options, responseModel, requestedModel } = rt;
  const initialNow = Date.now();
  const toolLoopPin = options.compactionRoutingOverride || options.mainHardLockFallbackOverride
    ? undefined
    : toolLoopPinnedPick({
        config,
        comboId,
        lane: sessionLaneIdFromRequest(req.headers),
        body,
        eligible: target => rt.maySpendOnTarget(target) && rt.targetEligible(target),
        now: initialNow,
      });
  let pick = toolLoopPin ?? await rt.pickWithWait({ eligible: rt.targetEligible, now: initialNow });
  let toolLoopTurnEffort: ComboTurnEffort | undefined;
  if (toolLoopPin && combo.strategy === "jev" && combo.jevEffortMode !== "client") {
    const carried = recallComboTurnEffortForLane(sessionLaneIdFromRequest(req.headers), comboId, toolLoopPin.target);
    const offered = carried ? jevChoiceEfforts(config, toolLoopPin.target, false)?.reasoningEfforts : undefined;
    if (carried && offered && (carried.effort === null ? offered.length === 0 : offered.includes(carried.effort))) {
      toolLoopTurnEffort = carried;
    }
  }

  if (rt.unreadableEncryptedAgentTask && !pick) {
    pick = await rt.pickWithWait({
      eligible: rt.recoveryEligible,
      allowCooldownReprobe: encryptedTaskRecoveryAdmitted,
      now: initialNow,
    });
    if (!pick) {
      discardEncryptedAgentTaskRecovery(req, (body as { input?: unknown } | undefined)?.input, config, { parentThreadId: inboundClientThreadId });
      if (!options.abortSignal?.aborted && onlyMuseToolIncompatible()) {
        return comboUnavailableResponse("No available targets for combo; targets cannot preserve mandatory tool_choice",
          { diagnostics: rt.unsupportedToolChoice(0) });
      }
      return options.abortSignal?.aborted
        ? clientCancelledResponse()
        : comboUnavailable(comboId, undefined, comboExclusion(config, comboId, rt.recoveryEligible));
    }
    if (!(await rt.recoverUnreadableEncryptedTask())) {
      return options.abortSignal?.aborted
        ? clientCancelledResponse()
        : unreadableEncryptedAgentTaskResponse(getRecoveryFailureReason());
    }
  }

  if (!pick) {
    const protocolRefusal = rt.protocolLanes?.refusal();
    if (protocolRefusal) return protocolRefusal;
    if (rt.onlyReplayIncompatibleTargetsRemain()) return targetIncompatibleResponse();
    if (!options.abortSignal?.aborted && onlyMuseToolIncompatible()) {
      return comboUnavailableResponse("No available targets for combo; targets cannot preserve mandatory tool_choice",
        { diagnostics: rt.unsupportedToolChoice(0) });
    }
    return options.abortSignal?.aborted
      ? clientCancelledResponse()
      : comboUnavailable(comboId, undefined, comboExclusion(config, comboId, rt.targetEligible));
  }

  const primaryTarget = combo.targets[0];
  let pendingHopCommit: (() => void) | undefined;
  if (!toolLoopPin && (combo.strategy ?? "failover") === "failover" && primaryTarget
    && targetKey(primaryTarget) !== targetKey(pick.target)) {
    const primaryCooling = isComboTargetInCooldown(comboId, primaryTarget, initialNow);
    const proactive = guardFallbackHop(config, {
      site: "combo",
      route: `combo/${comboId}`,
      aliases: [requestedModel],
      from: resolvedComboDestination(config, primaryTarget),
      to: resolvedComboDestination(config, pick.target),
      trigger: primaryCooling ? "cooldown" : comboTargetSkipTrigger(config, primaryTarget, initialNow),
      admission: options.admission,
      retryAfter: primaryCooling ? comboCooldownRetryAfterSeconds(comboId, initialNow) ?? null : null,
      now: initialNow,
    });
    if (!proactive.ok) return proactive.response;
    pendingHopCommit = proactive.commit;
  }

  let jevDecision: JevDecision | undefined;
  let failedPinEffortDecision: JevDecision | undefined;
  if (combo.strategy === "jev" && !toolLoopPin) {
    const jevSelection = await resolveJevComboSelection(rt, pick);
    if (jevSelection instanceof Response) return jevSelection;
    pick = jevSelection.pick;
    jevDecision = jevSelection.jevDecision;
    failedPinEffortDecision = jevSelection.failedPinEffortDecision;
  }

  const decision = comboRouteDecisionTrace(config, comboId, pick, responseModel);
  const selectedReason = options.memoryModelPhase
    ? memoryModelRouteReason(options.memoryModelPhase)
    : toolLoopPin ? COMBO_TOOL_LOOP_PIN_REASON : jevDecision?.pinned ? JEV_SESSION_PIN_ROUTE_REASON : undefined;
  logCtx.routeDecision = selectedReason
    ? { ...decision, selected: { ...decision.selected, reason: selectedReason } }
    : decision;

  return { pick, jevDecision, failedPinEffortDecision, toolLoopTurnEffort, pendingHopCommit };
}

async function runComboTargetLoop(
  rt: ComboRuntimeContext,
  initial: InitialComboSelection,
): Promise<Response> {
  const { req, rawBody, body, comboId, combo, config, logCtx, options, clientModelLabel, responseModel, requestedModel, state } = rt;
  let pick: ComboPick | null = initial.pick;
  let { jevDecision, failedPinEffortDecision, toolLoopTurnEffort, pendingHopCommit } = initial;

  const callerBudget = isPlainObject(body) ? body.max_output_tokens : undefined;
  const callerOutputCeilingTokens = logCtx.spendOutputCeilingTokens
    ?? (typeof callerBudget === "number" && Number.isFinite(callerBudget) && callerBudget > 0
      ? Math.trunc(callerBudget) : undefined);

  while (pick) {
    if (options.abortSignal?.aborted) return clientCancelledResponse();
    const firstComboTarget = state.comboTargetsDispatched === 0;
    const targetRoute = routeConcreteModel(config, `${pick.target.provider}/${pick.target.model}`);
    const dispatchScope = rt.currentAdmissionScope();
    const scopeAllowed = routeAllowedByScope(dispatchScope, targetRoute);
    if (!scopeAllowed || !rt.maySpendOnTarget(pick.target)) {
      const skipped: ComboPick = pick;
      pick = await rt.pickWithWait({
        exclude: skipped.attempted,
        eligible: rt.targetEligible,
        allowCooldownReprobe: false,
        cooldownReprobeTargets: Object.entries(skipped.cooldownReprobeTargets ?? {}),
      });
      if (options.abortSignal?.aborted) return clientCancelledResponse();
      if (!pick) {
        if (!scopeAllowed) {
          return admissionModelDeniedResponse(projectAdmissionModelDeniedLog(
            new AdmissionModelDeniedError(clientModelLabel, targetRoute), logCtx));
        }
        return state.lastFailure ? buildExhaustedComboFailureResponse(rt) : comboUnavailable(comboId);
      }
      jevDecision = undefined;
      toolLoopTurnEffort = undefined;
      continue;
    }

    if (firstComboTarget && options.mainHardLockFallbackOverride) {
      const hop = guardFallbackHop(config, {
        site: "combo",
        route: `combo/${comboId}`,
        aliases: [requestedModel],
        from: { provider: OPENAI_CODEX_PROVIDER_ID, model: options.mainHardLockFallbackOverride.sourceModel },
        to: { provider: targetRoute.providerName, model: targetRoute.modelId },
        trigger: "hard_lock",
        admission: options.admission,
      });
      if (!hop.ok) return hop.response;
      const declaredCommit = pendingHopCommit;
      pendingHopCommit = declaredCommit ? () => { declaredCommit(); hop.commit(); } : hop.commit;
    }
    if (!firstComboTarget && state.lastFailure && state.lastFailedTarget) {
      const hop = guardFallbackHop(config, {
        site: "combo",
        route: `combo/${comboId}`,
        aliases: [requestedModel],
        from: state.lastFailedTarget,
        to: { provider: targetRoute.providerName, model: targetRoute.modelId },
        trigger: fallbackTriggerForStatus(state.lastFailure.status),
        admission: options.admission,
        failureStatus: state.lastFailure.status,
        retryAfter: state.lastFailedRetryAfter ?? null,
      });
      if (!hop.ok) {
        if (state.lastFailedChildLog) adoptFailedComboChildLog(rt, state.lastFailedChildLog);
        return hop.response;
      }
      pendingHopCommit = hop.commit;
    }

    logCtx.spendPoolId = targetRoute.providerName;
    const spendProvider = resolveWireProtocolOverride(targetRoute.providerName, targetRoute.modelId,
      targetRoute.provider, options.inboundWire ?? "responses", targetRoute.staticPolicy);
    const outputBudget = effectiveAzureOutputBudget(spendProvider, callerBudget);
    if (outputBudget !== callerBudget && typeof outputBudget === "number" && outputBudget > 0) {
      logCtx.spendOutputCeilingTokens = Math.trunc(outputBudget);
    } else if (callerOutputCeilingTokens === undefined) {
      delete logCtx.spendOutputCeilingTokens;
    } else {
      logCtx.spendOutputCeilingTokens = callerOutputCeilingTokens;
    }
    const budgetHoldRefusal = await reservePreDispatchApiKeyHold({
      req, config, logCtx, providerName: targetRoute.providerName, modelId: targetRoute.modelId,
      maxOutputTokens: callerOutputCeilingTokens, anthropicSurface: options.inboundWire === "anthropic",
      upstreamAttempted: state.comboTargetsDispatched > 0,
    });
    if (budgetHoldRefusal) return budgetHoldRefusal;

    const targetSendBudget = rt.comboSendScope
      ? comboTargetSendBudget(rt.comboSendScope, combo.targets.length - 1 - state.comboTargetsDispatched)
      : options.sendBudget;
    const hopDecision = rt.comboSendScope?.reserveDispatch({
      sendClass: firstComboTarget ? "initial" : "combo-failover",
      targetKey: `${pick.target.provider}/${pick.target.model}`,
      countedExternally: true,
    });
    if (hopDecision && !hopDecision.allowed && firstComboTarget) {
      return formatErrorResponse(429, SEND_BUDGET_EXHAUSTED_CODE, "request send budget exhausted before combo dispatch");
    }
    if (hopDecision && !hopDecision.allowed) {
      return buildExhaustedComboFailureResponse(rt);
    }
    pendingHopCommit?.();
    pendingHopCommit = undefined;
    const initialSend = hopDecision?.allowed ? { permit: hopDecision.permit, producerOwned: false } : undefined;
    try {
      const outcome = await dispatchSingleComboTargetAttempt(rt, {
        pick,
        firstComboTarget,
        targetRoute,
        dispatchScope,
        targetSendBudget,
        hopDecision,
        initialSend,
        jevDecision,
        failedPinEffortDecision,
        toolLoopTurnEffort,
      });
      if (outcome.kind === "return") return outcome.response;
      pick = outcome.pick;
    } finally {
      if (!initialSend?.producerOwned) initialSend?.permit.release();
    }
  }

  const failure = buildExhaustedComboFailureResponse(rt, true);
  if (failure === state.lastFailure && state.lastFailure?.status === 413 && state.lastFailureClassifiesOverflow) {
    if (state.localAdmissionRefusals?.length) logCtx.errorCode = "input_admission_refused";
    const localMessage = state.localAdmissionRefusals?.length
      ? `easyproxy refused this turn locally; nothing was sent upstream. No target of this combo `
        + `that was tried can fit its input: ${state.localAdmissionRefusals.join(" ")} Compact the conversation before retrying.`
      : undefined;
    return (rawBody as { stream?: unknown } | null)?.stream === true
      ? streamingContextOverflowResponse(responseModel, options.translatorBudget, localMessage)
      : jsonContextOverflowResponse(localMessage);
  }
  return failure;
}

/** Dispatch a Responses combo within its shared send budget and preserve terminal child failures. */
export async function executeComboResponses(
  req: Request,
  rawBody: unknown,
  comboId: string,
  config: EpxConfig,
  logCtx: RequestLogContext,
  options: HandleResponsesOptions & { translatorBudget: TranslatorBudget },
  requestDispatchers: ResponsesDispatchers,
): Promise<Response> {
  const setup = await prepareComboRuntimeContext(req, rawBody, comboId, config, logCtx, options, requestDispatchers);
  if (setup instanceof Response) return setup;
  const initial = await selectInitialComboPick(setup);
  if (initial instanceof Response) return initial;
  return runComboTargetLoop(setup.rt, initial);
}
