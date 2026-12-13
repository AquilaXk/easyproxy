import { afterEach, describe, expect, test } from "bun:test";
import type { EpxConfig } from "../../src/types";
import {
  clearCircuitBreakersForTests,
  evaluateCircuitAdmission,
  getCircuitBreakerSnapshot,
  recordCircuitOutcome,
  resolveCircuitBreakerPolicy,
} from "../../src/routing/circuit-breaker";
import { clearPoolRecoveryState } from "../../src/routing/probe-lease";
import {
  advanceComboAfterFailure,
  clearComboSelectionState,
  clearComboTargetCooldowns,
  evaluateComboHedgeEligibility,
  executeHedgedComboAttempt,
  getCombo,
  noteComboSuccess,
  pickComboTarget,
  resolveComboHedgeConfig,
} from "../../src/combos";

afterEach(() => {
  clearCircuitBreakersForTests();
  clearPoolRecoveryState();
  clearComboSelectionState();
  clearComboTargetCooldowns();
});

describe("P2-3 Unified 3-state circuit breaker FSM + combo integration", () => {
  test("transitions CLOSED -> OPEN on sliding 5xx rate -> HALF_OPEN single probe -> CLOSED or OPEN", () => {
    const policy = resolveCircuitBreakerPolicy({
      enabled: true,
      windowMs: 60_000,
      minSamples: 4,
      errorRateThreshold: 0.5,
      openCooldownMs: 10_000,
    });
    const key = "combo1::p1/m1";
    const t0 = 1_000_000;

    expect(evaluateCircuitAdmission(key, policy, { now: t0 })).toEqual({ admitted: true, state: "CLOSED" });
    // 2 successes + 2 5xx errors = 50% >= 0.5 over 4 samples -> trips OPEN
    expect(recordCircuitOutcome(key, "success", policy, { now: t0 + 100 })).toBe("CLOSED");
    expect(recordCircuitOutcome(key, "server_error", policy, { now: t0 + 200 })).toBe("CLOSED");
    expect(recordCircuitOutcome(key, "success", policy, { now: t0 + 300 })).toBe("CLOSED");
    expect(recordCircuitOutcome(key, "server_error", policy, { now: t0 + 400 })).toBe("OPEN");

    // While OPEN before cooldown expiry, admission is blocked.
    const blocked = evaluateCircuitAdmission(key, policy, { now: t0 + 5_000 });
    expect(blocked.admitted).toBe(false);
    expect(blocked.state).toBe("OPEN");

    // After openCooldownMs, transitions to HALF_OPEN with single probe lease.
    const halfOpen1 = evaluateCircuitAdmission(key, policy, { now: t0 + 10_500 });
    expect(halfOpen1.admitted).toBe(true);
    expect(halfOpen1.state).toBe("HALF_OPEN");
    if (!halfOpen1.admitted || halfOpen1.state !== "HALF_OPEN") throw new Error("expected HALF_OPEN lease");

    // Concurrent second request while probe is in flight is blocked!
    const halfOpen2 = evaluateCircuitAdmission(key, policy, { now: t0 + 10_600 });
    expect(halfOpen2.admitted).toBe(false);
    expect(halfOpen2.state).toBe("HALF_OPEN");

    // Probe failure re-opens circuit immediately.
    expect(recordCircuitOutcome(key, "server_error", policy, { probeLease: halfOpen1.probeLease, now: t0 + 10_700 })).toBe("OPEN");
    expect(evaluateCircuitAdmission(key, policy, { now: t0 + 12_000 }).admitted).toBe(false);

    // After second cooldown, probe succeeds -> transitions back to CLOSED.
    const halfOpen3 = evaluateCircuitAdmission(key, policy, { now: t0 + 21_000 });
    expect(halfOpen3.admitted).toBe(true);
    if (!halfOpen3.admitted || halfOpen3.state !== "HALF_OPEN") throw new Error("expected HALF_OPEN lease");
    expect(recordCircuitOutcome(key, "success", policy, { probeLease: halfOpen3.probeLease, now: t0 + 21_100 })).toBe("CLOSED");
    expect(getCircuitBreakerSnapshot(key, policy, t0 + 21_100).state).toBe("CLOSED");
  });

  test("pickComboTarget skips OPEN target and recovers via HALF_OPEN single probe on noteComboSuccess", () => {
    const config: EpxConfig = {
      port: 0,
      defaultProvider: "p1",
      providers: {
        p1: { adapter: "openai-chat", baseUrl: "https://p1.example/v1", authMode: "key", apiKey: "k1", models: ["m1"] },
        p2: { adapter: "openai-chat", baseUrl: "https://p2.example/v1", authMode: "key", apiKey: "k2", models: ["m2"] },
      },
      combos: {
        resilient: {
          strategy: "failover",
          circuitBreaker: { enabled: true, minSamples: 2, errorRateThreshold: 0.5, openCooldownMs: 5_000 },
          targets: [
            { provider: "p1", model: "m1" },
            { provider: "p2", model: "m2" },
          ],
        },
      },
    };
    const combo = getCombo(config, "resilient")!;
    const t0 = 2_000_000;

    // Two 5xx failures on p1/m1 trip its circuit OPEN (with cooldownScope: "none" to isolate circuit breaker).
    const pick1 = pickComboTarget(config, "resilient", { now: t0 })!;
    expect(pick1.target.provider).toBe("p1");
    advanceComboAfterFailure(config, pick1, { status: 503, cooldownScope: "none", now: t0 + 10 });

    const pick2 = pickComboTarget(config, "resilient", { now: t0 + 20 })!;
    expect(pick2.target.provider).toBe("p1");
    advanceComboAfterFailure(config, pick2, { status: 502, cooldownScope: "none", now: t0 + 30 });

    // Now p1/m1 circuit is OPEN, so pickComboTarget skips straight to p2/m2.
    const pick3 = pickComboTarget(config, "resilient", { now: t0 + 1_000 })!;
    expect(pick3.target.provider).toBe("p2");

    // After openCooldownMs, p1/m1 enters HALF_OPEN and gets a single circuitProbeLease.
    const probePick = pickComboTarget(config, "resilient", { now: t0 + 6_000 })!;
    expect(probePick.target.provider).toBe("p1");
    expect(probePick.circuitProbeLease).toBeDefined();

    // Concurrent caller while probe is live gets routed to p2/m2 instead of duplicating the probe.
    const concurrentPick = pickComboTarget(config, "resilient", { now: t0 + 6_050 })!;
    expect(concurrentPick.target.provider).toBe("p2");

    // Probe succeeds -> circuit closes and p1/m1 is normal again.
    noteComboSuccess("resilient", combo, probePick.target, probePick.writerGeneration, {
      now: t0 + 6_100,
      circuitProbeLease: probePick.circuitProbeLease,
    });
    const afterClose = pickComboTarget(config, "resilient", { now: t0 + 6_200 })!;
    expect(afterClose.target.provider).toBe("p1");
    expect(afterClose.circuitProbeLease).toBeUndefined();
  });
});

