import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveConfig } from "../../src/config";
import { clearGenericFailoverHealth } from "../../src/oauth/generic-account-failover";
import * as oauth from "../../src/oauth";
import { getAccountSet, saveAccountCredential, saveCredential, setAccountPaused, setActiveAccount } from "../../src/oauth/store";
import { clearPoolRotationState } from "../../src/oauth/pool-kernel";
import { rotateGenericOAuthAccountOn429 } from "../../src/oauth/generic-account-failover";
import { subscribeAccountSelections } from "../../src/lib/account-selection-events";
import { encodeMessage } from "../../src/lib/eventstream-decoder";
import { handleResponses } from "../../src/server/responses";
import type { EpxConfig } from "../../src/types";
import { installIsolatedCodexHome, type IsolatedCodexHome } from "../helpers/codex/isolated-codex-home";
import { acquireOwnedSpendHome } from "../helpers/server/owned-spend-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import * as retry from "../../src/lib/upstream-retry";

const provider = "kimi";
const origin = "https://api.kimi.com";
const MODEL = "kimi-for-coding";
let home: string;
let previousHome: string | undefined;
let codexHome: IsolatedCodexHome;
let release: () => void;
let originalFetch: typeof fetch;
let sleep: ReturnType<typeof spyOn>;
let cfg: EpxConfig;
let accounts: Array<{ id: string; auth: string }>;
let seen: Array<{ auth: string }>;
let refuse: ((auth: string) => Response | undefined) | undefined;

