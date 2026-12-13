import type { Locale } from "../i18n/locale-meta";
import { uxT, type UxCopyKey } from "../i18n/ux-overhaul-copy";
import { Switch } from "../ui";

export type PiiEntityKind = "email" | "phone" | "card";
export type NotificationEventKind =
  | "api_key_budget_threshold"
  | "account_auto_paused"
  | "combo_all_targets_cooled"
  | "secret_guard_blocked";

export interface GuardrailsWavePayload {
  piiMasking?: {
    enabled: boolean;
    entities: PiiEntityKind[];
  };
  responseCache?: {
    enabled: boolean;
    ttlSec: number;
    maxEntries: number;
    semantic?: {
      enabled: boolean;
      threshold: number;
      maxCandidates: number;
      embeddingModel?: string;
    };
  };
  mcpGateway?: {
    enabled: boolean;
    maxConcurrentCalls: number;
    serverCount: number;
    serverNames: string[];
  };
  notifications?: {
    enabled: boolean;
    events: NotificationEventKind[];
    webhookConfigured: boolean;
    webhookPreview?: string;
    allowPrivateNetwork: boolean;
    cooldownMs: number;
  };
  pricingSync?: {
    synced: boolean;
    source: string | null;
    syncedAt: string | null;
    modelCount: number;
  };
}

export interface WaveControlsDraft {
  responseCacheEnabled: boolean;
  responseCacheTtlSec: string;
  responseCacheMaxEntries: string;
  semanticEnabled: boolean;
  semanticThreshold: string;
  semanticModel: string;
  piiEnabled: boolean;
  piiEntities: PiiEntityKind[];
  mcpEnabled: boolean;
  mcpMaxConcurrent: string;
  mcpServerCount: number;
  mcpServerNames: string[];
  notificationsEnabled: boolean;
  notificationsWebhookUrl: string;
  notificationsWebhookPreview: string | undefined;
  notificationsPrivateNet: boolean;
  notificationsEvents: NotificationEventKind[];
  pricingSync: GuardrailsWavePayload["pricingSync"];
}

export interface WaveControlsHandlers {
  onResponseCacheEnabled: (next: boolean) => void;
  onResponseCacheTtlSec: (next: string) => void;
  onResponseCacheMaxEntries: (next: string) => void;
  onSemanticEnabled: (next: boolean) => void;
  onSemanticThreshold: (next: string) => void;
  onSemanticModel: (next: string) => void;
  onPiiEnabled: (next: boolean) => void;
  onTogglePiiEntity: (entity: PiiEntityKind) => void;
  onMcpEnabled: (next: boolean) => void;
  onMcpMaxConcurrent: (next: string) => void;
  onNotificationsEnabled: (next: boolean) => void;
  onNotificationsWebhookUrl: (next: string) => void;
  onNotificationsPrivateNet: (next: boolean) => void;
  onToggleNotificationEvent: (event: NotificationEventKind) => void;
}

const PII_ENTITIES: ReadonlyArray<{ id: PiiEntityKind; key: UxCopyKey }> = [
  { id: "email", key: "guardrails.piiEntityEmail" },
  { id: "phone", key: "guardrails.piiEntityPhone" },
  { id: "card", key: "guardrails.piiEntityCard" },
];

const NOTIFICATION_EVENTS: ReadonlyArray<{ id: NotificationEventKind; key: UxCopyKey }> = [
  { id: "api_key_budget_threshold", key: "guardrails.notifEventBudget" },
  { id: "account_auto_paused", key: "guardrails.notifEventAutoPause" },
  { id: "combo_all_targets_cooled", key: "guardrails.notifEventComboCooled" },
  { id: "secret_guard_blocked", key: "guardrails.notifEventSecretBlock" },
];

function formatSyncDate(iso: string | null, locale: Locale): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString(locale);
}

