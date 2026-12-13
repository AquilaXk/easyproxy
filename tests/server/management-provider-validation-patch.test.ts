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

describe("provider management validation (patch and destination policy)", () => {
  test("disabled-only PATCH cannot re-enable a noncanonical openai row unchanged", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    const liveConfig: EpxConfig = {
      port: 0,
      hostname: "127.0.0.1",
      defaultProvider: "extra",
      openaiProviderTierVersion: 2,
      providers: {
        openai: {
          adapter: "openai-chat",
          baseUrl: "https://api.openai.com/v1",
          authMode: "key",
          apiKey: "sk-malformed",
          disabled: true,
        },
        extra: {
          adapter: "openai-chat",
          baseUrl: "https://extra.example.test/v1",
          liveModels: false,
          models: ["extra-model"],
        },
      },
    };
    saveConfig(liveConfig);

    const server = startServer(0);
    try {
      const rejected = await fetch(new URL("/api/providers?name=openai", server.url), {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ disabled: false }),
      });
      expect(rejected.status).toBe(400);
      expect(await rejected.json()).toMatchObject({
        error: expect.stringContaining("canonical built-in provider"),
      });

      const persisted = loadConfig();
      expect(persisted.providers.openai).toMatchObject({
        adapter: "openai-chat",
        baseUrl: "https://api.openai.com/v1",
        authMode: "key",
        disabled: true,
      });
    } finally {
      await server.stop(true);
    }
  });

  test("disabled-only PATCH re-enables canonical openai and fills missing pool mode", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    saveConfig({
      port: 0,
      hostname: "127.0.0.1",
      defaultProvider: "extra",
      openaiProviderTierVersion: 2,
      providers: {
        openai: {
          adapter: "openai-responses",
          baseUrl: "https://chatgpt.com/backend-api/codex",
          authMode: "forward",
          disabled: true,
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
      const enabled = await fetch(new URL("/api/providers?name=openai", server.url), {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ disabled: false }),
      });
      expect(enabled.status).toBe(200);
      expect(await enabled.json()).toMatchObject({ success: true, name: "openai", disabled: false });

      const persisted = loadConfig();
      expect(persisted.providers.openai).toEqual({
        adapter: "openai-responses",
        baseUrl: "https://chatgpt.com/backend-api/codex",
        authMode: "forward",
        codexAccountMode: "pool",
      });
      expect(persisted.providers.openai.disabled).toBeUndefined();
    } finally {
      await server.stop(true);
    }
  });

  test("disabled OpenAI recovery accepts pure Clash fake-IP via destination check", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    const liveConfig: EpxConfig = {
      port: 0,
      hostname: "127.0.0.1",
      defaultProvider: "extra",
      openaiProviderTierVersion: 2,
      providers: {
        openai: {
          adapter: "openai-responses",
          baseUrl: "https://chatgpt.com/backend-api/codex",
          authMode: "forward",
          disabled: true,
        },
        extra: {
          adapter: "openai-chat",
          baseUrl: "https://extra.example.test/v1",
          liveModels: false,
          models: ["extra-model"],
        },
      },
    };
    saveConfig(liveConfig);
    const resolvedError = spyOn(destinationPolicy, "providerDestinationResolvedError")
      .mockImplementation(async (_name, provider, options) => {
        expect(provider).toEqual({ baseUrl: "https://chatgpt.com/backend-api/codex" });
        expect(options).toEqual({ allowBenchmarkAddresses: true });
        return null; // pure 198.18/19 allowed by the policy opt-in
      });

    try {
      const request = new Request("http://127.0.0.1/api/providers?name=openai", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ disabled: false }),
      });
      const response = await handleManagementAPI(request, new URL(request.url), liveConfig, {
        createManagementConvergeCodex: catalogConvergenceFactory(),
      });
      expect(response?.status).toBe(200);
      expect(resolvedError).toHaveBeenCalledTimes(1);
      expect(liveConfig.providers.openai?.disabled).toBeUndefined();
    } finally {
      resolvedError.mockRestore();
    }
  });

  test("disabled OpenAI recovery rejects loopback, RFC1918, and metadata and stays disabled", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    const disabledCanonical = {
      adapter: "openai-responses",
      baseUrl: "https://chatgpt.com/backend-api/codex",
      authMode: "forward",
      disabled: true,
    } as const;
    const liveConfig: EpxConfig = {
      port: 0,
      hostname: "127.0.0.1",
      defaultProvider: "extra",
      openaiProviderTierVersion: 2,
      providers: {
        openai: { ...disabledCanonical },
        extra: {
          adapter: "openai-chat",
          baseUrl: "https://extra.example.test/v1",
          liveModels: false,
          models: ["extra-model"],
        },
      },
    };
    saveConfig(liveConfig);

    const failures = [
      "baseUrl hostname chatgpt.com resolves to a loopback address (127.0.0.1); set allowPrivateNetwork:true only for intentionally local/self-hosted providers",
      "baseUrl hostname chatgpt.com resolves to a private-network address (10.0.0.5); set allowPrivateNetwork:true only for intentionally local/self-hosted providers",
      "baseUrl hostname chatgpt.com resolves to a blocked metadata endpoint (169.254.169.254)",
    ];
    const resolvedError = spyOn(destinationPolicy, "providerDestinationResolvedError");

    try {
      for (const error of failures) {
        liveConfig.providers.openai = { ...disabledCanonical };
        saveConfig(liveConfig);
        resolvedError.mockResolvedValueOnce(error);

        const request = new Request("http://127.0.0.1/api/providers?name=openai", {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ disabled: false }),
        });
        const response = await handleManagementAPI(request, new URL(request.url), liveConfig, {
          createManagementConvergeCodex: catalogConvergenceFactory(),
        });
        expect(response?.status).toBe(400);
        expect(await response?.json()).toMatchObject({ error });
        expect(liveConfig.providers.openai).toEqual(disabledCanonical);
        expect(loadConfig().providers.openai).toMatchObject({ disabled: true });
      }
      expect(resolvedError).toHaveBeenCalledTimes(failures.length);
      expect(resolvedError).toHaveBeenCalledWith(
        "openai",
        { baseUrl: "https://chatgpt.com/backend-api/codex" },
        { allowBenchmarkAddresses: true },
      );
    } finally {
      resolvedError.mockRestore();
    }
  });

  test("disabled OpenAI recovery ignores persisted allowPrivateNetwork for DNS guard", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    const liveConfig: EpxConfig = {
      port: 0,
      hostname: "127.0.0.1",
      defaultProvider: "extra",
      openaiProviderTierVersion: 2,
      providers: {
        openai: {
          adapter: "openai-responses",
          baseUrl: "https://chatgpt.com/backend-api/codex",
          authMode: "forward",
          allowPrivateNetwork: true,
          disabled: true,
        },
        extra: {
          adapter: "openai-chat",
          baseUrl: "https://extra.example.test/v1",
          liveModels: false,
          models: ["extra-model"],
        },
      },
    };
    saveConfig(liveConfig);
    const resolvedError = spyOn(destinationPolicy, "providerDestinationResolvedError")
      .mockImplementation(async (_name, provider, options) => {
        expect(provider).toEqual({ baseUrl: "https://chatgpt.com/backend-api/codex" });
        expect(Object.hasOwn(provider as object, "allowPrivateNetwork")).toBe(false);
        expect(options).toEqual({ allowBenchmarkAddresses: true });
        return "baseUrl hostname chatgpt.com resolves to a private-network address (10.0.0.5); set allowPrivateNetwork:true only for intentionally local/self-hosted providers";
      });

    try {
      const request = new Request("http://127.0.0.1/api/providers?name=openai", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ disabled: false }),
      });
      const response = await handleManagementAPI(request, new URL(request.url), liveConfig, {
        createManagementConvergeCodex: catalogConvergenceFactory(),
      });
      expect(response?.status).toBe(400);
      expect(liveConfig.providers.openai).toMatchObject({
        disabled: true,
        allowPrivateNetwork: true,
      });
      expect(loadConfig().providers.openai).toMatchObject({
        disabled: true,
        allowPrivateNetwork: true,
      });
    } finally {
      resolvedError.mockRestore();
    }
  });

  test("disabled OpenAI recovery strips allowPrivateNetwork after successful re-enable", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    const liveConfig: EpxConfig = {
      port: 0,
      hostname: "127.0.0.1",
      defaultProvider: "extra",
      openaiProviderTierVersion: 2,
      providers: {
        openai: {
          adapter: "openai-responses",
          baseUrl: "https://chatgpt.com/backend-api/codex",
          authMode: "forward",
          allowPrivateNetwork: true,
          disabled: true,
        },
        extra: {
          adapter: "openai-chat",
          baseUrl: "https://extra.example.test/v1",
          liveModels: false,
          models: ["extra-model"],
        },
      },
    };
    saveConfig(liveConfig);
    const resolvedError = spyOn(destinationPolicy, "providerDestinationResolvedError")
      .mockResolvedValue(null);

    try {
      const request = new Request("http://127.0.0.1/api/providers?name=openai", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ disabled: false }),
      });
      const response = await handleManagementAPI(request, new URL(request.url), liveConfig, {
        createManagementConvergeCodex: catalogConvergenceFactory(),
      });
      expect(response?.status).toBe(200);
      expect(liveConfig.providers.openai).toEqual({
        adapter: "openai-responses",
        baseUrl: "https://chatgpt.com/backend-api/codex",
        authMode: "forward",
        codexAccountMode: "pool",
      });
      expect(Object.hasOwn(liveConfig.providers.openai as object, "allowPrivateNetwork")).toBe(false);
      expect(Object.hasOwn(loadConfig().providers.openai as object, "allowPrivateNetwork")).toBe(false);
    } finally {
      resolvedError.mockRestore();
    }
  });

  for (const [label, baseUrl] of [
    ["uppercase host", "https://CHATGPT.com/backend-api/codex"],
    ["explicit :443 port", "https://chatgpt.com:443/backend-api/codex"],
  ] as const) {
    test(`disabled-only PATCH normalizes ${label} before save-and-reload`, async () => {
      if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
      mkdirSync(TEST_DIR, { recursive: true });
      process.env.EASYPROXY_HOME = TEST_DIR;
      saveConfig({
        port: 0,
        hostname: "127.0.0.1",
        defaultProvider: "extra",
        openaiProviderTierVersion: 2,
        providers: {
          openai: {
            adapter: "openai-responses",
            baseUrl,
            authMode: "forward",
            disabled: true,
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
        const enabled = await fetch(new URL("/api/providers?name=openai", server.url), {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ disabled: false }),
        });
        expect(enabled.status).toBe(200);

        const afterSave = loadConfig();
        expect(afterSave.providers.openai).toEqual({
          adapter: "openai-responses",
          baseUrl: "https://chatgpt.com/backend-api/codex",
          authMode: "forward",
          codexAccountMode: "pool",
        });

        // Second load proves the persisted row survives config-schema restart checks.
        const afterReload = loadConfig();
        expect(afterReload.providers.openai.baseUrl).toBe("https://chatgpt.com/backend-api/codex");
        expect(afterReload.providers.openai.codexAccountMode).toBe("pool");
        expect(afterReload.providers.openai.disabled).toBeUndefined();
      } finally {
        await server.stop(true);
      }
    });
  }

  test("provider mode PATCH is strict, persists live state, clears caches and affinity, and primes Pool only", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    const liveConfig: EpxConfig = {
      port: 0,
      hostname: "127.0.0.1",
      defaultProvider: "openai",
      openaiProviderTierVersion: 2,
      providers: {
        openai: { ...canonicalDirect, disabled: true },
        extra: { adapter: "openai-chat", baseUrl: "https://extra.example.test/v1" },
      },
    };
    saveConfig(liveConfig);
    let affinityClears = 0;
    let quotaCacheClears = 0;
    let catalogRefreshes = 0;
    const primes: string[] = [];
    const deps = {
      clearThreadAccountMap: () => { affinityClears += 1; },
      clearProviderQuotaCache: () => { quotaCacheClears += 1; },
      createManagementConvergeCodex: catalogConvergenceFactory(() => { catalogRefreshes += 1; }),
      primeCodexPoolQuotas: (_config: EpxConfig, reason: string) => { primes.push(reason); },
    };
    const patch = async (name: string, body: unknown) => {
      const req = new Request(`http://127.0.0.1/api/providers?name=${name}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return handleManagementAPI(req, new URL(req.url), liveConfig, deps);
    };

    for (const body of [
      {},
      { disabled: false, codexAccountMode: "pool" },
      { codexAccountMode: "pool", unknown: true },
      { codexAccountMode: 1 },
      { codexAccountMode: "invalid" },
    ]) {
      expect((await patch("openai", body))?.status).toBe(400);
    }
    expect((await patch("extra", { codexAccountMode: "pool" }))?.status).toBe(400);
    expect(affinityClears).toBe(0);
    expect(quotaCacheClears).toBe(0);
    expect(primes).toEqual([]);
    expect(catalogRefreshes).toBe(0);

    const direct = await patch("openai", { codexAccountMode: "direct" });
    expect(direct?.status).toBe(200);
    expect(await direct?.json()).toEqual({ success: true, name: "openai", codexAccountMode: "direct" });
    expect(liveConfig.providers.openai).toMatchObject({ disabled: true, codexAccountMode: "direct" });
    expect(loadConfig().providers.openai).toMatchObject({ disabled: true, codexAccountMode: "direct" });
    expect({ affinityClears, quotaCacheClears, catalogRefreshes, primes }).toEqual({
      affinityClears: 1,
      quotaCacheClears: 1,
      catalogRefreshes: 0,
      primes: [],
    });

    const pool = await patch("openai", { codexAccountMode: "pool" });
    expect(pool?.status).toBe(200);
    expect(await pool?.json()).toEqual({ success: true, name: "openai", codexAccountMode: "pool" });
    expect(liveConfig.providers.openai).toMatchObject({ disabled: true, codexAccountMode: "pool" });
    expect(loadConfig().providers.openai).toMatchObject({ disabled: true, codexAccountMode: "pool" });
    expect({ affinityClears, quotaCacheClears, catalogRefreshes, primes }).toEqual({
      affinityClears: 2,
      quotaCacheClears: 2,
      catalogRefreshes: 0,
      primes: ["mode-change"],
    });
  });

  test("xAI wire selection reports effective state and persists later Chat opt-in across provider overwrite", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    const liveConfig: EpxConfig = {
      port: 0,
      hostname: "127.0.0.1",
      defaultProvider: "xai",
      providers: {
        xai: {
          adapter: "openai-chat",
          baseUrl: "https://api.x.ai/v1",
          authMode: "oauth",
          xaiResponsesDefaultVersion: 2,
          modelAdapters: {
            "grok-4.6": "openai-chat",
            "other-model": "openai-chat",
          },
        },
        extra: {
          adapter: "openai-chat",
          baseUrl: "https://extra.example.test/v1",
        },
      },
    };
    saveConfig(liveConfig);
    const destinationProbe = spyOn(destinationPolicy, "providerDestinationResolvedError")
      .mockResolvedValue(null);
    const request = async (name: string, body: unknown) => {
      const req = new Request(`http://127.0.0.1/api/providers?name=${name}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return handleManagementAPI(req, new URL(req.url), liveConfig, {
        createManagementConvergeCodex: catalogConvergenceFactory(),
      });
    };

    try {
      const listedRequest = new Request("http://127.0.0.1/api/providers");
      const listedResponse = await handleManagementAPI(
        listedRequest,
        new URL(listedRequest.url),
        liveConfig,
        { createManagementConvergeCodex: catalogConvergenceFactory() },
      );
      const listed = await listedResponse!.json() as Array<Record<string, unknown>>;
      expect(listed.find(row => row.name === "xai")?.xaiResponsesOptInState).toBe("mixed");
      expect(listed.find(row => row.name === "extra")).not.toHaveProperty("xaiResponsesOptInState");
      const configDto = safeConfigDTO(liveConfig) as {
        providers: Record<string, { xaiResponsesOptInState?: boolean | "mixed" }>;
      };
      expect(configDto.providers.xai?.xaiResponsesOptInState).toBe("mixed");

      const wrongProvider = await request("extra", { xaiResponsesOptIn: true });
      expect(wrongProvider?.status).toBe(400);
      expect(await wrongProvider?.json()).toEqual({
        error: "xaiResponsesOptIn is valid only for provider xai",
      });
      expect((await request("xai", { xaiResponsesOptIn: "true" }))?.status).toBe(400);

      const enabled = await request("xai", { xaiResponsesOptIn: true });
      expect(enabled?.status).toBe(200);
      expect(await enabled?.json()).toMatchObject({
        success: true,
        name: "xai",
        xaiResponsesOptInState: true,
      });
      expect(liveConfig.providers.xai?.modelAdapters).toEqual({
        "grok-4.6": "openai-responses",
        "grok-4.5": "openai-responses",
        "other-model": "openai-chat",
      });
      expect(loadConfig().providers.xai?.modelAdapters).toEqual(liveConfig.providers.xai?.modelAdapters);

      for (const model of ["grok-4.6", "grok-4.5"]) {
        expect(fastPolicyForModel(liveConfig.providers.xai!, model, "xai").adapter)
          .toBe("openai-responses");
        expect(resolveWireProtocolOverride("xai", model, liveConfig.providers.xai!).adapter)
          .toBe("openai-responses");
      }

      const cleared = await request("xai", { xaiResponsesOptIn: false });
      expect(cleared?.status).toBe(200);
      expect(await cleared?.json()).toMatchObject({
        success: true,
        name: "xai",
        xaiResponsesOptInState: false,
      });
      const chatAdapters = { "grok-4.6": "openai-chat", "grok-4.5": "openai-chat", "other-model": "openai-chat" };
      expect(liveConfig.providers.xai?.modelAdapters).toEqual(chatAdapters);
      expect(loadConfig().providers.xai?.modelAdapters).toEqual(chatAdapters);
      expect(loadConfig().providers.xai?.xaiResponsesDefaultVersion).toBe(2);
      for (const model of ["grok-4.6", "grok-4.5"]) {
        expect(resolveWireProtocolOverride("xai", model, liveConfig.providers.xai!).adapter).toBe("openai-chat");
      }
      const overwrite = new Request("http://127.0.0.1/api/providers", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "xai", provider: {
          adapter: "openai-chat", baseUrl: "https://api.x.ai/v1", authMode: "oauth", note: "edited",
        } }),
      });
      const overwritten = await handleManagementAPI(overwrite, new URL(overwrite.url), liveConfig, {
        createManagementConvergeCodex: catalogConvergenceFactory(),
      });
      expect(overwritten?.status).toBe(200);
      expect(loadConfig().providers.xai?.modelAdapters).toEqual(chatAdapters);
      expect(loadConfig().providers.xai?.xaiResponsesDefaultVersion).toBe(2);
    } finally {
      destinationProbe.mockRestore();
    }
  });

  test("provider PATCH field-mask edits non-reserved providers and rejects unsafe fields (WP040)", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    const liveConfig: EpxConfig = {
      port: 0,
      hostname: "127.0.0.1",
      defaultProvider: "openai",
      openaiProviderTierVersion: 2,
      providers: {
        openai: { ...canonicalDirect },
        extra: { adapter: "openai-chat", baseUrl: "https://extra.example.test/v1", apiKey: "sk-existing", note: "old note" },
        gateway: { adapter: "anthropic", baseUrl: "https://gateway.example.test/v1", apiKey: "sk-gateway" },
        nvidia: { adapter: "openai-chat", baseUrl: "https://integrate.api.nvidia.com/v1", apiKey: "sk-nvidia" },
        ollama: { adapter: "openai-chat", baseUrl: "http://localhost:11434/v1" },
      },
    };
    saveConfig(liveConfig);
    let catalogRefreshes = 0;
    const patch = async (name: string, body: unknown) => {
      const req = new Request(`http://127.0.0.1/api/providers?name=${name}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return handleManagementAPI(req, new URL(req.url), liveConfig, {
        createManagementConvergeCodex: catalogConvergenceFactory(() => { catalogRefreshes += 1; }),
      });
    };

    // Editor happy path: multiple fields in one call; validation runs on the MERGED provider.
    const edit = await patch("extra", { defaultModel: "m-1", note: "fresh note", baseUrl: "https://extra2.example.test/v1" });
    expect(edit?.status).toBe(200);
    expect(await edit?.json()).toMatchObject({ success: true, name: "extra", hasApiKey: true });
    expect(liveConfig.providers.extra).toMatchObject({
      baseUrl: "https://extra2.example.test/v1",
      defaultModel: "m-1",
      note: "fresh note",
      apiKey: "sk-existing", // untouched — keys are not writable through PATCH
    });
    expect(catalogRefreshes).toBe(1);

    // Empty defaultModel/note clear the fields.
    const clear = await patch("extra", { defaultModel: "", note: "" });
    expect(clear?.status).toBe(200);
    expect(liveConfig.providers.extra.defaultModel).toBeUndefined();
    expect(liveConfig.providers.extra.note).toBeUndefined();

    // apiKey is hard-rejected toward the key endpoints.
    const keyWrite = await patch("extra", { apiKey: "sk-new" });
    expect(keyWrite?.status).toBe(400);
    expect(await keyWrite?.json()).toMatchObject({ error: expect.stringContaining("API-key endpoints") });
    expect(liveConfig.providers.extra.apiKey).toBe("sk-existing");

    // Key-auth Anthropic gateways can select bearer; other adapters and auth modes cannot.
    const bearer = await patch("gateway", { apiKeyTransport: "bearer" });
    expect(bearer?.status).toBe(200);
    expect(liveConfig.providers.gateway.apiKeyTransport).toBe("bearer");
    expect((await patch("gateway", { apiKeyTransport: "invalid" }))?.status).toBe(400);
    expect((await patch("extra", { apiKeyTransport: "bearer" }))?.status).toBe(400);
    expect((await patch("gateway", { authMode: "oauth" }))?.status).toBe(400);
    const clearTransport = await patch("gateway", { apiKeyTransport: "" });
    expect(clearTransport?.status).toBe(200);
    expect(liveConfig.providers.gateway.apiKeyTransport).toBeUndefined();

    // authMode local is guarded by the registry: nvidia (key) → 400; ollama (local) → ok.
    const nvidiaLocal = await patch("nvidia", { authMode: "local" });
    expect(nvidiaLocal?.status).toBe(400);
    expect(await nvidiaLocal?.json()).toMatchObject({ error: expect.stringContaining("local") });
    const ollamaLocal = await patch("ollama", { authMode: "local" });
    expect(ollamaLocal?.status).toBe(200);
    expect(liveConfig.providers.ollama.authMode).toBe("local");

    // codexAccountMode cannot be combined with editor fields (side-effect path stays isolated).
    const combined = await patch("openai", { codexAccountMode: "pool", note: "x" });
    expect(combined?.status).toBe(400);

    // Editing the canonical openai shape fails the seed guard.
    const openaiEdit = await patch("openai", { baseUrl: "https://evil.example.test" });
    expect(openaiEdit?.status).toBe(400);
    expect(await openaiEdit?.json()).toMatchObject({ error: expect.stringContaining("canonical") });

    // Unknown-only bodies are rejected.
    expect((await patch("extra", { bogus: 1 }))?.status).toBe(400);
  });

  test("provider management exposes and persists context-window hints for Models GUI (#1073)", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    const liveConfig: EpxConfig = {
      port: 0,
      hostname: "127.0.0.1",
      defaultProvider: "openai",
      openaiProviderTierVersion: 2,
      providers: {
        openai: { ...canonicalDirect },
        relay: {
          adapter: "openai-chat",
          baseUrl: "https://relay.example.test/v1",
          apiKey: "sk-existing",
          allowPrivateNetwork: true,
          models: ["wide", "narrow"],
          contextWindow: 256_000,
          modelContextWindows: { narrow: 64_000 },
          modelContextTiers: { narrow: "default" },
          modelAutoCompactTokenLimits: { narrow: 32_000 },
          modelSupportsServiceTier: { narrow: false },
        },
      },
    };
    saveConfig(liveConfig);

    const request = async (method: "GET" | "PATCH", body?: unknown) => {
      const req = new Request("http://127.0.0.1/api/providers?name=relay", {
        method,
        headers: body === undefined ? undefined : { "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return handleManagementAPI(req, new URL(req.url), liveConfig, {
        createManagementConvergeCodex: catalogConvergenceFactory(() => {}),
      });
    };

    const listed = await request("GET");
    expect(listed?.status).toBe(200);
    const rows = await listed!.json() as Array<{
      name: string;
      contextWindow?: number;
      modelContextWindows?: Record<string, number>;
      modelContextTiers?: Record<string, "default" | "long_context">;
      modelAutoCompactTokenLimits?: Record<string, number>;
    }>;
    expect(rows.find(row => row.name === "relay")).toMatchObject({
      contextWindow: 256_000,
      modelContextWindows: { narrow: 64_000 },
      modelContextTiers: { narrow: "default" },
      modelAutoCompactTokenLimits: { narrow: 32_000 },
      modelSupportsServiceTier: { narrow: false },
    });

    const updated = await request("PATCH", {
      contextWindow: 350_000,
      modelContextWindows: { wide: 350_000 },
      modelContextTiers: { wide: "long_context" },
      modelAutoCompactTokenLimits: { wide: 100_000 },
      modelSupportsServiceTier: { wide: true },
    });
    expect(updated?.status).toBe(200);
    expect(liveConfig.providers.relay).toMatchObject({
      contextWindow: 350_000,
      modelContextWindows: { wide: 350_000, narrow: 64_000 },
      modelContextTiers: { wide: "long_context", narrow: "default" },
      modelAutoCompactTokenLimits: { wide: 100_000, narrow: 32_000 },
      modelSupportsServiceTier: { wide: true, narrow: false },
    });
    expect(loadConfig().providers.relay).toMatchObject({
      contextWindow: 350_000,
      modelContextWindows: { wide: 350_000, narrow: 64_000 },
      modelContextTiers: { wide: "long_context", narrow: "default" },
      modelAutoCompactTokenLimits: { wide: 100_000, narrow: 32_000 },
      modelSupportsServiceTier: { wide: true, narrow: false },
    });

    for (const invalid of [
      { contextWindow: 0 },
      { contextWindow: 1.5 },
      // `Number.isInteger(1e100)` is true, so an integer check alone lets this through. It
      // would then serialize into the catalog as an enormous number and can make Codex reject
      // the whole file — the failure surfaces far from the PATCH that caused it.
      { contextWindow: 1e100 },
      { modelContextWindows: { wide: 1e100 } },
      { modelContextWindows: { "": 100_000 } },
      { modelContextWindows: { wide: -1 } },
      { modelContextTiers: [] },
      { modelContextTiers: { wide: "unsupported" } },
      { modelContextTiers: { "": "default" } },
      { modelAutoCompactTokenLimits: { wide: 1e100 } },
      { modelAutoCompactTokenLimits: { "": 100_000 } },
      { modelAutoCompactTokenLimits: { constructor: 100_000 } },
      { modelSupportsServiceTier: { wide: "yes" } },
      { modelSupportsServiceTier: { "": true } },
    ]) {
      expect((await request("PATCH", invalid))?.status).toBe(400);
    }
    expect(liveConfig.providers.relay).toMatchObject({
      contextWindow: 350_000,
      modelContextWindows: { wide: 350_000, narrow: 64_000 },
      modelContextTiers: { wide: "long_context", narrow: "default" },
      modelAutoCompactTokenLimits: { wide: 100_000, narrow: 32_000 },
      modelSupportsServiceTier: { wide: true, narrow: false },
    });

    expect((await request("PATCH", { modelContextWindows: { wide: null } }))?.status).toBe(200);
    expect(liveConfig.providers.relay.modelContextWindows).toEqual({ narrow: 64_000 });

    expect((await request("PATCH", { modelAutoCompactTokenLimits: { wide: null } }))?.status).toBe(200);
    expect(liveConfig.providers.relay.modelAutoCompactTokenLimits).toEqual({ narrow: 32_000 });
    expect(loadConfig().providers.relay.modelAutoCompactTokenLimits).toEqual({ narrow: 32_000 });

    expect((await request("PATCH", { modelSupportsServiceTier: { wide: null } }))?.status).toBe(200);
    expect(liveConfig.providers.relay.modelSupportsServiceTier).toEqual({ narrow: false });

    const cleared = await request("PATCH", {
      contextWindow: null,
      modelContextWindows: null,
      modelContextTiers: null,
      modelAutoCompactTokenLimits: null,
      modelSupportsServiceTier: null,
    });
    expect(cleared?.status).toBe(200);
    expect(liveConfig.providers.relay.contextWindow).toBeUndefined();
    expect(liveConfig.providers.relay.modelContextWindows).toBeUndefined();
    expect(liveConfig.providers.relay.modelContextTiers).toBeUndefined();
    expect(liveConfig.providers.relay.modelAutoCompactTokenLimits).toBeUndefined();
    expect(liveConfig.providers.relay.modelSupportsServiceTier).toBeUndefined();
    expect(loadConfig().providers.relay.modelAutoCompactTokenLimits).toBeUndefined();
  });

  test("provider PATCH manages custom headers with merge and clear semantics", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    const liveConfig: EpxConfig = {
      port: 0,
      hostname: "127.0.0.1",
      defaultProvider: "openai",
      openaiProviderTierVersion: 2,
      providers: {
        openai: { ...canonicalDirect },
        agw: { adapter: "openai-chat", baseUrl: "https://agw.example.test/v1", apiKey: "sk-agw" },
      },
    };
    saveConfig(liveConfig);
    let catalogRefreshes = 0;
    const patch = async (name: string, body: unknown) => {
      const req = new Request(`http://127.0.0.1/api/providers?name=${name}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return handleManagementAPI(req, new URL(req.url), liveConfig, {
        // This branch replaced the best-effort `refreshCodexCatalog` dep with the
        // convergence entry point; every other test in this file already wires it
        // that way, and this one arrived from dev still using the old shape.
        createManagementConvergeCodex: catalogConvergenceFactory(() => { catalogRefreshes += 1; }),
      });
    };

    // Set a fresh headers block.
    const set = await patch("agw", { headers: { "X-Custom": "v1", "anthropic-version": "2023-06-01" } });
    expect(set?.status).toBe(200);
    expect(liveConfig.providers.agw.headers).toEqual({ "X-Custom": "v1", "anthropic-version": "2023-06-01" });

    // Later patches merge, so adding one fingerprint header never drops the rest.
    const merge = await patch("agw", { headers: { "x-app": "cli" } });
    expect(merge?.status).toBe(200);
    expect(liveConfig.providers.agw.headers).toEqual({
      "X-Custom": "v1",
      "anthropic-version": "2023-06-01",
      "x-app": "cli",
    });

    // null and empty object both clear the whole block.
    expect((await patch("agw", { headers: null }))?.status).toBe(200);
    expect(liveConfig.providers.agw.headers).toBeUndefined();
    expect((await patch("agw", { headers: { "X-A": "b" } }))?.status).toBe(200);
    expect((await patch("agw", { headers: {} }))?.status).toBe(200);
    expect(liveConfig.providers.agw.headers).toBeUndefined();

    // Invalid shapes, sensitive headers, CRLF values, and non-string values are rejected.
    for (const invalid of [
      "nope",
      [],
      { Authorization: "Bearer sk" },
      { "X-Bad": "a\r\nb" },
      { "bad name": "v" },
      { "X-N": 42 },
    ]) {
      const rejected = await patch("agw", { headers: invalid });
      expect(rejected?.status).toBe(400);
    }
    expect(liveConfig.providers.agw.headers).toBeUndefined();
    expect(catalogRefreshes).toBeGreaterThan(0);
  });

  test("GET /api/providers exposes hasHeaders but never header names or values (#959)", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    const sentinelName = "x-fingerprint-sentinel";
    const sentinelValue = "sentinel-secret-header-value";
    const liveConfig: EpxConfig = {
      port: 0,
      hostname: "127.0.0.1",
      defaultProvider: "openai",
      openaiProviderTierVersion: 2,
      providers: {
        openai: { ...canonicalDirect },
        hdr: {
          adapter: "openai-chat",
          baseUrl: "http://127.0.0.1:9/v1",
          allowPrivateNetwork: true,
          headers: { [sentinelName]: sentinelValue },
        },
      },
    };
    saveConfig(liveConfig);
    const req = new Request("http://127.0.0.1/api/providers", { method: "GET" });
    const res = await handleManagementAPI(req, new URL(req.url), liveConfig, {});
    expect(res?.status).toBe(200);
    const raw = await res!.text();
    const rows = JSON.parse(raw) as { name: string; hasHeaders?: boolean }[];
    expect(rows.find(row => row.name === "hdr")?.hasHeaders).toBe(true);
    expect(rows.find(row => row.name === "openai")?.hasHeaders).toBe(false);
    expect(raw).not.toContain(sentinelName);
    expect(raw).not.toContain(sentinelValue);
  });
  test("provider PATCH merges headers case-insensitively", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    const liveConfig: EpxConfig = {
      port: 0,
      hostname: "127.0.0.1",
      defaultProvider: "openai",
      openaiProviderTierVersion: 2,
      providers: {
        openai: { ...canonicalDirect },
        hdr: { adapter: "openai-chat", baseUrl: "http://127.0.0.1:9/v1", allowPrivateNetwork: true },
      },
    };
    saveConfig(liveConfig);
    const patch = async (name: string, body: unknown) => {
      const req = new Request(`http://127.0.0.1/api/providers?name=${name}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return handleManagementAPI(req, new URL(req.url), liveConfig, {
        refreshCodexCatalog: async () => {},
      });
    };

    expect((await patch("hdr", { headers: { "X-Foo": "old" } }))?.status).toBe(200);
    expect(liveConfig.providers.hdr.headers).toEqual({ "X-Foo": "old" });
    // A casing-only update must replace the existing key, not leave both behind for
    // Headers normalization to combine into "x-foo: old, new".
    expect((await patch("hdr", { headers: { "x-foo": "new" } }))?.status).toBe(200);
    expect(liveConfig.providers.hdr.headers).toEqual({ "x-foo": "new" });
    expect(Object.keys(liveConfig.providers.hdr.headers!)).toHaveLength(1);
  });
  test("provider PATCH clear keeps registry static headers", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    const liveConfig: EpxConfig = {
      port: 0,
      hostname: "127.0.0.1",
      defaultProvider: "openai",
      openaiProviderTierVersion: 2,
      providers: {
        openai: { ...canonicalDirect },
        "meta-muse": {
          adapter: "openai-responses",
          baseUrl: "https://api.meta.ai/v1",
          authMode: "key",
          allowPrivateNetwork: true,
          headers: { "x-api-version": "1.0.0", "X-User": "v1" },
        },
      },
    };
    saveConfig(liveConfig);
    const patch = async (name: string, body: unknown) => {
      const req = new Request(`http://127.0.0.1/api/providers?name=${name}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return handleManagementAPI(req, new URL(req.url), liveConfig, {
        refreshCodexCatalog: async () => {},
      });
    };

    // Clearing user-managed headers must not delete the registry-owned static
    // metadata (meta-muse's User-Agent and x-api-version markers) the transport
    // relies on.
    expect((await patch("meta-muse", { headers: null }))?.status).toBe(200);
    expect(liveConfig.providers["meta-muse"].headers).toEqual({
      "User-Agent": "muse-build/1.3.0 (easyproxy compatibility)",
      "x-api-version": "1.0.0",
    });
    const saved = JSON.parse(readFileSync(join(TEST_DIR, "config.json"), "utf8")) as EpxConfig;
    expect(saved.providers["meta-muse"]?.headers).toEqual({
      "User-Agent": "muse-build/1.3.0 (easyproxy compatibility)",
      "x-api-version": "1.0.0",
    });
  });
  test("concurrent provider PATCHes serialize mixed fields and per-model soft budgets", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    const liveConfig: EpxConfig = {
      port: 0,
      hostname: "127.0.0.1",
      defaultProvider: "openai",
      openaiProviderTierVersion: 2,
      providers: {
        openai: { ...canonicalDirect },
        hdr: { adapter: "openai-chat", baseUrl: "http://127.0.0.1:9/v1", allowPrivateNetwork: true },
      },
    };
    saveConfig(liveConfig);
    const patch = async (name: string, body: unknown) => {
      const req = new Request(`http://127.0.0.1/api/providers?name=${name}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return handleManagementAPI(req, new URL(req.url), liveConfig, {
        refreshCodexCatalog: async () => {},
      });
    };

    // Both requests snapshot the same provider before either saves; the lock-scoped
    // re-apply must merge them instead of letting the later save erase the first.
    const [first, second] = await Promise.all([
      patch("hdr", { headers: { "X-A": "a" } }),
      patch("hdr", { headers: { "X-B": "b" } }),
    ]);
    expect(first?.status).toBe(200);
    expect(second?.status).toBe(200);
    expect(liveConfig.providers.hdr.headers).toEqual({ "X-A": "a", "X-B": "b" });

    const [third, fourth] = await Promise.all([
      patch("hdr", {
        headers: { "X-C": "c" },
        modelAutoCompactTokenLimits: { m1: 80_000 },
      }),
      patch("hdr", { modelAutoCompactTokenLimits: { m2: 64_000 } }),
    ]);
    expect(third?.status).toBe(200);
    expect(fourth?.status).toBe(200);
    expect(liveConfig.providers.hdr.headers).toEqual({ "X-A": "a", "X-B": "b", "X-C": "c" });
    expect(liveConfig.providers.hdr.modelAutoCompactTokenLimits).toEqual({ m1: 80_000, m2: 64_000 });
    expect(loadConfig().providers.hdr.modelAutoCompactTokenLimits).toEqual({ m1: 80_000, m2: 64_000 });
  });
  test("provider context-cap API persists toggles and annotates model rows", async () => {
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
          liveModels: false,
          models: ["wide-model", "small-model"],
          modelContextWindows: {
            "wide-model": 500_000,
            "small-model": 64_000,
          },
        },
      },
    });

    const server = startServer(0);
    try {
      const initial = await fetch(new URL("/api/provider-context-caps", server.url));
      expect(initial.status).toBe(200);
      expect(await initial.json()).toMatchObject({ cap: 350_000, caps: {} });

      const enabled = await fetch(new URL("/api/provider-context-caps", server.url), {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "test-openai", enabled: true }),
      });
      expect(enabled.status).toBe(200);
      expect(await enabled.json()).toMatchObject({ ok: true, caps: { "test-openai": 350_000 } });

      const models = await fetch(new URL("/api/models", server.url));
      expect(models.status).toBe(200);
      const body = await models.json() as Array<{ id: string; contextWindow?: number; contextCap?: number; contextCapped?: boolean }>;
      expect(body.find(m => m.id === "wide-model")).toMatchObject({
        contextWindow: 350_000,
        contextCap: 350_000,
        contextCapped: true,
      });
      expect(body.find(m => m.id === "small-model")).toMatchObject({
        contextWindow: 64_000,
        contextCap: 350_000,
        contextCapped: false,
      });

      const unknown = await fetch(new URL("/api/provider-context-caps", server.url), {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "missing", enabled: true }),
      });
      expect(unknown.status).toBe(404);

      const disabled = await fetch(new URL("/api/provider-context-caps", server.url), {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "test-openai", enabled: false }),
      });
      expect(disabled.status).toBe(200);
      expect(await disabled.json()).toMatchObject({ ok: true, caps: {} });
      expect(loadConfig().providerContextCapValues?.["test-openai"]).toBe(350_000);
      const uncapped = await fetch(new URL("/api/models", server.url));
      expect(uncapped.status).toBe(200);
      const uncappedRows = await uncapped.json() as Array<{ id: string; contextWindow?: number; contextCap?: number }>;
      const wide = uncappedRows.find(row => row.id === "wide-model");
      expect(wide).toMatchObject({ contextWindow: 500_000 });
      expect(wide?.contextCap).toBeUndefined();
    } finally {
      await server.stop(true);
    }
  });

  test("provider context-cap API supports global value and set-all toggles", async () => {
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
          liveModels: false,
          models: ["wide-model"],
          modelContextWindows: { "wide-model": 800_000 },
        },
        other: {
          adapter: "openai-chat",
          baseUrl: "https://api2.example.test/v1",
          apiKey: "sk-secret-value-2",
          liveModels: false,
          models: ["other-model"],
          modelContextWindows: { "other-model": 800_000 },
        },
      },
    });

    const server = startServer(0);
    try {
      const initial = await fetch(new URL("/api/provider-context-caps", server.url));
      expect(await initial.json()).toMatchObject({ cap: 350_000, value: 350_000, caps: {} });

      // Enable one provider, then change the global value WITHOUT setAll: the enabled provider
      // keeps its own value and only the shared default changes.
      await fetch(new URL("/api/provider-context-caps", server.url), {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "test-openai", enabled: true }),
      });
      const valued = await fetch(new URL("/api/provider-context-caps", server.url), {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ value: 500_000 }),
      });
      expect(valued.status).toBe(200);
      expect(await valued.json()).toMatchObject({ ok: true, value: 500_000, caps: { "test-openai": 350_000 } });

      // Enabling another provider now uses the current global value, not the constant.
      const enabledAfter = await fetch(new URL("/api/provider-context-caps", server.url), {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "other", enabled: true }),
      });
      expect(await enabledAfter.json()).toMatchObject({ caps: { "test-openai": 350_000, other: 500_000 } });

      // Catalog reflects each provider's own cap, not the shared default.
      const models = await fetch(new URL("/api/models", server.url));
      const body = await models.json() as Array<{ id: string; contextWindow?: number; contextCap?: number }>;
      expect(body.find(m => m.id === "wide-model")).toMatchObject({ contextWindow: 350_000, contextCap: 350_000 });

      // Changing the global value WITH setAll re-points every enabled provider.
      const valuedAll = await fetch(new URL("/api/provider-context-caps", server.url), {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ value: 600_000, setAll: true }),
      });
      expect(await valuedAll.json()).toMatchObject({ ok: true, value: 600_000, caps: { "test-openai": 600_000, other: 600_000 } });

      // Set-all off clears every cap.
      const cleared = await fetch(new URL("/api/provider-context-caps", server.url), {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ setAll: false }),
      });
      expect(await cleared.json()).toMatchObject({ ok: true, value: 600_000, caps: {} });

      // Set-all on caps every provider at the current value.
      const all = await fetch(new URL("/api/provider-context-caps", server.url), {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ setAll: true }),
      });
      expect(await all.json()).toMatchObject({ ok: true, caps: { "test-openai": 600_000, other: 600_000 } });

      // Per-provider PUT with an explicit value touches only that provider.
      const perProvider = await fetch(new URL("/api/provider-context-caps", server.url), {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "test-openai", enabled: true, value: 250_000 }),
      });
      expect(await perProvider.json()).toMatchObject({ ok: true, caps: { "test-openai": 250_000, other: 600_000 } });

      // Enabling a provider with an explicit value uses that value, not the global default.
      const perProviderDisable = await fetch(new URL("/api/provider-context-caps", server.url), {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "test-openai", enabled: false }),
      });
      expect(await perProviderDisable.json()).toMatchObject({ ok: true, caps: { other: 600_000 } });
      const perProviderEnableValue = await fetch(new URL("/api/provider-context-caps", server.url), {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "test-openai", enabled: true, value: 128_000 }),
      });
      expect(await perProviderEnableValue.json()).toMatchObject({ ok: true, caps: { "test-openai": 128_000, other: 600_000 } });

      // Invalid global value is rejected.
      const bad = await fetch(new URL("/api/provider-context-caps", server.url), {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ value: 0 }),
      });
      expect(bad.status).toBe(400);

      // Invalid per-provider value is rejected before mutating config: the provider cap
      // must not fall back to the global default.
      const badPerProvider = await fetch(new URL("/api/provider-context-caps", server.url), {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "test-openai", enabled: true, value: 0 }),
      });
      expect(badPerProvider.status).toBe(400);
      const afterBadPerProvider = await fetch(new URL("/api/provider-context-caps", server.url));
      expect(await afterBadPerProvider.json()).toMatchObject({ value: 600_000, caps: { "test-openai": 128_000, other: 600_000 } });

      // A non-boolean setAll accompanying a global value is rejected before mutating config.
      const badSetAll = await fetch(new URL("/api/provider-context-caps", server.url), {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ value: 700_000, setAll: "yes" }),
      });
      expect(badSetAll.status).toBe(400);
      const afterBadSetAll = await fetch(new URL("/api/provider-context-caps", server.url));
      expect(await afterBadSetAll.json()).toMatchObject({ value: 600_000, caps: { "test-openai": 128_000, other: 600_000 } });

      // A provider field with a wrongly-typed enabled must not fall through to the global
      // value branch and change the global default.
      const badEnabled = await fetch(new URL("/api/provider-context-caps", server.url), {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "test-openai", enabled: "yes", value: 700_000 }),
      });
      expect(badEnabled.status).toBe(400);
      const afterBadEnabled = await fetch(new URL("/api/provider-context-caps", server.url));
      expect(await afterBadEnabled.json()).toMatchObject({ value: 600_000, caps: { "test-openai": 128_000, other: 600_000 } });

      // A provider update combined with setAll is rejected instead of silently ignoring setAll.
      const mixedPayload = await fetch(new URL("/api/provider-context-caps", server.url), {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "test-openai", enabled: true, setAll: true }),
      });
      expect(mixedPayload.status).toBe(400);
      const afterMixedPayload = await fetch(new URL("/api/provider-context-caps", server.url));
      expect(await afterMixedPayload.json()).toMatchObject({ value: 600_000, caps: { "test-openai": 128_000, other: 600_000 } });

      // A per-provider value that floors to zero (0.5) is rejected without mutating config:
      // it must not silently fall back to the global default.
      const floorZeroPerProvider = await fetch(new URL("/api/provider-context-caps", server.url), {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "test-openai", enabled: true, value: 0.5 }),
      });
      expect(floorZeroPerProvider.status).toBe(400);
      const afterFloorZeroPerProvider = await fetch(new URL("/api/provider-context-caps", server.url));
      expect(await afterFloorZeroPerProvider.json()).toMatchObject({ value: 600_000, caps: { "test-openai": 128_000, other: 600_000 } });

      // A global value that floors to zero is rejected the same way.
      const floorZeroGlobal = await fetch(new URL("/api/provider-context-caps", server.url), {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ value: 0.5 }),
      });
      expect(floorZeroGlobal.status).toBe(400);
      const afterFloorZeroGlobal = await fetch(new URL("/api/provider-context-caps", server.url));
      expect(await afterFloorZeroGlobal.json()).toMatchObject({ value: 600_000, caps: { "test-openai": 128_000, other: 600_000 } });

      // A non-object body (valid JSON) is rejected with 400 instead of crashing on
      // property access.
      const nonObject = await fetch(new URL("/api/provider-context-caps", server.url), {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify([1, 2, 3]),
      });
      expect(nonObject.status).toBe(400);
      const afterNonObject = await fetch(new URL("/api/provider-context-caps", server.url));
      expect(await afterNonObject.json()).toMatchObject({ value: 600_000, caps: { "test-openai": 128_000, other: 600_000 } });
    } finally {
      await server.stop(true);
    }
  });
});
