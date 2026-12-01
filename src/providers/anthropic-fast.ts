/**
 * Anthropic Messages fast mode (`speed: "fast"`) wire constants and refusal recognition.
 *
 * Fast mode exposes an independently metered low-latency lane that returns specific HTTP 400
 * validation messages or HTTP 429 quota/overage headers when disabled, unsupported, or temporarily
 * exhausted. Standard account-level rate limits must continue flowing into normal cooldown/rotation.
 */

export const ANTHROPIC_FAST_MODE_BETA = "fast-mode-2026-02-01";
export const ANTHROPIC_OVERAGE_DISABLED_REASON_HEADER = "anthropic-ratelimit-unified-overage-disabled-reason";

export type AnthropicFastRefusalClass = "transient" | "disabled" | "unsupported";

const MAX_ERROR_PREVIEW_CHARS = 8_192;

const HEADER_REPRESENTATIVE_CLAIM = "anthropic-ratelimit-unified-representative-claim";
const HEADER_UNIFIED_STATUS = "anthropic-ratelimit-unified-status";
const HEADER_OVERAGE_STATUS = "anthropic-ratelimit-unified-overage-status";
const HEADER_5H_STATUS = "anthropic-ratelimit-unified-5h-status";
const HEADER_7D_STATUS = "anthropic-ratelimit-unified-7d-status";
const HEADER_7D_OI_STATUS = "anthropic-ratelimit-unified-7d_oi-status";

const FAST_REMAINING_HEADER_RE = /^anthropic-fast-(?:input|output)-tokens-remaining$/i;
const FAST_LANE_PHRASE_RE = /\bfast mode\b|\bspeed\b\W{0,2} parameter/i;
const FAST_UNSUPPORTED_MODEL_RE = /does not support\b[\s\S]*\bspeed\b|\bspeed\b\W{0,2} parameter/i;
const STANDARD_CLAIM_RE = /^(?:five_hour|seven_day(?:_oauth_apps|_opus|_sonnet|_overage_included)?)$/i;

const OVERAGE_REASON_CLASSES: ReadonlyMap<string, AnthropicFastRefusalClass> = new Map([
  ["org_level_disabled_until", "transient"],
  ["out_of_credits", "transient"],
  ["overage_not_provisioned", "disabled"],
  ["org_level_disabled", "disabled"],
]);

function extractErrorEnvelopeMessage(bodyText: string | undefined): string | undefined {
  if (typeof bodyText !== "string" || bodyText.length === 0) return undefined;
  try {
    const parsed: unknown = JSON.parse(bodyText.slice(0, MAX_ERROR_PREVIEW_CHARS));
    if (!parsed || typeof parsed !== "object") return undefined;
    const errorNode = (parsed as { error?: unknown }).error;
    if (!errorNode || typeof errorNode !== "object") return undefined;
    const message = (errorNode as { message?: unknown }).message;
    return typeof message === "string" ? message : undefined;
  } catch {
    return undefined;
  }
}

function normalizedHeaderValue(headers: Headers, name: string): string | undefined {
  const raw = headers.get(name);
  if (raw === null) return undefined;
  const normalized = raw.trim().toLowerCase();
  return normalized.length > 0 ? normalized : undefined;
}

function hasEmptyFastTokenPool(headers: Headers): boolean {
  let zeroRemaining = false;
  headers.forEach((value, key) => {
    if (!zeroRemaining && FAST_REMAINING_HEADER_RE.test(key) && value.trim() === "0") {
      zeroRemaining = true;
    }
  });
  return zeroRemaining;
}

function isStandardWindowRateLimit(headers: Headers): boolean {
  for (const name of [HEADER_5H_STATUS, HEADER_7D_STATUS, HEADER_7D_OI_STATUS]) {
    if (normalizedHeaderValue(headers, name) === "rejected") return true;
  }

  const claim = normalizedHeaderValue(headers, HEADER_REPRESENTATIVE_CLAIM);
  if (claim !== undefined && STANDARD_CLAIM_RE.test(claim)) return true;

  if (normalizedHeaderValue(headers, HEADER_UNIFIED_STATUS) !== "rejected") return false;

  const overageStatus = normalizedHeaderValue(headers, HEADER_OVERAGE_STATUS);
  const fiveHour = normalizedHeaderValue(headers, HEADER_5H_STATUS);
  const sevenDay = normalizedHeaderValue(headers, HEADER_7D_STATUS);
  const standardWindowAllowed =
    fiveHour === "allowed" || fiveHour === "allowed_warning"
    || sevenDay === "allowed" || sevenDay === "allowed_warning";

  return (
    overageStatus !== "rejected"
    && claim !== "overage"
    && claim !== "slow"
    && !standardWindowAllowed
  );
}

/**
 * Classifies an Anthropic refusal on a `speed: "fast"` request as `"transient"`, `"disabled"`,
 * `"unsupported"`, or `null` when it represents a standard non-fast-lane error.
 */
export function classifyAnthropicFastRefusal(
  status: number,
  headers: Headers,
  bodyText: string | undefined,
): AnthropicFastRefusalClass | null {
  const errorMessage = extractErrorEnvelopeMessage(bodyText);

  if (status === 400) {
    if (!errorMessage || !FAST_LANE_PHRASE_RE.test(errorMessage)) return null;
    return FAST_UNSUPPORTED_MODEL_RE.test(errorMessage) ? "unsupported" : "disabled";
  }

  if (status !== 429) return null;

  const poolEmpty = hasEmptyFastTokenPool(headers);
  const messageExplicitlyFast = errorMessage !== undefined && FAST_LANE_PHRASE_RE.test(errorMessage);
  const overageReason = normalizedHeaderValue(headers, ANTHROPIC_OVERAGE_DISABLED_REASON_HEADER);

  if (overageReason !== undefined) {
    if (isStandardWindowRateLimit(headers) && !poolEmpty && !messageExplicitlyFast) {
      return null;
    }
    const mappedClass = OVERAGE_REASON_CLASSES.get(overageReason);
    if (mappedClass !== undefined) return mappedClass;
  }

  if (poolEmpty || messageExplicitlyFast) return "transient";
  return null;
}

/**
 * Returns true when a `speed: "fast"` failure can be retried on standard speed without failing the request.
 */
export function isAnthropicFastRefusal(
  status: number,
  headers: Headers,
  bodyText: string | undefined,
): boolean {
  return classifyAnthropicFastRefusal(status, headers, bodyText) !== null;
}

/**
 * Merges `anthropic-beta` values case-insensitively across arbitrary header key spellings into one
 * canonical lowercase `"anthropic-beta"` entry preserving first-seen token order.
 */
export function mergeAnthropicBetaHeader(
  headers: Record<string, string>,
  extraBetas: readonly string[] = [],
): void {
  const orderedTokens: string[] = [];
  const seenLower = new Set<string>();

  const collect = (rawList: string) => {
    for (const part of rawList.split(",")) {
      const token = part.trim();
      if (!token) continue;
      const lower = token.toLowerCase();
      if (!seenLower.has(lower)) {
        seenLower.add(lower);
        orderedTokens.push(token);
      }
    }
  };

  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === "anthropic-beta") {
      collect(headers[key] ?? "");
      delete headers[key];
    }
  }
  for (const beta of extraBetas) {
    collect(beta);
  }
  if (orderedTokens.length > 0) {
    headers["anthropic-beta"] = orderedTokens.join(",");
  }
}
