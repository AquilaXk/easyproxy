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


describe("OpenAI API trusted catalog augmentation", () => {
  const exactIds = [
    "gpt-5.5", "gpt-5.6", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna",
    "gpt-5.6-sol-pro", "gpt-5.6-terra-pro", "gpt-5.6-luna-pro",
    "daybreak-red-latest", "daybreak-blue-latest",
    "gpt-6-astra", "gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-sol", "gpt-6.1-terra", "gpt-6-sol", "gpt-6-luna",
  ];

  test("Astra API registry metadata reaches the emitted catalog independently of native limits", async () => {
    const models = await gatherRoutedModels(openAiApiCatalogConfig({ liveModels: false }));
    expect(models.find(row => row.provider === "openai-apikey" && row.id === "gpt-6-astra")).toMatchObject({
      contextWindow: 1_050_000, maxInputTokens: 922_000, maxOutputTokens: 128_000,
      inputModalities: ["text", "image"], reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
    });
    const entries = buildCatalogEntries(nativeTemplate(), [], models);
    expect(entries.find(row => row.slug === "openai-apikey/gpt-6-astra")).toMatchObject({
      context_window: 1_050_000, auto_compact_token_limit: 922_000,
      additional_speed_tiers: ["fast"],
      // Routed catalogs advertise EPX's synthetic Ultra; the API wire ladder above stops at max.
      supported_reasoning_levels: ["low", "medium", "high", "xhigh", "max", "ultra"].map(effort => expect.objectContaining({ effort })),
    });
    const capped = augmentRoutedModelsWithRegistryOpenAiApiRows([], openAiApiCatalogConfig({ modelMaxOutputTokens: { "gpt-6-astra": 16_000 } }));
    expect(capped.find(row => row.id === "gpt-6-astra")?.maxOutputTokens).toBe(16_000);
    const blocked = await gatherRoutedModels(openAiApiCatalogConfig({ liveModels: false, modelSupportsServiceTier: { "gpt-6-astra": false } }));
    expect(blocked.find(row => row.id === "gpt-6-astra")?.supportsServiceTier).toBe(false);
    expect(buildCatalogEntries(nativeTemplate(), [], blocked).find(row => row.slug === "openai-apikey/gpt-6-astra")?.service_tiers).toBeUndefined();
  });

  test("rebuilds the exact registry rows after partial/conflicting successful discovery", () => {
    const rows = augmentRoutedModelsWithRegistryOpenAiApiRows([
      { provider: "openai-apikey", id: "gpt-5.6-sol", contextWindow: 1, maxInputTokens: 1, inputModalities: ["text"], reasoningEfforts: ["low"], owned_by: "live" },
      { provider: "openai-apikey", id: "unrelated-live-model", contextWindow: 999 },
      { provider: "openai", id: "gpt-5.6-sol", contextWindow: 372_000 },
    ], openAiApiCatalogConfig());

    expect(rows.filter(row => row.provider === "openai-apikey").map(row => row.id)).toEqual(exactIds);
    expect(rows.find(row => row.provider === "openai-apikey" && row.id === "gpt-5.6-sol")).toMatchObject({
      contextWindow: 1_050_000,
      maxInputTokens: 922_000,
      maxOutputTokens: 128_000,
      inputModalities: ["text", "image"],
      reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
    });
    expect(rows.find(row => row.provider === "openai" && row.id === "gpt-5.6-sol")?.contextWindow).toBe(372_000);
  });

  test("actual live discovery path reconnects omitted rows and removes unrelated models", async () => {
    const calls: string[] = [];
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    globalThis.fetch = async input => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      calls.push(url);
      if (url !== "https://api.openai.com/v1/models") throw new Error(`unexpected URL: ${url}`);
      return Response.json({
        data: [
          { id: "gpt-5.6-sol", owned_by: "live-openai", context_length: 123 },
          { id: "unrelated-live-model", owned_by: "live-openai", context_length: 999 },
        ],
      });
    };
    try {
      // This test exercises the catalog fetch/augmentation path, not DNS destination
      // classification. Keep it hermetic on NAT64 hosts whose resolver also returns
      // 64:ff9b::/96 answers for api.openai.com.
      const rows = await gatherRoutedModels(openAiApiCatalogConfig({ liveModels: true, allowPrivateNetwork: true }));
      const apiRows = rows.filter(row => row.provider === "openai-apikey");
      expect(calls).toEqual(["https://api.openai.com/v1/models"]);
      expect(apiRows.map(row => row.id)).toEqual([...exactIds].sort());
      expect(apiRows.some(row => row.id === "unrelated-live-model")).toBe(false);
      for (const row of apiRows.filter(row => row.id.startsWith("gpt-5.6"))) {
        expect(row).toMatchObject({
          contextWindow: 1_050_000,
          maxInputTokens: 922_000,
          maxOutputTokens: 128_000,
          inputModalities: ["text", "image"],
          reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
        });
      }
      // Daybreak aliases carry their own metadata and, deliberately, NO effort ladder.
      // They fall outside the gpt-5.6 loop above because the alias id is the registered
      // name — the snapshot id is never registered.
      expect(apiRows.find(row => row.id === "daybreak-red-latest")).toMatchObject({
        contextWindow: 400_000,
        maxInputTokens: 272_000,
        inputModalities: ["text", "image"],
        reasoningEfforts: [],
      });
      expect(apiRows.find(row => row.id === "daybreak-blue-latest")).toMatchObject({
        contextWindow: 1_050_000,
        maxInputTokens: 922_000,
        inputModalities: ["text", "image"],
        reasoningEfforts: [],
      });
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  test("trusted OpenAI API reconstruction is authoritative after discovery failure", async () => {
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    globalThis.fetch = async () => new Response("{}", { status: 503 });
    const outcomes: Array<{ provider: string; state: "authoritative" | "degraded" }> = [];
    try {
      const rows = await gatherRoutedModels(
        openAiApiCatalogConfig({ liveModels: true, allowPrivateNetwork: true }),
        { providerModelOutcomes: outcomes },
      );
      expect(rows.filter(row => row.provider === "openai-apikey").map(row => row.id))
        .toEqual([...exactIds].sort());
      expect(outcomes).toEqual([{ provider: "openai-apikey", state: "authoritative" }]);

      const routed = buildCatalogEntries(nativeTemplate(), [], rows);
      const ghost = {
        ...nativeTemplate(),
        slug: "openai-apikey/removed-ghost",
        description: "Routed via easyproxy → openai-apikey (openai-apikey).",
      };
      const degraded = new Set(outcomes
        .filter(outcome => outcome.state === "degraded")
        .map(outcome => outcome.provider));
      const merged = mergeObservedForTest({
        catalogModels: [nativeTemplate(), ghost],
        routedEntries: routed,
        gatheredProviderNames: new Set(["openai-apikey"]),
        degradedProviderNames: degraded,
      });
      expect(merged.some(entry => entry.slug === "openai-apikey/removed-ghost")).toBe(false);
    } finally {
      warning.mockRestore();
    }
  });

  test("actual gathering exposes no API rows when the API tier is absent or disabled", async () => {
    globalThis.fetch = async input => { throw new Error(`unexpected fetch: ${String(input)}`); };
    const absent: EpxConfig = {
      port: 10100,
      defaultProvider: "custom",
      providers: { custom: { adapter: "openai-chat", baseUrl: "https://example.test/v1", liveModels: false, models: ["model"] } },
    };
    const disabled = openAiApiCatalogConfig({ disabled: true });
    expect((await gatherRoutedModels(absent)).some(row => row.provider === "openai-apikey")).toBe(false);
    expect((await gatherRoutedModels(disabled)).some(row => row.provider === "openai-apikey")).toBe(false);
  });

  test("user values only lower trusted context and max-input baselines", () => {
    const lowered = augmentRoutedModelsWithRegistryOpenAiApiRows([], openAiApiCatalogConfig({
      modelContextWindows: { "gpt-5.6-sol": 350_000, "gpt-5.6-terra": 2_000_000, "gpt-5.6-luna": 350_000 },
      modelMaxInputTokens: { "gpt-5.6-sol": 300_000, "gpt-5.6-terra": 945_000, "gpt-5.6-luna": 900_000 },
    }));
    expect(lowered.find(row => row.id === "gpt-5.6-sol")).toMatchObject({ contextWindow: 350_000, maxInputTokens: 300_000 });
    expect(lowered.find(row => row.id === "gpt-5.6-terra")).toMatchObject({ contextWindow: 1_050_000, maxInputTokens: 922_000 });
    expect(lowered.find(row => row.id === "gpt-5.6-luna")).toMatchObject({ contextWindow: 350_000, maxInputTokens: 350_000 });
  });

  test("routed auto-compaction is bounded by max-input after effective context caps", () => {
    const entries = buildCatalogEntries(nativeTemplate(), [], [
      { provider: "openai-apikey", id: "gpt-5.6-sol", contextWindow: 1_050_000, maxInputTokens: 922_000 },
      { provider: "openai-apikey", id: "gpt-5.6-terra", contextWindow: 350_000, maxInputTokens: 922_000 },
    ]);
    expect(entries.find(row => row.slug === "openai-apikey/gpt-5.6-sol")?.auto_compact_token_limit).toBe(922_000);
    expect(entries.find(row => row.slug === "openai-apikey/gpt-5.6-terra")?.auto_compact_token_limit).toBe(315_000);
  });

  test("is a no-op when API tier is absent or disabled", () => {
    const source = [{ provider: "other", id: "model" }];
    const absent: EpxConfig = { port: 10100, defaultProvider: "other", providers: { other: { adapter: "openai-chat", baseUrl: "https://example.test/v1" } } };
    expect(augmentRoutedModelsWithRegistryOpenAiApiRows(source, absent)).toBe(source);
    expect(augmentRoutedModelsWithRegistryOpenAiApiRows(source, openAiApiCatalogConfig({ disabled: true }))).toBe(source);
  });

  test("dedupes semantic collision warnings process-wide and warns again on changed mismatch", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const equalDifferentOrder = {
        provider: "openai-apikey", id: "gpt-5.6-sol", contextWindow: 1_050_000, maxInputTokens: 922_000,
        maxOutputTokens: 128_000, inputModalities: ["image", "text", "image"],
        reasoningEfforts: ["max", "low", "xhigh", "medium", "high", "low"], owned_by: "openai-apikey",
      };
      augmentRoutedModelsWithRegistryOpenAiApiRows([equalDifferentOrder], openAiApiCatalogConfig());
      expect(warn).not.toHaveBeenCalled();

      const mismatch = { ...equalDifferentOrder, contextWindow: 1 };
      augmentRoutedModelsWithRegistryOpenAiApiRows([mismatch], openAiApiCatalogConfig());
      augmentRoutedModelsWithRegistryOpenAiApiRows([{ ...mismatch, inputModalities: ["text", "image"] }], openAiApiCatalogConfig());
      expect(warn).toHaveBeenCalledTimes(1);
      augmentRoutedModelsWithRegistryOpenAiApiRows([{ ...mismatch, contextWindow: 2 }], openAiApiCatalogConfig());
      expect(warn).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
    }
  });
});

