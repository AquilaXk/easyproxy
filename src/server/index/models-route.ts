import type { ServeOptionsContext } from "./serve-contract";
import { modelAliasIdPromoter } from "./model-alias-id";
import { knownModelIdsForProvider } from "../../router";
import { OPENAI_CODEX_PROVIDER_ID } from "../../providers/openai-tiers";
import { providerCodexAccountMode } from "../../providers/registry";
import {
  codexAccountNamespaceEntries,
  isMainCodexAccountTarget,
} from "../../codex/account-namespaces";
import { MAIN_CODEX_ACCOUNT_ID } from "../../codex/main-account";
import {
  availableAccountGatedNativeModels,
  codexModelEntitlementStateForAccount,
} from "../../codex/model-entitlements";
import { resolveAdmittedCodexModelEntitlements } from "../../codex/model-entitlement-admission";
import { CatalogGatherBusyError } from "../../codex/catalog/provider-fetch";
import { formatErrorResponse } from "../../bridge";
import {
  isAllowedRequestOrigin,
  jsonResponse,
  resolveApiAuth,
  type RequestPolicyView,
  withCors,
} from "../auth-cors";
import { resolveAdmissionModelScope, routeAllowedByScope } from "../admission-model-scope";
import { desktopSnapshotBusyResponse, renderAnthropicModelListing } from "./anthropic-model-listing";
import { buildDesktopDiscoveryInputs } from "../../claude/desktop-discovery-inputs";
import { observeModelCacheRevision } from "../../codex/model-cache";
import { fetchAllModels } from "../management-api";
import { recordCursorSeen } from "../../integrations/cursor-seen";
import { detectCursorInstalls } from "../../integrations/cursor-detect";
import { loadCursorEffortTable } from "../../integrations/cursor-effort-table";
import { expandCursorEffortRow, knownEffortRowIds } from "../effort-row";
import { catalogFastRowEligible, expandFastRow } from "../fast-row";
import { grokEffortFields, modelCapabilityFields } from "../models-capabilities";

