import { CYBER_POLICY_FALLBACK_MESSAGE, TERMINAL_REFUSAL_FALLBACK_MESSAGE, classifyError, isCyberPolicyCode, isCyberPolicyMessage, isRateLimitOrQuotaFailureMessage, isSubscriptionGateMessage, isTerminalRefusalCode } from "../lib/errors";
import { isHardPolicyOrOriginRefusal } from "../lib/hard-refusal";
import { isNonReplayableUpstreamCode } from "../lib/upstream-retry";
import { isShortOpenRouterInFlightBudget402 } from "../lib/upstream-condition";
import { isAnthropicBillingFailure, isAnthropicExtraUsageFailure } from "../providers/anthropic-billing-refusal";
import { isCreditOrBudgetExhaustedRefusal, isSpendingCapacityThrottleText } from "../lib/credit-budget-refusal";
import { hasConflictingReasoningEffortCode } from "../providers/reasoning-metadata";
import { isKiroAccountProfileRefusal } from "../adapters/kiro-refusal";
import { isDefiniteContextOverflow } from "../lib/context-overflow-verdict";
import {
  envelopeErrorRecord,
  envelopeRecordCode,
  http400ErrorRecord,
  isMalformedResponseFormatRecord,
  isMalformedResponseFormatRequest,
  isOpenRouterOpaque400Envelope,
  isOpenRouterOpaque400EnvelopeRoot,
  isOpenRouterOpaque400Record,
  PROVIDER_SCOPED_FAILURE_CODES,
  envelopeRootStatesVerdict,
  hasAccountExhaustionCode,
  isAccountWindowExhausted,
  isProviderModerationRefusal,
  isProviderScopedQuotaCap,
  normalizedFailureCode,
  providerModerationHop,
  rootCodeStatesVerdict,
  parseErrorEnvelope,
  upstreamEnvelopeRootCode,
  type ComboFailureCooldownScope,
  type ComboFailureDecision,
} from "./failover-moderation";

// The verdict lives in a dependency-free leaf so the presentation classifier can share it.
export { isDefiniteContextOverflow };
export * from "./failover-cooldowns";
export {
  envelopeErrorRecord,
  envelopeRecordCode,
  http400ErrorRecord,
  isMalformedResponseFormatRecord,
  isMalformedResponseFormatRequest,
  isOpenRouterOpaque400Envelope,
  isOpenRouterOpaque400EnvelopeRoot,
  isOpenRouterOpaque400Record,
  isProviderModerationRefusal,
  upstreamEnvelopeRootCode,
  type ComboFailureCooldownScope,
  type ComboFailureDecision,
} from "./failover-moderation";

function isUncodedUpstream400(
  status: number,
  message: string,
  code?: string | number | null,
  options?: {
    malformedResponseFormat?: boolean;
    openRouterOpaque400?: boolean;
  },
): boolean {
  const normalized = normalizedFailureCode(code);
  if (status !== 400 || (normalized !== "" && normalized !== "400")) return false;
  const malformed = options?.malformedResponseFormat !== undefined
    ? options.malformedResponseFormat
    : isMalformedResponseFormatRequest(status, message);
  if (malformed) return false;
  return options?.openRouterOpaque400 !== undefined
    ? options.openRouterOpaque400
    : isOpenRouterOpaque400Envelope(message);
}

/**
 * xAI can reject a model/account effort rung with this exact vendor envelope. It is target-local
 * evidence for a combo: the same model may accept a lower rung, or a later target may accept the
 * request. Keep the match exact so unrelated invalid arguments stay terminal.
 */
const EXACT_EFFORT_COMPATIBLE_CODES = new Set(["", "invalid_request_error", "invalid_argument"]);
const EXACT_EFFORT_COMPATIBLE_TYPES = new Set(["", "invalid_request_error", "upstream_error"]);

function hasIncompatibleDiagnosticCarrier(val: unknown, depth = 0): boolean {
  if (val === undefined || val === null) return false;
  if (depth > 8) return true;
  if (Array.isArray(val)) {
    if (val.length > 32) return true;
    for (const item of val) {
      if (hasIncompatibleDiagnosticCarrier(item, depth + 1)) return true;
    }
    return false;
  }
  if (typeof val === "string") {
    try {
      const parsed = JSON.parse(val);
      if (parsed && typeof parsed === "object") {
        return hasIncompatibleDiagnosticCarrier(parsed, depth + 1);
      }
      return true;
    } catch {
      return true;
    }
  }
  if (typeof val === "object") {
    const rec = val as Record<string, unknown>;
    if (rec.param !== undefined && rec.param !== null) {
      if (typeof rec.param !== "string") return true;
      const param = rec.param.trim().toLowerCase();
      if (param.length > 0 && param !== "reasoning_effort" && param !== "reasoning.effort") return true;
    }
    if (rec.code !== undefined && rec.code !== null) {
      if (typeof rec.code !== "string") return true;
      if (!EXACT_EFFORT_COMPATIBLE_CODES.has(normalizedFailureCode(rec.code))) return true;
    }
    if (rec.type !== undefined && rec.type !== null) {
      if (typeof rec.type !== "string") return true;
      if (!EXACT_EFFORT_COMPATIBLE_TYPES.has(normalizedFailureCode(rec.type))) return true;
    }
    if (rec.error !== undefined && rec.error !== null) {
      if (hasIncompatibleDiagnosticCarrier(rec.error, depth + 1)) return true;
    }
    if (rec.response !== undefined && rec.response !== null) {
      if (hasIncompatibleDiagnosticCarrier(rec.response, depth + 1)) return true;
    }
    if (rec.last_error !== undefined && rec.last_error !== null) {
      if (hasIncompatibleDiagnosticCarrier(rec.last_error, depth + 1)) return true;
    }
    if (rec.details !== undefined && rec.details !== null) {
      if (hasIncompatibleDiagnosticCarrier(rec.details, depth + 1)) return true;
    }
    if (rec.detail !== undefined && rec.detail !== null) {
      if (hasIncompatibleDiagnosticCarrier(rec.detail, depth + 1)) return true;
    }
    if (rec.errors !== undefined && rec.errors !== null) {
      if (hasIncompatibleDiagnosticCarrier(rec.errors, depth + 1)) return true;
    }
    if (rec.message !== undefined && rec.message !== null) {
      if (typeof rec.message !== "string" || rec.message !== "Invalid reasoning effort.") return true;
    }
    return false;
  }
  return false;
}

