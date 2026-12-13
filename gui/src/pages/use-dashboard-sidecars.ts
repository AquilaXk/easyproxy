import { useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import { useKeyedClientResource } from "../client-resource";
import type { TFn } from "../i18n/shared";
import { readSessionListCache, writeSessionListCache } from "../session-list-cache";
import { fetchDashboardSidecars, type DashboardEpochRefs } from "./dashboard-core-poll";
import {
  type ModelInfo,
  type SettingsData,
  type ShadowCallData,
  type SidecarCodexApply,
  type SidecarData,
  type SidecarPatch,
  mergeSidecarSetting,
  nextSidecarCodexApply,
  requireJson,
  sidecarPatchForSave,
  useModalDialog,
  visionModelOptions,
  webSearchModelOptionsForPicker,
} from "./dashboard-shared";
import { shadowCallSaveErrorKey } from "./models-shared";
import type { DashboardTargetLifecycleRefs } from "./use-dashboard-update";

export const CONTROLS_CACHE_PREFIX = "epx.dash.controls.v1:";

export type CachedControls = {
  settings?: SettingsData | null;
  sidecar?: SidecarData | null;
  shadowCall?: ShadowCallData | null;
};

export function controlsCacheKey(apiBase: string): string {
  return `${CONTROLS_CACHE_PREFIX}${apiBase}`;
}

interface DashboardSidecarsState {
  origin: string;
  sidecar: SidecarData | null;
  shadowCall: ShadowCallData | null;
  sidecarSaving: boolean;
  sidecarCodexApply: SidecarCodexApply | undefined;
  shadowCallSaving: boolean;
  shadowCallError: string | null;
}

type DashboardSidecarsAction =
  | { type: "reset-origin"; origin: string; cached: CachedControls | null }
  | { type: "polled"; sidecar: SidecarData | null; shadowCall: ShadowCallData | null | undefined }
  | { type: "sidecar-save-start"; optimistic: SidecarData }
  | { type: "sidecar-save-ok"; sidecar: SidecarData; codexWebSearch: SidecarData["codexWebSearch"] }
  | { type: "sidecar-save-fail"; previous: SidecarData }
  | { type: "sidecar-save-done" }
  | { type: "clear-codex-apply" }
  | { type: "shadow-save-start"; optimistic: ShadowCallData }
  | { type: "shadow-save-fail"; previous: ShadowCallData; error: string }
  | { type: "shadow-save-done" };

function initSidecarsState(origin: string, cached: CachedControls | null): DashboardSidecarsState {
  return {
    origin,
    sidecar: cached?.sidecar ?? null,
    shadowCall: cached?.shadowCall ?? null,
    sidecarSaving: false,
    sidecarCodexApply: undefined,
    shadowCallSaving: false,
    shadowCallError: null,
  };
}

function dashboardSidecarsReducer(
  state: DashboardSidecarsState,
  action: DashboardSidecarsAction,
): DashboardSidecarsState {
  switch (action.type) {
    case "reset-origin":
      return initSidecarsState(action.origin, action.cached);
    case "polled":
      return {
        ...state,
        sidecar: action.sidecar,
        shadowCall: action.shadowCall !== undefined ? action.shadowCall : state.shadowCall,
      };
    case "sidecar-save-start":
      return { ...state, sidecarSaving: true, sidecar: action.optimistic };
    case "sidecar-save-ok":
      return {
        ...state,
        sidecar: action.sidecar,
        sidecarCodexApply: nextSidecarCodexApply(state.sidecarCodexApply, action.codexWebSearch),
      };
    case "sidecar-save-fail":
      return { ...state, sidecar: action.previous };
    case "sidecar-save-done":
      return { ...state, sidecarSaving: false };
    case "clear-codex-apply":
      return { ...state, sidecarCodexApply: undefined };
    case "shadow-save-start":
      return { ...state, shadowCallSaving: true, shadowCallError: null, shadowCall: action.optimistic };
    case "shadow-save-fail":
      return { ...state, shadowCall: action.previous, shadowCallError: action.error };
    case "shadow-save-done":
      return { ...state, shadowCallSaving: false };
  }
}

export function useDashboardSidecars(params: {
  apiBase: string;
  refreshEpoch: number;
  cachedControls: CachedControls | null;
  models: ModelInfo[];
  settingsEpochRefs: Pick<DashboardEpochRefs, "settingsRequestEpochRef" | "settingsMutationEpochRef" | "settingsMutationInFlightRef">;
  startupHealthGenerationRef: { current: number };
  lifecycle: DashboardTargetLifecycleRefs;
  t: TFn;
}) {
  const {
    apiBase,
    refreshEpoch,
    cachedControls,
    models,
    settingsEpochRefs,
    startupHealthGenerationRef,
    lifecycle,
    t,
  } = params;

  const shadowCallRequestEpochRef = useRef(0);
  const shadowCallMutationEpochRef = useRef(0);
  const shadowCallMutationInFlightRef = useRef(false);
  const epochRefs = useMemo<DashboardEpochRefs>(() => ({
    ...settingsEpochRefs,
    shadowCallRequestEpochRef,
    shadowCallMutationEpochRef,
    shadowCallMutationInFlightRef,
  }), [settingsEpochRefs]);

  useLayoutEffect(() => () => {
    shadowCallMutationInFlightRef.current = false;
  }, [apiBase]);

  useEffect(() => () => {
    shadowCallRequestEpochRef.current += 1;
  }, []);

  const [state, dispatch] = useReducer(
    dashboardSidecarsReducer,
    { origin: apiBase, cached: cachedControls },
    ({ origin, cached }) => initSidecarsState(origin, cached),
  );
  if (state.origin !== apiBase) {
    dispatch({ type: "reset-origin", origin: apiBase, cached: cachedControls });
  }

  const [shadowCallHelpOpen, setShadowCallHelpOpen] = useState(false);
  const shadowCallHelpTriggerRef = useRef<HTMLButtonElement>(null);
  const shadowCallHelpDialogRef = useModalDialog(shadowCallHelpOpen, shadowCallHelpTriggerRef);

  const sidecarPoll = useKeyedClientResource(
    `dashboard-sidecars:${apiBase}`,
    [apiBase, refreshEpoch],
    async (signal) => {
      const startupHealthGeneration = startupHealthGenerationRef.current;
      const data = await fetchDashboardSidecars(apiBase, signal, epochRefs);
      return { ...data, startupHealthGeneration };
    },
    { pollMs: 5000 },
  );

  /* oxlint-disable react/react-compiler -- mirror sidecar poll snapshot into reducer state */
  useEffect(() => {
    const data = sidecarPoll.data;
    if (!data) return;
    dispatch({ type: "polled", sidecar: data.sidecar, shadowCall: data.shadowCall });
    const prev = readSessionListCache<CachedControls>(controlsCacheKey(apiBase)) ?? {};
    writeSessionListCache(controlsCacheKey(apiBase), {
      ...prev,
      sidecar: data.sidecar,
      ...(data.shadowCall !== undefined ? { shadowCall: data.shadowCall } : {}),
    });
  }, [sidecarPoll.data, apiBase]);
  /* oxlint-enable react/react-compiler */

  const sidecarModels = useMemo(() => {
    const webBackend = state.sidecar?.webSearch?.backend;
    return webSearchModelOptionsForPicker(
      state.sidecar?.webSearchModels,
      models,
      state.sidecar?.webSearch?.model,
      webBackend === "routed" ? undefined : webBackend,
    );
  }, [models, state.sidecar?.webSearchModels, state.sidecar?.webSearch]);

  const visionModels = useMemo(
    () => visionModelOptions(state.sidecar?.visionModels, models, state.sidecar?.vision?.model, state.sidecar?.vision?.backend),
    [state.sidecar?.visionModels, models, state.sidecar?.vision],
  );

  const saveSidecar = async (patch: SidecarPatch) => {
    if (!state.sidecar || state.sidecarSaving) return;
    const targetBase = apiBase;
    const epoch = lifecycle.targetEpochRef.current;
    const signal = lifecycle.targetAbortRef.current?.signal;
    const alive = () => lifecycle.mountedRef.current && lifecycle.targetEpochRef.current === epoch && !signal?.aborted;
    patch = sidecarPatchForSave(state.sidecar, patch);
    const previous = state.sidecar;
    const next: SidecarData = {
      webSearch: mergeSidecarSetting(state.sidecar.webSearch, patch.webSearch),
      vision: mergeSidecarSetting(state.sidecar.vision, patch.vision),
      ...(state.sidecar.visionModels ? { visionModels: state.sidecar.visionModels } : {}),
      ...(state.sidecar.webSearchModels ? { webSearchModels: state.sidecar.webSearchModels } : {}),
    };
    dispatch({ type: "sidecar-save-start", optimistic: next });
    try {
      const res = await fetch(`${targetBase}/api/sidecar-settings`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch),
        signal,
      });
      if (!alive()) return;
      const data = await requireJson<SidecarData>(res, "save failed");
      if (!alive()) return;
      const saved: SidecarData = {
        webSearch: data.webSearch,
        vision: data.vision,
        ...(data.visionModels ? { visionModels: data.visionModels } : {}),
        ...(data.webSearchModels ? { webSearchModels: data.webSearchModels } : {}),
      };
      dispatch({ type: "sidecar-save-ok", sidecar: saved, codexWebSearch: data.codexWebSearch });
      const prev = readSessionListCache<CachedControls>(controlsCacheKey(targetBase)) ?? {};
      writeSessionListCache(controlsCacheKey(targetBase), { ...prev, sidecar: saved });
    } catch {
      if (alive()) dispatch({ type: "sidecar-save-fail", previous });
    } finally {
      if (alive()) dispatch({ type: "sidecar-save-done" });
    }
  };

  async function saveShadowCall(patch: Partial<ShadowCallData>) {
    if (!state.shadowCall || state.shadowCallSaving) return;
    const targetBase = apiBase;
    const epoch = lifecycle.targetEpochRef.current;
    const signal = lifecycle.targetAbortRef.current?.signal;
    const alive = () => lifecycle.mountedRef.current && lifecycle.targetEpochRef.current === epoch && !signal?.aborted;
    const previous = state.shadowCall;
    const updated = { ...state.shadowCall, ...patch };
    shadowCallMutationInFlightRef.current = true;
    dispatch({ type: "shadow-save-start", optimistic: updated });
    try {
      const res = await fetch(`${targetBase}/api/shadow-call-settings`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch),
        signal,
      });
      if (!alive()) return;
      if (!res.ok) {
        const body = await res.json().catch(() => null) as { code?: unknown } | null;
        if (!alive()) return;
        dispatch({ type: "shadow-save-fail", previous, error: t(shadowCallSaveErrorKey(body?.code)) });
        return;
      }
      shadowCallMutationEpochRef.current += 1;
    } catch {
      if (!alive()) return;
      dispatch({ type: "shadow-save-fail", previous, error: t("models.networkError") });
    } finally {
      if (alive()) {
        shadowCallMutationInFlightRef.current = false;
        dispatch({ type: "shadow-save-done" });
      }
    }
  }

  const clearSidecarCodexApply = () => dispatch({ type: "clear-codex-apply" });

  return {
    sidecar: state.sidecar,
    shadowCall: state.shadowCall,
    sidecarSaving: state.sidecarSaving,
    sidecarCodexApply: state.sidecarCodexApply,
    shadowCallSaving: state.shadowCallSaving,
    shadowCallError: state.shadowCallError,
    shadowCallHelpOpen,
    setShadowCallHelpOpen,
    shadowCallHelpTriggerRef,
    shadowCallHelpDialogRef,
    sidecarModels,
    visionModels,
    saveSidecar,
    saveShadowCall,
    clearSidecarCodexApply,
  };
}
