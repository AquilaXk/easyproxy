/**
 * Anthropic Messages API slow-lane, grace-allowance, and overage response header decoder.
 */

export const ANTHROPIC_USAGE_LIMIT_HEADER = "anthropic-usage-limit";
export const ANTHROPIC_SLOW_USAGE_LIMIT = "slow";

export type AnthropicSlowOffer = "treatment" | "control";

export type AnthropicSlowStatus =
  | "active"
  | "not_needed"
  | "slot_busy"
  | "weekly_limit"
  | "budget_exhausted"
  | "ineligible"
  | "off"
  | "unrecognized";

export interface AnthropicSlowModeSignal {
  offer?: AnthropicSlowOffer;
  status?: AnthropicSlowStatus;
  retryAfterMs?: number;
  maxWaitMs?: number;
  budgetUtilization?: number;
  budgetResetAtSec?: number;
  unifiedResetAtSec?: number;
  fiveHourResetAtSec?: number;
  weeklyResetAtSec?: number;
  unifiedLimitClaim: boolean;
  graceUtilization?: { fiveHour: number; sevenDay: number };
  overageInUse: boolean;
  overageAllowed: boolean;
  overageStatus?: "allowed" | "allowed_warning" | "rejected";
}

export interface AnthropicHeaderLookup {
  get(name: string): string | null;
}

const MAX_HEADER_VALUE_CHARS = 128;
const DECIMAL_NON_NEGATIVE_RE = /^\d+(?:\.\d+)?$/;

const SLOW_STATUS_ALLOWLIST: ReadonlySet<AnthropicSlowStatus> = new Set([
  "active",
  "not_needed",
  "slot_busy",
  "weekly_limit",
  "budget_exhausted",
  "ineligible",
  "off",
]);

const OVERAGE_STATUS_ALLOWLIST: ReadonlySet<"allowed" | "allowed_warning" | "rejected"> = new Set([
  "allowed",
  "allowed_warning",
  "rejected",
]);