function isExactInvalidReasoningEffortRefusal(status: number, message: string, code?: string | null): boolean {
  if (status !== 400 || message.length > 16_384) return false;
  if (code !== undefined && code !== null && typeof code !== "string") return false;
  const outerCode = normalizedFailureCode(code);
  if (!EXACT_EFFORT_COMPATIBLE_CODES.has(outerCode)) return false;
  if (isHardPolicyOrOriginRefusal(message) || hasConflictingReasoningEffortCode(message, 16_384)) return false;
  let text = message.trim();
  for (let depth = 0; depth < 3; depth += 1) {
    if (text.startsWith("Provider error 400: ")) text = text.slice("Provider error 400: ".length).trim();
    if (text.startsWith("data:") && !text.includes("\n")) text = text.slice("data:".length).trim();
    let payload: unknown;
    try { payload = JSON.parse(text); } catch { return false; };
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
    const root = payload as Record<string, unknown>;
    if (root.code !== undefined && root.code !== null && typeof root.code !== "string") return false;
    if (root.type !== undefined && root.type !== null && typeof root.type !== "string") return false;
    if (root.message !== undefined && root.message !== null && typeof root.message !== "string") return false;
    if (root.param !== undefined && root.param !== null) {
      if (typeof root.param !== "string") return false;
      const param = root.param.trim().toLowerCase();
      if (param !== "reasoning_effort" && param !== "reasoning.effort") return false;
    }
    const rootCode = normalizedFailureCode(root.code as string | undefined);
    const rootType = normalizedFailureCode(root.type as string | undefined);
    if (!EXACT_EFFORT_COMPATIBLE_CODES.has(rootCode)) return false;
    if (!EXACT_EFFORT_COMPATIBLE_TYPES.has(rootType)) return false;
    if (root.response !== undefined && root.response !== null) return false;
    if (root.last_error !== undefined && root.last_error !== null) return false;
    if (hasIncompatibleDiagnosticCarrier(root.details)) return false;
    if (hasIncompatibleDiagnosticCarrier(root.detail)) return false;
    if (hasIncompatibleDiagnosticCarrier(root.errors)) return false;
    if (rootCode === "invalid_argument"
      && root.error === "Invalid reasoning effort."
      && (root.type === undefined || root.type === "invalid_request_error")
      && (root.param === undefined || root.param === "reasoning_effort" || root.param === "reasoning.effort")) {
      if (root.message !== undefined && root.message !== null && root.message !== "Invalid reasoning effort.") return false;
      return true;
    }
    const error = root.error;
    if (!error || typeof error !== "object" || Array.isArray(error)) return false;
    const record = error as Record<string, unknown>;
    if (record.code !== undefined && record.code !== null && typeof record.code !== "string") return false;
    if (record.type !== undefined && record.type !== null && typeof record.type !== "string") return false;
    if (record.message !== undefined && record.message !== null && typeof record.message !== "string") return false;
    if (record.error !== undefined && record.error !== null && typeof record.error !== "string") return false;
    if (record.param !== undefined && record.param !== null) {
      if (typeof record.param !== "string") return false;
      const param = record.param.trim().toLowerCase();
      if (param !== "reasoning_effort" && param !== "reasoning.effort") return false;
    }
    if (root.param !== undefined && root.param !== null && record.param !== undefined && record.param !== null) {
      if (root.param.trim().toLowerCase() !== record.param.trim().toLowerCase()) return false;
    }
    const errorCode = normalizedFailureCode(record.code as string | undefined);
    const errorType = normalizedFailureCode(record.type as string | undefined);
    if (!EXACT_EFFORT_COMPATIBLE_CODES.has(errorCode)) return false;
    if (!EXACT_EFFORT_COMPATIBLE_TYPES.has(errorType)) return false;
    if (record.response !== undefined && record.response !== null) return false;
    if (record.last_error !== undefined && record.last_error !== null) return false;
    if (hasIncompatibleDiagnosticCarrier(record.details)) return false;
    if (hasIncompatibleDiagnosticCarrier(record.detail)) return false;
    if (hasIncompatibleDiagnosticCarrier(record.errors)) return false;
    if (record.type === "upstream_error" && typeof record.message === "string"
      && record.message.startsWith("Provider error 400: ")
      && EXACT_EFFORT_COMPATIBLE_CODES.has(errorCode)) {
      text = record.message;
      continue;
    }
    if (root.type === "upstream_error" && typeof root.message === "string"
      && root.message.startsWith("Provider error 400: ")
      && EXACT_EFFORT_COMPATIBLE_CODES.has(rootCode)) {
      text = root.message;
      continue;
    }
    if (root.message !== undefined && root.message !== null && root.message !== "Invalid reasoning effort.") return false;
    if (record.error !== undefined && record.error !== null && record.error !== "Invalid reasoning effort.") return false;
    return record.type === "invalid_request_error"
      && record.message === "Invalid reasoning effort."
      && EXACT_EFFORT_COMPATIBLE_CODES.has(errorCode)
      && (record.param === undefined || record.param === "reasoning_effort" || record.param === "reasoning.effort");
  }
  return false;
}

/**
 * A spent account window, by structured code or upstream prose. Status is deliberately not
 * consulted: the ChatGPT Codex backend reports a depleted plan window as HTTP 502
 * `upstream_server_error` carrying `The usage limit has been reached`, never the documented 429,
 * so any status gate misses it. Read in exactly ONE place -- the cooldown DURATION fallback. A
 * status-blind prose match is safe for choosing how long to wait; it is not safe for choosing
 * what to black out, so `isProviderScopedQuotaCap` and the scope/decision paths stay untouched
 * and a Codex 502 still resolves `target` scope and `hop` through `status >= 500`.
 */
// `1308` is the vendor code for a spent five-hour window and carries no prose of its own when the
// upstream reports it bare, so it belongs here too. The rest of QUOTA_LIMIT_CODES stays out: those
// are quota-limit codes whose window length this gateway has no evidence for, and guessing long on
// them would hold a target that may clear sooner.
function isRequestLocalFreePromptCap(
  status: number | undefined,
  message: string,
  code?: string | null,
): boolean {
  if (status !== 400 && status !== 422) return false;
  const text = message.toLowerCase();
  if (normalizedFailureCode(code) === "free_rate_limited") return true;
  if (text.includes("err_free_prompt_cap")) return true;
  return text.includes("free tier") && (text.includes("single request") || text.includes("prompt"));
}

