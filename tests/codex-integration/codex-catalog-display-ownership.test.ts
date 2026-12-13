import { ManagementRequest as Request } from "../helpers/server/management-auth";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codexAccountGatedCanonicalWireModel } from "../../src/server/responses/core";
import type { BundledCatalogDeps } from "../../src/codex/catalog/bundled";
import { ACCOUNT_GATED_NATIVE_OPENAI_MODELS } from "../../src/codex/catalog/native-models";
import { isGpt56NativeSlug } from "../../src/codex/catalog/effort";
import { nativeOpenAiContextTier, nativeOpenAiMaxInputTokens } from "../../src/codex/catalog";
import { shouldUpgradeToUpstreamEntry } from "../../src/codex/catalog/metadata";
import { applyNativeVisibility, augmentRoutedModelsWithMetadata, augmentRoutedModelsWithRegistryOpenAiApiRows, buildCatalogEntries, buildComboCatalogOmission, catalogModelSlug, clampCatalogModelsToCodexSupport, clampEntryToCodexSupportedEfforts, clampedDefaultEffort, CODEX_ACCOUNT_BOUND_CATALOG_KIND, CODEX_NATIVE_ALIAS_CATALOG_KIND, comboCatalogOmissionReason, deriveComboCatalogModel, exactComboCatalogSlugs, filterCatalogVisibleModels, filterSupportedNativeSlugs, gatherRoutedModels as gatherRoutedModelsDirect, isDatedVariantId, isMediaGenerationModelId, loadBundledCodexCatalog, materializeBundledCodexCatalog, mergeCatalogEntriesForSync, NATIVE_DAYBREAK_BLUE_MODEL, NATIVE_GPT6_ASTRA_MODEL, NATIVE_OPENAI_MODELS, nativeDefaultReasoningEffort, nativeInputModalities, nativeOpenAiCapabilitySourceSlug, nativeOpenAiContextWindow, nativeReasoningEfforts, normalizeRoutedCatalogEntry, resetCatalogRuntimeStateForTests, resetOpenAiApiCatalogWarningStateForTests, resolveComboCatalogMember, shouldExposeRoutedModel, upstreamNativeEntry } from "../../src/codex/catalog";
import { accountBoundNativeOpenAiSlugsBySelector, observedAccountBoundNativeEntries } from "../../src/codex/catalog";
import { applyProviderConfigHints, fetchProviderModels, mergeConfiguredModelsIntoLiveCatalog } from "../../src/codex/catalog/provider-fetch";
import {
  CODEX_CUSTOM_MODEL_CATALOG_KIND,
  CODEX_PROVIDER_MODEL_CATALOG_KIND,
  ensureStrictCatalogFields,
  findNativeTemplate,
  findSupportedNativeTemplate,
  normalizeServiceTiers,
} from "../../src/codex/catalog/parsing";
import { withStubbedProviderFetch } from "../helpers/codex/catalog-provider-fetch";
import {
  CURSOR_STATIC_MODELS,
  filterCursorConfiguredModelsByLiveDiscovery,
  cursorModelContextWindows,
  cursorModelIds,
  cursorModelInputModalities,
  cursorModelReasoningEfforts,
} from "../../src/adapters/cursor/discovery";
import { getModelMetadata, resolveMetadataProvider } from "../../src/generated/model-metadata";
import { resetCodexModelEntitlementCacheForTests, seedCodexModelEntitlementsForTests } from "../../src/codex/model-entitlements";
import {
  clearModelCache,
  getProviderDiscoveryStatus,
  getStaleCached,
  markProviderDiscoveryFailed,
  setCached,
  type ProviderModelDiscoveryStatus,
} from "../../src/codex/model-cache";
import type { EpxConfig, EpxProviderConfig } from "../../src/types";
import { COMBO_NAMESPACE } from "../../src/combos";
import type { NormalizedComboConfig } from "../../src/combos/types";
import { enrichProviderFromRegistry, providerConfigSeed } from "../../src/providers/derive";
import { PROVIDER_REGISTRY } from "../../src/providers/registry";
import { providerMatchesRegistryTransportWithStaticGuards } from "../../src/providers/static-model-discovery";
import { enrichProviderFromCatalog } from "../../src/oauth/key-providers";
import { handleManagementAPI } from "../../src/server/management-api";
import { OAUTH_PROVIDERS } from "../../src/oauth";
import {
  catalogEntryEfforts,
  clampCatalogModelsToObservedCodexSupport,
  supportedCodexReasoningEffortsFromObservedCatalog,
} from "../../src/codex/catalog/effort";
import {
  CANONICAL_NATIVE_CATALOG_CONTENT_POLICY,
  mergeCatalogEntriesFromObservedState,
  syncCatalogModels,
  type ObservedCatalogMergeInput,
} from "../../src/codex/catalog/sync";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { saveConfig } from "../../src/config";
import { SUBAGENT_MODELS_VERSION } from "../../src/config/subagent-models";
import { captureCatalogAdmissionSnapshot } from "../../src/codex/catalog-admission";
import { convergeCodexCatalog } from "../../src/codex/convergence";
import { resetCodexRuntimeResolveCacheForTests } from "../../src/codex/runtime";
import { resolveCodexCatalogSerializationDatabasePath, resolveEffectiveUserIdentity } from "../../src/codex/user-identity";
import { CODEX_FORWARD_BASE_URL } from "../../src/providers/openai-tiers";
import { NEUTRAL_IDENTITY_LINE } from "../../src/adapters/identity";

const originalFetch = globalThis.fetch;

function withBundledCatalogFixture<T>(models: unknown[], read: (deps: BundledCatalogDeps) => T): T {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "epx-bundled-catalog-")));
  const command = join(root, process.platform === "win32" ? "codex.exe" : "codex"), calls: unknown[][] = [];
  try {
    writeFileSync(command, "fixture only; execution must stay injected", { mode: 0o700 });
    const result = read({ commandCandidates: () => [command], execFileSync: (file, args) => {
      calls.push([file, args]); return JSON.stringify({ models });
    } });
    expect(calls).toEqual([[command, ["debug", "models", "--bundled"]]]);
    return result;
  } finally { removeTreeWithRetry(root); }
}

/**
 * Discovery runs on the pinned outbound transport, which does not read
 * `globalThis.fetch`. These tests stub that global, so every config gets the
 * caller-owned executor that hands control back to the stub.
 */
const gatherRoutedModels: typeof gatherRoutedModelsDirect = (config, options) =>
  gatherRoutedModelsDirect(withStubbedProviderFetch(config), options);

afterEach(() => {
  globalThis.fetch = originalFetch;
  clearModelCache();
  resetOpenAiApiCatalogWarningStateForTests();
  resetCodexModelEntitlementCacheForTests();
});

function normalizedCombo(
  overrides: Partial<NormalizedComboConfig> = {},
): NormalizedComboConfig {
  return {
    strategy: "failover",
    stickyLimit: 1,
    defaultEffort: "medium",
    reasoningEffortMode: "strict",
    imageInput: "auto",
    alias: null,
    nativeAlias: false,
    displayName: null,
    targets: [
      { provider: "a", model: "m1", weight: 1 },
      { provider: "b", model: "m2", weight: 1 },
    ],
    ...overrides,
  };
}

