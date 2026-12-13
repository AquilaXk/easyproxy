import { registerMainCollisionCases } from "../helpers/codex/codex-main-collision";
import { registerReloginPauseCases, registerWarmupRateLimitCases } from "../helpers/codex/codex-warmup-rate-limit";
import { registerResetCreditConsumeValidationTests } from "../helpers/providers/reset-credit-consume-validation";
import { registerPoolReauthCauseCases } from "../helpers/providers/pool-reauth-cause";
import * as usageHistoryModule from "../../src/usage/log";
import { getAccountQuotaHistory } from "../../src/codex/quota";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireNativeMainProfileDrain,
  getNativeMainProfileRequestCount,
  resetLifecycleDrainStateForTests,
} from "../../src/server/lifecycle";
import { fallbackCodexAccountLogLabel } from "../../src/codex/account-label";
import {
  updateAccountQuota, getAccountQuota,
  checkAccountIdCollision, getMainChatgptAccountId,
  markAccountNeedsReauth, isAccountNeedsReauth, clearAccountNeedsReauth, clearAccountQuota,
  clearMainAccountInfoCache, maskEmail, fetchMainAccountInfo, fetchMainAccountInfoSnapshot,
  clearCodexQuotaPrimeState, primeCodexPoolQuotas, seedCodexAuthAdmissionForTests,
  type CodexAuthAccountDto,
  listCodexAuthAccounts,
  setAccountQuotaFromParsed,
} from "../../src/codex/auth-api";
import { handleCodexAuthAPI } from "../../src/codex/auth-api/routes";
import {
  getCodexAccountCredential,
  listCodexAccountIds,
  readCodexAccountRecord,
  removeCodexAccountCredential,
  saveCodexAccountCredential,
} from "../../src/codex/account-store";
import * as accountStoreModule from "../../src/codex/account-store";
import { isCodexAccountUsable } from "../../src/codex/account-usability";
import * as reserveAvailabilityModule from "../../src/codex/reserve-availability";
import { getMainAccountInfoCache, observeMainQuotaCredential } from "../../src/codex/main-account-cache";
import { openManualResetCreditOperation } from "../../src/codex/reset-credit-operation-ledger";
import { quotaRecoveryRecordForTests, resetQuotaRecoveryForTests } from "../../src/codex/quota-401-recovery";
import { watchdogMs } from "../helpers/ci-watchdog";
import {
  clearCodexUpstreamHealth,
  clearCodexUpstreamHealthForAccount,
  getCodexQuotaHealthSnapshot,
  claimManualResetCooldowns,
  settleManualResetCooldown,
  clearThreadAccountMap,
  getCodexUpstreamHealth,
  recordCodexUpstreamOutcome,
  resetCodexRoutingForManualSelection,
  resolveCodexAccountForThread,
} from "../../src/codex/routing";
import { pinnedCodexAccountId, setCodexAccountPin } from "../../src/codex/account-priority";
import { clearPoolRotationState } from "../../src/codex/pool-rotation";
import {
  clearCodexWebSocketRegistry,
  getTrackedCodexWebSocketCountForAccount,
  registerCodexWebSocket,
} from "../../src/codex/websocket-registry";
import type { EpxConfig } from "../../src/types";
import type { WsData } from "../../src/server/ws-bridge";
import { handleNativeProfileAPI } from "../../src/codex/native-profile-api";
import type { NativeProfileManager } from "../../src/codex/native-profile-manager";
import { getMainPolicyQuota } from "../../src/codex/quota";
import { getMainAccountHardLockStatus } from "../../src/codex/main-account-hard-lock";
import { MAIN_CODEX_ACCOUNT_ID, setMainAccountPlan } from "../../src/codex/main-account";
import { reconcileCodexPlansFromTokens, resetJwtPlanNotesForTests } from "../../src/codex/plan-from-token";
import {
  deleteCodexAccount,
  reconcileMainCodexAccountRuntimeState,
  resetMainCodexAccountIdentityTrackingForTests,
} from "../../src/codex/account-lifecycle";
import {
  ConfigMutationLockError,
  armClaudeCodeBaseline,
  getConfigPath,
  loadConfig,
  saveConfig,
  setPersistedConfigMutationBeforeCommitForTests,
} from "../../src/config";
import * as configModule from "../../src/config";
import { setCodexAccountAutoSwitchThresholdOverride } from "../../src/codex/account-auto-switch";
import { prepareConfigObjectChildDeletionRebase } from "../../src/config/rebase-provenance";
import type { CatalogDisposition } from "../../src/codex/convergence-types";
import { captureConfigGeneration, registerStateStore } from "../../src/lib/state-store-sweeper";
import {
  reconcileLiveStateStores,
  setLiveStateStoreConfig,
  STATE_STORE_REGISTRATIONS,
} from "../../src/lib/state-store-registrations";
import {
  listOpenAiForwardSidecarCandidates,
  resolveFirstUsableOpenAiSidecar,
} from "../../src/providers/openai-sidecar";
import { BOUNDED_BODY_MAX_BYTES } from "../../src/lib/bounded-body";
import { flushConfigDirHardeningForTests } from "../../src/config/paths";
import { setAsyncIcaclsRunnerForTests, setIcaclsRunnerForTests } from "../../src/lib/windows-secret-acl";
import { removeTreeWithRetry } from "../helpers/remove-tree";

let TEST_DIR = "";
let TEST_CODEX_HOME = "";
const MANUAL_IMPORT_ENV = "EASYPROXY_ENABLE_UNVERIFIED_CODEX_IMPORT";
const ICACLS_OK = { success: true, exitCode: 0, timedOut: false, stdout: "" };
let previousEasyproxyHome: string | undefined;
let previousCodexHome: string | undefined;
let previousManualImportEnv: string | undefined;
let previousFetch: typeof fetch;

function jwtWithExp(exp: number): string {
  const enc = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return enc({ alg: "RS256", typ: "JWT" }) + "." + enc({ exp }) + ".sig";
}

function makeConfig(overrides: Partial<EpxConfig> = {}): EpxConfig {
  return {
    port: 10100,
    providers: {},
    defaultProvider: "openai",
    codexAccounts: [],
    ...overrides,
  };
}
function enableManualImport(): void {
  process.env[MANUAL_IMPORT_ENV] = "1";
}
function manualImportBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "manual-test",
    email: "manual-test@example.test",
    accessToken: "access-manual-test",
    refreshToken: "refresh-manual-test",
    chatgptAccountId: "acct-manual-test",
    ...overrides,
  };
}