beforeEach(async () => {
  previousHome = process.env.EASYPROXY_HOME;
  home = mkdtempSync(join(tmpdir(), "epx-generic-affinity-"));
  process.env.EASYPROXY_HOME = home;
  codexHome = installIsolatedCodexHome("epx-affinity-codex-");
  release = acquireOwnedSpendHome();
  clearGenericFailoverHealth();
  clearPoolRotationState();
  originalFetch = globalThis.fetch;
  sleep = spyOn(retry, "sleepWithAbort").mockImplementation(async () => {});
  for (const slot of ["one", "two", "three"]) {
    await saveCredential(provider, { access: `synthetic-${slot}`, refresh: `synthetic-refresh-${slot}`,
      expires: Date.now() + 3_600_000, accountId: `synthetic-${slot}` });
  }
  accounts = getAccountSet(provider)!.accounts.map(row => ({ id: row.id,
    auth: `Bearer ${row.credential.access}` }));
  await setActiveAccount(provider, accounts[0]!.id);
  cfg = { defaultProvider: provider, pool: { kernel: true }, providers: { [provider]: {
    adapter: "openai-chat", authMode: "oauth", baseUrl: `${origin}/coding/v1`,
    models: [MODEL], oauthAccountFailover: {
      enabled: true, strategy: "round-robin", sessionAffinity: "conversation",
    },
  } } } as unknown as EpxConfig;
  saveConfig(cfg);
  seen = [];
  refuse = undefined;
  globalThis.fetch = (async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin !== origin || !url.pathname.endsWith("/chat/completions"))
      throw new Error("Unexpected external request in affinity regression");
    const auth = new Headers(init?.headers).get("authorization")!;
    seen.push({ auth });
    return refuse?.(auth) ?? Response.json({
      id: "chatcmpl-synthetic", object: "chat.completion", created: 1, model: MODEL,
      choices: [{ index: 0, message: { role: "assistant", content: "synthetic result" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
    });
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  sleep.mockRestore();
  release();
  clearGenericFailoverHealth();
  clearPoolRotationState();
  codexHome.restore();
  if (previousHome === undefined) delete process.env.EASYPROXY_HOME;
  else process.env.EASYPROXY_HOME = previousHome;
  removeTreeWithRetry(home);
});

async function turn(session?: string, extra: Record<string, unknown> = {}, options: Parameters<typeof handleResponses>[3] = {}, expectedStatus = 200): Promise<Response> {
  const response = await handleResponses(new Request("http://127.0.0.1/v1/responses", {
    method: "POST", headers: { "content-type": "application/json", ...(session ? { "session-id": session } : {}) },
    body: JSON.stringify({ model: `${provider}/${MODEL}`, input: "synthetic input", stream: false, ...extra }),
  }), cfg, { model: MODEL, provider }, options);
  const status = response.status;
  await response.text();
  expect(status).toBe(expectedStatus);
  return response;
}

test("interleaved conversations retain their bearer without moving manual selection", async () => {
  let selections = 0;
  const unsubscribe = subscribeAccountSelections(() => { selections++; });
  try {
    await turn("conversation-a");
    const first = seen.at(-1)!.auth;
    await turn("conversation-b");
    const second = seen.at(-1)!.auth;
    expect(second).not.toBe(first);
    await turn("conversation-a");
    expect(seen.at(-1)!.auth).toBe(first);
    await turn("conversation-b");
    expect(seen.at(-1)!.auth).toBe(second);
    expect(getAccountSet(provider)!.activeAccountId).toBe(accounts[0]!.id);
    expect(selections).toBe(0);
  } finally { unsubscribe(); }
});

test("429 replacement stays bound after other conversations and cooldown expiry", async () => {
  await turn("conversation-a");
  const failed = seen.at(-1)!.auth;
  refuse = auth => auth === failed ? Response.json({ error: { message: "rate limit exceeded", type: "rate_limit_error" } }, { status: 429, headers: { "retry-after": "60" } }) : undefined;
  await turn("conversation-a");
  const replacement = seen.at(-1)!.auth;
  expect(replacement).not.toBe(failed);
  refuse = undefined;
  clearGenericFailoverHealth();
  await turn("conversation-b");
  await turn("conversation-a");
  expect(seen.at(-1)!.auth).toBe(replacement);
});

test("manual selection invalidates existing conversations including same-account reselection", async () => {
  await turn("conversation-a");
  await turn("conversation-b");
  const selected = accounts.find(row => row.auth !== seen.at(-1)!.auth)!;
  await setActiveAccount(provider, selected.id);
  cfg.providers[provider]!.oauthAccountFailover!.strategy = "quota";
  await turn("conversation-b");
  expect(seen.at(-1)!.auth).toBe(selected.auth);
  await setActiveAccount(provider, selected.id);
  await turn("conversation-a");
  expect(seen.at(-1)!.auth).toBe(selected.auth);
});

test("a paused bound account is replaced and the survivor remains bound", async () => {
  await turn("conversation-a");
  const bound = accounts.find(row => row.auth === seen.at(-1)!.auth)!;
  await setAccountPaused(provider, bound.id, true);
  await turn("conversation-a");
  const replacement = seen.at(-1)!.auth;
  expect(replacement).not.toBe(bound.auth);
  await turn("conversation-b");
  await turn("conversation-a");
  expect(seen.at(-1)!.auth).toBe(replacement);
});

test("none retains the existing per-request round-robin behavior", async () => {
  (cfg.providers[provider]!.oauthAccountFailover as Record<string, unknown>).sessionAffinity = "none";
  await turn("conversation-a");
  const first = seen.at(-1)!.auth;
  await turn("conversation-a");
  expect(seen.at(-1)!.auth).not.toBe(first);
});


test.each(["manual", "credential"])("%s change during a bound credential wait preserves the correct authority", async change => {
  await turn("conversation-a");
  await turn("conversation-b");
  const bound = accounts.find(row => row.auth === seen.at(-1)!.auth)!;
  const ready = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const resolve = oauth.getValidAccessSnapshotForAccount;
  let held = false;
  const delay = spyOn(oauth, "getValidAccessSnapshotForAccount").mockImplementation(async (...args) => {
    const snapshot = await resolve(...args);
    if (!held && args[1] === bound.id) { held = true; ready.resolve(); await resume.promise; }
    return snapshot;
  });
  try {
    const pending = turn("conversation-b");
    await ready.promise;
    if (change === "manual") {
      await setActiveAccount(provider, accounts[0]!.id);
    } else {
      const row = getAccountSet(provider)!.accounts.find(row => row.id === bound.id)!;
      await saveAccountCredential(provider, bound.id, { ...row.credential, access: "synthetic-renewed" });
    }
    resume.resolve();
    await pending;
    expect(seen.at(-1)!.auth).toBe(change === "manual" ? accounts[0]!.auth : "Bearer synthetic-renewed");
  } finally { resume.resolve(); delay.mockRestore(); }
});


test("the same session marker is isolated by authenticated principal", async () => {
  cfg.apiKeys = [{ id: "synthetic-scope", name: "synthetic-scope", key: "epx_data_" + "s".repeat(40), createdAt: "2026-01-01T00:00:00.000Z" }];
  const admission = (principal: string) => ({ kind: "configured" as const, keyId: "synthetic-scope",
    source: "bearer" as const, contextPrincipalId: principal });
  await turn("same-marker", {}, { admission: admission("principal-a") });
  const first = seen.at(-1)!.auth;
  await turn("same-marker", {}, { admission: admission("principal-b") });
  const second = seen.at(-1)!.auth;
  expect(second).not.toBe(first);
  await turn("same-marker", {}, { admission: admission("principal-a") });
  expect(seen.at(-1)!.auth).toBe(first);
});

test("unkeyed and shared-cohort turns do not acquire affinity or move the active selection", async () => {
  const before = getAccountSet(provider)!.selectionRevision;
  await turn();
  const unkeyed = seen.at(-1)!.auth;
  await turn();
  expect(seen.at(-1)!.auth).not.toBe(unkeyed);
  await turn(undefined, { prompt_cache_key: "shared-cohort" }, { promptCacheKeyIsSharedCohort: true });
  const shared = seen.at(-1)!.auth;
  await turn(undefined, { prompt_cache_key: "shared-cohort" }, { promptCacheKeyIsSharedCohort: true });
  expect(seen.at(-1)!.auth).not.toBe(shared);
  expect(getAccountSet(provider)!.selectionRevision).toBe(before);
});

test("disabling affinity during a refusal preserves reactive recovery and the manual selection", async () => {
  await turn("conversation-a");
  const before = getAccountSet(provider)!.selectionRevision;
  const failed = seen.at(-1)!.auth;
  refuse = auth => {
    if (auth !== failed) return;
    cfg.providers[provider]!.oauthAccountFailover!.enabled = false;
    return Response.json({ error: { message: "rate limit exceeded", type: "rate_limit_error" } },
      { status: 429, headers: { "retry-after": "60" } });
  };
  await turn("conversation-a");
  expect(seen.at(-1)!.auth).not.toBe(failed);
  expect(getAccountSet(provider)!.selectionRevision).toBe(before);
});


test("an all-cooled pool retains the upstream 429 and Retry-After rather than a local conflict", async () => {
  for (const row of accounts) rotateGenericOAuthAccountOn429(cfg, provider, row.id, "60", Date.now(), MODEL);
  refuse = () => Response.json({ error: { message: "rate limit exceeded", type: "rate_limit_error" } }, { status: 429, headers: { "retry-after": "60" } });
  const response = await turn("conversation-a", {}, {}, 429);
  expect(Number(response.headers.get("retry-after"))).toBeGreaterThan(0);
  expect(seen).toHaveLength(1);
});

test("Kiro terminal refresh on the active first choice still recovers to a sibling with affinity enabled", async () => {
  for (const slot of ["a", "b"]) await saveCredential("kiro", {
    access: `synthetic-${slot}`, refresh: `synthetic-refresh-${slot}`,
    expires: slot === "a" ? Date.now() - 1000 : Date.now() + 3_600_000,
    accountId: `synthetic-${slot}`, source: "oauth", kiro: { apiRegion: "us-east-1",
      profileArn: `arn:aws:codewhisperer:us-east-1:123456789012:profile/synthetic-${slot}` },
  });
  const rows = getAccountSet("kiro")!.accounts;
  await setActiveAccount("kiro", rows[0]!.id);
  const config = { defaultProvider: "kiro", providers: { kiro: {
    adapter: "kiro", authMode: "oauth", baseUrl: "https://runtime.us-east-1.kiro.dev",
    models: ["claude-sonnet-4.5"], oauthAccountFailover: { enabled: true, sessionAffinity: "conversation" },
  } } } as EpxConfig;
  saveConfig(config);
  const before = getAccountSet("kiro")!.selectionRevision;
  const sends: string[] = [];
  globalThis.fetch = (async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.endsWith("/refreshToken")) return Response.json({ error: "invalid_grant" }, { status: 400 });
    if (!url.startsWith("https://runtime.") || !url.endsWith(".kiro.dev/"))
      throw new Error("Unexpected request in Kiro terminal-refresh regression");
    sends.push(new Headers(init?.headers).get("authorization")!);
    return new Response(encodeMessage({ ":message-type": "event", ":event-type": "assistantResponseEvent" },
      new TextEncoder().encode(JSON.stringify({ content: "synthetic result" }))),
    { headers: { "content-type": "application/vnd.amazon.eventstream" } });
  }) as typeof fetch;
  const response = await handleResponses(new Request("http://127.0.0.1/v1/responses", {
    method: "POST", headers: { "content-type": "application/json", "session-id": "kiro-session" },
    body: JSON.stringify({ model: "kiro/claude-sonnet-4.5", input: "synthetic input", stream: false }),
  }), config, { provider: "kiro", model: "claude-sonnet-4.5" });
  await response.text();
  expect(response.status).toBe(200);
  expect(sends).toEqual(["Bearer synthetic-b"]);
  expect(getAccountSet("kiro")!.selectionRevision).toBe(before);
});