/**
 * Failures that describe the SHAPE of this request rather than the health of the target.
 * Cooling anything for these is wrong twice over: the target is fine, and the next request
 * (shorter prompt, smaller tool catalog) would have succeeded against it.
 */
const REQUEST_SHAPE_FAILURE_CODES = new Set([
  "input_admission_refused",
  "context_length_exceeded",
  "tool_catalog_too_large",
  "cursor_root_envelope_limit",
  "target_incompatible",
  // A route that cannot read the request's media (image input to a text-only CLI route) is
  // healthy for every other request, so cooling it would only block unrelated turns.
  "unsupported_input_modality",
  // A request whose token cap was reached before output was produced is request-specific;
  // the candidate remains healthy for subsequent requests with larger limits.
  "zero_output_token_limit",
]);

/** Credential/billing failures that every target sharing the provider inherits. */
function isRequestLocalTargetIncompatibility(status: number, message: string, code?: string | null): boolean {
  if (isExactInvalidReasoningEffortRefusal(status, message, code)) return true;
  if (status !== 400 || message.length > 16_384) return false;
  const genericCodes = new Set(["", "invalid_request_error", "unsupported_parameter", "unsupported_value"]);
  if (!genericCodes.has(normalizedFailureCode(code))) return false;
  let text = message.trim();
  for (let depth = 0; depth < 3; depth += 1) {
    if (text.startsWith("Provider error 400: ")) text = text.slice("Provider error 400: ".length);
    let payload: unknown;
    try { payload = JSON.parse(text); } catch { return false; }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
    const root = payload as Record<string, unknown>;
    if (root.code !== undefined && root.code !== null && typeof root.code !== "string") return false;
    if (root.type !== undefined && root.type !== null && typeof root.type !== "string") return false;
    if (root.param !== undefined && root.param !== null && typeof root.param !== "string") return false;
    const rootCode = normalizedFailureCode(root.code as string | undefined);
    if (!genericCodes.has(rootCode)) return false;
    if (root.type !== undefined && root.type !== null && root.type !== "invalid_request_error" && root.type !== "upstream_error") return false;
    const error = root.error;
    if (!error || typeof error !== "object" || Array.isArray(error)) return false;
    const e = error as Record<string, unknown>;
    if (e.code !== undefined && e.code !== null && typeof e.code !== "string") return false;
    if (root.param !== undefined && root.param !== null && typeof e.param === "string") {
      if (root.param.trim().toLowerCase() !== e.param.trim().toLowerCase()) return false;
    }
    const errorCode = normalizedFailureCode(typeof e.code === "string" ? e.code : undefined);
    if (!genericCodes.has(errorCode) || typeof e.message !== "string") return false;
    if (e.type !== "invalid_request_error" && e.type !== "upstream_error") return false;
    if (e.message.startsWith("Provider error 400: ") && e.param === undefined
      && (errorCode === "" || errorCode === "invalid_request_error")) {
      text = e.message;
      continue;
    }
    if (e.type !== "invalid_request_error") return false;
    if (e.message === "Unsupported parameter: user") {
      return (e.param === undefined || e.param === "user") && errorCode !== "unsupported_value";
    }
    if (errorCode === "unsupported_value"
      && (e.param === "reasoning.effort" || e.param === "reasoning_effort")
      && e.message.startsWith("Unsupported value:") && e.message.includes("not supported")) return true;
    if (e.code === null
      && e.param === "reasoning_effort"
      && /^Function tools with reasoning_effort are not supported for gpt-6-astra(?:-\d{4}-\d{2}-\d{2})? in \/v1\/chat\/completions\. To use function tools, use \/v1\/responses or set reasoning_effort to 'none'\.$/.test(e.message)) return true;
    return e.param === "input"
      && (errorCode === "" || errorCode === "invalid_request_error")
      && /^Model '[^']{1,256}' does not support image inputs\./.test(e.message);
  }
  return false;
}

/**
 * Codes a gateway uses when it declines a request field it cannot serve.
 *
 * Wider than the set {@link isRequestLocalTargetIncompatibility} accepts, by exactly one member:
 * Alibaba's gateway reports `invalid_parameter_error`. It is kept in its own set rather than
 * added to the shared one, because that set also governs the `user` parameter and image-input
 * branches and widening it there would admit shapes those branches were reasoned about without.
 */
const RESPONSE_FORMAT_REFUSAL_CODES = new Set([
  "",
  "invalid_request_error",
  "invalid_parameter_error",
  "unsupported_parameter",
  "unsupported_value",
]);

/**
 * Does this message say the target cannot PROVIDE `response_format`, rather than that the
 * request's `response_format` was malformed?
 *
 * That distinction is the whole point of #4903 and it is why neither obvious option was taken.
 * Hopping on every 400 would replay a genuinely malformed request against every remaining
 * target. Dropping `response_format` would silently change the output contract the caller
 * asked for, on a path whose entire purpose is a structured result.
 *
 * So both halves are required: the message must name the field, AND it must say the field is
 * unavailable or unsupported. "Invalid schema for response_format" names the field and claims
 * nothing about capability, so it stays terminal.
 *
 * `param` may be absent or explicitly null -- the reported gateway sends `param: null` -- but a
 * param naming a DIFFERENT field contradicts the message and fails closed.
 */
