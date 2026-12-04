import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getDefaultConfig, loadConfig, saveConfig } from "../../src/config";
import { captureAccountAutoPauseAttempt, wasAccountAutoPaused } from "../../src/oauth/account-auto-pause";
import { AccountRefusalStreaks, classifyPermanentAccountRefusal, permanentAccountRefusal, permanentAccountRefusalEvidence, pauseEvidenceMessage, type PermanentAccountRefusalEvidence } from "../../src/oauth/account-auto-pause-policy";
import { effectiveAccountAutoPause } from "../../src/config/account-auto-pause-revisions";
import { getValidAccessSnapshotForAccount, OAuthAccountPausedError } from "../../src/oauth";
import { getAccountSet, saveCredential, setAccountPaused, setActiveAccount } from "../../src/oauth/store";
import { routedProviderConfig } from "../../src/router";
import { listProviderApiKeys } from "../../src/providers/api-keys";
import { setProviderApiKeyPaused } from "../../src/providers/api-key-pause";
import { rotateKeyOn401 } from "../../src/providers/key-failover";
import { saveCodexAccountCredential } from "../../src/codex/account-store";
import { setCodexAccountPaused } from "../../src/codex/account-pause";
import { configSchema } from "../../src/config/schema/config-schema";
import type { EpxConfig } from "../../src/types";
import * as z from "zod/v4";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const orgMessage = "OAuth authentication is currently not allowed for this organization";
const payload = (message = orgMessage, type = "permission_error") => ({ error: { type, message } });
const refusal = (status = 403) => Response.json(payload(), { status });
const oldHome = process.env.EASYPROXY_HOME;
let home: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), "epx-auto-pause-")); process.env.EASYPROXY_HOME = home; });
afterEach(() => {
  if (oldHome === undefined) delete process.env.EASYPROXY_HOME; else process.env.EASYPROXY_HOME = oldHome;
  removeTreeWithRetry(home);
});
function configFor(name: string, mode: "oauth" | "key" | "forward" = "oauth"): EpxConfig {
  const config = getDefaultConfig();
  config.providers = { [name]: { adapter: "openai-chat", baseUrl: "https://example.test/v1", authMode: mode,
    accountAutoPause: { enabled: true } } };
  config.defaultProvider = name;
  return config;
}
async function oauthFixture(name = "command-code", edit?: (config: EpxConfig) => void) {
  const config = configFor(name);
  edit?.(config);
  for (let n = 0; n < 2; n++) await saveCredential(name, {
    access: `synthetic-access-${n}`, refresh: `synthetic-refresh-${n}`,
    expires: Date.now() + 3_600_000, accountId: `synthetic-${n}`, source: "oauth",
  });
  const ids = getAccountSet(name)!.accounts.map(a => a.id);
  await setActiveAccount(name, ids[0]!);
  saveConfig(config);
  const snapshot = await getValidAccessSnapshotForAccount(name, ids[0]!);
  const capture = () => captureAccountAutoPauseAttempt(name, config.providers[name]!, { config, oauth: snapshot },
    new Headers({ authorization: `Bearer ${snapshot.accessToken}` }))!;
  return { config, ids, snapshot, capture };
}

