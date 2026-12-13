import { comboLogLabel, comboTargetLogLabel } from "../../combos/resolve";
import { carryLocalFailureState, projectLocalModelRefusalLog, upstreamErrorIsLocal } from "../request-log-failure-detail";
import { carryProxyErrorContext, hasProxyErrorMessage, isPausedTurn, markProxyError, rememberPausedTurn } from "../../lib/client-error-body";
import { isXaiPrivacyModeRefusal } from "../../providers/xai-privacy-mode";
import { classifyUpstreamCondition } from "../../lib/upstream-condition";
import { resolveOutputCeiling } from "./input-admission";
import { isComboVisionDescriptionRefusal, isPolicyCandidateRefusal, isMandatoryToolChoiceRefusal } from "./policy-request-scope";
import { isCodexAccountCooldownResponse } from "../../codex/account-cooldown-response";
import { isDefiniteContextOverflow, type CodexAccountModelRefusal } from "../../combos/failover";
import { isCodexReasoningEffort, resolveEffortAtOrBelow } from "../../reasoning-effort";
import { routeAllowedByScope, type resolveAdmissionModelScope } from "../admission-model-scope";
import { recordAttemptRequestedEffort, beginRequestAttempt, sealRequestAttemptIdentity, finishRequestAttempt, type RequestLogContext } from "../request-log";
import { bindLinkTurnChild } from "../link-turn";
import type { RequestExecutionBudget, SingleUseDispatchPermit } from "../../lib/request-execution-budget";
import type { EpxComboDefaultEffort, EpxConfig, EpxUsage } from "../../types";
import type { HandleResponsesOptions, ResponsesDispatchers, ConsumedComboFailure } from "./core-options";
import type { TranslatorBudget } from "../../lib/translator-budget";
import {
  getCombo,
  pickComboTarget,
  targetKey,
  concreteComboRequestBody,
  isComboTargetInCooldown,
  comboExclusion,
  comboUnavailableDiagnostics,
  noteComboSuccess,
  settleComboReprobeSuccess,
  comboFailureDecision,
  advanceComboAfterFailure,
  comboFailureCooldownScope,
  JEV_PROVIDER_ID,
  jevDecisionBackendFor,
  resolveJevComboDecision,
  type ComboPick,
  type JevCandidate,
  type JevDecision,
  type snapshotComboQuotaCooldowns,
} from "../../combos";
import { formatErrorResponse, type ResponsesTerminalStatus } from "../../bridge";
import { clampComboCallerEffort, type comboCapabilityGate } from "../../combos/request-capability";
import { comboAdvertisesEffortUnion } from "../../combos/capability-policy";
import { requestStartComboConfig, type snapshotComboAdmission } from "./combo-admission-snapshot";
import { routeConcreteModel } from "../../router";
import { poolAccountProviderLabel, baseProviderLabel } from "../../providers/label";
import { isCanonicalOpenAiForwardProvider } from "../../providers/openai-tiers";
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
import { supportedLadderFor } from "../effort-policy";
import { jevChoiceEfforts } from "./jev-combo-choice";
import { applyDroidResponsesReasoningDefault } from "../droid-reasoning-default";
import { isPlainObject } from "../../lib/plain-data";
import {
  clientCancelledResponse,
  comboUnavailable,
  comboUnavailableResponse,
  targetIncompatibleResponse,
} from "./core-errors";
import {
  buildComboChildHeaders,
  createChildPassthroughCallbackGate,
  consumeComboFailure,
  isLateAttributionRefusal,
} from "./core-combo-failure";
import { linkRequestSessionLane, sessionLaneIdFromRequest } from "../request-log-conversation";
import type { CodexAuthContext } from "../../codex/auth-context";
import { sealedCredentialRefusals } from "../request-log-attempt-recovery";
import { rememberComboForLane, type ComboTurnEffort } from "./combo-session-recall";
import type { jevSessionPinScope } from "./jev-session-pin";
import { runTurnAdapterSseResponses } from "./core-lifetime";
import { normalizePersistedJevDecision } from "../../usage/jev-stats";
import {
  isNativePassthroughSseResponse,
  isEagerRelaySseResponse,
  markNativePassthroughSseResponse,
  markEagerRelaySseResponse,
} from "../relay";
import { preflightComboStreamResponse } from "./combo-stream-preflight";
import { requiredToolContractOf } from "./combo-required-tool-contract";
import {
  streamingContextOverflowResponse,
  jsonContextOverflowResponse,
  lateAttributionLimitResponse,
  jsonIncompleteResponse,
  streamingIncompleteResponse,
} from "./context-overflow";
import { isReplayRefusalResponse, settleOperatorReplacement, UPSTREAM_RESET_REPLAY_REFUSED_CODE } from "../../lib/upstream-retry";
import { attributeFinalRequest } from "../request-log-failure-attribution";
import { dispatchNativeComboChild, type createComboProtocolLanes } from "./core-combo-native";
import { createJevModelInvoker } from "./jev-model-invoke";
import { comboRequestedEffortLabel } from "./combo-requested-effort";
import { clientWireOf } from "../inference/client-wire";
import { attachParsedRequestBody } from "../request-decompress";
import type { ClientFacingModelLabel } from "../../lib/error-destination";
import { buildFailedComboPick, dispatchComboChildWithOptionalHedge, resolvedComboDestination, wrapSecondaryCallbackGate } from "./core-combo-hedge";
import { cooledGenericOAuthAccountLabel, creditRefusedAnthropicAccountLabel } from "./core-combo-pool-account";
import { releaseCircuitProbeLease } from "../../routing/circuit-breaker";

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

type ComboDefinition = NonNullable<ReturnType<typeof getCombo>>;
type ComboTarget = ComboDefinition["targets"][number];
type AdmissionScope = ReturnType<typeof resolveAdmissionModelScope>;
type ComboCapabilityResult = Exclude<Awaited<ReturnType<typeof comboCapabilityGate>>, Response>;
type ComboAdmissionSnapshot = ReturnType<typeof snapshotComboAdmission>;
type ComboProtocolLanes = ReturnType<typeof createComboProtocolLanes>;
type JevPinHandle = ReturnType<typeof jevSessionPinScope>;
type PickWithWaitFn = (pickOptions: {
  exclude?: Iterable<string>;
  eligible?: (target: ComboTarget) => boolean;
  allowCooldownReprobe?: boolean;
  cooldownReprobeTargets?: Iterable<readonly [string, number]>;
  now?: number;
}) => Promise<ComboPick | null>;

export interface ComboFailureState {
  lastFailure: Response | null;
  comboTargetsDispatched: number;
  lastFailedChildLog: RequestLogContext | undefined;
  lastFailedTarget: { provider: string; model: string } | undefined;
  lastFailedRetryAfter: string | undefined;
  lastFailureClassifiesOverflow: boolean;
  zeroOutputLimitFailure: { childLog: RequestLogContext; usage?: EpxUsage } | undefined;
  lastFailureUpstreamCode: string | undefined;
  localAdmissionRefusals: string[] | undefined;
  toolChoiceRefusalsOnly: boolean | undefined;
  quotaFailure: Response | undefined;
  quotaFailedChildLog: RequestLogContext | undefined;
  contextFailure: { response: Response; childLog: RequestLogContext } | undefined;
  xaiPrivacyFailure: { response: Response; childLog: RequestLogContext } | undefined;
  storedPool401ReplayDispatched: boolean;
  omittingImages: boolean;
  visionRejectedTargets: Set<string>;
}

