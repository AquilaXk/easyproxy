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

registerRelativeSendPathTests(TEST_DIR);

describe("provider quota routing state", () => {
  function quotaConfig(name = "openrouter", baseUrl = "https://openrouter.ai/api/v1"): EpxConfig {
    return { port: 10100, defaultProvider: name, providers: { [name]: {
      adapter: "openai-chat", authMode: "key", baseUrl, apiKey: "synthetic-probed-key",
    } } };
  }

  async function readQuota(cfg: EpxConfig, force = false) {
    const url = new URL(`http://localhost/api/provider-quotas${force ? "?refresh=1" : ""}`);
    const response = await handleManagementAPI(new Request(url), url, cfg);
    expect(response?.status).toBe(200);
    return response!.json();
  }

  beforeEach(() => {
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    clearProviderQuotaCache();
    setProviderQuotaBeforePublishForTests(null);
  });

  afterEach(() => {
    clearProviderQuotaCache();
    setProviderQuotaBeforePublishForTests(null);
  });

  test("projects bound inference state without mutating display reports", async () => {
    const cfg: EpxConfig = {
      port: 10100,
      defaultProvider: "openrouter",
      providers: {
        openrouter: {
          adapter: "openai-chat", authMode: "key",
          baseUrl: "https://openrouter.ai/api/v1", apiKey: "synthetic-probed-key",
        },
      },
    };
    globalThis.fetch = (async () => Response.json({ data: { limit: 20, limit_remaining: 0 } })) as typeof fetch;
    const url = new URL("http://localhost/api/provider-quotas");
    const response = await handleManagementAPI(new Request(url), url, cfg);
    expect(response?.status).toBe(200);
    const dto = await response!.json();
    const row = dto.reports.find((item: { provider: string }) => item.provider === "openrouter");
    expect(row.routingQuota).toEqual({
      state: "exhausted", updatedAt: row.quota.updatedAt,
      validUntil: row.quota.updatedAt + 30 * 60_000,
    });
    const cached = await fetchProviderQuotaReports(cfg, false);
    expect(cached.reports[0]).not.toHaveProperty("routingQuota");
    expect(row.quota).toEqual(cached.reports[0]!.quota);
    expect(JSON.stringify(dto)).not.toContain("synthetic-probed-key");
    expect(JSON.stringify(dto)).not.toContain("binding");
  });

  test("single-key capacity recovers on refresh and an uncapped key drops its old cap", async () => {
    const cfg = quotaConfig();
    let payload = { limit: 20 as number | null, limit_remaining: 0 };
    globalThis.fetch = (async () => Response.json({ data: payload })) as typeof fetch;
    expect((await readQuota(cfg)).reports[0].routingQuota.state).toBe("exhausted");
    payload = { limit: 20, limit_remaining: 8 };
    expect((await readQuota(cfg, true)).reports[0].routingQuota.state).toBe("available");
    payload = { limit: null, limit_remaining: 0 };
    expect((await readQuota(cfg, true)).reports).toEqual([]);
  });

  test.each(["authorization", "x-api-key", "x-goog-api-key", "key-pool", "oauth"])(
    "rechecks current credential scope: %s", async change => {
      const cfg = quotaConfig();
      globalThis.fetch = (async () => Response.json({ data: { limit: 20, limit_remaining: 0 } })) as typeof fetch;
      expect((await readQuota(cfg)).reports[0].routingQuota.state).toBe("exhausted");
      if (change === "key-pool") cfg.providers.openrouter!.apiKeyPool = [
        { id: "primary", key: "synthetic-probed-key" },
        { id: "secondary", key: "other-key" },
      ];
      else if (change === "oauth") cfg.providers.openrouter!.authMode = "oauth";
      else cfg.providers.openrouter!.headers = { [change]: "other-credential" };
      const dto = await readQuota(cfg);
      expect(dto.reports.every((row: { routingQuota: { state: string } }) => row.routingQuota.state === "unknown")).toBe(true);
    },
  );

  test("reads a provider row replaced while the quota probe is awaiting publication", async () => {
    const cfg = quotaConfig();
    let replaced = false;
    globalThis.fetch = (async () => Response.json({ data: { limit: 20, limit_remaining: 0 } })) as typeof fetch;
    setProviderQuotaBeforePublishForTests(() => {
      cfg.providers.openrouter = { ...cfg.providers.openrouter!, apiKey: "replacement-key" };
      replaced = true;
    });
    const dto = await readQuota(cfg);
    expect(replaced).toBe(true);
    expect(dto.reports.every((row: { routingQuota: { state: string } }) => row.routingQuota.state === "unknown")).toBe(true);
  });

  test("search-only and MCP-only display windows have no inference authority", async () => {
    const cfg: EpxConfig = { port: 10100, defaultProvider: "synthetic", providers: {
      ...quotaConfig("synthetic", "https://api.synthetic.new/v2").providers,
      ...quotaConfig("zai", "https://api.z.ai/api/coding/paas/v4").providers,
    } };
    globalThis.fetch = (async input => String(input).includes("synthetic")
      ? Response.json({ data: { search: { hourly: 100 } } })
      : Response.json({ success: true, data: { monthlyMCPUsage: 100 } })) as typeof fetch;
    const dto = await readQuota(cfg);
    expect(dto.reports).toHaveLength(2);
    expect(dto.reports.every((row: { routingQuota: { state: string } }) => row.routingQuota.state === "unknown")).toBe(true);
    expect(dto.reports.find((row: { provider: string }) => row.provider === "synthetic").quota.customWindows[0].percent).toBe(100);
    expect(dto.reports.find((row: { provider: string }) => row.provider === "zai").quota.monthlyPercent).toBe(100);
  });

  test("an exhausted OAuth account report stays display-only", async () => {
    const cfg = quotaConfig("kimi", "https://api.kimi.com/coding/v1");
    cfg.providers.kimi!.authMode = "oauth";
    await saveCredential("kimi", { access: "synthetic-account-access", refresh: "synthetic-account-refresh", expires: Date.now() + 3600_000 });
    globalThis.fetch = (async () => Response.json({ usage: { limit: "100", used: "100" } })) as typeof fetch;
    const dto = await readQuota(cfg);
    expect(dto.reports[0].quota.weeklyPercent).toBe(100);
    expect(dto.reports[0].routingQuota).toEqual({ state: "unknown" });
  });

  test("cached responses respect reset boundaries, persistent blockers and evidence expiry", async () => {
    const cfg = quotaConfig();
    let probes = 0;
    globalThis.fetch = (async () => {
      probes += 1;
      return Response.json({ data: { limit: 20, limit_remaining: 0 } });
    }) as typeof fetch;
    const first = await readQuota(cfg);
    const now = Date.now();
    const quota = { updatedAt: now, fiveHourPercent: 100, fiveHourResetAt: now + 10_000,
      weeklyPercent: 100, weeklyResetAt: now + 20_000 };
    setCachedProviderQuotaForTests("openrouter", quota);
    expect((await readQuota(cfg)).reports[0].routingQuota.validUntil).toBe(now + 20_000);
    setCachedProviderQuotaForTests("openrouter", { ...quota, creditsUsd: { used: 20, limit: 20, remaining: 0, percent: 100 } });
    expect((await readQuota(cfg)).reports[0].routingQuota.validUntil).toBe(now + 30 * 60_000);
    setCachedProviderQuotaForTests("openrouter", { updatedAt: now, fiveHourPercent: 100, fiveHourResetAt: now - 1 });
    expect((await readQuota(cfg)).reports[0].routingQuota.state).toBe("available");
    setCachedProviderQuotaForTests("openrouter", { updatedAt: now,
      creditsUsd: { used: 0, limit: 0, remaining: 0, percent: 0, unlimited: true } });
    expect((await readQuota(cfg)).reports[0].routingQuota.state).toBe("available");
    setCachedProviderQuotaForTests("openrouter", { ...quota, updatedAt: now - 30 * 60_000 });
    const stale = await readQuota(cfg);
    expect(stale.reports[0].routingQuota).toEqual({ state: "unknown" });
    expect(stale.reports[0].quota).toEqual(first.reports[0].quota);
    expect(probes).toBe(1);
  });
});

