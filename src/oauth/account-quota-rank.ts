/**
 * Quota-aware failover account ordering for OAuth and multi-account pools.
 */
import { getCachedProviderAccountQuota, hasPassiveAccountQuota } from "../providers/quota";
import { kiroAccountEvidence } from "../providers/kiro-usage";
import type { ProviderQuota } from "../providers/quota-types";
import type { ProviderAccount } from "./types";

export type QuotaModelFamily = "gem" | "cla";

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

const CLA_FAMILY_MODEL_TOKENS = ["claude", "opus", "sonnet", "haiku", "gpt-oss", "gpt_oss"] as const;

interface AccountQuotaMetrics {
  id: string;
  orderIndex: number;
  hasEvidence: boolean;
  headroom: number | null;
  exhausted: boolean;
  hotPrimary: boolean;
  resetAtMs: number;
}

function hasAlphaBoundedToken(lowerText: string, token: string): boolean {
  let pos = 0;
  for (;;) {
    const idx = lowerText.indexOf(token, pos);
    if (idx === -1) return false;
    const prev = idx > 0 ? lowerText.charCodeAt(idx - 1) : 0;
    const nextIdx = idx + token.length;
    const next = nextIdx < lowerText.length ? lowerText.charCodeAt(nextIdx) : 0;
    const prevIsLetter = prev >= 0x61 && prev <= 0x7a;
    const nextIsLetter = next >= 0x61 && next <= 0x7a;
    if (!prevIsLetter && !nextIsLetter) return true;
    pos = idx + 1;
  }
}

/**
 * Classifies Antigravity request models into `"gem"` vs `"cla"` quota families while isolating
 * open-weights `gemma` from Gemini windows.
 */
export function classifyModelFamilyForQuota(
  provider: string,
  modelId?: string | null,
): QuotaModelFamily | undefined {
  if (provider !== "google-antigravity" || typeof modelId !== "string" || modelId.trim().length === 0) {
    return undefined;
  }
  const lower = modelId.toLowerCase();
  if (hasAlphaBoundedToken(lower, "gemma")) return undefined;
  if (hasAlphaBoundedToken(lower, "gemini")) return "gem";
  for (const token of CLA_FAMILY_MODEL_TOKENS) {
    if (hasAlphaBoundedToken(lower, token)) return "cla";
  }
  return undefined;
}

function windowLabelMatchesFamily(label: string, family: QuotaModelFamily): boolean {
  const trimmed = label.trim().toLowerCase();
  let end = trimmed.length;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed.charCodeAt(i);
    if (ch === 0x20 || ch === 0x09 || ch === 0x28 || ch === 0x2f) {
      end = i;
      break;
    }
  }
  const head = trimmed.slice(0, end);
  return family === "gem"
    ? head === "gem" || head === "gemini"
    : head === "cla" || head === "claude";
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

function computeHeadroomFromQuota(
  quota: ProviderQuota | null,
  family: QuotaModelFamily | undefined,
): number | null {
  if (!quota) return null;

  let maxPercent: number | undefined;
  const recordPct = (pct: unknown) => {
    if (typeof pct === "number" && Number.isFinite(pct)) {
      maxPercent = maxPercent === undefined ? pct : Math.max(maxPercent, pct);
    }
  };

  if (family) {
    for (const win of quota.customWindows ?? []) {
      if (win.modelId === undefined && windowLabelMatchesFamily(win.label, family)) {
        recordPct(win.percent);
      }
    }
  } else {
    recordPct(quota.fiveHourPercent);
    recordPct(quota.weeklyPercent);
    recordPct(quota.monthlyPercent);
    for (const win of quota.customWindows ?? []) {
      if (win.modelId === undefined) recordPct(win.percent);
    }
  }

  return maxPercent === undefined ? null : 100 - maxPercent;
}