function namesResponseFormatIncapability(message: string, param: unknown): boolean {
  if (param !== undefined && param !== null && param !== "response_format") return false;
  const text = message.toLowerCase();
  if (!text.includes("response_format")) return false;
  return /(unavailable|not available|unsupported|not supported|does not support|doesn't support|cannot be used|is not enabled)/u
    .test(text);
}

/**
 * A `response_format` capability gap is target-local: this model cannot produce the requested
 * output shape, which says nothing about the next target in the combo.
 *
 * Reported against a shadow title-generation call, where a combo's first target rejects
 * `response_format` and the chain stops instead of trying the target behind it (#4903).
 *
 * The next target receives the SAME request, `response_format` included, so a target that can
 * honour the contract honours it and one that cannot is skipped in turn. Traversal stays finite
 * because combo excludes each attempted target and policy tries each candidate once.
 *
 * The envelope is bounded exactly like {@link isRequestLocalTargetIncompatibility}: an intact
 * provider JSON object, a depth budget, `type: "invalid_request_error"`, and a code from a
 * closed set. Nothing is inferred from echoed prompt text and no field is removed.
 */
function isResponseFormatCapabilityRefusal(
  status: number,
  message: string,
  code?: string | null,
): boolean {
  if (status !== 400 || message.length > 16_384) return false;
  if (!RESPONSE_FORMAT_REFUSAL_CODES.has(normalizedFailureCode(code))) return false;
  let text = message.trim();
  for (let depth = 0; depth < 3; depth += 1) {
    if (text.startsWith("Provider error 400: ")) {
      text = text.slice("Provider error 400: ".length).trim();
    }
    // A chat gateway can report the refusal inside a single SSE frame, and the combo consumer
    // keeps the raw text when that frame stops the error object from being extracted -- which is
    // why the reported classification text reads `data: {"error":...}` and why the structured
    // code arrives undefined. Exactly one `data:` prefix is removed, and only when the body is
    // one line: this unwraps a single frame rather than parsing a stream, so a multi-event body
    // is left alone and still fails closed.
    if (text.startsWith("data:") && !text.includes("\n")) {
      text = text.slice("data:".length).trim();
    }
    let payload: unknown;
    try { payload = JSON.parse(text); } catch { return false; }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
    const error = (payload as Record<string, unknown>).error;
    if (!error || typeof error !== "object" || Array.isArray(error)) return false;
    const e = error as Record<string, unknown>;
    if (e.code !== undefined && e.code !== null && typeof e.code !== "string") return false;
    if (typeof e.message !== "string") return false;
    // Our own wrapper, re-wrapped by a downstream hop. Peel it and look again, within budget.
    if (e.message.startsWith("Provider error 400: ") && e.param === undefined) {
      text = e.message;
      continue;
    }
    if (e.type !== "invalid_request_error") return false;
    const errorCode = normalizedFailureCode(typeof e.code === "string" ? e.code : undefined);
    if (!RESPONSE_FORMAT_REFUSAL_CODES.has(errorCode)) return false;
    return namesResponseFormatIncapability(e.message, e.param);
  }
  return false;
}

/**
 * Codes, types and params an unoffered-tool-call refusal may carry. The reported carrier uses
 * `type: "upstream_error"` with `code: null` -- an aggregator re-wrapping the model backend's
 * 400 -- while request-validation spellings stay accepted because gateways disagree on which
 * they emit. Anything outside these closed sets fails closed.
 */
const UNOFFERED_TOOL_CALL_CODES = new Set(["", "invalid_request_error", "invalid_argument", "upstream_error"]);
const UNOFFERED_TOOL_CALL_TYPES = new Set(["", "invalid_request_error", "upstream_error", "ai_apicallerror"]);
const UNOFFERED_TOOL_CALL_PARAMS = new Set(["tools", "tool_choice"]);
/**
 * The provider's own verdict sentences for target-local model failures, each anchored so a
 * validation message that merely quotes or reflects one cannot impersonate the verdict -- the
 * same failure mode moderation-refusal matching guards against. Both observed carriers arrive
 * as `type: "upstream_error"` with `code: null` behind aggregator re-wraps.
 */
const UNOFFERED_TOOL_CALL_MESSAGES = [
  /^the model called a function that was not offered in tools\.?$/i,
  /^the model returned an unexpected parser control marker; no output was published\.?$/i,
] as const;
/** Sibling records that could smuggle a competing verdict this classifier does not inspect. */
const UNOFFERED_TOOL_CALL_CARRIERS = ["response", "last_error", "details", "detail", "errors"] as const;

function isUnofferedToolCallVerdict(text: string): boolean {
  const value = text.trim().replace(/^Provider error \d{3}: /, "").trim();
  return UNOFFERED_TOOL_CALL_MESSAGES.some(pattern => pattern.test(value));
}

/**
 * A root message that carries its own envelope prefix is peeled and its contents must still
 * support the verdict: `Provider error 400: Invalid value for tools` contradicts a nested
 * refusal even though the prefix itself is recognized.
 */
function isUnofferedToolCallCarrierVerdict(text: string): boolean {
  let value = text.trim();
  for (let depth = 0; depth < 3; depth += 1) {
    const proxyPrefix = /^Provider error \d{3}: /.exec(value);
    if (proxyPrefix) {
      value = value.slice(proxyPrefix[0].length).trim();
      continue;
    }
    if (value.startsWith("data:") && !value.includes("\n")) {
      value = value.slice("data:".length).trim();
      continue;
    }
    break;
  }
  return isUnofferedToolCallVerdict(value);
}

function hasUnofferedToolCallCarrierPrefix(text: string): boolean {
  return /^Provider error \d{3}: /.test(text) || (text.startsWith("data:") && !text.includes("\n"));
}

function unofferedToolCallRecordShape(record: Record<string, unknown>): boolean {
  if (record.code !== undefined && record.code !== null && typeof record.code !== "string" && typeof record.code !== "number") return false;
  if (record.type !== undefined && record.type !== null && typeof record.type !== "string") return false;
  if (record.param !== undefined && record.param !== null) {
    if (typeof record.param === "string") {
      if (!UNOFFERED_TOOL_CALL_PARAMS.has(record.param.trim().toLowerCase())) return false;
    } else if (typeof record.param === "object" && !Array.isArray(record.param)) {
      // An AI-SDK gateway wraps the verdict in an error object under `param`; accept it only
      // when a nested string field independently carries the same anchored verdict, so the
      // object cannot smuggle a different claim.
      const nested = record.param as Record<string, unknown>;
      const diagnostics = [nested.error, nested.message].filter((v) => v !== undefined && v !== null);
      if (diagnostics.length === 0) return false;
      for (const diagnostic of diagnostics) {
        if (typeof diagnostic !== "string" || !isUnofferedToolCallVerdict(diagnostic)) return false;
      }
      // The nested record is held to the same closed code/type sets and carrier ban as the
      // envelope, so a policy code tucked inside `param` cannot ride the verdict into a hop.
      if (nested.param !== undefined && nested.param !== null) return false;
      if (nested.code !== undefined && nested.code !== null
        && (typeof nested.code !== "string" && typeof nested.code !== "number"
          || !UNOFFERED_TOOL_CALL_CODES.has(normalizedFailureCode(nested.code)))) return false;
      if (nested.type !== undefined && nested.type !== null
        && (typeof nested.type !== "string" || !UNOFFERED_TOOL_CALL_TYPES.has(normalizedFailureCode(nested.type)))) return false;
      if (UNOFFERED_TOOL_CALL_CARRIERS.some(carrier => nested[carrier] !== undefined && nested[carrier] !== null)) return false;
    } else {
      return false;
    }
  }
  if (!UNOFFERED_TOOL_CALL_CODES.has(normalizedFailureCode(record.code as string | number | undefined))) return false;
  if (!UNOFFERED_TOOL_CALL_TYPES.has(normalizedFailureCode(record.type as string | undefined))) return false;
  for (const carrier of UNOFFERED_TOOL_CALL_CARRIERS) {
    if (record[carrier] !== undefined && record[carrier] !== null) return false;
  }
  return true;
}

/**
 * A target-local model verdict -- an unoffered tool call, or output the transport could not
 * publish -- is evidence a later combo target may not repeat: the provider answered, the
 * request fit, and the failure arrives before any output commits, so advancing is replay-safe.
 *
 * The envelope is bounded like its siblings: a depth budget, one `Provider error NNN:` or
 * single-line `data:` unwrap per level, closed code/type/param sets, and fail-closed treatment
 * of any record carrying a competing diagnostic carrier or a contradicting root message.
 * Bare verdict text is also a carrier: a chat gateway can surface the sentence with no JSON
 * envelope at all.
 */
export function isUnofferedToolCallRefusal(
  status: number,
  message: string,
  code?: string | number | null,
): boolean {
  if (status !== 400 || message.length > 16_384) return false;
  if (code !== undefined && code !== null && typeof code !== "string" && typeof code !== "number") return false;
  if (!UNOFFERED_TOOL_CALL_CODES.has(normalizedFailureCode(code))) return false;
  let text = message.trim();
  for (let depth = 0; depth < 4; depth += 1) {
    const proxyPrefix = /^Provider error \d{3}: /.exec(text);
    if (proxyPrefix) text = text.slice(proxyPrefix[0].length).trim();
    if (text.startsWith("data:") && !text.includes("\n")) text = text.slice("data:".length).trim();
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      return isUnofferedToolCallVerdict(text);
    }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
    const root = payload as Record<string, unknown>;
    if (!unofferedToolCallRecordShape(root)) return false;
    const error = root.error;
    // A nested verdict must agree with the root's own message. When the root carries no error
    // record its message IS the payload carrier and is validated by the flat path below.
    if (error !== undefined && error !== null
      && typeof root.message === "string" && root.message.trim() !== ""
      && !isUnofferedToolCallCarrierVerdict(root.message)) return false;
    if (error === undefined || error === null) {
      if (typeof root.message !== "string") return false;
      if (hasUnofferedToolCallCarrierPrefix(root.message.trim())) {
        text = root.message.trim();
        continue;
      }
      return isUnofferedToolCallVerdict(root.message);
    }
    if (typeof error === "string") {
      if (hasUnofferedToolCallCarrierPrefix(error.trim())) {
        text = error.trim();
        continue;
      }
      return isUnofferedToolCallVerdict(error);
    }
    if (typeof error !== "object" || Array.isArray(error)) return false;
    const record = error as Record<string, unknown>;
    if (!unofferedToolCallRecordShape(record)) return false;
    if (record.error !== undefined && record.error !== null) {
      if (typeof record.error !== "string") return false;
      if (record.error.trim() !== "" && !isUnofferedToolCallVerdict(record.error)) return false;
    }
    if (root.param !== undefined && root.param !== null && record.param !== undefined && record.param !== null
      && String(root.param).trim().toLowerCase() !== String(record.param).trim().toLowerCase()) return false;
    if (typeof record.message !== "string") return false;
    const inner = record.message.trim();
    if (hasUnofferedToolCallCarrierPrefix(inner)) {
      // Our own wrapper, re-wrapped by a downstream hop. Peel it and look again, within budget.
      text = inner;
      continue;
    }
    return isUnofferedToolCallVerdict(record.message);
  }
  return false;
}

