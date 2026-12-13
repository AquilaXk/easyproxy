import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { managementFetch as fetch } from "../helpers/server/management-auth";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveConfig } from "../../src/config";
import { startServer } from "../../src/server";
import { gatherRoutedModels as gatherRoutedModelsDirect } from "../../src/codex/catalog";
import type { EpxConfig } from "../../src/types";
import { installIsolatedCodexHome, type IsolatedCodexHome } from "../helpers/codex/isolated-codex-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { withStubbedProviderFetch } from "../helpers/codex/catalog-provider-fetch";
import { getAccountSet } from "../../src/oauth/store";
import { getValidAccessSnapshotForAccount } from "../../src/oauth";
import { handleOauthAccountRoutes } from "../../src/server/management/oauth-account-routes";
import { createManagementSessionControl, managementPrincipal, requireManagementAuth, type ManagementAuthState } from "../../src/server/management-auth";
import { handleSessionRoutes } from "../../src/server/management/session-routes";
import type { ManagementContext } from "../../src/server/management/context";
import { publishAccountSelection } from "../../src/lib/account-selection-events";
import {
  createLocalManagementReadCapability, LOCAL_MANAGEMENT_CAPABILITY_TTL_MS,
  LOCAL_MANAGEMENT_CAPABILITY_EXPIRES_AT_HEADER, LOCAL_MANAGEMENT_CAPABILITY_HEADER,
  LOCAL_MANAGEMENT_EXPECTED_PID_HEADER, LOCAL_MANAGEMENT_NONCE_HEADER,
} from "../../src/lib/local-management-capability";

function selectionSessionFixture() {
  const origin = "http://127.0.0.1:10100";
  const token = "epx_session_selection_liveness_test";
  const state: Extract<ManagementAuthState, { available: true }> = {
    available: true, token: "epx_admin_selection_test", source: "environment",
    sessions: new Map([[token, {
      serverOrigin: origin, browserOrigin: origin, csrfToken: "selection-csrf",
      expiresAt: Date.now() + 60_000, issuance: "loopback",
    }]]), pairingGrants: new Map(),
  };
  const req = new Request(`${origin}/api/accounts/events`, { headers: {
    Host: "127.0.0.1:10100", Origin: origin, "x-easyproxy-gui-origin": origin,
    "x-easyproxy-api-key": token, "x-easyproxy-csrf-token": "selection-csrf",
  } });
  const ctx: ManagementContext = {
    req, url: new URL(req.url), config: baseConfig(), deps: {}, version: "test",
    principal: "gui-session", sessionControl: createManagementSessionControl(state),
    convergeCodexCatalog: async () => ({ status: "failed", reason: "disk" }),
    syncClaudeAgentDefsBestEffort: async () => {},
  };
  // Cache this Request's original admission: subsequent stream checks must ignore it.
  expect(requireManagementAuth(req, state, ctx.config)).toBeNull();
  return { ctx, state, token };
}

let testDir = "";
let previousHome: string | undefined;
let isolatedCodexHome: IsolatedCodexHome | null = null;
const originalFetch = globalThis.fetch;

const gatherRoutedModels: typeof gatherRoutedModelsDirect = config =>
  gatherRoutedModelsDirect(withStubbedProviderFetch(config));

function baseConfig(): EpxConfig {
  return {
    port: 0,
    hostname: "127.0.0.1",
    defaultProvider: "anthropic",
    providers: {
      anthropic: { adapter: "anthropic", baseUrl: "https://api.anthropic.com", authMode: "oauth" },
    },
  } as EpxConfig;
}

function writeAccounts(): void {
  writeFileSync(join(testDir, "auth.json"), JSON.stringify({
    anthropic: {
      activeAccountId: "aaaa1111",
      accounts: [
        { id: "aaaa1111", credential: { access: "t1", refresh: "r1", expires: 9999999999999, email: "first@example.com", accountId: "acct-1", source: "oauth" } },
        { id: "bbbb2222", credential: { access: "t2", refresh: "r2", expires: 9999999999999, email: "second@example.com", accountId: "acct-2", source: "oauth" } },
      ],
    },
  }), { mode: 0o600 });
}

