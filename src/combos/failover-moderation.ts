import {
  CYBER_POLICY_FALLBACK_MESSAGE,
  TERMINAL_REFUSAL_FALLBACK_MESSAGE,
  classifyError,
  isCyberPolicyCode,
  isCyberPolicyMessage,
  isRateLimitOrQuotaFailureMessage,
  isSubscriptionGateMessage,
  isTerminalRefusalCode,
  safetyRefusalCodeFromMessage,
} from "../lib/errors";
import { isHardPolicyOrOriginRefusal } from "../lib/hard-refusal";
import { isNonReplayableUpstreamCode } from "../lib/upstream-retry";
import { isAnthropicBillingFailure, isAnthropicExtraUsageFailure } from "../providers/anthropic-billing-refusal";
import { isCreditOrBudgetExhaustedRefusal, isSpendingCapacityThrottleText } from "../lib/credit-budget-refusal";
import { isKiroAccountProfileRefusal } from "../adapters/kiro-refusal";
import { isDefiniteContextOverflow } from "../lib/context-overflow-verdict";

export type ComboFailureDecision = "hop" | "stop";
export type ComboFailureCooldownScope = "none" | "target" | "provider";

export function normalizedFailureCode(code?: string | number | null): string {
  if (typeof code === "number") return Number.isFinite(code) ? String(code) : "";
  return code?.trim().toLowerCase().replaceAll("-", "_") ?? "";
}