/** The classification text the combo path bounds a body to (src/server/responses/core-errors.ts). */

export function comboFailureCooldownScope(
  status: number,
  message: string,
  options?: {
    code?: string | number | null;
    rootCode?: string | null;
    type?: string | null;
    retryAfter?: string | null;
    now?: number;
    transientRateLimit402?: boolean;
    malformedResponseFormat?: boolean;
    openRouterOpaque400?: boolean;
    unofferedToolCallRefusal?: boolean;
    /** Whole-body moderation verdict from a reader that saw the complete bounded body. */
    providerModerationRefusal?: boolean;
  },
): ComboFailureCooldownScope {
  const rawCode = typeof options?.code === "number" ? String(options.code) : options?.code;
  const code = normalizedFailureCode(rawCode);
  if (options?.transientRateLimit402 === true || (options?.transientRateLimit402 !== false && isShortOpenRouterInFlightBudget402({
    status,
    code: rawCode ?? undefined,
    rootCode: options?.rootCode ?? undefined,
    type: options?.type ?? undefined,
    retryAfter: options?.retryAfter,
    now: options?.now,
  }))) {
    return "target";
  }
  if (isAnthropicBillingFailure(status, message, rawCode)) return "provider";
  if (status !== 413 && !isDefiniteContextOverflow(status, message) && !isSpendingCapacityThrottleText(message)
    && isCreditOrBudgetExhaustedRefusal({ status, code: rawCode, rootCode: options?.rootCode, type: options?.type, message })) {
    return "provider";
  }
  // Request-shape refusals first: an oversized request must not cool a healthy target.
  // A native transport can surface a zero-output model overflow as a generic
  // upstream_server_error carrying precise context-window prose, so consult the bounded
  // message classifier too: that target is healthy, the turn was simply too large for it.
  if (
    status === 413
    || REQUEST_SHAPE_FAILURE_CODES.has(code)
    || isRequestLocalFreePromptCap(status, message, rawCode)
    || isProviderTargetContextOverflow(status, message, rawCode)
    || isDefiniteContextOverflow(status, message)
    || isRequestLocalTargetIncompatibility(status, message, rawCode)
    // A capability gap says the target is healthy and the request did not fit it, which is the
    // same reason every other entry here refuses to cool a target.
    || isResponseFormatCapabilityRefusal(status, message, rawCode)
    // The provider answered and its model simply called a function it was never offered: the
    // request fit and the target is healthy, so this must not cool it either. A caller that
    // classified the intact bounded body supplies the verdict directly; the display-truncated
    // text here would fail the envelope parse on a long body.
    || (options?.unofferedToolCallRefusal !== undefined
      ? options.unofferedToolCallRefusal
      : isUnofferedToolCallRefusal(status, message, rawCode))
  ) return "none";
  if (isProviderScopedQuotaCap(status, message, rawCode)) return "provider";
  // A rejected or unpaid credential is provider-wide evidence: every target that routes
  // through the same provider row carries the same key and will fail identically.
  if (status === 401 || status === 402 || status === 403) return "provider";
  if (PROVIDER_SCOPED_FAILURE_CODES.has(code)) return "provider";
  // A moderation verdict is target-local, but only after quota and credential evidence had its
  // say: a refusing key beside moderation prose still cools its provider.
  if (providerModerationHop(status, message, rawCode, options?.providerModerationRefusal, options?.malformedResponseFormat)) return "none";
  // OpenRouter's opaque numeric-code wrapper may be target-specific (for example a gateway
  // rejecting a model's translated payload). It may advance the combo, but says nothing about
  // target health and must not quarantine the target.
  if (isUncodedUpstream400(status, message, rawCode, options)) return "none";
  return "target";
}