export interface ComboRuntimeContext {
  req: Request;
  rawBody: unknown;
  body: unknown;
  comboId: string;
  combo: ComboDefinition;
  config: EpxConfig;
  logCtx: RequestLogContext;
  options: HandleResponsesOptions & { translatorBudget: TranslatorBudget };
  requestDispatchers: ResponsesDispatchers;
  clientModelLabel: ClientFacingModelLabel;
  responseModel: string;
  requestedModel: string;
  admissionSnapshot: ComboAdmissionSnapshot;
  comboVisionSidecar: { settings: ComboAdmissionSnapshot["vision"] };
  replayPrincipal: { clientPrincipalId: string | undefined };
  strictReplay: boolean;
  currentAdmissionScope: () => AdmissionScope;
  protocolLanes: ComboProtocolLanes;
  comboSendScope: RequestExecutionBudget | undefined;
  comboReplaySnapshot: {
    sourceBody: unknown;
    previousResponseInputExpanded: boolean;
    providerContinuation: ReturnType<typeof import("../../responses/state").previousResponseProviderState>;
    recoveredPlaintext: boolean;
  };
  capability: ComboCapabilityResult;
  jevPin: JevPinHandle;
  originalRequestedEffort: string | undefined;
  wantsStream: boolean;
  unreadableEncryptedAgentTask: boolean;
  isComboPayloadReadable: () => boolean;
  maySpendOnTarget: (target: ComboTarget) => boolean;
  targetEligible: (target: ComboTarget) => boolean;
  recoveryEligible: (target: ComboTarget) => boolean;
  useImageDegradation: (target: ComboTarget) => boolean;
  onlyReplayIncompatibleTargetsRemain: (excluded?: Iterable<string>) => boolean;
  unsupportedToolChoice: (attempted: number) => ReturnType<typeof comboUnavailableDiagnostics>;
  unservableImageResponse: () => Response;
  warnComboImageOmission: () => void;
  recoverUnreadableEncryptedTask: () => Promise<boolean>;
  pickWithWait: PickWithWaitFn;
  quotaCooldownSnapshot: ReturnType<typeof snapshotComboQuotaCooldowns>;
  state: ComboFailureState;
}

export function adoptFailedComboChildLog(rt: ComboRuntimeContext, childLog: RequestLogContext): void {
  const { logCtx, options, comboId, responseModel, requestedModel, clientModelLabel } = rt;
  if (childLog.activeAttempt) {
    attributeFinalRequest({
      status: childLog.activeAttempt.status,
      terminalSource: childLog.terminalSource,
      transportPhase: childLog.transportPhase,
      causeHint: childLog.causeHint,
      outputObserved: childLog.firstOutputMs !== undefined,
      locallyAnswered: childLog.localTerminalReason !== undefined,
      attempt: childLog.activeAttempt,
    });
  }
  carryProxyErrorContext(childLog, logCtx);
  Object.assign(logCtx, childLog, {
    client: logCtx.client,
    requestedModel: responseModel,
    model: responseModel,
    provider: "combo",
    comboId,
    routeDecision: logCtx.routeDecision,
    attempts: logCtx.attempts,
    activeAttempt: undefined,
    activeAttemptStartedAt: undefined,
  });
  carryLocalFailureState(childLog, logCtx);
  if (requestedModel !== responseModel) {
    projectLocalModelRefusalLog(logCtx, clientModelLabel);
    logCtx.model = responseModel;
    logCtx.requestedModel = responseModel;
    if (options.clientModelLabel) logCtx.jevDecision = undefined;
  }
}

