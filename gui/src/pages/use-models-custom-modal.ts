import { useReducer, useRef } from "react";
import { confirmAction } from "../action-dialogs";
import type { TFn } from "../i18n/shared";
import { readJsonOrThrow } from "../fetch-json";
import { REASONING_EFFORT_LEVELS, parseContextWindowDraft, type ModelRow } from "./models-shared";

export interface CustomModelModalState {
  open: boolean;
  mode: "add" | "edit";
  provider: string;
  id: string;
  modelId: string;
  displayName: string;
  contextWindow: string;
  showCustomCtx: boolean;
  modalities: string[];
  reasoning: boolean;
  reasoningEfforts: string[];
  saving: boolean;
  error: string;
}

type CustomModelModalAction =
  | { type: "open-add"; provider: string }
  | { type: "open-edit"; model: ModelRow }
  | { type: "close" }
  | { type: "set-field"; patch: Partial<CustomModelModalState> }
  | { type: "toggle-modality"; modality: string; checked: boolean }
  | { type: "toggle-effort"; effort: string; checked: boolean }
  | { type: "save-start" }
  | { type: "save-error"; error: string }
  | { type: "save-done" };

const INITIAL_CUSTOM_MODAL_STATE: CustomModelModalState = {
  open: false,
  mode: "add",
  provider: "",
  id: "",
  modelId: "",
  displayName: "",
  contextWindow: "",
  showCustomCtx: false,
  modalities: ["text"],
  reasoning: false,
  reasoningEfforts: [],
  saving: false,
  error: "",
};

function customModelModalReducer(
  state: CustomModelModalState,
  action: CustomModelModalAction,
): CustomModelModalState {
  switch (action.type) {
    case "open-add":
      return {
        ...INITIAL_CUSTOM_MODAL_STATE,
        open: true,
        mode: "add",
        provider: action.provider,
      };
    case "open-edit":
      return {
        open: true,
        mode: "edit",
        provider: action.model.provider,
        id: action.model.customId ?? "",
        modelId: action.model.id,
        displayName: action.model.displayName ?? "",
        contextWindow: action.model.contextWindow ? String(action.model.contextWindow) : "",
        showCustomCtx: false,
        modalities: action.model.inputModalities ?? ["text"],
        reasoning: Array.isArray(action.model.reasoningEfforts),
        reasoningEfforts: action.model.reasoningEfforts ?? [],
        saving: false,
        error: "",
      };
    case "close":
      return { ...state, open: false };
    case "set-field":
      return { ...state, ...action.patch };
    case "toggle-modality":
      return {
        ...state,
        modalities: action.checked
          ? [...state.modalities, action.modality]
          : state.modalities.filter(m => m !== action.modality),
      };
    case "toggle-effort":
      return {
        ...state,
        reasoningEfforts: action.checked
          ? [...state.reasoningEfforts, action.effort]
          : state.reasoningEfforts.filter(level => level !== action.effort),
      };
    case "save-start":
      return { ...state, saving: true, error: "" };
    case "save-error":
      return { ...state, error: action.error };
    case "save-done":
      return { ...state, saving: false };
  }
}

