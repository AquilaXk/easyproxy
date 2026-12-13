import { useCallback, useEffect, useReducer, useRef, type Dispatch, type SetStateAction } from "react";
import type { TFn } from "../i18n/shared";
import { createBoundedFetch, type BoundedFetch } from "../bounded-fetch";
import { readJsonOrThrow } from "../fetch-json";
import type { ModelRow } from "./models-shared";

interface DisplayNameState {
  model: ModelRow | null;
  saving: boolean;
  requestError: string | null;
  recovery: { value: string | null | undefined; confirmed: boolean } | null;
  currentPending: boolean;
}

type DisplayNameAction =
  | { type: "open"; model: ModelRow }
  | { type: "finish" }
  | { type: "save-start" }
  | { type: "receipt-confirmed"; model: ModelRow; currentPending: boolean }
  | { type: "save-error"; error: string; recovery: DisplayNameState["recovery"]; setCurrentPending: boolean }
  | { type: "save-done" }
  | { type: "clear-recovery" };

const INITIAL_DISPLAY_NAME_STATE: DisplayNameState = {
  model: null,
  saving: false,
  requestError: null,
  recovery: null,
  currentPending: false,
};

function displayNameReducer(state: DisplayNameState, action: DisplayNameAction): DisplayNameState {
  switch (action.type) {
    case "open":
      return {
        model: action.model,
        saving: false,
        requestError: null,
        recovery: null,
        currentPending: false,
      };
    case "finish":
      return {
        ...state,
        model: null,
        requestError: null,
        recovery: null,
        currentPending: false,
      };
    case "save-start":
      return { ...state, saving: true, requestError: null };
    case "receipt-confirmed":
      return { ...state, model: action.model, currentPending: action.currentPending };
    case "save-error":
      return {
        ...state,
        currentPending: action.setCurrentPending ? true : state.currentPending,
        recovery: action.recovery,
        requestError: action.error,
      };
    case "save-done":
      return { ...state, saving: false };
    case "clear-recovery":
      return { ...state, requestError: null, recovery: null };
  }
}

export function useModelsDisplayName(params: {
  apiBase: string;
  setModels: Dispatch<SetStateAction<ModelRow[]>>;
  load: (force?: boolean, signal?: AbortSignal) => Promise<boolean>;
  publishFeedback: (ok: boolean, message: string) => void;
  t: TFn;
}) {
  const { apiBase, setModels, load, publishFeedback, t } = params;
  const [state, dispatch] = useReducer(displayNameReducer, INITIAL_DISPLAY_NAME_STATE);
  const requestRef = useRef<BoundedFetch | null>(null);
  const savingRef = useRef(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => () => {
    requestRef.current?.controller.abort();
    requestRef.current?.clear();
    requestRef.current = null;
  }, []);

  const openDisplayNameEdit = useCallback((model: ModelRow, trigger: HTMLButtonElement | null) => {
    triggerRef.current = trigger;
    dispatch({ type: "open", model });
  }, []);

  const finishDisplayNameEdit = useCallback(() => {
    const trigger = triggerRef.current;
    dispatch({ type: "finish" });
    window.setTimeout(() => {
      if (trigger?.isConnected) trigger.focus();
    }, 0);
  }, []);

  const closeDisplayNameEdit = useCallback(() => {
    if (!savingRef.current) finishDisplayNameEdit();
  }, [finishDisplayNameEdit]);

  const clearDisplayNameRecovery = useCallback(() => {
    dispatch({ type: "clear-recovery" });
  }, []);

  const saveDisplayName = useCallback(async (displayName: string | null | undefined) => {
    const model = state.model;
    if (!model || savingRef.current) return;
    const bounded = createBoundedFetch(60_000);
    requestRef.current = bounded;
    savingRef.current = true;
    dispatch({ type: "save-start" });
    let confirmed = state.recovery?.confirmed === true
      && (displayName === undefined || displayName === state.recovery.value);
    let receivedReceipt = displayName === undefined;
    let refreshOnly = displayName === undefined;
    try {
      if (displayName !== undefined) {
        const response = await fetch(
          `${apiBase}/api/providers/${encodeURIComponent(model.provider)}/model-display-names`,
          {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ modelId: model.id, displayName }),
            signal: bounded.signal,
          },
        );
        type DisplayNameReceipt = {
          saved?: boolean;
          error?: string;
          displayName?: string;
          displayNameOverride?: string | null;
          displayNameSource?: ModelRow["displayNameSource"];
        };
        const result: DisplayNameReceipt | undefined = response.ok
          ? await readJsonOrThrow<DisplayNameReceipt>(response, t("models.displayNameSaveFailed"))
          : await response.json();
        bounded.signal.throwIfAborted();
        if (!result || typeof result !== "object" || Array.isArray(result)
          || (!response.ok && result.saved !== true && typeof result.error !== "string")) {
          throw new Error(t("models.displayNameSaveFailed"));
        }
        receivedReceipt = true;
        const receiptConfirmed = response.ok || result.saved === true;
        confirmed = confirmed || receiptConfirmed;
        if (receiptConfirmed) {
          const override = result.displayNameOverride === null ? undefined
            : result.displayNameOverride ?? displayName ?? undefined;
          const fields: Pick<ModelRow, "displayName" | "displayNameOverride" | "displayNameSource"> = {
            displayName: result.displayName ?? override,
            displayNameOverride: override,
            displayNameSource: result.displayNameSource ?? (override ? "operator" : undefined),
          };
          setModels(current => current.map(row => row.namespaced === model.namespaced ? { ...row, ...fields } : row));
          dispatch({
            type: "receipt-confirmed",
            model: { ...model, ...fields },
            currentPending: fields.displayName === undefined,
          });
        }
        if (!response.ok) {
          throw new Error(result.error || t("models.displayNameSaveFailed"));
        }
        refreshOnly = true;
      }
      if (!await load(true, bounded.signal)) throw new Error(t("models.loadFail"));
      bounded.signal.throwIfAborted();
      publishFeedback(true, confirmed
        ? t(displayName === null || (displayName === undefined && state.recovery?.value === null)
          ? "models.displayNameResetDone" : "models.displayNameSaved")
        : t("models.displayNameReloaded"));
      finishDisplayNameEdit();
    } catch (error) {
      if (requestRef.current !== bounded) return;
      const unknownOutcome = !receivedReceipt || bounded.signal.aborted;
      dispatch({
        type: "save-error",
        setCurrentPending: unknownOutcome && !confirmed,
        recovery: confirmed || unknownOutcome || refreshOnly
          ? { value: refreshOnly || unknownOutcome ? undefined : displayName, confirmed }
          : null,
        error: confirmed
          ? t("models.displayNameSavedRefreshFailed")
          : unknownOutcome || refreshOnly
            ? t("models.displayNameOutcomeUnknown")
            : error instanceof Error && error.message
              ? error.message
              : t("models.displayNameSaveFailed"),
      });
    } finally {
      bounded.clear();
      if (requestRef.current === bounded) {
        requestRef.current = null;
        savingRef.current = false;
        dispatch({ type: "save-done" });
      }
    }
  }, [apiBase, state.model, state.recovery, finishDisplayNameEdit, load, publishFeedback, setModels, t]);

  return {
    displayNameModel: state.model,
    displayNameSaving: state.saving,
    displayNameRequestError: state.requestError,
    displayNameRecovery: state.recovery,
    displayNameCurrentPending: state.currentPending,
    openDisplayNameEdit,
    closeDisplayNameEdit,
    clearDisplayNameRecovery,
    saveDisplayName,
  };
}