export async function resolveJevComboSelection(
  rt: ComboRuntimeContext,
  initialPick: ComboPick,
): Promise<{ pick: ComboPick; jevDecision: JevDecision; failedPinEffortDecision: JevDecision | undefined } | Response> {
  const { req, body, comboId, combo, config, logCtx, options, requestDispatchers, responseModel, requestedModel, admissionSnapshot, jevPin } = rt;
  const spendAllowed = (scope: AdmissionScope) => (target: ComboTarget): boolean => {
    if (!rt.maySpendOnTarget(target)) return false;
    if (!scope) return true;
    try {
      return routeAllowedByScope(scope, routeConcreteModel(config, `${target.provider}/${target.model}`));
    } catch {
      return false;
    }
  };
  const decisionScope = rt.currentAdmissionScope();
  const choices = eligibleJevComboChoices(
    config,
    comboId,
    target => rt.targetEligible(target) && spendAllowed(decisionScope)(target),
    Date.now(),
    initialPick.cooldownReprobeTargets,
  );
  const first = choices[0];
  if (!first) {
    return comboUnavailable(comboId, undefined, comboExclusion(config, comboId, target =>
      rt.targetEligible(target) && target.provider !== JEV_PROVIDER_ID && jevChoiceEfforts(config, target, false) !== undefined));
  }
  const fallbackFor = (choice: JevComboChoice): Pick<JevDecision, "targetKey" | "effort"> => {
    const effort = resolveEffortAtOrBelow("medium", choice.candidate.reasoningEfforts);
    return {
      targetKey: choice.candidate.key,
      effort: effort && isCodexReasoningEffort(effort) ? effort as EpxComboDefaultEffort : null,
    };
  };
  const fallback = fallbackFor(first);
  const decisionStartedAt = Date.now();
  const pinReuse = jevPin?.reuse(
    choices.map(choice => choice.candidate),
    combo.decisionQuotaSignals === true ? { config, tiers: combo.decisionQuotaTiers } : undefined,
  );
  const decide = (candidates: JevCandidate[], fallbackDecision: Pick<JevDecision, "targetKey" | "effort">) =>
    resolveJevComboDecision({
      body,
      candidates,
      fallback: fallbackDecision,
      config,
      isDestinationAllowed: (providerName, modelId) => routeAllowedByScope(decisionScope, { providerName, modelId }),
      ...(combo.decisionQuotaSignals === true ? { decisionQuotaSignals: true, decisionQuotaTiers: combo.decisionQuotaTiers } : {}),
      ...(combo.jevSelectionPolicy ? { jevSelectionPolicy: combo.jevSelectionPolicy } : {}),
      ...(combo.decisionProvider ? { decisionProvider: combo.decisionProvider } : {}),
      ...(combo.decisionModel
        ? {
            decisionModel: combo.decisionModel,
            invokeModel: createJevModelInvoker({
              req,
              config,
              options: { ...options, admissionScope: decisionScope },
              handleResponses: requestDispatchers.handleResponses,
            }),
          }
        : {}),
      ...(combo.decisionTimeoutMs !== undefined ? { timeoutMs: combo.decisionTimeoutMs } : {}),
      signal: options.abortSignal,
    });

  let decision: JevDecision;
  let failedPinEffortDecision: JevDecision | undefined;
  let awaitedPinEffort = false;
  if (pinReuse?.decision) {
    const pinned = pinReuse.decision;
    decision = pinned;
    const pinnedChoice = combo.sessionPin?.effort === "per-turn" && combo.jevEffortMode !== "client"
      ? choices.find(choice => choice.candidate.key === pinned.targetKey)
      : undefined;
    if (pinnedChoice && pinnedChoice.candidate.reasoningEfforts.length > 1) {
      awaitedPinEffort = true;
      decision = { ...pinned, pinReason: "session_effort" };
      const pinFallback = { targetKey: pinned.targetKey, effort: pinned.effort };
      try {
        const effortDecision = await decide([pinnedChoice.candidate], pinFallback);
        if (effortDecision.gate === "apply" && effortDecision.targetKey === pinned.targetKey) {
          decision = { ...effortDecision, pinned: true, pinReason: "session_effort" };
        } else {
          failedPinEffortDecision = {
            ...effortDecision,
            ...pinFallback,
            gate: effortDecision.gate === "apply" ? "invalid" : effortDecision.gate,
          };
        }
      } catch {
        if (options.abortSignal?.aborted) return clientCancelledResponse();
        failedPinEffortDecision = {
          ...pinFallback,
          backend: jevDecisionBackendFor(combo),
          gate: "network",
          latencyMs: Math.max(0, Date.now() - decisionStartedAt),
        };
      }
    }
  } else {
    try {
      decision = await decide(choices.map(choice => choice.candidate), fallback);
    } catch {
      if (options.abortSignal?.aborted) return clientCancelledResponse();
      decision = {
        backend: jevDecisionBackendFor(combo),
        ...fallback,
        gate: "network",
        latencyMs: Math.max(0, Date.now() - decisionStartedAt),
      };
    }
  }

  let selected = choices.find(choice => choice.candidate.key === decision.targetKey) ?? first;
  const recordDecision = (observedDecision: JevDecision) => {
    logCtx.jevDecision = !options.clientModelLabel || requestedModel === responseModel
      ? normalizePersistedJevDecision({
          version: 1,
          comboId,
          selected: { provider: selected.pick.target.provider, model: selected.pick.target.model, effort: decision.effort },
          gate: observedDecision.gate,
          latencyMs: observedDecision.latencyMs,
          backend: observedDecision.backend,
          ...(observedDecision.confidence !== undefined ? { confidence: observedDecision.confidence } : {}),
          ...(observedDecision.chosenProbability !== undefined ? { chosenProbability: observedDecision.chosenProbability } : {}),
          ...(observedDecision.usage ? { usage: observedDecision.usage } : {}),
          ...(observedDecision.quota ? { quota: observedDecision.quota } : {}),
          ...(observedDecision.policy && observedDecision.policy !== "argmax" ? { policy: observedDecision.policy } : {}),
          ...(observedDecision.policyDelta ? { policyDelta: observedDecision.policyDelta } : {}),
          ...(decision.pinned ? { pinned: true } : {}),
          ...(decision.pinReason ? { pinReason: decision.pinReason } : {}),
        })
      : undefined;
  };

  let selectionUnavailable = false;
  if ((!pinReuse?.decision || initialPick.cooldownReprobeTargets || awaitedPinEffort) && !options.abortSignal?.aborted) {
    recordDecision(failedPinEffortDecision ?? decision);
    let currentChoices: typeof choices;
    try {
      const availableKeys = new Set(
        eligibleJevComboChoices(
          requestStartComboConfig(config, comboId, admissionSnapshot.rawCombo),
          comboId,
          spendAllowed(rt.currentAdmissionScope()),
          Date.now(),
          initialPick.cooldownReprobeTargets,
        ).map(choice => choice.candidate.key),
      );
      currentChoices = choices.filter(choice => availableKeys.has(choice.candidate.key));
    } catch {
      return options.abortSignal?.aborted ? clientCancelledResponse() : comboUnavailable(comboId);
    }
    const current = currentChoices.find(choice =>
      choice.candidate.key === decision.targetKey
      && (decision.effort === null ? choice.candidate.reasoningEfforts.length === 0 : choice.candidate.reasoningEfforts.includes(decision.effort)),
    );
    const available = current ?? currentChoices[0];
    if (available) selected = available;
    else selectionUnavailable = true;
    if (!current) {
      decision = {
        backend: decision.backend,
        ...(available ? fallbackFor(available) : { targetKey: decision.targetKey, effort: decision.effort }),
        gate: decision.gate === "apply" ? "invalid" : decision.gate,
        latencyMs: decision.latencyMs,
        ...(decision.usage ? { usage: decision.usage } : {}),
      };
    }
  }
  if (pinReuse?.released) decision = { ...decision, pinReason: pinReuse.released };
  const nextPick: ComboPick = { ...selected.pick, attempted: [targetKey(selected.pick.target)] };
  const observedDecision = failedPinEffortDecision ?? decision;
  recordDecision(observedDecision);
  console.debug("[combo] JEV decision", {
    backend: observedDecision.backend,
    target: comboTargetLogLabel(config, comboId, nextPick.target),
    effort: decision.effort,
    gate: observedDecision.gate,
    latencyMs: observedDecision.latencyMs,
    ...(decision.pinReason ? { pinReason: decision.pinReason } : {}),
    ...(observedDecision.confidence !== undefined ? { confidence: observedDecision.confidence } : {}),
    ...(observedDecision.chosenProbability !== undefined ? { chosenProbability: observedDecision.chosenProbability } : {}),
    ...(observedDecision.usage ? { usage: observedDecision.usage } : {}),
  });
  if (selectionUnavailable) {
    return comboUnavailable(comboId, undefined, comboExclusion(config, comboId, target =>
      rt.targetEligible(target) && target.provider !== JEV_PROVIDER_ID && jevChoiceEfforts(config, target, false) !== undefined));
  }
  return { pick: nextPick, jevDecision: decision, failedPinEffortDecision };
}

export function buildExhaustedComboFailureResponse(rt: ComboRuntimeContext, targetsExhausted = false): Response {
  const { state, combo, logCtx, responseModel, options } = rt;
  const finalize = (response: Response, childLog = state.lastFailedChildLog): Response => {
    if (childLog) adoptFailedComboChildLog(rt, childLog);
    return response;
  };
  if (state.contextFailure) return finalize(state.contextFailure.response, state.contextFailure.childLog);
  if (state.lastFailure && state.lastFailureUpstreamCode === "zero_output_token_limit" && state.zeroOutputLimitFailure) {
    adoptFailedComboChildLog(rt, state.zeroOutputLimitFailure.childLog);
    logCtx.clientResponseUsage = "synthetic";
    return rt.wantsStream
      ? streamingIncompleteResponse(responseModel, state.zeroOutputLimitFailure.usage, "max_output_tokens", options.translatorBudget)
      : jsonIncompleteResponse(responseModel, state.zeroOutputLimitFailure.usage, "max_output_tokens");
  }
  if (targetsExhausted && state.toolChoiceRefusalsOnly === true) {
    return finalize(comboUnavailableResponse(
      "No available targets for combo; attempted targets cannot preserve mandatory tool_choice",
      { diagnostics: rt.unsupportedToolChoice(state.comboTargetsDispatched) },
    ));
  }
  if (state.lastFailure?.status === 429 || state.lastFailure?.status === 402) return finalize(state.lastFailure);
  const privacyOrLastFailure = () => state.xaiPrivacyFailure
    ? finalize(state.xaiPrivacyFailure.response, state.xaiPrivacyFailure.childLog)
    : finalize(state.lastFailure!);
  if (!state.lastFailure || ![400, 401, 403].includes(state.lastFailure.status)) return privacyOrLastFailure();
  if (state.quotaFailure) return finalize(state.quotaFailure, state.quotaFailedChildLog);

  let quotaCooldownUntil: number | undefined;
  let quotaCooledTargets = 0;
  const now = Date.now();
  for (const { target, cooldownUntil } of rt.quotaCooldownSnapshot) {
    if (cooldownUntil <= now) continue;
    try {
      if (!rt.targetEligible(target)) continue;
    } catch {
      continue;
    }
    quotaCooldownUntil = Math.min(quotaCooldownUntil ?? cooldownUntil, cooldownUntil);
    quotaCooledTargets += 1;
  }
  const remainingQuotaCooldownMs = quotaCooldownUntil === undefined ? 0 : quotaCooldownUntil - Date.now();
  return remainingQuotaCooldownMs > 0
    ? finalize(comboUnavailableResponse("No available targets for combo", {
        retryAfter: String(Math.max(1, Math.ceil(remainingQuotaCooldownMs / 1000))),
        diagnostics: comboUnavailableDiagnostics(
          combo.targets.length,
          state.comboTargetsDispatched,
          Array.from({ length: quotaCooledTargets }, () => "quota" as const),
        ),
      }))
    : privacyOrLastFailure();
}

