// Holds INV-WS-01 from structure/overview.md; keep the id here if this file is split or renamed.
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

describe("live model provenance (#448 custom-model misclassification)", () => {
  afterEach(() => { globalThis.fetch = originalFetch; clearModelCache(); });

  test("a non-empty discovery records how many rows it actually returned", async () => {
    clearModelCache();
    expect(await liveModelCountAfterDiscovery("prov-live", ["a", "b", "c"])).toBe(3);
  });

  test("a successful but empty discovery records zero, not 'never discovered'", async () => {
    clearModelCache();
    expect(await liveModelCountAfterDiscovery("prov-empty", [])).toBe(0);
  });

  test("a failed refresh keeps the last successful count so a stale catalog stays live-origin", async () => {
    clearModelCache();
    expect(await liveModelCountAfterDiscovery("prov-stale", ["a", "b"])).toBe(2);
    expect(await liveModelCountAfterDiscovery("prov-stale", "fail")).toBe(2);
  });
});

describe("combo catalog capability intersection", () => {

  test("imageInput disabled strips image even when every member supports it", () => {
    const visionMembers = [
      { provider: "a", id: "m1", contextWindow: 128_000, maxInputTokens: 100_000, inputModalities: ["text", "image"], reasoningEfforts: ["low"] },
      { provider: "b", id: "m2", contextWindow: 128_000, maxInputTokens: 100_000, inputModalities: ["text", "image"], reasoningEfforts: ["low"] },
    ];
    expect(deriveComboCatalogModel("text-only", normalizedCombo({ imageInput: "disabled" }), visionMembers))
      .toEqual(expect.objectContaining({ inputModalities: ["text"] }));
    expect(deriveComboCatalogModel("vision", normalizedCombo({ imageInput: "auto" }), visionMembers))
      .toEqual(expect.objectContaining({ inputModalities: expect.arrayContaining(["text", "image"]) }));
  });

  const memberA = {
    provider: "a",
    id: "m1",
    contextWindow: 200_000,
    maxInputTokens: 180_000,
    inputModalities: ["text", "image"],
    reasoningEfforts: ["low", "medium", "high"],
    parallelToolCalls: true,
  };
  const memberB = {
    provider: "b",
    id: "m2",
    contextWindow: 128_000,
    maxInputTokens: 100_000,
    inputModalities: ["text"],
    reasoningEfforts: ["low", "medium"],
    parallelToolCalls: false,
  };

  test("derives only capabilities common to every member", () => {
    const derived = deriveComboCatalogModel(
      "mixed",
      normalizedCombo({ defaultEffort: "high" }),
      [memberA, memberB],
    );

    expect(derived).toEqual({
      provider: "combo",
      id: "mixed",
      owned_by: "combo",
      contextWindow: 128_000,
      maxInputTokens: 100_000,
      autoCompactTokenLimit: 100_000,
      inputModalities: ["text"],
      reasoningEfforts: ["low", "medium"],
      defaultReasoningEffort: "medium",
    });
  });

  test("never advertises combo max-input or compaction above its smallest final window", () => {
    const derived = deriveComboCatalogModel("bounded", normalizedCombo(), [
      { provider: "a", id: "m1", contextWindow: 700_000, maxInputTokens: 922_000 },
      { provider: "b", id: "m2", contextWindow: 800_000, maxInputTokens: 900_000 },
    ]);
    expect(derived).toMatchObject({
      contextWindow: 700_000,
      maxInputTokens: 700_000,
      autoCompactTokenLimit: 630_000,
    });
  });

  test("combo output ceiling is the smallest known member ceiling and stays unknown if any member is unknown", () => {
    const known = deriveComboCatalogModel("known-output", normalizedCombo(), [
      { provider: "a", id: "m1", contextWindow: 128_000, maxOutputTokens: 64_000 },
      { provider: "b", id: "m2", contextWindow: 128_000, maxOutputTokens: 32_000 },
    ]);
    expect(known?.maxOutputTokens).toBe(32_000);

    const partial = deriveComboCatalogModel("partial-output", normalizedCombo(), [
      { provider: "a", id: "m1", contextWindow: 128_000, maxOutputTokens: 64_000 },
      { provider: "b", id: "m2", contextWindow: 128_000 },
    ]);
    expect(partial).not.toHaveProperty("maxOutputTokens");
  });

  test("handles vision, missing modalities, reasoning defaults, and parallel tools conservatively", () => {
    expect(deriveComboCatalogModel("vision", normalizedCombo({ defaultEffort: "low" }), [
      memberA,
      { ...memberB, inputModalities: ["image", "text"], reasoningEfforts: ["xhigh"], parallelToolCalls: true },
    ])).toEqual(expect.objectContaining({
      inputModalities: ["text", "image"],
      reasoningEfforts: [],
      parallelToolCalls: true,
    }));
    expect(deriveComboCatalogModel("unknown", normalizedCombo(), [
      memberA,
      { ...memberB, inputModalities: undefined },
    ])?.inputModalities).toEqual(["text"]);
    expect(deriveComboCatalogModel("high", normalizedCombo({ defaultEffort: "low" }), [
      { ...memberA, reasoningEfforts: ["high"] },
      { ...memberB, reasoningEfforts: ["high"] },
    ])?.defaultReasoningEffort).toBe("high");
    expect(deriveComboCatalogModel("common", normalizedCombo({ defaultEffort: "medium" }), [
      memberA,
      { ...memberB, reasoningEfforts: ["medium", "high"] },
    ])?.defaultReasoningEffort).toBe("medium");
  });

  test("treats undefined effort ladders as wildcards and empty ladders as restrictive", () => {
    // One recovered target with no ladder must not zero the advertised intersection.
    expect(deriveComboCatalogModel("wildcard", normalizedCombo({ defaultEffort: "medium" }), [
      memberA,
      { ...memberB, reasoningEfforts: undefined },
    ])).toEqual(expect.objectContaining({
      reasoningEfforts: ["low", "medium", "high"],
      defaultReasoningEffort: "medium",
    }));
    // Explicit empty ladder still constrains to nothing.
    const empty = deriveComboCatalogModel("empty", normalizedCombo({ defaultEffort: "medium" }), [
      memberA,
      { ...memberB, reasoningEfforts: [] },
    ]);
    expect(empty?.reasoningEfforts).toEqual([]);
    expect(empty).not.toHaveProperty("defaultReasoningEffort");
  });

  test("adaptive mode keeps the surviving ladder when a target advertises no effort control", () => {
    // The strict case above is the baseline: memberB's explicit [] empties the picker for
    // the whole combo. Adaptive is the opt-in that excludes it instead, so the effort
    // control stays usable for the siblings that do support tuning.
    const adaptive = deriveComboCatalogModel(
      "adaptive",
      normalizedCombo({ defaultEffort: "medium", reasoningEffortMode: "adaptive" }),
      [memberA, { ...memberB, reasoningEfforts: [] }],
    );
    expect(adaptive?.reasoningEfforts).toEqual(["low", "medium", "high"]);
    expect(adaptive?.defaultReasoningEffort).toBe("medium");

    // Adaptive only drops EMPTY ladders; non-empty ones still intersect normally.
    expect(deriveComboCatalogModel(
      "adaptive-intersect",
      normalizedCombo({ defaultEffort: "medium", reasoningEffortMode: "adaptive" }),
      [memberA, { ...memberB, reasoningEfforts: ["medium", "high"] }],
    )?.reasoningEfforts).toEqual(["medium", "high"]);

    // Every target empty under adaptive still yields no ladder — there is nothing to keep.
    expect(deriveComboCatalogModel(
      "adaptive-all-empty",
      normalizedCombo({ defaultEffort: "medium", reasoningEffortMode: "adaptive" }),
      [{ ...memberA, reasoningEfforts: [] }, { ...memberB, reasoningEfforts: [] }],
    )?.reasoningEfforts).toEqual([]);
  });

  test("fails closed for missing members, unknown context, duplicate targets, and empty modalities", () => {
    expect(deriveComboCatalogModel("missing", normalizedCombo(), [memberA])).toBeNull();
    expect(deriveComboCatalogModel("context", normalizedCombo(), [
      memberA,
      { ...memberB, contextWindow: undefined },
    ])).toBeNull();
    expect(deriveComboCatalogModel("modalities", normalizedCombo(), [
      { ...memberA, inputModalities: ["image"] },
      { ...memberB, inputModalities: ["text"] },
    ])).toBeNull();
    expect(deriveComboCatalogModel("duplicate", normalizedCombo({
      targets: [
        { provider: "a", model: "m1", weight: 1 },
        { provider: "a", model: "m1", weight: 1 },
      ],
    }), [memberA, memberA])).toBeNull();
  });

  test("omission diagnostics distinguish incomplete metadata from disjoint modalities (#516)", () => {
    const incompleteMembers = [memberA];
    expect(comboCatalogOmissionReason(normalizedCombo(), incompleteMembers)).toBe("incomplete_metadata");
    const incomplete = buildComboCatalogOmission("missing-meta", normalizedCombo(), incompleteMembers);
    expect(incomplete).toMatchObject({
      id: "missing-meta",
      reason: "incomplete_metadata",
    });
    expect(incomplete.message).toContain("member capabilities are incomplete");
    expect(incomplete.message).not.toContain("no common input modalities");

    const disjointMembers = [
      { ...memberA, inputModalities: ["image"] },
      { ...memberB, inputModalities: ["text"] },
    ];
    expect(comboCatalogOmissionReason(normalizedCombo(), disjointMembers)).toBe("incompatible_modalities");
    expect(deriveComboCatalogModel("disjoint", normalizedCombo(), disjointMembers)).toBeNull();
    const incompatible = buildComboCatalogOmission("disjoint", normalizedCombo(), disjointMembers);
    expect(incompatible).toMatchObject({
      id: "disjoint",
      reason: "incompatible_modalities",
      targets: ["a/m1", "b/m2"],
    });
    expect(incompatible.message).toContain("no common input modalities");
    expect(incompatible.message).not.toContain("member capabilities are incomplete");
  });

  test("requires member identity to follow target order", () => {
    const reversed = normalizedCombo({ targets: [...normalizedCombo().targets].reverse() });
    expect(deriveComboCatalogModel("ordered", reversed, [memberB, memberA]))
      .toEqual(expect.objectContaining({ contextWindow: 128_000 }));
    expect(deriveComboCatalogModel("mismatch", reversed, [memberA, memberB])).toBeNull();
  });

  test("preserves exact combo ladders and modalities through template, fallback, and sync", () => {
    const model = deriveComboCatalogModel("mixed", normalizedCombo(), [memberA, memberB])!;
    const exact = new Set(["combo/mixed"]);
    for (const template of [nativeTemplate(), null]) {
      const row = buildCatalogEntries(template, [], [model], undefined, false, "default", exact)
        .find(entry => entry.slug === "combo/mixed");
      expect((row?.supported_reasoning_levels as Array<{ effort: string }>).map(level => level.effort))
        .toEqual(["low", "medium"]);
      expect(row?.default_reasoning_level).toBe("medium");
      expect(row?.input_modalities).toEqual(["text"]);
    }

    const built = buildCatalogEntries(nativeTemplate(), [], [model], undefined, false, "default", exact);
    const merged = mergeCatalogEntriesForSync(
      [], built, new Map(), [], false, new Set(), nativeTemplate(), new Set(),
      new Set(["combo"]), "default", exact, false,
    );
    const row = merged.find(entry => entry.slug === "combo/mixed");
    expect((row?.supported_reasoning_levels as Array<{ effort: string }>).map(level => level.effort))
      .toEqual(["low", "medium"]);
    expect(row?.input_modalities).toEqual(["text"]);
    expect(row?.owned_by).toBe("combo");
  });

  test("treats bare and slashed combo aliases as routed catalog rows", () => {
    for (const alias of ["deepseek-v4-flash", "vendor/deepseek-v4-flash"]) {
      const model = deriveComboCatalogModel(
        "mixed",
        normalizedCombo({ alias }),
        [memberA, memberB],
      )!;
      const row = buildCatalogEntries(nativeTemplate(), [], [model], undefined, false, "default", new Set([alias]))[0]!;

      expect(row.slug).toBe(alias);
      expect(row.display_name).toBe(alias);
      expect(row.owned_by).toBe("combo");
      expect(row.base_instructions).toContain(NEUTRAL_IDENTITY_LINE);
      expect(row).not.toHaveProperty("model_messages");
      expect(row.tool_mode).toBe("code_mode_only");
      expect(row.web_search_tool_type).toBe("text_and_image");
      expect(row.supports_search_tool).toBe(true);
    }
  });

  test("provider allowlists do not remove a current slashed combo alias", () => {
    const row = (slug: string, ownedBy: string, sourceProvider = ownedBy) => ({
      ...nativeTemplate(),
      slug,
      owned_by: ownedBy,
      description: `Routed via easyproxy → ${sourceProvider} (${ownedBy}).`,
      input_modalities: ["text"],
    });
    const merged = mergeObservedForTest({
      catalogModels: [row("vendor/persisted", "combo")],
      routedEntries: [
        row("vendor/flash", "combo"),
        row("vendor/allowed", "vendor"),
        row("vendor/blocked", "vendor"),
        row("vendor/spoofed", "combo", "vendor"),
        row("vendor/stale", "combo"),
      ],
      selectedModelsByProvider: new Map([["vendor", new Set(["allowed"])]]),
      gatheredProviderNames: new Set(["vendor"]),
      degradedProviderNames: new Set(["vendor"]),
      exactComboSlugs: new Set([
        "vendor/flash",
        "vendor/persisted",
        "vendor/spoofed",
      ]),
      hasPhysicalComboProvider: true,
    });

    expect(merged.map(entry => entry.slug)).toContain("vendor/flash");
    expect(merged.map(entry => entry.slug)).toContain("vendor/allowed");
    expect(merged.map(entry => entry.slug)).not.toContain("vendor/blocked");
    expect(merged.map(entry => entry.slug)).not.toContain("vendor/spoofed");
    expect(merged.map(entry => entry.slug)).not.toContain("vendor/persisted");
    expect(merged.map(entry => entry.slug)).not.toContain("vendor/stale");
  });

  test("an empty routed gather preserves a configured native-alias row from disk", () => {
    const alias = "gpt-5.6-sol";
    const exact = new Set([alias]);
    const model = deriveComboCatalogModel(
      "nova-sol",
      normalizedCombo({
        alias,
        nativeAlias: true,
        displayName: "Nova1 - Sol",
      }),
      [memberA, memberB],
    )!;
    const existing = buildCatalogEntries(
      nativeTemplate(),
      [alias],
      [model],
      undefined,
      false,
      "default",
      exact,
    ).find(entry => entry.slug === alias)!;
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const merged = mergeCatalogEntriesForSync(
        [existing],
        [],
        new Map(),
        [],
        false,
        new Set(),
        nativeTemplate(),
        new Set(),
        new Set(["a", "b"]),
        "default",
        exact,
        false,
        true,
        [],
        new Set(),
        new Set([alias]),
      );

      expect(merged.filter(entry => entry.slug === alias)).toHaveLength(1);
      expect(merged.find(entry => entry.slug === alias)).toMatchObject({
        display_name: "Nova1 - Sol",
        owned_by: "combo",
        easyproxy_catalog_kind: CODEX_NATIVE_ALIAS_CATALOG_KIND,
      });
      expect(warning).not.toHaveBeenCalled();
    } finally {
      warning.mockRestore();
    }
  });

  test("preserves exact combo capabilities under an alias", () => {
    const alias = "deepseek-v4-flash";
    const model = deriveComboCatalogModel(
      "mixed",
      normalizedCombo({ alias }),
      [memberA, memberB],
    )!;
    const row = buildCatalogEntries(null, [], [model], undefined, false, "default", new Set([alias]))[0]!;

    expect((row.supported_reasoning_levels as Array<{ effort: string }>).map(level => level.effort))
      .toEqual(["low", "medium"]);
    expect(row.input_modalities).toEqual(["text"]);
  });

  test("restores a non-OpenAI catalog row after its shadowing combo alias is renamed or deleted", () => {
    const alias = "deepseek/deepseek-chat";
    const provider = { provider: "deepseek", id: "deepseek-chat", owned_by: "deepseek" };
    const comboFor = (publicAlias: string) => deriveComboCatalogModel(
      "mixed",
      normalizedCombo({ alias: publicAlias }),
      [memberA, memberB],
    )!;
    const rowsFor = (comboAlias?: string) => buildCatalogEntries(
      nativeTemplate(),
      [],
      comboAlias ? [provider, comboFor(comboAlias)] : [provider],
      undefined,
      false,
      "default",
      comboAlias ? new Set([comboAlias]) : new Set(),
    );
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const collided = rowsFor(alias);
      expect(collided.filter(row => row.slug === alias)).toHaveLength(1);
      expect(collided.find(row => row.slug === alias)?.owned_by).toBe("combo");
      expect(warn).toHaveBeenCalledTimes(1);

      const renamed = rowsFor("fast-chat");
      expect(renamed.find(row => row.slug === alias)).toMatchObject({
        slug: alias,
        description: expect.stringContaining("deepseek"),
      });
      expect(renamed.find(row => row.slug === alias)?.owned_by).not.toBe("combo");
      expect(renamed.find(row => row.slug === "fast-chat")?.owned_by).toBe("combo");

      const deleted = rowsFor();
      expect(deleted.filter(row => row.slug === alias)).toHaveLength(1);
      expect(deleted.find(row => row.slug === alias)).toMatchObject({
        slug: alias,
        description: expect.stringContaining("deepseek"),
      });
      expect(deleted.find(row => row.slug === alias)?.owned_by).not.toBe("combo");

      rowsFor(alias);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  test("removes stale combo alias rows after removal or rename", () => {
    for (const slug of ["deepseek-v4-flash", "vendor/deepseek-v4-flash"]) {
      const stale = {
        slug,
        owned_by: "combo",
        input_modalities: ["text"],
        supported_reasoning_levels: [{ effort: "low" }],
      };
      const merged = mergeCatalogEntriesForSync(
        [stale], [], new Map(), [], false, new Set(), null, new Set(), new Set(),
        "default", new Set(), false,
      );
      expect(merged.some(entry => entry.slug === slug)).toBe(false);
    }
  });

  test("filters aliased combos by public or canonical disabled model ids", () => {
    const combo = deriveComboCatalogModel(
      "mixed",
      normalizedCombo({ alias: "deepseek-v4-flash" }),
      [memberA, memberB],
    )!;
    const provider = { provider: "vendor", id: "deepseek-v4-flash" };
    const config = (disabledModels: string[]) => ({
      disabledModels,
      providers: { vendor: {}, combo: {} },
    });

    expect(filterCatalogVisibleModels([combo, provider], config(["deepseek-v4-flash"])))
      .toEqual([provider]);
    expect(filterCatalogVisibleModels([combo, provider], config(["combo/mixed"])))
      .toEqual([provider]);
    expect(filterCatalogVisibleModels([provider], config(["deepseek-v4-flash"])))
      .toEqual([provider]);
    expect(filterCatalogVisibleModels([provider], config(["vendor/deepseek-v4-flash"])))
      .toEqual([]);
  });

  test("filters dashboard-hidden provider models before catalog sync", () => {
    const models = [
      { provider: "vendor", id: "visible-model" },
      { provider: "vendor", id: "hidden-model" },
    ];

    expect(filterCatalogVisibleModels(models, {
      disabledModels: ["vendor/hidden-model"],
      providers: { vendor: {} },
    })).toEqual([{ provider: "vendor", id: "visible-model" }]);
  });

  test("repairs a provider row after its shadowing combo alias is disabled", () => {
    const alias = "vendor/deepseek-v4-flash";
    const combo = deriveComboCatalogModel(
      "mixed",
      normalizedCombo({ alias }),
      [memberA, memberB],
    )!;
    const provider = {
      provider: "vendor",
      id: "deepseek-v4-flash",
      reasoningEfforts: ["low", "medium"],
    };
    const config = {
      combos: {
        mixed: { alias, targets: [{ provider: "a", model: "m1" }] },
      },
      disabledModels: ["combo/mixed"],
      providers: { vendor: {}, combo: {} },
    };

    const visible = filterCatalogVisibleModels([provider, combo], config);
    const rows = buildCatalogEntries(
      nativeTemplate(),
      [],
      visible,
      undefined,
      false,
      "default",
      exactComboCatalogSlugs(config),
    );
    const levels = (rows.find(row => row.slug === alias)?.supported_reasoning_levels ?? []) as Array<{ effort: string }>;
    const efforts = levels.map(level => level.effort);

    expect(visible).toEqual([provider]);
    expect(exactComboCatalogSlugs(config)).toEqual(new Set());
    expect(efforts).toEqual(["low", "medium", "max", "ultra"]);
  });

  test("never repairs an exact combo with an empty modality intersection", () => {
    const exact = new Set(["combo/hidden"]);
    const derived = deriveComboCatalogModel("hidden", normalizedCombo(), [
      { ...memberA, inputModalities: ["image"] },
      { ...memberB, inputModalities: ["text"] },
    ]);
    expect(derived).toBeNull();
    const productionBuild = buildCatalogEntries(
      nativeTemplate(),
      [],
      derived ? [derived] : [],
      undefined,
      false,
      "default",
      exact,
    );
    expect(productionBuild.some(entry => entry.slug === "combo/hidden")).toBe(false);

    const malformed = {
      provider: "combo",
      id: "hidden",
      contextWindow: 128_000,
      inputModalities: [],
      reasoningEfforts: ["low"],
    };
    const built = buildCatalogEntries(null, [], [malformed], undefined, false, "default", exact);
    const merged = mergeCatalogEntriesForSync(
      [], built, new Map(), [], false, new Set(), null, new Set(), new Set(["combo"]),
      "default", exact, false,
    );
    expect(merged.some(entry => entry.slug === "combo/hidden")).toBe(false);
  });

  test("an inadmissible combo alias cannot suppress an existing catalog row", () => {
    for (const [slug, owner] of [
      ["user-native", "user"],
      ["vendor/model", "user"],
      ["unowned/model", undefined],
    ] as const) {
      const existing = {
        ...nativeTemplate(),
        slug,
        display_name: "User catalog row",
        ...(owner === undefined ? {} : { owned_by: owner }),
      };
      const malformedCombo = {
        ...nativeTemplate(),
        slug,
        display_name: slug,
        owned_by: "combo",
        input_modalities: [],
      };
      const merged = mergeCatalogEntriesForSync(
        [existing], [malformedCombo], new Map(), [], false, new Set(), nativeTemplate(), new Set(),
        new Set(["combo"]), "default", new Set([slug]), false,
      );

      const surviving = merged.filter(entry => entry.slug === slug);
      expect(surviving).toEqual([expect.objectContaining({ display_name: "User catalog row" })]);
      if (slug.includes("/")) expect(surviving[0]?.input_modalities).toEqual(["text"]);
    }
  });

  test("a provider row sharing an omitted combo alias keeps ordinary routed normalization", () => {
    const entries = buildCatalogEntries(
      nativeTemplate(),
      [],
      [{ provider: "vendor", id: "model" }],
      undefined,
      false,
      "default",
      new Set(["vendor/model"]),
    );

    expect(entries.find(entry => entry.slug === "vendor/model")).toMatchObject({
      input_modalities: ["text"],
      supports_parallel_tool_calls: false,
    });
  });

  test("a removed bare combo alias restores the pristine row it shadowed", () => {
    const slug = "user-native";
    const pristine = {
      ...nativeTemplate(),
      slug,
      display_name: "User catalog row",
      owned_by: "user",
      user_marker: "pristine",
    };
    const combo = {
      ...nativeTemplate(),
      slug,
      display_name: slug,
      owned_by: "combo",
      input_modalities: ["text"],
    };
    const shadowed = mergeObservedForTest({
      catalogModels: [pristine],
      baselineCatalogModels: [pristine],
      routedEntries: [combo],
      gatheredProviderNames: new Set(["combo"]),
      exactComboSlugs: new Set([slug]),
    });
    expect(shadowed.filter(entry => entry.slug === slug)).toEqual([
      expect.objectContaining({ owned_by: "combo" }),
    ]);

    const restored = mergeObservedForTest({
      catalogModels: shadowed,
      baselineCatalogModels: [pristine],
      routedEntries: [],
    });
    expect(restored.filter(entry => entry.slug === slug)).toEqual([
      expect.objectContaining({
        display_name: "User catalog row",
        owned_by: "user",
        user_marker: "pristine",
      }),
    ]);
  });

  test("a removed slashed combo alias restores its pristine foreign row", () => {
    const slug = "vendor/model";
    const pristine = {
      ...nativeTemplate(),
      slug,
      display_name: "Foreign catalog row",
      foreign_marker: "pristine",
    };
    const combo = {
      ...nativeTemplate(),
      slug,
      owned_by: "combo",
      input_modalities: ["text"],
    };
    const shadowed = mergeObservedForTest({
      catalogModels: [pristine],
      baselineCatalogModels: [pristine],
      routedEntries: [combo],
      exactComboSlugs: new Set([slug]),
    });
    expect(shadowed.filter(entry => entry.slug === slug)).toEqual([
      expect.objectContaining({ owned_by: "combo" }),
    ]);

    const restored = mergeObservedForTest({
      catalogModels: shadowed,
      baselineCatalogModels: [pristine],
      routedEntries: [],
    });
    expect(restored.filter(entry => entry.slug === slug)).toEqual([
      expect.objectContaining({
        display_name: "Foreign catalog row",
        foreign_marker: "pristine",
      }),
    ]);
  });

  test("a combo cannot shadow an irreplaceable catalog row without a pristine restore point", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      for (const [slug, owner, gatheredProviders, degradedProviders] of [
        ["user-native-no-backup", "user", new Set(["target"]), new Set<string>()],
        ["vendor/model-no-backup", undefined, new Set(["target"]), new Set<string>()],
        ["offline/model-no-backup", undefined, new Set(["offline"]), new Set(["offline"])],
      ] as const) {
        const existing = {
          ...nativeTemplate(),
          slug,
          display_name: "Irreplaceable user catalog row",
          ...(owner === undefined ? {} : { owned_by: owner }),
        };
        const combo = {
          ...nativeTemplate(),
          slug,
          display_name: slug,
          owned_by: "combo",
          input_modalities: ["text"],
        };
        const merged = mergeObservedForTest({
          catalogModels: [existing],
          routedEntries: [combo],
          gatheredProviderNames: gatheredProviders,
          degradedProviderNames: degradedProviders,
          exactComboSlugs: new Set([slug]),
        });

        expect(merged.filter(entry => entry.slug === slug)).toEqual([
          expect.objectContaining({ display_name: "Irreplaceable user catalog row" }),
        ]);
      }
      expect(warn.mock.calls.filter(call => String(call[0]).includes("no pristine backup")))
        .toHaveLength(3);
    } finally {
      warn.mockRestore();
    }
  });

  test("the legacy merge wrapper does not infer provider authority from a slashed combo alias", () => {
    const slug = "vendor/model-without-backup";
    const existing = {
      ...nativeTemplate(),
      slug,
      display_name: "Foreign catalog row",
      user_marker: "keep",
    };
    const combo = {
      ...nativeTemplate(),
      slug,
      display_name: slug,
      owned_by: "combo",
      input_modalities: ["text"],
    };
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const shadowAttempt = mergeCatalogEntriesForSync(
        [existing], [combo], new Map(), [], false, new Set(), nativeTemplate(), new Set(),
        undefined, "default", new Set([slug]), false,
      );
      expect(shadowAttempt.filter(entry => entry.slug === slug)).toEqual([
        expect.objectContaining({
          display_name: "Foreign catalog row",
          user_marker: "keep",
        }),
      ]);
      expect(shadowAttempt.find(entry => entry.slug === slug)?.owned_by).not.toBe("combo");

      const afterRemoval = mergeCatalogEntriesForSync(
        shadowAttempt, [], new Map(), [], false,
      );
      expect(afterRemoval.filter(entry => entry.slug === slug)).toEqual([
        expect.objectContaining({
          display_name: "Foreign catalog row",
          user_marker: "keep",
        }),
      ]);
    } finally {
      warn.mockRestore();
    }
  });

  test("an authoritative configured namespace remains replaceable by a combo alias", () => {
    const slug = "vendor/authoritative-model";
    const existing = {
      ...nativeTemplate(),
      slug,
      display_name: "Old foreign-shaped row",
    };
    const combo = {
      ...nativeTemplate(),
      slug,
      owned_by: "combo",
      input_modalities: ["text"],
    };
    const merged = mergeObservedForTest({
      catalogModels: [existing],
      routedEntries: [combo],
      gatheredProviderNames: new Set(["vendor"]),
      exactComboSlugs: new Set([slug]),
    });

    expect(merged.filter(entry => entry.slug === slug)).toEqual([
      expect.objectContaining({ owned_by: "combo" }),
    ]);
  });

  test("generated provider and custom rows do not masquerade as irreplaceable combo shadows", () => {
    const slug = "managed/model";
    const combo = {
      ...nativeTemplate(),
      slug,
      owned_by: "combo",
      input_modalities: ["text"],
    };
    for (const generated of [
      {
        ...nativeTemplate(),
        slug,
        description: "Routed via easyproxy → managed/model (managed).",
      },
      {
        ...nativeTemplate(),
        slug,
        easyproxy_catalog_kind: CODEX_CUSTOM_MODEL_CATALOG_KIND,
      },
    ]) {
      const merged = mergeObservedForTest({
        catalogModels: [generated],
        routedEntries: [combo],
        gatheredProviderNames: new Set(["managed"]),
        exactComboSlugs: new Set([slug]),
      });

      expect(merged.filter(entry => entry.slug === slug)).toEqual([
        expect.objectContaining({ owned_by: "combo" }),
      ]);
    }
  });

  test("a fresh account row wins without a false unrestorable-shadow warning", () => {
    const slug = "team/gpt-5.5";
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const account = {
        ...nativeTemplate(),
        slug,
        easyproxy_catalog_kind: CODEX_ACCOUNT_BOUND_CATALOG_KIND,
      };
      const combo = {
        ...nativeTemplate(),
        slug,
        owned_by: "combo",
        input_modalities: ["text"],
      };
      const merged = mergeObservedForTest({
        catalogModels: [{ ...nativeTemplate(), slug, display_name: "Old foreign row" }],
        routedEntries: [combo],
        exactComboSlugs: new Set([slug]),
        accountBoundEntries: [account],
      });

      expect(merged.filter(entry => entry.slug === slug)).toEqual([
        expect.objectContaining({ easyproxy_catalog_kind: CODEX_ACCOUNT_BOUND_CATALOG_KIND }),
      ]);
      expect(warn.mock.calls.some(call => String(call[0]).includes("no pristine backup"))).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });

  test("unrestorable-shadow warnings dedupe equivalent slugs, reset, and stay caller-owned", () => {
    resetCatalogRuntimeStateForTests();
    const rawSlug = "foreign/org/model";
    const encodedSlug = "foreign/org-model";
    const existing = { ...nativeTemplate(), slug: rawSlug, display_name: "Foreign row" };
    const combo = {
      ...nativeTemplate(),
      slug: encodedSlug,
      owned_by: "combo",
      input_modalities: ["text"],
    };
    const input = {
      catalogModels: [existing],
      routedEntries: [combo],
      exactComboSlugs: new Set([encodedSlug]),
    };
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      mergeObservedForTest({
        ...input,
        policy: { ...CANONICAL_NATIVE_CATALOG_CONTENT_POLICY, warningPolicy: "suppress" },
      });
      expect(warn).not.toHaveBeenCalled();

      mergeObservedForTest(input);
      mergeObservedForTest({
        ...input,
        catalogModels: [{ ...existing, slug: encodedSlug }],
      });
      expect(warn.mock.calls.filter(call => String(call[0]).includes("no pristine backup")))
        .toHaveLength(1);

      resetCatalogRuntimeStateForTests();
      mergeObservedForTest(input);
      expect(warn.mock.calls.filter(call => String(call[0]).includes("no pristine backup")))
        .toHaveLength(2);
    } finally {
      warn.mockRestore();
    }
  });

  test("uses config identity for physical preservation and stale virtual cleanup", () => {
    const physical = {
      slug: "combo/model",
      supported_reasoning_levels: [{ effort: "low" }],
      input_modalities: ["text"],
    };
    const preserved = mergeObservedForTest({
      catalogModels: [physical],
      routedEntries: [],
      template: null,
      gatheredProviderNames: new Set(["combo"]),
      degradedProviderNames: new Set(["combo"]),
      hasPhysicalComboProvider: true,
    }).find(entry => entry.slug === "combo/model");
    expect(preserved).toBeDefined();
    expect((preserved?.supported_reasoning_levels as Array<{ effort: string }>).map(level => level.effort))
      .toEqual(["low", "max"]);

    const stale = { ...physical, slug: "combo/deleted" };
    expect(mergeCatalogEntriesForSync(
      [stale], [], new Map(), [], false, new Set(), null, new Set(), new Set(),
      "default", new Set(), false,
    ).some(entry => entry.slug === "combo/deleted")).toBe(false);
    expect(mergeCatalogEntriesForSync(
      [stale], [], new Map(), [], false, new Set(), null, new Set(), new Set(),
      "default", new Set(["combo/deleted"]), false,
    ).some(entry => entry.slug === "combo/deleted")).toBe(false);
  });

  test("gathers sorted rows, filters disabled combos, and deduplicates redacted warnings until reset", async () => {
    const warningSentinel = ["sk", "warning-secret-123456"].join("-");
    const config: EpxConfig = {
      port: 10100,
      defaultProvider: "a",
      providers: {
        a: { adapter: "openai-chat", baseUrl: "https://a.example/v1", liveModels: false, models: ["m1"], modelContextWindows: { m1: 200_000 }, modelAutoCompactTokenLimits: { m1: 150_000 } },
        b: { adapter: "openai-chat", baseUrl: "https://b.example/v1", liveModels: false, models: ["m2"], modelContextWindows: { m2: 128_000 }, modelAutoCompactTokenLimits: { m2: 80_000 } },
      },
      combos: {
        mixed: { targets: [{ provider: "a", model: "m1" }, { provider: "b", model: "m2" }] },
        // Unknown provider (not just unlisted model) — synthesis cannot invent a member,
        // and the secret in the model id must still be redacted in the omission warning.
        hidden: { targets: [{ provider: warningSentinel, model: "m1" }] },
      },
      disabledModels: ["combo/mixed"],
    };
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const first = await gatherRoutedModels(config);
      const second = await gatherRoutedModels(config);
      expect(first.map(model => `${model.provider}/${model.id}`)).toEqual([
        "a/m1", "b/m2", "combo/mixed",
      ]);
      expect(first.find(model => model.provider === "combo" && model.id === "mixed"))
        .toMatchObject({ contextWindow: 128_000, maxInputTokens: 128_000, autoCompactTokenLimit: 80_000 });
      expect(buildCatalogEntries(nativeTemplate(), [], first)
        .find(entry => entry.slug === "combo/mixed")).toMatchObject({
        context_window: 128_000,
        max_context_window: 128_000,
        auto_compact_token_limit: 80_000,
      });
      expect(filterCatalogVisibleModels(first, config).some(model => model.id === "mixed")).toBe(false);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toContain("[REDACTED]");
      expect(String(warn.mock.calls[0]?.[0])).not.toContain(warningSentinel);
      expect(second).toEqual(first);
      const { getLastComboCatalogOmissions } = await import("../../src/codex/catalog");
      const hidden = getLastComboCatalogOmissions().find(item => item.id === "hidden");
      expect(hidden).toMatchObject({
        id: "hidden",
        reason: "incomplete_metadata",
      });
      expect(hidden?.message).toContain("member capabilities are incomplete");
      expect(hidden?.message).toContain("[REDACTED]");

      resetCatalogRuntimeStateForTests();
      await gatherRoutedModels(config);
      expect(warn).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
    }
  }, 15_000);

  test("gather warns about disjoint modalities without calling them incomplete (#516)", async () => {
    const config: EpxConfig = {
      port: 10100,
      defaultProvider: "a",
      providers: {
        a: {
          adapter: "openai-chat",
          baseUrl: "https://a.example/v1",
          liveModels: false,
          models: ["m1"],
          modelContextWindows: { m1: 200_000 },
          modelInputModalities: { m1: ["image"] },
        },
        b: {
          adapter: "openai-chat",
          baseUrl: "https://b.example/v1",
          liveModels: false,
          models: ["m2"],
          modelContextWindows: { m2: 128_000 },
          // No declaration: text-only by catalog default, NOT sidecar-covered. A declared
          // text-only member would widen to image (isModelTextOnly parity) and the pair
          // would no longer be disjoint.
        },
      },
      combos: {
        disjoint: { targets: [{ provider: "a", model: "m1" }, { provider: "b", model: "m2" }] },
      },
    };
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      resetCatalogRuntimeStateForTests();
      const models = await gatherRoutedModels(config);
      expect(models.some(model => model.provider === "combo" && model.id === "disjoint")).toBe(false);
      const { getLastComboCatalogOmissions } = await import("../../src/codex/catalog");
      const omission = getLastComboCatalogOmissions().find(item => item.id === "disjoint");
      expect(omission).toMatchObject({
        id: "disjoint",
        reason: "incompatible_modalities",
      });
      expect(omission?.message).toContain("no common input modalities");
      expect(omission?.message).not.toContain("member capabilities are incomplete");
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toContain("no common input modalities");
      expect(String(warn.mock.calls[0]?.[0])).not.toContain("member capabilities are incomplete");
    } finally {
      warn.mockRestore();
    }
  }, 15_000);

  test("native aliases use native capability fallbacks when discovery returns only an id", async () => {
    const config: EpxConfig = {
      port: 10100,
      defaultProvider: "Nova1",
      providers: {
        Nova1: {
          adapter: "openai-chat",
          baseUrl: "https://nova.example/v1",
          liveModels: false,
          models: ["codex/gpt-5.6-sol", "codex/gpt-5.5"],
        },
      },
      combos: {
        "nova-sol": {
          alias: "gpt-5.6-sol",
          nativeAlias: true,
          displayName: "Nova1 - codex-gpt-5.6-sol",
          targets: [{ provider: "Nova1", model: "codex/gpt-5.6-sol" }],
        },
        // gpt-5.5 stands in for the retired gpt-5.4-mini here: same pinned shape
        // (272k window, low..xhigh, default medium), and it is still a native, so
        // the alias has real capabilities to fall back to.
        "nova-old-ladder": {
          alias: "gpt-5.5",
          nativeAlias: true,
          displayName: "Nova1 - codex-gpt-5.5",
          targets: [{ provider: "Nova1", model: "codex/gpt-5.5" }],
        },
      },
    };

    const rows = await gatherRoutedModels(config);
    expect(rows.find(row => row.provider === "combo" && row.id === "nova-sol")).toMatchObject({
      alias: "gpt-5.6-sol",
      nativeAlias: true,
      contextWindow: 272_000,
      maxInputTokens: 272_000,
      inputModalities: ["text", "image"],
      reasoningEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
      defaultReasoningEffort: "low",
    });
    expect(rows.find(row => row.provider === "combo" && row.id === "nova-old-ladder")).toMatchObject({
      alias: "gpt-5.5",
      nativeAlias: true,
      contextWindow: 272_000,
      maxInputTokens: 272_000,
      inputModalities: ["text", "image"],
      reasoningEfforts: ["low", "medium", "high", "xhigh"],
      defaultReasoningEffort: "medium",
    });
  });

  test("Astra native alias carries opt-in and cap through its max-input fallback", async () => {
    for (const [wide, cap, expected] of [[false, undefined, 272_000], [true, undefined, 872_000], [true, 500_000, 500_000]] as const) {
      const config: EpxConfig = {
        port: 10100, defaultProvider: "unknown",
        providers: { unknown: { adapter: "openai-chat", baseUrl: "https://unknown.example/v1", liveModels: false, models: ["unknown-model"] } },
        ...(wide ? { providerContextCaps: { openai: cap ?? 922_000 } } : {}),
        combos: { astra: { alias: "gpt-6-astra", nativeAlias: true, targets: [{ provider: "unknown", model: "unknown-model" }] } },
      };
      const rows = await gatherRoutedModels(config);
      expect(rows.find(row => row.provider === "combo" && row.id === "astra")).toMatchObject({
        contextWindow: expected, maxInputTokens: expected, autoCompactTokenLimit: expected * 0.9,
      });
      config.providers.unknown!.modelContextWindows = { "unknown-model": 100_000 };
      config.providers.unknown!.modelMaxInputTokens = { "unknown-model": 80_000 };
      const explicit = await gatherRoutedModels(config);
      expect(explicit.find(row => row.provider === "combo" && row.id === "astra")).toMatchObject({
        contextWindow: 100_000, maxInputTokens: 80_000, autoCompactTokenLimit: 80_000,
      });
    }
  });

  test("a bare native disable does not starve a combo targeting that native model", async () => {
    const alias = "gpt-5.6-sol";
    const config: EpxConfig = {
      port: 10100,
      defaultProvider: "openai",
      providers: {
        openai: {
          adapter: "openai-responses",
          baseUrl: "https://chatgpt.com/backend-api/codex",
          authMode: "forward",
          codexAccountMode: "direct",
          liveModels: false,
          models: [],
        },
      },
      disabledModels: [alias],
      combos: {
        native: {
          alias,
          nativeAlias: true,
          displayName: "Native fallback",
          targets: [{ provider: "openai", model: alias }],
        },
      },
    };
    const rows = await gatherRoutedModels(config);
    expect(rows.find(row => row.provider === "combo" && row.id === "native")).toMatchObject({
      alias,
      nativeAlias: true,
    });
  });

  test("native aliases preserve explicit target capability limits", async () => {
    const config: EpxConfig = {
      port: 10100,
      defaultProvider: "Nova1",
      providerContextCaps: { Nova1: 350_000 },
      providers: {
        Nova1: {
          adapter: "openai-chat",
          baseUrl: "https://nova.example/v1",
          liveModels: false,
          models: ["codex/gpt-5.6-sol"],
          modelContextWindows: { "codex/gpt-5.6-sol": 128_000 },
          modelMaxInputTokens: { "codex/gpt-5.6-sol": 100_000 },
          modelInputModalities: { "codex/gpt-5.6-sol": ["text"] },
          modelReasoningEfforts: { "codex/gpt-5.6-sol": ["high"] },
        },
      },
      combos: {
        "nova-sol": {
          alias: "gpt-5.6-sol",
          nativeAlias: true,
          displayName: "Nova1 - codex-gpt-5.6-sol",
          targets: [{ provider: "Nova1", model: "codex/gpt-5.6-sol" }],
        },
      },
    };

    const rows = await gatherRoutedModels(config);
    expect(rows.find(row => row.provider === "combo" && row.id === "nova-sol")).toMatchObject({
      contextWindow: 128_000,
      contextCapped: false,
      maxInputTokens: 100_000,
      // The text-only modelInputModalities declaration is sidecar-covered at runtime
      // (isModelTextOnly), so the combo advertises image input like its member does.
      inputModalities: ["text", "image"],
      reasoningEfforts: ["high"],
    });
    expect(rows.find(row => row.provider === "combo" && row.id === "nova-sol"))
      .not.toHaveProperty("defaultReasoningEffort");
  });

  test("native aliases apply provider caps to explicit target windows", async () => {
    const config: EpxConfig = {
      port: 10100,
      defaultProvider: "Nova1",
      providerContextCaps: { Nova1: 350_000 },
      providers: {
        Nova1: {
          adapter: "openai-chat",
          baseUrl: "https://nova.example/v1",
          liveModels: false,
          models: ["codex/gpt-5.6-sol"],
          modelContextWindows: { "codex/gpt-5.6-sol": 400_000 },
        },
      },
      combos: {
        "nova-sol": {
          alias: "gpt-5.6-sol",
          nativeAlias: true,
          displayName: "Nova1 - codex-gpt-5.6-sol",
          targets: [{ provider: "Nova1", model: "codex/gpt-5.6-sol" }],
        },
      },
    };

    const rows = await gatherRoutedModels(config);
    expect(rows.find(row => row.provider === "combo" && row.id === "nova-sol")).toMatchObject({
      contextWindow: 350_000,
      maxInputTokens: 350_000,
      contextCapped: true,
    });
  });

  test("exact combo slugs come only from current config", () => {
    expect(exactComboCatalogSlugs({ combos: {
      free: { targets: [{ provider: "a", model: "m1" }] },
      bare: { alias: "  deepseek-v4-flash  ", targets: [{ provider: "a", model: "m1" }] },
      slashed: { alias: "vendor/flash", targets: [{ provider: "a", model: "m1" }] },
      empty: { alias: "   ", targets: [{ provider: "a", model: "m1" }] },
    } }))
      .toEqual(new Set(["combo/free", "deepseek-v4-flash", "vendor/flash", "combo/empty"]));
    expect(exactComboCatalogSlugs({
      disabledModels: ["combo/free", "deepseek-v4-flash"],
      combos: {
        free: { targets: [{ provider: "a", model: "m1" }] },
        bare: { alias: "deepseek-v4-flash", targets: [{ provider: "a", model: "m1" }] },
        slashed: { alias: "vendor/flash", targets: [{ provider: "a", model: "m1" }] },
      },
    })).toEqual(new Set(["vendor/flash"]));
    expect(exactComboCatalogSlugs({})).toEqual(new Set());
  });

  test("issue #268: combos with a native OpenAI (Codex-login) target are catalogued", async () => {
    // The "openai" provider uses forward-auth (Codex login passthrough) — fetchProviderModels
    // returns [] for it, so native slugs only surface through nativeOpenAiSlugs(). Before the
    // fix, memberByKey never contained openai/<slug>, so combos with a native-openai target were
    // silently dropped from the catalog. Sol is account-gated now, so the combo's native member
    // needs a confirmed roster to be visible at all.
    seedCodexModelEntitlementsForTests("main", ["gpt-5.6-sol"]);
    globalThis.fetch = (() => { throw new Error("forward providers must not fetch /models"); }) as typeof fetch;
    const config: EpxConfig = {
      port: 10100,
      defaultProvider: "openai",
      providers: {
        openai: {
          adapter: "openai-responses",
          baseUrl: "https://chatgpt.com/backend-api/codex",
          authMode: "forward",
        },
        openrouter: {
          adapter: "openai-chat",
          baseUrl: "https://openrouter.ai/v1",
          liveModels: false,
          models: ["openai/gpt-5.6-sol"],
          modelContextWindows: { "openai/gpt-5.6-sol": 372_000 },
          modelInputModalities: { "openai/gpt-5.6-sol": ["text", "image"] },
          modelReasoningEfforts: { "openai/gpt-5.6-sol": ["low", "medium", "high", "xhigh", "max", "ultra"] },
        },
      },
      combos: {
        auto: {
          strategy: "failover",
          targets: [
            { provider: "openai", model: "gpt-5.6-sol" },
            { provider: "openrouter", model: "openai/gpt-5.6-sol" },
          ],
        },
      },
    };
    const rows = await gatherRoutedModels(config);
    const comboRow = rows.find(r => r.provider === "combo" && r.id === "auto");
    expect(comboRow).toBeDefined();
    expect(comboRow!.contextWindow).toBe(272_000);
    expect(comboRow!.inputModalities).toEqual(["text", "image"]);
    // Reasoning efforts should be the intersection of the two members.
    expect(comboRow!.reasoningEfforts).toContain("low");
    expect(comboRow!.reasoningEfforts).toContain("max");
  });

  test("issue #268: native OpenAI members do not appear as standalone routed rows", async () => {
    // The synthetic entries are injected into memberByKey for combo resolution only —
    // they must NOT leak into the returned all[] array (they are already emitted via the
    // native catalog / /v1/models path).
    globalThis.fetch = (() => { throw new Error("forward providers must not fetch /models"); }) as typeof fetch;
    const config: EpxConfig = {
      port: 10100,
      defaultProvider: "openai",
      providers: {
        openai: {
          adapter: "openai-responses",
          baseUrl: "https://chatgpt.com/backend-api/codex",
          authMode: "forward",
        },
      },
      combos: {
        solo: {
          strategy: "failover",
          targets: [{ provider: "openai", model: "gpt-5.6-sol" }],
        },
      },
    };
    const rows = await gatherRoutedModels(config);
    // Only the combo row should exist — no openai/gpt-5.6-sol routed row.
    const openaiRows = rows.filter(r => r.provider === "openai");
    expect(openaiRows).toEqual([]);
    expect(rows.some(r => r.provider === "combo" && r.id === "solo")).toBe(true);
  });

  test("synthesizes missing combo targets from provider config metadata", async () => {
    // Target model is not in models[] (so never lands in memberByKey) but provider
    // config carries context/modalities/efforts — combo derivation must still catalog.
    const config: EpxConfig = {
      port: 10100,
      defaultProvider: "a",
      providers: {
        a: {
          adapter: "openai-chat",
          baseUrl: "https://a.example/v1",
          liveModels: false,
          models: ["listed"],
          modelContextWindows: { listed: 200_000, unlisted: 128_000 },
          modelInputModalities: { unlisted: ["text"] },
          modelReasoningEfforts: { unlisted: ["low", "medium", "high"] },
        },
        b: {
          adapter: "openai-chat",
          baseUrl: "https://b.example/v1",
          liveModels: false,
          models: ["m2"],
          modelContextWindows: { m2: 100_000 },
          modelReasoningEfforts: { m2: ["low", "medium"] },
        },
      },
      combos: {
        recovered: {
          targets: [
            { provider: "a", model: "unlisted" },
            { provider: "b", model: "m2" },
          ],
        },
      },
    };
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      resetCatalogRuntimeStateForTests();
      const rows = await gatherRoutedModels(config);
      const combo = rows.find(r => r.provider === "combo" && r.id === "recovered");
      expect(combo).toBeDefined();
      expect(combo!.contextWindow).toBe(100_000);
      expect(combo!.inputModalities).toEqual(["text"]);
      expect(combo!.reasoningEfforts).toEqual(["low", "medium"]);
      // Synthesized member must not leak as a standalone routed row.
      expect(rows.some(r => r.provider === "a" && r.id === "unlisted")).toBe(false);
      const { getLastComboCatalogOmissions } = await import("../../src/codex/catalog");
      expect(getLastComboCatalogOmissions().some(item => item.id === "recovered")).toBe(false);
    } finally {
      warn.mockRestore();
    }
  }, 15_000);

  test("resolveComboCatalogMember fills incomplete members from provider config", () => {
    // Member is present but lacks contextWindow; provider.contextWindow + efforts complete it.
    const incomplete = {
      provider: "a",
      id: "m1",
      // no contextWindow — the incomplete_metadata trigger
    };
    const memberByKey = new Map([["a/m1", incomplete]]);
    const providers = new Map([
      ["a", {
        adapter: "openai-chat" as const,
        baseUrl: "https://a.example/v1",
        contextWindow: 200_000,
        modelReasoningEfforts: { m1: ["low", "medium", "high"] },
      }],
    ]);
    const resolved = resolveComboCatalogMember(
      { provider: "a", model: "m1" },
      memberByKey,
      providers,
    );
    expect(resolved).toMatchObject({
      provider: "a",
      id: "m1",
      contextWindow: 200_000,
      maxInputTokens: 200_000,
      inputModalities: ["text"],
      reasoningEfforts: ["low", "medium", "high"],
    });
    // Complete members are returned as-is without re-synthesis side effects.
    const complete = {
      provider: "a",
      id: "m1",
      contextWindow: 99_000,
      inputModalities: ["text", "image"],
      reasoningEfforts: ["high"],
    };
    expect(resolveComboCatalogMember(
      { provider: "a", model: "m1" },
      new Map([["a/m1", complete]]),
      providers,
    )).toBe(complete);
    // Complete members still honor an operator-configured context cap.
    expect(resolveComboCatalogMember(
      { provider: "a", model: "m1" },
      new Map([["a/m1", complete]]),
      providers,
      50_000,
    )).toMatchObject({
      contextWindow: 50_000,
      maxInputTokens: 50_000,
      contextCap: 50_000,
      contextCapped: true,
    });
    // Disabled providers never contribute — even with a complete discovery row.
    expect(resolveComboCatalogMember(
      { provider: "a", model: "m1" },
      new Map([["a/m1", complete]]),
      new Map([["a", { adapter: "openai-chat", baseUrl: "https://a.example/v1", disabled: true }]]),
    )).toBeUndefined();
    // Thin live rows with max_input_tokens but no contextWindow prefer that limit
    // over inventing the 128k fallback.
    expect(resolveComboCatalogMember(
      { provider: "a", model: "thin" },
      new Map([["a/thin", { provider: "a", id: "thin", maxInputTokens: 8_192 }]]),
      new Map([["a", { adapter: "openai-chat", baseUrl: "https://a.example/v1" }]]),
    )).toMatchObject({
      contextWindow: 8_192,
      maxInputTokens: 8_192,
    });
    // Known provider without context metadata still gets the conservative fallback.
    expect(resolveComboCatalogMember(
      { provider: "a", model: "ghost" },
      new Map(),
      new Map([["a", { adapter: "openai-chat", baseUrl: "https://a.example/v1" }]]),
    )).toMatchObject({
      provider: "a",
      id: "ghost",
      contextWindow: 128_000,
      maxInputTokens: 128_000,
      inputModalities: ["text"],
    });
    // Provider contextCap below the 128k fallback fills the unknown window.
    expect(resolveComboCatalogMember(
      { provider: "a", model: "ghost" },
      new Map(),
      new Map([["a", { adapter: "openai-chat", baseUrl: "https://a.example/v1" }]]),
      64_000,
    )).toMatchObject({
      provider: "a",
      id: "ghost",
      contextWindow: 64_000,
      maxInputTokens: 64_000,
      contextCap: 64_000,
    });
    // Cap above the empty discovery window fills that window. This is not a clamp.
    const aboveCap = resolveComboCatalogMember(
      { provider: "a", model: "ghost" },
      new Map(),
      new Map([["a", { adapter: "openai-chat", baseUrl: "https://a.example/v1" }]]),
      200_000,
    );
    expect(aboveCap).toMatchObject({
      contextWindow: 200_000,
      maxInputTokens: 200_000,
      contextCap: 200_000,
    });
    expect(aboveCap?.contextCapped).toBeFalsy();
    // No provider entry and no discovery row — cannot invent a member.
    expect(resolveComboCatalogMember(
      { provider: "missing", model: "ghost" },
      new Map(),
      new Map(),
    )).toBeUndefined();
  });

  test("resolveComboCatalogMember restores vendor image and effort capabilities for thin Claude rows", () => {
    const providers = new Map([["anthropic", {
      adapter: "anthropic" as const,
      baseUrl: "https://api.anthropic.com",
    }]]);
    // A discovery row that only carries id + window (the live Anthropic /models shape).
    expect(resolveComboCatalogMember(
      { provider: "anthropic", model: "claude-opus-5" },
      new Map([["anthropic/claude-opus-5", { provider: "anthropic", id: "claude-opus-5", contextWindow: 1_000_000 }]]),
      providers,
    )).toMatchObject({
      contextWindow: 1_000_000,
      inputModalities: ["text", "image"],
      reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
    });
    // Point-release ids fall back to their family row in the vendor table.
    expect(resolveComboCatalogMember(
      { provider: "anthropic", model: "claude-fable-5-1" },
      new Map([["anthropic/claude-fable-5-1", { provider: "anthropic", id: "claude-fable-5-1", contextWindow: 1_000_000 }]]),
      providers,
    )).toMatchObject({
      inputModalities: ["text", "image"],
      reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
    });
    // An explicit caller fallback still wins over the vendor table.
    expect(resolveComboCatalogMember(
      { provider: "anthropic", model: "claude-opus-5" },
      new Map([["anthropic/claude-opus-5", { provider: "anthropic", id: "claude-opus-5", contextWindow: 1_000_000 }]]),
      providers,
      undefined,
      { inputModalities: ["text"], reasoningEfforts: [] },
    )).toMatchObject({ inputModalities: ["text"], reasoningEfforts: [] });
    // Unknown ids keep their unknown ladder rather than inventing one.
    expect(resolveComboCatalogMember(
      { provider: "a", model: "ghost" },
      new Map(),
      new Map([["a", { adapter: "openai-chat" as const, baseUrl: "https://a.example/v1" }]]),
    )).not.toHaveProperty("reasoningEfforts");
  });

  test("resolveComboCatalogMember restores canonical OpenAI effort levels through generic routes", () => {
    const providers = new Map([["azu-lab2", {
      adapter: "openai-chat" as const,
      baseUrl: "https://azu-lab2.example/v1",
    }]]);
    const member = resolveComboCatalogMember(
      { provider: "azu-lab2", model: "gpt-5.6-terra" },
      new Map([["azu-lab2/gpt-5.6-terra", {
        provider: "azu-lab2",
        id: "gpt-5.6-terra",
        contextWindow: 373_000,
        inputModalities: ["text", "image"],
      }]]),
      providers,
    );
    expect(member?.reasoningEfforts).toEqual(["low", "medium", "high", "xhigh", "max"]);
  });

  test("resolveComboCatalogMember applies sidecar hints to complete discovery rows", () => {
    const providers = new Map([["sidecar", {
      adapter: "openai-chat" as const,
      baseUrl: "https://sidecar.example/v1",
      modelInputModalities: { planner: ["text"] },
    }]]);
    const member = resolveComboCatalogMember(
      { provider: "sidecar", model: "planner" },
      new Map([["sidecar/planner", {
        provider: "sidecar",
        id: "planner",
        contextWindow: 200_000,
        inputModalities: ["text"],
      }]]),
      providers,
    );
    expect(member?.inputModalities).toEqual(["text", "image"]);
  });

  // Sniper for the OUTPUT-vs-INPUT mapping defect carried over from PR #3332. The test
  // above uses toMatchObject, which only inspects the keys it names, so without this a
  // regression that puts the OUTPUT ceiling into the INPUT slot passes green.
  test("vendor metadata fills the OUTPUT ceiling and never shrinks the combo input window", () => {
    const providers = new Map([["anthropic", {
      adapter: "anthropic" as const,
      baseUrl: "https://api.anthropic.com",
    }]]);
    const member = resolveComboCatalogMember(
      { provider: "anthropic", model: "claude-opus-5" },
      new Map([["anthropic/claude-opus-5", { provider: "anthropic", id: "claude-opus-5", contextWindow: 1_000_000 }]]),
      providers,
    );
    // claude-opus-5 vendor row is { contextWindow: 1e6, maxTokens: 128_000 }.
    // maxTokens is the OUTPUT ceiling: it must land on maxOutputTokens, never maxInputTokens.
    expect(member?.maxOutputTokens).toBe(128_000);
    expect(member?.maxInputTokens ?? 1_000_000).toBe(1_000_000);

    // The intersection in deriveComboCatalogModel takes Math.min over member input
    // ceilings, so a misplaced 128k would collapse a 1M combo window (and its
    // autoCompact budget) for every other target in the group.
    const peer = {
      provider: "xai",
      id: "grok-4.6",
      contextWindow: 1_000_000,
      maxInputTokens: 1_000_000,
      maxOutputTokens: 128_000,
      inputModalities: ["text", "image"],
      reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
    };
    const derived = deriveComboCatalogModel("claude-grok", normalizedCombo({
      targets: [
        { provider: "anthropic", model: "claude-opus-5", weight: 1 },
        { provider: "xai", model: "grok-4.6", weight: 1 },
      ],
    }), [member!, peer]);
    expect(derived).toMatchObject({
      contextWindow: 1_000_000,
      maxInputTokens: 1_000_000,
      maxOutputTokens: 128_000,
      autoCompactTokenLimit: 900_000,
    });
  });

  test("still omits combos when synthesis cannot recover hard failures", async () => {
    const config: EpxConfig = {
      port: 10100,
      defaultProvider: "a",
      providers: {
        a: {
          adapter: "openai-chat",
          baseUrl: "https://a.example/v1",
          liveModels: false,
          models: ["m1"],
          modelContextWindows: { m1: 128_000 },
          // Image-only member. An image-only declaration is not sidecar-covered.
          modelInputModalities: { m1: ["image"] },
        },
        b: {
          adapter: "openai-chat",
          baseUrl: "https://b.example/v1",
          liveModels: false,
          models: ["m2"],
          modelContextWindows: { m2: 128_000 },
          // No modality declaration: the member is text-only by catalog default and the
          // sidecar does not cover it, so text and image stay genuinely disjoint
          // (incompatible_modalities). A DECLARED text-only member would be widened to
          // image (isModelTextOnly parity) and no longer be disjoint.
        },
      },
      combos: {
        disjoint: {
          targets: [
            { provider: "a", model: "m1" },
            { provider: "b", model: "m2" },
          ],
        },
        ghost: {
          // Provider does not exist — synthesis cannot invent a member.
          targets: [{ provider: "missing-provider", model: "never-configured" }],
        },
      },
    };
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      resetCatalogRuntimeStateForTests();
      const rows = await gatherRoutedModels(config);
      expect(rows.some(r => r.provider === "combo" && r.id === "disjoint")).toBe(false);
      expect(rows.some(r => r.provider === "combo" && r.id === "ghost")).toBe(false);
      const { getLastComboCatalogOmissions } = await import("../../src/codex/catalog");
      const omissions = getLastComboCatalogOmissions();
      expect(omissions.find(item => item.id === "disjoint")).toMatchObject({
        reason: "incompatible_modalities",
      });
      expect(omissions.find(item => item.id === "ghost")).toMatchObject({
        reason: "incomplete_metadata",
      });
    } finally {
      warn.mockRestore();
    }
  }, 15_000);

  test("retains configured combo targets when authoritative live discovery omits them (EPX-111)", async () => {
    // Repro from #1308 / EPX-111: live /models returns a different roster than the
    // configured combo targets. Ids listed in providers.*.models are retained when
    // they are combo targets. Combo-only ids (not in models[]) still catalog the
    // combo via synthesis without leaking a standalone provider row (#1305).
    // Use non-registry provider names so enrichProviderFromRegistry cannot seed models[].
    clearModelCache("or-test");
    clearModelCache("go-test");
    clearModelCache("cc-test");
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      const id = url.includes("or-test")
        ? "openrouter/other-model"
        : url.includes("go-test")
          ? "other-flash"
          : "other-pro";
      return new Response(JSON.stringify({ data: [{ id, owned_by: "provider" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    try {
      resetCatalogRuntimeStateForTests();
      const rows = await gatherRoutedModels({
        port: 10100,
        defaultProvider: "or-test",
        providers: {
          "or-test": {
            adapter: "openai-chat",
            baseUrl: "https://or-test.example.test/v1",
            authMode: "key",
            apiKey: "sk-test",
            liveModels: true,
            models: ["openai/gpt-5.6-luna"],
            modelContextWindows: { "openai/gpt-5.6-luna": 200_000 },
          },
          "go-test": {
            adapter: "openai-chat",
            baseUrl: "https://go-test.example.test/v1",
            authMode: "key",
            apiKey: "sk-test",
            liveModels: true,
            // Combo-only target: not listed in providers.*.models — synthesis only.
            models: [],
            modelContextWindows: { "deepseek-v4-flash": 128_000 },
          },
          "cc-test": {
            adapter: "openai-chat",
            baseUrl: "https://cc-test.example.test/v1",
            authMode: "key",
            apiKey: "sk-test",
            liveModels: true,
            models: ["xiaomi/mimo-v2.5-pro"],
            modelContextWindows: { "xiaomi/mimo-v2.5-pro": 160_000 },
          },
        },
        combos: {
          failover: {
            strategy: "failover",
            targets: [
              { provider: "or-test", model: "openai/gpt-5.6-luna", weight: 1 },
              { provider: "go-test", model: "deepseek-v4-flash", weight: 1 },
              { provider: "cc-test", model: "xiaomi/mimo-v2.5-pro", weight: 1 },
            ],
          },
        },
      });

      const combo = rows.find(r => r.provider === "combo" && r.id === "failover");
      expect(combo).toBeDefined();
      expect(combo!.contextWindow).toBe(128_000);
      expect(rows.some(r => r.provider === "or-test" && r.id === "openai/gpt-5.6-luna")).toBe(true);
      expect(rows.some(r => r.provider === "cc-test" && r.id === "xiaomi/mimo-v2.5-pro")).toBe(true);
      // Combo-only member must not leak as a standalone routed row.
      expect(rows.some(r => r.provider === "go-test" && r.id === "deepseek-v4-flash")).toBe(false);
      const warningText = warning.mock.calls.flat().join(" ");
      expect(warningText).not.toContain("member capabilities are incomplete");
      expect(warningText).not.toContain("omitted configured model ids");
      const { getLastComboCatalogOmissions } = await import("../../src/codex/catalog");
      expect(getLastComboCatalogOmissions().some(item => item.id === "failover")).toBe(false);
    } finally {
      warning.mockRestore();
      globalThis.fetch = originalFetch;
      clearModelCache("or-test");
      clearModelCache("go-test");
      clearModelCache("cc-test");
    }
  }, 15_000);

  test("warm cache still retains configured combo targets added inside the TTL (EPX-111)", async () => {
    // Owner / audit blocker: retention must apply on fresh-cache reads, not only
    // after a live /models response. Warm the provider cache without a combo, then
    // gather again with a combo before TTL expiry — the configured target must return.
    clearModelCache("or-warm");
    clearModelCache("go-warm");
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    let fetchCount = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      fetchCount += 1;
      const url = String(input);
      const id = url.includes("or-warm") ? "or-warm/other-model" : "go-warm/other";
      return new Response(JSON.stringify({ data: [{ id, owned_by: "provider" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    const baseProviders = {
      "or-warm": {
        adapter: "openai-chat" as const,
        baseUrl: "https://or-warm.example.test/v1",
        authMode: "key" as const,
        apiKey: "sk-test",
        liveModels: true as const,
        models: ["openai/gpt-5.6-luna"],
        modelContextWindows: { "openai/gpt-5.6-luna": 200_000 },
      },
      "go-warm": {
        adapter: "openai-chat" as const,
        baseUrl: "https://go-warm.example.test/v1",
        authMode: "key" as const,
        apiKey: "sk-test",
        liveModels: false as const,
        models: ["deepseek-v4-flash"],
        modelContextWindows: { "deepseek-v4-flash": 128_000 },
      },
    };
    try {
      resetCatalogRuntimeStateForTests();
      const withoutCombo = await gatherRoutedModels({
        port: 10100,
        defaultProvider: "or-warm",
        modelCacheTtlMs: 60_000,
        providers: baseProviders,
      });
      expect(fetchCount).toBe(1);
      expect(withoutCombo.some(r => r.provider === "or-warm" && r.id === "openai/gpt-5.6-luna")).toBe(false);
      expect(withoutCombo.some(r => r.provider === "or-warm" && r.id === "or-warm/other-model")).toBe(true);

      const withCombo = await gatherRoutedModels({
        port: 10100,
        defaultProvider: "or-warm",
        modelCacheTtlMs: 60_000,
        providers: baseProviders,
        combos: {
          failover: {
            strategy: "failover",
            targets: [
              { provider: "or-warm", model: "openai/gpt-5.6-luna", weight: 1 },
              { provider: "go-warm", model: "deepseek-v4-flash", weight: 1 },
            ],
          },
        },
      });
      expect(fetchCount).toBe(1);
      expect(withCombo.some(r => r.provider === "or-warm" && r.id === "openai/gpt-5.6-luna")).toBe(true);
      expect(withCombo.some(r => r.provider === "combo" && r.id === "failover")).toBe(true);
      const warningText = warning.mock.calls.flat().join(" ");
      expect(warningText).not.toContain("member capabilities are incomplete");
    } finally {
      warning.mockRestore();
      globalThis.fetch = originalFetch;
      clearModelCache("or-warm");
      clearModelCache("go-warm");
    }
  }, 15_000);
});
