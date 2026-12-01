/**
 * Account-attributed billing, prepaid balance, and spend-cap refusal classifier.
 *
 * Distinguishes permanent account/organization billing walls from transient capacity throttles
 * and plain HTTP 400 validation errors using bounded lexical inspection.
 */
import { readBoundedResponseBody } from "./bounded-body";

const MAX_SCAN_CHARS = 8_192;
const MAX_REFUSAL_BODY_BYTES = 8 * 1024;
const REFUSAL_BODY_DEADLINE_MS = 250;
const PHRASE_WINDOW_WORDS = 8;

const JSON_MEDIA_TYPE_RE = /^application\/(?:json|[a-z0-9.+-]+\+json)$/;

export const MULTI_PROVIDER_BILLING_CODES: ReadonlySet<string> = new Set([
  "credits_required",
  "usage_pricing_required",
  "budget_exceeded",
  "spend_limit_reached",
  "spending_limit_reached",
  "spending_cap_exceeded",
  "credit_balance_too_low",
  "insufficient_balance",
  "payment_required",
  "billing_hard_limit_reached",
]);

const REFUSAL_HTTP_STATUSES = new Set([400, 402, 403, 422]);
const DEPLETION_SUFFIX_WORDS = new Set(["exhausted", "depleted"]);
const CREDIT_PREFIX_SINGLES = new Set(["exceed", "exceeded", "insufficient"]);

export interface CreditOrBudgetRefusalInput {
  status?: number;
  message?: string | null;
  code?: string | number | null;
  rootCode?: string | number | null;
  type?: string | null;
}

function asPlainObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function normalizeBillingCode(value: string | number | null | undefined): string {
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "";
  if (typeof value !== "string") return "";
  return value.trim().toLowerCase().replace(/[-\s]+/g, "_");
}

function boundScanText(message: string | null | undefined): string {
  if (typeof message !== "string" || message.length === 0) return "";
  return message.length > MAX_SCAN_CHARS ? message.slice(0, MAX_SCAN_CHARS) : message;
}

function tokenizeLineWords(line: string): string[] {
  const words: string[] = [];
  let start = -1;
  for (let i = 0; i <= line.length; i += 1) {
    const ch = i < line.length ? line.charCodeAt(i) : 0;
    const isWordChar =
      (ch >= 0x30 && ch <= 0x39)
      || (ch >= 0x41 && ch <= 0x5a)
      || (ch >= 0x61 && ch <= 0x7a)
      || ch === 0x5f;
    if (isWordChar) {
      if (start === -1) start = i;
    } else if (start !== -1) {
      words.push(line.slice(start, i).toLowerCase());
      start = -1;
    }
  }
  return words;
}

function matchesSequenceAt(words: readonly string[], idx: number, seq: readonly string[]): boolean {
  if (idx + seq.length > words.length) return false;
  for (let offset = 0; offset < seq.length; offset += 1) {
    if (words[idx + offset] !== seq[offset]) return false;
  }
  return true;
}

function hasSequence(words: readonly string[], seq: readonly string[]): boolean {
  for (let i = 0; i <= words.length - seq.length; i += 1) {
    if (matchesSequenceAt(words, i, seq)) return true;
  }
  return false;
}

function lineMatchesPrepaidDepletion(words: readonly string[]): boolean {
  for (let i = 0; i + 1 < words.length; i += 1) {
    if (words[i] !== "prepaid" || words[i + 1] !== "balance") continue;
    const windowEnd = Math.min(words.length, i + 2 + PHRASE_WINDOW_WORDS);
    for (let j = i + 2; j < windowEnd; j += 1) {
      if (DEPLETION_SUFFIX_WORDS.has(words[j]!)) return true;
      if (j + 1 < windowEnd && words[j] === "used" && words[j + 1] === "up") return true;
    }
  }
  return false;
}

function lineMatchesCreditsDepletion(words: readonly string[]): boolean {
  for (let i = 0; i < words.length; i += 1) {
    if (words[i] !== "credits") continue;
    const lookbackStart = Math.max(0, i - PHRASE_WINDOW_WORDS);
    for (let j = lookbackStart; j < i; j += 1) {
      const w = words[j]!;
      if (CREDIT_PREFIX_SINGLES.has(w)) return true;
      if (j + 1 < i && ((w === "out" && words[j + 1] === "of") || (w === "not" && words[j + 1] === "enough"))) {
        return true;
      }
    }
    const lookaheadEnd = Math.min(words.length, i + 1 + PHRASE_WINDOW_WORDS);
    for (let j = i + 1; j < lookaheadEnd; j += 1) {
      if (DEPLETION_SUFFIX_WORDS.has(words[j]!)) return true;
    }
  }
  return false;
}