describe("permanent account refusal classification", () => {
  for (const [message, expected] of [
    [orgMessage, "oauth_organization_disabled"],
    ["Your subscription has expired.", "subscription_expired"],
    ["Your Claude subscription is inactive", "subscription_inactive"],
    ["Your account does not have an active subscription", "subscription_inactive"],
    ["Your plan was downgraded to free with no credits", "plan_downgraded"],
    ["Your account does not have access to Claude Code", "account_permission_denied"],
  ] as const) {
    test(expected + ": exact 401/403 only", () => {
      expect(classifyPermanentAccountRefusal(403, payload(message))).toBe(expected);
      expect(classifyPermanentAccountRefusal(401, payload(message))).toBe(expected);
      for (const status of [200, 400, 402, 429, 500, 503]) expect(classifyPermanentAccountRefusal(status, payload(message))).toBeUndefined();
    });
  }
  test("model, request, quota, malformed and quoted errors grant no account authority", () => {
    for (const message of ["You do not have access to this model", "Your quota resets tomorrow", "Your access token has expired", `Diagnostic: ${orgMessage}`, `Model says: Your subscription is inactive`]) {
      expect(classifyPermanentAccountRefusal(403, payload(message))).toBeUndefined();
    }
    expect(classifyPermanentAccountRefusal(403, { error: { ...payload().error, code: "model_not_found" } })).toBeUndefined();
    for (const value of [null, [], {}, { error: orgMessage }]) expect(classifyPermanentAccountRefusal(403, value)).toBeUndefined();
  });
  test("bounded reader preserves original and refuses malformed/oversized data", async () => {
    const response = refusal();
    expect(await permanentAccountRefusal(response)).toBe("oauth_organization_disabled");
    expect(await response.json()).toEqual(payload());
    expect(await permanentAccountRefusal(new Response("not json", { status: 403 }))).toBeUndefined();
    expect(await permanentAccountRefusal(new Response("x".repeat(20_000), { status: 403 }))).toBeUndefined();
  });
  test("evidence carries status and a redacted, bounded sentence; non-bans and oversized bodies carry none", async () => {
    expect(await permanentAccountRefusalEvidence(refusal())).toEqual({ reason: "oauth_organization_disabled", statusCode: 403, message: orgMessage });
    expect(await permanentAccountRefusalEvidence(refusal(401))).toMatchObject({ statusCode: 401 });
    expect(await permanentAccountRefusalEvidence(Response.json(payload("Your quota resets tomorrow"), { status: 403 }))).toBeUndefined();
    expect(await permanentAccountRefusalEvidence(Response.json(payload("Your quota resets tomorrow"), { status: 429 }))).toBeUndefined();
    const oversizedBody = " ".repeat(16_385) + JSON.stringify(payload());
    expect(await permanentAccountRefusalEvidence(new Response(oversizedBody, { status: 403 }))).toBeUndefined();
  });
  test("stored sentence is one line, redacted, and capped at 300 characters", async () => {
    const padded = Response.json(payload(`  ${orgMessage}  `), { status: 403 });
    expect((await permanentAccountRefusalEvidence(padded))?.message).toBe(orgMessage);
    const redacted = pauseEvidenceMessage("Your account is disabled. Authorization: Bearer secret-token");
    expect(redacted).toStartWith("Your account is disabled. Authorization: Bearer ");
    expect(redacted).not.toContain("secret-token");
    expect(pauseEvidenceMessage("y".repeat(400))).toBe("y".repeat(300));
    // The token straddles the cap, so capping before redacting would keep a "secret-" prefix.
    const capped = pauseEvidenceMessage(`${"x".repeat(270)} Authorization: Bearer secret-token-abcdef`);
    expect(capped).toHaveLength(300);
    expect(capped).not.toContain("secret");
  });
  test("stored sentence redacts multipart credentials before flattening line breaks", () => {
    const header = 'Content-Disposition: form-data; name="authorization"';
    const redacted = pauseEvidenceMessage(`${header}\r\n\r\nsynthetic-multipart-value`);
    expect(redacted).toBe(`${header} [REDACTED]`);
  });
  test("default off, default threshold two, strict schema", () => {
    const row = { adapter: "openai-chat" };
    expect(effectiveAccountAutoPause(row)).toBeUndefined();
    expect(effectiveAccountAutoPause({ ...row, accountAutoPause: { enabled: false } })).toBeUndefined();
    expect(effectiveAccountAutoPause({ ...row, accountAutoPause: { enabled: true } })).toEqual({ threshold: 2 });
    for (const n of [0, -1, 1.5, 101]) expect(effectiveAccountAutoPause({ ...row, accountAutoPause: { enabled: true, consecutiveFailures: n } })).toBeUndefined();
    const config = configFor("fixture");
    expect(configSchema.safeParse(config).success).toBe(true);
    config.providers.fixture!.accountAutoPause!.consecutiveFailures = 0;
    expect(configSchema.safeParse(config).success).toBe(false);
  });
});

test("concurrent refusals pause once; response-arrival order serializes slow verdicts and success", async () => {
  const tracker = new AccountRefusalStreaks();
  const pauses: PermanentAccountRefusalEvidence[] = [];
  const pause = async (refusal: PermanentAccountRefusalEvidence) => { pauses.push(refusal); return true; };
  const original = { reason: "subscription_expired", statusCode: 401 } as const;
  const decisive = { reason: "subscription_expired", statusCode: 403, message: "Your subscription has expired." } as const;
  let resolve!: (value: PermanentAccountRefusalEvidence) => void;
  const first = tracker.observe("fixture", "login", 2, new Promise(r => { resolve = r; }), false, () => true, pause);
  const success = tracker.observe("fixture", "login", 2, Promise.resolve(undefined), true, () => true, pause);
  const third = tracker.observe("fixture", "login", 2, Promise.resolve(original), false, () => true, pause);
  resolve(original);
  await Promise.all([first, success, third]);
  expect(pauses).toEqual([]);
  await Promise.all([decisive, ...Array<PermanentAccountRefusalEvidence>(7).fill(original)]
    .map(refusal => tracker.observe("fixture", "login", 2, Promise.resolve(refusal), false, () => true, pause)));
  expect(pauses).toEqual([decisive]);
});