function isModelLifecycleGone(
  status: number,
  message: string,
  code?: string | null,
): boolean {
  if (status !== 410) return false;
  const normalizedCode = code?.trim().toLowerCase().replaceAll("-", "_");
  if ([
    "model_deprecated",
    "model_end_of_life",
    "model_eol",
    "model_not_found",
    "model_retired",
  ].includes(normalizedCode ?? "")) return true;
  const text = message.toLowerCase();
  return /\bmodel\b/.test(text) && (
    /\bend[ -]of[ -]life\b/.test(text)
    || /\bno longer available\b/.test(text)
    || /\b(?:deprecated|retired|retirement|sunset|decommissioned)\b/.test(text)
  );
}

function isProviderTargetContextOverflow(
  status: number,
  message: string,
  code?: string | null,
): boolean {
  if (status !== 400) return false;
  const normalizedCode = normalizedFailureCode(code);
  const text = message.toLowerCase();
  if (text.includes("invalid_request_prompt_too_long")) return true;
  return normalizedCode === "5059"
    && /\bprompt\s+\d+\s*>\s*\d+\s+maximum context length\b/i.test(message);
}

const CODEX_ACCOUNT_MODEL_REFUSAL = /^The '[^']{1,256}' model is not supported when using Codex with a ChatGPT account\.$/;

export type CodexAccountModelRefusal = "other" | "refusal" | "ambiguous";

/** Inspect only the original root and its own response record, before carrier selection. */
export function hasConflictingCodexModelRefusalEnvelopes(status: number, payload: unknown): boolean {
  if (status !== 400 || !payload || typeof payload !== "object" || Array.isArray(payload)) return false;
  const response = Object.hasOwn(payload, "response") ? (payload as Record<string, unknown>).response : undefined;
  const nested = response && typeof response === "object" && !Array.isArray(response) ? response : undefined;
  return (Object.hasOwn(payload, "detail") || !!nested && Object.hasOwn(nested, "detail"))
    && (Object.hasOwn(payload, "error") || !!nested && Object.hasOwn(nested, "error"));
}

/** Inspect an already parsed, bounded error frame without copying or walking its body. */
export function codexAccountModelRefusalPayload(status: number, payload: unknown): CodexAccountModelRefusal {
  if (status !== 400 || !payload || typeof payload !== "object" || Array.isArray(payload)) return "other";
  if (Object.hasOwn(payload, "detail") && Object.hasOwn(payload, "error")) return "ambiguous";
  const { detail, error } = payload as { detail?: unknown; error?: unknown };
  const field = typeof detail === "string" ? detail
    : error && typeof error === "object" && !Array.isArray(error)
      && typeof (error as Record<string, unknown>).message === "string"
      ? (error as { message: string }).message : undefined;
  return field !== undefined && CODEX_ACCOUNT_MODEL_REFUSAL.test(field) ? "refusal" : "other";
}

/** One complete, bounded HTTP envelope; accept only a single exact status prefix. */
function parseCodexRefusalEnvelope(status: number, message: string): { text: string; payload: unknown } | undefined {
  if (status !== 400 || message.length > 16_384) return undefined;
  let text = message.trim();
  if (text.startsWith("Provider error 400: ")) text = text.slice("Provider error 400: ".length);
  let payload: unknown;
  try { payload = JSON.parse(text); } catch { /* Bare refusal text is also a supported carrier. */ }
  return { text, payload };
}

/** Only allowlisted hard stops cross the same HTTP boundary as positive refusal evidence. */
export function codexAccountModelRefusalHardStopCode(status: number, message: string): string | undefined {
  const payload = parseCodexRefusalEnvelope(status, message)?.payload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  const root = payload as Record<string, unknown>;
  const response = Object.hasOwn(root, "response") ? root.response : undefined;
  const records = response && typeof response === "object" && !Array.isArray(response)
    ? [root, response as Record<string, unknown>] : [root];
  for (const record of records) {
    const error = record.error && typeof record.error === "object" && !Array.isArray(record.error)
      ? record.error as Record<string, unknown> : undefined;
    // Diagnostic type is never code evidence, even when a code is absent or malformed.
    for (const code of [error?.code, record.code]) {
      if (typeof code !== "string") continue;
      if (isNonReplayableUpstreamCode(code) || isCyberPolicyCode(code)) return code;
      if (normalizedFailureCode(code) === "origin_rejected") return "origin_rejected";
    }
  }
  return undefined;
}

