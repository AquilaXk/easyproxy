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


describe("codex-auth API (login and account actions)", () => {
  test("PUT /api/codex-auth/auto-switch mutates live runtime config", async () => {
    const config = makeConfig({ autoSwitchThreshold: 80 });
    const req = new Request("http://localhost/api/codex-auth/auto-switch", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ threshold: 40 }),
    });
    const resp = await handleCodexAuthAPI(req, new URL(req.url), config);
    expect(resp!.status).toBe(200);
    expect(config.autoSwitchThreshold).toBe(40);
  });

  test("DELETE /api/codex-auth/accounts clears deleted active account from live runtime config", async () => {
    const config = makeConfig({
      activeCodexAccountId: "pool-delete",
      codexAccounts: [{ id: "pool-delete", email: "pool-delete@example.test", isMain: false }],
      providers: {
        openai: {
          adapter: "openai-responses",
          baseUrl: "https://chatgpt.com/backend-api/codex",
          authMode: "forward",
          codexAccountMode: "direct",
        },
      },
    });
    saveCodexAccountCredential("pool-delete", {
      accessToken: "access-delete",
      refreshToken: "refresh-delete",
      expiresAt: Date.now() + 5 * 60_000,
      chatgptAccountId: "acct-delete",
    });
    for (const registration of STATE_STORE_REGISTRATIONS) registerStateStore(registration);
    setLiveStateStoreConfig(config);
    reconcileLiveStateStores();
    const preDeletionWriterGeneration = captureConfigGeneration();
    const exactSidecar = await resolveFirstUsableOpenAiSidecar(
      listOpenAiForwardSidecarCandidates(config),
      new Headers(),
      config,
      { exactAccount: { accountId: "pool-delete", modelId: "gpt-5.5" } },
    );
    expect(exactSidecar?.authContext).toMatchObject({
      accountId: "pool-delete",
      fixedAccount: true,
      writerGeneration: preDeletionWriterGeneration,
    });
    updateAccountQuota("pool-delete", 70);
    expect(resolveCodexAccountForThread("delete-thread", config)).toBe("pool-delete");
    recordCodexUpstreamOutcome(config, "pool-delete", 500);
    expect(getCodexUpstreamHealth("pool-delete")).not.toBeNull();
    markAccountNeedsReauth("pool-delete");
    config.pausedCodexAccountIds = ["pool-delete"];
    const closed: { code?: number; reason?: string }[] = [];
    let cancelled = false;
    const ws = {
      data: {
        authContext: {
          kind: "pool",
          accountId: "pool-delete",
          generation: 1,
          accessToken: "access-delete",
          chatgptAccountId: "acct-delete",
        },
        cancel: () => {
          cancelled = true;
        },
      } as WsData,
      close: (code?: number, reason?: string) => {
        closed.push({ code, reason });
      },
    } as unknown as ServerWebSocket<WsData>;
    registerCodexWebSocket(ws);
    expect(getTrackedCodexWebSocketCountForAccount("pool-delete")).toBe(1);

    const req = new Request("http://localhost/api/codex-auth/accounts?id=pool-delete", { method: "DELETE" });
    const resp = await handleCodexAuthAPI(req, new URL(req.url), config);

    expect(resp!.status).toBe(200);
    expect(captureConfigGeneration()).toBeGreaterThan(preDeletionWriterGeneration);
    expect(config.codexAccounts).toEqual([]);
    expect(config.activeCodexAccountId).toBeUndefined();
    expect(config.pausedCodexAccountIds).toBeUndefined();
    expect(getCodexAccountCredential("pool-delete")).toBeNull();
    expect(getAccountQuota("pool-delete")).toBeNull();
    expect(isAccountNeedsReauth("pool-delete")).toBe(false);
    expect(getCodexUpstreamHealth("pool-delete")).toBeNull();
    expect(resolveCodexAccountForThread("delete-thread", config)).toBeNull();
    expect(cancelled).toBe(true);
    expect(closed).toEqual([{ code: 4001, reason: "Codex account invalidated" }]);
    expect(getTrackedCodexWebSocketCountForAccount("pool-delete")).toBe(0);

    // An exact sidecar can finish after its selected account was deleted. Its
    // captured writer generation must keep that late outcome from recreating
    // routing health for an owner that no longer exists.
    exactSidecar?.recordOutcome?.(429);
    expect(getCodexUpstreamHealth("pool-delete")).toBeNull();

    updateAccountQuota(
      "pool-delete",
      99,
      undefined,
      undefined,
      undefined,
      undefined,
      preDeletionWriterGeneration,
    );
    recordCodexUpstreamOutcome(config, "pool-delete", 429, {
      now: Date.now(),
      writerGeneration: preDeletionWriterGeneration,
    });
    markAccountNeedsReauth("pool-delete", preDeletionWriterGeneration);
    expect(getAccountQuota("pool-delete")).toBeNull();
    expect(getCodexUpstreamHealth("pool-delete")).toBeNull();
    expect(isAccountNeedsReauth("pool-delete")).toBe(false);
  });

  test.each([
    MAIN_CODEX_ACCOUNT_ID,
    "__proto__",
    "__PrOtO__",
    "prototype",
    "PROTOTYPE",
    "constructor",
    "Constructor",
  ])("DELETE /api/codex-auth/accounts rejects reserved account id %s without mutation", async (accountId) => {
    const config = makeConfig({
      activeCodexAccountId: "pool-untouched",
      codexAccounts: [{ id: "pool-untouched", email: "pool-untouched@example.test", isMain: false }],
    });
    saveCodexAccountCredential("pool-untouched", {
      accessToken: "access-untouched",
      refreshToken: "refresh-untouched",
      expiresAt: Date.now() + 5 * 60_000,
      chatgptAccountId: "acct-untouched",
    });
    const beforeConfig = structuredClone(config);
    const beforeCredential = getCodexAccountCredential("pool-untouched");

    const req = new Request(
      `http://localhost/api/codex-auth/accounts?id=${encodeURIComponent(accountId)}`,
      { method: "DELETE" },
    );
    const resp = await handleCodexAuthAPI(req, new URL(req.url), config);

    expect(resp!.status).toBe(400);
    expect(await resp!.json()).toMatchObject({ error: "Invalid account id format" });
    expect(config).toEqual(beforeConfig);
    expect(listCodexAccountIds()).toEqual(["pool-untouched"]);
    expect(getCodexAccountCredential("pool-untouched")).toEqual(beforeCredential);
  });

  test("DELETE /api/codex-auth/accounts removes a configured legacy reserved account", async () => {
    const accountId = "Constructor";
    const config = makeConfig({
      activeCodexAccountId: accountId,
      codexAccounts: [{ id: accountId, email: "legacy@example.test", isMain: false }],
    });
    saveCodexAccountCredential(accountId, {
      accessToken: "legacy-access",
      refreshToken: "legacy-refresh",
      expiresAt: Date.now() + 5 * 60_000,
      chatgptAccountId: "legacy-account",
    });

    const req = new Request(
      `http://localhost/api/codex-auth/accounts?id=${encodeURIComponent(accountId)}`,
      { method: "DELETE" },
    );
    const resp = await handleCodexAuthAPI(req, new URL(req.url), config);

    expect(resp!.status).toBe(200);
    expect(config.codexAccounts).toEqual([]);
    expect(config.activeCodexAccountId).toBeUndefined();
    expect(getCodexAccountCredential(accountId)).toBeNull();
  });

  test("legacy non-main __main__ is quarantined and removable without touching Desktop auth", async () => {
    const config = makeConfig({
      activeCodexAccountId: MAIN_CODEX_ACCOUNT_ID,
      codexAccounts: [{ id: MAIN_CODEX_ACCOUNT_ID, email: "invalid-legacy@example.test", isMain: false }],
    });
    saveCodexAccountCredential(MAIN_CODEX_ACCOUNT_ID, {
      accessToken: "legacy-pool-access",
      refreshToken: "legacy-pool-refresh",
      expiresAt: Date.now() + 5 * 60_000,
      chatgptAccountId: "legacy-pool-account",
    });
    writeFileSync(join(TEST_CODEX_HOME, "auth.json"), JSON.stringify({
      tokens: { access_token: "desktop-access", account_id: "desktop-account" },
    }));

    expect(getMainChatgptAccountId()).toBe("desktop-account");
    expect(resolveCodexAccountForThread("legacy-main-row", config)).toBeNull();

    const req = new Request(
      `http://localhost/api/codex-auth/accounts?id=${encodeURIComponent(MAIN_CODEX_ACCOUNT_ID)}`,
      { method: "DELETE" },
    );

    const resp = await handleCodexAuthAPI(req, new URL(req.url), config);

    expect(resp!.status).toBe(200);
    expect(config.codexAccounts).toEqual([]);
    expect(config.activeCodexAccountId).toBeUndefined();
    expect(getCodexAccountCredential(MAIN_CODEX_ACCOUNT_ID)).toBeNull();
    expect(getMainChatgptAccountId()).toBe("desktop-account");
  });

  test("GET /api/codex-auth/login-status returns idle by default", async () => {
    const req = new Request("http://localhost/api/codex-auth/login-status", { method: "GET" });
    const url = new URL(req.url);
    const resp = await handleCodexAuthAPI(req, url, {} as any);
    const data = await resp!.json() as { status: string };
    expect(data.status).toBe("idle");
  });

  test("GET /api/codex-auth/login-status with unknown flowId returns expired", async () => {
    const req = new Request("http://localhost/api/codex-auth/login-status?flowId=nonexistent", { method: "GET" });
    const url = new URL(req.url);
    const resp = await handleCodexAuthAPI(req, url, {} as any);
    const data = await resp!.json() as { status: string };
    expect(data.status).toBe("expired");
  });

  /**
   * Device login (#3366): the route used to drop `deviceCode` and hand every
   * non-empty URL to a local browser. On a headless hub that means no code to
   * type and a browser spawn that cannot work.
   */
  test("POST /api/codex-auth/login with device:true returns the code and opens no browser", async () => {
    const oauth = await import("../../src/oauth");
    const openUrlModule = await import("../../src/lib/open-url");
    const startSpy = spyOn(oauth, "startLoginFlow").mockImplementation(async () => ({
      url: "https://auth.openai.com/codex/device",
      instructions: "Enter code: ABCD-EFGH",
      deviceCode: "ABCD-EFGH",
    }));
    const openSpy = spyOn(openUrlModule, "openUrl").mockImplementation(async () => ({ status: "started" as const }));
    try {
      const req = new Request("http://localhost/api/codex-auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ device: true }),
      });
      const resp = await handleCodexAuthAPI(req, new URL(req.url), makeConfig());
      const data = await resp!.json() as { deviceCode?: string; url?: string; flowId?: string };

      expect(data.deviceCode).toBe("ABCD-EFGH");
      expect(data.url).toBe("https://auth.openai.com/codex/device");
      expect(data.flowId).toBeTruthy();
      // The verification page belongs on the user's other device, not on the host.
      expect(openSpy).not.toHaveBeenCalled();
      expect(startSpy.mock.calls[0]?.[1]).toMatchObject({ flow: "device" });
    } finally {
      startSpy.mockRestore();
      openSpy.mockRestore();
    }
  });

  test("the device poll budget covers the 15-minute grant", async () => {
    // The budget is a loop bound with no observable output, so a regression to
    // the 5-minute browser budget would pass every behavioral test above.
    const source = await Bun.file(new URL("../../src/codex/auth-api/login-flow.ts", import.meta.url)).text();
    const budget = /const pollAttempts = useDeviceFlow \? (\d+) : (\d+);/.exec(source);
    expect(budget).toBeTruthy();
    // 900s is the grant; the extra margin covers post-grant settlement, so an
    // exactly-900s budget (450 attempts) must fail this.
    expect(Number(budget?.[1]) * 2).toBeGreaterThanOrEqual(960);
    expect(budget?.[2]).toBe("150");
  });

  test("Codex OAuth login responses project raw provider errors", async () => {
    const oauth = await import("../../src/oauth");
    const startSpy = spyOn(oauth, "startLoginFlow").mockImplementation(async () => {
      throw new Error("already in progress at C:\\Users\\Alice\\.easyproxy\\auth.json.epx-tmp sk-secret-provider-key");
    });
    try {
      const req = new Request("http://localhost/api/codex-auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      const resp = await handleCodexAuthAPI(req, new URL(req.url), makeConfig());
      const data = await resp!.json() as { error?: string };

      expect(resp!.status).toBe(500);
      expect(data.error).toBe("OAuth authentication failed. Check the EasyProxy account status and retry.");
      expect(JSON.stringify(data)).not.toContain("Alice");
      expect(JSON.stringify(data)).not.toContain("sk-secret-provider-key");
    } finally {
      startSpy.mockRestore();
    }
  });

  test("Codex OAuth login responses preserve actionable OAuth errors", async () => {
    const oauth = await import("../../src/oauth");
    const { OAuthMutationBusyError } = await import("../../src/oauth/store");
    const startSpy = spyOn(oauth, "startLoginFlow");
    const cases: Array<{ error: Error; expected: string }> = [
      {
        error: new oauth.OAuthLoginRequiredError("chatgpt"),
        expected: "Not logged in to chatgpt. Run: epx login chatgpt",
      },
      {
        error: new oauth.OAuthTokenRefreshBusyError(),
        expected: "OAuth token refresh capacity reached",
      },
      {
        error: new oauth.OAuthTokenRefreshStaleError(),
        expected: "OAuth token refresh owner became stale",
      },
      {
        error: new OAuthMutationBusyError(),
        expected: "OAuth mutation queue is busy",
      },
    ];
    try {
      for (const { error, expected } of cases) {
        startSpy.mockRejectedValueOnce(error);
        const req = new Request("http://localhost/api/codex-auth/login", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        });
        const response = await handleCodexAuthAPI(req, new URL(req.url), makeConfig());
        const body = await response!.json() as { error?: string };

        expect(response!.status).toBe(500);
        expect(body.error).toBe(expected);
      }
    } finally {
      startSpy.mockRestore();
    }
  });

  test("Codex OAuth login status projects late provider errors", async () => {
    const oauth = await import("../../src/oauth");
    const openUrlMod = await import("../../src/lib/open-url");
    const originalLogin = oauth.OAUTH_PROVIDERS.chatgpt.login;
    oauth.OAUTH_PROVIDERS.chatgpt.login = async (controller) => {
      controller.onAuth({ url: "https://example.test/oauth" });
      throw new Error("late failure at /home/alice/.easyproxy/auth.json.epx-tmp sk-secret-provider-key");
    };
    const openSpy = spyOn(openUrlMod, "openUrl").mockImplementation(async () => ({ status: "started" as const }));
    const timeoutSpy = spyOn(globalThis, "setTimeout").mockImplementation(((
      callback: (...args: unknown[]) => void,
      delay?: number,
      ...args: unknown[]
    ) => {
      if (delay === 2_000) queueMicrotask(() => callback(...args));
      return 0 as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout);
    try {
      const req = new Request("http://localhost/api/codex-auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      const startResponse = await handleCodexAuthAPI(req, new URL(req.url), makeConfig());
      const started = await startResponse!.json() as { flowId: string };
      expect(startResponse!.status).toBe(200);

      let state: { status?: string; error?: string } = {};
      for (let attempt = 0; attempt < 50 && state.status !== "error"; attempt += 1) {
        const statusReq = new Request(
          `http://localhost/api/codex-auth/login-status?flowId=${encodeURIComponent(started.flowId)}`,
        );
        const statusResponse = await handleCodexAuthAPI(statusReq, new URL(statusReq.url), makeConfig());
        state = await statusResponse!.json() as typeof state;
        if (state.status !== "error") await new Promise<void>(resolve => setImmediate(resolve));
      }

      expect(state).toMatchObject({
        status: "error",
        error: "OAuth authentication failed. Check the EasyProxy account status and retry.",
      });
      expect(JSON.stringify(state)).not.toContain("/home/alice");
      expect(JSON.stringify(state)).not.toContain("sk-secret-provider-key");
    } finally {
      timeoutSpy.mockRestore();
      openSpy.mockRestore();
      oauth.OAUTH_PROVIDERS.chatgpt.login = originalLogin;
      oauth.clearLoginState("chatgpt");
    }
  });

  test("Codex OAuth login status preserves actionable late OAuth errors", async () => {
    const oauth = await import("../../src/oauth");
    const { OAuthMutationBusyError } = await import("../../src/oauth/store");
    const openUrlMod = await import("../../src/lib/open-url");
    const originalLogin = oauth.OAUTH_PROVIDERS.chatgpt.login;
    const openSpy = spyOn(openUrlMod, "openUrl").mockImplementation(async () => ({ status: "started" as const }));
    const timeoutSpy = spyOn(globalThis, "setTimeout").mockImplementation(((
      callback: (...args: unknown[]) => void,
      delay?: number,
      ...args: unknown[]
    ) => {
      if (delay === 2_000) queueMicrotask(() => callback(...args));
      return 0 as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout);
    const cases: Array<{ error: Error; expected: string }> = [
      {
        error: new oauth.OAuthLoginRequiredError("chatgpt"),
        expected: "Not logged in to chatgpt. Run: epx login chatgpt",
      },
      {
        error: new oauth.OAuthTokenRefreshBusyError(),
        expected: "OAuth token refresh capacity reached",
      },
      {
        error: new oauth.OAuthTokenRefreshStaleError(),
        expected: "OAuth token refresh owner became stale",
      },
      {
        error: new OAuthMutationBusyError(),
        expected: "OAuth mutation queue is busy",
      },
    ];
    try {
      for (const { error, expected } of cases) {
        oauth.OAUTH_PROVIDERS.chatgpt.login = async (controller) => {
          controller.onAuth({ url: "https://example.test/oauth" });
          throw error;
        };
        const req = new Request("http://localhost/api/codex-auth/login", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        });
        const startResponse = await handleCodexAuthAPI(req, new URL(req.url), makeConfig());
        const started = await startResponse!.json() as { flowId: string };
        expect(startResponse!.status).toBe(200);

        let state: { status?: string; error?: string } = {};
        for (let attempt = 0; attempt < 50 && state.status !== "error"; attempt += 1) {
          const statusReq = new Request(
            `http://localhost/api/codex-auth/login-status?flowId=${encodeURIComponent(started.flowId)}`,
          );
          const statusResponse = await handleCodexAuthAPI(statusReq, new URL(statusReq.url), makeConfig());
          state = await statusResponse!.json() as typeof state;
          if (state.status !== "error") await new Promise<void>(resolve => setImmediate(resolve));
        }

        expect(state).toMatchObject({ status: "error", error: expected });
        oauth.clearLoginState("chatgpt");
      }
    } finally {
      timeoutSpy.mockRestore();
      openSpy.mockRestore();
      oauth.OAUTH_PROVIDERS.chatgpt.login = originalLogin;
      oauth.clearLoginState("chatgpt");
    }
  });

  describe("POST /api/codex-auth/login/code", () => {
    async function startPendingFlow() {
      const oauth = await import("../../src/oauth");
      const openUrlMod = await import("../../src/lib/open-url");
      const startSpy = spyOn(oauth, "startLoginFlow").mockResolvedValue({ url: "https://example.test/oauth" });
      const statusSpy = spyOn(oauth, "getLoginStatus").mockReturnValue({
        done: false,
        loggedIn: false,
      } as ReturnType<typeof oauth.getLoginStatus>);
      const openSpy = spyOn(openUrlMod, "openUrl").mockImplementation(async () => ({ status: "started" as const }));
      const req = new Request("http://localhost/api/codex-auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      const resp = await handleCodexAuthAPI(req, new URL(req.url), makeConfig());
      const data = await resp!.json() as { flowId: string };
      expect(startSpy).toHaveBeenCalledWith("chatgpt", expect.any(Object), expect.objectContaining({ flowId: data.flowId }));
      return {
        flowId: data.flowId,
        oauth,
        async cleanup() {
          const { codexAuthLoginState } = await import("../../src/codex/auth-api/login-state");
          codexAuthLoginState.delete(data.flowId);
          startSpy.mockRestore();
          statusSpy.mockRestore();
          openSpy.mockRestore();
        },
      };
    }

    function codeRequest(body: Record<string, unknown>): Request {
      return new Request("http://localhost/api/codex-auth/login/code", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    }

    test("accepts a manual code only for the pending flow without reflecting it", async () => {
      const flow = await startPendingFlow();
      const pasted = "http://localhost:1455/auth/callback?code=secret-code&state=expected";
      const submitSpy = spyOn(flow.oauth, "submitManualLoginCode").mockReturnValue({ ok: true });
      try {
        const req = codeRequest({ flowId: flow.flowId, input: pasted });
        const resp = await handleCodexAuthAPI(req, new URL(req.url), makeConfig());
        expect(resp!.status).toBe(202);
        const responseText = await resp!.text();
        expect(JSON.parse(responseText)).toEqual({ ok: true });
        expect(submitSpy).toHaveBeenCalledTimes(1);
        expect(submitSpy).toHaveBeenCalledWith("chatgpt", pasted);
        expect(responseText).not.toContain(pasted);
      } finally {
        submitSpy.mockRestore();
        await flow.cleanup();
      }
    });

    test("rejects missing and unknown flow ids before submitting", async () => {
      const oauth = await import("../../src/oauth");
      const submitSpy = spyOn(oauth, "submitManualLoginCode");
      try {
        for (const body of [{ input: "code" }, { flowId: "", input: "code" }, { flowId: "unknown", input: "code" }]) {
          const req = codeRequest(body);
          const resp = await handleCodexAuthAPI(req, new URL(req.url), makeConfig());
          expect(resp!.status).toBe(400);
        }
        expect(submitSpy).not.toHaveBeenCalled();
      } finally {
        submitSpy.mockRestore();
      }
    });

    test("rejects expired or mismatched non-pending flow ids", async () => {
      const flow = await startPendingFlow();
      const submitSpy = spyOn(flow.oauth, "submitManualLoginCode");
      await flow.cleanup();
      try {
        for (const flowId of [flow.flowId, `${flow.flowId}-mismatch`]) {
          const req = codeRequest({ flowId, input: "code" });
          const resp = await handleCodexAuthAPI(req, new URL(req.url), makeConfig());
          expect(resp!.status).toBe(400);
        }
        expect(submitSpy).not.toHaveBeenCalled();
      } finally {
        submitSpy.mockRestore();
      }
    });

    test("rejects empty input and no shared login in progress", async () => {
      const flow = await startPendingFlow();
      try {
        for (const input of ["", "   ", "raw-code"]) {
          const req = codeRequest({ flowId: flow.flowId, input });
          const resp = await handleCodexAuthAPI(req, new URL(req.url), makeConfig());
          expect(resp!.status).toBe(400);
        }
      } finally {
        await flow.cleanup();
      }
    });

    test("rejects input over 4096 characters and allows the 4096 boundary to reach shared validation", async () => {
      const flow = await startPendingFlow();
      const submitSpy = spyOn(flow.oauth, "submitManualLoginCode").mockReturnValue({ ok: true });
      try {
        const oversizedReq = codeRequest({ flowId: flow.flowId, input: "x".repeat(4097) });
        const oversizedResp = await handleCodexAuthAPI(oversizedReq, new URL(oversizedReq.url), makeConfig());
        expect(oversizedResp!.status).toBe(400);
        expect(submitSpy).not.toHaveBeenCalled();

        const boundaryReq = codeRequest({ flowId: flow.flowId, input: "x".repeat(4096) });
        const boundaryResp = await handleCodexAuthAPI(boundaryReq, new URL(boundaryReq.url), makeConfig());
        expect(boundaryResp!.status).toBe(202);
        expect(submitSpy).toHaveBeenCalledTimes(1);
      } finally {
        submitSpy.mockRestore();
        await flow.cleanup();
      }
    });
  });

  test("GET /api/codex-auth/login-status recovers done when a persisted account exists", async () => {
    saveCodexAccountCredential("pool-login-recovery", {
      accessToken: "tok",
      refreshToken: "ref",
      expiresAt: Date.now() + 5 * 60_000,
      chatgptAccountId: "acc-pool-login-recovery",
    });

    const req = new Request("http://localhost/api/codex-auth/login-status?flowId=missing&accountId=pool-login-recovery", { method: "GET" });
    const resp = await handleCodexAuthAPI(req, new URL(req.url), {} as any);
    const data = await resp!.json() as { status: string; accountId?: string };
    expect(data).toEqual({ status: "done", accountId: "pool-login-recovery" });
  });

  test("GET /api/codex-auth/login-status does not recover a partially published account as done", async () => {
    const accountId = "pool-login-partial";
    saveCodexAccountCredential(accountId, {
      accessToken: "tok",
      refreshToken: "ref",
      expiresAt: Date.now() + 5 * 60_000,
      chatgptAccountId: "acc-pool-login-partial",
    });
    markAccountNeedsReauth(accountId);

    const req = new Request(
      `http://localhost/api/codex-auth/login-status?flowId=missing&accountId=${accountId}`,
      { method: "GET" },
    );
    const resp = await handleCodexAuthAPI(req, new URL(req.url), {} as any);
    const data = await resp!.json() as { status: string; accountId?: string };
    expect(data).toEqual({ status: "expired" });
  });

  test("GET /api/codex-auth/login-status does not false-complete reauth from a stale credential", async () => {
    saveCodexAccountCredential("pool-reauth-stale", {
      accessToken: "tok",
      refreshToken: "ref",
      expiresAt: Date.now() + 5 * 60_000,
      chatgptAccountId: "acc-pool-reauth-stale",
    });

    const req = new Request(
      "http://localhost/api/codex-auth/login-status?flowId=missing&accountId=pool-reauth-stale&reauth=1",
      { method: "GET" },
    );
    const resp = await handleCodexAuthAPI(req, new URL(req.url), {} as any);
    const data = await resp!.json() as { status: string; accountId?: string };
    expect(data).toEqual({ status: "expired" });
  });

  test("POST /api/codex-auth/login rejects invalid account id before OAuth starts", async () => {
    const req = new Request("http://localhost/api/codex-auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: "bad id" }),
    });
    const resp = await handleCodexAuthAPI(req, new URL(req.url), {} as any);
    expect(resp!.status).toBe(400);
    const data = await resp!.json() as { error: string };
    expect(data.error).toContain("Invalid account id");
  });

  test.each([
    MAIN_CODEX_ACCOUNT_ID,
    "__proto__",
    "prototype",
    "constructor",
    "Constructor",
  ])("POST /api/codex-auth/login rejects reserved account id %s before OAuth starts", async (accountId) => {
    const req = new Request("http://localhost/api/codex-auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: accountId }),
    });
    const resp = await handleCodexAuthAPI(req, new URL(req.url), makeConfig());
    expect(resp!.status).toBe(400);
    expect(await resp!.json()).toMatchObject({ error: "Invalid account id format" });
  });

  test("POST /api/codex-auth/login rejects duplicate account id before OAuth starts", async () => {
    saveCodexAccountCredential("existing", {
      accessToken: "tok",
      refreshToken: "ref",
      expiresAt: Date.now() + 5 * 60_000,
      chatgptAccountId: "acc-existing",
    });

    const req = new Request("http://localhost/api/codex-auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: "existing" }),
    });
    const resp = await handleCodexAuthAPI(req, new URL(req.url), {} as any);
    expect(resp!.status).toBe(400);
    const data = await resp!.json() as { error: string };
    expect(data.error).toContain("Account id already exists");
  });

  test("POST /api/codex-auth/login checks duplicate account ids against live runtime config", async () => {
    const config = makeConfig({
      codexAccounts: [{ id: "live-existing", email: "live-existing@example.test", isMain: false }],
    });
    const req = new Request("http://localhost/api/codex-auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: "live-existing" }),
    });
    const resp = await handleCodexAuthAPI(req, new URL(req.url), config);
    expect(resp!.status).toBe(400);
    const data = await resp!.json() as { error: string };
    expect(data.error).toContain("Account id already exists");
  });

  test("POST /api/codex-auth/login rejects an id owned by a namespace before OAuth starts", async () => {
    const oauth = await import("../../src/oauth");
    const startSpy = spyOn(oauth, "startLoginFlow");
    try {
      const config = makeConfig({ codexAccountNamespaces: { work: "pool-a" } });
      const req = new Request("http://localhost/api/codex-auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: "work" }),
      });

      const resp = await handleCodexAuthAPI(req, new URL(req.url), config);

      expect(resp!.status).toBe(400);
      expect(await resp!.json()).toMatchObject({
        error: "account id must not collide with a configured Codex account namespace",
      });
      expect(startSpy).not.toHaveBeenCalled();
      expect(getCodexAccountCredential("work")).toBeNull();
    } finally {
      startSpy.mockRestore();
    }
  });

  test("POST /api/codex-auth/login without reauth still rejects existing account id", async () => {
    const config = makeConfig({
      codexAccounts: [{ id: "pool-no-reauth", email: "pool-no-reauth@example.test", isMain: false }],
    });
    saveCodexAccountCredential("pool-no-reauth", {
      accessToken: "tok",
      refreshToken: "ref",
      expiresAt: Date.now() + 5 * 60_000,
      chatgptAccountId: "acc-pool-no-reauth",
    });

    const req = new Request("http://localhost/api/codex-auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: "pool-no-reauth" }),
    });
    const resp = await handleCodexAuthAPI(req, new URL(req.url), config);
    expect(resp!.status).toBe(400);
    const data = await resp!.json() as { error: string };
    expect(data.error).toContain("Account id already exists");
  });

  test("POST /api/codex-auth/login with reauth requires id", async () => {
    const req = new Request("http://localhost/api/codex-auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reauth: true }),
    });
    const resp = await handleCodexAuthAPI(req, new URL(req.url), makeConfig());
    expect(resp!.status).toBe(400);
    const data = await resp!.json() as { error: string };
    expect(data.error).toBe("id required for reauth");
  });

  test("POST /api/codex-auth/login with reauth rejects unknown pool account", async () => {
    saveCodexAccountCredential("cred-only", {
      accessToken: "tok",
      refreshToken: "ref",
      expiresAt: Date.now() + 5 * 60_000,
      chatgptAccountId: "acc-cred-only",
    });

    const req = new Request("http://localhost/api/codex-auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: "cred-only", reauth: true }),
    });
    const resp = await handleCodexAuthAPI(req, new URL(req.url), makeConfig());
    expect(resp!.status).toBe(404);
    const data = await resp!.json() as { error: string };
    expect(data.error).toBe("Unknown pool account for reauth");
    expect(data.error).not.toContain("already exists");
  });

  test("POST /api/codex-auth/login with reauth does not reject existing pool account id", async () => {
    const config = makeConfig({
      codexAccountNamespaces: { "pool-reauth": "other-account" },
      codexAccounts: [{ id: "pool-reauth", email: "pool-reauth@example.test", isMain: false }],
    });
    saveCodexAccountCredential("pool-reauth", {
      accessToken: "tok",
      refreshToken: "ref",
      expiresAt: Date.now() + 5 * 60_000,
      chatgptAccountId: "acc-pool-reauth",
    });

    const oauth = await import("../../src/oauth");
    const openUrlMod = await import("../../src/lib/open-url");
    const startSpy = spyOn(oauth, "startLoginFlow").mockResolvedValue({ url: "https://example.test/oauth" });
    const statusSpy = spyOn(oauth, "getLoginStatus").mockReturnValue({
      done: true,
      loggedIn: false,
      error: "test-stop",
    } as ReturnType<typeof oauth.getLoginStatus>);
    const openSpy = spyOn(openUrlMod, "openUrl").mockImplementation(async () => ({ status: "started" as const }));

    try {
      const req = new Request("http://localhost/api/codex-auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: "pool-reauth", reauth: true }),
      });
      const resp = await handleCodexAuthAPI(req, new URL(req.url), config);
      expect(resp!.status).not.toBe(400);
      const data = await resp!.json() as { ok?: boolean; flowId?: string; error?: string };
      expect(data.error ?? "").not.toContain("already exists");
      expect(data.error ?? "").not.toContain("namespace");
      expect(data.ok).toBe(true);
      expect(data.flowId).toBeTruthy();
      expect(startSpy).toHaveBeenCalled();
    } finally {
      startSpy.mockRestore();
      statusSpy.mockRestore();
      openSpy.mockRestore();
    }
  });

  test.each([
    { plan: "pro", primary: 0, secondary: 100 },
    { plan: "pro", primary: 100, secondary: 0 },
    { plan: "free", primary: 100, secondary: undefined },
  ])("OAuth stores an exhausted account without inference: %j", async ({ plan, primary, secondary }) => {
    const accountId = "quota-pending";
    const config = makeConfig();
    setLiveStateStoreConfig(config);
    let warmups = 0;
    const added = await completeMockCodexOAuth({
      config, requestBody: { id: accountId }, oauthAccountId: "acct-quota-pending", email: "quota@example.test",
      onWarmup: () => { warmups++; },
      warmupResponse: () => new Response("quota limited", { status: 429 }),
      usageResponse: () => Response.json({ plan_type: plan, rate_limit: {
        primary_window: { used_percent: primary, limit_window_seconds: plan === "free" ? 2592000 : 18000 },
        ...(secondary !== undefined ? { secondary_window: { used_percent: secondary, limit_window_seconds: 604800 } } : {}),
      } }),
    });
    expect(added.state.status).toBe("done");
    expect(warmups).toBe(0);
    expect(config.codexAccounts?.map(account => account.id)).toContain(accountId);
    expect(readCodexAccountRecord(accountId)?.codexValidationPending).toBe(true);
    expect(added.state.validationPending).toBe(true);
    const recoveredStatus = new Request(`http://localhost/api/codex-auth/login-status?flowId=forgotten&accountId=${accountId}`);
    expect(await (await handleCodexAuthAPI(recoveredStatus, new URL(recoveredStatus.url), config))?.json()).toMatchObject({
      status: "done", validationPending: true,
    });
    expect(readCodexAccountRecord(accountId)?.lastCodexValidatedAt).toBeUndefined();
    expect(isAccountNeedsReauth(accountId)).toBe(false);
    expect(isCodexAccountUsable(config, accountId)).toBe(false);
    // Neither a restart's lost runtime state nor an expired quota cache is evidence of recovery.
    clearAccountQuota();
    clearCodexUpstreamHealth();
    expect(isCodexAccountUsable(loadConfig(), accountId)).toBe(false);
    globalThis.fetch = (async () => new Response("unavailable", { status: 503 })) as typeof fetch;
    const listed = await listCodexAuthAccounts(config, true);
    expect(listed.find(account => account.id === accountId)).toMatchObject({
      needsReauth: false, health: { status: "warning", reason: "validation_pending" },
    });
    expect(isCodexAccountUsable(config, accountId)).toBe(false);
  });

  test("quota-pending registration validates only after a fresh recovered snapshot and completed inference", async () => {
    const accountId = "quota-recovery";
    const config = makeConfig({ codexAccounts: [{ id: accountId, email: "quota@example.test", plan: "pro", isMain: false }] });
    saveConfig(config);
    setLiveStateStoreConfig(config);
    saveCodexAccountCredential(accountId, {
      accessToken: "quota-access", refreshToken: "quota-refresh", expiresAt: Date.now() + 3600_000, chatgptAccountId: "acct-quota",
    }, { validationPending: true });
    let used: number | undefined = 100;
    let terminal = "response.incomplete";
    let warmups = 0;
    let replaceDuringWarmup = false;
    const refreshAccounts = async () => {
      const req = new Request("http://localhost/api/codex-auth/accounts/refresh", { method: "POST" });
      const response = await handleCodexAuthAPI(req, new URL(req.url), config, undefined, "gui-session");
      expect(response?.status).toBe(200);
    };
    const selectAccount = () => {
      const req = new Request("http://localhost/api/codex-auth/active", {
        method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ accountId }),
      });
      return handleCodexAuthAPI(req, new URL(req.url), config);
    };
    const pendingSelection = await selectAccount();
    expect(pendingSelection?.status).toBe(409);
    expect(loadConfig().activeCodexAccountId).toBeUndefined();
    expect(loadConfig().activeCodexAccountPinned).toBeUndefined();
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/wham/usage")) return Response.json({ plan_type: "pro", rate_limit: {
        ...(used !== undefined ? { secondary_window: { used_percent: used, limit_window_seconds: 604800 } } : {}),
      } });
      if (String(input).endsWith("/codex/responses")) {
        warmups++;
        if (replaceDuringWarmup) {
          replaceDuringWarmup = false;
          saveCodexAccountCredential(accountId, {
            ...getCodexAccountCredential(accountId)!, accessToken: "replacement-access",
          }, { validationPending: true });
        }
        return new Response(`data: ${JSON.stringify({ type: terminal })}\n\n`);
      }
      throw new Error("unexpected request");
    }) as typeof fetch;
    await refreshAccounts();
    expect(warmups).toBe(0);
    used = undefined;
    await refreshAccounts();
    expect(warmups).toBe(0);
    used = 0;
    // A malformed 200 is paced; a replacement credential gets its own query key.
    saveCodexAccountCredential(accountId, {
      ...getCodexAccountCredential(accountId)!, accessToken: "quota-access-recovered",
    }, { validationPending: true });
    clearAccountQuota();
    await listCodexAuthAccounts(config, false);
    expect(warmups).toBe(0); // Passive reads never spend inference.
    await listCodexAuthAccounts(config, true);
    expect(warmups).toBe(0); // Forced background reads are not manual validation.
    const readReq = new Request("http://localhost/api/codex-auth/accounts?refresh=1");
    expect((await handleCodexAuthAPI(readReq, new URL(readReq.url), config))?.status).toBe(200);
    expect(warmups).toBe(0); // A read-only management capability cannot validate either.
    expect(isCodexAccountUsable(config, accountId)).toBe(false);
    await refreshAccounts();
    expect(warmups).toBe(1);
    expect(isCodexAccountUsable(config, accountId)).toBe(false);
    terminal = "response.completed";
    replaceDuringWarmup = true;
    await refreshAccounts();
    expect(warmups).toBe(2);
    expect(isCodexAccountUsable(config, accountId)).toBe(false);
    await refreshAccounts();
    expect(warmups).toBe(3);
    expect(isCodexAccountUsable(config, accountId)).toBe(true);
    expect(readCodexAccountRecord(accountId)?.lastCodexValidationStatus).toBe("ok");
    expect((await selectAccount())?.status).toBe(200);
    expect(loadConfig().activeCodexAccountId).toBe(accountId);
    await refreshAccounts();
    expect(warmups).toBe(3);
  });

  test.each([
    { status: 401, replace: false }, { status: 403, replace: false },
    { status: 429, replace: false }, { status: 500, replace: false },
    { status: 401, replace: true }, { status: 403, replace: true },
  ].flatMap(scenario => [false, true].map(restart => ({ ...scenario, restart }))))("deferred validation reports generation-current authentication failures: %j", async ({ status, replace, restart }) => {
    const accountId = "validation-auth-error";
    const config = makeConfig({ codexAccounts: [{ id: accountId, plan: "pro", isMain: false }] });
    saveConfig(config);
    setLiveStateStoreConfig(config);
    const credential = { accessToken: "auth-error-access", refreshToken: "auth-error-refresh",
      expiresAt: Date.now() + 3600_000, chatgptAccountId: "auth-error-account" };
    saveCodexAccountCredential(accountId, credential, { validationPending: true });
    let fail = true;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/wham/usage")) return Response.json({ plan_type: "pro",
        rate_limit: { secondary_window: { used_percent: 0, limit_window_seconds: 604800 } } });
      if (String(input).endsWith("/codex/responses")) {
        if (fail && replace) saveCodexAccountCredential(accountId, { ...credential, accessToken: "replacement" }, { validationPending: true });
        return fail ? new Response("private-validation-body", { status })
          : new Response('data: {"type":"response.completed"}\n\n');
      }
      throw new Error("unexpected request");
    }) as typeof fetch;
    const refresh = async () => {
      const req = new Request("http://localhost/api/codex-auth/accounts/refresh", { method: "POST" });
      const response = await handleCodexAuthAPI(req, new URL(req.url), config, undefined, "gui-session");
      expect(response?.status).toBe(200);
      return await response!.json();
    };
    const response = await refresh();
    expect(JSON.stringify(response)).not.toContain("private-validation-body");
    expect(readCodexAccountRecord(accountId)?.codexValidationPending).toBe(true);
    expect(isCodexAccountUsable(config, accountId)).toBe(false);
    // Exercise both in-process recovery and lost volatile state after restart.
    // Durable failure guidance must survive; replacement credentials must not inherit it.
    if (restart) clearAccountNeedsReauth(accountId);
    const rows = await listCodexAuthAccounts(config, false);
    const authFailed = !replace && (status === 401 || status === 403);
    // The stored verdict's own http status names the cause whether or not the in-memory
    // mark still exists; a bare mark no longer flattens the projection to refresh_failed.
    const expectedReason = status === 403 ? "forbidden" : "unauthorized";
    const row = rows.find(entry => entry.id === accountId);
    expect(row).toMatchObject({
      needsReauth: authFailed,
      health: { status: authFailed ? "reauth_required" : "warning", reason: authFailed ? expectedReason : "validation_pending" },
    });
    // The reason travels with the state, so an operator reading the account surface can tell a
    // failed refresh from a pending validation without inferring it from `health` (#4212).
    if (authFailed) expect(row).toMatchObject({ reauthReason: expectedReason });
    else expect(row).not.toHaveProperty("reauthReason");
    fail = false;
    await refresh();
    expect(readCodexAccountRecord(accountId)?.codexValidationPending).toBeUndefined();
    expect(isAccountNeedsReauth(accountId)).toBe(false);
    expect(isCodexAccountUsable(config, accountId)).toBe(true);
  });

  test.each([undefined, "admin-token", "local-read-capability"] as const)("non-browser refresh stays observational for principal %s", async principal => {
    const accountId = "validation-consent";
    const config = makeConfig({ codexAccounts: [{ id: accountId, plan: "pro", isMain: false }] });
    saveConfig(config);
    setLiveStateStoreConfig(config);
    saveCodexAccountCredential(accountId, { accessToken: "consent-access", refreshToken: "consent-refresh",
      expiresAt: Date.now() + 3600_000, chatgptAccountId: "consent-account" }, { validationPending: true });
    let warmups = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/wham/usage")) return Response.json({ plan_type: "pro",
        rate_limit: { secondary_window: { used_percent: 12, limit_window_seconds: 604800 } } });
      warmups++;
      return new Response('data: {"type":"response.completed"}\n\n');
    }) as typeof fetch;
    const req = new Request("http://localhost/api/codex-auth/accounts/refresh", { method: "POST",
      headers: { "x-easyproxy-gui-origin": "http://localhost", "x-easyproxy-csrf-token": "forged" } });
    const response = await handleCodexAuthAPI(req, new URL(req.url), config, undefined, principal);
    expect(response?.status).toBe(200);
    expect((await response!.json()).accounts.find((row: { id: string }) => row.id === accountId).quota.weeklyPercent).toBe(12);
    expect(warmups).toBe(0);
    expect(readCodexAccountRecord(accountId)?.codexValidationPending).toBe(true);
    expect(isCodexAccountUsable(config, accountId)).toBe(false);
  });

  test("explicit validation preserves an account's pause and selection state", async () => {
    const accountId = "paused-validation";
    const config = makeConfig({ codexAccounts: [{ id: accountId, plan: "pro", isMain: false }], pausedCodexAccountIds: [accountId] });
    saveConfig(config);
    setLiveStateStoreConfig(config);
    saveCodexAccountCredential(accountId, { accessToken: "paused-access", refreshToken: "paused-refresh",
      expiresAt: Date.now() + 3600_000, chatgptAccountId: "paused-account" }, { validationPending: true });
    let warmups = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/wham/usage")) return Response.json({ plan_type: "pro",
        rate_limit: { secondary_window: { used_percent: 0, limit_window_seconds: 604800 } } });
      if (String(input).endsWith("/codex/responses")) {
        warmups++;
        return new Response('data: {"type":"response.completed"}\n\n');
      }
      throw new Error("unexpected request");
    }) as typeof fetch;
    const req = new Request("http://localhost/api/codex-auth/accounts/refresh", { method: "POST" });
    expect((await handleCodexAuthAPI(req, new URL(req.url), config, undefined, "gui-session"))?.status).toBe(200);
    expect(warmups).toBe(1);
    expect(readCodexAccountRecord(accountId)?.codexValidationPending).toBeUndefined();
    expect(loadConfig().pausedCodexAccountIds).toEqual([accountId]);
    expect(loadConfig().activeCodexAccountId).toBeUndefined();
  });

  test("explicit refresh joining a passive quota read retains deferred validation intent", async () => {
    const accountId = "quota-coalesced";
    const config = makeConfig({ codexAccounts: [{ id: accountId, email: "quota@example.test", plan: "pro", isMain: false }] });
    saveConfig(config);
    setLiveStateStoreConfig(config);
    saveCodexAccountCredential(accountId, {
      accessToken: "quota-access", refreshToken: "quota-refresh", expiresAt: Date.now() + 3600_000, chatgptAccountId: "acct-quota",
    }, { validationPending: true });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let usageCalls = 0;
    let warmups = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/wham/usage")) {
        usageCalls++;
        await gate;
        return Response.json({ plan_type: "pro", rate_limit: { secondary_window: { used_percent: 0, limit_window_seconds: 604800 } } });
      }
      if (String(input).endsWith("/codex/responses")) {
        warmups++;
        return new Response('data: {"type":"response.completed"}\n\n');
      }
      throw new Error("unexpected request");
    }) as typeof fetch;
    const passive = listCodexAuthAccounts(config, false);
    for (let i = 0; i < 100 && usageCalls === 0; i++) await new Promise<void>(resolve => setImmediate(resolve));
    expect(usageCalls).toBe(1);
    const explicit = listCodexAuthAccounts(config, true, { validatePending: true });
    // Let the second list pass its main-account read and join the held pool flight.
    for (let i = 0; i < 20; i++) await new Promise<void>(resolve => setImmediate(resolve));
    release();
    const [, listed] = await Promise.all([passive, explicit]);
    expect(usageCalls).toBe(1);
    expect(warmups).toBe(1);
    expect(listed.find(account => account.id === accountId)?.health.status).toBe("healthy");
    expect(isCodexAccountUsable(config, accountId)).toBe(true);
  });

  test.each([{ delay: 0, reads: 1 }, { delay: 3, reads: 1 }, { delay: 6, reads: 2 }])("validation joins before, during, and after quota settlement: %j", async ({ delay, reads }) => {
    const { fetchPoolAccountQuota } = await import("../../src/codex/auth-api");
    const accountId = "late-validation-join";
    const config = makeConfig({ codexAccounts: [{ id: accountId, plan: "pro", isMain: false }] });
    saveConfig(config);
    setLiveStateStoreConfig(config);
    saveCodexAccountCredential(accountId, { accessToken: "late-access", refreshToken: "late-refresh",
      expiresAt: Date.now() + 3600_000, chatgptAccountId: "late-account" }, { validationPending: true });
    let warmups = 0;
    let usageReads = 0;
    let scheduled = false;
    let joined: Promise<unknown> = Promise.resolve();
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/wham/usage")) {
        usageReads++;
        const response = Response.json({});
        response.json = async () => {
          if (!scheduled) {
            scheduled = true;
            // Deterministic microtask ordering from JSON completion: join before
            // the validation decision, after it but before flight cleanup, or
            // after settlement. No timers or real network scheduling are involved.
            let order = Promise.resolve();
            for (let i = 0; i < delay; i++) order = order.then(() => {});
            joined = order.then(() => Promise.all([
              fetchPoolAccountQuota(accountId, true, "pro", undefined, true),
              fetchPoolAccountQuota(accountId, true, "pro", undefined, true),
            ]));
          }
          return { plan_type: "pro", rate_limit: { secondary_window: { used_percent: 12, limit_window_seconds: 604800 } } };
        };
        return response;
      }
      if (String(input).endsWith("/codex/responses")) {
        warmups++;
        return new Response('data: {"type":"response.completed"}\n\n');
      }
      throw new Error("unexpected request");
    }) as typeof fetch;
    await fetchPoolAccountQuota(accountId, true, "pro");
    await joined;
    expect(usageReads).toBe(reads);
    expect(warmups).toBe(1);
    expect(readCodexAccountRecord(accountId)?.codexValidationPending).toBeUndefined();
  });

  test("quota-pending reauth replaces only the same identity and clears stale validation", async () => {
    const accountId = "quota-reauth";
    const config = makeConfig({ codexAccounts: [{ id: accountId, email: "quota@example.test", plan: "pro", isMain: false }] });
    saveConfig(config);
    setLiveStateStoreConfig(config);
    saveCodexAccountCredential(accountId, {
      accessToken: "old-access", refreshToken: "old-refresh", expiresAt: Date.now() + 3600_000, chatgptAccountId: "acct-quota",
    });
    accountStoreModule.markCodexAccountValidated(accountId);
    const options = {
      config, requestBody: { id: accountId, reauth: true }, oauthAccountId: "other-account", email: "quota@example.test",
      onWarmup: () => { throw new Error("exhausted accounts must not warm up"); },
      usageResponse: () => Response.json({ plan_type: "pro", rate_limit: { secondary_window: { used_percent: 100 } } }),
    };
    const rejected = await completeMockCodexOAuth(options);
    expect(rejected.state.status).toBe("error");
    expect(getCodexAccountCredential(accountId)?.accessToken).toBe("old-access");
    const added = await completeMockCodexOAuth({ ...options, oauthAccountId: "acct-quota" });
    expect(added.state.status).toBe("done");
    expect(readCodexAccountRecord(accountId)?.codexValidationPending).toBe(true);
    expect(readCodexAccountRecord(accountId)?.lastCodexValidatedAt).toBeUndefined();
    expect(getCodexAccountCredential(accountId)?.accessToken).not.toBe("old-access");
    expect(isCodexAccountUsable(config, accountId)).toBe(false);
  });

  test.each([401, 403, 429, 503])("unknown quota retains the failed warmup gate (HTTP %s)", async status => {
    const config = makeConfig();
    const result = await completeMockCodexOAuth({
      config, requestBody: { id: "quota-unknown" }, oauthAccountId: "acct-unknown", email: "unknown@example.test",
      onWarmup: () => {}, warmupResponse: () => new Response("private error", { status }),
      usageResponse: () => new Response("unknown", { status: 503 }),
    });
    expect(result.state.status).toBe("error");
    expect(result.state.error).not.toContain("private error");
    expect(getCodexAccountCredential("quota-unknown")).toBeNull();
  });

  registerMainCollisionCases(makeConfig, completeMockCodexOAuth);
  for (const register of [registerWarmupRateLimitCases, registerReloginPauseCases]) register(makeConfig, completeMockCodexOAuth);

  test("OAuth creation reports a durable add when catalog convergence is pending", async () => {
    const accountId = "oauth-picker-pending";
    const config = makeConfig({
      codexAccountNamespaces: { desktop: "@main" },
      codexAccountPickerEnabled: true,
    });
    setLiveStateStoreConfig(config);
    markAccountNeedsReauth(accountId);
    let convergenceCalls = 0;
    const result = await completeMockCodexOAuth({
      config,
      requestBody: { id: accountId },
      oauthAccountId: "oauth-picker-chatgpt-id",
      email: "oauth-picker@example.test",
      onWarmup: () => {},
      usageResponse: () => new Response(JSON.stringify({
        email: "oauth-picker@example.test",
        plan_type: "pro",
        rate_limit: { primary_window: { used_percent: 73, reset_at: 1782628379 } },
      }), { status: 200 }),
      convergeCodexCatalog: async () => {
        convergenceCalls += 1;
        expect(config.codexAccounts?.some(account => account.id === accountId)).toBe(true);
        expect(getCodexAccountCredential(accountId)).not.toBeNull();
        expect(readCodexAccountRecord(accountId)?.lastCodexValidationStatus).toBe("ok");
        expect(isAccountNeedsReauth(accountId)).toBe(false);
        expect(getAccountQuota(accountId)?.weeklyPercent).toBe(73);
        throw new Error("private oauth refresh details Bearer private-token /private/path");
      },
    });

    expect(result.startStatus).toBe(200);
    expect(result.state).toMatchObject({ status: "done", catalogRefreshPending: true });
    expect(JSON.stringify(result.state)).not.toContain("private oauth refresh details");
    expect(config.codexAccounts?.some(account => account.id === accountId)).toBe(true);
    expect(Object.values(config.codexAccountNamespaces ?? {})).toContain(accountId);
    expect(getCodexAccountCredential(accountId)).not.toBeNull();
    expect(readCodexAccountRecord(accountId)?.lastCodexValidationStatus).toBe("ok");
    expect(isAccountNeedsReauth(accountId)).toBe(false);
    expect(getAccountQuota(accountId)?.weeklyPercent).toBe(73);
    expect(convergenceCalls).toBe(1);
  });

  test("OAuth creation exposes its durable account for recovery when credential publication fails", async () => {
    const accountId = "oauth-picker-credential-fail";
    const config = makeConfig({
      codexAccountNamespaces: { desktop: "@main" },
      codexAccountPickerEnabled: true,
    });
    setLiveStateStoreConfig(config);
    let convergenceCalls = 0;
    const credentialSpy = spyOn(accountStoreModule, "saveCodexAccountCredential")
      .mockImplementation(() => {
        throw new Error("private OAuth detail Bearer private-token /private/codex-accounts.json");
      });

    try {
      const result = await completeMockCodexOAuth({
        config,
        requestBody: { id: accountId },
        oauthAccountId: "oauth-picker-credential-fail-chatgpt-id",
        email: "oauth-picker-credential-fail@example.test",
        onWarmup: () => {},
        usageResponse: () => new Response(JSON.stringify({
          email: "oauth-picker-credential-fail@example.test",
          plan_type: "pro",
          rate_limit: { primary_window: { used_percent: 73, reset_at: 1782628379 } },
        }), { status: 200 }),
        convergeCodexCatalog: async () => {
          convergenceCalls += 1;
          expect(config.codexAccounts?.map(account => account.id)).toEqual([accountId]);
          expect(getCodexAccountCredential(accountId)).toBeNull();
          expect(getAccountQuota(accountId)).toBeNull();
          return { status: "skipped", reason: "busy", retryable: true };
        },
      });

      expect(result.startStatus).toBe(200);
      expect(result.state).toMatchObject({
        status: "error",
        error: "Account was saved, but credential setup did not complete. Reauthenticate or remove the account.",
        code: "codex_credential_persistence_failed",
        accountId,
        needsReauth: true,
        catalogRefreshPending: true,
      });
      expect(JSON.stringify(result.state)).not.toContain("private-token");
      expect(JSON.stringify(result.state)).not.toContain("codex-accounts.json");
      expect(config.codexAccounts?.map(account => account.id)).toEqual([accountId]);
      expect(Object.values(config.codexAccountNamespaces ?? {})).toContain(accountId);
      expect(loadConfig().codexAccounts?.map(account => account.id)).toEqual([accountId]);
      expect(getCodexAccountCredential(accountId)).toBeNull();
      expect(getAccountQuota(accountId)).toBeNull();
      expect(isAccountNeedsReauth(accountId)).toBe(true);
      expect((await listCodexAuthAccounts(config)).find(account => account.id === accountId))
        .toMatchObject({ needsReauth: true });
      expect(convergenceCalls).toBe(1);
    } finally {
      credentialSpy.mockRestore();
    }
  });

  test("OAuth creation marks a published credential for reauthentication when validation fails", async () => {
    const accountId = "oauth-picker-validation-fail";
    const config = makeConfig({
      codexAccountNamespaces: { desktop: "@main" },
      codexAccountPickerEnabled: true,
    });
    setLiveStateStoreConfig(config);
    let convergenceCalls = 0;
    const validationSpy = spyOn(accountStoreModule, "markCodexAccountValidated")
      .mockImplementation(() => {
        throw new Error("private validation detail /private/codex-accounts.json");
      });

    try {
      const result = await completeMockCodexOAuth({
        config,
        requestBody: { id: accountId },
        oauthAccountId: "oauth-picker-validation-chatgpt-id",
        email: "oauth-picker-validation@example.test",
        onWarmup: () => {},
        convergeCodexCatalog: async () => {
          convergenceCalls += 1;
          return { status: "committed", changed: true, degraded: false, notices: [] };
        },
      });

      expect(result.startStatus).toBe(200);
      expect(result.state).toMatchObject({
        status: "error",
        error: "Account was saved, but credential setup did not complete. Reauthenticate or remove the account.",
        code: "codex_credential_persistence_failed",
        accountId,
        needsReauth: true,
      });
      expect(JSON.stringify(result.state)).not.toContain("codex-accounts.json");
      expect(config.codexAccounts?.map(account => account.id)).toEqual([accountId]);
      expect(getCodexAccountCredential(accountId)).not.toBeNull();
      expect(readCodexAccountRecord(accountId)?.lastCodexValidationStatus).toBeUndefined();
      expect(isAccountNeedsReauth(accountId)).toBe(true);
      expect(convergenceCalls).toBe(1);
    } finally {
      validationSpy.mockRestore();
    }
  });

  test.each([
    ["legacy manual map", undefined, false],
    ["dashboard-managed hidden picker", false, true],
  ] as const)("OAuth creation preserves namespace ownership for %s", async (_case, enabled, expectedBinding) => {
    const accountId = enabled === undefined ? "oauth-manual-map" : "oauth-hidden-picker";
    const config = makeConfig({
      codexAccountNamespaces: { desktop: "@main" },
      ...(enabled === undefined ? {} : { codexAccountPickerEnabled: enabled }),
    });
    let convergenceCalls = 0;

    const result = await completeMockCodexOAuth({
      config,
      requestBody: { id: accountId },
      oauthAccountId: `acct-${accountId}`,
      email: `${accountId}@example.test`,
      onWarmup: () => {},
      convergeCodexCatalog: async () => {
        convergenceCalls += 1;
        return { status: "committed", changed: false, degraded: false, notices: [] };
      },
    });

    expect(result.state).toMatchObject({ status: "done" });
    expect(result.state.catalogRefreshPending).toBeUndefined();
    expect(Object.values(config.codexAccountNamespaces ?? {}).includes(accountId)).toBe(expectedBinding);
    expect(convergenceCalls).toBe(0);
  });

  test("OAuth add publishes neither account state nor a selector before config commit", async () => {
    const accountId = "oauth-picker-lock-busy";
    const config = makeConfig({
      codexAccountNamespaces: { desktop: "@main" },
      codexAccountPickerEnabled: true,
    });
    saveConfig(structuredClone(config));
    markAccountNeedsReauth(accountId);
    updateAccountQuota(accountId, 11);
    let convergenceCalls = 0;
    const saveSpy = spyOn(configModule, "saveConfigPreservingClaudeCode")
      .mockImplementation(candidate => {
        expect(candidate).toBe(config);
        expect(getCodexAccountCredential(accountId)).toBeNull();
        expect(readCodexAccountRecord(accountId)).toBeNull();
        expect(isAccountNeedsReauth(accountId)).toBe(true);
        expect(getAccountQuota(accountId)?.weeklyPercent).toBe(11);
        throw new ConfigMutationLockError("test config commit failed");
      });

    try {
      const result = await completeMockCodexOAuth({
        config,
        requestBody: { id: accountId },
        oauthAccountId: "oauth-picker-lock-chatgpt-id",
        email: "oauth-picker-lock@example.test",
        onWarmup: () => {},
        usageResponse: () => new Response(JSON.stringify({
          email: "oauth-picker-lock@example.test",
          plan_type: "pro",
          rate_limit: { primary_window: { used_percent: 73, reset_at: 1782628379 } },
        }), { status: 200 }),
        convergeCodexCatalog: async () => {
          convergenceCalls += 1;
          return { status: "committed", changed: false, degraded: false, notices: [] };
        },
      });

      expect(result.startStatus).toBe(200);
      expect(result.state).toMatchObject({
        status: "error",
        error: "Configuration is busy; retry login shortly.",
      });
      expect(config.codexAccounts).toEqual([]);
      expect(config.codexAccountNamespaces).toEqual({ desktop: "@main" });
      expect(Object.values(config.codexAccountNamespaces ?? {})).not.toContain(accountId);
      expect(loadConfig()).toMatchObject({
        codexAccounts: [],
        codexAccountNamespaces: { desktop: "@main" },
      });
      expect(getCodexAccountCredential(accountId)).toBeNull();
      expect(readCodexAccountRecord(accountId)).toBeNull();
      expect(isAccountNeedsReauth(accountId)).toBe(true);
      expect(getAccountQuota(accountId)?.weeklyPercent).toBe(11);
      expect(convergenceCalls).toBe(0);
    } finally {
      saveSpy.mockRestore();
    }
  });

  test("OAuth reauth cannot recreate an account deleted during warmup", async () => {
    const config = makeConfig({
      codexAccounts: [{ id: "reauth-race", email: "reauth-race@example.test", isMain: false }],
    });
    saveCodexAccountCredential("reauth-race", {
      accessToken: "old-reauth-access",
      refreshToken: "old-reauth-refresh",
      expiresAt: Date.now() + 5 * 60_000,
      chatgptAccountId: "acct-reauth-race",
    });
    const result = await completeMockCodexOAuth({
      config,
      requestBody: { id: "reauth-race", reauth: true },
      oauthAccountId: "acct-reauth-race",
      email: "reauth-race@example.test",
      onWarmup: () => deleteCodexAccount(config, "reauth-race"),
    });

    expect(result.startStatus).toBe(200);
    expect(result.state).toMatchObject({
      status: "error",
      error: "Pool account was removed while login was in progress. Add it again as a new account.",
    });
    expect(config.codexAccounts).toEqual([]);
    expect(getCodexAccountCredential("reauth-race")).toBeNull();
  });

  test("deleteCodexAccount preserves a main account with the requested id", () => {
    const mainAccount = {
      id: "shared-account-id",
      email: "main@example.test",
      isMain: true,
    };
    const config = makeConfig({ codexAccounts: [mainAccount] });
    saveCodexAccountCredential("shared-account-id", {
      accessToken: "main-access",
      refreshToken: "main-refresh",
      expiresAt: Date.now() + 5 * 60_000,
      chatgptAccountId: "shared-account-id",
    });

    deleteCodexAccount(config, "shared-account-id");

    expect(config.codexAccounts).toEqual([mainAccount]);
    expect(getCodexAccountCredential("shared-account-id")).toBeNull();
  });

  test("OAuth reauth preserves the stored plan when the usage probe fails", async () => {
    const config = makeConfig({
      codexAccounts: [{
        id: "reauth-plan",
        email: "reauth-plan@example.test",
        plan: "business",
        isMain: false,
      }],
    });
    saveCodexAccountCredential("reauth-plan", {
      accessToken: "old-plan-access",
      refreshToken: "old-plan-refresh",
      expiresAt: Date.now() + 5 * 60_000,
      chatgptAccountId: "acct-reauth-plan",
    });
    updateAccountQuota("reauth-plan", 67, 1782628379);

    const result = await completeMockCodexOAuth({
      config,
      requestBody: { id: "reauth-plan", reauth: true },
      oauthAccountId: "acct-reauth-plan",
      email: "reauth-plan@example.test",
      onWarmup: () => {},
      usageResponse: () => new Response("unavailable", { status: 503 }),
    });

    expect(result.state).toMatchObject({ status: "done" });
    expect(config.codexAccounts?.[0]?.plan).toBe("business");
    expect(getAccountQuota("reauth-plan")).toBeNull();
  });

  test("OAuth pool login excludes self from collision check when reauth", async () => {
    const source = await Bun.file("src/codex/auth-api/login-flow.ts").text();
    expect(source).toContain("checkAccountIdCollision(oauthAccountId, email, plan, reauth ? accountId : undefined)");
  });

  test("OAuth pool reauth binds ChatGPT identity to the existing pool slot", async () => {
    const source = await Bun.file("src/codex/auth-api/login-flow.ts").text();
    expect(source).toContain("expectedChatgptId");
    expect(source).toContain("expectedEmail");
    expect(source).toContain("Signed-in ChatGPT account does not match this pool account");
    expect(source).toContain("Cannot verify account identity for reauth. Remove this account and add it again.");
  });

  test("OAuth pool login waits for the current flow to finish, not stale credentials", async () => {
    const source = await Bun.file("src/codex/auth-api/login-flow.ts").text();
    expect(source).toContain('getLoginStatus("chatgpt", true, flowId)');
    expect(source).toContain("Login timed out before OAuth completed.");
  });

  test("OAuth pool login stores a privacy log label at the account creation call site", async () => {
    const source = await Bun.file("src/codex/auth-api/login-flow.ts").text();
    expect(source).toContain("withCodexAccountLogLabel({ id: accountId, email, plan, isMain: false }, accounts)");
  });

  test("GET /api/codex-auth/login-status projects transient flow-state emails at response boundaries", async () => {
    const source = await Bun.file("src/codex/auth-api/login-flow.ts").text();
    // #3859 turned the unconditional mask into a policy projection. The guarantee is unchanged:
    // BOTH boundaries redact through the shared helper, and the route resolves the policy from
    // config rather than defaulting to reveal.
    expect(source).toContain("st ? { ...st, email: projectEmail(st.email, maskFlowEmails) ?? undefined } : { status: \"expired\" }");
    expect(source).toContain("return jsonResponse({ ...st, email: projectEmail(st.email, maskFlowEmails) ?? undefined });");
    expect(source).toContain("const maskFlowEmails = emailMaskingEnabled(config);");
    // No boundary may spread flow state carrying its raw address.
    expect(source).not.toMatch(/\{ \.\.\.st, email: st\.email/);
  });

  test("GET /api/codex-auth/accounts reuses cached pool quota without fetching usage", async () => {
    const config = makeConfig();
    seedPoolAccount(config, {
      id: "cached-test",
      email: "cached-test@example.com",
      accessToken: "tok",
      refreshToken: "ref",
      chatgptAccountId: "acc-cached-test",
    });
    updateAccountQuota("cached-test", 25);

    const originalFetch = globalThis.fetch;
    let called = false;
    globalThis.fetch = (async () => {
      called = true;
      return new Response("unexpected fetch", { status: 500 });
    }) as typeof fetch;

    const req = new Request("http://localhost/api/codex-auth/accounts", { method: "GET" });
    const url = new URL(req.url);
    try {
      const resp = await handleCodexAuthAPI(req, url, config);
      expect(resp!.status).toBe(200);
      const data = await resp!.json() as { accounts: { id: string; quota: unknown }[] };
      const pool = data.accounts.find(a => a.id === "cached-test");
      expect(pool?.quota).toMatchObject({ weeklyPercent: 25 });
      expect(called).toBe(false);
      expect(existsSync(join(TEST_DIR, "config.json"))).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("GET /api/codex-auth/accounts does not mark reauth on refresh generation conflict", async () => {
    const config = makeConfig({
      codexAccounts: [{ id: "pool-conflict", email: "pool-conflict@example.test", isMain: false }],
    });
    saveCodexAccountCredential("pool-conflict", {
      accessToken: "old",
      refreshToken: "old-r",
      expiresAt: 0,
      chatgptAccountId: "acc-conflict",
    });
    const replacement = {
      accessToken: "replacement",
      refreshToken: "replacement-r",
      expiresAt: Date.now() + 5 * 60_000,
      chatgptAccountId: "acc-conflict",
    };
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      saveCodexAccountCredential("pool-conflict", replacement);
      return new Response(JSON.stringify({ access_token: "stale", expires_in: 3600 }), { status: 200 });
    }) as typeof fetch;

    try {
      const req = new Request("http://localhost/api/codex-auth/accounts?refresh=1", { method: "GET" });
      const resp = await handleCodexAuthAPI(req, new URL(req.url), config);
      expect(resp!.status).toBe(200);
      const data = await resp!.json() as { accounts: { id: string; needsReauth?: boolean; hasCredential?: boolean }[] };
      const pool = data.accounts.find(a => a.id === "pool-conflict");
      expect(pool?.needsReauth).toBe(false);
      expect(pool?.hasCredential).toBe(true);
      expect(getCodexAccountCredential("pool-conflict")).toEqual(replacement);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