async function providerDiscoveryDto(provider: string): Promise<Record<string, unknown>> {
  const requestUrl = new URL("http://127.0.0.1/api/providers");
  const response = await handleManagementAPI(
    new Request(requestUrl),
    requestUrl,
    {
      port: 10100,
      defaultProvider: provider,
      providers: {
        [provider]: {
          adapter: "openai-chat",
          baseUrl: "https://api.example.test/v1",
          models: [],
        },
      },
    },
  );
  const providers = await response!.json() as Array<Record<string, unknown>>;
  return providers[0] ?? {};
}

/**
 * Drive the real discovery path (not `markProviderDiscoveryOk` directly) and read the
 * live-model provenance back out of `/api/selected-models`. Calling the marker by hand would
 * still pass if a production branch forgot to record the count.
 */
async function liveModelCountAfterDiscovery(provider: string, models: string[] | "fail"): Promise<number | undefined> {
  const config = {
    port: 10100,
    defaultProvider: provider,
    providers: {
      [provider]: {
        adapter: "openai-chat",
        baseUrl: "https://api.example.test/v1",
        apiKey: "k",
        liveModels: true,
        models: ["configured-fallback"],
        fetch: ((input: RequestInfo | URL) => globalThis.fetch(input)) as typeof fetch,
      },
    },
  } as unknown as Parameters<typeof handleManagementAPI>[2];

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    if (!String(input).includes("/models")) return new Response(null, { status: 404 });
    if (models === "fail") return new Response("nope", { status: 500 });
    return Response.json({ data: models.map(id => ({ id })) });
  }) as typeof fetch;

  await gatherRoutedModels(config);

  const url = new URL("http://127.0.0.1/api/selected-models");
  const response = await handleManagementAPI(new Request(url), url, config);
  const body = await response!.json() as { liveModelCounts?: Record<string, number> };
  return body.liveModelCounts?.[provider];
}


describe("Google Gemini catalog metadata", () => {
  test("normalizes Gemini 3.6 Flash to the repository-standard Codex reasoning ladder", async () => {
    const google = {
      adapter: "google",
      baseUrl: "https://generativelanguage.googleapis.com",
      authMode: "key" as const,
      liveModels: false,
    };
    enrichProviderFromRegistry("google", google);
    const models = await gatherRoutedModels({
      port: 0,
      defaultProvider: "google",
      providers: { google },
    });
    const entry = buildCatalogEntries(nativeTemplate(), [], models)
      .find(row => row.slug === "google/gemini-3.6-flash");

    // The registry ladder declares minimal for Gemini 3.6 Flash; it now flows through
    // (previously sanitize silently dropped it) plus the mock top rungs for subagent spawns.
    expect((entry?.supported_reasoning_levels as Array<{ effort: string }>).map(level => level.effort))
      .toEqual(["minimal", "low", "medium", "high", "max", "ultra"]);
    expect(entry?.input_modalities).toEqual(["text", "image"]);
    expect(entry?.context_window).toBe(1_048_576);
  });
});

describe("Cursor Kimi K3 catalog default effort", () => {
  // Regression for the effort-tier ladder added with cursor/kimi-k3: the Cursor ladder is
  // low/high/max with NO medium rung, so applyReasoningLevels' medium -> high -> first
  // preference would settle default_reasoning_level on "high" unless the registry supplies a
  // default. Kimi documents `max` as K3's API default, and a "high" default makes the picker
  // send high explicitly so the request builder never falls back to kimi-k3-max.
  test("keeps max as the catalog default instead of falling back to high", async () => {
    const cursor = {
      adapter: "cursor",
      authMode: "oauth" as const,
      liveModels: false,
    };
    enrichProviderFromRegistry("cursor", cursor);
    const models = await gatherRoutedModels({
      port: 0,
      defaultProvider: "cursor",
      providers: { cursor },
    });
    const entry = buildCatalogEntries(nativeTemplate(), [], models)
      .find(row => row.slug === "cursor/kimi-k3");

    expect(entry).toBeDefined();
    expect((entry?.supported_reasoning_levels as Array<{ effort: string }>).map(level => level.effort))
      .toEqual(["low", "high", "max", "ultra"]);
    expect(entry?.default_reasoning_level).toBe("max");
  });
});

