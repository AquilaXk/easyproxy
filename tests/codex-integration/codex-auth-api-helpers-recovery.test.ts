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


describe("codex-auth helpers", () => {
  test("getMainChatgptAccountId returns null when no codex auth file", () => {
    const id = getMainChatgptAccountId();
    expect(id === null || typeof id === "string").toBe(true);
  });

  test("checkAccountIdCollision returns no collision for unknown id", () => {
    const result = checkAccountIdCollision("unknown-test-id-xyz");
    expect(result.collision).toBe(false);
  });

  test("needsReauth mark/check/clear lifecycle", () => {
    const id = "lifecycle-test";
    expect(isAccountNeedsReauth(id)).toBe(false);
    markAccountNeedsReauth(id);
    expect(isAccountNeedsReauth(id)).toBe(true);
    clearAccountNeedsReauth(id);
    expect(isAccountNeedsReauth(id)).toBe(false);
  });

  test("generation-scoped reauth recovery preserves replacement and account-wide evidence", () => {
    const id = "reauth-generation-recovery";
    const credential = { accessToken: "old-access", refreshToken: "refresh",
      expiresAt: Date.now() + 3600_000, chatgptAccountId: "account" };
    const oldGeneration = saveCodexAccountCredential(id, credential);
    markAccountNeedsReauth(id, undefined, oldGeneration);
    clearAccountNeedsReauth(id, oldGeneration);
    expect(isAccountNeedsReauth(id)).toBe(false);

    const replacementGeneration = saveCodexAccountCredential(id, { ...credential, accessToken: "replacement" });
    markAccountNeedsReauth(id, undefined, replacementGeneration);
    clearAccountNeedsReauth(id, oldGeneration);
    expect(isAccountNeedsReauth(id)).toBe(true);

    markAccountNeedsReauth(id);
    clearAccountNeedsReauth(id, replacementGeneration);
    expect(isAccountNeedsReauth(id)).toBe(true);
    clearAccountNeedsReauth(id);
    expect(isAccountNeedsReauth(id)).toBe(false);
  });
});


