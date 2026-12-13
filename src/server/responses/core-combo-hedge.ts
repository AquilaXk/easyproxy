import type { EpxConfig } from "../../types";
import type { RequestLogContext } from "../request-log";
import type { HandleResponsesOptions, ResponsesDispatchers } from "./core-options";
import {
  concreteComboRequestBody,
  evaluateComboHedgeEligibility,
  executeHedgedComboAttempt,
  pickComboTarget,
  resolveComboHedgeConfig,
  targetKey,
  type ComboPick,
} from "../../combos";
import type { NormalizedComboConfig, NormalizedComboTarget } from "../../combos/types";
import { releaseCircuitProbeLease } from "../../routing/circuit-breaker";
import { buildComboChildHeaders } from "./core-combo-failure";
import { linkRequestSessionLane } from "../request-log-conversation";
import { attachParsedRequestBody } from "../request-decompress";
import {
  admissionMayUseMeteredComboTargets,
  routeAllowedByScope,
  type AdmissionModelScope,
} from "../admission-model-scope";
import { routeConcreteModel } from "../../router";

type Rec = Record<string, unknown>;
const isRec = (value: unknown): value is Rec =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Detect whether a Responses/Chat/Messages request carries tools, tool calls, or tool results
 * (non-idempotent / side-effecting turns must never be speculatively hedged).
 */
export function comboRequestHasToolsOrToolResults(rawBody: unknown): boolean {
  if (!isRec(rawBody)) return false;
  if (Array.isArray(rawBody.tools) && rawBody.tools.length > 0) return true;
  if (rawBody.tool_choice !== undefined && rawBody.tool_choice !== "none") return true;
  if (Array.isArray(rawBody.functions) && rawBody.functions.length > 0) return true;
  if (Array.isArray(rawBody.input)) {
    for (const item of rawBody.input) {
      if (!isRec(item)) continue;
      const type = item.type;
      if (
        type === "function_call"
        || type === "function_call_output"
        || type === "tool_use"
        || type === "tool_result"
        || type === "custom_tool_call"
        || type === "custom_tool_call_output"
      ) {
        return true;
      }
    }
  }
  if (Array.isArray(rawBody.messages)) {
    for (const msg of rawBody.messages) {
      if (!isRec(msg)) continue;
      if (msg.role === "tool" || msg.role === "function") return true;
      if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) return true;
    }
  }
  return false;
}

export interface ComboHedgeDispatchResult {
  readonly response: Response;
  readonly winner: "primary" | "secondary";
  readonly hedged: boolean;
  readonly winningTarget: NormalizedComboTarget;
  readonly secondaryLog?: RequestLogContext;
}

/**
 * Optionally race a primary combo child against a speculative secondary target after `hedgeAfterMs`
 * when the combo explicitly opts into `hedge` / `hedgeAfterMs`.
 *
 * Strictly enforces:
 * - max 2 legs (primary + secondary)
 * - immediate `abort()` + stream cancellation on the losing leg
 * - excludes tool / non-idempotent turns
 * - excludes paid/metered secondary targets unless `allowPaidTargets: true` (and admission permits metered targets)
 * - enforces virtual-key `dispatchScope` on the secondary target
 */
