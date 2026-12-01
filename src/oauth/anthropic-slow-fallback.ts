/**
 * Per-instance OAuth slow-lane, overage, and grace-utilization eligibility state machine.
 */
import {
  parseAnthropicSlowModeHeaders,
  type AnthropicHeaderLookup,
  type AnthropicSlowModeSignal,
  type AnthropicSlowOffer,
  type AnthropicSlowStatus,
} from "../adapters/anthropic/slow-mode";
import type { AnthropicInstanceId } from "../providers/anthropic-instance-id";
import { RoutingMap, type AccountHealth } from "./anthropic-cooldown-state";

export interface AnthropicAccountSlowState {
  offer?: AnthropicSlowOffer;
  status?: AnthropicSlowStatus;
  blockedUntil?: number;
  slotBusyUntil?: number;
  overageStatus?: "allowed" | "allowed_warning" | "rejected";
  overageInUse?: boolean;
  graceFiveHour?: number;
  graceSevenDay?: number;
  updatedAt: number;
}

const DEFAULT_BLOCK_DURATION_MS = 10 * 60_000;
const DEFAULT_SLOT_BUSY_WAIT_MS = 5_000;
const MIN_SLOT_BUSY_WAIT_MS = 500;
const MAX_SLOT_BUSY_WAIT_MS = 60_000;

const HARD_BLOCK_STATUSES = new Set<AnthropicSlowStatus>([
  "ineligible",
  "weekly_limit",
  "budget_exhausted",
]);

function resolveBlockDeadlineMs(signal: AnthropicSlowModeSignal, now: number): number {
  const candidateResetSec = signal.status === "weekly_limit"
    ? (signal.weeklyResetAtSec ?? signal.unifiedResetAtSec)
    : (signal.budgetResetAtSec ?? signal.weeklyResetAtSec);
  if (candidateResetSec !== undefined && candidateResetSec * 1000 > now) {
    return candidateResetSec * 1000;
  }
  return now + DEFAULT_BLOCK_DURATION_MS;
}

function applySignalToState(
  previous: AnthropicAccountSlowState | undefined,
  signal: AnthropicSlowModeSignal,
  now: number,
): AnthropicAccountSlowState {
  const state: AnthropicAccountSlowState = {
    ...(previous ?? {}),
    updatedAt: now,
  };

  if (signal.offer !== undefined) state.offer = signal.offer;
  if (signal.status !== undefined) state.status = signal.status;
  if (signal.overageStatus !== undefined) state.overageStatus = signal.overageStatus;

  if (signal.overageInUse) {
    state.overageInUse = true;
  } else if (signal.overageStatus !== undefined) {
    state.overageInUse = false;
  }

  if (signal.graceUtilization !== undefined) {
    state.graceFiveHour = signal.graceUtilization.fiveHour;
    state.graceSevenDay = signal.graceUtilization.sevenDay;
  }

  const isHealthyStatus = signal.status === "active" || signal.status === "not_needed";
  if (signal.offer === "control" || (signal.status !== undefined && HARD_BLOCK_STATUSES.has(signal.status))) {
    const deadline = resolveBlockDeadlineMs(signal, now);
    state.blockedUntil = Math.max(state.blockedUntil ?? 0, deadline);
  } else if (isHealthyStatus) {
    delete state.blockedUntil;
  }

  if (signal.status === "slot_busy") {
    const retryMs = signal.retryAfterMs ?? DEFAULT_SLOT_BUSY_WAIT_MS;
    const boundedWait = Math.min(MAX_SLOT_BUSY_WAIT_MS, Math.max(MIN_SLOT_BUSY_WAIT_MS, retryMs));
    state.slotBusyUntil = Math.max(state.slotBusyUntil ?? 0, now + boundedWait);
  } else if (isHealthyStatus) {
    delete state.slotBusyUntil;
  }

  return state;
}

function createSlowFallbackTracker() {
  const accountStates = new RoutingMap<string, AnthropicAccountSlowState>();

  function recordSlowHeaders(accountId: string, headers: AnthropicHeaderLookup, now = Date.now()): void {
    const signal = parseAnthropicSlowModeHeaders(headers);
    if (!signal) return;
    accountStates.set(accountId, applySignalToState(accountStates.get(accountId), signal, now));
  }

  function isSlowEligible(accountId: string, now = Date.now()): boolean {
    const state = accountStates.get(accountId);
    if (!state) return true;
    if (state.offer === "control") return false;
    if (state.blockedUntil !== undefined && state.blockedUntil > now) return false;
    if (state.slotBusyUntil !== undefined && state.slotBusyUntil > now) return false;
    return true;
  }

  function getSlowOffer(accountId: string): AnthropicSlowOffer | undefined {
    return accountStates.get(accountId)?.offer;
  }

  function getSlowSnapshot(accountId: string): AnthropicAccountSlowState | undefined {
    return accountStates.get(accountId);
  }

  function clearAccount(accountId: string): void {
    accountStates.delete(accountId);
  }

  function clearAll(): void {
    accountStates.clear();
  }

  return Object.freeze({
    recordSlowHeaders,
    isSlowEligible,
    getSlowOffer,
    getSlowSnapshot,
    clearAccount,
    clearAll,
  });
}

const instanceRegistries = new Map<AnthropicInstanceId, ReturnType<typeof createSlowFallbackTracker>>();

export function anthropicSlowFallbackFor(instance: AnthropicInstanceId) {
  let tracker = instanceRegistries.get(instance);
  if (!tracker) {
    tracker = createSlowFallbackTracker();
    instanceRegistries.set(instance, tracker);
  }
  return tracker;
}

export function recordAnthropicSlowSignalForInstance(
  instance: AnthropicInstanceId,
  accountId: string,
  headers: AnthropicHeaderLookup,
  now = Date.now(),
): void {
  if (!accountId) return;
  anthropicSlowFallbackFor(instance).recordSlowHeaders(accountId, headers, now);
}

export function clearAllAnthropicSlowFallbackState(): void {
  for (const tracker of instanceRegistries.values()) {
    tracker.clearAll();
  }
}

/**
 * Identifies holds that represent strictly a 5-hour quota exhaustion rather than a weekly cap or
 * non-quota account refusal.
 */
export function isFiveHourOnlyQuotaHold(entry: AccountHealth | undefined, now: number): boolean {
  if (!entry || entry.cooldownUntil <= now) return false;
  if (entry.refusalStatus !== 429) return false;
  if (entry.refusedQuotaWindows.includes("weekly")) return false;
  return entry.refusedQuotaWindows.includes("five-hour");
}
