import type { EpxComboHedgeConfig } from "../types/combo";
import type { NormalizedComboConfig, NormalizedComboTarget } from "./types";

// WHY: Bound speculative hedge delay so a misconfigured combo cannot launch instantaneous duplicate storms or leak timers.
export const COMBO_HEDGE_MIN_MS = 100;
export const COMBO_HEDGE_MAX_MS = 60_000;
export const COMBO_HEDGE_MAX_LEGS = 2;

export interface ResolvedComboHedgeConfig {
  readonly enabled: boolean;
  readonly hedgeAfterMs: number;
  readonly allowPaidTargets: boolean;
}

export function resolveComboHedgeConfig(
  combo: Pick<NormalizedComboConfig, "hedge" | "hedgeAfterMs"> | { hedge?: EpxComboHedgeConfig; hedgeAfterMs?: number },
): ResolvedComboHedgeConfig | null {
  const explicit = combo.hedge;
  if (explicit?.enabled === false) return null;
  const rawMs = explicit?.hedgeAfterMs ?? combo.hedgeAfterMs;
  const enabled = explicit?.enabled === true || (typeof rawMs === "number" && Number.isFinite(rawMs) && rawMs > 0);
  if (!enabled) return null;
  const clampedMs = typeof rawMs === "number" && Number.isFinite(rawMs)
    ? Math.max(COMBO_HEDGE_MIN_MS, Math.min(COMBO_HEDGE_MAX_MS, Math.trunc(rawMs)))
    : 2_000;
  return {
    enabled: true,
    hedgeAfterMs: clampedMs,
    allowPaidTargets: explicit?.allowPaidTargets === true,
  };
}

export interface HedgeEligibilityInput {
  readonly hedge: ResolvedComboHedgeConfig | null;
  readonly secondaryTarget: Pick<NormalizedComboTarget, "metered"> | null | undefined;
  /** True when the turn carries tool calls, tool results, or side-effecting non-idempotent operations. */
  readonly hasToolsOrToolResults: boolean;
  /** True when the caller or endpoint is non-idempotent. */
  readonly nonIdempotent?: boolean;
  /** True when the secondary target incurs paid API billing (even if `metered` flag wasn't explicitly set). */
  readonly secondaryIsPaid?: boolean;
}

export type HedgeEligibilityDecision =
  | { readonly eligible: true; readonly hedgeAfterMs: number }
  | {
    readonly eligible: false;
    readonly reason: "disabled" | "no_secondary_target" | "tools_or_non_idempotent" | "paid_target_requires_opt_in";
  };

/**
 * Determine whether a combo turn may launch a speculative second leg.
 * Strictly excludes tool turns, non-idempotent turns, and paid/metered secondary targets without explicit opt-in.
 */
export function evaluateComboHedgeEligibility(input: HedgeEligibilityInput): HedgeEligibilityDecision {
  if (!input.hedge || !input.hedge.enabled) {
    return { eligible: false, reason: "disabled" };
  }
  if (!input.secondaryTarget) {
    return { eligible: false, reason: "no_secondary_target" };
  }
  if (input.hasToolsOrToolResults || input.nonIdempotent === true) {
    return { eligible: false, reason: "tools_or_non_idempotent" };
  }
  if ((input.secondaryTarget.metered || input.secondaryIsPaid === true) && !input.hedge.allowPaidTargets) {
    return { eligible: false, reason: "paid_target_requires_opt_in" };
  }
  return { eligible: true, hedgeAfterMs: input.hedge.hedgeAfterMs };
}

export interface HedgedLegOutcome<T> {
  readonly winner: "primary" | "secondary";
  readonly hedged: boolean;
  readonly value: T;
}

/**
 * Race at most 2 combo legs (`primary`, plus `secondary` launched after `hedgeAfterMs`).
 * The losing leg's `AbortController` is aborted immediately on win, and any unconsumed losing
 * result receives `onDiscard` cleanup so response streams never leak.
 */
