/**
 * Unified operational notification hub (clean-room generalization of `src/quota/reset-sinks.ts`).
 *
 * Delivers closed-union operational alerts (`api_key_budget_threshold`, `account_auto_paused`,
 * `combo_all_targets_cooled`, `secret_guard_blocked`) to SSRF-checked webhook and argv-only
 * command sinks with per-event-key cooldown deduplication.
 *
 * Security invariants:
 * - Lazy-loaded only on alert emission, never statically imported by hot request paths.
 * - Closed-union payload fields only: never forwards raw API keys, prompts, emails, or URLs.
 * - Webhook destination verified via `assertUrlResolvesPublic` unless `allowPrivateNetwork: true`
 *   and refuses 3xx redirects (`redirect: "manual"`).
 */

import { signalWithTimeout } from "../lib/abort";
import { assertUrlResolvesPublic } from "../lib/destination-policy";
import { cancelResponseBodyBestEffort } from "../lib/upstream-retry";

export type NotificationEventType =
  | "api_key_budget_threshold"
  | "account_auto_paused"
  | "combo_all_targets_cooled"
  | "secret_guard_blocked";

export type OperationalNotificationEvent =
  | {
    readonly type: "api_key_budget_threshold";
    readonly keyId: string;
    readonly metric:
      | "daily_requests"
      | "daily_tokens"
      | "daily_cost_usd"
      | "monthly_cost_usd"
      | "lifetime_cost_usd"
      | "rpm"
      | "tpm"
      | "concurrency";
    readonly thresholdPercent: number;
    readonly detectedAt: number;
  }
  | {
    readonly type: "account_auto_paused";
    readonly provider: string;
    readonly accountTag: string;
    readonly reason: string;
    readonly detectedAt: number;
  }
  | {
    readonly type: "combo_all_targets_cooled";
    readonly comboId: string;
    readonly cooledCount: number;
    readonly nextAvailableAt?: number;
    readonly detectedAt: number;
  }
  | {
    readonly type: "secret_guard_blocked";
    readonly findings: readonly string[];
    readonly detectedAt: number;
  };

export interface NotificationSinkConfig {
  readonly enabled: boolean;
  readonly events?: readonly NotificationEventType[];
  readonly webhookUrl?: string;
  readonly allowPrivateNetwork?: boolean;
  readonly command?: readonly string[];
  readonly timeoutMs?: number;
  readonly cooldownMs?: number;
}

export type NotificationSinkName = "webhook" | "command";

export interface NotificationDeliveryResult {
  readonly sink: NotificationSinkName;
  readonly ok: boolean;
  readonly reason?: "blocked-destination" | "timeout" | "http-error" | "spawn-failed" | "deduped";
}

// WHY: cap dedup cache and timeout so alert bursts never accumulate unbounded memory or stall callers.
const DEFAULT_TIMEOUT_MS = 5_000;
const MAX_TIMEOUT_MS = 30_000;
const DEFAULT_COOLDOWN_MS = 60_000;
const MAX_DEDUP_KEYS = 512;

const lastDeliveredAt = new Map<string, number>();

export function resetNotificationCooldownsForTests(): void {
  lastDeliveredAt.clear();
}

function dedupKeyFor(event: OperationalNotificationEvent): string {
  switch (event.type) {
    case "api_key_budget_threshold":
      return `${event.type}:${event.keyId}:${event.metric}:${Math.trunc(event.thresholdPercent)}`;
    case "account_auto_paused":
      return `${event.type}:${event.provider}:${event.accountTag}`;
    case "combo_all_targets_cooled":
      return `${event.type}:${event.comboId}`;
    case "secret_guard_blocked":
      return `${event.type}:${[...event.findings].sort().slice(0, 8).join(",")}`;
    default: {
      const _exhaustive: never = event;
      return String(_exhaustive);
    }
  }
}

function serializeNotificationPayload(event: OperationalNotificationEvent): string {
  switch (event.type) {
    case "api_key_budget_threshold":
      return JSON.stringify({
        type: event.type,
        keyId: event.keyId,
        metric: event.metric,
        thresholdPercent: event.thresholdPercent,
        detectedAt: event.detectedAt,
      });
    case "account_auto_paused":
      return JSON.stringify({
        type: event.type,
        provider: event.provider,
        accountTag: event.accountTag,
        reason: event.reason,
        detectedAt: event.detectedAt,
      });
    case "combo_all_targets_cooled":
      return JSON.stringify({
        type: event.type,
        comboId: event.comboId,
        cooledCount: event.cooledCount,
        ...(event.nextAvailableAt !== undefined ? { nextAvailableAt: event.nextAvailableAt } : {}),
        detectedAt: event.detectedAt,
      });
    case "secret_guard_blocked":
      return JSON.stringify({
        type: event.type,
        findings: event.findings.slice(0, 16),
        detectedAt: event.detectedAt,
      });
    default: {
      const _exhaustive: never = event;
      return JSON.stringify(_exhaustive);
    }
  }
}