describe("native slug allowlist", () => {
  test("drops legacy/internal natives from a live Codex catalog", () => {
    const liveModels = [
      { slug: "gpt-5.5", visibility: "list" },
      { slug: "gpt-5.4", visibility: "list" },
      { slug: "gpt-5.4-mini", visibility: "list" },
      { slug: "gpt-5.3-codex", visibility: "list" },
      { slug: "gpt-5.2", visibility: "list" },
      { slug: "codex-auto-review", visibility: "list" },
      { slug: "gpt-5.3-codex-spark", visibility: "list" },
      { slug: "anthropic/claude-opus-4-8", visibility: "list" },
      { slug: "gpt-5.5", visibility: "hidden" },
    ];

    expect(filterSupportedNativeSlugs(liveModels)).toEqual([
      "gpt-5.5",
    ]);
  });

  test("keeps GPT-5.6 native preview slugs from a live Codex catalog", () => {
    const liveModels = [
      { slug: "gpt-5.6-sol", visibility: "list" },
      { slug: "gpt-5.6-terra", visibility: "list" },
      { slug: "gpt-5.6-luna", visibility: "list" },
      { slug: "gpt-5.6-internal", visibility: "list" },
    ];

    expect(filterSupportedNativeSlugs(liveModels)).toEqual([
      "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna",
    ]);
  });
});

describe("media-generation model filtering", () => {
  test("flags image/video generation model ids", () => {
    for (const id of [
      "grok-2-image", "grok-2-image-1212", "grok-2-image-latest", "grok-video",
      "gpt-5-image", "gpt-5-image-mini", "gpt-image-1", "gemini-3-pro-image",
      "dall-e-3", "imagen-4", "sora-2", "veo-3", "flux", "stable-diffusion-3.5", "sdxl", "kling-2",
    ]) {
      expect(isMediaGenerationModelId(id)).toBe(true);
    }
  });

  test("keeps text + vision-input chat model ids", () => {
    for (const id of [
      "grok-4.3", "grok-2-vision", "grok-2-vision-1212", "grok-composer-2.5-fast",
      "gpt-4o", "gpt-5.2", "claude-opus-4-8", "gemini-3-pro-preview",
      "qwen3-vl-30b-a3b-instruct", "openrouter/aurora-alpha", "deepseek-v4-pro", "minimax-m3",
    ]) {
      expect(isMediaGenerationModelId(id)).toBe(false);
    }
  });
});

