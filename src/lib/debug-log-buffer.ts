/** In-memory ring buffer of debug log lines for `epx debug logs` / GUI tailing. */

import { createAdmissionGate, ResourceAdmissionError, retainedUtf8Bytes, truncateRetainedUtf8, type AdmissionLease, type AdmissionMetrics } from "./admission";
import { enforceAppOwnedMemoryBudget } from "./app-owned-memory";
import { ObjectRingBuffer } from "./ring-buffer";

export interface DebugLogEntry {
  /** Monotonic cursor for pagination; survives same-millisecond bursts. */
  seq: number;
  at: number;
  line: string;
}

const MAX_LINES = 2_000;
const MAX_DEBUG_SUBSCRIBERS = 64;
/**
 * Per-line retention cap. Exported because a producer of a long structured line has to budget
 * BELOW it: this buffer truncates at a byte boundary, so a JSON line cut here stops being
 * parseable while its retained prefix still reads as complete.
 */
export const MAX_DEBUG_LINE_BYTES = 16 * 1024;
const buffer = new ObjectRingBuffer<DebugLogEntry>(MAX_LINES);
interface DebugSubscriberRegistration { lease: AdmissionLease }
const listeners = new Map<(entry: DebugLogEntry) => void, DebugSubscriberRegistration>();
const subscriberGate = createAdmissionGate("debug_subscribers", MAX_DEBUG_SUBSCRIBERS);
let nextSeq = 1;
let bufferBytes = 0;

function removeOldestEntry(): number {
  const entry = buffer.shift();
  if (!entry) return 0;
  const bytes = retainedUtf8Bytes(entry.line);
  bufferBytes -= bytes;
  return bytes;
}

export function appendDebugLogLine(line: string): void {
  const retainedLine = truncateRetainedUtf8(line, MAX_DEBUG_LINE_BYTES);
  const entry: DebugLogEntry = { seq: nextSeq++, at: Date.now(), line: retainedLine };
  while (buffer.length >= MAX_LINES) removeOldestEntry();
  buffer.push(entry);
  bufferBytes += retainedUtf8Bytes(retainedLine);
  enforceAppOwnedMemoryBudget();
  for (const listener of listeners.keys()) {
    try { listener(entry); } catch { /* listeners must not break logging */ }
  }
}

export function getDebugLogEntries(options?: { after?: number; limit?: number }): DebugLogEntry[] {
  const after = options?.after ?? 0;
  const rawLimit = options?.limit ?? 500;
  const limit = Number.isFinite(rawLimit) ? Math.trunc(rawLimit) : 0;
  const count = buffer.length;
  let start = 0;
  if (after > 0) {
    let lo = 0;
    let hi = count;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (buffer.at(mid)!.seq <= after) lo = mid + 1;
      else hi = mid;
    }
    start = lo;
  }
  const available = count - start;
  if (available <= 0) return [];
  const takeFrom = limit > 0 && available > limit ? count - limit : start;
  const out = new Array<DebugLogEntry>(count - takeFrom);
  for (let i = takeFrom; i < count; i += 1) {
    out[i - takeFrom] = buffer.at(i)!;
  }
  return out;
}

export function subscribeDebugLogEntries(listener: (entry: DebugLogEntry) => void): () => void {
  let registration = listeners.get(listener);
  if (!registration) {
    const lease = subscriberGate.tryAcquire();
    if (!lease) throw new ResourceAdmissionError("debug_subscribers", MAX_DEBUG_SUBSCRIBERS);
    registration = { lease };
    listeners.set(listener, registration);
  }
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    if (listeners.get(listener) !== registration) return;
    listeners.delete(listener);
    registration.lease.release();
  };
}

export function debugBufferMetrics(): { entries: number; bytes: number; subscribers: AdmissionMetrics; oldestAt: number | null } {
  return { entries: buffer.length, bytes: bufferBytes, subscribers: subscriberGate.metrics(), oldestAt: buffer.peek()?.at ?? null };
}

export function evictOldestDebugEntryForBudget(): number {
  return removeOldestEntry();
}

/** Test isolation. */
export function resetDebugLogBufferForTests(): void {
  buffer.clear();
  bufferBytes = 0;
  for (const registration of listeners.values()) registration.lease.release();
  listeners.clear();
  nextSeq = 1;
}