function finiteTimeoutMs(raw: number | undefined): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return DEFAULT_TIMEOUT_MS;
  return Math.max(500, Math.min(MAX_TIMEOUT_MS, Math.trunc(raw)));
}

function finiteCooldownMs(raw: number | undefined): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return DEFAULT_COOLDOWN_MS;
  return Math.max(0, Math.trunc(raw));
}

async function deliverWebhookSink(
  json: string,
  config: NotificationSinkConfig,
  fetchImpl: typeof fetch,
): Promise<NotificationDeliveryResult> {
  const url = config.webhookUrl?.trim();
  if (!url) return { sink: "webhook", ok: true };
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { sink: "webhook", ok: false, reason: "blocked-destination" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { sink: "webhook", ok: false, reason: "blocked-destination" };
  }
  if (config.allowPrivateNetwork !== true) {
    try {
      await assertUrlResolvesPublic(url);
    } catch {
      return { sink: "webhook", ok: false, reason: "blocked-destination" };
    }
  }
  const timeoutMs = finiteTimeoutMs(config.timeoutMs);
  const timeout = signalWithTimeout(timeoutMs);
  try {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: json,
      redirect: "manual",
      signal: timeout.signal,
    });
    cancelResponseBodyBestEffort(response);
    if (response.status >= 300 && response.status < 400) {
      return { sink: "webhook", ok: false, reason: "blocked-destination" };
    }
    if (!response.ok) return { sink: "webhook", ok: false, reason: "http-error" };
    return { sink: "webhook", ok: true };
  } catch (error) {
    const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    return { sink: "webhook", ok: false, reason: timedOut ? "timeout" : "http-error" };
  } finally {
    timeout.cleanup();
  }
}

async function deliverCommandSink(
  json: string,
  config: NotificationSinkConfig,
): Promise<NotificationDeliveryResult> {
  const command = config.command;
  if (!command || command.length === 0) return { sink: "command", ok: true };
  const timeoutMs = finiteTimeoutMs(config.timeoutMs);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  try {
    const proc = Bun.spawn([...command], {
      stdin: new TextEncoder().encode(json),
      stdout: "ignore",
      stderr: "ignore",
    });
    timer = setTimeout(() => {
      timedOut = true;
      try { proc.kill("SIGKILL"); } catch { /* ignore */ }
    }, timeoutMs);
    timer.unref?.();
    const code = await proc.exited;
    if (timedOut) return { sink: "command", ok: false, reason: "timeout" };
    return code === 0 ? { sink: "command", ok: true } : { sink: "command", ok: false, reason: "spawn-failed" };
  } catch {
    return { sink: "command", ok: false, reason: timedOut ? "timeout" : "spawn-failed" };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function dispatchOperationalNotification(
  event: OperationalNotificationEvent,
  config: NotificationSinkConfig | undefined,
  deps: { fetchImpl?: typeof fetch; now?: number } = {},
): Promise<NotificationDeliveryResult[]> {
  if (!config || !config.enabled) return [];
  if (config.events && config.events.length > 0 && !config.events.includes(event.type)) {
    return [];
  }
  const hasWebhook = Boolean(config.webhookUrl?.trim());
  const hasCommand = Boolean(config.command && config.command.length > 0);
  if (!hasWebhook && !hasCommand) return [];
  const now = deps.now ?? Date.now();
  const cooldownMs = finiteCooldownMs(config.cooldownMs);
  const dedupKey = dedupKeyFor(event);
  if (cooldownMs > 0) {
    const prev = lastDeliveredAt.get(dedupKey);
    if (prev !== undefined && now - prev < cooldownMs) {
      const deduped: NotificationDeliveryResult[] = [];
      if (hasWebhook) deduped.push({ sink: "webhook", ok: true, reason: "deduped" });
      if (hasCommand) deduped.push({ sink: "command", ok: true, reason: "deduped" });
      return deduped;
    }
    if (lastDeliveredAt.size >= MAX_DEDUP_KEYS) {
      const oldestKey = lastDeliveredAt.keys().next().value;
      if (oldestKey !== undefined) lastDeliveredAt.delete(oldestKey);
    }
    lastDeliveredAt.set(dedupKey, now);
  }
  const json = serializeNotificationPayload(event);
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const tasks: Array<Promise<NotificationDeliveryResult>> = [];
  if (hasWebhook) tasks.push(deliverWebhookSink(json, config, fetchImpl));
  if (hasCommand) tasks.push(deliverCommandSink(json, config));
  return Promise.all(tasks);
}

/** Fire-and-forget lazy operational alert helper for hot paths when notifications are enabled. */
export function emitOperationalNotificationBestEffort(
  event: OperationalNotificationEvent,
  config: NotificationSinkConfig | undefined,
): void {
  if (!config?.enabled) return;
  void dispatchOperationalNotification(event, config).catch(() => {});
}