function buildComboChildRequest(
  rt: ComboRuntimeContext,
  pick: ComboPick,
  targetRoute: ReturnType<typeof routeConcreteModel>,
  turnEffort: ComboTurnEffort | undefined,
  jevEffortApplies: boolean,
): Request {
  const { req, body, combo, options, requestDispatchers } = rt;
  const targetReasoningEfforts = supportedLadderFor({ provider: targetRoute.provider, modelId: targetRoute.modelId });
  const childInput = options.droidDefaultEffort && isPlainObject(body) ? { ...body } : body;
  applyDroidResponsesReasoningDefault(childInput, options.droidDefaultEffort, { provider: targetRoute.provider, modelId: targetRoute.modelId });
  const childBody = concreteComboRequestBody(
    childInput,
    pick.target,
    jevEffortApplies ? turnEffort!.effort : combo.defaultEffort,
    jevEffortApplies && turnEffort!.effort === null ? [] : targetReasoningEfforts,
    combo.reasoningEffortMode,
    jevEffortApplies ? (turnEffort!.effort === null ? "fallback" : "force") : combo.defaultEffortMode,
  );
  if (comboAdvertisesEffortUnion(combo.capabilityPolicy, combo.reasoningEffortMode)) {
    clampComboCallerEffort(childBody, targetReasoningEfforts, pick.target);
  }
  if (turnEffort) {
    if (jevEffortApplies) delete childBody.service_tier;
    if (jevEffortApplies && turnEffort.effort !== null) {
      const childReasoning = childBody.reasoning;
      const preservedReasoning = childReasoning && typeof childReasoning === "object" && !Array.isArray(childReasoning)
        ? childReasoning as Record<string, unknown>
        : {};
      childBody.reasoning = { ...preservedReasoning, effort: turnEffort.effort };
      delete childBody.reasoning_effort;
      delete childBody.thinking_budget;
      delete childBody.thinking;
    }
  }
  const childHeaders = buildComboChildHeaders(req.headers);
  const childBodyText = requestDispatchers.usesAttachedParsedBody ? undefined : JSON.stringify(childBody);
  const childRequest = new Request(req.url, {
    method: req.method,
    headers: childHeaders,
    ...(childBodyText === undefined ? {} : { body: childBodyText }),
  });
  attachParsedRequestBody(childRequest, childBody, childBodyText === undefined ? undefined : Buffer.byteLength(childBodyText, "utf8"));
  linkRequestSessionLane(req, childRequest);
  return childRequest;
}

function finalizeComboChildSuccess(params: {
  rt: ComboRuntimeContext;
  pick: ComboPick;
  winningLeg: "primary" | "secondary";
  winningTarget: { readonly provider: string; readonly model: string };
  winningLog: RequestLogContext;
  attempt: ReturnType<typeof beginRequestAttempt>;
  targetOutputCeiling: number | null;
  segmentStartedAt: () => number;
  response: Response;
  hostedWebSearchStream: boolean;
  resolvedAuth: CodexAuthContext | undefined;
  terminalRecorder: ((status: ResponsesTerminalStatus, httpStatusOverride?: number) => void) | undefined;
  settleServingSuccess: () => void;
  callbackGate: { readonly commit: () => void; readonly discard: () => void };
  onCommitted: () => void;
}): Response {
  const {
    rt, pick, winningLeg, winningTarget, winningLog, attempt, targetOutputCeiling, segmentStartedAt, response,
    hostedWebSearchStream, resolvedAuth, terminalRecorder, settleServingSuccess, callbackGate, onCommitted,
  } = params;
  const { logCtx, options, comboId, responseModel } = rt;
  const winningHostedWebSearch = winningLeg === "primary" && hostedWebSearchStream;
  if (winningLeg === "secondary") attempt.model = winningLog.resolvedModel ?? winningLog.model ?? attempt.model;
  sealRequestAttemptIdentity(attempt, winningLog.provider, winningLog.providerAdapter ?? attempt.adapter, winningLog.accountLogLabel);
  if (!isNativePassthroughSseResponse(response) && !winningHostedWebSearch) settleServingSuccess();
  carryProxyErrorContext(winningLog, logCtx);
  Object.assign(logCtx, winningLog, {
    client: logCtx.client,
    requestedModel: responseModel,
    model: responseModel,
    provider: "combo",
    comboId,
    comboTarget: winningTarget,
    comboWriterGeneration: pick.writerGeneration,
    comboTargetOutputCeiling: targetOutputCeiling,
    routeDecision: logCtx.routeDecision,
    attempts: logCtx.attempts,
    activeAttempt: attempt,
    activeAttemptStartedAt: segmentStartedAt(),
    apiKeyBudgetLease: logCtx.apiKeyBudgetLease,
    spendTracker: logCtx.spendTracker,
    resolvedModel: winningLog.resolvedModel ?? winningLog.model,
  });
  carryLocalFailureState(winningLog, logCtx);
  options.onCodexAuthContextResolved?.(winningLeg === "primary" ? resolvedAuth : undefined);
  options.setTerminalOutcomeRecorder?.((status, httpStatusOverride) => {
    if (isPausedTurn(winningLog)) rememberPausedTurn(logCtx);
    if (status !== "failed" && !winningHostedWebSearch) settleServingSuccess();
    if (winningLeg === "primary") terminalRecorder?.(status, httpStatusOverride);
  });
  callbackGate.commit();
  onCommitted();
  return response;
}

