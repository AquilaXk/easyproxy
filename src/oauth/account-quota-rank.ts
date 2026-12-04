/**
 * Quota-aware failover account ordering for OAuth and multi-account pools.
 */
import { getCachedProviderAccountQuota, hasPassiveAccountQuota } from "../providers/quota";
import { kiroAccountEvidence } from "../providers/kiro-usage";
import type { ProviderQuota } from "../providers/quota-types";
import type { ProviderAccount } from "./types";

/** Short-window utilization percentage at or above which reset-first yields to cooler accounts. */
export const PRIMARY_WINDOW_HOT_PERCENT = 85;

const enum CandidateTier {
  Healthy = 0,
  Unmeasured = 1,
  Exhausted = 2,
}

const PASSIVE_QUOTA_FRESHNESS_MS = 60 * 60_000;
const MIN_EXHAUSTED_COOLDOWN_MS = 5 * 60_000;
const MAX_EXHAUSTED_COOLDOWN_MS = 24 * 60 * 60_000;

interface AccountQuotaMetrics {
  id: string;
  orderIndex: number;
  hasEvidence: boolean;
  headroom: number | null;
  exhausted: boolean;
  hotPrimary: boolean;
  resetAtMs: number;
}

function labelContainsAny(label: string, keywords: readonly string[]): boolean {
  const lower = label.toLowerCase();
  return keywords.some(kw => lower.includes(kw));
}

function resolveFreshQuota(
  provider: string,
  accountId: string,
  account: ProviderAccount | undefined,
  now: number,
): { quota: ProviderQuota | null; kiroExhausted?: boolean } {
  if (provider === "kiro") {
    const evidence = account ? kiroAccountEvidence(account, now) : undefined;
    const quota = evidence?.quotaPercent === undefined
      ? null
      : { monthlyPercent: evidence.quotaPercent, updatedAt: now };
    return { quota, kiroExhausted: evidence?.exhausted };
  }
  const cached = getCachedProviderAccountQuota(provider, accountId);
  if (!cached) return { quota: null };
  if (hasPassiveAccountQuota(provider) && now - cached.updatedAt > PASSIVE_QUOTA_FRESHNESS_MS) {
    return { quota: null };
  }
  return { quota: cached };
}

function computeHeadroomFromQuota(quota: ProviderQuota | null): number | null {
  if (!quota) return null;

  let maxPercent: number | undefined;
  const recordPct = (pct: unknown) => {
    if (typeof pct === "number" && Number.isFinite(pct)) {
      maxPercent = maxPercent === undefined ? pct : Math.max(maxPercent, pct);
    }
  };

  recordPct(quota.fiveHourPercent);
  recordPct(quota.weeklyPercent);
  recordPct(quota.monthlyPercent);
  for (const win of quota.customWindows ?? []) {
    recordPct(win.percent);
  }

  return maxPercent === undefined ? null : 100 - maxPercent;
}

function computeResetTimestampFromQuota(
  provider: string,
  quota: ProviderQuota | null,
  now: number,
): number | null {
  if (!quota) return null;

  const eligibleWindows = quota.customWindows ?? [];
  const weeklyWin = eligibleWindows.find(win => labelContainsAny(win.label, ["week"]));
  let rawReset = weeklyWin?.resetAt ?? quota.weeklyResetAt;

  if (rawReset === undefined) {
    if (provider !== "anthropic") {
      const fiveHourWin = eligibleWindows.find(win => labelContainsAny(win.label, ["5h", "five"]))
        ?? eligibleWindows[0];
      rawReset = fiveHourWin?.resetAt ?? quota.fiveHourResetAt;
    } else {
      rawReset = eligibleWindows[0]?.resetAt ?? quota.fiveHourResetAt;
    }
  }

  if (typeof rawReset !== "number" || !Number.isFinite(rawReset)) return null;
  const resetMs = rawReset < 1e11 ? rawReset * 1000 : rawReset;
  return resetMs > now ? resetMs : null;
}

