import { useEffect, useMemo, useReducer, useRef, useState } from "react";
import { useKeyedClientResource } from "../client-resource";
import type { TFn } from "../i18n/shared";
import { readSessionListCache, writeSessionListCache } from "../session-list-cache";
import {
  fetchDashboardMaMode,
  fetchDashboardMultiAgent,
  normalizeInjectionSelection,
} from "./dashboard-core-poll";
import { confirmsPlaintextV2Mode } from "../subagent-surface";
import type { SubagentSurfaceAdvisory, SubagentSurfaceMode } from "../subagent-surface";
import { requireJson, useModalDialog } from "./dashboard-shared";
import type { DashboardTargetLifecycleRefs } from "./use-dashboard-update";

const MA_MODE_CACHE_PREFIX = "epx.dash.maMode.v1:";
type MaMode = SubagentSurfaceMode;

interface InjectionOption {
  provider: string;
  model: string;
  namespaced: string;
}

interface MultiAgentState {
  origin: string;
  maMode: MaMode;
  maBusy: boolean;
  maError: string | null;
  injectionModel: string;
  injectionEffort: string;
  injectionEfforts: string[];
  injectionAvailable: InjectionOption[];
  injectionSaving: boolean;
  multiAgentGuidanceEnabled: boolean;
  syncCodexSubagentDefaults: boolean;
  effortCap: string;
  subagentEffortCap: string;
  effortCapSaving: boolean;
}

type MultiAgentAction =
  | { type: "reset-origin"; origin: string; cachedMaMode: MaMode | null }
  | { type: "set-ma-mode"; mode: MaMode }
  | { type: "set-ma-busy"; busy: boolean }
  | { type: "set-ma-error"; error: string | null }
  | { type: "polled-multi-agent"; data: Awaited<ReturnType<typeof fetchDashboardMultiAgent>> }
  | { type: "set-injection-saving"; saving: boolean }
  | {
      type: "injection-saved";
      normalized: ReturnType<typeof normalizeInjectionSelection>;
      efforts?: string[];
      available?: InjectionOption[];
    }
  | { type: "set-effort-cap"; value: string }
  | { type: "set-subagent-effort-cap"; value: string }
  | { type: "set-effort-cap-saving"; saving: boolean };

function initMultiAgentState(origin: string, cachedMaMode: MaMode | null): MultiAgentState {
  return {
    origin,
    maMode: cachedMaMode ?? "default",
    maBusy: false,
    maError: null,
    injectionModel: "",
    injectionEffort: "",
    injectionEfforts: [],
    injectionAvailable: [],
    injectionSaving: false,
    multiAgentGuidanceEnabled: true,
    syncCodexSubagentDefaults: false,
    effortCap: "",
    subagentEffortCap: "",
    effortCapSaving: false,
  };
}

function multiAgentReducer(state: MultiAgentState, action: MultiAgentAction): MultiAgentState {
  switch (action.type) {
    case "reset-origin":
      return initMultiAgentState(action.origin, action.cachedMaMode);
    case "set-ma-mode":
      return { ...state, maMode: action.mode };
    case "set-ma-busy":
      return { ...state, maBusy: action.busy };
    case "set-ma-error":
      return { ...state, maError: action.error };
    case "polled-multi-agent": {
      const next = { ...state };
      if (action.data.injection) {
        next.multiAgentGuidanceEnabled = action.data.injection.multiAgentGuidanceEnabled;
        next.syncCodexSubagentDefaults = action.data.injection.syncCodexSubagentDefaults;
        next.injectionModel = action.data.injection.injectionModel;
        next.injectionEffort = action.data.injection.injectionEffort;
        next.injectionEfforts = action.data.injection.injectionEfforts;
        next.injectionAvailable = action.data.injection.injectionAvailable;
      }
      if (action.data.effortCaps) {
        next.effortCap = action.data.effortCaps.effortCap;
        next.subagentEffortCap = action.data.effortCaps.subagentEffortCap;
      }
      return next;
    }
    case "set-injection-saving":
      return { ...state, injectionSaving: action.saving };
    case "injection-saved":
      return {
        ...state,
        multiAgentGuidanceEnabled: action.normalized.multiAgentGuidanceEnabled,
        syncCodexSubagentDefaults: action.normalized.syncCodexSubagentDefaults,
        injectionModel: action.normalized.injectionModel,
        injectionEffort: action.normalized.injectionEffort,
        injectionEfforts: action.efforts ?? state.injectionEfforts,
        injectionAvailable: action.available ?? state.injectionAvailable,
      };
    case "set-effort-cap":
      return { ...state, effortCap: action.value };
    case "set-subagent-effort-cap":
      return { ...state, subagentEffortCap: action.value };
    case "set-effort-cap-saving":
      return { ...state, effortCapSaving: action.saving };
  }
}