/** A bounded fallback signal, never credential or account-entitlement evidence. */
export function codexAccountModelRefusal(
  status: number, message: string, options?: { allowNestedResponse?: boolean },
): CodexAccountModelRefusal {
  const envelope = parseCodexRefusalEnvelope(status, message);
  if (!envelope) return "other";
  if (CODEX_ACCOUNT_MODEL_REFUSAL.test(envelope.text)) return "refusal";
  const payload = envelope.payload;
  if (hasConflictingCodexModelRefusalEnvelopes(status, payload)) return "ambiguous";
  // A present root carrier stays authoritative, even when malformed or nonmatching.
  if (options?.allowNestedResponse !== false && payload && typeof payload === "object" && !Array.isArray(payload)
    && !Object.hasOwn(payload, "detail") && !Object.hasOwn(payload, "error")
    && Object.hasOwn(payload, "response")) {
    return codexAccountModelRefusalPayload(status, (payload as Record<string, unknown>).response);
  }
  return codexAccountModelRefusalPayload(status, payload);
}

/**
 * Decide whether a zero-output combo failure can move to another eligible target.
 *
 * `rootCode` is the envelope root's own structured code when the record `code` came from is a
 * nested one. Told about both, this applies the same rule for every transport: each code must
 * authorize the hop on its own, so a root hard stop is never hidden behind a retryable record
 * and a retryable pair is not stopped merely because the envelope states them twice.
 */
export function comboFailureDecision(
  status: number,
  message: string,
  options?: {
    code?: string | number | null;
    /** The envelope root's own code when it differs from `code`; absent or blank states none. */
    rootCode?: string | number | null;
    codexModelRefusal?: CodexAccountModelRefusal;
    failedAdapter?: string;
    /** The caller proved the failure is an adapter-normalized plan refusal (`isModelNotInPlanRefusal`). */
    verifiedPlanRefusal?: boolean;
    malformedResponseFormat?: boolean;
    openRouterOpaque400?: boolean;
    unofferedToolCallRefusal?: boolean;
    /** Whole-body moderation verdict from a reader that saw the complete bounded body. */
    providerModerationRefusal?: boolean;
  },
): ComboFailureDecision {
  const rootRawCode = typeof options?.rootCode === "number" ? String(options.rootCode) : options?.rootCode;
  const nestedRawCode = typeof options?.code === "number" ? String(options.code) : options?.code;
  const rootCode = normalizedFailureCode(rootRawCode);
  const nestedCode = normalizedFailureCode(nestedRawCode);
  if (rootCode !== "" && rootCode !== nestedCode) {
    if (nestedCode === "") return decideComboFailure(status, message, { ...options, code: rootRawCode });
    const rootDecision = decideComboFailure(status, message, { ...options, code: rootRawCode });
    if (rootDecision === "stop") return "stop";
    return decideComboFailure(status, message, { ...options, code: nestedRawCode }) === "hop"
      ? "hop" : "stop";
  }
  return decideComboFailure(status, message, options);
}

