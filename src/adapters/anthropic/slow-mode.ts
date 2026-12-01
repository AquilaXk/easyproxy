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
  overageInUse: boolean;
  graceUtilization?: { fiveHour: number; sevenDay: number };
  overageAllowed?: boolean;
  overageStatus?: "allowed" | "allowed_warning" | "rejected";
}

export interface AnthropicHeaderLookup {
  get(name: string): string | null;
}

const MAX_HEADER_VALUE_CHARS = 128;

const SLOW_PREFIX = "anthropic-ratelimit-unified-slow-";
const HEADER_SLOW_OFFER = `${SLOW_PREFIX}offer`;
const HEADER_SLOW_STATUS = `${SLOW_PREFIX}status`;
const HEADER_SLOW_RETRY_AFTER = `${SLOW_PREFIX}retry-after`;
const HEADER_SLOW_MAX_WAIT = `${SLOW_PREFIX}max-wait`;
const HEADER_SLOW_BUDGET_UTIL = `${SLOW_PREFIX}budget-utilization`;
const HEADER_SLOW_BUDGET_RESET = `${SLOW_PREFIX}budget-reset`;

const HEADER_UNIFIED_RESET = "anthropic-ratelimit-unified-reset";
const HEADER_UNIFIED_5H_RESET = "anthropic-ratelimit-unified-5h-reset";
const HEADER_UNIFIED_7D_RESET = "anthropic-ratelimit-unified-7d-reset";
const HEADER_UNIFIED_CLAIM = "anthropic-ratelimit-unified-representative-claim";
const HEADER_UNIFIED_STATUS = "anthropic-ratelimit-unified-status";
const HEADER_OVERAGE_STATUS = "anthropic-ratelimit-unified-overage-status";
const HEADER_OVERAGE_IN_USE = "anthropic-ratelimit-unified-overage-in-use";
const HEADER_GRACE_5H_UTIL = "anthropic-ratelimit-unified-grace-5h-utilization";
const HEADER_GRACE_7D_UTIL = "anthropic-ratelimit-unified-grace-7d-utilization";

const KNOWN_SLOW_STATUSES = new Set<Exclude<AnthropicSlowStatus, "unrecognized">>([
  "active",
  "not_needed",
  "slot_busy",
  "weekly_limit",
  "budget_exhausted",
  "ineligible",
  "off",
]);

const KNOWN_OVERAGE_STATUSES = new Set(["allowed", "allowed_warning", "rejected"]);

