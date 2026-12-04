import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as proxyEnv from "../../src/lib/proxy-env";
import * as oauthStore from "../../src/oauth/store";
import { saveConfig } from "../../src/config";
import { loadAdminTokenFromFile } from "../../src/lib/admin-secrets";
import { flushConfigDirHardeningForTests } from "../../src/config/paths";
import { flushWindowsSecretAclReapsBeforeRemoval } from "../../src/lib/windows-secret-acl";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { warmCodexAccount } from "../../src/codex/warmup";
import { fetchCodexUsage, resetQuotaQueryBackoffForTests } from "../../src/codex/quota-query-backoff";
import {
  CODEX_WINDOW_ID_HEADER,
  deriveCodexAccountWindowId,
  isolateCodexPoolAccountHeaders,
  isolateCodexPoolClientMetadata,
} from "../../src/codex/forward-transport-headers";
import { setCodexAccountProxy, saveCodexAccountCredential, readCodexAccountRecord } from "../../src/codex/account-store";
import { consumeResetCredits, createResetCreditWhamClient, inspectResetCredits } from "../../src/codex/auth-api/reset-credit-service";
import { fetchCodexLoginUsageProfile, verifyCodexAccountWarmup } from "../../src/codex/auth-api/login-flow";
import { bindOAuthSnapshotToProvider } from "../../src/lib/provider-egress";
import { startServer } from "../../src/server";
import type { EpxConfig, EpxProviderConfig } from "../../src/types";

let previousHome: string | undefined;
let testHome: string;
let outboundSpy: ReturnType<typeof spyOn<typeof proxyEnv, "configuredOutboundFetch">> | undefined;
let server: ReturnType<typeof startServer> | undefined;

beforeEach(() => {
  previousHome = process.env.EASYPROXY_HOME;
  testHome = mkdtempSync(join(tmpdir(), "epx-antiban-"));
  process.env.EASYPROXY_HOME = testHome;
  resetQuotaQueryBackoffForTests();
});

afterEach(async () => {
  await server?.stop(true);
  server = undefined;
  outboundSpy?.mockRestore();
  outboundSpy = undefined;
  resetQuotaQueryBackoffForTests();
  await flushConfigDirHardeningForTests();
  await flushWindowsSecretAclReapsBeforeRemoval(testHome);
  removeTreeWithRetry(testHome);
  if (previousHome === undefined) delete process.env.EASYPROXY_HOME;
  else process.env.EASYPROXY_HOME = previousHome;
});