export async function executeHedgedComboAttempt<T>(params: {
  hedgeAfterMs: number;
  signal?: AbortSignal;
  primary: (legSignal: AbortSignal) => Promise<T>;
  secondary: (legSignal: AbortSignal) => Promise<T>;
  isWinningResult?: (value: T) => boolean;
  onDiscard?: (value: T) => void;
}): Promise<HedgedLegOutcome<T>> {
  const { hedgeAfterMs, signal, primary, secondary, onDiscard } = params;
  const isWinning = params.isWinningResult ?? (() => true);

  const primaryCtrl = new AbortController();
  const secondaryCtrl = new AbortController();
  let secondaryLaunched = false;
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const onParentAbort = () => {
    primaryCtrl.abort(signal?.reason);
    secondaryCtrl.abort(signal?.reason);
  };
  if (signal) {
    if (signal.aborted) {
      onParentAbort();
      throw signal.reason ?? new DOMException("Aborted", "AbortError");
    }
    signal.addEventListener("abort", onParentAbort, { once: true });
  }

  const cleanup = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (signal) signal.removeEventListener("abort", onParentAbort);
  };

  return new Promise<HedgedLegOutcome<T>>((resolve, reject) => {
    let primaryDone = false;
    let secondaryDone = false;
    let firstFailure: unknown;
    let hasFirstFailure = false;
    let nonWinningFallback: { leg: "primary" | "secondary"; value: T } | undefined;

    const finishSuccess = (winner: "primary" | "secondary", value: T) => {
      if (settled) {
        onDiscard?.(value);
        return;
      }
      settled = true;
      cleanup();
      if (winner === "primary") {
        secondaryCtrl.abort(new DOMException("Hedge leg lost", "AbortError"));
      } else {
        primaryCtrl.abort(new DOMException("Primary leg lost to hedge", "AbortError"));
      }
      if (nonWinningFallback) {
        onDiscard?.(nonWinningFallback.value);
        nonWinningFallback = undefined;
      }
      resolve({ winner, hedged: secondaryLaunched, value });
    };

    const maybeFinishAllDone = () => {
      if (settled) return;
      if (!primaryDone) return;
      if (secondaryLaunched && !secondaryDone) return;
      settled = true;
      cleanup();
      if (nonWinningFallback) {
        resolve({ winner: nonWinningFallback.leg, hedged: secondaryLaunched, value: nonWinningFallback.value });
        return;
      }
      reject(hasFirstFailure ? firstFailure : new Error("Hedged combo attempt failed"));
    };

    const handleResult = (leg: "primary" | "secondary", value: T) => {
      if (settled) {
        onDiscard?.(value);
        return;
      }
      if (isWinning(value)) {
        finishSuccess(leg, value);
        return;
      }
      if (!nonWinningFallback) {
        nonWinningFallback = { leg, value };
      } else {
        onDiscard?.(value);
      }
      if (leg === "primary") {
        primaryDone = true;
        // Primary returned a non-winning response (e.g., 5xx); if hedge hasn't started yet, launch immediately.
        if (!secondaryLaunched && !signal?.aborted) {
          launchSecondary();
        }
      } else {
        secondaryDone = true;
      }
      maybeFinishAllDone();
    };

    const handleFailure = (leg: "primary" | "secondary", err: unknown) => {
      if (settled) return;
      if (!hasFirstFailure) {
        hasFirstFailure = true;
        firstFailure = err;
      }
      if (leg === "primary") {
        primaryDone = true;
        if (!secondaryLaunched && !signal?.aborted) {
          launchSecondary();
        }
      } else {
        secondaryDone = true;
      }
      maybeFinishAllDone();
    };

    const launchSecondary = () => {
      if (secondaryLaunched || settled || signal?.aborted) return;
      secondaryLaunched = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      Promise.resolve()
        .then(() => secondary(secondaryCtrl.signal))
        .then(
          val => handleResult("secondary", val),
          err => handleFailure("secondary", err),
        );
    };

    timer = setTimeout(launchSecondary, hedgeAfterMs);

    Promise.resolve()
      .then(() => primary(primaryCtrl.signal))
      .then(
        val => handleResult("primary", val),
        err => handleFailure("primary", err),
      );
  });
}