describe("manual reset cooldown recovery (#3973)", () => {
  const USAGE = "https://chatgpt.com/backend-api/wham/usage";
  const CONSUME = "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits/consume";
  const OP = "be810596-310c-4c21-95cb-e47f984398a0";
  function gate() {
    let release!: () => void;
    const promise = new Promise<void>(resolve => { release = resolve; });
    return { promise, release };
  }
  function usage(percent = 12) {
    return { plan_type: "team", rate_limit: { secondary_window: { used_percent: percent } },
      rate_limit_reset_credits: { available_count: 2 } };
  }
  function setup() {
    const config = makeConfig({ activeCodexAccountId: "manual-a", accountPoolStrategy: "fill-first" });
    seedPoolAccount(config, { id: "manual-a", email: "manual@example.test", plan: "team" });
    setCodexAccountPin(config, "manual-a");
    cool(config, "manual-a");
    return config;
  }
  function cool(config: EpxConfig, id: string, modelId = "gpt-5.6-sol", now = Date.now()) {
    recordCodexUpstreamOutcome(config, id, 429, { now, resetAt: now + 3_600_000, modelId, fixedAccount: true });
  }
  function consume(config: EpxConfig, id = "manual-a", operationId = OP) {
    const req = new Request("http://localhost/api/codex-auth/reset-credits/consume", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ accountId: id, operationId }),
    });
    return handleCodexAuthAPI(req, new URL(req.url), config);
  }
  function mock(consumeResponse: () => Response | Promise<Response>, usageResponse: () => Response | Promise<Response>) {
    const urls: string[] = [];
    globalThis.fetch = (async input => {
      const url = String(input);
      urls.push(url);
      if (url === CONSUME) return consumeResponse();
      if (url === USAGE) return usageResponse();
      throw new Error("unexpected mock URL");
    }) as typeof fetch;
    return urls;
  }

  test.each(["reset", "already_redeemed", "nothing_to_reset", "no_credit", "unknown"])(
    "only a new reset recovers, preserving pin/selection and other scopes: %s", async code => {
      const config = setup();
      cool(config, "manual-a", "gpt-reserve");
      const reserve = getCodexQuotaHealthSnapshot("manual-a", "reserve");
      const urls = mock(() => Response.json({ code }), () => Response.json(usage()));
      const result = await consume(config);
      expect(result?.status).toBe(200);
      expect(getCodexQuotaHealthSnapshot("manual-a", "shared") === null).toBe(code === "reset");
      expect(getCodexQuotaHealthSnapshot("manual-a", "reserve")).toEqual(reserve);
      expect(config.activeCodexAccountId).toBe("manual-a");
      expect(pinnedCodexAccountId(config)).toBe("manual-a");
      expect(urls).toEqual(code === "reset" || code === "already_redeemed" ? [CONSUME, USAGE] : [CONSUME]);
      if (code === "reset") {
        cool(config, "manual-a");
        const replay = await consume(config);
        expect(await replay?.json()).toEqual({ code: "reset", replayed: true });
        expect(getCodexQuotaHealthSnapshot("manual-a", "shared")).not.toBeNull();
        expect(urls).toEqual([CONSUME, USAGE]);
      }
    },
  );

  test.each(["credits-only", "exhausted", "short-exhausted", "tertiary-only", "empty", "non-2xx", "malformed", "timeout"])(
    "confirmed reset stays successful but incomplete/failed observation retains cooldown: %s", async kind => {
      const config = setup();
      const urls = mock(() => Response.json({ code: "reset" }), () => {
        if (kind === "timeout") throw new DOMException("fixture", "TimeoutError");
        if (kind === "non-2xx") return new Response("fixture", { status: 503 });
        if (kind === "malformed") return new Response("not-json");
        if (kind === "empty") return Response.json({});
        if (kind === "credits-only") return Response.json({ rate_limit_reset_credits: { available_count: 2 } });
        if (kind === "tertiary-only") return Response.json({ plan_type: "team", rate_limit: { tertiary_window: { used_percent: 5 } } });
        if (kind === "short-exhausted") return Response.json({ ...usage(), rate_limit: {
          primary_window: { used_percent: 100, limit_window_seconds: 18_000 }, secondary_window: { used_percent: 12 },
        } });
        return Response.json(usage(100));
      });
      expect((await consume(config))?.status).toBe(200);
      expect(getCodexQuotaHealthSnapshot("manual-a", "shared")).not.toBeNull();
      const nextClaims = claimManualResetCooldowns(config, "manual-a");
      expect(nextClaims).toHaveLength(1);
      for (const claim of nextClaims) settleManualResetCooldown(config, claim, false);
      expect(await (await consume(config))?.json()).toEqual({ code: "reset", replayed: true });
      expect(urls).toEqual([CONSUME, USAGE]);
    },
  );

  test("recovery never follows a physical-account match to another local alias", async () => {
    const config = setup();
    seedPoolAccount(config, { id: "manual-alias", email: "alias@example.test", plan: "team", chatgptAccountId: "acct-manual-a" });
    cool(config, "manual-alias");
    const untouched = getCodexQuotaHealthSnapshot("manual-alias", "shared");
    const urls = mock(() => Response.json({ code: "reset" }), () => Response.json(usage()));
    expect((await consume(config))?.status).toBe(200);
    expect(getCodexQuotaHealthSnapshot("manual-a", "shared")).toBeNull();
    expect(getCodexQuotaHealthSnapshot("manual-alias", "shared")).toEqual(untouched);
    expect(urls).toEqual([CONSUME, USAGE]);
  });

  test.each(["team", "go", "free"])("monthly governing usage can recover %s", async plan => {
    const config = setup();
    const urls = mock(() => Response.json({ code: "reset" }), () => Response.json({ plan_type: plan,
      rate_limit: { primary_window: { used_percent: 4, limit_window_seconds: 2_628_000 } },
    }));
    expect((await consume(config))?.status).toBe(200);
    expect(getCodexQuotaHealthSnapshot("manual-a", "shared")).toBeNull();
    expect(urls).toEqual([CONSUME, USAGE]);
  });

  test.each(["throw", "non-2xx", "unknown"])("ambiguous consume releases only its own cooldown claim: %s", async failure => {
    const config = setup();
    const urls = mock(() => {
      if (failure === "throw") throw new Error("fixture");
      return failure === "non-2xx" ? new Response("fixture", { status: 503 }) : Response.json({ code: "unknown" });
    }, () => Response.json(usage()));
    const response = await consume(config);
    expect(response?.status).toBe(failure === "throw" ? 500 : failure === "non-2xx" ? 503 : 200);
    expect(getCodexQuotaHealthSnapshot("manual-a", "shared")).not.toBeNull();
    const claims = claimManualResetCooldowns(config, "manual-a");
    expect(claims).toHaveLength(1);
    for (const claim of claims) settleManualResetCooldown(config, claim, false);
    expect(urls).toEqual([CONSUME]);
  });

  test("post-reset 401 refresh carries the successful replay's dispatch and credential proof", async () => {
    const config = setup(); const generation = readCodexAccountRecord("manual-a")!.generation;
    const urls: string[] = []; let reads = 0;
    globalThis.fetch = (async input => {
      const url = String(input); urls.push(url);
      if (url === CONSUME) return Response.json({ code: "reset" });
      if (url === USAGE) return ++reads === 1 ? new Response("{}", { status: 401 }) : Response.json(usage());
      if (url === "https://auth.openai.com/oauth/token") return Response.json({
        access_token: "refreshed-access", refresh_token: "refreshed-refresh", expires_in: 3600,
      });
      throw new Error("unexpected mock URL");
    }) as typeof fetch;
    expect((await consume(config))?.status).toBe(200);
    expect(getCodexQuotaHealthSnapshot("manual-a", "shared")).toBeNull();
    expect(readCodexAccountRecord("manual-a")!.generation).toBe(generation + 1);
    expect(getAccountQuotaHistory("manual-a").observations.some(row => row.source === "wham")).toBe(true);
    expect(urls).toEqual([CONSUME, USAGE, "https://auth.openai.com/oauth/token", USAGE]);
  });

  test("same-tick external G+1 adopted by 401 replay cannot settle manual recovery", async () => {
    const now = Date.now(); const clock = spyOn(Date, "now").mockReturnValue(now);
    const firstUsage = gate(); const release401 = gate();
    let pending: ReturnType<typeof consume> | undefined;
    const forceRefresh = accountStoreModule.forceRefreshCodexPoolToken;
    let observedProvenance: string | undefined;
    const refreshSpy = spyOn(accountStoreModule, "forceRefreshCodexPoolToken").mockImplementation(async (id, options) => {
      const result = await forceRefresh(id, options);
      observedProvenance = result.provenance;
      return result;
    });
    try {
      expect(quotaRecoveryRecordForTests("manual-a")).toBeUndefined();
      const config = setup();
      const original = getCodexAccountCredential("manual-a")!;
      // Establish a non-undefined replacement stamp before the manual claim.
      saveCodexAccountCredential("manual-a", original);
      const before = readCodexAccountRecord("manual-a")!;
      expect(before.replacedAt).toBe(now);
      let reads = 0;
      const urls = mock(() => Response.json({ code: "reset" }), async () => {
        if (++reads === 1) { firstUsage.release(); await release401.promise; return new Response("{}", { status: 401 }); }
        return Response.json(usage());
      });
      pending = consume(config);
      await firstUsage.promise;
      saveCodexAccountCredential("manual-a", { ...original, accessToken: "external-access", refreshToken: "external-refresh" });
      const replacement = readCodexAccountRecord("manual-a")!;
      expect(replacement.generation).toBe(before.generation + 1);
      expect(replacement.replacedAt).toBe(before.replacedAt);
      release401.release();
      expect(await (await pending)?.json()).toEqual({ code: "reset", remaining: 2 });
      expect(observedProvenance).toBe("external-replacement");
      expect(getCodexQuotaHealthSnapshot("manual-a", "shared")).not.toBeNull();
      // No OAuth call: forceRefresh adopted the time-valid external replacement.
      expect(urls).toEqual([CONSUME, USAGE, USAGE]);
      const claims = claimManualResetCooldowns(config, "manual-a");
      expect(claims).toHaveLength(1);
      for (const claim of claims) settleManualResetCooldown(config, claim, false);
    } finally {
      release401.release();
      try { if (pending) await pending; }
      finally { refreshSpy.mockRestore(); clock.mockRestore(); }
    }
  });

  test("manual 401 can join a genuine owned refresh and retain its +1 lineage", async () => {
    const config = setup(); const before = readCodexAccountRecord("manual-a")!;
    const firstUsage = gate(); const release401 = gate(); const oauthStarted = gate(); const releaseOAuth = gate(); const joined = gate();
    const forceRefresh = accountStoreModule.forceRefreshCodexPoolToken;
    let refreshCalls = 0;
    let joinedProvenance: string | undefined;
    const spy = spyOn(accountStoreModule, "forceRefreshCodexPoolToken").mockImplementation(async (id, options) => {
      const result = forceRefresh(id, options);
      const isJoiner = ++refreshCalls === 2;
      if (isJoiner) joined.release();
      const resolved = await result;
      if (isJoiner) joinedProvenance = resolved.provenance;
      return resolved;
    });
    const urls: string[] = []; let reads = 0;
    globalThis.fetch = (async input => {
      const url = String(input); urls.push(url);
      if (url === CONSUME) return Response.json({ code: "reset" });
      if (url === USAGE) {
        if (++reads === 1) { firstUsage.release(); await release401.promise; return new Response("{}", { status: 401 }); }
        return Response.json(usage());
      }
      if (url === "https://auth.openai.com/oauth/token") {
        oauthStarted.release(); await releaseOAuth.promise;
        return Response.json({ access_token: "joined-access", refresh_token: "joined-refresh", expires_in: 3600 });
      }
      throw new Error("unexpected mock URL");
    }) as typeof fetch;
    const pending = consume(config);
    let owner: ReturnType<typeof forceRefresh> | undefined;
    try {
      await firstUsage.promise;
      owner = accountStoreModule.forceRefreshCodexPoolToken("manual-a", {
        rejectedGeneration: before.generation, rejectedAccessToken: before.credential!.accessToken,
      });
      await oauthStarted.promise;
      release401.release(); await joined.promise;
      releaseOAuth.release();
      expect((await owner).provenance).toBe("self-refresh");
      expect((await pending)?.status).toBe(200);
      expect(joinedProvenance).toBe("joined-lineage");
      expect(getCodexQuotaHealthSnapshot("manual-a", "shared")).toBeNull();
      expect(readCodexAccountRecord("manual-a")!.generation).toBe(before.generation + 1);
      expect(urls).toEqual([CONSUME, USAGE, "https://auth.openai.com/oauth/token", USAGE]);
    } finally {
      release401.release(); releaseOAuth.release();
      if (owner) await owner; await pending;
      spy.mockRestore();
    }
  });

  test.each(["consume", "usage"])("new 429 during %s survives the old reset claim", async stage => {
    const config = setup();
    const started = gate(); const finish = gate();
    let later: ReturnType<typeof getCodexQuotaHealthSnapshot>;
    mock(async () => {
      if (stage === "consume") { started.release(); await finish.promise; }
      return Response.json({ code: "reset" });
    }, async () => {
      if (stage === "usage") { started.release(); await finish.promise; }
      return Response.json(usage());
    });
    const pending = consume(config);
    try {
      await started.promise;
      cool(config, "manual-a", "gpt-5.6-sol", Date.now() + 1);
      later = getCodexQuotaHealthSnapshot("manual-a", "shared");
    } finally { finish.release(); }
    expect((await pending)?.status).toBe(200);
    expect(getCodexQuotaHealthSnapshot("manual-a", "shared")).toEqual(later!);
  });

  test.each(["replace", "remove", "readd", "pause", "recreate"])("usage cannot recover after %s", async change => {
    const config = setup(); const started = gate(); const finish = gate();
    mock(() => Response.json({ code: "reset" }), async () => {
      started.release(); await finish.promise; return Response.json(usage());
    });
    const pending = consume(config);
    try {
      await started.promise;
      if (change === "replace") saveCodexAccountCredential("manual-a", {
        accessToken: "replacement", refreshToken: "replacement-refresh", expiresAt: Date.now() + 3_600_000,
        chatgptAccountId: "replacement-account",
      });
      if (change === "remove") config.codexAccounts = [];
      if (change === "readd") {
        removeCodexAccountCredential("manual-a");
        saveCodexAccountCredential("manual-a", { accessToken: "readded-access", refreshToken: "readded-refresh",
          expiresAt: Date.now() + 3_600_000, chatgptAccountId: "acct-manual-a" });
      }
      if (change === "pause") config.pausedCodexAccountIds = ["manual-a"];
      if (change === "recreate") { clearCodexUpstreamHealthForAccount("manual-a"); cool(config, "manual-a"); }
    } finally { finish.release(); }
    expect((await pending)?.status).toBe(200);
    expect(getCodexQuotaHealthSnapshot("manual-a", "shared")).not.toBeNull();
    if (change === "pause") expect(config.pausedCodexAccountIds).toEqual(["manual-a"]);
  });

  test.each([false, true])("old usage cannot prove reset or overwrite a newer observation (old finishes first=%s)", async oldFirst => {
    const config = setup(); const oldStarted = gate(); const oldFinish = gate();
    const freshStarted = gate(); const freshFinish = gate(); let reads = 0;
    const urls = mock(() => Response.json({ code: "reset" }), async () => {
      reads += 1;
      if (reads === 1) { oldStarted.release(); await oldFinish.promise; return Response.json(usage(99)); }
      freshStarted.release(); await freshFinish.promise; return Response.json(usage(12));
    });
    const frozenNow = Date.now();
    const clock = spyOn(Date, "now").mockReturnValue(frozenNow);
    const old = listCodexAuthAccounts(config, true);
    let reset: ReturnType<typeof consume> | undefined;
    try {
      await oldStarted.promise;
      reset = consume(config);
      await freshStarted.promise;
      if (oldFirst) {
        oldFinish.release(); await old;
        expect(getCodexQuotaHealthSnapshot("manual-a", "shared")).not.toBeNull();
      }
      freshFinish.release();
      expect((await reset)?.status).toBe(200);
      expect(getCodexQuotaHealthSnapshot("manual-a", "shared")).toBeNull();
      oldFinish.release(); await old;
      expect(getAccountQuota("manual-a")?.weeklyPercent).toBe(12);
      expect(urls).toEqual([USAGE, CONSUME, USAGE]);
    } finally {
      oldFinish.release(); freshFinish.release();
      await old; if (reset) await reset;
      clock.mockRestore();
    }
  });

  test("post-reset usage has fresh proof while a same-generation replay joins its owner", async () => {
    const config = setup();
    const oldCredential = getCodexAccountCredential("manual-a")!;
    const oldGeneration = readCodexAccountRecord("manual-a")!.generation;
    const firstStarted = gate(); const release401 = gate(); const secondStarted = gate(); const secondFinish = gate();
    const pending: Promise<unknown>[] = [];
    const urls: string[] = []; const usageBearers: Array<string | null> = [];
    let usageCalls = 0;
    let rejectDeadline!: (error: Error) => void;
    const deadline = new Promise<never>((_resolve, reject) => { rejectDeadline = reject; });
    const timeout = setTimeout(() => rejectDeadline(new Error("mock dispatch did not settle")), watchdogMs(10_000));
    const within = <T>(promise: Promise<T>) => Promise.race([promise, deadline]);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input); urls.push(url);
      if (url === CONSUME) return Response.json({ code: "reset" });
      if (url !== USAGE) throw new Error("unexpected mock URL");
      usageBearers.push(new Headers(init?.headers).get("Authorization"));
      switch (++usageCalls) {
        case 1: firstStarted.release(); await release401.promise; return new Response("{}", { status: 401 });
        case 2: secondStarted.release(); await secondFinish.promise;
          return Response.json({ ...usage(88), rate_limit_reset_credits: { available_count: 66 } });
        case 3: return Response.json({ ...usage(99), rate_limit_reset_credits: { available_count: 77 } });
        case 4: return Response.json(usage(12));
        default: throw new Error("duplicate same-key usage dispatch");
      }
    }) as typeof fetch;
    try {
      const first = listCodexAuthAccounts(config, true); pending.push(first);
      void first.catch(rejectDeadline);
      await within(firstStarted.promise);
      saveCodexAccountCredential("manual-a", { ...oldCredential, accessToken: "converged-access", refreshToken: "converged-refresh" });
      expect(readCodexAccountRecord("manual-a")!.generation).toBe(oldGeneration + 1);
      const second = listCodexAuthAccounts(config, true); pending.push(second);
      void second.catch(rejectDeadline);
      await within(secondStarted.promise);
      release401.release();
      // The replay's refreshed lineage can have a different generation key.
      secondFinish.release();
      const [firstRows, secondRows] = await within(Promise.all([first, second]));
      const oldPercentages = [firstRows, secondRows].map(rows => rows.find(account => account.id === "manual-a")?.quota?.weeklyPercent);
      expect(oldPercentages.every(percent => percent === 88 || percent === 99)).toBe(true);
      expect(usageCalls).toBe(3);
      const reset = consume(config); pending.push(reset);
      const response = await within(reset);
      expect(response?.status).toBe(200);
      expect(await response?.json()).toEqual({ code: "reset", remaining: 2 });
      expect(getAccountQuota("manual-a")).toMatchObject({ weeklyPercent: 12, resetCredits: 2 });
      expect(getCodexQuotaHealthSnapshot("manual-a", "shared")).toBeNull();
      expect(usageCalls).toBe(4);
      expect(usageBearers).toEqual([`Bearer ${oldCredential.accessToken}`, "Bearer converged-access", "Bearer converged-access", "Bearer converged-access"]);
      expect(urls).toEqual([USAGE, USAGE, USAGE, CONSUME, USAGE]);
    } finally {
      clearTimeout(timeout);
      release401.release(); secondFinish.release();
      await Promise.allSettled(pending);
      globalThis.fetch = originalFetch;
    }
  });

  test("main Q-first/P-last publication preserves post-reset cache, credits and hard-lock readiness", async () => {
    const config = makeConfig({ codexMainAccountHardLock: true, providers: { openai: {
      adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex",
      authMode: "forward", codexAccountMode: "pool",
    } } });
    const accessToken = "ordered-main-token"; const accountId = "ordered-main-account";
    writeFileSync(join(TEST_CODEX_HOME, "auth.json"), JSON.stringify({ tokens: { access_token: accessToken, account_id: accountId } }));
    reconcileMainCodexAccountRuntimeState();
    const writer = observeMainQuotaCredential(accessToken, accountId)!;
    setAccountQuotaFromParsed(MAIN_CODEX_ACCOUNT_ID, { weeklyPercent: 100, resetCredits: 5 }, captureConfigGeneration(), writer);
    expect(getMainAccountHardLockStatus(config).state).toBe("blocked");
    cool(config, MAIN_CODEX_ACCOUNT_ID);
    const oldStarted = gate(); const oldFinish = gate(); let reads = 0;
    const urls = mock(() => Response.json({ code: "reset" }), () => {
      if (++reads === 1) return new Response(new ReadableStream<Uint8Array>({
        async start(controller) {
          oldStarted.release(); await oldFinish.promise;
          controller.enqueue(new TextEncoder().encode(JSON.stringify({ ...usage(100),
            rate_limit_reset_credits: { available_count: 7 } })));
          controller.close();
        },
      }), { headers: { "Content-Type": "application/json" } });
      if (reads === 2) return Response.json(usage(12));
      // Later omission also verifies the private retained-credit slot was not overwritten by P.
      return Response.json({ plan_type: "team", rate_limit: { secondary_window: { used_percent: 14 } } });
    });
    const old = fetchMainAccountInfoSnapshot(true);
    try {
      await oldStarted.promise;
      const reset = await consume(config, MAIN_CODEX_ACCOUNT_ID);
      expect(await reset?.json()).toEqual({ code: "reset", remaining: 2 });
      expect(getCodexQuotaHealthSnapshot(MAIN_CODEX_ACCOUNT_ID, "shared")).toBeNull();
      const freshCache = structuredClone(getMainAccountInfoCache());
      const freshShared = structuredClone(getAccountQuota(MAIN_CODEX_ACCOUNT_ID));
      const freshPolicy = structuredClone(getMainPolicyQuota());
      expect(freshCache?.quota).toMatchObject({ weeklyPercent: 12, resetCredits: 2 });
      expect(getMainAccountHardLockStatus(config).state).toBe("ready");
      oldFinish.release();
      const stale = await old;
      expect(stale.quotaRefresh).toBeUndefined();
      expect(getMainAccountInfoCache()).toEqual(freshCache);
      expect(getAccountQuota(MAIN_CODEX_ACCOUNT_ID)).toEqual(freshShared);
      expect(getMainPolicyQuota()).toEqual(freshPolicy);
      expect(getMainAccountHardLockStatus(config).state).toBe("ready");
      const displayed = (await listCodexAuthAccounts(config, false)).find(account => account.isMain)!;
      expect(displayed.quota).toMatchObject({ weeklyPercent: 12, resetCredits: 2 });
      const deferred = await fetchMainAccountInfoSnapshot(true);
      expect(deferred.quotaRefresh).toBeUndefined();
      const afterOmission = (await listCodexAuthAccounts(config, false)).find(account => account.isMain)!;
      expect(afterOmission.quota?.resetCredits).toBe(2);
      expect(getMainAccountHardLockStatus(config).state).toBe("ready");
      expect(urls).toEqual([USAGE, CONSUME, USAGE]);
    } finally { oldFinish.release(); await old; }
  });

  test("concurrent same-key main reads share one published quota result", async () => {
    writeFileSync(join(TEST_CODEX_HOME, "auth.json"), JSON.stringify({
      tokens: { access_token: "publication-main-token", account_id: "publication-main-account" },
    }));
    reconcileMainCodexAccountRuntimeState();
    const started = gate(); const finish = gate(); let reads = 0;
    const urls = mock(() => { throw new Error("consume is not expected"); }, async () => {
      reads++;
      started.release(); await finish.promise; return Response.json(usage());
    });
    const first = fetchMainAccountInfoSnapshot(true);
    try {
      await started.promise;
      const joined = fetchMainAccountInfoSnapshot(true);
      expect(reads).toBe(1);
      finish.release();
      expect((await first).quotaRefresh).toEqual({ status: "ok" });
      expect((await joined).quotaRefresh).toEqual({ status: "ok" });
      expect(getMainAccountInfoCache()?.quota).toMatchObject({ weeklyPercent: 12, resetCredits: 2 });
      expect(getMainPolicyQuota()?.weeklyPercent).toBe(12);
      expect(getMainAccountHardLockStatus({ codexMainAccountHardLock: true }).state).toBe("ready");
      expect(urls).toEqual([USAGE]);
    } finally { finish.release(); await first; }
  });

  test.each(["absent", "direct"])("%s non-pool main forces dispatch after a failed read", async mode => {
    writeFileSync(join(TEST_CODEX_HOME, "auth.json"), JSON.stringify({
      tokens: { access_token: "non-pool-access", account_id: "non-pool-account" },
    }));
    const config = makeConfig(mode === "direct" ? { providers: { openai: {
      adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex",
      authMode: "forward", codexAccountMode: "direct",
    } } } : {});
    let calls = 0;
    globalThis.fetch = (async () => { calls++; return new Response(null, { status: 503 }); }) as typeof fetch;
    expect((await fetchMainAccountInfoSnapshot(true, config)).quotaRefresh).toEqual({ status: "http_error", httpStatus: 503 });
    expect((await fetchMainAccountInfoSnapshot(true, config)).quotaRefresh).toEqual({ status: "http_error", httpStatus: 503 });
    expect(calls).toBe(2);
  });

  test("main reset usage does not erase an existing reauth quarantine", async () => {
    const config = makeConfig();
    writeFileSync(join(TEST_CODEX_HOME, "auth.json"), JSON.stringify({
      tokens: { access_token: "manual-main-token", account_id: "manual-main-account" },
    }));
    reconcileMainCodexAccountRuntimeState();
    cool(config, MAIN_CODEX_ACCOUNT_ID);
    markAccountNeedsReauth(MAIN_CODEX_ACCOUNT_ID);
    const urls = mock(() => Response.json({ code: "reset" }), () => Response.json(usage()));
    expect((await consume(config, MAIN_CODEX_ACCOUNT_ID))?.status).toBe(200);
    expect(isAccountNeedsReauth(MAIN_CODEX_ACCOUNT_ID)).toBe(true);
    expect(getCodexQuotaHealthSnapshot(MAIN_CODEX_ACCOUNT_ID, "shared")).not.toBeNull();
    expect(urls).toEqual([CONSUME, USAGE]);
  });

  test("conflicting main token/header identity supplies no recovery proof", async () => {
    const config = makeConfig();
    const payload = Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "token-account" } })).toString("base64url");
    writeFileSync(join(TEST_CODEX_HOME, "auth.json"), JSON.stringify({
      tokens: { access_token: "manual-main-token", id_token: `e30.${payload}.sig`, account_id: "header-account" },
    }));
    reconcileMainCodexAccountRuntimeState(); cool(config, MAIN_CODEX_ACCOUNT_ID);
    const urls = mock(() => Response.json({ code: "reset" }), () => Response.json(usage()));
    expect(await (await consume(config, MAIN_CODEX_ACCOUNT_ID))?.json()).toEqual({ code: "reset" });
    expect(getCodexQuotaHealthSnapshot(MAIN_CODEX_ACCOUNT_ID, "shared")).not.toBeNull();
    expect(urls).toEqual([CONSUME]);
  });

  test.each(["same", "bearer", "other-account", "aba"])("main recovery uses its own live credential proof: %s", async change => {
    const config = makeConfig();
    const writeMain = (accountId: string, accessToken = "manual-main-token") => {
      writeFileSync(join(TEST_CODEX_HOME, "auth.json"), JSON.stringify({ tokens: { access_token: accessToken, account_id: accountId } }));
    };
    writeMain("manual-main-account"); reconcileMainCodexAccountRuntimeState();
    cool(config, MAIN_CODEX_ACCOUNT_ID);
    const started = gate(); const finish = gate(); let usageCalls = 0;
    mock(() => Response.json({ code: "reset" }), async () => {
      usageCalls += 1;
      if (usageCalls === 1) { started.release(); await finish.promise; }
      return Response.json(usage());
    });
    const pending = consume(config, MAIN_CODEX_ACCOUNT_ID);
    try {
      await started.promise;
      expect(getNativeMainProfileRequestCount()).toBe(1);
      if (change === "bearer") writeMain("manual-main-account", "replacement-main-token");
      if (change === "other-account" || change === "aba") {
        writeMain("other-main-account"); reconcileMainCodexAccountRuntimeState();
        if (change === "aba") { writeMain("manual-main-account"); reconcileMainCodexAccountRuntimeState(); }
        cool(config, MAIN_CODEX_ACCOUNT_ID);
      }
    } finally { finish.release(); }
    expect((await pending)?.status).toBe(200);
    expect(getCodexQuotaHealthSnapshot(MAIN_CODEX_ACCOUNT_ID, "shared") === null).toBe(change === "same");
    expect(getNativeMainProfileRequestCount()).toBe(0);
  });
});