function readSafeHeaderToken(headers: AnthropicHeaderLookup | null | undefined, headerName: string): string | undefined {
  if (!headers) return undefined;
  const raw = headers.get(headerName);
  if (raw === null || raw.length > MAX_HEADER_VALUE_CHARS) return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseNonNegativeDecimal(headers: AnthropicHeaderLookup, headerName: string): number | undefined {
  const token = readSafeHeaderToken(headers, headerName);
  if (token === undefined || !DECIMAL_NON_NEGATIVE_RE.test(token)) return undefined;
  const parsed = Number(token);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

/** Validates inbound `anthropic-usage-limit` header values; only `"slow"` is retained. */
export function normalizeInboundAnthropicUsageLimit(value: string | null | undefined): "slow" | undefined {
  if (typeof value !== "string" || value.length > MAX_HEADER_VALUE_CHARS) return undefined;
  return value.trim().toLowerCase() === ANTHROPIC_SLOW_USAGE_LIMIT ? ANTHROPIC_SLOW_USAGE_LIMIT : undefined;
}

/**
 * Extracts slow-lane, overage, and grace-utilization facts from Anthropic rate-limit response headers.
 * Returns `undefined` when none of the relevant headers are present.
 */
export function parseAnthropicSlowModeHeaders(
  headers: AnthropicHeaderLookup | null | undefined,
): AnthropicSlowModeSignal | undefined {
  if (!headers) return undefined;

  const rawOffer = readSafeHeaderToken(headers, "anthropic-ratelimit-unified-slow-offer");
  const offer: AnthropicSlowOffer | undefined = rawOffer === "treatment" || rawOffer === "control" ? rawOffer : undefined;

  const rawStatus = readSafeHeaderToken(headers, "anthropic-ratelimit-unified-slow-status");
  const status: AnthropicSlowStatus | undefined = rawStatus === undefined
    ? undefined
    : SLOW_STATUS_ALLOWLIST.has(rawStatus as AnthropicSlowStatus)
      ? (rawStatus as AnthropicSlowStatus)
      : "unrecognized";

  const retryAfterSec = parseNonNegativeDecimal(headers, "anthropic-ratelimit-unified-slow-retry-after");
  const maxWaitSec = parseNonNegativeDecimal(headers, "anthropic-ratelimit-unified-slow-max-wait");
  const budgetUtilization = parseNonNegativeDecimal(headers, "anthropic-ratelimit-unified-slow-budget-utilization");
  const budgetResetAtSec = parseNonNegativeDecimal(headers, "anthropic-ratelimit-unified-slow-budget-reset");
  const unifiedResetAtSec = parseNonNegativeDecimal(headers, "anthropic-ratelimit-unified-reset");
  const fiveHourResetAtSec = parseNonNegativeDecimal(headers, "anthropic-ratelimit-unified-5h-reset");
  const weeklyResetAtSec = parseNonNegativeDecimal(headers, "anthropic-ratelimit-unified-7d-reset");

  const representativeClaim = readSafeHeaderToken(headers, "anthropic-ratelimit-unified-representative-claim");
  const rawOverageStatus = readSafeHeaderToken(headers, "anthropic-ratelimit-unified-overage-status");
  const overageStatus = rawOverageStatus !== undefined
    && OVERAGE_STATUS_ALLOWLIST.has(rawOverageStatus as "allowed" | "allowed_warning" | "rejected")
    ? (rawOverageStatus as "allowed" | "allowed_warning" | "rejected")
    : undefined;
  const unifiedLimitClaim = representativeClaim !== undefined || rawOverageStatus !== undefined;
  const overageInUse = readSafeHeaderToken(headers, "anthropic-ratelimit-unified-overage-in-use") === "true";
  const overageAllowed = overageStatus === "allowed" || overageStatus === "allowed_warning";

  const hasUnifiedStatus = readSafeHeaderToken(headers, "anthropic-ratelimit-unified-status") !== undefined;
  const graceUtilization = hasUnifiedStatus
    ? {
        fiveHour: Math.min(1, parseNonNegativeDecimal(headers, "anthropic-ratelimit-unified-grace-5h-utilization") ?? 0),
        sevenDay: Math.min(1, parseNonNegativeDecimal(headers, "anthropic-ratelimit-unified-grace-7d-utilization") ?? 0),
      }
    : undefined;

  const hasAnySlowSignal =
    offer !== undefined
    || status !== undefined
    || retryAfterSec !== undefined
    || maxWaitSec !== undefined
    || budgetUtilization !== undefined
    || budgetResetAtSec !== undefined;

  if (
    !hasAnySlowSignal
    && graceUtilization === undefined
    && !unifiedLimitClaim
    && fiveHourResetAtSec === undefined
    && unifiedResetAtSec === undefined
  ) {
    return undefined;
  }

  return {
    ...(offer !== undefined ? { offer } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(retryAfterSec !== undefined ? { retryAfterMs: Math.round(retryAfterSec * 1000) } : {}),
    ...(maxWaitSec !== undefined ? { maxWaitMs: Math.round(maxWaitSec * 1000) } : {}),
    ...(budgetUtilization !== undefined ? { budgetUtilization: Math.min(1, budgetUtilization) } : {}),
    ...(budgetResetAtSec !== undefined ? { budgetResetAtSec } : {}),
    ...(unifiedResetAtSec !== undefined ? { unifiedResetAtSec } : {}),
    ...(fiveHourResetAtSec !== undefined ? { fiveHourResetAtSec } : {}),
    ...(weeklyResetAtSec !== undefined ? { weeklyResetAtSec } : {}),
    unifiedLimitClaim,
    ...(graceUtilization !== undefined ? { graceUtilization } : {}),
    overageInUse,
    overageAllowed,
    ...(overageStatus !== undefined ? { overageStatus } : {}),
  };
}