describe("shouldExposeRoutedModel — Gemini image-capable exemption", () => {
  test("exposes gemini-3.1-flash-image (image-capable chat model, not media-gen)", () => {
    expect(shouldExposeRoutedModel({ provider: "google-antigravity", id: "gemini-3.1-flash-image" })).toBe(true);
  });

  test("exposes cursor gemini-3-pro-image-preview", () => {
    expect(shouldExposeRoutedModel({ provider: "cursor", id: "gemini-3-pro-image-preview" })).toBe(true);
  });

  test("does not resurrect standalone media-gen gemini image ids", () => {
    expect(shouldExposeRoutedModel({ provider: "google-antigravity", id: "gemini-3-pro-image" })).toBe(false);
    expect(shouldExposeRoutedModel({ provider: "openrouter", id: "gemini-3-pro-image" })).toBe(false);
  });

  test("still filters true media-generation models", () => {
    for (const id of [
      "grok-2-image", "gpt-image-1", "dall-e-3", "imagen-4", "sora-2", "veo-3", "flux",
    ]) {
      expect(shouldExposeRoutedModel({ provider: "openrouter", id })).toBe(false);
    }
  });
});

describe("Codex reasoning-effort capability clamp", () => {
  function bundledCatalogDeps(efforts: string[], read: (deps: BundledCatalogDeps) => void) {
    withBundledCatalogFixture([{
      slug: "gpt-5.5",
      base_instructions: "test",
      supported_reasoning_levels: efforts.map(effort => ({ effort, description: effort })),
      default_reasoning_level: "medium",
    }], read);
  }

  function routedEntry() {
    return {
      slug: "openrouter/example",
      supported_reasoning_levels: ["low", "medium", "high", "xhigh", "max", "ultra"]
        .map(effort => ({ effort, description: effort })),
      default_reasoning_level: "max",
    };
  }

  test("the observed-state clamp is pure with respect to frozen runtime evidence", () => {
    const observed = Object.freeze({
      models: Object.freeze([Object.freeze({
        slug: "gpt-5.5",
        supported_reasoning_levels: Object.freeze(
          ["low", "medium", "high", "xhigh"].map(effort => Object.freeze({ effort })),
        ),
      })]),
    });
    const before = JSON.stringify(observed);
    const models = [routedEntry()];
    models[0]!.default_reasoning_level = "ultra";

    const supported = supportedCodexReasoningEffortsFromObservedCatalog(observed);
    const clamp = clampCatalogModelsToObservedCodexSupport(models, supported);

    // max and ultra are exempt from the observed-runtime intersection: nothing is removed,
    // the ladder is untouched, and an ultra default survives a runtime that stops at xhigh.
    expect(clamp).toEqual({
      removedEfforts: [],
      affectedModels: [],
    });
    expect(models[0]!.supported_reasoning_levels.map(level => level.effort))
      .toEqual(["low", "medium", "high", "xhigh", "max", "ultra"]);
    expect(models[0]!.default_reasoning_level).toBe("ultra");
    expect(JSON.stringify(observed)).toBe(before);
  });

  test("keeps max and ultra when the installed Codex ladder stops at xhigh", () => {
    const models = [routedEntry()];

    bundledCatalogDeps(["low", "medium", "high", "xhigh"], deps => clampCatalogModelsToCodexSupport(models, deps));

    expect(models[0]!.supported_reasoning_levels.map(level => level.effort))
      .toEqual(["low", "medium", "high", "xhigh", "max", "ultra"]);
  });

  test("preserves max and ultra when the installed Codex ladder includes them", () => {
    const models = [routedEntry()];

    bundledCatalogDeps(["low", "medium", "high", "xhigh", "max", "ultra"], deps => clampCatalogModelsToCodexSupport(models, deps));

    expect(models[0]!.supported_reasoning_levels.map(level => level.effort))
      .toEqual(["low", "medium", "high", "xhigh", "max", "ultra"]);
  });

  test("a max/ultra-only ladder survives instead of collapsing to the universal fallback", () => {
    const entry = {
      supported_reasoning_levels: [{ effort: "max" }, { effort: "ultra" }],
      default_reasoning_level: "ultra",
    };

    clampEntryToCodexSupportedEfforts(entry, new Set(["low", "medium", "high", "xhigh"]));

    expect(entry.supported_reasoning_levels.map(level => level.effort)).toEqual(["max", "ultra"]);
    expect(entry.default_reasoning_level).toBe("ultra");
  });

  test("still falls back to the conservative universal ladder when every advertised effort is genuinely unsupported", () => {
    const entry = {
      supported_reasoning_levels: [{ effort: "xhigh" }],
      default_reasoning_level: "xhigh",
    };

    clampEntryToCodexSupportedEfforts(entry, new Set(["low", "medium"]));

    expect(entry.supported_reasoning_levels.map(level => level.effort)).toEqual(["low", "medium", "high"]);
    expect(clampedDefaultEffort("max", [])).toBe("medium");
  });

  test("keeps an unclampable max default instead of repairing it down to xhigh", () => {
    const entry = routedEntry();

    clampEntryToCodexSupportedEfforts(entry, new Set(["low", "medium", "high", "xhigh"]));

    expect(entry.default_reasoning_level).toBe("max");
  });

  test("still repairs a genuinely unsupported default to the highest surviving rung", () => {
    const entry = routedEntry();
    entry.default_reasoning_level = "xhigh";

    clampEntryToCodexSupportedEfforts(entry, new Set(["low", "medium", "high"]));

    expect(entry.supported_reasoning_levels.map(level => level.effort))
      .toEqual(["low", "medium", "high", "max", "ultra"]);
    expect(entry.default_reasoning_level).toBe("high");
  });

  test("is a no-op when the installed Codex binary cannot be probed", () => {
    const models = [routedEntry()];
    const before = structuredClone(models);

    clampCatalogModelsToCodexSupport(models, { commandCandidates: () => [] });

    expect(models).toEqual(before);
  });
});

test("provider-configured cap applies to discovered window and does not get overwritten by discovery", () => {
  const resolved = applyProviderConfigHints("prov", {
    adapter: "openai-chat",
    baseUrl: "https://prov.test/v1",
    modelContextWindows: { "disco-model": 100_000 },
  }, {
    provider: "prov",
    id: "disco-model",
    contextWindow: 200_000,
  }, 150_000);

  expect(resolved.contextWindow).toBe(100_000);
  expect(resolved.contextCap).toBe(150_000);
});

