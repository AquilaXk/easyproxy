import type { AnthropicInstanceId } from "../providers/anthropic-instance-id";

export interface EpxTokenGuardianConfig {
  /** Global kill-switch. Default false — the guardian does nothing unless explicitly enabled. */
  enabled?: boolean;
  /** Seconds between refresh sweeps. Default 21600 (6h). Min 60. */
  tickSeconds?: number;
  /** Random 0..jitterSeconds added before each sweep to de-synchronize. Default 300. */
  jitterSeconds?: number;
  /** Max concurrent refreshes per sweep. Default 3. Min 1. */
  concurrency?: number;
  /** Extra lead (seconds) beyond one tick when deciding a token is "expiring soon". Default 900. */
  leadSeconds?: number;
  /** First backoff (seconds) after a permanent refresh failure. Default 300. */
  failureBackoffBaseSeconds?: number;
  /** Backoff ceiling (seconds). Default 3600. */
  failureBackoffMaxSeconds?: number;
  /** Optional Codex pool session warmup sweep. Default false to avoid background synthetic traffic. */
  codexWarmupEnabled?: boolean;
  /** Max age before a Codex pool account is revalidated via `/codex/responses`. Default 691200 (8d). */
  codexWarmupMaxAgeSeconds?: number;
  /** Model used for optional Codex pool warmup. Default gpt-5.6-luna. */
  codexWarmupModel?: string;
}

export interface EpxImagesConfig {
  /** Optional custom API-key provider for /v1/images relays. Built-in OpenAI tiers remain automatic. */
  provider?: string;
  /** Upstream timeout (ms) for one image generation/edit call (bridge xAI + /v1/images relay). Default 60000 for the bridge; relay may use a higher default (300000). */
  timeoutMs?: number;
  /** Master switch for the image bridge. Default false — set true to enable paid xAI Grok Imagine generation. */
  bridgeEnabled?: boolean;
  /** xAI image model id. Default "grok-imagine-image-2.0". */
  bridgeModel?: string;
  /** Max image-generation loop iterations before forced-final. Default 3; clamped to [0, 10]. */
  maxRounds?: number;
  /** Max files retained under artifacts/. Oldest deleted when exceeded. Default 200. */
  artifactsKeepCount?: number;
  /** Master switch for the video bridge. Default false — must be explicitly opted in. */
  videoBridgeEnabled?: boolean;
  /** Optional API-key provider that serves `video_gen` (its own baseUrl and key). Unset keeps xAI; an unusable value fails closed. */
  videoProvider?: string;
  /** Model for xAI video generation. Default "grok-imagine-video-1.5-lite" (see src/images/video-capabilities.ts). */
  videoBridgeModel?: string;
  /** Max video-gen rounds before forced-final. Default 2 (video is slower than image). */
  videoMaxRounds?: number;
  /** Per-video generation timeout (ms) including polling. Default 300000 (5 min). */
  videoTimeoutMs?: number;
}

export interface EpxSearchConfig {
  /**
   * Total upstream deadline (ms) for one /v1/alpha/search relay. Default 200000. The endpoint
   * is non-streaming JSON (headers arrive only when the search completes), so this is a whole-
   * request budget — deliberately NOT connectTimeoutMs, which is a header-arrival budget.
   */
  timeoutMs?: number;
}

export interface EpxVisionSidecarConfig {
  /** Explicit Anthropic account pool; unset inherits the request's instance. */
  anthropicInstance?: AnthropicInstanceId;
  /** Master switch. Default: enabled when the selected backend has a usable credential. */
  enabled?: boolean;
  /**
   * Description backend. Unset prefers a usable stored Anthropic OAuth credential, else OpenAI —
   * the historical default order, deliberately unchanged by the union widening (#2188 roadmap
   * 170/180 revised): "routed" describes through the proxy's OWN routing (loopback
   * /v1/chat/completions) with a NAMESPACED "provider/model" describer, is explicit-only, and is
   * never auto-selected from credential availability.
   */
  backend?: "openai" | "anthropic" | "routed";
  /** Vision model that describes images. */
  model?: string;
  /** Max description cache misses admitted in one main-model turn. Zero disables description calls. */
  maxDescriptionsPerTurn?: number;
  /** Sidecar fetch timeout (ms). */
  timeoutMs?: number;
}

/**
 * Advisor sidecar configuration. Automatic triggers require deterministic task evidence.
 */
