import { classifyError, parseRetryAfterFromMessage } from "./errors";
import { formatClientRetryAfter } from "./client-retry-after";
import { parseHttpDate } from "./http-date";
import { parseStrictTimestampMs } from "./strict-timestamp";

export { formatClientRetryAfter, MAX_CLIENT_RETRY_AFTER_SECONDS } from "./client-retry-after";

/** Small default when a retryable 429 has no upstream Retry-After (#507). */
export const DEFAULT_RETRYABLE_429_RETRY_AFTER_SEC = "2";

// WHY: default upper bound matches combo cooldown cap (30 min) unless a caller specifies its own ceiling.
const DEFAULT_RETRY_AFTER_MAX_MS = 30 * 60_000;

export interface ParseRetryAfterOptions {
  maxMs?: number;
  preserveImmediate?: boolean;
  integerSecondsOnly?: boolean;
  maxLength?: number;
  dateMode?: "http-date" | "strict-timestamp";
  clampOverflowToMax?: boolean;
}

/**
 * Canonical RFC 9110 `Retry-After` parser (delta-seconds or HTTP-date) returning milliseconds.
 * Shared across failover, OAuth, Codex routing, and telemetry without reverse `lib -> combos` imports.
 */
export function parseRetryAfterHeaderMs(
  value: string | null | undefined,
  now = Date.now(),
  options: ParseRetryAfterOptions = {},
): number | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  if (!text) return undefined;
  if (options.maxLength !== undefined && text.length > options.maxLength) return undefined;
  const maxMs = options.maxMs ?? DEFAULT_RETRY_AFTER_MAX_MS;
  const numericRe = options.integerSecondsOnly ? /^\d+$/ : /^\d+(?:\.\d+)?$/;
  if (numericRe.test(text)) {
    const seconds = Number(text);
    if (options.clampOverflowToMax === true && seconds === Number.POSITIVE_INFINITY) {
      return maxMs;
    }
    if (
      Number.isFinite(seconds)
      && (seconds > 0 || (options.preserveImmediate === true && seconds === 0))
    ) {
      const ms = Math.min(Number.MAX_SAFE_INTEGER, Math.max(Math.ceil(seconds * 1000), 1));
      return Math.min(ms, maxMs);
    }
    return undefined;
  }
  const timestamp = options.dateMode === "strict-timestamp"
    ? parseStrictTimestampMs(text, { now, legacyHttpDate: true })
    : parseHttpDate(text, now, { legacy: true });
  if (timestamp === undefined || !Number.isFinite(timestamp)) return undefined;
  const delay = timestamp - now;
  if (!Number.isFinite(delay)) return undefined;
  if (delay > 0) return Math.min(delay, maxMs);
  return options.preserveImmediate === true ? 1 : undefined;
}

/**
 * Validate a raw upstream Retry-After for client exposure.
 * Instant-retry `"0"` is kept even though cooldown parsers reject it.
 */
export function validateClientRetryAfterHeader(
  value: string | null | undefined,
  now: number,
): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed || trimmed.length > 128) return undefined;
  // Instant-retry "0" is a valid client directive but rejected by cooldown parsers
  // (parseRetryAfterHeaderMs requires seconds > 0). Preserve it for client headers.
  if (trimmed === "0") return trimmed;
  return parseRetryAfterHeaderMs(trimmed, now) !== undefined ? trimmed : undefined;
}

/**
 * Pick a Retry-After value that clients (especially Codex) can back off on.
 *
 * Order: validated upstream header → delay embedded in the error message →
 * small default for retryable rate-limit 429s. Quota-exhausted 429s get no
 * default — hammering a spent quota is not a backoff problem.
 *
 * Pass `includeDefault: false` when the value feeds cooldown/failover metadata:
 * the synthetic client fallback must not shorten combo cooldowns from 60s to 2s.
 */
export function resolveClientRetryAfter(opts: {
  status: number;
  message?: string;
  upstreamRetryAfter?: string | null;
  now?: number;
  includeDefault?: boolean;
}): string | undefined {
  const now = opts.now ?? Date.now();
  const fromHeader = validateClientRetryAfterHeader(opts.upstreamRetryAfter, now);
  if (fromHeader) return fromHeader;

  const message = opts.message ?? "";
  const fromMessage = parseRetryAfterFromMessage(message);
  if (fromMessage !== undefined) return String(fromMessage);

  if (opts.includeDefault === false) return undefined;
  if (opts.status !== 429) return undefined;
  const classified = classifyError(429, "rate_limit_error", message || "Too Many Requests");
  if (classified.type === "insufficient_quota" || classified.code === "insufficient_quota") {
    return undefined;
  }
  return DEFAULT_RETRYABLE_429_RETRY_AFTER_SEC;
}