export async function dispatchSingleComboTargetAttempt(
  rt: ComboRuntimeContext,
  params: {
    pick: ComboPick;
    firstComboTarget: boolean;
    targetRoute: ReturnType<typeof routeConcreteModel>;
    dispatchScope: AdmissionScope;
    targetSendBudget: HandleResponsesOptions["sendBudget"];
    hopDecision: ReturnType<RequestExecutionBudget["reserveDispatch"]> | undefined;
    initialSend: { permit: SingleUseDispatchPermit; producerOwned: boolean } | undefined;
    jevDecision: JevDecision | undefined;
    failedPinEffortDecision: JevDecision | undefined;
    toolLoopTurnEffort: ComboTurnEffort | undefined;
  },
): Promise<{ kind: "return"; response: Response } | { kind: "next"; pick: ComboPick | null }> {
  const { req, rawBody, comboId, combo, config, logCtx, options, requestDispatchers, jevPin } = rt;
  const { pick, firstComboTarget, targetRoute, dispatchScope, targetSendBudget, hopDecision, initialSend, jevDecision, failedPinEffortDecision, toolLoopTurnEffort } = params;
  const servingPick = pick;
  let circuitProbeSettled = false;
  let childCommitted = false;

  try {
    rt.state.comboTargetsDispatched += 1;
    const targetOutputCeiling = resolveOutputCeiling(targetRoute.provider, targetRoute.providerName, targetRoute.modelId);
    const childLog: RequestLogContext = {
      model: pick.target.model,
      provider: pick.target.provider,
      comboTarget: pick.target,
      comboWriterGeneration: pick.writerGeneration,
      comboTargetOutputCeiling: targetOutputCeiling,
      ...(logCtx.conversationId ? { conversationId: logCtx.conversationId, conversationIdIsHermesFallback: logCtx.conversationIdIsHermesFallback } : {}),
      ...(logCtx.affinityLane ? { affinityLane: logCtx.affinityLane } : {}),
      ...(logCtx.surface ? { surface: logCtx.surface } : {}),
      ...(logCtx.piiMaskCtx ? { piiMaskCtx: logCtx.piiMaskCtx } : {}),
    };
    bindLinkTurnChild(logCtx, childLog);

    const initialJevDecision = firstComboTarget ? jevDecision : undefined;
    const turnEffort: ComboTurnEffort | undefined = initialJevDecision ?? (firstComboTarget ? toolLoopTurnEffort : undefined);
    const jevEffortApplies = turnEffort !== undefined && combo.jevEffortMode !== "client";
    const childRequest = buildComboChildRequest(rt, pick, targetRoute, turnEffort, jevEffortApplies);

    let resolvedAuth: CodexAuthContext | undefined;
    let terminalRecorder: ((status: ResponsesTerminalStatus, httpStatusOverride?: number) => void) | undefined;
    const started = Date.now();
    const attempt = beginRequestAttempt(
      (logCtx.attempts?.length ?? 0) + 1,
      pick.target.provider,
      targetRoute.modelId,
      config.providers[pick.target.provider]!.adapter,
    );
    childLog.activeAttempt = attempt;
    if (rt.originalRequestedEffort !== undefined) {
      childLog.requestedEffort = rt.originalRequestedEffort;
      recordAttemptRequestedEffort(childLog);
    }
    childLog.activeAttemptStartedAt = started;
    childLog.attempts = logCtx.attempts ??= [];
    childLog.attempts.push(attempt);

    const segmentStartedAt = (): number => childLog.activeAttemptStartedAt ?? started;
    let childUsageBound = false;
    let secondaryUsageBound = false;
    let winningLeg: "primary" | "secondary" = "primary";
    let winningLog: RequestLogContext = childLog;
    let winningTarget = servingPick.target;
    let attemptRetained = false;
    const retainCancelledAttempt = (): void => {
      if (attemptRetained) return;
      if (winningLeg === "secondary") attempt.model = winningLog.resolvedModel ?? winningLog.model ?? attempt.model;
      sealRequestAttemptIdentity(attempt, winningLog.provider, winningLog.providerAdapter ?? attempt.adapter, winningLog.accountLogLabel);
      finishRequestAttempt(attempt, 499, Date.now() - segmentStartedAt(), winningLog.usage);
      attemptRetained = true;
    };
    const forwardLegUsage = (sourceLog: RequestLogContext): void => {
      logCtx.usageFromBridge = true;
      if (sourceLog.usage) logCtx.usage = sourceLog.usage;
      if (isPausedTurn(sourceLog)) rememberPausedTurn(logCtx);
    };
    const forwardChildUsage = (): void => {
      if (!childCommitted) return;
      if (winningLeg === "primary" && childUsageBound) forwardLegUsage(childLog);
      else if (winningLeg === "secondary" && secondaryUsageBound) forwardLegUsage(winningLog);
    };
    const completedTarget = { provider: servingPick.target.provider, model: servingPick.target.model };
    const writerGeneration = servingPick.writerGeneration;
    let comboSuccessSettled = false;
    const settleServingSuccess = (): void => {
      if (comboSuccessSettled) return;
      comboSuccessSettled = true;
      circuitProbeSettled = true;
      const observedLatencyMs = Math.max(1, winningLog.firstOutputMs ?? (Date.now() - segmentStartedAt()));
      noteComboSuccess(comboId, combo, winningTarget, writerGeneration, {
        latencyMs: observedLatencyMs,
        ...(winningLeg === "primary" ? { circuitProbeLease: servingPick.circuitProbeLease } : {}),
      });
      if (winningLeg === "primary") settleComboReprobeSuccess(servingPick);
    };
    let hostedWebSearchStream = false;
    let consumedChildFailure: ConsumedComboFailure | undefined;
    let preflightModelRefusal: CodexAccountModelRefusal | undefined;
    const buildChildPassthroughGate = (
      legLog: RequestLogContext,
      legTarget: { readonly provider: string; readonly model: string },
      isPrimary: boolean,
    ) => createChildPassthroughCallbackGate({
      ...options,
      onResponseComplete: model => {
        if (isPausedTurn(legLog)) rememberPausedTurn(logCtx);
        if (isPrimary && hostedWebSearchStream) settleServingSuccess();
        const currentCombo = getCombo(config, comboId);
        const provider = config.providers[legTarget.provider];
        if (
          !options.compactionRoutingOverride && !options.mainHardLockFallbackOverride
          && Object.hasOwn(config.providers, legTarget.provider)
          && provider && provider.disabled !== true
          && currentCombo?.targets.some(target => targetKey(target) === targetKey(legTarget))
        ) {
          rememberComboForLane(
            sessionLaneIdFromRequest(req.headers), comboId, legTarget, model, writerGeneration,
            jevEffortApplies ? turnEffort : undefined,
          );
          jevPin?.complete(targetKey(legTarget), failedPinEffortDecision ? undefined : initialJevDecision, writerGeneration);
        }
        options.onResponseComplete?.(model);
      },
      onNativePassthroughTerminal: status => {
        if (legLog.terminalHttpStatus !== undefined) logCtx.terminalHttpStatus = legLog.terminalHttpStatus;
        if (legLog.terminalIncompleteReason !== undefined) logCtx.terminalIncompleteReason = legLog.terminalIncompleteReason;
        if (legLog.committedIncompleteReason !== undefined) logCtx.committedIncompleteReason = legLog.committedIncompleteReason;
        if (legLog.terminalErrorCode !== undefined) logCtx.terminalErrorCode = legLog.terminalErrorCode;
        if (legLog.observedTerminalStatus !== undefined) logCtx.observedTerminalStatus = legLog.observedTerminalStatus;
        if (legLog.upstreamError !== undefined) logCtx.upstreamError = legLog.upstreamError;
        if (legLog.usage !== undefined) {
          logCtx.usage = legLog.usage;
          logCtx.usageWireParsed = legLog.usageWireParsed;
        }
        if (isPausedTurn(legLog)) rememberPausedTurn(logCtx);
        if (status === "failed") jevPin?.forget();
        else settleServingSuccess();
        options.onNativePassthroughTerminal?.(status);
      },
    });
    const callbackGate = buildChildPassthroughGate(childLog, completedTarget, true);
    let activeCallbackGate: { readonly commit: () => void; readonly discard: () => void } = callbackGate;

    let response: Response;
    try {
      const currentTargetProvider = pick.target.provider;
      const remainingTargets = combo.strategy === "jev"
        ? combo.targets.filter(target => !pick.attempted.includes(targetKey(target)))
        : combo.targets.slice(pick.targetIndex + 1);
      const deferCodexResetDerivedCooldown = (combo.strategy === "failover" || combo.strategy === "jev")
        && remainingTargets.some(target =>
          target.provider === currentTargetProvider && rt.targetEligible(target) && !isComboTargetInCooldown(comboId, target),
        );
      const nativeChild = rt.protocolLanes?.nativeChild(pick.target, targetRoute, targetSendBudget, turnEffort, jevEffortApplies);
      const onFirstOutput = () => {
        if (!sealedCredentialRefusals.has(attempt) && attempt.firstOutputMs === undefined) {
          attempt.firstOutputMs = Math.max(0, Date.now() - segmentStartedAt());
        }
        options.onFirstOutput?.();
      };
      const dispatchPrimaryBridge = (legSignal: AbortSignal | undefined): Promise<Response> =>
        requestDispatchers.handleResponses(childRequest, config, childLog, {
          ...options,
          abortSignal: legSignal,
          admissionScope: dispatchScope,
          plaintextV2Decision: rt.strictReplay,
          replayPrincipal: rt.replayPrincipal,
          ...(options.protocolSource ? { protocolSource: undefined } : {}),
          sendBudget: targetSendBudget,
          comboAttempt: true,
          comboVisionSidecar: rt.comboVisionSidecar,
          ...(rt.state.omittingImages
            ? { comboOmitImages: true }
            : rt.capability.requiresVisionPlan(servingPick.target) ? { comboRequiresVisionPlan: true } : {}),
          ...(rt.capability.unservable === "context" ? { comboContextDegraded: true } : {}),
          comboInitialSend: initialSend,
          comboDispatchPermit: hopDecision?.allowed ? hopDecision.permit : undefined,
          comboReplaySnapshot: rt.comboReplaySnapshot,
          deferCodexResetDerivedCooldown,
          onBridgeUsageBound: () => { childUsageBound = true; forwardChildUsage(); },
          onHostedWebSearchStream: () => { hostedWebSearchStream = true; },
          onWebSearchLocalFailure: () => { if (childCommitted && winningLeg === "primary") carryLocalFailureState(childLog, logCtx); },
          onFirstOutput,
          onCodexAuthContextResolved: value => { resolvedAuth = value; },
          setTerminalOutcomeRecorder: value => { terminalRecorder = value; },
          onConsumedComboFailure: value => { consumedChildFailure = value; },
          onStoredPool401ReplayDispatched: () => { rt.state.storedPool401ReplayDispatched = true; },
          onNativePassthroughTerminal: callbackGate.onTerminal,
          onNativePassthroughCancel: callbackGate.onCancel,
          onResponseComplete: callbackGate.onResponseComplete,
        });
      if (nativeChild) {
        response = await dispatchNativeComboChild({
          source: options.protocolSource!,
          plan: nativeChild,
          comboDispatchPermit: hopDecision?.allowed ? hopDecision.permit : undefined,
          logCtx,
          childLog,
          attempt,
          startedAt: started,
          ...(options.turnAdmissionLease ? { turnAdmissionLease: options.turnAdmissionLease } : {}),
          onFirstOutput,
          callbacks: {
            onTerminal: callbackGate.onTerminal,
            onCancel: callbackGate.onCancel,
            onResponseComplete: callbackGate.onResponseComplete,
          },
        });
      } else {
        const hedgedResult = await dispatchComboChildWithOptionalHedge({
          comboId,
          combo,
          pick,
          req,
          rawBody,
          config,
          logCtx,
          options,
          requestDispatchers,
          dispatchScope,
          targetEligible: rt.targetEligible,
          dispatchPrimary: dispatchPrimaryBridge,
          discardPrimaryCallbacks: () => callbackGate.discard(),
          createSecondaryCallbacks: (secondaryLog, secondaryTarget) =>
            wrapSecondaryCallbackGate(buildChildPassthroughGate(secondaryLog, secondaryTarget, false), () => {
              secondaryUsageBound = true;
              forwardChildUsage();
            }),
        });
        response = hedgedResult.response;
        if (hedgedResult.winner === "secondary") {
          winningLeg = "secondary";
          circuitProbeSettled = true;
          winningTarget = hedgedResult.winningTarget;
          completedTarget.provider = hedgedResult.winningTarget.provider;
          completedTarget.model = hedgedResult.winningTarget.model;
          if (hedgedResult.secondaryLog) winningLog = hedgedResult.secondaryLog;
          if (hedgedResult.secondaryCallbackGate) activeCallbackGate = hedgedResult.secondaryCallbackGate;
        }
      }
      if (rt.originalRequestedEffort !== undefined) {
        winningLog.requestedEffort = comboRequestedEffortLabel(
          rt.originalRequestedEffort, winningLog.requestedEffort, jevEffortApplies ? turnEffort?.effort : undefined,
        );
        recordAttemptRequestedEffort(winningLog);
      }
    } catch (error) {
      activeCallbackGate.discard();
      if (options.abortSignal?.aborted) {
        retainCancelledAttempt();
        return { kind: "return", response: clientCancelledResponse() };
      }
      jevPin?.forget();
      finishRequestAttempt(attempt, 502, Date.now() - segmentStartedAt(), winningLog.usage);
      throw error;
    }

    if (options.abortSignal?.aborted) {
      activeCallbackGate.discard();
      retainCancelledAttempt();
      return { kind: "return", response: clientCancelledResponse() };
    }

    if (response.ok && !runTurnAdapterSseResponses.has(response) && clientWireOf(response) === undefined) {
      const nativePassthrough = isNativePassthroughSseResponse(response);
      const eagerRelay = isEagerRelaySseResponse(response);
      let preflight;
      try {
        preflight = await preflightComboStreamResponse(response, winningLog, undefined, {
          signal: options.abortSignal,
          requiredToolPrelude: winningLog.providerAdapter === "openai-responses" && requiredToolContractOf(rawBody) !== undefined,
          degeneratePrelude: true,
        });
      } catch (error) {
        activeCallbackGate.discard();
        if (options.abortSignal?.aborted) {
          retainCancelledAttempt();
          return { kind: "return", response: clientCancelledResponse() };
        }
        jevPin?.forget();
        finishRequestAttempt(attempt, 502, Date.now() - segmentStartedAt(), winningLog.usage);
        throw error;
      }
      if (preflight.kind === "failed") {
        activeCallbackGate.discard();
        if (winningLeg === "primary") terminalRecorder?.("failed", preflight.response.status);
        response = preflight.response;
        preflightModelRefusal = preflight.codexModelRefusal;
      } else {
        response = preflight.response;
        if (nativePassthrough) markNativePassthroughSseResponse(response);
        if (eagerRelay) markEagerRelaySseResponse(response);
      }
    }

    if (options.abortSignal?.aborted) {
      activeCallbackGate.discard();
      await response.body?.cancel().catch(() => undefined);
      retainCancelledAttempt();
      return { kind: "return", response: clientCancelledResponse() };
    }

    if (response.ok) {
      attemptRetained = true;
      return {
        kind: "return",
        response: finalizeComboChildSuccess({
          rt,
          pick,
          winningLeg,
          winningTarget,
          winningLog,
          attempt,
          targetOutputCeiling,
          segmentStartedAt,
          response,
          hostedWebSearchStream,
          resolvedAuth,
          terminalRecorder,
          settleServingSuccess,
          callbackGate: activeCallbackGate,
          onCommitted: () => {
            childCommitted = true;
            forwardChildUsage();
          },
        }),
      };
    }

    activeCallbackGate.discard();
    if (response.status === 499) {
      retainCancelledAttempt();
      return { kind: "return", response: clientCancelledResponse() };
    }

    return await handleFailedComboChildAndAdvance(rt, {
      pick,
      winningLeg,
      winningTarget,
      targetRoute,
      winningLog,
      attempt,
      started,
      segmentStartedAt,
      retainCancelledAttempt,
      response,
      consumedChildFailure: winningLeg === "primary" ? consumedChildFailure : undefined,
      preflightModelRefusal,
      onCircuitProbeSettled: () => { circuitProbeSettled = true; },
    });
  } finally {
    if (!circuitProbeSettled && !childCommitted) releaseCircuitProbeLease(servingPick.circuitProbeLease);
  }
}