export interface EpxAdvisorConfig {
  /** Master switch. Default: false — the advisor stays off the request path entirely. */
  enabled?: boolean;
  /**
   * The expert model consulted by the sidecar. Any model string the routing authority accepts:
   * a bare native model ("gpt-6-astra"), an explicit "provider/model" ("anthropic/claude-...",
   * "xai/grok-..."), or an account-qualified native model ("<namespace>/gpt-6-astra").
   */
  model?: string;
  /** Reasoning effort for the advisor call. Validated against the canonical effort ladder. */
  effort?: "low" | "medium" | "high" | "xhigh" | "max" | "ultra";
  /**
   * When the advisor is consulted. "manual" (default): only when the worker explicitly calls the
   * synthetic `advisor` tool. "preflight": EasyProxy additionally attempts one automatic
   * consultation per task once the task has produced orientation evidence (an assistant tool call
   * or a tool result after the latest user message).
   */
  policy?: "manual" | "preflight" | "adaptive";
  /** question-only sends only the worker's explicit question and disables automatic consultations. */
  contextMode?: "context" | "question-only";
  /** Adaptive task consultation attempts (manual + automatic). Integer 1–3, default 3. */
  maxConsultationsPerTask?: number;
  /** Advisor fetch timeout (ms). Default 120000. */
  timeoutMs?: number;
  /**
   * Operator consent to send task conversation and tool results to the configured Advisor
   * provider. Only `"v1"` is current. Absent or any other value means the runtime must not
   * send task context. `enabled: true` does not grant this, and upgrades do not write it.
   */
  contextSharingConsent?: "v1";
}

export interface EpxWebSearchSidecarConfig {
  /** Explicit Anthropic account pool; unset inherits the request's instance. */
  anthropicInstance?: AnthropicInstanceId;
  /** Master switch. Default: enabled when a forward (ChatGPT) provider exists and the caller is logged in. */
  enabled?: boolean;
  /**
   * Which backend actually runs the server-side search. "openai" replays the hosted web_search via
   * the ChatGPT forward provider (gpt-mini sidecar); "anthropic" runs web_search_20250305 on a Claude
   * model authenticated by the STORED anthropic OAuth credential. "xai" runs Grok hosted web_search
   * and optional x_search through stored Grok OAuth. "exa" (non-LLM search JSON via an operator key)
   * is explicit-only. Unset ALWAYS resolves to "openai"; no backend is ever
   * auto-selected from credential availability (that once sent incompatible models to the
   * Anthropic API — see resolveSidecarBackend).
   */
  backend?: "openai" | "anthropic" | "xai" | "exa";
  /** Sidecar model that runs the real server-side web_search (must be a native ChatGPT model). */
  model?: string;
  /**
   * Operator-supplied Exa API key for the "exa" backend. Management GET responses never echo it,
   * and src/lib/redact.ts strips it from any logged structure or error string.
   */
  exaApiKey?: string;
  /**
   * Opt-in X (Twitter) search for the xai backend: adds the hosted x_search tool next to
   * web_search. Limits are doc-validated at the management layer AND in the executor:
   * handles <=20 per list, allow XOR exclude, ISO-8601 dates.
   */
  xSearch?: {
    enabled?: boolean;
    allowedXHandles?: string[];
    excludedXHandles?: string[];
    fromDate?: string;
    toDate?: string;
  };
  /** Reasoning effort for the sidecar — "minimal" (non-thinking) keeps it fast/cheap. */
  reasoning?: string;
  /** Max searches executed per main-model turn (loop guard). */
  maxSearchesPerTurn?: number;
  /** Sidecar fetch timeout (ms). */
  timeoutMs?: number;
  /**
   * Config-file-only deadline (ms) for continuous routed-model response-body raw-byte inactivity
   * during a web-search turn. Default 200000. Must be an integer from 1 through 2147483647.
   */
  routedModelStallTimeoutMs?: number;
  /**
   * Stream the routed model's leading output (text/thinking deltas) live instead of buffering the
   * whole iteration. Live delivery stops at the first tool-call boundary so web_search interception
   * stays atomic. Tradeoff: text the model emits BEFORE deciding to search — which buffered mode
   * silently drops — becomes visible to the client and may partially repeat in the post-search
   * answer. Default: false (buffered, previous behavior).
  */
  streamRoutedModelOutput?: boolean;
}

/**
 * Codex account-pool selection policy.
 *
 * This is a selection policy, not a block. An excluded account keeps its credential, quota
 * history, and thread affinity, stays visible on the account surface, and remains reachable by
 * explicit account selection. Only automatic rotation skips it.
 */
export interface EpxCodexPoolConfig {
  /** Start idle Codex windows when the pool is initialized. */
  startIdleWindows?: boolean;
  /** Enable process-local affinity for caller-owned credentials; defaults off. */
  requestOwnedAffinity?: boolean;
  /**
   * Pool-only policy (#7410); defaults off. When true, automatic Pool resolution serves only
   * registered, eligible non-main accounts: no ordered or preserved native main, no caller-main
   * fallback, and a manual main pin is not honoured. An exhausted allowed pool refuses. Explicit
   * account selectors (including `__main__` and Reserve) and Direct mode stay outside the policy.
   */
  poolOnly?: boolean;
  /**
   * Plan keys ordinary rotation skips, matched case-insensitively against the plan stored on each
   * account. Absent or empty means no policy.
   *
   * There is no `minimumPlan` counterpart: ranking ChatGPT plans against each other needs a total
   * ordering this repository does not have, and inventing one would silently drain a tier the
   * operator never meant to exclude.
   */
  excludedPlans?: string[];
  /** Optional per-account response to fresh quota observations at or above a usage percentage. */
  lowQuotaProtection?: CodexLowQuotaProtectionConfig;
}