function computeHotPrimaryFromQuota(provider: string, quota: ProviderQuota | null): boolean {
  if (provider === "kiro" || !quota) return false;
  if (typeof quota.fiveHourPercent === "number" && Number.isFinite(quota.fiveHourPercent)) {
    if (quota.fiveHourPercent >= PRIMARY_WINDOW_HOT_PERCENT) return true;
  }

  for (const win of quota.customWindows ?? []) {
    if (labelContainsAny(win.label, ["week", "month"])) continue;
    if (!labelContainsAny(win.label, ["5h", "five", "session", "short"])) continue;
    if (typeof win.percent === "number" && Number.isFinite(win.percent) && win.percent >= PRIMARY_WINDOW_HOT_PERCENT) {
      return true;
    }
  }
  return false;
}

function collectAccountMetrics(
  provider: string,
  ring: readonly string[],
  accounts: ReadonlyMap<string, ProviderAccount> | undefined,
  now: number,
  includeResetMeta: boolean,
): { metrics: AccountQuotaMetrics[]; anyEvidence: boolean; allMeasured: boolean } {
  const metrics: AccountQuotaMetrics[] = [];
  let anyEvidence = false;
  let allMeasured = true;

  for (let i = 0; i < ring.length; i += 1) {
    const id = ring[i]!;
    const account = accounts?.get(id);
    const { quota, kiroExhausted } = resolveFreshQuota(provider, id, account, now);
    const headroom = computeHeadroomFromQuota(quota);
    const measured = headroom !== null;
    if (!measured) allMeasured = false;
    if (measured || kiroExhausted !== undefined) anyEvidence = true;

    const exhausted = provider === "kiro"
      ? (kiroExhausted === true || (kiroExhausted === undefined && headroom !== null && headroom <= 0))
      : (headroom !== null && headroom <= 0);

    let resetAtMs = Number.POSITIVE_INFINITY;
    let hotPrimary = false;
    if (includeResetMeta && measured && !exhausted) {
      const resetTs = computeResetTimestampFromQuota(provider, quota, now);
      if (resetTs !== null && Number.isFinite(resetTs)) {
        resetAtMs = resetTs;
      }
      hotPrimary = computeHotPrimaryFromQuota(provider, quota);
    }

    metrics.push({
      id,
      orderIndex: i,
      hasEvidence: measured,
      headroom,
      exhausted,
      hotPrimary,
      resetAtMs,
    });
  }

  return { metrics, anyEvidence, allMeasured };
}

export function accountHeadroomPercent(
  provider: string,
  accountId: string,
  account?: ProviderAccount,
  now = Date.now(),
): number | null {
  const { quota } = resolveFreshQuota(provider, accountId, account, now);
  return computeHeadroomFromQuota(quota);
}

export function isAccountQuotaExhausted(
  provider: string,
  accountId: string,
  account?: ProviderAccount,
  now = Date.now(),
): boolean {
  if (provider === "kiro") {
    return account ? kiroAccountEvidence(account, now).exhausted === true : false;
  }
  const headroom = accountHeadroomPercent(provider, accountId, account, now);
  return headroom !== null && headroom <= 0;
}

export function accountResetTimestamp(
  provider: string,
  accountId: string,
  now = Date.now(),
): number | null {
  const cached = getCachedProviderAccountQuota(provider, accountId);
  if (!cached) return null;
  return computeResetTimestampFromQuota(provider, cached, now);
}

/**
 * Ranks candidate accounts in 3 tiers (`Healthy` by descending headroom, `Unmeasured`, then
 * `Exhausted`), preserving ring order on ties and returning `ring` unchanged for passive providers
 * lacking complete coverage.
 */
