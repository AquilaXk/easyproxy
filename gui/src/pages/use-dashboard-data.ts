import { classifyDataSurface } from "../data-surface";
import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import { useKeyedClientResource } from "../client-resource";
import { useI18n } from "../i18n/shared";
import { clearSessionListCache, readSessionListCache, writeSessionListCache } from "../session-list-cache";
import {
  PROJECT_CONFIG_DIAGNOSTICS_POLL_MS,
  STARTUP_HEALTH_STALE_RETRY_MS,
  probeNeedsFastRetry,
  mergeStartupProbe,
  seedStartupHealthFromSettings,
  startupDesktopContext,
  type StartupHealthStatus,
} from "../startup-health-ui";
import {
  fetchDashboardModels,
  fetchDashboardOverview,
  fetchDashboardSettings,
  fetchDashboardUsage,
  fetchProjectConfigDiagnostics,
  fetchStartupHealth,
  type DashboardEpochRefs,
} from "./dashboard-core-poll";
import { usageSummary30dResourceKey } from "../usage-summary-resource";
import {
  type DashboardSection,
  type HealthData,
  type ModelInfo,
  type ProjectCodexConfigGroup,
  type ProviderInfo,
  type SettingsData,
  type SyncResult,
  type UsageSummary30d,
  readDashboardSectionFromHash,
  requireJson,
} from "./dashboard-shared";
import { useDashboardUpdate } from "./use-dashboard-update";
import {
  controlsCacheKey,
  useDashboardSidecars,
  type CachedControls,
} from "./use-dashboard-sidecars";
import { useDashboardMultiAgent } from "./use-dashboard-multi-agent";

const OVERVIEW_CACHE_PREFIX = "epx.dash.overview.v1:";
const USAGE_CACHE_PREFIX = "epx.dash.usage30d.v1:";
const STARTUP_CACHE_PREFIX = "epx.dash.startup.v3:";

type CachedOverview = {
  health: HealthData;
  providers: ProviderInfo[];
};

type CodexPreference = "codexAutoStart" | "codexDesktopAuthless" | "codexClientCompaction";
type DashboardSettingsState = {
  settings: SettingsData | null;
  beforeSave: SettingsData | null;
};
type DashboardSettingsAction =
  | { type: "polled"; settings: SettingsData }
  | { type: "save-started"; key: CodexPreference; value: boolean }
  | { type: "save-succeeded"; key: CodexPreference; settings: SettingsData }
  | { type: "save-failed" }
  | { type: "save-finished" }
  | { type: "applied" }
  | { type: "reset"; settings: SettingsData | null };

// Own both server snapshots and the local save/apply transaction. A poll has no
// application receipt and must not overwrite a preference while it is being saved.
function dashboardSettingsReducer(state: DashboardSettingsState, action: DashboardSettingsAction): DashboardSettingsState {
  switch (action.type) {
    case "polled":
      if (state.beforeSave) return state;
      return {
        ...state,
        settings: {
          ...action.settings,
          catalogRefreshPending: state.settings?.catalogRefreshPending === true || action.settings.catalogRefreshPending,
        },
      };
    case "save-started":
      if (!state.settings || state.beforeSave) return state;
      return { beforeSave: state.settings, settings: { ...state.settings, [action.key]: action.value } };
    case "save-succeeded":
      if (!state.settings || !state.beforeSave) return state;
      return {
        ...state,
        settings: {
          ...state.settings,
          [action.key]: action.settings[action.key],
          catalogRefreshPending: action.key === "codexDesktopAuthless" || action.key === "codexClientCompaction"
            ? true
            : state.settings.catalogRefreshPending,
          startupHealth: action.settings.startupHealth ?? state.settings.startupHealth,
        },
      };
    case "save-failed":
      return state.beforeSave ? { ...state, settings: state.beforeSave } : state;
    case "save-finished":
      return { ...state, beforeSave: null };
    case "applied":
      return state.settings ? { ...state, settings: { ...state.settings, catalogRefreshPending: false } } : state;
    case "reset":
      return { settings: action.settings, beforeSave: null };
  }
}

