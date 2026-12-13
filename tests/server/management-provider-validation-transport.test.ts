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

describe("provider transport option management contract (#1668, #2816)", () => {
  function makeConfig(): EpxConfig {
    return {
      port: 0,
      hostname: "127.0.0.1",
      defaultProvider: "nvidia",
      providers: {
        nvidia: {
          adapter: "openai-chat",
          baseUrl: "https://integrate.api.nvidia.com/v1",
          apiKey: "sk-nvidia",
        },
      },
    };
  }

  // Direct handleManagementAPI calls (no startServer) keep the whole contract in one
  // synchronous authority, matching the request-pacing PATCH tests above.
  async function withRequest(liveConfig: EpxConfig, run: (request: (path: string, init?: RequestInit) => Promise<Response | null>) => Promise<void>): Promise<void> {
    const resolvedError = spyOn(destinationPolicy, "providerDestinationResolvedError")
      .mockResolvedValue(null);
    try {
      const request = async (path: string, init?: RequestInit) => {
        const req = new Request(`http://127.0.0.1${path}`, init);
        return handleManagementAPI(req, new URL(req.url), liveConfig, {
          createManagementConvergeCodex: catalogConvergenceFactory(),
        });
      };
      await run(request);
    } finally {
      resolvedError.mockRestore();
    }
  }

  test("POST accepts a valid upstreamHttpVersion and persists it; GET exposes it", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    const liveConfig = makeConfig();
    saveConfig(liveConfig);
    await withRequest(liveConfig, async (request) => {
      const created = await request("/api/providers", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "h1-provider",
          provider: {
            adapter: "openai-chat",
            baseUrl: "https://api.example.test/v1",
            upstreamHttpVersion: "http1.1",
          },
        }),
      });
      expect(created?.status).toBe(200);
      // Live config, disk reload, and the public GET row must all carry the pin.
      expect(liveConfig.providers["h1-provider"]?.upstreamHttpVersion).toBe("http1.1");
      expect(loadConfig().providers["h1-provider"]?.upstreamHttpVersion).toBe("http1.1");
      const list = await request("/api/providers");
      expect(await list?.json()).toContainEqual(expect.objectContaining({
        name: "h1-provider",
        upstreamHttpVersion: "http1.1",
      }));
    });
  });


  test("POST with upstreamHttpVersion: null persists nothing and survives a reload", async () => {
    // The management validator accepts null as "clear this", but POST persisted the body as
    // submitted while the loader schema rejected null. The provider then failed to parse on the
    // next start and the operator landed in invalid-config recovery for a value the API accepted.
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    const liveConfig = makeConfig();
    saveConfig(liveConfig);
    await withRequest(liveConfig, async (request) => {
      const created = await request("/api/providers", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "null-provider",
          provider: {
            adapter: "openai-chat",
            baseUrl: "https://api.example.test/v1",
            upstreamHttpVersion: null,
          },
        }),
      });
      expect(created?.status).toBe(200);

      // Absent, not null: live, on disk, and after a full reload.
      expect(liveConfig.providers["null-provider"]).toBeDefined();
      expect(Object.hasOwn(liveConfig.providers["null-provider"]!, "upstreamHttpVersion")).toBe(false);

      const onDisk = JSON.parse(readFileSync(join(TEST_DIR, "config.json"), "utf-8")) as any;
      expect(onDisk.providers["null-provider"].upstreamHttpVersion).toBeUndefined();

      const reloaded = loadConfig();
      expect(reloaded.providers["null-provider"]).toBeDefined();
      expect(reloaded.providers["null-provider"]?.upstreamHttpVersion).toBeUndefined();
      // The other providers survived, i.e. the reload did not fall into recovery.
      expect(Object.keys(reloaded.providers).length).toBeGreaterThan(1);

      const list = await request("/api/providers");
      const rows = await list?.json() as any[];
      const row = rows.find(r => r.name === "null-provider");
      expect(row).toBeDefined();
      expect(row.upstreamHttpVersion).toBeUndefined();
    });
  });

  test("a config already holding upstreamHttpVersion: null still loads", async () => {
    // Compatibility for anything the old POST path already wrote to disk.
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    const liveConfig = makeConfig();
    saveConfig(liveConfig);
    const raw = JSON.parse(readFileSync(join(TEST_DIR, "config.json"), "utf-8")) as any;
    const firstProvider = Object.keys(raw.providers)[0]!;
    raw.providers[firstProvider].upstreamHttpVersion = null;
    writeFileSync(join(TEST_DIR, "config.json"), JSON.stringify(raw, null, 2));

    const reloaded = loadConfig();
    expect(reloaded.providers[firstProvider]).toBeDefined();
    expect(reloaded.providers[firstProvider]?.upstreamHttpVersion).toBeUndefined();
    expect(Object.keys(reloaded.providers).length).toBe(Object.keys(raw.providers).length);
  });
  test("POST rejects an invalid upstreamHttpVersion at the write boundary without persisting", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    const liveConfig = makeConfig();
    saveConfig(liveConfig);
    await withRequest(liveConfig, async (request) => {
      const rejected = await request("/api/providers", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "bad-version",
          provider: {
            adapter: "openai-chat",
            baseUrl: "https://api.example.test/v1",
            upstreamHttpVersion: "http3",
          },
        }),
      });
      expect(rejected?.status).toBe(400);
      expect(await rejected?.json()).toMatchObject({
        error: expect.stringContaining("upstreamHttpVersion"),
      });
      expect(loadConfig().providers["bad-version"]).toBeUndefined();
    });
  });

  test("PATCH sets, then clears upstreamHttpVersion with live + disk persistence", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    const liveConfig = makeConfig();
    saveConfig(liveConfig);
    await withRequest(liveConfig, async (request) => {
      const set = await request("/api/providers?name=nvidia", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ upstreamHttpVersion: "http1.1" }),
      });
      expect(set?.status).toBe(200);
      expect(liveConfig.providers.nvidia?.upstreamHttpVersion).toBe("http1.1");
      expect(loadConfig().providers.nvidia?.upstreamHttpVersion).toBe("http1.1");

      const invalid = await request("/api/providers?name=nvidia", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ upstreamHttpVersion: "h3" }),
      });
      expect(invalid?.status).toBe(400);
      expect(liveConfig.providers.nvidia?.upstreamHttpVersion).toBe("http1.1");

      const clear = await request("/api/providers?name=nvidia", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ upstreamHttpVersion: null }),
      });
      expect(clear?.status).toBe(200);
      expect(liveConfig.providers.nvidia?.upstreamHttpVersion).toBeUndefined();
      expect(loadConfig().providers.nvidia?.upstreamHttpVersion).toBeUndefined();
    });
  });

  test("safeConfigDTO exposes upstreamHttpVersion without leaking it into the live row", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    const liveConfig = makeConfig();
    liveConfig.providers.nvidia = {
      ...liveConfig.providers.nvidia!,
      upstreamHttpVersion: "http1.1",
    };
    saveConfig(liveConfig);
    const dto = safeConfigDTO(loadConfig()) as {
      providers?: Record<string, Record<string, unknown>>;
    };
    expect(dto.providers?.nvidia?.upstreamHttpVersion).toBe("http1.1");
  });

  test("providerManagementConfigError rejects invalid upstreamHttpVersion values", () => {
    expect(providerManagementConfigError("x", {
      adapter: "openai-chat",
      baseUrl: "https://api.example.test/v1",
      upstreamHttpVersion: "http3",
    })).toContain("upstreamHttpVersion");
    expect(providerManagementConfigError("x", {
      adapter: "openai-chat",
      baseUrl: "https://api.example.test/v1",
      upstreamHttpVersion: "http1.1",
    })).toBeNull();
    expect(providerManagementConfigError("x", {
      adapter: "openai-chat",
      baseUrl: "https://api.example.test/v1",
      upstreamHttpVersion: 42,
    })).toContain("upstreamHttpVersion");
  });

  test("upstreamWebsocket round-trips through POST, GET, and PATCH", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    const liveConfig = makeConfig();
    saveConfig(liveConfig);
    await withRequest(liveConfig, async (request) => {
      const created = await request("/api/providers", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "ws-provider",
          provider: {
            adapter: "openai-responses",
            baseUrl: "https://api.example.test/v1",
            upstreamWebsocket: true,
          },
        }),
      });
      expect(created?.status).toBe(200);
      expect(liveConfig.providers["ws-provider"]?.upstreamWebsocket).toBe(true);
      expect(loadConfig().providers["ws-provider"]?.upstreamWebsocket).toBe(true);

      const list = await request("/api/providers");
      expect(await list?.json()).toContainEqual(expect.objectContaining({
        name: "ws-provider",
        upstreamWebsocket: true,
      }));

      const invalid = await request("/api/providers?name=ws-provider", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ upstreamWebsocket: "true" }),
      });
      expect(invalid?.status).toBe(400);
      expect(liveConfig.providers["ws-provider"]?.upstreamWebsocket).toBe(true);

      const cleared = await request("/api/providers?name=ws-provider", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ upstreamWebsocket: false }),
      });
      expect(cleared?.status).toBe(200);
      expect(liveConfig.providers["ws-provider"]?.upstreamWebsocket).toBe(false);
      expect(loadConfig().providers["ws-provider"]?.upstreamWebsocket).toBe(false);

      const invalidPost = await request("/api/providers", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "invalid-ws-provider",
          provider: {
            adapter: "openai-responses",
            baseUrl: "https://api.example.test/v1",
            upstreamWebsocket: "true",
          },
        }),
      });
      expect(invalidPost?.status).toBe(400);
      expect(liveConfig.providers["invalid-ws-provider"]).toBeUndefined();
    });
  });

  test("POST overwrite preserves omitted upstreamWebsocket and honors explicit false", async () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    const liveConfig = makeConfig();
    saveConfig(liveConfig);
    await withRequest(liveConfig, async (request) => {
      const create = await request("/api/providers", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "ws-overwrite",
          provider: {
            adapter: "openai-responses",
            baseUrl: "https://api.example.test/v1",
            upstreamWebsocket: true,
          },
        }),
      });
      expect(create?.status).toBe(200);

      const omitted = await request("/api/providers", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "ws-overwrite",
          provider: {
            adapter: "openai-responses",
            baseUrl: "https://api.example.test/v1",
          },
        }),
      });
      expect(omitted?.status).toBe(200);
      expect(liveConfig.providers["ws-overwrite"]?.upstreamWebsocket).toBe(true);
      expect(loadConfig().providers["ws-overwrite"]?.upstreamWebsocket).toBe(true);

      const explicitFalse = await request("/api/providers", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "ws-overwrite",
          provider: {
            adapter: "openai-responses",
            baseUrl: "https://api.example.test/v1",
            upstreamWebsocket: false,
          },
        }),
      });
      expect(explicitFalse?.status).toBe(200);
      expect(liveConfig.providers["ws-overwrite"]?.upstreamWebsocket).toBe(false);
      expect(loadConfig().providers["ws-overwrite"]?.upstreamWebsocket).toBe(false);

      const omittedAfterDisable = await request("/api/providers", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "ws-overwrite",
          provider: {
            adapter: "openai-responses",
            baseUrl: "https://api.example.test/v1",
          },
        }),
      });
      expect(omittedAfterDisable?.status).toBe(200);
      expect(liveConfig.providers["ws-overwrite"]?.upstreamWebsocket).toBe(false);
      expect(loadConfig().providers["ws-overwrite"]?.upstreamWebsocket).toBe(false);
    });
  });
});