export function rankAccountsByHeadroom(
  provider: string,
  ring: readonly string[],
  accounts?: ReadonlyMap<string, ProviderAccount>,
  now = Date.now(),
): string[] {
  if (ring.length < 2) return [...ring];

  const { metrics, anyEvidence, allMeasured } = collectAccountMetrics(provider, ring, accounts, now, false);
  if (!anyEvidence) return [...ring];
  if (hasPassiveAccountQuota(provider) && !allMeasured) return [...ring];

  const tierOf = (m: AccountQuotaMetrics): CandidateTier =>
    m.exhausted ? CandidateTier.Exhausted : m.hasEvidence ? CandidateTier.Healthy : CandidateTier.Unmeasured;

  metrics.sort((a, b) => {
    const aTier = tierOf(a);
    const tierDiff = aTier - tierOf(b);
    if (tierDiff !== 0) return tierDiff;
    if (aTier === CandidateTier.Healthy) {
      const aScore = a.headroom ?? Number.NEGATIVE_INFINITY;
      const bScore = b.headroom ?? Number.NEGATIVE_INFINITY;
      if (aScore !== bScore) return bScore - aScore;
    }
    return a.orderIndex - b.orderIndex;
  });

  return metrics.map(m => m.id);
}

/**
 * Prioritizes soonest-resetting healthy accounts so expiring allowance is utilized before reset,
 * while demoting accounts whose short primary window has already crossed `PRIMARY_WINDOW_HOT_PERCENT`.
 */
export function rankAccountsByResetFirst(
  provider: string,
  ring: readonly string[],
  now = Date.now(),
  accounts?: ReadonlyMap<string, ProviderAccount>,
): string[] {
  if (ring.length < 2) return [...ring];

  const { metrics, anyEvidence, allMeasured } = collectAccountMetrics(provider, ring, accounts, now, true);
  if (!anyEvidence) return [...ring];
  if (hasPassiveAccountQuota(provider) && !allMeasured) return [...ring];

  const healthy: AccountQuotaMetrics[] = [];
  const exhausted: AccountQuotaMetrics[] = [];
  for (const m of metrics) {
    if (m.exhausted) exhausted.push(m);
    else healthy.push(m);
  }

  if (healthy.length < 2) {
    return rankAccountsByHeadroom(provider, ring, accounts, now);
  }

  healthy.sort((a, b) => {
    if (a.hasEvidence !== b.hasEvidence) return a.hasEvidence ? -1 : 1;
    if (a.hotPrimary !== b.hotPrimary) return a.hotPrimary ? 1 : -1;
    if (a.resetAtMs !== b.resetAtMs) return a.resetAtMs - b.resetAtMs;
    const aScore = a.headroom ?? 0;
    const bScore = b.headroom ?? 0;
    if (aScore !== bScore) return bScore - aScore;
    return a.orderIndex - b.orderIndex;
  });

  return [...healthy.map(m => m.id), ...exhausted.map(m => m.id)];
}

export function hasHeadroomEvidence(
  provider: string,
  ids: readonly string[],
  accounts?: ReadonlyMap<string, ProviderAccount>,
  now = Date.now(),
): boolean {
  if (hasPassiveAccountQuota(provider)) {
    if (ids.length === 0) return false;
    return ids.every(id => {
      const { quota } = resolveFreshQuota(provider, id, accounts?.get(id), now);
      return computeHeadroomFromQuota(quota) !== null;
    });
  }
  return ids.some(id => {
    const { quota, kiroExhausted } = resolveFreshQuota(provider, id, accounts?.get(id), now);
    return computeHeadroomFromQuota(quota) !== null || kiroExhausted !== undefined;
  });
}

export function exhaustedCooldownMs(
  provider: string,
  _accountId: string,
  now = Date.now(),
  account?: ProviderAccount,
): number | null {
  if (provider !== "kiro") return null;
  const evidence = account ? kiroAccountEvidence(account, now) : {};
  if (!evidence.exhausted) return null;
  const untilReset = evidence.resetAt === undefined ? MIN_EXHAUSTED_COOLDOWN_MS : evidence.resetAt - now;
  return Math.min(Math.max(untilReset, MIN_EXHAUSTED_COOLDOWN_MS), MAX_EXHAUSTED_COOLDOWN_MS);
}
