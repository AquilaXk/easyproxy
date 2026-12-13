import { ModalDialog } from "../components/ui-v2/modal-dialog";
import type { TKey } from "../i18n/en";
import type { TFn } from "../i18n/shared";
import { IconX } from "../icons";
import { ownRecordValue } from "../own-record-value";
import { formatProviderDisplayName } from "../provider-icons";
import { Notice, Select } from "../ui";
import { CUSTOM_OPTION, REASONING_EFFORT_LEVELS } from "./models-shared";
import type { ContextModalState } from "./use-models-context-modal";
import type { CustomModelModalState } from "./use-models-custom-modal";

export interface ModelsModalsProps {
  v2HelpOpen: boolean;
  onCloseV2Help: () => void;
  contextModal: ContextModalState;
  onCloseContext: () => void;
  onSelectContextModel: (modelId: string) => void;
  onChangeContextDefault: (value: string) => void;
  onChangeContextModelDraft: (modelId: string, value: string) => void;
  onSaveContext: () => void;
  customModal: CustomModelModalState;
  onCloseCustom: () => void;
  onSetCustomField: (patch: Partial<CustomModelModalState>) => void;
  onToggleCustomModality: (modality: string, checked: boolean) => void;
  onToggleCustomReasoning: (checked: boolean) => void;
  onToggleCustomReasoningEffort: (effort: string, checked: boolean) => void;
  onSubmitCustom: () => void;
  t: TFn;
}

