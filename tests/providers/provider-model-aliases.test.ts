import { gatherRoutedModels } from "../../src/codex/catalog/provider-fetch";
import { buildCatalogEntries } from "../../src/codex/catalog/sync";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { effectiveModelAliases } from "../../src/providers/default-aliases";
import { routeModel } from "../../src/router";
import type { EpxConfig } from "../../src/types";
import { lendRegistryAlias } from "../helpers/providers/registry-test-alias";

const returnAliases: Array<() => void> = [];
beforeAll(() => { returnAliases.push(lendRegistryAlias("google", "gm")); });
afterAll(() => { for (const giveBack of returnAliases.splice(0)) giveBack(); });

function config(): EpxConfig {
  return {
    port: 10100,
    defaultProvider: "alpha",
    providers: {
      alpha: { adapter: "openai-chat", baseUrl: "https://alpha.test/v1", alias: "a", models: ["native", "vendor/claude-opus-5-202608"] , modelAliases: { native: "tiny" } },
      beta: { adapter: "openai-chat", baseUrl: "https://beta.test/v1", alias: "b", models: ["other"] },
    },
  };
}

describe("provider and model aliases", () => {
  test("qualified provider and model aliases resolve to the native upstream id", () => {
    expect(routeModel(config(), "a/tiny")).toMatchObject({ providerName: "alpha", modelId: "native" });
  });

  test("qualified canonical provider and native model win before aliases", () => {
    const c = config();
    c.providers.alpha.modelAliases = { other: "native" };
    expect(routeModel(c, "alpha/native")).toMatchObject({ providerName: "alpha", modelId: "native" });
  });

  test("bare alias wins only immediately before defaultProvider fallback", () => {
    expect(routeModel(config(), "tiny")).toMatchObject({ providerName: "alpha", modelId: "native", routeReason: "model-alias" });
    const absent = config();
    delete absent.providers.alpha.modelAliases;
    expect(routeModel(absent, "tiny")).toMatchObject({ providerName: "alpha", modelId: "tiny", routeReason: "default-provider" });
  });

  test("native family and configured native model steps cannot be shadowed", () => {
    const c = config();
    c.providers.openai = { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex" };
    c.providers.alpha.modelAliases = { native: "gpt-5.6-sol", "vendor/claude-opus-5-202608": "other" };
    expect(routeModel(c, "gpt-5.6-sol").providerName).toBe("openai");
    expect(routeModel(c, "other")).toMatchObject({ providerName: "beta", modelId: "other" });
  });

  test("bare ambiguity is deterministic and qualified aliases remain usable", () => {
    const c = config();
    c.providers.beta.modelAliases = { other: "tiny" };
    expect(() => routeModel(c, "tiny")).toThrow("model alias 'tiny' is ambiguous: a/tiny, b/tiny");
    expect(routeModel(c, "b/tiny")).toMatchObject({ providerName: "beta", modelId: "other" });
  });

  test("a built-in alias is disabled when multiple ids in one provider claim it", () => {
    const provider = { adapter: "openai-chat", baseUrl: "https://x.test", defaultAliases: true, models: ["anthropic/claude-opus-5-a", "anthropic/claude-opus-5-b"] };
    expect([...effectiveModelAliases({ defaultModelAliases: false }, provider, provider.models)]).toEqual([]);
  });

  test("an unambiguous aggregator tail receives its built-in alias", () => {
    const provider = { adapter: "openai-chat", baseUrl: "https://x.test", defaultAliases: true, models: ["anthropic/claude-opus-5-a"] };
    expect([...effectiveModelAliases({ defaultModelAliases: false }, provider, provider.models)]).toEqual([
      ["anthropic/claude-opus-5-a", { alias: "opus", source: "builtin" }],
    ]);
  });
  test("google provider compact alias gm resolves to native google", () => {
    const c = {
      port: 10100,
      defaultProvider: "google",
      providers: {
        "google": {
          adapter: "google",
          baseUrl: "https://generativelanguage.googleapis.com",
          models: ["gemini-3.8-flash", "claude-sonnet-4-6"],
        },
      },
    } as unknown as EpxConfig;

    // Resolves with gm prefix
    expect(routeModel(c, "gm/gemini-3.8-flash")).toMatchObject({
      providerName: "google",
      modelId: "gemini-3.8-flash",
      routeReason: "explicit-provider-namespace",
    });

    // Case-insensitive alias
    expect(routeModel(c, "GM/gemini-3.8-flash")).toMatchObject({
      providerName: "google",
      modelId: "gemini-3.8-flash",
    });

    // Canonical full name remains valid and unaffected
    expect(routeModel(c, "google/gemini-3.8-flash")).toMatchObject({
      providerName: "google",
      modelId: "gemini-3.8-flash",
    });
  });

  test("custom provider alias overrides and disables the built-in registry alias", () => {
    const custom = {
      port: 10100,
      defaultProvider: "openai",
      providers: {
        "google": {
          adapter: "google",
          baseUrl: "https://generativelanguage.googleapis.com",
          alias: "gmx",
          models: ["gemini-3.8-flash"],
        },
      },
    } as unknown as EpxConfig;

    expect(routeModel(custom, "gmx/gemini-3.8-flash")).toMatchObject({
      providerName: "google",
      modelId: "gemini-3.8-flash",
      routeReason: "explicit-provider-namespace",
    });
    // Negative assertion: explicit user alias disables the built-in registry alias
    expect(() => routeModel(custom, "gm/gemini-3.8-flash")).toThrow("No provider configured for model: gm/gemini-3.8-flash");
  });

  test("explicit configured alias wins over registry fallback independent of insertion order", () => {
    const order1 = {
      port: 10100,
      defaultProvider: "google",
      providers: {
        other: {
          adapter: "openai-chat",
          baseUrl: "https://other.test/v1",
          alias: "gm",
          models: ["model-x"],
        },
        "google": {
          adapter: "google",
          baseUrl: "https://generativelanguage.googleapis.com",
          models: ["gemini-3.8-flash"],
        },
      },
    } as unknown as EpxConfig;

    const order2 = {
      port: 10100,
      defaultProvider: "google",
      providers: {
        "google": {
          adapter: "google",
          baseUrl: "https://generativelanguage.googleapis.com",
          models: ["gemini-3.8-flash"],
        },
        other: {
          adapter: "openai-chat",
          baseUrl: "https://other.test/v1",
          alias: "gm",
          models: ["model-x"],
        },
      },
    } as unknown as EpxConfig;

    expect(routeModel(order1, "gm/model-x")).toMatchObject({
      providerName: "other",
      modelId: "model-x",
    });
    expect(routeModel(order2, "gm/model-x")).toMatchObject({
      providerName: "other",
      modelId: "model-x",
    });
  });
  test("cross-provider alias ownership: when other explicitly claims gm, Google row suppresses gm and advertised namespace routes back to google", async () => {
    const c = {
      port: 10100,
      defaultProvider: "openai",
      providers: {
        other: {
          adapter: "openai-chat",
          baseUrl: "https://other.test/v1",
          alias: "gm",
          models: ["model-x"],
        },
        "google": {
          adapter: "google",
          baseUrl: "https://generativelanguage.googleapis.com",
          models: ["gemini-3.8-flash"],
        },
      },
    } as unknown as EpxConfig;

    c.providers.other.liveModels = false;
    c.providers["google"].liveModels = false;

    // Real gather exercises captureGatherFlight and threads immutable effectiveAlias
    const models = await gatherRoutedModels(c);
    const googleModel = models.find(m => m.provider === "google" && m.id === "gemini-3.8-flash")!;
    const otherModel = models.find(m => m.provider === "other" && m.id === "model-x")!;

    const entries = buildCatalogEntries(null, [], [googleModel, otherModel]);
    const googleEntry = entries.find(e => e.slug === "google/gemini-3.8-flash")!;
    const otherEntry = entries.find(e => e.slug === "other/model-x")!;

    // 1. Ownership collision: 'other' explicitly claimed 'gm', so Google row suppresses 'gm'
    // and falls back to the canonical slug 'google/gemini-3.8-flash'.
    expect(googleEntry.display_name).toBe("google/gemini-3.8-flash");
    expect(otherEntry.display_name).toBe("other/model-x");

    // 2. Routing fidelity: Every advertised Google namespace routes back to google!
    expect(routeModel(c, googleEntry.display_name)).toMatchObject({
      providerName: "google",
      modelId: "gemini-3.8-flash",
      routeReason: "explicit-provider-namespace",
    });

    // 3. 'gm/model-x' routes to 'other' (explicit configured alias ownership)
    expect(routeModel(c, "gm/model-x")).toMatchObject({
      providerName: "other",
      modelId: "model-x",
      routeReason: "explicit-provider-namespace",
    });
  });
  test.each(["gm", "Gm"])("canonical provider name %s suppresses a colliding built-in alias", async canonicalName => {
    const c = {
      port: 10100,
      defaultProvider: "google",
      providers: {
        [canonicalName]: {
          adapter: "openai-chat",
          baseUrl: "https://custom.test/v1",
          models: ["gemini-3.8-flash"],
          liveModels: false,
        },
        "google": {
          adapter: "google",
          baseUrl: "https://generativelanguage.googleapis.com",
          models: ["gemini-3.8-flash"],
          liveModels: false,
        },
      },
    } as unknown as EpxConfig;

    const models = await gatherRoutedModels(c);
    const googleModel = models.find(m => m.provider === "google" && m.id === "gemini-3.8-flash")!;
    expect(googleModel.providerAlias).toBeNull();

    const [googleEntry] = buildCatalogEntries(null, [], [googleModel]);
    expect(googleEntry!.display_name).toBe("google/gemini-3.8-flash");
    expect(routeModel(c, googleEntry!.display_name)).toMatchObject({
      providerName: "google",
      modelId: "gemini-3.8-flash",
    });
    expect(routeModel(c, `${canonicalName}/gemini-3.8-flash`)).toMatchObject({
      providerName: canonicalName,
      modelId: "gemini-3.8-flash",
    });

    // Canonical names stay case-sensitive. A case variant must not activate the
    // claimed registry alias; preserve the unknown slash-id default fallback.
    expect(routeModel({ ...c, defaultProvider: canonicalName }, "GM/gemini-3.8-flash")).toMatchObject({
      providerName: canonicalName,
      modelId: "GM/gemini-3.8-flash",
      routeReason: "default-provider",
    });
  });
  test("static gather (liveModels: false) suppresses gm when other provider explicitly owns it", async () => {
    const c = {
      port: 10100,
      defaultProvider: "openai",
      providers: {
        other: {
          adapter: "openai-chat",
          baseUrl: "https://other.test/v1",
          alias: "gm",
          models: ["model-x"],
          liveModels: false,
        },
        "google": {
          adapter: "google",
          baseUrl: "https://generativelanguage.googleapis.com",
          models: ["gemini-3.8-flash"],
          liveModels: false,
        },
      },
    } as unknown as EpxConfig;

    const models = await gatherRoutedModels(c);
    const googleModel = models.find(m => m.provider === "google" && m.id === "gemini-3.8-flash")!;
    expect(googleModel).toBeDefined();
    // Static gather applies captured effectiveAlias (null due to cross-provider collision)
    expect(googleModel.providerAlias).toBeNull();

    const entries = buildCatalogEntries(null, [], [googleModel]);
    expect(entries[0]!.display_name).toBe("google/gemini-3.8-flash");
  });
  test("empty or cleared custom alias disables both custom and built-in registry alias", () => {
    const c = {
      port: 10100,
      defaultProvider: "openai",
      providers: {
        "google": {
          adapter: "google",
          baseUrl: "https://generativelanguage.googleapis.com",
          alias: "", // explicit empty/cleared alias
          models: ["gemini-3.8-flash"],
        },
      },
    } as unknown as EpxConfig;

    // Setting empty alias disables built-in gm fallback
    expect(() => routeModel(c, "gm/gemini-3.8-flash")).toThrow("No provider configured for model: gm/gemini-3.8-flash");
    // Canonical name routes cleanly
    expect(routeModel(c, "google/gemini-3.8-flash")).toMatchObject({
      providerName: "google",
      modelId: "gemini-3.8-flash",
    });
  });
  test("boundary regression: collision-suppressed Google stays canonical while unaliased provider retains original model shape", async () => {
    const c = {
      port: 10100,
      defaultProvider: "openai",
      providers: {
        other: {
          adapter: "openai-chat",
          baseUrl: "https://other.test/v1",
          alias: "gm",
          models: ["model-x"],
          liveModels: false,
        },
        "google": {
          adapter: "google",
          baseUrl: "https://generativelanguage.googleapis.com",
          models: ["gemini-3.8-flash"],
          liveModels: false,
        },
        xai: {
          adapter: "openai-chat",
          baseUrl: "https://api.x.ai/v1",
          models: ["grok-4.6"],
          liveModels: false,
        },
      },
    } as unknown as EpxConfig;

    const models = await gatherRoutedModels(c);
    const googleModel = models.find(m => m.provider === "google" && m.id === "gemini-3.8-flash")!;
    const xaiModel = models.find(m => m.provider === "xai" && m.id === "grok-4.6")!;

    // 1. Collision-suppressed Google has providerAlias: null and stays canonical in display
    expect(googleModel).toBeDefined();
    expect(googleModel.providerAlias).toBeNull();
    const entries = buildCatalogEntries(null, [], [googleModel]);
    expect(entries[0]!.display_name).toBe("google/gemini-3.8-flash");

    // 2. Provider with no built-in/configured alias retains its original model shape (no providerAlias property)
    expect(xaiModel).toBeDefined();
    expect("providerAlias" in xaiModel).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(xaiModel, "providerAlias")).toBe(false);
  });
});