function decideComboFailure(
  status: number,
  message: string,
  options?: {
    code?: string | number | null;
    codexModelRefusal?: CodexAccountModelRefusal;
    failedAdapter?: string;
    verifiedPlanRefusal?: boolean;
    malformedResponseFormat?: boolean;
    openRouterOpaque400?: boolean;
    unofferedToolCallRefusal?: boolean;
    /** Whole-body moderation verdict from a reader that saw the complete bounded body. */
    providerModerationRefusal?: boolean;
  },
): ComboFailureDecision {
  if (status === 499) return "stop";
  if (message.toLowerCase().includes("origin_rejected")) return "stop";
  // Structured form of the same hard refusal. The prose test above misses it when the origin
  // reports the code out of band, and every hop rule below -- including the context-overflow
  // one -- must stay subordinate to it.
  const rawCode = typeof options?.code === "number" ? String(options.code) : options?.code;
  if (normalizedFailureCode(rawCode) === "origin_rejected") return "stop";
  // The origin may already be executing this turn (the Codex WebSocket relay sent the create
  // frame and never saw a response event). Hopping would send the same request to a second
  // target while the first may still be generating; the honest status goes to the client.
  if (isNonReplayableUpstreamCode(rawCode)) return "stop";
  // Cyber policy is a hard non-retryable refusal — honor structured code even when
  // classificationText was truncated before the JSON code field.
  if (isCyberPolicyCode(rawCode)) return "stop";
  // HTTP consumers retain hard codes before truncation; SSE metadata owns its selected carrier.
  if (options?.codexModelRefusal === undefined && codexAccountModelRefusalHardStopCode(status, message)) return "stop";
  const modelRefusal = status === 400
    ? options?.codexModelRefusal ?? codexAccountModelRefusal(status, message) : "other";
  // Competing envelopes cannot grant a hop through an earlier structured-code rule either.
  if (modelRefusal === "ambiguous") return "stop";
  // HTTP 410 is normally terminal. A model-specific lifecycle verdict is target-local,
  // however: another provider/model in the declared combo can still serve the request.
  // Require structured lifecycle code or explicit model+lifecycle prose so unrelated
  // application-level 410 responses remain fail-closed.
  if (isModelLifecycleGone(status, message, rawCode)) return "hop";
  const error = classifyError(status, "upstream_error", message);
  if (isCyberPolicyCode(error.code)) return "stop";
  // A provider can expose its own target hard cap with a non-semantic vendor code
  // (for example 5059 + invalid_request_prompt_too_long). That is evidence that this
  // target is too small, not that every later combo target is incapable of serving it.
  if (isProviderTargetContextOverflow(status, message, rawCode)) return "hop";
  // A definite context-window refusal is target-local inside a heterogeneous combo: this model
  // cannot hold the turn, but a later target may have a larger window. Two boundaries keep this
  // safe. It is reached only after cancellation, structured origin/cyber refusals and
  // non-replayable post-send codes have already stopped. And it only ever classifies a failure
  // the combo stream preflight already proved emitted no output: `comboStreamPayloadCommitsOutput`
  // commits the child on any text, tool call or unknown event, and only a zero-output terminal
  // becomes a failure response at all, so a turn whose text the client already saw is never
  // reclassified here.
  if (isDefiniteContextOverflow(status, message)) return "hop";
  // A local input-admission refusal (#1524) says "this candidate cannot fit the request",
  // not "the request is impossible": the next candidate may have a larger context window.
  //
  // This MUST be tested before the generic stop list below. Our own refusal message says
  // "context window" -- that is what it refuses on -- and the classifier remaps that phrase,
  // so checking the stop list first swallowed the signal and ended the chain. Confirmed
  // upstream context refusals already took the bounded message-classification hop above.
  //
  // Matched on the STRUCTURED code only, which classifyError now preserves for our own
  // refusal. A raw substring test would additionally let any upstream override a terminal
  // verdict by echoing the token in prose we do not control.
  //
  // Precise about what this is NOT: an upstream can still SET this code deliberately, since
  // both extractors read the upstream error object. That is bounded rather than dangerous --
  // an upstream already controls other hop signals (429, 5xx), and traversal is finite: policy
  // tries each candidate once via `tried`, and combo excludes each attempted target. So this is
  // structured-code-only, not provably local.
  if (rawCode === "input_admission_refused" || error.code === "input_admission_refused") {
    return "hop";
  }
  // A degenerate completion is target-local evidence: the child ended its turn carrying only
  // reasoning/commentary prelude. Another target can still serve the same request.
  if (rawCode === "degenerate_completion" || error.code === "degenerate_completion") {
    return "hop";
  }
  if (isProviderScopedQuotaCap(status, message, rawCode || error.code)) {
    return "hop";
  }
  // A model-scoped rejection is target-local: this provider does not serve THIS model, which
  // says nothing about the next combo target. Structured code only, plus the explicit prose
  // form upstreams emit when they carry no code, so an unrelated 400 stays terminal.
  const failureCode = normalizedFailureCode(rawCode || error.code);
  // The input-modality refusal is the same kind of verdict: this route cannot read the turn's
  // media, and a later target may. Its 400 would otherwise end the chain as invalid_request_error.
  if (["model_not_found", "model_unavailable", "unsupported_model", "unsupported_input_modality"].includes(failureCode)) {
    return "hop";
  }
  // So is a plan refusal (#7684): this account's plan excludes THIS model, and it cools only the
  // refused target because `comboFailureCooldownScope` reads a 400 as target-scoped. Unlike the
  // codes above it is honoured only with caller-supplied provenance, never from the code alone.
  if (failureCode === "model_not_in_plan" && options?.verifiedPlanRefusal === true) return "hop";
  if (modelRefusal === "refusal") return "hop";
  // `free_rate_limited` no longer routes through `isProviderScopedQuotaCap` (it is a
  // per-request cap, not provider-wide evidence), so keep its hop verdict explicit here.
  if (failureCode === "free_rate_limited") return "hop";
  if (isRequestLocalTargetIncompatibility(status, message, rawCode)) return "hop";
  // Must precede the generic `invalid_request_error` stop below, which is where this refusal
  // ended the chain: the gateway reports `type: "invalid_request_error"`, so the classifier
  // reaches that list and returns terminal before anything can ask whether the next target
  // could have served the request (#4903).
  if (isResponseFormatCapabilityRefusal(status, message, rawCode)) return "hop";
  if (providerModerationHop(status, message, rawCode, options?.providerModerationRefusal, options?.malformedResponseFormat)) return "hop";
  // A model that calls a function the request never offered hallucinated the call: target-local
  // behavior on a healthy target, arriving as a pre-output 400. Must precede the generic
  // invalid_request_error stop, which is where this envelope ended the chain. A caller that
  // classified the intact bounded body supplies the verdict directly; the display-truncated
  // text here would fail the envelope parse on a long body.
  if (options?.unofferedToolCallRefusal !== undefined
    ? options.unofferedToolCallRefusal
    : isUnofferedToolCallRefusal(status, message, rawCode)) return "hop";
  if (isAnthropicBillingFailure(status, message, rawCode)) return "hop";
  if (isAnthropicExtraUsageFailure(status, message, rawCode)) return "hop";
  if (status !== 413 && !isDefiniteContextOverflow(status, message) && !isSpendingCapacityThrottleText(message)
    && isCreditOrBudgetExhaustedRefusal({ status, code: rawCode, message })) {
    return "hop";
  }
  // Kiro's body validator rejects the request for the identity it was routed under. The account
  // layer rotates logins first; this is the no-alternate case, so the next combo target is the
  // only remaining chance to serve the turn. Only a caller that knows the failed target is a Kiro
  // adapter grants it (the words alone prove nothing for another provider); it must precede the
  // generic invalid_request_error stop.
  if (options?.failedAdapter === "kiro" && isKiroAccountProfileRefusal(status, message)) return "hop";
  // A structured account-window exhaustion code is provider-state evidence even inside a
  // 400 / invalid_request_error envelope, so it must precede that stop. Exhaustion prose alone
  // never reaches this arm: a validation error can quote quota wording back (#7625).
  if (hasAccountExhaustionCode(rawCode)) return "hop";
  // OpenRouter can wrap an opaque provider failure as a numeric 400 with `metadata.raw: "ERROR"`
  // and no type. Let a heterogeneous combo try another target in this case, while keeping
  // malformed response_format diagnostics terminal and preserving any structured code.
  if (isUncodedUpstream400(status, message, rawCode, options)) return "hop";
  if (["origin_rejected", "context_length_exceeded", "invalid_request_error"].includes(error.code ?? "")) {
    return "stop";
  }
  // Quota prose inside a request-validation status (400/422) is not authoritative without a
  // structured code: the body can quote prompt or parameter text back (#7625).
  if (error.code === "insufficient_quota" && (status === 400 || status === 422)) return "stop";
  // 402 (payment required) and 425 (too early) are provider-state signals, not verdicts about
  // the request: another combo target can still serve it.
  if ([401, 402, 403, 404, 408, 425, 429].includes(status) || status >= 500) return "hop";
  if ([
    "permission_denied",
    "subscription_required",
    "invalid_api_key",
    "insufficient_quota",
    "payment_required",
    "billing_error",
    "insufficient_balance",
    "rate_limit_exceeded",
    "server_is_overloaded",
    "upstream_server_error",
  ].includes(error.code ?? "")) {
    return "hop";
  }
  return "stop";
}
