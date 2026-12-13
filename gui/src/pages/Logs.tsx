import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useVerticalVirtualizer } from "../hooks/use-vertical-virtualizer";
import { useI18n, LOCALES } from "../i18n/shared";
import { uxT } from "../i18n/ux-overhaul-copy";
import { formatProviderDisplayName } from "../provider-icons";
import { formatTokens } from "../format-tokens";
import { hashLogConversationQuery } from "../log-conversation-id";
import { statusCodeInfo } from "../status-codes";
import { IconChevron } from "../icons";
import {
  serializeLogsCsv,
  serializeLogsJsonl,
  triggerTextDownload,
} from "../lib/log-export";
import type { PlaygroundSeed } from "../lib/playground-client";
import { cn } from "@/lib/utils";
import { panel, panelBody, quietButton } from "../components/v2-logs/classes";
import { ColumnsMenu } from "../components/v2-logs/columns-menu";
import { LiveToggle } from "../components/v2-logs/live-toggle";
import { StatusPill } from "../components/v2-logs/status-pill";
import { LOGS_OPTIONAL_COLUMNS, useLogsColumns } from "./logs-columns";
import { readSessionListCache, writeSessionListCache } from "../session-list-cache";
import { useDataSurface } from "../data-surface";
import { DataSurfaceSkeleton } from "../components/data-surface";
import { EmptyState, Notice } from "../ui";
import Debug from "./Debug";
import { LogsFilterBar } from "./logs-filter-bar";
import { LogsClientChip } from "./logs-client-chip";
import { ProtocolBadge } from "../components/protocols/ProtocolBadge";
import { logsClockAnchor, logsClockNow, type LogsClockAnchor } from "./logs-clock";
import { startVisibilityPoll } from "../visibility-poll";
import { DEFAULT_LOG_FILTER_STATE, extractLogFilterOptions, filterLogs, hasActiveLogFilters, type LogFilterState } from "./logs-filter";
import type { LogsTab } from "./logs-tab-keydown";
import { logsTabKeyDown, readTabFromHash, selectLogsTab } from "./logs-tab-keydown";
import { modelTitle } from "./logs-model-title";
import { speedLabel } from "./logs-speed-label";
import { decodeRateLabelKeys } from "./logs-decode-rate";
import "./logs-decode-rate.css";
import { formatEstimatedUsd, formatEstimatedUsdValue } from "./logs-cost-format";
import { cacheSplit, isCursorUsageProvider, tokensTitle } from "./logs-token-title";
import { sanitizeLogEntryRouteDecision } from "./log-route-decision";
import { mergeLogDelta, parseLogPollResponse } from "./log-poll";
import { classifyRequestOutcome } from "../../../src/usage/request-outcome";
import { LogsTelemetryStrip } from "../components/v2-logs/logs-telemetry-strip";
import { LogDetailDialog } from "./LogsDetailDialog";
import {
  EMPTY_LOGS,
  LOGS_FILTER_CLOCK_INTERVAL_MS,
  LOGS_POLL_BACKOFF_MAX_EXPONENT,
  LOGS_POLL_INTERVAL_MS,
  STALE_POLL_FAILURE_LIMIT,
  displayContextTokenTotal,
  effortLabel,
  formatLogDateParts,
  formatTokPerSecond,
  logsCacheKey,
  outcomeKey,
  reasoningWireLabel,
  servedModelLabel,
  summarizeFilteredLogs,
  validCachedLogs,
  type LogEntry,
} from "./logs-model";

/** The Logs / Debug tab buttons: a raised plate on the selected one. */
function tabClass(selected: boolean): string {
  return cn(
    "ui-v2 inline-flex h-7 cursor-pointer items-center rounded-[8px] px-3 text-[13px] font-medium transition-colors duration-200",
    "focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-highlight",
    selected ? "bg-raised text-fg shadow-sm ring-1 ring-line dark:bg-surface-2" : "text-fg-subtle hover:text-fg-muted",
  );
}