describe("P0-1 Anti-Ban Egress & Identity Unification", () => {
  test("bindOAuthSnapshotToProvider clears stale proxy when rotating to an unpinned account", () => {
    const base: EpxProviderConfig = {
      adapter: "openai-chat",
      baseUrl: "https://api.x.ai/v1",
      authMode: "oauth",
      proxy: "http://provider-default:3128",
    };
    const acctA = bindOAuthSnapshotToProvider(base, {
      accessToken: "tA",
      proxy: "http://acct-a:3128",
    }, { setApiKey: true });
    expect(acctA.proxy).toBe("http://acct-a:3128");

    const acctB = bindOAuthSnapshotToProvider(acctA, {
      accessToken: "tB",
    }, { setApiKey: true });
    expect(acctB.proxy).toBe("http://provider-default:3128");
  });

  test("codex warmup sends canonical CLI headers + installation id and routes warmup & quota backoff via egress", async () => {
    const sent: Array<{ url: string; proxy: unknown; redirect: unknown; headers: Record<string, string> }> = [];
    outboundSpy = spyOn(proxyEnv, "configuredOutboundFetch").mockImplementation(async (input, init) => {
      const reqInit = init as proxyEnv.ProxyCapableRequestInit | undefined;
      const hdrs: Record<string, string> = {};
      new Headers(reqInit?.headers).forEach((v, k) => { hdrs[k.toLowerCase()] = v; });
      sent.push({ url: String(input), proxy: reqInit?.proxy, redirect: reqInit?.redirect, headers: hdrs });
      if (String(input).includes("/wham/usage")) return Response.json({ rate_limit: {} });
      return new Response('data: {"type":"response.completed"}\n\n', {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    });

    await warmCodexAccount({
      accessToken: "codex-tok",
      chatgptAccountId: "acct-codex-1",
      proxy: "socks5://127.0.0.1:9050",
    });
    expect(sent[0]?.proxy).toBe("socks5://127.0.0.1:9050");
    expect(sent[0]?.redirect).toBe("manual");
    expect(sent[0]?.headers.originator).toBe("codex_cli_rs");
    expect(sent[0]?.headers["user-agent"]).toMatch(/^codex_cli_rs\/\d+\.\d+\.\d+/);
    expect(sent[0]?.headers["x-codex-installation-id"]).toMatch(/^[0-9a-f-]{36}$/);

    const usage = await fetchCodexUsage("backoff-egress", {
      headers: { Authorization: "Bearer codex-tok", "ChatGPT-Account-Id": "acct-codex-1" },
    }, undefined, {
      accountProxy: "http://wham-proxy:8080",
    });
    expect(usage?.kind).toBe("owner");
    expect(sent[1]?.proxy).toBe("http://wham-proxy:8080/");
    expect(sent[1]?.redirect).toBe("manual");
  });

  test("isolateCodexPoolAccountHeaders & client_metadata derive distinct per-account x-codex-window-id and stay idempotent", () => {
    const hdrsA = new Headers({
      [CODEX_WINDOW_ID_HEADER]: "caller-window-uuid:2",
      "x-codex-installation-id": "caller-install",
      "x-oai-attestation": "drop-me",
    });
    const hdrsB = new Headers({
      [CODEX_WINDOW_ID_HEADER]: "caller-window-uuid:2",
      "x-codex-installation-id": "caller-install",
    });
    isolateCodexPoolAccountHeaders(hdrsA, "acct-alpha");
    isolateCodexPoolAccountHeaders(hdrsB, "acct-beta");
    const winA = hdrsA.get(CODEX_WINDOW_ID_HEADER)!;
    const winB = hdrsB.get(CODEX_WINDOW_ID_HEADER)!;
    expect(winA).not.toContain("caller-window-uuid");
    expect(winB).not.toContain("caller-window-uuid");
    expect(winA).not.toBe(winB);
    expect(winA).toMatch(/^[0-9a-f-]{36}:2$/);
    expect(hdrsA.has("x-oai-attestation")).toBe(false);

    // Repeat isolation pass must be idempotent.
    isolateCodexPoolAccountHeaders(hdrsA, "acct-alpha");
    expect(hdrsA.get(CODEX_WINDOW_ID_HEADER)).toBe(winA);

    const body = { client_metadata: { [CODEX_WINDOW_ID_HEADER]: "caller-window-uuid:2" } };
    const rewritten = isolateCodexPoolClientMetadata(body, "acct-alpha") as typeof body;
    expect(rewritten.client_metadata[CODEX_WINDOW_ID_HEADER]).toBe(deriveCodexAccountWindowId("acct-alpha", "caller-window-uuid:2"));
    expect(isolateCodexPoolClientMetadata(rewritten, "acct-alpha")).toBe(rewritten);
  });

  test("management routes persist per-account proxy and redact credentials in responses and summaries", async () => {
    await oauthStore.saveCredential("xai", {
      access: "tok-ag",
      refresh: "ref-ag",
      expires: Date.now() + 3600_000,
      email: "ag2@example.com",
      accountId: "sub-ag-2",
    });
    const oauthId = oauthStore.getAccountSet("xai")!.activeAccountId;

    const codexAcctId = "acct-pool-1";
    saveCodexAccountCredential(codexAcctId, {
      accessToken: "at-1",
      refreshToken: "rt-1",
      expiresAt: Date.now() + 3600_000,
      chatgptAccountId: "cgpt-1",
    });

    saveConfig({
      port: 0,
      hostname: "127.0.0.1",
      codexAutoStart: false,
      clientIntegrations: { codex: false },
      codexAccounts: [
        { id: codexAcctId, email: "codex@example.com", chatgptAccountId: "cgpt-1", isMain: false },
      ],
      providers: {
        openai: { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward", codexAccountMode: "pool" },
        xai: { adapter: "openai-chat", baseUrl: "https://api.x.ai/v1", authMode: "oauth" },
      },
    } as EpxConfig);

    server = startServer(0);
    const adminToken = loadAdminTokenFromFile(testHome);
    expect(adminToken).toBeTruthy();
    const putOAuth = await fetch(new URL("/api/oauth/accounts/proxy", server.url), {
      method: "PUT",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ provider: "xai", accountId: oauthId, proxy: "http://proxyuser:supersecret@proxy.example.test:8080" }),
    });
    expect(putOAuth.status).toBe(200);
    const oauthJson = await putOAuth.json() as { ok: boolean; hasProxy: boolean; proxyLabel?: string };
    expect(oauthJson.ok).toBe(true);
    expect(oauthJson.hasProxy).toBe(true);
    expect(oauthJson.proxyLabel).toBe("http://proxy.example.test:8080/");
    expect(JSON.stringify(oauthJson)).not.toContain("supersecret");

    const listOAuth = await fetch(new URL("/api/oauth/accounts?provider=xai", server.url), {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    const listOAuthJson = await listOAuth.json() as { accounts: Array<{ hasProxy?: boolean; proxyLabel?: string; hostPlatform?: string }> };
    expect(listOAuthJson.accounts[0]?.hasProxy).toBe(true);
    expect(listOAuthJson.accounts[0]?.proxyLabel).toBe("http://proxy.example.test:8080/");
    expect(JSON.stringify(listOAuthJson)).not.toContain("supersecret");

    const badProxy = await fetch(new URL("/api/oauth/accounts/proxy", server.url), {
      method: "PUT",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ provider: "xai", accountId: oauthId, proxy: "ftp://bad:21" }),
    });
    expect(badProxy.status).toBe(400);

    const putCodex = await fetch(new URL("/api/codex-auth/accounts/proxy", server.url), {
      method: "PUT",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ id: codexAcctId, proxy: "socks5://user:passsecret@127.0.0.1:9050" }),
    });
    expect(putCodex.status).toBe(200);
    const codexJson = await putCodex.json() as { ok: boolean; hasProxy: boolean; proxyLabel?: string };
    expect(codexJson.hasProxy).toBe(true);
    expect(JSON.stringify(codexJson)).not.toContain("passsecret");
    expect(readCodexAccountRecord(codexAcctId)?.proxy).toBe("socks5://user:passsecret@127.0.0.1:9050");

    expect(setCodexAccountProxy(codexAcctId, null)).toBe(true);
    expect(readCodexAccountRecord(codexAcctId)?.proxy).toBeUndefined();
  });

  test("codex reset-credit-service routes inspect and consume through providerEgressFetch and account proxy pin", async () => {
    const pinnedAcctId = "acct-reset-pinned";
    const inheritedAcctId = "acct-reset-inherited";
    saveCodexAccountCredential(pinnedAcctId, {
      accessToken: "at-pinned",
      refreshToken: "rt-pinned",
      expiresAt: Date.now() + 3_600_000,
      chatgptAccountId: "cgpt-pinned",
    });
    saveCodexAccountCredential(inheritedAcctId, {
      accessToken: "at-inherited",
      refreshToken: "rt-inherited",
      expiresAt: Date.now() + 3_600_000,
      chatgptAccountId: "cgpt-inherited",
    });
    expect(setCodexAccountProxy(pinnedAcctId, "socks5://127.0.0.1:9150")).toBe(true);

    const cfg: EpxConfig = {
      port: 0,
      defaultProvider: "openai",
      codexAccounts: [
        { id: pinnedAcctId, email: "pinned@example.test", chatgptAccountId: "cgpt-pinned", isMain: false },
        { id: inheritedAcctId, email: "inherited@example.test", chatgptAccountId: "cgpt-inherited", isMain: false },
      ],
      providers: {
        openai: {
          adapter: "openai-responses",
          baseUrl: "https://chatgpt.com/backend-api/codex",
          authMode: "forward",
          codexAccountMode: "pool",
          proxy: "http://127.0.0.1:18181",
        },
      },
    };
    saveConfig(cfg);

    const calls: Array<{ url: string; proxy: unknown; redirect: unknown }> = [];
    outboundSpy = spyOn(proxyEnv, "configuredOutboundFetch").mockImplementation(async (input, init) => {
      const url = String(input);
      const reqInit = init as proxyEnv.ProxyCapableRequestInit | undefined;
      calls.push({ url, proxy: reqInit?.proxy, redirect: reqInit?.redirect });
      if (url.endsWith("/consume")) {
        return Response.json({ code: "no_credit" });
      }
      if (url.endsWith("/wham/usage")) {
        return Response.json({ rate_limit: {} });
      }
      return Response.json({
        credits: [{ granted_at: "2026-11-01T00:00:00Z", expires_at: "2026-12-01T00:00:00Z" }],
        available_count: 1,
      });
    });

    const whamClient = createResetCreditWhamClient(cfg, pinnedAcctId);
    const inspected = await whamClient.inspect();
    expect(inspected.credits).toHaveLength(1);
    const consumed = await whamClient.consume("00000000-0000-4000-8000-000000000123");
    expect(consumed).toEqual({ code: "no_credit" });

    const routeInspected = await inspectResetCredits(cfg, inheritedAcctId, new AbortController().signal);
    expect(routeInspected.status).toBe(200);
    const routeConsumed = await consumeResetCredits(cfg, pinnedAcctId, undefined);
    expect(routeConsumed.status).toBe(200);

    expect(calls).toEqual([
      {
        url: "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits",
        proxy: "socks5://127.0.0.1:9150",
        redirect: "manual",
      },
      {
        url: "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits/consume",
        proxy: "socks5://127.0.0.1:9150",
        redirect: "manual",
      },
      {
        url: "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits",
        proxy: "http://127.0.0.1:18181/",
        redirect: "manual",
      },
      {
        url: "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits/consume",
        proxy: "socks5://127.0.0.1:9150",
        redirect: "manual",
      },
    ]);
  });

  test("codex login-flow wham/usage profile fetch and warmup verification route through providerEgressFetch and account proxy pin", async () => {
    const pinnedId = "acct-login-pinned";
    saveCodexAccountCredential(pinnedId, {
      accessToken: "at-login",
      refreshToken: "rt-login",
      expiresAt: Date.now() + 3_600_000,
      chatgptAccountId: "cgpt-login",
    });
    expect(setCodexAccountProxy(pinnedId, "socks5://127.0.0.1:9155")).toBe(true);

    const cfg: EpxConfig = {
      port: 0,
      defaultProvider: "openai",
      codexAccounts: [
        { id: pinnedId, email: "login@example.test", chatgptAccountId: "cgpt-login", isMain: false },
      ],
      providers: {
        openai: {
          adapter: "openai-responses",
          baseUrl: "https://chatgpt.com/backend-api/codex",
          authMode: "forward",
          codexAccountMode: "pool",
          proxy: "http://127.0.0.1:18182",
        },
      },
    };
    saveConfig(cfg);

    const seen: Array<{ url: string; proxy: unknown }> = [];
    outboundSpy = spyOn(proxyEnv, "configuredOutboundFetch").mockImplementation(async (input, init) => {
      const url = String(input);
      seen.push({ url, proxy: (init as proxyEnv.ProxyCapableRequestInit | undefined)?.proxy });
      if (url.endsWith("/wham/usage")) {
        return Response.json({ email: "login@example.test", plan_type: "plus" });
      }
      return new Response('data: {"type":"response.completed"}\n\n', {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    });

    const newLoginProfile = await fetchCodexLoginUsageProfile(cfg, "acct-brand-new", false, "at-new", "cgpt-new");
    expect(newLoginProfile?.email).toBe("login@example.test");
    const reauthProfile = await fetchCodexLoginUsageProfile(cfg, pinnedId, true, "at-login", "cgpt-login");
    expect(reauthProfile?.plan_type).toBe("plus");
    const warmup = await verifyCodexAccountWarmup(pinnedId, "at-login", "cgpt-login");
    expect(warmup.ok).toBe(true);

    expect(seen).toEqual([
      { url: "https://chatgpt.com/backend-api/wham/usage", proxy: "http://127.0.0.1:18182/" },
      { url: "https://chatgpt.com/backend-api/wham/usage", proxy: "socks5://127.0.0.1:9155" },
      { url: "https://chatgpt.com/backend-api/codex/responses", proxy: "socks5://127.0.0.1:9155" },
    ]);
  });

  test("PUT /api/oauth/accounts/proxy and /api/codex-auth/accounts/proxy classify proxy='direct' as hasProxy:false and clear OAuth quota cache", async () => {
    const {
      getCachedProviderAccountQuota,
      setCachedProviderAccountQuotaForTests,
    } = await import("../../src/providers/quota");
    await oauthStore.saveCredential("xai", {
      access: "tok-ag-direct",
      refresh: "ref-ag-direct",
      expires: Date.now() + 3600_000,
      email: "ag-direct@example.com",
      accountId: "sub-ag-direct",
    });
    const oauthId = oauthStore.getAccountSet("xai")!.activeAccountId;
    const codexAcctId = "acct-direct-1";
    saveCodexAccountCredential(codexAcctId, {
      accessToken: "at-d1",
      refreshToken: "rt-d1",
      expiresAt: Date.now() + 3600_000,
      chatgptAccountId: "cgpt-d1",
    });

    saveConfig({
      port: 0,
      hostname: "127.0.0.1",
      codexAutoStart: false,
      clientIntegrations: { codex: false },
      codexAccounts: [
        { id: codexAcctId, email: "codex-d@example.com", chatgptAccountId: "cgpt-d1", isMain: false },
      ],
      providers: {
        openai: { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward", codexAccountMode: "pool" },
        xai: { adapter: "openai-chat", baseUrl: "https://api.x.ai/v1", authMode: "oauth" },
      },
    } as EpxConfig);

    setCachedProviderAccountQuotaForTests("xai", oauthId, {
      updatedAt: Date.now(),
      fiveHourPercent: 80,
    });
    expect(getCachedProviderAccountQuota("xai", oauthId)).toBeDefined();

    server = startServer(0);
    const adminToken = loadAdminTokenFromFile(testHome);
    const putOAuth = await fetch(new URL("/api/oauth/accounts/proxy", server.url), {
      method: "PUT",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ provider: "xai", accountId: oauthId, proxy: "direct" }),
    });
    expect(putOAuth.status).toBe(200);
    const oauthJson = await putOAuth.json() as { ok: boolean; hasProxy: boolean; proxyLabel?: string };
    expect(oauthJson).toMatchObject({ ok: true, hasProxy: false });
    expect(oauthJson.proxyLabel).toBeUndefined();
    expect(getCachedProviderAccountQuota("xai", oauthId)).toBeNull();

    const listOAuth = await fetch(new URL("/api/oauth/accounts?provider=xai", server.url), {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    const listOAuthJson = await listOAuth.json() as { accounts: Array<{ hasProxy?: boolean; proxyLabel?: string }> };
    expect(listOAuthJson.accounts[0]?.hasProxy).toBeUndefined();
    expect(listOAuthJson.accounts[0]?.proxyLabel).toBeUndefined();

    const putCodex = await fetch(new URL("/api/codex-auth/accounts/proxy", server.url), {
      method: "PUT",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ id: codexAcctId, proxy: "direct" }),
    });
    expect(putCodex.status).toBe(200);
    const codexJson = await putCodex.json() as { ok: boolean; hasProxy: boolean; proxyLabel?: string };
    expect(codexJson).toMatchObject({ ok: true, hasProxy: false });
    expect(codexJson.proxyLabel).toBeUndefined();
  });
});
