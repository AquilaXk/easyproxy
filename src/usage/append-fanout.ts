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
  /** Exact pre-append byte offset in `usage.jsonl` when observed immediately after write. */
  readonly byteOffset?: number;
}

export type UsageAppendFanoutListener = (event: UsageAppendFanoutEvent) => void;

const listeners = new Map<string, UsageAppendFanoutListener>();
let totalFannedOutEntries = 0;
let totalListenerDeliveries = 0;
let totalListenerErrors = 0;
let totalFastPathConsumptions = 0;

export function hasUsageAppendFanoutListeners(): boolean {
  return listeners.size > 0;
}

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
  byteOffset?: number,
): void {
  if (listeners.size === 0) return;
  totalFannedOutEntries += 1;
  const event: UsageAppendFanoutEvent = Object.freeze({
    path,
    entry,
    lineBytes,
    appendedAt,
    ...(byteOffset !== undefined ? { byteOffset } : {}),
  });
  for (const listener of [...listeners.values()]) {
    try {
      listener(event);
      totalListenerDeliveries += 1;
    } catch {
      totalListenerErrors += 1;
    }
  }
}

export interface ContiguousFanoutItem {
  readonly offset: number;
  readonly lineBytes: number;
  readonly entry: PersistedUsageEntry;
}

export interface ContiguousUsageFanoutBuffer {
  /** Ensure this buffer is subscribed to the active fanout registry (idempotent). */
  ensureSubscribed(): void;
  /**
   * Consume a contiguous in-process slice covering `[fromOffset, toOffset)` for `path`,
   * or return `null` when an external writer, rotation, or buffer cap broke contiguity.
   */
  takeContiguous(path: string, fromOffset: number, toOffset: number): ContiguousFanoutItem[] | null;
  clear(): void;
  dispose(): void;
}

/**
 * Bounded per-consumer in-process buffer subscribed to `usage.jsonl` append fanout.
 * Guarantees fail-closed fallback to disk tail scanning whenever offsets are not strictly contiguous.
 */
export function createContiguousUsageFanoutBuffer(
  id: string,
  maxEntries = 512,
): ContiguousUsageFanoutBuffer {
  let trackedPath: string | null = null;
  let items: ContiguousFanoutItem[] = [];
  let unsubscribe: (() => void) | null = null;

  const listener: UsageAppendFanoutListener = event => {
    if (event.byteOffset === undefined || !Number.isSafeInteger(event.byteOffset) || event.byteOffset < 0) {
      items = [];
      trackedPath = null;
      return;
    }
    if (trackedPath !== event.path) {
      trackedPath = event.path;
      items = [];
    }
    const prev = items[items.length - 1];
    if (prev && prev.offset + prev.lineBytes !== event.byteOffset) {
      // External writer or truncation intervened; reset buffer starting at this write.
      items = [];
    }
    items.push({ offset: event.byteOffset, lineBytes: event.lineBytes, entry: event.entry });
    if (items.length > maxEntries) {
      items.shift();
    }
  };

  const ensureSubscribed = () => {
    if (listeners.get(id) === listener) return;
    unsubscribe = registerUsageAppendFanoutListener(id, listener);
  };

  return {
    ensureSubscribed,
    takeContiguous(path: string, fromOffset: number, toOffset: number): ContiguousFanoutItem[] | null {
      if (trackedPath !== path || items.length === 0 || toOffset <= fromOffset) return null;
      // Drop items that end at or before fromOffset.
      let startIdx = 0;
      while (startIdx < items.length && items[startIdx]!.offset + items[startIdx]!.lineBytes <= fromOffset) {
        startIdx += 1;
      }
      if (startIdx > 0) items = items.slice(startIdx);
      if (items.length === 0 || items[0]!.offset !== fromOffset) return null;

      let cursor = fromOffset;
      const out: ContiguousFanoutItem[] = [];
      let endIdx = 0;
      for (; endIdx < items.length; endIdx += 1) {
        const item = items[endIdx]!;
        if (item.offset !== cursor) return null;
        out.push(item);
        cursor += item.lineBytes;
        if (cursor === toOffset) {
          items = items.slice(endIdx + 1);
          totalFastPathConsumptions += out.length;
          return out;
        }
        if (cursor > toOffset) return null;
      }
      return null;
    },
    clear() {
      items = [];
      trackedPath = null;
    },
    dispose() {
      unsubscribe?.();
      unsubscribe = null;
      items = [];
      trackedPath = null;
    },
  };
}

export function getUsageAppendFanoutStats(): {
  readonly listenerCount: number;
  readonly totalFannedOutEntries: number;
  readonly totalListenerDeliveries: number;
  readonly totalListenerErrors: number;
  readonly totalFastPathConsumptions: number;
} {
  return {
    listenerCount: listeners.size,
    totalFannedOutEntries,
    totalListenerDeliveries,
    totalListenerErrors,
    totalFastPathConsumptions,
  };
}

export function resetUsageAppendFanoutForTests(): void {
  listeners.clear();
  totalFannedOutEntries = 0;
  totalListenerDeliveries = 0;
  totalListenerErrors = 0;
  totalFastPathConsumptions = 0;
}