function headerToken(headers: AnthropicHeaderLookup | null | undefined, name: string): string | undefined {
  if (!headers) return undefined;
  const raw = headers.get(name);
  if (raw === null || raw.length > MAX_HEADER_VALUE_CHARS) return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function headerNonNegativeFloat(headers: AnthropicHeaderLookup, name: string): number | undefined {
  const token = headerToken(headers, name);
  if (token === undefined) return undefined;
  const numeric = Number(token);
  return Number.isFinite(numeric) && numeric >= 0 ? numeric : undefined;
}

function clampUnitInterval(value: number | undefined): number {
  return value === undefined ? 0 : Math.min(1, value);
}

function decodeSlowOffer(raw: string | undefined): AnthropicSlowOffer | undefined {
  return raw === "treatment" || raw === "control" ? raw : undefined;
}

function decodeSlowStatus(raw: string | undefined): AnthropicSlowStatus | undefined {
  if (raw === undefined) return undefined;
  return KNOWN_SLOW_STATUSES.has(raw as Exclude<AnthropicSlowStatus, "unrecognized">)
    ? (raw as AnthropicSlowStatus)
    : "unrecognized";
}

function decodeOverageStatus(
  raw: string | undefined,
): "allowed" | "allowed_warning" | "rejected" | undefined {
  return raw !== undefined && KNOWN_OVERAGE_STATUSES.has(raw)
    ? (raw as "allowed" | "allowed_warning" | "rejected")
    : undefined;
}

/**
 * Validates and normalizes an inbound `anthropic-usage-limit` header; only `"slow"` is retained.
 */
export function normalizeInboundAnthropicUsageLimit(value: string | null | undefined): "slow" | undefined {
  if (typeof value !== "string" || value.length > MAX_HEADER_VALUE_CHARS) return undefined;
  return value.trim().toLowerCase() === ANTHROPIC_SLOW_USAGE_LIMIT
    ? ANTHROPIC_SLOW_USAGE_LIMIT
    : undefined;
}

/**
 * Decodes Anthropic unified slow-lane, overage, and grace-allowance response headers into a
 * normalized signal structure, returning `undefined` when no rate-limit/slow headers exist.
 */
export function parseAnthropicSlowModeHeaders(
  headers: AnthropicHeaderLookup | null | undefined,
): AnthropicSlowModeSignal | undefined {
  if (!headers) return undefined;

  const offer = decodeSlowOffer(headerToken(headers, HEADER_SLOW_OFFER));
  const status = decodeSlowStatus(headerToken(headers, HEADER_SLOW_STATUS));
  const retryAfterSec = headerNonNegativeFloat(headers, HEADER_SLOW_RETRY_AFTER);
  const maxWaitSec = headerNonNegativeFloat(headers, HEADER_SLOW_MAX_WAIT);
  const budgetUtilization = headerNonNegativeFloat(headers, HEADER_SLOW_BUDGET_UTIL);
  const budgetResetAtSec = headerNonNegativeFloat(headers, HEADER_SLOW_BUDGET_RESET);

  const unifiedResetAtSec = headerNonNegativeFloat(headers, HEADER_UNIFIED_RESET);
  const fiveHourResetAtSec = headerNonNegativeFloat(headers, HEADER_UNIFIED_5H_RESET);
  const weeklyResetAtSec = headerNonNegativeFloat(headers, HEADER_UNIFIED_7D_RESET);
  const representativeClaim = headerToken(headers, HEADER_UNIFIED_CLAIM);
  const rawOverageStatus = headerToken(headers, HEADER_OVERAGE_STATUS);
  const overageStatus = decodeOverageStatus(rawOverageStatus);
  const unifiedLimitClaim = Boolean(representativeClaim || rawOverageStatus);
  const overageInUse = headerToken(headers, HEADER_OVERAGE_IN_USE) === "true";
  const overageAllowed = overageStatus === "allowed" || overageStatus === "allowed_warning";

  const hasUnifiedStatus = headerToken(headers, HEADER_UNIFIED_STATUS) !== undefined;
  const graceUtilization = hasUnifiedStatus
    ? {
        fiveHour: clampUnitInterval(headerNonNegativeFloat(headers, HEADER_GRACE_5H_UTIL)),
        sevenDay: clampUnitInterval(headerNonNegativeFloat(headers, HEADER_GRACE_7D_UTIL)),
      }
    : undefined;

  const containsSlowMetadata =
    offer !== undefined
    || status !== undefined
    || retryAfterSec !== undefined
    || maxWaitSec !== undefined
    || budgetUtilization !== undefined
    || budgetResetAtSec !== undefined;

  if (
    !containsSlowMetadata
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
    ...(budgetUtilization !== undefined ? { budgetUtilization: clampUnitInterval(budgetUtilization) } : {}),
    ...(budgetResetAtSec !== undefined ? { budgetResetAtSec } : {}),
    ...(unifiedResetAtSec !== undefined ? { unifiedResetAtSec } : {}),
    ...(fiveHourResetAtSec !== undefined ? { fiveHourResetAtSec } : {}),
    ...(weeklyResetAtSec !== undefined ? { weeklyResetAtSec } : {}),
    unifiedLimitClaim,
    overageInUse,
    ...(overageAllowed ? { overageAllowed } : {}),
    ...(overageStatus !== undefined ? { overageStatus } : {}),
    ...(graceUtilization !== undefined ? { graceUtilization } : {}),
  };
}
