/**
 * Extended local plugin lifecycle hooks:
 * - `registerRouteAdvisor`: suggests a preferred model/provider based on request metadata (no prompts/secrets).
 * - `registerGuardrail`: allows or blocks pre-request / post-response turns with timeout & exception isolation.
 * - `onRequestCompleted`: receives strictly metadata-only completion telemetry (never prompts, responses, or secrets).
 *
 * All three hooks preserve a 0-allocation fastpath when no plugin is registered (`has*()` checks).
 */

export const DEFAULT_ROUTE_ADVISOR_TIMEOUT_MS = 150;
export const MAX_ROUTE_ADVISOR_TIMEOUT_MS = 2_000;
export const DEFAULT_GUARDRAIL_TIMEOUT_MS = 250;
export const MAX_GUARDRAIL_TIMEOUT_MS = 5_000;
export const DEFAULT_COMPLETED_HOOK_TIMEOUT_MS = 250;

export interface PluginRouteAdvisorInput {
  readonly protocol: string;
  readonly requestedModel: string;
  readonly candidateProviders: readonly string[];
  readonly estimatedInputTokens?: number;
  readonly apiKeyId?: string;
}

export interface PluginRouteAdvisorDecision {
  readonly preferredModel?: string;
  readonly preferredProvider?: string;
  readonly reason?: string;
}

export type PluginRouteAdvisorHook = (
  input: PluginRouteAdvisorInput,
) => PluginRouteAdvisorDecision | null | undefined | void | Promise<PluginRouteAdvisorDecision | null | undefined | void>;

export interface PluginGuardrailInput {
  readonly phase: "pre_request" | "post_response";
  readonly protocol: string;
  readonly model: string;
  readonly provider?: string;
  readonly textPreview?: string;
  readonly apiKeyId?: string;
}

export type PluginGuardrailResult =
  | { readonly action: "allow" }
  | { readonly action: "block"; readonly reason: string; readonly status?: number };

export type PluginGuardrailHook = (
  input: PluginGuardrailInput,
) => PluginGuardrailResult | null | undefined | void | Promise<PluginGuardrailResult | null | undefined | void>;

export interface PluginGuardrailOptions {
  /** If true, a hook timeout or uncaught exception blocks the request instead of failing open. Default false. */
  failClosed?: boolean;
  /** Per-invocation deadline in ms (default 250, max 5000). */
  timeoutMs?: number;
}

/**
 * Strictly metadata-only completion payload passed to `onRequestCompleted`.
 * Never includes prompts, messages, responses, headers, or credentials.
 */
export interface PluginRequestCompletedEvent {
  readonly requestId: string;
  readonly protocol: string;
  readonly provider: string;
  readonly model: string;
  readonly status: number;
  readonly durationMs: number;
  readonly firstOutputMs?: number;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cachedInputTokens?: number;
  readonly errorCode?: string;
  readonly apiKeyId?: string;
}

export type PluginRequestCompletedHook = (event: PluginRequestCompletedEvent) => void | Promise<void>;

interface RegisteredRouteAdvisor {
  readonly plugin: string;
  readonly timeoutMs: number;
  readonly hook: PluginRouteAdvisorHook;
}

interface RegisteredGuardrail {
  readonly plugin: string;
  readonly failClosed: boolean;
  readonly timeoutMs: number;
  readonly hook: PluginGuardrailHook;
}

interface RegisteredCompletedListener {
  readonly plugin: string;
  readonly hook: PluginRequestCompletedHook;
}

const routeAdvisors: RegisteredRouteAdvisor[] = [];
const guardrails: RegisteredGuardrail[] = [];
const completedListeners: RegisteredCompletedListener[] = [];

function clampTimeout(raw: number | undefined, fallback: number, max: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return fallback;
  return Math.max(10, Math.min(max, Math.trunc(raw)));
}