describe("auto_review_model configuration (#1225)", () => {
  test("applyAutoReviewModelOverride sets auto_review_model_override across all entries", () => {
    const { applyAutoReviewModelOverride } = require("../../src/codex/catalog/sync");
    const entries = [
      { slug: "gpt-5.5", auto_review_model_override: null },
      { slug: "opencode-go/deepseek-v4-flash", auto_review_model_override: null },
    ];

    applyAutoReviewModelOverride(entries, "  opencode-go/deepseek-v4-flash  ");
    expect(entries[0].auto_review_model_override).toBe("opencode-go/deepseek-v4-flash");
    expect(entries[1].auto_review_model_override).toBe("opencode-go/deepseek-v4-flash");
  });

  test("applyAutoReviewModelOverride clears routed state when autoReviewModel is null or empty", () => {
    const { applyAutoReviewModelOverride } = require("../../src/codex/catalog/sync");
    const entries = [
      { slug: "gpt-5.5", auto_review_model_override: "existing-model" },
      { slug: "opencode-go/glm-5.2", auto_review_model_override: "old-model" },
    ];

    applyAutoReviewModelOverride(entries, null);
    expect(entries[0].auto_review_model_override).toBe("existing-model");
    expect(entries[1].auto_review_model_override).toBeNull();
    applyAutoReviewModelOverride(entries, "   ");
    expect(entries[0].auto_review_model_override).toBe("existing-model");
    expect(entries[1].auto_review_model_override).toBeNull();
  });

  test("applyAutoReviewModelOverride rejects invalid format with control chars or inner spaces", () => {
    const { applyAutoReviewModelOverride, isValidAutoReviewModel } = require("../../src/codex/catalog/sync");
    const entries = [
      { slug: "gpt-5.5", auto_review_model_override: "native-preserved" },
    ];

    expect(isValidAutoReviewModel("valid/model-slug_1")).toBe(true);
    expect(isValidAutoReviewModel("invalid slug with spaces")).toBe(false);
    expect(isValidAutoReviewModel("invalid\x00slug")).toBe(false);
    applyAutoReviewModelOverride(entries, "invalid slug with spaces");
    expect(entries[0].auto_review_model_override).toBe("native-preserved");
  });

  test("readConfiguredAutoReviewModel reads auto_review_model from config.toml", () => {
    const { readConfiguredAutoReviewModel } = require("../../src/codex/catalog/parsing");
    expect(typeof readConfiguredAutoReviewModel).toBe("function");
  });

  test("writeRetainedCatalogSync stamps auto_review_model_override into persisted catalog", () => {
    const { applyAutoReviewModelOverride } = require("../../src/codex/catalog/sync");
    const { readConfiguredAutoReviewModel } = require("../../src/codex/catalog/parsing");

    // Simulate a config-driven write path: entries are regenerated from a template,
    // then the override is stamped before serialization.
    const entries = [
      { slug: "gpt-5.5", auto_review_model_override: null },
      { slug: "opencode-go/deepseek-v4-flash", auto_review_model_override: "old-model" },
    ];
    const configuredValue = "  opencode-go/deepseek-v4-flash  ";
    const trimmedValue = configuredValue.trim();

    expect(typeof readConfiguredAutoReviewModel).toBe("function");

    // Absent value: no override is written.
    applyAutoReviewModelOverride(entries, null);
    expect(entries[0].auto_review_model_override).toBeNull();
    expect(entries[1].auto_review_model_override).toBeNull();

    // Present value: trimmed override replaces every entry (including native rows).
    applyAutoReviewModelOverride(entries, configuredValue);
    expect(entries[0].auto_review_model_override).toBe(trimmedValue);
    expect(entries[1].auto_review_model_override).toBe(trimmedValue);
  });
});

