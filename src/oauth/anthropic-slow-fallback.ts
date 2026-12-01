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

const DEFAULT_BLOCK_WINDOW_MS = 10 * 60_000;
const SLOT_BUSY_DEFAULT_MS = 5_000;
const SLOT_BUSY_MIN_MS = 500;
const SLOT_BUSY_MAX_MS = 60_000;

function isHardSlowBlockStatus(status: AnthropicSlowStatus | undefined): boolean {
  return status === "ineligible" || status === "weekly_limit" || status === "budget_exhausted";
}

function isClearingStatus(status: AnthropicSlowStatus | undefined): boolean {
  return status === "active" || status === "not_needed";
}

function computeHardBlockDeadlineMs(signal: AnthropicSlowModeSignal, now: number): number {
  const rawResetSec = signal.status === "weekly_limit"
    ? (signal.weeklyResetAtSec ?? signal.unifiedResetAtSec)
    : (signal.budgetResetAtSec ?? signal.weeklyResetAtSec);
  if (rawResetSec !== undefined && Number.isFinite(rawResetSec)) {
    const resetMs = rawResetSec * 1000;
    if (resetMs > now) return resetMs;
  }
  return now + DEFAULT_BLOCK_WINDOW_MS;
}

function computeSlotBusyWaitMs(rawRetryAfterMs: number | undefined): number {
  const candidate = rawRetryAfterMs !== undefined && Number.isFinite(rawRetryAfterMs)
    ? rawRetryAfterMs
    : SLOT_BUSY_DEFAULT_MS;
  if (candidate <= SLOT_BUSY_MIN_MS) return SLOT_BUSY_MIN_MS;
  if (candidate >= SLOT_BUSY_MAX_MS) return SLOT_BUSY_MAX_MS;
  return candidate;
}

function transitionSlowState(
  prior: AnthropicAccountSlowState | undefined,
  signal: AnthropicSlowModeSignal,
  now: number,
): AnthropicAccountSlowState {
  const next: AnthropicAccountSlowState = prior
    ? { ...prior, updatedAt: now }
    : { updatedAt: now };

  if (signal.offer !== undefined) next.offer = signal.offer;
  if (signal.status !== undefined) next.status = signal.status;
  if (signal.overageStatus !== undefined) {
    next.overageStatus = signal.overageStatus;
    next.overageInUse = signal.overageInUse === true;
  } else if (signal.overageInUse === true) {
    next.overageInUse = true;
  }

  if (signal.graceUtilization !== undefined) {
    next.graceFiveHour = signal.graceUtilization.fiveHour;
    next.graceSevenDay = signal.graceUtilization.sevenDay;
  }

  const clearTimers = isClearingStatus(signal.status);
  if (signal.offer === "control" || isHardSlowBlockStatus(signal.status)) {
    const deadline = computeHardBlockDeadlineMs(signal, now);
    next.blockedUntil = next.blockedUntil !== undefined ? Math.max(next.blockedUntil, deadline) : deadline;
  } else if (clearTimers) {
    delete next.blockedUntil;
  }

  if (signal.status === "slot_busy") {
    const deadline = now + computeSlotBusyWaitMs(signal.retryAfterMs);
    next.slotBusyUntil = next.slotBusyUntil !== undefined ? Math.max(next.slotBusyUntil, deadline) : deadline;
  } else if (clearTimers) {
    delete next.slotBusyUntil;
  }

  return next;
}

export class AnthropicSlowLaneTracker {
  private readonly states = new RoutingMap<string, AnthropicAccountSlowState>();

  recordSlowHeaders = (accountId: string, headers: AnthropicHeaderLookup, now = Date.now()): void => {
    const signal = parseAnthropicSlowModeHeaders(headers);
    if (!signal) return;
    const timestamp = Number.isFinite(now) ? now : Date.now();
    this.states.set(accountId, transitionSlowState(this.states.get(accountId), signal, timestamp));
  };

  isSlowEligible = (accountId: string, now = Date.now()): boolean => {
    const entry = this.states.get(accountId);
    if (!entry) return true;
    if (entry.offer === "control") return false;
    if (entry.blockedUntil !== undefined && entry.blockedUntil > now) return false;
    if (entry.slotBusyUntil !== undefined && entry.slotBusyUntil > now) return false;
    return true;
  };

  getSlowOffer = (accountId: string): AnthropicSlowOffer | undefined => {
    return this.states.get(accountId)?.offer;
  };

  getSlowSnapshot = (accountId: string): AnthropicAccountSlowState | undefined => {
    const entry = this.states.get(accountId);
    return entry ? { ...entry } : undefined;
  };

  clearAccount = (accountId: string): void => {
    this.states.delete(accountId);
  };

  clearAll = (): void => {
    this.states.clear();
  };
}

const trackersByInstance = new Map<AnthropicInstanceId, AnthropicSlowLaneTracker>();

export function anthropicSlowFallbackFor(instance: AnthropicInstanceId): AnthropicSlowLaneTracker {
  let tracker = trackersByInstance.get(instance);
  if (!tracker) {
    tracker = new AnthropicSlowLaneTracker();
    trackersByInstance.set(instance, tracker);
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
  for (const tracker of trackersByInstance.values()) {
    tracker.clearAll();
  }
}

/**
 * Distinguishes holds limited exclusively to the 5-hour quota bucket from weekly caps or
 * non-quota account refusals.
 */
export function isFiveHourOnlyQuotaHold(entry: AccountHealth | undefined, now: number): boolean {
  if (!entry || entry.cooldownUntil <= now) return false;
  if (entry.refusalStatus !== 429) return false;
  let sawFiveHour = false;
  for (const bucket of entry.refusedQuotaWindows) {
    if (bucket === "weekly") return false;
    if (bucket === "five-hour") sawFiveHour = true;
  }
  return sawFiveHour;
}
