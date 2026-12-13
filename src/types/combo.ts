import type { EpxComboEwmaLatencyConfig } from "./scenario-ewma";

export type EpxComboStrategy = "failover" | "round-robin" | "random" | "least-used" | "reset-window" | "jev" | "ewma-latency" | "lowest-cost";
export type EpxComboDefaultEffort = "low" | "medium" | "high" | "xhigh" | "max" | "ultra";
export type EpxComboDefaultEffortMode = "fallback" | "force";

/**
 * How a combo derives the reasoning ladder it publishes to the picker.
 *
 * `strict` (default) intersects every advertised ladder, so a target that explicitly
 * advertises no effort control (`reasoningEfforts: []`) empties the combo's picker.
 * `adaptive` excludes those empty ladders from the published intersection, keeping the
 * control usable for a mixed-capability group. Unknown (`undefined`) ladders stay
 * wildcards in both modes. An explicit empty ladder removes unsupported effort controls
 * in either mode; adaptive dispatch also removes them before sending to an unknown target,
 * while each known target still resolves its own effort.
 */
export type EpxComboReasoningEffortMode = "strict" | "adaptive";

/** Policy for how target cooldowns interact with `lastResort` targets (#5691). */
export type EpxComboCooldownWaitPolicy = "before-last-resort";

export interface EpxComboTarget {
  provider: string;
  model: string;
  /** Relative target weight for round-robin batches and random selection. Default 1; valid range 1..10000. */
  weight?: number;
  /**
   * Exact efforts JEV may choose for this target. Omit to allow every effort the
   * target currently advertises; an explicit list must be non-empty.
   */
  reasoningEfforts?: EpxComboDefaultEffort[];
  /**
   * Operator-authored capability description sent only to the JEV decision
   * service for this target. The built-in model profile always applies.
   */
  modelProfile?: string;
  /**
   * Marks an emergency-only target. Inert unless the combo sets
   * `cooldownWaitPolicy`, and never makes a target permanently ineligible —
   * see `EpxComboConfig.cooldownWaitPolicy` (#5691).
   */
  lastResort?: boolean;
  /**
   * Pay-per-use target (for example an API-key row behind subscription targets). Only the
   * configured keys with `allowMeteredComboTargets: true`, or a loopback-only combo
   * with `allowMeteredTargets: true`, may reach it.
   */
  metered?: boolean;
}

export type EpxComboJevSelectionPolicy = "argmax" | "min-risk" | "observe";

/** Optional 5xx sliding-window circuit breaker tuning for combo targets. */
export interface EpxComboCircuitBreakerConfig {
  /** Enable sliding 5xx error-rate circuit breaker for this combo. Default true when omitted on combo targets via global circuit state. */
  enabled?: boolean;
  /** Sliding window size in milliseconds. Default 60000; range 5000..600000. */
  windowMs?: number;
  /** Minimum total samples in the window before opening on error rate. Default 5; range 2..1000. */
  minSamples?: number;
  /** 5xx error ratio threshold in (0, 1] to trip OPEN. Default 0.5. */
  errorRateThreshold?: number;
  /** Duration the circuit stays OPEN before transitioning to HALF_OPEN. Default 30000; range 1000..600000. */
  openCooldownMs?: number;
}

/** Optional opt-in speculative hedging configuration (max 2 legs, idempotent/non-tool turns only). */
export interface EpxComboHedgeConfig {
  /** Enable speculative hedging after `hedgeAfterMs`. Default false (opt-in). */
  enabled?: boolean;
  /** Delay before launching the second speculative leg (ms). Range 100..60000. */
  hedgeAfterMs?: number;
  /** Explicit opt-in to allow hedging onto paid/metered secondary targets. Default false. */
  allowPaidTargets?: boolean;
}

