import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import { createTempHome, type TempHome } from "../helpers/temp-home";
import { handleRouteToRoutes } from "../../src/server/management/route-to-routes";
import { readRouteIntentState, setRouteClientIntent } from "../../src/routing/route-intent-state";
import { withLinkApply, LinkApplyBusyError } from "../../src/client/link-home";
import * as lifecycleLock from "../../src/client/lifecycle-lock";
import { ClientLifecycleError, withClientLifecycle } from "../../src/client/lifecycle-lock";
import { writeDesktop3pConfig } from "../../src/claude/desktop-3p";
import { persistCommittedDesktopGateway } from "../../src/claude/desktop-gateway-state";
import { getDefaultConfig, loadConfig, saveConfig } from "../../src/config";
import { isolateClientLifecycleLock } from "../helpers/clients/client-lifecycle-lock";
import type { ManagementContext } from "../../src/server/management/context";
import type { LinkRecord } from "../../src/link/store";
let home: TempHome;
beforeEach(() => { home = createTempHome("route-policy-review-"); });
afterEach(() => home.remove());
const id = "lnk_0123456789abcdef", other = "lnk_fedcba9876543210";
function context(body: unknown, sync = false, aliases = ["child", "other"]): ManagementContext {
  const req = new Request(`http://localhost/api/route-to${sync ? "/sync" : ""}`, { method: sync ? "POST" : "PUT", body: JSON.stringify(body) });
  return { req, url: new URL(req.url), config: { port: 18274, providers: {} }, version: "test", deps: {
    readLinkStore: () => ({ version: 1, listenerPort: null, links: [id, other].map((id, i) => ({ id, alias: aliases[i] } as LinkRecord)) }),
  } } as ManagementContext;
}
const deps = { applyHome: async () => [] };
test("on/off preserve omitted policy knobs and explicit values replace them", () => {
  for (const device of [undefined, id]) {
    setRouteClientIntent("aside", { enabled: true, accounts: ["user-a"] }, device);
    setRouteClientIntent("aside", { enabled: false }, device);
    setRouteClientIntent("aside", { enabled: true }, device);
    const map = () => device ? readRouteIntentState().devices[device]! : readRouteIntentState().defaults;
    expect(map().aside).toEqual({ enabled: true, accounts: ["user-a"] });
    setRouteClientIntent("aside", { enabled: true, accounts: "none" }, device);
    expect(map().aside?.accounts).toBe("none");
    setRouteClientIntent("hermes", { enabled: true, modelNames: "alias" }, device);
    setRouteClientIntent("hermes", { enabled: false }, device);
    expect(map().hermes).toEqual({ enabled: false, modelNames: "alias" });
  }
});
test("ambiguous aliases refuse before writes; exact ID wins even against another alias", async () => {
  const denied = await handleRouteToRoutes(context({ client: "aside", action: "on", device: "same" }, false, ["same", "same"]), deps);
  expect(denied?.status).toBe(409);
  expect(readRouteIntentState().defaults).toEqual({});
  expect(readRouteIntentState().devices).toEqual({});
  const accepted = await handleRouteToRoutes(context({ client: "aside", action: "on", device: id }, false, ["child", id]), deps);
  expect(accepted?.status).toBe(200);
  expect(readRouteIntentState().devices[id]?.aside?.enabled).toBe(true);
  expect(readRouteIntentState().devices[other]).toBeUndefined();
});
test("Home apply busy refuses before committing policy", async () => {
  await withLinkApply(async () => {
    const response = await handleRouteToRoutes(context({ client: "aside", action: "on" }), deps);
    expect(response?.status).toBe(409);
    expect(await response!.json()).toMatchObject({ desiredCommitted: false });
    expect(readRouteIntentState().defaults).toEqual({});
  });
});
test("a second Home write cannot change the policy an admitted apply is reconciling", async () => {
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const first = handleRouteToRoutes(context({ client: "aside", action: "on" }), {
    applyHome: async () => { entered(); await waiting; expect(readRouteIntentState().defaults.aside?.enabled).toBe(true); return []; },
  });
  await started;
  const second = await handleRouteToRoutes(context({ client: "aside", action: "off" }), deps);
  release();
  expect((await first)?.status).toBe(200);
  expect(second?.status).toBe(409);
  expect(readRouteIntentState().defaults.aside?.enabled).toBe(true);
});
test("a busy error after desired commit reports that the decision remains saved", async () => {
  const response = await handleRouteToRoutes(context({ client: "aside", action: "on" }), {
    applyHome: async () => { throw new LinkApplyBusyError(); },
  });
  expect(response?.status).toBe(409);
  expect(await response!.json()).toMatchObject({ desiredCommitted: true });
  expect(readRouteIntentState().defaults.aside?.enabled).toBe(true);
});
test("reconcile failure deliberately retains committed desired state", async () => {
  const response = await handleRouteToRoutes(context({ client: "aside", action: "on" }), {
    applyHome: async () => { expect(readRouteIntentState().defaults.aside?.enabled).toBe(true); throw new Error("fixture apply failed"); },
  });
  expect(response?.status).toBe(500);
  expect(readRouteIntentState().defaults.aside?.enabled).toBe(true);
});
test("failed child sync returns its matrix alongside the failure status", async () => {
  const response = await handleRouteToRoutes(context({ device: "child" }, true), {
    syncChild: async () => ({ state: "failed", reason: "fixture_failed" }),
  });
  expect(response?.status).toBe(502);
  const body = await response!.json();
  expect(body.devices.map((row: { id: string }) => row.id)).toEqual([id]);
  expect(body.syncs).toEqual([{ id, state: "failed", reason: "fixture_failed" }]);
});
test("client_lifecycle_busy maps to 409 route_apply_busy across policy, native-switch, and sync paths while non-busy lifecycle errors stay 500", async () => {
  const afterPolicy = await handleRouteToRoutes(context({ client: "aside", action: "on" }), {
    applyHome: async () => { throw new ClientLifecycleError("client_lifecycle_busy"); },
  });
  expect(afterPolicy?.status).toBe(409);
  expect(await afterPolicy!.json()).toEqual({
    error: "Route policy was committed, but local apply is busy; retry sync",
    code: "route_apply_busy",
    desiredCommitted: true,
  });

  saveConfig({ ...getDefaultConfig(), port: 18274 });
  const beforeSwitch = await handleRouteToRoutes(context({ client: "codex", action: "off", device: "home" }), {
    applyHome: async () => { throw new ClientLifecycleError("client_lifecycle_busy"); },
  });
  expect(beforeSwitch?.status).toBe(409);
  expect(await beforeSwitch!.json()).toEqual({
    error: "Another client lifecycle operation is running; no route policy was written",
    code: "route_apply_busy",
    desiredCommitted: false,
  });

  const afterSwitch = await handleRouteToRoutes(context({ client: "codex", action: "off", device: "home" }), {
    applyHome: async () => {
      saveConfig({ ...loadConfig(), clientIntegrations: { codex: false } });
      throw new ClientLifecycleError("client_lifecycle_busy");
    },
  });
  expect(afterSwitch?.status).toBe(409);
  expect(await afterSwitch!.json()).toEqual({
    error: "The Home's codex switch was saved, but local apply is busy; retry sync",
    code: "route_apply_busy",
    desiredCommitted: true,
  });

  const syncBusy = await handleRouteToRoutes(context({ device: "home" }, true), {
    applyHome: async () => { throw new ClientLifecycleError("client_lifecycle_busy"); },
  });
  expect(syncBusy?.status).toBe(409);
  expect(await syncBusy!.json()).toEqual({
    error: "Another client lifecycle operation is running; no route policy was written",
    code: "route_apply_busy",
    desiredCommitted: false,
  });

  // Fail-closed: non-busy lifecycle failures (ACL, symlink, IO) must not masquerade as retryable 409 busy.
  const lockFailed = await handleRouteToRoutes(context({ client: "codex", action: "on", device: "home" }), {
    applyHome: async () => { throw new ClientLifecycleError("client_lifecycle_lock_failed"); },
  });
  expect(lockFailed?.status).toBe(500);
  expect(await lockFailed!.json()).toMatchObject({ code: "route_to_failed", desiredCommitted: false });
});
test("real SQLite client lifecycle contention during Home route-to apply returns 409 route_apply_busy", async () => {
  saveConfig({ ...getDefaultConfig(), port: 18274 });
  const isolated = isolateClientLifecycleLock(home.root);
  try {
    await withClientLifecycle(async () => {
      const response = await handleRouteToRoutes(context({ client: "codex", action: "off", device: "home" }));
      expect(response?.status).toBe(409);
      expect(await response!.json()).toEqual({
        error: "Another client lifecycle operation is running; no route policy was written",
        code: "route_apply_busy",
        desiredCommitted: false,
      });
    });
  } finally {
    isolated.restore();
  }
});
test("mid-apply client_lifecycle_busy inside materializeRouteIntent and desktop removal propagates as 409 route_apply_busy", async () => {
  const prevEnv: Record<string, string | undefined> = {};
  const envOverrides = {
    HOME: home.root,
    USERPROFILE: home.root,
    EASYPROXY_CLAUDE_DESKTOP_CONFIG_DIR: home.path("desktop"),
    CLAUDE_USER_DATA_DIR: home.path("desktop-user"),
    CLAUDE_CONFIG_DIR: home.path(".claude"),
    GROK_HOME: home.path(".grok"),
    XDG_CONFIG_HOME: home.path(".config"),
    ASIDE_HOME: home.path(".aside"),
  };
  for (const [key, value] of Object.entries(envOverrides)) {
    prevEnv[key] = process.env[key];
    process.env[key] = value;
  }
  const homedirSpy = spyOn(os, "homedir").mockReturnValue(home.root);
  const realSync = lifecycleLock.withClientLifecycleSync;
  const realAsync = lifecycleLock.withClientLifecycle;
  const lockPath = home.path("locks", "lifecycle.sqlite");
  let syncCalls = 0;
  let failOnCall = 0;
  const syncSpy = spyOn(lifecycleLock, "withClientLifecycleSync").mockImplementation((work, lockDeps) => {
    syncCalls += 1;
    if (syncCalls === failOnCall) throw new ClientLifecycleError("client_lifecycle_busy");
    return realSync(work, { ...lockDeps, lockPath: lockDeps?.lockPath ?? lockPath });
  });
  const asyncSpy = spyOn(lifecycleLock, "withClientLifecycle").mockImplementation((work, lockDeps) =>
    realAsync(work, { ...lockDeps, lockPath: lockDeps?.lockPath ?? lockPath }));
  try {
    mkdirSync(home.path("desktop"), { recursive: true });
    writeFileSync(home.path("desktop", "_meta.json"), JSON.stringify({ entries: [] }));
    mkdirSync(home.path(".claude"), { recursive: true });
    const cfg = {
      ...getDefaultConfig(),
      port: 18274,
      hostname: "127.0.0.1",
      defaultProvider: "fixture",
      providers: {
        fixture: { adapter: "openai-chat" as const, baseUrl: "http://127.0.0.1:1/v1", allowPrivateNetwork: true, liveModels: false, models: ["fixture-model"] },
      },
    };
    saveConfig(cfg);
    const localContext = (body: unknown, sync = false): ManagementContext => {
      const req = new Request(`http://localhost/api/route-to${sync ? "/sync" : ""}`, { method: sync ? "POST" : "PUT", body: JSON.stringify(body) });
      return { req, url: new URL(req.url), config: loadConfig(), version: "test", deps: {} } as ManagementContext;
    };

    // Contention during applyNative (after initial saveReceipt succeeds) must return 409 route_apply_busy, not route_apply_unresolved.
    syncCalls = 0; failOnCall = 2;
    const midPut = await handleRouteToRoutes(localContext({ client: "codex", action: "off", device: "home" }));
    expect(midPut?.status).toBe(409);
    expect(await midPut!.json()).toEqual({
      error: "Another client lifecycle operation is running; no route policy was written",
      code: "route_apply_busy",
      desiredCommitted: false,
    });

    // Contention during POST /api/route-to/sync pass 2 applyNative must return 409 route_apply_busy, not 200 with applied:"failed".
    syncCalls = 0; failOnCall = 4;
    const midSync = await handleRouteToRoutes(localContext({ device: "home" }, true));
    expect(midSync?.status).toBe(409);
    expect(await midSync!.json()).toEqual({
      error: "Another client lifecycle operation is running; no route policy was written",
      code: "route_apply_busy",
      desiredCommitted: false,
    });

    // Contention inside removeDesktop3pStandardPivot after claude-desktop switch save must return 409 route_apply_busy with desiredCommitted: true.
    syncCalls = 0; failOnCall = 0;
    const written = writeDesktop3pConfig(18274, ["claude-sonnet-4-6"], [{ provider: "fixture", id: "fixture-model" }], undefined, "static", undefined, undefined, { lockPath });
    persistCommittedDesktopGateway(cfg, undefined, written.fingerprint);
    syncCalls = 0; failOnCall = 3;
    const midDesktop = await handleRouteToRoutes(localContext({ client: "claude-desktop", action: "off", device: "home" }));
    expect(midDesktop?.status).toBe(409);
    expect(await midDesktop!.json()).toEqual({
      error: "The Home's claude-desktop switch was saved, but local apply is busy; retry sync",
      code: "route_apply_busy",
      desiredCommitted: true,
    });
  } finally {
    syncSpy.mockRestore();
    asyncSpy.mockRestore();
    homedirSpy.mockRestore();
    for (const [key, value] of Object.entries(prevEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