describe("provider discovered model display names", () => {
  const provider = {
    adapter: "openai-responses",
    baseUrl: "https://api.x.ai/v1",
    modelDisplayNames: { "grok-4.6": "Grok 4.6" },
  };

  test("an exact provider model id receives the configured display name without losing catalog metadata", () => {
    const discovered = {
      provider: "xai",
      id: "grok-4.6",
      displayName: "Provider Grok",
      contextWindow: 131_072,
      maxInputTokens: 100_000,
      autoCompactTokenLimit: 90_000,
      inputModalities: ["text", "image"],
      reasoningEfforts: ["low", "high"],
      defaultReasoningEffort: "high",
      supportsReasoningSummaries: true,
      supportsVerbosity: false,
      priority: 17,
      fallbackModels: ["grok-4.5"],
      owned_by: "xai",
    } as const;

    const output = applyProviderConfigHints("xai", provider, discovered);
    const { displayName: _beforeDisplayName, ...beforeIdentity } = discovered;
    const { displayName: _afterDisplayName, ...afterIdentity } = output;

    expect(output.displayName).toBe("Grok 4.6");
    expect(afterIdentity).toEqual({
      ...beforeIdentity,
      maxOutputTokens: 500_000,
      // Classified by the 2026-09-13 OAuth-lane probe: grok-4.6 is Fast-eligible on
      // either xAI transport, so the hint fills the capability and its description.
      supportsServiceTier: true, supportsUltraFastTier: false, supportsFlexTier: false,
      fastTierDescription: "Priority processing; tier pricing applies on key auth only",
    });
    expect(catalogModelSlug(output)).toBe("xai/grok-4.6");
  });

  test("output ceilings prefer live metadata and only model-scoped config may narrow", () => {
    const generated = applyProviderConfigHints("xai", {
      ...provider,
      defaultMaxOutputTokens: 1,
    }, { provider: "xai", id: "grok-4.6" });
    expect(generated.maxOutputTokens).toBe(500_000);

    const narrowed = applyProviderConfigHints("xai", {
      ...provider,
      modelMaxOutputTokens: { "grok-4.6": 64_000 },
    }, { provider: "xai", id: "grok-4.6", maxOutputTokens: 128_000 });
    expect(narrowed.maxOutputTokens).toBe(64_000);

    const discoveredSmaller = applyProviderConfigHints("xai", {
      ...provider,
      modelMaxOutputTokens: { "grok-4.6": 64_000 },
    }, { provider: "xai", id: "grok-4.6", maxOutputTokens: 32_000 });
    expect(discoveredSmaller.maxOutputTokens).toBe(32_000);

    const defaultOnly = applyProviderConfigHints("unknown", {
      ...provider,
      defaultMaxOutputTokens: 1,
    }, { provider: "unknown", id: "unknown-model" });
    expect(defaultOnly.maxOutputTokens).toBeUndefined();
  });

  test("display names use exact case-sensitive ids and stay provider scoped", () => {
    const wrongCase = applyProviderConfigHints("xai", provider, { provider: "xai", id: "GROK-4.6" });
    const otherProvider = applyProviderConfigHints("other", {
      ...provider,
      modelDisplayNames: { "grok-4.6": "Other Grok" },
    }, { provider: "other", id: "grok-4.6" });

    expect(wrongCase.displayName).toBeUndefined();
    expect(otherProvider.displayName).toBe("Other Grok");
  });

  test("provider metadata remains when no operator display name exists", () => {
    const output = applyProviderConfigHints("xai", {
      ...provider,
      modelDisplayNames: undefined,
    }, {
      provider: "xai",
      id: "grok-4.6",
      displayName: "Provider Grok",
    });

    expect(output.displayName).toBe("Provider Grok");
  });

  test("a configured display name emits into the Codex picker without changing its slug", () => {
    const model = applyProviderConfigHints("xai", provider, { provider: "xai", id: "grok-4.6" });
    const row = buildCatalogEntries(nativeTemplate(), [], [model])
      .find(entry => entry.slug === "xai/grok-4.6");

    expect(row?.display_name).toBe("Grok 4.6");
    expect(row?.slug).toBe("xai/grok-4.6");
  });

  test("the label survives static, live, and configured failure catalog paths", async () => {
    const staticModels = await gatherRoutedModels({
      defaultProvider: "display-static",
      providers: {
        "display-static": {
          adapter: "openai-chat",
          baseUrl: "https://static.example.test/v1",
          liveModels: false,
          models: ["model-a"],
          modelDisplayNames: { "model-a": "Static Model" },
        },
      },
    });
    expect(staticModels).toContainEqual(expect.objectContaining({
      provider: "display-static",
      id: "model-a",
      displayName: "Static Model",
    }));

    globalThis.fetch = (async () => new Response(JSON.stringify({
      data: [{ id: "model-a", name: "Provider Model" }],
    }), { headers: { "content-type": "application/json" } })) as typeof fetch;
    const liveModels = await gatherRoutedModels({
      defaultProvider: "display-live",
      providers: {
        "display-live": {
          adapter: "openai-chat",
          baseUrl: "https://93.184.216.34/v1",
          apiKey: "sk-test",
          modelDisplayNames: { "model-a": "Live Model" },
        },
      },
    });
    expect(liveModels).toContainEqual(expect.objectContaining({
      provider: "display-live",
      id: "model-a",
      displayName: "Live Model",
    }));

    globalThis.fetch = (async () => new Response(null, { status: 503 })) as typeof fetch;
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const failedModels = await gatherRoutedModels({
        defaultProvider: "display-failure",
        providers: {
          "display-failure": {
            adapter: "openai-chat",
            baseUrl: "https://93.184.216.34/v1",
            apiKey: "sk-test",
            models: ["model-a"],
            modelDisplayNames: { "model-a": "Failure Model" },
          },
        },
      });
      expect(failedModels).toContainEqual(expect.objectContaining({
        provider: "display-failure",
        id: "model-a",
        displayName: "Failure Model",
      }));
    } finally {
      warning.mockRestore();
    }
  });

  test("a stale cached row receives the current operator label on every gather", async () => {
    const providerName = "display-stale";
    setCached(providerName, [{
      provider: providerName,
      id: "model-a",
      displayName: "Old Provider Name",
    }], Date.now() - 10_000);
    globalThis.fetch = (async () => new Response(null, { status: 503 })) as typeof fetch;
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const config = {
        modelCacheTtlMs: 1,
        defaultProvider: providerName,
        providers: {
          [providerName]: {
            adapter: "openai-chat" as const,
            baseUrl: "https://93.184.216.34/v1",
            apiKey: "sk-test",
            modelDisplayNames: { "model-a": "Current Name" },
          },
        },
      };
      const first = await gatherRoutedModels(config);
      const second = await gatherRoutedModels(config);

      expect(first).toContainEqual(expect.objectContaining({ id: "model-a", displayName: "Current Name" }));
      expect(second).toContainEqual(expect.objectContaining({ id: "model-a", displayName: "Current Name" }));
      expect(first.filter(model => catalogModelSlug(model) === `${providerName}/model-a`)).toHaveLength(1);
    } finally {
      warning.mockRestore();
      clearModelCache(providerName);
    }
  });
});