async function completeMockCodexOAuth(options: {
  config: EpxConfig;
  requestBody: { id: string; reauth?: boolean };
  oauthAccountId: string;
  email?: string; accessToken?: string;
  onWarmup: () => void;
  warmupResponse?: () => Response;
  usageResponse?: () => Response;
  convergeCodexCatalog?: () => Promise<CatalogDisposition>;
}): Promise<{
  startStatus: number;
  state: {
    status: string;
    error?: string;
    code?: string;
    accountId?: string;
    needsReauth?: boolean;
    catalogRefreshPending?: boolean;
    validationPending?: boolean;
  };
}> {
  const oauth = await import("../../src/oauth");
  const oauthStore = await import("../../src/oauth/store");
  const openUrlMod = await import("../../src/lib/open-url");
  const credential = {
    access: options.accessToken ?? `access-${options.requestBody.id}`,
    refresh: `refresh-${options.requestBody.id}`,
    expires: Date.now() + 5 * 60_000,
    email: options.email,
    accountId: options.oauthAccountId,
  };
  await oauthStore.saveCredential("chatgpt", credential);
  const startSpy = spyOn(oauth, "startLoginFlow").mockImplementation(async (_provider, _opts, lifecycle) => {
    lifecycle?.onCredentialPersisted?.(credential);
    return { url: "https://example.test/oauth" };
  });
  const statusSpy = spyOn(oauth, "getLoginStatus").mockReturnValue({
    status: "complete", done: true, loggedIn: true,
  });
  const openSpy = spyOn(openUrlMod, "openUrl").mockImplementation(async () => ({ status: "started" as const }));
  const timeoutSpy = spyOn(globalThis, "setTimeout").mockImplementation(((
    callback: (...args: unknown[]) => void,
    delay?: number,
    ...args: unknown[]
  ) => {
    if (delay === 2_000) queueMicrotask(() => callback(...args));
    return 0 as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout);
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const target = String(input);
    if (target === "https://chatgpt.com/backend-api/wham/usage") {
      return options.usageResponse?.()
        ?? new Response(JSON.stringify({ email: options.email, plan_type: "pro" }), { status: 200 });
    }
    if (target === "https://chatgpt.com/backend-api/codex/responses") {
      options.onWarmup();
      return options.warmupResponse?.() ?? new Response('event: response.completed\ndata: {"type":"response.completed"}\n\n', {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    }
    return previousFetch(input);
  }) as typeof fetch;

  try {
    const req = new Request("http://localhost/api/codex-auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(options.requestBody),
    });
    const resp = await handleCodexAuthAPI(
      req,
      new URL(req.url),
      options.config,
      options.convergeCodexCatalog,
    );
    const started = await resp!.json() as { flowId: string };
    for (let attempt = 0; attempt < 500; attempt += 1) {
      const statusReq = new Request(
        `http://localhost/api/codex-auth/login-status?flowId=${started.flowId}`,
        { method: "GET" },
      );
      const statusResp = await handleCodexAuthAPI(statusReq, new URL(statusReq.url), options.config);
      const state = await statusResp!.json() as {
        status: string;
        error?: string;
        code?: string;
        accountId?: string;
        needsReauth?: boolean;
        catalogRefreshPending?: boolean;
      };
      if (state.status !== "pending") return { startStatus: resp!.status, state };
      // A microtask only yields to work already queued. The login flow awaits real
      // I/O -- credential reads, the WHAM fetch -- so under load its continuation can
      // land on the macrotask queue instead. The flow then hits its own 150-poll ceiling and
      // reports "Login timed out" where the test asserts a specific error, which reads
      // as a behavioural regression rather than a starved poller.
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    throw new Error(`Timed out waiting for Codex OAuth flow ${started.flowId}`);
  } finally {
    globalThis.fetch = previousFetch;
    timeoutSpy.mockRestore();
    startSpy.mockRestore();
    statusSpy.mockRestore();
    openSpy.mockRestore();
  }
}

function chatgptPlanJwt(plan: string, accountId = "acct"): string {
  const header = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url");
  const body = Buffer.from(JSON.stringify({
    chatgpt_account_id: accountId,
    "https://api.openai.com/auth": { chatgpt_account_id: accountId, chatgpt_plan_type: plan },
  })).toString("base64url");
  return `${header}.${body}.sig`;
}

function seedPoolAccount(
  config: EpxConfig,
  account: {
    id: string;
    email: string;
    plan?: string;
    accessToken?: string;
    refreshToken?: string;
    chatgptAccountId?: string;
    expiresAt?: number;
  },
): void {
  config.codexAccounts = [
    ...(config.codexAccounts ?? []),
    { id: account.id, email: account.email, plan: account.plan, isMain: false },
  ];
  saveCodexAccountCredential(account.id, {
    accessToken: account.accessToken ?? `access-${account.id}`,
    refreshToken: account.refreshToken ?? `refresh-${account.id}`,
    expiresAt: account.expiresAt ?? Date.now() + 5 * 60_000,
    chatgptAccountId: account.chatgptAccountId ?? `acct-${account.id}`,
  });
}


beforeEach(() => {
  resetLifecycleDrainStateForTests();
  previousEasyproxyHome = process.env.EASYPROXY_HOME;
  previousCodexHome = process.env.CODEX_HOME;
  previousManualImportEnv = process.env[MANUAL_IMPORT_ENV];
  previousFetch = globalThis.fetch;
  setIcaclsRunnerForTests(() => ICACLS_OK);
  setAsyncIcaclsRunnerForTests(async () => ICACLS_OK);
  TEST_DIR = mkdtempSync(join(tmpdir(), "epx-codex-auth-api-"));
  TEST_CODEX_HOME = join(TEST_DIR, "codex");
  mkdirSync(TEST_CODEX_HOME, { recursive: true });
  process.env.EASYPROXY_HOME = TEST_DIR;
  process.env.CODEX_HOME = TEST_CODEX_HOME;
  delete process.env[MANUAL_IMPORT_ENV];
  clearAccountNeedsReauth("__main__");
  clearAccountQuota();
  clearAccountNeedsReauth(MAIN_CODEX_ACCOUNT_ID);
  clearMainAccountInfoCache();
  setMainAccountPlan(null);
  clearCodexUpstreamHealth();
  clearThreadAccountMap();
  clearPoolRotationState();
  clearCodexWebSocketRegistry();
  resetMainCodexAccountIdentityTrackingForTests();
  resetJwtPlanNotesForTests();
  resetQuotaRecoveryForTests();
});

afterEach(async () => {
  resetLifecycleDrainStateForTests();
  setPersistedConfigMutationBeforeCommitForTests(null);
  clearAccountNeedsReauth("__main__");
  clearAccountQuota();
  clearAccountNeedsReauth(MAIN_CODEX_ACCOUNT_ID);
  clearMainAccountInfoCache();
  setMainAccountPlan(null);
  clearCodexUpstreamHealth();
  clearThreadAccountMap();
  clearPoolRotationState();
  clearCodexWebSocketRegistry();
  globalThis.fetch = previousFetch;
  resetQuotaRecoveryForTests();
  if (previousEasyproxyHome === undefined) delete process.env.EASYPROXY_HOME;
  else process.env.EASYPROXY_HOME = previousEasyproxyHome;
  if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = previousCodexHome;
  if (previousManualImportEnv === undefined) delete process.env[MANUAL_IMPORT_ENV];
  else process.env[MANUAL_IMPORT_ENV] = previousManualImportEnv;
  await flushConfigDirHardeningForTests();
  setIcaclsRunnerForTests(null);
  setAsyncIcaclsRunnerForTests(null);
  if (TEST_DIR) removeTreeWithRetry(TEST_DIR);
  TEST_DIR = "";
  TEST_CODEX_HOME = "";
});


describe("codex-auth API (quota and plan cache)", () => {
  test("updateAccountQuota stores and retrieves quota", () => {
    updateAccountQuota("test-acct", 45);
    const q = getAccountQuota("test-acct");
    expect(q).not.toBeNull();
    expect(q!.weeklyPercent).toBe(45);
  });

  test("updateAccountQuota clamps finite out-of-range percentages", () => {
    updateAccountQuota("clamp-acct", 120, undefined, 40.4);
    const q = getAccountQuota("clamp-acct");
    expect(q).toMatchObject({
      weeklyPercent: 100,
      monthlyPercent: 40.4,
    });
  });

  test("updateAccountQuota ignores invalid-only updates", () => {
    updateAccountQuota("invalid-only", Number.NaN, undefined, "not-a-number");
    expect(getAccountQuota("invalid-only")).toBeNull();
  });

  test("updateAccountQuota does not overwrite valid quota with invalid later values", () => {
    updateAccountQuota("preserve-valid", 45, 100);
    const before = getAccountQuota("preserve-valid");
    updateAccountQuota("preserve-valid", Number.NaN, 300);
    expect(getAccountQuota("preserve-valid")).toEqual(before);
  });

  test("quota cache rebuilds preserve the short-window tuple", () => {
    setAccountQuotaFromParsed("short-cache", {
      weeklyPercent: 1,
      weeklyResetAt: 2_000_586_800,
      monthlyPercent: 3,
      monthlyResetAt: 2_002_592_000,
      shortPercent: 0,
      shortResetAt: 2_000_000_000,
      shortWindowSeconds: 18_000,
    });
    expect(getAccountQuota("short-cache")).toMatchObject({
      weeklyPercent: 1,
      shortPercent: 0,
      shortResetAt: 2_000_000_000,
      shortWindowSeconds: 18_000,
    });

    setAccountQuotaFromParsed("short-cache", {
      shortPercent: 4,
      shortResetAt: 2_000_000_100,
      shortWindowSeconds: 18_000,
    });
    expect(getAccountQuota("short-cache")).toMatchObject({
      weeklyPercent: 1,
      monthlyPercent: 3,
      shortPercent: 4,
      shortResetAt: 2_000_000_100,
      shortWindowSeconds: 18_000,
    });

    updateAccountQuota("short-cache", 2, 2_000_586_900);
    expect(getAccountQuota("short-cache")).toMatchObject({
      weeklyPercent: 2,
      monthlyPercent: 3,
      shortPercent: 4,
      shortResetAt: 2_000_000_100,
      shortWindowSeconds: 18_000,
    });

    setAccountQuotaFromParsed("short-cache", { resetCredits: 3 });
    expect(getAccountQuota("short-cache")).toMatchObject({
      weeklyPercent: 2,
      monthlyPercent: 3,
      shortPercent: 4,
      shortResetAt: 2_000_000_100,
      shortWindowSeconds: 18_000,
      resetCredits: 3,
    });
  });

  test("GET /api/codex-auth/quota returns stored quotas", async () => {
    updateAccountQuota("q-test", 30);
    const req = new Request("http://localhost/api/codex-auth/quota", { method: "GET" });
    const url = new URL(req.url);
    const resp = await handleCodexAuthAPI(req, url, {} as any);
    const data = await resp!.json() as { quotas: Record<string, unknown> };
    expect(data.quotas["q-test"]).toBeTruthy();
  });

  test("GET /api/codex-auth/accounts fetches pool quota when cache is empty", async () => {
    const config = makeConfig();
    seedPoolAccount(config, {
      id: "pool-visible",
      email: "pool-visible@example.com",
      accessToken: "tok",
      refreshToken: "ref",
      chatgptAccountId: "acc-pool-visible",
    });

    const originalFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async (_input, init) => {
      calls++;
      const headers = new Headers(init?.headers);
      expect(headers.get("Authorization")).toBe("Bearer tok");
      expect(headers.get("ChatGPT-Account-Id")).toBe("acc-pool-visible");
      return new Response(JSON.stringify({
        rate_limit: {
          secondary_window: { used_percent: 64, reset_at: 1782628379 },
        },
      }), { status: 200 });
    }) as typeof fetch;

    try {
      const req = new Request("http://localhost/api/codex-auth/accounts", { method: "GET" });
      const resp = await handleCodexAuthAPI(req, new URL(req.url), config);
      expect(resp!.status).toBe(200);
      const data = await resp!.json() as { accounts: { id: string; quota: unknown; needsReauth?: boolean }[] };
      const pool = data.accounts.find(a => a.id === "pool-visible");
      expect(pool?.quota).toMatchObject({ weeklyPercent: 64, weeklyResetAt: 1782628379 });
      expect(pool?.needsReauth).toBe(false);
      expect(calls).toBe(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("GET /api/codex-auth/accounts preserves a parsed K12 short window through cache and DTO", async () => {
    const config = makeConfig();
    seedPoolAccount(config, {
      id: "pool-k12-short",
      email: "pool-k12-short@example.com",
      plan: "k12",
      accessToken: "tok",
      refreshToken: "ref",
      chatgptAccountId: "acc-pool-k12-short",
    });

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => Response.json({
      plan_type: "k12",
      rate_limit: {
        primary_window: { used_percent: 0, reset_at: 2_000_000_000, limit_window_seconds: 18_000 },
        secondary_window: { used_percent: 1, reset_at: 2_000_586_800, limit_window_seconds: 604_800 },
      },
    })) as typeof fetch;

    try {
      const req = new Request("http://localhost/api/codex-auth/accounts?refresh=1", { method: "GET" });
      const resp = await handleCodexAuthAPI(req, new URL(req.url), config);
      expect(resp!.status).toBe(200);
      const data = await resp!.json() as {
        accounts: Array<{ id: string; quota?: Record<string, unknown> }>;
      };
      const quota = data.accounts.find(account => account.id === "pool-k12-short")?.quota;
      expect(quota).toMatchObject({
        weeklyPercent: 1,
        weeklyResetAt: 2_000_586_800,
        shortPercent: 0,
        shortResetAt: 2_000_000_000,
        shortWindowSeconds: 18_000,
      });
      expect(getAccountQuota("pool-k12-short")).toMatchObject(quota!);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("GET /api/codex-auth/accounts refresh=1 bypasses cached pool quota", async () => {
    const config = makeConfig();
    seedPoolAccount(config, {
      id: "pool-refresh",
      email: "pool-refresh@example.com",
      accessToken: "tok",
      refreshToken: "ref",
      chatgptAccountId: "acc-pool-refresh",
    });
    updateAccountQuota("pool-refresh", 72);

    const originalFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async (_input, init) => {
      calls++;
      const headers = new Headers(init?.headers);
      expect(headers.get("Authorization")).toBe("Bearer tok");
      expect(headers.get("ChatGPT-Account-Id")).toBe("acc-pool-refresh");
      return new Response(JSON.stringify({
        rate_limit: {
          secondary_window: { used_percent: 6, reset_at: 1782628379 },
        },
      }), { status: 200 });
    }) as typeof fetch;

    try {
      const req = new Request("http://localhost/api/codex-auth/accounts?refresh=1", { method: "GET" });
      const resp = await handleCodexAuthAPI(req, new URL(req.url), config);
      expect(resp!.status).toBe(200);
      const data = await resp!.json() as { accounts: { id: string; quota: unknown }[] };
      const pool = data.accounts.find(a => a.id === "pool-refresh");
      expect(pool?.quota).toMatchObject({ weeklyPercent: 6, weeklyResetAt: 1782628379 });
      expect(getAccountQuotaHistory("pool-refresh").observations).toHaveLength(1);
      expect(getAccountQuotaHistory("pool-refresh").observations[0]).toMatchObject({ source: "wham", windows: [{ family: "account", window: "weekly", usedPercent: 6, resetAtMs: 1782628379000 }] });
      expect(calls).toBe(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("GET /api/codex-auth/accounts reconciles and persists a fresh pool plan on a cache miss", async () => {
    const config = makeConfig();
    seedPoolAccount(config, {
      id: "pool-plan-refresh",
      email: "pool-plan-refresh@example.com",
      plan: "plus",
    });
    saveConfig(structuredClone(config));
    globalThis.fetch = (async () => Response.json({
      plan_type: "prolite",
      rate_limit: { primary_window: { used_percent: 12, reset_at: 1782628379 } },
    })) as typeof fetch;

    const req = new Request("http://localhost/api/codex-auth/accounts", { method: "GET" });
    const resp = await handleCodexAuthAPI(req, new URL(req.url), config);
    const data = await resp!.json() as { accounts: Array<{ id: string; plan?: string }> };

    expect(data.accounts.find(account => account.id === "pool-plan-refresh")?.plan).toBe("prolite");
    expect(config.codexAccounts?.find(account => account.id === "pool-plan-refresh")?.plan).toBe("prolite");
    expect(loadConfig().codexAccounts?.find(account => account.id === "pool-plan-refresh")?.plan).toBe("prolite");
  });

  test("a fresh upgraded plan controls quota projection in the same accounts response", async () => {
    const config = makeConfig();
    seedPoolAccount(config, {
      id: "pool-plan-upgrade",
      email: "pool-plan-upgrade@example.com",
      plan: "free",
    });
    saveConfig(structuredClone(config));
    globalThis.fetch = (async () => Response.json({
      plan_type: "pro",
      rate_limit: {
        primary_window: { used_percent: 17, reset_at: 1782628379 },
        tertiary_window: { used_percent: 23, reset_at: 1787401330 },
      },
    })) as typeof fetch;

    const req = new Request("http://localhost/api/codex-auth/accounts?refresh=1", { method: "GET" });
    const resp = await handleCodexAuthAPI(req, new URL(req.url), config);
    const data = await resp!.json() as {
      accounts: Array<{ id: string; plan?: string; quota?: Record<string, unknown> }>;
    };
    const account = data.accounts.find(candidate => candidate.id === "pool-plan-upgrade");

    expect(account?.plan).toBe("pro");
    expect(account?.quota).toMatchObject({
      weeklyPercent: 17,
      weeklyResetAt: 1782628379,
      monthlyPercent: 23,
      monthlyResetAt: 1787401330,
    });
  });

  test("pool plan refresh ignores a missing upstream plan and performs no config write", async () => {
    const config = makeConfig();
    seedPoolAccount(config, {
      id: "pool-plan-missing",
      email: "pool-plan-missing@example.com",
      plan: "plus",
    });
    saveConfig(structuredClone(config));
    let configCommits = 0;
    setPersistedConfigMutationBeforeCommitForTests(() => { configCommits += 1; });
    globalThis.fetch = (async () => Response.json({
      rate_limit: { primary_window: { used_percent: 8, reset_at: 1782628379 } },
    })) as typeof fetch;

    const req = new Request("http://localhost/api/codex-auth/accounts?refresh=1", { method: "GET" });
    const resp = await handleCodexAuthAPI(req, new URL(req.url), config);
    const data = await resp!.json() as { accounts: Array<{ id: string; plan?: string }> };

    expect(data.accounts.find(account => account.id === "pool-plan-missing")?.plan).toBe("plus");
    expect(config.codexAccounts?.find(account => account.id === "pool-plan-missing")?.plan).toBe("plus");
    expect(loadConfig().codexAccounts?.find(account => account.id === "pool-plan-missing")?.plan).toBe("plus");
    expect(configCommits).toBe(0);
  });

  test("pool plan refresh persists plan_type when WHAM omits rate_limit windows", async () => {
    const config = makeConfig();
    seedPoolAccount(config, {
      id: "pool-plan-only",
      email: "pool-plan-only@example.com",
      plan: "plus",
    });
    saveConfig(structuredClone(config));
    globalThis.fetch = (async () => Response.json({
      plan_type: "prolite",
    })) as typeof fetch;

    const req = new Request("http://localhost/api/codex-auth/accounts?refresh=1", { method: "GET" });
    const resp = await handleCodexAuthAPI(req, new URL(req.url), config);
    const data = await resp!.json() as { accounts: Array<{ id: string; plan?: string }> };

    expect(data.accounts.find(account => account.id === "pool-plan-only")?.plan).toBe("prolite");
    expect(config.codexAccounts?.find(account => account.id === "pool-plan-only")?.plan).toBe("prolite");
    expect(loadConfig().codexAccounts?.find(account => account.id === "pool-plan-only")?.plan).toBe("prolite");
  });

  test("pool plan refresh performs no config write when the authoritative plan is unchanged", async () => {
    const config = makeConfig();
    seedPoolAccount(config, {
      id: "pool-plan-unchanged",
      email: "pool-plan-unchanged@example.com",
      plan: "plus",
      // Provenance already stamped: steady state. The FIRST WHAM observation after the
      // provenance feature landed performs one migration write; that case is covered by
      // the WHAM-wins gate tests. Steady-state refreshes must stay write-free.
      planSource: "wham",
      planCredentialGeneration: 1,
    });
    saveConfig(structuredClone(config));
    let configCommits = 0;
    setPersistedConfigMutationBeforeCommitForTests(() => { configCommits += 1; });
    globalThis.fetch = (async () => Response.json({
      plan_type: "plus",
      rate_limit: { primary_window: { used_percent: 7, reset_at: 1782628379 } },
    })) as typeof fetch;

    const req = new Request("http://localhost/api/codex-auth/accounts?refresh=1", { method: "GET" });
    const resp = await handleCodexAuthAPI(req, new URL(req.url), config);
    const data = await resp!.json() as { accounts: Array<{ id: string; plan?: string }> };

    expect(data.accounts.find(account => account.id === "pool-plan-unchanged")?.plan).toBe("plus");
    expect(config.codexAccounts?.find(account => account.id === "pool-plan-unchanged")?.plan).toBe("plus");
    expect(loadConfig().codexAccounts?.find(account => account.id === "pool-plan-unchanged")?.plan).toBe("plus");
    expect(configCommits).toBe(0);
  });

  test("quota cache hit still corrects a stale stored pool plan from the access-token JWT (#1989)", async () => {
    const config = makeConfig();
    const accountId = "pool-jwt-plan";
    seedPoolAccount(config, {
      id: accountId,
      email: "pool-jwt-plan@example.com",
      plan: "free",
      accessToken: chatgptPlanJwt("pro", `acct-${accountId}`),
      chatgptAccountId: `acct-${accountId}`,
    });
    saveConfig(structuredClone(config));
    setAccountQuotaFromParsed(accountId, { weeklyPercent: 4 }, captureConfigGeneration());
    reconcileCodexPlansFromTokens(config);
    let whamCalls = 0;
    globalThis.fetch = (async () => {
      whamCalls += 1;
      return Response.json({ plan_type: "free" });
    }) as typeof fetch;

    const req = new Request("http://localhost/api/codex-auth/accounts", { method: "GET" });
    const resp = await handleCodexAuthAPI(req, new URL(req.url), config);
    const data = await resp!.json() as { accounts: Array<{ id: string; plan?: string }> };

    expect(whamCalls).toBe(0);
    expect(data.accounts.find(account => account.id === accountId)?.plan).toBe("pro");
    expect(config.codexAccounts?.find(account => account.id === accountId)?.plan).toBe("pro");
    expect(loadConfig().codexAccounts?.find(account => account.id === accountId)?.plan).toBe("pro");
  });

  test("a live WHAM plan_type still outranks a contradicting access-token JWT", async () => {
    const config = makeConfig();
    seedPoolAccount(config, {
      id: "pool-wham-wins",
      email: "pool-wham-wins@example.com",
      plan: "free",
      accessToken: chatgptPlanJwt("plus", "acct-pool-wham-wins"),
      chatgptAccountId: "acct-pool-wham-wins",
    });
    saveConfig(structuredClone(config));
    globalThis.fetch = (async () => Response.json({
      plan_type: "prolite",
      rate_limit: { primary_window: { used_percent: 11, reset_at: 1782628379 } },
    })) as typeof fetch;

    const req = new Request("http://localhost/api/codex-auth/accounts?refresh=1", { method: "GET" });
    const resp = await handleCodexAuthAPI(req, new URL(req.url), config);
    const data = await resp!.json() as { accounts: Array<{ id: string; plan?: string }> };

    expect(data.accounts.find(account => account.id === "pool-wham-wins")?.plan).toBe("prolite");
    expect(loadConfig().codexAccounts?.find(account => account.id === "pool-wham-wins")?.plan).toBe("prolite");
  });

  test("main account list uses chatgpt_plan_type when WHAM omits plan_type (#1989)", async () => {
    writeFileSync(join(TEST_CODEX_HOME, "auth.json"), JSON.stringify({
      tokens: {
        access_token: chatgptPlanJwt("pro", "acct-main-jwt"),
        account_id: "acct-main-jwt",
      },
    }));
    globalThis.fetch = (async () => Response.json({
      email: "main-jwt@example.test",
      rate_limit: { primary_window: { used_percent: 2, reset_at: 1782628379 } },
    })) as typeof fetch;

    const req = new Request("http://localhost/api/codex-auth/accounts", { method: "GET" });
    const resp = await handleCodexAuthAPI(req, new URL(req.url), makeConfig());
    const data = await resp!.json() as { accounts: Array<{ id: string; plan?: string | null }> };

    expect(data.accounts.find(account => account.id === MAIN_CODEX_ACCOUNT_ID)?.plan).toBe("pro");
  });

  test("pool plan refresh does not recreate a config file deleted while the server is running", async () => {
    const config = makeConfig();
    seedPoolAccount(config, {
      id: "pool-plan-config-deleted",
      email: "pool-plan-config-deleted@example.com",
      plan: "plus",
    });
    globalThis.fetch = (async () => Response.json({
      plan_type: "pro",
      rate_limit: { primary_window: { used_percent: 6, reset_at: 1782628379 } },
    })) as typeof fetch;

    const req = new Request("http://localhost/api/codex-auth/accounts?refresh=1", { method: "GET" });
    const resp = await handleCodexAuthAPI(req, new URL(req.url), config);
    const data = await resp!.json() as { accounts: Array<{ id: string; plan?: string }> };

    expect(resp!.status).toBe(200);
    // Missing config fails closed on disk, but the response still surfaces the WHAM plan.
    expect(data.accounts.find(account => account.id === "pool-plan-config-deleted")?.plan).toBe("pro");
    expect(config.codexAccounts?.find(account => account.id === "pool-plan-config-deleted")?.plan).toBe("plus");
    expect(existsSync(join(TEST_DIR, "config.json"))).toBe(false);
  });

  registerPoolReauthCauseCases(makeConfig, seedPoolAccount);

  test("pool plan refresh batches multiple authoritative changes into one config save", async () => {
    const config = makeConfig();
    seedPoolAccount(config, { id: "pool-plan-a", email: "pool-plan-a@example.com", plan: "plus" });
    seedPoolAccount(config, { id: "pool-plan-b", email: "pool-plan-b@example.com", plan: "free" });
    saveConfig(structuredClone(config));
    let configCommits = 0;
    setPersistedConfigMutationBeforeCommitForTests(() => { configCommits += 1; });
    globalThis.fetch = (async (_input, init) => {
      const accountId = new Headers(init?.headers).get("ChatGPT-Account-Id");
      return Response.json({
        plan_type: accountId === "acct-pool-plan-a" ? "prolite" : "pro",
        rate_limit: { primary_window: { used_percent: 9 } },
      });
    }) as typeof fetch;

    const req = new Request("http://localhost/api/codex-auth/accounts?refresh=1", { method: "GET" });
    const resp = await handleCodexAuthAPI(req, new URL(req.url), config);
    expect(resp!.status).toBe(200);
    expect(configCommits).toBe(1);
    expect(loadConfig().codexAccounts?.map(account => [account.id, account.plan])).toEqual([
      ["pool-plan-a", "prolite"],
      ["pool-plan-b", "pro"],
    ]);
  });

  test("concurrent pool plan refreshes share token rotation, one WHAM read, and one config save", async () => {
    const config = makeConfig();
    seedPoolAccount(config, {
      id: "pool-plan-concurrent",
      email: "pool-plan-concurrent@example.com",
      plan: "plus",
      expiresAt: Date.now() - 1,
    });
    saveConfig(structuredClone(config));
    let configCommits = 0;
    setPersistedConfigMutationBeforeCommitForTests(() => { configCommits += 1; });
    let calls = 0;
    let tokenRefreshCalls = 0;
    let releaseFetch!: () => void;
    let markFetchStarted!: () => void;
    const fetchStarted = new Promise<void>(resolve => { markFetchStarted = resolve; });
    const fetchGate = new Promise<void>(resolve => { releaseFetch = resolve; });
    const nativeMainDrain = acquireNativeMainProfileDrain("pool-plan-concurrent");
    expect(nativeMainDrain).not.toBeNull();
    globalThis.fetch = (async input => {
      if (String(input) === "https://auth.openai.com/oauth/token") {
        tokenRefreshCalls += 1;
        return Response.json({
          access_token: "rotated-access",
          refresh_token: "rotated-refresh",
          expires_in: 3600,
        });
      }
      calls += 1;
      markFetchStarted();
      await fetchGate;
      return Response.json({
        plan_type: "pro",
        rate_limit: { primary_window: { used_percent: 16 } },
      });
    }) as typeof fetch;

    try {
      const request = () => {
        const req = new Request("http://localhost/api/codex-auth/accounts?refresh=1", { method: "GET" });
        return handleCodexAuthAPI(req, new URL(req.url), config);
      };
      const first = request();
      const second = request();
      await fetchStarted;
      await new Promise<void>(resolve => queueMicrotask(resolve));
      expect(calls).toBe(1);
      releaseFetch();
      const responses = await Promise.all([first, second]);
      const payloads = await Promise.all(responses.map(response => response!.json())) as Array<{
        accounts: Array<{ id: string; plan?: string }>;
      }>;

      expect(payloads.map(payload => payload.accounts.find(account => account.id === "pool-plan-concurrent")?.plan))
        .toEqual(["pro", "pro"]);
      expect(tokenRefreshCalls).toBe(1);
      expect(calls).toBe(1);
      expect(configCommits).toBe(1);
    } finally {
      releaseFetch();
      nativeMainDrain?.release();
      setPersistedConfigMutationBeforeCommitForTests(null);
    }
  });

  test("pool plan persistence preserves an unrelated edit from the latest disk config", async () => {
    const config = makeConfig({
      providers: {
        custom: {
          adapter: "openai-chat",
          baseUrl: "https://example.test/v1",
          note: "runtime-note",
        },
      },
      defaultProvider: "custom",
    });
    seedPoolAccount(config, { id: "pool-plan-disk", email: "pool-plan-disk@example.com", plan: "plus" });
    saveConfig(structuredClone(config));
    let releaseFetch!: () => void;
    let markFetchStarted!: () => void;
    const fetchStarted = new Promise<void>(resolve => { markFetchStarted = resolve; });
    const fetchGate = new Promise<void>(resolve => { releaseFetch = resolve; });
    globalThis.fetch = (async () => {
      markFetchStarted();
      await fetchGate;
      return Response.json({
        plan_type: "prolite",
        rate_limit: { primary_window: { used_percent: 14 } },
      });
    }) as typeof fetch;

    const req = new Request("http://localhost/api/codex-auth/accounts?refresh=1", { method: "GET" });
    const pending = handleCodexAuthAPI(req, new URL(req.url), config);
    await fetchStarted;
    const editedOnDisk = loadConfig();
    editedOnDisk.providers.custom!.note = "manual-disk-note";
    saveConfig(editedOnDisk);
    releaseFetch();
    const resp = await pending;
    expect(resp!.status).toBe(200);

    const persisted = loadConfig();
    expect(persisted.providers.custom?.note).toBe("manual-disk-note");
    expect(persisted.codexAccounts?.find(account => account.id === "pool-plan-disk")?.plan).toBe("prolite");
    expect(config.providers.custom?.note).toBe("runtime-note");
  });

  test("pool plan commit rebases an unrelated config write injected after its first checks", async () => {
    const config = makeConfig({
      providers: {
        custom: {
          adapter: "openai-chat",
          baseUrl: "https://example.test/v1",
          note: "runtime-note",
        },
      },
      defaultProvider: "custom",
    });
    seedPoolAccount(config, { id: "pool-plan-cas-edit", email: "pool-plan-cas-edit@example.com", plan: "plus" });
    saveConfig(structuredClone(config));
    let injected = false;
    setPersistedConfigMutationBeforeCommitForTests(() => {
      injected = true;
      const concurrent = loadConfig();
      concurrent.providers.custom!.note = "concurrent-disk-note";
      saveConfig(concurrent);
    });
    globalThis.fetch = (async () => Response.json({
      plan_type: "prolite",
      rate_limit: { primary_window: { used_percent: 12 } },
    })) as typeof fetch;

    const req = new Request("http://localhost/api/codex-auth/accounts?refresh=1", { method: "GET" });
    const resp = await handleCodexAuthAPI(req, new URL(req.url), config);
    const data = await resp!.json() as { accounts: Array<{ id: string; plan?: string }> };
    const persisted = loadConfig();

    expect(injected).toBe(true);
    expect(persisted.providers.custom?.note).toBe("concurrent-disk-note");
    expect(persisted.codexAccounts?.find(account => account.id === "pool-plan-cas-edit")?.plan).toBe("prolite");
    expect(config.providers.custom?.note).toBe("runtime-note");
    expect(data.accounts.find(account => account.id === "pool-plan-cas-edit")?.plan).toBe("prolite");
  });

  test("pool plan commit does not recreate a config deleted after its first checks", async () => {
    const config = makeConfig();
    seedPoolAccount(config, { id: "pool-plan-cas-delete", email: "pool-plan-cas-delete@example.com", plan: "plus" });
    saveConfig(structuredClone(config));
    let absentAtRecheck = false;
    setPersistedConfigMutationBeforeCommitForTests(() => {
      rmSync(getConfigPath(), { force: true });
      absentAtRecheck = !existsSync(getConfigPath());
    });
    globalThis.fetch = (async () => Response.json({
      plan_type: "prolite",
      rate_limit: { primary_window: { used_percent: 12 } },
    })) as typeof fetch;

    const req = new Request("http://localhost/api/codex-auth/accounts?refresh=1", { method: "GET" });
    const resp = await handleCodexAuthAPI(req, new URL(req.url), config);
    const data = await resp!.json() as { accounts: Array<{ id: string; plan?: string }> };

    expect(absentAtRecheck).toBe(true);
    expect(existsSync(getConfigPath())).toBe(false);
    expect(config.codexAccounts?.find(account => account.id === "pool-plan-cas-delete")?.plan).toBe("plus");
    expect(data.accounts.find(account => account.id === "pool-plan-cas-delete")?.plan).toBe("prolite");
  });

  test("pool plan commit leaves config malformed when malformed bytes arrive after its first checks", async () => {
    const config = makeConfig();
    seedPoolAccount(config, { id: "pool-plan-cas-malformed", email: "pool-plan-cas-malformed@example.com", plan: "plus" });
    saveConfig(structuredClone(config));
    const malformed = "{ malformed concurrent config";
    let malformedAtRecheck = false;
    setPersistedConfigMutationBeforeCommitForTests(() => {
      writeFileSync(getConfigPath(), malformed);
      malformedAtRecheck = readFileSync(getConfigPath(), "utf8") === malformed;
    });
    globalThis.fetch = (async () => Response.json({
      plan_type: "prolite",
      rate_limit: { primary_window: { used_percent: 12 } },
    })) as typeof fetch;

    const req = new Request("http://localhost/api/codex-auth/accounts?refresh=1", { method: "GET" });
    const resp = await handleCodexAuthAPI(req, new URL(req.url), config);
    const data = await resp!.json() as { accounts: Array<{ id: string; plan?: string }> };

    expect(malformedAtRecheck).toBe(true);
    expect(readFileSync(getConfigPath(), "utf8")).toBe(malformed);
    expect(config.codexAccounts?.find(account => account.id === "pool-plan-cas-malformed")?.plan).toBe("plus");
    expect(data.accounts.find(account => account.id === "pool-plan-cas-malformed")?.plan).toBe("prolite");
  });

  test("pool plan commit rejects an old plan after same-id credential replacement at its commit seam", async () => {
    const accountId = "pool-plan-cas-generation";
    const config = makeConfig();
    seedPoolAccount(config, {
      id: accountId,
      email: "old-generation@example.com",
      plan: "plus",
      accessToken: "old-generation-access",
      refreshToken: "old-generation-refresh",
      chatgptAccountId: "old-generation-account",
    });
    saveConfig(structuredClone(config));
    const startingGeneration = readCodexAccountRecord(accountId)?.generation;
    let replacementGeneration: number | undefined;
    setPersistedConfigMutationBeforeCommitForTests(() => {
      const replacementConfig = loadConfig();
      const replacementAccount = replacementConfig.codexAccounts?.find(account => account.id === accountId);
      if (!replacementAccount) throw new Error("replacement account missing");
      replacementAccount.email = "replacement@example.test";
      replacementAccount.plan = "free";
      saveCodexAccountCredential(accountId, {
        accessToken: "replacement-access",
        refreshToken: "replacement-refresh",
        expiresAt: Date.now() + 5 * 60_000,
        chatgptAccountId: "replacement-account",
      });
      replacementGeneration = readCodexAccountRecord(accountId)?.generation;
      saveConfig(replacementConfig);
    });
    globalThis.fetch = (async () => Response.json({
      plan_type: "prolite",
      rate_limit: { primary_window: { used_percent: 12 } },
    })) as typeof fetch;

    const req = new Request("http://localhost/api/codex-auth/accounts?refresh=1", { method: "GET" });
    const resp = await handleCodexAuthAPI(req, new URL(req.url), config);
    const data = await resp!.json() as { accounts: Array<{ id: string; plan?: string }> };
    const persistedAccount = loadConfig().codexAccounts?.find(account => account.id === accountId);
    const finalRecord = readCodexAccountRecord(accountId);

    expect(startingGeneration).toBe(1);
    expect(replacementGeneration).toBe(2);
    expect(finalRecord?.generation).toBe(2);
    expect(finalRecord?.credential?.accessToken).toBe("replacement-access");
    expect(persistedAccount).toMatchObject({ email: "replacement@example.test", plan: "free" });
    expect(config.codexAccounts?.find(account => account.id === accountId)?.plan).toBe("plus");
    expect(data.accounts.find(account => account.id === accountId)?.plan).toBe("plus");
  });

  test("pool plan persistence fails closed without waiting behind a busy config writer", async () => {
    const accountId = "pool-plan-lock-busy";
    const config = makeConfig();
    seedPoolAccount(config, { id: accountId, email: "pool-plan-lock-busy@example.com", plan: "plus" });
    saveConfig(structuredClone(config));
    const lockDatabase = new Database(join(TEST_DIR, "config-mutation.sqlite"), { create: true });
    lockDatabase.exec("PRAGMA busy_timeout = 0; BEGIN IMMEDIATE");
    globalThis.fetch = (async () => Response.json({
      plan_type: "prolite",
      rate_limit: { primary_window: { used_percent: 12 } },
    })) as typeof fetch;

    try {
      const startedAt = performance.now();
      const req = new Request("http://localhost/api/codex-auth/accounts?refresh=1", { method: "GET" });
      const resp = await handleCodexAuthAPI(req, new URL(req.url), config);
      const elapsedMs = performance.now() - startedAt;
      const data = await resp!.json() as { accounts: Array<{ id: string; plan?: string }> };

      expect(elapsedMs).toBeLessThan(2_000);
      expect(loadConfig().codexAccounts?.find(account => account.id === accountId)?.plan).toBe("plus");
      expect(config.codexAccounts?.find(account => account.id === accountId)?.plan).toBe("plus");
      // Disk persistence fails closed under lock contention, but the response still reflects WHAM.
      expect(data.accounts.find(account => account.id === accountId)?.plan).toBe("prolite");
    } finally {
      lockDatabase.exec("ROLLBACK");
      lockDatabase.close();
    }
  });

  test("pool plan refresh cannot update an account deleted and recreated during the WHAM request", async () => {
    const config = makeConfig();
    seedPoolAccount(config, {
      id: "pool-plan-reused",
      email: "old-plan@example.com",
      plan: "plus",
      accessToken: "old-plan-access",
      refreshToken: "old-plan-refresh",
      chatgptAccountId: "old-plan-account",
    });
    let releaseFetch!: () => void;
    let markFetchStarted!: () => void;
    const fetchStarted = new Promise<void>(resolve => { markFetchStarted = resolve; });
    const fetchGate = new Promise<void>(resolve => { releaseFetch = resolve; });
    globalThis.fetch = (async () => {
      markFetchStarted();
      await fetchGate;
      return Response.json({
        plan_type: "pro",
        rate_limit: { primary_window: { used_percent: 11 } },
      });
    }) as typeof fetch;

    const req = new Request("http://localhost/api/codex-auth/accounts?refresh=1", { method: "GET" });
    const pending = handleCodexAuthAPI(req, new URL(req.url), config);
    await fetchStarted;
    deleteCodexAccount(config, "pool-plan-reused");
    config.codexAccounts = [{
      id: "pool-plan-reused",
      email: "new-plan@example.com",
      plan: "free",
      isMain: false,
    }];
    saveCodexAccountCredential("pool-plan-reused", {
      accessToken: "new-plan-access",
      refreshToken: "new-plan-refresh",
      expiresAt: Date.now() + 5 * 60_000,
      chatgptAccountId: "new-plan-account",
    });
    releaseFetch();
    const resp = await pending;
    const data = await resp!.json() as { accounts: Array<{ id: string; plan?: string }> };

    expect(config.codexAccounts[0]?.plan).toBe("free");
    expect(data.accounts.find(account => account.id === "pool-plan-reused")?.plan).toBe("free");
    expect(existsSync(join(TEST_DIR, "config.json"))).toBe(false);
  });

  test("a replacement credential starts a separate refresh while the prior generation is still in flight", async () => {
    const config = makeConfig();
    seedPoolAccount(config, {
      id: "pool-plan-generation-flight",
      email: "old-flight@example.com",
      plan: "plus",
      accessToken: "old-flight-access",
      refreshToken: "old-flight-refresh",
      chatgptAccountId: "old-flight-account",
    });
    saveConfig(structuredClone(config));
    let releaseOldFetch!: () => void;
    let markOldFetchStarted!: () => void;
    const oldFetchStarted = new Promise<void>(resolve => { markOldFetchStarted = resolve; });
    const oldFetchGate = new Promise<void>(resolve => { releaseOldFetch = resolve; });
    const whamAccountIds: string[] = [];
    globalThis.fetch = (async (_input, init) => {
      const accountId = new Headers(init?.headers).get("ChatGPT-Account-Id") ?? "";
      whamAccountIds.push(accountId);
      if (accountId === "old-flight-account") {
        markOldFetchStarted();
        await oldFetchGate;
        return Response.json({
          plan_type: "plus",
          rate_limit: { primary_window: { used_percent: 41 } },
        });
      }
      return Response.json({
        plan_type: "pro",
        rate_limit: { primary_window: { used_percent: 19 } },
      });
    }) as typeof fetch;

    const request = () => {
      const req = new Request("http://localhost/api/codex-auth/accounts?refresh=1", { method: "GET" });
      return handleCodexAuthAPI(req, new URL(req.url), config);
    };
    const oldPending = request();
    await oldFetchStarted;
    deleteCodexAccount(config, "pool-plan-generation-flight");
    config.codexAccounts = [{
      id: "pool-plan-generation-flight",
      email: "new-flight@example.com",
      plan: "free",
      isMain: false,
    }];
    saveCodexAccountCredential("pool-plan-generation-flight", {
      accessToken: "new-flight-access",
      refreshToken: "new-flight-refresh",
      expiresAt: Date.now() + 5 * 60_000,
      chatgptAccountId: "new-flight-account",
    });
    saveConfig(structuredClone(config));

    const replacementResp = await request();
    const replacementData = await replacementResp!.json() as {
      accounts: Array<{ id: string; plan?: string; quota?: { weeklyPercent?: number } }>;
    };
    const replacement = replacementData.accounts.find(account => account.id === "pool-plan-generation-flight");
    expect(replacement).toMatchObject({ plan: "pro", quota: { weeklyPercent: 19 } });

    releaseOldFetch();
    const oldResp = await oldPending;
    const oldData = await oldResp!.json() as { accounts: Array<{ id: string; plan?: string }> };

    expect(whamAccountIds).toEqual(["old-flight-account", "new-flight-account"]);
    expect(oldData.accounts.find(account => account.id === "pool-plan-generation-flight")?.plan).toBe("pro");
    expect(config.codexAccounts[0]?.plan).toBe("pro");
    expect(loadConfig().codexAccounts?.[0]?.plan).toBe("pro");
  });

  test("final account assembly discards quota and credential state from a replaced account", async () => {
    const config = makeConfig();
    seedPoolAccount(config, {
      id: "pool-plan-finished",
      email: "old-finished@example.com",
      plan: "plus",
      chatgptAccountId: "old-finished-account",
    });
    seedPoolAccount(config, {
      id: "pool-plan-blocker",
      email: "blocker@example.com",
      plan: "plus",
      chatgptAccountId: "blocker-account",
    });
    let releaseBlocker!: () => void;
    let markBlockerStarted!: () => void;
    const blockerStarted = new Promise<void>(resolve => { markBlockerStarted = resolve; });
    const blockerGate = new Promise<void>(resolve => { releaseBlocker = resolve; });
    globalThis.fetch = (async (_input, init) => {
      const accountId = new Headers(init?.headers).get("ChatGPT-Account-Id");
      if (accountId === "blocker-account") {
        markBlockerStarted();
        await blockerGate;
        return Response.json({
          plan_type: "plus",
          rate_limit: { primary_window: { used_percent: 5 } },
        });
      }
      return Response.json({
        plan_type: "pro",
        rate_limit: { primary_window: { used_percent: 31, reset_at: 1782628379 } },
      });
    }) as typeof fetch;

    const req = new Request("http://localhost/api/codex-auth/accounts?refresh=1", { method: "GET" });
    const pending = handleCodexAuthAPI(req, new URL(req.url), config);
    await blockerStarted;
    for (let attempt = 0; attempt < 100 && getAccountQuota("pool-plan-finished") === null; attempt += 1) {
      await new Promise<void>(resolve => queueMicrotask(resolve));
    }
    expect(getAccountQuota("pool-plan-finished")?.weeklyPercent).toBe(31);

    deleteCodexAccount(config, "pool-plan-finished");
    config.codexAccounts = [
      {
        id: "pool-plan-finished",
        email: "new-finished@example.com",
        plan: "free",
        isMain: false,
      },
      ...(config.codexAccounts ?? []),
    ];
    releaseBlocker();
    const resp = await pending;
    const data = await resp!.json() as {
      accounts: Array<{
        id: string;
        plan?: string;
        quota: unknown;
        hasCredential: boolean;
        needsReauth?: boolean;
      }>;
    };
    const replacement = data.accounts.find(account => account.id === "pool-plan-finished");

    expect(replacement).toMatchObject({
      plan: "free",
      quota: null,
      hasCredential: false,
      needsReauth: true,
    });
    expect(config.codexAccounts.find(account => account.id === "pool-plan-finished")?.plan).toBe("free");
  });

  test("a stale 401 refresh cannot mark a replacement credential for reauthentication", async () => {
    const config = makeConfig();
    seedPoolAccount(config, {
      id: "pool-plan-stale-auth",
      email: "old-auth@example.com",
      plan: "plus",
      accessToken: "old-auth-access",
      refreshToken: "old-auth-refresh",
      chatgptAccountId: "old-auth-account",
    });
    let releaseFetch!: () => void;
    let markFetchStarted!: () => void;
    const fetchStarted = new Promise<void>(resolve => { markFetchStarted = resolve; });
    const fetchGate = new Promise<void>(resolve => { releaseFetch = resolve; });
    globalThis.fetch = (async () => {
      markFetchStarted();
      await fetchGate;
      return new Response(null, { status: 401 });
    }) as typeof fetch;

    const req = new Request("http://localhost/api/codex-auth/accounts?refresh=1", { method: "GET" });
    const pending = handleCodexAuthAPI(req, new URL(req.url), config);
    await fetchStarted;
    deleteCodexAccount(config, "pool-plan-stale-auth");
    config.codexAccounts = [{
      id: "pool-plan-stale-auth",
      email: "new-auth@example.com",
      plan: "free",
      isMain: false,
    }];
    saveCodexAccountCredential("pool-plan-stale-auth", {
      accessToken: "new-auth-access",
      refreshToken: "new-auth-refresh",
      expiresAt: Date.now() + 5 * 60_000,
      chatgptAccountId: "new-auth-account",
    });
    releaseFetch();
    const resp = await pending;
    const data = await resp!.json() as {
      accounts: Array<{
        id: string;
        plan?: string;
        quota: unknown;
        hasCredential: boolean;
        needsReauth?: boolean;
      }>;
    };
    const replacement = data.accounts.find(account => account.id === "pool-plan-stale-auth");

    expect(replacement).toMatchObject({
      plan: "free",
      quota: null,
      hasCredential: true,
      needsReauth: false,
    });
    expect(getCodexAccountCredential("pool-plan-stale-auth")?.accessToken).toBe("new-auth-access");
  });

  test("GET /api/codex-auth/accounts refresh=1 clears stale weekly for monthly primary-only WHAM", async () => {
    const config = makeConfig();
    seedPoolAccount(config, {
      id: "monthly-A",
      email: "monthly-A@example.com",
      accessToken: "tok",
      refreshToken: "ref",
      chatgptAccountId: "acc-monthly-A",
      plan: "team",
    });
    updateAccountQuota("monthly-A", 100, 1787401330, 100, 1787401330);

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(JSON.stringify({
      plan_type: "team",
      rate_limit: {
        primary_window: {
          used_percent: 100,
          limit_window_seconds: 2628000,
          reset_at: 1787401330,
        },
        secondary_window: null,
      },
    }), { status: 200 })) as typeof fetch;

    try {
      const req = new Request("http://localhost/api/codex-auth/accounts?refresh=1", { method: "GET" });
      const resp = await handleCodexAuthAPI(req, new URL(req.url), config);
      expect(resp!.status).toBe(200);
      const data = await resp!.json() as { accounts: Array<{ id: string; quota?: Record<string, unknown> }> };
      const quota = data.accounts.find(a => a.id === "monthly-A")?.quota;
      expect(quota).toMatchObject({ monthlyPercent: 100, monthlyResetAt: 1787401330 });
      expect(quota).not.toHaveProperty("weeklyPercent");
      expect(quota).not.toHaveProperty("weeklyResetAt");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("reset-credit lookup rejects orphaned credential records before upstream fetch", async () => {
    const config = makeConfig();
    saveCodexAccountCredential("orphan", {
      accessToken: "orphan-access",
      refreshToken: "orphan-refresh",
      expiresAt: Date.now() + 5 * 60_000,
      chatgptAccountId: "acct-orphan",
    });
    const originalFetch = globalThis.fetch;
    let called = false;
    globalThis.fetch = (async () => {
      called = true;
      return new Response("unexpected", { status: 500 });
    }) as typeof fetch;

    try {
      const req = new Request("http://localhost/api/codex-auth/reset-credits?accountId=orphan", { method: "GET" });
      const resp = await handleCodexAuthAPI(req, new URL(req.url), config);
      expect(resp!.status).toBe(404);
      expect(await resp!.json()).toMatchObject({ error: "Unknown Codex account" });
      expect(called).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("reset-credit lookup rejects a declared oversized response before reading it", async () => {
    const config = makeConfig();
    seedPoolAccount(config, { id: "credit-declared-cap", email: "declared@example.test" });
    let pulls = 0;
    let markCancelled!: () => void;
    const cancelled = new Promise<void>(resolve => { markCancelled = resolve; });
    globalThis.fetch = (async () => new Response(new ReadableStream<Uint8Array>({
      pull() { pulls += 1; },
      cancel() { markCancelled(); },
    }, { highWaterMark: 0 }), {
      headers: { "content-length": String(BOUNDED_BODY_MAX_BYTES + 1) },
    })) as typeof fetch;

    const req = new Request("http://localhost/api/codex-auth/reset-credits?accountId=credit-declared-cap");
    const resp = await handleCodexAuthAPI(req, new URL(req.url), config);

    expect(resp?.status).toBe(502);
    expect(await resp?.json()).toEqual({ error: "Invalid upstream reset-credit response" });
    await cancelled;
    expect(pulls).toBe(0);
  });

  test("reset-credit lookup cancels an undeclared response that crosses the byte cap", async () => {
    const config = makeConfig();
    seedPoolAccount(config, { id: "credit-stream-cap", email: "stream@example.test" });
    let sent = false;
    let markCancelled!: () => void;
    const cancelled = new Promise<void>(resolve => { markCancelled = resolve; });
    globalThis.fetch = (async () => new Response(new ReadableStream<Uint8Array>({
      pull(controller) {
        if (!sent) {
          sent = true;
          controller.enqueue(new Uint8Array(BOUNDED_BODY_MAX_BYTES));
          return;
        }
        controller.enqueue(new Uint8Array([0x61]));
      },
      cancel() { markCancelled(); },
    }))) as typeof fetch;

    const req = new Request("http://localhost/api/codex-auth/reset-credits?accountId=credit-stream-cap");
    const resp = await handleCodexAuthAPI(req, new URL(req.url), config);

    expect(resp?.status).toBe(502);
    expect(await resp?.json()).toEqual({ error: "Invalid upstream reset-credit response" });
    await cancelled;
  });

  test("reset-credit lookup binds client cancellation to the upstream body", async () => {
    const config = makeConfig();
    seedPoolAccount(config, { id: "credit-cancel", email: "cancel@example.test" });
    let started!: () => void;
    const bodyStarted = new Promise<void>(resolve => { started = resolve; });
    let markCancelled!: () => void;
    const cancelled = new Promise<void>(resolve => { markCancelled = resolve; });
    globalThis.fetch = (async () => new Response(new ReadableStream<Uint8Array>({
      pull() { started(); },
      cancel() { markCancelled(); },
    }))) as typeof fetch;
    const controller = new AbortController();
    const req = new Request("http://localhost/api/codex-auth/reset-credits?accountId=credit-cancel", {
      signal: controller.signal,
    });

    const pending = handleCodexAuthAPI(req, new URL(req.url), config);
    await bodyStarted;
    controller.abort(new DOMException("client disconnected", "AbortError"));
    const resp = await pending;

    expect(resp?.status).toBe(502);
    expect(await resp?.json()).toEqual({ error: "Invalid upstream reset-credit response" });
    await cancelled;
  });

  test("reset-credit lookup cancels a response when the client aborts before the reader attaches", async () => {
    const config = makeConfig();
    seedPoolAccount(config, { id: "credit-pre-reader-cancel", email: "pre-reader@example.test" });
    const controller = new AbortController();
    let pulls = 0;
    let markCancelled!: () => void;
    const cancelled = new Promise<void>(resolve => { markCancelled = resolve; });
    globalThis.fetch = (async () => {
      controller.abort(new DOMException("client disconnected", "AbortError"));
      return new Response(new ReadableStream<Uint8Array>({
        pull() { pulls += 1; },
        cancel() { markCancelled(); },
      }, { highWaterMark: 0 }));
    }) as typeof fetch;
    const req = new Request("http://localhost/api/codex-auth/reset-credits?accountId=credit-pre-reader-cancel", {
      signal: controller.signal,
    });

    const resp = await handleCodexAuthAPI(req, new URL(req.url), config);

    expect(resp?.status).toBe(502);
    expect(await resp?.json()).toEqual({ error: "Invalid upstream reset-credit response" });
    await cancelled;
    expect(pulls).toBe(0);
  });

  test("reset-credit lookup sanitizes cancellation before upstream response headers", async () => {
    const config = makeConfig();
    seedPoolAccount(config, { id: "credit-fetch-cancel", email: "fetch-cancel@example.test" });
    const controller = new AbortController();
    let markFetchStarted!: () => void;
    const fetchStarted = new Promise<void>(resolve => { markFetchStarted = resolve; });
    let upstreamSignal: AbortSignal | null = null;
    globalThis.fetch = (async (_input, init) => {
      upstreamSignal = init?.signal ?? null;
      markFetchStarted();
      return await new Promise<Response>((_resolve, reject) => {
        const rejectForAbort = () => reject(upstreamSignal?.reason);
        if (upstreamSignal?.aborted) {
          rejectForAbort();
          return;
        }
        upstreamSignal?.addEventListener("abort", rejectForAbort, { once: true });
      });
    }) as typeof fetch;
    const req = new Request("http://localhost/api/codex-auth/reset-credits?accountId=credit-fetch-cancel", {
      signal: controller.signal,
    });

    const pending = handleCodexAuthAPI(req, new URL(req.url), config);
    await fetchStarted;
    controller.abort(new Error("private reset-credit abort detail"));
    const resp = await pending;

    expect(upstreamSignal?.aborted).toBe(true);
    expect(resp?.status).toBe(502);
    expect(await resp?.json()).toEqual({ error: "Invalid upstream reset-credit response" });
  });

  test.each([
    { label: "invalid UTF-8", body: new Uint8Array([0xff]) },
    { label: "malformed JSON", body: "{" },
  ])("reset-credit lookup rejects $label without reflecting it", async ({ body }) => {
    const config = makeConfig();
    seedPoolAccount(config, { id: "credit-invalid", email: "invalid@example.test" });
    globalThis.fetch = (async () => new Response(body)) as typeof fetch;

    const req = new Request("http://localhost/api/codex-auth/reset-credits?accountId=credit-invalid");
    const resp = await handleCodexAuthAPI(req, new URL(req.url), config);

    expect(resp?.status).toBe(502);
    expect(await resp?.json()).toEqual({ error: "Invalid upstream reset-credit response" });
  });

  test("reset-credit lookup returns only validated fields from a bounded response", async () => {
    const config = makeConfig();
    seedPoolAccount(config, { id: "credit-fields", email: "fields@example.test" });
    globalThis.fetch = (async () => Response.json({
      credits: [
        { granted_at: "2026-01-01T00:00:00Z", expires_at: "2026-02-01T00:00:00Z", secret: "drop-me" },
        { granted_at: 123, expires_at: "invalid" },
      ],
      rate_limit_reset_credits: { available_count: 1 },
      unexpected: "drop-me",
    })) as typeof fetch;

    const req = new Request("http://localhost/api/codex-auth/reset-credits?accountId=credit-fields");
    const resp = await handleCodexAuthAPI(req, new URL(req.url), config);

    expect(resp?.status).toBe(200);
    expect(await resp?.json()).toEqual({
      credits: [{ granted_at: "2026-01-01T00:00:00Z", expires_at: "2026-02-01T00:00:00Z" }],
      available_count: 1,
    });
  });

  registerResetCreditConsumeValidationTests(makeConfig, seedPoolAccount);

  test("reset-credit consume returns remaining from refreshed quota, not the consume payload", async () => {
    const config = makeConfig();
    seedPoolAccount(config, { id: "pool-reset", email: "reset@example.test" });
    // Stale local count before redeem — must not be what the response reports.
    updateAccountQuota("pool-reset", undefined, undefined, undefined, undefined, 9);
    const originalFetch = globalThis.fetch;
    let usageCalls = 0;
    try {
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/backend-api/wham/rate-limit-reset-credits/consume")) {
          expect(init?.method).toBe("POST");
          // Upstream may advertise a wrong/stale remaining — management must ignore it.
          return Response.json({ code: "reset", remaining: 99, available_count: 99 });
        }
        if (url.includes("/backend-api/wham/usage")) {
          usageCalls += 1;
          return Response.json({
            rate_limit: { primary_window: { used_percent: 10, reset_at: 1782000000 } },
            rate_limit_reset_credits: { available_count: 2 },
          });
        }
        return originalFetch(input, init);
      }) as typeof fetch;

      const req = new Request("http://localhost/api/codex-auth/reset-credits/consume", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ accountId: "pool-reset" }),
      });
      const resp = await handleCodexAuthAPI(req, new URL(req.url), config);
      expect(resp!.status).toBe(200);
      expect(await resp!.json()).toEqual({ code: "reset", remaining: 2 });
      expect(usageCalls).toBe(1);
      expect(getAccountQuota("pool-reset")?.resetCredits).toBe(2);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("reset-credit already_redeemed refreshes quota and never invents a local decrement", async () => {
    const config = makeConfig();
    seedPoolAccount(config, { id: "pool-idempotent", email: "idem@example.test" });
    updateAccountQuota("pool-idempotent", undefined, undefined, undefined, undefined, 3);
    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/backend-api/wham/rate-limit-reset-credits/consume")) {
          return Response.json({ code: "already_redeemed" });
        }
        if (url.includes("/backend-api/wham/usage")) {
          return Response.json({
            rate_limit: { primary_window: { used_percent: 5, reset_at: 1782000000 } },
            rate_limit_reset_credits: { available_count: 3 },
          });
        }
        return originalFetch(input);
      }) as typeof fetch;

      const req = new Request("http://localhost/api/codex-auth/reset-credits/consume", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ accountId: "pool-idempotent" }),
      });
      const resp = await handleCodexAuthAPI(req, new URL(req.url), config);
      expect(resp!.status).toBe(200);
      expect(await resp!.json()).toEqual({ code: "already_redeemed", remaining: 3 });
      expect(getAccountQuota("pool-idempotent")?.resetCredits).toBe(3);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("reset-credit consume omits remaining when refreshed quota has no credit count", async () => {
    const config = makeConfig();
    seedPoolAccount(config, { id: "pool-nocount", email: "nocount@example.test" });
    // Stale cached count must not leak into the response when WHAM omits the field.
    updateAccountQuota("pool-nocount", undefined, undefined, undefined, undefined, 7);
    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/backend-api/wham/rate-limit-reset-credits/consume")) {
          return Response.json({ code: "reset", remaining: 1 });
        }
        if (url.includes("/backend-api/wham/usage")) {
          return Response.json({
            rate_limit: { primary_window: { used_percent: 1, reset_at: 1782000000 } },
          });
        }
        return originalFetch(input);
      }) as typeof fetch;

      const req = new Request("http://localhost/api/codex-auth/reset-credits/consume", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ accountId: "pool-nocount" }),
      });
      const resp = await handleCodexAuthAPI(req, new URL(req.url), config);
      expect(resp!.status).toBe(200);
      expect(await resp!.json()).toEqual({ code: "reset" });
      // Cache may still preserve the prior credit count for other callers.
      expect(getAccountQuota("pool-nocount")?.resetCredits).toBe(7);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("reset-credit consume omits remaining when pool WHAM refresh is non-2xx", async () => {
    const config = makeConfig();
    seedPoolAccount(config, { id: "pool-wham-fail", email: "whamfail@example.test" });
    updateAccountQuota("pool-wham-fail", undefined, undefined, undefined, undefined, 5);
    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/backend-api/wham/rate-limit-reset-credits/consume")) {
          return Response.json({ code: "reset" });
        }
        if (url.includes("/backend-api/wham/usage")) {
          return new Response("upstream busy", { status: 503 });
        }
        return originalFetch(input);
      }) as typeof fetch;

      const req = new Request("http://localhost/api/codex-auth/reset-credits/consume", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ accountId: "pool-wham-fail" }),
      });
      const resp = await handleCodexAuthAPI(req, new URL(req.url), config);
      expect(resp!.status).toBe(200);
      expect(await resp!.json()).toEqual({ code: "reset" });
      expect(getAccountQuota("pool-wham-fail")?.resetCredits).toBe(5);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("the main account DTO keeps its resetCredits when a later WHAM usage omits the summary", async () => {
    // /wham/usage carries rate_limit_reset_credits only intermittently. Pool DTOs survive
    // that because they re-read the merged store; the main DTO used to serialize the raw
    // parse result, so the ticket badge disappeared on every response that omitted it.
    writeFileSync(join(TEST_CODEX_HOME, "auth.json"), JSON.stringify({
      tokens: { access_token: "main-dto-credits", account_id: "acct-main-dto-credits" },
    }));
    reconcileMainCodexAccountRuntimeState();
    const originalFetch = globalThis.fetch;
    let includeCredits = true;
    try {
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/backend-api/wham/usage")) {
          return Response.json({
            email: "main@example.test",
            plan_type: "pro",
            rate_limit: { primary_window: { used_percent: 28, reset_at: 1788749167 } },
            ...(includeCredits ? { rate_limit_reset_credits: { available_count: 1 } } : {}),
          });
        }
        return originalFetch(input);
      }) as typeof fetch;

      const first = await listCodexAuthAccounts(makeConfig(), true);
      expect(first.find(a => a.id === MAIN_CODEX_ACCOUNT_ID)!.quota?.resetCredits).toBe(1);

      includeCredits = false;
      const second = await listCodexAuthAccounts(makeConfig(), true);
      const main = second.find(a => a.id === MAIN_CODEX_ACCOUNT_ID)!;
      expect(main.quota?.resetCredits).toBe(1);
      expect(main.quota?.weeklyPercent).toBe(28);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

});
