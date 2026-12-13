import { config, registerRelativeSendPathTests } from "../helpers/server/management-relative-send-paths";
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { managementFetch as fetch, ManagementRequest as Request } from "../helpers/server/management-auth";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readCodexAccountRecord, saveCodexAccountCredential } from "../../src/codex/account-store";
import { getTrackedCodexWebSocketCountForAccount } from "../../src/codex/websocket-registry";
import { clearAccountNeedsReauth, clearAccountQuota, getAccountQuota, isAccountNeedsReauth, markAccountNeedsReauth, updateAccountQuota } from "../../src/codex/auth-api";
import {
  CODEX_THREAD_AFFINITY_IDLE_TTL_MS,
  clearCodexUpstreamHealth,
  clearThreadAccountMap,
  getCodexUpstreamHealth,
  recordCodexUpstreamOutcome,
} from "../../src/codex/routing";
import { loadConfig, saveConfig } from "../../src/config";
import { deriveProviderPresets } from "../../src/providers/derive";
import { MAIN_CODEX_ACCOUNT_ID } from "../../src/codex/main-account";
import {
  assertServerAuthConfig,
  corsHeaders,
  disableResponsesRequestTimeout,
  hasValidApiAuth,
  isApiAuthRequired,
  isLoopbackHostname,
  resolveGuiFilePath,
  rootFallbackPayload,
  safeConfigDTO,
  startServer,
} from "../../src/server";
import { handleManagementAPI } from "../../src/server/management-api";
import { providerEditorConfigDTO, providerManagementConfigError } from "../../src/server/auth-cors";
import {
  autoReviewModelOverridesConfigError,
  autoReviewModelTargetConfigError,
  providerEmptyToolOutputConfigError,
} from "../../src/config/provider-validation";
import { providerServiceTierConfigError, withProviderServiceTierDTO } from "../../src/server/management/provider-capability-config";
import { clearModelCache, markProviderDiscoveryFailed, markProviderDiscoveryOk } from "../../src/codex/model-cache";
import {
  resetCodexModelEntitlementCacheForTests,
  resolveCodexModelEntitlements,
  type CodexModelEntitlementCredentialSnapshot,
} from "../../src/codex/model-entitlements";
import type { EpxConfig } from "../../src/types";
import { fakeChatGptJwt } from "../helpers/codex/fake-chatgpt-jwt";
import { installIsolatedCodexHome, type IsolatedCodexHome } from "../helpers/codex/isolated-codex-home";
import * as destinationPolicy from "../../src/lib/destination-policy";
import * as providerOutbound from "../../src/lib/provider-outbound";
import { catalogConvergenceFactory } from "../helpers/codex/catalog-convergence";
import { LOCAL_PROVIDER_RELOAD_NAME_HEADER, LOCAL_PROVIDER_RELOAD_PATH } from "../../src/lib/local-provider-reload-contract";
import { getAccountSet, saveCredential } from "../../src/oauth/store";
import { fastPolicyForModel } from "../../src/providers/service-tier";
import { resolveWireProtocolOverride } from "../../src/server/adapter-resolve";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { clearProviderQuotaCache, fetchProviderQuotaReports, setProviderQuotaBeforePublishForTests } from "../../src/providers/quota";
import { setCachedProviderQuotaForTests } from "../../src/providers/quota-routing-cache";

// Full-suite Windows load: startServer + multi-step provider PATCH/GET flows exceed the
// default 5s per-test budget (same flake class as 810fa115 / claude-management-api).
setDefaultTimeout(60_000);

const previousApiToken = process.env.EASYPROXY_API_AUTH_TOKEN;
const previousEasyproxyHome = process.env.EASYPROXY_HOME;
const originalGlobalFetch = globalThis.fetch;
// A per-run directory, not a fixed path. The 665b65643 split copied server-auth.test.ts's
// ".tmp-server-auth-test" literal verbatim, so both files deleted and recreated the same
// directory while pointing EASYPROXY_HOME at it. See the comment in server-auth.test.ts for
// the full failure mode; mkdtempSync also covers two concurrent runs of this file alone.
const TEST_DIR = mkdtempSync(join(tmpdir(), "epx-management-provider-validation-"));
let isolatedCodexHome: IsolatedCodexHome | null = null;

const canonicalDirect = {
  adapter: "openai-responses",
  baseUrl: "https://chatgpt.com/backend-api/codex",
  authMode: "forward",
  codexAccountMode: "direct",
} as const;

function poolProviders(): EpxConfig["providers"] {
  return {
    openai: { ...canonicalDirect, codexAccountMode: "pool" },
  };
}

function redirectCanonicalCodexTo(baseUrl: string): void {
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const requestUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(requestUrl);
    const prefix = "/backend-api/codex";
    if (url.hostname === "chatgpt.com" && url.pathname.startsWith(prefix)) {
      const target = new URL(`${url.pathname.slice(prefix.length)}${url.search}`, baseUrl);
      return originalGlobalFetch(target, init);
    }
    return originalGlobalFetch(input, init);
  }) as typeof fetch;
}

let discoverySpy: ReturnType<typeof spyOn<typeof providerOutbound, "providerOutboundGet">> | undefined;
function stubModelDiscoveryFor(...origins: string[]): void {
  const allowed = new Set(["https://api.example.test", ...origins]);
  const original = providerOutbound.providerOutboundGet;
  discoverySpy = spyOn(providerOutbound, "providerOutboundGet").mockImplementation((name, provider, url, ...args) =>
    allowed.has(new URL(url).origin) && new URL(url).pathname.endsWith("/models")
      ? Promise.resolve(Response.json({ data: [] }))
      : original(name, provider, url, ...args));
}

beforeEach(() => {
  isolatedCodexHome = installIsolatedCodexHome("epx-server-auth-codex-");
});

afterEach(() => {
  discoverySpy?.mockRestore();
  discoverySpy = undefined;
  globalThis.fetch = originalGlobalFetch;
  if (previousApiToken === undefined) delete process.env.EASYPROXY_API_AUTH_TOKEN;
  else process.env.EASYPROXY_API_AUTH_TOKEN = previousApiToken;
  if (previousEasyproxyHome === undefined) delete process.env.EASYPROXY_HOME;
  else process.env.EASYPROXY_HOME = previousEasyproxyHome;
  isolatedCodexHome?.restore();
  isolatedCodexHome = null;
  clearCodexUpstreamHealth();
  clearThreadAccountMap();
  clearAccountNeedsReauth("pool-a");
  if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
});

