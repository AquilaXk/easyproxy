import { afterEach, beforeEach, expect, test } from "bun:test";
import { createTempHome, type TempHome } from "../helpers/temp-home";
import { handleRouteToRoutes } from "../../src/server/management/route-to-routes";
import { readRouteIntentState, setRouteClientIntent } from "../../src/routing/route-intent-state";
import { withLinkApply, LinkApplyBusyError } from "../../src/client/link-home";
import { ClientLifecycleError, withClientLifecycle } from "../../src/client/lifecycle-lock";
import { getDefaultConfig, loadConfig, saveConfig } from "../../src/config";
import { isolateClientLifecycleLock } from "../helpers/client-lifecycle-lock";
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
