import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectOAuthDoctorChecks } from "../../src/cli/doctor";
import { loadConfig } from "../../src/config";
import { startServer } from "../../src/server";
import { handleResponses } from "../../src/server/responses";
import { routeModel } from "../../src/router";
import { getAccountSet } from "../../src/oauth/store";
import { RETIRED_GOOGLE_ANTIGRAVITY_MESSAGE } from "../../src/providers/retired-google-antigravity";
import { installIsolatedCodexHome, type IsolatedCodexHome } from "../helpers/isolated-codex-home";
import { managementFetch } from "../helpers/management-auth";
import { removeTreeWithRetry } from "../helpers/remove-tree";

/**
 * The google-antigravity OAuth provider was removed because Google's Antigravity terms forbid
 * third-party use of its OAuth tokens. A config or credential store written by an older build
 * still carries it: it has to load, stay on disk, answer routed requests with a clear
 * configuration error, and remain removable.
 */
const PROVIDER = "google-antigravity";
let home = "";
let previousHome: string | undefined;
let codexHome: IsolatedCodexHome;
let configText = "";
let authText = "";

function writeLegacyFiles(): void {
  configText = JSON.stringify({
    port: 0,
    defaultProvider: PROVIDER,
    googleAntigravityStaticCatalogVersion: 2,
    webSearchSidecar: { enabled: true, backend: "gemini" },
    protocols: { rollout: { antigravityDirect: true, geminiNativeAntigravity: true, directEncoders: true } },
    providers: {
      [PROVIDER]: {
        adapter: "google", authMode: "oauth", baseUrl: "https://daily-cloudcode-pa.googleapis.com",
        googleMode: "cloud-code-assist", tlsProfile: "antigravity-browser", project: "legacy-project", models: ["gemini-3.8-flash"],
      },
      fixture: { adapter: "openai-chat", baseUrl: "https://fixture.invalid/v1", apiKey: "fixture-key", models: ["model"] },
    },
  });
  authText = JSON.stringify({
    [PROVIDER]: {
      activeAccountId: "ga111111",
      accounts: [
        { id: "ga111111", credential: { access: "legacy-access-1", refresh: "legacy-refresh-1", expires: 9999999999999, email: "one@example.test", accountId: "ga-1", projectId: "p1" } },
        { id: "ga222222", credential: { access: "legacy-access-2", refresh: "legacy-refresh-2", expires: 9999999999999, email: "two@example.test", accountId: "ga-2", projectId: "p2" } },
      ],
    },
  });
  writeFileSync(join(home, "config.json"), configText, { mode: 0o600 });
  writeFileSync(join(home, "auth.json"), authText, { mode: 0o600 });
}

beforeEach(() => {
  previousHome = process.env.EASYPROXY_HOME;
  codexHome = installIsolatedCodexHome("epx-retired-agy-codex-");
  home = mkdtempSync(join(tmpdir(), "epx-retired-agy-"));
  process.env.EASYPROXY_HOME = home;
  writeLegacyFiles();
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.EASYPROXY_HOME;
  else process.env.EASYPROXY_HOME = previousHome;
  codexHome.restore();
  removeTreeWithRetry(home);
});

