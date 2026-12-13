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

describe("main quota refresh diagnostics", () => {
  function writeMain(accountId = "fixture-account"): string {
    const accessToken = jwtWithExp(Math.floor(Date.now() / 1000) + 3600);
    writeFileSync(join(TEST_CODEX_HOME, "auth.json"), JSON.stringify({
      tokens: { access_token: accessToken, account_id: accountId },
    }));
    return accessToken;
  }

  test.each([401, 403, 429, 503])("HTTP %s is diagnostic, not proof of sign-out", async status => {
    writeMain();
    globalThis.fetch = (async () => new Response("private-upstream-canary", { status })) as typeof fetch;
    const main = (await listCodexAuthAccounts(makeConfig(), true)).find(row => row.isMain);
    expect(main).toMatchObject({ quotaRefresh: { status: "http_error", httpStatus: status },
      plan: null, quota: null, hasCredential: true, needsReauth: false });
    expect(JSON.stringify(main)).not.toContain("private-upstream-canary");
  });

  test.each(["network_error", "invalid_response", "not_reported", "body_reset"] as const)("classifies %s without serializing errors", async kind => {
    writeMain();
    globalThis.fetch = (async () => {
      if (kind === "network_error") throw new TypeError("private-network-canary");
      if (kind === "body_reset") return new Response(new ReadableStream({
        start(controller) { controller.error(new TypeError("private-stream-canary")); },
      }));
      return kind === "invalid_response" ? new Response("private-json-canary") : Response.json({});
    }) as typeof fetch;
    const result = await fetchMainAccountInfoSnapshot(true);
    expect(result.quotaRefresh).toEqual({ status: kind === "body_reset" ? "network_error" : kind });
    expect(result.info.quota).toBeNull();
    expect(JSON.stringify(result)).not.toContain("canary");
  });

  test("timeout reports only the fixed category", async () => {
    writeMain();
    const signal = AbortSignal.abort(new DOMException("private-timeout-canary", "TimeoutError"));
    const timeout = spyOn(AbortSignal, "timeout").mockReturnValue(signal);
    globalThis.fetch = (async () => { throw signal.reason; }) as typeof fetch;
    try {
      expect((await fetchMainAccountInfoSnapshot(true)).quotaRefresh).toEqual({ status: "timeout" });
    } finally { timeout.mockRestore(); }
  });

  test.each([401, 403])("HTTP %s takes precedence over an unreadable error body", async status => {
    writeMain();
    globalThis.fetch = (async () => new Response(new ReadableStream({
      start(controller) { controller.error(new TypeError("private-error-body-canary")); },
    }), { status })) as typeof fetch;
    const main = (await listCodexAuthAccounts(makeConfig(), true)).find(row => row.isMain);
    expect(main).toMatchObject({ quotaRefresh: { status: "http_error", httpStatus: status },
      quota: null, hasCredential: true, needsReauth: false });
    expect(JSON.stringify(main)).not.toContain("canary");
  });

  test("HTTP status survives an aborted error body", async () => {
    writeMain();
    const controller = new AbortController();
    const timeout = spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
    globalThis.fetch = (async () => {
      controller.abort(new DOMException("private-http-timeout-canary", "TimeoutError"));
      return new Response(new ReadableStream({
        start(stream) { stream.error(controller.signal.reason); },
      }), { status: 403 });
    }) as typeof fetch;
    try {
      expect((await fetchMainAccountInfoSnapshot(true)).quotaRefresh)
        .toEqual({ status: "http_error", httpStatus: 403 });
      expect(isAccountNeedsReauth(MAIN_CODEX_ACCOUNT_ID)).toBe(false);
    } finally { timeout.mockRestore(); }
  });

  test("timeout while reading a successful body reports timeout", async () => {
    writeMain();
    const controller = new AbortController();
    const timeout = spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
    globalThis.fetch = (async () => new Response(new ReadableStream({
      start(stream) {
        controller.abort(new DOMException("private-body-timeout-canary", "TimeoutError"));
        stream.error(controller.signal.reason);
      },
    }))) as typeof fetch;
    try {
      const result = await fetchMainAccountInfoSnapshot(true);
      expect(result.quotaRefresh).toEqual({ status: "timeout" });
      expect(JSON.stringify(result)).not.toContain("canary");
    } finally { timeout.mockRestore(); }
  });

  test("Reserve observer failure is internal even if the request timer has expired", async () => {
    writeMain();
    const controller = new AbortController();
    const timeout = spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
    const observer = spyOn(reserveAvailabilityModule, "observeMainReserveRevocation")
      .mockImplementation(() => {
        controller.abort();
        throw new Error("private-reserve-publication-canary");
      });
    globalThis.fetch = (async () => Response.json({ plan_type: "plus",
      rate_limit: { primary_window: { used_percent: 37 } } })) as typeof fetch;
    try {
      const result = await fetchMainAccountInfoSnapshot(true);
      expect(observer).toHaveBeenCalledTimes(1);
      expect(result.quotaRefresh).toEqual({ status: "internal_error" });
      expect(result.info.quota).toBeNull();
      expect(getAccountQuota(MAIN_CODEX_ACCOUNT_ID)).toBeNull();
      expect(JSON.stringify(result)).not.toContain("canary");
    } finally { observer.mockRestore(); timeout.mockRestore(); }
  });

  test.each([false, true])("decoded null is invalid with a matching Reserve slot=%s", async matchingSlot => {
    const accessToken = writeMain();
    reconcileMainCodexAccountRuntimeState();
    const token = { accessToken, chatgptAccountId: "fixture-account" };
    const writer = observeMainQuotaCredential(accessToken, token.chatgptAccountId);
    let capabilityReads = 0;
    let passiveReads = 0;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (new Headers(init?.headers).get("x-openai-codex-luna-reserve") === "1") {
        capabilityReads++;
        return Response.json({
          rate_limit: { allowed: false },
          rate_limit_upsell: { banner_type: "luna_reserve" },
          additional_rate_limits: [{ limit_name: "gpt-reserve", rate_limit: { allowed: true } }],
        });
      }
      passiveReads++;
      return Response.json(null);
    }) as typeof fetch;
    const authorization = matchingSlot
      ? await reserveAvailabilityModule.getMainReserveAuthorization({ token, writer, observeOrdinaryQuota: () => {} })
      : undefined;
    if (matchingSlot) {
      expect(authorization).toBeDefined();
      expect(reserveAvailabilityModule.isMainReserveAuthorizationLive(authorization, token)).toBe(true);
    }
    const result = await fetchMainAccountInfoSnapshot(true);
    expect(result.quotaRefresh).toEqual({ status: "invalid_response" });
    expect(result.info.quota).toBeNull();
    expect(capabilityReads).toBe(matchingSlot ? 1 : 0);
    expect(passiveReads).toBe(1);
    if (matchingSlot) {
      expect(reserveAvailabilityModule.isMainReserveAuthorizationLive(authorization, token)).toBe(true);
    }
  });

  test.each([{ value: [] }, { value: "invalid-usage" }, { value: 7 }, { value: false }])(
    "decoded non-object usage is invalid: %j", async ({ value }) => {
      writeMain();
      globalThis.fetch = (async () => Response.json(value)) as typeof fetch;
      const result = await fetchMainAccountInfoSnapshot(true);
      expect(result.quotaRefresh).toEqual({ status: "invalid_response" });
      expect(result.info.quota).toBeNull();
    },
  );

  test.each(
    (["snapshot", "accounts"] as const).flatMap(surface =>
      (["none", "same_id", "round_trip"] as const).flatMap(invalidation =>
        (["http", "terminal_http", "body", "ok"] as const).map(outcome => ({ surface, invalidation, outcome })),
      ),
    ),
  )("diagnostic dispatch fence: %j", async ({ surface, invalidation, outcome }) => {
    writeMain();
    let started!: () => void;
    const dispatched = new Promise<void>(resolve => { started = resolve; });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let reads = 0;
    globalThis.fetch = (async () => {
      reads++;
      started();
      await gate;
      if (outcome === "http") return new Response("private-http-canary", { status: 503 });
      if (outcome === "terminal_http") {
        return Response.json({ detail: { code: "invalid_workspace_selected" } }, { status: 403 });
      }
      if (outcome === "body") return new Response(new ReadableStream({
        start(controller) { controller.error(new TypeError("private-body-canary")); },
      }));
      return Response.json({ rate_limit: { primary_window: { used_percent: 37 } } });
    }) as typeof fetch;
    const pending = surface === "snapshot"
      ? fetchMainAccountInfoSnapshot(true)
      : listCodexAuthAccounts(makeConfig(), true).then(rows => rows.find(row => row.isMain)!);
    try {
      await Promise.race([dispatched, pending.then(() => { throw new Error("Main WHAM never dispatched"); })]);
      if (invalidation === "same_id") {
        clearMainAccountInfoCache();
      } else if (invalidation === "round_trip") {
        writeMain("other-account");
        reconcileMainCodexAccountRuntimeState();
        writeMain();
        reconcileMainCodexAccountRuntimeState();
      }
      release();
      const result = await pending;
      expect(reads).toBe(1);
      if (invalidation === "none") {
        const expected = outcome === "http" ? { status: "http_error", httpStatus: 503 }
          : outcome === "terminal_http" ? { status: "http_error", httpStatus: 403, code: "invalid_workspace_selected" }
          : { status: outcome === "body" ? "network_error" : "ok" };
        expect(result.quotaRefresh).toEqual(expected);
      } else {
        expect(result).not.toHaveProperty("quotaRefresh");
      }
      // Terminal errors can quarantine only the still-current identity and credential.
      if (outcome === "terminal_http") expect(isAccountNeedsReauth(MAIN_CODEX_ACCOUNT_ID)).toBe(invalidation === "none");
      expect(result).not.toHaveProperty("quotaRefreshGeneration");
      expect(JSON.stringify(result)).not.toContain("quotaRefreshGeneration");
      expect(JSON.stringify(result)).not.toContain("canary");
      const cached = getMainAccountInfoCache();
      if (cached) {
        expect(cached).not.toHaveProperty("quotaRefreshGeneration");
        expect(cached).not.toHaveProperty("quotaRefresh");
      }
    } finally {
      release();
      await pending;
    }
  });

  test("missing credentials omit diagnostics without issuing a request", async () => {
    let reads = 0;
    globalThis.fetch = (async () => { reads++; return Response.json({}); }) as typeof fetch;
    const result = await fetchMainAccountInfoSnapshot(true);
    expect(result.quotaRefresh).toBeUndefined();
    expect(reads).toBe(0);
  });

  test("exhausted identity retry does not publish either account's diagnostic", async () => {
    writeMain();
    let reads = 0;
    globalThis.fetch = (async () => {
      reads++;
      writeFileSync(join(TEST_CODEX_HOME, "auth.json"), JSON.stringify({
        tokens: { access_token: jwtWithExp(Math.floor(Date.now() / 1000) + 3600),
          account_id: `replacement-${reads}` },
      }));
      return Response.json({ rate_limit: { primary_window: { used_percent: 37 } } });
    }) as typeof fetch;
    const result = await fetchMainAccountInfoSnapshot(true);
    expect(reads).toBe(2);
    expect(result.quotaRefresh).toBeUndefined();
    expect(result.info.quota).toBeNull();
  });

  test("fresh success reports ok while cache reuse never claims another probe", async () => {
    writeMain();
    let reads = 0;
    globalThis.fetch = (async () => { reads++; return Response.json({ plan_type: "plus",
      rate_limit: { primary_window: { used_percent: 37 } } }); }) as typeof fetch;
    const fresh = await fetchMainAccountInfoSnapshot(true);
    expect(fresh.quotaRefresh).toEqual({ status: "ok" });
    const cached = await fetchMainAccountInfoSnapshot(false);
    expect(cached.quotaRefresh).toBeUndefined();
    expect(cached.info.quota).toEqual(fresh.info.quota);
    expect(reads).toBe(1);
  });
});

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