test("OpenAI provider cap remembers an explicit window across off, reload, and on", async () => {
  mkdirSync(TEST_DIR, { recursive: true });
  process.env.EASYPROXY_HOME = TEST_DIR;
  let live: EpxConfig = {
    port: 0, defaultProvider: "openai", contextCapValue: 350_000,
    providers: { openai: { adapter: "openai-responses", authMode: "forward", baseUrl: "https://chatgpt.com/backend-api/codex", liveModels: false } },
  };
  saveConfig(live);
  const put = async (body: unknown) => {
    const url = new URL("http://localhost/api/provider-context-caps");
    const response = await handleManagementAPI(new Request(url, {method:"PUT", headers:{"content-type":"application/json"}, body:JSON.stringify(body)}), url, live, {createManagementConvergeCodex:catalogConvergenceFactory()});
    expect(response?.status).toBe(200);
    return response!.json();
  };
  expect(await put({provider:"openai",enabled:true})).toMatchObject({caps:{openai:350_000}});
  await put({provider:"openai",enabled:true,value:128_000});
  expect(await put({provider:"openai",enabled:false})).toMatchObject({caps:{},values:{openai:128_000}});
  live = loadConfig();
  expect(live.providerContextCaps).toBeUndefined();
  expect(await put({provider:"openai",enabled:true})).toMatchObject({caps:{openai:128_000}});
  const {nativeModelRows} = await import("../../src/codex/catalog");
  expect(nativeModelRows(live).filter(row=>row.contextWindow !== undefined).every(row=>row.contextWindow! <= 128_000)).toBe(true);
  await put({setAll:false});
  expect(loadConfig().providerContextCapValues?.openai).toBe(128_000);
  await put({setAll:true});
  expect(loadConfig().providerContextCaps?.openai).toBe(350_000);
});

