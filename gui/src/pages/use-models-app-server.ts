import { useCallback, useEffect, useRef, useState } from "react";
import { createBoundedFetch, type BoundedFetch } from "../bounded-fetch";
import { fetchCodexAppServerState, type AppServerStateOutcome } from "../codex-app-server-state";
import { useCodexRestart } from "../use-codex-restart";
import type { NoticeTone } from "../ui";

export function useModelsAppServer(params: {
  apiBase: string;
  restartEpoch: number;
  reportRestart: (message: string, tone: NoticeTone) => void;
}) {
  const { apiBase, restartEpoch, reportRestart } = params;
  // Codex app-server staleness (devlog/_fin/260815_gui_codex_restart). Named
  // appServerState, not catalogState: Models already binds that name to the
  // model-catalog resource state, which is an unrelated concept.
  const scopeKey = `${apiBase}:${restartEpoch}`;
  const [appServerEntry, setAppServerEntry] = useState<{ key: string; state: AppServerStateOutcome["state"] }>({
    key: scopeKey,
    state: null,
  });
  const appServerState = appServerEntry.key === scopeKey ? appServerEntry.state : null;
  const reloadHeadRef = useRef<HTMLButtonElement>(null);
  const reloadBannerRef = useRef<HTMLButtonElement>(null);
  const appServerMounted = useRef(true);
  useEffect(() => {
    appServerMounted.current = true;
    return () => { appServerMounted.current = false; };
  }, []);

  const appServerRead = useRef<BoundedFetch | null>(null);
  const appServerReadGeneration = useRef(0);
  const appServerReadBase = useRef(apiBase);

  const cancelAppServerRead = useCallback(() => {
    appServerReadGeneration.current++;
    appServerRead.current?.controller.abort();
    appServerRead.current?.clear();
    appServerRead.current = null;
  }, []);

  const reloadAppServerState = useCallback(async () => {
    if (!appServerMounted.current || appServerReadBase.current !== apiBase) return;
    cancelAppServerRead();
    const generation = appServerReadGeneration.current;
    const bounded = createBoundedFetch(15_000);
    appServerRead.current = bounded;
    try {
      const outcome = await fetchCodexAppServerState(apiBase, { signal: bounded.signal });
      if (bounded.signal.aborted || !appServerMounted.current
        || appServerReadBase.current !== apiBase || generation !== appServerReadGeneration.current
        || appServerRead.current !== bounded) return;
      setAppServerEntry({ key: scopeKey, state: outcome.state });
    } finally {
      bounded.clear();
      if (appServerRead.current === bounded) appServerRead.current = null;
    }
  }, [apiBase, cancelAppServerRead, scopeKey]);

  const { restarting: codexRestarting, restart: handleCodexRestart } = useCodexRestart(apiBase, {
    onSettled: () => { void reloadAppServerState(); },
    restoreFocusFallback: previous => previous?.hasAttribute("data-models-reload-action")
      ? reloadBannerRef.current ?? reloadHeadRef.current
      : null,
    report: reportRestart,
  });

  useEffect(() => {
    appServerReadBase.current = apiBase;
    void reloadAppServerState();
    return cancelAppServerRead;
  }, [apiBase, cancelAppServerRead, reloadAppServerState, restartEpoch]);

  return {
    appServerState,
    reloadHeadRef,
    reloadBannerRef,
    codexRestarting,
    handleCodexRestart,
    reloadAppServerState,
  };
}