export function ModelsModals({
  v2HelpOpen,
  onCloseV2Help,
  contextModal,
  onCloseContext,
  onSelectContextModel,
  onChangeContextDefault,
  onChangeContextModelDraft,
  onSaveContext,
  customModal,
  onCloseCustom,
  onSetCustomField,
  onToggleCustomModality,
  onToggleCustomReasoning,
  onToggleCustomReasoningEffort,
  onSubmitCustom,
  t,
}: ModelsModalsProps) {
  return (
    <>
      {v2HelpOpen && (
        <ModalDialog aria-label={t("models.v2Label")} onClose={onCloseV2Help}>
          <div className="modal-head">
            <h3>{t("models.v2Label")}</h3>
            <button type="button" className="btn btn-ghost btn-sm" onClick={onCloseV2Help} aria-label={t("common.close")}><IconX /></button>
          </div>
          <div className="modal-desc leading-relaxed" style={{ whiteSpace: "pre-line" }}>
            {t("models.v2Help")}
          </div>
          <div className="models-help-link">
            <a className="text-control" href="https://aquilaxk.github.io/easyproxy/guides/sub-agent-surface/" target="_blank" rel="noreferrer" style={{ color: "var(--epx-highlight, var(--accent))" }}>
              {t("models.v2DocsLink")}
            </a>
          </div>
          <div className="modal-actions">
            <button type="button" className="btn btn-primary" onClick={onCloseV2Help}>{t("common.ok")}</button>
          </div>
        </ModalDialog>
      )}

      {contextModal.provider && (
        <ModalDialog
          aria-label={t("models.contextSettings")}
          dismissDisabled={contextModal.saving}
          onClose={onCloseContext}
        >
          <div className="modal-head">
            <h3>{t("models.contextSettingsTitle", {
              provider: formatProviderDisplayName(contextModal.provider, t),
            })}</h3>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={onCloseContext}
              disabled={contextModal.saving}
              aria-label={t("common.close")}
            ><IconX /></button>
          </div>

          {contextModal.error && <Notice tone="err">{contextModal.error}</Notice>}
          <p className="modal-desc leading-relaxed">{t("models.contextHint")}</p>

          <div className="models-context-fields">
            <label className="text-label models-field">
              {t("models.contextDefault")}
              <input
                className="input"
                inputMode="numeric"
                value={contextModal.defaultDraft}
                onChange={event => onChangeContextDefault(event.target.value)}
                disabled={contextModal.saving}
                placeholder={t("models.contextAutomatic")}
                autoFocus
              />
            </label>

            {contextModal.models.length > 0 && (
              <>
                <div className="text-label models-field">
                  {t("models.contextModel")}
                  <Select
                    value={contextModal.modelId}
                    options={contextModal.models.map(model => ({ value: model, label: model }))}
                    onChange={onSelectContextModel}
                    disabled={contextModal.saving}
                    label={t("models.contextModel")}
                  />
                </div>
                <label className="text-label models-field">
                  {t("models.contextModelOverride")}
                  <input
                    className="input"
                    inputMode="numeric"
                    value={ownRecordValue(contextModal.modelDrafts, contextModal.modelId) ?? ""}
                    onChange={event => onChangeContextModelDraft(contextModal.modelId, event.target.value)}
                    disabled={contextModal.saving}
                    placeholder={t("models.contextAutomatic")}
                  />
                </label>
              </>
            )}
          </div>

          <div className="modal-actions">
            <button
              type="button"
              className="btn btn-ghost"
              onClick={onCloseContext}
              disabled={contextModal.saving}
            >{t("common.cancel")}</button>
            <button
              type="button"
              className="btn btn-primary"
              onClick={onSaveContext}
              disabled={contextModal.saving}
            >
              {contextModal.saving ? t("models.customSaving") : t("models.customApply")}
            </button>
          </div>
        </ModalDialog>
      )}

      {customModal.open && (
        <ModalDialog
          aria-label={t("models.customAdd")}
          dismissDisabled={customModal.saving}
          onClose={onCloseCustom}
        >
          <div className="modal-head">
            <h3>
              {customModal.mode === "add"
                ? t("models.customAddTitle", { provider: formatProviderDisplayName(customModal.provider, t) })
                : t("models.customEditTitle", { provider: formatProviderDisplayName(customModal.provider, t) })}
            </h3>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={onCloseCustom}
              disabled={customModal.saving}
              aria-label={t("common.close")}
            ><IconX /></button>
          </div>

          {customModal.error && <Notice tone="err">{customModal.error}</Notice>}

          <div className="models-field-stack">
            <label className="text-label models-field">
              {t("models.customFieldModelId")}
              <input
                className="input"
                value={customModal.modelId}
                onChange={e => onSetCustomField({ modelId: e.target.value })}
                disabled={customModal.saving}
                placeholder={t("models.customFieldModelIdPlaceholder")}
                autoFocus
              />
            </label>

            <label className="text-label models-field">
              {t("models.customFieldDisplayName")}
              <input
                className="input"
                value={customModal.displayName}
                onChange={e => onSetCustomField({ displayName: e.target.value })}
                disabled={customModal.saving}
                placeholder={t("models.customFieldDisplayNamePlaceholder")}
              />
            </label>

            <label className="text-label models-field">
              {t("models.customFieldContext")}
              <div className="row models-field-row">
                <Select
                  value={customModal.showCustomCtx ? CUSTOM_OPTION : customModal.contextWindow}
                  options={[
                    { value: "", label: "—" },
                    { value: "100000", label: "100k" },
                    { value: "128000", label: "128k" },
                    { value: "200000", label: "200k" },
                    { value: "256000", label: "256k" },
                    { value: "352000", label: "352k" },
                    { value: "500000", label: "500k" },
                    { value: "1000000", label: "1M" },
                    { value: CUSTOM_OPTION, label: t("models.custom") },
                  ]}
                  onChange={v => {
                    if (v === CUSTOM_OPTION) {
                      onSetCustomField({ showCustomCtx: true });
                      return;
                    }
                    onSetCustomField({ showCustomCtx: false, contextWindow: v });
                  }}
                  disabled={customModal.saving}
                  label={t("models.customFieldContext")}
                />
                {customModal.showCustomCtx && (
                  <input
                    className="input"
                    style={{ width: 120 }}
                    inputMode="numeric"
                    value={customModal.contextWindow}
                    onChange={e => onSetCustomField({ contextWindow: e.target.value })}
                    disabled={customModal.saving}
                    placeholder={t("models.customPlaceholder")}
                    aria-label={t("models.customFieldContext")}
                  />
                )}
              </div>
            </label>

            <div className="text-label models-field">
              {t("models.customFieldModalities")}
              <div className="row models-field-row">
                {(["text", "image", "audio"] as const).map(mod => (
                  <label key={mod} className="row models-modality-option">
                    <input
                      type="checkbox"
                      checked={customModal.modalities.includes(mod)}
                      onChange={e => onToggleCustomModality(mod, e.target.checked)}
                      disabled={customModal.saving}
                    />
                    <span className="text-control">{mod}</span>
                  </label>
                ))}
              </div>
            </div>

            <div className="text-label models-field">
              {t("models.customFieldReasoning")}
              <div className="row models-field-row">
                <label className="row models-modality-option">
                  <input
                    type="checkbox"
                    checked={customModal.reasoning}
                    onChange={e => onToggleCustomReasoning(e.target.checked)}
                    disabled={customModal.saving}
                  />
                  <span className="text-control">{t("models.customFieldReasoningOverride")}</span>
                </label>
              </div>
              {customModal.reasoning && (
                <div className="row models-field-row" style={{ flexWrap: "wrap" }}>
                  {REASONING_EFFORT_LEVELS.map(effort => (
                    <label key={effort} className="row models-modality-option">
                      <input
                        type="checkbox"
                        checked={customModal.reasoningEfforts.includes(effort)}
                        onChange={e => onToggleCustomReasoningEffort(effort, e.target.checked)}
                        disabled={customModal.saving}
                      />
                      <span className="text-control">{t(`models.reasoningEffort.${effort}` as TKey)}</span>
                    </label>
                  ))}
                </div>
              )}
            </div>
          </div>

          <div className="modal-actions">
            <button type="button" className="btn btn-ghost" onClick={onCloseCustom} disabled={customModal.saving}>
              {t("common.cancel")}
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={customModal.saving || !customModal.modelId.trim()}
              onClick={onSubmitCustom}
            >
              {customModal.saving
                ? t("models.customSaving")
                : (customModal.mode === "add" ? t("models.customAddBtn") : t("models.customEditBtn"))}
            </button>
          </div>
        </ModalDialog>
      )}
    </>
  );
}
