import type { EpxComboCircuitBreakerConfig } from "../types/combo";
import {
  invalidateTransientProbe,
  releaseTransientProbe,
  settleTransientProbe,
  sharedPoolBackpressure,
  tryAcquireTransientProbe,
  type PoolBackpressureLimiter,
  type TransientProbeLease,
} from "./probe-lease";

// WHY: Bound tracked circuit-breaker keys so dynamic combo/provider churn cannot grow memory without limit.
export const MAX_CIRCUIT_ENTRIES = 1_024;
const SLIDING_BUCKETS = 10;

export const DEFAULT_CIRCUIT_BREAKER_POLICY: ResolvedCircuitBreakerPolicy = Object.freeze({
  enabled: false,
  windowMs: 60_000,
  minSamples: 5,
  errorRateThreshold: 0.5,
  openCooldownMs: 30_000,
});

export interface ResolvedCircuitBreakerPolicy {
  readonly enabled: boolean;
  readonly windowMs: number;
  readonly minSamples: number;
  readonly errorRateThreshold: number;
  readonly openCooldownMs: number;
}

export type CircuitBreakerStateKind = "CLOSED" | "OPEN" | "HALF_OPEN";

export type CircuitBreakerAdmission =
  | { readonly admitted: true; readonly state: "CLOSED" }
  | { readonly admitted: true; readonly state: "HALF_OPEN"; readonly probeLease: TransientProbeLease }
  | { readonly admitted: false; readonly state: "OPEN" | "HALF_OPEN"; readonly retryAfterMs: number };

export interface CircuitBreakerSnapshot {
  readonly key: string;
  readonly state: CircuitBreakerStateKind;
  readonly totalSamples: number;
  readonly errorSamples: number;
  readonly errorRate: number;
  readonly openUntil?: number;
}

interface SlidingBucket {
  start: number;
  total: number;
  errors: number;
}

type InternalCircuitFsm =
  | { state: "CLOSED" }
  | { state: "OPEN"; openUntil: number }
  | { state: "HALF_OPEN"; openUntil: number };

interface InternalCircuitEntry {
  fsm: InternalCircuitFsm;
  buckets: SlidingBucket[];
  lastTouch: number;
}

const circuits = new Map<string, InternalCircuitEntry>();

function probeKeyFor(key: string): string {
  return `cb::${key}`;
}

export function resolveCircuitBreakerPolicy(raw?: EpxComboCircuitBreakerConfig | null): ResolvedCircuitBreakerPolicy {
  if (!raw || raw.enabled !== true) {
    return DEFAULT_CIRCUIT_BREAKER_POLICY;
  }
  const windowMs = typeof raw.windowMs === "number" && Number.isFinite(raw.windowMs)
    ? Math.max(5_000, Math.min(600_000, Math.trunc(raw.windowMs)))
    : DEFAULT_CIRCUIT_BREAKER_POLICY.windowMs;
  const minSamples = typeof raw.minSamples === "number" && Number.isFinite(raw.minSamples)
    ? Math.max(2, Math.min(1_000, Math.trunc(raw.minSamples)))
    : DEFAULT_CIRCUIT_BREAKER_POLICY.minSamples;
  const errorRateThreshold = typeof raw.errorRateThreshold === "number" && Number.isFinite(raw.errorRateThreshold)
    ? Math.max(0.05, Math.min(1, raw.errorRateThreshold))
    : DEFAULT_CIRCUIT_BREAKER_POLICY.errorRateThreshold;
  const openCooldownMs = typeof raw.openCooldownMs === "number" && Number.isFinite(raw.openCooldownMs)
    ? Math.max(1_000, Math.min(600_000, Math.trunc(raw.openCooldownMs)))
    : DEFAULT_CIRCUIT_BREAKER_POLICY.openCooldownMs;
  return {
    enabled: true,
    windowMs,
    minSamples,
    errorRateThreshold,
    openCooldownMs,
  };
}

function pruneCircuits(now: number): void {
  if (circuits.size < MAX_CIRCUIT_ENTRIES) return;
  let oldestKey: string | undefined;
  let oldestTouch = Number.POSITIVE_INFINITY;
  for (const [k, entry] of circuits) {
    if (entry.fsm.state === "HALF_OPEN") continue;
    if (entry.lastTouch < oldestTouch) {
      oldestTouch = entry.lastTouch;
      oldestKey = k;
    }
  }
  if (oldestKey !== undefined) circuits.delete(oldestKey);
}

function entryFor(key: string, now: number): InternalCircuitEntry {
  let entry = circuits.get(key);
  if (!entry) {
    pruneCircuits(now);
    entry = { fsm: { state: "CLOSED" }, buckets: [], lastTouch: now };
    circuits.set(key, entry);
  }
  entry.lastTouch = now;
  return entry;
}

function bucketFor(entry: InternalCircuitEntry, windowMs: number, now: number): SlidingBucket {
  const bucketMs = Math.max(1, Math.floor(windowMs / SLIDING_BUCKETS));
  const start = Math.floor(now / bucketMs) * bucketMs;
  const last = entry.buckets[entry.buckets.length - 1];
  if (last && last.start === start) return last;
  while (entry.buckets.length > 0 && entry.buckets[0]!.start <= start - windowMs) {
    entry.buckets.shift();
  }
  const bucket: SlidingBucket = { start, total: 0, errors: 0 };
  entry.buckets.push(bucket);
  return bucket;
}

function slidingTotals(entry: InternalCircuitEntry, windowMs: number, now: number): { total: number; errors: number } {
  let total = 0;
  let errors = 0;
  for (const bucket of entry.buckets) {
    if (bucket.start <= now - windowMs) continue;
    total += bucket.total;
    errors += bucket.errors;
  }
  return { total, errors };
}