export async function dispatchComboChildWithOptionalHedge(params: {
  comboId: string;
  combo: NormalizedComboConfig;
  pick: ComboPick;
  req: Request;
  rawBody: unknown;
  config: EpxConfig;
  logCtx: RequestLogContext;
  options: HandleResponsesOptions;
  requestDispatchers: ResponsesDispatchers;
  dispatchScope: AdmissionModelScope | undefined;
  targetEligible: (target: NormalizedComboTarget) => boolean;
  dispatchPrimary: (legSignal: AbortSignal | undefined) => Promise<Response>;
  discardPrimaryCallbacks: () => void;
}): Promise<ComboHedgeDispatchResult> {
  const {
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
    targetEligible,
    dispatchPrimary,
    discardPrimaryCallbacks,
  } = params;

  const hedgeCfg = resolveComboHedgeConfig(combo);
  if (!hedgeCfg || !hedgeCfg.enabled) {
    return {
      response: await dispatchPrimary(options.abortSignal),
      winner: "primary",
      hedged: false,
      winningTarget: pick.target,
    };
  }

  const secondaryPick = pickComboTarget(config, comboId, {
    exclude: pick.attempted,
    eligible: target => {
      if (!targetEligible(target)) return false;
      if (dispatchScope) {
        try {
          const r = routeConcreteModel(config, `${target.provider}/${target.model}`);
          if (!routeAllowedByScope(dispatchScope, { providerName: r.providerName, modelId: r.modelId })) {
            return false;
          }
        } catch {
          return false;
        }
      }
      return true;
    },
    preview: true,
  });

  const secondaryProvider = secondaryPick ? config.providers[secondaryPick.target.provider] : undefined;
  const secondaryIsPaid = Boolean(
    secondaryPick?.target.metered
    || (secondaryProvider && secondaryProvider.authMode !== "oauth" && secondaryProvider.adapter !== "ollama-native"),
  );
  const meteredPermitted = !secondaryPick?.target.metered
    || admissionMayUseMeteredComboTargets(config, options.admission, combo);

  const eligibility = evaluateComboHedgeEligibility({
    hedge: hedgeCfg,
    secondaryTarget: meteredPermitted ? secondaryPick?.target : null,
    hasToolsOrToolResults: comboRequestHasToolsOrToolResults(rawBody),
    nonIdempotent: isRec(rawBody) && (rawBody.store === true || typeof rawBody.previous_response_id === "string"),
    secondaryIsPaid,
  });

  if (!eligibility.eligible || !secondaryPick) {
    return {
      response: await dispatchPrimary(options.abortSignal),
      winner: "primary",
      hedged: false,
      winningTarget: pick.target,
    };
  }

  interface LegPayload {
    readonly leg: "primary" | "secondary";
    readonly response: Response;
    readonly secondaryLog?: RequestLogContext;
  }

  const outcome = await executeHedgedComboAttempt<LegPayload>({
    hedgeAfterMs: eligibility.hedgeAfterMs,
    signal: options.abortSignal,
    isWinningResult: payload => payload.response.ok,
    onDiscard: payload => {
      if (payload.leg === "primary") discardPrimaryCallbacks();
      void payload.response.body?.cancel().catch(() => {});
    },
    primary: async legSignal => ({
      leg: "primary",
      response: await dispatchPrimary(legSignal),
    }),
    secondary: async legSignal => {
      const secBody = concreteComboRequestBody(
        rawBody,
        secondaryPick.target,
        combo.defaultEffort,
        undefined,
        combo.reasoningEffortMode,
        combo.defaultEffortMode,
      ) as Rec;
      const secHeaders = buildComboChildHeaders(req.headers);
      const secBodyText = requestDispatchers.usesAttachedParsedBody ? undefined : JSON.stringify(secBody);
      const secRequest = new Request(req.url, {
        method: req.method,
        headers: secHeaders,
        ...(secBodyText === undefined ? {} : { body: secBodyText }),
      });
      attachParsedRequestBody(
        secRequest,
        secBody,
        secBodyText === undefined ? undefined : Buffer.byteLength(secBodyText, "utf8"),
      );
      linkRequestSessionLane(req, secRequest);
      const secondaryLog: RequestLogContext = {
        ...logCtx,
        provider: secondaryPick.target.provider,
        model: secondaryPick.target.model,
        usage: undefined,
        usageWireParsed: undefined,
        firstOutputMs: undefined,
      };
      const secResponse = await requestDispatchers.handleResponses(secRequest, config, secondaryLog, {
        ...options,
        abortSignal: legSignal,
        admissionScope: dispatchScope,
        ...(options.protocolSource ? { protocolSource: undefined } : {}),
        comboAttempt: true,
        onNativePassthroughTerminal: undefined,
        onNativePassthroughCancel: undefined,
        onResponseComplete: undefined,
      });
      return {
        leg: "secondary",
        response: secResponse,
        secondaryLog,
      };
    },
  });

  if (outcome.winner === "secondary") {
    discardPrimaryCallbacks();
    releaseCircuitProbeLease(pick.circuitProbeLease);
    return {
      response: outcome.value.response,
      winner: "secondary",
      hedged: outcome.hedged,
      winningTarget: secondaryPick.target,
      secondaryLog: outcome.value.secondaryLog,
    };
  }
  return {
    response: outcome.value.response,
    winner: "primary",
    hedged: outcome.hedged,
    winningTarget: pick.target,
  };
}

/**
 * Helper to keep combo target destination resolution shared and core-combo.ts within ratchet bounds.
 */
export function resolvedComboDestination(config: EpxConfig, target: { provider: string; model: string }): { provider: string; model: string } {
  try {
    const route = routeConcreteModel(config, `${target.provider}/${target.model}`);
    return { provider: route.providerName, model: route.modelId };
  } catch {
    return { provider: target.provider, model: target.model };
  }
}

export function comboTargetEquals(a: NormalizedComboTarget, b: NormalizedComboTarget): boolean {
  return targetKey(a) === targetKey(b);
}