function lineMatchesBillingWall(words: readonly string[]): boolean {
  if (hasSequence(words, ["budget", "exceeded"]) || hasSequence(words, ["budget", "has", "been", "exceeded"])) {
    return true;
  }
  for (const w of words) {
    if (
      w === "budget_exceeded"
      || w === "usage_pricing_required"
      || w === "spend_limit"
      || w === "spending_limit"
      || w === "spend_cap"
      || w === "spending_cap"
    ) {
      return true;
    }
  }
  for (let i = 0; i + 1 < words.length; i += 1) {
    const first = words[i]!;
    const second = words[i + 1]!;
    if ((first === "spend" || first === "spending") && (second === "limit" || second === "cap")) {
      return true;
    }
  }
  return lineMatchesPrepaidDepletion(words) || lineMatchesCreditsDepletion(words);
}

export function isMultiProviderBillingCode(code: string | number | null | undefined): boolean {
  const normalized = normalizeBillingCode(code);
  return normalized.length > 0 && MULTI_PROVIDER_BILLING_CODES.has(normalized);
}

/** Matches transient spending-capacity throttles so they are not misclassified as billing walls. */
export function isSpendingCapacityThrottleText(message: string | null | undefined): boolean {
  const text = boundScanText(message);
  if (text.length === 0) return false;
  for (const line of text.split(/\r?\n/)) {
    if (hasSequence(tokenizeLineWords(line), ["spending", "capacity"])) return true;
  }
  return false;
}

/**
 * Discriminates hard credit/prepaid/budget exhaustion refusals from transient capacity throttles
 * and ordinary HTTP 400 schema/validation errors.
 */
export function isCreditOrBudgetExhaustedRefusal(input: CreditOrBudgetRefusalInput): boolean {
  const text = boundScanText(input.message);
  const tokenizedLines = text.length > 0 ? text.split(/\r?\n/).map(tokenizeLineWords) : [];

  if (tokenizedLines.some(words => hasSequence(words, ["spending", "capacity"]))) {
    return false;
  }

  for (const candidate of [input.code, input.rootCode, input.type]) {
    if (isMultiProviderBillingCode(candidate)) return true;
  }

  if (tokenizedLines.length === 0) return false;
  if (tokenizedLines.some(words => hasSequence(words, ["usage", "credits", "are", "required"]))) {
    return true;
  }

  if (input.status === 400) return false;
  return tokenizedLines.some(lineMatchesBillingWall);
}

function pickFirstNonEmptyString(...candidates: unknown[]): string | undefined {
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.length > 0) return candidate;
  }
  return undefined;
}

function pickCodeOrNumber(value: unknown): string | number | null {
  return typeof value === "string" || typeof value === "number" ? value : null;
}

/**
 * Inspects a cloned JSON error response within strict byte (8 KiB) and time (250 ms) caps to
 * identify billing/budget refusals safely before retrying or rotating credentials.
 */
export async function readCreditOrBudgetExhaustedResponse(
  response: Response,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted || !REFUSAL_HTTP_STATUSES.has(response.status)) {
    return false;
  }

  const rawContentType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (!rawContentType || !JSON_MEDIA_TYPE_RE.test(rawContentType)) {
    return false;
  }

  try {
    const deadlineSignal = AbortSignal.timeout(REFUSAL_BODY_DEADLINE_MS);
    const body = await readBoundedResponseBody(response.clone(), {
      signal: signal ? AbortSignal.any([signal, deadlineSignal]) : deadlineSignal,
      maxBytes: MAX_REFUSAL_BODY_BYTES,
      fatalUtf8: true,
      totalTimeoutMs: REFUSAL_BODY_DEADLINE_MS,
    });
    if (signal?.aborted || !body.displaySafe || body.truncated || body.timedOut || body.oversized) {
      return false;
    }

    const parsed = asPlainObject(JSON.parse(body.text));
    if (!parsed) return false;
    const nestedError = asPlainObject(parsed.error);

    return isCreditOrBudgetExhaustedRefusal({
      status: response.status,
      code: pickCodeOrNumber(nestedError?.code ?? parsed.code),
      rootCode: pickCodeOrNumber(parsed.code),
      type: pickFirstNonEmptyString(nestedError?.type, parsed.type) ?? null,
      message: pickFirstNonEmptyString(nestedError?.message, parsed.message, parsed.detail),
    });
  } catch {
    return false;
  }
}