describe("legacy google-antigravity configuration", () => {
  test("loads without error, keeps the row and credentials, and loads the provider disabled", () => {
    const config = loadConfig();
    expect(config.providers[PROVIDER]).toMatchObject({ disabled: true, project: "legacy-project", models: ["gemini-3.8-flash"] });
    expect(config.providers.fixture!.disabled).toBeUndefined();
    // The two rollout switches that belonged to the provider are dropped, siblings survive.
    expect(config.protocols?.rollout).toEqual({ directEncoders: true });
    expect(readFileSync(join(home, "config.json"), "utf8")).toBe(configText);
    expect(readFileSync(join(home, "auth.json"), "utf8")).toBe(authText);
    expect(getAccountSet(PROVIDER)?.accounts).toHaveLength(2);
  });

  test("logs the retirement reason once per process", async () => {
    // A fresh module instance resets the once-per-process latch.
    const { disableRetiredGoogleAntigravityProvider } = await import(`../../src/providers/retired-google-antigravity.ts?once=${Date.now()}`);
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      for (let i = 0; i < 3; i++) disableRetiredGoogleAntigravityProvider({ providers: { [PROVIDER]: { adapter: "google" } } });
      const lines = warn.mock.calls.map(call => String(call[0])).filter(line => line.includes("Antigravity terms"));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("antigravity-acp");
    } finally { warn.mockRestore(); }
  });

  test("a request routed to it fails with a clear configuration error, not a server error", async () => {
    const config = loadConfig();
    for (const model of [`${PROVIDER}/gemini-3.8-flash`, "agy/gemini-3.8-flash"]) {
      expect(() => routeModel(config, model)).toThrow(RETIRED_GOOGLE_ANTIGRAVITY_MESSAGE);
    }
    // The default provider names it too: an unqualified model must not silently reach it.
    expect(() => routeModel(config, "gemini-3.8-flash")).toThrow(RETIRED_GOOGLE_ANTIGRAVITY_MESSAGE);

    const response = await handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: `${PROVIDER}/gemini-3.8-flash`, input: "hello", stream: false }),
    }), config, { model: "", provider: "" });
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(response.status).toBeLessThan(500);
    const body = await response.json() as { error: { type: string; message: string } };
    expect(body.error.type).toBe("invalid_request_error");
    expect(body.error.message).toContain("Antigravity terms forbid");
    expect(body.error.message).toContain("antigravity-acp");
  });

  test("a login attempt through the management API is refused with the same message", async () => {
    loadConfig();
    const server = startServer(0);
    try {
      const response = await managementFetch(new URL("/api/oauth/login", server.url), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: PROVIDER }),
      });
      expect(response.status).toBe(400);
      expect((await response.json() as { error: string }).error).toBe(RETIRED_GOOGLE_ANTIGRAVITY_MESSAGE);
    } finally { await server.stop(true); }
  });

  test("doctor warns about the leftover provider and accounts", async () => {
    const checks = await collectOAuthDoctorChecks();
    expect(checks.filter(check => check.message === RETIRED_GOOGLE_ANTIGRAVITY_MESSAGE)).toEqual([
      { level: "WARN", message: RETIRED_GOOGLE_ANTIGRAVITY_MESSAGE },
    ]);
  });

  test("doctor stays quiet once no google-antigravity row or account is left", async () => {
    rmSync(join(home, "config.json"));
    rmSync(join(home, "auth.json"));
    const checks = await collectOAuthDoctorChecks();
    expect(checks.some(check => check.message === RETIRED_GOOGLE_ANTIGRAVITY_MESSAGE)).toBe(false);
  });

  test("the provider row reports why it is unsupported", async () => {
    loadConfig();
    const server = startServer(0);
    try {
      const rows = await (await managementFetch(new URL("/api/providers", server.url))).json() as Array<Record<string, unknown>>;
      expect(rows.find(row => row.name === PROVIDER)).toMatchObject({ disabled: true, unsupportedReason: RETIRED_GOOGLE_ANTIGRAVITY_MESSAGE });
      expect(rows.find(row => row.name === "fixture")?.unsupportedReason).toBeUndefined();
      // The dashboard reads its provider list from /api/config, so the reason travels there too.
      const config = await (await managementFetch(new URL("/api/config", server.url))).json() as { providers: Record<string, Record<string, unknown>> };
      expect(config.providers[PROVIDER]).toMatchObject({ disabled: true, unsupportedReason: RETIRED_GOOGLE_ANTIGRAVITY_MESSAGE });
      expect(config.providers.fixture!.unsupportedReason).toBeUndefined();
    } finally { await server.stop(true); }
  });

  test("stored accounts stay listable and can be removed one by one", async () => {
    loadConfig();
    const server = startServer(0);
    try {
      const listed = await managementFetch(new URL(`/api/oauth/accounts?provider=${PROVIDER}`, server.url));
      expect(listed.status).toBe(200);
      expect((await listed.json() as { accounts: unknown[] }).accounts).toHaveLength(2);

      const removed = await managementFetch(new URL(`/api/oauth/accounts?provider=${PROVIDER}&id=ga111111`, server.url), { method: "DELETE" });
      expect(removed.status).toBe(200);
      expect(getAccountSet(PROVIDER)?.accounts.map(account => account.id)).toEqual(["ga222222"]);

      const last = await managementFetch(new URL(`/api/oauth/accounts?provider=${PROVIDER}&id=ga222222`, server.url), { method: "DELETE" });
      expect(last.status).toBe(200);
      expect(getAccountSet(PROVIDER)?.accounts ?? []).toEqual([]);
    } finally { await server.stop(true); }
  });

  test("the provider row can still be removed and the config then loads clean", async () => {
    loadConfig();
    const server = startServer(0);
    try {
      const removed = await managementFetch(new URL(`/api/providers?name=${PROVIDER}`, server.url), { method: "DELETE" });
      expect(removed.status).toBe(200);
    } finally { await server.stop(true); }
    const saved = JSON.parse(readFileSync(join(home, "config.json"), "utf8")) as { providers: Record<string, unknown> };
    expect(Object.keys(saved.providers)).not.toContain(PROVIDER);
    expect(existsSync(join(home, "auth.json"))).toBe(true);
  });
});