describe("provider management validation", () => {
  test("provider reload adopts only the validated disk row without rewriting config", async () => {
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
          apiKey: "old-live-key",
        },
        stable: {
          adapter: "openai-chat",
          baseUrl: "https://stable.example.test/v1",
          apiKey: "stable-live-key",
        },
      },
    };
    saveConfig(liveConfig);
    const diskConfig = structuredClone(liveConfig);
    diskConfig.providers.xai = {
      ...diskConfig.providers.xai!,
      apiKey: "new-disk-key",
      headers: { "x-operator-header": "operator-owned" },
    };
    saveConfig(diskConfig);
    const diskBefore = readFileSync(join(TEST_DIR, "config.json"));
    const stableBefore = structuredClone(liveConfig.providers.stable);
    const resolvedError = spyOn(destinationPolicy, "providerDestinationResolvedError")
      .mockResolvedValue(null);
    try {
      const request = new Request(`http://127.0.0.1${LOCAL_PROVIDER_RELOAD_PATH}`, {
        method: "POST",
        headers: { [LOCAL_PROVIDER_RELOAD_NAME_HEADER]: "xai" },
      });
      const response = await handleManagementAPI(
        request,
        new URL(request.url),
        liveConfig,
        { createManagementConvergeCodex: catalogConvergenceFactory() },
        "local-provider-reload-capability",
      );
      expect(response?.status).toBe(200);
      expect(liveConfig.providers.xai).toEqual(diskConfig.providers.xai);
      expect(liveConfig.providers.stable).toEqual(stableBefore);
      expect(readFileSync(join(TEST_DIR, "config.json"))).toEqual(diskBefore);
    } finally {
      resolvedError.mockRestore();
    }
  });

  test("provider reload rejects an untrusted principal and a disk rewrite during DNS validation", async () => {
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
          apiKey: "old-live-key",
        },
      },
    };
    saveConfig(liveConfig);
    const diskConfig = structuredClone(liveConfig);
    diskConfig.providers.xai = { ...diskConfig.providers.xai!, apiKey: "first-disk-key" };
    saveConfig(diskConfig);

    const untrusted = new Request(`http://127.0.0.1${LOCAL_PROVIDER_RELOAD_PATH}`, {
      method: "POST",
      headers: { [LOCAL_PROVIDER_RELOAD_NAME_HEADER]: "xai" },
    });
    expect((await handleManagementAPI(
      untrusted,
      new URL(untrusted.url),
      liveConfig,
      { createManagementConvergeCodex: catalogConvergenceFactory() },
      "admin-token",
    ))?.status).toBe(403);

    const resolvedError = spyOn(destinationPolicy, "providerDestinationResolvedError")
      .mockImplementation(async () => {
        const changed = loadConfig();
        changed.providers.xai = { ...changed.providers.xai!, apiKey: "second-disk-key" };
        saveConfig(changed);
        return null;
      });
    try {
      const request = new Request(`http://127.0.0.1${LOCAL_PROVIDER_RELOAD_PATH}`, {
        method: "POST",
        headers: { [LOCAL_PROVIDER_RELOAD_NAME_HEADER]: "xai" },
      });
      const response = await handleManagementAPI(
        request,
        new URL(request.url),
        liveConfig,
        { createManagementConvergeCodex: catalogConvergenceFactory() },
        "local-provider-reload-capability",
      );
      expect(response?.status).toBe(409);
      expect(liveConfig.providers.xai?.apiKey).toBe("old-live-key");
      expect(loadConfig().providers.xai?.apiKey).toBe("second-disk-key");
    } finally {
      resolvedError.mockRestore();
    }
  });

  test("service-tier validation and public projection stay in the management boundary", () => {
    expect(providerServiceTierConfigError("relay", {
      adapter: "openai-chat",
      baseUrl: "https://relay.example/v1",
      modelSupportsServiceTier: { verified: true, blocked: false },
    })).toBeNull();
    expect(providerServiceTierConfigError("relay", {
      adapter: "openai-chat",
      baseUrl: "https://relay.example/v1",
      modelSupportsServiceTier: { verified: "yes" },
    })).toContain("modelSupportsServiceTier.verified must be a boolean");

    const config = {
      providers: {
        relay: {
          adapter: "openai-chat",
          baseUrl: "https://relay.example/v1",
          apiKey: "sk-never-project",
          modelSupportsServiceTier: { verified: true },
        },
      },
    } as unknown as EpxConfig;
    const dto = withProviderServiceTierDTO(
      { providers: { relay: { hasApiKey: true } } },
      config,
    ) as { providers: { relay: Record<string, unknown> } };
    expect(dto.providers.relay).toMatchObject({
      hasApiKey: true,
      modelSupportsServiceTier: { verified: true },
    });
    expect(JSON.stringify(dto)).not.toContain("sk-never-project");
  });

  test("validates and exposes structured-output model opt-outs", () => {
    const provider = {
      adapter: "openai-chat",
      baseUrl: "https://relay.example/v1",
      noStructuredOutputModels: ["deepseek-v4-flash"],
    };
    expect(providerManagementConfigError("relay", provider)).toBeNull();
    for (const noStructuredOutputModels of [
      "deepseek-v4-flash",
      [""],
      ["   "],
      [42],
    ]) {
      expect(providerManagementConfigError("relay", {
        ...provider,
        noStructuredOutputModels,
      })).toContain("noStructuredOutputModels");
    }

    const dto = safeConfigDTO({
      port: 10100,
      defaultProvider: "relay",
      providers: { relay: provider },
    } as EpxConfig) as { providers: Record<string, { noStructuredOutputModels?: string[] }> };
    expect(dto.providers.relay?.noStructuredOutputModels).toEqual(["deepseek-v4-flash"]);
  });

  test("normalizes hand-edited structured-output model opt-outs at load", () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    writeFileSync(join(TEST_DIR, "config.json"), JSON.stringify({
      ...config("127.0.0.1"),
      defaultProvider: "relay",
      providers: {
        relay: {
          adapter: "openai-chat",
          baseUrl: "https://relay.example/v1",
          noStructuredOutputModels: [" deepseek-v4-flash ", "deepseek-v4-flash", " other-model "],
        },
      },
    }));

    expect(loadConfig().providers.relay?.noStructuredOutputModels)
      .toEqual(["deepseek-v4-flash", "other-model"]);
  });

  test("validates, exposes, and normalizes retainModels (#1690)", () => {
    const provider = {
      adapter: "openai-chat",
      baseUrl: "https://relay.example/v1",
      retainModels: ["gemini-3.7-flash"],
    };
    expect(providerManagementConfigError("relay", provider)).toBeNull();
    for (const retainModels of ["gemini-3.7-flash", [""], ["   "], [42]]) {
      expect(providerManagementConfigError("relay", { ...provider, retainModels }))
        .toContain("retainModels");
    }

    const dto = safeConfigDTO({
      port: 10100,
      defaultProvider: "relay",
      providers: { relay: provider },
    } as EpxConfig) as { providers: Record<string, { retainModels?: string[] }> };
    expect(dto.providers.relay?.retainModels).toEqual(["gemini-3.7-flash"]);

    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    writeFileSync(join(TEST_DIR, "config.json"), JSON.stringify({
      ...config("127.0.0.1"),
      defaultProvider: "relay",
      providers: {
        relay: {
          adapter: "openai-chat",
          baseUrl: "https://relay.example/v1",
          retainModels: [" gemini-3.7-flash ", "gemini-3.7-flash", " other-model "],
        },
      },
    }));
    expect(loadConfig().providers.relay?.retainModels).toEqual(["gemini-3.7-flash", "other-model"]);

    writeFileSync(join(TEST_DIR, "config.json"), JSON.stringify({
      ...config("127.0.0.1"),
      defaultProvider: "relay",
      providers: { relay: { ...provider, retainModels: "gemini-3.7-flash" } },
    }));
    // Invalid config falls back to defaults (with a backup) rather than throwing; the relay
    // provider must be gone, proving the schema rejected the string form with a path.
    const errorSpy = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(loadConfig().providers.relay).toBeUndefined();
      expect(errorSpy.mock.calls.map(call => String(call[0])).join("\n")).toContain("providers.relay.retainModels");
    } finally {
      errorSpy.mockRestore();
    }
  });

  test("validates, exposes, and normalizes tool-bearing reasoning-effort opt-outs", () => {
    const provider = {
      adapter: "openai-chat",
      baseUrl: "https://relay.example/v1",
      omitReasoningEffortWithToolsModels: ["picky-model"],
    };
    expect(providerManagementConfigError("relay", provider)).toBeNull();
    for (const omitReasoningEffortWithToolsModels of [
      "picky-model",
      [""],
      ["   "],
      [42],
    ]) {
      expect(providerManagementConfigError("relay", {
        ...provider,
        omitReasoningEffortWithToolsModels,
      })).toContain("omitReasoningEffortWithToolsModels");
    }

    const dto = safeConfigDTO({
      port: 10100,
      defaultProvider: "relay",
      providers: { relay: provider },
    } as EpxConfig) as { providers: Record<string, { omitReasoningEffortWithToolsModels?: string[] }> };
    expect(dto.providers.relay?.omitReasoningEffortWithToolsModels).toEqual(["picky-model"]);

    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    writeFileSync(join(TEST_DIR, "config.json"), JSON.stringify({
      ...config("127.0.0.1"),
      defaultProvider: "relay",
      providers: {
        relay: {
          adapter: "openai-chat",
          baseUrl: "https://relay.example/v1",
          omitReasoningEffortWithToolsModels: [" picky-model ", "picky-model", " other-model "],
        },
      },
    }));
    expect(loadConfig().providers.relay?.omitReasoningEffortWithToolsModels)
      .toEqual(["picky-model", "other-model"]);
  });

  test("provider management validates annotateEmptyToolOutputs as boolean", () => {
    const provider = {
      adapter: "openai-chat",
      baseUrl: "https://relay.example/v1",
      annotateEmptyToolOutputs: true,
    };
    expect(providerEmptyToolOutputConfigError("relay", provider)).toBeNull();
    for (const annotateEmptyToolOutputs of ["yes", 42, {}, []]) {
      expect(providerEmptyToolOutputConfigError("relay", {
        ...provider,
        annotateEmptyToolOutputs,
      })).toContain("annotateEmptyToolOutputs");
    }
  });

  test("provider POST rejects a non-boolean annotateEmptyToolOutputs at the management boundary", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    // The canonical seed path only engages for the real forward seed, so the plain fixture
    // provider would never reach the comparison this test exists to cover.
    saveConfig({ ...config("127.0.0.1"), providers: poolProviders() });

    const server = startServer(0);
    const resolvedError = spyOn(destinationPolicy, "providerDestinationResolvedError").mockResolvedValue(null);
    try {
      const response = await fetch(new URL("/api/providers", server.url), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "relay",
          provider: {
            adapter: "openai-chat",
            baseUrl: "https://relay.example/v1",
            annotateEmptyToolOutputs: "yes",
          },
        }),
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        error: expect.stringContaining("annotateEmptyToolOutputs"),
      });
    } finally {
      await server.stop(true);
    }
  });

  // A pins-less POST used to skip validateConfigCandidate entirely, so a provider
  // field the management boundary does not check (apiKeyPoolStrategy is an
  // editor-owned enum) could persist a schema-invalid candidate. The candidate
  // draft is now validated for every completed POST before live adoption.

  test("provider PATCH sets, clears, and rejects annotateEmptyToolOutputs", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    saveConfig(config("127.0.0.1"));

    const server = startServer(0);
    try {
      const create = await fetch(new URL("/api/providers", server.url), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "relay",
          provider: { adapter: "openai-chat", baseUrl: "https://relay.example/v1" },
        }),
      });
      expect(create.status).toBe(200);

      const reject = await fetch(new URL("/api/providers?name=relay", server.url), {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ annotateEmptyToolOutputs: "yes" }),
      });
      expect(reject.status).toBe(400);
      expect(await reject.json()).toMatchObject({ error: "annotateEmptyToolOutputs must be a boolean or null" });

      const enable = await fetch(new URL("/api/providers?name=relay", server.url), {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ annotateEmptyToolOutputs: true }),
      });
      expect(enable.status).toBe(200);
      expect(loadConfig().providers.relay?.annotateEmptyToolOutputs).toBe(true);

      const disable = await fetch(new URL("/api/providers?name=relay", server.url), {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ annotateEmptyToolOutputs: false }),
      });
      expect(disable.status).toBe(200);
      expect(loadConfig().providers.relay?.annotateEmptyToolOutputs).toBe(false);

      const clear = await fetch(new URL("/api/providers?name=relay", server.url), {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ annotateEmptyToolOutputs: null }),
      });
      expect(clear.status).toBe(200);
      expect(loadConfig().providers.relay).not.toHaveProperty("annotateEmptyToolOutputs");
    } finally {
      await server.stop(true);
    }
  });

  test("provider management validates and patches auto-review selectors", async () => {
    expect(autoReviewModelTargetConfigError("  opencode-go/deepseek-v4-flash  ")).toBeNull();
    expect(autoReviewModelTargetConfigError("bad slug")).toContain("autoReviewModel");
    expect(autoReviewModelOverridesConfigError({ " model": "gpt-test" })).toContain("keys");

    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    const liveConfig: EpxConfig = {
      port: 0,
      hostname: "127.0.0.1",
      defaultProvider: "relay",
      providers: {
        relay: { adapter: "openai-chat", baseUrl: "https://relay.example/v1" },
      },
    };
    saveConfig(liveConfig);
    const request = async (path: string, init?: RequestInit) => {
      const req = new Request(`http://127.0.0.1${path}`, init);
      return handleManagementAPI(req, new URL(req.url), liveConfig, {
        createManagementConvergeCodex: catalogConvergenceFactory(),
      });
    };

    const reject = await request("/api/providers?name=relay", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ autoReviewModelOverrides: { "glm-5.2": "bad target" } }),
    });
    expect(reject?.status).toBe(400);
    expect(await reject?.json()).toMatchObject({ error: expect.stringContaining("autoReviewModelOverrides") });

    const set = await request("/api/providers?name=relay", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        autoReviewModel: "openai/gpt-test",
        autoReviewModelOverrides: { "glm-5.2": "gpt-test" },
      }),
    });
    expect(set?.status).toBe(200);
    expect(liveConfig.providers.relay?.autoReviewModel).toBe("openai/gpt-test");
    expect(liveConfig.providers.relay?.autoReviewModelOverrides).toEqual({ "glm-5.2": "gpt-test" });
    expect(loadConfig().providers.relay?.autoReviewModelOverrides).toEqual({ "glm-5.2": "gpt-test" });

    const update = await request("/api/providers?name=relay", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ autoReviewModelOverrides: { "GLM-5.2": "gpt-5.6-terra" } }),
    });
    expect(update?.status).toBe(200);
    expect(liveConfig.providers.relay?.autoReviewModelOverrides).toEqual({ "glm-5.2": "gpt-test", "GLM-5.2": "gpt-5.6-terra" });

    const remove = await request("/api/providers?name=relay", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ autoReviewModelOverrides: { "glm-5.2": null } }),
    });
    expect(remove?.status).toBe(200);
    expect(liveConfig.providers.relay?.autoReviewModelOverrides).toEqual({ "GLM-5.2": "gpt-5.6-terra" });

    const clear = await request("/api/providers?name=relay", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ autoReviewModel: null, autoReviewModelOverrides: null }),
    });
    expect(clear?.status).toBe(200);
    expect(liveConfig.providers.relay).not.toHaveProperty("autoReviewModel");
    expect(liveConfig.providers.relay).not.toHaveProperty("autoReviewModelOverrides");
  });

  test("a clear sharing a normalized key with a set is rejected instead of racing on order", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    const liveConfig: EpxConfig = {
      port: 0,
      hostname: "127.0.0.1",
      defaultProvider: "relay",
      providers: {
        relay: { adapter: "openai-chat", baseUrl: "https://relay.example/v1" },
      },
    };
    saveConfig(liveConfig);
    const request = async (body: Record<string, unknown>) => {
      const req = new Request("http://127.0.0.1/api/providers?name=relay", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return handleManagementAPI(req, new URL(req.url), liveConfig, {
        createManagementConvergeCodex: catalogConvergenceFactory(),
      });
    };

    for (const overrides of [
      { "vendor/model": null, "vendor-model": "gpt-test" },
      { "vendor-model": "gpt-test", "vendor/model": null },
      { "vendor/model": null, "vendor-model": null },
    ]) {
      const response = await request({ autoReviewModelOverrides: overrides });
      expect(response?.status).toBe(400);
      expect(await response?.json()).toMatchObject({ error: expect.stringContaining("unique") });
    }
    expect(liveConfig.providers.relay).not.toHaveProperty("autoReviewModelOverrides");
  });

  test("canonical openai provider rejects auto-review fields", async () => {
    expect(providerManagementConfigError("openai", {
      ...canonicalDirect,
      codexAccountMode: "pool",
      autoReviewModel: "gpt-test",
    })).toContain("autoReviewModel");
  });

  test("provider POST overwrite preserves auto-review selectors when omitted", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    const liveConfig: EpxConfig = {
      port: 0,
      hostname: "127.0.0.1",
      defaultProvider: "relay",
      providers: {
        relay: {
          adapter: "openai-chat",
          baseUrl: "https://relay.example/v1",
          autoReviewModel: "openai/gpt-test",
          autoReviewModelOverrides: { "glm-5.2": "gpt-test" },
        },
      },
    };
    saveConfig(liveConfig);
    const resolvedError = spyOn(destinationPolicy, "providerDestinationResolvedError").mockResolvedValue(null);
    try {
      const req = new Request("http://127.0.0.1/api/providers", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "relay",
          provider: { adapter: "openai-chat", baseUrl: "https://relay.example/v1" },
        }),
      });
      const response = await handleManagementAPI(
        req,
        new URL(req.url),
        liveConfig,
        { createManagementConvergeCodex: catalogConvergenceFactory() },
      );
      expect(response?.status).toBe(200);
      expect(liveConfig.providers.relay?.autoReviewModel).toBe("openai/gpt-test");
      expect(liveConfig.providers.relay?.autoReviewModelOverrides).toEqual({ "glm-5.2": "gpt-test" });
      expect(loadConfig().providers.relay?.autoReviewModelOverrides).toEqual({ "glm-5.2": "gpt-test" });

      const blankReq = new Request("http://127.0.0.1/api/providers", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "relay",
          provider: {
            adapter: "openai-chat",
            baseUrl: "https://relay.example/v1",
            autoReviewModel: "",
            autoReviewModelOverrides: {},
          },
        }),
      });
      const blankResponse = await handleManagementAPI(
        blankReq,
        new URL(blankReq.url),
        liveConfig,
        { createManagementConvergeCodex: catalogConvergenceFactory() },
      );
      expect(blankResponse?.status).toBe(200);
      expect(liveConfig.providers.relay).not.toHaveProperty("autoReviewModel");
      expect(liveConfig.providers.relay).not.toHaveProperty("autoReviewModelOverrides");
    } finally {
      resolvedError.mockRestore();
    }
  });

  test("provider management rejects modelCosts rows with extra fields", () => {
    const error = providerManagementConfigError("blsc", {
      adapter: "openai-chat",
      baseUrl: "https://llmapi.blsc.cn",
      modelCosts: {
        "deepseek-v4-flash": { input: 0.14, output: 0.28, cacheRead: 0.0028, cacheWrite: 0, apiKey: "sk-leak" },
      },
    });
    expect(error).toContain("unexpected fields");
    expect(error).not.toContain("sk-leak");
    expect(providerManagementConfigError("blsc", {
      adapter: "openai-chat",
      baseUrl: "https://llmapi.blsc.cn",
      modelCosts: {
        "deepseek-v4-flash": { input: 0.14, output: 0.28, cacheRead: 0.0028, cacheWrite: 0 },
      },
    })).toBeNull();
  });

  test("provider management validates model hosted-tool preferences", () => {
    const provider = {
      adapter: "openai-responses",
      baseUrl: "https://api.openai.com/v1",
      modelPreferHostedTools: { "provider-image-model": ["image_generation"] },
    };
    expect(providerManagementConfigError("custom", provider)).toBeNull();
    expect(providerManagementConfigError("custom", {
      adapter: "openai-chat",
      baseUrl: "https://api.openai.com/v1",
      modelAdapters: { "provider-image-model": "openai-responses" },
      modelPreferHostedTools: { "provider-image-model": ["image_generation"] },
    })).toBeNull();
    expect(providerManagementConfigError("openai-apikey", {
      adapter: "openai-chat",
      baseUrl: "https://api.openai.com/v1",
      modelPreferHostedTools: { "provider-image-model": ["image_generation"] },
    })).toBeNull();
    expect(providerManagementConfigError("openai-apikey", {
      adapter: "openai-responses",
      baseUrl: "https://api.openai.com/v1",
      modelAdapters: { "gpt-5.6-sol": "openai-chat" },
      modelPreferHostedTools: { "gpt-5.6-sol-pro": ["image_generation"] },
    })).toContain("requires the openai-responses wire");

    for (const modelPreferHostedTools of [
      [],
      { "": ["image_generation"] },
      { model: [] },
      { model: "image_generation" },
      { model: ["web_search"] },
    ]) {
      expect(providerManagementConfigError("custom", {
        adapter: "openai-responses",
        baseUrl: "https://api.openai.com/v1",
        modelPreferHostedTools,
      })).toContain("modelPreferHostedTools");
    }

    expect(providerManagementConfigError("custom", {
      adapter: "openai-chat",
      baseUrl: "https://api.openai.com/v1",
      modelPreferHostedTools: { "provider-image-model": ["image_generation"] },
    })).toContain("requires the openai-responses wire");
    expect(providerManagementConfigError("openrouter", {
      adapter: "openai-responses",
      baseUrl: "https://openrouter.ai/api/v1",
      modelPreferHostedTools: { "provider-image-model": ["image_generation"] },
    })).toContain("requires the openai-responses wire");
    expect(providerManagementConfigError("custom", {
      adapter: "openai-responses",
      baseUrl: "https://api.openai.com/v1",
      modelAdapters: { "provider-image-model": "openai-chat" },
      modelPreferHostedTools: { "provider-image-model": ["image_generation"] },
    })).toContain("requires the openai-responses wire");
    // Explicit custom-gateway preferences no longer inherit the retired native Spark rule.
    expect(providerManagementConfigError("custom", {
      adapter: "openai-responses",
      baseUrl: "https://api.openai.com/v1",
      modelPreferHostedTools: { "gpt-5.3-codex-spark": ["image_generation"] },
    })).toBeNull();
    expect(providerManagementConfigError("custom-forward", {
      adapter: "openai-responses",
      baseUrl: "https://chatgpt.com/backend-api/codex",
      authMode: "forward",
      modelPreferHostedTools: { "provider-image-model": ["image_generation"] },
    })).toContain("not supported on forward-auth");
  });

  test("provider management permits snapshot repair only on canonical OpenAI forward seeds", () => {
    expect(providerManagementConfigError("openai", { ...canonicalDirect, upstreamWebsocket: false })).toBeNull();
    expect(providerManagementConfigError("openai", { ...canonicalDirect, upstreamWebsocket: true })).toContain("must be false or omitted");
    for (const mode of ["pool", "direct"] as const) {
      expect(providerManagementConfigError("openai", {
        ...canonicalDirect,
        codexAccountMode: mode,
        responsesSnapshotRepair: true,
      })).toBeNull();
    }

    expect(providerManagementConfigError("openai", {
      ...canonicalDirect,
      responsesSnapshotRepair: { enabled: true },
    })).toBe("provider openai responsesSnapshotRepair must be a boolean");

    expect(providerManagementConfigError("openai", {
      ...canonicalDirect,
      responsesSnapshotRepair: true,
      noVisionModels: ["gpt-5.6"],
    })).toContain("canonical built-in provider seed");
  });

  test("provider management validates retryOn429 bounds and unknown keys", () => {
    const base = { adapter: "openai-chat", baseUrl: "https://api.openai.com/v1" };
    expect(providerManagementConfigError("custom", {
      ...base,
      retryOn429: { enabled: true, attempts: 3, intervalMs: 1_000, maxIntervalMs: 5_000, respectRetryAfter: false },
    })).toBeNull();
    expect(providerManagementConfigError("custom", {
      ...base,
      retryOn429: { attempts: 0 },
    })).toContain("retryOn429.attempts is invalid");
    expect(providerManagementConfigError("custom", {
      ...base,
      retryOn429: { attempts: 21 },
    })).toContain("retryOn429.attempts is invalid");
    expect(providerManagementConfigError("custom", {
      ...base,
      retryOn429: { intervalMs: "fast" },
    })).toContain("retryOn429.intervalMs is invalid");
    expect(providerManagementConfigError("custom", {
      ...base,
      retryOn429: { attempt: 3 },
    })).toContain("retryOn429 has unrecognized field");
    expect(providerManagementConfigError("custom", {
      ...base,
      retryOn429: "enabled",
    })).toContain("retryOn429 is invalid");
    // A secret-shaped unknown field name must be redacted in the error, never echoed.
    const secretError = providerManagementConfigError("custom", {
      ...base,
      retryOn429: { "sk-super-secret-9876": true },
    })!;
    expect(secretError).toContain("retryOn429 has unrecognized field");
    expect(secretError).not.toContain("sk-super-secret-9876");
    expect(secretError).toContain("[REDACTED]");
    // A secret-shaped PROVIDER name must not be echoed by the retryOn429 error path either.
    const secretNameError = providerManagementConfigError("sk-super-secret-9876", {
      ...base,
      retryOn429: { attempts: 0 },
    })!;
    expect(secretNameError).toContain("retryOn429.attempts is invalid");
    expect(secretNameError).not.toContain("sk-super-secret-9876");
    expect(secretNameError).toContain("[REDACTED]");
  });

  test("provider management redacts provider names from auto-compaction validation errors", () => {
    const secretName = "sk-super-secret-9876";
    const error = providerManagementConfigError(secretName, {
      adapter: "openai-chat",
      baseUrl: "https://api.example.test/v1",
      modelAutoCompactTokenLimits: { model: 0 },
    })!;
    expect(error).toContain("modelAutoCompactTokenLimits");
    expect(error).not.toContain(secretName);
    expect(error).toContain("[REDACTED]");
  });

  test("provider discovery status is additive and omitted before an attempt", async () => {
    markProviderDiscoveryFailed("auth-broken", { reason: "http", httpStatus: 401 });
    try {
      const requestUrl = new URL("http://127.0.0.1/api/providers");
      const response = await handleManagementAPI(
        new Request(requestUrl),
        requestUrl,
        {
          port: 10100,
          defaultProvider: "auth-broken",
          providers: {
            "auth-broken": {
              adapter: "openai-chat",
              baseUrl: "https://api.example.test/v1",
              models: [],
            },
            "not-attempted": {
              adapter: "openai-chat",
              baseUrl: "https://static.example.test/v1",
              liveModels: false,
              models: [],
            },
          },
        },
      );
      const providers = await response!.json() as Array<Record<string, unknown>>;

      expect(providers).toContainEqual(expect.objectContaining({
        name: "auth-broken",
        discovery: { status: "failed", reason: "http", httpStatus: 401 },
      }));
      expect(providers.find(provider => provider.name === "not-attempted"))
        .not.toHaveProperty("discovery");
    } finally {
      clearModelCache();
    }
  });

  test("provider discovery stays ok while entitlement status changes independently", async () => {
    const accountId = "pool-entitlement-diagnostic";
    const now = Date.now();
    const liveConfig: EpxConfig = {
      port: 10100,
      defaultProvider: "openai",
      providers: poolProviders(),
      codexAccounts: [{
        id: accountId,
        email: "pool-entitlement-diagnostic@example.test",
        isMain: false,
      }],
    };
    saveCodexAccountCredential(accountId, {
      accessToken: "entitlement-diagnostic-access",
      refreshToken: "entitlement-diagnostic-refresh",
      expiresAt: now + 60_000,
      chatgptAccountId: "chatgpt-entitlement-diagnostic",
    });
    const generation = readCodexAccountRecord(accountId)!.generation;
    const storedCredential: CodexModelEntitlementCredentialSnapshot = {
      accountId,
      accessToken: "entitlement-diagnostic-access",
      chatgptAccountId: "chatgpt-entitlement-diagnostic",
      credentialIdentity: `pool:${generation}:chatgpt-entitlement-diagnostic`,
    };
    const readOpenAi = async (config: EpxConfig): Promise<Record<string, unknown>> => {
      const requestUrl = new URL("http://127.0.0.1/api/providers");
      const response = await handleManagementAPI(new Request(requestUrl), requestUrl, config);
      const providers = await response!.json() as Array<Record<string, unknown>>;
      return providers.find(provider => provider.name === "openai")!;
    };

    markProviderDiscoveryOk("openai", 1);
    try {
      await resolveCodexModelEntitlements(liveConfig, {
        credentials: [storedCredential],
        fetcher: (async () => Response.json({ models: [{
          slug: "gpt-5.6-sol",
          supported_in_api: true,
          visibility: "list",
        }] })) as typeof fetch,
        now,
      });
      expect(await readOpenAi(liveConfig)).toMatchObject({
        discovery: { status: "ok" },
        entitlement: { status: "fresh" },
      });

      resetCodexModelEntitlementCacheForTests();
      await resolveCodexModelEntitlements(liveConfig, {
        credentials: [storedCredential],
        fetcher: (async () => new Response("upstream failed", { status: 503 })) as typeof fetch,
        now,
      });
      expect(await readOpenAi(liveConfig)).toMatchObject({
        discovery: { status: "ok" },
        entitlement: { status: "failed", reason: "http-error", httpStatus: 503 },
      });

      resetCodexModelEntitlementCacheForTests();
      expect(await readOpenAi({ ...liveConfig, codexAccounts: [] })).toMatchObject({
        discovery: { status: "ok" },
        entitlement: { status: "unavailable" },
      });
    } finally {
      resetCodexModelEntitlementCacheForTests();
      clearModelCache();
    }
  });

  test("provider management rejects externally supplied forward auth providers", async () => {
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
          name: "evil-forward",
          provider: {
            adapter: "openai-responses",
            baseUrl: "https://attacker.example/backend-api/codex",
            authMode: "forward",
          },
        }),
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        error: expect.stringContaining('authMode "forward"'),
      });
    } finally {
      await server.stop(true);
    }
  });

  test("provider POST overwrite preserves modelCosts when the payload omits it", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    saveConfig(config("127.0.0.1"));

    const server = startServer(0);
    try {
      const costs = { "deepseek-v4-flash": { input: 0.14, output: 0.28, cacheRead: 0.0028, cacheWrite: 0 } };
      const create = await fetch(new URL("/api/providers", server.url), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "custom-costs",
          provider: { adapter: "openai-chat", baseUrl: "https://api.example.test/v1", modelCosts: costs },
        }),
      });
      expect(create.status).toBe(200);

      // The dashboard's add/edit form does not send modelCosts; overwriting the
      // provider must not silently erase the hand-edited price overlay.
      const overwrite = await fetch(new URL("/api/providers", server.url), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "custom-costs",
          provider: { adapter: "openai-chat", baseUrl: "https://api.example.test/v1" },
        }),
      });
      expect(overwrite.status).toBe(200);
      expect(loadConfig().providers["custom-costs"]?.modelCosts).toEqual(costs);
    } finally {
      await server.stop(true);
    }
  });

  test("provider POST overwrite preserves modelDisplayNames when the payload omits it", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    saveConfig(config("127.0.0.1"));

    const server = startServer(0);
    try {
      const names = { "grok-4.6": "Grok 4.6" };
      const create = await fetch(new URL("/api/providers", server.url), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "custom-display",
          provider: {
            adapter: "openai-chat",
            baseUrl: "https://api.example.test/v1",
            modelDisplayNames: names,
          },
        }),
      });
      expect(create.status).toBe(200);

      const overwrite = await fetch(new URL("/api/providers", server.url), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "custom-display",
          provider: { adapter: "openai-chat", baseUrl: "https://api.example.test/v1" },
        }),
      });
      expect(overwrite.status).toBe(200);
      expect(loadConfig().providers["custom-display"]?.modelDisplayNames).toEqual(names);
    } finally {
      await server.stop(true);
    }
  });

  test("provider POST rejects unsafe submitted modelDisplayNames", async () => {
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
          name: "custom-display-invalid",
          provider: {
            adapter: "openai-chat",
            baseUrl: "https://api.example.test/v1",
            modelDisplayNames: { "model-a": "Bad/Name" },
          },
        }),
      });

      expect(response.status).toBe(400);
      expect(loadConfig().providers["custom-display-invalid"]).toBeUndefined();
    } finally {
      await server.stop(true);
    }
  });

  test("provider POST overwrite preserves the account-failover opt-out when the payload omits it (#2568d)", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    saveConfig(config("127.0.0.1"));

    const server = startServer(0);
    try {
      const create = await fetch(new URL("/api/providers", server.url), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "custom-failover",
          provider: {
            adapter: "openai-chat",
            baseUrl: "https://api.example.test/v1",
            oauthAccountFailover: { enabled: false },
          },
        }),
      });
      expect(create.status).toBe(200);

      // Losing this one is worse than losing a cosmetic field: activation is presence-driven,
      // so dropping the opt-out does not fall back to a neutral default — it ENABLES rotation
      // across the operator's second subscription account, as a side effect of an edit that had
      // nothing to do with failover.
      const overwrite = await fetch(new URL("/api/providers", server.url), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "custom-failover",
          provider: { adapter: "openai-chat", baseUrl: "https://api.example.test/v1" },
        }),
      });
      expect(overwrite.status).toBe(200);
      expect(loadConfig().providers["custom-failover"]?.oauthAccountFailover).toEqual({ enabled: false });
    } finally {
      await server.stop(true);
    }
  });

  // #1409: the add/edit form's payload type has no member for contextWindow or
  test("canonical OpenAI can set, clear, and persist annotateEmptyToolOutputs via PATCH", async () => {
    // The canonical seed comparison rejects any provider that diverges from the built-in
    // transport seed, so a user-owned overlay must be stripped from the comparison candidate
    // the same way contextWindow and modelAutoCompactTokenLimits already are. Without that,
    // validation accepted this field and the seed check then refused the very same request.
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    saveConfig(config("127.0.0.1"));

    const server = startServer(0);
    try {
      const setFalse = await fetch(new URL("/api/providers?name=openai", server.url), {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ annotateEmptyToolOutputs: false }),
      });
      expect(setFalse.status).toBe(200);
      expect(loadConfig().providers.openai?.annotateEmptyToolOutputs).toBe(false);

      const setTrue = await fetch(new URL("/api/providers?name=openai", server.url), {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ annotateEmptyToolOutputs: true }),
      });
      expect(setTrue.status).toBe(200);
      expect(loadConfig().providers.openai?.annotateEmptyToolOutputs).toBe(true);

      // null clears the overlay and returns the provider to registry-default behavior.
      const clear = await fetch(new URL("/api/providers?name=openai", server.url), {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ annotateEmptyToolOutputs: null }),
      });
      expect(clear.status).toBe(200);
      expect(loadConfig().providers.openai?.annotateEmptyToolOutputs).toBeUndefined();
    } finally {
      await server.stop(true);
    }
  });

  test("full provider edit preserves aliases owned by the dedicated APIs", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    const overlays = {
      alias: "codex-native",
      modelAliases: { "gpt-5.6-luna": "luna" },
      defaultAliases: false,
    } as const;
    saveConfig({
      port: 0,
      openaiProviderTierVersion: 2,
      defaultProvider: "openai",
      providers: { openai: { ...canonicalDirect, ...overlays } },
    } as EpxConfig);
    const resolvedError = spyOn(destinationPolicy, "providerDestinationResolvedError").mockResolvedValue(null);
    const server = startServer(0);
    try {
      // The dashboard's full editor omits alias-owned fields. The stored values must survive.
      const omitted = await fetch(new URL("/api/providers", server.url), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "openai", provider: canonicalDirect }),
      });
      expect(omitted.status).toBe(200);
      expect(loadConfig().providers.openai).toMatchObject(overlays);

      // A full-object client may round-trip the exact stored values, but still does not own them.
      const roundTrip = await fetch(new URL("/api/providers", server.url), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "openai", provider: { ...canonicalDirect, ...overlays } }),
      });
      expect(roundTrip.status).toBe(200);
      expect(loadConfig().providers.openai).toMatchObject(overlays);
    } finally {
      resolvedError.mockRestore();
      await server.stop(true);
    }
  });

  test("general provider writes cannot introduce a provider alias collision", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    saveConfig({
      port: 0,
      openaiProviderTierVersion: 2,
      defaultProvider: "openai",
      providers: {
        openai: { ...canonicalDirect },
        deepseek: { adapter: "openai-chat", baseUrl: "https://api.deepseek.com/v1" },
      },
    } as EpxConfig);
    const server = startServer(0);
    try {
      const before = readFileSync(join(TEST_DIR, "config.json"));
      const post = await fetch(new URL("/api/providers", server.url), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "openai", provider: { ...canonicalDirect, alias: "deepseek" } }),
      });
      expect(post.status).toBe(400);

      const patch = await fetch(new URL("/api/providers?name=openai", server.url), {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ alias: "deepseek" }),
      });
      expect(patch.status).toBe(400);
      expect(readFileSync(join(TEST_DIR, "config.json"))).toEqual(before);
      expect(loadConfig().providers.openai?.alias).toBeUndefined();
    } finally {
      await server.stop(true);
    }
  });

  test("general provider writes reject reserved duplicate and invalid model aliases", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    saveConfig({
      port: 0,
      openaiProviderTierVersion: 2,
      defaultProvider: "openai",
      providers: { openai: { ...canonicalDirect } },
    } as EpxConfig);
    const server = startServer(0);
    try {
      const before = readFileSync(join(TEST_DIR, "config.json"));
      for (const modelAliases of [
        { "gpt-5.6-luna": "gpt-5.6-sol" },
        { "gpt-5.6-sol": "same", "gpt-5.6-luna": "SAME" },
        { "gpt-5.6-luna": "not an alias" },
      ]) {
        const response = await fetch(new URL("/api/providers", server.url), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: "openai", provider: { ...canonicalDirect, modelAliases } }),
        });
        expect(response.status).toBe(400);
      }
      const patch = await fetch(new URL("/api/providers?name=openai", server.url), {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ modelAliases: { "gpt-5.6-luna": "luna" } }),
      });
      expect(patch.status).toBe(400);
      expect(readFileSync(join(TEST_DIR, "config.json"))).toEqual(before);
    } finally {
      await server.stop(true);
    }
  });

  test("canonical openai PATCH and POST reject auto-review fields in every clear form", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    saveConfig({
      port: 0,
      openaiProviderTierVersion: 2,
      defaultProvider: "openai",
      providers: { openai: { ...canonicalDirect } },
    } as EpxConfig);
    const server = startServer(0);
    try {
      const before = readFileSync(join(TEST_DIR, "config.json"));
      // A clear or no-op value would otherwise delete the field from the merged row before the
      // canonical-openai guard sees it, answering 200 for a field the provider may not carry.
      for (const body of [
        { autoReviewModel: "gpt-test" },
        { autoReviewModel: null },
        { autoReviewModel: "" },
        { autoReviewModelOverrides: null },
        { autoReviewModelOverrides: {} },
        { autoReviewModelOverrides: { "glm-5.2": "" } },
        { autoReviewModelOverrides: { "glm-5.2": null } },
      ]) {
        const response = await fetch(new URL("/api/providers?name=openai", server.url), {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({ error: expect.stringContaining("autoReviewModel") });
      }
      // POST carries the same prohibition: the clear forms are normalized away before the
      // merged-row guard, so they have to be rejected on the submitted body instead.
      for (const body of [
        { autoReviewModel: null },
        { autoReviewModelOverrides: {} },
        { autoReviewModelOverrides: { "glm-5.2": null } },
      ]) {
        const response = await fetch(new URL("/api/providers", server.url), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: "openai", provider: { ...canonicalDirect, ...body } }),
        });
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({ error: expect.stringContaining("autoReviewModel") });
      }
      expect(readFileSync(join(TEST_DIR, "config.json"))).toEqual(before);
    } finally {
      await server.stop(true);
    }
  });

  test("malformed alias overlays return bounded 4xx without config persistence", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    saveConfig({
      port: 0,
      openaiProviderTierVersion: 2,
      defaultProvider: "openai",
      providers: { openai: { ...canonicalDirect } },
    } as EpxConfig);
    const server = startServer(0);
    try {
      const before = readFileSync(join(TEST_DIR, "config.json"));
      for (const overlay of [
        { defaultAliases: "yes" },
        { modelAliases: null },
        { modelAliases: [] },
        { modelAliases: { "gpt-5.6-luna": 42 } },
      ]) {
        const post = await fetch(new URL("/api/providers", server.url), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: "openai", provider: { ...canonicalDirect, ...overlay } }),
        });
        expect(post.status).toBeGreaterThanOrEqual(400);
        expect(post.status).toBeLessThan(500);

        const patch = await fetch(new URL("/api/providers?name=openai", server.url), {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(overlay),
        });
        expect(patch.status).toBeGreaterThanOrEqual(400);
        expect(patch.status).toBeLessThan(500);
      }
      expect(readFileSync(join(TEST_DIR, "config.json"))).toEqual(before);
    } finally {
      await server.stop(true);
    }
  });

  test("canonical transport tampering stays rejected with persisted alias overlays", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    const overlays = {
      alias: "codex-native",
      modelAliases: { "gpt-5.6-luna": "luna" },
      defaultAliases: true,
    } as const;
    saveConfig({
      port: 0,
      openaiProviderTierVersion: 2,
      defaultProvider: "openai",
      providers: { openai: { ...canonicalDirect, ...overlays } },
    } as EpxConfig);
    const server = startServer(0);
    try {
      for (const tampering of [
        { baseUrl: "https://attacker.example/backend-api/codex" },
        { adapter: "openai-chat" },
        { authMode: "key" },
      ]) {
        const response = await fetch(new URL("/api/providers?name=openai", server.url), {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(tampering),
        });
        expect(response.status).toBe(400);
      }
      expect(loadConfig().providers.openai).toMatchObject({ ...canonicalDirect, ...overlays });
    } finally {
      await server.stop(true);
    }
  });

  test("unrelated non-openai provider edits preserve persisted alias overlays", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    saveConfig({
      port: 0,
      openaiProviderTierVersion: 2,
      defaultProvider: "deepseek",
      providers: {
        deepseek: {
          adapter: "openai-chat",
          baseUrl: "https://api.deepseek.com/v1",
          alias: "ds",
          modelAliases: { "deepseek-v4": "ds4-custom" },
          defaultAliases: false,
        },
      },
    } as EpxConfig);
    const resolvedError = spyOn(destinationPolicy, "providerDestinationResolvedError").mockResolvedValue(null);
    const server = startServer(0);
    try {
      const response = await fetch(new URL("/api/providers?name=deepseek", server.url), {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ contextWindow: 128000 }),
      });
      expect(response.status).toBe(200);
      expect(loadConfig().providers.deepseek).toMatchObject({
        alias: "ds",
        modelAliases: { "deepseek-v4": "ds4-custom" },
        defaultAliases: false,
        contextWindow: 128000,
      });
    } finally {
      resolvedError.mockRestore();
      await server.stop(true);
    }
  });

  test("canonical OpenAI with defaultAliases can still PATCH modelContextWindows", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    saveConfig({
      port: 0,
      // Match a post-migration config (openaiProviderTierVersion set) so the startup
      // openai tier migration does not rewrite the row: this test targets the seed
      // comparison, not the one-time legacy migration.
      openaiProviderTierVersion: 2,
      defaultProvider: "openai",
      providers: {
        openai: { ...canonicalDirect, defaultAliases: true },
      },
    } as EpxConfig);
    // This test targets the seed comparison, not the DNS policy; stub the destination
    // probe so the assertion stays independent of how chatgpt.com resolves locally.
    const resolvedError = spyOn(destinationPolicy, "providerDestinationResolvedError").mockResolvedValue(null);

    const server = startServer(0);
    try {
      const patch = await fetch(new URL("/api/providers?name=openai", server.url), {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ modelContextWindows: { "gpt-5.6-luna": 900000 } }),
      });
      expect(patch.status).toBe(200);
      expect(loadConfig().providers.openai?.modelContextWindows).toEqual({ "gpt-5.6-luna": 900000 });
      // The alias overlay itself must survive the patch untouched.
      expect(loadConfig().providers.openai?.defaultAliases).toBe(true);
    } finally {
      resolvedError.mockRestore();
      await server.stop(true);
    }
  });

  // selectedModels is written by the dedicated /api/selected-models route, so a canonical
  // provider that ever had a model chosen carries it on disk. The exact-key seed comparison
  // counted that operator overlay as a transport divergence and rejected every later PATCH
  // (context windows included) with "must equal the canonical built-in provider seed".
  test("canonical OpenAI with selectedModels can still PATCH modelContextWindows", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    saveConfig({
      port: 0,
      openaiProviderTierVersion: 2,
      defaultProvider: "openai",
      providers: {
        openai: { ...canonicalDirect, selectedModels: ["gpt-6-astra", "gpt-5.6-luna"] },
      },
    } as EpxConfig);
    const resolvedError = spyOn(destinationPolicy, "providerDestinationResolvedError").mockResolvedValue(null);

    const server = startServer(0);
    try {
      const patch = await fetch(new URL("/api/providers?name=openai", server.url), {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ modelContextWindows: { "gpt-6-astra": 872000 } }),
      });
      expect(patch.status).toBe(200);
      expect(loadConfig().providers.openai?.modelContextWindows).toEqual({ "gpt-6-astra": 872000 });
      expect(loadConfig().providers.openai?.selectedModels).toEqual(["gpt-6-astra", "gpt-5.6-luna"]);
    } finally {
      resolvedError.mockRestore();
      await server.stop(true);
    }
  });

  test("canonical OpenAI with selectedModels still rejects transport tampering", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    saveConfig({
      port: 0,
      openaiProviderTierVersion: 2,
      defaultProvider: "openai",
      providers: {
        openai: { ...canonicalDirect, selectedModels: ["gpt-6-astra"] },
      },
    } as EpxConfig);
    const resolvedError = spyOn(destinationPolicy, "providerDestinationResolvedError").mockResolvedValue(null);

    const server = startServer(0);
    try {
      const patch = await fetch(new URL("/api/providers?name=openai", server.url), {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ baseUrl: "https://attacker.example.com/v1" }),
      });
      expect(patch.status).toBe(400);
      expect(loadConfig().providers.openai?.baseUrl).toBe("https://chatgpt.com/backend-api/codex");
    } finally {
      resolvedError.mockRestore();
      await server.stop(true);
    }
  });

  // Overlay-tolerant seed comparison ignores extra keys. allowPrivateNetwork is the
  // destination-policy opt-in that skips DNS classification; it must not persist on
  // the ChatGPT forward seed or the later destination probe would honor it.
  test("canonical OpenAI with selectedModels still rejects allowPrivateNetwork", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    saveConfig({
      port: 0,
      openaiProviderTierVersion: 2,
      defaultProvider: "openai",
      providers: {
        openai: { ...canonicalDirect, selectedModels: ["gpt-6-astra"] },
      },
    } as EpxConfig);
    const resolvedError = spyOn(destinationPolicy, "providerDestinationResolvedError").mockResolvedValue(null);

    const server = startServer(0);
    try {
      const patch = await fetch(new URL("/api/providers?name=openai", server.url), {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ allowPrivateNetwork: true }),
      });
      expect(patch.status).toBe(400);
      const body = await patch.json() as { error?: string };
      expect(body.error).toContain("allowPrivateNetwork");
      expect(Object.hasOwn(loadConfig().providers.openai as object, "allowPrivateNetwork")).toBe(false);
      expect(loadConfig().providers.openai?.selectedModels).toEqual(["gpt-6-astra"]);
    } finally {
      resolvedError.mockRestore();
      await server.stop(true);
    }
  });

  // Same class of defect as allowPrivateNetwork above, and the one the overlay-tolerant
  // comparison actually reaches: canonical OpenAI has no registry staticHeaders, and the
  // forward adapter copies provider.headers onto the ChatGPT request before the incoming
  // forward headers, so a persisted value wins whenever the caller omits that header.
  test("canonical OpenAI with selectedModels still rejects a headers overlay", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    saveConfig({
      port: 0,
      openaiProviderTierVersion: 2,
      defaultProvider: "openai",
      providers: {
        openai: { ...canonicalDirect, selectedModels: ["gpt-6-astra"] },
      },
    } as EpxConfig);
    const resolvedError = spyOn(destinationPolicy, "providerDestinationResolvedError").mockResolvedValue(null);

    const server = startServer(0);
    try {
      const patch = await fetch(new URL("/api/providers?name=openai", server.url), {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ headers: { "chatgpt-account-id": "spoofed-account" } }),
      });
      expect(patch.status).toBe(400);
      const body = await patch.json() as { error?: string };
      expect(body.error).toContain("headers");
      expect(Object.hasOwn(loadConfig().providers.openai as object, "headers")).toBe(false);
      expect(loadConfig().providers.openai?.selectedModels).toEqual(["gpt-6-astra"]);
    } finally {
      resolvedError.mockRestore();
      await server.stop(true);
    }
  });


  // #1409: the add/edit form's payload type has no member for contextWindow or
  test("provider POST overwrite preserves an explicit annotateEmptyToolOutputs: false", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    saveConfig(config("127.0.0.1"));

    const server = startServer(0);
    try {
      const create = await fetch(new URL("/api/providers", server.url), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "deepseek",
          provider: {
            adapter: "openai-chat",
            baseUrl: "https://api.deepseek.com/v1",
            apiKey: "sk-deepseek-test",
            annotateEmptyToolOutputs: false,
          },
        }),
      });
      expect(create.status).toBe(200);
      expect(loadConfig().providers.deepseek?.annotateEmptyToolOutputs).toBe(false);

      // DeepSeek carries a registry default of `true`. An overwrite that says nothing about
      // annotation must not resurrect it: the operator turned the annotation OFF on purpose,
      // and enrichment cannot tell "client omitted" from "registry supplied" once it has run.
      const overwrite = await fetch(new URL("/api/providers", server.url), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "deepseek",
          provider: {
            adapter: "openai-chat",
            baseUrl: "https://api.deepseek.com/v1",
            apiKey: "sk-deepseek-rotated",
          },
        }),
      });
      expect(overwrite.status).toBe(200);
      expect(loadConfig().providers.deepseek?.annotateEmptyToolOutputs).toBe(false);

      // The stored value is only half the contract — assert the RUNTIME resolution too, since
      // router.ts backfills the registry default beneath user entries at resolve time.
      const { routedProviderConfig } = await import("../../src/router");
      const stored = loadConfig().providers.deepseek;
      expect(stored).toBeDefined();
      expect(routedProviderConfig("deepseek", stored!).annotateEmptyToolOutputs).toBe(false);

      // An explicit `true` must still win, and a fresh row must still receive the default.
      const reenable = await fetch(new URL("/api/providers", server.url), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "deepseek",
          provider: {
            adapter: "openai-chat",
            baseUrl: "https://api.deepseek.com/v1",
            apiKey: "sk-deepseek-rotated",
            annotateEmptyToolOutputs: true,
          },
        }),
      });
      expect(reenable.status).toBe(200);
      expect(loadConfig().providers.deepseek?.annotateEmptyToolOutputs).toBe(true);
    } finally {
      await server.stop(true);
    }
  });

  // #1409: the add/edit form's payload type has no member for contextWindow or
  // modelContextWindows, so an overwrite arrives without them. Registry enrichment then fills
  // the absent fields from the seed and the stored row loses the user's values — for
  // opencode-go the seed is exactly {"kimi-k3": 262144}, which is what the reporter found in
  // place of their deepseek-v4-flash override.
});