describe("codex-auth API", () => {
  test("account polling owns native main through publication so switch and rollback wait", async () => {
    writeFileSync(join(TEST_CODEX_HOME, "auth.json"), JSON.stringify({
      tokens: { access_token: "main-poll-owned", account_id: "acct-main-poll-owned" },
    }));

    for (const scenario of [
      { path: "/api/native-main-profiles/switch", body: { target: "target", confirmedStopped: true }, method: "switch" as const },
      { path: "/api/native-main-profiles/recover", body: { rollback: true, confirmedStopped: true }, method: "recover" as const },
    ]) {
      clearMainAccountInfoCache();
      clearAccountQuota();
      setMainAccountPlan(null);
      let releaseUsage!: () => void;
      const usageGate = new Promise<void>(resolve => { releaseUsage = resolve; });
      let markUsageStarted!: () => void;
      const usageStarted = new Promise<void>(resolve => { markUsageStarted = resolve; });
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input) === "https://chatgpt.com/backend-api/wham/usage") {
          markUsageStarted();
          await usageGate;
          return Response.json({
            email: "owned@example.test",
            plan_type: "plus",
            rate_limit: { primary_window: { used_percent: 37 } },
          });
        }
        return previousFetch(input, init);
      }) as typeof fetch;

      const pollRequest = new Request("http://localhost/api/codex-auth/accounts?refresh=1");
      const polling = handleCodexAuthAPI(pollRequest, new URL(pollRequest.url), makeConfig());
      await usageStarted;
      expect(getNativeMainProfileRequestCount()).toBe(1);

      let operations = 0;
      const manager = {
        context: undefined,
        switch: async () => { operations += 1; return { switched: true }; },
        recover: async () => { operations += 1; return { recovered: true }; },
      } as unknown as NativeProfileManager;
      const profileRequest = () => new Request(`http://localhost${scenario.path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(scenario.body),
      });
      const blockedRequest = profileRequest();
      const blocked = await handleNativeProfileAPI(
        blockedRequest,
        new URL(blockedRequest.url),
        makeConfig(),
        { manager, drainTimeoutMs: 0 },
      );
      expect(blocked?.status).toBe(409);
      expect(operations).toBe(0);

      releaseUsage();
      const pollResponse = await polling;
      expect(pollResponse?.status).toBe(200);
      const body = await pollResponse?.json() as { accounts: CodexAuthAccountDto[] };
      expect(body.accounts.find(account => account.id === MAIN_CODEX_ACCOUNT_ID)).toMatchObject({
        plan: "plus",
        hasCredential: true,
        quota: { weeklyPercent: 37 },
      });
      expect(getAccountQuota(MAIN_CODEX_ACCOUNT_ID)).toMatchObject({ weeklyPercent: 37 });
      expect(getNativeMainProfileRequestCount()).toBe(0);

      const allowedRequest = profileRequest();
      const allowed = await handleNativeProfileAPI(
        allowedRequest,
        new URL(allowedRequest.url),
        makeConfig(),
        { manager, drainTimeoutMs: 0 },
      );
      expect(allowed?.status).toBe(200);
      expect(operations).toBe(1);
    }
  });

  test("account list discards a main snapshot invalidated while pool publication is pending", async () => {
    writeFileSync(join(TEST_CODEX_HOME, "auth.json"), JSON.stringify({
      tokens: { access_token: "main-generation", account_id: "acct-main-generation" },
    }));
    const config = makeConfig();
    seedPoolAccount(config, {
      id: "publication-pool",
      email: "publication-pool@example.test",
      plan: "plus",
      chatgptAccountId: "acct-publication-pool",
    });
    let releasePool!: () => void;
    const poolGate = new Promise<void>(resolve => { releasePool = resolve; });
    let markPoolStarted!: () => void;
    const poolStarted = new Promise<void>(resolve => { markPoolStarted = resolve; });
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) !== "https://chatgpt.com/backend-api/wham/usage") {
        return previousFetch(input, init);
      }
      const accountId = new Headers(init?.headers).get("ChatGPT-Account-Id");
      if (accountId === "acct-main-generation") {
        return Response.json({
          email: "stale-main@example.test",
          plan_type: "plus",
          rate_limit: { primary_window: { used_percent: 44 } },
        });
      }
      markPoolStarted();
      await poolGate;
      return Response.json({
        plan_type: "plus",
        rate_limit: { primary_window: { used_percent: 12 } },
      });
    }) as typeof fetch;

    try {
      const request = new Request("http://localhost/api/codex-auth/accounts?refresh=1");
      const pending = handleCodexAuthAPI(request, new URL(request.url), config);
      await poolStarted;
      clearMainAccountInfoCache();
      releasePool();
      const response = await pending;
      const body = await response?.json() as { accounts: CodexAuthAccountDto[] };
      expect(body.accounts.find(account => account.id === MAIN_CODEX_ACCOUNT_ID)).not.toHaveProperty("quotaRefresh");
      expect(body.accounts.find(account => account.id === MAIN_CODEX_ACCOUNT_ID)).toMatchObject({
        email: "Codex App login",
        plan: null,
        quota: null,
      });
    } finally {
      releasePool();
    }
  });

  test("account list preserves only the last claim-owned credential snapshot while main is fenced", async () => {
    writeFileSync(join(TEST_CODEX_HOME, "auth.json"), JSON.stringify({
      tokens: { access_token: "main-snapshot", account_id: "acct-main-snapshot" },
    }));
    globalThis.fetch = (async () => Response.json({
      email: "snapshot@example.test",
      plan_type: "plus",
      rate_limit: { primary_window: { used_percent: 12 } },
    })) as typeof fetch;
    const listMain = async () => {
      const req = new Request("http://localhost/api/codex-auth/accounts?refresh=1");
      const response = await handleCodexAuthAPI(req, new URL(req.url), makeConfig());
      const body = await response?.json() as { accounts: CodexAuthAccountDto[] };
      return body.accounts.find(account => account.id === MAIN_CODEX_ACCOUNT_ID)!;
    };

    expect((await listMain()).hasCredential).toBe(true);
    clearMainAccountInfoCache();
    let drain = acquireNativeMainProfileDrain("credential-snapshot-cold-cache");
    try {
      const main = await listMain();
      expect(main.hasCredential).toBe(true);
      expect(main).not.toHaveProperty("quotaRefresh");
    } finally {
      drain?.release();
    }

    await listMain();
    rmSync(join(TEST_CODEX_HOME, "auth.json"));
    expect((await listMain()).hasCredential).toBe(false);
    drain = acquireNativeMainProfileDrain("credential-snapshot-warm-cache");
    try {
      const main = await listMain();
      expect(main.hasCredential).toBe(false);
      expect(main).not.toHaveProperty("quotaRefresh");
    } finally {
      drain?.release();
    }
  });

  test("bulk pause retains native-main ownership through pool settlement and persisted publication", async () => {
    writeFileSync(join(TEST_CODEX_HOME, "auth.json"), JSON.stringify({
      tokens: { access_token: "main-pause-owned", account_id: "acct-main-pause-owned" },
    }));
    const config = makeConfig();
    seedPoolAccount(config, { id: "pause-pool", email: "pool@example.test", plan: "plus" });
    let releasePool!: () => void;
    const poolGate = new Promise<void>(resolve => { releasePool = resolve; });
    let markMainDone!: () => void;
    const mainDone = new Promise<void>(resolve => { markMainDone = resolve; });
    let markPoolStarted!: () => void;
    const poolStarted = new Promise<void>(resolve => { markPoolStarted = resolve; });
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const accountId = new Headers(init?.headers).get("ChatGPT-Account-Id");
      if (accountId === "acct-main-pause-owned") {
        markMainDone();
        return Response.json({
          plan_type: "plus",
          rate_limit: { primary_window: { used_percent: 100 } },
        });
      }
      markPoolStarted();
      await poolGate;
      return Response.json({
        plan_type: "plus",
        rate_limit: { primary_window: { used_percent: 10 } },
      });
    }) as typeof fetch;

    const pauseReq = new Request("http://localhost/api/codex-auth/accounts/pause-exhausted", { method: "PUT" });
    const pending = handleCodexAuthAPI(pauseReq, new URL(pauseReq.url), config);
    await Promise.all([mainDone, poolStarted]);
    expect(getNativeMainProfileRequestCount()).toBe(1);
    const manager = {
      context: undefined,
      switch: async () => ({ switched: true }),
    } as unknown as NativeProfileManager;
    const switchReq = new Request("http://localhost/api/native-main-profiles/switch", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ target: "target", confirmedStopped: true }),
    });
    const blocked = await handleNativeProfileAPI(switchReq, new URL(switchReq.url), makeConfig(), {
      manager,
      drainTimeoutMs: 0,
    });
    expect(blocked?.status).toBe(409);

    releasePool();
    const response = await pending;
    expect(response?.status).toBe(200);
    expect((await response?.json() as { pausedAccountIds: string[] }).pausedAccountIds).toContain(MAIN_CODEX_ACCOUNT_ID);
    expect(loadConfig().pausedCodexAccountIds).toContain(MAIN_CODEX_ACCOUNT_ID);
    expect(getNativeMainProfileRequestCount()).toBe(0);
  });

  test("bulk pause settles a rejected pool probe before atomically publishing main pause", async () => {
    writeFileSync(join(TEST_CODEX_HOME, "auth.json"), JSON.stringify({
      tokens: { access_token: "main-pause-settled", account_id: "acct-main-pause-settled" },
    }));
    const config = makeConfig();
    seedPoolAccount(config, { id: "busy-pool", email: "busy@example.test", plan: "plus" });
    const clearAdmission = seedCodexAuthAdmissionForTests({ quotaFlights: 16 });
    globalThis.fetch = (async () => Response.json({
      plan_type: "plus",
      rate_limit: { primary_window: { used_percent: 100 } },
    })) as typeof fetch;
    try {
      const request = new Request("http://localhost/api/codex-auth/accounts/pause-exhausted", { method: "PUT" });
      const response = await handleCodexAuthAPI(request, new URL(request.url), config);
      expect(response?.status).toBe(200);
      expect(await response?.json()).toMatchObject({
        pausedAccountIds: [MAIN_CODEX_ACCOUNT_ID],
        checkedAccountCount: 1,
        failedAccountCount: 1,
        complete: false,
      });
      expect(loadConfig().pausedCodexAccountIds).toContain(MAIN_CODEX_ACCOUNT_ID);
      expect(getNativeMainProfileRequestCount()).toBe(0);
    } finally {
      clearAdmission();
    }
  });

  test("main reset-credit consume owns native main through destructive upstream work and rejects post-fence work", async () => {
    writeFileSync(join(TEST_CODEX_HOME, "auth.json"), JSON.stringify({
      tokens: { access_token: "main-reset-owned", account_id: "acct-main-reset-owned" },
    }));
    let consumeCalls = 0;
    let releaseConsume!: () => void;
    const consumeGate = new Promise<void>(resolve => { releaseConsume = resolve; });
    let markStarted!: () => void;
    const started = new Promise<void>(resolve => { markStarted = resolve; });
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes("/rate-limit-reset-credits/consume")) {
        consumeCalls += 1;
        markStarted();
        await consumeGate;
        return Response.json({ code: "noop" });
      }
      return previousFetch(input, init);
    }) as typeof fetch;
    const request = () => {
      const req = new Request("http://localhost/api/codex-auth/reset-credits/consume", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ accountId: MAIN_CODEX_ACCOUNT_ID }),
      });
      return handleCodexAuthAPI(req, new URL(req.url), makeConfig());
    };

    const pending = request();
    await started;
    expect(getNativeMainProfileRequestCount()).toBe(1);
    const drain = acquireNativeMainProfileDrain("reset-credit-overlap");
    expect(drain).not.toBeNull();
    try {
      const blocked = await request();
      expect(blocked?.status).toBe(503);
      expect(blocked?.headers.get("Retry-After")).toBe("1");
      expect(await blocked?.json()).toMatchObject({ code: "server_busy" });
      expect(consumeCalls).toBe(1);

      releaseConsume();
      const completed = await pending;
      expect(completed?.status).toBe(200);
      expect(await completed?.json()).toEqual({ code: "noop" });
      expect(getNativeMainProfileRequestCount()).toBe(0);
    } finally {
      releaseConsume();
      drain?.release();
    }
  });

  test("pool-quota flight 17 total across accounts rejects before request creation while compatible generation joins", async () => {
    const clearLoginOwners = seedCodexAuthAdmissionForTests({ loginFlows: 32 });
    try {
      const login = new Request("http://localhost/api/codex-auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: "capacity-login" }),
      });
      const response = await handleCodexAuthAPI(login, new URL(login.url), makeConfig());
      expect(response?.status).toBe(503);
      expect(await response?.json()).toMatchObject({ code: "server_busy" });
    } finally {
      clearLoginOwners();
    }

    const config = makeConfig();
    seedPoolAccount(config, { id: "quota-a", email: "a@example.test" });
    seedPoolAccount(config, { id: "quota-b", email: "b@example.test" });
    const clearQuotaOwners = seedCodexAuthAdmissionForTests({ quotaFlights: 15 });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let requestCount = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input).includes("/wham/usage")) {
        requestCount += 1;
        await gate;
        return Response.json({ rate_limit: { primary_window: { used_percent: 1 } } });
      }
      return previousFetch(input);
    }) as typeof fetch;
    let pendingRequests: ReturnType<typeof handleCodexAuthAPI>[] = [];
    try {
      const request = () => {
        const req = new Request("http://localhost/api/codex-auth/accounts?refresh=1", { method: "GET" });
        return handleCodexAuthAPI(req, new URL(req.url), config);
      };
      const first = request();
      const joiner = request();
      pendingRequests = [first, joiner];
      // Credential locking crosses OS I/O on Windows, so microtask-only polling can fail before
      // fetch starts and leave both requests running into the next test with native-main claimed.
      for (let attempt = 0; attempt < 200 && requestCount === 0; attempt++) await Bun.sleep(10);
      expect(requestCount).toBe(1);
      release();
      const bodies = await Promise.all([first, joiner].map(async pending => {
        const response = await pending;
        return response?.json() as Promise<{ accounts: CodexAuthAccountDto[] }>;
      }));
      expect(bodies[0].accounts.find(account => account.id === "quota-b")?.quotaProbeSkipped).toBe(true);
      expect(bodies[1].accounts.find(account => account.id === "quota-a")?.quotaProbeSkipped).not.toBe(true);
    } finally {
      release();
      await Promise.allSettled(pendingRequests);
      clearQuotaOwners();
    }
  });

  test("Codex login state row 33 rejects before browser work and terminal TTL deletes only its owner", async () => {
    const cleanup = seedCodexAuthAdmissionForTests({ loginFlows: 32 });
    try {
      const request = new Request("http://localhost/api/codex-auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: "capacity-login-owner" }),
      });
      const response = await handleCodexAuthAPI(request, new URL(request.url), makeConfig());
      expect(response?.status).toBe(503);
      expect(await response?.json()).toMatchObject({ code: "server_busy" });
    } finally {
      cleanup();
    }
  });

  test("busy pool-quota probe leaves management GET 200 with cached quota and per-account quotaProbeSkipped", async () => {
    const config = makeConfig();
    seedPoolAccount(config, { id: "quota-skipped", email: "skip@example.test" });
    updateAccountQuota("quota-skipped", 42);
    const cleanup = seedCodexAuthAdmissionForTests({ quotaFlights: 16 });
    try {
      const req = new Request("http://localhost/api/codex-auth/accounts?refresh=1", { method: "GET" });
      const response = await handleCodexAuthAPI(req, new URL(req.url), config);
      const body = await response?.json() as { accounts: CodexAuthAccountDto[] };
      expect(response?.status).toBe(200);
      expect(body.accounts.find(account => account.id === "quota-skipped")).toMatchObject({
        quotaProbeSkipped: true,
        quota: { weeklyPercent: 42 },
      });
    } finally {
      cleanup();
    }
  });

  test("busy usage observation preserves confirmed reset success without a retry directive", async () => {
    const config = makeConfig();
    seedPoolAccount(config, { id: "quota-reset-busy", email: "busy@example.test" });
    // Adapted from #3995 (e172453052bf7bbc4a0ae5aa24592982c0c64b15).
    recordCodexUpstreamOutcome(config, "quota-reset-busy", 429, {
      now: Date.now(), resetAt: Date.now() + 3_600_000, modelId: "gpt-5.6-sol", fixedAccount: true,
    });
    const cooldown = getCodexQuotaHealthSnapshot("quota-reset-busy", "shared");
    expect(cooldown).not.toBeNull();
    const cleanup = seedCodexAuthAdmissionForTests({ quotaFlights: 16 });
    let consumeCalls = 0; let usageCalls = 0;
    const urls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input); urls.push(url);
      if (url === "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits/consume") {
        consumeCalls += 1;
        return Response.json({ code: "reset" });
      }
      if (url === "https://chatgpt.com/backend-api/wham/usage") usageCalls += 1;
      throw new Error("unexpected mock URL");
    }) as typeof fetch;
    try {
      const req = new Request("http://localhost/api/codex-auth/reset-credits/consume", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ accountId: "quota-reset-busy" }),
      });
      const response = await handleCodexAuthAPI(req, new URL(req.url), config);
      expect(response?.status).toBe(200);
      expect(response?.headers.get("Retry-After")).toBeNull();
      expect(await response?.json()).toEqual({ code: "reset" });
      expect(consumeCalls).toBe(1);
      expect(usageCalls).toBe(0);
      expect(urls).toEqual(["https://chatgpt.com/backend-api/wham/rate-limit-reset-credits/consume"]);
      expect(getCodexQuotaHealthSnapshot("quota-reset-busy", "shared")).toEqual(cooldown);
      const claims = claimManualResetCooldowns(config, "quota-reset-busy");
      try { expect(claims).toHaveLength(1); }
      finally { for (const claim of claims) settleManualResetCooldown(config, claim, false); }
    } finally {
      cleanup();
    }
  });

  test("busy pool-quota probe is swallowed by startup priming like other priming failures", async () => {
    const config = makeConfig({
      providers: {
        openai: {
          adapter: "openai-responses",
          baseUrl: "https://chatgpt.com/backend-api/codex",
          authMode: "forward",
          codexAccountMode: "pool",
        },
      },
    });
    seedPoolAccount(config, { id: "prime-busy", email: "prime@example.test" });
    const cleanup = seedCodexAuthAdmissionForTests({ quotaFlights: 16 });
    try {
      await expect(primeCodexPoolQuotas(config, "test")).resolves.toBeUndefined();
    } finally {
      clearCodexQuotaPrimeState();
      cleanup();
    }
  });

  test("account DTO exposes the routing plan exclusion and clears it on renewal", async () => {
    globalThis.fetch = (async () => new Response(null, { status: 503 })) as typeof fetch; // Metadata assertions do not depend on quota transport.
    const cfg = makeConfig({ codexPool: { excludedPlans: ["free"] } });
    seedPoolAccount(cfg, { id: "plan-row", email: "plan@example.test", plan: "free" });
    const read = async () => {
      const request = new Request("http://localhost/api/codex-auth/accounts");
      const response = await handleCodexAuthAPI(request, new URL(request.url), cfg);
      const body = await response!.json() as { accounts: CodexAuthAccountDto[] };
      return body.accounts.find(account => account.id === "plan-row")!;
    };
    expect(await read()).toMatchObject({ selectionExcludedReason: "plan_excluded", selectionExcludedPlan: "free", paused: false });
    cfg.codexAccounts![0].plan = "plus";
    const renewed = await read();
    expect(renewed).not.toHaveProperty("selectionExcludedReason");
    expect(renewed).not.toHaveProperty("selectionExcludedPlan");
  });

  test("history capacity uses reported intervals and invalidates after identity changes during the ledger read", async () => {
    const config = makeConfig();
    seedPoolAccount(config, { id: "capacity-a", email: "capacity@example.test", plan: "plus" });
    config.codexAccounts![0].logLabel = "pabcdef";
    const { capturePoolQuotaWriter } = await import("../../src/codex/account-store");
    const record = readCodexAccountRecord("capacity-a")!;
    const writer = capturePoolQuotaWriter("capacity-a", { ...record.credential!, generation: record.generation })!;
    const now = Date.now();
    for (const [observedAt, weeklyPercent] of [[now - 2000, 10], [now, 20]]) {
      const raw = { weeklyPercent, weeklyResetAt: now + 100_000 };
      setAccountQuotaFromParsed("capacity-a", raw, undefined, undefined, raw, { writer, observedAt, source: "wham", raw });
    }
    usageHistoryModule.appendUsageEntry({ requestId: "capacity-request", timestamp: now - 1000, durationMs: 100, provider: "openai", model: "gpt-5.5", status: 200, usageStatus: "reported", attempts: [{
      ordinal: 1, provider: "openai", model: "gpt-5.5", adapter: "openai-responses", status: 200, durationMs: 100, sendCount: 1,
      recoveryKinds: [], usageStatus: "reported", accountLogLabel: "pabcdef", usage: { inputTokens: 800, outputTokens: 200, totalTokens: 1000 },
    }] });
    const request = () => new Request("http://localhost/api/codex-auth/quota/history?accountId=capacity-a&limit=1");
    const req = request();
    const result = await handleCodexAuthAPI(req, new URL(req.url), config);
    const body = await result!.json() as { observations: unknown[]; capacity: { status: string; estimates: unknown[] } };
    expect(body.observations).toHaveLength(1);
    expect(body.capacity.estimates).toEqual([{ window: "weekly", estimatedTokens: 10000, sampleCount: 1, confidence: "low" }]);
    const stored = usageHistoryModule.readUsageEntries();
    expect(stored).toHaveLength(1);
    stored[0].attempts![0].model = "   ";
    writeFileSync(usageHistoryModule.usageLogPath(), JSON.stringify(stored[0]) + "\n");
    const blankModel = request();
    const blankResult = await handleCodexAuthAPI(blankModel, new URL(blankModel.url), config);
    expect((await blankResult!.json()).capacity).toMatchObject({ status: "insufficient-evidence", estimates: [] });
    const originalRead = usageHistoryModule.readUsageSnapshotForManagement;
    const read = spyOn(usageHistoryModule, "readUsageSnapshotForManagement").mockImplementation(async () => {
      const snapshot = await originalRead();
      saveCodexAccountCredential("capacity-a", record.credential!);
      return snapshot;
    });
    try {
      const next = request();
      const response = await handleCodexAuthAPI(next, new URL(next.url), config);
      expect(read).toHaveBeenCalledTimes(1);
      expect(await response!.json()).toMatchObject({ observations: [], capacity: { status: "insufficient-evidence", reason: "identity_changed", estimates: [] } });
    } finally { read.mockRestore(); }
  });

  test("GET /api/codex-auth/accounts returns array with main", async () => {
    const req = new Request("http://localhost/api/codex-auth/accounts", { method: "GET" });
    const url = new URL(req.url);
    const resp = await handleCodexAuthAPI(req, url, {} as any);
    expect(resp).not.toBeNull();
    const data = await resp!.json() as { accounts: unknown[] };
    expect(Array.isArray(data.accounts)).toBe(true);
    const main = (data.accounts as { isMain: boolean; hasCredential: boolean; needsReauth?: boolean }[]).find(a => a.isMain);
    expect(main).toBeTruthy();
    expect(main?.hasCredential).toBe(false);
    expect(main?.needsReauth).toBe(true);
  });

  test("main account 401 with an undecodable-exp token is terminal and marks needsReauth (#327, #1932)", async () => {
    // "expired-main" is not a decodable JWT, so its exp cannot vouch for liveness.
    // Undecodable exp must fail toward reauth: only a decodable future exp counts as live.
    writeFileSync(join(TEST_CODEX_HOME, "auth.json"), JSON.stringify({
      tokens: { access_token: "expired-main", account_id: "acct-main" },
    }));
    globalThis.fetch = (async () => new Response("", { status: 401 })) as typeof fetch;

    const req = new Request("http://localhost/api/codex-auth/accounts?refresh=1");
    const resp = await handleCodexAuthAPI(req, new URL(req.url), makeConfig());
    const data = await resp!.json() as { accounts: Array<{ id: string; hasCredential: boolean; needsReauth?: boolean }> };
    const main = data.accounts.find(account => account.id === MAIN_CODEX_ACCOUNT_ID);

    expect(main).toMatchObject({ hasCredential: true, needsReauth: true });
    expect(isAccountNeedsReauth(MAIN_CODEX_ACCOUNT_ID)).toBe(true);
  });

  test("bare main account 401 with a verifiably live token is transient, not reauth (#1932)", async () => {
    writeFileSync(join(TEST_CODEX_HOME, "auth.json"), JSON.stringify({
      tokens: { access_token: jwtWithExp(Math.floor(Date.now() / 1000) + 3600), account_id: "acct-main" },
    }));
    globalThis.fetch = (async () => new Response("", { status: 401 })) as typeof fetch;

    const req = new Request("http://localhost/api/codex-auth/accounts?refresh=1");
    const resp = await handleCodexAuthAPI(req, new URL(req.url), makeConfig());
    const data = await resp!.json() as { accounts: Array<{ id: string; hasCredential: boolean; needsReauth?: boolean }> };
    const main = data.accounts.find(account => account.id === MAIN_CODEX_ACCOUNT_ID);

    expect(main).toMatchObject({ hasCredential: true, needsReauth: false });
    expect(isAccountNeedsReauth(MAIN_CODEX_ACCOUNT_ID)).toBe(false);
  });

  test("main account 401 with a live token but terminal body code is still terminal (#1932)", async () => {
    writeFileSync(join(TEST_CODEX_HOME, "auth.json"), JSON.stringify({
      tokens: { access_token: jwtWithExp(Math.floor(Date.now() / 1000) + 3600), account_id: "acct-main" },
    }));
    globalThis.fetch = (async () => Response.json(
      { detail: { code: "invalid_refresh_token" } },
      { status: 401 },
    )) as typeof fetch;

    const req = new Request("http://localhost/api/codex-auth/accounts?refresh=1");
    const resp = await handleCodexAuthAPI(req, new URL(req.url), makeConfig());
    const data = await resp!.json() as { accounts: Array<{ id: string; needsReauth?: boolean }> };

    expect(data.accounts.find(account => account.id === MAIN_CODEX_ACCOUNT_ID)?.needsReauth).toBe(true);
    expect(isAccountNeedsReauth(MAIN_CODEX_ACCOUNT_ID)).toBe(true);
    clearAccountNeedsReauth(MAIN_CODEX_ACCOUNT_ID);
  });

  test("main account 401 with an expired access token is terminal (#1932)", async () => {
    writeFileSync(join(TEST_CODEX_HOME, "auth.json"), JSON.stringify({
      tokens: { access_token: jwtWithExp(1), account_id: "acct-main" },
    }));
    globalThis.fetch = (async () => new Response("", { status: 401 })) as typeof fetch;

    const req = new Request("http://localhost/api/codex-auth/accounts?refresh=1");
    const resp = await handleCodexAuthAPI(req, new URL(req.url), makeConfig());
    const data = await resp!.json() as { accounts: Array<{ id: string; needsReauth?: boolean }> };

    expect(data.accounts.find(account => account.id === MAIN_CODEX_ACCOUNT_ID)?.needsReauth).toBe(true);
    expect(isAccountNeedsReauth(MAIN_CODEX_ACCOUNT_ID)).toBe(true);
    clearAccountNeedsReauth(MAIN_CODEX_ACCOUNT_ID);
  });

  test("main account invalid-workspace 403 is terminal but a generic 403 is not (#327)", async () => {
    writeFileSync(join(TEST_CODEX_HOME, "auth.json"), JSON.stringify({
      tokens: { access_token: "workspace-main", account_id: "acct-main" },
    }));
    globalThis.fetch = (async () => Response.json(
      { detail: { code: "invalid_workspace_selected" } },
      { status: 403 },
    )) as typeof fetch;

    const terminalReq = new Request("http://localhost/api/codex-auth/accounts?refresh=1");
    const terminalResp = await handleCodexAuthAPI(terminalReq, new URL(terminalReq.url), makeConfig());
    const terminalData = await terminalResp!.json() as { accounts: Array<{ id: string; needsReauth?: boolean }> };
    expect(terminalData.accounts.find(account => account.id === MAIN_CODEX_ACCOUNT_ID)?.needsReauth).toBe(true);

    clearAccountNeedsReauth(MAIN_CODEX_ACCOUNT_ID);
    globalThis.fetch = (async () => Response.json(
      { error: { code: "permission_denied" } },
      { status: 403 },
    )) as typeof fetch;
    const genericReq = new Request("http://localhost/api/codex-auth/accounts?refresh=1");
    const genericResp = await handleCodexAuthAPI(genericReq, new URL(genericReq.url), makeConfig());
    const genericData = await genericResp!.json() as { accounts: Array<{ id: string; needsReauth?: boolean }> };

    expect(genericData.accounts.find(account => account.id === MAIN_CODEX_ACCOUNT_ID)?.needsReauth).toBe(false);
    expect(isAccountNeedsReauth(MAIN_CODEX_ACCOUNT_ID)).toBe(false);
  });

  test("successful main account refresh clears a prior needsReauth mark (#327)", async () => {
    writeFileSync(join(TEST_CODEX_HOME, "auth.json"), JSON.stringify({
      tokens: { access_token: "fresh-main", account_id: "acct-main" },
    }));
    markAccountNeedsReauth(MAIN_CODEX_ACCOUNT_ID);
    globalThis.fetch = (async () => Response.json({
      email: "main@example.test",
      plan_type: "pro",
      rate_limit: { primary_window: { used_percent: 10, reset_at: 1783000000 } },
    })) as typeof fetch;

    const req = new Request("http://localhost/api/codex-auth/accounts?refresh=1");
    const resp = await handleCodexAuthAPI(req, new URL(req.url), makeConfig());
    const data = await resp!.json() as { accounts: Array<{ id: string; needsReauth?: boolean }> };

    expect(data.accounts.find(account => account.id === MAIN_CODEX_ACCOUNT_ID)?.needsReauth).toBe(false);
    expect(isAccountNeedsReauth(MAIN_CODEX_ACCOUNT_ID)).toBe(false);
  });

  test("a background main account refresh does not retract a reauth quarantine (#327)", async () => {
    // #327's own repro: the token is valid, but its workspace can no longer be
    // selected, so Responses traffic answers 403 and quarantines the account.
    // /wham/usage is a different backend path and keeps answering 200 for that same
    // token, so the periodic refresh must not read its own 200 as proof the account
    // can serve traffic again — doing so returned the account to rotation, the next
    // request failed identically and re-marked it, and needsReauth never settled.
    writeFileSync(join(TEST_CODEX_HOME, "auth.json"), JSON.stringify({
      tokens: { access_token: "live-main", account_id: "acct-main" },
    }));
    markAccountNeedsReauth(MAIN_CODEX_ACCOUNT_ID);
    clearMainAccountInfoCache();
    let usageCalls = 0;
    globalThis.fetch = (async () => {
      usageCalls += 1;
      return Response.json({
        email: "main@example.test",
        plan_type: "pro",
        rate_limit: { primary_window: { used_percent: 10, reset_at: 1783000000 } },
      });
    }) as typeof fetch;

    expect((await fetchMainAccountInfo(false)).email).toBe("main@example.test");
    // The probe really ran and really succeeded — the quarantine survives it anyway.
    expect(usageCalls).toBe(1);
    expect(isAccountNeedsReauth(MAIN_CODEX_ACCOUNT_ID)).toBe(true);

    // An explicit refresh is an operator asking to re-evaluate, so it stays
    // authoritative and still clears the flag (the test above pins that direction).
    clearMainAccountInfoCache();
    expect((await fetchMainAccountInfo(true)).email).toBe("main@example.test");
    expect(isAccountNeedsReauth(MAIN_CODEX_ACCOUNT_ID)).toBe(false);
  });

  test("an identity-change retry does not upgrade a background refresh into an explicit one (#327)", async () => {
    // `retryMainAccountInfoIfIdentityChanged` re-enters with forceRefresh=true so it can
    // re-read past a now-stale cache. That argument must not double as operator intent:
    // a background poll that crosses an identity change would otherwise come back with
    // the authority to retract a quarantine it was never allowed to touch.
    writeFileSync(join(TEST_CODEX_HOME, "auth.json"), JSON.stringify({
      tokens: { access_token: "live-main", account_id: "acct-before" },
    }));
    clearMainAccountInfoCache();
    let usageCalls = 0;
    globalThis.fetch = (async () => {
      usageCalls += 1;
      if (usageCalls === 1) {
        // Identity changes on disk mid-probe. The retry's purge legitimately drops the
        // *previous* identity's runtime state — that is not what this test is about.
        writeFileSync(join(TEST_CODEX_HOME, "auth.json"), JSON.stringify({
          tokens: { access_token: "live-main", account_id: "acct-after" },
        }));
      } else {
        // Real traffic quarantines the *new* identity while the retry probe is in
        // flight, exactly as recordCodexUpstreamOutcome does on a 401/403.
        markAccountNeedsReauth(MAIN_CODEX_ACCOUNT_ID);
      }
      return Response.json({
        email: "main@example.test",
        plan_type: "pro",
        rate_limit: { primary_window: { used_percent: 10, reset_at: 1783000000 } },
      });
    }) as typeof fetch;

    await fetchMainAccountInfo(false);

    // The retry really fired — otherwise this proves nothing about the retry path.
    expect(usageCalls).toBeGreaterThan(1);
    expect(isAccountNeedsReauth(MAIN_CODEX_ACCOUNT_ID)).toBe(true);
  });

  test("BUG-R327: main account exposes and updates needsReauth from WHAM auth responses", async () => {
    writeFileSync(join(TEST_CODEX_HOME, "auth.json"), JSON.stringify({
      tokens: {
        access_token: "main-access",
        account_id: "main-account",
      },
    }));
    let status = 401;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      expect(String(input)).toBe("https://chatgpt.com/backend-api/wham/usage");
      return status === 200
        ? new Response(JSON.stringify({ email: "main@example.test", plan_type: "plus" }), {
            status,
            headers: { "Content-Type": "application/json" },
          })
        : new Response(null, { status });
    }) as typeof fetch;

    const listMain = async (): Promise<{ needsReauth: boolean }> => {
      const req = new Request("http://localhost/api/codex-auth/accounts?refresh=1", { method: "GET" });
      const resp = await handleCodexAuthAPI(req, new URL(req.url), makeConfig());
      const data = await resp!.json() as { accounts: Array<{ id: string; needsReauth: boolean }> };
      return data.accounts.find(account => account.id === "__main__")!;
    };

    expect((await listMain()).needsReauth).toBe(true);
    status = 403;
    expect((await listMain()).needsReauth).toBe(true);
    status = 200;
    expect((await listMain()).needsReauth).toBe(false);
  });

  test("maskEmail hides local account names", () => {
    expect(maskEmail("a@example.test")).toBe("*@example.test");
    expect(maskEmail("ab@example.test")).toBe("a*@example.test");
    expect(maskEmail("abcd@example.test")).toBe("a***d@example.test");
    expect(maskEmail("Codex App login")).toBe("Codex App login");
    expect(maskEmail(null)).toBeNull();
  });

  test("GET /api/codex-auth/accounts masks pool account email", async () => {
    const config = makeConfig({
      codexAccounts: [{ id: "pool-mask", email: "person@example.test", isMain: false }],
    });
    saveCodexAccountCredential("pool-mask", {
      accessToken: "access-mask",
      refreshToken: "refresh-mask",
      expiresAt: Date.now() + 5 * 60_000,
      chatgptAccountId: "acct-mask",
    });
    updateAccountQuota("pool-mask", 10);

    const req = new Request("http://localhost/api/codex-auth/accounts", { method: "GET" });
    const resp = await handleCodexAuthAPI(req, new URL(req.url), config);
    const data = await resp!.json() as { accounts: { id: string; email: string }[] };

    expect(data.accounts.find(a => a.id === "pool-mask")?.email).toBe("p***n@example.test");
  });

  /**
   * #3859 — a self-hosted operator managing many Codex accounts could not tell them apart,
   * because every projection masked unconditionally. The opt-out is config-scoped and defaults
   * to masked; these two cases pin both ends of that switch on the surface the operator uses.
   */
  test("GET /api/codex-auth/accounts reveals pool and main emails when the operator opts out", async () => {
    const config = makeConfig({
      codexAccounts: [{ id: "pool-reveal", email: "person@example.test", isMain: false }],
      privacy: { maskEmails: false },
    });
    saveCodexAccountCredential("pool-reveal", {
      accessToken: "access-reveal",
      refreshToken: "refresh-reveal",
      expiresAt: Date.now() + 5 * 60_000,
      chatgptAccountId: "acct-reveal",
    });
    updateAccountQuota("pool-reveal", 10);

    const req = new Request("http://localhost/api/codex-auth/accounts", { method: "GET" });
    const resp = await handleCodexAuthAPI(req, new URL(req.url), config);
    const data = await resp!.json() as { accounts: Array<{ id: string; email: string }> };

    expect(data.accounts.find(a => a.id === "pool-reveal")?.email).toBe("person@example.test");
    // The flag moves the projection, never the credential store: no token may ride along.
    expect(JSON.stringify(data)).not.toContain("access-reveal");
    expect(JSON.stringify(data)).not.toContain("refresh-reveal");
  });

  test("GET /api/codex-auth/accounts keeps masking for an explicit true and a malformed value", async () => {
    for (const privacy of [
      { maskEmails: true },
      {},
      { maskEmails: "false" } as unknown as { maskEmails?: boolean },
    ]) {
      const config = makeConfig({
        codexAccounts: [{ id: "pool-still-masked", email: "person@example.test", isMain: false }],
        privacy,
      });
      saveCodexAccountCredential("pool-still-masked", {
        accessToken: "access-still-masked",
        refreshToken: "refresh-still-masked",
        expiresAt: Date.now() + 5 * 60_000,
        chatgptAccountId: "acct-still-masked",
      });
      updateAccountQuota("pool-still-masked", 10);

      const req = new Request("http://localhost/api/codex-auth/accounts", { method: "GET" });
      const resp = await handleCodexAuthAPI(req, new URL(req.url), config);
      const data = await resp!.json() as { accounts: Array<{ id: string; email: string }> };

      expect(data.accounts.find(a => a.id === "pool-still-masked")?.email).toBe("p***n@example.test");
      expect(JSON.stringify(data)).not.toContain("person@example.test");
    }
  });

  test("GET /api/codex-auth/accounts omits a malformed persisted plan", async () => {
    const config = makeConfig({
      codexAccounts: [
        { id: "pool-invalid-plan", email: "invalid@example.test", plan: { tier: "go" }, isMain: false },
      ] as unknown as EpxConfig["codexAccounts"],
    });
    saveCodexAccountCredential("pool-invalid-plan", {
      accessToken: "access-invalid-plan",
      refreshToken: "refresh-invalid-plan",
      expiresAt: Date.now() + 5 * 60_000,
      chatgptAccountId: "acct-invalid-plan",
    });
    updateAccountQuota("pool-invalid-plan", 91, 111, 33, 333);

    const req = new Request("http://localhost/api/codex-auth/accounts", { method: "GET" });
    const resp = await handleCodexAuthAPI(req, new URL(req.url), config);
    const data = await resp!.json() as {
      accounts: Array<{ id: string; plan?: unknown; quota?: Record<string, unknown> }>;
    };
    const account = data.accounts.find(row => row.id === "pool-invalid-plan");

    expect(resp?.status).toBe(200);
    expect(account).not.toHaveProperty("plan");
    expect(account?.quota).toMatchObject({ weeklyPercent: 91, monthlyPercent: 33 });
  });

  test("GET /api/codex-auth/accounts exposes only 30d quota for go and free plans", async () => {
    const config = makeConfig({
      codexAccounts: [
        { id: "pool-go", email: "go@example.test", plan: "go", isMain: false },
        { id: "pool-free", email: "free@example.test", plan: "free", isMain: false },
      ],
    });
    for (const id of ["pool-go", "pool-free"]) {
      saveCodexAccountCredential(id, {
        accessToken: `access-${id}`,
        refreshToken: `refresh-${id}`,
        expiresAt: Date.now() + 5 * 60_000,
        chatgptAccountId: `acct-${id}`,
      });
      updateAccountQuota(id, 91, 111, 33, 333);
    }

    const req = new Request("http://localhost/api/codex-auth/accounts", { method: "GET" });
    const resp = await handleCodexAuthAPI(req, new URL(req.url), config);
    const data = await resp!.json() as { accounts: Array<{ id: string; quota?: Record<string, unknown> }> };

    for (const id of ["pool-go", "pool-free"]) {
      const quota = data.accounts.find(a => a.id === id)?.quota;
      expect(quota).toMatchObject({ monthlyPercent: 33, monthlyResetAt: 333 });
      expect(quota).not.toHaveProperty("weeklyPercent");
      expect(quota).not.toHaveProperty("weeklyResetAt");
    }
  });

  test("GET /api/codex-auth/accounts maps go tertiary quota response to 30d display quota", async () => {
    const config = makeConfig({
      codexAccounts: [{ id: "pool-go-primary", email: "go-primary@example.test", plan: "go", isMain: false }],
    });
    saveCodexAccountCredential("pool-go-primary", {
      accessToken: "access-go-primary",
      refreshToken: "refresh-go-primary",
      expiresAt: Date.now() + 5 * 60_000,
      chatgptAccountId: "acct-go-primary",
    });
    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = async (input: RequestInfo | URL) => {
        if (String(input).includes("/backend-api/wham/usage")) {
          return new Response(JSON.stringify({
            rate_limit: {
              secondary_window: { used_percent: 99, reset_at: 1782000000 },
              tertiary_window: { used_percent: 42, reset_at: 1783000000 },
            },
            rate_limit_reset_credits: { available_count: 1 },
          }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        return originalFetch(input);
      };

      const req = new Request("http://localhost/api/codex-auth/accounts?refresh=1", { method: "GET" });
      const resp = await handleCodexAuthAPI(req, new URL(req.url), config);
      const data = await resp!.json() as { accounts: Array<{ id: string; quota?: Record<string, unknown> }> };
      const quota = data.accounts.find(a => a.id === "pool-go-primary")?.quota;
      expect(quota).toMatchObject({ monthlyPercent: 42, monthlyResetAt: 1783000000, resetCredits: 1 });
      expect(quota).not.toHaveProperty("weeklyPercent");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("GET /api/codex-auth/accounts whitelists pool account response fields", async () => {
    const config = makeConfig({
      codexAccounts: [{
        id: "pool-safe",
        email: "person@example.test",
        plan: "Plus",
        chatgptAccountId: "acct-config-secret",
        logLabel: "work",
        isMain: false,
      }],
    });
    saveCodexAccountCredential("pool-safe", {
      accessToken: "access-safe",
      refreshToken: "refresh-safe",
      expiresAt: Date.now() + 5 * 60_000,
      chatgptAccountId: "acct-credential-secret",
    });
    updateAccountQuota("pool-safe", 10);

    const req = new Request("http://localhost/api/codex-auth/accounts", { method: "GET" });
    const resp = await handleCodexAuthAPI(req, new URL(req.url), config);
    const data = await resp!.json() as { accounts: Array<Record<string, unknown>> };
    const pool = data.accounts.find(a => a.id === "pool-safe")!;

    expect(pool).toMatchObject({
      id: "pool-safe",
      email: "p***n@example.test",
      plan: "Plus",
      logLabel: fallbackCodexAccountLogLabel("pool-safe"),
      isMain: false,
      hasCredential: true,
    });
    expect(pool).not.toHaveProperty("chatgptAccountId");
    expect(JSON.stringify(pool)).not.toContain("acct-config-secret");
    expect(JSON.stringify(pool)).not.toContain("acct-credential-secret");
  });

  test("GET /api/codex-auth/accounts exposes the effective label for legacy pool and main accounts", async () => {
    const config = makeConfig();
    seedPoolAccount(config, { id: "legacy-pool", email: "legacy@example.test" });
    updateAccountQuota("legacy-pool", 10);

    const req = new Request("http://localhost/api/codex-auth/accounts", { method: "GET" });
    const resp = await handleCodexAuthAPI(req, new URL(req.url), config);
    const data = await resp!.json() as { accounts: CodexAuthAccountDto[] };

    expect(data.accounts.find(account => account.id === "legacy-pool")?.logLabel)
      .toBe(fallbackCodexAccountLogLabel("legacy-pool"));
    expect(data.accounts.find(account => account.id === MAIN_CODEX_ACCOUNT_ID)?.logLabel).toBe("main");
    expect(config.codexAccounts?.[0]?.logLabel).toBeUndefined();
  });

  test("POST /api/codex-auth/accounts disables manual import by default before writing credentials", async () => {
    const req = new Request("http://localhost/api/codex-auth/accounts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(manualImportBody({ id: "manual-disabled" })),
    });
    const resp = await handleCodexAuthAPI(req, new URL(req.url), {} as any);
    const body = await resp!.json() as { error: string; code: string };

    expect(resp!.status).toBe(403);
    expect(body.code).toBe("manual_import_disabled");
    expect(getCodexAccountCredential("manual-disabled")).toBeNull();
  });

  test("POST /api/codex-auth/accounts ignores the legacy opt-in before parsing JSON", async () => {
    enableManualImport();
    const req = new Request("http://localhost/api/codex-auth/accounts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "not json",
    });
    const resp = await handleCodexAuthAPI(req, new URL(req.url), {} as any);
    const body = await resp!.json() as { code: string };

    expect(resp!.status).toBe(403);
    expect(body.code).toBe("manual_import_disabled");
  });

  test("POST /api/codex-auth/accounts ignores the legacy opt-in and performs no work", async () => {
    enableManualImport();
    let fetched = false;
    globalThis.fetch = (async () => {
      fetched = true;
      return new Response("unexpected", { status: 500 });
    }) as typeof fetch;
    const config = makeConfig();
    const before = structuredClone(config);
    const req = new Request("http://localhost/api/codex-auth/accounts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(manualImportBody({ id: "manual-opt-in-ignored" })),
    });
    const resp = await handleCodexAuthAPI(req, new URL(req.url), config);

    expect(resp!.status).toBe(403);
    expect(await resp!.json()).toMatchObject({ code: "manual_import_disabled" });
    expect(fetched).toBe(false);
    expect(config).toEqual(before);
    expect(getCodexAccountCredential("manual-opt-in-ignored")).toBeNull();
  });

  test("GET /api/codex-auth/active returns expected shape", async () => {
    const req = new Request("http://localhost/api/codex-auth/active", { method: "GET" });
    const url = new URL(req.url);
    const resp = await handleCodexAuthAPI(req, url, {} as any);
    const data = await resp!.json() as Record<string, unknown>;
    expect("activeCodexAccountId" in data).toBe(true);
    expect(typeof data.autoSwitchThreshold).toBe("number");
  });

  test("GET /api/codex-auth/active reflects live runtime config", async () => {
    const config = makeConfig({
      activeCodexAccountId: "pool-live",
      autoSwitchThreshold: 55,
      codexAccounts: [{ id: "pool-live", email: "pool-live@example.test", isMain: false }],
    });
    const req = new Request("http://localhost/api/codex-auth/active", { method: "GET" });
    const resp = await handleCodexAuthAPI(req, new URL(req.url), config);
    const data = await resp!.json() as { activeCodexAccountId: string | null; autoSwitchThreshold: number };
    expect(data).toEqual({
      activeCodexAccountId: "pool-live",
      pinned: false,
      pinnedAccountId: null,
      autoSwitchThreshold: 55,
      upstreamFailoverThreshold: 3,
      accountPoolStrategy: "quota",
      accountPoolStickyLimit: 1,
    });
  });

  test("GET /api/codex-auth/accounts returns large live pools without dropping entries", async () => {
    const config = makeConfig({
      codexAccounts: Array.from({ length: 30 }, (_, i) => ({
        id: `pool-${i + 1}`,
        email: `pool-${i + 1}@example.test`,
        isMain: false,
      })),
    });
    const req = new Request("http://localhost/api/codex-auth/accounts", { method: "GET" });
    const resp = await handleCodexAuthAPI(req, new URL(req.url), config);
    const data = await resp!.json() as { accounts: { id: string; isMain: boolean }[] };
    expect(data.accounts.filter(a => !a.isMain).map(a => a.id)).toHaveLength(30);
    expect(data.accounts.at(-1)?.id).toBe("pool-30");
  });

});