function enableXaiAccounts(configureProvider = true): void {
  const config = baseConfig();
  if (configureProvider) {
    config.providers.xai = {
      adapter: "openai-chat",
      baseUrl: "https://api.x.ai/v1",
      authMode: "oauth",
    } as EpxConfig["providers"][string];
  }
  saveConfig(config);

  const authPath = join(testDir, "auth.json");
  const auth = JSON.parse(readFileSync(authPath, "utf8")) as Record<string, unknown>;
  auth.xai = {
    activeAccountId: "xa111111",
    accounts: [
      { id: "xa111111", credential: { access: "xai-1", refresh: "refresh-1", expires: 9999999999999, email: "first@example.test", accountId: "xa-account-1" } },
      { id: "xa222222", credential: { access: "xai-2", refresh: "refresh-2", expires: 9999999999999, email: "second@example.test", accountId: "xa-account-2" } },
    ],
  };
  writeFileSync(authPath, JSON.stringify(auth), { mode: 0o600 });
}

beforeEach(() => {
  previousHome = process.env.EASYPROXY_HOME;
  isolatedCodexHome = installIsolatedCodexHome("epx-oauth-accounts-codex-");
  testDir = mkdtempSync(join(tmpdir(), "epx-oauth-accounts-"));
  process.env.EASYPROXY_HOME = testDir;
  saveConfig(baseConfig());
  writeAccounts();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (previousHome === undefined) delete process.env.EASYPROXY_HOME;
  else process.env.EASYPROXY_HOME = previousHome;
  isolatedCodexHome?.restore();
  isolatedCodexHome = null;
  if (testDir) removeTreeWithRetry(testDir);
});

