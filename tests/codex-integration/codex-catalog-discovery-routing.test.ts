import { ManagementRequest as Request } from "../helpers/server/management-auth";
import { mergeObservedForTest, nativeTemplate, openAiApiCatalogConfig } from "../helpers/codex/codex-catalog-test-helpers";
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


describe("Codex catalog routed normalization (discovery and routing)", () => {
  test("configured alias with a dated live variant is retained (Anthropic haiku pattern)", async () => {
    clearModelCache("dated-provider");
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(JSON.stringify({
      data: [
        { id: "claude-sonnet-5" },
        { id: "claude-haiku-4-5-20251001" },
      ],
    }), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
    try {
      const models = await gatherRoutedModels({
        providers: {
          "dated-provider": {
            baseUrl: "https://example.invalid",
            adapter: "openai-chat",
            authMode: "key",
            apiKey: "k",
            models: ["claude-sonnet-5", "claude-haiku-4-5", "claude-gone-3"],
          },
        },
      });
      const ids = models.map(m => m.id);
      expect(ids).toContain("claude-haiku-4-5"); // alias kept: dated variant proves it is live
      expect(ids).toContain("claude-haiku-4-5-20251001"); // dated id stays too (authoritative)
      expect(ids).not.toContain("claude-gone-3"); // genuinely missing ids still drop
    } finally {
      globalThis.fetch = originalFetch;
      clearModelCache("dated-provider");
    }
  });

  test("isDatedVariantId matches only <alias>-<date>", () => {
    expect(isDatedVariantId("claude-haiku-4-5-20251001", "claude-haiku-4-5")).toBe(true);
    expect(isDatedVariantId("claude-haiku-4-5-2025", "claude-haiku-4-5")).toBe(false);
    expect(isDatedVariantId("claude-haiku-4-5-latest", "claude-haiku-4-5")).toBe(false);
    expect(isDatedVariantId("claude-haiku-4-5", "claude-haiku-4-5")).toBe(false);
    expect(isDatedVariantId("claude-haiku-4-5-20251001", "claude-haiku-4")).toBe(false);
  });

  // Real ids from a multi-provider install. A `\d{8}`-only rule matched none of them, so
  // every one of these aliases dropped out of the authoritative live catalog (#3024).
  test.each([
    ["YYYYMMDD", "claude-haiku-4-5-20251001", "claude-haiku-4-5"],
    ["YYYYMMDD leap day", "acme-model-20240229", "acme-model"],
    ["YYMMDD", "solar-pro4-260806", "solar-pro4"],
    ["YYMMDD", "syn-pro-251021", "syn-pro"],
    ["YYMMDD leap day", "acme-model-240229", "acme-model"],
    ["MMDD", "deepseek/deepseek-v4-pro-0813", "deepseek/deepseek-v4-pro"],
    ["MMDD", "moonshotai/kimi-k2-0905", "moonshotai/kimi-k2"],
    ["MMDD", "openai/gpt-3.5-turbo-0613", "openai/gpt-3.5-turbo"],
    ["MMDD leap day", "acme-model-0229", "acme-model"],
    ["YYMM", "mistralai/mistral-large-2407", "mistralai/mistral-large"],
    ["YYMM", "qwen/qwen3-235b-a22b-2507", "qwen/qwen3-235b-a22b"],
  ])("folds a %s dated variant: %s", (_format, liveId, configuredId) => {
    expect(isDatedVariantId(liveId, configuredId)).toBe(true);
  });

  test.each([
    ["a version number", "mistralai/mistral-medium-3-5", "mistralai/mistral-medium-3"],
    ["a context size", "openai/gpt-3.5-turbo-16k", "openai/gpt-3.5-turbo"],
    ["a variant name", "qwen/qwen3-coder-30b-a3b-instruct", "qwen/qwen3-coder"],
    ["a batch lane of a dated id", "deepseek/deepseek-v4-pro-0813:batch", "deepseek/deepseek-v4-pro"],
    ["a bare year", "acme-model-2025", "acme-model"],
    ["an impossible YYMM", "acme-model-1301", "acme-model"],
    ["a non-leap YYYYMMDD", "acme-model-20250229", "acme-model"],
    ["a non-leap YYMMDD", "acme-model-250229", "acme-model"],
    ["an impossible YYYYMMDD month-end", "acme-model-20240431", "acme-model"],
    ["an impossible YYMMDD month-end", "acme-model-240431", "acme-model"],
    ["an impossible MMDD month-end", "acme-model-0431", "acme-model"],
    // Hyphenated ISO is ambiguous against ordinary name segments; out of scope for now.
    ["a hyphenated ISO date", "openai/gpt-4o-2024-08-06", "openai/gpt-4o"],
    ["a hyphenated MM-DD", "google/gemini-2.5-pro-preview-05-06", "google/gemini-2.5-pro-preview"],
  ])("does not fold %s: %s", (_label, liveId, configuredId) => {
    expect(isDatedVariantId(liveId, configuredId)).toBe(false);
  });

  test.each(["2048", "4096", "8192"])("a %s context suffix is not a date", suffix => {
    expect(isDatedVariantId(`acme-model-${suffix}`, "acme-model")).toBe(false);
  });

  // Known, accepted cost of allowing MMDD: October 24th is a real date, so a `-1024`
  // context suffix is indistinguishable from one. No month/day tightening can exclude it.
  test("a -1024 suffix reads as MMDD and is accepted", () => {
    expect(isDatedVariantId("acme-model-1024", "acme-model")).toBe(true);
  });

  // The fold stays one-directional: a configured id the provider no longer lists must not
  // be retained on the strength of a format match alone (#1690 is the explicit opt-in for
  // that). `deepseek-v4-pro-0813` configured against a live `deepseek-v4-pro` stays dropped.
  test("does not fold configured=dated against live=base", () => {
    expect(isDatedVariantId("deepseek-v4-pro", "deepseek-v4-pro-0813")).toBe(false);
  });

  // The predicate test above is necessary and not sufficient: it passes on any
  // implementation, including one whose MERGE LOOP calls the predicate a second time with
  // the arguments swapped. These three drive `mergeConfiguredModelsIntoLiveCatalog` itself,
  // so they fail if the loop ever becomes bidirectional. Carried from #3041, where the
  // reverse fold was proposed and then withdrawn — the guard outlives the proposal.
  test("the merge loop does not infer a configured dated id from a live base id", () => {
    const { models, droppedConfiguredIds } = mergeConfiguredModelsIntoLiveCatalog({
      name: "deepseek",
      provider: {},
      models: [{ id: "deepseek-v4-pro" } as never],
      configured: [{ id: "deepseek-v4-pro-0813" } as never],
    });
    expect(droppedConfiguredIds).toEqual(["deepseek-v4-pro-0813"]);
    expect(models.map(m => m.id)).not.toContain("deepseek-v4-pro-0813");
  });

  test("the merge loop folds a live MMDD dated row onto its configured base", () => {
    const { models, droppedConfiguredIds } = mergeConfiguredModelsIntoLiveCatalog({
      name: "deepseek",
      provider: {},
      models: [{ id: "deepseek-v4-pro-0813" } as never],
      configured: [{ id: "deepseek-v4-pro" } as never],
    });
    expect(droppedConfiguredIds).toEqual([]);
    expect(models.map(m => m.id)).toContain("deepseek-v4-pro");
  });

  // Retention of a dated id is a decision someone made, not an inference from a name.
  // Note what this set actually is: production fills `retainConfiguredModelIds` from combo
  // targets, not from `providers.*.models`, so this pins the combo-target path (EPX-111).
  // The operator-facing opt-in is #1690's `retainModels`, which does not exist yet.
  test("a dated id named in retainConfiguredModelIds survives the drop", () => {
    const { models, droppedConfiguredIds } = mergeConfiguredModelsIntoLiveCatalog({
      name: "deepseek",
      provider: {},
      models: [{ id: "deepseek-v4-pro" } as never],
      configured: [{ id: "deepseek-v4-pro-0813" } as never],
      retainConfiguredModelIds: new Set(["deepseek-v4-pro-0813"]),
    });
    expect(droppedConfiguredIds).toEqual([]);
    expect(models.map(m => m.id)).toContain("deepseek-v4-pro-0813");
  });

  test("disabled providers are excluded from routed model gathering", async () => {
    const models = await gatherRoutedModels({
      port: 10100,
      defaultProvider: "active",
      providers: {
        active: {
          adapter: "openai-chat",
          baseUrl: "https://active.example.test/v1",
          liveModels: false,
          models: ["active-model"],
        },
        disabled: {
          adapter: "openai-chat",
          baseUrl: "https://disabled.example.test/v1",
          liveModels: false,
          models: ["disabled-model"],
          disabled: true,
        },
      },
    });

    expect(models.map(m => `${m.provider}/${m.id}`)).toEqual(["active/active-model"]);
  });

  test("Cursor static metadata routes into catalog entries without live fetch", async () => {
    clearModelCache("cursor");
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = (() => {
      fetchCalls += 1;
      throw new Error("fetch should not be called");
    }) as typeof fetch;
    try {
      const models = await gatherRoutedModels({
        providers: {
          cursor: {
            baseUrl: "https://api2.cursor.sh",
            adapter: "cursor",
            authMode: "oauth",
            liveModels: false,
            models: cursorModelIds(CURSOR_STATIC_MODELS),
            defaultModel: "auto",
            modelContextWindows: cursorModelContextWindows(CURSOR_STATIC_MODELS),
            modelInputModalities: cursorModelInputModalities(CURSOR_STATIC_MODELS),
            modelReasoningEfforts: cursorModelReasoningEfforts(CURSOR_STATIC_MODELS),
          },
        },
      });

      expect(fetchCalls).toBe(0);
      const cursorRouterIds = ["auto", "auto-cost", "auto-balance", "auto-intelligence"];
      const routedIds = models
        .filter(model => model.provider === "cursor" && cursorRouterIds.includes(model.id))
        .map(model => model.id);
      expect(routedIds).toHaveLength(cursorRouterIds.length);
      expect(routedIds).toEqual(expect.arrayContaining(cursorRouterIds));
      const auto = models.find(model => model.provider === "cursor" && model.id === "auto");
      expect(auto).toMatchObject({
        provider: "cursor",
        id: "auto",
        contextWindow: 200_000,
        inputModalities: ["text", "image"],
        reasoningEfforts: [],
      });

      const entries = buildCatalogEntries(nativeTemplate(), [], models);
      const entry = entries.find(item => item.slug === "cursor/auto");
      expect(entry?.context_window).toBe(200_000);
      expect(entry?.input_modalities).toEqual(["text", "image"]);
      expect(entry?.supported_reasoning_levels).toEqual([]);
      expect(entry).not.toHaveProperty("default_reasoning_level");
      for (const id of cursorRouterIds.slice(1)) {
        const routedEntry = entries.find(item => item.slug === `cursor/${id}`);
        expect(routedEntry?.context_window).toBe(200_000);
        expect(routedEntry?.supported_reasoning_levels).toEqual([]);
      }
    } finally {
      globalThis.fetch = originalFetch;
      clearModelCache("cursor");
    }
  });

  test("Cursor live discovery keeps all router levels when GetUsableModels omits them", () => {
    const configured = [
      { id: "auto" },
      { id: "auto-cost" },
      { id: "auto-balance" },
      { id: "auto-intelligence" },
      { id: "gpt-5.4" },
      { id: "claude-fable-5" },
    ];
    expect(filterCursorConfiguredModelsByLiveDiscovery(configured, ["gpt-5.4-high"]).map(model => model.id)).toEqual([
      "auto",
      "auto-cost",
      "auto-balance",
      "auto-intelligence",
      "gpt-5.4",
    ]);
  });

  test("liveModels false ignores a fresh live-model cache", async () => {
    setCached("static-cache", [
      { provider: "static-cache", id: "cached-live-model" },
    ]);
    try {
      const models = await gatherRoutedModels({
        providers: {
          "static-cache": {
            baseUrl: "https://example.invalid/v1",
            adapter: "openai-chat",
            authMode: "key",
            liveModels: false,
            models: ["configured-only"],
          },
        },
      });

      expect(models.map(m => `${m.provider}/${m.id}`)).toEqual([
        "static-cache/configured-only",
      ]);
    } finally {
      clearModelCache("static-cache");
    }
  });

  test("successful live discovery after a static toggle drops configured ghosts with a warning", async () => {
    clearModelCache("static-toggle");
    const originalFetch = globalThis.fetch;
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      return new Response(JSON.stringify({
        data: [{ id: "live-after-toggle", owned_by: "provider" }],
      }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    try {
      const staticModels = await gatherRoutedModels({
        providers: {
          "static-toggle": {
            baseUrl: "https://example.invalid/v1",
            adapter: "openai-chat",
            authMode: "key",
            liveModels: false,
            models: ["configured-only"],
          },
        },
      });

      expect(staticModels.map(m => `${m.provider}/${m.id}`)).toEqual([
        "static-toggle/configured-only",
      ]);
      expect(fetchCalls).toBe(0);

      const liveModels = await gatherRoutedModels({
        providers: {
          "static-toggle": {
            baseUrl: "https://example.invalid/v1",
            adapter: "openai-chat",
            authMode: "key",
            liveModels: true,
            models: ["configured-only"],
          },
        },
      });

      expect(fetchCalls).toBe(1);
      expect(liveModels.map(m => `${m.provider}/${m.id}`)).toEqual([
        "static-toggle/live-after-toggle",
      ]);
      const warningText = warning.mock.calls.flat().join(" ");
      expect(warningText).toContain("static-toggle");
      expect(warningText).toContain("configured-only");
    } finally {
      warning.mockRestore();
      globalThis.fetch = originalFetch;
      clearModelCache("static-toggle");
    }
  });

  test("managed Kimi and xAI catalogs preserve callable compatibility ids without omission warnings", async () => {
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    globalThis.fetch = (async input => new Response(JSON.stringify({
      data: String(input).includes("kimi.example.test")
        ? [{ id: "k3" }, { id: "kimi-for-coding" }, { id: "kimi-for-coding-highspeed" }]
        : [{ id: "grok-4.5" }],
    }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as typeof fetch;

    try {
      const models = await gatherRoutedModels({
        providers: {
          kimi: {
            adapter: "openai-chat",
            baseUrl: "https://kimi.example.test/v1",
            authMode: "key",
            apiKey: "sk-test",
            liveModels: true,
            models: [
              "k3",
              "k3[1m]",
              "kimi-k2.7-code",
              "kimi-k2.7-code-highspeed",
              "kimi-k2.6",
              "kimi-k2.5",
              "configured-ghost",
            ],
            modelSuffixBracketStrip: true,
            modelContextWindows: { "k3[1m]": 1_048_576 },
          },
          xai: {
            adapter: "openai-chat",
            baseUrl: "https://xai.example.test/v1",
            authMode: "key",
            apiKey: "sk-test",
            liveModels: true,
            models: [
              "grok-4.5",
              "grok-4.3",
              "grok-4.20-0309-reasoning",
              "grok-4.20-0309-non-reasoning",
              "grok-build-0.1",
              "grok-composer-2.5-fast",
              "grok-4.20-multi-agent-0309",
              "configured-ghost",
            ],
          },
        },
      });

      expect(models.map(model => `${model.provider}/${model.id}`)).toEqual([
        "kimi/k3",
        "kimi/k3[1m]",
        "kimi/kimi-for-coding",
        "kimi/kimi-for-coding-highspeed",
        "kimi/kimi-k2.5",
        "kimi/kimi-k2.6",
        "kimi/kimi-k2.7-code",
        "kimi/kimi-k2.7-code-highspeed",
        "xai/grok-4.20-0309-non-reasoning",
        "xai/grok-4.20-0309-reasoning",
        "xai/grok-4.20-multi-agent-0309",
        "xai/grok-4.3",
        "xai/grok-4.5",
        "xai/grok-build-0.1",
        "xai/grok-composer-2.5-fast",
      ]);
      expect(models.find(model => model.provider === "kimi" && model.id === "k3[1m]")?.contextWindow).toBe(1_048_576);
      expect(models.find(model => model.provider === "xai" && model.id === "grok-4.20-multi-agent-0309"))
        .toMatchObject({
          contextWindow: 1_000_000,
          inputModalities: ["text", "image"],
          reasoningEfforts: ["low", "medium", "high", "xhigh"],
        });
      const catalogEntries = buildCatalogEntries(null, [], models);
      const multiAgentCatalog = catalogEntries.find(entry => entry.slug === "xai/grok-4.20-multi-agent-0309");
      expect((multiAgentCatalog?.supported_reasoning_levels as { effort: string }[]).map(level => level.effort))
        .toEqual(["low", "medium", "high", "xhigh", "max", "ultra"]);
      expect(models.find(model => model.provider === "xai" && model.id === "grok-4.20-multi-agent-0309")?.supportsReasoningSummaries)
        .toBeUndefined();
      expect(getModelMetadata("xai", "grok-4.20-multi-agent-0309")).toMatchObject({
        contextWindow: 1_000_000,
        maxTokens: 30_000,
        input: ["text", "image"],
        reasoning: true,
        cost: { input: 1.25, output: 2.5, cacheRead: 0.2, cacheWrite: 0 },
      });
      expect(getModelMetadata("xai", "grok-4.20-multi-agent-0309")).not.toHaveProperty("supportsReasoningSummaries");
      expect(models.some(model => model.id === "configured-ghost")).toBe(false);
      expect(warning.mock.calls.flat().join(" ")).not.toContain("omitted configured model ids");
    } finally {
      warning.mockRestore();
      clearModelCache("kimi");
      clearModelCache("xai");
    }
  });

  test("destination-blocked discovery records blocked status", async () => {
    const provider = "discovery-private-blocked";
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      return new Response(JSON.stringify({ data: [{ id: "must-not-fetch" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    try {
      const models = await gatherRoutedModels({
        providers: {
          [provider]: {
            adapter: "openai-chat",
            baseUrl: "http://198.18.0.1/v1",
            apiKey: "sk-test",
            models: ["static-fallback"],
            fetch: globalThis.fetch,
          },
        },
      });

      expect(fetchCalls).toBe(0);
      expect(models.map(model => `${model.provider}/${model.id}`)).toEqual([
        `${provider}/static-fallback`,
      ]);
      expect(getProviderDiscoveryStatus(provider)).toEqual({ status: "failed", reason: "blocked" });
      expect(await providerDiscoveryDto(provider)).toMatchObject({
        discovery: { status: "failed", reason: "blocked" },
      });
      const warningText = warning.mock.calls.flat().join(" ");
      expect(warningText).toContain("blocked by destination policy");
      expect(warningText).toContain("benchmark address");
      expect(warningText).toContain("fallback=configured");
    } finally {
      warning.mockRestore();
      clearModelCache(provider);
    }
  });

  test("model discovery allows a private destination with allowPrivateNetwork opt-in", async () => {
    const provider = "discovery-private-opt-in";
    let requestedUrl: string | undefined;
    globalThis.fetch = (async input => {
      requestedUrl = String(input);
      return new Response(JSON.stringify({ data: [{ id: "live-private-model" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    try {
      const models = await gatherRoutedModels({
        providers: {
          [provider]: {
            adapter: "openai-chat",
            baseUrl: "http://198.18.0.1/v1",
            allowPrivateNetwork: true,
            apiKey: "sk-test",
            fetch: globalThis.fetch,
          },
        },
      });

      expect(requestedUrl).toBe("http://198.18.0.1/v1/models");
      expect(models.map(model => `${model.provider}/${model.id}`)).toEqual([
        `${provider}/live-private-model`,
      ]);
      expect(getProviderDiscoveryStatus(provider)).toEqual({ status: "ok" });
    } finally {
      clearModelCache(provider);
    }
  });

  test("2xx non-JSON discovery emits safe diagnostics instead of SyntaxError", async () => {
    const provider = "discovery-non-json";
    const bodyMarker = "PRIVATE-UPSTREAM-BODY-MARKER";
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    globalThis.fetch = (async () => new Response(`<html>${bodyMarker}</html>`, {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
    })) as typeof fetch;

    try {
      const models = await gatherRoutedModels({
        providers: {
          [provider]: {
            adapter: "openai-chat",
            baseUrl: "https://93.184.216.34/v1",
            apiKey: "sk-test",
            models: ["static-fallback"],
          },
        },
      });

      expect(models.map(model => `${model.provider}/${model.id}`)).toEqual([
        `${provider}/static-fallback`,
      ]);
      const warningText = warning.mock.calls.flat().join(" ");
      expect(warningText).toContain("returned a non-JSON 2xx response");
      expect(warningText).toContain("status=200");
      expect(warningText).toContain("contentType=text/html");
      expect(warningText).toContain("fallback=configured");
      expect(warningText).not.toContain("SyntaxError");
      expect(warningText).not.toContain(bodyMarker);
    } finally {
      warning.mockRestore();
      clearModelCache(provider);
    }
  });

  test("invalid 2xx JSON preserves and returns the stale discovery cache", async () => {
    const provider = "discovery-invalid-json-stale";
    const stale = [{ provider, id: "last-known-good" }];
    setCached(provider, stale);
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    globalThis.fetch = (async () => new Response("{not-json", {
      status: 200,
      headers: { "content-type": "application/problem+json; charset=utf-8" },
    })) as typeof fetch;

    try {
      const models = await gatherRoutedModels({
        modelCacheTtlMs: 0,
        providers: {
          [provider]: {
            adapter: "openai-chat",
            baseUrl: "https://93.184.216.34/v1",
            apiKey: "sk-test",
            models: ["static-fallback"],
          },
        },
      });

      expect(models.map(model => `${model.provider}/${model.id}`)).toEqual([
        `${provider}/last-known-good`,
      ]);
      expect(getStaleCached(provider)).toEqual(stale);
      expect(getProviderDiscoveryStatus(provider)).toEqual({ status: "failed", reason: "invalid_response" });
      const warningText = warning.mock.calls.flat().join(" ");
      expect(warningText).toContain("returned invalid JSON in a 2xx response");
      expect(warningText).toContain("contentType=application/problem+json");
      expect(warningText).toContain("fallback=stale");
      expect(warningText).not.toContain("SyntaxError");
    } finally {
      warning.mockRestore();
      clearModelCache(provider);
    }
  });

  test("HTTP non-OK discovery returns configured models with status diagnostics", async () => {
    const provider = "discovery-http-401";
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      return new Response(null, { status: 401 });
    }) as typeof fetch;
    const liveOutcomes: Array<{ provider: string; state: "authoritative" | "degraded" }> = [];
    const cooldownOutcomes: Array<{ provider: string; state: "authoritative" | "degraded" }> = [];
    const config = {
      providers: {
        [provider]: {
          adapter: "openai-chat" as const,
          baseUrl: "https://93.184.216.34/v1",
          apiKey: "sk-test",
          models: ["static-fallback"],
        },
      },
    };

    try {
      const models = await gatherRoutedModels(config, { providerModelOutcomes: liveOutcomes });
      const cooled = await gatherRoutedModels(config, { providerModelOutcomes: cooldownOutcomes });

      expect(models.map(model => `${model.provider}/${model.id}`)).toEqual([
        `${provider}/static-fallback`,
      ]);
      expect(cooled).toEqual(models);
      expect(fetchCalls).toBe(1);
      expect(liveOutcomes).toEqual([{ provider, state: "degraded" }]);
      expect(cooldownOutcomes).toEqual([{ provider, state: "degraded" }]);
      expect(getProviderDiscoveryStatus(provider)).toEqual({
        status: "failed",
        reason: "http",
        httpStatus: 401,
      });
      expect(await providerDiscoveryDto(provider)).toMatchObject({
        discovery: { status: "failed", reason: "http", httpStatus: 401 },
      });
      const warningText = warning.mock.calls.flat().join(" ");
      expect(warningText).toContain("failed with HTTP 401");
      expect(warningText).toContain("fallback=configured");
    } finally {
      warning.mockRestore();
      clearModelCache(provider);
    }
  });

  test("network discovery failure records sanitized network status", async () => {
    const provider = "discovery-fetch-throw";
    const sentinel = "SENTINEL-PRIVATE-URL-https://secret.invalid/account";
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    globalThis.fetch = (async () => {
      throw new TypeError(sentinel);
    }) as typeof fetch;

    try {
      const models = await gatherRoutedModels({
        providers: {
          [provider]: {
            adapter: "openai-chat",
            baseUrl: "https://93.184.216.34/v1",
            apiKey: "sk-test",
            models: ["static-fallback"],
          },
        },
      });

      expect(models.map(model => `${model.provider}/${model.id}`)).toEqual([
        `${provider}/static-fallback`,
      ]);
      expect(getProviderDiscoveryStatus(provider)).toEqual({ status: "failed", reason: "network" });
      expect(JSON.stringify(getProviderDiscoveryStatus(provider))).not.toContain(sentinel);
      const dto = await providerDiscoveryDto(provider);
      expect(dto).toMatchObject({ discovery: { status: "failed", reason: "network" } });
      expect(JSON.stringify(dto)).not.toContain(sentinel);
      const warningText = warning.mock.calls.flat().join(" ");
      expect(warningText).toContain("threw TypeError");
      expect(warningText).toContain("fallback=configured");
      expect(warningText).not.toContain("SyntaxError");
      expect(warningText).not.toContain(sentinel);
    } finally {
      warning.mockRestore();
      clearModelCache(provider);
    }
  });

  test("malformed 2xx discovery keeps the stale catalog and does not cache the response", async () => {
    const provider = "malformed-stale";
    setCached(provider, [{ provider, id: "last-known-good" }]);
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      return new Response(JSON.stringify({ data: [{ id: 42 }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    try {
      const models = await gatherRoutedModels({
        modelCacheTtlMs: 0,
        providers: {
          [provider]: {
            adapter: "openai-chat",
            baseUrl: "https://malformed-stale.test/v1",
            apiKey: "sk-test",
            models: ["static-fallback"],
          },
        },
      });

      expect(fetchCalls).toBe(1);
      expect(models.map(m => `${m.provider}/${m.id}`)).toEqual([
        `${provider}/last-known-good`,
      ]);
      expect(getStaleCached(provider)).toEqual([{ provider, id: "last-known-good" }]);
      expect(getProviderDiscoveryStatus(provider)).toEqual({ status: "failed", reason: "invalid_response" });
    } finally {
      warning.mockRestore();
      clearModelCache(provider);
    }
  });

  test("malformed Google-style 2xx discovery keeps the static catalog", async () => {
    const provider = "malformed-static";
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    globalThis.fetch = (async () => new Response(JSON.stringify({
      models: [{ name: "models/not-openai-shaped" }],
    }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as typeof fetch;

    try {
      const models = await gatherRoutedModels({
        providers: {
          [provider]: {
            adapter: "openai-chat",
            baseUrl: "https://malformed-static.test/v1",
            apiKey: "sk-test",
            models: ["static-fallback"],
          },
        },
      });

      expect(models.map(m => `${m.provider}/${m.id}`)).toEqual([
        `${provider}/static-fallback`,
      ]);
      expect(getStaleCached(provider)).toBeNull();
      expect(getProviderDiscoveryStatus(provider)).toEqual({ status: "failed", reason: "invalid_response" });
    } finally {
      warning.mockRestore();
      clearModelCache(provider);
    }
  });

  test("invalid JSON or malformed model data records invalid-response status", async () => {
    const cases = [
      { name: "invalid-json", body: "{not-json" },
      { name: "missing-data", body: JSON.stringify({ models: [] }) },
      { name: "malformed-data", body: JSON.stringify({ data: [{ id: 42 }] }) },
    ];
    const warning = spyOn(console, "warn").mockImplementation(() => {});

    try {
      for (const fixture of cases) {
        const provider = `discovery-${fixture.name}`;
        globalThis.fetch = (async () => new Response(fixture.body, {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as typeof fetch;

        const models = await gatherRoutedModels({
          providers: {
            [provider]: {
              adapter: "openai-chat",
              baseUrl: "https://93.184.216.34/v1",
              apiKey: "sk-test",
              models: ["static-fallback"],
            },
          },
        });

        expect(models.map(model => `${model.provider}/${model.id}`)).toEqual([
          `${provider}/static-fallback`,
        ]);
        expect(getProviderDiscoveryStatus(provider)).toEqual({
          status: "failed",
          reason: "invalid_response",
        });
        expect(await providerDiscoveryDto(provider)).toMatchObject({
          discovery: { status: "failed", reason: "invalid_response" },
        });
        clearModelCache(provider);
      }
    } finally {
      warning.mockRestore();
      clearModelCache();
    }
  });

  test("schema-valid empty discovery is authoritative, warned, and cached", async () => {
    const provider = "authoritative-empty";
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      return new Response(JSON.stringify({ data: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    const config = {
      providers: {
        [provider]: {
          adapter: "openai-chat",
          baseUrl: "https://authoritative-empty.test/v1",
          apiKey: "sk-test",
          models: ["configured-ghost"],
        },
      },
    };
    const liveOutcomes: Array<{ provider: string; state: "authoritative" | "degraded" }> = [];
    const cacheOutcomes: Array<{ provider: string; state: "authoritative" | "degraded" }> = [];

    try {
      const first = await gatherRoutedModels(config, { providerModelOutcomes: liveOutcomes });
      const second = await gatherRoutedModels(config, { providerModelOutcomes: cacheOutcomes });

      expect(first).toEqual([]);
      expect(second).toEqual([]);
      expect(fetchCalls).toBe(1);
      expect(liveOutcomes).toEqual([{ provider, state: "authoritative" }]);
      expect(cacheOutcomes).toEqual([{ provider, state: "authoritative" }]);
      expect(getStaleCached(provider)).toEqual([]);
      expect(getProviderDiscoveryStatus(provider)).toEqual({ status: "ok" });
      const warningText = warning.mock.calls.flat().join(" ");
      expect(warningText).toContain(provider);
      expect(warningText).toContain("configured-ghost");
      expect(warningText).toContain("authoritative empty catalog");
    } finally {
      warning.mockRestore();
      clearModelCache(provider);
    }
  });

  test("successful catalog discovery clears every prior failure reason", async () => {
    const provider = "discovery-status-reset";
    const failures: Array<Extract<ProviderModelDiscoveryStatus, { status: "failed" }>> = [
      { status: "failed", reason: "blocked" },
      { status: "failed", reason: "http", httpStatus: 401 },
      { status: "failed", reason: "invalid_response" },
      { status: "failed", reason: "network" },
      { status: "failed", reason: "provider" },
    ];
    globalThis.fetch = (async () => Response.json({ data: [] })) as typeof fetch;

    for (const { status: _status, ...failure } of failures) {
      markProviderDiscoveryFailed(provider, failure);
      expect(getProviderDiscoveryStatus(provider)).toEqual({ status: "failed", ...failure });

      await gatherRoutedModels({
        modelCacheTtlMs: 0,
        providers: {
          [provider]: {
            adapter: "openai-chat",
            baseUrl: "https://93.184.216.34/v1",
            apiKey: "sk-test",
          },
        },
      });

      expect(getProviderDiscoveryStatus(provider)).toEqual({ status: "ok" });
      expect(await providerDiscoveryDto(provider)).toMatchObject({ discovery: { status: "ok" } });
    }

    clearModelCache(provider);
    expect(getProviderDiscoveryStatus(provider)).toBeUndefined();
    expect(await providerDiscoveryDto(provider)).not.toHaveProperty("discovery");
  });

  test("routed entries receive exact jawcode context metadata", () => {
    const entries = buildCatalogEntries(nativeTemplate(), [], [
      { provider: "opencode-go", id: "deepseek-v4-pro" },
    ]);
    const routed = entries.find(e => e.slug === "opencode-go/deepseek-v4-pro");

    expect(routed?.context_window).toBe(1_000_000);
    expect(routed?.max_context_window).toBe(1_000_000);
    expect(routed?.auto_compact_token_limit).toBe(900_000);
    expect(routed?.input_modalities).toEqual(["text"]);
  });

  test("DeepSeek routed entries restore the official context window from jawcode metadata", () => {
    const entries = buildCatalogEntries(nativeTemplate(), [], [
      { provider: "deepseek", id: "deepseek-v4-flash" },
      { provider: "deepseek", id: "deepseek-v4-pro" },
    ]);
    const flash = entries.find(e => e.slug === "deepseek/deepseek-v4-flash");
    const pro = entries.find(e => e.slug === "deepseek/deepseek-v4-pro");

    for (const routed of [flash, pro]) {
      expect(routed?.context_window).toBe(1_048_576);
      expect(routed?.max_context_window).toBe(1_048_576);
      expect(routed?.auto_compact_token_limit).toBe(943_718); // floor(1048576 * 0.9)
      expect(routed?.input_modalities).toEqual(["text"]);
    }
    // The catalog rebuild falls back to the strict 128k default when metadata is missing,
    // so this assertion proves the jawcode bundle lookup actually ran.
    expect(resolveMetadataProvider("deepseek")).toBe("deepseek");
    expect(getModelMetadata("deepseek", "deepseek-v4-flash")?.contextWindow).toBe(1_048_576);
  });

  test("DeepSeek catalog sync appends V4 rows missing from /v1/models", () => {
    const models = augmentRoutedModelsWithMetadata([], ["deepseek"]);
    const slugs = new Set(models.map(m => `${m.provider}/${m.id}`));

    expect(slugs.has("deepseek/deepseek-v4-flash")).toBe(true);
    expect(slugs.has("deepseek/deepseek-v4-pro")).toBe(true);
    expect(models.find(model => model.id === "deepseek-v4-flash")?.maxOutputTokens)
      .toBe(384_000);
    for (const model of models) {
      expect(model.contextWindow).toBe(1_048_576);
      expect(model.inputModalities).toEqual(["text"]);
    }

    const entries = buildCatalogEntries(nativeTemplate(), [], models);
    for (const id of ["deepseek-v4-flash", "deepseek-v4-pro"]) {
      const routed = entries.find(e => e.slug === `deepseek/${id}`);
      expect(routed?.context_window).toBe(1_048_576);
      expect(routed?.max_context_window).toBe(1_048_576);
      expect(routed?.auto_compact_token_limit).toBe(943_718); // floor(1048576 * 0.9)
      expect(routed?.input_modalities).toEqual(["text"]);
    }
  });

  test("provider context-cap applies before jawcode catalog metadata reaches Codex", () => {
    const entries = buildCatalogEntries(nativeTemplate(), [], [
      { provider: "opencode-go", id: "deepseek-v4-pro", contextCap: 350_000, contextCapped: false },
    ]);
    const routed = entries.find(e => e.slug === "opencode-go/deepseek-v4-pro");

    expect(routed?.context_window).toBe(350_000);
    expect(routed?.max_context_window).toBe(350_000);
    expect(routed?.auto_compact_token_limit).toBe(315_000);
    expect(routed?.input_modalities).toEqual(["text"]);
    expect(getModelMetadata("opencode-go", "deepseek-v4-pro")?.contextWindow).toBe(1_000_000);
  });

  test("opencode-go high-risk models use official jawcode metadata in the Codex catalog", () => {
    const cases = [
      { id: "glm-5.2", context: 1_000_000, auto: 900_000, input: ["text"] },
      // Upstream raised qwen3.5-plus to a 1M window and cut minimax-m3 to the 512K tier that
      // matches MiniMax's own <=512K pricing band; both are catalogue refreshes, not overrides.
      { id: "qwen3.5-plus", context: 1_000_000, auto: 900_000, input: ["text", "image"] },
      { id: "kimi-k2.7-code", context: 262_144, auto: 235_929, input: ["text", "image"] },
      { id: "minimax-m3", context: 512_000, auto: 460_800, input: ["text", "image"] },
      { id: "qwen3.7-max", context: 1_000_000, auto: 900_000, input: ["text"] },
    ] as const;
    const entries = buildCatalogEntries(nativeTemplate(), [], cases.map(({ id }) => ({ provider: "opencode-go", id })));

    for (const item of cases) {
      const routed = entries.find(e => e.slug === `opencode-go/${item.id}`);

      expect(routed?.context_window).toBe(item.context);
      expect(routed?.max_context_window).toBe(item.context);
      expect(routed?.auto_compact_token_limit).toBe(item.auto);
      expect(routed?.input_modalities).toEqual(item.input);
      expect(getModelMetadata("opencode-go", item.id)?.contextWindow).toBe(item.context);
    }
  });

  test("opencode-go DeepSeek V4.1 live rows inherit the official 1M context window", () => {
    const provider = providerConfigSeed(PROVIDER_REGISTRY.find(entry => entry.id === "opencode-go")!);
    const model = applyProviderConfigHints(
      "opencode-go",
      provider,
      { provider: "opencode-go", id: "deepseek-v4.1-flash" },
    );
    const entries = buildCatalogEntries(nativeTemplate(), [], [model]);
    const routed = entries.find(entry => entry.slug === "opencode-go/deepseek-v4.1-flash");

    expect(routed?.context_window).toBe(1_048_576);
    expect(routed?.max_context_window).toBe(1_048_576);
    expect(routed?.auto_compact_token_limit).toBe(943_718);
  });

  test("opencode-go catalog sync appends official rows missing from /v1/models", () => {
    const models = augmentRoutedModelsWithMetadata(
      [{ provider: "opencode-go", id: "glm-5.2" }],
      ["opencode-go"],
    );
    const slugs = new Set(models.map(m => `${m.provider}/${m.id}`));

    expect(slugs.has("opencode-go/glm-5.2")).toBe(true);
    expect(slugs.has("opencode-go/qwen3.5-plus")).toBe(true);
    expect(slugs.has("opencode-go/qwen3.6-plus")).toBe(true);
    // Issue #82: hy3-preview was dropped from the Zen Go lite list upstream; the
    // generated bundle must not resurrect it as a selectable model.
    expect(slugs.has("opencode-go/hy3-preview")).toBe(false);
    expect(models.filter(m => `${m.provider}/${m.id}` === "opencode-go/glm-5.2")).toHaveLength(1);
  });

  test("opencode-go live rows inherit same-model reasoning ladders from registry metadata (#2410)", () => {
    const provider = providerConfigSeed(PROVIDER_REGISTRY.find(entry => entry.id === "opencode-go")!);

    const models = ["gpt-5.6-luna", "qwen3.8-max"].map(id => applyProviderConfigHints(
      "opencode-go",
      provider,
      { provider: "opencode-go", id },
    ));

    expect(models.find(model => model.id === "gpt-5.6-luna")?.reasoningEfforts)
      .toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(models.find(model => model.id === "qwen3.8-max")?.reasoningEfforts)
      .toEqual(["low", "medium", "xhigh"]);
  });

  test("opencode-go catalog sync appends jawcode rows with provider context-cap metadata", () => {
    const models = augmentRoutedModelsWithMetadata(
      [],
      ["opencode-go"],
      {
        "opencode-go": {
          adapter: "openai-chat",
          baseUrl: "https://opencode-go.test/v1",
          apiKey: "sk-test",
        },
      },
      { providerContextCaps: { "opencode-go": 350_000 } },
    );
    const model = models.find(m => `${m.provider}/${m.id}` === "opencode-go/qwen3.6-plus");

    expect(model).toMatchObject({
      contextWindow: 350_000,
      contextCap: 350_000,
      contextCapped: true,
      inputModalities: ["text", "image"],
    });

    const entries = buildCatalogEntries(nativeTemplate(), [], [model!]);
    const routed = entries.find(e => e.slug === "opencode-go/qwen3.6-plus");

    expect(routed?.context_window).toBe(350_000);
    expect(routed?.max_context_window).toBe(350_000);
    expect(routed?.auto_compact_token_limit).toBe(315_000);
    expect(routed?.input_modalities).toEqual(["text", "image"]);
  });

  test("liveModels false disables jawcode metadata augmentation for exact allowlists", async () => {
    const models = await gatherRoutedModels({
      providers: {
        "opencode-go": {
          adapter: "openai-chat",
          baseUrl: "https://opencode-go.test/v1",
          apiKey: "sk-test",
          liveModels: false,
          models: ["glm-5.2"],
        },
      },
    });
    const slugs = models.map(m => `${m.provider}/${m.id}`);

    expect(slugs).toEqual(["opencode-go/glm-5.2"]);
  });

  test.each([
    { label: "omitted", models: undefined },
    { label: "empty", models: [] as string[] },
  ])("static Go $label models expose only the inherited default, not the metadata roster", async ({ models: configuredModels }) => {
    const provider: EpxProviderConfig = {
      adapter: "openai-chat", baseUrl: "https://opencode-go.test/v1", apiKey: "sk-test",
      liveModels: false,
      ...(configuredModels === undefined ? {} : { models: configuredModels }),
    };
    // Go keeps the registry's historical name-based ownership even with this fixture URL.
    // This was never a genuinely default-less provider after capture-time enrichment.
    expect(providerMatchesRegistryTransportWithStaticGuards("opencode-go", provider)).toBe(true);
    const enriched = structuredClone(provider);
    enrichProviderFromRegistry("opencode-go", enriched);
    expect(enriched.defaultModel).toBe("kimi-k2.7-code");
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      throw new Error("static inherited defaults must not request upstream models");
    }) as typeof fetch;
    const outcomes: Array<{ provider: string; state: "authoritative" | "degraded" }> = [];
    const models = await gatherRoutedModels({ providers: { "opencode-go": provider } }, { providerModelOutcomes: outcomes });
    expect(models.map(model => `${model.provider}/${model.id}`)).toEqual(["opencode-go/kimi-k2.7-code"]);
    expect(outcomes).toEqual([{ provider: "opencode-go", state: "authoritative" }]);
    expect(fetchCalls).toBe(0);
  });

  test.each([
    { label: "omitted", models: undefined },
    { label: "empty", models: [] as string[] },
  ])("custom MiMo $label models remain empty without an effective default", async ({ models: configuredModels }) => {
    const provider: EpxProviderConfig = {
      adapter: "mimo-free", baseUrl: "https://mimo-custom.example.test/v1", authMode: "key",
      liveModels: false,
      ...(configuredModels === undefined ? {} : { models: configuredModels }),
    };
    expect(providerMatchesRegistryTransportWithStaticGuards("mimo-free", provider)).toBe(false);
    const enriched = structuredClone(provider);
    enrichProviderFromRegistry("mimo-free", enriched);
    expect(enriched.defaultModel).toBeUndefined();
    expect(enriched.models).toEqual(configuredModels);
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      throw new Error("empty custom static providers must not request upstream models");
    }) as typeof fetch;
    const outcomes: Array<{ provider: string; state: "authoritative" | "degraded" }> = [];
    expect(await gatherRoutedModels({ providers: { "mimo-free": provider } }, { providerModelOutcomes: outcomes })).toEqual([]);
    expect(outcomes).toEqual([{ provider: "mimo-free", state: "authoritative" }]);
    expect(fetchCalls).toBe(0);
  });

  test("anthropic sonnet 4.6 keeps the upstream 1M context window", () => {
    const entries = buildCatalogEntries(nativeTemplate(), [], [
      { provider: "anthropic", id: "claude-sonnet-4-6" },
    ]);
    const routed = entries.find(e => e.slug === "anthropic/claude-sonnet-4-6");

    expect(routed?.context_window).toBe(1_000_000);
    expect(routed?.max_context_window).toBe(1_000_000);
    expect(routed?.auto_compact_token_limit).toBe(900_000);
    expect(getModelMetadata("anthropic", "claude-sonnet-4-6")?.contextWindow).toBe(1_000_000);
  });

  test("routed entries resolve jawcode provider aliases", () => {
    const entries = buildCatalogEntries(nativeTemplate(), [], [
      { provider: "kimi", id: "kimi-k2.5" },
    ]);
    const routed = entries.find(e => e.slug === "kimi/kimi-k2.5");

    expect(routed?.context_window).toBe(262_144);
    expect(routed?.max_context_window).toBe(262_144);
    expect(routed?.auto_compact_token_limit).toBe(235_929);
    expect(routed?.input_modalities).toEqual(["text", "image"]);
  });

  test("unknown routed entries receive conservative strict catalog defaults", () => {
    const entries = buildCatalogEntries(null, [], [
      { provider: "local", id: "qwen3-coder" },
    ]);
    const routed = entries.find(e => e.slug === "local/qwen3-coder");

    expect(routed?.context_window).toBe(128_000);
    expect(routed?.max_context_window).toBe(128_000);
    expect(routed?.auto_compact_token_limit).toBe(115_200);
    expect(routed?.input_modalities).toEqual(["text"]);
    expect(routed?.supports_reasoning_summaries).toBe(false);
    expect(routed?.default_reasoning_summary).toBe("none");
  });

  test("xAI and Kiro routed rows disable verbosity without changing other providers", async () => {
    const models = await gatherRoutedModels({
      providers: {
        xai: {
          adapter: "openai-chat",
          baseUrl: "https://api.x.ai/v1",
          authMode: "oauth",
          liveModels: false,
          models: ["grok-4.6"],
        },
        kiro: {
          adapter: "kiro",
          baseUrl: "https://runtime.us-east-1.kiro.dev",
          authMode: "oauth",
          liveModels: false,
          models: ["gpt-5.6-sol"],
        },
        plain: {
          adapter: "openai-responses",
          baseUrl: "https://plain.example.test/v1",
          authMode: "key",
          liveModels: false,
          models: ["plain-model"],
        },
      },
    });
    const entries = buildCatalogEntries(null, [], models);

    expect(models.find(model => model.provider === "xai" && model.id === "grok-4.6")?.supportsVerbosity).toBe(false);
    expect(entries.find(entry => entry.slug === "xai/grok-4.6")?.support_verbosity).toBe(false);
    expect(models.find(model => model.provider === "kiro" && model.id === "gpt-5.6-sol")?.supportsVerbosity).toBe(false);
    expect(entries.find(entry => entry.slug === "kiro/gpt-5.6-sol")?.support_verbosity).toBe(false);
    expect(models.find(model => model.provider === "plain" && model.id === "plain-model")?.supportsVerbosity).toBeUndefined();
    expect(entries.find(entry => entry.slug === "plain/plain-model")?.support_verbosity).toBe(true);
  });

  test("a live-discovered xAI id inherits the provider-wide verbosity opt-out", async () => {
    // modelSupportsVerbosity only enumerates the ids present when the registry row was written.
    // A model that arrives later from live discovery used to fall through and re-advertise a
    // control xAI accepts and ignores.
    const models = await gatherRoutedModels({
      providers: {
        xai: {
          adapter: "openai-chat",
          baseUrl: "https://api.x.ai/v1",
          authMode: "oauth",
          liveModels: false,
          models: ["grok-9.9-not-in-the-registry"],
        },
      },
    });
    const entries = buildCatalogEntries(null, [], models);

    expect(models.find(model => model.provider === "xai")?.supportsVerbosity).toBe(false);
    expect(entries.find(entry => entry.slug === "xai/grok-9.9-not-in-the-registry")?.support_verbosity).toBe(false);
  });

  test("a routed model never inherits the native template's context window (#992)", () => {
    // /models returns only the id: the routed entry must fall to the
    // conservative 128k triple, never the native template's larger window.
    const entries = buildCatalogEntries({ context_window: 372_000 }, [], [
      { provider: "relay", id: "relay-model" },
    ]);
    const routed = entries.find(e => e.slug === "relay/relay-model");
    expect(routed?.context_window).toBe(128_000);
    expect(routed?.max_context_window).toBe(128_000);
    expect(routed?.auto_compact_token_limit).toBe(115_200);
  });

  test("a provider context cap fills an unknown routed window (#992)", () => {
    const entries = buildCatalogEntries({ context_window: 372_000 }, [], [
      { provider: "relay", id: "relay-model", contextCap: 350_000 },
    ]);
    const routed = entries.find(e => e.slug === "relay/relay-model");
    expect(routed?.context_window).toBe(350_000);
    expect(routed?.max_context_window).toBe(350_000);
    expect(routed?.auto_compact_token_limit).toBe(315_000);
  });

  test("known routed metadata still restores the exact context window (#992)", () => {
    const entries = buildCatalogEntries({ context_window: 372_000 }, [], [
      { provider: "relay", id: "relay-model", contextWindow: 256_000 },
    ]);
    const routed = entries.find(e => e.slug === "relay/relay-model");
    expect(routed?.context_window).toBe(256_000);
    expect(routed?.auto_compact_token_limit).toBe(Math.floor(256_000 * 0.9));
  });

  test("model-specific reasoning-summary opt-out reaches the routed catalog (#323)", async () => {
    const models = await gatherRoutedModels({
      providers: {
        compat: {
          adapter: "openai-responses",
          baseUrl: "https://compat.example.test/v1",
          authMode: "key",
          liveModels: false,
          models: ["strict-summary-model"],
          modelSupportsReasoningSummaries: { "strict-summary-model": false },
        },
      },
    });
    const entries = buildCatalogEntries(null, [], models);
    const routed = entries.find(e => e.slug === "compat/strict-summary-model");

    expect(models.find(model => model.id === "strict-summary-model")?.supportsReasoningSummaries).toBe(false);
    expect(routed?.supports_reasoning_summaries).toBe(false);
  });

  test("model-specific reasoning-summary delivery keeps summaries enabled in the routed catalog (#538)", async () => {
    const models = await gatherRoutedModels({
      providers: {
        compat: {
          adapter: "openai-responses",
          baseUrl: "https://compat.example.test/v1",
          authMode: "key",
          liveModels: false,
          models: ["summary-model"],
          modelReasoningSummaryDelivery: { "summary-model": "sequential" },
        },
      },
    });
    const entries = buildCatalogEntries(null, [], models);
    const routed = entries.find(e => e.slug === "compat/summary-model");

    expect(models.find(model => model.id === "summary-model")?.supportsReasoningSummaries).toBe(true);
    expect(routed?.supports_reasoning_summaries).toBe(true);
  });

  // #1100 (supersedes PR #1119): a routed row can advertise a full effort ladder
  // while `supports_reasoning_summaries` is false, and Codex gates construction
  // of the whole Responses `reasoning` object on that flag — so the Desktop
  // picker offers an effort the wire never carries. The landed built-in
  // coverage below ("built-in DeepSeek and GLM effort models opt into Codex
  // reasoning propagation") pins the registry rows. These three pin the CUSTOM
  // provider route, which the built-in tests cannot reach.
  test("routed strip does not defeat an explicit custom-provider summary opt-in (#1100)", async () => {
    const models = await gatherRoutedModels({
      providers: {
        ladder: {
          adapter: "openai-responses",
          baseUrl: "https://ladder.example.test/v1",
          authMode: "key",
          liveModels: false,
          models: ["effort-model"],
          modelReasoningEfforts: { "effort-model": ["low", "high", "max"] },
          modelSupportsReasoningSummaries: { "effort-model": true },
        },
      },
    });
    // A template is required. buildCatalogEntries(null, ...) takes the fallback
    // branch, which never runs the routed strip, so a null-template assertion
    // cannot detect a reordering regression.
    const entries = buildCatalogEntries(nativeTemplate(), [], models);
    const routed = entries.find(e => e.slug === "ladder/effort-model");

    expect((routed?.supported_reasoning_levels as { effort: string }[]).map(l => l.effort))
      .toEqual(expect.arrayContaining(["low", "high", "max"]));
    // The opt-in survives normalizeRoutedCatalogEntry's delete only because
    // applyCatalogModelMetadata runs after it in buildCatalogEntries' routed
    // branch (src/codex/catalog/sync.ts). Swap that order and every opted-in
    // routed provider silently stops receiving reasoning.effort from Codex,
    // while the picker keeps advertising the ladder.
    expect(routed?.supports_reasoning_summaries).toBe(true);
  });

  test("custom routed rows without an opt-in stay conservative about summaries (#1100)", async () => {
    const models = await gatherRoutedModels({
      providers: {
        plain: {
          adapter: "openai-responses",
          baseUrl: "https://plain.example.test/v1",
          authMode: "key",
          liveModels: false,
          models: ["effort-model"],
          modelReasoningEfforts: { "effort-model": ["low", "high", "max"] },
        },
      },
    });
    const entries = buildCatalogEntries(nativeTemplate(), [], models);
    const routed = entries.find(e => e.slug === "plain/effort-model");

    // Deliberate: we do not claim OpenAI-only summary delivery for an arbitrary
    // endpoint just because it has an effort ladder. The supported remedy is the
    // per-model opt-in asserted above. Pinned so flipping this default is always
    // a deliberate decision rather than an accident.
    expect(routed?.supports_reasoning_summaries).toBe(false);
  });

  test("the no-template fallback never applies the routed summary strip (#1100)", async () => {
    const models = await gatherRoutedModels({
      providers: {
        ladder: {
          adapter: "openai-responses",
          baseUrl: "https://ladder.example.test/v1",
          authMode: "key",
          liveModels: false,
          models: ["effort-model"],
          modelReasoningEfforts: { "effort-model": ["low", "high", "max"] },
          modelSupportsReasoningSummaries: { "effort-model": true },
        },
      },
    });
    // Pins the asymmetry itself: the fallback path skips
    // normalizeRoutedCatalogEntry entirely, so this row is opt-in-true for a
    // different reason than the template row above. Kept explicit so a future
    // unification of the two construction paths is a visible change.
    const routed = buildCatalogEntries(null, [], models).find(e => e.slug === "ladder/effort-model");
    expect(routed?.supports_reasoning_summaries).toBe(true);
  });


});