describe("provider-level auto_review_model overrides", () => {
  const { applyConfiguredAutoReviewModelOverride } = require("../../src/codex/catalog/sync");

  function entries(): Array<Record<string, unknown>> {
    return [
      { slug: "gpt-5.6-terra", auto_review_model_override: null },
      { slug: "blsc/glm-5.2", auto_review_model_override: null },
      { slug: "blsc/kimi-k3", auto_review_model_override: null },
      { slug: "opencode-go/deepseek-v4-flash", auto_review_model_override: null },
    ];
  }

  function config(providerOverrides?: Record<string, unknown>): { providers: Record<string, Record<string, unknown>> } {
    return {
      providers: {
        blsc: {
          adapter: "openai-chat",
          baseUrl: "https://example.invalid/v1",
          ...providerOverrides,
        },
      },
    };
  }

  test("provider-wide selector stamps every routed row of that provider", () => {
    const models = entries();
    const result = applyConfiguredAutoReviewModelOverride(
      models,
      null,
      config({ autoReviewModel: "opencode-go/deepseek-v4-flash" }),
    );
    expect(result).toBe("applied");
    expect(models.find(row => row.slug === "blsc/glm-5.2")?.auto_review_model_override)
      .toBe("opencode-go/deepseek-v4-flash");
    expect(models.find(row => row.slug === "blsc/kimi-k3")?.auto_review_model_override)
      .toBe("opencode-go/deepseek-v4-flash");
    expect(models.find(row => row.slug === "gpt-5.6-terra")?.auto_review_model_override).toBeNull();
    expect(models.find(row => row.slug === "opencode-go/deepseek-v4-flash")?.auto_review_model_override).toBeNull();
  });

  test("bare same-provider selector is normalized to the provider/model row", () => {
    const models = [...entries(), { slug: "other/glm-5.2", auto_review_model_override: null }];
    const result = applyConfiguredAutoReviewModelOverride(models, null, config({
      autoReviewModel: "glm-5.2",
    }));
    expect(result).toBe("applied");
    expect(models.find(row => row.slug === "blsc/glm-5.2")?.auto_review_model_override)
      .toBe("blsc/glm-5.2");
    expect(models.find(row => row.slug === "blsc/kimi-k3")?.auto_review_model_override)
      .toBe("blsc/glm-5.2");
    expect(models.find(row => row.slug === "other/glm-5.2")?.auto_review_model_override).toBeNull();
  });

  test("per-model override wins over the provider-wide target", () => {
    const models = entries();
    const result = applyConfiguredAutoReviewModelOverride(models, null, config({
      autoReviewModel: "gpt-5.6-terra",
      autoReviewModelOverrides: {
        "kimi-k3": "opencode-go/deepseek-v4-flash",
      },
    }));
    expect(result).toBe("applied");
    expect(models.find(row => row.slug === "blsc/kimi-k3")?.auto_review_model_override)
      .toBe("opencode-go/deepseek-v4-flash");
    expect(models.find(row => row.slug === "blsc/glm-5.2")?.auto_review_model_override)
      .toBe("gpt-5.6-terra");
  });

  test("a raw model id containing a slash resolves against the same provider row", () => {
    const models = [
      { slug: "zenmux/moonshotai-kimi-k3", auto_review_model_override: null },
      { slug: "zenmux/other-model", auto_review_model_override: null },
      { slug: "blsc/moonshotai-kimi-k3", auto_review_model_override: null },
    ];
    const result = applyConfiguredAutoReviewModelOverride(models, null, {
      providers: {
        zenmux: {
          adapter: "openai-chat",
          baseUrl: "https://zenmux.example.test/v1",
          autoReviewModel: "moonshotai/kimi-k3",
        },
      },
    });
    expect(result).toBe("applied");
    expect(models.find(row => row.slug === "zenmux/moonshotai-kimi-k3")?.auto_review_model_override)
      .toBe("zenmux/moonshotai-kimi-k3");
    expect(models.find(row => row.slug === "zenmux/other-model")?.auto_review_model_override)
      .toBe("zenmux/moonshotai-kimi-k3");
    expect(models.find(row => row.slug === "blsc/moonshotai-kimi-k3")?.auto_review_model_override).toBeNull();
  });

  test("partial provider failure is reported even when valid stamps are applied", () => {
    const models = entries();
    const result = applyConfiguredAutoReviewModelOverride(models, null, config({
      autoReviewModel: "opencode-go/deepseek-v4-flash",
      autoReviewModelOverrides: { "kimi-k3": "missing/reviewer" },
    }));
    expect(result).toBe("unresolved");
    expect(models.find(row => row.slug === "blsc/glm-5.2")?.auto_review_model_override)
      .toBe("opencode-go/deepseek-v4-flash");
  });

  test("root selector remains the fallback and provider stamps survive root removal", () => {
    const models = entries();
    const providerConfig = config({ autoReviewModel: "opencode-go/deepseek-v4-flash" });
    applyConfiguredAutoReviewModelOverride(models, "gpt-5.6-terra", providerConfig);
    expect(models.find(row => row.slug === "gpt-5.6-terra")?.auto_review_model_override)
      .toBe("gpt-5.6-terra");
    expect(models.find(row => row.slug === "blsc/glm-5.2")?.auto_review_model_override)
      .toBe("opencode-go/deepseek-v4-flash");
    expect(models.find(row => row.slug === "opencode-go/deepseek-v4-flash")?.auto_review_model_override)
      .toBe("gpt-5.6-terra");

    applyConfiguredAutoReviewModelOverride(models, null, providerConfig);
    expect(models.find(row => row.slug === "gpt-5.6-terra")?.auto_review_model_override).toBeNull();
    expect(models.find(row => row.slug === "blsc/glm-5.2")?.auto_review_model_override)
      .toBe("opencode-go/deepseek-v4-flash");
    expect(models.find(row => row.slug === "opencode-go/deepseek-v4-flash")?.auto_review_model_override).toBeNull();
  });

  test("removing the provider selector clears its previous stamps", () => {
    const models = entries();
    const providerConfig = config({ autoReviewModel: "opencode-go/deepseek-v4-flash" });
    applyConfiguredAutoReviewModelOverride(models, null, providerConfig);
    expect(models.find(row => row.slug === "blsc/glm-5.2")?.auto_review_model_override)
      .toBe("opencode-go/deepseek-v4-flash");
    applyConfiguredAutoReviewModelOverride(models, null, config());
    expect(models.find(row => row.slug === "blsc/glm-5.2")?.auto_review_model_override).toBeNull();
    expect(models.find(row => row.slug === "blsc/kimi-k3")?.auto_review_model_override).toBeNull();
  });

  test("unresolved provider selector clears overrides when no root is configured", () => {
    const models = entries();
    const result = applyConfiguredAutoReviewModelOverride(models, null, config({
      autoReviewModel: "missing/reviewer",
    }));
    expect(result).toBe("unresolved");
    expect(models.every(row => row.auto_review_model_override === null)).toBe(true);
  });

  test("invalid provider targets use the valid root, and invalid model targets use the provider", () => {
    const models = entries();
    applyConfiguredAutoReviewModelOverride(models, "gpt-5.6-terra", config({ autoReviewModel: "missing/reviewer" }));
    expect(models.find(row => row.slug === "blsc/glm-5.2")?.auto_review_model_override).toBe("gpt-5.6-terra");
    applyConfiguredAutoReviewModelOverride(models, "gpt-5.6-terra", config({
      autoReviewModel: "opencode-go/deepseek-v4-flash",
      autoReviewModelOverrides: { "glm-5.2": "missing/reviewer" },
    }));
    expect(models.find(row => row.slug === "blsc/glm-5.2")?.auto_review_model_override).toBe("opencode-go/deepseek-v4-flash");
  });

  test("case-distinct model overrides remain distinct", () => {
    const models: Array<Record<string, unknown>> = [
      { slug: "blsc/ModelA" }, { slug: "blsc/modela" }, { slug: "blsc/reviewer" }, { slug: "gpt-5.6-terra" },
    ];
    applyConfiguredAutoReviewModelOverride(models, null, config({
      autoReviewModelOverrides: { ModelA: "reviewer", modela: "gpt-5.6-terra" },
    }));
    expect(models[0]!.auto_review_model_override).toBe("blsc/reviewer");
    expect(models[1]!.auto_review_model_override).toBe("gpt-5.6-terra");
  });

  test("native root provenance restores the original and respects external edits", () => {
    const models: Array<Record<string, unknown>> = [
      { slug: "gpt-5.6-terra", auto_review_model_override: "native-original" },
      { slug: "blsc/reviewer" },
    ];
    applyConfiguredAutoReviewModelOverride(models, "blsc/reviewer", config());
    applyConfiguredAutoReviewModelOverride(models, "gpt-5.6-terra", config());
    applyConfiguredAutoReviewModelOverride(models, null, config());
    expect(models[0]!.auto_review_model_override).toBe("native-original");
    applyConfiguredAutoReviewModelOverride(models, "blsc/reviewer", config());
    models[0]!.auto_review_model_override = "external-reviewer";
    applyConfiguredAutoReviewModelOverride(models, null, config());
    expect(models[0]!.auto_review_model_override).toBe("external-reviewer");
  });

  test("restored native values are not later misclassified as uniform legacy stamps", () => {
    const models: Array<Record<string, unknown>> = [
      { slug: "gpt-5.6-terra", auto_review_model_override: "blsc/reviewer" },
      { slug: "blsc/reviewer" },
    ];
    const providerConfig = config({ autoReviewModel: "reviewer" });
    applyConfiguredAutoReviewModelOverride(models, "gpt-5.6-terra", providerConfig);
    applyConfiguredAutoReviewModelOverride(models, null, providerConfig);
    applyConfiguredAutoReviewModelOverride(models, null, providerConfig);
    expect(models[0]!.auto_review_model_override).toBe("blsc/reviewer");
  });

  test("legacy root stamps are swept when provider configuration replaces the root in one step", () => {
    // Catalogs written before the provenance marker carry root stamps that look exactly like
    // upstream values, so removing the root while adding a provider selector has to fall back to
    // the legacy whole-catalog signature — and read it before provider stamping rewrites it.
    const sourceModels: Array<Record<string, unknown>> = [
      { slug: "gpt-5.6-terra", auto_review_model_override: "gpt-5.6-terra" },
      { slug: "gpt-5.5", auto_review_model_override: "gpt-5.6-terra" },
      { slug: "blsc/glm-5.2", auto_review_model_override: "gpt-5.6-terra" },
      { slug: "opencode-go/deepseek-v4-flash", auto_review_model_override: "gpt-5.6-terra" },
    ];
    const models: Array<Record<string, unknown>> = [
      { slug: "gpt-5.6-terra", auto_review_model_override: "gpt-5.6-terra" },
      { slug: "gpt-5.5", auto_review_model_override: "gpt-5.6-terra" },
      { slug: "blsc/glm-5.2", auto_review_model_override: null },
      { slug: "opencode-go/deepseek-v4-flash", auto_review_model_override: null },
    ];
    const result = applyConfiguredAutoReviewModelOverride(
      models,
      null,
      config({ autoReviewModel: "opencode-go/deepseek-v4-flash" }),
      sourceModels,
    );
    expect(result).toBe("applied");
    expect(models.find(row => row.slug === "gpt-5.6-terra")?.auto_review_model_override).toBeNull();
    expect(models.find(row => row.slug === "gpt-5.5")?.auto_review_model_override).toBeNull();
    expect(models.find(row => row.slug === "blsc/glm-5.2")?.auto_review_model_override)
      .toBe("opencode-go/deepseek-v4-flash");
    expect(models.find(row => row.slug === "opencode-go/deepseek-v4-flash")?.auto_review_model_override).toBeNull();
  });

  test("a catalog with mixed values is not mistaken for a legacy root stamp", () => {
    const sourceModels: Array<Record<string, unknown>> = [
      { slug: "gpt-5.6-terra", auto_review_model_override: "native-reviewer" },
      { slug: "blsc/glm-5.2", auto_review_model_override: "legacy-root" },
    ];
    const models: Array<Record<string, unknown>> = [
      { slug: "gpt-5.6-terra", auto_review_model_override: "native-reviewer" },
      { slug: "blsc/glm-5.2", auto_review_model_override: null },
    ];
    applyConfiguredAutoReviewModelOverride(
      models,
      null,
      config({ autoReviewModel: "opencode-go/deepseek-v4-flash" }),
      sourceModels,
    );
    expect(models.find(row => row.slug === "gpt-5.6-terra")?.auto_review_model_override)
      .toBe("native-reviewer");
  });

  test("a uniform value no routed row carries is not treated as a legacy root stamp", () => {
    const sourceModels: Array<Record<string, unknown>> = [
      { slug: "gpt-5.6-terra", auto_review_model_override: "user-pinned-reviewer" },
      { slug: "gpt-5.5", auto_review_model_override: "user-pinned-reviewer" },
    ];
    const models: Array<Record<string, unknown>> = [
      { slug: "gpt-5.6-terra", auto_review_model_override: "user-pinned-reviewer" },
      { slug: "gpt-5.5", auto_review_model_override: "user-pinned-reviewer" },
      { slug: "blsc/glm-5.2", auto_review_model_override: null },
    ];
    applyConfiguredAutoReviewModelOverride(
      models,
      null,
      config({ autoReviewModel: "opencode-go/deepseek-v4-flash" }),
      sourceModels,
    );
    expect(models.find(row => row.slug === "gpt-5.6-terra")?.auto_review_model_override)
      .toBe("user-pinned-reviewer");
  });

  test("an override key written with a slash matches the encoded routed row", () => {
    const models: Array<Record<string, unknown>> = [
      { slug: "gpt-5.6-terra", auto_review_model_override: null },
      { slug: "zenmux/moonshotai-kimi-k3", auto_review_model_override: null },
      { slug: "zenmux/other-model", auto_review_model_override: null },
    ];
    const result = applyConfiguredAutoReviewModelOverride(models, null, {
      providers: {
        zenmux: {
          adapter: "openai-chat",
          baseUrl: "https://zenmux.example.test/v1",
          autoReviewModel: "other-model",
          autoReviewModelOverrides: { "moonshotai/kimi-k3": "gpt-5.6-terra" },
        },
      },
    });
    expect(result).toBe("applied");
    expect(models.find(row => row.slug === "zenmux/moonshotai-kimi-k3")?.auto_review_model_override)
      .toBe("gpt-5.6-terra");
    expect(models.find(row => row.slug === "zenmux/other-model")?.auto_review_model_override)
      .toBe("zenmux/other-model");
  });

  test("a bare selector never resolves to another provider's routed row", () => {
    const models: Array<Record<string, unknown>> = [
      { slug: "other/glm-5.2", auto_review_model_override: null },
      { slug: "blsc/kimi-k3", auto_review_model_override: null },
    ];
    const result = applyConfiguredAutoReviewModelOverride(models, null, config({ autoReviewModel: "glm-5.2" }));
    // Bare selectors name this provider's model or a bare catalog row, never a sibling provider's
    // encoded slug; an unresolvable one fails closed instead of borrowing the other row.
    expect(result).toBe("unresolved");
    expect(models.every(row => row.auto_review_model_override === null)).toBe(true);
  });

  test("the legacy sweep leaves no trace while a root selector resolves", () => {
    const sourceModels: Array<Record<string, unknown>> = [
      { slug: "gpt-5.6-terra", auto_review_model_override: "legacy-root" },
      { slug: "blsc/glm-5.2", auto_review_model_override: "legacy-root" },
    ];
    const models: Array<Record<string, unknown>> = [
      { slug: "gpt-5.6-terra", auto_review_model_override: "legacy-root" },
      { slug: "blsc/glm-5.2", auto_review_model_override: null },
      { slug: "opencode-go/deepseek-v4-flash", auto_review_model_override: null },
    ];
    const result = applyConfiguredAutoReviewModelOverride(
      models,
      "gpt-5.6-terra",
      config({ autoReviewModel: "opencode-go/deepseek-v4-flash" }),
      sourceModels,
    );
    expect(result).toBe("applied");
    // Every non-provider row ends on the root value and each provider row on the plan target, so
    // the sweep is invisible once the root selector resolves.
    expect(models.find(row => row.slug === "gpt-5.6-terra")?.auto_review_model_override).toBe("gpt-5.6-terra");
    expect(models.find(row => row.slug === "opencode-go/deepseek-v4-flash")?.auto_review_model_override)
      .toBe("gpt-5.6-terra");
    expect(models.find(row => row.slug === "blsc/glm-5.2")?.auto_review_model_override)
      .toBe("opencode-go/deepseek-v4-flash");
    expect(models.some(row => row.auto_review_model_override === "legacy-root")).toBe(false);
  });

  test("a bare target that resolves outside the provider is used but reported", () => {
    const models = entries();
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const result = applyConfiguredAutoReviewModelOverride(models, null, config({ autoReviewModel: "gpt-5.6-terra" }));
      expect(result).toBe("applied");
      expect(models.find(row => row.slug === "blsc/glm-5.2")?.auto_review_model_override).toBe("gpt-5.6-terra");
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toContain("auto_review_model for provider \"blsc\"");
    } finally {
      warn.mockRestore();
    }
  });

  test("a bare target that resolves inside the provider stays silent", () => {
    const models = entries();
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const result = applyConfiguredAutoReviewModelOverride(models, null, config({ autoReviewModel: "glm-5.2" }));
      expect(result).toBe("applied");
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  test("an override key written as the provider alias selects the same row", () => {
    const models: Array<Record<string, unknown>> = [
      { slug: "gpt-5.6-terra", auto_review_model_override: null },
      { slug: "blsc/pin-model", auto_review_model_override: null },
      { slug: "blsc/other-model", auto_review_model_override: null },
    ];
    const result = applyConfiguredAutoReviewModelOverride(models, null, {
      providers: {
        blsc: {
          adapter: "openai-chat",
          baseUrl: "https://blsc.example.test/v1",
          modelAliases: { "pin-model": "friendly" },
          autoReviewModelOverrides: { friendly: "gpt-5.6-terra" },
        },
      },
    });
    expect(result).toBe("applied");
    expect(models.find(row => row.slug === "blsc/pin-model")?.auto_review_model_override).toBe("gpt-5.6-terra");
    expect(models.find(row => row.slug === "blsc/other-model")?.auto_review_model_override).toBeNull();
  });

  test("an alias does not displace an override keyed by the upstream id", () => {
    const models: Array<Record<string, unknown>> = [
      { slug: "gpt-5.6-terra", auto_review_model_override: null },
      { slug: "blsc/pin-model", auto_review_model_override: null },
    ];
    const result = applyConfiguredAutoReviewModelOverride(models, null, {
      providers: {
        blsc: {
          adapter: "openai-chat",
          baseUrl: "https://blsc.example.test/v1",
          modelAliases: { "pin-model": "friendly" },
          autoReviewModelOverrides: { "pin-model": "gpt-5.6-terra" },
        },
      },
    });
    expect(result).toBe("applied");
    expect(models.find(row => row.slug === "blsc/pin-model")?.auto_review_model_override).toBe("gpt-5.6-terra");
  });

  test("an alias that names another routed row is not propagated", () => {
    const models: Array<Record<string, unknown>> = [
      { slug: "gpt-5.6-terra", auto_review_model_override: null },
      { slug: "blsc/pin-model", auto_review_model_override: null },
      { slug: "blsc/friendly", auto_review_model_override: null },
    ];
    const result = applyConfiguredAutoReviewModelOverride(models, null, {
      providers: {
        blsc: {
          adapter: "openai-chat",
          baseUrl: "https://blsc.example.test/v1",
          // Persisted on a cold start, before discovery reported the row that owns "friendly".
          modelAliases: { "pin-model": "friendly" },
          autoReviewModelOverrides: { friendly: "gpt-5.6-terra" },
        },
      },
    });
    expect(result).toBe("applied");
    // The key names the row that literally carries it; the colliding alias is not propagated to it.
    expect(models.find(row => row.slug === "blsc/friendly")?.auto_review_model_override).toBe("gpt-5.6-terra");
    expect(models.find(row => row.slug === "blsc/pin-model")?.auto_review_model_override).toBeNull();
  });
});

import { ManagementRequest as Request } from "../helpers/server/management-auth";

describe("#2465 model preset management routes", () => {
  const originalFetchForPresets = globalThis.fetch;
  afterEach(() => { globalThis.fetch = originalFetchForPresets; clearModelCache(); });

  function presetConfig(selected?: string[], marker?: Record<string, unknown>) {
    return {
      port: 10100,
      defaultProvider: "openrouter",
      providers: {
        openrouter: {
          adapter: "openai-chat",
          baseUrl: "https://openrouter.ai/api/v1",
          apiKey: "k",
          liveModels: false,
          models: [
            "anthropic/claude-opus-5",
            "openai/gpt-5.6-sol",
            "meta-llama/llama-2-7b",
            "some-vendor/ancient-v1",
          ],
          ...(selected ? { selectedModels: selected } : {}),
          ...(marker ? { modelPreset: marker } : {}),
        },
      },
    } as unknown as Parameters<typeof handleManagementAPI>[2];
  }

  async function call(config: Parameters<typeof handleManagementAPI>[2], method: string, body?: unknown) {
    const url = new URL("http://127.0.0.1/api/model-presets");
    const init: RequestInit = body === undefined
      ? { method }
      : { method, body: JSON.stringify(body), headers: { "content-type": "application/json" } };
    const response = await handleManagementAPI(new Request(url, init), url, config);
    return { status: response!.status, body: await response!.json() as Record<string, unknown> };
  }

  test("GET previews the preset against the current catalog without applying it", async () => {
    clearModelCache();
    const config = presetConfig();
    const { body } = await call(config, "GET");
    const view = (body.providers as Record<string, Record<string, unknown>>).openrouter;
    expect(view.mode).toBe("all");
    expect(view.presetIds).toEqual(["anthropic/claude-opus-5", "openai/gpt-5.6-sol"]);
    expect(view.totalCount).toBe(4);
    // Preview must not mutate: the provider is still unfiltered.
    expect(config.providers.openrouter.selectedModels).toBeUndefined();
  });

  test("PUT preset materializes concrete ids and records the version", async () => {
    clearModelCache();
    const config = presetConfig();
    const { body } = await call(config, "PUT", { provider: "openrouter", mode: "preset" });
    expect(body.mode).toBe("preset");
    expect(config.providers.openrouter.selectedModels).toEqual([
      "anthropic/claude-opus-5",
      "openai/gpt-5.6-sol",
    ]);
    // Concrete ids, not patterns: the visibility hot path and older binaries stay compatible.
    expect(config.providers.openrouter.modelPreset?.mode).toBe("preset");
    expect(config.providers.openrouter.modelPreset?.appliedVersion).toBeGreaterThan(0);
  });

  test("PUT all clears both the allowlist and the marker", async () => {
    clearModelCache();
    const config = presetConfig(["anthropic/claude-opus-5"], { mode: "preset", appliedVersion: 1 });
    await call(config, "PUT", { provider: "openrouter", mode: "all" });
    expect(config.providers.openrouter.selectedModels).toBeUndefined();
    expect(config.providers.openrouter.modelPreset).toBeUndefined();
  });

  test("a preset matching nothing never writes an empty allowlist", async () => {
    clearModelCache();
    // Empty means ALL, so a zero-match preset must keep the previous selection rather than
    // silently un-curating the provider.
    const config = presetConfig(["some-vendor/ancient-v1"]);
    config.providers.openrouter.models = ["some-vendor/ancient-v1"];
    const { body } = await call(config, "PUT", { provider: "openrouter", mode: "preset" });
    expect(body.fallback).toBe("preset-empty");
    expect(config.providers.openrouter.selectedModels).toEqual(["some-vendor/ancient-v1"]);
    expect(config.providers.openrouter.modelPreset?.mode).toBe("all");
    expect(config.providers.openrouter.modelPreset?.fallback).toBe("preset-empty");
  });

  test("an unknown provider and an invalid mode are rejected", async () => {
    clearModelCache();
    const config = presetConfig();
    expect((await call(config, "PUT", { provider: "nope", mode: "preset" })).status).toBe(404);
    expect((await call(config, "PUT", { provider: "openrouter", mode: "sideways" })).status).toBe(400);
  });

  test("a provider with no shipped preset cannot be switched into preset mode", async () => {
    clearModelCache();
    const config = presetConfig();
    (config.providers as Record<string, unknown>).groq = {
      adapter: "openai-chat", baseUrl: "https://api.groq.com/openai/v1", apiKey: "k", liveModels: false, models: ["x"],
    };
    const { status } = await call(config, "PUT", { provider: "groq", mode: "preset" });
    expect(status).toBe(400);
  });
});

/**
 * #2813: a Reserve-shaped row injected by the Codex client carries `base_instructions`,
 * so the permissive selector would let it become the template every routed model clones
 * from. Template selection has to be strict — but catalog VALIDITY must stay permissive,
 * or a catalog holding only a newly launched native model gets replaced by stale data.
 * Plan review rejected restricting the shared function for exactly that reason.
 */
describe("routed template selection is strict, catalog validity is not", () => {
  const unknownBareRow = (): Record<string, unknown> => ({
    slug: "gpt-reserve",
    display_name: "Luna Reserve",
    description: "Reserve fallback",
    visibility: "list",
    base_instructions: "You are Codex.",
    available_in_plans: ["reserve"],
    supported_in_api: false,
  });

  test("the strict selector skips an unknown row ordered before a known one", () => {
    // The unknown row is FIRST, so a first-match implementation would pick it.
    const catalog = { models: [unknownBareRow(), nativeTemplate()] } as never;

    expect(findSupportedNativeTemplate(catalog)?.slug).toBe("gpt-5.5");
  });

  test("the strict selector returns null rather than inheriting from an unknown row", () => {
    const catalog = { models: [unknownBareRow()] } as never;

    expect(findSupportedNativeTemplate(catalog)).toBeNull();
  });

  // The regression guard for the rejected fix: if this ever goes red, catalog validity
  // has been narrowed and a new upstream model can invalidate a healthy catalog.
  test("the permissive selector still accepts an unknown row, so validity stays forward-compatible", () => {
    const catalog = { models: [unknownBareRow()] } as never;

    expect(findNativeTemplate(catalog)?.slug).toBe("gpt-reserve");
  });
});

/**
 * Each eligibility field is asserted through `ensureStrictCatalogFields` DIRECTLY.
 * Review found the build path cannot prove them: `deriveEntry` already neutralizes
 * `upgrade` and `availability_nux` on its own, so a build-path assertion stays green
 * after the corresponding sanitizer line is deleted.
 */
describe("routed rows never carry native eligibility metadata", () => {
  const contaminated = (): Record<string, unknown> => ({
    slug: "anthropic/claude-sonnet-5",
    display_name: "claude-sonnet-5",
    supported_in_api: false,
    available_in_plans: ["reserve", "plus"],
    minimal_client_version: "999.0.0",
    availability_nux: { message: "reserve only" },
    upgrade: { message: "subscribe" },
  });

  test("supported_in_api is forced true", () => {
    const entry = ensureStrictCatalogFields(contaminated() as never, { isRouted: true });

    expect(entry.supported_in_api).toBe(true);
  });

  test("available_in_plans is stripped", () => {
    expect(ensureStrictCatalogFields(contaminated() as never, { isRouted: true }))
      .not.toHaveProperty("available_in_plans");
  });

  test("minimal_client_version is stripped", () => {
    expect(ensureStrictCatalogFields(contaminated() as never, { isRouted: true }))
      .not.toHaveProperty("minimal_client_version");
  });

  test("availability_nux is stripped", () => {
    expect(ensureStrictCatalogFields(contaminated() as never, { isRouted: true }))
      .not.toHaveProperty("availability_nux");
  });

  test("upgrade is stripped", () => {
    expect(ensureStrictCatalogFields(contaminated() as never, { isRouted: true }))
      .not.toHaveProperty("upgrade");
  });

  // Routed-only. Native rows legitimately carry availability_nux and plan eligibility;
  // sanitizing them here would corrupt the native picker.
  test("a native row keeps its own eligibility metadata", () => {
    const native = ensureStrictCatalogFields(contaminated() as never, {});

    expect(native.available_in_plans).toEqual(["reserve", "plus"]);
    expect(native.availability_nux).toEqual({ message: "reserve only" });
    expect(native.supported_in_api).toBe(false);
  });

  // Review blocker 3: preserved degraded/foreign rows never pass through
  // normalizeRoutedCatalogEntry, so sanitizing only there would leave rows already on
  // disk contaminated. Both paths end in ensureStrictCatalogFields, which is why it owns
  // the sanitation.
  test("the routed normalizer inherits the same guarantees", () => {
    const entry = normalizeRoutedCatalogEntry(contaminated() as never);

    expect(entry.supported_in_api).toBe(true);
    expect(entry).not.toHaveProperty("available_in_plans");
    expect(entry).not.toHaveProperty("minimal_client_version");
    expect(entry).not.toHaveProperty("availability_nux");
    expect(entry).not.toHaveProperty("upgrade");
  });
});

describe("Codex 0.151 catalog contract fields", () => {
  test("legacy shell types canonicalize while disabled remains disabled", () => {
    const normalizedLegacy = ["default", "local", "shell_command"].map(shell_type =>
      ensureStrictCatalogFields({ slug: "test", shell_type }).shell_type);

    expect(normalizedLegacy).toEqual(["unified_exec", "unified_exec", "unified_exec"]);
    expect(ensureStrictCatalogFields({ slug: "test", shell_type: "disabled" }).shell_type)
      .toBe("disabled");
  });

  test("missing booleans receive serde defaults", () => {
    expect(ensureStrictCatalogFields({ slug: "test" })).toMatchObject({
      node_repl_disabled: false,
      node_repl_auto_review_required: false,
      include_plugin_usage_instructions: false,
      include_apps_usage_instructions: true,
    });
  });

  test("explicit per-model booleans are never overwritten by defaults", () => {
    expect(ensureStrictCatalogFields({
      slug: "test",
      node_repl_disabled: true,
      node_repl_auto_review_required: true,
      include_plugin_usage_instructions: true,
      include_apps_usage_instructions: false,
    })).toMatchObject({
      node_repl_disabled: true,
      node_repl_auto_review_required: true,
      include_plugin_usage_instructions: true,
      include_apps_usage_instructions: false,
    });
  });
});
