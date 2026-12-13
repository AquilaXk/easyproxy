import { useReducer } from "react";
import type { TFn } from "../i18n/shared";
import { readJsonOrThrow } from "../fetch-json";
import { compareCodeUnits } from "../../../src/lib/code-unit-order.mjs";
import { ownRecordValue } from "../own-record-value";
import type { ProviderModelGroup } from "../models-groups";
import { parseContextWindowDraft, type ModelRow } from "./models-shared";

export interface ContextModalState {
  provider: string | null;
  models: string[];
  modelId: string;
  defaultDraft: string;
  modelDrafts: Record<string, string>;
  snapshot: {
    contextWindow: number | null;
    modelContextWindows: Record<string, number | null>;
  };
  touchedModels: Set<string>;
  defaultTouched: boolean;
  saving: boolean;
  error: string;
}

type ContextModalAction =
  | {
      type: "open";
      provider: string;
      models: string[];
      modelId: string;
      defaultDraft: string;
      modelDrafts: Record<string, string>;
      snapshot: ContextModalState["snapshot"];
    }
  | { type: "close" }
  | { type: "select-model"; modelId: string }
  | { type: "set-default-draft"; value: string }
  | { type: "set-model-draft"; modelId: string; value: string }
  | { type: "save-start" }
  | { type: "save-error"; error: string }
  | { type: "save-done" };

const INITIAL_CONTEXT_MODAL_STATE: ContextModalState = {
  provider: null,
  models: [],
  modelId: "",
  defaultDraft: "",
  modelDrafts: {},
  snapshot: { contextWindow: null, modelContextWindows: {} },
  touchedModels: new Set(),
  defaultTouched: false,
  saving: false,
  error: "",
};

function contextModalReducer(state: ContextModalState, action: ContextModalAction): ContextModalState {
  switch (action.type) {
    case "open":
      return {
        provider: action.provider,
        models: action.models,
        modelId: action.modelId,
        defaultDraft: action.defaultDraft,
        modelDrafts: action.modelDrafts,
        snapshot: action.snapshot,
        touchedModels: new Set(),
        defaultTouched: false,
        saving: false,
        error: "",
      };
    case "close":
      return { ...state, provider: null };
    case "select-model":
      return { ...state, modelId: action.modelId };
    case "set-default-draft":
      return { ...state, defaultDraft: action.value, defaultTouched: true };
    case "set-model-draft": {
      const nextTouched = new Set(state.touchedModels);
      nextTouched.add(action.modelId);
      return {
        ...state,
        modelDrafts: { ...state.modelDrafts, [action.modelId]: action.value },
        touchedModels: nextTouched,
      };
    }
    case "save-start":
      return { ...state, saving: true, error: "" };
    case "save-error":
      return { ...state, error: action.error, saving: false };
    case "save-done":
      return { ...state, saving: false };
  }
}

export function useModelsContextModal(params: {
  apiBase: string;
  groups: ProviderModelGroup<ModelRow>[];
  publishFeedback: (ok: boolean, message: string) => void;
  load: (force?: boolean, signal?: AbortSignal) => Promise<boolean>;
  t: TFn;
}) {
  const { apiBase, groups, publishFeedback, load, t } = params;
  const [state, dispatch] = useReducer(contextModalReducer, INITIAL_CONTEXT_MODAL_STATE);

  const openContextSettings = (group: ProviderModelGroup<ModelRow>) => {
    const modelIds = [...new Set([
      ...group.rows.map(model => model.id),
      ...group.configuredModels,
      ...Object.keys(group.modelContextWindows ?? {}),
    ])].sort(compareCodeUnits);
    const modelId = modelIds[0] ?? "";
    const defaultDraft = group.contextWindow ? String(group.contextWindow) : "";
    const modelDrafts = Object.fromEntries(
      Object.entries(group.modelContextWindows ?? {})
        .map(([model, window]) => [model, String(window)]),
    );
    dispatch({
      type: "open",
      provider: group.provider,
      models: modelIds,
      modelId,
      defaultDraft,
      modelDrafts,
      snapshot: {
        contextWindow: group.contextWindow ?? null,
        modelContextWindows: Object.fromEntries(
          Object.entries(group.modelContextWindows ?? {}).map(([model, window]) => [model, window]),
        ),
      },
    });
  };

  const closeContextSettings = () => dispatch({ type: "close" });
  const selectContextModel = (modelId: string) => dispatch({ type: "select-model", modelId });
  const updateContextDefaultDraft = (value: string) => dispatch({ type: "set-default-draft", value });
  const updateContextModelDraft = (modelId: string, value: string) =>
    dispatch({ type: "set-model-draft", modelId, value });

  const saveContextSettings = async () => {
    if (!state.provider) return;
    const providerWindow = parseContextWindowDraft(state.defaultDraft);
    const group = groups.find(candidate => candidate.provider === state.provider);
    if (!group) {
      dispatch({ type: "save-error", error: t("models.contextSaveFailed") });
      return;
    }
    if (state.defaultTouched && providerWindow === undefined) {
      dispatch({ type: "save-error", error: t("models.contextInvalid") });
      return;
    }
    const modelWindows: Record<string, number | null> = Object.create(null);
    for (const modelId of state.touchedModels) {
      const draft = ownRecordValue(state.modelDrafts, modelId) ?? "";
      const parsed = parseContextWindowDraft(draft);
      if (parsed === undefined) {
        dispatch({ type: "save-error", error: t("models.contextInvalid") });
        return;
      }
      if (parsed === (ownRecordValue(state.snapshot.modelContextWindows, modelId) ?? null)) continue;
      modelWindows[modelId] = parsed;
    }
    const defaultChanged = state.defaultTouched && providerWindow !== state.snapshot.contextWindow;
    if (!defaultChanged && Object.keys(modelWindows).length === 0) {
      dispatch({ type: "close" });
      publishFeedback(true, t("models.contextUnchanged"));
      return;
    }

    dispatch({ type: "save-start" });
    try {
      const body: Record<string, unknown> = {};
      if (defaultChanged) body.contextWindow = providerWindow;
      if (Object.keys(modelWindows).length > 0) body.modelContextWindows = modelWindows;
      const response = await fetch(
        `${apiBase}/api/providers?name=${encodeURIComponent(state.provider)}`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        },
      );
      await readJsonOrThrow(response, t("models.contextSaveFailed"));
    } catch (error) {
      dispatch({
        type: "save-error",
        error: error instanceof Error ? error.message : t("models.contextSaveFailed"),
      });
      return;
    } finally {
      dispatch({ type: "save-done" });
    }

    dispatch({ type: "close" });
    publishFeedback(true, t("models.contextSaved"));
    await load(true);
  };

  return {
    contextModal: state,
    openContextSettings,
    closeContextSettings,
    selectContextModel,
    updateContextDefaultDraft,
    updateContextModelDraft,
    saveContextSettings,
  };
}
