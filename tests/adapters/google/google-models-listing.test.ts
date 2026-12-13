import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { gatherRoutedModels as gatherRoutedModelsDirect } from "../../../src/codex/catalog";
import { buildModelsRequest } from "../../../src/oauth";
import { clearModelCache, getStaleCached } from "../../../src/codex/model-cache";
import type { EpxConfig, EpxProviderConfig } from "../../../src/types";
import { withStubbedProviderFetch } from "../../helpers/codex/catalog-provider-fetch";

/** Discovery runs on the pinned transport; hand it back the stubbed global. */
const gatherRoutedModels: typeof gatherRoutedModelsDirect = (config, options) =>
  gatherRoutedModelsDirect(withStubbedProviderFetch(config), options);

const originalFetch = globalThis.fetch;
const originalEasyproxyHome = process.env.EASYPROXY_HOME;

afterEach(() => {
  globalThis.fetch = originalFetch;
  clearModelCache();
  if (originalEasyproxyHome === undefined) delete process.env.EASYPROXY_HOME;
  else process.env.EASYPROXY_HOME = originalEasyproxyHome;
});

function configWith(name: string, prov: Partial<EpxProviderConfig>): EpxConfig {
  return {
    providers: { [name]: prov },
  } as unknown as EpxConfig;
}

describe("buildModelsRequest google routing", () => {
  test("ai-studio google uses x-goog-api-key + /v1beta/models", () => {
    const prov = { adapter: "google", authMode: "key", baseUrl: "https://generativelanguage.googleapis.com" } as EpxProviderConfig;
    const { url, headers } = buildModelsRequest(prov, "gk-123", "google");
    expect(url).toBe("https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000");
    expect(headers["x-goog-api-key"]).toBe("gk-123");
    expect(headers["Authorization"]).toBeUndefined();
  });

  test("custom google-adapter provider without googleMode defaults to ai-studio", () => {
    const prov = { adapter: "google", authMode: "key", baseUrl: "https://example.com" } as EpxProviderConfig;
    const { url, headers } = buildModelsRequest(prov, "gk-123", "my-gemini");
    expect(url).toBe("https://example.com/v1beta/models?pageSize=1000");
    expect(headers["x-goog-api-key"]).toBe("gk-123");
  });

  test("google-vertex without googleMode resolves vertex via registry, not ai-studio", () => {
    const prov = { adapter: "google", authMode: "key", baseUrl: "https://aiplatform.googleapis.com" } as EpxProviderConfig;
    const { url } = buildModelsRequest(prov, "gk-123", "google-vertex");
    expect(url).toBe("https://aiplatform.googleapis.com/v1beta1/publishers/google/models?pageSize=300");
  });
});

describe("buildModelsRequest anthropic routing", () => {
  test("normalizes a /v1 baseUrl and keeps the Anthropic models path singular", () => {
    const prov = {
      adapter: "anthropic",
      authMode: "key",
      apiKeyTransport: "bearer",
      baseUrl: "https://gateway.example.com/v1",
    } as EpxProviderConfig;
    const { url, headers } = buildModelsRequest(prov, "sk-ant", "gateway");
    expect(url).toBe("https://gateway.example.com/v1/models?limit=1000");
    expect(headers["Authorization"]).toBe("Bearer sk-ant");
    expect(headers["x-api-key"]).toBeUndefined();
    expect(headers["anthropic-version"]).toBe("2023-06-01");
  });

  test("uses x-api-key by default for key-auth Anthropic providers", () => {
    const prov = {
      adapter: "anthropic",
      authMode: "key",
      baseUrl: "https://gateway.example.com",
    } as EpxProviderConfig;
    const { url, headers } = buildModelsRequest(prov, "sk-ant", "gateway");
    expect(url).toBe("https://gateway.example.com/v1/models?limit=1000");
    expect(headers["x-api-key"]).toBe("sk-ant");
    expect(headers["Authorization"]).toBeUndefined();
  });
});