export function useDashboardMultiAgent(params: {
  apiBase: string;
  refreshEpoch: number;
  overviewReady: boolean;
  lifecycle: DashboardTargetLifecycleRefs;
  t: TFn;
}) {
  const { apiBase, refreshEpoch, overviewReady, lifecycle, t } = params;

  const cachedMaMode = useMemo(
    () => readSessionListCache<MaMode>(`${MA_MODE_CACHE_PREFIX}${apiBase}`),
    [apiBase],
  );

  const [state, dispatch] = useReducer(
    multiAgentReducer,
    { origin: apiBase, cachedMaMode },
    ({ origin, cachedMaMode: cached }) => initMultiAgentState(origin, cached),
  );
  if (state.origin !== apiBase) {
    dispatch({ type: "reset-origin", origin: apiBase, cachedMaMode });
  }

  // Endpoint-tagged advisory & staged mode state so endpoint switches clear without effect cascades.
  const [maAdvisoryState, setMaAdvisoryState] = useState<{ advisory: SubagentSurfaceAdvisory | null; apiBase: string } | null>(null);
  const [maAdvisoryAnsweredFor, setMaAdvisoryAnsweredFor] = useState<string | null>(null);
  const [pendingMaModeState, setPendingMaModeState] = useState<{ mode: Exclude<MaMode, "v1">; apiBase: string } | null>(null);
  const maAdvisory = maAdvisoryState?.apiBase === apiBase ? maAdvisoryState.advisory : null;
  const maAdvisoryAnswered = maAdvisoryAnsweredFor === apiBase;
  const pendingMaMode = pendingMaModeState?.apiBase === apiBase ? pendingMaModeState.mode : null;
  const [maPlaintextSupportState, setMaPlaintextSupportState] = useState<{ supports: boolean; apiBase: string } | null>(null);
  const [maHelpOpen, setMaHelpOpen] = useState(false);
  const [effortCapHelpOpen, setEffortCapHelpOpen] = useState(false);

  const effortCapHelpTriggerRef = useRef<HTMLButtonElement>(null);
  const maHelpTriggerRef = useRef<HTMLButtonElement>(null);
  const effortCapHelpDialogRef = useModalDialog(effortCapHelpOpen, effortCapHelpTriggerRef);
  const maHelpDialogRef = useModalDialog(maHelpOpen, maHelpTriggerRef);

  const maModePoll = useKeyedClientResource(
    `dashboard-ma-mode:${apiBase}`,
    [apiBase, refreshEpoch],
    (signal) => fetchDashboardMaMode(apiBase, signal),
    { pollMs: 5000 },
  );

  const multiAgentPoll = useKeyedClientResource(
    `dashboard-multi-agent:${apiBase}`,
    [apiBase, refreshEpoch],
    (signal) => fetchDashboardMultiAgent(apiBase, signal),
    { pollMs: 5000, enabled: overviewReady },
  );

  /* oxlint-disable react/react-compiler -- mirror client-resource snapshots into reducer/endpoint state */
  useEffect(() => {
    if (maModePoll.data === undefined) return;
    dispatch({ type: "set-ma-mode", mode: maModePoll.data.maMode });
    setMaAdvisoryState({ advisory: maModePoll.data.advisory ?? null, apiBase });
    setMaPlaintextSupportState({ supports: maModePoll.data.supportsPlaintextV2, apiBase });
    writeSessionListCache(`${MA_MODE_CACHE_PREFIX}${apiBase}`, maModePoll.data.maMode);
  }, [maModePoll.data, apiBase]);

  useEffect(() => {
    const data = multiAgentPoll.data;
    if (!data) return;
    dispatch({ type: "polled-multi-agent", data });
  }, [multiAgentPoll.data]);
  /* oxlint-enable react/react-compiler */

  const maSupportsPlaintextV2 =
    maPlaintextSupportState?.apiBase === apiBase && maPlaintextSupportState.supports === true;
  const maModeResolved = maModePoll.data !== undefined || cachedMaMode !== null;

  const writeMaMode = async (
    mode: MaMode,
    acknowledgeAdvisory = false,
    acknowledgePlaintext = false,
  ) => {
    const targetBase = apiBase;
    const epoch = lifecycle.targetEpochRef.current;
    const signal = lifecycle.targetAbortRef.current?.signal;
    const alive = () => lifecycle.mountedRef.current && lifecycle.targetEpochRef.current === epoch && !signal?.aborted;
    dispatch({ type: "set-ma-busy", busy: true });
    dispatch({ type: "set-ma-error", error: null });
    try {
      const payload: {
        multiAgentMode: MaMode;
        multiAgentSurfaceAdvisoryAcknowledged?: true;
        plaintextAgentMessagesAcknowledged?: true;
      } = { multiAgentMode: mode };
      if (acknowledgeAdvisory) payload.multiAgentSurfaceAdvisoryAcknowledged = true;
      if (acknowledgePlaintext) payload.plaintextAgentMessagesAcknowledged = true;
      const r = await fetch(`${targetBase}/api/v2`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal,
      });
      if (!alive()) return;
      if (r.ok) {
        if (mode === "v2-plaintext") {
          let confirmed = false;
          try { confirmed = confirmsPlaintextV2Mode(await r.json()); } catch { /* unreadable receipt */ }
          if (!alive()) return;
          if (!confirmed) { dispatch({ type: "set-ma-error", error: t("models.saveFailed") }); return; }
          setMaPlaintextSupportState({ supports: true, apiBase: targetBase });
        }
        dispatch({ type: "set-ma-mode", mode });
        if (acknowledgeAdvisory) setMaAdvisoryAnsweredFor(targetBase);
        writeSessionListCache(`${MA_MODE_CACHE_PREFIX}${targetBase}`, mode);
      } else {
        let message = t("dash.maSwitchFailed", { status: String(r.status) });
        try {
          const body = await r.json() as { error?: string; message?: string };
          message = (typeof body.error === "string" && body.error) || (typeof body.message === "string" && body.message) || message;
        } catch { /* non-JSON error body */ }
        if (!alive()) return;
        dispatch({ type: "set-ma-error", error: message });
      }
    } catch (e) {
      if (alive()) dispatch({ type: "set-ma-error", error: e instanceof Error ? e.message : t("dash.maNetworkError") });
    } finally {
      if (alive()) dispatch({ type: "set-ma-busy", busy: false });
    }
  };

  const switchMaMode = async (mode: MaMode) => {
    if (state.maBusy || state.maMode === mode) return;
    if (mode !== "v1") { setPendingMaModeState({ mode, apiBase }); return; }
    await writeMaMode("v1");
  };

  const acknowledgeMaAdvisory = async () => {
    const targetBase = apiBase;
    const epoch = lifecycle.targetEpochRef.current;
    const signal = lifecycle.targetAbortRef.current?.signal;
    const alive = () => lifecycle.mountedRef.current && lifecycle.targetEpochRef.current === epoch && !signal?.aborted;
    setMaAdvisoryAnsweredFor(targetBase);
    try {
      const r = await fetch(`${targetBase}/api/v2`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ multiAgentSurfaceAdvisoryAcknowledged: true }),
        signal,
      });
      if (!alive()) return;
      if (!r.ok) dispatch({ type: "set-ma-error", error: t("dash.maSwitchFailed", { status: String(r.status) }) });
    } catch (e) {
      if (alive()) dispatch({ type: "set-ma-error", error: e instanceof Error ? e.message : t("dash.maNetworkError") });
    }
  };

  const keepMaMode = async () => {
    const pending = pendingMaMode;
    setPendingMaModeState(null);
    if (pending === "v2-plaintext") { await writeMaMode(pending, false, true); return; }
    if (pending) { await writeMaMode(pending, true); return; }
    await acknowledgeMaAdvisory();
  };

  const chooseMaV1 = async () => {
    setPendingMaModeState(null);
    if (state.maMode === "v1") { await acknowledgeMaAdvisory(); return; }
    await writeMaMode("v1", true);
  };

  const dismissMaSurfaceDialog = () => {
    if (pendingMaMode) { setPendingMaModeState(null); return; }
    setMaAdvisoryAnsweredFor(apiBase);
  };

  const maAdvisoryOpen = !pendingMaMode && !maAdvisoryAnswered && maAdvisory?.required === true;

  const saveInjection = async (patch: {
    multiAgentGuidanceEnabled?: boolean;
    syncCodexSubagentDefaults?: boolean;
    model?: string | null;
    effort?: string | null;
  }) => {
    if (state.injectionSaving) return;
    const targetBase = apiBase;
    const epoch = lifecycle.targetEpochRef.current;
    const signal = lifecycle.targetAbortRef.current?.signal;
    const alive = () => lifecycle.mountedRef.current && lifecycle.targetEpochRef.current === epoch && !signal?.aborted;
    dispatch({ type: "set-injection-saving", saving: true });
    try {
      const res = await fetch(`${targetBase}/api/injection-model`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch),
        signal,
      });
      if (!alive()) return;
      if (!res.ok) throw new Error("injection save failed");
      const getRes = await fetch(`${targetBase}/api/injection-model`, { signal });
      if (!alive()) return;
      const data = await requireJson<{
        multiAgentGuidanceEnabled?: boolean;
        syncCodexSubagentDefaults?: boolean;
        model?: string | null;
        effort?: string | null;
        efforts?: string[];
        available?: InjectionOption[];
      }>(getRes);
      if (!alive()) return;
      dispatch({
        type: "injection-saved",
        normalized: normalizeInjectionSelection(data),
        efforts: Array.isArray(data.efforts) ? data.efforts : undefined,
        available: Array.isArray(data.available) ? data.available : undefined,
      });
    } catch { /* keep the last committed UI state */ }
    finally {
      if (alive()) dispatch({ type: "set-injection-saving", saving: false });
    }
  };

  const setEffortCap = (value: string) => dispatch({ type: "set-effort-cap", value });
  const setSubagentEffortCap = (value: string) => dispatch({ type: "set-subagent-effort-cap", value });
  const setEffortCapSaving = (saving: boolean) => dispatch({ type: "set-effort-cap-saving", saving });

  return {
    maMode: state.maMode,
    maModeResolved,
    maBusy: state.maBusy,
    maError: state.maError,
    maSupportsPlaintextV2,
    maAdvisory,
    maAdvisoryOpen,
    pendingMaMode,
    keepMaMode,
    chooseMaV1,
    dismissMaSurfaceDialog,
    switchMaMode,
    maHelpOpen,
    setMaHelpOpen,
    maHelpTriggerRef,
    maHelpDialogRef,
    effortCapHelpOpen,
    setEffortCapHelpOpen,
    effortCapHelpTriggerRef,
    effortCapHelpDialogRef,
    injectionModel: state.injectionModel,
    injectionEffort: state.injectionEffort,
    injectionEfforts: state.injectionEfforts,
    injectionAvailable: state.injectionAvailable,
    injectionSaving: state.injectionSaving,
    multiAgentGuidanceEnabled: state.multiAgentGuidanceEnabled,
    syncCodexSubagentDefaults: state.syncCodexSubagentDefaults,
    saveInjection,
    effortCap: state.effortCap,
    subagentEffortCap: state.subagentEffortCap,
    effortCapSaving: state.effortCapSaving,
    setEffortCap,
    setSubagentEffortCap,
    setEffortCapSaving,
  };
}