function computeResetTimestampFromQuota(
  provider: string,
  quota: ProviderQuota | null,
  family: QuotaModelFamily | undefined,
  now: number,
): number | null {
  if (!quota) return null;

  const eligibleWindows = (quota.customWindows ?? []).filter(
    win => win.modelId === undefined && (!family || windowLabelMatchesFamily(win.label, family)),
  );
  const weeklyWin = eligibleWindows.find(win => labelContainsAny(win.label, ["week"]));
  let rawReset = weeklyWin?.resetAt ?? quota.weeklyResetAt;

  if (rawReset === undefined) {
    if (provider !== "google-antigravity" && provider !== "anthropic") {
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

function computeHotPrimaryFromQuota(
  provider: string,
  quota: ProviderQuota | null,
  family: QuotaModelFamily | undefined,
): boolean {
  if (provider === "kiro" || !quota) return false;
  if (typeof quota.fiveHourPercent === "number" && Number.isFinite(quota.fiveHourPercent)) {
    if (quota.fiveHourPercent >= PRIMARY_WINDOW_HOT_PERCENT) return true;
  }

  for (const win of quota.customWindows ?? []) {
    if (win.modelId !== undefined) continue;
    if (labelContainsAny(win.label, ["week", "month"])) continue;
    if (family && !windowLabelMatchesFamily(win.label, family)) continue;
    if (!family && !labelContainsAny(win.label, ["5h", "five", "session", "short"])) continue;
    if (typeof win.percent === "number" && Number.isFinite(win.percent) && win.percent >= PRIMARY_WINDOW_HOT_PERCENT) {
      return true;
    }
  }
  return false;
}

function collectAccountMetrics(
  provider: string,
  ring: readonly string[],
  requestedModelId: string | null | undefined,
  accounts: ReadonlyMap<string, ProviderAccount> | undefined,
  now: number,
  includeResetMeta: boolean,
): { metrics: AccountQuotaMetrics[]; anyEvidence: boolean; allMeasured: boolean } {
  const family = classifyModelFamilyForQuota(provider, requestedModelId);
  const metrics: AccountQuotaMetrics[] = [];
  let anyEvidence = false;
  let allMeasured = true;

  for (let i = 0; i < ring.length; i += 1) {
    const id = ring[i]!;
    const account = accounts?.get(id);
    const { quota, kiroExhausted } = resolveFreshQuota(provider, id, account, now);
    const headroom = computeHeadroomFromQuota(quota, family);
    const measured = headroom !== null;
    if (!measured) allMeasured = false;
    if (measured || kiroExhausted !== undefined) anyEvidence = true;

    const exhausted = provider === "kiro"
      ? (kiroExhausted === true || (kiroExhausted === undefined && headroom !== null && headroom <= 0))
      : (headroom !== null && headroom <= 0);

    let resetAtMs = Number.POSITIVE_INFINITY;
    let hotPrimary = false;
    if (includeResetMeta && measured && !exhausted) {
      const resetTs = computeResetTimestampFromQuota(provider, quota, family, now);
      if (resetTs !== null && Number.isFinite(resetTs)) {
        resetAtMs = resetTs;
      }
      hotPrimary = computeHotPrimaryFromQuota(provider, quota, family);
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
  requestedModelId?: string | null,
  account?: ProviderAccount,
  now = Date.now(),
): number | null {
  const family = classifyModelFamilyForQuota(provider, requestedModelId);
  const { quota } = resolveFreshQuota(provider, accountId, account, now);
  return computeHeadroomFromQuota(quota, family);
}

export function isAccountQuotaExhausted(
  provider: string,
  accountId: string,
  requestedModelId?: string | null,
  account?: ProviderAccount,
  now = Date.now(),
): boolean {
  if (provider === "kiro") {
    return account ? kiroAccountEvidence(account, now).exhausted === true : false;
  }
  const headroom = accountHeadroomPercent(provider, accountId, requestedModelId, account, now);
  return headroom !== null && headroom <= 0;
}

export function accountResetTimestamp(
  provider: string,
  accountId: string,
  requestedModelId?: string | null,
  now = Date.now(),
): number | null {
  const cached = getCachedProviderAccountQuota(provider, accountId);
  if (!cached) return null;
  const family = classifyModelFamilyForQuota(provider, requestedModelId);
  return computeResetTimestampFromQuota(provider, cached, family, now);
}

/**
 * Ranks candidate accounts in 3 tiers (`Healthy` by descending headroom, `Unmeasured`, then
 * `Exhausted`), preserving ring order on ties and returning `ring` unchanged for passive providers
 * lacking complete coverage.
 */
export function rankAccountsByHeadroom(
  provider: string,
  ring: readonly string[],
  requestedModelId?: string | null,
  accounts?: ReadonlyMap<string, ProviderAccount>,
  now = Date.now(),
): string[] {
  if (ring.length < 2) return [...ring];

  const { metrics, anyEvidence, allMeasured } = collectAccountMetrics(
    provider,
    ring,
    requestedModelId,
    accounts,
    now,
    false,
  );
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
  requestedModelId?: string | null,
  now = Date.now(),
  accounts?: ReadonlyMap<string, ProviderAccount>,
): string[] {
  if (ring.length < 2) return [...ring];

  const { metrics, anyEvidence, allMeasured } = collectAccountMetrics(
    provider,
    ring,
    requestedModelId,
    accounts,
    now,
    true,
  );
  if (!anyEvidence) return [...ring];
  if (hasPassiveAccountQuota(provider) && !allMeasured) return [...ring];

  const healthy: AccountQuotaMetrics[] = [];
  const exhausted: AccountQuotaMetrics[] = [];
  for (const m of metrics) {
    if (m.exhausted) exhausted.push(m);
    else healthy.push(m);
  }

  if (healthy.length < 2) {
    return rankAccountsByHeadroom(provider, ring, requestedModelId, accounts, now);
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
  requestedModelId?: string | null,
  accounts?: ReadonlyMap<string, ProviderAccount>,
  now = Date.now(),
): boolean {
  const family = classifyModelFamilyForQuota(provider, requestedModelId);
  if (hasPassiveAccountQuota(provider)) {
    if (ids.length === 0) return false;
    return ids.every(id => {
      const { quota } = resolveFreshQuota(provider, id, accounts?.get(id), now);
      return computeHeadroomFromQuota(quota, family) !== null;
    });
  }
  return ids.some(id => {
    const { quota, kiroExhausted } = resolveFreshQuota(provider, id, accounts?.get(id), now);
    return computeHeadroomFromQuota(quota, family) !== null || kiroExhausted !== undefined;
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