test("OAuth threshold, transient neutrality, stored reason, skip and manual resume", async () => {
  const f = await oauthFixture();
  await f.capture()(refusal());
  expect(getAccountSet("command-code")!.accounts[0]!.paused).not.toBe(true);
  await f.capture()(refusal(429));
  const stale = f.capture();
  const response = await f.capture()(refusal());
  expect(wasAccountAutoPaused(response)).toBe(true);
  const set = getAccountSet("command-code")!;
  expect(set.accounts[0]!.pauseDetails?.reason).toBe("oauth_organization_disabled");
  expect(set.accounts[0]!.pauseDetails?.pausedAt).toBeGreaterThan(0);
  // What convicted the account sits beside the details, so the dashboard can show why, not only that.
  expect(set.accounts[0]!.pauseEvidence).toEqual({ statusCode: 403, message: orgMessage });
  // A build without pauseEvidence reads pauseDetails with this frozen strict schema; the record
  // written above must still yield its reason and timestamp there instead of being dropped whole.
  const preEvidenceDetails = z.object({ reason: z.string(), pausedAt: z.number().int().nonnegative() }).strict();
  const raw = JSON.parse(readFileSync(join(home, "auth.json"), "utf8"))["command-code"].accounts[0];
  expect(preEvidenceDetails.parse(raw.pauseDetails)).toEqual(set.accounts[0]!.pauseDetails!);
  expect(raw.pauseEvidence).toEqual({ statusCode: 403, message: orgMessage });
  expect(set.activeAccountId).toBe(f.ids[1]!);
  await expect(getValidAccessSnapshotForAccount("command-code", f.ids[0]!)).rejects.toBeInstanceOf(OAuthAccountPausedError);
  await setAccountPaused("command-code", f.ids[0]!, false);
  expect(getAccountSet("command-code")!.accounts[0]!.pauseDetails).toBeUndefined();
  expect(getAccountSet("command-code")!.accounts[0]!.pauseEvidence).toBeUndefined();
  await stale(refusal()); // old pre-resume capture is fenced out
  expect(getAccountSet("command-code")!.accounts[0]!.paused).not.toBe(true);
});

test("success resets, default-off and wrong credential headers do nothing", async () => {
  const f = await oauthFixture();
  await f.capture()(refusal());
  await f.capture()(new Response("ok"));
  await f.capture()(refusal());
  expect(getAccountSet("command-code")!.accounts[0]!.paused).not.toBe(true);
  f.config.providers["command-code"]!.accountAutoPause = undefined;
  expect(f.capture()).toBeUndefined();
  f.config.providers["command-code"]!.accountAutoPause = { enabled: true };
  expect(captureAccountAutoPauseAttempt("command-code", f.config.providers["command-code"]!, { config: f.config, oauth: f.snapshot }, new Headers({ authorization: "Bearer synthetic-other" }))).toBeUndefined();
});

test("key pool pause persists disabled, rotates and resumes; later failover skips disabled entries", async () => {
  const config = configFor("fixture", "key");
  const provider = config.providers.fixture!;
  provider.apiKey = "synthetic-A";
  provider.apiKeyPool = ["A", "B", "C"].map(id => ({ id, key: `synthetic-${id}` }));
  saveConfig(config);
  const routed = routedProviderConfig("fixture", provider);
  const capture = () => captureAccountAutoPauseAttempt("fixture", routed, { config }, new Headers({ authorization: `Bearer ${routed.apiKey}` }))!;
  await capture()(refusal());
  await capture()(refusal());
  expect(config.providers.fixture!.apiKeyPool![0]!.disabled).toBe(true);
  expect(loadConfig().providers.fixture!.apiKeyPool![0]!.pauseDetails?.reason).toBe("oauth_organization_disabled");
  expect(config.providers.fixture!.apiKey).toBe("synthetic-B");
  expect(rotateKeyOn401(config, "fixture", Date.now(), "synthetic-B")?.apiKey).toBe("synthetic-C");
  expect(rotateKeyOn401(config, "fixture", Date.now(), "synthetic-C")).toBeNull();
  expect(setProviderApiKeyPaused(config, "fixture", "A", false)).toBe(true);
  expect(listProviderApiKeys(config, "fixture").keys[0]!.pauseDetails).toBeUndefined();
});

