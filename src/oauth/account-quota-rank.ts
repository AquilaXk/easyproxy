/**
 * Quota-aware failover account ordering for OAuth and multi-account pools.
 */
import { getCachedProviderAccountQuota, hasPassiveAccountQuota } from "../providers/quota";
import { kiroAccountEvidence } from "../providers/kiro-usage";
import type { ProviderAccount } from "./types";

export type QuotaModelFamily = "gem" | "cla";

/** Primary 5-hour/session usage percentage at or above which reset-first ordering yields to cooler accounts. */
export const PRIMARY_WINDOW_HOT_PERCENT = 85;

const TIER_HEALTHY = 0;
const TIER_UNMEASURED = 1;
const TIER_EXHAUSTED = 2;

const PASSIVE_QUOTA_FRESHNESS_MS = 60 * 60_000;
const MIN_EXHAUSTED_COOLDOWN_MS = 5 * 60_000;
const MAX_EXHAUSTED_COOLDOWN_MS = 24 * 60 * 60_000;

const GEM_FAMILY_LABEL_RE = /^gem(?:ini)?$/i;
const CLA_FAMILY_LABEL_RE = /^cla(?:ude)?$/i;
const WEEKLY_LABEL_RE = /week/i;
const FIVE_HOUR_LABEL_RE = /5h|five/i;
const LONG_WINDOW_LABEL_RE = /week|month/i;
const SHORT_PRIMARY_LABEL_RE = /5h|five|session|short/i;

export function classifyModelFamilyForQuota(
  provider: string,
  modelId?: string | null,
): QuotaModelFamily | undefined {
  if (provider !== "google-antigravity" || typeof modelId !== "string" || !modelId.trim()) {
    return undefined;
  }
  const normalized = modelId.toLowerCase();
  if (/(?:^|[^a-z])gemma(?:[^a-z]|$)/.test(normalized)) return undefined;
  if (/(?:^|[^a-z])gemini(?:[^a-z]|$)/.test(normalized)) return "gem";
  if (
    /(?:^|[^a-z])(?:claude|opus|sonnet|haiku|gpt[-_]oss)(?:[^a-z]|$)/.test(normalized)
  ) {
    return "cla";
  }
  return undefined;
}