export function useModelsCustomModal(params: {
  apiBase: string;
  models: ModelRow[];
  publishFeedback: (ok: boolean, message: string) => void;
  load: (force?: boolean, signal?: AbortSignal) => Promise<boolean>;
  t: TFn;
}) {
  const { apiBase, models, publishFeedback, load, t } = params;
  const [state, dispatch] = useReducer(customModelModalReducer, INITIAL_CUSTOM_MODAL_STATE);
  const reasoningInitializedRef = useRef(false);

  const openAddCustomModal = (provider: string) => {
    reasoningInitializedRef.current = false;
    dispatch({ type: "open-add", provider });
  };

  const openEditCustomModal = (model: ModelRow) => {
    reasoningInitializedRef.current = Array.isArray(model.reasoningEfforts);
    dispatch({ type: "open-edit", model });
  };

  const closeCustomModal = () => dispatch({ type: "close" });

  const setCustomField = (patch: Partial<CustomModelModalState>) =>
    dispatch({ type: "set-field", patch });

  const toggleCustomModality = (modality: string, checked: boolean) =>
    dispatch({ type: "toggle-modality", modality, checked });

  const toggleCustomReasoning = (checked: boolean) => {
    if (checked && !reasoningInitializedRef.current) {
      reasoningInitializedRef.current = true;
      const row = models.find(m => m.provider === state.provider && m.id === state.modelId);
      const advertised = Array.isArray(row?.reasoningEfforts) ? row.reasoningEfforts : undefined;
      dispatch({
        type: "set-field",
        patch: { reasoning: true, reasoningEfforts: advertised ?? [...REASONING_EFFORT_LEVELS] },
      });
      return;
    }
    dispatch({ type: "set-field", patch: { reasoning: checked } });
  };

  const toggleCustomReasoningEffort = (effort: string, checked: boolean) =>
    dispatch({ type: "toggle-effort", effort, checked });

  const addCustomModel = async (
    provider: string,
    modelId: string,
    displayName?: string,
    contextWindow?: number,
    inputModalities?: string[],
    reasoningEfforts?: string[],
  ) => {
    dispatch({ type: "save-start" });
    try {
      const r = await fetch(`${apiBase}/api/custom-models`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider, modelId, displayName, contextWindow, inputModalities, reasoningEfforts }),
      });
      try {
        await readJsonOrThrow(r, t("models.customSaveFailed"));
        dispatch({ type: "close" });
        publishFeedback(true, t("models.customAdded"));
        await load(true);
      } catch (e) {
        dispatch({ type: "save-error", error: e instanceof Error ? e.message : t("models.customSaveFailed") });
      }
    } catch {
      dispatch({ type: "save-error", error: t("models.networkError") });
    } finally {
      dispatch({ type: "save-done" });
    }
  };

  const updateCustomModel = async (id: string, patch: Record<string, unknown>) => {
    dispatch({ type: "save-start" });
    try {
      const r = await fetch(`${apiBase}/api/custom-models/${encodeURIComponent(id)}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch),
      });
      try {
        await readJsonOrThrow(r, t("models.customSaveFailed"));
        dispatch({ type: "close" });
        publishFeedback(true, t("models.customUpdated"));
        await load(true);
      } catch (e) {
        dispatch({ type: "save-error", error: e instanceof Error ? e.message : t("models.customSaveFailed") });
      }
    } catch {
      dispatch({ type: "save-error", error: t("models.networkError") });
    } finally {
      dispatch({ type: "save-done" });
    }
  };

  const submitCustomModel = () => {
    const modelId = state.modelId.trim();
    const displayName = state.displayName.trim();
    const parsedContextWindow = parseContextWindowDraft(state.contextWindow);
    if (parsedContextWindow === undefined) {
      dispatch({ type: "save-error", error: t("models.contextInvalid") });
      return;
    }
    if (state.mode === "add") {
      const reasoningEfforts = state.reasoning ? state.reasoningEfforts : undefined;
      void addCustomModel(
        state.provider,
        modelId,
        displayName || undefined,
        parsedContextWindow ?? undefined,
        state.modalities.length > 0 ? state.modalities : undefined,
        reasoningEfforts,
      );
    } else {
      void updateCustomModel(state.id, {
        modelId,
        displayName,
        contextWindow: parsedContextWindow,
        inputModalities: state.modalities,
        reasoningEfforts: state.reasoning ? state.reasoningEfforts : null,
      });
    }
  };

  const deleteCustomModel = async (id: string, name: string) => {
    if (!(await confirmAction({ message: t("models.customDeleteConfirm", { name }), confirmLabel: t("common.delete"), tone: "danger" }))) return;
    try {
      const r = await fetch(`${apiBase}/api/custom-models/${encodeURIComponent(id)}`, { method: "DELETE" });
      if (r.ok) {
        publishFeedback(true, t("models.customDeleted"));
        await load(true);
      } else {
        publishFeedback(false, t("models.customSaveFailed"));
      }
    } catch {
      publishFeedback(false, t("models.networkError"));
    }
  };

  return {
    customModal: state,
    openAddCustomModal,
    openEditCustomModal,
    closeCustomModal,
    setCustomField,
    toggleCustomModality,
    toggleCustomReasoning,
    toggleCustomReasoningEffort,
    submitCustomModel,
    deleteCustomModel,
  };
}