test("Codex pool uses persistent pause ids, generation fence and resume metadata", async () => {
  const config = configFor("openai", "forward");
  config.codexAccounts = [{ id: "fixture", email: "", isMain: false }];
  const generation = saveCodexAccountCredential("fixture", { accessToken: "synthetic-access", refreshToken: "synthetic-refresh", expiresAt: Date.now() + 3_600_000, chatgptAccountId: "synthetic" });
  saveConfig(config);
  const codex = { kind: "pool" as const, accountId: "fixture", generation, writerGeneration: 0, accessToken: "synthetic-access", chatgptAccountId: "synthetic" };
  const capture = () => captureAccountAutoPauseAttempt("openai", config.providers.openai!, { config, codex }, new Headers({ authorization: "Bearer synthetic-access", "chatgpt-account-id": "synthetic" }))!;
  await capture()(refusal());
  await capture()(refusal());
  expect(config.pausedCodexAccountIds).toContain("fixture");
  expect(loadConfig().pausedCodexAccountIds).toContain("fixture");
  expect(config.codexAccountPauseState?.fixture?.details?.reason).toBe("oauth_organization_disabled");
  setCodexAccountPaused(config, "fixture", false);
  expect(config.codexAccountPauseState?.fixture?.details).toBeUndefined();
});

test("single scalar key materializes a resumable paused pool row", async () => {
  const config = configFor("fixture", "key");
  config.providers.fixture!.apiKey = "synthetic-single";
  config.providers.fixture!.accountAutoPause!.consecutiveFailures = 1;
  saveConfig(config);
  const provider = routedProviderConfig("fixture", config.providers.fixture!);
  const observe = captureAccountAutoPauseAttempt("fixture", provider, { config }, new Headers({ authorization: `Bearer ${provider.apiKey}` }))!;
  await observe(refusal());
  const entry = config.providers.fixture!.apiKeyPool![0]!;
  expect(entry.disabled).toBe(true);
  expect(config.providers.fixture!.apiKey).toBeUndefined();
  expect(setProviderApiKeyPaused(config, "fixture", entry.id, false)).toBe(true);
  expect(config.providers.fixture!.apiKey).toBe("synthetic-single");
});

test("replacing an environment-backed secret fences the old response", async () => {
  const previous = process.env.EPX_AUTO_PAUSE_FIXTURE_KEY;
  try {
    process.env.EPX_AUTO_PAUSE_FIXTURE_KEY = "synthetic-old";
    const config = configFor("fixture", "key");
    config.providers.fixture!.apiKey = "$EPX_AUTO_PAUSE_FIXTURE_KEY";
    config.providers.fixture!.apiKeyPool = [{ id: "fixture", key: "$EPX_AUTO_PAUSE_FIXTURE_KEY" }];
    config.providers.fixture!.accountAutoPause!.consecutiveFailures = 1;
    saveConfig(config);
    const provider = routedProviderConfig("fixture", config.providers.fixture!);
    const observe = captureAccountAutoPauseAttempt("fixture", provider, { config }, new Headers({ authorization: `Bearer ${provider.apiKey}` }))!;
    process.env.EPX_AUTO_PAUSE_FIXTURE_KEY = "synthetic-new";
    await observe(refusal());
    expect(config.providers.fixture!.apiKeyPool![0]!.disabled).not.toBe(true);
  } finally {
    if (previous === undefined) delete process.env.EPX_AUTO_PAUSE_FIXTURE_KEY; else process.env.EPX_AUTO_PAUSE_FIXTURE_KEY = previous;
  }
});

test("same-identity main credential replacement fences a delayed refusal", async () => {
  const { observeMainQuotaCredential, observeMainQuotaIdentity } = await import("../../src/codex/main-account-cache");
  const { captureConfigGeneration } = await import("../../src/lib/state-store-sweeper");
  const config = configFor("openai", "forward");
  config.providers.openai!.accountAutoPause!.consecutiveFailures = 1;
  observeMainQuotaIdentity("synthetic-main");
  const writer = observeMainQuotaCredential("synthetic-old", "synthetic-main")!;
  saveConfig(config);
  const observe = captureAccountAutoPauseAttempt("openai", config.providers.openai!, { config,
    codex: { kind: "main-pool", accountId: "__main__", writerGeneration: captureConfigGeneration(), mainQuotaWriter: writer, accessToken: "synthetic-old", chatgptAccountId: "synthetic-main" },
  }, new Headers({ authorization: "Bearer synthetic-old", "chatgpt-account-id": "synthetic-main" }))!;
  observeMainQuotaCredential("synthetic-new", "synthetic-main");
  await observe(refusal());
  expect(config.pausedCodexAccountIds).toBeUndefined();
});