describe("configured CatalogModel displayName -> catalog display_name", () => {
  test("a routed CatalogModel displayName becomes the catalog display_name", () => {
    const model = { provider: "deepseek", id: "deepseek-v4", displayName: "DeepSeek V4", owned_by: "deepseek" };
    const entries = buildCatalogEntries(nativeTemplate(), [], [model]);
    const row = entries.find(e => e.slug === "deepseek/deepseek-v4");

    expect(row?.display_name).toBe("DeepSeek V4");
    // Routing slug is untouched — displayName is display-only.
    expect(row?.slug).toBe("deepseek/deepseek-v4");
    expect(catalogModelSlug(model)).toBe("deepseek/deepseek-v4");
  });

  test("absent displayName leaves display_name as the slug (unchanged behavior)", () => {
    const entries = buildCatalogEntries(nativeTemplate(), [], [
      { provider: "anthropic", id: "claude-sonnet-4-6", owned_by: "anthropic" },
    ]);
    const row = entries.find(e => e.slug === "anthropic/claude-sonnet-4-6");

    expect(row?.display_name).toBe("anthropic/claude-sonnet-4-6");
    expect(row?.slug).toBe("anthropic/claude-sonnet-4-6");
  });

  test("Command Code routed models relabel the picker row with distinguishable slugs", () => {
    const entries = buildCatalogEntries(nativeTemplate(), [], [
      { provider: "command-code", id: "deepseek/deepseek-v4-flash", owned_by: "command-code" },
      { provider: "commandcode", id: "deepseek/deepseek-v4.1-flash", owned_by: "commandcode" },
    ]);
    const auth = entries.find(e => e.slug === "command-code/deepseek-deepseek-v4-flash");
    const api = entries.find(e => e.slug === "commandcode/deepseek-deepseek-v4.1-flash");

    // Display-only relabel + redundant vendor-prefix drop: routing slugs stay untouched.
    expect(auth?.display_name).toBe("commandcode-auth/deepseek-v4-flash");
    expect(auth?.slug).toBe("command-code/deepseek-deepseek-v4-flash");
    expect(api?.display_name).toBe("commandcode-api/deepseek-deepseek-v4.1-flash");
    expect(api?.slug).toBe("commandcode/deepseek-deepseek-v4.1-flash");
  });

  test("empty/whitespace displayName is ignored and falls back to the slug", () => {
    const entries = buildCatalogEntries(nativeTemplate(), [], [
      { provider: "deepseek", id: "deepseek-v4", displayName: "   ", owned_by: "deepseek" },
    ]);
    const row = entries.find(e => e.slug === "deepseek/deepseek-v4");
    expect(row?.display_name).toBe("deepseek/deepseek-v4");
  });

  test("displayName never affects the routing slug, alias, or provider", () => {
    const withAlias = { provider: "combo", id: "x", alias: "fast-chat", displayName: "Fast Chat", owned_by: "combo" };
    const entries = buildCatalogEntries(nativeTemplate(), [], [withAlias], undefined, false, "default", new Set(["fast-chat"]));
    const row = entries.find(e => e.slug === "fast-chat")!;

    // The public alias is still the slug; only the label changed.
    expect(row.slug).toBe("fast-chat");
    expect(catalogModelSlug(withAlias)).toBe("fast-chat");
    expect(row.display_name).toBe("Fast Chat");
    expect(row.owned_by).toBe("combo");
  });

  test("displayName stays stable across repeated catalog sync (idempotent regeneration)", () => {
    const model = { provider: "deepseek", id: "deepseek-v4", displayName: "DeepSeek V4", owned_by: "deepseek" };
    const rebuild = () => buildCatalogEntries(nativeTemplate(), [], [model]);

    // First sync: freshly built entries merged into an empty on-disk catalog.
    const firstSync = mergeCatalogEntriesForSync([], rebuild(), new Map(), [], false);
    const firstRow = firstSync.find(e => e.slug === "deepseek/deepseek-v4")!;
    expect(firstRow.display_name).toBe("DeepSeek V4");

    // Second sync: re-derive from the SAME config and merge against the now-populated catalog.
    // Routed entries are rebuilt from gatherRoutedModels each sync, so display_name must be
    // re-derived deterministically and never drift back to the bare slug.
    const secondSync = mergeCatalogEntriesForSync(firstSync, rebuild(), new Map(), [], false);
    const secondRow = secondSync.find(e => e.slug === "deepseek/deepseek-v4")!;
    expect(secondRow.display_name).toBe("DeepSeek V4");
    expect(secondRow.slug).toBe("deepseek/deepseek-v4");
  });

  test("configured displayName does not override genuine native upstream marketing names", () => {
    // Native gpt-5.6-* entries come from the pinned upstream snapshot with their real display
    // names; they carry no CatalogModel (isRouted=false), so a configured displayName can never
    // reach them — and the fallback-quality discriminator (display_name === slug) still works.
    const entries = buildCatalogEntries(nativeTemplate(), ["gpt-5.6-sol"], []);
    const sol = entries.find(e => e.slug === "gpt-5.6-sol");
    expect(sol?.display_name).toBe("GPT-5.6-Sol");

    // A fallback-quality native (display_name stamped with the bare slug) is still upgraded to
    // the upstream entry by sync — displayName on routed models does not interfere with that path.
    const synthesizedLuna = {
      ...nativeTemplate(),
      slug: "gpt-5.6-luna",
      display_name: "gpt-5.6-luna",
      priority: 9,
    };
    const merged = mergeCatalogEntriesForSync([synthesizedLuna], [], new Map(), [], false);
    expect(merged.find(e => e.slug === "gpt-5.6-luna")?.display_name).toBe("GPT-5.6-Luna");
  });

  test("a configured customModel displayName propagates end-to-end through gatherRoutedModels", async () => {
    clearModelCache("custom-provider");
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = (() => {
      fetchCalls += 1;
      throw new Error("fetch should not be called");
    }) as typeof fetch;
    try {
      const models = await gatherRoutedModels({
        port: 10100,
        defaultProvider: "custom-provider",
        providers: {
          "custom-provider": {
            baseUrl: "https://example.invalid/v1",
            adapter: "openai-chat",
            authMode: "key",
            liveModels: false,
            models: ["baseline-model"],
          },
        },
        customModels: [
          { id: "cm-1", provider: "custom-provider", modelId: "renamed-model", displayName: "Renamed Model", addedAt: "2026-01-01T00:00:00.000Z" },
        ],
      });

      expect(fetchCalls).toBe(0);
      // The configured custom row is added alongside the provider's baseline model; displayName
      // rides only on the custom row.
      const custom = models.find(m => m.provider === "custom-provider" && m.id === "renamed-model");
      expect(custom?.displayName).toBe("Renamed Model");
      expect(custom?.catalogKind).toBe(CODEX_CUSTOM_MODEL_CATALOG_KIND);

      const entries = buildCatalogEntries(nativeTemplate(), [], models);
      const row = entries.find(e => e.slug === "custom-provider/renamed-model");
      expect(row?.display_name).toBe("Renamed Model");
      expect(row?.slug).toBe("custom-provider/renamed-model");
      expect(row?.easyproxy_catalog_kind).toBe(CODEX_CUSTOM_MODEL_CATALOG_KIND);
    } finally {
      globalThis.fetch = originalFetch;
      clearModelCache("custom-provider");
    }
  });

  test("provider and model aliases label picker rows without changing routing slugs", async () => {
    clearModelCache("google-antigravity");
    try {
      const models = await gatherRoutedModels({
        port: 10100,
        defaultProvider: "google-antigravity",
        providers: {
          "google-antigravity": {
            baseUrl: "https://example.invalid/v1",
            adapter: "openai-chat",
            liveModels: false,
            models: ["gemini-3.7-flash"],
            alias: "ga",
            modelAliases: { "gemini-3.7-flash": "g3f" },
          },
        },
      });
      const row = buildCatalogEntries(nativeTemplate(), [], models)
        .find(entry => entry.slug === "google-antigravity/gemini-3.7-flash");

      expect(row?.display_name).toBe("ga/g3f");
      expect(row?.slug).toBe("google-antigravity/gemini-3.7-flash");
    } finally {
      clearModelCache("google-antigravity");
    }
  });

  test("the issue reproduction uses the effective model alias for the picker label", async () => {
    clearModelCache("google-antigravity");
    try {
      const models = await gatherRoutedModels({
        port: 10100,
        defaultProvider: "google-antigravity",
        providers: {
          "google-antigravity": {
            adapter: "google",
            baseUrl: "https://daily-cloudcode-pa.googleapis.com",
            authMode: "oauth",
            liveModels: false,
            models: ["gemini-3.7-flash"],
            modelAliases: { "gemini-3.7-flash": "gemini-3.7" },
          },
        },
      });
      const row = buildCatalogEntries(nativeTemplate(), [], models)
        .find(entry => entry.slug === "google-antigravity/gemini-3.7-flash");

      expect(row?.display_name).toBe("google-antigravity/gemini-3.7");
      expect(row?.slug).toBe("google-antigravity/gemini-3.7-flash");
    } finally {
      clearModelCache("google-antigravity");
    }
  });

  test("an explicit custom displayName wins over an effective model alias", async () => {
    clearModelCache("google-antigravity");
    try {
      const models = await gatherRoutedModels({
        port: 10100,
        defaultProvider: "google-antigravity",
        providers: {
          "google-antigravity": {
            adapter: "google",
            baseUrl: "https://daily-cloudcode-pa.googleapis.com",
            authMode: "oauth",
            liveModels: false,
            models: ["gemini-3.7-flash"],
            modelAliases: { "gemini-3.7-flash": "gemini-3.7" },
          },
        },
        customModels: [{
          id: "custom-gemini",
          provider: "google-antigravity",
          modelId: "gemini-3.7-flash",
          displayName: "My Gemini",
          addedAt: "2026-01-01T00:00:00.000Z",
        }],
      });
      const row = buildCatalogEntries(nativeTemplate(), [], models)
        .find(entry => entry.slug === "google-antigravity/gemini-3.7-flash");

      expect(row?.display_name).toBe("My Gemini");
      expect(row?.slug).toBe("google-antigravity/gemini-3.7-flash");
    } finally {
      clearModelCache("google-antigravity");
    }
  });

  test("a case-folded live model id keeps its configured picker alias", async () => {
    clearModelCache("mixed-case-live");
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(JSON.stringify({
      data: [{ id: "LIVE-Model" }, { id: "MODEL" }, { id: "model" }],
    }), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
    try {
      const models = await gatherRoutedModels({
        port: 10100,
        defaultProvider: "mixed-case-live",
        providers: {
          "mixed-case-live": {
            adapter: "openai-chat",
            baseUrl: "https://example.invalid/v1",
            authMode: "key",
            apiKey: "test-key",
            liveModels: true,
            modelAliases: { "live-model": "short", "mOdEl": "ambiguous" },
          },
        },
      });
      const entries = buildCatalogEntries(nativeTemplate(), [], models);
      const row = entries.find(entry => entry.slug === "mixed-case-live/LIVE-Model");

      expect(row?.display_name).toBe("mixed-case-live/short");
      expect(row?.slug).toBe("mixed-case-live/LIVE-Model");
      expect(entries.find(entry => entry.slug === "mixed-case-live/MODEL")?.display_name)
        .toBe("mixed-case-live/MODEL");
      expect(entries.find(entry => entry.slug === "mixed-case-live/model")?.display_name)
        .toBe("mixed-case-live/model");
    } finally {
      globalThis.fetch = originalFetch;
      clearModelCache("mixed-case-live");
    }
  });

  test("built-in model aliases label picker rows without changing routing slugs", async () => {
    clearModelCache("builtin-alias");
    try {
      const models = await gatherRoutedModels({
        port: 10100,
        defaultProvider: "builtin-alias",
        providers: {
          "builtin-alias": {
            adapter: "openai-chat",
            baseUrl: "https://example.invalid/v1",
            liveModels: false,
            defaultAliases: true,
            models: ["grok-4.6"],
          },
        },
      });
      const row = buildCatalogEntries(nativeTemplate(), [], models)
        .find(entry => entry.slug === "builtin-alias/grok-4.6");

      expect(row?.display_name).toBe("builtin-alias/grok");
      expect(row?.slug).toBe("builtin-alias/grok-4.6");
    } finally {
      clearModelCache("builtin-alias");
    }
  });

  test("a custom row clamps its soft budget to the provider max-input ceiling", async () => {
    const models = await gatherRoutedModels({
      port: 10100,
      defaultProvider: "custom-budget",
      providers: {
        "custom-budget": {
          baseUrl: "https://custom-budget.example.test/v1",
          adapter: "openai-chat",
          liveModels: false,
          models: [],
          modelMaxInputTokens: { renamed: 60_000, contextless: 60_000 },
          modelAutoCompactTokenLimits: { renamed: 80_000, contextless: 10_000 },
        },
      },
      customModels: [{
        id: "custom-budget-row",
        provider: "custom-budget",
        modelId: "renamed",
        contextWindow: 321_000,
      }, {
        id: "custom-budget-contextless",
        provider: "custom-budget",
        modelId: "contextless",
      }],
    });
    const model = models.find(row => row.provider === "custom-budget" && row.id === "renamed");
    expect(model).toMatchObject({
      contextWindow: 321_000,
      maxInputTokens: 60_000,
      autoCompactTokenLimit: 60_000,
    });
    expect(buildCatalogEntries(nativeTemplate(), [], models)
      .find(entry => entry.slug === "custom-budget/renamed")).toMatchObject({
      context_window: 321_000,
      max_context_window: 321_000,
      auto_compact_token_limit: 60_000,
    });
    const contextless = models.find(row => row.provider === "custom-budget" && row.id === "contextless");
    expect(contextless).toMatchObject({ maxInputTokens: 60_000 });
    expect(contextless).not.toHaveProperty("autoCompactTokenLimit");
    expect(buildCatalogEntries(nativeTemplate(), [], models)
      .find(entry => entry.slug === "custom-budget/contextless")).toMatchObject({
      context_window: 128_000,
      max_context_window: 128_000,
      auto_compact_token_limit: 60_000,
    });
  });

  test("a customModel reasoning ladder overrides the inherited provider ladder end-to-end", async () => {
    clearModelCache("custom-provider");
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = (() => {
      fetchCalls += 1;
      throw new Error("fetch should not be called");
    }) as typeof fetch;
    try {
      const models = await gatherRoutedModels({
        port: 10100,
        defaultProvider: "custom-provider",
        providers: {
          "custom-provider": {
            baseUrl: "https://example.invalid/v1",
            adapter: "openai-chat",
            authMode: "key",
            liveModels: false,
            models: ["baseline-model", "renamed-model"],
            // The provider row for the same slug advertises low/high; the custom row must win.
            modelReasoningEfforts: { "baseline-model": ["low", "high"], "renamed-model": ["low", "high"] },
          },
        },
        customModels: [
          {
            id: "cm-1",
            provider: "custom-provider",
            modelId: "renamed-model",
            displayName: "Renamed Model",
            reasoningEfforts: ["medium", "max"],
            defaultReasoningEffort: "max",
            addedAt: "2026-01-01T00:00:00.000Z",
          },
        ],
      });

      expect(fetchCalls).toBe(0);
      const custom = models.find(m => m.provider === "custom-provider" && m.id === "renamed-model");
      // The explicit ladder rides on the row itself, not on the replaced provider row.
      expect(custom?.reasoningEfforts).toEqual(["medium", "max"]);
      expect(custom?.defaultReasoningEffort).toBe("max");

      const entries = buildCatalogEntries(nativeTemplate(), [], models);
      const row = entries.find(e => e.slug === "custom-provider/renamed-model");
      const levels = (row?.supported_reasoning_levels ?? []).map((l: { effort: string }) => l.effort);
      // The sync appends the mock top rungs (max/ultra) for subagent spawn compatibility;
      // the declared medium/max survive verbatim, the inherited low/high does not.
      expect(levels).toEqual(["medium", "max", "ultra"]);
      expect(row?.default_reasoning_level).toBe("max");
    } finally {
      globalThis.fetch = originalFetch;
      clearModelCache("custom-provider");
    }
  });

  test("an explicit empty customModel ladder hides the effort control despite an inherited one", async () => {
    clearModelCache("custom-provider");
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (() => {
      throw new Error("fetch should not be called");
    }) as typeof fetch;
    try {
      const models = await gatherRoutedModels({
        port: 10100,
        defaultProvider: "custom-provider",
        providers: {
          "custom-provider": {
            baseUrl: "https://example.invalid/v1",
            adapter: "openai-chat",
            authMode: "key",
            liveModels: false,
            models: ["renamed-model"],
            modelReasoningEfforts: { "renamed-model": ["low", "high"] },
          },
        },
        customModels: [
          {
            id: "cm-1",
            provider: "custom-provider",
            modelId: "renamed-model",
            reasoningEfforts: [],
            addedAt: "2026-01-01T00:00:00.000Z",
          },
        ],
      });

      const custom = models.find(m => m.provider === "custom-provider" && m.id === "renamed-model");
      expect(custom?.reasoningEfforts).toEqual([]);

      const entries = buildCatalogEntries(nativeTemplate(), [], models);
      const row = entries.find(e => e.slug === "custom-provider/renamed-model");
      expect(row?.supported_reasoning_levels).toEqual([]);
      expect(row).not.toHaveProperty("default_reasoning_level");
    } finally {
      globalThis.fetch = originalFetch;
      clearModelCache("custom-provider");
    }
  });

  test("a none-only custom ladder advertises no synthetic top rungs", async () => {
    clearModelCache("custom-provider");
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (() => {
      throw new Error("fetch should not be called");
    }) as typeof fetch;
    try {
      const models = await gatherRoutedModels({
        port: 10100,
        defaultProvider: "custom-provider",
        providers: {
          "custom-provider": {
            baseUrl: "https://example.invalid/v1",
            adapter: "openai-chat",
            authMode: "key",
            liveModels: false,
            models: ["renamed-model"],
          },
        },
        customModels: [
          {
            id: "cm-1",
            provider: "custom-provider",
            modelId: "renamed-model",
            reasoningEfforts: ["none"],
            addedAt: "2026-01-01T00:00:00.000Z",
          },
        ],
      });

      const custom = models.find(m => m.provider === "custom-provider" && m.id === "renamed-model");
      expect(custom?.reasoningEfforts).toEqual(["none"]);

      const entries = buildCatalogEntries(nativeTemplate(), [], models);
      const row = entries.find(e => e.slug === "custom-provider/renamed-model");
      const levels = (row?.supported_reasoning_levels ?? []).map((l: { effort: string }) => l.effort);
      // No reasoning-capable rung -> the mock max/ultra repair must not fire.
      expect(levels).toEqual(["none"]);
      expect(row?.default_reasoning_level).toBe("none");
    } finally {
      globalThis.fetch = originalFetch;
      clearModelCache("custom-provider");
    }
  });

  test("a mixed none+low custom ladder keeps none first and gets the mock top rungs", async () => {
    clearModelCache("custom-provider");
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (() => {
      throw new Error("fetch should not be called");
    }) as typeof fetch;
    try {
      const models = await gatherRoutedModels({
        port: 10100,
        defaultProvider: "custom-provider",
        providers: {
          "custom-provider": {
            baseUrl: "https://example.invalid/v1",
            adapter: "openai-chat",
            authMode: "key",
            liveModels: false,
            models: ["renamed-model"],
          },
        },
        customModels: [
          {
            id: "cm-1",
            provider: "custom-provider",
            modelId: "renamed-model",
            reasoningEfforts: ["none", "low"],
            addedAt: "2026-01-01T00:00:00.000Z",
          },
        ],
      });

      const entries = buildCatalogEntries(nativeTemplate(), [], models);
      const row = entries.find(e => e.slug === "custom-provider/renamed-model");
      const levels = (row?.supported_reasoning_levels ?? []).map((l: { effort: string }) => l.effort);
      expect(levels).toEqual(["none", "low", "max", "ultra"]);
      // `none` is declared but real rungs exist: the implicit default must be low, not none.
      expect(row?.default_reasoning_level).toBe("low");
    } finally {
      globalThis.fetch = originalFetch;
      clearModelCache("custom-provider");
    }
  });

  test("an inherited provider default does not ride onto a custom ladder that excludes it", async () => {
    clearModelCache("custom-provider");
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (() => {
      throw new Error("fetch should not be called");
    }) as typeof fetch;
    try {
      const models = await gatherRoutedModels({
        port: 10100,
        defaultProvider: "custom-provider",
        providers: {
          "custom-provider": {
            baseUrl: "https://example.invalid/v1",
            adapter: "openai-chat",
            authMode: "key",
            liveModels: false,
            models: ["renamed-model"],
            // The provider row advertises low/high with a high default; the custom ladder
            // drops high, so the merged row must not keep advertising high as default.
            modelReasoningEfforts: { "renamed-model": ["low", "high"] },
            modelDefaultReasoningEfforts: { "renamed-model": "high" },
          },
        },
        customModels: [
          {
            id: "cm-1",
            provider: "custom-provider",
            modelId: "renamed-model",
            reasoningEfforts: ["low"],
            addedAt: "2026-01-01T00:00:00.000Z",
          },
        ],
      });

      const custom = models.find(m => m.provider === "custom-provider" && m.id === "renamed-model");
      expect(custom?.reasoningEfforts).toEqual(["low"]);
      expect(custom?.defaultReasoningEffort).toBeUndefined();

      const entries = buildCatalogEntries(nativeTemplate(), [], models);
      const row = entries.find(e => e.slug === "custom-provider/renamed-model");
      const levels = (row?.supported_reasoning_levels ?? []).map((l: { effort: string }) => l.effort);
      expect(levels).toEqual(["low", "max", "ultra"]);
      // No high in the ladder, so the fallback default is medium? low is the first rung —
      // applyReasoningLevels picks medium when present, else high, else the first entry.
      expect(row?.default_reasoning_level).toBe("low");
    } finally {
      globalThis.fetch = originalFetch;
      clearModelCache("custom-provider");
    }
  });
});

describe("legacy custom-model catalog ownership", () => {
  test("degraded provider preservation cannot resurrect a deleted custom model", () => {
    const staleCustom = buildCatalogEntries(nativeTemplate(), [], [{
      provider: "custom-provider",
      id: "removed-model",
      catalogKind: CODEX_CUSTOM_MODEL_CATALOG_KIND,
    }]);
    const merged = mergeObservedForTest({
      catalogModels: staleCustom,
      routedEntries: [],
      gatheredProviderNames: new Set(["custom-provider"]),
      degradedProviderNames: new Set(["custom-provider"]),
    });

    expect(merged.some(entry => entry.slug === "custom-provider/removed-model")).toBe(false);
  });

  test("deletion evidence removes only an old unmarked EasyProxy custom row", () => {
    const staleUnmarked = buildCatalogEntries(nativeTemplate(), [], [{
      provider: "custom-provider",
      id: "removed-model",
    }]);
    const foreignSameSlug = {
      ...staleUnmarked[0],
      description: "Managed by another catalog tool.",
    };
    const input = {
      routedEntries: [],
      gatheredProviderNames: new Set(["custom-provider"]),
      degradedProviderNames: new Set(["custom-provider"]),
      legacyCustomModelSlugs: new Set(["custom-provider/removed-model"]),
    };

    const removed = mergeObservedForTest({ catalogModels: staleUnmarked, ...input });
    expect(removed.some(entry => entry.slug === "custom-provider/removed-model")).toBe(false);

    const preserved = mergeObservedForTest({ catalogModels: [foreignSameSlug], ...input });
    expect(preserved).toContainEqual(expect.objectContaining({
      slug: "custom-provider/removed-model",
      description: "Managed by another catalog tool.",
    }));
  });

  test("fresh provider rediscovery acknowledges a removed slug before a later outage", () => {
    const freshProvider = buildCatalogEntries(nativeTemplate(), [], [{
      provider: "custom-provider",
      id: "removed-model",
    }]);
    const evidence = new Set(["custom-provider/removed-model"]);
    const rediscovered = mergeObservedForTest({
      catalogModels: [],
      routedEntries: freshProvider,
      gatheredProviderNames: new Set(["custom-provider"]),
      legacyCustomModelSlugs: evidence,
    });
    const acknowledged = rediscovered.find(entry => (
      entry.slug === "custom-provider/removed-model"
    ));
    expect(acknowledged?.easyproxy_catalog_kind).toBe(CODEX_PROVIDER_MODEL_CATALOG_KIND);

    const degraded = mergeObservedForTest({
      catalogModels: rediscovered,
      routedEntries: [],
      gatheredProviderNames: new Set(["custom-provider"]),
      degradedProviderNames: new Set(["custom-provider"]),
      legacyCustomModelSlugs: evidence,
    });
    expect(degraded).toContainEqual(expect.objectContaining({
      slug: "custom-provider/removed-model",
      easyproxy_catalog_kind: CODEX_PROVIDER_MODEL_CATALOG_KIND,
    }));
  });

  test("fresh custom ownership wins historical evidence and stays deletion-authoritative", () => {
    const freshCustom = buildCatalogEntries(nativeTemplate(), [], [{
      provider: "custom-provider",
      id: "removed-model",
      catalogKind: CODEX_CUSTOM_MODEL_CATALOG_KIND,
    }]);
    const evidence = new Set(["custom-provider/removed-model"]);
    const readded = mergeObservedForTest({
      catalogModels: [],
      routedEntries: freshCustom,
      gatheredProviderNames: new Set(["custom-provider"]),
      legacyCustomModelSlugs: evidence,
    });
    expect(readded).toContainEqual(expect.objectContaining({
      slug: "custom-provider/removed-model",
      easyproxy_catalog_kind: CODEX_CUSTOM_MODEL_CATALOG_KIND,
    }));

    const deletedAgain = mergeObservedForTest({
      catalogModels: readded,
      routedEntries: [],
      gatheredProviderNames: new Set(["custom-provider"]),
      degradedProviderNames: new Set(["custom-provider"]),
      legacyCustomModelSlugs: evidence,
    });
    expect(deletedAgain.some(entry => entry.slug === "custom-provider/removed-model")).toBe(false);
  });

  test("unknown catalog kinds fail closed under legacy deletion evidence", () => {
    const unknownKind = {
      ...buildCatalogEntries(nativeTemplate(), [], [{
        provider: "custom-provider",
        id: "removed-model",
      }])[0],
      easyproxy_catalog_kind: "future-model-v2",
    };
    const merged = mergeObservedForTest({
      catalogModels: [unknownKind],
      routedEntries: [],
      gatheredProviderNames: new Set(["custom-provider"]),
      degradedProviderNames: new Set(["custom-provider"]),
      legacyCustomModelSlugs: new Set(["custom-provider/removed-model"]),
    });
    expect(merged).toContainEqual(expect.objectContaining({
      slug: "custom-provider/removed-model",
      easyproxy_catalog_kind: "future-model-v2",
    }));
  });

  test("full-shaped retired observations are rejected while a future native is admitted", () => {
    const retired = ["gpt-5.4", "gpt-5.4-mini", "gpt-5.3-codex-spark"];
    const fullNative = {
      ...nativeTemplate(), shell_type: "unified_exec", comp_hash: null, supported_in_api: true,
    };
    const observations = retired.flatMap(slug => [
      { ...fullNative, slug },
      { ...fullNative, slug: `desktop/${slug}`, easyproxy_catalog_kind: CODEX_ACCOUNT_BOUND_CATALOG_KIND },
    ]);
    const future = { ...fullNative, slug: "gpt-future-native" };
    const bySelector = accountBoundNativeOpenAiSlugsBySelector(
      { codexAccountNamespaces: { desktop: "@main" } }, [...observations, future],
    );
    expect([...bySelector.keys()]).toEqual(["desktop"]);
    expect(bySelector.get("desktop")).toContain("gpt-future-native");
    for (const slug of retired) expect(bySelector.get("desktop")).not.toContain(slug);
    expect(observedAccountBoundNativeEntries([...observations, future])).toEqual([future]);
  });

  test("legacy evidence cannot claim account-selector or combo rows", () => {
    const account = {
      ...nativeTemplate(),
      slug: "team/gpt-5.5",
      display_name: "team / GPT-5.5",
      easyproxy_catalog_kind: CODEX_ACCOUNT_BOUND_CATALOG_KIND,
    };
    const accountMerged = mergeObservedForTest({
      catalogModels: [account],
      routedEntries: [],
      accountBoundEntries: [account],
      legacyCustomModelSlugs: new Set(["team/gpt-5.5"]),
    });
    expect(accountMerged).toContainEqual(expect.objectContaining({
      slug: "team/gpt-5.5",
      easyproxy_catalog_kind: CODEX_ACCOUNT_BOUND_CATALOG_KIND,
    }));

    const combo = {
      ...buildCatalogEntries(nativeTemplate(), [], [{
        provider: "custom-provider",
        id: "removed-model",
      }])[0],
      owned_by: COMBO_NAMESPACE,
      input_modalities: ["text"],
    };
    const comboMerged = mergeObservedForTest({
      catalogModels: [combo],
      routedEntries: [],
      gatheredProviderNames: new Set(["custom-provider"]),
      degradedProviderNames: new Set(["custom-provider"]),
      exactComboSlugs: new Set(["custom-provider/removed-model"]),
      hasPhysicalComboProvider: true,
      legacyCustomModelSlugs: new Set(["custom-provider/removed-model"]),
    });
    expect(comboMerged).toContainEqual(expect.objectContaining({
      slug: "custom-provider/removed-model",
      owned_by: COMBO_NAMESPACE,
    }));
  });
});

test("a custom row inherits provider reasoning metadata from the provider-derived row it replaces (#962)", async () => {
  clearModelCache("ollama");
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (() => { throw new Error("fetch should not be called"); }) as typeof fetch;
  try {
    const models = await gatherRoutedModels({
      port: 10100,
      defaultProvider: "ollama",
      providers: {
        ollama: {
          baseUrl: "http://localhost:11434/v1",
          adapter: "openai-chat",
          authMode: "key",
          liveModels: false,
          models: ["qwen-coder-3b"],
          selectedModels: ["qwen-coder-3b"],
          noReasoningModels: ["qwen-coder-3b"],
          modelReasoningEfforts: { "qwen-coder-3b": [] },
        },
      },
      customModels: [
        {
          id: "cm-962",
          provider: "ollama",
          modelId: "qwen-coder-3b",
          displayName: "Qwen Coder 3B (local)",
          contextWindow: 32768,
          inputModalities: ["text"],
          addedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    });

    // Explicit custom fields stay verbatim; provider capability metadata is inherited from the
    // replaced provider-derived row (noReasoningModels -> empty reasoning ladder, openai-chat
    // adapter -> parallel tool calls).
    const custom = models.find(m => m.provider === "ollama" && m.id === "qwen-coder-3b");
    expect(custom?.displayName).toBe("Qwen Coder 3B (local)");
    expect(custom?.contextWindow).toBe(32768);
    expect(custom?.inputModalities).toEqual(["text"]);
    expect(custom?.reasoningEfforts).toEqual([]);
    expect(custom?.parallelToolCalls).toBe(true);

    const entries = buildCatalogEntries(nativeTemplate(), [], models);
    const row = entries.find(e => e.slug === "ollama/qwen-coder-3b");
    expect(row?.display_name).toBe("Qwen Coder 3B (local)");
    // The catalog must expose no reasoning levels and no default reasoning level for this model;
    // the generic low..ultra ladder and the medium default must not be synthesized.
    expect(row?.supported_reasoning_levels).toEqual([]);
    expect(row?.default_reasoning_level).toBeUndefined();
  } finally {
    globalThis.fetch = originalFetch;
    clearModelCache("ollama");
  }
});

function openAiApiCatalogConfig(overrides: Record<string, unknown> = {}): EpxConfig {
  return {
    port: 10100,
    defaultProvider: "openai-apikey",
    providers: {
      "openai-apikey": {
        adapter: "openai-responses",
        baseUrl: "https://api.openai.com/v1",
        apiKey: "sk-test",
        ...overrides,
      },
    },
  };
}

function nativeTemplate(): Record<string, unknown> {
  return {
    slug: "gpt-5.5",
    display_name: "gpt-5.5",
    description: "Native GPT model",
    priority: 1,
    visibility: "list",
    base_instructions: "You are Codex, a coding agent based on GPT-5.\nUse tools carefully.",
    model_messages: {
      instructions_template: "You are Codex, a coding agent based on GPT-5.",
    },
    tool_mode: "code",
    multi_agent_version: "v2",
    use_responses_lite: true,
    supports_websockets: true,
    web_search_tool_type: "text_and_image",
    supports_search_tool: true,
    additional_speed_tiers: [{ id: "priority" }],
    service_tier: "fast",
    service_tiers: [{ id: "fast" }],
    default_service_tier: "priority",
    supported_reasoning_levels: [
      { effort: "low", description: "native low" },
      { effort: "medium", description: "native medium" },
      { effort: "high", description: "native high" },
      { effort: "xhigh", description: "native xhigh" },
    ],
  };
}

function mergeObservedForTest(
  input: Pick<ObservedCatalogMergeInput, "catalogModels" | "routedEntries">
    & Partial<ObservedCatalogMergeInput>,
): Record<string, unknown>[] {
  return mergeCatalogEntriesFromObservedState({
    baselineCatalogModels: [],
    baseline: new Map(),
    featured: [],
    wsEnabled: false,
    template: nativeTemplate(),
    disabledModels: new Set(),
    selectedModelsByProvider: new Map(),
    gatheredProviderNames: new Set(),
    degradedProviderNames: new Set(),
    legacyCustomModelSlugs: new Set(),
    multiAgentMode: "default",
    multiAgentV2Enabled: false,
    exactComboSlugs: new Set(),
    hasPhysicalComboProvider: false,
    includeNativeOpenAi: true,
    accountBoundEntries: [],
    policy: {
      ...CANONICAL_NATIVE_CATALOG_CONTENT_POLICY,
      warningPolicy: "emit",
    },
    ...input,
  });
}

// Exercise both production callers: removing either caller's nativeDisplayNames argument
// must fail the persisted-label assertion, even if the pure merge tests still pass.
test.each(["retained", "convergence"] as const)("%s persists and restores native labels through the catalog writer", async writer => {
  const envKeys = ["CODEX_HOME", "EASYPROXY_HOME", "CODEX_CLI_PATH"] as const;
  const previousEnv = envKeys.map(key => process.env[key]);
  const previousFetch = globalThis.fetch;
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "epx-native-label-writer-")));
  const codexHome = join(root, "codex");
  const catalogPath = join(codexHome, "custom-catalog.json");
  let fetchCalls = 0;
  try {
    mkdirSync(codexHome);
    mkdirSync(join(root, "epx"));
    process.env.CODEX_HOME = codexHome;
    process.env.EASYPROXY_HOME = join(root, "epx");
    writeFileSync(join(codexHome, "config.toml"), 'model_catalog_json = "custom-catalog.json"\n');
    const catalog = { models: [{ ...nativeTemplate(), slug: "gpt-5.6-sol", display_name: "Fixture Sol" }] };
    // Reuse the executable-fixture protocol from catalog-full-picker-order.test.ts so
    // admission and a forced runtime refresh observe the same version and bundled rows.
    const script = join(root, "fixture-codex.js");
    writeFileSync(script, [
      'if (process.argv.includes("--version")) console.log("codex-cli 0.145.0");',
      `else process.stdout.write(${JSON.stringify(JSON.stringify(catalog))});`,
    ].join("\n"));
    if (process.platform === "win32") {
      process.env.CODEX_CLI_PATH = join(root, "fixture-codex.cmd");
      writeFileSync(process.env.CODEX_CLI_PATH, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
    } else {
      process.env.CODEX_CLI_PATH = join(root, "fixture-codex");
      const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
      writeFileSync(process.env.CODEX_CLI_PATH, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(script)} "$@"\n`);
      chmodSync(process.env.CODEX_CLI_PATH, 0o755);
    }
    resetCatalogRuntimeStateForTests();
    resetCodexRuntimeResolveCacheForTests();
    resetCodexModelEntitlementCacheForTests();
    expect(loadBundledCodexCatalog()?.models?.[0]?.slug).toBe("gpt-5.6-sol");
    writeFileSync(catalogPath, JSON.stringify(catalog));
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      throw new Error("native label writer fixture must not make a network request");
    }) as typeof fetch;
    const config: EpxConfig = {
      port: 10100, defaultProvider: "openai",
      subagentModels: [], subagentModelsVersion: SUBAGENT_MODELS_VERSION,
      providers: {
        openai: { adapter: "openai-responses", baseUrl: CODEX_FORWARD_BASE_URL, authMode: "forward" },
      },
    };
    const write = async (labels?: Record<string, string>) => {
      if (labels) config.providers.openai!.modelDisplayNames = labels;
      else delete config.providers.openai!.modelDisplayNames;
      saveConfig(config);
      if (writer === "convergence") {
        const result = await convergeCodexCatalog(captureCatalogAdmissionSnapshot(config), {
          action: "converge", scope: "catalog", reason: "management-mutation", mode: "explicit", deadlineMs: 5_000,
        });
        expect(result.catalogRefresh.status).toBe("committed");
      } else {
        const result = await syncCatalogModels(config);
        expect(result.path).toBe(catalogPath);
        expect(result.skippedReason).toBeUndefined();
      }
      return (JSON.parse(readFileSync(catalogPath, "utf8")) as { models: Record<string, unknown>[] }).models;
    };
    const original = await write();
    const renamed = await write({ "gpt-5.6-sol": "Custom Sol" });
    const renamedBytes = readFileSync(catalogPath, "utf8");
    const native = renamed.find(row => row.slug === "gpt-5.6-sol")!;
    expect(native.display_name).toBe("Custom Sol");
    expect(native.easyproxy_native_display_name).toEqual({
      slug: "gpt-5.6-sol", original: "Fixture Sol", applied: "Custom Sol",
    });
    const { easyproxy_native_display_name: marker, ...withoutMarker } = native;
    expect(marker).toBeDefined();
    expect({ ...withoutMarker, display_name: "Fixture Sol" })
      .toEqual(original.find(row => row.slug === "gpt-5.6-sol")!);
    expect(await write({ "gpt-5.6-sol": "Custom Sol" })).toEqual(renamed);
    expect(readFileSync(catalogPath, "utf8")).toBe(renamedBytes);
    expect((await write({ "gpt-5.6-sol": "Changed Sol" })).find(row => row.slug === "gpt-5.6-sol")?.display_name)
      .toBe("Changed Sol");
    expect(await write()).toEqual(original);
    expect(fetchCalls).toBe(0);
  } finally {
    try {
      const database = resolveCodexCatalogSerializationDatabasePath(resolveEffectiveUserIdentity(), codexHome);
      for (const suffix of ["", "-journal", "-wal", "-shm"]) rmSync(`${database}${suffix}`, { force: true });
    } finally {
      globalThis.fetch = previousFetch;
      envKeys.forEach((key, index) => {
        const value = previousEnv[index];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      });
      resetCatalogRuntimeStateForTests();
      resetCodexRuntimeResolveCacheForTests();
      resetCodexModelEntitlementCacheForTests();
      removeTreeWithRetry(root);
    }
  }
}, 30_000);
