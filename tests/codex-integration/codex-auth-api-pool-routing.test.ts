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


describe("codex-auth API (pool routing and priority)", () => {
  test("the main account DTO never carries resetCredits across a main identity change", async () => {
    // `__main__` is an alias: ~/.codex/auth.json can be swapped for another physical
    // ChatGPT account, so a carried ticket count must be bound to the identity it was read
    // from or one account's credits show up on another's card.
    writeFileSync(join(TEST_CODEX_HOME, "auth.json"), JSON.stringify({
      tokens: { access_token: "main-ident-a", account_id: "acct-main-ident-a" },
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
            rate_limit: { primary_window: { used_percent: 40, reset_at: 1788749167 } },
            ...(includeCredits ? { rate_limit_reset_credits: { available_count: 5 } } : {}),
          });
        }
        return originalFetch(input);
      }) as typeof fetch;

      const first = await listCodexAuthAccounts(makeConfig(), true);
      expect(first.find(a => a.id === MAIN_CODEX_ACCOUNT_ID)!.quota?.resetCredits).toBe(5);

      // The operator signs in as a different physical account and the next usage response
      // happens not to carry the summary.
      writeFileSync(join(TEST_CODEX_HOME, "auth.json"), JSON.stringify({
        tokens: { access_token: "main-ident-b", account_id: "acct-main-ident-b" },
      }));
      includeCredits = false;
      const second = await listCodexAuthAccounts(makeConfig(), true);
      const main = second.find(a => a.id === MAIN_CODEX_ACCOUNT_ID)!;
      expect(main.quota?.resetCredits).toBeUndefined();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("a freshly parsed main resetCredits of zero overrides the stored value", async () => {
    // Zero is a real reading, not an absence: the DTO fill must never resurrect a stale
    // non-zero ticket count over it.
    writeFileSync(join(TEST_CODEX_HOME, "auth.json"), JSON.stringify({
      tokens: { access_token: "main-dto-zero", account_id: "acct-main-dto-zero" },
    }));
    reconcileMainCodexAccountRuntimeState();
    updateAccountQuota(MAIN_CODEX_ACCOUNT_ID, undefined, undefined, undefined, undefined, 3);
    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/backend-api/wham/usage")) {
          return Response.json({
            email: "main@example.test",
            plan_type: "pro",
            rate_limit: { primary_window: { used_percent: 10, reset_at: 1788749167 } },
            rate_limit_reset_credits: { available_count: 0 },
          });
        }
        return originalFetch(input);
      }) as typeof fetch;

      const accounts = await listCodexAuthAccounts(makeConfig(), true);
      const main = accounts.find(account => account.id === MAIN_CODEX_ACCOUNT_ID)!;
      expect(main.quota?.resetCredits).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("reset-credit consume omits remaining when main WHAM refresh is non-2xx", async () => {
    writeFileSync(join(TEST_CODEX_HOME, "auth.json"), JSON.stringify({
      tokens: { access_token: "main-reset-fail", account_id: "acct-main-reset-fail" },
    }));
    // Stabilize identity tracking so seeding stale quota is not purged by reconcile.
    reconcileMainCodexAccountRuntimeState();
    updateAccountQuota(MAIN_CODEX_ACCOUNT_ID, undefined, undefined, undefined, undefined, 4);
    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/backend-api/wham/rate-limit-reset-credits/consume")) {
          return Response.json({ code: "already_redeemed" });
        }
        if (url.includes("/backend-api/wham/usage")) {
          return new Response("timeout", { status: 504 });
        }
        return originalFetch(input);
      }) as typeof fetch;

      const req = new Request("http://localhost/api/codex-auth/reset-credits/consume", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ accountId: MAIN_CODEX_ACCOUNT_ID }),
      });
      const resp = await handleCodexAuthAPI(req, new URL(req.url), makeConfig());
      expect(resp!.status).toBe(200);
      expect(await resp!.json()).toEqual({ code: "already_redeemed" });
      expect(getAccountQuota(MAIN_CODEX_ACCOUNT_ID)?.resetCredits).toBe(4);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("reset-credit consume omits remaining when main WHAM omits rate_limit_reset_credits", async () => {
    writeFileSync(join(TEST_CODEX_HOME, "auth.json"), JSON.stringify({
      tokens: { access_token: "main-reset-omit", account_id: "acct-main-reset-omit" },
    }));
    reconcileMainCodexAccountRuntimeState();
    updateAccountQuota(MAIN_CODEX_ACCOUNT_ID, undefined, undefined, undefined, undefined, 6);
    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/backend-api/wham/rate-limit-reset-credits/consume")) {
          return Response.json({ code: "reset" });
        }
        if (url.includes("/backend-api/wham/usage")) {
          return Response.json({
            email: "main@example.test",
            plan_type: "pro",
            rate_limit: { primary_window: { used_percent: 12, reset_at: 1782000000 } },
          });
        }
        return originalFetch(input);
      }) as typeof fetch;

      const req = new Request("http://localhost/api/codex-auth/reset-credits/consume", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ accountId: MAIN_CODEX_ACCOUNT_ID }),
      });
      const resp = await handleCodexAuthAPI(req, new URL(req.url), makeConfig());
      expect(resp!.status).toBe(200);
      expect(await resp!.json()).toEqual({ code: "reset" });
      expect(getAccountQuota(MAIN_CODEX_ACCOUNT_ID)?.resetCredits).toBe(6);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  // Adapted from luvs01's #3995, e172453052bf7bbc4a0ae5aa24592982c0c64b15.
  test.each(["reset", "already_redeemed"])("cold main %s returns fresh WHAM credits without a prior lookup", async code => {
    writeFileSync(join(TEST_CODEX_HOME, "auth.json"), JSON.stringify({
      tokens: { access_token: "cold-main-reset-token", account_id: "cold-main-reset-account" },
    }));
    // Intentionally no listing, reconciliation, writer observation or quota seed.
    let consumeCalls = 0; let usageCalls = 0;
    const urls: string[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input); urls.push(url);
      if (url === "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits/consume") {
        consumeCalls += 1;
        return Response.json({ code, remaining: 99 });
      }
      if (url === "https://chatgpt.com/backend-api/wham/usage") {
        usageCalls += 1;
        return Response.json({ plan_type: "team", rate_limit: { secondary_window: { used_percent: 12 } },
          rate_limit_reset_credits: { available_count: 1 } });
      }
      throw new Error("unexpected mock URL");
    }) as typeof fetch;
    try {
      const req = new Request("http://localhost/api/codex-auth/reset-credits/consume", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accountId: MAIN_CODEX_ACCOUNT_ID }),
      });
      const response = await handleCodexAuthAPI(req, new URL(req.url), makeConfig());
      expect(response?.status).toBe(200);
      expect(await response?.json()).toEqual({ code, remaining: 1 });
      expect(consumeCalls).toBe(1); expect(usageCalls).toBe(1);
      expect(urls).toEqual(["https://chatgpt.com/backend-api/wham/rate-limit-reset-credits/consume",
        "https://chatgpt.com/backend-api/wham/usage"]);
    } finally { globalThis.fetch = originalFetch; }
  });

  test("reset-credit consume returns remaining from fresh main WHAM credits", async () => {
    writeFileSync(join(TEST_CODEX_HOME, "auth.json"), JSON.stringify({
      tokens: { access_token: "main-reset-ok", account_id: "acct-main-reset-ok" },
    }));
    reconcileMainCodexAccountRuntimeState();
    updateAccountQuota(MAIN_CODEX_ACCOUNT_ID, undefined, undefined, undefined, undefined, 9);
    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/backend-api/wham/rate-limit-reset-credits/consume")) {
          return Response.json({ code: "reset", remaining: 99 });
        }
        if (url.includes("/backend-api/wham/usage")) {
          return Response.json({
            email: "main@example.test",
            plan_type: "pro",
            rate_limit: { primary_window: { used_percent: 8, reset_at: 1782000000 } },
            rate_limit_reset_credits: { available_count: 1 },
          });
        }
        return originalFetch(input);
      }) as typeof fetch;

      const req = new Request("http://localhost/api/codex-auth/reset-credits/consume", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ accountId: MAIN_CODEX_ACCOUNT_ID }),
      });
      const resp = await handleCodexAuthAPI(req, new URL(req.url), makeConfig());
      expect(resp!.status).toBe(200);
      expect(await resp!.json()).toEqual({ code: "reset", remaining: 1 });
      expect(getAccountQuota(MAIN_CODEX_ACCOUNT_ID)?.resetCredits).toBe(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  // #3375 axis D: an optional caller-owned `operationId` gives one logical manual
  // redemption a stable identity, so a retried request cannot spend a second
  // irreversible credit. Absent the field, the legacy random-id path must be byte
  // identical -- that is what keeps the existing consume tests above meaningful.
  describe("reset-credit consume operation identity", () => {
    const OP_ID = "11111111-1111-4111-8111-111111111111";
    const OTHER_OP_ID = "22222222-2222-4222-9222-222222222222";

    function consumeRequest(body: Record<string, unknown>): Request {
      return new Request("http://localhost/api/codex-auth/reset-credits/consume", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    }

    /** Records every upstream consume dispatch so double-spend is directly countable. */
    function stubUpstream(consume: (redeemRequestId: string, call: number) => Response): {
      redeemRequestIds: string[];
      calls: () => number;
    } {
      const redeemRequestIds: string[] = [];
      const originalFetch = globalThis.fetch;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/backend-api/wham/rate-limit-reset-credits/consume")) {
          const parsed = JSON.parse(String(init?.body ?? "{}")) as { redeem_request_id?: string };
          redeemRequestIds.push(String(parsed.redeem_request_id));
          return consume(String(parsed.redeem_request_id), redeemRequestIds.length);
        }
        if (url.includes("/backend-api/wham/usage")) {
          return Response.json({
            rate_limit: { primary_window: { used_percent: 10, reset_at: 1782000000 } },
            rate_limit_reset_credits: { available_count: 2 },
          });
        }
        return originalFetch(input, init);
      }) as typeof fetch;
      return { redeemRequestIds, calls: () => redeemRequestIds.length };
    }

    test("R1/R2: replaying one operationId spends a single upstream credit", async () => {
      const config = makeConfig();
      seedPoolAccount(config, { id: "pool-idem", email: "idem@example.test" });
      const upstream = stubUpstream(() => Response.json({ code: "reset" }));
      try {
        const first = await handleCodexAuthAPI(
          consumeRequest({ accountId: "pool-idem", operationId: OP_ID }),
          new URL("http://localhost/api/codex-auth/reset-credits/consume"),
          config,
        );
        expect(first!.status).toBe(200);
        expect(await first!.json()).toEqual({ code: "reset", remaining: 2 });

        const second = await handleCodexAuthAPI(
          consumeRequest({ accountId: "pool-idem", operationId: OP_ID }),
          new URL("http://localhost/api/codex-auth/reset-credits/consume"),
          config,
        );
        expect(second!.status).toBe(200);
        // Replayed from the durable ledger: no fresh available_count, so no remaining.
        expect(await second!.json()).toEqual({ code: "reset", replayed: true });

        // The whole point of this unit. A second dispatch is a second lost credit.
        expect(upstream.calls()).toBe(1);
        expect(upstream.redeemRequestIds[0]).toBe(OP_ID);
      } finally {
        globalThis.fetch = previousFetch;
      }
    });

    test("R3: without operationId the legacy random-id path is unchanged", async () => {
      const config = makeConfig();
      seedPoolAccount(config, { id: "pool-legacy", email: "legacy@example.test" });
      const upstream = stubUpstream(() => Response.json({ code: "reset" }));
      try {
        for (let i = 0; i < 2; i += 1) {
          const resp = await handleCodexAuthAPI(
            consumeRequest({ accountId: "pool-legacy" }),
            new URL("http://localhost/api/codex-auth/reset-credits/consume"),
            config,
          );
          expect(resp!.status).toBe(200);
          expect(await resp!.json()).toEqual({ code: "reset", remaining: 2 });
        }
        expect(upstream.calls()).toBe(2);
        expect(upstream.redeemRequestIds[0]).not.toBe(upstream.redeemRequestIds[1]);
      } finally {
        globalThis.fetch = previousFetch;
      }
    });

    test("R4: a malformed operationId is refused before the ledger or upstream is touched", async () => {
      const config = makeConfig();
      seedPoolAccount(config, { id: "pool-badid", email: "badid@example.test" });
      const upstream = stubUpstream(() => Response.json({ code: "reset" }));
      try {
        // The ledger throws TypeError on a malformed id, so validating late would
        // surface a 500 with a stack trace instead of a contract error.
        for (const operationId of ["not-a-uuid", "", 42, null, {}]) {
          const resp = await handleCodexAuthAPI(
            consumeRequest({ accountId: "pool-badid", operationId }),
            new URL("http://localhost/api/codex-auth/reset-credits/consume"),
            config,
          );
          expect(resp!.status).toBe(400);
          expect(await resp!.json()).toMatchObject({ error: "Invalid operationId format" });
        }
        expect(upstream.calls()).toBe(0);
      } finally {
        globalThis.fetch = previousFetch;
      }
    });

    test("R5: an operationId owned by another account is refused with 409", async () => {
      const config = makeConfig();
      seedPoolAccount(config, { id: "pool-owner", email: "owner@example.test", chatgptAccountId: "acct-owner" });
      seedPoolAccount(config, { id: "pool-other", email: "other@example.test", chatgptAccountId: "acct-other" });
      const upstream = stubUpstream(() => Response.json({ code: "reset" }));
      try {
        const first = await handleCodexAuthAPI(
          consumeRequest({ accountId: "pool-owner", operationId: OP_ID }),
          new URL("http://localhost/api/codex-auth/reset-credits/consume"),
          config,
        );
        expect(first!.status).toBe(200);

        const stolen = await handleCodexAuthAPI(
          consumeRequest({ accountId: "pool-other", operationId: OP_ID }),
          new URL("http://localhost/api/codex-auth/reset-credits/consume"),
          config,
        );
        expect(stolen!.status).toBe(409);
        expect(await stolen!.json()).toEqual({
          error: "operation_id_owned_by_another_account",
          code: "identity_mismatch",
        });
        expect(upstream.calls()).toBe(1);
      } finally {
        globalThis.fetch = previousFetch;
      }
    });

    test("R6: retrying after an upstream failure reuses the same redeem_request_id", async () => {
      const config = makeConfig();
      seedPoolAccount(config, { id: "pool-retry", email: "retry@example.test" });
      const upstream = stubUpstream((_id, call) => call === 1
        ? new Response("upstream down", { status: 500 })
        : Response.json({ code: "reset" }));
      try {
        const failed = await handleCodexAuthAPI(
          consumeRequest({ accountId: "pool-retry", operationId: OP_ID }),
          new URL("http://localhost/api/codex-auth/reset-credits/consume"),
          config,
        );
        expect(failed!.status).toBe(500);

        const retried = await handleCodexAuthAPI(
          consumeRequest({ accountId: "pool-retry", operationId: OP_ID }),
          new URL("http://localhost/api/codex-auth/reset-credits/consume"),
          config,
        );
        expect(retried!.status).toBe(200);

        expect(upstream.calls()).toBe(2);
        // Ambiguous first dispatch: the retry must present the SAME id so upstream
        // can recognize it, rather than opening a fresh double-spend window.
        expect(upstream.redeemRequestIds[0]).toBe(OP_ID);
        expect(upstream.redeemRequestIds[1]).toBe(OP_ID);
      } finally {
        globalThis.fetch = previousFetch;
      }
    });

    test("a distinct id retried while the first is pending keeps the original durable id", async () => {
      // Alias join: the ledger keeps the canonical id for the upstream call and
      // records the new caller id in history. Sending the new id instead would
      // present upstream with an unseen key and spend a second credit.
      const config = makeConfig();
      seedPoolAccount(config, { id: "pool-alias", email: "alias@example.test" });
      const upstream = stubUpstream((_id, call) => call === 1
        ? new Response("upstream down", { status: 500 })
        : Response.json({ code: "reset" }));
      try {
        await handleCodexAuthAPI(
          consumeRequest({ accountId: "pool-alias", operationId: OP_ID }),
          new URL("http://localhost/api/codex-auth/reset-credits/consume"),
          config,
        );
        const retried = await handleCodexAuthAPI(
          consumeRequest({ accountId: "pool-alias", operationId: OTHER_OP_ID }),
          new URL("http://localhost/api/codex-auth/reset-credits/consume"),
          config,
        );
        expect(retried!.status).toBe(200);
        const replayed = await handleCodexAuthAPI(
          consumeRequest({ accountId: "pool-alias", operationId: OTHER_OP_ID }),
          new URL("http://localhost/api/codex-auth/reset-credits/consume"),
          config,
        );
        expect(replayed!.status).toBe(200);
        expect(await replayed!.json()).toEqual({ code: "reset", replayed: true });
        expect(upstream.redeemRequestIds).toEqual([OP_ID, OP_ID]);
      } finally {
        globalThis.fetch = previousFetch;
      }
    });

    for (const failure of ["throw", "non-2xx", "unknown-code"] as const) {
      test(`an alias marks a pending canonical operation ambiguous after ${failure}`, async () => {
        const config = makeConfig();
        const accountId = "pool-pending-alias";
        const chatgptAccountId = "physical-pending-alias";
        seedPoolAccount(config, { id: accountId, email: "pending@example.test", chatgptAccountId });
        expect(openManualResetCreditOperation({ accountId, chatgptAccountId, operationId: OP_ID }))
          .toMatchObject({ kind: "execute", operationId: OP_ID });
        const readOperation = () => {
          const database = new Database(join(TEST_DIR, "config-mutation.sqlite"), { readonly: true });
          try {
            return database.query<{ account_key: string; operation_id: string; state: string; code: string | null }, []>(
              "SELECT account_key, operation_id, state, code FROM reset_credit_operations WHERE operation_kind = 'manual'",
            ).get();
          } finally {
            database.close();
          }
        };
        const pending = readOperation();
        expect(pending).toMatchObject({ operation_id: OP_ID, state: "pending", code: null });
        const upstream = stubUpstream(() => {
          if (failure === "throw") throw new Error("fixture consume failure");
          return failure === "non-2xx"
            ? new Response("fixture unavailable", { status: 503 })
            : Response.json({ code: "weird" });
        });
        try {
          const response = await handleCodexAuthAPI(
            consumeRequest({ accountId, operationId: OTHER_OP_ID }),
            new URL("http://localhost/api/codex-auth/reset-credits/consume"),
            config,
          );
          expect(response!.status).toBe(failure === "throw" ? 500 : failure === "non-2xx" ? 503 : 200);
          expect(readOperation()).toEqual({ ...pending!, state: "ambiguous" });
          expect(upstream.redeemRequestIds).toEqual([OP_ID]);
          expect(getCodexAccountCredential(accountId)?.chatgptAccountId).toBe(chatgptAccountId);
        } finally {
          globalThis.fetch = previousFetch;
        }
      });
    }

    test("an unknown upstream code stays ambiguous instead of settling the ledger", async () => {
      const config = makeConfig();
      seedPoolAccount(config, { id: "pool-weird", email: "weird@example.test" });
      const upstream = stubUpstream(() => Response.json({ code: "weird" }));
      try {
        const first = await handleCodexAuthAPI(
          consumeRequest({ accountId: "pool-weird", operationId: OP_ID }),
          new URL("http://localhost/api/codex-auth/reset-credits/consume"),
          config,
        );
        expect(first!.status).toBe(200);
        expect(await first!.json()).toEqual({ code: "weird" });

        // Not terminal, so the same id resumes rather than replaying a stored code.
        const second = await handleCodexAuthAPI(
          consumeRequest({ accountId: "pool-weird", operationId: OP_ID }),
          new URL("http://localhost/api/codex-auth/reset-credits/consume"),
          config,
        );
        expect(second!.status).toBe(200);
        expect(upstream.redeemRequestIds).toEqual([OP_ID, OP_ID]);
      } finally {
        globalThis.fetch = previousFetch;
      }
    });

    test("A6: an unusable ledger fails closed rather than falling back to a random id", async () => {
      const config = makeConfig();
      seedPoolAccount(config, { id: "pool-nodb", email: "nodb@example.test" });
      const upstream = stubUpstream(() => Response.json({ code: "reset" }));
      // A directory where the ledger expects its SQLite file: the open fails the
      // way a corrupt file or lost permission would, without mocking the module.
      // Seeding the account already created the real database, so replace it.
      rmSync(join(TEST_DIR, "config-mutation.sqlite"), { recursive: true, force: true });
      mkdirSync(join(TEST_DIR, "config-mutation.sqlite"), { recursive: true });
      try {
        const resp = await handleCodexAuthAPI(
          consumeRequest({ accountId: "pool-nodb", operationId: OP_ID }),
          new URL("http://localhost/api/codex-auth/reset-credits/consume"),
          config,
        );

        expect(resp!.status).toBe(503);
        expect(resp!.headers.get("Retry-After")).toBe("1");
        expect(await resp!.json()).toEqual({
          error: "reset_credit_ledger_unavailable",
          code: "unavailable",
        });
        // The point of failing closed: a caller who asked for idempotency must
        // never have the request silently downgraded to an unprotected spend.
        expect(upstream.calls()).toBe(0);
      } finally {
        globalThis.fetch = previousFetch;
        rmSync(join(TEST_DIR, "config-mutation.sqlite"), { recursive: true, force: true });
      }
    });

    test("A7: a settlement failure does not downgrade a spend that already happened", async () => {
      const config = makeConfig();
      seedPoolAccount(config, { id: "pool-settlefail", email: "settlefail@example.test" });
      // Break the ledger between open and settle: the credit is gone upstream, so
      // reporting failure here would invite the retry this unit exists to remove.
      const upstream = stubUpstream(() => {
        rmSync(join(TEST_DIR, "config-mutation.sqlite"), { force: true });
        mkdirSync(join(TEST_DIR, "config-mutation.sqlite"), { recursive: true });
        return Response.json({ code: "reset" });
      });
      try {
        const resp = await handleCodexAuthAPI(
          consumeRequest({ accountId: "pool-settlefail", operationId: OP_ID }),
          new URL("http://localhost/api/codex-auth/reset-credits/consume"),
          config,
        );

        expect(resp!.status).toBe(200);
        expect(await resp!.json()).toMatchObject({ code: "reset" });
        expect(upstream.calls()).toBe(1);
      } finally {
        globalThis.fetch = previousFetch;
        rmSync(join(TEST_DIR, "config-mutation.sqlite"), { recursive: true, force: true });
      }
    });
  });

  test("unmatched route returns null", async () => {
    const req = new Request("http://localhost/api/codex-auth/unknown", { method: "GET" });
    const url = new URL(req.url);
    const resp = await handleCodexAuthAPI(req, url, {} as any);
    expect(resp).toBeNull();
  });

  test.each([
    ["enabled matching binding", true, "lifecycle-delete", true],
    ["disabled matching binding", false, "lifecycle-delete", false],
    ["enabled orphaned binding", true, "missing-account", false],
  ] as const)("delete lifecycle reports picker visibility for %s", (_case, enabled, target, expected) => {
    const accountId = "lifecycle-delete";
    const config = makeConfig({
      codexAccounts: [{ id: accountId, email: "delete@example.test", isMain: false }],
      codexAccountNamespaces: { team: target },
      codexAccountPickerEnabled: enabled,
    });

    expect(deleteCodexAccount(config, accountId)).toBe(expected);
    expect(config.codexAccounts).toEqual([]);
    expect(config.codexAccountNamespaces).toEqual({ team: target });
  });

  test("enabled picker deletion retains its selector across an OAuth account re-add", async () => {
    const accountId = "picker-delete";
    const config = makeConfig({
      codexAccounts: [{ id: accountId, email: "delete@example.test", isMain: false }],
      codexAccountNamespaces: { team: accountId },
      codexAccountPickerEnabled: true,
    });
    saveCodexAccountCredential(accountId, {
      accessToken: "delete-access",
      refreshToken: "delete-refresh",
      expiresAt: Date.now() + 60_000,
      chatgptAccountId: "delete-chatgpt-id",
    });
    let convergences = 0;
    const convergeCodexCatalog = async (): Promise<CatalogDisposition> => {
      convergences += 1;
      const persisted = JSON.parse(readFileSync(getConfigPath(), "utf8")) as EpxConfig;
      expect(persisted.codexAccountNamespaces).toEqual({ team: accountId });
      if (convergences === 1) {
        expect(persisted.codexAccounts).toEqual([]);
        expect(getCodexAccountCredential(accountId)).toBeNull();
      } else {
        expect(persisted.codexAccounts?.map(account => account.id)).toEqual([accountId]);
        expect(getCodexAccountCredential(accountId)).not.toBeNull();
      }
      return { status: "committed", changed: true, degraded: false, notices: [] };
    };

    const deleteReq = new Request(
      `http://localhost/api/codex-auth/accounts?id=${accountId}`,
      { method: "DELETE" },
    );
    const deleted = await handleCodexAuthAPI(
      deleteReq,
      new URL(deleteReq.url),
      config,
      convergeCodexCatalog,
    );
    expect(await deleted!.json()).toEqual({ ok: true, catalogRefreshPending: false });
    expect(config.codexAccountNamespaces).toEqual({ team: accountId });
    expect(config.codexAccounts).toEqual([]);

    const added = await completeMockCodexOAuth({
      config,
      requestBody: { id: accountId },
      oauthAccountId: "delete-chatgpt-id",
      email: "delete@example.test",
      onWarmup: () => {},
      convergeCodexCatalog,
    });

    expect(added.state).toMatchObject({ status: "done" });
    expect(added.state.catalogRefreshPending).toBeUndefined();
    expect(config.codexAccountNamespaces).toEqual({ team: accountId });
    expect(config.codexAccounts?.map(account => account.id)).toEqual([accountId]);
    expect(convergences).toBe(2);
  });

  test("PUT /api/codex-auth/auto-switch rejects invalid threshold", async () => {
    for (const bad of [-1, 101, 50.5, "abc"]) {
      const req = new Request("http://localhost/api/codex-auth/auto-switch", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ threshold: bad }),
      });
      const url = new URL(req.url);
      const resp = await handleCodexAuthAPI(req, url, {} as any);
      expect(resp!.status).toBe(400);
    }
  });

  test("PUT /api/codex-auth/auto-switch accepts valid threshold", async () => {
    for (const good of [0, 50, 100]) {
      const req = new Request("http://localhost/api/codex-auth/auto-switch", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ threshold: good }),
      });
      const url = new URL(req.url);
      const resp = await handleCodexAuthAPI(req, url, {} as any);
      expect(resp!.status).toBe(200);
    }
  });

  test("PUT /api/codex-auth/active mutates live runtime config", async () => {
    const config = makeConfig({
      codexAccounts: [{ id: "pool-next", email: "pool-next@example.test", isMain: false }],
    });
    const req = new Request("http://localhost/api/codex-auth/active", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ accountId: "pool-next" }),
    });
    const resp = await handleCodexAuthAPI(req, new URL(req.url), config);
    expect(resp!.status).toBe(200);
    expect(await resp!.json()).toMatchObject({ activeCodexAccountId: "pool-next", appliesImmediately: true });
    expect(config.activeCodexAccountId).toBe("pool-next");
  });

  test("PUT /api/codex-auth/accounts/pause persists exclusion and applies to the next request", async () => {
    const config = makeConfig({
      codexAccounts: [
        { id: "pool-active", email: "active@example.test", isMain: false },
        { id: "pool-next", email: "next@example.test", isMain: false },
      ],
      activeCodexAccountId: "pool-active",
    });
    seedPoolAccount(config, { id: "pool-extra", email: "extra@example.test" });
    saveCodexAccountCredential("pool-active", {
      accessToken: "access-active",
      refreshToken: "refresh-active",
      expiresAt: Date.now() + 5 * 60_000,
      chatgptAccountId: "acct-active",
    });
    saveCodexAccountCredential("pool-next", {
      accessToken: "access-next",
      refreshToken: "refresh-next",
      expiresAt: Date.now() + 5 * 60_000,
      chatgptAccountId: "acct-next",
    });
    updateAccountQuota("pool-active", 5);
    updateAccountQuota("pool-next", 10);
    updateAccountQuota("pool-extra", 20);
    expect(resolveCodexAccountForThread("pause-thread", config)).toBe("pool-active");

    const req = new Request("http://localhost/api/codex-auth/accounts/pause", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: "pool-active", paused: true }),
    });
    const resp = await handleCodexAuthAPI(req, new URL(req.url), config);

    expect(resp!.status).toBe(200);
    expect(await resp!.json()).toMatchObject({ id: "pool-active", paused: true, activeCodexAccountId: "pool-next" });
    expect(config.pausedCodexAccountIds).toEqual(["pool-active"]);
    expect(config.activeCodexAccountId).toBe("pool-next");
    expect(resolveCodexAccountForThread("pause-thread", config)).toBe("pool-next");
  });

  test("pausing the runtime-active round-robin account promotes an eligible replacement", async () => {
    const config = makeConfig({
      codexAccounts: [
        { id: "pool-active", email: "active@example.test", isMain: false },
        { id: "pool-next", email: "next@example.test", isMain: false },
      ],
      activeCodexAccountId: "pool-active",
      accountPoolStrategy: "round-robin",
      accountPoolStickyLimit: 2,
    });
    for (const id of ["pool-active", "pool-next"]) {
      saveCodexAccountCredential(id, {
        accessToken: `access-${id}`,
        refreshToken: `refresh-${id}`,
        expiresAt: Date.now() + 5 * 60_000,
        chatgptAccountId: `acct-${id}`,
      });
    }
    resetCodexRoutingForManualSelection("pool-active");
    expect(resolveCodexAccountForThread("round-robin-pause", config)).toBe("pool-active");

    const req = new Request("http://localhost/api/codex-auth/accounts/pause", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: "pool-active", paused: true }),
    });
    const resp = await handleCodexAuthAPI(req, new URL(req.url), config);

    expect(resp!.status).toBe(200);
    expect(await resp!.json()).toMatchObject({
      id: "pool-active",
      paused: true,
      activeCodexAccountId: "pool-next",
    });
    expect(config.activeCodexAccountId).toBeUndefined();
    expect(resolveCodexAccountForThread("round-robin-pause", config)).toBe("pool-next");
  });

  test("pausing a persisted non-active round-robin selection preserves the runtime account", async () => {
    const config = makeConfig({
      codexAccounts: [
        { id: "pool-persisted", email: "persisted@example.test", isMain: false },
        { id: "pool-runtime", email: "runtime@example.test", isMain: false },
      ],
      activeCodexAccountId: "pool-persisted",
      accountPoolStrategy: "round-robin",
      accountPoolStickyLimit: 2,
    });
    for (const id of ["pool-persisted", "pool-runtime"]) {
      saveCodexAccountCredential(id, {
        accessToken: `access-${id}`,
        refreshToken: `refresh-${id}`,
        expiresAt: Date.now() + 5 * 60_000,
        chatgptAccountId: `acct-${id}`,
      });
    }
    resetCodexRoutingForManualSelection("pool-runtime");
    expect(resolveCodexAccountForThread("runtime-selection", config)).toBe("pool-runtime");

    const req = new Request("http://localhost/api/codex-auth/accounts/pause", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: "pool-persisted", paused: true }),
    });
    const resp = await handleCodexAuthAPI(req, new URL(req.url), config);

    expect(resp!.status).toBe(200);
    expect(await resp!.json()).toMatchObject({
      id: "pool-persisted",
      paused: true,
      activeCodexAccountId: "pool-runtime",
    });
    expect(config.activeCodexAccountId).toBeUndefined();
    expect(resolveCodexAccountForThread("runtime-selection", config)).toBe("pool-runtime");
  });

  async function putPriority(config: EpxConfig, body: unknown): Promise<Response> {
    const req = new Request("http://localhost/api/codex-auth/accounts/priority", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
    return (await handleCodexAuthAPI(req, new URL(req.url), config))!;
  }

  test("PUT /api/codex-auth/accounts/priority persists a pool account's selection order", async () => {
    const config = makeConfig();
    seedPoolAccount(config, { id: "work", email: "work@example.test" });

    const resp = await putPriority(config, { id: "work", priority: 2 });

    expect(resp.status).toBe(200);
    expect(await resp.json()).toMatchObject({ ok: true, id: "work", priority: 2 });
    expect(config.codexAccountPriorities).toEqual({ work: 2 });
  });

  test("PUT /api/codex-auth/accounts/priority accepts the main Codex account", async () => {
    const config = makeConfig();

    const resp = await putPriority(config, { id: MAIN_CODEX_ACCOUNT_ID, priority: -2 });

    expect(resp.status).toBe(200);
    expect(await resp.json()).toMatchObject({ id: MAIN_CODEX_ACCOUNT_ID, priority: -2 });
    expect(config.codexAccountPriorities).toEqual({ [MAIN_CODEX_ACCOUNT_ID]: -2 });
  });

  // The id guard is the one rejection branch with no coverage: the priority-value and
  // request-body tables below already cover theirs. It is also the load-bearing guard --
  // it is what keeps a prototype key out of the priorities map -- and neither the CLI
  // (which validates ids before issuing the PUT) nor the dashboard (which can only name
  // accounts it just listed) can reach it, so only a direct request exercises it.
  test.each([
    ["a prototype key", "__proto__"],
    ["the prototype property", "prototype"],
    ["the constructor property", "constructor"],
    ["an id containing a space", "has space"],
    ["an over-long id", "a".repeat(65)],
    ["an empty id", ""],
    ["a non-string id", 123],
    ["a null id", null],
  ] as const)("rejects %s before any write", async (_label, id) => {
    const config = makeConfig();
    seedPoolAccount(config, { id: "work", email: "work@example.test" });

    const resp = await putPriority(config, { id, priority: 1 });

    expect(resp.status).toBe(400);
    expect(await resp.json()).toMatchObject({ error: "Invalid account id format" });
    expect(config.codexAccountPriorities).toBeUndefined();
  });

  // A pin predating any stored order would otherwise outrank it forever: it blocks
  // preemption and caps every eligibility list at its own tier. Setting an order is the
  // newer statement of intent, so it releases the pin rather than losing to it.
  test("setting a selection order releases a pin, whichever account was pinned", async () => {
    const config = makeConfig({ activeCodexAccountPinned: "side" });
    seedPoolAccount(config, { id: "work", email: "work@example.test" });
    seedPoolAccount(config, { id: "side", email: "side@example.test" });

    const resp = await putPriority(config, { id: "work", priority: 1 });

    expect(resp.status).toBe(200);
    expect(config.codexAccountPriorities).toEqual({ work: 1 });
    expect(config.activeCodexAccountPinned).toBeUndefined();
  });

  test("a null priority resets the account and drops an emptied map", async () => {
    const config = makeConfig({ codexAccountPriorities: { work: 2 } });
    seedPoolAccount(config, { id: "work", email: "work@example.test" });

    const resp = await putPriority(config, { id: "work", priority: null });

    expect(resp.status).toBe(200);
    expect(await resp.json()).toMatchObject({ id: "work", priority: 0 });
    expect(config.codexAccountPriorities).toBeUndefined();
  });

  test.each([
    ["a fraction", 1.5],
    ["a numeric string", "2"],
    ["a boolean", true],
    ["an array", []],
    ["an object", {}],
    ["above the range", 101],
    ["below the range", -101],
    // An omitted key, which JSON cannot distinguish from an explicit undefined. Only `null`
    // means reset; a body with no priority at all is a malformed request, not a reset.
    // Deliberately no NaN case: JSON.stringify turns NaN into null, which this route
    // legitimately reads as a reset, so asserting a 400 would assert something unreachable.
    // NaN is covered where it can occur, against parseAccountPriority in
    // tests/codex-integration/codex-pool-rotation.test.ts.
    ["a missing value", undefined],
  ] as const)("rejects %s as a selection order", async (_label, priority) => {
    const config = makeConfig();
    seedPoolAccount(config, { id: "work", email: "work@example.test" });

    const resp = await putPriority(config, { id: "work", priority });

    expect(resp.status).toBe(400);
    // The message too, not just the status: the id guard and the exists check also answer
    // 400/404 here, so a status-only assertion would pass if validation order regressed.
    expect(await resp.json()).toMatchObject({
      error: expect.stringContaining("priority must be null or an integer"),
    });
    expect(config.codexAccountPriorities).toBeUndefined();
  });

  test.each([
    ["a JSON array", "[1]"],
    ["a JSON string", '"work"'],
    ["a bare number", "7"],
    ["JSON null", "null"],
  ] as const)("rejects %s as a request body", async (_label, body) => {
    const resp = await putPriority(makeConfig(), body);
    expect(resp.status).toBe(400);
    expect(await resp.json()).toMatchObject({ error: "body must be an object" });
  });

  test("rejects malformed JSON as a request body", async () => {
    const config = makeConfig();

    const resp = await putPriority(config, "{not json");

    expect(resp.status).toBe(400);
    // A distinct message from the not-an-object case: the parse fails before the shape
    // check, and collapsing the two would hide a body that parsed but was the wrong type.
    expect(await resp.json()).toMatchObject({ error: "Invalid JSON" });
    expect(config.codexAccountPriorities).toBeUndefined();
  });

  test("an unknown account id is a 404 and writes nothing", async () => {
    const config = makeConfig();

    const resp = await putPriority(config, { id: "missing", priority: 1 });

    expect(resp.status).toBe(404);
    expect(config.codexAccountPriorities).toBeUndefined();
  });

  test("selection order is independent of alias, pause, and active selection", async () => {
    const config = makeConfig({ activeCodexAccountId: "work" });
    seedPoolAccount(config, { id: "work", email: "work@example.test" });

    await putPriority(config, { id: "work", priority: 1 });

    expect(config.codexAccountPriorities).toEqual({ work: 1 });
    expect(config.pausedCodexAccountIds).toBeUndefined();
    expect(config.activeCodexAccountId).toBe("work");
    expect(config.codexAccounts?.[0]?.alias).toBeUndefined();
  });

  test("the account list reports selection order, defaulting to zero", async () => {
    globalThis.fetch = (async () => new Response(null, { status: 503 })) as typeof fetch; // Keep synthetic credentials off the quota network path.
    const config = makeConfig({ codexAccountPriorities: { work: 2 } });
    seedPoolAccount(config, { id: "work", email: "work@example.test" });
    seedPoolAccount(config, { id: "side", email: "side@example.test" });

    const accounts = await listCodexAuthAccounts(config);

    expect(accounts.find(a => a.id === "work")?.priority).toBe(2);
    expect(accounts.find(a => a.id === "side")?.priority).toBe(0);
    expect(accounts.find(a => a.isMain)?.priority).toBe(0);
  });


  test("GET /api/codex-auth/active reports an operator pin but not an automatic pick", async () => {
    const config = makeConfig({ activeCodexAccountId: "work" });
    seedPoolAccount(config, { id: "work", email: "work@example.test" });

    const read = async () => {
      const req = new Request("http://localhost/api/codex-auth/active");
      return (await (await handleCodexAuthAPI(req, new URL(req.url), config))!.json()) as { pinned: boolean };
    };
    expect((await read()).pinned).toBe(false);

    const selectReq = new Request("http://localhost/api/codex-auth/active", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ accountId: "work" }),
    });
    await handleCodexAuthAPI(selectReq, new URL(selectReq.url), config);

    expect(config.activeCodexAccountPinned).toBe("work");
    expect((await read()).pinned).toBe(true);
  });

  // Under round-robin the pin caps the tier while the cursor moves inside it, so `pinned`
  // alone cannot tell a surface which card to mark. The id is reported independently.
  test("GET /api/codex-auth/active names the pinned account even when it is not active", async () => {
    const config = makeConfig({ activeCodexAccountId: "side", activeCodexAccountPinned: "work" });
    seedPoolAccount(config, { id: "work", email: "work@example.test" });
    seedPoolAccount(config, { id: "side", email: "side@example.test" });

    const req = new Request("http://localhost/api/codex-auth/active");
    const data = await (await handleCodexAuthAPI(req, new URL(req.url), config))!.json() as
      { pinned: boolean; pinnedAccountId: string | null };

    expect(data.pinned).toBe(false);
    expect(data.pinnedAccountId).toBe("work");
  });

  // A null id clears the selection rather than making one, so it must not leave a pin
  // behind. Pinning the __main__ fallback would produce a pin no effective active
  // account matches: GET reports pinned:false while selectPriorityTier still honours it
  // as a floor, silently capping the pool at the main account's tier — the exact
  // inverse of ordering main last, with no surface that shows or clears it.
  test("clearing the active account releases the pin instead of pinning main", async () => {
    const config = makeConfig({
      activeCodexAccountId: "work",
      codexAccountPriorities: { [MAIN_CODEX_ACCOUNT_ID]: -2 },
    });
    seedPoolAccount(config, { id: "work", email: "work@example.test" });

    const select = new Request("http://localhost/api/codex-auth/active", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ accountId: "work" }),
    });
    await handleCodexAuthAPI(select, new URL(select.url), config);
    expect(config.activeCodexAccountPinned).toBe("work");

    const clear = new Request("http://localhost/api/codex-auth/active", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ accountId: null }),
    });
    const resp = await handleCodexAuthAPI(clear, new URL(clear.url), config);

    expect(resp!.status).toBe(200);
    expect(config.activeCodexAccountId).toBeUndefined();
    expect(config.activeCodexAccountPinned).toBeUndefined();
    const req = new Request("http://localhost/api/codex-auth/active");
    expect(await (await handleCodexAuthAPI(req, new URL(req.url), config))!.json())
      .toMatchObject({ pinned: false });
  });

  test("PUT /api/codex-auth/accounts/pause-exhausted pauses only freshly confirmed exhausted accounts", async () => {
    const config = makeConfig({
      codexAccounts: [
        { id: "exhausted", email: "exhausted@example.test", plan: "plus", isMain: false },
        { id: "available", email: "available@example.test", plan: "plus", isMain: false },
        { id: "free-weekly-only", email: "free@example.test", plan: "free", isMain: false },
        { id: "upgraded-plus", email: "upgraded@example.test", plan: "free", isMain: false },
        { id: "stale-unknown", email: "stale@example.test", plan: "plus", isMain: false },
        { id: "already-paused", email: "paused@example.test", plan: "plus", isMain: false },
      ],
      activeCodexAccountId: "exhausted",
      pausedCodexAccountIds: ["already-paused"],
    });
    for (const account of config.codexAccounts ?? []) {
      saveCodexAccountCredential(account.id, {
        accessToken: `access-${account.id}`,
        refreshToken: `refresh-${account.id}`,
        expiresAt: Date.now() + 5 * 60_000,
        chatgptAccountId: account.id,
      });
    }
    updateAccountQuota("stale-unknown", 100);
    expect(resolveCodexAccountForThread("bulk-pause-thread", config)).toBe("exhausted");

    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const accountId = new Headers(init?.headers).get("ChatGPT-Account-Id");
      if (accountId === "stale-unknown") return new Response(null, { status: 502 });
      const weekly = accountId === "exhausted" || accountId === "already-paused" || accountId === "free-weekly-only" || accountId === "upgraded-plus"
        ? 100
        : 72;
      const monthly = accountId === "free-weekly-only" || accountId === "upgraded-plus" ? 20 : 40;
      return Response.json({
        plan_type: accountId === "free-weekly-only" ? "free" : "plus",
        rate_limit: {
          primary_window: { used_percent: weekly, limit_window_seconds: 7 * 24 * 60 * 60 },
          tertiary_window: { used_percent: monthly, limit_window_seconds: 30 * 24 * 60 * 60 },
        },
      });
    }) as typeof fetch;

    const req = new Request("http://localhost/api/codex-auth/accounts/pause-exhausted", { method: "PUT" });
    const resp = await handleCodexAuthAPI(req, new URL(req.url), config);

    expect(resp!.status).toBe(200);
    expect(await resp!.json()).toMatchObject({
      pausedAccountIds: ["exhausted", "upgraded-plus"],
      pausedCount: 2,
      activeCodexAccountId: "free-weekly-only",
      checkedAccountCount: 5,
      failedAccountCount: 1,
      complete: false,
      appliesImmediately: true,
    });
    expect(config.pausedCodexAccountIds).toEqual(["already-paused", "exhausted", "upgraded-plus"]);
    expect(config.activeCodexAccountId).toBe("free-weekly-only");
    expect(resolveCodexAccountForThread("bulk-pause-thread", config)).toBe("free-weekly-only");
  });

  test("bulk pause preserves spendable-credit accounts at 100% but pauses empty and reset-only accounts", async () => {
    const config = makeConfig({ activeCodexAccountId: "paid", creditCodexAccountIds: ["paid"] });
    for (const id of ["paid", "paid-off", "empty", "reset-only"]) {
      seedPoolAccount(config, { id, email: `${id}@example.test`, plan: "pro", chatgptAccountId: id });
    }
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const id = new Headers(init?.headers).get("ChatGPT-Account-Id");
      return Response.json({
        plan_type: "pro",
        rate_limit: { allowed: (id === "paid" || id === "paid-off"), primary_window: { used_percent: 100, limit_window_seconds: 604800 } },
        rate_limit_reset_credits: { available_count: id === "reset-only" ? 3 : 0 },
        credits: { has_credits: (id === "paid" || id === "paid-off"), unlimited: false, balance: (id === "paid" || id === "paid-off") ? "42.5" : "0" },
      });
    }) as typeof fetch;
    const req = new Request("http://localhost/api/codex-auth/accounts/pause-exhausted", { method: "PUT" });
    const resp = await handleCodexAuthAPI(req, new URL(req.url), config);
    expect(resp!.status).toBe(200);
    expect(await resp!.json()).toMatchObject({ pausedAccountIds: ["paid-off", "empty", "reset-only"], pausedCount: 3 });
    expect(config.pausedCodexAccountIds).toEqual(["paid-off", "empty", "reset-only"]);
    expect(config.activeCodexAccountId).toBe("paid");
  });

  test("bulk pause preserves a known Free main plan when WHAM omits plan_type", async () => {
    writeFileSync(join(TEST_CODEX_HOME, "auth.json"), JSON.stringify({
      tokens: { access_token: "main-access", account_id: "main-account" },
    }));
    let call = 0;
    globalThis.fetch = (async () => {
      call += 1;
      return Response.json({
        email: "main@example.test",
        ...(call === 1 ? { plan_type: "free" } : {}),
        rate_limit: {
          primary_window: { used_percent: call === 1 ? 10 : 100, limit_window_seconds: 7 * 24 * 60 * 60 },
          tertiary_window: { used_percent: 20, limit_window_seconds: 30 * 24 * 60 * 60 },
        },
      });
    }) as typeof fetch;
    const config = makeConfig();

    const prime = new Request("http://localhost/api/codex-auth/accounts?refresh=1");
    expect((await handleCodexAuthAPI(prime, new URL(prime.url), config))!.status).toBe(200);
    const req = new Request("http://localhost/api/codex-auth/accounts/pause-exhausted", { method: "PUT" });
    const resp = await handleCodexAuthAPI(req, new URL(req.url), config);

    expect(resp!.status).toBe(200);
    expect(await resp!.json()).toMatchObject({
      pausedAccountIds: [],
      pausedCount: 0,
      checkedAccountCount: 1,
      failedAccountCount: 0,
    });
    expect(config.pausedCodexAccountIds).toBeUndefined();
  });

  test("bulk pause fails closed when the main quota plan cannot be established", async () => {
    writeFileSync(join(TEST_CODEX_HOME, "auth.json"), JSON.stringify({
      tokens: { access_token: "main-access", account_id: "main-account" },
    }));
    globalThis.fetch = (async () => Response.json({
      email: "main@example.test",
      rate_limit: {
        primary_window: { used_percent: 100, limit_window_seconds: 7 * 24 * 60 * 60 },
        tertiary_window: { used_percent: 20, limit_window_seconds: 30 * 24 * 60 * 60 },
      },
    })) as typeof fetch;
    const config = makeConfig();
    const req = new Request("http://localhost/api/codex-auth/accounts/pause-exhausted", { method: "PUT" });
    const resp = await handleCodexAuthAPI(req, new URL(req.url), config);

    expect(resp!.status).toBe(502);
    expect(await resp!.json()).toMatchObject({ ok: false, checkedAccountCount: 0, failedAccountCount: 1 });
    expect(config.pausedCodexAccountIds).toBeUndefined();
  });

  test("bulk pause reports an error when every quota refresh fails", async () => {
    const config = makeConfig({
      codexAccounts: [{ id: "offline", email: "offline@example.test", plan: "plus", isMain: false }],
    });
    saveCodexAccountCredential("offline", {
      accessToken: "offline-access",
      refreshToken: "offline-refresh",
      expiresAt: Date.now() + 5 * 60_000,
      chatgptAccountId: "offline",
    });
    globalThis.fetch = (async () => new Response(null, { status: 502 })) as typeof fetch;
    const req = new Request("http://localhost/api/codex-auth/accounts/pause-exhausted", { method: "PUT" });
    const resp = await handleCodexAuthAPI(req, new URL(req.url), config);

    expect(resp!.status).toBe(502);
    expect(await resp!.json()).toMatchObject({ ok: false, checkedAccountCount: 0, failedAccountCount: 1 });
    expect(config.pausedCodexAccountIds).toBeUndefined();
  });

  test("repeated main bulk-pause reads honor failed-query pacing under a shared claim", async () => {
    writeFileSync(join(TEST_CODEX_HOME, "auth.json"), JSON.stringify({
      tokens: { access_token: "bulk-main-access", account_id: "bulk-main-account" },
    }));
    const config = makeConfig({ providers: { openai: {
      adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex",
      authMode: "forward", codexAccountMode: "pool",
    } } });
    let calls = 0;
    globalThis.fetch = (async () => { calls++; return new Response(null, { status: 503 }); }) as typeof fetch;
    for (let attempt = 0; attempt < 2; attempt++) {
      const req = new Request("http://localhost/api/codex-auth/accounts/pause-exhausted", { method: "PUT" });
      expect((await handleCodexAuthAPI(req, new URL(req.url), config))?.status).toBe(502);
    }
    expect(calls).toBe(1);
  });

  test("bulk pause discards an exhausted result after the account is deleted and recreated", async () => {
    const config = makeConfig({
      codexAccounts: [{ id: "reused", email: "old@example.test", plan: "plus", isMain: false }],
    });
    saveCodexAccountCredential("reused", {
      accessToken: "old-access",
      refreshToken: "old-refresh",
      expiresAt: Date.now() + 5 * 60_000,
      chatgptAccountId: "old-account",
    });
    let releaseFetch!: () => void;
    let markFetchStarted!: () => void;
    const fetchStarted = new Promise<void>(resolve => { markFetchStarted = resolve; });
    const fetchGate = new Promise<void>(resolve => { releaseFetch = resolve; });
    globalThis.fetch = (async () => {
      markFetchStarted();
      await fetchGate;
      return Response.json({
        plan_type: "plus",
        rate_limit: { primary_window: { used_percent: 100 } },
      });
    }) as typeof fetch;

    const bulkReq = new Request("http://localhost/api/codex-auth/accounts/pause-exhausted", { method: "PUT" });
    const bulkPromise = handleCodexAuthAPI(bulkReq, new URL(bulkReq.url), config);
    await fetchStarted;
    const deleteReq = new Request("http://localhost/api/codex-auth/accounts?id=reused", { method: "DELETE" });
    expect((await handleCodexAuthAPI(deleteReq, new URL(deleteReq.url), config))!.status).toBe(200);
    config.codexAccounts = [{ id: "reused", email: "new@example.test", plan: "plus", isMain: false }];
    saveCodexAccountCredential("reused", {
      accessToken: "new-access",
      refreshToken: "new-refresh",
      expiresAt: Date.now() + 5 * 60_000,
      chatgptAccountId: "new-account",
    });
    releaseFetch();
    const resp = await bulkPromise;

    expect(resp!.status).toBe(502);
    expect(config.pausedCodexAccountIds).toBeUndefined();
    expect(getAccountQuota("reused")).toBeNull();
  });

  test("PUT /api/codex-auth/accounts/pause-exhausted includes a freshly exhausted main account", async () => {
    writeFileSync(join(TEST_CODEX_HOME, "auth.json"), JSON.stringify({
      tokens: { access_token: "main-access", account_id: "main-account" },
    }));
    globalThis.fetch = (async () => Response.json({
      email: "main@example.test",
      plan_type: "plus",
      rate_limit: { primary_window: { used_percent: 100 } },
    })) as typeof fetch;
    const config = makeConfig();
    const req = new Request("http://localhost/api/codex-auth/accounts/pause-exhausted", { method: "PUT" });
    const resp = await handleCodexAuthAPI(req, new URL(req.url), config);

    expect(await resp!.json()).toMatchObject({
      pausedAccountIds: [MAIN_CODEX_ACCOUNT_ID],
      pausedCount: 1,
    });
    expect(config.pausedCodexAccountIds).toEqual([MAIN_CODEX_ACCOUNT_ID]);
  });

  test("resuming restores eligibility and manual activation rejects paused accounts", async () => {
    const config = makeConfig({
      codexAccounts: [{ id: "work", email: "work@example.test", isMain: false }],
      pausedCodexAccountIds: ["work", MAIN_CODEX_ACCOUNT_ID],
    });
    const activateReq = new Request("http://localhost/api/codex-auth/active", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ accountId: "work" }),
    });
    const activateResp = await handleCodexAuthAPI(activateReq, new URL(activateReq.url), config);
    expect(activateResp!.status).toBe(409);
    expect(config.activeCodexAccountId).toBeUndefined();

    const resumeReq = new Request("http://localhost/api/codex-auth/accounts/pause", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: "work", paused: false }),
    });
    const resumeResp = await handleCodexAuthAPI(resumeReq, new URL(resumeReq.url), config);

    expect(resumeResp!.status).toBe(200);
    expect(config.pausedCodexAccountIds).toEqual([MAIN_CODEX_ACCOUNT_ID]);
  });

  test("account list exposes persisted pause state for main and added accounts", async () => {
    const config = makeConfig({
      codexAccounts: [{ id: "work", email: "work@example.test", isMain: false }],
      pausedCodexAccountIds: [MAIN_CODEX_ACCOUNT_ID, "work"],
    });
    const req = new Request("http://localhost/api/codex-auth/accounts");
    const resp = await handleCodexAuthAPI(req, new URL(req.url), config);
    const data = await resp!.json() as { accounts: Array<{ id: string; paused: boolean }> };

    expect(data.accounts.find(account => account.id === MAIN_CODEX_ACCOUNT_ID)?.paused).toBe(true);
    expect(data.accounts.find(account => account.id === "work")?.paused).toBe(true);
  });

  test("PUT /api/codex-auth/accounts/alias changes display metadata only", async () => {
    const config = makeConfig({
      codexAccounts: [{ id: "work", email: "work@example.test", plan: "plus", isMain: false }],
      activeCodexAccountId: "work",
    });
    const req = new Request("http://localhost/api/codex-auth/accounts/alias", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: "work", alias: "Work Plus" }),
    });
    const resp = await handleCodexAuthAPI(req, new URL(req.url), config);
    expect(resp!.status).toBe(200);
    expect(config.codexAccounts?.[0]?.alias).toBe("Work Plus");
    expect(config.codexAccounts?.[0]?.id).toBe("work");
    expect(config.activeCodexAccountId).toBe("work");
  });

  test("PUT /api/codex-auth/accounts/alias preserves the dedicated main-account error", async () => {
    const req = new Request("http://localhost/api/codex-auth/accounts/alias", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: MAIN_CODEX_ACCOUNT_ID, alias: "Desktop" }),
    });
    const resp = await handleCodexAuthAPI(req, new URL(req.url), makeConfig());
    expect(resp!.status).toBe(400);
    expect(await resp!.json()).toMatchObject({ error: "Main Codex account alias is not configurable" });
  });

});
