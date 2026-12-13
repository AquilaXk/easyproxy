/**
 * In-process single-pass append fanout for `usage.jsonl` derived stores
 * (`usage-filter-index.sqlite` and `routing-history.sqlite`).
 *
 * Keeps both SQLite databases strictly isolated (separate files and busy-timeout budgets:
 * 250ms for dashboard filter-index vs 5s for routing-history) while eliminating redundant
 * `usage.jsonl` re-reads and JSON.parse passes for in-process writes.
 */
import type { PersistedUsageEntry } from "./log";

export interface UsageAppendFanoutEvent {
  readonly path: string;
  readonly entry: PersistedUsageEntry;
  readonly lineBytes: number;
  readonly appendedAt: number;
}

export type UsageAppendFanoutListener = (event: UsageAppendFanoutEvent) => void;

const listeners = new Map<string, UsageAppendFanoutListener>();
let totalFannedOutEntries = 0;
let totalListenerDeliveries = 0;
let totalListenerErrors = 0;

/**
 * Register a derived-store listener for single-pass `usage.jsonl` append delivery.
 * Returns an unsubscribe function.
 */
export function registerUsageAppendFanoutListener(
  id: string,
  listener: UsageAppendFanoutListener,
): () => void {
  listeners.set(id, listener);
  return () => {
    if (listeners.get(id) === listener) {
      listeners.delete(id);
    }
  };
}

/**
 * Fan out one freshly appended `PersistedUsageEntry` in-process (zero extra JSON.parse).
 * Strictly 0-allocation when no listener is registered; listener errors are isolated.
 */
export function notifyUsageAppendFanout(
  path: string,
  entry: PersistedUsageEntry,
  lineBytes: number,
  appendedAt = Date.now(),
): void {
  if (listeners.size === 0) return;
  totalFannedOutEntries += 1;
  const event: UsageAppendFanoutEvent = Object.freeze({ path, entry, lineBytes, appendedAt });
  for (const listener of [...listeners.values()]) {
    try {
      listener(event);
      totalListenerDeliveries += 1;
    } catch {
      totalListenerErrors += 1;
    }
  }
}

export function getUsageAppendFanoutStats(): {
  readonly listenerCount: number;
  readonly totalFannedOutEntries: number;
  readonly totalListenerDeliveries: number;
  readonly totalListenerErrors: number;
} {
  return {
    listenerCount: listeners.size,
    totalFannedOutEntries,
    totalListenerDeliveries,
    totalListenerErrors,
  };
}

export function resetUsageAppendFanoutForTests(): void {
  listeners.clear();
  totalFannedOutEntries = 0;
  totalListenerDeliveries = 0;
  totalListenerErrors = 0;
}
