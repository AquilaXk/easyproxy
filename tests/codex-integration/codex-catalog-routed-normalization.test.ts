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


describe("Codex catalog routed normalization", () => {
  test("reapplies native display names after repeated catalog merges without changing model metadata", () => {
    const input = {
      catalogModels: [{ ...nativeTemplate(), slug: "gpt-5.6-sol" }],
      routedEntries: [],
    };
    const original = mergeObservedForTest(input);
    const labels = { "gpt-5.6-sol": "GPT 5.6 Sol" };
    const renamed = mergeObservedForTest({ ...input, nativeDisplayNames: labels });
    const row = renamed.find(entry => entry.slug === "gpt-5.6-sol")!;
    expect(row.display_name).toBe("GPT 5.6 Sol");
    expect({ ...row, display_name: undefined, easyproxy_native_display_name: undefined }).toEqual({
      ...original.find(entry => entry.slug === "gpt-5.6-sol"), display_name: undefined,
    });
    const regenerated = mergeObservedForTest({
      ...input, catalogModels: renamed, nativeDisplayNames: labels,
    });
    expect(regenerated.find(entry => entry.slug === "gpt-5.6-sol")?.display_name).toBe("GPT 5.6 Sol");
    const changed = mergeObservedForTest({
      ...input, catalogModels: regenerated,
      nativeDisplayNames: { "gpt-5.6-sol": "  Sol 5.6  " },
    });
    expect(changed.find(entry => entry.slug === "gpt-5.6-sol")?.display_name).toBe("Sol 5.6");
    expect(JSON.stringify(regenerated)).toBe(JSON.stringify(renamed));
    for (const nativeDisplayNames of [undefined, {}, { "gpt-5.6-sol": "   " }]) {
      const restored = mergeObservedForTest({ ...input, catalogModels: changed, nativeDisplayNames });
      expect(restored).toEqual(original);
    }
  });

  test("native display names preserve external label changes when clearing the overlay", () => {
    const renamed = mergeObservedForTest({
      catalogModels: [{ ...nativeTemplate(), slug: "gpt-5.6-sol" }], routedEntries: [],
      nativeDisplayNames: { "gpt-5.6-sol": "Custom Sol" },
    });
    renamed.find(entry => entry.slug === "gpt-5.6-sol")!.display_name = "Updated upstream Sol";
    const restored = mergeObservedForTest({ catalogModels: renamed, routedEntries: [] });
    const row = restored.find(entry => entry.slug === "gpt-5.6-sol")!;
    expect(row.display_name).toBe("Updated upstream Sol");
    expect(row.easyproxy_native_display_name).toBeUndefined();
  });

  test("native display names preserve pinned metadata upgrades and restore pinned names", () => {
    for (const slug of ["gpt-5.6-sol", "gpt-6-astra"]) {
      const input = { catalogModels: [{ ...nativeTemplate(), slug, display_name: slug }], routedEntries: [] };
      const original = mergeObservedForTest(input);
      const renamed = mergeObservedForTest({ ...input, nativeDisplayNames: { [slug]: "Custom name" } });
      expect(renamed.find(entry => entry.slug === slug)?.display_name).toBe("Custom name");
      expect(mergeObservedForTest({ catalogModels: renamed, routedEntries: [] })).toEqual(original);
    }
  });

  test("clearing a native label keeps Astra external edits subject to pinned metadata normalization", () => {
    const original = mergeObservedForTest({
      catalogModels: [{ ...nativeTemplate(), slug: "gpt-6-astra", display_name: "gpt-6-astra" }],
      routedEntries: [],
    });
    const renamed = mergeObservedForTest({
      catalogModels: original, routedEntries: [],
      nativeDisplayNames: { "gpt-6-astra": "Custom Astra" },
    });
    const external = JSON.parse(JSON.stringify(renamed)) as Record<string, unknown>[];
    const astra = external.find(entry => entry.slug === "gpt-6-astra")!;
    astra.display_name = "External Astra name";
    astra.context_window = 123;
    const restored = mergeObservedForTest({ catalogModels: external, routedEntries: [] });
    const row = restored.find(entry => entry.slug === "gpt-6-astra")!;
    expect(row).toEqual(original.find(entry => entry.slug === "gpt-6-astra")!);
    expect(row.display_name).not.toBe("External Astra name");
    expect(row.context_window).toBe(272_000);
    expect(row.easyproxy_native_display_name).toBeUndefined();
    expect(astra.display_name).toBe("External Astra name");
    expect(astra.easyproxy_native_display_name).toBeDefined();
  });

  test("native display names do not leak overlay markers through catalog templates", () => {
    const template = {
      ...nativeTemplate(),
      easyproxy_native_display_name: { slug: "gpt-5.6-sol", original: "Sol", applied: "Custom" },
    };
    const entries = buildCatalogEntries(template, ["gpt-5.5"], [{ provider: "local", id: "qwen3-coder" }]);
    expect(entries.length).toBeGreaterThanOrEqual(2);
    for (const entry of entries) expect(entry.easyproxy_native_display_name).toBeUndefined();
    expect(template.easyproxy_native_display_name).toBeDefined();
  });

  test("native display names do not relabel a routed combo occupying a native slug", () => {
    const routed = {
      ...nativeTemplate(), slug: "gpt-5.6-sol", display_name: "My combo",
      owned_by: "combo", description: "Routed via easyproxy → combo (combo).",
      easyproxy_catalog_kind: CODEX_NATIVE_ALIAS_CATALOG_KIND,
    };
    const rows = mergeObservedForTest({
      catalogModels: [], routedEntries: [routed],
      nativeDisplayNames: { "gpt-5.6-sol": "GPT 5.6 Sol" },
    });
    expect(rows.find(entry => entry.slug === "gpt-5.6-sol")?.display_name).toBe("My combo");
  });

  test("pending re-registration cannot recover ON rows from a degraded old catalog", () => {
    const old = { ...nativeTemplate(), slug: "vendor/model-0", owned_by: "vendor", easyproxy_catalog_kind: CODEX_PROVIDER_MODEL_CATALOG_KIND };
    const input = {
      catalogModels: [old], routedEntries: [],
      gatheredProviderNames: new Set(["vendor"]), degradedProviderNames: new Set(["vendor"]),
    };
    expect(mergeObservedForTest(input).some(entry => entry.slug === "vendor/model-0")).toBe(true);
    expect(mergeObservedForTest({ ...input, pendingProviderNames: new Set(["vendor"]) })
      .some(entry => entry.slug === "vendor/model-0")).toBe(false);
  });

  test("does not reuse a routed native alias as the native catalog template", () => {
    const routedAlias = {
      ...nativeTemplate(),
      slug: "gpt-5.6-sol",
      owned_by: "combo",
      description: "Routed via easyproxy → Nova1 (openai).",
      easyproxy_catalog_kind: CODEX_NATIVE_ALIAS_CATALOG_KIND,
    };
    const native = { ...nativeTemplate(), slug: "gpt-5.5", owned_by: "openai" };

    expect(findNativeTemplate({ models: [routedAlias] })).toBeNull();
    expect(findNativeTemplate({ models: [routedAlias, native] })).toBe(native);
  });

  test("canonical OpenAI forward mode stays native-only with no routed duplicate", async () => {
    globalThis.fetch = (() => { throw new Error("forward providers must not fetch /models"); }) as typeof fetch;
    const rows = await gatherRoutedModels({
      port: 10100,
      providers: {
        openai: {
          adapter: "openai-responses",
          baseUrl: "https://chatgpt.com/backend-api/codex",
          authMode: "forward",
        },
      },
      defaultProvider: "openai",
    });
    expect(rows).toEqual([]);
    expect(rows.some(row => row.provider === "openai-multi")).toBe(false);
  });

  test("loads bundled Codex catalog from debug models output", () => {
    const catalog = withBundledCatalogFixture([nativeTemplate()], deps => loadBundledCodexCatalog(deps));

    expect(catalog?.models?.[0]?.slug).toBe("gpt-5.5");
  });

  test("materializes bundled Codex catalog when no on-disk source exists", () => {
    const dir = mkdtempSync(join(tmpdir(), "epx-catalog-"));
    const path = join(dir, "nested", "easyproxy-catalog.json");
    try {
      const catalog = withBundledCatalogFixture([nativeTemplate()], deps => materializeBundledCodexCatalog(path, deps));

      expect(catalog?.models?.[0]?.slug).toBe("gpt-5.5");
      expect(existsSync(path)).toBe(true);
      expect(JSON.parse(readFileSync(path, "utf8")).models[0].slug).toBe("gpt-5.5");
    } finally {
      removeTreeWithRetry(dir);
    }
  });

  test("normalizeRoutedCatalogEntry strips native-only selectors and applies routed tool mode", () => {
    const entry = nativeTemplate();

    normalizeRoutedCatalogEntry(entry);

    expect(entry).not.toHaveProperty("model_messages");
    expect(entry.tool_mode).toBe("code_mode_only");
    expect(entry).not.toHaveProperty("multi_agent_version");
    expect(entry).not.toHaveProperty("use_responses_lite");
    expect(entry).not.toHaveProperty("supports_websockets");
    expect(entry).not.toHaveProperty("additional_speed_tiers");
    expect(entry).not.toHaveProperty("service_tier");
    expect(entry).not.toHaveProperty("service_tiers");
    expect(entry).not.toHaveProperty("default_service_tier");
    expect(entry.web_search_tool_type).toBe("text_and_image");
    expect(entry.supports_search_tool).toBe(true);
  });

  test("buildCatalogEntries strips routed entries cloned from native templates", () => {
    const entries = buildCatalogEntries(nativeTemplate(), ["gpt-5.5"], [
      { provider: "anthropic", id: "claude-sonnet-4-6", owned_by: "anthropic" },
    ]);
    const routed = entries.find(e => e.slug === "anthropic/claude-sonnet-4-6");

    expect(routed).toBeDefined();
    expect(routed).not.toHaveProperty("model_messages");
    expect(routed?.tool_mode).toBe("code_mode_only");
    // Routed entries do not inherit a native template's surface pin; the global
    // Codex v2 flag can choose the surface freely unless upstream pins the model.
    expect(routed).not.toHaveProperty("multi_agent_version");
    expect(routed).not.toHaveProperty("use_responses_lite");
    expect(routed).not.toHaveProperty("supports_websockets");
    expect(routed).not.toHaveProperty("additional_speed_tiers");
    expect(routed).not.toHaveProperty("service_tier");
    expect(routed).not.toHaveProperty("service_tiers");
    expect(routed).not.toHaveProperty("default_service_tier");
    expect(routed?.web_search_tool_type).toBe("text_and_image");
    expect(routed?.supports_search_tool).toBe(true);
    expect(routed?.supports_reasoning_summaries).toBe(false);
    expect(routed?.base_instructions).not.toBe(nativeTemplate().base_instructions);
    expect(routed?.base_instructions).toContain(NEUTRAL_IDENTITY_LINE);
    expect(routed?.default_reasoning_level).toBe("medium");
  });

  test("buildCatalogEntries restores Fast metadata only for an explicit routed capability", () => {
    const entries = buildCatalogEntries(nativeTemplate(), [], [
      { provider: "verified-relay", id: "gpt-5.6-sol", supportsServiceTier: true },
      { provider: "unverified-relay", id: "gpt-5.6-sol" },
      { provider: "blocked-relay", id: "gpt-5.6-sol", supportsServiceTier: false },
    ]);
    const verified = entries.find(e => e.slug === "verified-relay/gpt-5.6-sol");
    const unverified = entries.find(e => e.slug === "unverified-relay/gpt-5.6-sol");
    const blocked = entries.find(e => e.slug === "blocked-relay/gpt-5.6-sol");

    expect(verified?.service_tiers).toEqual([{
      id: "priority",
      name: "Fast",
      description: "1.5x speed, increased usage",
    }]);
    expect(verified?.additional_speed_tiers).toEqual(["fast"]);
    expect(unverified).not.toHaveProperty("service_tiers");
    expect(unverified).not.toHaveProperty("additional_speed_tiers");
    expect(blocked).not.toHaveProperty("service_tiers");
    expect(blocked).not.toHaveProperty("additional_speed_tiers");
  });
  test("buildCatalogEntries advertises parallel tool calls only for Cursor routed models", () => {
    const entries = buildCatalogEntries(nativeTemplate(), [], [
      { provider: "cursor", id: "composer-2.5", owned_by: "cursor" },
      { provider: "anthropic", id: "claude-sonnet-4-6", owned_by: "anthropic" },
    ]);

    const cursor = entries.find(e => e.slug === "cursor/composer-2.5");
    const anthropic = entries.find(e => e.slug === "anthropic/claude-sonnet-4-6");

    expect(cursor?.supports_parallel_tool_calls).toBe(true);
    expect(anthropic?.supports_parallel_tool_calls).toBe(false);
  });

  test("routed entries fall to the conservative triple instead of inheriting template context (#992)", () => {
    const template = {
      ...nativeTemplate(),
      context_window: 272_000,
      max_context_window: 272_000,
    };
    const entries = buildCatalogEntries(template, [], [
      { provider: "local", id: "qwen3-coder" },
    ]);
    const routed = entries.find(e => e.slug === "local/qwen3-coder");

    // A routed model is not the native template: without known metadata the
    // entry falls back to the conservative 128k triple.
    expect(routed?.context_window).toBe(128_000);
    expect(routed?.max_context_window).toBe(128_000);
    expect(routed?.auto_compact_token_limit).toBe(115_200);
  });

  test("retired gpt-5.4 no longer has a 1M native context override", () => {
    expect(NATIVE_OPENAI_MODELS).not.toContain("gpt-5.4");
    expect(NATIVE_OPENAI_MODELS).not.toContain("gpt-5.4-mini");
    expect(nativeOpenAiContextWindow("gpt-5.4")).toBeUndefined();
    expect(nativeOpenAiContextWindow("gpt-5.4-mini")).toBeUndefined();

    // gpt-5.4 was the only native 1M override. Nothing replaces it: remaining
    // natives keep their own windows even when cloned from a 1M template or
    // given a 2M cap large enough to raise a long-window family.
    const template = {
      ...nativeTemplate(),
      context_window: 272_000,
      max_context_window: 1_000_000,
    };
    const entries = buildCatalogEntries(template, [...NATIVE_OPENAI_MODELS], []);
    for (const slug of NATIVE_OPENAI_MODELS) {
      const native = entries.find(e => e.slug === slug);
      expect(native?.context_window).toBeDefined();
      expect(native!.context_window as number).toBeLessThan(1_000_000);
      expect(native!.max_context_window as number).toBeLessThan(1_000_000);
      expect(nativeOpenAiContextWindow(slug, 2_000_000)).toBeLessThan(1_000_000);
    }
  });

  test("retired Spark has no native membership or context override", () => {
    expect(NATIVE_OPENAI_MODELS).not.toContain("gpt-5.3-codex-spark");
    expect(nativeOpenAiContextWindow("gpt-5.3-codex-spark")).toBeUndefined();
    expect(nativeOpenAiMaxInputTokens("gpt-5.3-codex-spark")).toBeUndefined();
    const entries = buildCatalogEntries(nativeTemplate(), [...NATIVE_OPENAI_MODELS], []);
    expect(entries.some(entry => entry.slug === "gpt-5.3-codex-spark")).toBe(false);
    expect(entries.find(entry => entry.slug === "gpt-5.5")).toMatchObject({
      context_window: 272_000, max_context_window: 272_000, auto_compact_token_limit: 244_800,
    });
  });

  test("native GPT-5.6 entries add max and ultra reasoning even when cloned from an older template", () => {
    const entries = buildCatalogEntries({
      ...nativeTemplate(),
      context_window: 272_000,
      max_context_window: 1_000_000,
    }, ["gpt-5.6-sol", "gpt-5.5"], []);
    const gpt56 = entries.find(e => e.slug === "gpt-5.6-sol");
    const gpt55 = entries.find(e => e.slug === "gpt-5.5");

    expect((gpt56?.supported_reasoning_levels as { effort: string }[]).map(l => l.effort)).toEqual([
      "low", "medium", "high", "xhigh", "max", "ultra",
    ]);
    expect(gpt56?.context_window).toBe(272_000);
    expect(gpt56?.max_context_window).toBe(922_000);
    expect(gpt56?.auto_compact_token_limit).toBe(244_800);
    expect((gpt55?.supported_reasoning_levels as { effort: string }[]).map(l => l.effort)).toEqual([
      "low", "medium", "high", "xhigh", "max", "ultra",
    ]);
  });

  test("gpt-5.6 natives come from the pinned upstream snapshot (PR #31684) with exact per-slug specs", () => {
    const entries = buildCatalogEntries(nativeTemplate(), ["gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna"], []);
    const sol = entries.find(e => e.slug === "gpt-5.6-sol");
    const terra = entries.find(e => e.slug === "gpt-5.6-terra");
    const luna = entries.find(e => e.slug === "gpt-5.6-luna");

    // Exact ladders: sol/terra advertise ultra, luna does NOT (upstream models.json).
    expect((sol?.supported_reasoning_levels as { effort: string }[]).map(l => l.effort))
      .toEqual(["low", "medium", "high", "xhigh", "max", "ultra"]);
    expect((terra?.supported_reasoning_levels as { effort: string }[]).map(l => l.effort))
      .toEqual(["low", "medium", "high", "xhigh", "max", "ultra"]);
    expect((luna?.supported_reasoning_levels as { effort: string }[]).map(l => l.effort))
      .toEqual(["low", "medium", "high", "xhigh", "max"]);

    // Default efforts: sol=low, terra/luna=medium.
    expect(sol?.default_reasoning_level).toBe("low");
    expect(terra?.default_reasoning_level).toBe("medium");
    expect(luna?.default_reasoning_level).toBe("medium");

    // Real identity, not slug-stamped synthesis.
    expect(sol?.display_name).toBe("GPT-5.6-Sol");
    expect(terra?.display_name).toBe("GPT-5.6-Terra");
    expect(luna?.display_name).toBe("GPT-5.6-Luna");
    expect(sol?.description).toBe("Reliable agentic workhorse for everyday tasks.");
    expect(sol?.availability_nux).toBeDefined();

    // Per-slug multi-agent generation: sol/terra v2, luna v1.
    expect(sol?.multi_agent_version).toBe("v2");
    expect(terra?.multi_agent_version).toBe("v2");
    expect(luna?.multi_agent_version).toBe("v1");

    const codex0151Contract = {
      shell_type: "unified_exec",
      node_repl_disabled: false,
      node_repl_auto_review_required: false,
      include_plugin_usage_instructions: true,
      include_apps_usage_instructions: true,
    };
    for (const slug of ["gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna"]) {
      expect(upstreamNativeEntry(slug)).toMatchObject(codex0151Contract);
    }
    for (const entry of [sol, terra, luna]) {
      expect(entry).toMatchObject(codex0151Contract);
    }

    // epx adaptations: client-version gate stripped; ws preference gated off by default.
    for (const e of [sol, terra, luna]) {
      expect(e).not.toHaveProperty("minimal_client_version");
      expect(e).not.toHaveProperty("prefer_websockets");
      expect(e).not.toHaveProperty("supports_websockets");
      expect(e?.context_window).toBe(272_000);
      expect(e?.tool_mode).toBe("code_mode_only");
      expect(e?.use_responses_lite).toBe(true);
    }
  });

  test("gpt-5.6 snapshot entries keep prefer_websockets when websockets are enabled", () => {
    const entries = buildCatalogEntries(nativeTemplate(), ["gpt-5.6-sol"], [], undefined, true);
    const sol = entries.find(e => e.slug === "gpt-5.6-sol");
    expect(sol?.prefer_websockets).toBe(true);
    expect(sol?.supports_websockets).toBe(true);
  });

  test("providerContextCaps.openai ceilings native GPT-5.6 catalog rows (#1430)", () => {
    const cap = 272_000;
    const entries = buildCatalogEntries(
      nativeTemplate(),
      ["gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna"],
      [],
      undefined,
      false,
      "default",
      new Set(),
      [],
      new Set(),
      new Set(),
      cap,
    );
    for (const slug of ["gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna"]) {
      const entry = entries.find(e => e.slug === slug);
      expect(entry?.context_window).toBe(cap);
      expect(entry?.max_context_window).toBe(cap);
      expect(entry?.auto_compact_token_limit).toBe(244_800);
    }
  });

  test("mergeCatalogEntriesForSync re-applies the openai cap to preserved and upgraded native rows (#1430)", () => {
    const cap = 272_000;
    const template = nativeTemplate();
    // A preserved genuine row and a fallback-quality row (display_name stamped with
    // the bare slug) both pass through the final native-override pass on merge.
    const genuineSol = {
      ...template,
      slug: "gpt-5.6-sol",
      display_name: "GPT-5.6-Sol",
      context_window: 922_000,
      max_context_window: 922_000,
      auto_compact_token_limit: 829_800,
      supported_reasoning_levels: [
        { effort: "low", description: "l" }, { effort: "high", description: "h" },
        { effort: "max", description: "m" }, { effort: "ultra", description: "u" },
      ],
    };
    const merged = mergeCatalogEntriesForSync(
      [genuineSol],
      [],
      new Map(),
      [],
      false,
      new Set(),
      template,
      new Set(),
      new Set(),
      "default",
      new Set(),
      false,
      true,
      [],
      new Set(),
      new Set(),
      cap,
    );
    const sol = merged.find(e => e.slug === "gpt-5.6-sol");
    expect(sol?.context_window).toBe(cap);
    expect(sol?.max_context_window).toBe(cap);
    expect(sol?.auto_compact_token_limit).toBe(244_800);
    // The backfilled luna row (upstream snapshot) is capped the same way.
    const luna = merged.find(e => e.slug === "gpt-5.6-luna");
    expect(luna?.context_window).toBe(cap);
    expect(luna?.max_context_window).toBe(cap);
    expect(luna?.auto_compact_token_limit).toBe(244_800);
  });

  test("preserved old-ladder native rows get the openai cap; retired gpt-5.4-mini is dropped (#1430)", () => {
    const cap = 200_000;
    const template = nativeTemplate();
    // gpt-5.4-mini is no longer a supported native, so merge drops it
    // (CANONICAL_NATIVE_CATALOG_CONTENT_POLICY.unsupportedNativeEntries = "drop").
    // The #1430 cap still applies to a preserved old-ladder native without a
    // long-window opt-in: gpt-5.5's hardcoded override is 272k/272k, so a 200k
    // cap must still win.
    const genuine54Mini = {
      ...template,
      slug: "gpt-5.4-mini",
      display_name: "GPT-5.4-Mini",
      context_window: 272_000,
      max_context_window: 272_000,
      auto_compact_token_limit: 244_800,
    };
    const genuine55 = {
      ...template,
      slug: "gpt-5.5",
      display_name: "GPT-5.5",
      context_window: 272_000,
      max_context_window: 272_000,
      auto_compact_token_limit: 244_800,
    };
    const merged = mergeCatalogEntriesForSync(
      [genuine54Mini, genuine55],
      [],
      new Map(),
      [],
      false,
      new Set(),
      template,
      new Set(),
      new Set(),
      "default",
      new Set(),
      false,
      true,
      [],
      new Set(),
      new Set(),
      cap,
    );
    expect(merged.find(e => e.slug === "gpt-5.4-mini")).toBeUndefined();
    const gpt55 = merged.find(e => e.slug === "gpt-5.5");
    expect(gpt55?.context_window).toBe(cap);
    expect(gpt55?.max_context_window).toBe(cap);
    expect(gpt55?.auto_compact_token_limit).toBe(180_000);
  });

  test("nativeOpenAiContextWindow applies the openai cap as a ceiling only when provided", () => {
    expect(nativeOpenAiContextWindow("gpt-5.6-sol")).toBe(272_000);
    expect(nativeOpenAiContextWindow("gpt-5.6-sol", 272_000)).toBe(272_000);
    // A 500k cap raises the 272k default; a 2M cap clamps to the measured 922k ceiling.
    expect(nativeOpenAiContextWindow("gpt-5.6-sol", 500_000)).toBe(500_000);
    // A cap ABOVE the native value is a ceiling, not a floor.
    expect(nativeOpenAiContextWindow("gpt-5.6-sol", 2_000_000)).toBe(922_000);
    // Non-5.6 natives have no long-window opt-in: a cap may only lower.
    expect(nativeOpenAiContextWindow("gpt-5.5", 200_000)).toBe(200_000);
    expect(nativeOpenAiContextWindow("gpt-5.5", 2_000_000)).toBe(272_000);
    // The retired 1M native is gone; a cap cannot invent a window for it.
    expect(nativeOpenAiContextWindow("gpt-5.4", 272_000)).toBeUndefined();
  });

  // Owner decision (devlog 260816_.../011 §4-bis): Daybreak Blue is now a GLOBALLY
  // allowlisted native, so a bare row IS expected. It still inherits Sol's capability
  // shape, and the overlap between NATIVE_OPENAI_MODELS and
  // NATIVE_OPENAI_CAPABILITY_ALIAS_MODELS must not duplicate any row.
  test("Daybreak Blue inherits Sol capabilities and ships one bare row plus one row per selector", () => {
    expect(NATIVE_DAYBREAK_BLUE_MODEL).toBe("gpt-daybreak-blue-latest");
    expect(nativeOpenAiCapabilitySourceSlug(NATIVE_DAYBREAK_BLUE_MODEL)).toBe("gpt-5.6-sol");
    expect(nativeOpenAiContextWindow(NATIVE_DAYBREAK_BLUE_MODEL)).toBe(272_000);
    expect(nativeInputModalities(NATIVE_DAYBREAK_BLUE_MODEL)).toEqual(["text", "image"]);
    expect(nativeReasoningEfforts(NATIVE_DAYBREAK_BLUE_MODEL))
      .toEqual(["low", "medium", "high", "xhigh", "max", "ultra"]);
    expect(nativeDefaultReasoningEffort(NATIVE_DAYBREAK_BLUE_MODEL)).toBe("low");

    const source = upstreamNativeEntry(NATIVE_DAYBREAK_BLUE_MODEL);
    expect(source).toMatchObject({
      slug: NATIVE_DAYBREAK_BLUE_MODEL,
      display_name: "Daybreak Blue",
      // The pinned snapshot stays a verbatim copy of what upstream shipped; the live
      // contract (1,050,000 / 922,000) is carried by NATIVE_OPENAI_CONTEXT_OVERRIDES and
      // applied on top by applyNativeOpenAiContextOverride, so the raw entry reads 272k/872k.
      context_window: 272_000,
      max_context_window: 872_000,
      comp_hash: "3000",
      tool_mode: "code_mode_only",
      use_responses_lite: true,
      supports_parallel_tool_calls: true,
      supports_search_tool: true,
      multi_agent_version: "v2",
    });
    expect(source).not.toHaveProperty("availability_nux");
    expect(source?.base_instructions).toContain(NEUTRAL_IDENTITY_LINE);
    expect(source?.base_instructions).not.toContain("based on GPT-5");
    expect((source?.model_messages as { instructions_template?: string })?.instructions_template).toContain(NEUTRAL_IDENTITY_LINE);

    // NATIVE_OPENAI_MODELS already contains the slug; passing it again would double it.
    const projected = buildCatalogEntries(
      nativeTemplate(),
      NATIVE_OPENAI_MODELS,
      [],
      undefined,
      false,
      "default",
      new Set(),
      ["main"],
      new Set(),
      new Set(),
      undefined,
      [...NATIVE_OPENAI_MODELS],
      new Map([["main", [...NATIVE_OPENAI_MODELS]]]),
    );
    const daybreak = projected.find(entry => entry.slug === `main/${NATIVE_DAYBREAK_BLUE_MODEL}`);
    const sol = projected.find(entry => entry.slug === "gpt-5.6-sol");
    expect(daybreak).toBeDefined();
    expect(daybreak?.auto_compact_token_limit).toBe(244_800);
    expect(daybreak).toMatchObject({
      context_window: sol?.context_window,
      max_context_window: sol?.max_context_window,
      comp_hash: sol?.comp_hash,
      tool_mode: sol?.tool_mode,
      use_responses_lite: sol?.use_responses_lite,
      supports_parallel_tool_calls: sol?.supports_parallel_tool_calls,
      input_modalities: sol?.input_modalities,
    });
    // The bare row now exists (owner decision) and appears exactly once, proving the
    // two-list overlap does not duplicate it.
    expect(projected.filter(entry => entry.slug === NATIVE_DAYBREAK_BLUE_MODEL)).toHaveLength(1);
    expect(projected.filter(entry => entry.slug === `main/${NATIVE_DAYBREAK_BLUE_MODEL}`)).toHaveLength(1);
    // The separately billed API-key alias must still never appear on the Codex surface.
    expect(projected.some(entry => entry.slug === "daybreak-blue-latest")).toBe(false);
  });

  test("gpt-6-astra projects its own shipped upstream row, not a borrowed one", () => {
    // SHIPPED 2026-09-03 (openai/codex ed391d4dd #42607). The slug is SELF-DESCRIBED: its
    // metadata comes from its own pinned upstream row, not from Sol's. It stays ungated
    // (rolling out; an unentitled account gets a real upstream refusal rather than a hidden
    // row) and goes to the wire AS gpt-6-astra — it is NOT a Daybreak-style serving alias.
    expect(NATIVE_GPT6_ASTRA_MODEL).toBe("gpt-6-astra");
    expect(ACCOUNT_GATED_NATIVE_OPENAI_MODELS.has(NATIVE_GPT6_ASTRA_MODEL)).toBe(false);
    // Self-described: it resolves to itself rather than borrowing a capability source.
    expect(nativeOpenAiCapabilitySourceSlug(NATIVE_GPT6_ASTRA_MODEL)).toBe(NATIVE_GPT6_ASTRA_MODEL);
    expect(nativeOpenAiContextWindow(NATIVE_GPT6_ASTRA_MODEL)).toBe(272_000);
    // The shipped ceiling is 872k. Before the pin landed this read 922k, inherited from the
    // measured GPT-5.6 clamp, which over-advertised the ceiling by 50k.
    expect(nativeOpenAiContextTier(NATIVE_GPT6_ASTRA_MODEL))
      .toEqual({ defaultWindow: 272_000, longWindow: 872_000 });
    // The input ceiling stays clamped to the resolved window: advertising 872k input under a
    // 272k window is the over-advertising that clamp exists to prevent.
    expect(nativeOpenAiMaxInputTokens(NATIVE_GPT6_ASTRA_MODEL)).toBe(272_000);
    expect(nativeReasoningEfforts(NATIVE_GPT6_ASTRA_MODEL))
      .toEqual(["low", "medium", "high", "xhigh", "max", "ultra"]);
    expect(nativeDefaultReasoningEffort(NATIVE_GPT6_ASTRA_MODEL)).toBe("low");
    expect(NATIVE_OPENAI_MODELS).toContain(NATIVE_GPT6_ASTRA_MODEL);

    // The full 5.6-era ladder is what the sync path keys on. Without this, catalog sync takes
    // the else-branch and truncates the shipped ladder at xhigh, dropping max and ultra.
    expect(isGpt56NativeSlug(NATIVE_GPT6_ASTRA_MODEL)).toBe(true);

    const projected = buildCatalogEntries(
      nativeTemplate(),
      NATIVE_OPENAI_MODELS,
      [],
      undefined,
      false,
      "default",
      new Set(),
      ["main"],
      new Set(),
      new Set(),
      undefined,
      [...NATIVE_OPENAI_MODELS],
      new Map([["main", [...NATIVE_OPENAI_MODELS]]]),
    );
    expect(projected.filter(entry => entry.slug === NATIVE_GPT6_ASTRA_MODEL)).toHaveLength(1);
    expect(projected.filter(entry => entry.slug === `main/${NATIVE_GPT6_ASTRA_MODEL}`)).toHaveLength(1);

    // Its own shipped identity. Cross-checked against the upstream checkout below when present;
    // these literals are the values that checkout carries at ed391d4dd.
    expect(upstreamNativeEntry(NATIVE_GPT6_ASTRA_MODEL)).toMatchObject({
      display_name: "GPT-6-Astra",
      description: "Our most capable model for complex, demanding work.",
      context_window: 272_000,
      max_context_window: 872_000,
    });

    // Widening the pinned-entry lookup must not admit the other pinned slugs: UPSTREAM_NATIVE_ENTRIES
    // also authorizes replacing persisted rows during sync, which stays reserved for the 5.6 family
    // plus the two self-described/aliased natives.
    for (const leaked of ["gpt-5.5", "gpt-5.4", "gpt-5.4-mini", "gpt-5.2", "codex-auto-review"]) {
      expect(upstreamNativeEntry(leaked)).toBeNull();
    }

    // A row this project authored from a guess must be replaceable on sync. The 2026-09-03
    // speculative release wrote "GPT-6 Astra" with a provisional description onto every install;
    // those rows look genuine (a real display_name, not the bare slug), so the ordinary
    // fallback-only upgrade rule would have preserved them forever and permanently shadowed the
    // shipped metadata.
    expect(shouldUpgradeToUpstreamEntry({
      slug: NATIVE_GPT6_ASTRA_MODEL,
      display_name: "GPT-6 Astra",
    } as never)).toBe(true);
    // Once it matches the shipped label there is nothing left to replace.
    expect(shouldUpgradeToUpstreamEntry({
      slug: NATIVE_GPT6_ASTRA_MODEL,
      display_name: "GPT-6-Astra",
    } as never)).toBe(false);
    // The escape hatch stays scoped to slugs this project fabricated: a genuine upstream row for
    // another native is still preserved untouched.
    expect(shouldUpgradeToUpstreamEntry({
      slug: "gpt-5.6-sol",
      display_name: "GPT-5.6-Sol",
    } as never)).toBe(false);

    // Never rewritten to another model on the wire: the leaked slug IS the API id.
    expect(codexAccountGatedCanonicalWireModel(NATIVE_GPT6_ASTRA_MODEL)).toBeUndefined();
  });

  test("configured ChatGPT-forward Daybreak gets Sol native metadata without API-key crossover", async () => {
    globalThis.fetch = (() => { throw new Error("forward providers must not fetch /models"); }) as typeof fetch;
    const forwardConfig: EpxConfig = {
      port: 10100,
      defaultProvider: "openai",
      providers: {
        openai: {
          adapter: "openai-responses",
          baseUrl: "https://chatgpt.com/backend-api/codex",
          // The built-in OpenAI provider defaults an omitted authMode to forward.
          codexAccountMode: "pool",
        },
      },
      codexAccountPickerEnabled: false,
      codexAccountNamespaces: { main: "@main" },
      customModels: [{
        id: "daybreak-codex-forward",
        provider: "openai",
        modelId: NATIVE_DAYBREAK_BLUE_MODEL,
        // An API-sized user value may lower neither the installed Codex native contract nor
        // accidentally collapse this row into the separately billed API-key surface.
        contextWindow: 922_000,
      }],
    };

    const models = await gatherRoutedModels(forwardConfig);
    const model = models.find(row => row.provider === "openai" && row.id === NATIVE_DAYBREAK_BLUE_MODEL);
    expect(model).toMatchObject({
      id: NATIVE_DAYBREAK_BLUE_MODEL,
      provider: "openai",
      displayName: "Daybreak Blue",
      catalogKind: CODEX_CUSTOM_MODEL_CATALOG_KIND,
      codexForwardNativeCapabilityAlias: true,
      contextWindow: 922_000,
      inputModalities: ["text", "image"],
      reasoningEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
      defaultReasoningEffort: "low",
      parallelToolCalls: true,
    });

    const entries = buildCatalogEntries(nativeTemplate(), [], models);
    const daybreak = entries.find(entry => entry.slug === `openai/${NATIVE_DAYBREAK_BLUE_MODEL}`);
    expect(daybreak).toMatchObject({
      slug: `openai/${NATIVE_DAYBREAK_BLUE_MODEL}`,
      display_name: "Daybreak Blue",
      context_window: 922_000,
      max_context_window: 922_000,
      auto_compact_token_limit: 829_800,
      comp_hash: "3000",
      tool_mode: "code_mode_only",
      use_responses_lite: true,
      supports_parallel_tool_calls: true,
      supports_search_tool: true,
      multi_agent_version: "v2",
      easyproxy_catalog_kind: CODEX_CUSTOM_MODEL_CATALOG_KIND,
    });
    expect(daybreak?.base_instructions).toContain(NEUTRAL_IDENTITY_LINE);
    expect(daybreak?.model_messages).toBeDefined();
    expect(entries.some(entry => entry.slug === NATIVE_DAYBREAK_BLUE_MODEL)).toBe(false);
    expect(entries.some(entry => entry.slug === `main/${NATIVE_DAYBREAK_BLUE_MODEL}`)).toBe(false);

    const apiRows = augmentRoutedModelsWithRegistryOpenAiApiRows([], openAiApiCatalogConfig());
    expect(apiRows.find(row => row.provider === "openai-apikey" && row.id === "daybreak-blue-latest"))
      .toMatchObject({ contextWindow: 1_050_000, maxInputTokens: 922_000 });
  });

  test("a ChatGPT-forward custom Astra row projects the Astra product identity", async () => {
    globalThis.fetch = (() => { throw new Error("forward providers must not fetch /models"); }) as typeof fetch;
    const forwardConfig: EpxConfig = {
      port: 10100,
      defaultProvider: "openai",
      providers: {
        openai: {
          adapter: "openai-responses",
          baseUrl: "https://chatgpt.com/backend-api/codex",
          codexAccountMode: "pool",
        },
      },
      codexAccountPickerEnabled: false,
      codexAccountNamespaces: { main: "@main" },
      customModels: [{
        id: "astra-codex-forward",
        provider: "openai",
        modelId: NATIVE_GPT6_ASTRA_MODEL,
      }],
    };

    const models = await gatherRoutedModels(forwardConfig);
    const model = models.find(row => row.provider === "openai" && row.id === NATIVE_GPT6_ASTRA_MODEL);
    // Per-model presentation: the custom row must not borrow Daybreak's label. Astra is
    // self-described since it shipped, so its label comes from its own pinned upstream row
    // rather than a hand-written alias entry — the capability inheritance is identical either way.
    expect(model).toMatchObject({
      displayName: "GPT-6-Astra",
      codexForwardNativeCapabilityAlias: true,
      reasoningEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
    });

    const entries = buildCatalogEntries(nativeTemplate(), [], models);
    const astra = entries.find(entry => entry.slug === `openai/${NATIVE_GPT6_ASTRA_MODEL}`);
    expect(astra).toMatchObject({
      display_name: "GPT-6-Astra", multi_agent_reasoning_effort: "xhigh",
      service_tiers: [{ id: "priority", name: "Fast", description: "2x speed, increased usage" }],
    });
    expect(astra?.base_instructions).toContain(NEUTRAL_IDENTITY_LINE);
    expect(astra?.base_instructions).not.toContain("daybreak");
  });

  const nativeCustomEffortCases: Array<{
    name: string;
    efforts?: string[];
    defaultEffort?: string;
    expected: string[];
    expectedDefault?: string;
  }> = [
    { name: "legacy sentinels", efforts: ["none", "minimal", "low", "medium", "high", "xhigh", "max"], defaultEffort: "minimal", expected: ["low", "medium", "high", "xhigh", "max"], expectedDefault: "low" },
    { name: "native default", expected: ["low", "medium", "high", "xhigh", "max", "ultra"], expectedDefault: "low" },
    { name: "empty declaration", efforts: [], defaultEffort: "minimal", expected: [] },
    { name: "no compatible rung", efforts: ["none", "minimal"], defaultEffort: "minimal", expected: ["low"], expectedDefault: "low" },
    { name: "narrow subset", efforts: ["low"], defaultEffort: "high", expected: ["low"], expectedDefault: "low" },
    { name: "valid explicit default", efforts: ["high", "medium", "high"], defaultEffort: "high", expected: ["medium", "high"], expectedDefault: "high" },
    { name: "first survivor default", efforts: ["high", "medium"], defaultEffort: "minimal", expected: ["medium", "high"], expectedDefault: "medium" },
    { name: "Ultra mode", efforts: ["minimal", "ultra"], defaultEffort: "minimal", expected: ["ultra"], expectedDefault: "ultra" },
  ];

  test.each(nativeCustomEffortCases)("canonical custom Astra bounds $name through gather/build/merge", async fixture => {
    globalThis.fetch = (() => { throw new Error("canonical forward discovery must not fetch"); }) as typeof fetch;
    const config = withStubbedProviderFetch<EpxConfig>({
      port: 10100,
      defaultProvider: "openai",
      providers: { openai: { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", codexAccountMode: "pool" } },
      customModels: [{
        id: "astra-effort",
        provider: "openai",
        modelId: "gpt-6-astra",
        ...(fixture.efforts !== undefined ? { reasoningEfforts: fixture.efforts } : {}),
        ...(fixture.defaultEffort !== undefined ? { defaultReasoningEffort: fixture.defaultEffort } : {}),
      }],
    });
    const beforeConfig = JSON.stringify(config);
    const beforeNative = JSON.stringify(upstreamNativeEntry("gpt-6-astra"));
    const models = await gatherRoutedModelsDirect(config);
    const custom = models.find(row => row.provider === "openai" && row.id === "gpt-6-astra");
    expect(custom?.codexForwardNativeCapabilityAlias).toBe(true);
    expect(custom?.reasoningEfforts).toEqual(fixture.expected);
    expect(custom?.defaultReasoningEffort).toBe(fixture.expectedDefault);

    const entries = buildCatalogEntries(nativeTemplate(), [], models);
    const first = mergeCatalogEntriesForSync([], entries, new Map(), [], false);
    const second = mergeCatalogEntriesForSync(first, buildCatalogEntries(nativeTemplate(), [], models), new Map(), [], false);
    // Another model's sentinels make the legacy union permissive: it cannot mask this bug.
    const observed = { models: [{
      slug: "other-model",
      supported_reasoning_levels: ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"].map(effort => ({ effort })),
    }] };
    const beforeObserved = JSON.stringify(observed);
    for (const projection of [entries, first, second]) {
      clampCatalogModelsToObservedCodexSupport(projection, supportedCodexReasoningEffortsFromObservedCatalog(observed));
      const row = projection.find(entry => entry.slug === "openai/gpt-6-astra");
      expect(row ? catalogEntryEfforts(row) : undefined).toEqual(fixture.expected);
      expect(row?.default_reasoning_level).toBe(fixture.expectedDefault);
      expect(row?.use_responses_lite).toBe(true);
      expect(row?.multi_agent_reasoning_effort).toBe("xhigh");
      if (fixture.expected.length === 0) expect(row).not.toHaveProperty("default_reasoning_level");
    }
    expect(JSON.stringify(config)).toBe(beforeConfig);
    expect(JSON.stringify(upstreamNativeEntry("gpt-6-astra"))).toBe(beforeNative);
    expect(JSON.stringify(observed)).toBe(beforeObserved);
  });

  test.each([
    { name: "YYLJ", adapter: "openai-responses", baseUrl: "https://gateway.example.test/v1", authMode: "key", modelId: "gpt-6-astra", efforts: ["low"], defaultEffort: "low", catalogEfforts: ["low"] },
    { name: "openai", adapter: "openai-responses", baseUrl: "https://gateway.example.test/v1", authMode: "forward", modelId: "gpt-6-astra", efforts: ["low"], defaultEffort: "low", catalogEfforts: ["low"] },
    { name: "openai", adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "key", modelId: "gpt-6-astra", efforts: ["low"], defaultEffort: "low", catalogEfforts: ["low"] },
    { name: "openai", adapter: "openai-chat", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "key", modelId: "gpt-6-astra", efforts: ["low"], defaultEffort: "low", catalogEfforts: ["low"] },
    { name: "openai-apikey", adapter: "openai-responses", baseUrl: "https://api.openai.com/v1", authMode: "key", modelId: "gpt-6-astra", efforts: ["low"], defaultEffort: "low", catalogEfforts: ["low"] },
    { name: "openai", adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward", modelId: "gpt-unproven", efforts: ["none", "minimal", "low"], defaultEffort: "minimal", catalogEfforts: ["none", "minimal", "low", "max", "ultra"] },
  ] satisfies Array<{ name: string; adapter: EpxProviderConfig["adapter"]; baseUrl: string; authMode: EpxProviderConfig["authMode"]; modelId: string; efforts: string[]; defaultEffort: string; catalogEfforts: string[] }>)(
    "custom $name/$modelId does not inherit native identity from $baseUrl / $authMode / $adapter",
    async fixture => {
      const models = await gatherRoutedModels({
        port: 10100,
        defaultProvider: fixture.name,
        providers: { [fixture.name]: { adapter: fixture.adapter, baseUrl: fixture.baseUrl, authMode: fixture.authMode, liveModels: false, models: [fixture.modelId] } },
        customModels: [{ id: "unproven", provider: fixture.name, modelId: fixture.modelId, displayName: "Astra", reasoningEfforts: ["none", "minimal", "low"], defaultReasoningEffort: "minimal" }],
      });
      const custom = models.find(row => row.provider === fixture.name && row.id === fixture.modelId);
      expect(custom?.codexForwardNativeCapabilityAlias).toBeUndefined();
      expect(custom?.reasoningEfforts).toEqual(fixture.efforts);
      expect(custom?.defaultReasoningEffort).toBe(fixture.defaultEffort);
      const entries = buildCatalogEntries(nativeTemplate(), [], models);
      const row = entries.find(entry => entry.slug === `${fixture.name}/${fixture.modelId}`);
      expect(row ? catalogEntryEfforts(row) : undefined).toEqual(fixture.catalogEfforts);
      expect(row?.use_responses_lite).toBeUndefined();
      expect(row?.multi_agent_version).toBeUndefined();
    },
  );

  test("gateway custom Astra bounds catalog efforts without native identity (#3775)", async () => {
    const config = {
      port: 10100,
      defaultProvider: "YYLJ",
      providers: { YYLJ: { adapter: "openai-responses" as const, baseUrl: "https://gateway.example.test/v1", authMode: "key" as const, liveModels: false, models: ["gpt-6-astra"] } },
      customModels: [{
        id: "yylj-astra",
        provider: "YYLJ",
        modelId: "gpt-6-astra",
        reasoningEfforts: ["none", "minimal", "low", "medium", "high", "xhigh", "max"],
        defaultReasoningEffort: "minimal",
      }],
    };
    const beforeConfig = JSON.stringify(config);
    const models = await gatherRoutedModels(config);
    const custom = models.find(row => row.provider === "YYLJ" && row.id === "gpt-6-astra");
    expect(custom?.codexForwardNativeCapabilityAlias).toBeUndefined();
    expect(custom?.reasoningEfforts).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(custom?.defaultReasoningEffort).toBe("low");
    const row = buildCatalogEntries(nativeTemplate(), [], models).find(entry => entry.slug === "YYLJ/gpt-6-astra");
    expect(row ? catalogEntryEfforts(row) : undefined).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(row?.default_reasoning_level).toBe("low");
    expect(row?.use_responses_lite).toBeUndefined();
    expect(JSON.stringify(config)).toBe(beforeConfig);
  });

  test("fresh none-only custom rows keep their ladder while retained provider rows still gain max", async () => {
    const models = await gatherRoutedModels({
      port: 10100,
      defaultProvider: "custom-provider",
      providers: { "custom-provider": { adapter: "openai-chat", baseUrl: "https://example.invalid/v1", liveModels: false } },
      customModels: [{ id: "none-only", provider: "custom-provider", modelId: "none-only", reasoningEfforts: ["none"] }],
    });
    const entries = buildCatalogEntries(nativeTemplate(), [], models);
    const retained = { ...nativeTemplate(), slug: "foreign/model", supported_reasoning_levels: [{ effort: "low", description: "Low" }] };
    const stale = { ...entries[0]!, slug: "custom-provider/deleted" };
    const merged = mergeCatalogEntriesForSync([retained, stale], entries, new Map(), [], false);
    expect(merged.find(row => row.slug === "custom-provider/none-only")?.supported_reasoning_levels)
      .toEqual(entries[0]!.supported_reasoning_levels);
    const foreign = merged.find(row => row.slug === "foreign/model");
    expect(foreign ? catalogEntryEfforts(foreign) : undefined)
      .toEqual(["low", "max"]);
    expect(merged.some(row => row.slug === "custom-provider/deleted")).toBe(false);
  });

  test("Astra refresh repairs only built-in speed text and does not leak native effort", () => {
    const pinned = upstreamNativeEntry(NATIVE_GPT6_ASTRA_MODEL)!;
    expect(pinned.service_tiers).toEqual([{ id: "priority", name: "Fast", description: "2x speed, increased usage" }]);
    const stale = { ...pinned, service_tiers: [{ id: "priority", name: "Fast", description: "1.5x speed, increased usage" }], user_field: "preserve" };
    expect(normalizeServiceTiers(stale)).toMatchObject({ service_tiers: pinned.service_tiers, user_field: "preserve" });
    const custom = { ...pinned, service_tiers: [{ id: "priority", name: "Fast", description: "custom speed" }] };
    expect(normalizeServiceTiers(custom).service_tiers).toEqual(custom.service_tiers);
    const routed = normalizeRoutedCatalogEntry({ ...pinned, slug: "other/model" });
    expect(routed.multi_agent_reasoning_effort).toBeUndefined();
    expect(pinned.multi_agent_reasoning_effort).toBe("xhigh");
  });

  test("Daybreak metadata inheritance rejects noncanonical providers", async () => {
    const models = await gatherRoutedModels({
      port: 10100,
      defaultProvider: "openai",
      providers: {
        openai: {
          adapter: "openai-responses",
          baseUrl: "https://example.invalid/v1",
          authMode: "key",
          liveModels: false,
        },
      },
      customModels: [{
        id: "not-codex-forward",
        provider: "openai",
        modelId: NATIVE_DAYBREAK_BLUE_MODEL,
      }],
    });
    const model = models.find(row => row.provider === "openai" && row.id === NATIVE_DAYBREAK_BLUE_MODEL);
    expect(model?.codexForwardNativeCapabilityAlias).toBeUndefined();
    const row = buildCatalogEntries(nativeTemplate(), [], models)
      .find(entry => entry.slug === `openai/${NATIVE_DAYBREAK_BLUE_MODEL}`);
    expect(row?.context_window).toBe(128_000);
    expect(row?.use_responses_lite).toBeUndefined();
    // Not a Daybreak-inheritance signal: `supports_search_tool` is the ordinary routed default for
    // every non-Cursor row since fcbef381e restored deferred tool discovery. The inheritance
    // rejection is proven by the native-only fields above and below.
    expect(row?.supports_search_tool).toBe(true);
    expect(row?.multi_agent_version).toBeUndefined();
  });

  test("an explicit empty custom ladder beats the native-alias ladder on a forward row", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (() => { throw new Error("forward providers must not fetch /models"); }) as typeof fetch;
    try {
      const models = await gatherRoutedModels({
      port: 10100,
      defaultProvider: "openai",
      providers: {
        openai: {
          adapter: "openai-responses",
          baseUrl: "https://chatgpt.com/backend-api/codex",
          codexAccountMode: "pool",
        },
      },
      codexAccountPickerEnabled: false,
      codexAccountNamespaces: { main: "@main" },
      customModels: [{
        id: "daybreak-no-reasoning",
        provider: "openai",
        modelId: NATIVE_DAYBREAK_BLUE_MODEL,
        // Explicit "no reasoning": the alias's native ladder (low..ultra, default low) must
        // not overwrite it — otherwise the catalog would advertise reasoning the user
        // explicitly disabled for this row.
        reasoningEfforts: [],
        defaultReasoningEffort: "minimal",
      }],
    });
    const model = models.find(row => row.provider === "openai" && row.id === NATIVE_DAYBREAK_BLUE_MODEL);
    expect(model).toMatchObject({
      codexForwardNativeCapabilityAlias: true,
      reasoningEfforts: [],
    });
    expect(model?.defaultReasoningEffort).toBeUndefined();

      const entries = buildCatalogEntries(nativeTemplate(), [], models);
      const daybreak = entries.find(entry => entry.slug === `openai/${NATIVE_DAYBREAK_BLUE_MODEL}`);
      expect(daybreak?.supported_reasoning_levels).toEqual([]);
      expect(daybreak).not.toHaveProperty("default_reasoning_level");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("catalog sync upgrades fallback-quality gpt-5.6 entries but preserves genuine ones", () => {
    // Fallback-quality: display_name stamped with the bare slug (epx synthesis signature),
    // wrong ladder (ultra on luna) left by an older epx version.
    const synthesizedLuna = {
      ...nativeTemplate(),
      slug: "gpt-5.6-luna",
      display_name: "gpt-5.6-luna",
      priority: 9,
      supported_reasoning_levels: [
        { effort: "low", description: "l" }, { effort: "max", description: "m" }, { effort: "ultra", description: "u" },
      ],
    };
    // Genuine metadata is preserved; priority is resolved separately from source provenance.
    // The marker proves no metadata replacement happened.
    const genuineSol = {
      ...nativeTemplate(),
      slug: "gpt-5.6-sol",
      display_name: "GPT-5.6-Sol",
      priority: 1,
      genuine_marker: "from-installed-catalog",
    };

    const merged = mergeCatalogEntriesForSync([synthesizedLuna, genuineSol], [], new Map(), [], false);
    const luna = merged.find(e => e.slug === "gpt-5.6-luna");
    const sol = merged.find(e => e.slug === "gpt-5.6-sol");

    expect(luna?.display_name).toBe("GPT-5.6-Luna");
    expect((luna?.supported_reasoning_levels as { effort: string }[]).map(l => l.effort))
      .toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(luna?.priority).toBe(8); // upstream priority restored for the upgraded entry
    expect(sol?.genuine_marker).toBe("from-installed-catalog");
    expect(sol?.priority).toBe(4); // no baseline/source field: use snapshot, never published rank
  });

  test("fallback-quality upgrades restore snapshot metadata without losing pristine priority", () => {
    const synthesizedSol = {
      ...nativeTemplate(),
      slug: "gpt-5.6-sol",
      display_name: "gpt-5.6-sol",
      priority: 2,
      stale_marker: true,
    };

    const merged = mergeCatalogEntriesForSync(
      [synthesizedSol], [], new Map([["gpt-5.6-sol", 41]]), [], false,
    );
    const sol = merged.find(entry => entry.slug === "gpt-5.6-sol");

    expect(sol?.display_name).toBe("GPT-5.6-Sol");
    expect(sol?.description).toBe("Reliable agentic workhorse for everyday tasks.");
    expect(sol?.priority).toBe(41);
    expect(sol).not.toHaveProperty("stale_marker");
  });

  test("backfilled natives and account clones use the pristine native baseline", () => {
    const accountRows = buildCatalogEntries(
      nativeTemplate(),
      NATIVE_OPENAI_MODELS,
      [],
      undefined,
      false,
      "default",
      new Set(),
      ["team"],
    ).filter(entry => entry.easyproxy_catalog_kind === CODEX_ACCOUNT_BOUND_CATALOG_KIND);

    for (const priority of [41, 9]) {
      const merged = mergeCatalogEntriesForSync(
        [], [], new Map([["gpt-5.6-sol", priority]]), [], false, new Set(), nativeTemplate(),
        new Set(), new Set(), "default", new Set(), false, true, accountRows,
      );
      const bare = merged.find(entry => entry.slug === "gpt-5.6-sol");
      const account = merged.find(entry => entry.slug === "team/gpt-5.6-sol");

      expect(bare?.priority).toBe(priority);
      expect(account?.base_instructions).toBe(bare?.base_instructions);
      expect(account?.description).toBe(bare?.description);
      expect(account?.comp_hash).toBe(bare?.comp_hash);
      expect(account?.easyproxy_catalog_kind).toBe(CODEX_ACCOUNT_BOUND_CATALOG_KIND);
    }
  });

  test("bare and account-qualified native rows inherit one lowering-only soft budget", () => {
    const entries = buildCatalogEntries(
      nativeTemplate(),
      NATIVE_OPENAI_MODELS,
      [],
      undefined,
      false,
      "default",
      new Set(),
      ["team"],
      new Set(),
      new Set(),
      { modelAutoCompactTokenLimits: { "gpt-5.6-sol": 120_000 } },
    );
    const bare = entries.find(entry => entry.slug === "gpt-5.6-sol");
    const account = entries.find(entry => entry.slug === "team/gpt-5.6-sol");

    expect(bare).toMatchObject({
      context_window: 272_000,
      max_context_window: 922_000,
      auto_compact_token_limit: 120_000,
    });
    expect(account).toMatchObject({
      context_window: 272_000,
      max_context_window: 922_000,
      auto_compact_token_limit: 120_000,
      easyproxy_catalog_kind: CODEX_ACCOUNT_BOUND_CATALOG_KIND,
    });
    expect(account?.context_window).toBe(bare?.context_window);
    expect(account?.max_context_window).toBe(bare?.max_context_window);
  });

  test("routed entries drop stale native max context with the template window (#992)", () => {
    const template = {
      ...nativeTemplate(),
      context_window: 272_000,
      max_context_window: 1_000_000,
    };
    const entries = buildCatalogEntries(template, [], [
      { provider: "local", id: "qwen3-coder" },
    ]);
    const routed = entries.find(e => e.slug === "local/qwen3-coder");

    expect(routed?.context_window).toBe(128_000);
    expect(routed?.max_context_window).toBe(128_000);
    expect(routed?.auto_compact_token_limit).toBe(115_200);
  });

  test("buildCatalogEntries preserves native bare GPT template fields", () => {
    const entries = buildCatalogEntries(nativeTemplate(), ["gpt-5.5"], []);
    const native = entries.find(e => e.slug === "gpt-5.5");

    expect(native).toBeDefined();
    expect(native).toHaveProperty("model_messages");
    expect(native?.tool_mode).toBe("code");
    // Default mode clears multi_agent_version on non-pinned natives (gpt-5.5
    // has no upstream pin — codex feature flag decides the surface).
    expect(native?.multi_agent_version).toBeUndefined();
    // Non-5.6 natives do not support responses-lite: the template may carry it from a
    // 5.6 entry, but deriveEntry strips it so codex-rs does not inject
    // reasoning.context: "all_turns" for models that reject it.
    expect(native?.use_responses_lite).toBeUndefined();
    // WebSocket + lite flags are stripped for non-5.6 natives.
    expect(native?.supports_websockets).toBeUndefined();
    expect(native?.web_search_tool_type).toBe("text_and_image");
    expect(native?.supports_search_tool).toBe(true);
    expect(native?.service_tier).toBe("priority");
    expect(native?.service_tiers).toEqual([{ id: "priority" }]);
  });

  test("buildCatalogEntries assigns code-only tools to routed fallback rows", () => {
    const rows = buildCatalogEntries(null, [], [
      { provider: "deepseek", id: "deepseek-v4-flash", owned_by: "deepseek" },
    ]);

    const routed = rows.find(row => row.slug === "deepseek/deepseek-v4-flash");
    expect(routed).toMatchObject({
      tool_mode: "code_mode_only",
      shell_type: "unified_exec",
      node_repl_disabled: false,
      node_repl_auto_review_required: false,
      include_plugin_usage_instructions: false,
      include_apps_usage_instructions: true,
    });
  });

  test("buildCatalogEntries preserves native tool mode on account-qualified rows", () => {
    const rows = buildCatalogEntries(
      nativeTemplate(),
      ["gpt-5.5"],
      [],
      undefined,
      false,
      "default",
      new Set(),
      ["team"],
    );

    expect(rows.find(row => row.slug === "gpt-5.5")?.tool_mode).toBe("code");
    expect(rows.find(row => row.slug === "team/gpt-5.5")?.tool_mode).toBe("code");
  });

  test("catalog sync keeps native OpenAI rows when adopted providers expose matching ids", () => {
    const native = {
      ...nativeTemplate(),
      base_instructions: "installed native instructions",
      genuine_marker: "installed-native",
    };
    // The second native is a surviving slug: a retired one would be dropped as an
    // unsupported native before this test could say anything about adoption.
    const nativeSol = {
      ...nativeTemplate(),
      slug: "gpt-5.6-sol",
      display_name: "gpt-5.6-sol",
      priority: 6,
    };
    const routedCursorRows = buildCatalogEntries(nativeTemplate(), [], [
      { provider: "cursor", id: "gpt-5.5", owned_by: "cursor" },
      { provider: "cursor", id: "gpt-5.6-sol", owned_by: "cursor" },
    ]);

    const merged = mergeCatalogEntriesForSync(
      [native, nativeSol, { slug: "cursor/old", visibility: "list" }],
      routedCursorRows,
      new Map([
        ["gpt-5.5", 9],
        ["gpt-5.6-sol", 10],
      ]),
      [],
      false,
      new Set(["gpt-5.5", "gpt-5.6-sol"]),
    );
    const slugs = merged.map(entry => entry.slug);

    expect(slugs).toContain("gpt-5.5");
    expect(slugs).toContain("gpt-5.6-sol");
    expect(slugs).toContain("cursor/gpt-5.5");
    expect(slugs).toContain("cursor/gpt-5.6-sol");
    expect(slugs).not.toContain("cursor/old");
    expect(merged.find(entry => entry.slug === "gpt-5.5")?.priority).toBe(9);
    expect(merged.find(entry => entry.slug === "gpt-5.5")?.base_instructions)
      .toBe("installed native instructions");
    expect(merged.find(entry => entry.slug === "gpt-5.5")?.genuine_marker)
      .toBe("installed-native");
    expect(merged.find(entry => entry.slug === "gpt-5.6-sol")?.priority).toBe(10);
  });

  test("buildCatalogEntries advertises supports_websockets only on explicit opt-in", () => {
    const goModels = [{ provider: "anthropic", id: "claude-sonnet-4-6", owned_by: "anthropic" }];

    const defaultOff = buildCatalogEntries(nativeTemplate(), ["gpt-5.5"], goModels);
    expect(defaultOff.find(e => e.slug === "gpt-5.5")).not.toHaveProperty("supports_websockets");
    expect(defaultOff.find(e => e.slug === "anthropic/claude-sonnet-4-6")).not.toHaveProperty("supports_websockets");

    const on = buildCatalogEntries(nativeTemplate(), ["gpt-5.5"], goModels, undefined, true);
    expect(on.find(e => e.slug === "gpt-5.5")?.supports_websockets).toBe(true);
    expect(on.find(e => e.slug === "anthropic/claude-sonnet-4-6")?.supports_websockets).toBe(true);

    const off = buildCatalogEntries(nativeTemplate(), ["gpt-5.5"], goModels, undefined, false);
    expect(off.find(e => e.slug === "gpt-5.5")).not.toHaveProperty("supports_websockets");
    expect(off.find(e => e.slug === "anthropic/claude-sonnet-4-6")).not.toHaveProperty("supports_websockets");
  });

  test("fallback routed entries keep hosted search metadata and deferred discovery", () => {
    const entries = buildCatalogEntries(null, [], [
      { provider: "local", id: "qwen3-coder" },
    ]);
    const routed = entries.find(e => e.slug === "local/qwen3-coder");

    expect(routed?.web_search_tool_type).toBe("text_and_image");
    expect(routed?.supports_search_tool).toBe(true);
  });

  test("liveModels false uses the explicit and retained union instead of another default without fetching", async () => {
    clearModelCache("static-provider");
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = (() => {
      fetchCalls += 1;
      throw new Error("fetch should not be called");
    }) as typeof fetch;
    try {
      const models = await gatherRoutedModels({
        providers: {
          "static-provider": {
            baseUrl: "https://example.invalid/v1",
            adapter: "openai-chat",
            authMode: "key",
            liveModels: false,
            models: ["alpha", "beta"],
            defaultModel: "unlisted-default",
            retainModels: ["beta", "retained", "retained"],
          },
        },
      });

      expect(fetchCalls).toBe(0);
      expect(models.map(m => `${m.provider}/${m.id}`)).toEqual([
        "static-provider/alpha",
        "static-provider/beta",
        "static-provider/retained",
      ]);
    } finally {
      globalThis.fetch = originalFetch;
      clearModelCache("static-provider");
    }
  });

  test("liveModels false uses the default model when no static list is configured", async () => {
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = (() => {
      fetchCalls += 1;
      throw new Error("fetch should not be called");
    }) as typeof fetch;
    try {
      const models = await gatherRoutedModels({
        providers: {
          "static-default": {
            baseUrl: "https://example.invalid/v1",
            adapter: "openai-chat",
            authMode: "key",
            liveModels: false,
            defaultModel: "only-model",
          },
        },
      });

      expect(fetchCalls).toBe(0);
      expect(models.map(m => `${m.provider}/${m.id}`)).toEqual([
        "static-default/only-model",
      ]);
    } finally {
      globalThis.fetch = originalFetch;
      clearModelCache("static-default");
    }
  });

  test.each([
    { label: "omitted", models: undefined },
    { label: "empty", models: [] as string[] },
  ])("static $label models deduplicate default and retain ids before either OAuth resolver", async ({ models: configuredModels }) => {
    const oauth = await import("../../src/oauth");
    const resolveToken = spyOn(oauth, "resolveModelsAuthToken")
      .mockRejectedValue(new Error("static catalogs must not resolve or refresh OAuth"));
    const resolveSnapshot = spyOn(oauth, "getValidAccessTokenSnapshot")
      .mockRejectedValue(new Error("static catalogs must not refresh Cloud Code Assist OAuth"));
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      throw new Error("static catalogs must not make a network request");
    }) as typeof fetch;
    try {
      for (const adapter of ["openai-chat", "google"] as const) {
        const provider = `static-oauth-${adapter}`;
        const outcomes: Array<{ provider: string; state: "authoritative" | "degraded" }> = [];
        const models = await gatherRoutedModels({
          providers: {
            [provider]: {
              adapter, baseUrl: "https://static-oauth.example.test/v1", authMode: "oauth",
              ...(adapter === "google" ? { googleMode: "cloud-code-assist" as const } : {}),
              liveModels: false,
              ...(configuredModels === undefined ? {} : { models: configuredModels }),
              defaultModel: "default-only",
              retainModels: ["retained", "default-only", "retained"],
            },
          },
        }, { providerModelOutcomes: outcomes });
        expect(models.map(model => `${model.provider}/${model.id}`))
          .toEqual([`${provider}/default-only`, `${provider}/retained`]);
        expect(outcomes).toEqual([{ provider, state: "authoritative" }]);
      }
      expect(resolveToken).not.toHaveBeenCalled();
      expect(resolveSnapshot).not.toHaveBeenCalled();
      expect(fetchCalls).toBe(0);
    } finally {
      resolveToken.mockRestore();
      resolveSnapshot.mockRestore();
    }
  });

  test("static empty models without a default or retained ids remain authoritatively empty", async () => {
    const provider = "static-empty-unregistered";
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      throw new Error("empty static catalogs must not make a network request");
    }) as typeof fetch;
    const outcomes: Array<{ provider: string; state: "authoritative" | "degraded" }> = [];
    const models = await gatherRoutedModels({
      providers: {
        [provider]: {
          adapter: "openai-chat", baseUrl: "https://static-empty.example.test/v1",
          authMode: "key", liveModels: false,
          models: [],
        },
      },
    }, { providerModelOutcomes: outcomes });
    expect(models).toEqual([]);
    expect(outcomes).toEqual([{ provider, state: "authoritative" }]);
    expect(fetchCalls).toBe(0);
  });

  test.each([false, true])("forward auth bypasses default/static seeds with liveModels=%s", async liveModels => {
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      throw new Error("forward model discovery must not request an upstream catalog");
    }) as typeof fetch;
    const config = withStubbedProviderFetch({ providers: {
      "forward-static-fixture": {
        adapter: "openai-responses", authMode: "forward" as const,
        baseUrl: "https://forward-static.example.test/v1", liveModels,
        models: [], defaultModel: "forward-default", retainModels: ["forward-retained"],
      },
    } });
    expect(await fetchProviderModels("forward-static-fixture", config.providers["forward-static-fixture"], 0)).toEqual([]);
    expect(fetchCalls).toBe(0);
  });

  test("successful empty live discovery never activates the default-only failure fallback", async () => {
    const provider = "live-empty-default";
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      return Response.json({ data: [] });
    }) as typeof fetch;
    const config = { providers: {
      [provider]: {
        adapter: "anthropic", baseUrl: "https://live-empty.example.test/v1",
        authMode: "key" as const, apiKey: "fixture-key", liveModels: true,
        defaultModel: "failure-fallback-only",
      },
    } };
    for (let read = 0; read < 2; read += 1) {
      const outcomes: Array<{ provider: string; state: "authoritative" | "degraded" }> = [];
      expect(await gatherRoutedModels(config, { providerModelOutcomes: outcomes })).toEqual([]);
      expect(outcomes).toEqual([{ provider, state: "authoritative" }]);
    }
    expect(fetchCalls).toBe(1);
    expect(getStaleCached(provider)).toEqual([]);
    expect(getProviderDiscoveryStatus(provider)).toEqual({ status: "ok" });
  });

  test("failed discovery falls back to defaultModel when no static models are configured (#308)", async () => {
    clearModelCache("anthropic-compatible-default");
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response("not found", { status: 404 })) as typeof fetch;
    try {
      const models = await gatherRoutedModels({
        providers: {
          "anthropic-compatible-default": {
            baseUrl: "https://example.invalid",
            adapter: "anthropic",
            authMode: "key",
            apiKey: "k",
            defaultModel: "claude-sonnet-5",
          },
        },
      });

      expect(models.map(model => `${model.provider}/${model.id}`)).toEqual([
        "anthropic-compatible-default/claude-sonnet-5",
      ]);
    } finally {
      globalThis.fetch = originalFetch;
      clearModelCache("anthropic-compatible-default");
    }
  });

  test("successful live discovery stays authoritative over the defaultModel fallback", async () => {
    clearModelCache("anthropic-compatible-live");
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(JSON.stringify({
      data: [{ id: "live-claude-model" }],
    }), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
    try {
      const models = await gatherRoutedModels({
        providers: {
          "anthropic-compatible-live": {
            baseUrl: "https://example.invalid",
            adapter: "anthropic",
            authMode: "key",
            apiKey: "k",
            defaultModel: "stale-default",
          },
        },
      });

      expect(models.map(model => model.id)).toEqual(["live-claude-model"]);
    } finally {
      globalThis.fetch = originalFetch;
      clearModelCache("anthropic-compatible-live");
    }
  });

});