describe("remembered provider context selections", () => {
  function selectionConfig(remembered = true): EpxConfig {
    const live: EpxConfig = {
      port: 0,
      defaultProvider: "alpha",
      contextCapValue: 350_000,
      providers: {
        alpha: { adapter: "openai-chat", baseUrl: "https://alpha.example.test/v1", liveModels: false },
        beta: { adapter: "openai-chat", baseUrl: "https://beta.example.test/v1", liveModels: false },
      },
      providerContextCaps: { alpha: 128_000 },
      ...(remembered ? { providerContextCapValues: { alpha: 128_000, beta: 256_000 } } : {}),
    };
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    saveConfig(live);
    return loadConfig();
  }

  async function request(live: EpxConfig, path: string, method: string, body?: unknown): Promise<Response> {
    const url = new URL(path, "http://localhost");
    const response = await handleManagementAPI(new Request(url, {
      method,
      ...(body === undefined ? {} : {
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    }), url, live, { createManagementConvergeCodex: catalogConvergenceFactory() });
    if (!response) throw new Error(`unhandled management route: ${path}`);
    return response;
  }

  test.each(["toString", "valueOf"])("first enable ignores inherited remembered values for %s", async (provider) => {
    let live = selectionConfig();
    live.providers[provider] = { adapter: "openai-chat", baseUrl: "https://context.example.test/v1", liveModels: false };
    saveConfig(live);
    live = loadConfig();

    const first = await request(live, "/api/provider-context-caps", "PUT", { provider, enabled: true });
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ caps: { [provider]: 350_000 }, values: { [provider]: 350_000 } });
    expect(loadConfig().providerContextCaps?.[provider]).toBe(350_000);
    expect(Object.hasOwn(loadConfig().providerContextCapValues ?? {}, provider)).toBe(true);

    expect((await request(live, "/api/provider-context-caps", "PUT", { provider, enabled: true, value: 128_000 })).status).toBe(200);
    expect((await request(live, "/api/provider-context-caps", "PUT", { provider, enabled: false })).status).toBe(200);
    live = loadConfig();
    expect(Object.hasOwn(live.providerContextCaps ?? {}, provider)).toBe(false);
    expect((await request(live, "/api/provider-context-caps", "PUT", { provider, enabled: true })).status).toBe(200);
    expect(loadConfig().providerContextCaps?.[provider]).toBe(128_000);
  });

  test.each([
    { body: { value: 600_000, setAll: true }, caps: { alpha: 600_000 }, values: { alpha: 600_000, beta: 256_000 }, restored: 256_000 },
    { body: { setAll: true }, caps: { alpha: 350_000, beta: 350_000 }, values: { alpha: 350_000, beta: 350_000 }, restored: 350_000 },
  ])("setAll payload $body preserves or replaces a disabled selection as documented", async ({ body, caps, values, restored }) => {
    let live = selectionConfig();
    const response = await request(live, "/api/provider-context-caps", "PUT", body);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ caps, values });
    live = loadConfig();
    expect(live.providerContextCaps).toEqual(caps);
    expect(live.providerContextCapValues).toEqual(values);
    const enabled = await request(live, "/api/provider-context-caps", "PUT", { provider: "beta", enabled: true });
    expect(enabled.status).toBe(200);
    expect(await enabled.json()).toMatchObject({ caps: { ...caps, beta: restored } });
    expect(loadConfig().providerContextCaps?.beta).toBe(restored);
  });

  test("an active-only legacy selection survives off, reload and implicit enable", async () => {
    let live = selectionConfig(false);
    expect(live.providerContextCapValues).toBeUndefined();
    const initial = await request(live, "/api/provider-context-caps", "GET");
    expect(initial.status).toBe(200);
    expect(await initial.json()).toMatchObject({ caps: { alpha: 128_000 }, values: { alpha: 128_000 } });
    const off = await request(live, "/api/provider-context-caps", "PUT", { provider: "alpha", enabled: false });
    expect(off.status).toBe(200);
    expect(await off.json()).toMatchObject({ caps: {}, values: { alpha: 128_000 } });
    live = loadConfig();
    expect(live.providerContextCaps).toBeUndefined();
    expect(live.providerContextCapValues).toEqual({ alpha: 128_000 });
    const on = await request(live, "/api/provider-context-caps", "PUT", { provider: "alpha", enabled: true });
    expect(on.status).toBe(200);
    expect(await on.json()).toMatchObject({ caps: { alpha: 128_000 }, values: { alpha: 128_000 } });
    expect(loadConfig().providerContextCaps).toEqual({ alpha: 128_000 });
  });

  test("rejected cap requests leave active and disabled selections untouched in memory and on disk", async () => {
    const live = selectionConfig();
    const before = structuredClone(live);
    const beforeBytes = readFileSync(join(TEST_DIR, "config.json"), "utf8");
    for (const [body, status] of [
      [{ provider: "beta", enabled: true, value: 0.5 }, 400],
      [{ provider: "beta", enabled: "yes", value: 700_000 }, 400],
      [{ provider: "beta", enabled: true, setAll: true }, 400],
      [{ value: 700_000, setAll: "yes" }, 400],
      [{ value: 0.5 }, 400],
      [{ provider: "missing", enabled: true }, 404],
      [[1, 2, 3], 400],
      [null, 400],
    ] as const) {
      const response = await request(live, "/api/provider-context-caps", "PUT", body);
      expect(response.status).toBe(status);
      expect(live).toEqual(before);
      expect(readFileSync(join(TEST_DIR, "config.json"), "utf8")).toBe(beforeBytes);
    }
  });

  test.each(["DELETE", "editor"] as const)("%s removal forgets active and disabled selections in persisted and live state", async mode => {
    const live = selectionConfig();
    live.providers.retained = { adapter: "openai-chat", baseUrl: "https://retained.example.test/v1", liveModels: false };
    live.defaultProvider = "retained";
    saveConfig(live);
    const resolved = spyOn(destinationPolicy, "providerDestinationResolvedError").mockResolvedValue(null);
    try {
      for (const name of ["alpha", "beta"]) {
        const baseline = providerEditorConfigDTO(loadConfig());
        const next = structuredClone(baseline);
        delete next.providers[name];
        const response = mode === "DELETE"
          ? await request(live, `/api/providers?name=${name}`, "DELETE")
          : await request(live, "/api/providers", "PUT", { baseline, next });
        expect(response.status).toBe(200);
        for (const snapshot of [live, loadConfig()]) {
          expect(snapshot.providers[name]).toBeUndefined();
          expect(snapshot.providers.retained).toBeDefined();
          expect(snapshot.providerContextCaps).toBeUndefined();
          expect(snapshot.providerContextCapValues).toEqual(name === "alpha" ? { beta: 256_000 } : undefined);
        }
        const caps = await request(live, "/api/provider-context-caps", "GET");
        expect(caps.status).toBe(200);
        expect(await caps.json()).toMatchObject({ caps: {}, values: name === "alpha" ? { beta: 256_000 } : {} });
      }
    } finally {
      resolved.mockRestore();
    }
  });
});