/** Parse one bounded error body or single SSE data frame into its root record. */
export function parseErrorEnvelope(message: string): Record<string, unknown> | undefined {
  if (message.length > 16_384) return undefined;
  let text = message.trim();
  const proxyPrefix = /^Provider error \d{3}: /.exec(text);
  if (proxyPrefix) text = text.slice(proxyPrefix[0].length).trim();
  if (text.startsWith("data:") && !text.includes("\n")) text = text.slice("data:".length).trim();
  try {
    const payload: unknown = JSON.parse(text);
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
    return payload as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/**
 * The one error record an envelope carries: its own `error`, else the root when that root states
 * the failure itself. HTTP consumption and the SSE preflight both select through here so the two
 * transports cannot disagree about which record speaks.
 *
 * A `response.error` alone is deliberately not a carrier here. Under a bare frame it is not an
 * error event at all, so reading it on HTTP only made the same envelope hop on one transport and
 * stop on the other; leaving it unread is the behavior both transports had.
 */
export function envelopeErrorRecord(root: Record<string, unknown>): Record<string, unknown> | undefined {
  const error = root.error;
  if (error !== null && typeof error === "object" && !Array.isArray(error)) {
    const record = { ...(error as Record<string, unknown>) };
    if (typeof record.detail !== "string" && typeof root.detail === "string") {
      record.detail = root.detail;
    }
    return record;
  }
  if (typeof root.message === "string" || typeof root.detail === "string") {
    return root;
  }
  return undefined;
}

/** Parse one bounded error record from an HTTP 400 body or a single SSE data frame. */
export function http400ErrorRecord(message: string): Record<string, unknown> | undefined {
  const root = parseErrorEnvelope(message);
  return root ? envelopeErrorRecord(root) : undefined;
}

/** A record's own structured code as a string; blank, absent and non-finite values state none. */
export function envelopeRecordCode(record: Record<string, unknown> | undefined): string | undefined {
  if (!record) return undefined;
  const code = record.code;
  if (typeof code === "number") {
    return Number.isFinite(code) ? String(code) : undefined;
  }
  return typeof code === "string" && code.trim() !== "" ? code : undefined;
}

/**
 * The envelope root's own structured code, when it states one beside a nested record.
 *
 * The nested record is what normalization selects for display and classification, so this is
 * the only place a root verdict survives. Numeric codes are stringified the way the decision
 * normalizes them. An absent, empty or whitespace-only code is no verdict at all.
 */
export function upstreamEnvelopeRootCode(message: string): string | undefined {
  return envelopeRecordCode(parseErrorEnvelope(message));
}

/** Check whether a parsed error record or raw diagnostic text represents a malformed response_format. */
export function isMalformedResponseFormatRecord(record?: Record<string, unknown>, rawText?: string): boolean {
  const fields = record
    ? [record.message, record.detail].filter((value): value is string => typeof value === "string")
    : [];
  if (rawText) fields.push(rawText);
  return fields.some(detail =>
    /\binvalid schema(?: for)? response_format\b/i.test(detail)
    || /\bresponse_format(?:\.[a-z_]+)*\s+must be (?:one of|valid|a valid)\b/i.test(detail));
}

/** Identify known malformed structured-output diagnostics that must remain terminal. */
export function isMalformedResponseFormatRequest(status: number, message: string): boolean {
  if (status !== 400) return false;
  return isMalformedResponseFormatRecord(http400ErrorRecord(message), message);
}

/** Check whether a parsed error record matches OpenRouter's uncoded numeric-400 opaque wrapper. */
export function isOpenRouterOpaque400Record(record?: Record<string, unknown>): boolean {
  if (!record) return false;
  const metadata = record.metadata;
  const errorType = record.type === "error" ? undefined : record.type;
  return record.message === "Provider returned error"
    && (record.code === 400 || record.code === "400")
    && errorType === undefined
    && metadata !== null && typeof metadata === "object" && !Array.isArray(metadata)
    && (metadata as Record<string, unknown>).raw === "ERROR";
}

/** Recognize OpenRouter's uncoded numeric-400 wrapper for an opaque provider failure. */
export function isOpenRouterOpaque400Envelope(message: string): boolean {
  const root = parseErrorEnvelope(message);
  return !!root && isOpenRouterOpaque400EnvelopeRoot(root);
}

/**
 * The same verdict for an already parsed envelope root, which is what the SSE preflight holds.
 * Both transports entering here is what keeps their answers equal.
 */
export function isOpenRouterOpaque400EnvelopeRoot(root: Record<string, unknown>): boolean {
  return isOpenRouterOpaque400Record(envelopeErrorRecord(root)) && !envelopeRootStatesVerdict(root);
}

/**
 * Root codes that state a request verdict of their own, so the record beside them does not
 * speak for the envelope.
 *
 * Membership is a correctness question, not a formatting one: an equality test against `"400"`
 * made every other root code -- including a blank one and the codes that are ordinary combo hop
 * signals -- suppress the opaque verdict, so HTTP stopped on failures SSE advanced past. Each
 * entry here is a code `comboFailureDecision` reaches its terminal arms with when read alone.
 * Content refusals are the shared {@link isTerminalRefusalCode} set; the post-send codes are the
 * ones {@link isNonReplayableUpstreamCode} owns; the rest are the generic request verdicts and the
 * origin's own refusal.
 */

const MODERATION_EVIDENCE_LIMIT = 500;

/** The structured codes that state a provider or gateway moderation verdict. */
const MODERATION_REFUSAL_CODES = new Set(["moderation_refusal", "content_filter"]);

/**
 * Every other code or type a moderation refusal body may carry. Anything outside this list, at any
 * depth, is evidence of something else and the body keeps dev's decision: the hop is granted only
 * to bodies whose structured fields all agree that this is a moderation refusal.
 */
const MODERATION_COMPATIBLE_VALUES = new Set([
  ...MODERATION_REFUSAL_CODES,
  "invalid_request_error", "error", "ai_apicallerror", "responsibleaipolicyviolation", "400", "422",
]);

/** Keys whose values are structured verdicts; folded (lowercase, underscores and hyphens removed). */
const MODERATION_VERDICT_KEYS = new Set(["code", "type", "errorcode", "errortype", "reason"]);

/** Fold a key for comparison: lowercase, underscores and hyphens removed. */
function foldKey(key: string): string {
  return key.toLowerCase().replace(/[_-]/g, "");
}

/** Keys that state an HTTP status; any stated status other than 400/422 is evidence of its own. */
const MODERATION_STATUS_KEYS = new Set(["status", "statuscode", "httpstatus", "httpstatuscode"]);

/** Identifier fields a refusal envelope may carry: a bare token or number, never prose. */
const MODERATION_ID_KEYS = new Set(["id", "requestid", "object", "model", "name", "sequencenumber", "createdat"]);

/**
 * Keys a gateway's routing metadata (providerMetadata) must not use: a field that names a state,
 * status, code or safety verdict is evidence of its own, so only plain routing tokens pass.
 */
const ROUTING_METADATA_EVIDENCE_KEY = /safety|violation|block|polic|account|suspend|disabl|deactivat|ban|status|state|error|code|reason|quota|billing|limit|credit|payment/i;

/**
 * Azure's per-category filter results: the moderation verdict's own detail. Only its own shape
 * passes: category objects of flags and numbers, a `severity` of safe/low/medium/high, bare
 * `id`/`url`/`license` tokens, and compatible codes. Any other text, or a key that names a
 * state, status, error or message, is evidence of its own.
 */
const MODERATION_RESULT_KEY = /^(?:contentfilterresults?|promptfilterresults)$/;
const FILTER_RESULT_EVIDENCE_KEY = /account|status|state|quota|billing|payment|credit|limit|error|message|reason|note|description|detail(?!s$)/i;

/**
 * Response-object fields of a Responses terminal event (`response.failed`) that echo the caller's
 * request or report usage. They say nothing about the failure and are not read.
 */
const RESPONSE_REQUEST_ECHO_KEYS = new Set([
  "instructions", "tools", "toolchoice", "text", "reasoning", "input", "output", "prompt", "include",
  "user", "safetyidentifier", "promptcachekey", "promptcacheretention", "previousresponseid", "conversation",
  "temperature", "topp", "toplogprobs", "maxoutputtokens", "maxtoolcalls", "paralleltoolcalls", "truncation",
  "store", "servicetier", "background", "usage",
]);

/**
 * The whole prose a moderation refusal may carry, after whitespace is collapsed: one verdict
 * sentence (the gateway's own refusal copy, OpenAI's and Azure's included), optionally followed by
 * the category list, the advice to change the prompt and retry, and Azure's documentation pointer.
 * Any other wording (an account, model, parameter or billing problem, in any phrasing) does not
 * match, so the body keeps dev's decision; only known shapes are admitted.
 */
// The anchored scan commits to the first verdict alternative that matches, so alternatives run
// longest-first: Azure's fixed wording leads ("the response was filtered" is a strict prefix of it)
// and the noun-phrased verdict precedes the bare one (its `by ... system` clause reaches further).
const MODERATION_REFUSAL_VERDICT = new RegExp("^(?:"
  + "the response was filtered due to the prompt triggering azure openai'?s content management policy\\.?"
  + "|(?:(?:the|your) )?(?:input|request|prompt|content|message|response|output)(?: (?:was|has been|is))?"
  + " (?:refused|flagged|blocked|rejected|filtered)(?: by (?:the )?(?:moderation|content filter)(?: system)?)?\\.?"
  + "|(?:content )?(?:refused|flagged|blocked|rejected|filtered)(?: by (?:the )?(?:moderation|content filter))?\\.?"
  + "|(?:your )?(?:input|request|prompt|content) violated (?:the )?content (?:safety|management|filtering) polic(?:y|ies)\\.?"
  + ")", "i");
const MODERATION_REFUSAL_TAIL = new RegExp("(?:"
  + "( categor(?:y|ies): )"
  + "| please (?:modify|revise|rephrase|change|adjust|edit) (?:your|the) (?:prompt|input|request|message)(?: and (?:retry|try again))?\\.?"
  + "| (?:please )?(?:retry|try again)(?: later)?\\.?"
  + "| to learn more about our content filtering policies please read our documentation: https://[^ ]+"
  + ")", "iy");
const MODERATION_CATEGORY_WORD = /[a-z][a-z/_-]*/iy;
const MODERATION_CATEGORY_AND = / and /iy;

/** Whether the whole string is known moderation refusal copy. */
function isModerationRefusalProse(text: string): boolean {
  if (text.length > 2_000) return false;
  const prose = text.replace(/\s+/g, " ").trim();
  const verdict = MODERATION_REFUSAL_VERDICT.exec(prose);
  if (!verdict) return false;

  // A comma can introduce the category "and" or the separator ", and ". Keep both
  // interpretations until the rest of the sentence distinguishes them. Each token
  // boundary is visited once, even when several interpretations reach it.
  const tailStarts = new Set([verdict[0].length]);
  const categoryStarts = new Set<number>();
  for (let index = verdict[0].length; index < prose.length; index++) {
    if (tailStarts.has(index)) {
      MODERATION_REFUSAL_TAIL.lastIndex = index;
      const tail = MODERATION_REFUSAL_TAIL.exec(prose);
      if (tail) {
        const next = tail[1] ? categoryStarts : tailStarts;
        next.add(MODERATION_REFUSAL_TAIL.lastIndex);
      }
    }
    if (!categoryStarts.has(index)) continue;
    MODERATION_CATEGORY_WORD.lastIndex = index;
    if (!MODERATION_CATEGORY_WORD.test(prose)) continue;
    const end = MODERATION_CATEGORY_WORD.lastIndex;
    tailStarts.add(prose[end] === "." ? end + 1 : end);
    if (prose.startsWith(", ", end)) categoryStarts.add(end + 2);
    MODERATION_CATEGORY_AND.lastIndex = prose[end] === "," ? end + 1 : end;
    if (MODERATION_CATEGORY_AND.test(prose)) categoryStarts.add(MODERATION_CATEGORY_AND.lastIndex);
  }
  return tailStarts.has(prose.length);
}

/**
 * Safety-system wording in any of its upstream phrasings ("rejected as a result of our safety
 * system", "for safety reasons", "considered high risk"). A safety refusal is the upstream's own
 * terminal verdict, broader than the exact copies safetyRefusalCodeFromMessage names.
 */
const SAFETY_SYSTEM_WORDING = /\bsafety[\s_-]+(?:systems?|reasons?)\b|\bhigh[\s_-]+risk\b/i;

/** Billing, quota and account-state wording: evidence about the provider, not about the prompt. */
const PROVIDER_STATE_WORDING =
  /\bcredit[\s_-]+balance\b|\bquota\b|\bbilling\b|\bpayment[\s_-]+required\b|\binsufficient[\s_-]+(?:quota|balance|funds|credits?)\b|\b(?:account|organi[sz]ation|api[\s_-]*key)\b[^.]{0,40}?\b(?:suspended|disabled|deactivated|banned|inactive|not[\s_-]+active)\b|\brate[\s_-]+limit/i;

/** A refusal names the prompt or input it refused; any other `param` is a validation error. */
function isAllowedModerationParam(param: string): boolean {
  const p = param.trim().toLowerCase();
  return p === "prompt" || p === "input" || p === "messages"
    || p.startsWith("input[") || p.startsWith("input.") || p.startsWith("messages[") || p.startsWith("messages.");
}

/**
 * Any hard-refusal token in any spelling. A moderation code beside one is not evidence that another
 * target may serve the request: the client must not retry these.
 */
const HARD_STOP_TOKEN =
  /(?<![a-z0-9])(?:cyber_policy|origin_rejected|bio_policy|misalignment_policy_violation|invalid_prompt|content_policy_violation|context_length_exceeded|client_closed_request|client_cancelled|upstream_no_response|upstream_closed_before_response|upstream_reset_replay_refused)(?![a-z0-9])/i;

/** JSON \uXXXX escapes decoded, so an escaped code cannot slip past {@link HARD_STOP_TOKEN}. */
function withJsonEscapesDecoded(text: string): string {
  return text.replace(/\\u([0-9a-fA-F]{4})/g, (_match, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
}

/**
 * Whether any hard-refusal token appears in any spelling: JSON escapes decoded (including \n, \t
 * and \r), camel humps split, and hyphens, dots, slashes and whitespace folded to underscores.
 */
function namesHardStopToken(text: string): boolean {
  return HARD_STOP_TOKEN.test(withJsonEscapesDecoded(text)
    .replace(/\\[ntr]/g, "_")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[-.\s/]+/g, "_"));
}

/** Whether the caller's status and structured code leave room for a moderation hop at all. */
function moderationCodeAllowsHop(status: number, normalizedCode: string): boolean {
  if (status !== 400 && status !== 422) return false;
  return normalizedCode === "" || MODERATION_COMPATIBLE_VALUES.has(normalizedCode);
}

/**
 * The moderation hop for one decision. A caller that read the complete bounded body (the combo
 * failure reader, the stream preflight, the policy path) passes its whole-body verdict; the
 * structured code of this decision can still veto it. Without one, the message decides.
 */
export function providerModerationHop(
  status: number, message: string, rawCode: string | null | undefined, wholeBody?: boolean, malformedResponseFormat?: boolean,
): boolean {
  // A malformed response_format diagnostic the reader saw in the whole body stays terminal.
  if (malformedResponseFormat === true) return false;
  if (wholeBody === undefined) return isProviderModerationRefusal(status, message, rawCode);
  return wholeBody && moderationCodeAllowsHop(status, normalizedFailureCode(rawCode));
}

/** Strip this proxy's wrapper prefixes and a single-line SSE data field; undefined unless JSON. */
function moderationEnvelope(message: string): unknown {
  let text = message.trim();
  for (let depth = 0; depth < 3; depth += 1) {
    const prefix = ["Provider error 400: ", "Provider error 422: ", "Provider error: ", "Gateway error 400: ", "Gateway error 422: ", "Gateway error: "]
      .find(candidate => text.startsWith(candidate));
    if (prefix) text = text.slice(prefix.length).trim();
    if (text.startsWith("data:") && !text.includes("\n")) text = text.slice("data:".length).trim();
  }
  try { return JSON.parse(text); } catch { return undefined; }
}

/**
 * Walk a refusal envelope (bounded) against the closed shape of a moderation refusal. Returns whether
 * a moderation code was seen, or null when the body carries anything else: an unknown field, prose
 * that is not refusal copy, a param outside the prompt or input, a stated status other than 400/422,
 * an incompatible code, or more nesting than a refusal envelope has. Only known shapes hop; anything
 * unrecognized keeps dev's decision.
 */
function moderationVerdictFields(payload: unknown): boolean | null {
  let seen = false;
  let nodes = 0;
  const verdict = (field: unknown, key: string, depth: number): boolean => {
    if (field === null || field === undefined) return true;
    // A Responses terminal event names itself in its root `type` (`response.failed`): that is the
    // transport's label for the carrier, not the upstream's verdict.
    if (depth === 0 && key === "type" && typeof field === "string" && /^response\.[a-z_.]+$/.test(field)) return true;
    if (typeof field !== "string" && typeof field !== "number") return false;
    const normalized = normalizedFailureCode(field);
    if (normalized === "") return typeof field === "string";
    if (!MODERATION_COMPATIBLE_VALUES.has(normalized)) return false;
    // Only a code states the provider's moderation verdict. A `type` or an incomplete `reason` of
    // content_filter may sit beside it, but alone it is a model's own output filter, which stays
    // terminal (structure/transports/responses.md).
    if (MODERATION_REFUSAL_CODES.has(normalized) && (foldKey(key) === "code" || foldKey(key) === "errorcode")) seen = true;
    return true;
  };
  const visitFilterResult = (value: unknown, depth: number): boolean => {
    if (++nodes > 512 || depth > 8) return false;
    if (value === null || typeof value === "boolean" || typeof value === "number") return true;
    if (Array.isArray(value)) return value.every(item => visitFilterResult(item, depth + 1));
    if (typeof value !== "object") return false;
    return Object.entries(value as Record<string, unknown>).every(([key, field]) => {
      const folded = foldKey(key);
      if (MODERATION_VERDICT_KEYS.has(folded)) return verdict(field, key, depth);
      if (!/^[a-z][a-z0-9_]*$/i.test(key) || FILTER_RESULT_EVIDENCE_KEY.test(key)) return false;
      if (typeof field === "string") {
        return folded === "severity" ? /^(?:safe|low|medium|high)$/i.test(field)
          : (folded === "id" || folded === "url" || folded === "license") && !/\s/.test(field);
      }
      return visitFilterResult(field, depth + 1);
    });
  };
  // A gateway's routing metadata: plain tokens, numbers and flags only, under keys that name no state.
  const visitRoutingMetadata = (value: unknown, depth: number): boolean => {
    if (++nodes > 512 || depth > 8) return false;
    if (value === null || typeof value === "number" || typeof value === "boolean") return true;
    if (typeof value === "string") return !/\s/.test(value);
    if (Array.isArray(value)) return value.every(item => visitRoutingMetadata(item, depth + 1));
    if (typeof value !== "object") return false;
    return Object.entries(value as Record<string, unknown>).every(([key, field]) =>
      !ROUTING_METADATA_EVIDENCE_KEY.test(key) && visitRoutingMetadata(field, depth + 1));
  };
  const visit = (value: unknown, depth: number, responseObject: boolean): boolean => {
    if (++nodes > 512 || depth > 8) return false;
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const record = value as Record<string, unknown>;
    const responseCarrier = depth === 0 && typeof record.type === "string" && /^response\.[a-z_.]+$/.test(record.type);
    for (const [key, field] of Object.entries(record)) {
      const folded = foldKey(key);
      if (responseObject && RESPONSE_REQUEST_ECHO_KEYS.has(folded)) continue;
      if (MODERATION_VERDICT_KEYS.has(folded)) {
        if (!verdict(field, key, depth)) return false;
      } else if (MODERATION_STATUS_KEYS.has(folded)) {
        if (field === null) continue;
        const stated = typeof field === "number" ? field
          : typeof field === "string" && /^\d{3}$/.test(field.trim()) ? Number(field) : undefined;
        if (stated !== undefined ? stated !== 400 && stated !== 422
          : !(typeof field === "string" && /^(?:failed|incomplete|error)$/i.test(field.trim()))) return false;
      } else if (folded === "message") {
        if (field !== null && field !== "" && !(typeof field === "string" && isModerationRefusalProse(field))) return false;
      } else if (folded === "param") {
        // A param names what the filter inspected: the prompt or input. Any other param is a
        // validation error.
        if (field !== null && typeof field === "object" && !Array.isArray(field)) {
          // An SDK error object in the param slot (an AI gateway's wrapped error) is read as a record.
          if (!visit(field, depth + 1, false)) return false;
        } else if (field !== null && field !== "" && !(typeof field === "string" && isAllowedModerationParam(field))) return false;
      } else if (MODERATION_ID_KEYS.has(folded)) {
        if (field !== null && typeof field !== "number" && !(typeof field === "string" && !/\s/.test(field))) return false;
      } else if (folded === "isretryable") {
        if (field !== null && typeof field !== "boolean") return false;
      } else if (depth === 0 && folded === "providermetadata") {
        if (!visitRoutingMetadata(field, depth + 1)) return false;
      } else if (MODERATION_RESULT_KEY.test(folded)) {
        if (!visitFilterResult(field, depth + 1)) return false;
      } else if (folded === "error") {
        if (field === null) continue;
        if (typeof field === "string" ? !isModerationRefusalProse(field) : !visit(field, depth + 1, false)) return false;
      } else if (folded === "innererror" || (responseObject && folded === "incompletedetails")) {
        if (field !== null && !visit(field, depth + 1, false)) return false;
      } else if (responseObject && folded === "metadata") {
        // The caller's own request metadata; a refusal never needs it, so only an empty one passes.
        if (field !== null && !(typeof field === "object" && !Array.isArray(field) && Object.keys(field).length === 0)) return false;
      } else if (responseCarrier && key === "response") {
        if (!visit(field, depth + 1, true)) return false;
      } else {
        return false;
      }
    }
    return true;
  };
  return visit(payload, 0, false) ? seen : null;
}

/**
 * A provider or gateway moderation refusal on HTTP 400/422 is target-local in a heterogeneous
 * combo: this provider's filter refused the prompt, and another target may serve it.
 *
 * Granted narrowly, on structured evidence only. The verdict must be a structured
 * `moderation_refusal` or `content_filter` code (the caller's or one in the body), every other
 * code or type anywhere in the body must be compatible with it, and no hard-refusal token, safety or
 * terminal copy, malformed response_format diagnostic, subscription gate, or anything the shared
 * classifier files more specifically than a generic invalid request may appear. Prose alone never
 * hops: wording can be echoed back, and a body that carries both prose and another signal is not
 * evidence that the next target may serve the request.
 */
export function isProviderModerationRefusal(
  status: number,
  message: string,
  code?: string | null,
  /** True when `message` is the complete bounded body rather than a possibly cut classification text. */
  complete = false,
): boolean {
  const normalizedCode = normalizedFailureCode(code);
  if (!moderationCodeAllowsHop(status, normalizedCode)) return false;
  const callerStatesModeration = MODERATION_REFUSAL_CODES.has(normalizedCode);
  if (!message) return callerStatesModeration;
  // Hop only on evidence seen whole: the combo path classifies at most the first
  // MODERATION_EVIDENCE_LIMIT characters of a body, and the body readers pass `complete` instead.
  if (!complete && message.length >= MODERATION_EVIDENCE_LIMIT) return false;
  // The same bound as the bounded body readers (64 KiB), so no carrier silently loses a refusal.
  if (message.length > 65_536) return false;
  const lower = message.toLowerCase();
  if (namesHardStopToken(message) || isHardPolicyOrOriginRefusal(message)
    || safetyRefusalCodeFromMessage(message) !== undefined || SAFETY_SYSTEM_WORDING.test(message)
    || isCyberPolicyMessage(message)
    || lower.includes(CYBER_POLICY_FALLBACK_MESSAGE.toLowerCase())
    || lower.includes(TERMINAL_REFUSAL_FALLBACK_MESSAGE.toLowerCase())
    || isMalformedResponseFormatRequest(status, message)
    || isSubscriptionGateMessage(lower)
    // Quota, billing and account-state wording is provider evidence with its own cooldown, even
    // where the classifier files a 400 carrying it as a generic invalid request.
    || isRateLimitOrQuotaFailureMessage(message) || isAnthropicBillingFailure(400, message, undefined)
    || PROVIDER_STATE_WORDING.test(message)
    // Classified as a 400: classifyError maps an untyped 422 to upstream_error.
    || classifyError(400, "upstream_error", message).code !== "invalid_request_error") {
    return false;
  }
  const envelope = moderationEnvelope(message);
  if (envelope === undefined) {
    // Plain text carries no structured fields; only the caller's code can state the verdict, and a
    // body that looks like JSON but does not parse (cut or malformed) never hops.
    return callerStatesModeration && !/^\s*(?:data:\s*)?[[{]/.test(message) && isModerationRefusalProse(message);
  }
  // An envelope root that states a verdict code of its own (invalid_request_error, origin,
  // context length, cancellation...) keeps it, as everywhere else in this file.
  if (envelope && typeof envelope === "object" && !Array.isArray(envelope)) {
    const rootCode = (envelope as Record<string, unknown>).code;
    if (typeof rootCode === "string" && rootCodeStatesVerdict(rootCode)) return false;
  }
  const seen = moderationVerdictFields(envelope);
  return seen !== null && (seen || callerStatesModeration);
}

/** Return the narrowest cooldown scope supported by this target's failure evidence. */

const ROOT_VERDICT_CODES = new Set([
  "origin_rejected",
  "content_policy_violation",
  "context_length_exceeded",
  "invalid_request_error",
  "client_closed_request",
  "client_cancelled",
]);

/** A root code that is itself a hard stop or terminal request verdict; blank means "no verdict". */
export function rootCodeStatesVerdict(code: string): boolean {
  const normalized = normalizedFailureCode(code);
  return ROOT_VERDICT_CODES.has(normalized)
    || isTerminalRefusalCode(normalized)
    || isNonReplayableUpstreamCode(normalized);
}

/**
 * Does the envelope root name its own verdict? A non-`"error"` type and any terminal root code do;
 * a blank, absent, numeric-`400` or hop-signal code does not, so the nested record keeps speaking.
 */
export function envelopeRootStatesVerdict(root: Record<string, unknown>): boolean {
  const { type } = root;
  if (type !== undefined && type !== null && type !== "error") return true;
  const code = envelopeRecordCode(root);
  return code !== undefined && rootCodeStatesVerdict(code);
}

/** Check whether an uncoded numeric 400 is an opaque OpenRouter failure that may safely advance without cooling. */

const ACCOUNT_EXHAUSTION_CODES = new Set(["usage_limit_exceeded", "usage_limit_reached", "1308"]);
// Token-plan windows (Alibaba's DeepSeek/Qwen plans) report "Your token-plan 1-week quota has been
// exhausted" (#5494). The match is anchored to that phrasing: a looser "quota ... exhausted" would
// also catch per-minute limits, and this arm outranks the transient rate-limit duration.
const ACCOUNT_EXHAUSTION_TEXT = /usage limit (?:has been )?reached|token-plan\s+\S+\s+quota has been exhausted|(?:account|weekly|monthly|daily)\s*(?:usage\s+)?quota (?:(?:has been |is )?exhausted|exceeded)/i;

/**
 * Determines whether an error signals that an account's quota or usage window has been exhausted.
 *
 * Explicit error codes (`usage_limit_exceeded`, `insufficient_quota`, etc.) are always authoritative.
 * For HTTP 400 (Bad Request), prose alone is not authoritative because client validation errors
 * may echo prompt contents or parameter values containing quota-related words.
 *
 * @param message The error message text.
 * @param code The normalized or raw error code.
 * @param status The HTTP status code, if known.
 * @returns True if the failure represents an account window exhaustion.
 */
export function isAccountWindowExhausted(
  message: string,
  code?: string | null,
  status?: number,
): boolean {
  const normalized = normalizedFailureCode(code);
  if (ACCOUNT_EXHAUSTION_CODES.has(normalized) || normalized === "insufficient_quota") {
    return true;
  }
  // On HTTP 400 (Bad Request / parameter validation), prose alone is not authoritative evidence
  // of account quota exhaustion because validation errors may echo user prompts or parameter values
  // quoting "quota exhausted". An authoritative account exhaustion verdict on 400 requires a
  // structured exhaustion code.
  if (status === 400 || status === 422) {
    return false;
  }
  return ACCOUNT_EXHAUSTION_TEXT.test(message.toLowerCase());
}

export function isProviderScopedQuotaCap(
  status: number | undefined,
  message: string,
  code?: string | null,
): boolean {
  if (status === 400 || status === 422) return false; // Validation prose may reflect the caller's input.
  const normalizedCode = normalizedFailureCode(code);
  const text = message.toLowerCase();
  if (
    status === 429
    && (normalizedCode === "gousagelimiterror" || text.includes("monthly usage limit reached"))
  ) {
    return true;
  }
  return text.includes("err_free_prompt_cap")
    || (text.includes("free tier") && text.includes("single request"));
}

/** A structured account-window exhaustion code; prose never qualifies (a request can echo it). */
export function hasAccountExhaustionCode(code?: string | null): boolean {
  const normalized = normalizedFailureCode(code);
  return ACCOUNT_EXHAUSTION_CODES.has(normalized) || normalized === "insufficient_quota";
}

/**
 * A free-tier cap the upstream evaluates PER REQUEST rather than per account window. These
 * needles used to reach only `isProviderScopedQuotaCap`, so a single oversized free-tier prompt
 * cooled the whole provider for every other combo — including the shorter requests that same
 * provider would still have served. `free_rate_limited` also left the provider-scoped predicate
 * for the same reason; it stays a hop signal, but stops recording provider-wide evidence.
 */

export const PROVIDER_SCOPED_FAILURE_CODES = new Set([
  "invalid_api_key",
  "insufficient_quota",
  "subscription_required",
  "payment_required",
  "billing_error",
  "insufficient_balance",
]);

/**
 * Precise target-local request incompatibilities are request-local, not terminal for a combo.
 * Require a bounded, intact provider envelope; never infer compatibility from echoed prompt text.
 * Only EasyProxy's exact error wrapper may be unwrapped, with a fixed depth budget. Unknown or
 * conflicting codes fail closed. No fields are removed here and no same-target replay is added.
 * Image rejection requires `param: input` and an exact model-scoped prefix.
 */
