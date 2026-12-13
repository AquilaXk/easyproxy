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


describe("Codex catalog routed normalization (reasoning and context)", () => {
  test("built-in DeepSeek and GLM effort models opt into Codex reasoning propagation (#1100)", async () => {
    const expected = [
      { slug: "deepseek/deepseek-v4-flash", efforts: ["low", "high", "max", "ultra"] },
      { slug: "deepseek/deepseek-flash", efforts: ["low", "high", "max", "ultra"] },
      { slug: "opencode-go/deepseek-v4-flash", efforts: ["low", "high", "max"] },
      { slug: "opencode-go/deepseek-v4.1-flash", efforts: ["low", "high", "max"] },
      { slug: "opencode-go/glm-5.2", efforts: ["low", "medium", "high", "xhigh", "max"] },
      { slug: "opencode-go/glm-5.1", efforts: ["low", "medium", "high", "xhigh", "max"] },
      { slug: "opencode-go/glm-5", efforts: ["low", "medium", "high", "xhigh", "max"] },
      { slug: "zai/glm-5.2", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"] },
      { slug: "zai/glm-5.2[1m]", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"] },
      { slug: "zhipu-bigmodel/glm-4.6", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"] },
      { slug: "zhipu-bigmodel/glm-4.7", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"] },
      { slug: "zhipu-bigmodel/glm-5", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"] },
      { slug: "zhipu-bigmodel/glm-5.1", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"] },
    ];
    const models = await gatherRoutedModels({
      providers: {
        deepseek: {
          adapter: "openai-chat",
          baseUrl: "https://api.deepseek.com",
          authMode: "key",
          apiKey: "sk-test",
          liveModels: false,
          models: ["deepseek-v4-flash", "deepseek-flash"],
        },
        "opencode-go": {
          adapter: "openai-chat",
          baseUrl: "https://opencode.ai/zen/go/v1",
          authMode: "key",
          apiKey: "sk-test",
          liveModels: false,
          models: ["deepseek-v4-flash", "deepseek-v4.1-flash", "glm-5.2", "glm-5.1", "glm-5"],
        },
        zai: {
          adapter: "openai-chat",
          baseUrl: "https://api.z.ai/api/coding/paas/v4",
          authMode: "key",
          apiKey: "sk-test",
          liveModels: false,
          models: ["glm-5.2", "glm-5.2[1m]"],
        },
        "zhipu-bigmodel": {
          adapter: "openai-chat",
          baseUrl: "https://open.bigmodel.cn/api/paas/v4",
          authMode: "key",
          apiKey: "sk-test",
          liveModels: false,
          models: ["glm-4.6", "glm-4.7", "glm-5", "glm-5.1"],
        },
      },
    });
    const entries = buildCatalogEntries(nativeTemplate(), [], models);

    for (const item of expected) {
      const routed = entries.find(entry => entry.slug === item.slug);
      expect(
        (routed?.supported_reasoning_levels as Array<{ effort: string }> | undefined)?.map(level => level.effort),
      ).toEqual(item.efforts);
      expect(routed?.supports_reasoning_summaries).toBe(true);
    }
  });

  test("a custom-named provider on a known vendor endpoint still gets the opt-in (#1100)", () => {
    // The reporter's ACTUAL configuration, verbatim from #1100: a hand-added provider literally
    // named "GLM", model glm-5.2, on BigModel's Coding Plan endpoint. Routing worked, so the row
    // looked healthy, but no registry id is called "GLM" and every piece of registry metadata was
    // skipped — the ladder was advertised with summaries left false, which is the exact
    // inconsistency that makes Codex drop the inbound reasoning object.
    //
    // This case used to substitute Z.AI's coding endpoint while claiming to be the reporter's
    // shape. That passed while the reported configuration stayed broken: `/api/coding/paas/v4`
    // on open.bigmodel.cn had no registry row at all, so the destination lookup found nothing.
    const reported: EpxConfig["providers"][string] = {
      adapter: "openai-chat",
      baseUrl: "https://open.bigmodel.cn/api/coding/paas/v4",
      authMode: "key",
    };
    enrichProviderFromRegistry("GLM", reported);
    expect(reported.modelSupportsReasoningSummaries?.["glm-5.2"]).toBe(true);

    // Z.AI's own Coding Plan endpoint is a different vendor route and keeps working.
    const custom: EpxConfig["providers"][string] = {
      adapter: "openai-chat",
      baseUrl: "https://api.z.ai/api/coding/paas/v4",
      authMode: "key",
    };
    enrichProviderFromRegistry("GLM", custom);
    expect(custom.modelSupportsReasoningSummaries?.["glm-5.2"]).toBe(true);

    // Same for a renamed row pointing at the BigModel pay-as-you-go endpoint.
    const renamed: EpxConfig["providers"][string] = {
      adapter: "openai-chat",
      baseUrl: "https://open.bigmodel.cn/api/paas/v4",
      authMode: "key",
    };
    enrichProviderFromRegistry("my-glm", renamed);
    expect(renamed.modelSupportsReasoningSummaries?.["glm-4.6"]).toBe(true);
  });

  test("the destination fallback never claims an unrelated custom endpoint (#1100)", () => {
    // The fallback matches by vendor endpoint. A provider pointing somewhere we do not
    // recognize must stay untouched — silently opting a random backend into summary delivery
    // would produce upstream 400s the user never asked for.
    const unknown: EpxConfig["providers"][string] = {
      adapter: "openai-chat",
      baseUrl: "https://api.example.invalid/v1",
      authMode: "key",
    };
    enrichProviderFromRegistry("GLM", unknown);
    expect(unknown.modelSupportsReasoningSummaries).toBeUndefined();

    // An explicit user value wins PER KEY — it does not suppress the other registry defaults.
    // An earlier revision of this fallback bailed whenever any user map existed, which
    // recreated the whole-record bug the per-key merge was written to avoid: setting one
    // model's flag would silently disable the opt-in for every sibling model.
    const opinionated: EpxConfig["providers"][string] = {
      adapter: "openai-chat",
      baseUrl: "https://api.z.ai/api/coding/paas/v4",
      authMode: "key",
      modelSupportsReasoningSummaries: { "glm-5.2": false },
    };
    enrichProviderFromRegistry("GLM", opinionated);
    expect(opinionated.modelSupportsReasoningSummaries).toEqual({
      "glm-5.2": false,
      "glm-5.2[1m]": true,
      "glm-5.3": true,
      "glm-5.3[1m]": true,
      // glm-5.3-flash joined ZAI_GLM_53_MODELS, which is what modelSupportsReasoningSummaries
      // is derived from. It belongs in the family for reasoning metadata even though it is
      // excluded from the vision-sidecar list - the two answer different questions.
      "glm-5.3-flash": true,
    });
  });

  test("registry summary defaults are never persisted into saved config (#1100)", () => {
    // enrichProviderFromCatalog feeds a config that is about to be written to disk. Persisting
    // today's registry defaults would freeze them as the user's own overrides, so a later
    // registry correction — e.g. learning a model's backend rejects summary delivery — would
    // never reach anyone who created their provider first.
    const created: EpxConfig["providers"][string] = {
      adapter: "openai-chat",
      baseUrl: "https://api.deepseek.com",
      authMode: "key",
    };
    enrichProviderFromCatalog("deepseek", created);
    expect(created.modelSupportsReasoningSummaries).toBeUndefined();
    // Other registry seeding still reaches the saved config.
    expect(created.models?.length).toBeGreaterThan(0);

    // A value the user actually submitted is preserved verbatim.
    const submitted: EpxConfig["providers"][string] = {
      adapter: "openai-chat",
      baseUrl: "https://api.deepseek.com",
      authMode: "key",
      modelSupportsReasoningSummaries: { "deepseek-v4-flash": false },
    };
    enrichProviderFromCatalog("deepseek", submitted);
    expect(submitted.modelSupportsReasoningSummaries).toEqual({ "deepseek-v4-flash": false });

    const xai: EpxConfig["providers"][string] = {
      adapter: "openai-chat",
      baseUrl: "https://api.x.ai/v1",
      authMode: "key",
    };
    enrichProviderFromCatalog("xai", xai);
    expect(xai.modelSupportsVerbosity).toBeUndefined();

    const submittedVerbosity: EpxConfig["providers"][string] = {
      adapter: "openai-chat",
      baseUrl: "https://api.x.ai/v1",
      authMode: "key",
      modelSupportsVerbosity: { "grok-4.6": true },
    };
    enrichProviderFromCatalog("xai", submittedVerbosity);
    expect(submittedVerbosity.modelSupportsVerbosity).toEqual({ "grok-4.6": true });
  });

  test("explicit per-model overrides survive registry backfill", () => {
    const provider: EpxConfig["providers"][string] = {
      adapter: "openai-chat",
      baseUrl: "https://api.deepseek.com",
      authMode: "key",
      modelSupportsReasoningSummaries: { "deepseek-v4-flash": false },
    };

    enrichProviderFromRegistry("deepseek", provider);

    expect(provider.modelSupportsReasoningSummaries).toEqual({
      "deepseek-v4-flash": false,
      "deepseek-flash": true, "deepseek-v4-pro": true,
    });
  });

  test("routed effort ladders without an opt-in stay conservative about summaries (#1100)", async () => {
    const models = await gatherRoutedModels({
      providers: {
        plain: {
          adapter: "openai-chat",
          baseUrl: "https://plain.example.test/v1",
          authMode: "key",
          liveModels: false,
          models: ["effort-model"],
          modelReasoningEfforts: { "effort-model": ["low", "high"] },
        },
      },
    });
    const routed = buildCatalogEntries(nativeTemplate(), [], models)
      .find(entry => entry.slug === "plain/effort-model");

    expect(
      (routed?.supported_reasoning_levels as Array<{ effort: string }> | undefined)?.map(level => level.effort),
    ).toEqual(["low", "high", "max", "ultra"]);
    expect(routed?.supports_reasoning_summaries).toBe(false);
  });

  test("generated jawcode snapshot is restricted to mapped providers", () => {
    expect(resolveMetadataProvider("kimi")).toBe("moonshot");
    expect(resolveMetadataProvider("nanogpt")).toBeUndefined();
    expect(getModelMetadata("moonshot", "kimi-k2.5")?.contextWindow).toBe(262_144);
    expect(getModelMetadata("nanogpt", "some-model")).toBeUndefined();
  });

  test("provider config model metadata reaches Codex catalog for static models", async () => {
    globalThis.fetch = (async () => new Response("{}", { status: 503 })) as typeof fetch;

    const models = await gatherRoutedModels({
      port: 10100,
      defaultProvider: "meta-static",
      providers: {
        "meta-static": {
          adapter: "openai-chat",
          baseUrl: "https://meta-static.test/v1",
          apiKey: "sk-test",
          models: ["static-model"],
          modelContextWindows: { "static-model": 321_000 },
          modelAutoCompactTokenLimits: { "static-model": 80_000 },
          modelInputModalities: { "static-model": ["text", "image"] },
        },
      },
    });
    const entries = buildCatalogEntries(nativeTemplate(), [], models);
    const routed = entries.find(e => e.slug === "meta-static/static-model");

    expect(routed?.context_window).toBe(321_000);
    expect(routed?.max_context_window).toBe(321_000);
    expect(routed?.auto_compact_token_limit).toBe(80_000);
    expect(routed?.input_modalities).toEqual(["text", "image"]);
  });

  test("an unknown window ignores the configured soft budget instead of treating 128k as policy evidence", async () => {
    globalThis.fetch = (async () => new Response("{}", { status: 503 })) as typeof fetch;
    const models = await gatherRoutedModels({
      port: 10100,
      defaultProvider: "unknown-soft",
      providers: {
        "unknown-soft": {
          adapter: "openai-chat",
          baseUrl: "https://unknown-soft.test/v1",
          liveModels: false,
          models: ["model"],
          modelAutoCompactTokenLimits: { model: 10_000 },
        },
      },
    });
    const model = models.find(row => row.provider === "unknown-soft" && row.id === "model");
    expect(model).not.toHaveProperty("autoCompactTokenLimit");

    const emitted = buildCatalogEntries(nativeTemplate(), [], models)
      .find(entry => entry.slug === "unknown-soft/model");
    expect(emitted).toMatchObject({
      context_window: 128_000,
      max_context_window: 128_000,
      auto_compact_token_limit: 115_200,
    });
  });

  test("a max-input-only Combo member ignores the configured soft budget", async () => {
    const models = await gatherRoutedModels({
      port: 10100,
      defaultProvider: "max-only",
      providers: {
        "max-only": {
          adapter: "openai-chat",
          baseUrl: "https://max-only.test/v1",
          liveModels: false,
          models: [],
          modelMaxInputTokens: { model: 80_000 },
          modelAutoCompactTokenLimits: { model: 10_000 },
        },
      },
      combos: {
        "max-only-combo": {
          strategy: "failover",
          targets: [{ provider: "max-only", model: "model", weight: 1 }],
        },
      },
    });

    expect(models.find(row => row.provider === "max-only" && row.id === "model")).toBeUndefined();
    expect(models.find(row => row.provider === "combo" && row.id === "max-only-combo"))
      .toMatchObject({
        contextWindow: 80_000,
        maxInputTokens: 80_000,
        autoCompactTokenLimit: 72_000,
      });
  });

  // #1073's exact reproduction: a provider whose /models returns nothing but ids. Two cases,
  // deliberately not one — a single test that sets `modelContextWindows` would keep passing
  // with the provider-wide `?? prov.contextWindow` fallback deleted, because the per-model
  // value is chosen first. Each ablation needs its own oracle.
  //
  // No `modelMaxInputTokens` in either fixture: auto_compact_token_limit is
  // min(floor(contextWindow * 0.9), maxInputTokens), so setting one would move the expectation.
  test("an id-only /models honors the provider-wide contextWindow fallback (#1073)", async () => {
    globalThis.fetch = (async () => new Response(
      JSON.stringify({ data: [{ id: "gpt-5.6-luna" }] }),
      { status: 200, headers: { "content-type": "application/json" } },
    )) as typeof fetch;

    const models = await gatherRoutedModels({
      port: 10100,
      defaultProvider: "sub2api",
      providers: {
        sub2api: {
          adapter: "openai-chat",
          baseUrl: "https://sub2api.test/v1",
          apiKey: "sk-test",
          contextWindow: 350_000,
        },
      },
    });
    const routed = buildCatalogEntries(nativeTemplate(), [], models)
      .find(e => e.slug === "sub2api/gpt-5.6-luna");

    expect(routed?.context_window).toBe(350_000);
    expect(routed?.max_context_window).toBe(350_000);
    expect(routed?.auto_compact_token_limit).toBe(315_000);
  });

  test("a per-model contextWindow outranks the provider-wide one (#1073)", async () => {
    globalThis.fetch = (async () => new Response(
      JSON.stringify({ data: [{ id: "gpt-5.6-luna" }, { id: "other-model" }] }),
      { status: 200, headers: { "content-type": "application/json" } },
    )) as typeof fetch;

    const models = await gatherRoutedModels({
      port: 10100,
      defaultProvider: "sub2api",
      providers: {
        sub2api: {
          adapter: "openai-chat",
          baseUrl: "https://sub2api.test/v1",
          apiKey: "sk-test",
          contextWindow: 256_000,
          modelContextWindows: { "gpt-5.6-luna": 350_000 },
        },
      },
    });
    const entries = buildCatalogEntries(nativeTemplate(), [], models);

    expect(entries.find(e => e.slug === "sub2api/gpt-5.6-luna")?.context_window).toBe(350_000);
    // The model without an override still gets the provider default, which is what makes this
    // a comparison rather than a restatement of the previous test.
    expect(entries.find(e => e.slug === "sub2api/other-model")?.context_window).toBe(256_000);
  });

  test("an id-only model with no configured window keeps the conservative fallback (#1073)", async () => {
    globalThis.fetch = (async () => new Response(
      JSON.stringify({ data: [{ id: "gpt-5.6-luna" }] }),
      { status: 200, headers: { "content-type": "application/json" } },
    )) as typeof fetch;

    const models = await gatherRoutedModels({
      port: 10100,
      defaultProvider: "sub2api",
      providers: {
        sub2api: {
          adapter: "openai-chat",
          baseUrl: "https://sub2api.test/v1",
          apiKey: "sk-test",
        },
      },
    });
    const routed = buildCatalogEntries(nativeTemplate(), [], models)
      .find(e => e.slug === "sub2api/gpt-5.6-luna");

    expect(routed?.context_window).toBe(128_000);
    expect(routed?.max_context_window).toBe(128_000);
    expect(routed?.auto_compact_token_limit).toBe(115_200);
  });

  test("an id-only model with an enabled context cap uses that cap as the window", async () => {
    globalThis.fetch = (async () => new Response(
      JSON.stringify({ data: [{ id: "gpt-5.6-terra" }] }),
      { status: 200, headers: { "content-type": "application/json" } },
    )) as typeof fetch;

    const models = await gatherRoutedModels({
      port: 10100,
      defaultProvider: "sub2api",
      providerContextCaps: { sub2api: 350_000 },
      providers: {
        sub2api: {
          adapter: "openai-chat",
          baseUrl: "https://sub2api.test/v1",
          apiKey: "sk-test",
        },
      },
    });
    const routed = buildCatalogEntries(nativeTemplate(), [], models)
      .find(e => e.slug === "sub2api/gpt-5.6-terra");

    expect(models.find(m => m.id === "gpt-5.6-terra")).toMatchObject({
      contextWindow: 350_000,
      contextCap: 350_000,
      contextCapped: false,
    });
    expect(routed?.context_window).toBe(350_000);
    expect(routed?.max_context_window).toBe(350_000);
    expect(routed?.auto_compact_token_limit).toBe(315_000);
  });

  test("upstream metadata smaller than the configured window wins (#1073)", async () => {
    globalThis.fetch = (async () => new Response(
      JSON.stringify({ data: [{ id: "gpt-5.6-luna", context_length: 64_000 }] }),
      { status: 200, headers: { "content-type": "application/json" } },
    )) as typeof fetch;

    const models = await gatherRoutedModels({
      port: 10100,
      defaultProvider: "sub2api",
      providers: {
        sub2api: {
          adapter: "openai-chat",
          baseUrl: "https://sub2api.test/v1",
          apiKey: "sk-test",
          contextWindow: 350_000,
        },
      },
    });
    const routed = buildCatalogEntries(nativeTemplate(), [], models)
      .find(e => e.slug === "sub2api/gpt-5.6-luna");

    // The configured value supplies capacity when upstream has none; it never inflates a
    // capacity upstream actually reported.
    expect(routed?.context_window).toBe(64_000);
  });

  test("GitHub Copilot capabilities preserve the live context window (#3156)", async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({
      data: [{
        id: "copilot-wide-model",
        capabilities: {
          limits: { max_context_window_tokens: 1_000_000 },
        },
      }, {
        id: "copilot-existing-metadata",
        metadata: { limits: { max_context_length: 256_000 } },
        capabilities: {
          limits: { max_context_window_tokens: 1_000_000 },
        },
      }, {
        id: "copilot-invalid-window",
        capabilities: {
          limits: { max_context_window_tokens: -1 },
        },
      }],
    }))) as typeof fetch;

    const models = await gatherRoutedModels({
      port: 10100,
      defaultProvider: "github-copilot",
      providers: {
        "github-copilot": {
          adapter: "openai-chat",
          baseUrl: "https://api.githubcopilot.com",
          apiKey: "sk-test",
        },
      },
    });
    const routed = buildCatalogEntries(nativeTemplate(), [], models)
      .find(entry => entry.slug === "github-copilot/copilot-wide-model");

    expect(models.find(model => model.id === "copilot-wide-model")?.contextWindow).toBe(1_000_000);
    expect(routed?.context_window).toBe(1_000_000);
    expect(routed?.max_context_window).toBe(1_000_000);
    expect(routed?.auto_compact_token_limit).toBe(900_000);
    expect(models.find(model => model.id === "copilot-existing-metadata")?.contextWindow).toBe(256_000);
    expect(models.find(model => model.id === "copilot-invalid-window")?.contextWindow).toBeUndefined();
  });

  test("liveModels false preserves configured catalog metadata without live fetch", async () => {
    let fetchCalls = 0;
    globalThis.fetch = (() => {
      fetchCalls += 1;
      throw new Error("fetch should not be called");
    }) as typeof fetch;

    const models = await gatherRoutedModels({
      port: 10100,
      defaultProvider: "meta-static-allowlist",
      providers: {
        "meta-static-allowlist": {
          adapter: "openai-chat",
          baseUrl: "https://meta-static.test/v1",
          apiKey: "sk-test",
          liveModels: false,
          models: ["static-model"],
          modelContextWindows: { "static-model": 321_000 },
          modelInputModalities: { "static-model": ["text", "image"] },
        },
      },
    });
    const entries = buildCatalogEntries(nativeTemplate(), [], models);
    const routed = entries.find(e => e.slug === "meta-static-allowlist/static-model");

    expect(fetchCalls).toBe(0);
    expect(routed?.context_window).toBe(321_000);
    expect(routed?.max_context_window).toBe(321_000);
    expect(routed?.auto_compact_token_limit).toBe(288_900);
    expect(routed?.input_modalities).toEqual(["text", "image"]);
  });

  test("provider context-window caps lower live metadata without raising smaller live windows", async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({
      data: [
        {
          id: "wide-model",
          owned_by: "meta-live",
          metadata: {
            limits: { max_context_length: 500_000 },
            capabilities: { vision: true, reasoning_effort: true },
          },
        },
        {
          id: "small-model",
          owned_by: "meta-live",
          metadata: {
            limits: { max_context_length: 64_000 },
            capabilities: { vision: true },
          },
        },
      ],
    }))) as typeof fetch;

    const models = await gatherRoutedModels({
      port: 10100,
      defaultProvider: "meta-live",
      providers: {
        "meta-live": {
          adapter: "openai-chat",
          baseUrl: "https://meta-live.test/v1",
          apiKey: "sk-test",
          contextWindow: 128_000,
          modelContextWindows: { "wide-model": 100_000 },
          modelMaxInputTokens: { "wide-model": 200_000 },
          modelInputModalities: { "wide-model": ["text"] },
        },
      },
    });

    expect(models.find(m => m.id === "wide-model")).toMatchObject({
      contextWindow: 100_000,
      maxInputTokens: 100_000,
      // Declared text-only modalities are sidecar-covered at runtime (isModelTextOnly),
      // so the catalog advertises image on top of the configured base.
      inputModalities: ["text", "image"],
    });
    expect(models.find(m => m.id === "small-model")?.contextWindow).toBe(64_000);
  });

  test("OpenRouter-style context_length live metadata is preserved", async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({
      data: [
        { id: "anthropic/claude-sonnet-5", owned_by: "openrouter", context_length: 1_000_000 },
      ],
    }))) as typeof fetch;

    const models = await gatherRoutedModels({
      port: 10100,
      defaultProvider: "openrouter",
      providers: {
        openrouter: {
          adapter: "openai-chat",
          baseUrl: "https://openrouter.ai/api/v1",
          apiKey: "sk-test",
          models: ["anthropic/claude-sonnet-5"],
          modelContextWindows: { "anthropic/claude-sonnet-5": 1_000_000 },
        },
      },
    });

    expect(models.find(m => m.id === "anthropic/claude-sonnet-5")).toMatchObject({
      contextWindow: 1_000_000,
    });
  });

  test("provider context-cap toggle lowers known windows above 350k and fills unknown ones", async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({
      data: [
        { id: "wide-model", metadata: { limits: { max_context_length: 500_000 } } },
        { id: "small-model", metadata: { limits: { max_context_length: 64_000 } } },
        { id: "unknown-model", metadata: { capabilities: { vision: true } } },
      ],
    }))) as typeof fetch;

    const models = await gatherRoutedModels({
      port: 10100,
      defaultProvider: "meta-cap",
      providerContextCaps: { "meta-cap": 350_000 },
      providers: {
        "meta-cap": {
          adapter: "openai-chat",
          baseUrl: "https://meta-cap.test/v1",
          apiKey: "sk-test",
        },
      },
    });

    expect(models.find(m => m.id === "wide-model")).toMatchObject({
      contextWindow: 350_000,
      contextCap: 350_000,
      contextCapped: true,
    });
    expect(models.find(m => m.id === "small-model")).toMatchObject({
      contextWindow: 64_000,
      contextCap: 350_000,
      contextCapped: false,
    });
    expect(models.find(m => m.id === "unknown-model")).toMatchObject({
      contextWindow: 350_000,
      contextCap: 350_000,
      contextCapped: false,
    });
  });

  test("provider context-cap toggle fills static no-metadata models", async () => {
    let fetchCalls = 0;
    globalThis.fetch = (() => {
      fetchCalls += 1;
      throw new Error("fetch should not be called");
    }) as typeof fetch;

    const models = await gatherRoutedModels({
      port: 10100,
      defaultProvider: "meta-static-cap",
      providerContextCaps: { "meta-static-cap": 350_000 },
      providers: {
        "meta-static-cap": {
          adapter: "openai-chat",
          baseUrl: "https://meta-static-cap.test/v1",
          apiKey: "sk-test",
          liveModels: false,
          models: ["static-no-context"],
        },
      },
    });

    expect(fetchCalls).toBe(0);
    expect(models.find(m => m.id === "static-no-context")).toMatchObject({
      contextWindow: 350_000,
      contextCap: 350_000,
      contextCapped: false,
    });
  });

  test("provider context-window caps apply to stale cached metadata", async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({
      data: [{
        id: "cached-model",
        metadata: {
          limits: { max_context_length: 500_000 },
          capabilities: { vision: true },
        },
      }],
    }))) as typeof fetch;

    await gatherRoutedModels({
      port: 10100,
      defaultProvider: "meta-cache",
      providers: {
        "meta-cache": {
          adapter: "openai-chat",
          baseUrl: "https://meta-cache.test/v1",
          apiKey: "sk-test",
          modelContextWindows: { "cached-model": 120_000 },
        },
      },
    });

    globalThis.fetch = (async () => new Response("{}", { status: 503 })) as typeof fetch;

    const models = await gatherRoutedModels({
      port: 10100,
      defaultProvider: "meta-cache",
      modelCacheTtlMs: 0,
      providers: {
        "meta-cache": {
          adapter: "openai-chat",
          baseUrl: "https://meta-cache.test/v1",
          apiKey: "sk-test",
          modelContextWindows: { "cached-model": 80_000 },
        },
      },
    });

    expect(models.find(m => m.id === "cached-model")?.contextWindow).toBe(80_000);
  });

  test("provider context-cap toggle applies to stale cached metadata", async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({
      data: [{
        id: "cached-wide-model",
        metadata: {
          limits: { max_context_length: 500_000 },
          capabilities: { vision: true },
        },
      }],
    }))) as typeof fetch;

    await gatherRoutedModels({
      port: 10100,
      defaultProvider: "meta-cache-cap",
      providers: {
        "meta-cache-cap": {
          adapter: "openai-chat",
          baseUrl: "https://meta-cache-cap.test/v1",
          apiKey: "sk-test",
        },
      },
    });

    globalThis.fetch = (async () => new Response("{}", { status: 503 })) as typeof fetch;

    const models = await gatherRoutedModels({
      port: 10100,
      defaultProvider: "meta-cache-cap",
      modelCacheTtlMs: 0,
      providerContextCaps: { "meta-cache-cap": 350_000 },
      providers: {
        "meta-cache-cap": {
          adapter: "openai-chat",
          baseUrl: "https://meta-cache-cap.test/v1",
          apiKey: "sk-test",
        },
      },
    });

    expect(models.find(m => m.id === "cached-wide-model")).toMatchObject({
      contextWindow: 350_000,
      contextCap: 350_000,
      contextCapped: true,
    });
  });
});