export interface EpxComboConfig {
  targets: EpxComboTarget[];
  /** Operator consent for metered targets on a loopback-only proxy. Default false; public listeners still require key consent. */
  allowMeteredTargets?: boolean;
  /** Ordered failover (default), round-robin, weighted random, least-used, quota reset-window, JEV decision, EWMA latency, or lowest-cost load balancing. */
  strategy?: EpxComboStrategy;
  /** Optional tuning for `strategy: "ewma-latency"`. */
  ewmaLatency?: EpxComboEwmaLatencyConfig;
  /** Optional 5xx sliding-window circuit breaker settings for this combo's targets. */
  circuitBreaker?: EpxComboCircuitBreakerConfig;
  /** Optional opt-in speculative hedging (`hedgeAfterMs`, max 2 legs, losing leg aborted immediately). */
  hedge?: EpxComboHedgeConfig;
  /** Shorthand delay in ms before hedging (equivalent to `hedge: { enabled: true, hedgeAfterMs }`). */
  hedgeAfterMs?: number;
  /** Successful requests retained on one RR selection batch. Default 1; range 1..100. */
  stickyLimit?: number;
  /**
   * Optional per-target cooldown used only when the upstream response has no Retry-After or Codex reset signal.
   * Unset uses the upstream fallback (5 s for request-rate 429 codes 1302/1305, otherwise 60 s);
   * an explicit value overrides that fallback. Range 1..600000.
   */
  cooldownMs?: number;
  /** Maximum wait for an eligible target cooldown to expire before failing closed. Default 0; range 0..600000, per selection attempt. */
  waitForCooldownMs?: number;
  /** Opt-in retry pass when all otherwise eligible targets are cooling. Disabled by default. */
  cooldownReprobe?: {
    enabled: boolean;
    /** Minimum interval between recovery passes, in milliseconds. Default 300000; range 1000..86400000. */
    intervalMs?: number;
  };
  /**
   * `before-last-resort` defers targets marked `lastResort` while a normal
   * target is merely cooling and that cooldown can be waited out inside
   * `waitForCooldownMs`. Omitted keeps today's behavior, where a brief cooldown
   * on a preferred target routes straight to the emergency target (#5691).
   *
   * It only ever defers. When no normal target can be reached — all cooling
   * past the budget, excluded, or ruled out by the caller — the last-resort
   * target is dispatched, because a policy that could withhold it would turn a
   * fallback into an outage.
   */
  cooldownWaitPolicy?: EpxComboCooldownWaitPolicy;
  /** Used as a fallback when the client omits reasoning.effort, or as an override in `force` mode. null/omitted leaves the target default unchanged. */
  defaultEffort?: EpxComboDefaultEffort | null;
  /** `force` makes the combo default override a valid client effort. Omitted / `fallback` preserves client precedence. */
  defaultEffortMode?: EpxComboDefaultEffortMode;
  /**
   * Picker-ladder derivation policy. Omitted / `"strict"` keeps the legacy rule where an
   * explicitly empty target ladder suppresses the whole combo's effort control.
   */
  reasoningEffortMode?: EpxComboReasoningEffortMode;
  jevEffortMode?: import("./combo-jev-effort-mode").EpxComboJevEffortMode; // wire-effort owner on a `jev` combo; omitted = "decide"
  /** JEV choice selection policy: "argmax" (default), "min-risk" (2-stage asymmetric expected loss), or "observe" (keep argmax routing and log comparison stats). */
  jevSelectionPolicy?: EpxComboJevSelectionPolicy;
  capabilityPolicy?: import("./combo-capability-policy").EpxComboCapabilityPolicy; // omitted = "intersection"
  onUnservable?: import("./combo-capability-policy").EpxComboOnUnservable; // `union` only; omitted = "degrade"
  /**
   * Disable image input even when every target supports it.
   * Omitted / `"auto"` keeps automatic capability derivation (default: enabled when
   * the target intersection includes image).
   */
  imageInput?: "auto" | "disabled";
  /**
   * Optional public model name replacing the default `combo/<id>` slug. Bare names
   * without "/" are allowed (e.g. "deepseek-v4-flash") so the combo can answer to a
   * mandated model id; exact-match requests route here before any provider resolution.
   */
  alias?: string;
  /**
   * Explicitly allow a bare OpenAI-native alias (for example `gpt-5.6-sol`) to
   * be represented by this routed combo. Never inferred from `alias`.
   */
  nativeAlias?: boolean;
  /** Display-only label for the public catalog row. Required for native aliases. */
  displayName?: string;
  /** Display-only description for the public catalog row; unset keeps the generated text (#7229). */
  description?: string;
  /**
   * `strategy: "jev"` only: provider id of the decision service. Omitted or `"jev"` uses the
   * canonical TypeSafe endpoint; any other id must name a configured `adapter: "jev-decision"`
   * row, such as a self-hosted Ollama `tev1` endpoint. That row's baseUrl is the full decision
   * endpoint and only its own apiKey is sent there.
   */
  decisionProvider?: string | null;
  /** JEV only: an ordinary model route for decisions; null explicitly clears management input. */
  decisionModel?: string | null;
  /**
   * `strategy: "jev"` only: decision deadline in milliseconds before failing open to the first
   * eligible target. Default 4000; range 1000..120000. Raise it for a self-hosted decision model
   * whose first call may include a cold model load.
   */
  decisionTimeoutMs?: number;
  /** JEV-only advisory loaded quota evidence; off/unset leaves request bytes unchanged. */
  decisionQuotaSignals?: boolean | null;
  /** Partial 0..100 tier overrides; defaults limited 70/nearlyExhausted 90. null clears. */
  decisionQuotaTiers?: import("../combos/jev-quota-config").JevQuotaTiers | null;
  /**
   * `strategy: "jev"` only, default off: keep an explicit client session on the target JEV chose
   * for it while the session stays active, so the provider prompt cache stays warm (#7525).
   * `ttlMs` is the idle window after the last successful turn (60000..86400000). null clears.
   */
  sessionPin?: import("../combos/jev-session-pin-config").JevSessionPinConfig | null;
}