async function runWithDeadline<T>(work: () => T | Promise<T>, timeoutMs: number): Promise<{ ok: true; value: T } | { ok: false; timedOut: boolean }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const promise = Promise.resolve().then(work);
    const result = await Promise.race([
      promise.then(value => ({ ok: true as const, value })),
      new Promise<{ ok: false; timedOut: true }>(resolve => {
        timer = setTimeout(() => resolve({ ok: false, timedOut: true }), timeoutMs);
      }),
    ]);
    // Suppress unhandled rejection if promise rejects after timeout.
    promise.catch(() => {});
    return result;
  } catch {
    return { ok: false, timedOut: false };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function registerRouteAdvisor(
  plugin: string,
  hook: PluginRouteAdvisorHook,
  options?: { timeoutMs?: number },
): () => void {
  const entry: RegisteredRouteAdvisor = {
    plugin,
    timeoutMs: clampTimeout(options?.timeoutMs, DEFAULT_ROUTE_ADVISOR_TIMEOUT_MS, MAX_ROUTE_ADVISOR_TIMEOUT_MS),
    hook,
  };
  routeAdvisors.push(entry);
  return () => {
    const idx = routeAdvisors.indexOf(entry);
    if (idx !== -1) routeAdvisors.splice(idx, 1);
  };
}

export function registerGuardrail(
  plugin: string,
  hook: PluginGuardrailHook,
  options?: PluginGuardrailOptions,
): () => void {
  const entry: RegisteredGuardrail = {
    plugin,
    failClosed: options?.failClosed === true,
    timeoutMs: clampTimeout(options?.timeoutMs, DEFAULT_GUARDRAIL_TIMEOUT_MS, MAX_GUARDRAIL_TIMEOUT_MS),
    hook,
  };
  guardrails.push(entry);
  return () => {
    const idx = guardrails.indexOf(entry);
    if (idx !== -1) guardrails.splice(idx, 1);
  };
}

export function registerRequestCompletedHook(
  plugin: string,
  hook: PluginRequestCompletedHook,
): () => void {
  const entry: RegisteredCompletedListener = { plugin, hook };
  completedListeners.push(entry);
  return () => {
    const idx = completedListeners.indexOf(entry);
    if (idx !== -1) completedListeners.splice(idx, 1);
  };
}

/** 0-allocation fastpath checks. */
export function hasRouteAdvisors(): boolean {
  return routeAdvisors.length > 0;
}

export function hasPluginGuardrails(): boolean {
  return guardrails.length > 0;
}

export function hasRequestCompletedHooks(): boolean {
  return completedListeners.length > 0;
}

/**
 * Invoke registered route advisors in registration order. Returns the first valid suggestion
 * or `null`. Exceptions and timeouts are isolated and logged without breaking the request.
 */
export async function runPluginRouteAdvisors(
  input: PluginRouteAdvisorInput,
): Promise<(PluginRouteAdvisorDecision & { readonly plugin: string }) | null> {
  if (routeAdvisors.length === 0) return null;
  const frozenInput = Object.freeze({ ...input, candidateProviders: Object.freeze([...input.candidateProviders]) });
  for (const entry of [...routeAdvisors]) {
    const outcome = await runWithDeadline(() => entry.hook(frozenInput), entry.timeoutMs);
    if (!outcome.ok || !outcome.value || typeof outcome.value !== "object") continue;
    const preferredModel = typeof outcome.value.preferredModel === "string" && outcome.value.preferredModel.trim()
      ? outcome.value.preferredModel.trim()
      : undefined;
    const preferredProvider = typeof outcome.value.preferredProvider === "string" && outcome.value.preferredProvider.trim()
      ? outcome.value.preferredProvider.trim()
      : undefined;
    if (preferredModel || preferredProvider) {
      return {
        plugin: entry.plugin,
        ...(preferredModel ? { preferredModel } : {}),
        ...(preferredProvider ? { preferredProvider } : {}),
        ...(typeof outcome.value.reason === "string" ? { reason: outcome.value.reason.slice(0, 256) } : {}),
      };
    }
  }
  return null;
}

/**
 * Invoke registered guardrails in registration order. Returns the first `"block"` decision or `"allow"`.
 * Each hook is isolated by its timeout and exception boundary.
 */
export async function runPluginGuardrails(
  input: PluginGuardrailInput,
): Promise<{ readonly action: "allow" } | { readonly action: "block"; readonly plugin: string; readonly reason: string; readonly status: number }> {
  if (guardrails.length === 0) return { action: "allow" };
  const frozenInput = Object.freeze({ ...input });
  for (const entry of [...guardrails]) {
    const outcome = await runWithDeadline(() => entry.hook(frozenInput), entry.timeoutMs);
    if (!outcome.ok) {
      if (entry.failClosed) {
        return {
          action: "block",
          plugin: entry.plugin,
          reason: outcome.timedOut ? "Plugin guardrail timed out" : "Plugin guardrail failed",
          status: 403,
        };
      }
      continue;
    }
    const val = outcome.value;
    if (val && typeof val === "object" && val.action === "block") {
      const status = typeof val.status === "number" && val.status >= 400 && val.status < 600
        ? Math.trunc(val.status)
        : 400;
      const reason = typeof val.reason === "string" && val.reason.trim()
        ? val.reason.trim().slice(0, 512)
        : "Blocked by plugin guardrail";
      return { action: "block", plugin: entry.plugin, reason, status };
    }
  }
  return { action: "allow" };
}

/**
 * Emit metadata-only completion telemetry to registered `onRequestCompleted` hooks.
 * Strictly 0-allocation when no listener is registered; never throws or blocks the caller.
 */
export function emitPluginRequestCompleted(buildEvent: () => PluginRequestCompletedEvent): void {
  if (completedListeners.length === 0) return;
  let event: PluginRequestCompletedEvent;
  try {
    event = Object.freeze({ ...buildEvent() });
  } catch {
    return;
  }
  for (const entry of [...completedListeners]) {
    void runWithDeadline(() => entry.hook(event), DEFAULT_COMPLETED_HOOK_TIMEOUT_MS);
  }
}

export function clearLifecyclePluginHooks(): void {
  routeAdvisors.length = 0;
  guardrails.length = 0;
  completedListeners.length = 0;
}