async function handleFailedComboChildAndAdvance(
  rt: ComboRuntimeContext,
  params: {
    pick: ComboPick;
    winningLeg: "primary" | "secondary";
    winningTarget: { readonly provider: string; readonly model: string };
    targetRoute: ReturnType<typeof routeConcreteModel>;
    winningLog: RequestLogContext;
    attempt: ReturnType<typeof beginRequestAttempt>;
    started: number;
    segmentStartedAt: () => number;
    retainCancelledAttempt: () => void;
    response: Response;
    consumedChildFailure: ConsumedComboFailure | undefined;
    preflightModelRefusal: CodexAccountModelRefusal | undefined;
    onCircuitProbeSettled: () => void;
  },
): Promise<{ kind: "return"; response: Response } | { kind: "next"; pick: ComboPick | null }> {
  const { rawBody, comboId, combo, config, options, responseModel, jevPin, state } = rt;
  const {
    pick, winningLeg, winningTarget, targetRoute, winningLog, attempt, started, segmentStartedAt,
    retainCancelledAttempt, response, consumedChildFailure, preflightModelRefusal, onCircuitProbeSettled,
  } = params;
  const failedPick = buildFailedComboPick(pick, winningLeg, winningTarget);

  let failure: ConsumedComboFailure;
  try {
    failure = consumedChildFailure ?? await consumeComboFailure(response, options.abortSignal, Date.now(), winningLog);
    if (hasProxyErrorMessage(winningLog, failure.upstreamMessage ?? "", { type: failure.upstreamType, code: failure.upstreamCode })) {
      markProxyError(failure.response);
    }
    if (preflightModelRefusal !== undefined) failure = { ...failure, codexModelRefusal: preflightModelRefusal };
  } catch (error) {
    if (options.abortSignal?.aborted) {
      retainCancelledAttempt();
      return { kind: "return", response: clientCancelledResponse() };
    }
    jevPin?.forget();
    finishRequestAttempt(attempt, 502, Date.now() - segmentStartedAt(), winningLog.usage);
    throw error;
  }
  if (options.abortSignal?.aborted) {
    retainCancelledAttempt();
    return { kind: "return", response: clientCancelledResponse() };
  }

  const lateAttributionRefusal = isLateAttributionRefusal(failure);
  if (lateAttributionRefusal) failure = { ...failure, response: lateAttributionLimitResponse() };
  if (winningLeg === "secondary") attempt.model = winningLog.resolvedModel ?? winningLog.model ?? attempt.model;
  sealRequestAttemptIdentity(attempt, winningLog.provider, winningLog.providerAdapter ?? attempt.adapter, winningLog.accountLogLabel);
  finishRequestAttempt(attempt, failure.response.status, Date.now() - segmentStartedAt(), failure.usage ?? winningLog.usage);

  const visionDescriptionRefused = isComboVisionDescriptionRefusal(failure.response);
  if (visionDescriptionRefused) state.visionRejectedTargets.add(targetKey(failedPick.target));
  const replayRefusal = isReplayRefusalResponse(failure.response);
  if (replayRefusal) {
    winningLog.causeHint = "transport-ambiguous";
    winningLog.terminalSource = "synthetic";
    winningLog.errorCode = UPSTREAM_RESET_REPLAY_REFUSED_CODE;
    if (!sealedCredentialRefusals.has(attempt)) attempt.errorCode = winningLog.errorCode;
  }
  if (failure.upstreamCode === "input_admission_refused" && attempt.sendCount === 0) {
    attempt.errorCode = failure.upstreamCode;
    state.localAdmissionRefusals?.push(failure.upstreamMessage ?? "");
  } else {
    state.localAdmissionRefusals = undefined;
  }
  state.lastFailure = failure.response;
  state.lastFailureUpstreamCode = failure.upstreamCode;
  state.toolChoiceRefusalsOnly = (state.toolChoiceRefusalsOnly ?? true) && isMandatoryToolChoiceRefusal(failure.response);
  const localDeadline = failure.response.status === 504 && upstreamErrorIsLocal(winningLog);
  if (!localDeadline) jevPin?.forget();
  if (!state.quotaFailure && !replayRefusal && (state.lastFailure.status === 429 || state.lastFailure.status === 402)) {
    state.quotaFailure = state.lastFailure;
    state.quotaFailedChildLog = winningLog;
  }
  state.lastFailedChildLog = winningLog;
  state.lastFailedTarget = winningLeg === "primary"
    ? { provider: targetRoute.providerName, model: targetRoute.modelId }
    : resolvedComboDestination(config, failedPick.target);
  state.lastFailedRetryAfter = failure.retryAfter;

  const spentReplacement = !failure.nonReplayable && rt.comboSendScope?.ambiguousResendSpent === true;
  if (spentReplacement) {
    const settled = settleOperatorReplacement(failure.response);
    if (settled !== failure.response) {
      adoptFailedComboChildLog(rt, winningLog);
      return { kind: "return", response: settled };
    }
  }
  const failureDecision = failure.nonReplayable || spentReplacement
    ? "stop"
    : localDeadline || isPolicyCandidateRefusal(failure.response)
      ? "hop"
      : comboFailureDecision(failure.response.status, failure.classificationText, {
          code: failure.upstreamCode,
          rootCode: failure.upstreamRootCode,
          codexModelRefusal: failure.codexModelRefusal,
          verifiedPlanRefusal: failure.verifiedPlanRefusal,
          malformedResponseFormat: failure.malformedResponseFormat,
          openRouterOpaque400: failure.openRouterOpaque400,
          unofferedToolCallRefusal: failure.unofferedToolCallRefusal,
          providerModerationRefusal: failure.providerModerationRefusal,
          failedAdapter: winningLog.providerAdapter,
        });
  const rawWantsStream = (rawBody as { stream?: unknown } | null)?.stream === true;
  const classifyOverflow = failure.response.status === 413 && !lateAttributionRefusal
    && (rawWantsStream || (failure.upstreamCode !== "outbound_body_too_large" && failure.upstreamCode !== "translation_buffer_limit"));
  state.lastFailureClassifiesOverflow = classifyOverflow;

  if (state.storedPool401ReplayDispatched) {
    if (failureDecision === "hop" && rt.unreadableEncryptedAgentTask && !rt.isComboPayloadReadable()) {
      const recoveredTarget = await rt.pickWithWait({
        exclude: failedPick.attempted,
        eligible: target => {
          if (!rt.recoveryEligible(target)) return false;
          try {
            const route = routeConcreteModel(config, `${target.provider}/${target.model}`);
            return route.codexAccountMode === undefined && !isCanonicalOpenAiForwardProvider(route.provider);
          } catch { return false; }
        },
      });
      if (options.abortSignal?.aborted) return { kind: "return", response: clientCancelledResponse() };
      if (recoveredTarget && await rt.recoverUnreadableEncryptedTask()) return { kind: "next", pick: recoveredTarget };
      if (options.abortSignal?.aborted) return { kind: "return", response: clientCancelledResponse() };
    }
    adoptFailedComboChildLog(rt, winningLog);
    if (classifyOverflow && failureDecision === "stop") {
      return {
        kind: "return",
        response: rawWantsStream
          ? streamingContextOverflowResponse(responseModel, options.translatorBudget)
          : jsonContextOverflowResponse(),
      };
    }
    return { kind: "return", response: state.lastFailure };
  }
  if (failureDecision === "stop") {
    adoptFailedComboChildLog(rt, winningLog);
    if (classifyOverflow) {
      return {
        kind: "return",
        response: rawWantsStream
          ? streamingContextOverflowResponse(responseModel, options.translatorBudget)
          : jsonContextOverflowResponse(),
      };
    }
    return { kind: "return", response: state.lastFailure };
  }

  const xaiPrivacyRefusal = isXaiPrivacyModeRefusal(failure.response);
  if (xaiPrivacyRefusal) state.xaiPrivacyFailure = { response: failure.response, childLog: winningLog };
  if (!state.contextFailure && failure.response.status === 400 && isDefiniteContextOverflow(400, failure.classificationText)) {
    state.contextFailure = {
      childLog: winningLog,
      response: formatErrorResponse(400, "invalid_request_error", failure.upstreamMessage ?? failure.classificationText, {
        code: "context_length_exceeded",
        classified: true,
      }),
    };
  }
  if (failure.upstreamCode === "zero_output_token_limit") {
    state.zeroOutputLimitFailure = { childLog: winningLog, usage: failure.usage ?? winningLog.usage };
  }

  const failureNow = Date.now();
  const classificationNow = failure.classificationNow ?? failureNow;
  const failureReason = localDeadline
    ? undefined
    : classifyUpstreamCondition({
        status: failure.response.status,
        code: failure.upstreamCode ?? failure.upstreamRootCode,
        rootCode: failure.upstreamRootCode,
        type: failure.upstreamType,
        message: failure.upstreamMessage,
        retryAfter: failure.retryAfter,
        now: classificationNow,
      });
  console.warn(
    `[combo] ${comboLogLabel(config, comboId)}: ${comboTargetLogLabel(config, comboId, failedPick.target)} failed with ${failure.response.status}`
      + ` after ${Date.now() - started}ms${failureReason ? `: ${failureReason}` : ""}`,
  );
  const attemptedTargets = failedPick.attempted;
  const failureCooldownScope = localDeadline || xaiPrivacyRefusal || isPolicyCandidateRefusal(failure.response)
    ? "none"
    : comboFailureCooldownScope(failure.response.status, failure.classificationText, {
        code: failure.upstreamCode ?? failure.upstreamRootCode,
        rootCode: failure.upstreamRootCode,
        type: failure.upstreamType,
        retryAfter: failure.retryAfter,
        now: classificationNow,
        transientRateLimit402: failure.transientRateLimit402,
        malformedResponseFormat: failure.malformedResponseFormat,
        openRouterOpaque400: failure.openRouterOpaque400,
        unofferedToolCallRefusal: failure.unofferedToolCallRefusal,
        providerModerationRefusal: failure.providerModerationRefusal,
      });
  const failedTargetKey = targetKey(failedPick.target);
  let failedTargetCooldownRecorded = false;
  const poolAccountLabel = poolAccountProviderLabel(winningLog.provider, failedPick.target.provider)
    ?? (winningLog.accountLogLabel === "main" ? `${failedPick.target.provider}-main` : undefined);
  const failedAccount = failure.response.status === 402 && !failure.transientRateLimit402
    ? creditRefusedAnthropicAccountLabel(config, failedPick.target.provider, failedPick.target.model, poolAccountLabel, failure.classificationText, failure.upstreamCode, failure.response)
    : cooledPoolAccountLabel(config, failedPick.target.provider, failedPick.target.model, poolAccountLabel)
      ?? ((failure.response.status === 429 || failure.transientRateLimit402) && failureCooldownScope === "target"
        ? cooledGenericOAuthAccountLabel(config, failedPick.target.provider, failedPick.target.model, winningLog.accountLogLabel, failure.retryAfter)
        : undefined);
  const poolLocalRefusal = isAnthropicPoolLocalRefusal(config, failedPick.target.provider, failure.response.status, failedAccount, failureNow);
  const codexLocalRefusal = isCodexAccountCooldownResponse(failure.response);
  onCircuitProbeSettled();
  const nextPick = advanceComboAfterFailure(config, failedPick, {
    retryAfter: poolLocalRefusal || codexLocalRefusal ? undefined : failure.retryAfter,
    resetAt: codexLocalRefusal ? undefined : failure.resetAt,
    cooldownMs: combo.cooldownMs,
    now: failureNow,
    recordFailure: !localDeadline,
    cooldownScope: failureCooldownScope,
    eligible: rt.targetEligible,
    status: failure.transientRateLimit402 ? 429 : failure.response.status,
    code: failure.upstreamCode,
    message: failure.classificationText,
    failedAccount,
    onCooldownRecorded: target => { failedTargetCooldownRecorded ||= targetKey(target) === failedTargetKey; },
  });
  const failedTargetCooled = failureCooldownScope !== "none"
    && failedTargetCooldownRecorded
    && isComboTargetInCooldown(comboId, failedPick.target, failureNow);
  const carriedReprobe: ComboPick["cooldownReprobeTargets"] = pick.cooldownReprobeTargets;
  let resolvedNextPick: ComboPick | null = nextPick;
  if (!resolvedNextPick) {
    resolvedNextPick = await rt.pickWithWait({
      exclude: failedPick.attempted,
      eligible: rt.targetEligible,
      cooldownReprobeTargets: carriedReprobe ? Object.entries(carriedReprobe) : undefined,
      now: failureNow,
    });
    if (
      !resolvedNextPick
      && combo.targets.length === 1
      && combo.waitForCooldownMs > 0
      && state.comboTargetsDispatched <= 1
      && failedTargetCooled
      && !options.abortSignal?.aborted
    ) {
      resolvedNextPick = await rt.pickWithWait({
        allowCooldownReprobe: false,
        cooldownReprobeTargets: carriedReprobe ? Object.entries(carriedReprobe) : undefined,
        eligible: rt.targetEligible,
        now: failureNow,
      });
    }
  }
  if (!resolvedNextPick) {
    if (options.abortSignal?.aborted) return { kind: "return", response: clientCancelledResponse() };
    if (rt.onlyReplayIncompatibleTargetsRemain(attemptedTargets)) {
      if (state.contextFailure || state.xaiPrivacyFailure) return { kind: "return", response: buildExhaustedComboFailureResponse(rt) };
      adoptFailedComboChildLog(rt, winningLog);
      return { kind: "return", response: targetIncompatibleResponse() };
    }
    if (rt.unreadableEncryptedAgentTask && !rt.isComboPayloadReadable()) {
      const recoveredTarget = await rt.pickWithWait({
        exclude: attemptedTargets,
        eligible: rt.recoveryEligible,
        cooldownReprobeTargets: carriedReprobe ? Object.entries(carriedReprobe) : undefined,
        now: failureNow,
      });
      if (recoveredTarget && await rt.recoverUnreadableEncryptedTask()) return { kind: "next", pick: recoveredTarget };
    }
    if (options.abortSignal?.aborted) return { kind: "return", response: clientCancelledResponse() };
    if (state.visionRejectedTargets.size > 0 && !state.omittingImages) {
      if (combo.onUnservable !== "reject") {
        resolvedNextPick = await rt.pickWithWait({
          exclude: attemptedTargets.filter(key => !state.visionRejectedTargets.has(key)),
          eligible: rt.useImageDegradation,
          cooldownReprobeTargets: carriedReprobe ? Object.entries(carriedReprobe) : undefined,
        });
        if (options.abortSignal?.aborted) return { kind: "return", response: clientCancelledResponse() };
        if (resolvedNextPick) {
          state.omittingImages = true;
          rt.warnComboImageOmission();
        }
      }
      if (!resolvedNextPick && visionDescriptionRefused) return { kind: "return", response: rt.unservableImageResponse() };
    }
  }
  return { kind: "next", pick: resolvedNextPick };
}