describe("multiauth accounts API", () => {
  test("selection events require management authentication", async () => {
    const server = startServer(0);
    try {
      const response = await originalFetch(new URL("/api/accounts/events", server.url));
      expect(response.status).toBe(401);
      await response.body?.cancel();
    } finally { await server.stop(true); }
  });

  test("selection event streams bound subscribers and release cancelled connections", async () => {
    const { accountSelectionStream } = await import("../../src/server/management/account-selection-stream");
    const streams: Response[] = [];
    try {
      for (let i = 0; i < 64; i++) {
        const response = accountSelectionStream(new Request("http://localhost/api/accounts/events"), () => true);
        expect(response.status).toBe(200);
        streams.push(response);
      }
      expect(accountSelectionStream(new Request("http://localhost/api/accounts/events"), () => true).status).toBe(429);
    } finally {
      await Promise.all(streams.map(response => response.body!.cancel()));
    }
    const response = accountSelectionStream(new Request("http://localhost/api/accounts/events"), () => true);
    expect(response.status).toBe(200);
    await response.body!.cancel();
  });

  test("selection event route denies admission without a current session validator", async () => {
    const { ctx } = selectionSessionFixture();
    const response = await handleOauthAccountRoutes({ ...ctx, sessionControl: undefined });
    try { expect(response?.status).toBe(401); }
    finally { await response?.body?.cancel(); }
  });

  test.each(["false", "throw"] as const)("selection stream denies an initial validator result of %s", async result => {
    const { accountSelectionStream } = await import("../../src/server/management/account-selection-stream");
    const response = accountSelectionStream(new Request("http://localhost/api/accounts/events"), () => {
      if (result === "throw") throw new Error("validator unavailable");
      return false;
    });
    try { expect(response.status).toBe(401); }
    finally { await response.body?.cancel(); }
  });

  test.each(["logout", "expiry"] as const)("selection stream stops publishing after GUI %s despite cached request admission", async change => {
    const { ctx, state, token } = selectionSessionFixture();
    const response = await handleOauthAccountRoutes(ctx);
    expect(response?.status).toBe(200);
    const reader = response!.body!.getReader();
    try {
      expect(new TextDecoder().decode((await reader.read()).value)).toContain("event: ready");
      if (change === "logout") {
        const req = new Request(new URL("/api/session/logout", ctx.req.url), { method: "POST", headers: ctx.req.headers });
        expect(requireManagementAuth(req, state, ctx.config)).toBeNull();
        expect(handleSessionRoutes({ ...ctx, req, url: new URL(req.url) })?.status).toBe(200);
      } else {
        state.sessions.get(token)!.expiresAt = Date.now() - 1;
      }
      expect(requireManagementAuth(ctx.req, state, ctx.config)).toBeNull(); // Deliberately memoized.
      const pending = reader.read();
      publishAccountSelection("private-provider", "oauth");
      // Nothing was queued before revocation, so the stream closes quietly instead of
      // erroring; the pending read resolves done and the post-revocation frame is never sent.
      await expect(pending).resolves.toMatchObject({ done: true });
    } finally { await reader.cancel().catch(() => undefined); }
  });

  test("selection heartbeat revalidates expiry without extending a remote session", async () => {
    const { ctx, state, token } = selectionSessionFixture();
    const session = state.sessions.get(token)!;
    session.issuance = "pairing";
    const expiresAt = session.expiresAt;
    const interval = spyOn(globalThis, "setInterval");
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const response = await handleOauthAccountRoutes(ctx);
      reader = response!.body!.getReader();
      await reader.read();
      const tick = interval.mock.calls.find(call => call[1] === 15_000)?.[0];
      if (typeof tick !== "function") throw new Error("selection heartbeat not registered");
      tick();
      expect(new TextDecoder().decode((await reader.read()).value)).toContain(": heartbeat");
      expect(session.expiresAt).toBe(expiresAt);
      session.expiresAt = Date.now() - 1;
      const pending = reader.read();
      tick();
      await expect(pending).resolves.toMatchObject({ done: true });
    } finally {
      await reader?.cancel().catch(() => undefined);
      interval.mockRestore();
    }
  });

  test("selection stream discards frames queued before revocation instead of draining them", async () => {
    const { ctx, state, token } = selectionSessionFixture();
    const interval = spyOn(globalThis, "setInterval");
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const response = await handleOauthAccountRoutes(ctx);
      expect(response?.status).toBe(200);
      reader = response!.body!.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toContain("event: ready");
      // No pending read: this event stays queued in the controller when the session expires.
      publishAccountSelection("queued-provider", "oauth");
      state.sessions.get(token)!.expiresAt = Date.now() - 1;
      const tick = interval.mock.calls.find(call => call[1] === 15_000)?.[0];
      if (typeof tick !== "function") throw new Error("selection heartbeat not registered");
      tick();
      // A non-empty queue still takes the error path: the queued frame is discarded and the
      // revoked consumer rejects instead of ever draining it.
      await expect(reader.read()).rejects.toMatchObject({ name: "NotAllowedError" });
    } finally {
      await reader?.cancel().catch(() => undefined);
      interval.mockRestore();
    }
  });

  test("management session liveness rereads revoked sessions and the current admin token", () => {
    const { ctx, state, token } = selectionSessionFixture();
    const control = ctx.sessionControl!;
    expect(control.isCurrent(ctx.req, ctx.config)).toBe(true);
    expect(control.revokeCurrent(ctx.req)).toBe(true);
    expect(control.isCurrent(ctx.req, ctx.config)).toBe(false);
    expect(state.sessions.has(token)).toBe(false);
    const adminReq = new Request(ctx.req.url, { headers: { "x-easyproxy-api-key": state.token } });
    expect(requireManagementAuth(adminReq, state, ctx.config)).toBeNull();
    expect(control.isCurrent(adminReq, ctx.config)).toBe(true);
    state.token = "epx_admin_rotated_selection_test";
    expect(control.isCurrent(adminReq, ctx.config)).toBe(false);
    expect(createManagementSessionControl({ available: false, reason: "test" }).isCurrent(adminReq, ctx.config)).toBe(false);
  });

  test("selection events notify only after the new active account is committed", async () => {
    const server = startServer(0);
    const abort = new AbortController();
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const response = await fetch(new URL("/api/accounts/events", server.url), { signal: abort.signal });
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("text/event-stream");
      reader = response.body!.getReader();
      const ready = new TextDecoder().decode((await reader.read()).value);
      expect(ready).toContain("event: ready");
      const eventRead = reader.read();
      const selected = await fetch(new URL("/api/oauth/accounts/active", server.url), {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: "anthropic", accountId: "bbbb2222" }),
      });
      expect(selected.status).toBe(200);
      const notification = new TextDecoder().decode((await eventRead).value);
      expect(notification).toContain("event: account-selection");
      expect(notification).toContain('"provider":"anthropic"');
      expect(notification).not.toContain("bbbb2222");
      expect(notification).not.toContain("t2");
      expect(getAccountSet("anthropic")?.activeAccountId).toBe("bbbb2222");
    } finally {
      await reader?.cancel();
      abort.abort();
      await server.stop(true);
    }
  });

  test("GET lists masked accounts with active flag", async () => {
    const server = startServer(0);
    try {
      const res = await fetch(new URL("/api/oauth/accounts?provider=anthropic", server.url));
      expect(res.status).toBe(200);
      const body = await res.json() as { activeAccountId: string; accounts: Array<{ id: string; email?: string; active: boolean }> };
      expect(body.activeAccountId).toBe("aaaa1111");
      expect(body.accounts.length).toBe(2);
      const emails = body.accounts.map(a => a.email ?? "");
      expect(emails.some(e => e.includes("first@example.com"))).toBe(false); // masked
      expect(body.accounts.find(a => a.id === "aaaa1111")?.active).toBe(true);
      const raw = JSON.stringify(body);
      expect(raw.includes("t1")).toBe(false); // no tokens
    } finally {
      await server.stop(true);
    }
  });

  test.each(["local-read-capability", "gui-session", "admin-token"] as const)(
    "GET projects the Anthropic organization name according to the %s principal", async principal => {
      const path = "/api/oauth/accounts?provider=anthropic";
      const { ctx, state } = selectionSessionFixture();
      const url = new URL(path, ctx.req.url);
      const headers = new Headers(ctx.req.headers);
      if (principal === "admin-token") headers.set("x-easyproxy-api-key", state.token);
      const local = { attestationSecret: "D".repeat(43), pid: process.pid, port: Number(url.port) };
      if (principal === "local-read-capability") {
        headers.delete("x-easyproxy-api-key");
        const nonce = randomBytes(32).toString("base64url");
        const expiresAt = Date.now() + LOCAL_MANAGEMENT_CAPABILITY_TTL_MS;
        const capability = createLocalManagementReadCapability(local.attestationSecret, nonce, "GET", path, local.pid, local.port, expiresAt);
        expect(capability).not.toBeNull();
        headers.set(LOCAL_MANAGEMENT_CAPABILITY_HEADER, capability!);
        headers.set(LOCAL_MANAGEMENT_CAPABILITY_EXPIRES_AT_HEADER, String(expiresAt));
        headers.set(LOCAL_MANAGEMENT_EXPECTED_PID_HEADER, String(local.pid));
        headers.set(LOCAL_MANAGEMENT_NONCE_HEADER, nonce);
      }
      const req = new Request(url, { headers });
      const admitted = managementPrincipal(req, state, ctx.config, local);
      expect(admitted).toBe(principal);
      const authPath = join(testDir, "auth.json");
      const auth = JSON.parse(readFileSync(authPath, "utf8"));
      auth.anthropic.accounts[0].credential.organizationName = "Synthetic Workspace";
      writeFileSync(authPath, JSON.stringify(auth), { mode: 0o600 });
      const response = await handleOauthAccountRoutes({ ...ctx, req, url, principal: admitted ?? undefined });
      expect(response?.status).toBe(200);
      const body = await response!.json() as { accounts: Array<{ id: string; organizationName?: string }> };
      const row = body.accounts.find(account => account.id === "aaaa1111");
      expect(row).toBeDefined();
      if (principal === "local-read-capability") expect(row).not.toHaveProperty("organizationName");
      else expect(row?.organizationName).toBe("Synthetic Workspace");
    },
  );

  test("GET keeps the account label masked by default and keeps maskedLabel masked", async () => {
    saveConfig({ ...baseConfig(), privacy: { maskEmails: "false" } } as unknown as EpxConfig);
    const server = startServer(0);
    try {
      const res = await fetch(new URL("/api/oauth/accounts?provider=anthropic", server.url));
      expect(res.status).toBe(200);
      const body = await res.json() as { accounts: Array<{ id: string; accountLabel?: string; maskedLabel?: string }> };
      const first = body.accounts.find(account => account.id === "aaaa1111");
      expect(first?.accountLabel).toBe("f***t@example.com");
      expect(first?.maskedLabel).toBe("f***t@example.com");
      expect(JSON.stringify(body).includes("first@example.com")).toBe(false);
    } finally { await server.stop(true); }
  });

  test("GET shows the raw account label when email masking is disabled (#8286)", async () => {
    saveConfig({ ...baseConfig(), privacy: { maskEmails: false } });
    const server = startServer(0);
    try {
      const res = await fetch(new URL("/api/oauth/accounts?provider=anthropic", server.url));
      expect(res.status).toBe(200);
      const body = await res.json() as { accounts: Array<{ id: string; email?: string; accountLabel?: string; maskedLabel?: string }> };
      const first = body.accounts.find(account => account.id === "aaaa1111");
      expect(first?.email).toBe("first@example.com");
      expect(first?.accountLabel).toBe("first@example.com");
      // The tray-facing masked label keeps its contract regardless of the flag.
      expect(first?.maskedLabel).toBe("f***t@example.com");
      expect(first?.maskedLabel).not.toBe(first?.email);
    } finally { await server.stop(true); }
  });

  test("GET omits identity labels for malformed and absent stored emails", async () => {
    const authPath = join(testDir, "auth.json");
    const auth = JSON.parse(readFileSync(authPath, "utf8"));
    auth.anthropic.accounts[0].credential.email = "not-an-email";
    delete auth.anthropic.accounts[1].credential.email;
    writeFileSync(authPath, JSON.stringify(auth), { mode: 0o600 });
    const server = startServer(0);
    try {
      const res = await fetch(new URL("/api/oauth/accounts?provider=anthropic", server.url));
      const body = await res.json() as { accounts: Array<{ accountLabel?: string; maskedLabel?: string }> };
      expect(body.accounts.map(account => account.maskedLabel)).toEqual([undefined, undefined]);
      expect(body.accounts.map(account => account.accountLabel)).toEqual([undefined, undefined]);
    } finally { await server.stop(true); }
  });

  test("GET includes projected health with redacted healthSummary", async () => {
    const server = startServer(0);
    try {
      const res = await fetch(new URL("/api/oauth/accounts?provider=anthropic", server.url));
      expect(res.status).toBe(200);
      const body = await res.json() as {
        accounts: Array<{
          id: string;
          health?: { status: string };
          healthLabel?: string;
          healthSummary?: string;
          healthAction?: string;
        }>;
      };
      expect(body.accounts.length).toBe(2);
      for (const account of body.accounts) {
        expect(account.health).toBeDefined();
        expect(account.health?.status).toBeTruthy();
        expect(typeof account.healthLabel).toBe("string");
        expect(account.healthLabel!.length).toBeGreaterThan(0);
        expect(typeof account.healthSummary).toBe("string");
        expect(account.healthSummary!.includes(account.id)).toBe(false);
        expect(account.healthSummary!).toMatch(/account-…/);
      }
      const healthy = body.accounts.find(a => a.id === "aaaa1111");
      expect(healthy?.health?.status).toBe("healthy");
      expect(healthy?.healthLabel).toBe("Healthy");
    } finally {
      await server.stop(true);
    }
  });

  test("GET projects needsReauth health with action and redacted summary", async () => {
    writeFileSync(join(testDir, "auth.json"), JSON.stringify({
      anthropic: {
        activeAccountId: "aaaa1111",
        accounts: [
          {
            id: "aaaa1111",
            needsReauth: true,
            credential: {
              access: "t1",
              refresh: "r1",
              expires: 9999999999999,
              email: "first@example.com",
              accountId: "acct-1",
            },
          },
        ],
      },
    }), { mode: 0o600 });

    const server = startServer(0);
    try {
      const res = await fetch(new URL("/api/oauth/accounts?provider=anthropic", server.url));
      expect(res.status).toBe(200);
      const body = await res.json() as {
        accounts: Array<{
          id: string;
          health?: { status: string; reason?: string };
          healthLabel?: string;
          healthSummary?: string;
          healthAction?: string;
        }>;
      };
      const account = body.accounts[0]!;
      expect(account.health?.status).toBe("reauth_required");
      expect(account.healthLabel).toMatch(/Reauthentication|Refresh/);
      expect(account.healthSummary).toMatch(/account-…/);
      expect(account.healthSummary).not.toContain("aaaa1111");
      expect(account.healthSummary).not.toContain("first@example.com");
      expect(account.healthAction).toContain("epx login anthropic");
    } finally {
      await server.stop(true);
    }
  });

  test("GET reports an explicit null plan for an Anthropic account", async () => {
    writeFileSync(join(testDir, "auth.json"), JSON.stringify({
      anthropic: {
        activeAccountId: "aaaa1111",
        accounts: [
          {
            id: "aaaa1111",
            credential: {
              access: "t1",
              refresh: "r1",
              expires: 9999999999999,
              email: "first@example.com",
              accountId: "acct-1",
            },
          },
        ],
      },
    }), { mode: 0o600 });

    const server = startServer(0);
    try {
      const res = await fetch(new URL("/api/oauth/accounts?provider=anthropic", server.url));
      expect(res.status).toBe(200);
      const body = await res.json() as { accounts: Array<{ id: string; plan?: string | null }> };
      const account = body.accounts[0]!;

      // The key must be PRESENT and null, not omitted. A consumer weighting a pool by seat size
      // has to tell "this version looked and upstream did not say" apart from "this proxy is too
      // old to report a tier"; omitting the key collapses those and invites assuming a tier
      // (#3777). Anthropic's usage endpoint carries no subscription field, so null is the only
      // truthful answer available today.
      expect("plan" in account).toBe(true);
      expect(account.plan).toBeNull();
    } finally {
      await server.stop(true);
    }
  });

  test("PUT active switches; unknown account 404; unknown provider 400", async () => {
    const server = startServer(0);
    try {
      const ok = await fetch(new URL("/api/oauth/accounts/active", server.url), {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: "anthropic", accountId: "bbbb2222" }),
      });
      expect(ok.status).toBe(200);
      const after = await fetch(new URL("/api/oauth/accounts?provider=anthropic", server.url)).then(r => r.json()) as { activeAccountId: string };
      expect(after.activeAccountId).toBe("bbbb2222");

      const missing = await fetch(new URL("/api/oauth/accounts/active", server.url), {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: "anthropic", accountId: "nope" }),
      });
      expect(missing.status).toBe(404);

      const badProvider = await fetch(new URL("/api/oauth/accounts/active", server.url), {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: "not-a-provider", accountId: "x" }),
      });
      expect(badProvider.status).toBe(400);
    } finally {
      await server.stop(true);
    }
  });

  test("generic OAuth pause persists, moves active selection when possible, and permits pausing every account", async () => {
    enableXaiAccounts();
    const server = startServer(0);
    try {
      const pause = await fetch(new URL("/api/oauth/accounts/pause", server.url), {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: "xai", accountId: "xa111111", paused: true }),
      });
      expect(pause.status).toBe(200);
      expect(await pause.json()).toMatchObject({ ok: true, paused: true, activeAccountId: "xa222222" });
      expect(getAccountSet("xai")?.accounts.find(account => account.id === "xa111111")?.paused).toBe(true);

      const listed = await fetch(new URL("/api/oauth/accounts?provider=xai", server.url));
      const rows = await listed.json() as { accounts: Array<{ id: string; paused?: boolean }> };
      expect(rows.accounts.find(account => account.id === "xa111111")?.paused).toBe(true);
      expect(rows.accounts.find(account => account.id === "xa222222")?.paused).toBe(false);

      const selectingPaused = await fetch(new URL("/api/oauth/accounts/active", server.url), {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: "xai", accountId: "xa111111" }),
      });
      expect(selectingPaused.status).toBe(409);

      const pauseLast = await fetch(new URL("/api/oauth/accounts/pause", server.url), {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: "xai", accountId: "xa222222", paused: true }),
      });
      expect(pauseLast.status).toBe(200);
      expect(getAccountSet("xai")?.activeAccountId).toBe("xa222222");
      expect(getAccountSet("xai")?.accounts.find(account => account.id === "xa222222")?.paused).toBe(true);
      await expect(getValidAccessSnapshotForAccount("xai", "xa222222")).rejects.toThrow();

      const resume = await fetch(new URL("/api/oauth/accounts/pause", server.url), {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: "xai", accountId: "xa111111", paused: false }),
      });
      expect(resume.status).toBe(200);
      expect(getAccountSet("xai")?.accounts.find(account => account.id === "xa111111")?.paused).toBeUndefined();

      const resumeLast = await fetch(new URL("/api/oauth/accounts/pause", server.url), {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: "xai", accountId: "xa222222", paused: false }),
      });
      expect(resumeLast.status).toBe(200);
      expect(getAccountSet("xai")?.accounts.find(account => account.id === "xa222222")?.paused).toBeUndefined();
    } finally {
      await server.stop(true);
    }
  });

  test("built-in generic OAuth pause works when the provider config row is absent", async () => {
    enableXaiAccounts(false);
    const server = startServer(0);
    try {
      const listed = await fetch(new URL("/api/oauth/accounts?provider=xai", server.url));
      expect(listed.status).toBe(200);
      const rows = await listed.json() as { accounts: Array<{ id: string; paused?: boolean }> };
      expect(rows.accounts.find(account => account.id === "xa111111")?.paused).toBe(false);

      const paused = await fetch(new URL("/api/oauth/accounts/pause", server.url), {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: "xai", accountId: "xa111111", paused: true }),
      });
      expect(paused.status).toBe(200);
      expect(await paused.json()).toMatchObject({ ok: true, paused: true });
      expect(getAccountSet("xai")?.accounts.find(account => account.id === "xa111111")?.paused).toBe(true);
    } finally {
      await server.stop(true);
    }
  });

  test("Anthropic pause validates input, persists resume and never alters credentials", async () => {
    const before = getAccountSet("anthropic")!;
    const server = startServer(0);
    const pause = (accountId: string, paused: unknown) => fetch(new URL("/api/oauth/accounts/pause", server.url), {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ provider: "anthropic", accountId, paused }),
    });
    try {
      expect((await pause("aaaa1111", "true")).status).toBe(400);
      expect((await pause("missing", true)).status).toBe(404);
      expect(getAccountSet("anthropic")).toEqual(before);
      expect((await pause("aaaa1111", true)).status).toBe(200);
      expect((await pause("bbbb2222", true)).status).toBe(200);
      const disk = JSON.parse(readFileSync(join(testDir, "auth.json"), "utf8"));
      expect(disk.anthropic.accounts.every((row: { paused: boolean }) => row.paused)).toBe(true);
      const resumed = await pause("aaaa1111", false);
      expect(await resumed.json()).toMatchObject({ paused: false, activeAccountId: "aaaa1111", activeAccountChanged: true });
      const after = getAccountSet("anthropic")!;
      expect(after.accounts.map(row => row.credential)).toEqual(before.accounts.map(row => row.credential));
      expect(after.accounts.find(row => row.id === "aaaa1111")?.paused).toBeUndefined();
      const serialized = await fetch(new URL("/api/oauth/accounts?provider=anthropic", server.url)).then(response => response.text());
      expect(serialized).not.toContain('"access"');
      expect(serialized).not.toContain('"refresh"');
    } finally { await server.stop(true); }
  });

  test("pause API supports Anthropic but rejects a generic OAuth account behind an API-key route", async () => {
    enableXaiAccounts();
    const keyRouteConfig = baseConfig();
    keyRouteConfig.providers["xai"] = {
      adapter: "openai-chat", baseUrl: "https://api.x.ai/v1", authMode: "key",
    } as EpxConfig["providers"][string];
    saveConfig(keyRouteConfig);
    const server = startServer(0);
    try {
      const anthropicPause = await fetch(new URL("/api/oauth/accounts/pause", server.url), {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: "anthropic", accountId: "aaaa1111", paused: true }),
      });
      expect(anthropicPause.status).toBe(200);
      expect(await anthropicPause.json()).toMatchObject({ paused: true, activeAccountId: "bbbb2222" });
      const listed = await fetch(new URL("/api/oauth/accounts?provider=anthropic", server.url));
      const rows = await listed.json() as { accounts: Array<{ id: string; paused: boolean }> };
      expect(rows.accounts.find(row => row.id === "aaaa1111")?.paused).toBe(true);
      expect(rows.accounts.find(row => row.id === "bbbb2222")?.paused).toBe(false);

      const keyRoutePause = await fetch(new URL("/api/oauth/accounts/pause", server.url), {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: "xai", accountId: "xa111111", paused: true }),
      });
      expect(keyRoutePause.status).toBe(400);
      expect(getAccountSet("xai")?.accounts.find(account => account.id === "xa111111")?.paused).toBeUndefined();
    } finally {
      await server.stop(true);
    }
  });

  test("DELETE removes one account; active removal promotes the other", async () => {
    const server = startServer(0);
    try {
      const res = await fetch(new URL("/api/oauth/accounts?provider=anthropic&id=aaaa1111", server.url), { method: "DELETE" });
      expect(res.status).toBe(200);
      const after = await fetch(new URL("/api/oauth/accounts?provider=anthropic", server.url)).then(r => r.json()) as { activeAccountId: string; accounts: unknown[] };
      expect(after.accounts.length).toBe(1);
      expect(after.activeAccountId).toBe("bbbb2222");
    } finally {
      await server.stop(true);
    }
  });
});