export default function Logs({
  apiBase,
  onReplayInPlayground,
}: {
  apiBase: string;
  onReplayInPlayground?: (seed: PlaygroundSeed) => void;
}) {
  const { t, locale } = useI18n();
  const resourceKey = logsCacheKey(apiBase);
  const cachedLogs = validCachedLogs(readSessionListCache<LogEntry[]>(resourceKey));
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [failureStreak, setFailureStreak] = useState<{ error: unknown; count: number }>(
    { error: null, count: 0 },
  );
  const [detail, setDetail] = useState<LogEntry | null>(null);
  const [filters, setFilters] = useState<LogFilterState>(DEFAULT_LOG_FILTER_STATE);
  const [filterClockNow, setFilterClockNow] = useState(() => Date.now());
  const filterClockRef = useRef<{
    key: string; anchor?: LogsClockAnchor; active: boolean; request: number;
  }>({ key: resourceKey, active: false, request: 0 });
  const logPollRef = useRef<{ key: string; cursor: string | null; rows: LogEntry[] }>(
    { key: resourceKey, cursor: null, rows: [] },
  );
  // Invalidate the old resource at commit, before passive resource-loader effects.
  // A late body read must not mutate this page's clock, cache or retry state.
  useLayoutEffect(() => {
    const clock = { key: resourceKey, active: true, request: 0 };
    filterClockRef.current = clock;
    // Cached display rows never establish a cursor, including A -> B -> A.
    logPollRef.current = { key: resourceKey, cursor: null, rows: [] };
    return () => { clock.active = false; };
  }, [resourceKey]);
  const readFilterClockNow = useCallback(() => {
    const clock = filterClockRef.current;
    return logsClockNow(clock.key === resourceKey ? clock.anchor : undefined, performance.now(), Date.now());
  }, [resourceKey]);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const logRetryRef = useRef<{ key: string; failures: number; nextAttemptAt: number; error: unknown }>(
    { key: resourceKey, failures: 0, nextAttemptAt: 0, error: null },
  );
  const localeTag = LOCALES.find(l => l.code === locale)?.htmlLang;
  // The proxy's own zone, so timestamps read the same as the server's logs rather than being
  // silently shifted into the viewer's zone (#725). Fetched once: it cannot change while the
  // page is open, so it must not join the 2s log poll. Undefined until it arrives, which
  // formats browser-local exactly as before.
  const [serverTimeZone, setServerTimeZone] = useState<string | undefined>();
  useEffect(() => {
    const controller = new AbortController();
    // Abort already rejects the in-flight fetch, but the flag keeps the guarantee
    // local: the setter is visibly gated without having to reason about whether
    // the abort propagates through the body read.
    let cancelled = false;
    fetch(`${apiBase}/api/settings`, { signal: controller.signal })
      .then(res => (res.ok ? res.json() as Promise<{ timeZone?: unknown }> : null))
      .then(body => {
        if (cancelled || !body) return;
        if (typeof body.timeZone === "string" && body.timeZone.trim()) {
          setServerTimeZone(body.timeZone.trim());
        }
      })
      .catch(() => {
        // Offline or an older proxy without the field: keep browser-local formatting.
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [apiBase]);
  // The hash is the source of truth for the active tab (#logs vs #logs/debug),
  // so refresh/bookmark/back-forward keep the tab choice.
  const [tab, setTab] = useState<LogsTab>(readTabFromHash);
  // Lazy-mount Debug on first visit, then keep it mounted so switch toggles
  // and Logs↔Debug hops do not remount (avoids settings/log refetch storms).
  const [debugMounted, setDebugMounted] = useState(() => readTabFromHash() === "debug");

  useEffect(() => {
    const onHash = () => {
      const next = readTabFromHash();
      setTab(next);
      if (next === "debug") setDebugMounted(true);
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  const selectTab = useCallback((next: LogsTab) => {
    selectLogsTab(next);
    setTab(next);
    if (next === "debug") setDebugMounted(true);
  }, []);

  const loadLogs = useCallback(async (signal: AbortSignal): Promise<LogEntry[]> => {
    const clock = filterClockRef.current;
    if (signal.aborted || !clock.active || clock.key !== resourceKey) {
      throw signal.reason ?? new DOMException("Obsolete log request", "AbortError");
    }
    const request = ++clock.request;
    const isCurrent = () => !signal.aborted && clock.active
      && filterClockRef.current === clock && clock.request === request;
    let retry = logRetryRef.current;
    if (retry.key !== resourceKey) {
      retry = { key: resourceKey, failures: 0, nextAttemptAt: 0, error: null };
      logRetryRef.current = retry;
    }
    if (retry.failures > 0 && Date.now() < retry.nextAttemptAt) throw retry.error;
    const poll = logPollRef.current;
    const cursor = poll.key === resourceKey ? poll.cursor : null;
    const url = `${apiBase}/api/logs?limit=2000${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
    try {
      const res = await fetch(url, { signal });
      if (!res.ok) throw new Error(`${res.status} ${res.statusText}`.trim());
      const body: unknown = await res.json();
      const receivedAt = performance.now();
      const parsed = parseLogPollResponse<LogEntry>(body);
      const incoming = parsed.rows.map(sanitizeLogEntryRouteDecision);
      const next = cursor && parsed.cursor && !parsed.reset
        ? mergeLogDelta(poll.rows, incoming) : incoming;
      // The resource-store generation guard runs only after this loader returns.
      // Guard these local side effects here as fetch/body readers may ignore abort.
      if (!isCurrent()) throw signal.reason ?? new DOMException("Obsolete log request", "AbortError");
      logPollRef.current = { key: resourceKey, cursor: parsed.cursor, rows: next };
      // Reconcile when the accepted snapshot changes, using the latest user state
      // rather than filters captured when the request started. Persist disappearance
      // as All so a later ring cannot resurrect a cleared selection.
      const options = extractLogFilterOptions(next);
      setFilters(previous => {
        const model = previous.model.trim().toLowerCase();
        const provider = previous.provider.trim().toLowerCase();
        const nextModel = model
          ? options.models.find(option => option.trim().toLowerCase() === model) ?? ""
          : "";
        const nextProvider = provider
          ? options.providers.find(option => option.trim().toLowerCase() === provider) ?? ""
          : "";
        if (previous.model === nextModel && previous.provider === nextProvider) return previous;
        return { ...previous, model: nextModel, provider: nextProvider };
      });
      const sample = logsClockAnchor(parsed.generatedAt, receivedAt);
      if (sample) clock.anchor = sample;
      setFilterClockNow(logsClockNow(clock.anchor, receivedAt, Date.now()));
      logRetryRef.current = { key: resourceKey, failures: 0, nextAttemptAt: 0, error: null };
      writeSessionListCache(resourceKey, next);
      return next;
    } catch (error) {
      if (!isCurrent()) throw error;
      const normalized = error ?? new Error("log request failed");
      const failures = retry.failures + 1;
      const backoffMs = LOGS_POLL_INTERVAL_MS * (2 ** Math.min(
        failures,
        LOGS_POLL_BACKOFF_MAX_EXPONENT,
      ));
      logRetryRef.current = { key: resourceKey, failures, nextAttemptAt: Date.now() + backoffMs, error: normalized };
      throw normalized;
    }
  }, [apiBase, resourceKey]);

  // The resource layer owns the request and the 2s base poll. loadLogs backs off actual network
  // attempts after failures while preserving those shared scheduler ticks and held rows.
  const logsResource = useDataSurface<LogEntry[]>(
    resourceKey,
    [apiBase],
    loadLogs,
    {
      isEmpty: rows => rows.length === 0,
      enabled: tab === "logs",
      pollMs: autoRefresh ? LOGS_POLL_INTERVAL_MS : undefined,
      initialData: cachedLogs ?? undefined,
    },
  );
  const logsState = logsResource.state;
  const logs = logsState.data ?? cachedLogs ?? EMPTY_LOGS;
  const fetchLogs = logsResource.refresh;
  const retryLogs = useCallback(() => {
    logRetryRef.current = { key: resourceKey, failures: 0, nextAttemptAt: 0, error: null };
    logPollRef.current = { key: resourceKey, cursor: null, rows: [] };
    fetchLogs({ forceLoading: true });
  }, [fetchLogs, resourceKey]);

  // A single failed tick on a two-second poll is noise, but an outage that never recovers must not
  // leave the user reading stale rows as if they were current. Count consecutive failures and speak
  // up once it is clearly not transient.
  const settledFailure = !logsResource.refreshing && logsState.showError;
  const settledSuccess = !logsResource.refreshing && !logsState.showError && logsState.data !== undefined;
  // Derived from the settlement itself, so there is no second copy of this state to keep
  // in sync and no frame painted with a stale banner. `streak` counts CONSECUTIVE failed
  // settlements: it is stored keyed by the error identity that produced it, so repeated
  // renders of the same failure do not inflate the count and a success clears it.
  if (settledSuccess && failureStreak.count !== 0) {
    setFailureStreak({ error: null, count: 0 });
  } else if (settledFailure && failureStreak.error !== logsState.error) {
    setFailureStreak(previous => ({ error: logsState.error, count: previous.count + 1 }));
  }
  // Auto-refresh off: one settled failure is enough — there is no next poll to recover quietly.
  const pollFailing =
    failureStreak.count >= STALE_POLL_FAILURE_LIMIT
    || (!autoRefresh && settledFailure);

  const detailInfo = detail ? statusCodeInfo(detail.status, locale) : null;
  const conversationQuery = filters.conversationId.trim();

  const [conversationHashEntry, setConversationHashEntry] = useState<{
    query: string;
    hashes: readonly string[];
  } | null>(null);

  useEffect(() => {
    if (filters.timeWindow === "all" || tab !== "logs") return;
    return startVisibilityPoll(
      () => setFilterClockNow(readFilterClockNow()),
      LOGS_FILTER_CLOCK_INTERVAL_MS,
      { immediate: true },
    );
  }, [filters.timeWindow, tab, readFilterClockNow]);

  useEffect(() => {
    if (!conversationQuery) return;
    let cancelled = false;
    void hashLogConversationQuery(conversationQuery).then(hashes => {
      if (!cancelled) setConversationHashEntry({ query: conversationQuery, hashes });
    });
    return () => { cancelled = true; };
  }, [conversationQuery]);

  const effectiveFilters = useMemo<LogFilterState>(() => ({
    ...filters,
    conversationQueryHash:
      conversationQuery && conversationHashEntry?.query === conversationQuery
        ? conversationHashEntry.hashes
        : undefined,
  }), [filters, conversationQuery, conversationHashEntry]);

  const filterOptions = useMemo(() => extractLogFilterOptions(logs), [logs]);
  const activeFilters = hasActiveLogFilters(effectiveFilters);
  const filteredLogs = useMemo(() => filterLogs(logs, effectiveFilters, filterClockNow), [logs, effectiveFilters, filterClockNow]);
  const conversationTotals = conversationQuery ? summarizeFilteredLogs(filteredLogs) : null;
  const failedInView = useMemo(
    () => filteredLogs.reduce((count, log) => count + (classifyRequestOutcome(log) === "failed" ? 1 : 0), 0),
    [filteredLogs],
  );
  const { columns, toggle: toggleColumn } = useLogsColumns();

  const rowVirtualizer = useVerticalVirtualizer({
    count: filteredLogs.length,
    getScrollElement: () => scrollContainerRef.current,
    estimateSize: () => 60,
    overscan: 15,
    getItemKey: index => {
      const log = filteredLogs[filteredLogs.length - 1 - index]!;
      return log.requestId ?? `${log.timestamp}:${log.model}:${log.provider}`;
    },
  });
  const virtualRows = rowVirtualizer.getVirtualItems();
  const paddingTop = virtualRows.length > 0 ? virtualRows[0].start : 0;
  const paddingBottom = virtualRows.length > 0
    ? rowVirtualizer.getTotalSize() - virtualRows[virtualRows.length - 1].end
    : 0;

  return (
    <div className="logs-page flex min-w-0 flex-col gap-5 font-sans text-fg">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="m-0 text-title font-semibold tracking-[-0.025em]">{t("nav.logs")}</h1>
        <div
          className="inline-flex items-center gap-0.5 rounded-control bg-surface p-0.5 ring-1 ring-inset ring-line"
          role="tablist"
          aria-label={t("nav.logs")}
        >
          <button
            type="button"
            role="tab"
            id="logs-tab-logs"
            aria-selected={tab === "logs"}
            aria-controls="logs-panel-logs"
            tabIndex={tab === "logs" ? 0 : -1}
            className={tabClass(tab === "logs")}
            onClick={() => selectTab("logs")}
            onKeyDown={logsTabKeyDown}
          >
            {t("logs.tabLogs")}
          </button>
          <button
            type="button"
            role="tab"
            id="logs-tab-debug"
            aria-selected={tab === "debug"}
            aria-controls="logs-panel-debug"
            tabIndex={tab === "debug" ? 0 : -1}
            className={tabClass(tab === "debug")}
            onClick={() => selectTab("debug")}
            onKeyDown={logsTabKeyDown}
          >
            {t("logs.tabDebug")}
          </button>
        </div>
      </div>

      {(debugMounted || tab === "debug") && (
        <div
          role="tabpanel"
          id="logs-panel-debug"
          aria-labelledby="logs-tab-debug"
          hidden={tab !== "debug"}
        >
          <Debug apiBase={apiBase} embedded active={tab === "debug"} />
        </div>
      )}

      <div
        role="tabpanel"
        id="logs-panel-logs"
        aria-labelledby="logs-tab-logs"
        hidden={tab !== "logs"}
      >
      <section className={panel} aria-labelledby="logs-requests-title">
        <div className="flex min-w-0 flex-col gap-3 px-4 pt-3.5 pb-3">
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
            <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
              <h3 id="logs-requests-title" className="m-0 text-[15px] leading-5 font-semibold tracking-[-0.01em]">{t("logsV2.requests")}</h3>
              <span className={cn("inline-flex items-center gap-1.5 text-[13px] font-medium", autoRefresh ? "text-fg" : "text-fg-subtle")}>
                <span aria-hidden className={cn("size-1.5 rounded-full", autoRefresh ? "bg-success" : "ring-1 ring-current")} />
                {t(autoRefresh ? "logsV2.live" : "logsV2.paused")}
              </span>
              {logs.length > 0 && (
                <span className="text-[13px] text-fg-subtle tabular-nums">
                  {t("logsV2.countLine", { shown: filteredLogs.length, total: logs.length })}
                  {failedInView > 0 && <span className="text-danger"> · {t("logsV2.failedCount", { count: failedInView })}</span>}
                </span>
              )}
            </div>
            <LiveToggle
              className="logs-auto-refresh"
              checked={autoRefresh}
              onChange={setAutoRefresh}
              label={t("logs.autoRefresh")}
              title={t("logsV2.liveHint")}
            />
          </div>

          <LogsFilterBar
            filters={filters}
            options={filterOptions}
            hasActiveFilters={activeFilters}
            filteredCount={filteredLogs.length}
            totalCount={logs.length}
            t={t}
            onFilterChange={setFilters}
            onResetFilters={() => setFilters(DEFAULT_LOG_FILTER_STATE)}
            trailing={(
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  className={cn(quietButton, "disabled:pointer-events-none disabled:opacity-45")}
                  disabled={filteredLogs.length === 0}
                  onClick={() => triggerTextDownload(
                    "easyproxy-logs.jsonl",
                    "application/x-ndjson;charset=utf-8",
                    serializeLogsJsonl(filteredLogs),
                  )}
                >
                  {uxT(locale, "logs.exportJsonl")}
                </button>
                <button
                  type="button"
                  className={cn(quietButton, "disabled:pointer-events-none disabled:opacity-45")}
                  disabled={filteredLogs.length === 0}
                  onClick={() => triggerTextDownload(
                    "easyproxy-logs.csv",
                    "text/csv;charset=utf-8",
                    serializeLogsCsv(filteredLogs),
                  )}
                >
                  {uxT(locale, "logs.exportCsv")}
                </button>
                <ColumnsMenu
                  options={LOGS_OPTIONAL_COLUMNS.map(column => ({ key: column.key, label: t(column.label) }))}
                  visible={columns}
                  onToggle={toggleColumn}
                  label={t("logsV2.columns")}
                  menuLabel={t("logsV2.columnsMenu")}
                />
              </div>
            )}
          />

          {conversationTotals && (
            <div className="logs-conversation-totals m-0">
              <Notice tone="ok">
                {t("logs.conversation.totals", {
                  requests: conversationTotals.requests,
                  tokens: formatTokens(conversationTotals.totalTokens, localeTag ?? locale),
                  cost: formatEstimatedUsdValue(
                    conversationTotals.estimatedCostUsd,
                    t,
                    localeTag,
                    conversationTotals.priorityLowerBound,
                  ),
                })}
                {" "}
                <span className="muted">
                  {t("logs.conversation.scope")}
                  {(conversationTotals.unpricedRequests + conversationTotals.unmeteredRequests) > 0
                    ? ` ${t("logs.conversation.excluded", {
                      unpriced: conversationTotals.unpricedRequests,
                      unmetered: conversationTotals.unmeteredRequests,
                    })}`
                    : ""}
                </span>
              </Notice>
            </div>
          )}

          {/*
            Only a cold failure or a user-initiated retry surfaces here. This tab polls every two
            seconds, so a transient 5xx would otherwise flash the banner on and off under a table
            that is still perfectly readable — noise, not information. A quiet poll failure keeps the
            held rows and waits for the next tick, which is the behaviour the auto-refresh tests pin.
          */}
          {logsState.kind === "failed-cold" && (
            <Notice tone="err">
              {logsState.error instanceof Error ? `${t("logs.loadError")} ${logsState.error.message}` : t("logs.loadError")}{" "}
              <button type="button" className="btn btn-ghost btn-sm" onClick={retryLogs} disabled={logsState.refreshing}>
                {t("common.retry")}
              </button>
            </Notice>
          )}
          {/* Stale rows after a sustained poll outage, or any settled failure while auto-refresh is
              off (no next tick will recover). Cleared by the first successful fetch. */}
          {pollFailing && logs.length > 0 && (
            <Notice tone="err">
              {t("logs.loadError")}{" "}
              <button type="button" className="btn btn-ghost btn-sm" onClick={retryLogs} disabled={logsResource.refreshing}>
                {t("common.retry")}
              </button>
            </Notice>
          )}
        </div>

      {/* A cold failure must not also render the empty state: "nothing came back" and "there is
          nothing to show" are different answers, and showing both at once tells the user neither. */}
      {logsState.kind === "failed-cold" ? null : logsState.showSkeleton && logs.length === 0 ? (
        <div className={cn(panelBody, "p-3")}>
          <DataSurfaceSkeleton label={t("common.loading")} rows={6} />
        </div>
      ) : filteredLogs.length === 0 ? (
        <div className={panelBody}>
          <EmptyState title={logs.length > 0 && activeFilters ? t("logs.noMatchingRequests") : t("logs.noRequests")} />
        </div>
      ) : (
        <div className={panelBody}>
        <LogsTelemetryStrip logs={filteredLogs} locale={locale} />
        <div ref={scrollContainerRef} className="logs-table-wrap min-h-[180px] max-h-[max(180px,calc(100dvh-300px))] overflow-auto [overflow-anchor:none]">
          <table
            className={cn(
              "logs-table ui-v2 w-full table-fixed border-collapse text-[13px] font-normal text-fg",
              "[&_th]:h-9 [&_th]:text-left [&_th]:text-[12px] [&_th]:font-medium [&_th]:whitespace-nowrap [&_th]:text-fg-subtle",
              "[&_td]:py-2.5 [&_td]:align-middle",
            )}
          >
            <colgroup>
              {/* Keep the protocol badge readable alongside the added client column. */}
              <col className="logs-col-client" />
              <col className="logs-col-time" />
              <col className="logs-col-status" />
              <col className="logs-col-model" />
              {columns.effort && <col className="logs-col-effort" />}
              {columns.tokens && <col className="logs-col-tokens" />}
              {columns.rate && <col className="logs-col-rate" />}
              {columns.cost && <col className="logs-col-cost" />}
              {columns.duration && <col className="logs-col-duration" />}
              <col className="logs-col-actions" />
            </colgroup>
            <thead className="sticky top-0 z-10 bg-bg shadow-[inset_0_-1px_0_var(--epx-line)]">
             <tr>
               <th scope="col"><span className="sr-only">{t("logsV2.client")}</span></th>
               <th scope="col">{t("logs.col.time")}</th>
               <th scope="col">{t("logs.col.status")}</th>
               <th scope="col">{t("logs.col.provider")} · {t("logs.col.model")}</th>
               {columns.effort && <th scope="col" className="log-col-effort">{t("logs.col.effort")}</th>}
               {columns.tokens && <th scope="col" className="log-col-tokens text-right!">{t("logs.col.tokens")}</th>}
               {columns.rate && <th scope="col" className="log-col-rate text-right!" title={t("logs.metric.tokPerSecTitle")}>{t("logs.col.tokPerSec")}</th>}
               {columns.cost && <th scope="col" className="log-col-cost text-right!" title={t("logs.metric.estimatedCostTitle")}>{t("logs.col.estimatedCost")}</th>}
               {columns.duration && <th scope="col" className="log-col-duration text-right!">{t("logs.col.duration")}</th>}
               <th scope="col"><span className="sr-only">{t("logs.details")}</span></th>
             </tr>
            </thead>
            <tbody>
              {paddingTop > 0 && (
                <tr aria-hidden="true">
                  <td className="logs-virtual-spacer p-0!" style={{ height: paddingTop }} />
                </tr>
              )}
              {virtualRows.map(virtualRow => {
                const log = filteredLogs[filteredLogs.length - 1 - virtualRow.index];
                const reasoningWire = reasoningWireLabel(log);
                const decodeRate = log.displayMetrics?.decodeTokPerSecond;
                const decodeRateLabels = decodeRateLabelKeys(decodeRate?.kind === "value" ? decodeRate : {});
                const when = formatLogDateParts(log.timestamp, localeTag, serverTimeZone);
                const detailLabel = `${t("logs.details")}: ${log.requestId ?? log.status}`;
                const selected = detail != null && (log === detail || (Boolean(log.requestId) && log.requestId === detail.requestId && log.timestamp === detail.timestamp));
                return (
               <tr
                 key={virtualRow.key}
                 data-index={virtualRow.index}
                 data-selected={selected ? "true" : undefined}
                 ref={rowVirtualizer.measureElement}
                 tabIndex={0}
                 aria-label={detailLabel}
                 className={cn(
                   "group cursor-pointer border-b border-line transition-colors last:border-b-0 hover:bg-accent-soft focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-highlight",
                   selected && "bg-accent-soft",
                 )}
                 onClick={event => {
                   // Opens the detail like the button does; a drag that selected text is a copy, not a click.
                   if ((event.target as HTMLElement).closest("button")) return;
                   if (window.getSelection?.()?.toString()) return;
                   setDetail(log);
                 }}
                 onKeyDown={event => {
                   if (event.key !== "Enter" && event.key !== " ") return;
                   const target = event.target as HTMLElement | null;
                   if (target && target !== event.currentTarget && target.closest("button, a, input, select, textarea")) return;
                   event.preventDefault();
                   setDetail(log);
                 }}
               >
                 <td><LogsClientChip client={log.client} t={t} /></td>
                 <td>
                   <span className="flex flex-col leading-tight">
                     <span className="font-mono text-[13px] whitespace-nowrap text-fg tabular-nums">{when.time}</span>
                     <span className="mt-0.5 text-xs whitespace-nowrap text-fg-subtle tabular-nums">{when.date}</span>
                   </span>
                 </td>
                 <td>
                   <StatusPill status={log.status} outcome={classifyRequestOutcome(log)} label={t(outcomeKey(log))} />
                 </td>
                 <td title={modelTitle(log, t)}>
                   <span className="flex min-w-0 flex-col gap-0.5">
                     <span className="logs-model-primary flex min-w-0">
                       <span className="logs-model-provider inline-flex max-w-full min-w-0 items-center gap-1.5 text-fg-muted">
                         <span className="truncate">{formatProviderDisplayName(log.provider, t)}</span>
                         <span aria-hidden className="logs-model-sep shrink-0 text-fg-subtle">·</span>
                       </span>
                       <span className="block max-w-full min-w-0 truncate font-mono text-[13px] text-fg">{servedModelLabel(log)}</span>
                       {Boolean(log.shadowCallRewrittenFrom || speedLabel(log) || log.protocolTrace) && (
                         <span className="inline-flex max-w-full min-w-0 flex-wrap items-center gap-1">
                           {log.shadowCallRewrittenFrom && (
                             <span className="badge badge-muted max-w-full truncate" title={t("logs.badge.interceptedHelperTitle")}>
                               {t("logs.badge.interceptedHelper", { model: log.shadowCallRewrittenFrom })}
                             </span>
                           )}
                           {speedLabel(log) && <span className="badge badge-amber">{speedLabel(log)}</span>}
                           <ProtocolBadge trace={log.protocolTrace} t={t} />
                         </span>
                       )}
                     </span>
                     <span className="log-reqid block max-w-full truncate font-mono text-xs text-fg-subtle" title={log.requestId}>{log.requestId ?? "-"}</span>
                   </span>
                 </td>
                  {/* The wire field (reasoning_effort=high) stays in the title and the detail
                      dialog; as a second line it repeated the label and, in mono, outgrew the
                      column and painted over the next cell. */}
                  {columns.effort && <td className="mono log-reasoning-cell" title={reasoningWire}>{effortLabel(log)}</td>}
                  {columns.tokens && (
                  <td className="log-col-tokens text-right font-mono tabular-nums" title={tokensTitle(log, t)}>
                    {(() => {
                      const tokenTotal = displayContextTokenTotal(log);
                      const { read, write } = cacheSplit(log);
                      return tokenTotal !== undefined
                        ? (
                            <span className="logs-stack-end">
                              <span>{log.usageStatus === "estimated" ? "~" : ""}{formatTokens(tokenTotal, locale)}</span>
                              {(read !== undefined && read > 0) && (
                                <span className="text-xs leading-tight text-fg-subtle">
                                  c {formatTokens(read, locale)}
                                </span>
                              )}
                              {(write !== undefined && write > 0) && (
                                <span className="text-xs leading-tight text-fg-subtle">
                                  w {formatTokens(write, locale)}
                                </span>
                              )}
                              {(log.usageStatus === "estimated" && read === undefined && write === undefined) && (
                                <span className="text-xs leading-tight text-fg-subtle">
                                  {t(isCursorUsageProvider(log.provider) ? "logs.tokens.noCacheCursor" : "logs.tokens.noCache")}
                                </span>
                              )}
                            </span>
                          )
                        : <span className="font-sans text-fg-subtle">{t(`logs.tokens.${log.usageStatus ?? "unreported"}`)}</span>;
                    })()}
                  </td>
                  )}
                  {columns.rate && (
                  <td className="log-col-rate text-right font-mono tabular-nums">
                    <span className="logs-stack-end max-w-full">
                      <span>{formatTokPerSecond(log.displayMetrics?.tokPerSecond, localeTag)}</span>
                      {/* #4038: decode rate stacked under the end-to-end rate it is easy to mistake
                          for delivery speed. Only rendered when it actually resolved — a row whose
                          decode window was too short shows the e2e rate alone rather than a blank. */}
                      {decodeRate?.kind === "value" && (
                        <span className="logs-stack-end logs-decode-rate max-w-full text-fg-subtle" title={t(decodeRateLabels.detail)}>
                          <span>{formatTokPerSecond(decodeRate, localeTag)}</span>
                          <span className="block max-w-full truncate font-sans text-xs">{t(decodeRateLabels.short)}</span>
                        </span>
                      )}
                    </span>
                  </td>
                  )}
                  {columns.cost && (
                  <td
                    className={cn("log-col-cost text-right tabular-nums", log.displayMetrics?.cost?.kind === "value" ? "font-mono" : "font-sans text-fg-subtle")}
                    title={log.displayMetrics?.cost?.kind === "partial"
                      ? t("logs.cost.partialMissing", { count: log.displayMetrics.cost.unpricedAttempts })
                      : undefined}
                  >
                    {formatEstimatedUsd(log.displayMetrics?.cost, t, localeTag)}
                  </td>
                  )}
                  {columns.duration && (
                    <td className="log-col-duration text-right font-mono whitespace-nowrap text-fg-muted tabular-nums">
                      <span>{log.durationMs}ms</span>
                      {typeof log.firstOutputMs === "number" && Number.isFinite(log.firstOutputMs) && log.firstOutputMs >= 0 && (
                        <span className="block text-xs leading-tight text-fg-subtle tabular-nums">
                          {uxT(locale, "logs.ttftCompact", { ms: Math.round(log.firstOutputMs) })}
                        </span>
                      )}
                    </td>
                  )}
                  <td className="px-1!">
                    <button
                      type="button"
                      className="log-detail-btn ui-v2 inline-grid size-7 cursor-pointer place-items-center rounded-[8px] text-fg-subtle no-underline transition-colors group-hover:text-fg hover:bg-accent-soft focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-highlight"
                      onClick={() => setDetail(log)}
                      aria-label={detailLabel}
                      title={t("logs.details")}
                    >
                      <IconChevron aria-hidden className="size-4" />
                    </button>
                  </td>
                </tr>
                );
              })}
              {paddingBottom > 0 && (
                <tr aria-hidden="true">
                  <td className="logs-virtual-spacer p-0!" style={{ height: paddingBottom }} />
                </tr>
              )}
            </tbody>
          </table>
        </div>
        </div>
      )}
      </section>

      {detail && (() => {
        const detailAscIdx = filteredLogs.findIndex(item => item === detail || (detail.requestId && item.requestId === detail.requestId && item.timestamp === detail.timestamp));
        const visualIdx = detailAscIdx >= 0 ? filteredLogs.length - 1 - detailAscIdx : -1;
        const stepRow = (delta: -1 | 1) => {
          if (visualIdx < 0) return;
          const targetIdx = visualIdx + delta;
          if (targetIdx < 0 || targetIdx >= filteredLogs.length) return;
          const next = filteredLogs[filteredLogs.length - 1 - targetIdx];
          if (next) setDetail(next);
        };
        return (
          <LogDetailDialog
            apiBase={apiBase}
            detail={detail}
            detailInfo={detailInfo}
            localeCode={locale}
            localeTag={localeTag}
            serverTimeZone={serverTimeZone}
            t={t}
            hasPrev={visualIdx > 0}
            hasNext={visualIdx >= 0 && visualIdx < filteredLogs.length - 1}
            onStep={stepRow}
            onClose={() => setDetail(null)}
            onFilterConversation={id => {
              setFilters(prev => ({ ...prev, conversationId: id }));
              setDetail(null);
            }}
            onFilterModel={model => {
              setFilters(prev => ({ ...prev, model }));
              setDetail(null);
            }}
            onReplayInPlayground={onReplayInPlayground}
          />
        );
      })()}
      </div>
    </div>
  );
}
