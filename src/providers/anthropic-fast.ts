/**
 * Anthropic Messages fast mode (`speed: "fast"`) wire constants and refusal classifier.
 *
 * Identifies fast-lane-specific HTTP 400 (disabled/unsupported) and HTTP 429 (depleted fast token
 * pool or overage-disabled) refusals while preserving standard rate-limit cooldown/rotation.
 */

export const ANTHROPIC_FAST_MODE_BETA = "fast-mode-2026-02-01";
export const ANTHROPIC_OVERAGE_DISABLED_REASON_HEADER = "anthropic-ratelimit-unified-overage-disabled-reason";

export type AnthropicFastRefusalClass = "transient" | "disabled" | "unsupported";

const MAX_ERROR_SCAN_CHARS = 8_192;

const STANDARD_CLAIM_NAMES: ReadonlySet<string> = new Set([
  "five_hour",
  "seven_day",
  "seven_day_oauth_apps",
  "seven_day_opus",
  "seven_day_sonnet",
  "seven_day_overage_included",
]);

const OVERAGE_REASON_MAPPING: Readonly<Record<string, AnthropicFastRefusalClass>> = {
  org_level_disabled_until: "transient",
  out_of_credits: "transient",
  overage_not_provisioned: "disabled",
  org_level_disabled: "disabled",
};

function readLowerTrimmedHeader(headers: Headers, name: string): string | undefined {
  const raw = headers.get(name);
  if (raw === null) return undefined;
  const normalized = raw.trim().toLowerCase();
  return normalized.length > 0 ? normalized : undefined;
}

function readAnthropicEnvelopeMessage(bodyText: string | undefined): string | undefined {
  if (typeof bodyText !== "string" || bodyText.length === 0) return undefined;
  try {
    const parsed: unknown = JSON.parse(
      bodyText.length > MAX_ERROR_SCAN_CHARS ? bodyText.slice(0, MAX_ERROR_SCAN_CHARS) : bodyText,
    );
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const errorNode = (parsed as { error?: unknown }).error;
    if (!errorNode || typeof errorNode !== "object" || Array.isArray(errorNode)) return undefined;
    const message = (errorNode as { message?: unknown }).message;
    return typeof message === "string" ? message : undefined;
  } catch {
    return undefined;
  }
}

function isAsciiWordChar(code: number): boolean {
  return (code >= 0x30 && code <= 0x39) || (code >= 0x61 && code <= 0x7a) || code === 0x5f;
}

function containsWholeWords(lowerText: string, phrase: string): boolean {
  let start = 0;
  for (;;) {
    const idx = lowerText.indexOf(phrase, start);
    if (idx === -1) return false;
    const leftOk = idx === 0 || !isAsciiWordChar(lowerText.charCodeAt(idx - 1));
    const rightIdx = idx + phrase.length;
    const rightOk = rightIdx >= lowerText.length || !isAsciiWordChar(lowerText.charCodeAt(rightIdx));
    if (leftOk && rightOk) return true;
    start = idx + 1;
  }
}

function mentionsSpeedParameter(lowerText: string): boolean {
  let start = 0;
  for (;;) {
    const idx = lowerText.indexOf("speed", start);
    if (idx === -1) return false;
    const leftOk = idx === 0 || !isAsciiWordChar(lowerText.charCodeAt(idx - 1));
    const rightIdx = idx + 5;
    const rightOk = rightIdx >= lowerText.length || !isAsciiWordChar(lowerText.charCodeAt(rightIdx));
    if (leftOk && rightOk) {
      let cursor = rightIdx;
      let nonWordCount = 0;
      while (cursor < lowerText.length && nonWordCount <= 2) {
        const ch = lowerText.charCodeAt(cursor);
        if (isAsciiWordChar(ch)) break;
        nonWordCount += 1;
        cursor += 1;
      }
      if (lowerText.startsWith("parameter", cursor)) {
        const afterParam = cursor + 9;
        if (afterParam >= lowerText.length || !isAsciiWordChar(lowerText.charCodeAt(afterParam))) {
          return true;
        }
      }
    }
    start = idx + 1;
  }
}

function messageTargetsFastLane(message: string | undefined): boolean {
  if (!message) return false;
  const lower = message.slice(0, MAX_ERROR_SCAN_CHARS).toLowerCase();
  return containsWholeWords(lower, "fast mode") || mentionsSpeedParameter(lower);
}

function messageDeniesSpeedSupport(message: string): boolean {
  const lower = message.slice(0, MAX_ERROR_SCAN_CHARS).toLowerCase();
  if (mentionsSpeedParameter(lower)) return true;
  const unsupportedIdx = lower.indexOf("does not support");
  if (unsupportedIdx === -1) return false;
  const after = lower.slice(unsupportedIdx + "does not support".length);
  return containsWholeWords(after, "speed");
}

function isFastTokenPoolZero(headers: Headers): boolean {
  for (const headerName of ["anthropic-fast-input-tokens-remaining", "anthropic-fast-output-tokens-remaining"]) {
    if (headers.get(headerName)?.trim() === "0") return true;
  }
  return false;
}

function isStandardAccountWindowRejection(headers: Headers): boolean {
  for (const name of [
    "anthropic-ratelimit-unified-5h-status",
    "anthropic-ratelimit-unified-7d-status",
    "anthropic-ratelimit-unified-7d_oi-status",
  ]) {
    if (readLowerTrimmedHeader(headers, name) === "rejected") return true;
  }

  const claim = readLowerTrimmedHeader(headers, "anthropic-ratelimit-unified-representative-claim");
  if (claim !== undefined && STANDARD_CLAIM_NAMES.has(claim)) return true;

  if (readLowerTrimmedHeader(headers, "anthropic-ratelimit-unified-status") !== "rejected") {
    return false;
  }

  const overageStatus = readLowerTrimmedHeader(headers, "anthropic-ratelimit-unified-overage-status");
  if (overageStatus === "rejected" || claim === "overage" || claim === "slow") {
    return false;
  }

  const fiveHour = readLowerTrimmedHeader(headers, "anthropic-ratelimit-unified-5h-status");
  const sevenDay = readLowerTrimmedHeader(headers, "anthropic-ratelimit-unified-7d-status");
  const standardAllowed =
    fiveHour === "allowed" || fiveHour === "allowed_warning"
    || sevenDay === "allowed" || sevenDay === "allowed_warning";

  return !standardAllowed;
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
  const errorMessage = readAnthropicEnvelopeMessage(bodyText);

  if (status === 400) {
    if (!errorMessage || !messageTargetsFastLane(errorMessage)) return null;
    return messageDeniesSpeedSupport(errorMessage) ? "unsupported" : "disabled";
  }

  if (status !== 429) return null;

  const poolEmpty = isFastTokenPoolZero(headers);
  const messageExplicitlyFast = messageTargetsFastLane(errorMessage);
  const overageReason = readLowerTrimmedHeader(headers, ANTHROPIC_OVERAGE_DISABLED_REASON_HEADER);

  if (overageReason !== undefined) {
    if (isStandardAccountWindowRejection(headers) && !poolEmpty && !messageExplicitlyFast) {
      return null;
    }
    if (Object.hasOwn(OVERAGE_REASON_MAPPING, overageReason)) {
      return OVERAGE_REASON_MAPPING[overageReason]!;
    }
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