/**
 * Evaluate 3-state circuit admission (CLOSED -> OPEN -> HALF_OPEN single-probe via probe-lease.ts).
 * When `preview` is true, never acquires a probe lease or mutates state.
 */
export function evaluateCircuitAdmission(
  key: string,
  policy: ResolvedCircuitBreakerPolicy,
  options: { now?: number; preview?: boolean; backpressure?: PoolBackpressureLimiter } = {},
): CircuitBreakerAdmission {
  if (!policy.enabled) return { admitted: true, state: "CLOSED" };
  const now = options.now ?? Date.now();
  const entry = circuits.get(key);
  if (!entry) return { admitted: true, state: "CLOSED" };

  switch (entry.fsm.state) {
    case "CLOSED":
      return { admitted: true, state: "CLOSED" };

    case "OPEN": {
      if (now < entry.fsm.openUntil) {
        return { admitted: false, state: "OPEN", retryAfterMs: Math.max(1, entry.fsm.openUntil - now) };
      }
      if (options.preview) {
        return { admitted: true, state: "CLOSED" };
      }
      const limiter = options.backpressure ?? sharedPoolBackpressure();
      const probeKey = probeKeyFor(key);
      if (!limiter.tryPermitProbeDispatch(now)) {
        return { admitted: false, state: "HALF_OPEN", retryAfterMs: Math.max(1_000, limiter.nextRecoveryAt(now) - now) };
      }
      const lease = tryAcquireTransientProbe(probeKey, now, {
        leaseMs: policy.openCooldownMs,
        minIntervalMs: 0,
      });
      if (!lease) {
        return { admitted: false, state: "HALF_OPEN", retryAfterMs: 1_000 };
      }
      entry.fsm = { state: "HALF_OPEN", openUntil: entry.fsm.openUntil };
      entry.lastTouch = now;
      return { admitted: true, state: "HALF_OPEN", probeLease: lease };
    }

    case "HALF_OPEN": {
      if (options.preview) {
        return { admitted: false, state: "HALF_OPEN", retryAfterMs: 1_000 };
      }
      const limiter = options.backpressure ?? sharedPoolBackpressure();
      const probeKey = probeKeyFor(key);
      // Only a single in-flight probe is permitted while HALF_OPEN; tryAcquire returns null if one is live.
      const lease = tryAcquireTransientProbe(probeKey, now, {
        leaseMs: policy.openCooldownMs,
        minIntervalMs: 0,
      });
      if (!lease) {
        return { admitted: false, state: "HALF_OPEN", retryAfterMs: 1_000 };
      }
      if (!limiter.tryPermitProbeDispatch(now)) {
        releaseTransientProbe(lease);
        return { admitted: false, state: "HALF_OPEN", retryAfterMs: Math.max(1_000, limiter.nextRecoveryAt(now) - now) };
      }
      entry.lastTouch = now;
      return { admitted: true, state: "HALF_OPEN", probeLease: lease };
    }

    default: {
      const exhaustive: never = entry.fsm;
      return exhaustive;
    }
  }
}

/**
 * Record a completed attempt's outcome into the sliding-window 5xx circuit breaker FSM.
 */
export function recordCircuitOutcome(
  key: string,
  outcome: "success" | "server_error",
  policy: ResolvedCircuitBreakerPolicy,
  options: { probeLease?: TransientProbeLease; now?: number } = {},
): CircuitBreakerStateKind {
  if (!policy.enabled) return "CLOSED";
  const now = options.now ?? Date.now();
  const entry = entryFor(key, now);

  if (options.probeLease) {
    const settled = settleTransientProbe(
      options.probeLease,
      outcome === "success" ? "recovered" : "failed",
      now,
    );
    if (settled !== "applied") {
      return entry.fsm.state;
    }
    if (outcome === "success") {
      entry.fsm = { state: "CLOSED" };
      entry.buckets = [];
      return "CLOSED";
    }
    entry.fsm = { state: "OPEN", openUntil: now + policy.openCooldownMs };
    entry.buckets = [];
    invalidateTransientProbe(probeKeyFor(key));
    return "OPEN";
  }

  if (entry.fsm.state !== "CLOSED") {
    return entry.fsm.state;
  }

  const bucket = bucketFor(entry, policy.windowMs, now);
  bucket.total += 1;
  if (outcome === "server_error") {
    bucket.errors += 1;
  }
  const { total, errors } = slidingTotals(entry, policy.windowMs, now);
  if (total >= policy.minSamples && errors / total >= policy.errorRateThreshold) {
    entry.fsm = { state: "OPEN", openUntil: now + policy.openCooldownMs };
    entry.buckets = [];
    invalidateTransientProbe(probeKeyFor(key));
    return "OPEN";
  }
  return "CLOSED";
}

export function releaseCircuitProbeLease(probeLease?: TransientProbeLease): void {
  if (probeLease) releaseTransientProbe(probeLease);
}

export function getCircuitBreakerSnapshot(
  key: string,
  policy: ResolvedCircuitBreakerPolicy = DEFAULT_CIRCUIT_BREAKER_POLICY,
  now = Date.now(),
): CircuitBreakerSnapshot {
  const entry = circuits.get(key);
  if (!entry) {
    return { key, state: "CLOSED", totalSamples: 0, errorSamples: 0, errorRate: 0 };
  }
  const { total, errors } = slidingTotals(entry, policy.windowMs, now);
  return {
    key,
    state: entry.fsm.state,
    totalSamples: total,
    errorSamples: errors,
    errorRate: total > 0 ? errors / total : 0,
    ...(entry.fsm.state !== "CLOSED" ? { openUntil: entry.fsm.openUntil } : {}),
  };
}

export function clearCircuitBreakersForTests(): void {
  circuits.clear();
}