export function groupDashboardModels(models: ModelInfo[]): Array<[string, ModelInfo[]]> {
  const groups = new Map<string, ModelInfo[]>();
  for (const model of models) {
    const rows = groups.get(model.provider);
    if (rows) rows.push(model);
    else groups.set(model.provider, [model]);
  }
  return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b));
}

export function useDashboardData(apiBase: string, refreshEpoch = 0, targetKey?: string) {
  const { locale, t } = useI18n();
  // The hash is the source of truth for the active section (#dashboard, …).
  const [selectedSection, setSelectedSection] = useState<DashboardSection>(readDashboardSectionFromHash);
  const [modelQuery, setModelQuery] = useState("");
  const [expandedProviders, setExpandedProviders] = useState<Set<string>>(new Set());

  const cachedControls = useMemo(
    () => readSessionListCache<CachedControls>(controlsCacheKey(apiBase)),
    [apiBase],
  );
  const cachedOverview = useMemo(
    () => readSessionListCache<CachedOverview>(`${OVERVIEW_CACHE_PREFIX}${apiBase}`),
    [apiBase],
  );
  const cachedUsage = useMemo(
    () => readSessionListCache<UsageSummary30d>(`${USAGE_CACHE_PREFIX}${apiBase}`),
    [apiBase],
  );
  const cachedStartup = useMemo(() => {
    const cached = readSessionListCache<{ status: StartupHealthStatus; desktopManaged: boolean }>(`${STARTUP_CACHE_PREFIX}${apiBase}`);
    return cached && ["native", "protected", "unverified"].includes(cached.status) && typeof cached.desktopManaged === "boolean" ? cached : null;
  }, [apiBase]);

  const [health, setHealth] = useState<HealthData | null>(() => cachedOverview?.health ?? null);
  const [startupHealth, setStartupHealth] = useState<StartupHealthStatus | null>(() => cachedStartup?.status ?? null);
  const [providers, setProviders] = useState<ProviderInfo[]>(() => cachedOverview?.providers ?? []);
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [settingsState, dispatchSettings] = useReducer(dashboardSettingsReducer, {
    settings: cachedControls?.settings ?? null,
    beforeSave: null,
  });
  const { settings } = settingsState;
  const settingsSaving = settingsState.beforeSave !== null;
  const [usage30d, setUsage30d] = useState<UsageSummary30d | null>(() => cachedUsage);
  const [syncing, setSyncing] = useState(false);
  const [syncResult, setSyncResult] = useState<SyncResult | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [projectConfigWarnings, setProjectConfigWarnings] = useState<ProjectCodexConfigGroup[]>([]);
  const [error, setError] = useState(false);

  const [targetOrigin, setTargetOrigin] = useState(apiBase);
  if (targetOrigin !== apiBase) {
    setTargetOrigin(apiBase);
    setHealth(cachedOverview?.health ?? null);
    setStartupHealth(cachedStartup?.status ?? null);
    setProviders(cachedOverview?.providers ?? []);
    setModels([]);
    setModelsLoading(false);
    dispatchSettings({ type: "reset", settings: cachedControls?.settings ?? null });
    setUsage30d(cachedUsage);
    setSyncing(false);
    setSyncResult(null);
    setSyncError(null);
    setProjectConfigWarnings([]);
    setError(false);
  }

  const mountedRef = useRef(true);
  const targetEpochRef = useRef(0);
  const targetAbortRef = useRef<AbortController | null>(null);
  const lifecycle = useMemo(() => ({ mountedRef, targetEpochRef, targetAbortRef }), []);

  const settingsRequestEpochRef = useRef(0);
  const settingsMutationEpochRef = useRef(0);
  const settingsMutationInFlightRef = useRef(false);
  const shadowCallRequestEpochRef = useRef(0);
  const shadowCallMutationEpochRef = useRef(0);
  const shadowCallMutationInFlightRef = useRef(false);
  const settingsEpochRefs = useMemo(() => ({
    settingsRequestEpochRef,
    settingsMutationEpochRef,
    settingsMutationInFlightRef,
  }), []);
  const epochRefs = useMemo<DashboardEpochRefs>(() => ({
    ...settingsEpochRefs,
    shadowCallRequestEpochRef,
    shadowCallMutationEpochRef,
    shadowCallMutationInFlightRef,
  }), [settingsEpochRefs]);

  useLayoutEffect(() => {
    mountedRef.current = true;
    const seq = ++targetEpochRef.current;
    const controller = new AbortController();
    targetAbortRef.current = controller;
    return () => {
      mountedRef.current = false;
      if (targetEpochRef.current === seq) targetEpochRef.current += 1;
      controller.abort();
      if (targetAbortRef.current === controller) targetAbortRef.current = null;
      settingsMutationInFlightRef.current = false;
      shadowCallMutationInFlightRef.current = false;
    };
  }, [apiBase]);

  useEffect(() => {
    const onHash = () => setSelectedSection(readDashboardSectionFromHash());
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  useEffect(() => () => {
    settingsRequestEpochRef.current += 1;
    shadowCallRequestEpochRef.current += 1;
  }, []);

  const startupHealthRef = useRef<StartupHealthStatus | null>(cachedStartup?.status ?? null);
  const startupProbeAuthoritativeRef = useRef(false);
  const startupDesktopRef = useRef(cachedStartup?.desktopManaged === true);
  const startupTargetRef = useRef(apiBase);
  /** Bumped whenever the dedicated startup-health poll commits; core polls ignore older generations. */
  const startupHealthGenerationRef = useRef(0);

  const startupHealthPoll = useKeyedClientResource(
    `dashboard-startup-health:${apiBase}`,
    [apiBase, refreshEpoch],
    (signal) => fetchStartupHealth(apiBase, signal),
    { pollMs: 30_000 },
  );

  useEffect(() => {
    if (startupTargetRef.current === apiBase) return;
    startupTargetRef.current = apiBase;
    startupHealthGenerationRef.current += 1;
    startupHealthRef.current = cachedStartup?.status ?? null;
    startupProbeAuthoritativeRef.current = false;
    startupDesktopRef.current = cachedStartup?.desktopManaged === true;
    setStartupHealth(startupHealthRef.current);
  }, [apiBase, cachedStartup]);

  const startupHealthStale = probeNeedsFastRetry(startupHealthPoll.data);
  const refreshStartupHealth = startupHealthPoll.refresh;
  useEffect(() => {
    if (!startupHealthStale) return;
    const timer = window.setTimeout(() => { void refreshStartupHealth(); }, STARTUP_HEALTH_STALE_RETRY_MS);
    return () => window.clearTimeout(timer);
  }, [startupHealthStale, refreshStartupHealth]);

  // Wave 1: status/uptime/providers must not wait on injection-model / usage.
  const overviewPoll = useKeyedClientResource(
    `dashboard-overview:${apiBase}`,
    [apiBase, refreshEpoch],
    (signal) => fetchDashboardOverview(apiBase, signal),
    { pollMs: 5000 },
  );
  const overviewSurface = classifyDataSurface(overviewPoll, data => data.health === null, true);
  const overviewReady = health !== null || overviewPoll.data !== undefined;

  const settingsPoll = useKeyedClientResource(
    `dashboard-settings:${apiBase}`,
    [apiBase, refreshEpoch],
    async (signal) => {
      const startupHealthGeneration = startupHealthGenerationRef.current;
      const data = await fetchDashboardSettings(apiBase, signal, epochRefs);
      return { ...data, startupHealthGeneration };
    },
    { pollMs: 5000 },
  );

  // Wave 2: heavier peers start after overview commits (or session seed) to cut contention.
  const usagePoll = useKeyedClientResource(
    usageSummary30dResourceKey(apiBase, "all", targetKey),
    [apiBase, refreshEpoch, targetKey],
    (signal) => fetchDashboardUsage(apiBase, signal),
    { enabled: overviewReady, pollMs: 60_000, deadlineMs: 60_000 },
  );

  const diagnosticsPoll = useKeyedClientResource(
    `dashboard-diagnostics:${apiBase}`,
    [apiBase, refreshEpoch],
    (signal) => fetchProjectConfigDiagnostics(apiBase, signal),
    { pollMs: PROJECT_CONFIG_DIAGNOSTICS_POLL_MS, enabled: overviewReady },
  );

  const modelsPoll = useKeyedClientResource(
    `dashboard-models:${apiBase}`,
    [apiBase, error, refreshEpoch],
    (signal) => fetchDashboardModels(apiBase, signal),
    { enabled: overviewReady && !error },
  );

  const sidecars = useDashboardSidecars({
    apiBase,
    refreshEpoch,
    cachedControls,
    models,
    settingsEpochRefs,
    startupHealthGenerationRef,
    lifecycle,
    t,
  });

  const multiAgent = useDashboardMultiAgent({
    apiBase,
    refreshEpoch,
    overviewReady,
    lifecycle,
    t,
  });

  const update = useDashboardUpdate(apiBase, health, lifecycle);

  /* oxlint-disable react/react-compiler -- mirror client-resource snapshots into mutable dashboard UI state that handlers also update */
  /* eslint-disable react-hooks/set-state-in-effect -- mirror client-resource snapshots into mutable dashboard UI state that handlers also update */
  useEffect(() => {
    if (startupHealthPoll.data !== undefined) {
      const probe = startupHealthPoll.data;
      startupHealthGenerationRef.current += 1;
      const mapped = mergeStartupProbe(probe, startupDesktopRef.current);
      setStartupHealth(mapped.status);
      startupHealthRef.current = mapped.status;
      startupProbeAuthoritativeRef.current = probe.status !== "error";
      startupDesktopRef.current = mapped.desktopManaged;
      if (probe.status !== "error" && probe.status !== "at-risk" && !probe.stale) {
        writeSessionListCache(`${STARTUP_CACHE_PREFIX}${apiBase}`, mapped);
      } else clearSessionListCache(`${STARTUP_CACHE_PREFIX}${apiBase}`);
    }
  }, [startupHealthPoll.data, apiBase]);

  useEffect(() => {
    const data = overviewPoll.data;
    if (!data) return;
    if (data.health) {
      setHealth(data.health);
      setProviders(data.providers);
      writeSessionListCache(`${OVERVIEW_CACHE_PREFIX}${apiBase}`, {
        health: data.health,
        providers: data.providers,
      });
    }
    setError(data.error);
  }, [overviewPoll.data, apiBase]);

  useEffect(() => {
    const data = settingsPoll.data;
    if (!data) return;
    if (data.settings !== undefined) {
      dispatchSettings({ type: "polled", settings: data.settings });
    }
    if (
      data.startupHealthSeed !== undefined
      && data.startupHealthGeneration === startupHealthGenerationRef.current
    ) {
      const previous = startupHealthRef.current;
      const merged = seedStartupHealthFromSettings(previous, data.startupHealthSeed, startupProbeAuthoritativeRef.current);
      setStartupHealth(merged);
      startupHealthRef.current = merged;
      if (data.startupHealthSeed && !startupProbeAuthoritativeRef.current && (!data.startupHealthSeed.diagnosticStale || data.startupHealthSeed.routingKind === "easyproxy-local")) startupDesktopRef.current = startupDesktopContext(data.startupHealthSeed);
      if (merged && merged !== "at-risk" && merged !== "error" && !data.startupHealthSeed?.diagnosticStale) writeSessionListCache(`${STARTUP_CACHE_PREFIX}${apiBase}`, { status: merged, desktopManaged: startupDesktopRef.current });
      else if (merged === "at-risk" || merged === "error") clearSessionListCache(`${STARTUP_CACHE_PREFIX}${apiBase}`);
    }
  }, [settingsPoll.data, apiBase]);

  useEffect(() => {
    if (!settings) return;
    const prev = readSessionListCache<CachedControls>(controlsCacheKey(apiBase)) ?? {};
    writeSessionListCache(controlsCacheKey(apiBase), { ...prev, settings });
  }, [settings, apiBase]);

  useEffect(() => {
    if (usagePoll.data !== undefined) {
      setUsage30d(usagePoll.data);
      writeSessionListCache(`${USAGE_CACHE_PREFIX}${apiBase}`, usagePoll.data);
    }
  }, [usagePoll.data, apiBase]);

  useEffect(() => {
    if (diagnosticsPoll.data) setProjectConfigWarnings(diagnosticsPoll.data);
  }, [diagnosticsPoll.data]);

  useEffect(() => {
    if (modelsPoll.data) setModels(modelsPoll.data);
    setModelsLoading(modelsPoll.loading);
  }, [modelsPoll.data, modelsPoll.loading]);
  /* eslint-enable react-hooks/set-state-in-effect */
  /* oxlint-enable react/react-compiler */

  const grouped = useMemo(() => groupDashboardModels(models), [models]);
  const filteredGroups = useMemo(() => {
    const q = modelQuery.trim().toLowerCase();
    if (!q) return grouped;
    const out: Array<[string, ModelInfo[]]> = [];
    for (const [provider, rows] of grouped) {
      const hits = rows.filter(m => m.id.toLowerCase().includes(q) || provider.toLowerCase().includes(q));
      if (hits.length > 0) out.push([provider, hits]);
    }
    return out;
  }, [grouped, modelQuery]);

  const clearSyncFeedback = useCallback(() => {
    setSyncResult(null);
    setSyncError(null);
  }, []);

  const runSync = async () => {
    if (syncing) return;
    const targetBase = apiBase;
    const epoch = targetEpochRef.current;
    const signal = targetAbortRef.current?.signal;
    const alive = () => mountedRef.current && targetEpochRef.current === epoch && !signal?.aborted;
    setSyncing(true);
    setSyncResult(null);
    setSyncError(null);
    try {
      const res = await fetch(`${targetBase}/api/sync`, { method: "POST", signal });
      if (!alive()) return;
      const data = await requireJson<SyncResult & { projectConfigGrouped?: ProjectCodexConfigGroup[] }>(res, "sync failed");
      if (!alive()) return;
      setSyncResult(data);
      if (data.ok && data.status === "applied") {
        dispatchSettings({ type: "applied" });
        sidecars.clearSidecarCodexApply();
      }
      if (data.projectConfigGrouped) setProjectConfigWarnings(data.projectConfigGrouped);
    } catch (err) {
      if (!alive()) return;
      setSyncError(err instanceof Error ? err.message : String(err));
    } finally {
      if (alive()) setSyncing(false);
    }
  };

  const toggleCodexSetting = async (key: CodexPreference) => {
    if (!settings || settingsSaving || syncing) return;
    const targetBase = apiBase;
    const epoch = targetEpochRef.current;
    const signal = targetAbortRef.current?.signal;
    const alive = () => mountedRef.current && targetEpochRef.current === epoch && !signal?.aborted;
    const next = !(settings[key] ?? (key === "codexAutoStart"));
    settingsMutationInFlightRef.current = true;
    dispatchSettings({ type: "save-started", key, value: next });
    try {
      const res = await fetch(`${targetBase}/api/settings`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ [key]: next }),
        signal,
      });
      if (!alive()) return;
      const data = await requireJson<SettingsData>(res, "save failed");
      if (!alive()) return;
      settingsMutationEpochRef.current += 1;
      dispatchSettings({ type: "save-succeeded", key, settings: data });
      if (key === "codexDesktopAuthless" || key === "codexClientCompaction") await runSync();
    } catch {
      if (!alive()) return;
      dispatchSettings({ type: "save-failed" });
      setError(true);
    } finally {
      if (alive()) {
        settingsMutationInFlightRef.current = false;
        dispatchSettings({ type: "save-finished" });
      }
    }
  };

  const toggleCodexAutoStart = () => toggleCodexSetting("codexAutoStart");
  const toggleCodexDesktopAuthless = () => toggleCodexSetting("codexDesktopAuthless");
  const toggleCodexClientCompaction = () => toggleCodexSetting("codexClientCompaction");

  return {
    apiBase,
    locale, t,
    selectedSection, setSelectedSection,
    modelQuery, setModelQuery,
    expandedProviders, setExpandedProviders,
    health, startupHealth, providers, models, settings, usage30d,
    usageLoading: usagePoll.loading && !usage30d,
    healthLoading: overviewPoll.loading && !health,
    modelsLoading, settingsSaving, syncing,
    syncResult, syncError, projectConfigWarnings,
    error: error || overviewSurface.showError,
    connectionFailure: overviewPoll.data?.failure ?? (overviewSurface.showError ? "unavailable" : undefined),
    refreshDashboard: overviewPoll.refresh,
    filteredGroups,
    toggleCodexAutoStart, toggleCodexDesktopAuthless, toggleCodexClientCompaction,
    runSync, clearSyncFeedback,
    ...sidecars,
    ...multiAgent,
    ...update,
  };
}
