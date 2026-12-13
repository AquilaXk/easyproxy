import { useEffect, useLayoutEffect, useReducer, useRef } from "react";
import { useKeyedClientResource } from "../client-resource";
import { replaceHash } from "../hash-routing";
import { openDesktopUpdatePage } from "../lib/desktop-shell";
import {
  type HealthData,
  type UpdateChannel,
  type UpdateCheckData,
  type UpdateJob,
  UPDATE_CHECK_MAX_AUTO_RETRIES,
  UPDATE_CHECK_RETRY_BASE_MS,
  defaultUpdateChannel,
  hashRequestsUpdateDialog,
  requireJson,
  useModalDialog,
} from "./dashboard-shared";

interface DashboardUpdateState {
  origin: string;
  open: boolean;
  channel: UpdateChannel;
  restart: boolean;
  loading: boolean;
  check: UpdateCheckData | null;
  error: string | null;
  job: UpdateJob | null;
  reconnecting: boolean;
}

type DashboardUpdateAction =
  | { type: "reset-origin"; origin: string }
  | { type: "open"; channel: UpdateChannel }
  | { type: "close" }
  | { type: "set-channel"; channel: UpdateChannel }
  | { type: "set-restart"; restart: boolean | ((prev: boolean) => boolean) }
  | { type: "check-start" }
  | { type: "check-result"; check: UpdateCheckData; keepLoading: boolean }
  | { type: "check-error"; error: string }
  | { type: "run-start" }
  | { type: "run-started"; job: UpdateJob }
  | { type: "run-error"; error: string }
  | { type: "poll-snapshot"; job?: UpdateJob; reconnecting: boolean };

function initialUpdateState(origin: string): DashboardUpdateState {
  return {
    origin,
    open: false,
    channel: "latest",
    restart: true,
    loading: false,
    check: null,
    error: null,
    job: null,
    reconnecting: false,
  };
}

function dashboardUpdateReducer(
  state: DashboardUpdateState,
  action: DashboardUpdateAction,
): DashboardUpdateState {
  switch (action.type) {
    case "reset-origin":
      return initialUpdateState(action.origin);
    case "open":
      return { ...state, channel: action.channel, restart: true, open: true };
    case "close":
      return { ...state, loading: false, open: false };
    case "set-channel":
      return { ...state, channel: action.channel };
    case "set-restart":
      return {
        ...state,
        restart: typeof action.restart === "function" ? action.restart(state.restart) : action.restart,
      };
    case "check-start":
      return { ...state, loading: true, error: null, check: null };
    case "check-result":
      return { ...state, check: action.check, loading: action.keepLoading };
    case "check-error":
      return { ...state, error: action.error, loading: false };
    case "run-start":
      return { ...state, error: null };
    case "run-started":
      return { ...state, job: action.job, reconnecting: false, loading: false, open: false };
    case "run-error":
      return { ...state, error: action.error };
    case "poll-snapshot":
      return {
        ...state,
        job: action.job ?? state.job,
        reconnecting: action.reconnecting,
      };
  }
}

export interface DashboardTargetLifecycleRefs {
  mountedRef: { current: boolean };
  targetEpochRef: { current: number };
  targetAbortRef: { current: AbortController | null };
}