describe("google models listing via catalog", () => {
  test("publishes generateContent models from the native models envelope", async () => {
    clearModelCache("google");
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    const seen: { url: string; headers: Record<string, string> }[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      seen.push({ url: String(input), headers: (init?.headers ?? {}) as Record<string, string> });
      return new Response(JSON.stringify({
        models: [
          { name: "models/gemini-3-pro", inputTokenLimit: 1048576, outputTokenLimit: 65536, supportedGenerationMethods: ["generateContent", "countTokens"] },
          { name: "models/text-embedding-004", supportedGenerationMethods: ["embedContent"] },
          { name: "models/gemini-missing-methods" },
          { name: "models/gemini-3-flash", inputTokenLimit: 1048576, supportedGenerationMethods: ["generateContent"] },
        ],
      }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;

    try {
      const models = await gatherRoutedModels(configWith("google", {
        adapter: "google",
        authMode: "key",
        apiKey: "gk-123",
        baseUrl: "https://generativelanguage.googleapis.com",
      }));

      expect(seen).toHaveLength(1);
      expect(seen[0].url).toBe("https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000");
      expect(seen[0].headers["x-goog-api-key"]).toBe("gk-123");
      const live = models.filter(m => m.provider === "google");
      expect(live.map(m => m.id).sort()).toEqual(["gemini-3-flash", "gemini-3-pro"]);
      expect(live.find(m => m.id === "gemini-3-pro")).toMatchObject({
        contextWindow: 1_048_576,
        maxInputTokens: 1_048_576,
        maxOutputTokens: 65_536,
      });
    } finally {
      warning.mockRestore();
    }
  });

  test("skips toxic or malformed rows and preserves valid models from the native models envelope", async () => {
    clearModelCache("google");
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    globalThis.fetch = (async () => {
      return new Response(JSON.stringify({
        models: [
          null,
          "not-an-object",
          { name: "models/bad\0name", supportedGenerationMethods: ["generateContent"] },
          { name: "models/ padded ", supportedGenerationMethods: ["generateContent"] },
          { name: "models/gemini-valid", inputTokenLimit: 524288, outputTokenLimit: 8192, supportedGenerationMethods: ["generateContent"] },
          // Same normalized id as the row above: must be deduped, not published twice.
          { name: "models/gemini-valid", inputTokenLimit: 1024, supportedGenerationMethods: ["generateContent"] },
          // No `models/` prefix: the name is used verbatim.
          { name: "gemini-unprefixed", supportedGenerationMethods: ["generateContent"] },
          { name: "models/invalid-methods", supportedGenerationMethods: "not-an-array" },
          { name: "models/embed-only", supportedGenerationMethods: ["embedContent"] },
        ],
      }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;

    try {
      const models = await gatherRoutedModels(configWith("google", {
        adapter: "google",
        authMode: "key",
        apiKey: "gk-123",
        baseUrl: "https://generativelanguage.googleapis.com",
      }));

      const live = models.filter(m => m.provider === "google");
      expect(live.map(m => m.id).sort()).toEqual(["gemini-unprefixed", "gemini-valid"]);
      expect(live.filter(m => m.id === "gemini-valid")).toHaveLength(1);
      expect(live.find(m => m.id === "gemini-valid")).toMatchObject({
        contextWindow: 524_288,
        maxInputTokens: 524_288,
        maxOutputTokens: 8_192,
      });
      expect(getStaleCached("google")).not.toBeNull();
    } finally {
      warning.mockRestore();
    }
  });

  test("falls back to generic parser when a custom google-adapter provider returns data[] envelope", async () => {
    clearModelCache("custom-google");
    globalThis.fetch = (async () => {
      return new Response(JSON.stringify({
        data: [
          { id: "custom-gemini", owned_by: "custom", context_length: 128000 },
        ],
      }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;

    const models = await gatherRoutedModels(configWith("custom-google", {
      adapter: "google",
      authMode: "key",
      apiKey: "gk-custom",
      baseUrl: "https://custom-gateway.example/v1",
    }));

    const live = models.filter(m => m.provider === "custom-google");
    expect(live.map(m => m.id)).toEqual(["custom-gemini"]);
    expect(live[0]?.contextWindow).toBe(128_000);
  });
});

describe("models fetch failure cooldown", () => {
  test("a failed provider fetch is not retried within the cooldown window", async () => {
    clearModelCache("flaky");
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      throw new Error("connect refused");
    }) as typeof fetch;

    const config = configWith("flaky", {
      adapter: "openai-chat",
      authMode: "key",
      apiKey: "k",
      baseUrl: "https://flaky.invalid/v1",
      models: ["alpha"],
    });

    const first = await gatherRoutedModels(config);
    expect(fetchCalls).toBe(1);
    expect(first.map(m => `${m.provider}/${m.id}`)).toContain("flaky/alpha");

    // Second poll inside the cooldown: no new fetch, still serves the configured fallback.
    const second = await gatherRoutedModels(config);
    expect(fetchCalls).toBe(1);
    expect(second.map(m => `${m.provider}/${m.id}`)).toContain("flaky/alpha");

    // clearModelCache resets the cooldown too, forcing a live re-fetch.
    clearModelCache("flaky");
    await gatherRoutedModels(config);
    expect(fetchCalls).toBe(2);
  });
});