describe("provider management validation (context and endpoints)", () => {
  describe("provider POST overwrite preserves hand-edited context windows (#1409)", () => {
    // These save/merge assertions do not depend on live DNS destination discovery.
    let resolvedDestination: ReturnType<typeof spyOn<typeof destinationPolicy, "providerDestinationResolvedError">>;
    beforeEach(() => { resolvedDestination = spyOn(destinationPolicy, "providerDestinationResolvedError").mockResolvedValue(null); });
    afterEach(() => resolvedDestination.mockRestore());
    async function seedProvider(url: URL, extra: Record<string, unknown>): Promise<Response> {
      return fetch(new URL("/api/providers", url), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "opencode-go",
          provider: { adapter: "openai-chat", baseUrl: "https://opencode.ai/zen/go/v1", apiKey: "k", ...extra },
        }),
      });
    }

    function freshHome(): void {
      if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
      mkdirSync(TEST_DIR, { recursive: true });
      process.env.EASYPROXY_HOME = TEST_DIR;
      saveConfig(config("127.0.0.1"));
    }

    test("an omitted modelContextWindows keeps the user's map, without registry seed keys", async () => {
      freshHome();
      const server = startServer(0);
      try {
        expect((await seedProvider(server.url, {
          modelContextWindows: { "deepseek-v4-flash": 900000 },
          modelAutoCompactTokenLimits: { "deepseek-v4-flash": 120000 },
        })).status).toBe(200);
        expect((await seedProvider(server.url, {})).status).toBe(200);

        // The user's key survives, and the registry seed is NOT persisted into user config:
        // router.ts fills registry values beneath user entries at resolve time, so writing
        // them here would be a side effect of an unrelated save.
        expect(loadConfig().providers["opencode-go"]?.modelContextWindows).toEqual({ "deepseek-v4-flash": 900000 });
        expect(loadConfig().providers["opencode-go"]?.modelAutoCompactTokenLimits)
          .toEqual({ "deepseek-v4-flash": 120000 });
      } finally {
        await server.stop(true);
      }
    });

    test("an omitted modelContextTiers keeps the saved map", async () => {
      freshHome();
      const server = startServer(0);
      try {
        expect((await seedProvider(server.url, {
          modelContextTiers: { "gpt-5.6-luna": "long_context" },
        })).status).toBe(200);
        expect((await seedProvider(server.url, {})).status).toBe(200);
        expect(loadConfig().providers["opencode-go"]?.modelContextTiers)
          .toEqual({ "gpt-5.6-luna": "long_context" });
      } finally {
        await server.stop(true);
      }
    });

    test("a submitted modelContextWindows updates that key and keeps the others", async () => {
      freshHome();
      const server = startServer(0);
      try {
        expect((await seedProvider(server.url, {
          modelContextWindows: { "deepseek-v4-flash": 900000 },
          modelAutoCompactTokenLimits: { "deepseek-v4-flash": 120000 },
        })).status).toBe(200);
        expect((await seedProvider(server.url, {
          modelContextWindows: { "kimi-k3": 300000 },
          modelAutoCompactTokenLimits: { "kimi-k3": 90000 },
        })).status).toBe(200);

        expect(loadConfig().providers["opencode-go"]?.modelContextWindows)
          .toEqual({ "deepseek-v4-flash": 900000, "kimi-k3": 300000 });
        expect(loadConfig().providers["opencode-go"]?.modelAutoCompactTokenLimits)
          .toEqual({ "deepseek-v4-flash": 120000, "kimi-k3": 90000 });
      } finally {
        await server.stop(true);
      }
    });

    test("an omitted contextWindow keeps the user's scalar", async () => {
      freshHome();
      const server = startServer(0);
      try {
        expect((await seedProvider(server.url, { contextWindow: 777000 })).status).toBe(200);
        expect((await seedProvider(server.url, {})).status).toBe(200);

        expect(loadConfig().providers["opencode-go"]?.contextWindow).toBe(777000);
      } finally {
        await server.stop(true);
      }
    });

    test("a submitted contextWindow still wins", async () => {
      freshHome();
      const server = startServer(0);
      try {
        expect((await seedProvider(server.url, { contextWindow: 777000 })).status).toBe(200);
        expect((await seedProvider(server.url, { contextWindow: 512000 })).status).toBe(200);

        expect(loadConfig().providers["opencode-go"]?.contextWindow).toBe(512000);
      } finally {
        await server.stop(true);
      }
    });

    test("a brand-new provider still receives the registry seed", async () => {
      freshHome();
      const server = startServer(0);
      try {
        expect((await seedProvider(server.url, {})).status).toBe(200);

        // No prior row exists, so enrichment is authoritative and the seed must land.
        expect(loadConfig().providers["opencode-go"]?.modelContextWindows).toBeDefined();
      } finally {
        await server.stop(true);
      }
    });

    test("PATCH can still delete a key with an explicit null", async () => {
      freshHome();
      const server = startServer(0);
      try {
        expect((await seedProvider(server.url, { modelContextWindows: { "deepseek-v4-flash": 900000 } })).status).toBe(200);

        const patch = await fetch(new URL("/api/providers?name=opencode-go", server.url), {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ modelContextWindows: { "deepseek-v4-flash": null } }),
        });
        expect(patch.status).toBe(200);

        // Deletion is an explicit null through PATCH, which the POST carry-over must not undo.
        expect(loadConfig().providers["opencode-go"]?.modelContextWindows?.["deepseek-v4-flash"]).toBeUndefined();
      } finally {
        await server.stop(true);
      }
    });
  });

  test("provider management accepts modelCosts on the canonical openai provider", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    saveConfig(config("127.0.0.1"));

    const server = startServer(0);
    try {
      const costs = { "gpt-5.6": { input: 1.2, output: 3.2, cacheRead: 0.12, cacheWrite: 0 } };
      const response = await fetch(new URL("/api/providers", server.url), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "openai",
          provider: { ...canonicalDirect, codexAccountMode: "pool", modelCosts: costs },
        }),
      });
      expect(response.status).toBe(200);
      expect(loadConfig().providers.openai?.modelCosts).toEqual(costs);
    } finally {
      await server.stop(true);
    }
  });

  test("provider management rejects runtime metadata and accepts only canonical OpenAI option seeds", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    saveConfig({
      port: 0,
      defaultProvider: "openai",
      openaiProviderTierVersion: 2,
      providers: { openai: canonicalDirect },
    });

    const server = startServer(0);
    try {
      for (const field of [
        "virtualModels",
        "codexAuthContext",
        "selectedForwardHeaders",
        "sidecarOutcomeRecorder",
        "_codexAccountOverride",
        "_codexAccountRequired",
      ]) {
        const response = await fetch(new URL("/api/providers", server.url), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            name: "custom-runtime",
            provider: { adapter: "openai-chat", baseUrl: "https://api.example.test/v1", [field]: true },
          }),
        });
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({ error: expect.stringContaining("runtime field") });
      }

      for (const mode of ["pool", "direct"] as const) {
        const accepted = await fetch(new URL("/api/providers", server.url), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: "openai", provider: { ...canonicalDirect, codexAccountMode: mode } }),
        });
        expect(accepted.status).toBe(200);
      }

      const legacyMulti = await fetch(new URL("/api/providers", server.url), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "openai-multi", provider: canonicalDirect }),
      });
      expect(legacyMulti.status).toBe(400);

      for (const [, provider] of [
        ["base", { ...canonicalDirect, baseUrl: "https://attacker.example/backend-api/codex" }],
        ["mode", { ...canonicalDirect, authMode: "key" }],
        ["header", { ...canonicalDirect, headers: { "x-forged": "value" } }],
        ["capability", { ...canonicalDirect, noVisionModels: ["gpt-5.6"] }],
        // The context overlays are admitted now, but only in a shape a reader can trust.
        ["window-shape", { ...canonicalDirect, contextWindow: "wide" }],
        ["window-zero", { ...canonicalDirect, contextWindow: 0 }],
        ["window-null-on-post", { ...canonicalDirect, contextWindow: null }],
        ["map-shape", { ...canonicalDirect, modelContextWindows: [] }],
        ["map-value", { ...canonicalDirect, modelContextWindows: { "gpt-5.6-sol": "wide" } }],
        ["map-key", { ...canonicalDirect, modelContextWindows: { "  ": 500_000 } }],
        ["tier-shape", { ...canonicalDirect, modelContextTiers: [] }],
        ["tier-value", { ...canonicalDirect, modelContextTiers: { "gpt-5.6-sol": "wide" } }],
        ["tier-key", { ...canonicalDirect, modelContextTiers: { "  ": "default" } }],
        ["soft-map-shape", { ...canonicalDirect, modelAutoCompactTokenLimits: [] }],
        ["soft-map-value", { ...canonicalDirect, modelAutoCompactTokenLimits: { "gpt-5.6-sol": 1e100 } }],
        ["soft-map-key", { ...canonicalDirect, modelAutoCompactTokenLimits: { "team/gpt-5.6-sol": 120_000 } }],
      ] as const) {
        const response = await fetch(new URL("/api/providers", server.url), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: "openai", provider }),
        });
        expect(response.status).toBe(400);
      }

      // A user narrowing their own native rows is a supported overlay, like requestPacing:
      // the accessors only ever lower the measured window with it, so it cannot widen what
      // the proxy advertises.
      for (const [, provider] of [
        ["per-model", { ...canonicalDirect, modelContextWindows: { "gpt-5.6-sol": 500_000 } }],
        ["soft-per-model", { ...canonicalDirect, modelAutoCompactTokenLimits: { "gpt-5.6-sol": 120_000 } }],
        ["provider-wide", { ...canonicalDirect, contextWindow: 500_000 }],
      ] as const) {
        const response = await fetch(new URL("/api/providers", server.url), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: "openai", provider }),
        });
        expect(response.status).toBe(200);
      }

      // POST enriches the canonical row with registry-owned capabilities. A later budget-only
      // PATCH must validate the overlay against a fresh seed instead of rejecting those fields.
      const patchedBudget = await fetch(new URL("/api/providers?name=openai", server.url), {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ modelAutoCompactTokenLimits: { "gpt-5.6-terra": 90_000 } }),
      });
      expect(patchedBudget.status).toBe(200);
      expect(loadConfig().providers.openai.modelAutoCompactTokenLimits).toEqual({
        "gpt-5.6-sol": 120_000,
        "gpt-5.6-terra": 90_000,
      });

      const acceptedCustom = await fetch(new URL("/api/providers", server.url), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "custom-max-input",
          provider: { adapter: "openai-chat", baseUrl: "https://api.example.test/v1", modelMaxInputTokens: { model: 1000 } },
        }),
      });
      expect(acceptedCustom.status).toBe(200);
      for (const invalid of [null, [], { model: 0 }, { model: -1 }, { model: 1.5 }, { model: "1000" }]) {
        const rejected = await fetch(new URL("/api/providers", server.url), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            name: "custom-max-input",
            provider: { adapter: "openai-chat", baseUrl: "https://api.example.test/v1", modelMaxInputTokens: invalid },
          }),
        });
        expect(rejected.status).toBe(400);
      }
      expect(loadConfig().providers["custom-max-input"].modelMaxInputTokens).toEqual({ model: 1000 });

      const acceptedSummaryCapability = await fetch(new URL("/api/providers", server.url), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "custom-summary-capability",
          provider: {
            adapter: "openai-responses",
            baseUrl: "https://api.example.test/v1",
            modelSupportsReasoningSummaries: { strict: false },
          },
        }),
      });
      expect(acceptedSummaryCapability.status).toBe(200);
      for (const invalid of [[], { strict: "false" }, { "": false }]) {
        const rejected = await fetch(new URL("/api/providers", server.url), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            name: "custom-summary-capability",
            provider: {
              adapter: "openai-responses",
              baseUrl: "https://api.example.test/v1",
              modelSupportsReasoningSummaries: invalid,
            },
          }),
        });
        expect(rejected.status).toBe(400);
      }
      expect(loadConfig().providers["custom-summary-capability"].modelSupportsReasoningSummaries).toEqual({ strict: false });

      const acceptedSummaryDelivery = await fetch(new URL("/api/providers", server.url), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "custom-summary-delivery",
          provider: {
            adapter: "openai-responses",
            baseUrl: "https://api.example.test/v1",
            modelSupportsReasoningSummaries: { summary: true },
            modelReasoningSummaryDelivery: { summary: "sequential" },
          },
        }),
      });
      expect(acceptedSummaryDelivery.status).toBe(200);
      for (const provider of [
        {
          adapter: "openai-responses",
          baseUrl: "https://api.example.test/v1",
          modelReasoningSummaryDelivery: { summary: "serial" },
        },
        {
          adapter: "openai-responses",
          baseUrl: "https://api.example.test/v1",
          modelSupportsReasoningSummaries: { SUMMARY: false },
          modelReasoningSummaryDelivery: { summary: "sequential" },
        },
      ]) {
        const rejected = await fetch(new URL("/api/providers", server.url), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: "custom-summary-delivery", provider }),
        });
        expect(rejected.status).toBe(400);
      }
      expect(loadConfig().providers["custom-summary-delivery"].modelReasoningSummaryDelivery).toEqual({ summary: "sequential" });

      const acceptedModelAdapters = await fetch(new URL("/api/providers", server.url), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "custom-mixed-gateway",
          provider: {
            adapter: "openai-chat",
            baseUrl: "https://api.example.test/v1",
            modelAdapters: { "grok-4.5": "openai-responses" },
          },
        }),
      });
      expect(acceptedModelAdapters.status).toBe(200);
      for (const invalid of [
        [],
        { "grok-4.5": true },
        { "": "openai-chat" },
        // Provider-specific adapters would change how credentials are sent (#404).
        { "grok-4.5": "cursor" },
        { "grok-4.5": "anthropic" },
      ]) {
        const rejected = await fetch(new URL("/api/providers", server.url), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            name: "custom-mixed-gateway",
            provider: {
              adapter: "openai-chat",
              baseUrl: "https://api.example.test/v1",
              modelAdapters: invalid,
            },
          }),
        });
        expect(rejected.status).toBe(400);
      }
      expect(loadConfig().providers["custom-mixed-gateway"].modelAdapters).toEqual({ "grok-4.5": "openai-responses" });
      const legacy = await fetch(new URL("/api/providers", server.url), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "chatgpt", provider: canonicalDirect }),
      });
      expect(legacy.status).toBe(400);

      const dto = await fetch(new URL("/api/config", server.url)).then(response => response.json()) as {
        providers: Record<string, {
          codexAccountMode?: string;
          modelAutoCompactTokenLimits?: Record<string, number>;
        }>;
      };
      expect(dto.providers.openai.codexAccountMode).toBe("direct");
      expect(dto.providers.openai.modelAutoCompactTokenLimits).toEqual({
        "gpt-5.6-sol": 120_000,
        "gpt-5.6-terra": 90_000,
      });
      expect(dto.providers["openai-multi"]).toBeUndefined();
      expect(dto.providers["custom-max-input"]).not.toHaveProperty("modelMaxInputTokens");

      const presetResponse = await fetch(new URL("/api/provider-presets", server.url)).then(response => response.json()) as {
        providers: ReturnType<typeof deriveProviderPresets>;
      };
      const openAiIds = presetResponse.providers
        .map(preset => preset.id)
        .filter(id => id === "chatgpt" || id === "openai" || id.startsWith("openai-"));
      expect(openAiIds).toEqual(["openai", "openai-apikey"]);
      expect(presetResponse.providers.filter(row => !openAiIds.includes(row.id))).toEqual(
        deriveProviderPresets().filter(row => !["openai", "openai-apikey"].includes(row.id)),
      );
    } finally {
      await server.stop(true);
    }
  });

  test("provider management does not persist registry-only static auth headers for meta-muse", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    saveConfig(config("127.0.0.1"));

    const server = startServer(0);
    const resolvedDestination = spyOn(destinationPolicy, "providerDestinationResolvedError").mockResolvedValue(null);
    try {
      const response = await fetch(new URL("/api/providers", server.url), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "meta-muse",
          provider: {
            adapter: "openai-responses",
            baseUrl: "https://api.meta.ai/v1",
            authMode: "key",
          },
        }),
      });
      expect(response.status).toBe(200);

      const saved = JSON.parse(readFileSync(join(TEST_DIR, "config.json"), "utf8")) as EpxConfig;
      expect(saved.providers["meta-muse"]).toBeDefined();
      expect(saved.providers["meta-muse"]?.headers).toBeUndefined();
      expect(saved.providers["meta-muse"]?.keyOptional).toBeUndefined();
    } finally {
      resolvedDestination.mockRestore();
      await server.stop(true);
    }
  });

  test("management selections preserve an OpenAI API Pro selected id without wire rewriting", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    const selected = "openai-apikey/gpt-5.6-sol-pro";
    saveConfig({
      port: 0,
      defaultProvider: "openai-apikey",
      openaiProviderTierVersion: 2,
      providers: {
        "openai-apikey": {
          adapter: "openai-responses",
          baseUrl: "https://api.openai.com/v1",
          apiKey: "sk-test",
          liveModels: false,
        },
      },
    });
    const server = startServer(0);
    try {
      const put = (path: string, body: unknown) => fetch(new URL(path, server.url), {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });

      expect((await put("/api/disabled-models", { models: [selected] })).status).toBe(200);
      const modelRows = await fetch(new URL("/api/models", server.url)).then(response => response.json()) as Array<{
        namespaced: string;
        disabled: boolean;
      }>;
      expect(modelRows.find(row => row.namespaced === selected)).toMatchObject({ namespaced: selected, disabled: true });

      expect((await put("/api/subagent-models", { models: [selected] })).status).toBe(200);
      const subagent = await fetch(new URL("/api/subagent-models", server.url)).then(response => response.json()) as {
        chosen: string[];
      };
      expect(subagent.chosen).toEqual([selected]);

      expect((await put("/api/injection-model", { model: selected, effort: "high" })).status).toBe(200);
      const injection = await fetch(new URL("/api/injection-model", server.url)).then(response => response.json()) as {
        model: string | null;
        effort: string | null;
      };
      expect(injection).toMatchObject({ model: selected, effort: "high" });
      expect(loadConfig()).toMatchObject({
        disabledModels: [selected],
        subagentModels: [selected],
        injectionModel: selected,
      });
    } finally {
      await server.stop(true);
    }
  });

  test("provider management rejects namespace-breaking or reserved provider names", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    saveConfig(config("127.0.0.1"));

    const server = startServer(0);
    try {
      for (const name of ["openrouter/custom", "__proto__", "constructor"]) {
        const response = await fetch(new URL("/api/providers", server.url), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            name,
            provider: {
              adapter: "openai-chat",
              baseUrl: "https://api.example.test/v1",
            },
          }),
        });
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({
          error: expect.stringContaining("provider name"),
        });
      }
    } finally {
      await server.stop(true);
    }
  });

  test("provider management rejects names owned by a Codex account namespace without mutating config", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    const cfg = {
      ...config("127.0.0.1"),
      codexAccountNamespaces: { side: "side-account-id" },
    };
    saveConfig(cfg);
    const beforeMemory = structuredClone(cfg);
    const beforeDisk = readFileSync(join(TEST_DIR, "config.json"), "utf8");

    const requestUrl = new URL("http://127.0.0.1/api/providers");
    const response = await handleManagementAPI(
      new Request(requestUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "side",
          provider: {
            adapter: "openai-chat",
            baseUrl: "https://side.example.test/v1",
          },
        }),
      }),
      requestUrl,
      cfg,
      { createManagementConvergeCodex: catalogConvergenceFactory() },
    );

    expect(response?.status).toBe(409);
    expect(await response?.json()).toEqual({
      error: "provider name must not collide with a configured Codex account namespace",
    });
    expect(cfg).toEqual(beforeMemory);
    expect(readFileSync(join(TEST_DIR, "config.json"), "utf8")).toBe(beforeDisk);
  });

  test("provider management rejects base URLs with embedded credentials", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    saveConfig(config("127.0.0.1"));

    const server = startServer(0);
    try {
      const response = await fetch(new URL("/api/providers", server.url), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "leaky",
          provider: {
            adapter: "openai-chat",
            baseUrl: "https://user:pass@example.test/v1?token=secret",
          },
        }),
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        error: expect.stringContaining("baseUrl must not include embedded credentials"),
      });
    } finally {
      await server.stop(true);
    }
  });

  test("provider management rejects invalid or non-http base URLs", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    saveConfig(config("127.0.0.1"));

    const server = startServer(0);
    try {
      for (const baseUrl of ["not a url", "file:///tmp/provider"]) {
        const response = await fetch(new URL("/api/providers", server.url), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            name: `bad-${baseUrl.startsWith("file") ? "file" : "url"}`,
            provider: {
              adapter: "openai-chat",
              baseUrl,
            },
          }),
        });
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({
          error: expect.stringContaining("baseUrl"),
        });
      }
    } finally {
      await server.stop(true);
    }
  });

  test("provider management rejects private-network destinations without explicit opt-in", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    saveConfig(config("127.0.0.1"));

    const server = startServer(0);
    try {
      const response = await fetch(new URL("/api/providers", server.url), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "custom-local",
          provider: {
            adapter: "openai-chat",
            baseUrl: "http://127.0.0.1:11434/v1",
          },
        }),
      });

      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        error: expect.stringContaining("allowPrivateNetwork"),
      });
    } finally {
      await server.stop(true);
    }
  });

  test("provider management allows private-network destinations only with explicit opt-in", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    saveConfig(config("127.0.0.1"));
    stubModelDiscoveryFor("http://127.0.0.1:11434");

    const server = startServer(0);
    try {
      const response = await fetch(new URL("/api/providers", server.url), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "custom-local",
          provider: {
            adapter: "openai-chat",
            baseUrl: "http://127.0.0.1:11434/v1",
            allowPrivateNetwork: true,
          },
        }),
      });

      expect(response.status).toBe(200);
      const saved = await fetch(new URL("/api/config", server.url)).then(r => r.json()) as {
        providers: Record<string, { allowPrivateNetwork?: boolean }>;
      };
      expect(saved.providers["custom-local"].allowPrivateNetwork).toBe(true);
    } finally {
      await server.stop(true);
    }
  });

  test("provider management always rejects metadata endpoints", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    saveConfig(config("127.0.0.1"));

    const server = startServer(0);
    try {
      const response = await fetch(new URL("/api/providers", server.url), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "metadata-hop",
          provider: {
            adapter: "openai-chat",
            baseUrl: "http://169.254.169.254/latest/meta-data",
            allowPrivateNetwork: true,
          },
        }),
      });

      expect(response.status).toBe(400);
     expect(await response.json()).toMatchObject({
       error: expect.stringContaining("metadata"),
     });
   } finally {
     await server.stop(true);
   }
 });

  test("provider PATCH can enable allowPrivateNetwork and then change baseUrl to localhost", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    saveConfig(config("127.0.0.1"));
    stubModelDiscoveryFor("https://api.example.com", "http://127.0.0.1:11434");

    const server = startServer(0);
    const resolvedDestination = spyOn(destinationPolicy, "providerDestinationResolvedError").mockResolvedValue(null);
    try {
      const createRes = await fetch(new URL("/api/providers", server.url), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "patch-test",
          provider: { adapter: "openai-chat", baseUrl: "https://api.example.com/v1" },
        }),
      });
      expect(createRes.status).toBe(200);

      const patchRes = await fetch(new URL("/api/providers?name=patch-test", server.url), {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ allowPrivateNetwork: true }),
      });
      expect(patchRes.status).toBe(200);

      const urlRes = await fetch(new URL("/api/providers?name=patch-test", server.url), {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ baseUrl: "http://127.0.0.1:11434/v1" }),
      });
      expect(urlRes.status).toBe(200);

      const saved = await fetch(new URL("/api/config", server.url)).then(r => r.json()) as {
        providers: Record<string, { allowPrivateNetwork?: boolean; baseUrl?: string }>;
      };
      expect(saved.providers["patch-test"].allowPrivateNetwork).toBe(true);
      expect(saved.providers["patch-test"].baseUrl).toContain("127.0.0.1");
    } finally {
      resolvedDestination.mockRestore();
      await server.stop(true);
    }
  });

  test("provider PATCH rejects disabling allowPrivateNetwork while baseUrl is private", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    saveConfig(config("127.0.0.1"));
    stubModelDiscoveryFor("http://127.0.0.1:8080");

    const server = startServer(0);
    try {
      // Create a localhost provider with opt-in
      await fetch(new URL("/api/providers", server.url), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "private-toggle",
          provider: { adapter: "openai-chat", baseUrl: "http://127.0.0.1:8080/v1", allowPrivateNetwork: true },
        }),
      });

      // Try to disable the flag while keeping the private baseUrl — should be rejected
      const patchRes = await fetch(new URL("/api/providers?name=private-toggle", server.url), {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ allowPrivateNetwork: false }),
      });
      expect(patchRes.status).toBe(400);
      expect(await patchRes.json()).toMatchObject({
        error: expect.stringContaining("allowPrivateNetwork"),
      });
    } finally {
      await server.stop(true);
    }
  });

  test("provider PATCH persists liveModels and provider metadata exposes the normalized state", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    saveConfig(config("127.0.0.1"));
    stubModelDiscoveryFor("https://api.example.com");

    const server = startServer(0);
    const resolvedDestination = spyOn(destinationPolicy, "providerDestinationResolvedError").mockResolvedValue(null);
    try {
      const createRes = await fetch(new URL("/api/providers", server.url), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "discovery-toggle",
          provider: {
            adapter: "anthropic",
            baseUrl: "https://api.example.com",
            defaultModel: "claude-sonnet-5",
            models: [],
          },
        }),
      });
      expect(createRes.status).toBe(200);

      const invalid = await fetch(new URL("/api/providers?name=discovery-toggle", server.url), {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ liveModels: "false" }),
      });
      expect(invalid.status).toBe(400);
      expect(await invalid.json()).toMatchObject({ error: "liveModels must be a boolean" });

      const patchRes = await fetch(new URL("/api/providers?name=discovery-toggle", server.url), {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ liveModels: false }),
      });
      expect(patchRes.status).toBe(200);

      const providers = await fetch(new URL("/api/providers", server.url)).then(response => response.json()) as Array<{
        name: string;
        liveModels: boolean;
        models: string[];
        authMode?: string;
      }>;
      expect(providers.find(provider => provider.name === "discovery-toggle")).toMatchObject({
        liveModels: false,
        models: [],
      });

      const saved = await fetch(new URL("/api/config", server.url)).then(response => response.json()) as {
        providers: Record<string, { liveModels?: boolean }>;
      };
      expect(saved.providers["discovery-toggle"].liveModels).toBe(false);
    } finally {
      resolvedDestination.mockRestore();
      await server.stop(true);
    }
  });

  test("provider PATCH persists and clears structured-output model opt-outs", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    saveConfig(config("127.0.0.1"));

    const server = startServer(0);
    try {
      const createRes = await fetch(new URL("/api/providers", server.url), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "structured-output-toggle",
          provider: {
            adapter: "openai-chat",
            baseUrl: "https://relay.example/v1",
            liveModels: false,
            models: ["deepseek-v4-flash"],
          },
        }),
      });
      expect(createRes.status).toBe(200);

      const invalid = await fetch(new URL("/api/providers?name=structured-output-toggle", server.url), {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ noStructuredOutputModels: "deepseek-v4-flash" }),
      });
      expect(invalid.status).toBe(400);

      const patchRes = await fetch(new URL("/api/providers?name=structured-output-toggle", server.url), {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          noStructuredOutputModels: [" deepseek-v4-flash ", "deepseek-v4-flash"],
        }),
      });
      expect(patchRes.status).toBe(200);

      const providers = await fetch(new URL("/api/providers", server.url)).then(response => response.json()) as Array<{
        name: string;
        noStructuredOutputModels?: string[];
      }>;
      expect(providers.find(provider => provider.name === "structured-output-toggle")?.noStructuredOutputModels)
        .toEqual(["deepseek-v4-flash"]);

      const clearRes = await fetch(new URL("/api/providers?name=structured-output-toggle", server.url), {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ noStructuredOutputModels: null }),
      });
      expect(clearRes.status).toBe(200);

      const saved = await fetch(new URL("/api/config", server.url)).then(response => response.json()) as {
        providers: Record<string, { noStructuredOutputModels?: string[] }>;
      };
      expect(saved.providers["structured-output-toggle"].noStructuredOutputModels).toBeUndefined();

      const retainInvalid = await fetch(new URL("/api/providers?name=structured-output-toggle", server.url), {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ retainModels: "gemini-3.7-flash" }),
      });
      expect(retainInvalid.status).toBe(400);

      const retainRes = await fetch(new URL("/api/providers?name=structured-output-toggle", server.url), {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ retainModels: [" gemini-3.7-flash ", "gemini-3.7-flash"] }),
      });
      expect(retainRes.status).toBe(200);
      const retainList = await fetch(new URL("/api/providers", server.url)).then(response => response.json()) as Array<{
        name: string;
        retainModels?: string[];
      }>;
      expect(retainList.find(provider => provider.name === "structured-output-toggle")?.retainModels)
        .toEqual(["gemini-3.7-flash"]);

      const retainClear = await fetch(new URL("/api/providers?name=structured-output-toggle", server.url), {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ retainModels: null }),
      });
      expect(retainClear.status).toBe(200);
      const retainSaved = await fetch(new URL("/api/config", server.url)).then(response => response.json()) as {
        providers: Record<string, { retainModels?: string[] }>;
      };
      expect(retainSaved.providers["structured-output-toggle"].retainModels).toBeUndefined();
    } finally {
      await server.stop(true);
    }
  });

 test("provider management rejects sensitive or injectable provider headers", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    saveConfig(config("127.0.0.1"));

    const server = startServer(0);
    try {
      for (const { name, headers, message } of [
        { name: "bad-auth", headers: { Authorization: "Bearer provider-secret" }, message: "sensitive header" },
        { name: "bad-cookie", headers: { Cookie: "session=secret" }, message: "sensitive header" },
        { name: "bad-injection", headers: { "X-Custom": "ok\r\nInjected: yes" }, message: "line breaks" },
      ]) {
        const response = await fetch(new URL("/api/providers", server.url), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            name,
            provider: {
              adapter: "openai-chat",
              baseUrl: "https://api.example.test/v1",
              headers,
            },
          }),
        });
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({
          error: expect.stringContaining(message),
        });
      }
    } finally {
      await server.stop(true);
    }
  });

  test("provider deletion does not treat inherited object keys as configured providers", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    saveConfig(config("127.0.0.1"));

    const server = startServer(0);
    try {
      const response = await fetch(new URL("/api/providers?name=constructor", server.url), {
        method: "DELETE",
      });
      expect(response.status).toBe(404);
    } finally {
      await server.stop(true);
    }
  });

  test("provider deletion removes the deleted provider's OAuth credential", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    saveConfig({
      port: 0,
      defaultProvider: "test-openai",
      providers: {
        "test-openai": {
          adapter: "openai-chat",
          baseUrl: "https://api.example.test/v1",
          apiKey: "test-key",
        },
        removable: {
          adapter: "openai-chat",
          baseUrl: "https://api.removable.test/v1",
          apiKey: "test-key",
        },
      },
    });
    await saveCredential("removable", {
      access: "credential-to-delete",
      refresh: "refresh-to-delete",
      expires: Date.now() + 60_000,
    });
    await saveCredential("retained", {
      access: "credential-to-keep",
      refresh: "refresh-to-keep",
      expires: Date.now() + 60_000,
    });

    const server = startServer(0);
    try {
      const response = await fetch(new URL("/api/providers?name=removable", server.url), {
        method: "DELETE",
      });
      expect(response.status).toBe(200);

      expect(getAccountSet("removable")).toBeNull();
      expect(getAccountSet("retained")).not.toBeNull();
    } finally {
      await server.stop(true);
    }
  });

  test("provider deletion removes stale provider context caps", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    saveConfig({
      port: 0,
      defaultProvider: "test-openai",
      providers: {
        "test-openai": {
          adapter: "openai-chat",
          baseUrl: "https://api.example.test/v1",
          apiKey: "sk-secret-value",
        },
        removable: {
          adapter: "openai-chat",
          baseUrl: "https://api.removable.test/v1",
          apiKey: "sk-removable",
        },
      },
      providerContextCaps: { removable: 350_000 },
    });

    const server = startServer(0);
    try {
      const response = await fetch(new URL("/api/providers?name=removable", server.url), {
        method: "DELETE",
      });
      expect(response.status).toBe(200);

      const caps = await fetch(new URL("/api/provider-context-caps", server.url));
      expect(await caps.json()).toMatchObject({ caps: {} });
    } finally {
      await server.stop(true);
    }
  });

  test("provider deletion removes that provider's custom models (#1273)", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    saveConfig({
      port: 0,
      defaultProvider: "test-openai",
      providers: {
        "test-openai": {
          adapter: "openai-chat",
          baseUrl: "https://api.example.test/v1",
          apiKey: "sk-secret-value",
        },
        removable: {
          adapter: "openai-chat",
          baseUrl: "https://api.removable.test/v1",
          apiKey: "sk-removable",
        },
      },
      customModels: [
        { id: "keep-1", provider: "test-openai", modelId: "kept-model" },
        { id: "drop-1", provider: "removable", modelId: "ghost-model" },
      ],
      // Seeded so the assertion below covers the real persistence path, not just
      // the helper: `projectCustomModelCatalogMigration` runs inside the save and
      // must carry this marker through a provider delete unchanged.
      customModelCatalogMigration: {
        version: 1,
        legacyOwnedSlugs: ["removable/ghost-model", "test-openai/kept-model"],
      },
    } as unknown as Parameters<typeof saveConfig>[0]);

    const server = startServer(0);
    try {
      const response = await fetch(new URL("/api/providers?name=removable", server.url), {
        method: "DELETE",
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ success: true, droppedCustomModels: 1 });

      // The dashboard model page reads this route; a surviving row here is the
      // ghost model users see pointing at a provider that no longer exists.
      const customModels = await fetch(new URL("/api/custom-models", server.url));
      expect(await customModels.json()).toEqual([
        { id: "keep-1", provider: "test-openai", modelId: "kept-model" },
      ]);

      const persisted = JSON.parse(readFileSync(join(TEST_DIR, "config.json"), "utf8")) as {
        customModels?: unknown;
        customModelCatalogMigration?: unknown;
      };
      expect(persisted.customModels).toEqual([
        { id: "keep-1", provider: "test-openai", modelId: "kept-model" },
      ]);
      expect(persisted.customModelCatalogMigration).toEqual({
        version: 1,
        legacyOwnedSlugs: ["removable/ghost-model", "test-openai/kept-model"],
      });
    } finally {
      await server.stop(true);
    }
  });

  test("provider management switches the default and reassigns it when removed", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    saveConfig({
      port: 0,
      defaultProvider: "alpha",
      providers: {
        alpha: { adapter: "openai-chat", baseUrl: "https://alpha.example.test/v1", liveModels: false },
        beta: { adapter: "openai-chat", baseUrl: "https://beta.example.test/v1", liveModels: false },
      },
    });

    const server = startServer(0);
    try {
      const setDefault = await fetch(new URL("/api/providers?name=beta", server.url), {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ setDefault: true }),
      });
      expect(setDefault.status).toBe(200);
      expect(await setDefault.json()).toMatchObject({ success: true, defaultProvider: "beta" });

      const deleteDefault = await fetch(new URL("/api/providers?name=beta", server.url), { method: "DELETE" });
      expect(deleteDefault.status).toBe(200);
      expect(await deleteDefault.json()).toMatchObject({ success: true, defaultProvider: "alpha" });

      const saved = await fetch(new URL("/api/config", server.url)).then(r => r.json()) as {
        defaultProvider: string;
        providers: Record<string, unknown>;
      };
      expect(saved.defaultProvider).toBe("alpha");
      expect(saved.providers).toEqual(expect.objectContaining({ alpha: expect.any(Object) }));
      expect(saved.providers.beta).toBeUndefined();

      const deleteLast = await fetch(new URL("/api/providers?name=alpha", server.url), { method: "DELETE" });
      expect(deleteLast.status).toBe(409);
      expect(await deleteLast.json()).toMatchObject({ code: "last_provider" });
    } finally {
      await server.stop(true);
    }
  });

  test("provider management rejects POST setDefault for a disabled provider", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    saveConfig({
      port: 0,
      defaultProvider: "alpha",
      providers: {
        alpha: { adapter: "openai-chat", baseUrl: "https://alpha.example.test/v1", liveModels: false },
      },
    });

    const server = startServer(0);
    try {
      const createDisabledDefault = await fetch(new URL("/api/providers", server.url), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "beta",
          setDefault: true,
          provider: {
            adapter: "openai-chat",
            baseUrl: "https://beta.example.test/v1",
            liveModels: false,
            disabled: true,
          },
        }),
      });
      expect(createDisabledDefault.status).toBe(400);
      expect(await createDisabledDefault.json()).toMatchObject({ code: "default_provider_disabled" });

      const saved = await fetch(new URL("/api/config", server.url)).then(r => r.json()) as {
        defaultProvider: string;
        providers: Record<string, unknown>;
      };
      expect(saved.defaultProvider).toBe("alpha");
      expect(saved.providers.beta).toBeUndefined();
    } finally {
      await server.stop(true);
    }
  });

  test("provider management refuses to delete the default when only a disabled replacement remains", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    saveConfig({
      port: 0,
      defaultProvider: "alpha",
      providers: {
        alpha: { adapter: "openai-chat", baseUrl: "https://alpha.example.test/v1", liveModels: false },
        beta: { adapter: "openai-chat", baseUrl: "https://beta.example.test/v1", liveModels: false, disabled: true },
        gamma: { adapter: "openai-chat", baseUrl: "https://gamma.example.test/v1", liveModels: false },
      },
    });

    const server = startServer(0);
    try {
      const deleteWithDisabledFirst = await fetch(new URL("/api/providers?name=alpha", server.url), { method: "DELETE" });
      expect(deleteWithDisabledFirst.status).toBe(200);
      expect(await deleteWithDisabledFirst.json()).toMatchObject({ success: true, defaultProvider: "gamma" });

      const saved = await fetch(new URL("/api/config", server.url)).then(r => r.json()) as {
        defaultProvider: string;
        providers: Record<string, { disabled?: boolean }>;
      };
      expect(saved.defaultProvider).toBe("gamma");
      expect(saved.providers.beta?.disabled).toBe(true);
      expect(saved.providers.alpha).toBeUndefined();

      const deleteOnlyEnabled = await fetch(new URL("/api/providers?name=gamma", server.url), { method: "DELETE" });
      expect(deleteOnlyEnabled.status).toBe(409);
      expect(await deleteOnlyEnabled.json()).toMatchObject({ code: "last_provider" });
      const stillThere = await fetch(new URL("/api/config", server.url)).then(r => r.json()) as {
        defaultProvider: string;
        providers: Record<string, unknown>;
      };
      expect(stillThere.defaultProvider).toBe("gamma");
      expect(stillThere.providers.gamma).toEqual(expect.any(Object));
      expect(stillThere.providers.beta).toEqual(expect.any(Object));
    } finally {
      await server.stop(true);
    }
  });

  test("provider management can disable and re-enable non-default providers", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    saveConfig({
      port: 10100,
      hostname: "127.0.0.1",
      defaultProvider: "openai",
      providers: {
        openai: {
          adapter: "openai-responses",
          baseUrl: "https://chatgpt.com/backend-api/codex",
          authMode: "forward",
        },
        extra: {
          adapter: "openai-chat",
          baseUrl: "https://extra.example.test/v1",
          liveModels: false,
          models: ["extra-model"],
        },
      },
    });

    const server = startServer(0);
    try {
      const disable = await fetch(new URL("/api/providers?name=extra", server.url), {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ disabled: true }),
      });
      expect(disable.status).toBe(200);
      expect(await disable.json()).toMatchObject({ success: true, name: "extra", disabled: true });

      const disabledConfig = await fetch(new URL("/api/config", server.url)).then(r => r.json()) as {
        providers: Record<string, { disabled?: boolean }>;
      };
      expect(disabledConfig.providers.extra.disabled).toBe(true);

      const enable = await fetch(new URL("/api/providers?name=extra", server.url), {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ disabled: false }),
      });
      expect(enable.status).toBe(200);
      expect(await enable.json()).toMatchObject({ success: true, name: "extra", disabled: false });

      const enabledConfig = await fetch(new URL("/api/config", server.url)).then(r => r.json()) as {
        providers: Record<string, { disabled?: boolean }>;
      };
      expect(enabledConfig.providers.extra.disabled).toBe(false);
    } finally {
      await server.stop(true);
    }
  });

  test("provider management rejects disabling the default provider", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    saveConfig(config("127.0.0.1"));

    const server = startServer(0);
    try {
      const response = await fetch(new URL("/api/providers?name=openai", server.url), {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ disabled: true }),
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        error: expect.stringContaining("cannot disable the default provider"),
      });
    } finally {
      await server.stop(true);
    }
  });

  test("provider management accepts canonical OpenAI modes and rejects legacy Multi", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    saveConfig({
      port: 0,
      defaultProvider: "test-openai",
      providers: {
        "test-openai": {
          adapter: "openai-chat",
          baseUrl: "https://api.example.test/v1",
          apiKey: "sk-secret-value",
        },
      },
    } as EpxConfig);

    const server = startServer(0);
    try {
      const response = await fetch(new URL("/api/providers", server.url), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "openai",
          provider: {
            adapter: "openai-responses",
            baseUrl: "https://chatgpt.com/backend-api/codex",
            authMode: "forward",
          },
        }),
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: expect.stringContaining("codexAccountMode") });

      const direct = await fetch(new URL("/api/providers", server.url), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "openai", provider: canonicalDirect }),
      });
      expect(direct.status).toBe(200);

      const legacyMulti = await fetch(new URL("/api/providers", server.url), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "openai-multi", provider: canonicalDirect }),
      });
      expect(legacyMulti.status).toBe(400);

      for (const overlay of [{ disabled: true }, { selectedModels: ["gpt-5.6-sol"] }]) {
        const forged = await fetch(new URL("/api/providers", server.url), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: "openai", provider: { ...canonicalDirect, ...overlay } }),
        });
        expect(forged.status).toBe(400);
        expect(await forged.json()).toMatchObject({ error: expect.stringContaining("canonical") });
      }
    } finally {
      await server.stop(true);
    }
  });

  test("canonical OpenAI POST passes allowBenchmarkAddresses into destination resolution", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    const liveConfig: EpxConfig = {
      port: 0,
      defaultProvider: "test-openai",
      providers: {
        "test-openai": {
          adapter: "openai-chat",
          baseUrl: "https://api.example.test/v1",
          apiKey: "sk-secret-value",
        },
      },
    };
    saveConfig(liveConfig);
    const resolvedError = spyOn(destinationPolicy, "providerDestinationResolvedError")
      .mockResolvedValue(null);

    try {
      const post = (body: unknown) => {
        const request = new Request("http://127.0.0.1/api/providers", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        return handleManagementAPI(request, new URL(request.url), liveConfig, {
          createManagementConvergeCodex: catalogConvergenceFactory(),
        });
      };
      const canonical = await post({ name: "openai", provider: { ...canonicalDirect, upstreamWebsocket: false } });
      expect(canonical?.status).toBe(200);
      expect(loadConfig().providers.openai?.upstreamWebsocket).toBe(false);
      expect(resolvedError).toHaveBeenCalledWith(
        "openai",
        expect.objectContaining({ baseUrl: canonicalDirect.baseUrl }),
        { allowBenchmarkAddresses: true },
      );
      resolvedError.mockResolvedValueOnce(
        "baseUrl hostname custom.example.test resolves to a benchmark address (198.18.0.30); set allowPrivateNetwork:true only for intentionally local/self-hosted providers",
      );
      const custom = await post({
        name: "custom",
        provider: { adapter: "openai-chat", baseUrl: "https://custom.example.test/v1" },
      });
      expect(custom?.status).toBe(400);
      expect(resolvedError).toHaveBeenCalledWith(
        "custom",
        expect.objectContaining({ baseUrl: "https://custom.example.test/v1" }),
        { allowBenchmarkAddresses: false },
      );
    } finally {
      resolvedError.mockRestore();
    }
  });

  test("canonical OpenAI POST still rejects non-benchmark private destination answers", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    const liveConfig: EpxConfig = {
      port: 0,
      defaultProvider: "test-openai",
      providers: {
        "test-openai": {
          adapter: "openai-chat",
          baseUrl: "https://api.example.test/v1",
          apiKey: "sk-secret-value",
        },
      },
    };
    saveConfig(liveConfig);
    const resolvedError = spyOn(destinationPolicy, "providerDestinationResolvedError")
      .mockResolvedValue("baseUrl hostname chatgpt.com resolves to a loopback address (127.0.0.1); set allowPrivateNetwork:true only for intentionally local/self-hosted providers");

    try {
      const request = new Request("http://127.0.0.1/api/providers", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "openai", provider: canonicalDirect }),
      });
      const response = await handleManagementAPI(request, new URL(request.url), liveConfig, {
        createManagementConvergeCodex: catalogConvergenceFactory(),
      });
      expect(response?.status).toBe(400);
      expect(await response?.json()).toMatchObject({
        error: expect.stringContaining("loopback address"),
      });
      expect(resolvedError).toHaveBeenCalledWith(
        "openai",
        expect.anything(),
        { allowBenchmarkAddresses: true },
      );
    } finally {
      resolvedError.mockRestore();
    }
  });

  test("canonical OpenAI PATCH passes allowBenchmarkAddresses into destination resolution", async () => {
    // The ordinary field-mask PATCH resolves the SAME canonical chatgpt.com destination
    // POST and re-enable already admit. Without the benchmark opt-in here, a Clash/Mihomo
    // fake-IP user (chatgpt.com → 198.18.0.0/15) could create the provider but could never
    // patch a context overlay onto it. Loopback/RFC1918/metadata and mixed dangerous
    // answers still fail closed (covered by destination-policy-resolved tests and below).
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    const liveConfig: EpxConfig = {
      port: 0,
      defaultProvider: "openai",
      providers: {
        openai: { ...canonicalDirect },
      },
    };
    const resolvedError = spyOn(destinationPolicy, "providerDestinationResolvedError")
      .mockResolvedValue(null);

    try {
      const patch = async (name: string, body: unknown) => {
        const request = new Request(`http://127.0.0.1/api/providers?name=${encodeURIComponent(name)}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        return handleManagementAPI(request, new URL(request.url), liveConfig, {
          createManagementConvergeCodex: catalogConvergenceFactory(),
        });
      };

      const canonical = await patch("openai", { modelContextWindows: { "gpt-5.6-luna": 900000 } });
      expect(canonical?.status).toBe(200);
      expect(resolvedError).toHaveBeenCalledWith(
        "openai",
        expect.objectContaining({ baseUrl: canonicalDirect.baseUrl }),
        { allowBenchmarkAddresses: true },
      );
    } finally {
      resolvedError.mockRestore();
    }
  });

  test("PATCH destination benchmark exception stays scoped to the canonical openai row", async () => {
    // A non-canonical openai row and any OpenAI-LOOKING custom provider must not inherit
    // the fake-IP exception: their PATCHes still fail closed on benchmark answers.
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    const liveConfig: EpxConfig = {
      port: 0,
      defaultProvider: "openai",
      providers: {
        openai: { ...canonicalDirect },
        mirror: {
          adapter: "openai-chat",
          baseUrl: "https://mirror.example.test/v1",
          apiKey: "sk-secret-value",
        },
        "openai-proxy": {
          adapter: "openai-chat",
          baseUrl: "https://mirror.example.test/v1",
          apiKey: "sk-secret-value",
        },
      },
    };
    const resolvedError = spyOn(destinationPolicy, "providerDestinationResolvedError")
      .mockResolvedValue(
        "baseUrl hostname mirror.example.test resolves to a benchmark address (198.18.0.30); set allowPrivateNetwork:true only for intentionally local/self-hosted providers",
      );

    try {
      const patch = async (name: string, body: unknown) => {
        const request = new Request(`http://127.0.0.1/api/providers?name=${encodeURIComponent(name)}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        return handleManagementAPI(request, new URL(request.url), liveConfig, {
          createManagementConvergeCodex: catalogConvergenceFactory(),
        });
      };

      const custom = await patch("mirror", { defaultModel: "gpt-x" });
      expect(custom?.status).toBe(400);
      expect(resolvedError).toHaveBeenCalledWith(
        "mirror",
        expect.anything(),
        { allowBenchmarkAddresses: false },
      );

      // Non-canonical row named "openai"-adjacent: no exception either.
      const openaiProxy = await patch("openai-proxy", { defaultModel: "gpt-x" });
      expect(openaiProxy?.status).toBe(400);
      expect(resolvedError).toHaveBeenCalledWith(
        "openai-proxy",
        expect.anything(),
        { allowBenchmarkAddresses: false },
      );
    } finally {
      resolvedError.mockRestore();
    }
  });

  test("canonical OpenAI PATCH still rejects non-benchmark private destination answers", async () => {
    // The benchmark opt-in must not relax the rest of the SSRF guard: if the probe
    // classifies the canonical destination as loopback/private/metadata, the PATCH fails.
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    const liveConfig: EpxConfig = {
      port: 0,
      defaultProvider: "openai",
      providers: {
        openai: { ...canonicalDirect },
      },
    };
    const resolvedError = spyOn(destinationPolicy, "providerDestinationResolvedError")
      .mockResolvedValue("baseUrl hostname chatgpt.com resolves to a loopback address (127.0.0.1); set allowPrivateNetwork:true only for intentionally local/self-hosted providers");

    try {
      const request = new Request("http://127.0.0.1/api/providers?name=openai", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ modelContextWindows: { "gpt-5.6-luna": 900000 } }),
      });
      const response = await handleManagementAPI(request, new URL(request.url), liveConfig, {
        createManagementConvergeCodex: catalogConvergenceFactory(),
      });
      expect(response?.status).toBe(400);
      expect(await response?.json()).toMatchObject({
        error: expect.stringContaining("loopback address"),
      });
      expect(resolvedError).toHaveBeenCalledWith(
        "openai",
        expect.anything(),
        { allowBenchmarkAddresses: true },
      );
    } finally {
      resolvedError.mockRestore();
    }
  });

});