test("raw provider editor normalizes reviewer clears before live adoption", async () => {
  mkdirSync(TEST_DIR, { recursive: true });
  process.env.EASYPROXY_HOME = TEST_DIR;
  const live: EpxConfig = {
    port: 0, defaultProvider: "review-fixture",
    providers: { "review-fixture": {
      adapter: "openai-chat", baseUrl: "https://example.test/v1", liveModels: false,
      models: ["ModelA", "modela", "reviewer"],
      autoReviewModel: "reviewer", autoReviewModelOverrides: { ModelA: "reviewer", modela: "ModelA" },
    } },
  };
  saveConfig(live);
  const request = async (method: string, body?: unknown) => {
    const url = new URL("http://localhost/api/providers");
    return (await handleManagementAPI(new Request(url, {
      method, headers: { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }), url, live, { createManagementConvergeCodex: catalogConvergenceFactory() }))!;
  };
  for (const fields of [
    { autoReviewModel: " reviewer ", autoReviewModelOverrides: { ModelA: " reviewer ", modela: null } },
    { autoReviewModel: null, autoReviewModelOverrides: null },
  ]) {
    const baseline = providerEditorConfigDTO(loadConfig());
    const next = structuredClone(baseline);
    Object.assign(next.providers["review-fixture"]!, fields);
    const response = await request("PUT", { baseline, next });
    expect(response.status, await response.text()).toBe(200);
    const persisted = loadConfig().providers["review-fixture"]!;
    expect(live.providers["review-fixture"]!.autoReviewModel).toEqual(persisted.autoReviewModel);
    expect(live.providers["review-fixture"]!.autoReviewModelOverrides).toEqual(persisted.autoReviewModelOverrides);
    if (fields.autoReviewModel === null) {
      expect(live.providers["review-fixture"]!.autoReviewModel).toBeUndefined();
      expect(live.providers["review-fixture"]!.autoReviewModelOverrides).toBeUndefined();
    } else {
      expect(live.providers["review-fixture"]!.autoReviewModel).toBe("reviewer");
      expect(live.providers["review-fixture"]!.autoReviewModelOverrides).toEqual({ ModelA: "reviewer" });
    }
    expect((await request("GET")).status).toBe(200);
    const updated = providerEditorConfigDTO(loadConfig());
    const unrelated = structuredClone(updated);
    unrelated.providers["review-fixture"]!.note = "after normalization";
    expect((await request("PUT", { baseline: updated, next: unrelated })).status).toBe(200);
  }
});

test("model capability PATCH merges axes while strict replacement and DTO state agree", async () => {
  mkdirSync(TEST_DIR, { recursive: true });
  process.env.EASYPROXY_HOME = TEST_DIR;
  const live: EpxConfig = { port: 0, defaultProvider: "caps", providers: { caps: {
    adapter: "openai-chat", baseUrl: "https://example.test/v1", liveModels: false, models: ["ModelA", "modela"],
    modelCapabilities: { ModelA: { inputModalities: ["text"], contextTier: "long_context", video: { processing: "agentic" } }, modela: { inputModalities: ["text", "image"] } },
  } } };
  saveConfig(live);
  const request = async (method: string, body?: unknown) => {
    const url = new URL(method === "PATCH" ? "http://localhost/api/providers?name=caps" : "http://localhost/api/providers");
    return (await handleManagementAPI(new Request(url, { method, headers: { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }), url, live, { createManagementConvergeCodex: catalogConvergenceFactory() }))!;
  };
  const before = live.providers.caps!.modelCapabilities;
  const originalRow = before!.ModelA!;
  const originalVideo = originalRow.video;
  expect((await request("PATCH", { modelCapabilities: { ModelA: { contextTier: "default", video: { processing: null } } } })).status).toBe(200);
  expect(live.providers.caps!.modelCapabilities).toEqual({
    ModelA: { inputModalities: ["text"], contextTier: "default" }, modela: { inputModalities: ["text", "image"] },
  });
  expect(before!.ModelA!.video).toEqual({ processing: "agentic" });
  expect(originalRow.contextTier).toBe("long_context");
  expect(originalVideo).toEqual({ processing: "agentic" });
  expect(live.providers.caps!.modelCapabilities).not.toBe(before);
  expect(live.providers.caps!.modelCapabilities!.ModelA).not.toBe(originalRow);
  expect(loadConfig().providers.caps!.modelCapabilities).toEqual(live.providers.caps!.modelCapabilities);
  const listed = await (await request("GET")).json() as Array<{ name: string; modelCapabilities?: unknown }>;
  expect(listed.find(row => row.name === "caps")!.modelCapabilities).toEqual(live.providers.caps!.modelCapabilities);
  expect(providerEditorConfigDTO(live).providers.caps!.modelCapabilities).toEqual(live.providers.caps!.modelCapabilities);
  for (const patch of [{ " ModelA ": {} }, { ModelA: { unknown: true } }, { ModelA: { inputModalities: [] } }]) {
    expect((await request("PATCH", { modelCapabilities: patch })).status).toBe(400);
  }
  const admitted = structuredClone(live.providers.caps!.modelCapabilities);
  const diskBeforeReject = readFileSync(join(TEST_DIR, "config.json"), "utf8");
  for (const patch of [JSON.parse('{"__proto__":null}'), { ModelA: { video: [] } }, { ModelA: { video: { processing: "invalid" } } }]) {
    expect((await request("PATCH", { modelCapabilities: patch })).status).toBe(400);
    expect(live.providers.caps!.modelCapabilities).toEqual(admitted);
    expect(readFileSync(join(TEST_DIR, "config.json"), "utf8")).toBe(diskBeforeReject);
  }
  const resolved = spyOn(destinationPolicy, "providerDestinationResolvedError").mockResolvedValue(null);
  try {
    const replacement = { adapter: "openai-chat", baseUrl: "https://example.test/v1", liveModels: false, models: ["ModelA", "modela"] };
    expect((await request("POST", { name: "caps", provider: replacement })).status).toBe(200);
    expect(live.providers.caps!.modelCapabilities).toEqual(admitted);
    expect((await request("POST", { name: "caps", provider: { ...replacement, modelCapabilities: {} } })).status).toBe(200);
    expect(live.providers.caps!.modelCapabilities).toBeUndefined();
    expect((await request("PATCH", { modelCapabilities: admitted })).status).toBe(200);
    const stale = providerEditorConfigDTO(loadConfig());
    expect((await request("PATCH", { modelCapabilities: { ModelA: { contextTier: null } } })).status).toBe(200);
    expect(live.providers.caps!.modelCapabilities!.ModelA).toEqual({ inputModalities: ["text"] });
    expect(live.providers.caps!.modelCapabilities!.modela).toEqual({ inputModalities: ["text", "image"] });
    const staleEdit = structuredClone(stale);
    staleEdit.providers.caps!.note = "stale";
    expect((await request("PUT", { baseline: stale, next: staleEdit })).status).toBe(409);
    expect((await request("PATCH", { modelCapabilities: { ModelA: null } })).status).toBe(200);
    expect(live.providers.caps!.modelCapabilities).toEqual({ modela: { inputModalities: ["text", "image"] } });
    expect((await request("PATCH", { modelCapabilities: null })).status).toBe(200);
    expect(live.providers.caps!.modelCapabilities).toBeUndefined();
    expect((await request("PATCH", { modelCapabilities: admitted })).status).toBe(200);
  } finally {
    resolved.mockRestore();
  }
  const baseline = providerEditorConfigDTO(loadConfig());
  const invalidNext = structuredClone(baseline);
  Object.assign(invalidNext.providers.caps!, { modelCapabilities: null });
  expect((await request("PUT", { baseline, next: invalidNext })).status).toBe(400);
  const next = structuredClone(baseline);
  next.providers.caps!.modelCapabilities = {};
  expect((await request("PUT", { baseline, next })).status).toBe(200);
  expect(live.providers.caps!.modelCapabilities).toBeUndefined();
  expect(loadConfig().providers.caps!.modelCapabilities).toBeUndefined();
  const newBaseline = providerEditorConfigDTO(loadConfig());
  const followup = structuredClone(newBaseline);
  followup.providers.caps!.note = "fresh baseline";
  expect((await request("PUT", { baseline: newBaseline, next: followup })).status).toBe(200);
});