describe("P2-3 Opt-in Speculative Hedging", () => {
  test("eligibility enforces opt-in, excludes tool/non-idempotent turns, and requires opt-in for paid targets", () => {
    expect(resolveComboHedgeConfig({})).toBeNull();
    const hedge = resolveComboHedgeConfig({ hedgeAfterMs: 250 });
    expect(hedge).toEqual({ enabled: true, hedgeAfterMs: 250, allowPaidTargets: false });

    expect(evaluateComboHedgeEligibility({
      hedge,
      secondaryTarget: { metered: false },
      hasToolsOrToolResults: true,
    })).toEqual({ eligible: false, reason: "tools_or_non_idempotent" });

    expect(evaluateComboHedgeEligibility({
      hedge,
      secondaryTarget: { metered: false },
      hasToolsOrToolResults: false,
      nonIdempotent: true,
    })).toEqual({ eligible: false, reason: "tools_or_non_idempotent" });

    expect(evaluateComboHedgeEligibility({
      hedge,
      secondaryTarget: { metered: true },
      hasToolsOrToolResults: false,
    })).toEqual({ eligible: false, reason: "paid_target_requires_opt_in" });

    const paidAllowed = resolveComboHedgeConfig({ hedge: { enabled: true, hedgeAfterMs: 150, allowPaidTargets: true } });
    expect(evaluateComboHedgeEligibility({
      hedge: paidAllowed,
      secondaryTarget: { metered: true },
      hasToolsOrToolResults: false,
    })).toEqual({ eligible: true, hedgeAfterMs: 150 });
  });

  test("fast primary avoids secondary leg; slow primary launches secondary and winning leg aborts loser immediately", async () => {
    let secondaryCalls = 0;
    const fast = await executeHedgedComboAttempt({
      hedgeAfterMs: 200,
      primary: async () => "primary-fast",
      secondary: async () => {
        secondaryCalls += 1;
        return "secondary-unused";
      },
    });
    expect(fast).toEqual({ winner: "primary", hedged: false, value: "primary-fast" });
    expect(secondaryCalls).toBe(0);

    let primaryAborted = false;
    const raced = await executeHedgedComboAttempt({
      hedgeAfterMs: 30,
      primary: (sig) => new Promise<string>((resolve, reject) => {
        sig.addEventListener("abort", () => {
          primaryAborted = true;
          reject(new Error("aborted"));
        }, { once: true });
        setTimeout(() => resolve("primary-slow"), 500);
      }),
      secondary: async () => {
        await Bun.sleep(10);
        return "secondary-win";
      },
    });
    expect(raced).toEqual({ winner: "secondary", hedged: true, value: "secondary-win" });
    expect(primaryAborted).toBe(true);
  });

  test("caller abort signal aborts both legs cleanly", async () => {
    const caller = new AbortController();
    let pAborted = false;
    let sAborted = false;
    const promise = executeHedgedComboAttempt({
      hedgeAfterMs: 20,
      signal: caller.signal,
      primary: (sig) => new Promise<string>((_, reject) => {
        sig.addEventListener("abort", () => { pAborted = true; reject(new Error("p-aborted")); }, { once: true });
      }),
      secondary: (sig) => new Promise<string>((_, reject) => {
        sig.addEventListener("abort", () => { sAborted = true; reject(new Error("s-aborted")); }, { once: true });
      }),
    });
    await Bun.sleep(50);
    caller.abort(new Error("caller-cancelled"));
    await expect(promise).rejects.toThrow();
    expect(pAborted).toBe(true);
    expect(sAborted).toBe(true);
  });
});