export async function handleModelsListingRoute(
  req: Request,
  url: URL,
  policy: RequestPolicyView,
  ctx: ServeOptionsContext,
): Promise<Response> {
  let config = ctx.config;
  const { deps } = ctx;
  const admission = resolveApiAuth(req, policy);
  if (!admission) return withCors(formatErrorResponse(401, "authentication_error", "easyproxy API key required"), req, policy);
  if (!isAllowedRequestOrigin(req, policy)) {
    return withCors(formatErrorResponse(403, "origin_rejected", "cross-origin data-plane request blocked"), req, policy);
  }
  const wantsDesktopConfig = url.searchParams.get("format") === "desktop-config";
  if (wantsDesktopConfig && (url.searchParams.get("ids") === "cli" || url.searchParams.has("client_version"))) {
    return jsonResponse({ error: "Desktop config format cannot use CLI or client-version selectors" }, 400, req, policy);
  }
  recordCursorSeen(req.headers);
  const providerContentRevisions = new Map<string, string>();
  const canInstallAliases = () => config === ctx.config
    && [...providerContentRevisions].every(([provider, revision]) => observeModelCacheRevision(provider) === revision);
  let goModels;
  let modelEntitlements;
  try {
    [goModels, modelEntitlements] = await Promise.all([
      fetchAllModels(config, { providerContentRevisions, allowSuperseded: true, publishProjection: projection => { config = projection; } }),
      resolveAdmittedCodexModelEntitlements(config, {
        clientVersion: url.searchParams.get("client_version"),
        signal: req.signal,
      }),
    ]);
  } catch (error) {
    if (error instanceof CatalogGatherBusyError) {
      if (wantsDesktopConfig && !canInstallAliases()) return desktopSnapshotBusyResponse(req, policy);
      return withCors(new Response(JSON.stringify({ error: { type: "server_error", code: "catalog_busy", message: error.message } }), {
        status: 503,
        headers: { "content-type": "application/json", "Retry-After": "1" },
      }), req, policy);
    }
    throw error;
  }
  const {
    accountBoundNativeOpenAiSlugsBySelector,
    configuredNativeAliasSlugs,
    desktopAllowlistSuppressedNativeSlugs,
    disabledNativeSlugs,
    exactComboCatalogSlugs,
    NATIVE_OPENAI_MODELS,
    nativeContextLimits,
    nativeInputModalities,
    nativeOpenAiContextWindow,
    nativeOpenAiMaxOutputTokens,
    nativeOpenAiContextTier,
    nativeOpenAiSlugs,
    nativeReasoningEfforts,
    nativeDefaultReasoningEffort,
    shouldIncludeAccountBoundNativeOpenAi,
    shouldIncludeNativeOpenAi,
    uniqueCatalogModelsForRawPublicList,
    visibleCodexAccountSelectors,
    visibleNativeSlugs,
    desktopVisibleNativeSlugs,
  } = await import("../../codex/catalog");
  const { ACCOUNT_GATED_NATIVE_OPENAI_MODELS } = await import("../../codex/catalog/native-models");
  const includeNativeOpenAi = shouldIncludeNativeOpenAi(config);
  const includeAccountBoundNativeOpenAi = shouldIncludeAccountBoundNativeOpenAi(config);
  const bareEligibleAccountIds = providerCodexAccountMode(
    OPENAI_CODEX_PROVIDER_ID,
    config.providers[OPENAI_CODEX_PROVIDER_ID],
  ) === "direct" ? new Set([MAIN_CODEX_ACCOUNT_ID]) : undefined;
  const availableBareGatedNativeSlugs = availableAccountGatedNativeModels(
    modelEntitlements,
    bareEligibleAccountIds,
  );
  const availableAccountGatedNativeSlugs = availableAccountGatedNativeModels(modelEntitlements);
  const availableBareNativeSlugs = NATIVE_OPENAI_MODELS.filter(slug => (
    !ACCOUNT_GATED_NATIVE_OPENAI_MODELS.has(slug) || availableBareGatedNativeSlugs.has(slug)
  ));
  const availableAccountNativeSlugs = NATIVE_OPENAI_MODELS.filter(slug => (
    !ACCOUNT_GATED_NATIVE_OPENAI_MODELS.has(slug) || availableAccountGatedNativeSlugs.has(slug)
  ));
  const nativeSlugs = includeNativeOpenAi
    ? nativeOpenAiSlugs().filter(slug => (
        !ACCOUNT_GATED_NATIVE_OPENAI_MODELS.has(slug) || availableBareGatedNativeSlugs.has(slug)
      ))
    : [];
  const disabledNatives = disabledNativeSlugs(config);
  const disabledModels = new Set(config.disabledModels ?? []);
  const exactComboSlugs = exactComboCatalogSlugs(config);
  const shadowedNativeSlugs = configuredNativeAliasSlugs(config);
  const suppressedBareNativeSlugs = new Set([
    ...desktopAllowlistSuppressedNativeSlugs(config),
    ...[...ACCOUNT_GATED_NATIVE_OPENAI_MODELS].filter(slug => !availableBareGatedNativeSlugs.has(slug)),
  ]);
  const accountSelectors = includeAccountBoundNativeOpenAi
    ? visibleCodexAccountSelectors(config)
    : [];
  const accountTargets = new Map(codexAccountNamespaceEntries(config));
  const accountNativeSlugsBySelector = includeAccountBoundNativeOpenAi
    ? new Map([...accountBoundNativeOpenAiSlugsBySelector(config)].map(([selector, slugs]) => {
      const target = accountTargets.get(selector);
      const accountId = target && isMainCodexAccountTarget(target) ? MAIN_CODEX_ACCOUNT_ID : target;
      return [selector, slugs.filter(slug => (
        !ACCOUNT_GATED_NATIVE_OPENAI_MODELS.has(slug)
        || (accountId !== undefined
          && codexModelEntitlementStateForAccount(modelEntitlements, accountId, slug) === "granted")
      ))] as const;
    }))
    : new Map<string, readonly string[]>();
  const accountNativeSlugs = [...new Set(
    [...accountNativeSlugsBySelector.values()].flatMap(slugs => [...slugs]),
  )];
  const desktopInputs = buildDesktopDiscoveryInputs({
    config, models: goModels, modelEntitlements,
    desktopNativeCandidates: desktopVisibleNativeSlugs(config),
  });
  const goOrdered = desktopInputs.routedModels;
  const wantsAnthropicList = wantsDesktopConfig || req.headers.get("anthropic-version") !== null
    || url.searchParams.get("flavor") === "anthropic";
  const nativeFastEligible = (metadataId: string): boolean =>
    catalogFastRowEligible(config, { provider: OPENAI_CODEX_PROVIDER_ID, id: metadataId, native: true });
  const catalogRowFastEligible = (m: { provider: string; id: string; supportsServiceTier?: boolean }): boolean =>
    catalogFastRowEligible(config, m);

  if (wantsAnthropicList && !url.searchParams.has("client_version")) {
    return renderAnthropicModelListing({
      req, url, policy, config, desktopInputs, wantsDesktopConfig, canInstallAliases,
      fastEligible: model => model.provider === "native"
        ? nativeFastEligible(model.id)
        : catalogRowFastEligible(model),
    });
  }
  if (url.searchParams.has("client_version")) {
    const { buildCodexModelList } = await import("../codex-model-list");
    return jsonResponse(buildCodexModelList({
      config, nativeSlugs, availableAccountNativeSlugs, accountNativeSlugs,
      accountNativeSlugsBySelector, goOrdered, exactComboSlugs, accountSelectors,
      suppressedBareNativeSlugs, disabledModels, roster: { snapshot: modelEntitlements, accountTargets },
    }), 200, req, policy);
  }
  const nativeLimits = nativeContextLimits(config);
  const nativeContextInput = (metadataId: string) => {
    const tier = nativeOpenAiContextTier(metadataId, nativeLimits);
    return tier
      ? { contextWindow: tier.defaultWindow, longContextWindow: tier.longWindow }
      : { contextWindow: nativeOpenAiContextWindow(metadataId, nativeLimits) };
  };
  const nativeModelRow = (id: string, metadataId = id) => ({
    id,
    object: "model",
    created: 0,
    owned_by: "openai",
    ...grokEffortFields(
      nativeReasoningEfforts(metadataId),
      nativeDefaultReasoningEffort(metadataId),
    ),
    ...modelCapabilityFields({
      reasoningEfforts: nativeReasoningEfforts(metadataId),
      ...nativeContextInput(metadataId),
      maxOutputTokens: nativeOpenAiMaxOutputTokens(metadataId),
      inputModalities: nativeInputModalities(metadataId),
    }),
  });
  const cursorFastIdForListing = config.fastMode === true
    ? await (async () => {
      const { cursorFastIdFor } = await import("../../adapters/cursor/catalog");
      return (modelId: string, provider = "cursor") => provider === "cursor" ? cursorFastIdFor(modelId) : undefined;
    })()
    : null;
  const selectorNativeSlugs = accountSelectors.length > 0
    ? availableBareNativeSlugs.filter(slug => !disabledNatives.has(slug))
    : [];
  const bareSelectorNativeSlugs = accountSelectors.length > 0
    ? selectorNativeSlugs
    : [];
  const visibleNatives = includeNativeOpenAi
    ? accountSelectors.length > 0
      ? bareSelectorNativeSlugs.filter(slug => !shadowedNativeSlugs.has(slug))
      : visibleNativeSlugs(config)
    : [];
  const visibleAccountNatives = accountSelectors.flatMap(selector =>
    (accountNativeSlugsBySelector.get(selector) ?? []).filter(metadataId => !disabledNatives.has(metadataId)).flatMap(metadataId => {
      const id = `${selector}/${metadataId}`;
      return disabledModels.has(id) ? [] : [{ id, metadataId }];
    })
  );
  const listScope = resolveAdmissionModelScope(config, admission);
  const listAllows = (providerName: string, modelId: string): boolean =>
    routeAllowedByScope(listScope, { providerName, modelId });
  const effortRowsEnabled = config.cursorEffortRows === true;
  const fastRowsEnabled = config.fastRows !== false;
  const effortRowKnownIds = effortRowsEnabled || fastRowsEnabled
    ? knownEffortRowIds(config)
    : undefined;
  const privateInference = effortRowsEnabled
    ? detectCursorInstalls().find(install => install.build === "private-inference")
    : undefined;
  const cursorEffortTable = effortRowsEnabled
    ? (deps.managementApi?.loadCursorEffortTable ?? loadCursorEffortTable)(privateInference)
    : null;
  const expandedNativeModelRow = (id: string, metadataId = id) => {
    const reasoningEfforts = nativeReasoningEfforts(metadataId);
    return expandCursorEffortRow(nativeModelRow(id, metadataId), reasoningEfforts, config, {
      knownIds: effortRowKnownIds,
      table: cursorEffortTable,
      supportsReasoning: reasoningEfforts.length > 0,
    }).flatMap(row => expandFastRow(
      row,
      row.id === id && nativeFastEligible(metadataId),
      config,
      effortRowKnownIds,
    ));
  };
  const promoteAliasId = modelAliasIdPromoter(config);
  const { effectiveModelAliases } = await import("../../providers/default-aliases");
  const aliasViews = new Map<string, ReturnType<typeof effectiveModelAliases>>();
  const routedRows = uniqueCatalogModelsForRawPublicList(goOrdered)
    .filter(m => listAllows(m.provider, m.id))
    .map(m => {
      const fastModelId = cursorFastIdForListing?.(m.id, m.provider);
      const publicId = m.alias ?? `${m.provider}/${fastModelId ?? m.id}`;
      const isCombo = m.provider === "combo" && exactComboSlugs.has(publicId);
      const provider = config.providers[m.provider];
      let aliases = aliasViews.get(m.provider);
      if (provider && aliases === undefined) {
        aliases = effectiveModelAliases(config, provider, knownModelIdsForProvider(m.provider, provider, config), m.provider);
        aliasViews.set(m.provider, aliases);
      }
      const effective = aliases?.get(m.id);
      const effectiveId = !isCombo && !fastModelId && effective
        ? promoteAliasId(m.provider, m.id, effective.alias, catalogRowFastEligible(m)) ?? publicId
        : publicId;
      const row = {
        id: effectiveId,
        object: "model",
        created: 0,
        owned_by: isCombo ? "openai" : (m.owned_by ?? m.provider),
        ...(isCombo ? { is_combo: true } : {}),
        ...(effective ? { alias_of: `${provider?.alias || m.provider}/${effective.alias}` } : {}),
        ...(effectiveId !== publicId ? { native_id: publicId } : {}),
        ...grokEffortFields(m.reasoningEfforts ?? [], m.defaultReasoningEffort),
        ...modelCapabilityFields({
          supportsReasoning: m.supportsReasoning, supportsReasoningEffort: m.supportsReasoningEffort,
          supportsThinkingToggle: m.supportsThinkingToggle, defaultThinkingEnabled: m.defaultThinkingEnabled,
          reasoningEfforts: m.reasoningEfforts,
          contextWindow: m.contextWindow,
          maxOutputTokens: m.maxOutputTokens,
          inputModalities: m.inputModalities,
        }),
      };
      return expandCursorEffortRow(row, m.reasoningEfforts, config, {
        knownIds: effortRowKnownIds,
        table: cursorEffortTable,
        supportsReasoning: (m.reasoningEfforts ?? []).length > 0,
      }).flatMap(expanded => expandFastRow(
        expanded,
        expanded.id === row.id && catalogRowFastEligible(m),
        config,
        effortRowKnownIds,
      ));
    });
  const data = [
    ...visibleNatives
      .filter(id => listAllows(OPENAI_CODEX_PROVIDER_ID, id))
      .flatMap(id => expandedNativeModelRow(id)),
    ...visibleAccountNatives
      .filter(({ metadataId }) => listAllows(OPENAI_CODEX_PROVIDER_ID, metadataId))
      .flatMap(({ id, metadataId }) => expandedNativeModelRow(id, metadataId)),
    ...routedRows.flat(),
  ];
  return jsonResponse({ object: "list", data }, 200, req, policy);
}