function windowBelongsToFamily(label: string, family: QuotaModelFamily): boolean {
  const leading = label.trim().split(/[\s(/]+/, 1)[0] ?? "";
  return family === "gem" ? GEM_FAMILY_LABEL_RE.test(leading) : CLA_FAMILY_LABEL_RE.test(leading);
}

function extractRemainingHeadroom(
  provider: string,
  accountId: string,
  requestedModelId?: string | null,
  account?: ProviderAccount,
  now = Date.now(),
): number | null {
  const kiroEvidence = provider === "kiro" && account ? kiroAccountEvidence(account, now) : null;
  const cachedQuota = provider === "kiro"
    ? (kiroEvidence?.quotaPercent === undefined ? null : { monthlyPercent: kiroEvidence.quotaPercent, updatedAt: now })
    : getCachedProviderAccountQuota(provider, accountId);

  if (!cachedQuota) return null;
  if (hasPassiveAccountQuota(provider) && now - cachedQuota.updatedAt > PASSIVE_QUOTA_FRESHNESS_MS) {
    return null;
  }

  const family = classifyModelFamilyForQuota(provider, requestedModelId);
  if (family) {
    const familyPercents: number[] = [];
    for (const win of cachedQuota.customWindows ?? []) {
      if (win.modelId === undefined && windowBelongsToFamily(win.label, family)
          && typeof win.percent === "number" && Number.isFinite(win.percent)) {
        familyPercents.push(win.percent);
      }
    }
    return familyPercents.length > 0 ? 100 - Math.max(...familyPercents) : null;
  }

  const allPercents: number[] = [];
  for (const scalar of [cachedQuota.fiveHourPercent, cachedQuota.weeklyPercent, cachedQuota.monthlyPercent]) {
    if (typeof scalar === "number" && Number.isFinite(scalar)) {
      allPercents.push(scalar);
    }
  }
  for (const win of cachedQuota.customWindows ?? []) {
    if (win.modelId === undefined && typeof win.percent === "number" && Number.isFinite(win.percent)) {
      allPercents.push(win.percent);
    }
  }
  return allPercents.length > 0 ? 100 - Math.max(...allPercents) : null;
}

export function accountHeadroomPercent(
  provider: string,
  accountId: string,
  requestedModelId?: string | null,
  account?: ProviderAccount,
  now = Date.now(),
): number | null {
  return extractRemainingHeadroom(provider, accountId, requestedModelId, account, now);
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
  const headroom = extractRemainingHeadroom(provider, accountId, requestedModelId, account, now);
  return headroom !== null && headroom <= 0;
}

function isEffectiveExhausted(
  provider: string,
  accountId: string,
  requestedModelId: string | null | undefined,
  account: ProviderAccount | undefined,
  now: number,
  headroom: number | null,
): boolean {
  if (isAccountQuotaExhausted(provider, accountId, requestedModelId, account, now)) return true;
  if (provider !== "kiro") return false;
  const kiroExhausted = account ? kiroAccountEvidence(account, now).exhausted : undefined;
  return kiroExhausted === undefined && headroom !== null && headroom <= 0;
}

export function accountResetTimestamp(
  provider: string,
  accountId: string,
  requestedModelId?: string | null,
  now = Date.now(),
): number | null {
  const quota = getCachedProviderAccountQuota(provider, accountId);
  if (!quota) return null;

  const family = classifyModelFamilyForQuota(provider, requestedModelId);
  const matchingWindows = (quota.customWindows ?? []).filter(
    win => win.modelId === undefined && (!family || windowBelongsToFamily(win.label, family)),
  );

  const weeklyWindow = matchingWindows.find(win => WEEKLY_LABEL_RE.test(win.label));
  let rawReset = weeklyWindow?.resetAt ?? quota.weeklyResetAt;

  if (rawReset === undefined) {
    if (provider !== "google-antigravity" && provider !== "anthropic") {
      const fiveHourWindow = matchingWindows.find(win => FIVE_HOUR_LABEL_RE.test(win.label)) ?? matchingWindows[0];
      rawReset = fiveHourWindow?.resetAt ?? quota.fiveHourResetAt;
    } else {
      rawReset = matchingWindows[0]?.resetAt ?? quota.fiveHourResetAt;
    }
  }

  if (typeof rawReset !== "number" || !Number.isFinite(rawReset)) return null;
  const timestampMs = rawReset < 1e11 ? rawReset * 1000 : rawReset;
  return timestampMs > now ? timestampMs : null;
}

function hasHotPrimaryWindow(
  provider: string,
  accountId: string,
  requestedModelId?: string | null,
  now = Date.now(),
): boolean {
  if (provider === "kiro") return false;
  const quota = getCachedProviderAccountQuota(provider, accountId);
  if (!quota) return false;
  if (hasPassiveAccountQuota(provider) && now - quota.updatedAt > PASSIVE_QUOTA_FRESHNESS_MS) {
    return false;
  }

  const family = classifyModelFamilyForQuota(provider, requestedModelId);
  const shortCandidates: number[] = [];
  if (typeof quota.fiveHourPercent === "number" && Number.isFinite(quota.fiveHourPercent)) {
    shortCandidates.push(quota.fiveHourPercent);
  }

  for (const win of quota.customWindows ?? []) {
    if (win.modelId !== undefined || LONG_WINDOW_LABEL_RE.test(win.label)) continue;
    if (family && !windowBelongsToFamily(win.label, family)) continue;
    if (!family && !SHORT_PRIMARY_LABEL_RE.test(win.label)) continue;
    if (typeof win.percent === "number" && Number.isFinite(win.percent)) {
      shortCandidates.push(win.percent);
    }
  }

  return shortCandidates.some(pct => pct >= PRIMARY_WINDOW_HOT_PERCENT);
}

/**
 * Ranks healthy candidate accounts by remaining headroom (descending), preserving ring order for
 * ties and placing unmeasured candidates between healthy and exhausted tiers.
 */
export function rankAccountsByHeadroom(
  provider: string,
  ring: readonly string[],
  requestedModelId?: string | null,
  accounts?: ReadonlyMap<string, ProviderAccount>,
  now = Date.now(),
): string[] {
  if (ring.length < 2) return [...ring];

  if (
    hasPassiveAccountQuota(provider)
    && !ring.every(id => extractRemainingHeadroom(provider, id, requestedModelId, accounts?.get(id), now) !== null)
  ) {
    return [...ring];
  }

  let anyEvidence = false;
  const entries = ring.map((id, orderIndex) => {
    const account = accounts?.get(id);
    const kiroVerdict = provider === "kiro" && account ? kiroAccountEvidence(account, now).exhausted : undefined;
    const headroom = extractRemainingHeadroom(provider, id, requestedModelId, account, now);
    if (kiroVerdict !== undefined || headroom !== null) {
      anyEvidence = true;
    }

    if (isEffectiveExhausted(provider, id, requestedModelId, account, now, headroom)) {
      return { id, tier: TIER_EXHAUSTED, headroom: 0, orderIndex };
    }
    if (headroom === null) {
      return { id, tier: TIER_UNMEASURED, headroom: 0, orderIndex };
    }
    return { id, tier: TIER_HEALTHY, headroom, orderIndex };
  });

  if (!anyEvidence) return [...ring];

  entries.sort((a, b) => {
    if (a.tier !== b.tier) return a.tier - b.tier;
    const aScore = Number.isFinite(a.headroom) ? a.headroom : Number.NEGATIVE_INFINITY;
    const bScore = Number.isFinite(b.headroom) ? b.headroom : Number.NEGATIVE_INFINITY;
    if (aScore !== bScore) return bScore - aScore;
    return a.orderIndex - b.orderIndex;
  });

  return entries.map(entry => entry.id);
}

/**
 * Prioritizes soonest-resetting healthy accounts so expiring allowance is utilized first, while
 * demoting accounts whose short primary window has already crossed `PRIMARY_WINDOW_HOT_PERCENT`.
 */
export function rankAccountsByResetFirst(
  provider: string,
  ring: readonly string[],
  requestedModelId?: string | null,
  now = Date.now(),
  accounts?: ReadonlyMap<string, ProviderAccount>,
): string[] {
  if (ring.length < 2) return [...ring];

  const headroomOrder = rankAccountsByHeadroom(provider, ring, requestedModelId, accounts, now);
  const evaluation = new Map<string, { headroom: number | null; exhausted: boolean }>();
  for (const id of headroomOrder) {
    const account = accounts?.get(id);
    const headroom = extractRemainingHeadroom(provider, id, requestedModelId, account, now);
    evaluation.set(id, {
      headroom,
      exhausted: isEffectiveExhausted(provider, id, requestedModelId, account, now, headroom),
    });
  }

  const healthyIds: string[] = [];
  const exhaustedIds: string[] = [];
  for (const id of headroomOrder) {
    if (evaluation.get(id)?.exhausted) exhaustedIds.push(id);
    else healthyIds.push(id);
  }

  if (healthyIds.length < 2) return headroomOrder;
  if (hasPassiveAccountQuota(provider) && !ring.every(id => evaluation.get(id)?.headroom !== null)) {
    return headroomOrder;
  }

  const prioritized = healthyIds.map((id, orderIndex) => {
    const headroom = evaluation.get(id)?.headroom ?? null;
    const measured = typeof headroom === "number" && Number.isFinite(headroom);
    const resetMs = measured ? accountResetTimestamp(provider, id, requestedModelId, now) : null;
    return {
      id,
      measured,
      hotPrimary: measured && hasHotPrimaryWindow(provider, id, requestedModelId, now),
      resetAt: typeof resetMs === "number" && Number.isFinite(resetMs) ? resetMs : Number.POSITIVE_INFINITY,
      headroom: measured ? headroom : 0,
      orderIndex,
    };
  });

  prioritized.sort((a, b) => {
    if (a.measured !== b.measured) return a.measured ? -1 : 1;
    if (a.hotPrimary !== b.hotPrimary) return a.hotPrimary ? 1 : -1;
    if (a.resetAt !== b.resetAt) return a.resetAt - b.resetAt;
    if (a.headroom !== b.headroom) return b.headroom - a.headroom;
    return a.orderIndex - b.orderIndex;
  });

  return [...prioritized.map(entry => entry.id), ...exhaustedIds];
}

export function hasHeadroomEvidence(
  provider: string,
  ids: readonly string[],
  requestedModelId?: string | null,
  accounts?: ReadonlyMap<string, ProviderAccount>,
  now = Date.now(),
): boolean {
  if (hasPassiveAccountQuota(provider)) {
    return ids.length > 0 && ids.every(
      id => extractRemainingHeadroom(provider, id, requestedModelId, accounts?.get(id), now) !== null,
    );
  }
  return ids.some(id => {
    if (extractRemainingHeadroom(provider, id, requestedModelId, accounts?.get(id), now) !== null) {
      return true;
    }
    if (provider !== "kiro") return false;
    const account = accounts?.get(id);
    return account !== undefined && kiroAccountEvidence(account, now).exhausted !== undefined;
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
  const delta = evidence.resetAt === undefined ? MIN_EXHAUSTED_COOLDOWN_MS : evidence.resetAt - now;
  return Math.min(Math.max(delta, MIN_EXHAUSTED_COOLDOWN_MS), MAX_EXHAUSTED_COOLDOWN_MS);
}