export function GatewayWaveControls({
  locale,
  disabled,
  draft,
  handlers,
}: {
  locale: Locale;
  disabled: boolean;
  draft: WaveControlsDraft;
  handlers: WaveControlsHandlers;
}) {
  return (
    <div className="divide-y divide-line overflow-hidden rounded-[10px] bg-surface ring-1 ring-line">
      {/* Response cache (exact + local semantic) */}
      <div className="flex flex-col gap-3 px-4 py-3.5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <span className="text-xs font-semibold text-fg">
            {uxT(locale, "guardrails.responseCacheTitle")}
          </span>
          <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
            <Switch
              on={draft.responseCacheEnabled}
              disabled={disabled}
              onClick={() => handlers.onResponseCacheEnabled(!draft.responseCacheEnabled)}
              label={uxT(locale, "guardrails.responseCacheEnabled")}
              showLabel
            />
            <Switch
              on={draft.semanticEnabled}
              disabled={disabled || !draft.responseCacheEnabled}
              onClick={() => handlers.onSemanticEnabled(!draft.semanticEnabled)}
              label={uxT(locale, "guardrails.semanticCacheEnabled")}
              showLabel
            />
          </div>
        </div>
        {draft.responseCacheEnabled && (
          <div className="grid gap-3 rounded-control bg-inset/40 p-3 sm:grid-cols-2 lg:grid-cols-4">
            <div className="flex flex-col gap-1">
              <label htmlFor="guardrails-resp-cache-ttl" className="text-xs font-medium text-fg-muted">
                {uxT(locale, "guardrails.responseCacheTtlSec")}
              </label>
              <input
                id="guardrails-resp-cache-ttl"
                type="number"
                min={1}
                max={86_400}
                step={1}
                className="input"
                value={draft.responseCacheTtlSec}
                disabled={disabled}
                onChange={e => handlers.onResponseCacheTtlSec(e.target.value)}
              />
            </div>
            <div className="flex flex-col gap-1">
              <label htmlFor="guardrails-resp-cache-max" className="text-xs font-medium text-fg-muted">
                {uxT(locale, "guardrails.responseCacheMaxEntries")}
              </label>
              <input
                id="guardrails-resp-cache-max"
                type="number"
                min={16}
                max={16_384}
                step={1}
                className="input"
                value={draft.responseCacheMaxEntries}
                disabled={disabled}
                onChange={e => handlers.onResponseCacheMaxEntries(e.target.value)}
              />
            </div>
            <div className="flex flex-col gap-1">
              <label htmlFor="guardrails-semantic-threshold" className="text-xs font-medium text-fg-muted">
                {uxT(locale, "guardrails.semanticCacheThreshold")}
              </label>
              <input
                id="guardrails-semantic-threshold"
                type="number"
                min={0.5}
                max={1}
                step="0.01"
                className="input"
                value={draft.semanticThreshold}
                disabled={disabled || !draft.semanticEnabled}
                onChange={e => handlers.onSemanticThreshold(e.target.value)}
              />
            </div>
            <div className="flex flex-col gap-1">
              <label htmlFor="guardrails-semantic-model" className="text-xs font-medium text-fg-muted">
                {uxT(locale, "guardrails.semanticCacheModel")}
              </label>
              <input
                id="guardrails-semantic-model"
                type="text"
                maxLength={256}
                className="input font-mono text-xs"
                value={draft.semanticModel}
                disabled={disabled || !draft.semanticEnabled}
                onChange={e => handlers.onSemanticModel(e.target.value)}
              />
            </div>
          </div>
        )}
      </div>

      {/* Turn-scoped PII reversible masking */}
      <div className="flex flex-col gap-3 px-4 py-3.5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <span className="text-xs font-semibold text-fg">
            {uxT(locale, "guardrails.piiMaskingTitle")}
          </span>
          <Switch
            on={draft.piiEnabled}
            disabled={disabled}
            onClick={() => handlers.onPiiEnabled(!draft.piiEnabled)}
            label={uxT(locale, "guardrails.piiMaskingEnabled")}
            showLabel
          />
        </div>
        {draft.piiEnabled && (
          <div className="flex flex-wrap items-center gap-4 rounded-control bg-inset/40 px-3 py-2.5" role="group" aria-label={uxT(locale, "guardrails.piiMaskingTitle")}>
            {PII_ENTITIES.map(entity => (
              <label key={entity.id} className="checkbox inline-flex cursor-pointer items-center gap-1.5 text-xs text-fg-muted select-none">
                <input
                  type="checkbox"
                  checked={draft.piiEntities.includes(entity.id)}
                  disabled={disabled}
                  onChange={() => handlers.onTogglePiiEntity(entity.id)}
                />
                <span>{uxT(locale, entity.key)}</span>
              </label>
            ))}
          </div>
        )}
      </div>

      {/* Built-in local /mcp gateway */}
      <div className="flex flex-col gap-3 px-4 py-3.5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-semibold text-fg">
              {uxT(locale, "guardrails.mcpGatewayTitle")}
            </span>
            <span className="badge badge-muted tabular-nums">
              {uxT(locale, "guardrails.mcpGatewayServers", { count: draft.mcpServerCount })}
            </span>
          </div>
          <Switch
            on={draft.mcpEnabled}
            disabled={disabled}
            onClick={() => handlers.onMcpEnabled(!draft.mcpEnabled)}
            label={uxT(locale, "guardrails.mcpGatewayEnabled")}
            showLabel
          />
        </div>
        {(draft.mcpEnabled || draft.mcpServerNames.length > 0) && (
          <div className="flex flex-wrap items-end justify-between gap-3 rounded-control bg-inset/40 p-3">
            <div className="flex flex-col gap-1">
              <label htmlFor="guardrails-mcp-concurrency" className="text-xs font-medium text-fg-muted">
                {uxT(locale, "guardrails.mcpGatewayConcurrency")}
              </label>
              <input
                id="guardrails-mcp-concurrency"
                type="number"
                min={1}
                max={128}
                step={1}
                className="input w-36"
                value={draft.mcpMaxConcurrent}
                disabled={disabled || !draft.mcpEnabled}
                onChange={e => handlers.onMcpMaxConcurrent(e.target.value)}
              />
            </div>
            {draft.mcpServerNames.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5">
                {draft.mcpServerNames.map(name => (
                  <code key={name} className="badge badge-muted font-mono text-xs">{name}</code>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Operational notification hub */}
      <div className="flex flex-col gap-3 px-4 py-3.5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <span className="text-xs font-semibold text-fg">
            {uxT(locale, "guardrails.notificationsTitle")}
          </span>
          <Switch
            on={draft.notificationsEnabled}
            disabled={disabled}
            onClick={() => handlers.onNotificationsEnabled(!draft.notificationsEnabled)}
            label={uxT(locale, "guardrails.notificationsEnabled")}
            showLabel
          />
        </div>
        {draft.notificationsEnabled && (
          <div className="flex flex-col gap-3 rounded-control bg-inset/40 p-3">
            <div className="grid gap-3 md:grid-cols-[1fr_auto] md:items-end">
              <div className="flex flex-col gap-1">
                <label htmlFor="guardrails-notif-webhook" className="text-xs font-medium text-fg-muted">
                  {uxT(locale, "guardrails.notificationsTitle")}
                  {draft.notificationsWebhookPreview ? ` (${draft.notificationsWebhookPreview})` : ""}
                </label>
                <input
                  id="guardrails-notif-webhook"
                  type="url"
                  maxLength={2048}
                  className="input font-mono text-xs"
                  placeholder={draft.notificationsWebhookPreview ?? uxT(locale, "guardrails.notificationsWebhookPlaceholder")}
                  value={draft.notificationsWebhookUrl}
                  disabled={disabled}
                  onChange={e => handlers.onNotificationsWebhookUrl(e.target.value)}
                />
              </div>
              <Switch
                on={draft.notificationsPrivateNet}
                disabled={disabled}
                onClick={() => handlers.onNotificationsPrivateNet(!draft.notificationsPrivateNet)}
                label={uxT(locale, "guardrails.notificationsPrivateNet")}
                showLabel
              />
            </div>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2" role="group" aria-label={uxT(locale, "guardrails.notificationsTitle")}>
              {NOTIFICATION_EVENTS.map(ev => (
                <label key={ev.id} className="checkbox inline-flex cursor-pointer items-center gap-1.5 text-xs text-fg-muted select-none">
                  <input
                    type="checkbox"
                    checked={draft.notificationsEvents.includes(ev.id)}
                    disabled={disabled}
                    onChange={() => handlers.onToggleNotificationEvent(ev.id)}
                  />
                  <span>{uxT(locale, ev.key)}</span>
                </label>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Dynamic pricing catalog status */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
        <span className="text-xs font-semibold text-fg">
          {uxT(locale, "guardrails.pricingSyncTitle")}
        </span>
        <span className={draft.pricingSync?.synced ? "badge badge-green" : "badge badge-muted"}>
          {draft.pricingSync?.synced
            ? uxT(locale, "guardrails.pricingSyncSynced", {
              count: draft.pricingSync.modelCount.toLocaleString(locale),
              source: draft.pricingSync.source ?? "models.dev",
              date: formatSyncDate(draft.pricingSync.syncedAt, locale),
            })
            : uxT(locale, "guardrails.pricingSyncBundled")}
        </span>
      </div>
    </div>
  );
}
