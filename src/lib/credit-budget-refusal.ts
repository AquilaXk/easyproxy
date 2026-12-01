/**
 * Account-attributed billing, prepaid balance, and spend-cap refusal classifier.
 */
import { readBoundedResponseBody } from "./bounded-body";

const MAX_SCAN_CHARS = 8_192;
const MAX_REFUSAL_BODY_BYTES = 8 * 1024;
const REFUSAL_BODY_DEADLINE_MS = 250;

const JSON_MEDIA_TYPE_RE = /^application\/(?:json|[a-z0-9.+-]+\+json)$/;

const ANTHROPIC_CREDITS_REQUIRED_RE = /\busage credits are required\b/i;
const PREPAID_DEPLETION_RE = /\bprepaid balance\b[^\n]{0,40}\b(?:used up|exhausted|depleted)\b/i;
const SPEND_CAP_RE = /\bspend(?:ing)?[\s_-]+(?:limit|cap)\b/i;
const BUDGET_EXCEEDED_RE = /\bbudget(?:[\s_-]+has[\s_-]+been)?[\s_-]+exceeded\b/i;
const CREDITS_DEPLETION_RE =
  /\b(?:exceed(?:ed)?|insufficient|not enough|out of|run out of)\b[^\n]{0,40}\bcredits\b|\bcredits\b[^\n]{0,40}\b(?:exhausted|depleted)\b/i;
const CAPACITY_THROTTLE_RE = /\bspending capacity\b/i;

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

const REFUSAL_BODY_STATUSES = new Set([400, 402, 403, 422]);

function normalizeCodeToken(value: string | number | null | undefined): string {
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "";
  if (typeof value !== "string") return "";
  return value.trim().toLowerCase().replace(/[-\s]+/g, "_");
}

function sliceBoundedMessage(message: string | null | undefined): string {
  if (typeof message !== "string" || message.length === 0) return "";
  return message.length > MAX_SCAN_CHARS ? message.slice(0, MAX_SCAN_CHARS) : message;
}

export function isMultiProviderBillingCode(code: string | number | null | undefined): boolean {
  const token = normalizeCodeToken(code);
  return token.length > 0 && MULTI_PROVIDER_BILLING_CODES.has(token);
}

/** Matches transient spending-capacity throttles so they are not misclassified as billing walls. */
export function isSpendingCapacityThrottleText(message: string | null | undefined): boolean {
  const text = sliceBoundedMessage(message);
  return text.length > 0 && CAPACITY_THROTTLE_RE.test(text);
}

export interface CreditOrBudgetRefusalInput {
  status?: number;
  message?: string | null;
  code?: string | number | null;
  rootCode?: string | number | null;
  type?: string | null;
}

/**
 * Discriminates hard credit/prepaid/budget exhaustion refusals from transient capacity throttles
 * and ordinary HTTP 400 schema/validation errors.
 */
export function isCreditOrBudgetExhaustedRefusal(input: CreditOrBudgetRefusalInput): boolean {
  const text = sliceBoundedMessage(input.message);
  if (CAPACITY_THROTTLE_RE.test(text)) {
    return false;
  }

  for (const candidate of [input.code, input.rootCode, input.type]) {
    if (isMultiProviderBillingCode(candidate)) {
      return true;
    }
  }

  if (text.length === 0) return false;
  if (ANTHROPIC_CREDITS_REQUIRED_RE.test(text)) return true;

  // Bare 400 responses require an explicit code or Anthropic credits-required sentence.
  if (input.status === 400) {
    return false;
  }

  return (
    BUDGET_EXCEEDED_RE.test(text)
    || /\bbudget_exceeded\b/i.test(text)
    || /\busage_pricing_required\b/i.test(text)
    || PREPAID_DEPLETION_RE.test(text)
    || SPEND_CAP_RE.test(text)
    || CREDITS_DEPLETION_RE.test(text)
  );
}

function asPlainObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function pickString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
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
  if (signal?.aborted || !REFUSAL_BODY_STATUSES.has(response.status)) {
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
      type: pickString(nestedError?.type ?? parsed.type) ?? null,
      message: pickString(nestedError?.message) ?? pickString(parsed.message) ?? pickString(parsed.detail),
    });
  } catch {
    return false;
  }
}
