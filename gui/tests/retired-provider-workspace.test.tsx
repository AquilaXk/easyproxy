import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { LanguageProvider } from "../src/i18n/provider";
import { en } from "../src/i18n/en";
import { de } from "../src/i18n/de";
import { fr } from "../src/i18n/fr";
import { ja } from "../src/i18n/ja";
import { ko } from "../src/i18n/ko";
import { pt } from "../src/i18n/pt";
import { ru } from "../src/i18n/ru";
import { tr } from "../src/i18n/tr";
import { vi } from "../src/i18n/vi";
import { zh } from "../src/i18n/zh";
import { zhTW } from "../src/i18n/zh-TW";
import { AccountQuotaTable } from "../src/components/provider-workspace/AccountQuotaTable";
import ProviderDetails from "../src/components/provider-workspace/ProviderDetails";
import ProviderOverview from "../src/components/provider-workspace/ProviderOverview";
import { RETIRED_PROVIDER_GUIDE_URL, RETIRED_PROVIDER_REASON } from "../src/provider-workspace/retired-provider";
import type { WorkspaceItem } from "../src/provider-workspace/catalog";

const retired: WorkspaceItem = {
  name: "google-antigravity", adapter: "google", authMode: "oauth", baseUrl: "https://daily-cloudcode-pa.googleapis.com",
  models: ["gemini-3.8-flash"], disabled: true, unsupportedReason: RETIRED_PROVIDER_REASON,
};
const live: WorkspaceItem = { name: "fixture", adapter: "openai-chat", baseUrl: "https://fixture.invalid/v1", models: ["model"], hasApiKey: true };
const render = (node: React.ReactNode) => renderToStaticMarkup(<LanguageProvider>{node}</LanguageProvider>);
const noop = () => {};

test("a retired provider shows the translated reason with the guide link and drops the parts that no longer apply", () => {
  const markup = render(<ProviderOverview item={retired} apiBase="" onOpenConnect={noop} onOpenModelsTab={noop} onEditSettings={noop} />);
  expect(markup).toContain("Antigravity terms forbid");
  expect(markup).toContain(`href="${RETIRED_PROVIDER_GUIDE_URL}"`);
  expect(markup).toContain(en["pws.retired.guideLink"]);
  expect(markup).not.toContain(en["pws.firstResponse.openConnect"]);
  expect(markup).not.toContain(en["pws.firstResponse.openProviderModels"]);
  expect(markup).not.toContain(en["pws.testConnection"]);
  expect(markup).not.toContain(en["pws.editSettings"]);
  expect(markup).not.toContain(`aria-label="${en["pws.authSummary"]}"`);
  expect(markup).not.toContain('class="pws-first-response"');
  // The same overview keeps all of it for an ordinary provider.
  const ordinary = render(<ProviderOverview item={live} apiBase="" onOpenConnect={noop} onOpenModelsTab={noop} onEditSettings={noop} />);
  expect(ordinary).toContain(en["pws.testConnection"]);
  expect(ordinary).toContain('class="pws-first-response"');
  expect(ordinary).not.toContain(en["pws.retired.guideLink"]);
  expect(ordinary).toContain(`aria-label="${en["pws.authSummary"]}"`);
});

test("the reason and its link text exist in every dashboard locale", () => {
  for (const catalog of [ko, de, fr, ja, pt, ru, tr, vi, zh, zhTW]) {
    expect(catalog["pws.retired.googleAntigravity"]).toContain("google-antigravity");
    expect(catalog["pws.retired.guideLink"]).toBeTruthy();
    expect(catalog["pws.retired.googleAntigravity"]).not.toBe(en["pws.retired.googleAntigravity"]);
  }
});

test("the enable switch of a retired provider is disabled, an ordinary one stays usable", () => {
  const props = {
    availableModels: [], hasLiveModels: false, selectedModels: [], modelRows: [], modelRevision: "r1", modelRowsReady: true,
    onOpenModels: noop, onDeselect: noop, apiBase: "", accounts: [], accountLoadState: "ready" as const,
    onSetDisabled: noop, onRemoveProvider: noop,
  };
  const retiredMarkup = render(<ProviderDetails item={retired} {...props} />);
  const ordinaryMarkup = render(<ProviderDetails item={{ ...live, disabled: true }} {...props} />);
  const switchOf = (markup: string) => /<button[^>]*role="switch"[^>]*>/.exec(markup)?.[0] ?? "";
  expect(switchOf(retiredMarkup)).toContain("disabled");
  expect(switchOf(ordinaryMarkup)).not.toContain("disabled");
  expect(retiredMarkup).not.toContain(en["pws.shareLink"]);
  expect(ordinaryMarkup).toContain(en["pws.shareLink"]);
  expect(retiredMarkup).toContain(en["pws.removeConfirmTitle"]);
});

test("stored accounts of a retired provider carry no active highlight and no healthy badge", () => {
  const account = { id: "a1", label: "one@example.test", plan: null, active: true, paused: false };
  const stored = render(<AccountQuotaTable stored accounts={[account]} renderRowContent={() => ({ account: "one@example.test", actions: null, details: [] })} />);
  const ordinary = render(<AccountQuotaTable accounts={[account]} renderRowContent={() => ({ account: "one@example.test", actions: null, details: [] })} />);
  expect(ordinary).toContain("aqt-group--active");
  expect(ordinary).toContain(en["acctTable.flag.ok"]);
  expect(stored).not.toContain("aqt-group--active");
  expect(stored).not.toContain(en["acctTable.flag.ok"]);
  expect(en["pws.retired.storedAccounts"]).not.toBe(en["pws.availableAccounts"]);
  for (const catalog of [ko, de, fr, ja, pt, ru, tr, vi, zh, zhTW]) {
    expect(catalog["pws.retired.storedAccounts"]).not.toBe(catalog["pws.availableAccounts"]);
  }
});