test("an async OAuth pause cannot commit after policy opt-out", async () => {
  const f = await oauthFixture();
  let enabled = true;
  const row = getAccountSet("command-code")!.accounts[0]!;
  const pending = setAccountPaused("command-code", row.id, true, { generation: f.snapshot.generation, pauseRevision: row.pauseRevision,
    details: { reason: "subscription_expired", pausedAt: Date.now() }, isCurrent: () => enabled });
  enabled = false;
  await expect(pending).rejects.toThrow("policy changed");
  expect(getAccountSet("command-code")!.accounts[0]!.paused).not.toBe(true);
});

test("removing an active key skips paused survivors, which remain deletable", async () => {
  const { removeProviderApiKey } = await import("../../src/providers/api-keys");
  const config = configFor("fixture", "key");
  config.providers.fixture!.apiKey = "synthetic-B";
  config.providers.fixture!.apiKeyPool = [{ id: "A", key: "synthetic-A", disabled: true }, { id: "B", key: "synthetic-B" }, { id: "C", key: "synthetic-C" }];
  saveConfig(config);
  expect(removeProviderApiKey(config, "fixture", "B")).toBe(true);
  expect(config.providers.fixture!.apiKey).toBe("synthetic-C");
  expect(removeProviderApiKey(config, "fixture", "A")).toBe(true);
});

test("Google structured account refusals classify without accepting model permission errors", () => {
  expect(classifyPermanentAccountRefusal(403, { error: { code: 403, status: "PERMISSION_DENIED", message: "Your subscription is inactive" } })).toBe("subscription_inactive");
  expect(classifyPermanentAccountRefusal(403, { error: { code: 403, status: "PERMISSION_DENIED", message: "This model is not available in this project" } })).toBeUndefined();
});

test("a stale pre-resume response cannot erase the resumed account's refusal streak", async () => {
  const f = await oauthFixture();
  const stale = f.capture();
  await setAccountPaused("command-code", f.ids[0]!, true);
  await setAccountPaused("command-code", f.ids[0]!, false);
  await f.capture()(refusal());
  await stale(refusal());
  await f.capture()(refusal());
  expect(getAccountSet("command-code")!.accounts[0]!.paused).toBe(true);
});

test("manual idempotent resume on an enabled key fences in-flight account auto-pause attempts", async () => {
  const config = configFor("fixture", "key");
  const provider = config.providers.fixture!;
  provider.apiKey = "synthetic-A";
  provider.apiKeyPool = [{ id: "A", key: "synthetic-A" }, { id: "B", key: "synthetic-B" }];
  provider.accountAutoPause!.consecutiveFailures = 1;
  saveConfig(config);
  const routed = routedProviderConfig("fixture", provider);
  const observe = captureAccountAutoPauseAttempt("fixture", routed, { config }, new Headers({ authorization: `Bearer ${routed.apiKey}` }))!;
  expect(observe).toBeDefined();

  // Manual resume (including an already enabled key) clears details and changes the revision, fencing already-sent refusals.
  expect(setProviderApiKeyPaused(config, "fixture", "A", false)).toBe(true);

  const response = refusal();
  await observe(response);
  expect(wasAccountAutoPaused(response)).toBe(false);
  expect(config.providers.fixture!.apiKeyPool![0]!.disabled).not.toBe(true);
  expect(loadConfig().providers.fixture!.apiKeyPool![0]!.disabled).not.toBe(true);
  expect(config.providers.fixture!.apiKey).toBe("synthetic-A");
  expect(loadConfig().providers.fixture!.apiKey).toBe("synthetic-A");

  const freshRouted = routedProviderConfig("fixture", config.providers.fixture!);
  const freshObserve = captureAccountAutoPauseAttempt("fixture", freshRouted, { config }, new Headers({ authorization: `Bearer ${freshRouted.apiKey}` }))!;
  const freshResponse = refusal();
  await freshObserve(freshResponse);
  expect(wasAccountAutoPaused(freshResponse)).toBe(true);
  expect(config.providers.fixture!.apiKeyPool![0]!.disabled).toBe(true);
  expect(loadConfig().providers.fixture!.apiKeyPool![0]!.disabled).toBe(true);
  expect(config.providers.fixture!.apiKey).toBe("synthetic-B");
});