/** Optional policy for pausing accounts and notifying when selected quota windows are low. */
export interface CodexLowQuotaProtectionConfig {
  enabled: boolean;
  /** Inclusive usage percentage from 1 to 100. */
  threshold: number;
  actions: {
    pause: boolean;
    notify: boolean;
    /** Opt-in: also hand each notice to this host's OS notifier (macOS, Linux). Requires notify. */
    desktop?: boolean;
  };
  windows: {
    short: boolean;
    weekly: boolean;
  };
}

/**
 * Quota-reset notification settings.
 *
 * Every field is optional and the whole section defaults to off. `enabled: true` alone is not
 * sufficient: without a webhook or a command there is nowhere to deliver, and treating that as
 * off is what keeps the "a default install runs no detection code" guarantee true rather than
 * nearly true.
 */
export interface EpxQuotaResetNotifyConfig {
  /** Master switch. Default false — nothing detects, nothing polls, nothing fires. */
  enabled?: boolean;
  /** Which reset kinds to deliver. Default: both. */
  kinds?: Array<"scheduled" | "surprise">;
  /**
   * Idle poll interval in seconds. Default 900, floor 60, and 0 disables polling entirely.
   *
   * Polling exists because the interesting case is a reset that happens while no request is in
   * flight: without a poll, a window that reset overnight is only noticed on the next request.
   */
  pollSeconds?: number;
  /**
   * POST the event as JSON here.
   *
   * Treated as a credential: for Slack and Discord the URL itself is the authorization, so it
   * is redacted by `epx config show` and excluded from `config export`.
   */
  webhookUrl?: string;
  /**
   * Permit a loopback or private-network webhook target. Default false.
   *
   * An operator-supplied URL is an SSRF surface, so the default refuses anything that resolves
   * private. Self-hosted receivers are the legitimate case for opting in.
   */
  allowPrivateNetwork?: boolean;
  /** Webhook timeout in milliseconds. Default 5000. */
  timeoutMs?: number;
  /**
   * Run a local command with the event JSON on stdin.
   *
   * An argv array, never a shell string: the command is spawned directly, so an operator value
   * cannot become a shell-injection surface.
   */
  command?: string[];
}

/**
 * Periodic model-catalog auto-refresh settings (issue #3630).
 *
 * Every field is optional and an absent section runs hourly. Each tick converges the
 * served catalog the same way `epx sync` does, which costs a live /models call against
 * every enabled provider; set `enabled: false` to keep the catalog to explicit syncs.
 */
export interface EpxCatalogAutoRefreshConfig {
  /** Master switch. Default true; false leaves the timer dormant with no upstream calls. */
  enabled?: boolean;
  /**
   * Minutes between refresh ticks. Default 60, floor 15, and 0 keeps the timer dormant
   * while leaving the section configured.
   *
   * The floor exists for the same reason src/quota/reset-poller.ts has MIN_INTERVAL_MS:
   * provider catalogs are cached upstream for minutes, so a faster cadence buys no
   * freshness and only risks a rate limit against every enabled provider at once.
   */
  intervalMinutes?: number;
}

/**
 * One scope's token ceiling.
 *
 * An object rather than a bare number because the ledger's scope limit is already a record in
 * `SpendReservationPolicy`, and a config shape that mirrors the runtime one cannot drift from
 * it silently. Absent `maxTokens` is the same as an absent scope: observe only.
 */
export interface EpxSpendScopeConfig {
  /**
   * Tokens the scope may hold at once, counting settled spend, open reservations and
   * unresolved spend. A reservation is the request's whole input plus its enforceable output
   * ceiling, so this is compared against a number that assumes every cached prefix misses.
   *
   * There is no default. A ceiling is a number only the operator knows -- it depends on the
   * plan, the account roster and what the install is for -- and the recorded lesson from the
   * observational phase of #4546 is that guessing one is worse than shipping none.
   */
  maxTokens?: number;
}

/**
 * Durable spend ceilings (#4546).
 *
 * The three scopes intersect: a request is admitted only when its own root workflow, the
 * identity that would serve it, and the pool it would draw from all have room. That is what
 * makes the ceiling hold against a caller that mints a fresh root id per request -- the root
 * is new, the identity and pool are not.
 *
 * Every field is optional and an empty section is the same as no section at all.
 */
export interface EpxSpendConfig {
  /** Ceiling for one root workflow -- the user-visible task, including its whole fan-out. */
  root?: EpxSpendScopeConfig;
  /** Ceiling for one authenticated identity, across every root it serves. */
  identity?: EpxSpendScopeConfig;
  /** Ceiling for one account pool, across every identity in it. */
  pool?: EpxSpendScopeConfig;
  /**
   * Days a dormant scope's accounting is retained. Default 7.
   *
   * A scope is dropped only when it is both idle and under its ceiling, so shortening this
   * cannot hand an exhausted scope a fresh allowance.
   */
  retentionDays?: number;
}