export function useDashboardUpdate(
  apiBase: string,
  health: HealthData | null,
  lifecycle: DashboardTargetLifecycleRefs,
) {
  const [state, dispatch] = useReducer(dashboardUpdateReducer, apiBase, initialUpdateState);
  if (state.origin !== apiBase) {
    dispatch({ type: "reset-origin", origin: apiBase });
  }

  const retryRef = useRef(0);
  const retryTimerRef = useRef<number | null>(null);
  const requestEpochRef = useRef(0);

  const updateTriggerRef = useRef<HTMLButtonElement>(null);
  const updateDialogRef = useModalDialog(state.open, updateTriggerRef);

  useLayoutEffect(() => {
    return () => {
      if (retryTimerRef.current !== null) {
        window.clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
      requestEpochRef.current += 1;
    };
  }, [apiBase]);

  useEffect(() => () => {
    requestEpochRef.current += 1;
    if (retryTimerRef.current !== null) {
      window.clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
  }, []);

  const updatePoll = useKeyedClientResource(
    state.job?.id && state.job.restart ? `update-job:${apiBase}:${state.job.id}` : `update-job:idle:${apiBase}`,
    [apiBase, state.job?.id, state.job?.restart, state.job?.latestVersion],
    async (signal) => {
      if (!state.job?.id || !state.job.restart) return { reconnecting: false as const };
      const targetVersion = state.job.latestVersion;
      try {
        const res = await fetch(`${apiBase}/api/update/status?jobId=${encodeURIComponent(state.job.id)}`, { signal });
        const statusData = await requireJson<{ job?: UpdateJob }>(res);
        if (statusData.job) {
          if (statusData.job.status === "failed") return { job: statusData.job, reconnecting: false as const };
          if (targetVersion) {
            try {
              // The management health route answers on every dashboard ingress; a hub's management
              // ingress denies /healthz (#8506). A 401 after the restart is renewed by api.ts.
              const healthRes = await fetch(`${apiBase}/api/system/health`, { cache: "no-store", signal });
              const healthData = await requireJson<HealthData>(healthRes);
              if (healthData.version === targetVersion) {
                return { job: statusData.job, reconnecting: false as const, reload: true as const };
              }
            } catch {
              return { job: statusData.job, reconnecting: true as const };
            }
          }
          return { job: statusData.job, reconnecting: false as const };
        }
      } catch {
        return { reconnecting: true as const };
      }
      return { reconnecting: false as const };
    },
    {
      pollMs: 1500,
      enabled: !!(state.job?.id && state.job.restart),
      // This poll exists to notice a restarted server coming back. Pausing it while the
      // tab is hidden is exactly when it would be missed, so it opts out of the gate.
      pauseWhenHidden: false,
    },
  );

  /* oxlint-disable react/react-compiler -- mirror update poll snapshot into reducer state */
  useEffect(() => {
    const data = updatePoll.data;
    if (!data) return;
    dispatch({
      type: "poll-snapshot",
      job: "job" in data ? data.job : undefined,
      reconnecting: data.reconnecting,
    });
    if ("reload" in data && data.reload) window.location.reload();
  }, [updatePoll.data]);
  /* oxlint-enable react/react-compiler */

  const fetchUpdateCheck = async (channel: UpdateChannel, resetRetry = false) => {
    if (resetRetry) retryRef.current = 0;
    if (retryTimerRef.current !== null) {
      window.clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
    const targetBase = apiBase;
    const targetEpoch = lifecycle.targetEpochRef.current;
    const signal = lifecycle.targetAbortRef.current?.signal;
    const requestEpoch = ++requestEpochRef.current;
    const alive = () =>
      lifecycle.mountedRef.current
      && lifecycle.targetEpochRef.current === targetEpoch
      && !signal?.aborted
      && requestEpoch === requestEpochRef.current;
    dispatch({ type: "check-start" });
    try {
      const res = await fetch(`${targetBase}/api/update/check?tag=${channel}`, { signal });
      if (!alive()) return;
      const check = await requireJson<UpdateCheckData>(res, "update check failed");
      if (!alive()) return;

      if (
        check.reason === "latest_unavailable"
        && retryRef.current < UPDATE_CHECK_MAX_AUTO_RETRIES
      ) {
        const retry = ++retryRef.current;
        dispatch({ type: "check-result", check, keepLoading: true });
        retryTimerRef.current = window.setTimeout(() => {
          if (!alive()) return;
          retryTimerRef.current = null;
          void fetchUpdateCheck(channel);
        }, UPDATE_CHECK_RETRY_BASE_MS * retry);
        return;
      }

      if (check.reason !== "latest_unavailable") retryRef.current = 0;
      dispatch({ type: "check-result", check, keepLoading: false });
    } catch (err) {
      if (!alive()) return;
      dispatch({ type: "check-error", error: err instanceof Error ? err.message : String(err) });
    }
  };

  const closeUpdateDialog = () => {
    requestEpochRef.current += 1;
    if (retryTimerRef.current !== null) {
      window.clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
    dispatch({ type: "close" });
  };

  const openUpdateDialog = () => {
    if (openDesktopUpdatePage()) return;
    const channel = defaultUpdateChannel(health?.version);
    dispatch({ type: "open", channel });
    void fetchUpdateCheck(channel, true);
  };

  const changeUpdateChannel = (channel: UpdateChannel) => {
    dispatch({ type: "set-channel", channel });
    void fetchUpdateCheck(channel, true);
  };

  const openUpdateDialogRef = useRef(openUpdateDialog);
  useEffect(() => {
    openUpdateDialogRef.current = openUpdateDialog;
  });
  useEffect(() => {
    const consume = () => {
      if (!hashRequestsUpdateDialog()) return;
      replaceHash("dashboard");
      openUpdateDialogRef.current();
    };
    const initial = hashRequestsUpdateDialog() ? window.setTimeout(consume, 0) : null;
    window.addEventListener("hashchange", consume);
    return () => {
      if (initial !== null) window.clearTimeout(initial);
      window.removeEventListener("hashchange", consume);
    };
  }, []);

  const runUpdate = async () => {
    if (!state.check?.canUpdate) return;
    const targetBase = apiBase;
    const epoch = lifecycle.targetEpochRef.current;
    const signal = lifecycle.targetAbortRef.current?.signal;
    const alive = () =>
      lifecycle.mountedRef.current
      && lifecycle.targetEpochRef.current === epoch
      && !signal?.aborted;
    dispatch({ type: "run-start" });
    try {
      const res = await fetch(`${targetBase}/api/update/run`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tag: state.channel, restart: state.restart }),
        signal,
      });
      if (!alive()) return;
      const data = await requireJson<{ job?: UpdateJob }>(res, "update failed to start");
      if (!alive()) return;
      if (!data.job) throw new Error("update failed to start");
      requestEpochRef.current += 1;
      if (retryTimerRef.current !== null) {
        window.clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
      dispatch({ type: "run-started", job: data.job });
    } catch (err) {
      if (alive()) {
        dispatch({ type: "run-error", error: err instanceof Error ? err.message : String(err) });
      }
    }
  };

  const setUpdateRestart = (restart: boolean | ((prev: boolean) => boolean)) =>
    dispatch({ type: "set-restart", restart });

  return {
    updateOpen: state.open,
    updateChannel: state.channel,
    setUpdateRestart,
    updateRestart: state.restart,
    updateLoading: state.loading,
    updateCheck: state.check,
    updateError: state.error,
    updateJob: state.job,
    reconnecting: state.reconnecting,
    updateTriggerRef,
    updateDialogRef,
    fetchUpdateCheck,
    closeUpdateDialog,
    openUpdateDialog,
    changeUpdateChannel,
    runUpdate,
  };
}
