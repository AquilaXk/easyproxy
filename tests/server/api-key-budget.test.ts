import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  consumeApiKeyBudget,
  getApiKeyBudgetSnapshot,
  MAX_TRACKED_API_KEYS,
  peekApiKeyBudgetUsage,
  recordApiKeyCostUsd,
  recordApiKeyTokens,
  resetApiKeyBudgetsForTests,
} from "../../src/server/api-key-budget";
import { Float64RingBuffer } from "../../src/lib/ring-buffer";
import { applyApiKeyBudgetPatch, projectApiKeyBudgetDto } from "../../src/server/management/api-key-budget-dto";
import { createAdmittedHttpTurn } from "../../src/server/admitted-http-turn";
import { saveConfig, getDefaultConfig } from "../../src/config";
import { handleManagementAPI } from "../../src/server/management-api";
import { ManagementRequest } from "../helpers/server/management-auth";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { MAX_CONFIGURABLE_INBOUND_BODY_BYTES } from "../../src/server/request-decompress";
import { clearRequestLogsForTests, getRequestLogEntries } from "../../src/server/request-log";

afterEach(() => {
  resetApiKeyBudgetsForTests();
  clearRequestLogsForTests();
});

describe("api-key-budget", () => {
  test("enforces rpmLimit and computes Retry-After without consuming denied slots", () => {
    const t0 = Date.UTC(2026, 10, 21, 12, 0, 0);
    const entry = { id: "key-rpm", rpmLimit: 2 };

    expect(consumeApiKeyBudget(entry, t0)).toEqual({ allowed: true });
    expect(consumeApiKeyBudget(entry, t0 + 10_000)).toEqual({ allowed: true });

    const denied = consumeApiKeyBudget(entry, t0 + 20_000);
    expect(denied).toEqual({ allowed: false, reason: "rpm_limit_exceeded", retryAfterSec: 40 });
    expect(peekApiKeyBudgetUsage("key-rpm", t0 + 20_000).minuteCount).toBe(2);

    // Once the first request's 60s window expires, another slot opens cleanly.
    expect(consumeApiKeyBudget(entry, t0 + 60_001)).toEqual({ allowed: true });
  });

  test("enforces UTC maxDailyRequests and resets at next UTC midnight", () => {
    const beforeMidnight = Date.UTC(2026, 10, 21, 23, 59, 45);
    const afterMidnight = Date.UTC(2026, 10, 22, 0, 0, 1);
    const entry = { id: "key-day", maxDailyRequests: 2 };

    expect(consumeApiKeyBudget(entry, beforeMidnight)).toEqual({ allowed: true });
    expect(consumeApiKeyBudget(entry, beforeMidnight + 1_000)).toEqual({ allowed: true });
    const denied = consumeApiKeyBudget(entry, beforeMidnight + 2_000);
    expect(denied.allowed).toBe(false);
    if (!denied.allowed) {
      expect(denied.reason).toBe("daily_limit_exceeded");
      expect(denied.retryAfterSec).toBe(13);
    }

    expect(consumeApiKeyBudget(entry, afterMidnight)).toEqual({ allowed: true });
  });

  test("bounds tracked key states with LRU eviction at MAX_TRACKED_API_KEYS", () => {
    const now = Date.UTC(2026, 10, 21, 10, 0, 0);
    for (let i = 0; i < MAX_TRACKED_API_KEYS + 5; i += 1) {
      expect(consumeApiKeyBudget({ id: `k-${i}`, rpmLimit: 5 }, now)).toEqual({ allowed: true });
    }
    // Oldest keys were evicted when capacity overflowed.
    expect(peekApiKeyBudgetUsage("k-0", now).minuteCount).toBe(0);
    expect(peekApiKeyBudgetUsage(`k-${MAX_TRACKED_API_KEYS + 4}`, now).minuteCount).toBe(1);
  });

  test("returns HTTP 429 with Retry-After and records refusal log inside createAdmittedHttpTurn", async () => {
    const config = getDefaultConfig();
    const policy = {
      ...config,
      apiKeys: [
        {
          id: "key-http-1",
          name: "ci-runner",
          key: "epx_data_testsecretvalue0001",
          createdAt: new Date().toISOString(),
          rpmLimit: 1,
        },
      ],
    };
    const run = createAdmittedHttpTurn(
      () => MAX_CONFIGURABLE_INBOUND_BODY_BYTES,
      () => new Response("busy", { status: 503 }),
    );
    const makeReq = () => new Request("http://127.0.0.1/v1/responses", {
      method: "POST",
      headers: { "x-easyproxy-api-key": "epx_data_testsecretvalue0001" },
      body: "{}",
    });

    const first = await run(makeReq(), policy, async () => new Response("ok", { status: 200 }), {
      requestId: "req-1",
      start: Date.now(),
      logCtx: { model: "unknown", provider: "unknown", apiKeyId: "key-http-1" },
    });
    expect(first.status).toBe(200);
    expect(await first.text()).toBe("ok");

    let loggedCount = 0;
    const second = await run(makeReq(), policy, async () => new Response("should-not-run", { status: 200 }), {
      requestId: "req-2",
      start: Date.now(),
      logCtx: { model: "unknown", provider: "unknown", apiKeyId: "key-http-1" },
      onLogged: () => { loggedCount += 1; },
    });
    expect(second.status).toBe(429);
    expect(Number(second.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    const json = await second.json() as { error?: { code?: string; type?: string } };
    expect(json.error?.type).toBe("rate_limit_error");
    expect(json.error?.code).toBe("rpm_limit_exceeded");
    expect(loggedCount).toBe(1);
    expect(getRequestLogEntries().some((r) => r.requestId === "req-2" && r.status === 429)).toBe(true);
  });

  test("preserves counts when hot-reloading across EXACT_RPM_RING_THRESHOLD and fails closed on invalid limits", () => {
    const t0 = Date.UTC(2026, 10, 21, 14, 0, 10);
    for (let i = 0; i < 1_020; i += 1) {
      expect(consumeApiKeyBudget({ id: "key-hot", rpmLimit: 1_500 }, t0 + i)).toEqual({ allowed: true });
    }
    // Shrinking limit below 1,024 in the same minute keeps the 1,020 requests observed so far.
    expect(consumeApiKeyBudget({ id: "key-hot", rpmLimit: 100 }, t0 + 2_000)).toEqual({
      allowed: false,
      reason: "rpm_limit_exceeded",
      retryAfterSec: 48,
    });

    // Reverse transition: <= 1,024 into > 1,024 retains counts in the same UTC minute.
    for (let i = 0; i < 1_024; i += 1) {
      expect(consumeApiKeyBudget({ id: "key-hot-up", rpmLimit: 1_024 }, t0 + i)).toEqual({ allowed: true });
    }
    expect(consumeApiKeyBudget({ id: "key-hot-up", rpmLimit: 1_024 }, t0 + 2_000)).toEqual({
      allowed: false,
      reason: "rpm_limit_exceeded",
      retryAfterSec: 58,
    });

    // Shrunk <= 1,024 limit computes Retry-After from (length - rpmLimit) oldest blocking slot.
    expect(consumeApiKeyBudget({ id: "key-shrink", rpmLimit: 4 }, t0)).toEqual({ allowed: true });
    expect(consumeApiKeyBudget({ id: "key-shrink", rpmLimit: 4 }, t0 + 10_000)).toEqual({ allowed: true });
    expect(consumeApiKeyBudget({ id: "key-shrink", rpmLimit: 4 }, t0 + 20_000)).toEqual({ allowed: true });
    expect(consumeApiKeyBudget({ id: "key-shrink", rpmLimit: 4 }, t0 + 30_000)).toEqual({ allowed: true });
    // Now shrink rpmLimit to 2 at t0 + 35s: 2 newest slots remain active until t0+20s+60s -> WaitMs = 45s.
    expect(consumeApiKeyBudget({ id: "key-shrink", rpmLimit: 2 }, t0 + 35_000)).toEqual({
      allowed: false,
      reason: "rpm_limit_exceeded",
      retryAfterSec: 45,
    });

    // Non-positive, fractional, or non-finite runtime limits fail closed instead of allowing unlimited requests.
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(consumeApiKeyBudget({ id: "key-bad", rpmLimit: bad }, t0)).toEqual({
        allowed: false,
        reason: "invalid_budget_limit",
        retryAfterSec: 60,
      });
      expect(consumeApiKeyBudget({ id: "key-bad", maxDailyRequests: bad }, t0)).toEqual({
        allowed: false,
        reason: "invalid_budget_limit",
        retryAfterSec: 60,
      });
    }
  });

  test("formats /v1/messages 429 refusals with Anthropic top-level type=error", async () => {
    const config = getDefaultConfig();
    const policy = {
      ...config,
      apiKeys: [
        {
          id: "key-msg-1",
          name: "claude-runner",
          key: "epx_data_msgsecret0001",
          createdAt: new Date().toISOString(),
          rpmLimit: 1,
        },
      ],
    };
    const run = createAdmittedHttpTurn(
      () => MAX_CONFIGURABLE_INBOUND_BODY_BYTES,
      () => new Response("busy", { status: 503 }),
    );
    const makeReq = () => new Request("http://127.0.0.1/v1/messages", {
      method: "POST",
      headers: { "x-api-key": "epx_data_msgsecret0001" },
      body: "{}",
    });

    const ok = await run(makeReq(), policy, async () => new Response("ok", { status: 200 }), {
      requestId: "msg-1",
      start: Date.now(),
      logCtx: { model: "unknown", provider: "unknown", apiKeyId: "key-msg-1" },
    });
    expect(await ok.text()).toBe("ok");

    const blocked = await run(makeReq(), policy, async () => new Response("should-not-run"), {
      requestId: "msg-2",
      start: Date.now(),
      logCtx: { model: "unknown", provider: "unknown", apiKeyId: "key-msg-1" },
    });
    expect(blocked.status).toBe(429);
    const payload = await blocked.json() as { type?: string; error?: { type?: string } };
    expect(payload.type).toBe("error");
    expect(payload.error?.type).toBe("rate_limit_error");
  });

  test("Float64RingBuffer wraps cleanly with bitmask index and prunes leading entries", () => {
    const ring = new Float64RingBuffer(4);
    for (let i = 1; i <= 6; i++) ring.push(i * 10);
    expect(ring.length).toBe(4);
    expect([ring.at(0), ring.at(1), ring.at(2), ring.at(3)]).toEqual([30, 40, 50, 60]);
    expect(ring.at(4)).toBeUndefined();
    expect(ring.pruneLeq(40)).toBe(2);
    expect(ring.length).toBe(2);
    expect([ring.at(0), ring.at(1)]).toEqual([50, 60]);
  });

  test("enforces UTC dailyTokenLimit, records committed tokens, and resets at UTC midnight", () => {
    const t0 = Date.UTC(2026, 10, 21, 23, 59, 50);
    const nextDay = Date.UTC(2026, 10, 22, 0, 0, 5);
    const entry = { id: "key-tok", maxDailyRequests: 10, dailyTokenLimit: 1_000 };

    expect(consumeApiKeyBudget(entry, t0)).toEqual({ allowed: true });
    recordApiKeyTokens("key-tok", 650, t0);
    expect(getApiKeyBudgetSnapshot("key-tok", t0 + 100)).toEqual({
      rpmCurrent: 0,
      dailyRequestsUsed: 1,
      dailyTokensUsed: 650,
      dailyCostUsdUsed: 0,
    });
    expect(consumeApiKeyBudget(entry, t0 + 200)).toEqual({ allowed: true });

    recordApiKeyTokens("key-tok", 400, t0 + 500);
    const denied = consumeApiKeyBudget(entry, t0 + 1_000);
    expect(denied.allowed).toBe(false);
    if (!denied.allowed) {
      expect(denied.reason).toBe("daily_token_limit_exceeded");
      expect(denied.retryAfterSec).toBe(9);
    }

    // Next UTC day clears both request and token daily accumulators, and late completions from t0 cannot rewind state.
    expect(consumeApiKeyBudget(entry, nextDay)).toEqual({ allowed: true });
    recordApiKeyTokens("key-tok", 200, nextDay);
    recordApiKeyTokens("key-tok", 500, t0);
    expect(getApiKeyBudgetSnapshot("key-tok", nextDay)).toEqual({
      rpmCurrent: 0,
      dailyRequestsUsed: 1,
      dailyTokensUsed: 200,
      dailyCostUsdUsed: 0,
    });
  });

  test("enforces UTC dailyCostLimitUsd in integer microdollars, resets at UTC midnight, and rejects invalid cost limits", () => {
    const t0 = Date.UTC(2026, 10, 21, 23, 59, 52);
    const nextDay = Date.UTC(2026, 10, 22, 0, 0, 5);
    const entry = { id: "key-cost", maxDailyRequests: 10, dailyCostLimitUsd: 0.5 };

    expect(consumeApiKeyBudget(entry, t0)).toEqual({ allowed: true });
    // Avoid IEEE-754 drift (0.1 + 0.2 = 0.30000000000000004) by storing integer microdollars.
    recordApiKeyCostUsd("key-cost", 0.1, t0);
    recordApiKeyCostUsd("key-cost", 0.2, t0 + 50);
    expect(getApiKeyBudgetSnapshot("key-cost", t0 + 100)).toEqual({
      rpmCurrent: 0,
      dailyRequestsUsed: 1,
      dailyTokensUsed: 0,
      dailyCostUsdUsed: 0.3,
    });
    expect(consumeApiKeyBudget(entry, t0 + 200)).toEqual({ allowed: true });

    recordApiKeyCostUsd("key-cost", 0.2, t0 + 500);
    const denied = consumeApiKeyBudget(entry, t0 + 1_000);
    expect(denied.allowed).toBe(false);
    if (!denied.allowed) {
      expect(denied.reason).toBe("daily_cost_limit_exceeded");
      expect(denied.retryAfterSec).toBe(7);
    }

    // Invalid cost bounds fail closed without touching counters.
    for (const bad of [0, -1, 1e-7, 1_000_000.1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(consumeApiKeyBudget({ id: "key-bad-cost", dailyCostLimitUsd: bad }, t0)).toEqual({
        allowed: false,
        reason: "invalid_budget_limit",
        retryAfterSec: 60,
      });
    }

    // Next UTC day clears spend, and stale completions from t0 cannot rewind or pollute nextDay.
    expect(consumeApiKeyBudget(entry, nextDay)).toEqual({ allowed: true });
    recordApiKeyCostUsd("key-cost", 0.123456, nextDay);
    recordApiKeyCostUsd("key-cost", 9.99, t0);
    expect(getApiKeyBudgetSnapshot("key-cost", nextDay)).toEqual({
      rpmCurrent: 0,
      dailyRequestsUsed: 1,
      dailyTokensUsed: 0,
      dailyCostUsdUsed: 0.123456,
    });
  });

  test("GET and PATCH /api/keys expose and validate per-key budget limits and snapshots", async () => {
    const prevHome = process.env.EASYPROXY_HOME;
    const home = mkdtempSync(join(tmpdir(), "epx-budget-routes-"));
    process.env.EASYPROXY_HOME = home;
    try {
      const cfg = {
        ...getDefaultConfig(),
        apiKeys: [{
          id: "key-route-1",
          name: "alpha",
          key: "epx_data_0123456789abcdef01234567",
          createdAt: "2026-11-21T00:00:00.000Z",
          rpmLimit: 30,
        }],
      };
      saveConfig(cfg);
      recordApiKeyTokens("key-route-1", 420, Date.now());

      const getRes = await handleManagementAPI(new ManagementRequest("http://127.0.0.1/api/keys"), new URL("http://127.0.0.1/api/keys"), cfg);
      expect(getRes?.status).toBe(200);
      const getBody = await getRes!.json() as { keys: Array<Record<string, unknown>> };
      expect(getBody.keys[0]).toMatchObject({
        id: "key-route-1",
        rpmLimit: 30,
        budgetUsage: { rpmCurrent: 0, dailyRequestsUsed: 0, dailyTokensUsed: 420, dailyCostUsdUsed: 0 },
      });

      const patchBad = await handleManagementAPI(
        new ManagementRequest("http://127.0.0.1/api/keys", {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id: "key-route-1", dailyTokenLimit: 0 }),
        }),
        new URL("http://127.0.0.1/api/keys"),
        cfg,
      );
      expect(patchBad?.status).toBe(400);

      for (const badCost of [0, -0.5, 1e-7, 1_000_001, "1.5"]) {
        const badCostRes = await handleManagementAPI(
          new ManagementRequest("http://127.0.0.1/api/keys", {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ id: "key-route-1", dailyCostLimitUsd: badCost }),
          }),
          new URL("http://127.0.0.1/api/keys"),
          cfg,
        );
        expect(badCostRes?.status).toBe(400);
      }

      const patchOk = await handleManagementAPI(
        new ManagementRequest("http://127.0.0.1/api/keys", {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            id: "key-route-1",
            rpmLimit: null,
            maxDailyRequests: 500,
            dailyTokenLimit: 250_000,
            dailyCostLimitUsd: 12.5,
          }),
        }),
        new URL("http://127.0.0.1/api/keys"),
        cfg,
      );
      expect(patchOk?.status).toBe(200);
      const patched = await patchOk!.json() as Record<string, unknown>;
      expect(patched.rpmLimit).toBeUndefined();
      expect(patched.maxDailyRequests).toBe(500);
      expect(patched.dailyTokenLimit).toBe(250_000);
      expect(patched.dailyCostLimitUsd).toBe(12.5);
      expect(projectApiKeyBudgetDto(cfg.apiKeys[0]!).dailyCostLimitUsd).toBe(12.5);

      const patchClearCost = await handleManagementAPI(
        new ManagementRequest("http://127.0.0.1/api/keys", {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id: "key-route-1", dailyCostLimitUsd: null }),
        }),
        new URL("http://127.0.0.1/api/keys"),
        cfg,
      );
      expect(patchClearCost?.status).toBe(200);
      const cleared = await patchClearCost!.json() as Record<string, unknown>;
      expect(cleared.dailyCostLimitUsd).toBeUndefined();
      expect(cfg.apiKeys[0]!.dailyCostLimitUsd).toBeUndefined();
      expect(projectApiKeyBudgetDto(cfg.apiKeys[0]!).maxDailyRequests).toBe(500);
      expect(applyApiKeyBudgetPatch({ ...cfg.apiKeys[0]! }, { dailyTokenLimit: -1 }).ok).toBe(false);
      expect(applyApiKeyBudgetPatch({ ...cfg.apiKeys[0]! }, { dailyCostLimitUsd: 0 }).ok).toBe(false);
    } finally {
      if (prevHome === undefined) delete process.env.EASYPROXY_HOME;
      else process.env.EASYPROXY_HOME = prevHome;
      removeTreeWithRetry(home);
    }
  });

  test("enforces monthly, lifetime, and maxConcurrentRequests budgets and serves least-privilege GET /v1/key/self", async () => {
    const prevHome = process.env.EASYPROXY_HOME;
    const home = mkdtempSync(join(tmpdir(), "epx-key-self-budget-"));
    process.env.EASYPROXY_HOME = home;
    resetApiKeyBudgetsForTests();
    try {
      const { handleKeySelf } = await import("../../src/server/key-self");
      const { requestPolicyView } = await import("../../src/server/auth-cors");
      const { acquireApiKeyBudgetLease, getApiKeyBudgetHoldSnapshot, reloadApiKeyBudgetsFromDiskForTests } = await import("../../src/server/api-key-budget");

      const jan15 = Date.UTC(2026, 0, 15, 12, 0, 0);
      const feb02 = Date.UTC(2026, 1, 2, 12, 0, 0);
      const entry = {
        id: "key-gov-1",
        name: "governance-key",
        key: "epx_data_secret_value_should_never_leak_12345",
        createdAt: "2026-01-01T00:00:00Z",
        monthlyCostLimitUsd: 2.0,
        lifetimeCostLimitUsd: 3.0,
        maxConcurrentRequests: 2,
        allowedProviders: ["openai"],
      };

      // 1. Concurrency limit blocks 3rd simultaneous lease and recovers cleanly after release.
      const lease1 = acquireApiKeyBudgetLease(entry, { now: jan15, reserveCostUsd: 0.5 });
      const lease2 = acquireApiKeyBudgetLease(entry, { now: jan15, reserveCostUsd: 0.5 });
      expect(lease1.allowed).toBe(true);
      expect(lease2.allowed).toBe(true);
      const lease3 = acquireApiKeyBudgetLease(entry, { now: jan15, reserveCostUsd: 0.5 });
      expect(lease3.allowed).toBe(false);
      if (!lease3.allowed) expect(lease3.reason).toBe("concurrency_limit_exceeded");
      expect(getApiKeyBudgetHoldSnapshot(entry.id, jan15).inFlightRequests).toBe(2);

      if (lease1.allowed) lease1.lease.settleCostUsd(1.5, jan15);
      if (lease2.allowed) lease2.lease.releaseUnused();
      expect(getApiKeyBudgetHoldSnapshot(entry.id, jan15).inFlightRequests).toBe(0);

      // 2. Monthly limit rejects overspend in January, resets in February, while lifetime persists across reload.
      const overMonth = acquireApiKeyBudgetLease(entry, { now: jan15, reserveCostUsd: 0.6 });
      expect(overMonth.allowed).toBe(false);
      if (!overMonth.allowed) expect(overMonth.reason).toBe("monthly_cost_limit_exceeded");

      reloadApiKeyBudgetsFromDiskForTests();
      const snapFeb = getApiKeyBudgetHoldSnapshot(entry.id, feb02);
      expect(snapFeb.monthlyCostUsdUsed).toBe(0);
      expect(snapFeb.lifetimeCostUsdUsed).toBeCloseTo(1.5, 6);

      const leaseFeb = acquireApiKeyBudgetLease(entry, { now: feb02, reserveCostUsd: 1.5 });
      expect(leaseFeb.allowed).toBe(true);
      if (leaseFeb.allowed) leaseFeb.lease.settleCostUsd(1.5, feb02);

      // Lifetime cap of $3.00 is now exhausted even though February's $2.00 monthly cap still has room.
      const overLifetime = acquireApiKeyBudgetLease(entry, { now: feb02, reserveCostUsd: 0.1 });
      expect(overLifetime.allowed).toBe(false);
      if (!overLifetime.allowed) expect(overLifetime.reason).toBe("lifetime_cost_limit_exceeded");

      // 3. GET /v1/key/self returns scoped metadata + usage and never exposes raw secret or other keys.
      const cfg = {
        ...getDefaultConfig(),
        apiKeys: [
          entry,
          {
            id: "key-other",
            name: "other-tenant",
            key: "epx_data_other_tenant_secret_99999",
            createdAt: "2026-01-01T00:00:00Z",
          },
        ],
      };
      const policy = requestPolicyView(cfg, "0.0.0.0");

      const unauthRes = handleKeySelf(new Request("http://127.0.0.1/v1/key/self"), cfg, policy);
      expect(unauthRes.status).toBe(401);

      const selfRes = handleKeySelf(
        new Request("http://127.0.0.1/v1/key/self", {
          headers: { authorization: `Bearer ${entry.key}` },
        }),
        cfg,
        policy,
      );
      expect(selfRes.status).toBe(200);
      const rawText = await selfRes.text();
      expect(rawText).not.toContain(entry.key);
      expect(rawText).not.toContain("epx_data_other_tenant_secret_99999");
      expect(rawText).not.toContain("other-tenant");
      const parsed = JSON.parse(rawText) as {
        mode: string;
        key: {
          id: string;
          monthlyCostLimitUsd: number;
          lifetimeCostLimitUsd: number;
          maxConcurrentRequests: number;
          budgetUsage: { lifetimeCostUsdUsed: number };
        };
      };
      expect(parsed.mode).toBe("configured");
      expect(parsed.key.id).toBe("key-gov-1");
      expect(parsed.key.monthlyCostLimitUsd).toBe(2);
      expect(parsed.key.lifetimeCostLimitUsd).toBe(3);
      expect(parsed.key.maxConcurrentRequests).toBe(2);
      expect(parsed.key.budgetUsage.lifetimeCostUsdUsed).toBeCloseTo(3, 6);
    } finally {
      resetApiKeyBudgetsForTests();
      if (prevHome === undefined) delete process.env.EASYPROXY_HOME;
      else process.env.EASYPROXY_HOME = prevHome;
      removeTreeWithRetry(home);
    }
  });

  test("GET /v1/key/self over live HTTP enforces auth/origin/expiry and never leaks short key secrets; live chat PII masking masks upstream and restores SSE", async () => {
    const { startServer } = await import("../../src/server");
    const { getDefaultConfig, saveConfig } = await import("../../src/config");
    const { installIsolatedCodexHome } = await import("../helpers/codex/isolated-codex-home");
    const prevHome = process.env.EASYPROXY_HOME;
    const home = mkdtempSync(join(tmpdir(), "epx-key-self-live-"));
    const codexHome = installIsolatedCodexHome("epx-key-self-codex-");
    process.env.EASYPROXY_HOME = home;
    resetApiKeyBudgetsForTests();

    const shortKey = "epx_short_secret";
    const expiredKey = "epx_data_expired_key_000000000000000001";
    let upstreamSawBody = "";
    const upstreamSrv = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        upstreamSawBody = await req.text();
        const parsed = JSON.parse(upstreamSawBody) as { stream?: boolean; messages?: Array<{ content?: string }> };
        const userText = parsed.messages?.[0]?.content ?? "";
        if (parsed.stream) {
          const encoder = new TextEncoder();
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              // Split the [PII_EMAIL_1] token across two SSE frames to prove chunk-boundary restoration.
              controller.enqueue(encoder.encode(`data: ${JSON.stringify({
                id: "chatcmpl-1",
                object: "chat.completion.chunk",
                created: 1,
                model: "gpt-test",
                choices: [{ index: 0, delta: { role: "assistant", content: "Echo: [PII_EM" }, finish_reason: null }],
              })}\n\n`));
              controller.enqueue(encoder.encode(`data: ${JSON.stringify({
                id: "chatcmpl-1",
                object: "chat.completion.chunk",
                created: 1,
                model: "gpt-test",
                choices: [{ index: 0, delta: { content: "AIL_1]" }, finish_reason: "stop" }],
              })}\n\n`));
              controller.enqueue(encoder.encode("data: [DONE]\n\n"));
              controller.close();
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { "content-type": "text/event-stream; charset=utf-8" },
          });
        }
        return Response.json({
          id: "chatcmpl-json",
          object: "chat.completion",
          created: 1,
          model: "gpt-test",
          choices: [{ index: 0, message: { role: "assistant", content: `Seen: ${userText}` }, finish_reason: "stop" }],
          usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
        });
      },
    });

    const cfg = {
      ...getDefaultConfig(),
      hostname: "127.0.0.1",
      piiMasking: { enabled: true },
      apiKeys: [
        {
          id: "short-k1",
          name: "Short Key",
          key: shortKey,
          createdAt: "2026-01-01T00:00:00.000Z",
          monthlyCostLimitUsd: 10,
        },
        {
          id: "exp-k2",
          name: "Expired Key",
          key: expiredKey,
          createdAt: "2020-01-01T00:00:00.000Z",
          expiresAt: "2020-01-02T00:00:00.000Z",
        },
      ],
      providers: {
        mock: {
          adapter: "openai-chat" as const,
          baseUrl: `http://127.0.0.1:${upstreamSrv.port}/v1`,
          allowPrivateNetwork: true,
          authMode: "key" as const,
          apiKey: "sk-mock-upstream",
          models: ["gpt-test"],
        },
      },
      defaultProvider: "mock",
    };
    saveConfig(cfg);
    const server = startServer(0);
    const base = `http://127.0.0.1:${server.port}`;
    try {
      // Unauthenticated loopback -> 200 { mode: "loopback", key: null }, never discloses configured keys
      const loopbackRes = await fetch(`${base}/v1/key/self`);
      expect(loopbackRes.status).toBe(200);
      expect(await loopbackRes.json()).toEqual({ mode: "loopback", key: null });

      // Explicit invalid dedicated key -> 401
      const badKeyRes = await fetch(`${base}/v1/key/self`, {
        headers: { "x-easyproxy-api-key": "epx_data_invalid_00000000000000000000" },
      });
      expect(badKeyRes.status).toBe(401);

      // Expired key -> 401
      const expRes = await fetch(`${base}/v1/key/self`, {
        headers: { "x-easyproxy-api-key": expiredKey },
      });
      expect(expRes.status).toBe(401);

      // Hostile cross-origin -> 403
      const corsRes = await fetch(`${base}/v1/key/self`, {
        headers: { authorization: `Bearer ${shortKey}`, origin: "https://evil.example" },
      });
      expect(corsRes.status).toBe(403);

      // Valid short custom key -> 200, never leaks full secret
      const okRes = await fetch(`${base}/v1/key/self`, {
        headers: { authorization: `Bearer ${shortKey}` },
      });
      expect(okRes.status).toBe(200);
      const selfText = await okRes.text();
      expect(selfText).not.toContain(shortKey);
      const selfBody = JSON.parse(selfText) as { mode: string; key: { id: string; prefix: string; monthlyCostLimitUsd: number } };
      expect(selfBody.mode).toBe("configured");
      expect(selfBody.key.id).toBe("short-k1");
      expect(selfBody.key.prefix).toBe("epx_shor...");
      expect(selfBody.key.monthlyCostLimitUsd).toBe(10);

      // Live /v1/chat/completions non-streaming JSON: upstream sees only [PII_EMAIL_1], client receives restored email
      const jsonChat = await fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${shortKey}` },
        body: JSON.stringify({
          model: "mock/gpt-test",
          stream: false,
          messages: [{ role: "user", content: "Contact alice@example.com please" }],
        }),
      });
      expect(jsonChat.status).toBe(200);
      expect(upstreamSawBody).toContain("[PII_EMAIL_1]");
      expect(upstreamSawBody).not.toContain("alice@example.com");
      const jsonChatBody = await jsonChat.json() as { choices: Array<{ message: { content: string } }> };
      expect(jsonChatBody.choices[0]?.message.content).toBe("Seen: Contact alice@example.com please");

      // Live /v1/chat/completions streaming SSE: split [PII_EMAIL_1] restored seamlessly across SSE chunks
      const sseChat = await fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${shortKey}` },
        body: JSON.stringify({
          model: "mock/gpt-test",
          stream: true,
          messages: [{ role: "user", content: "Email bob@example.com" }],
        }),
      });
      expect(sseChat.status).toBe(200);
      expect(upstreamSawBody).toContain("[PII_EMAIL_1]");
      expect(upstreamSawBody).not.toContain("bob@example.com");
      const sseText = await sseChat.text();
      expect(sseText).toContain("bob@example.com");
      expect(sseText).not.toContain("[PII_EMAIL_1]");
    } finally {
      await server.stop(true);
      await upstreamSrv.stop(true);
      resetApiKeyBudgetsForTests();
      codexHome.restoreEnvironment();
      if (prevHome === undefined) delete process.env.EASYPROXY_HOME;
      else process.env.EASYPROXY_HOME = prevHome;
      removeTreeWithRetry(home);
      removeTreeWithRetry(codexHome.path);
    }
  });

  test("requestPolicyView propagates notifications so admitted-http-turn budget refusal dispatches notification", async () => {
    const { getDefaultConfig } = await import("../../src/config");
    const { acquireApiKeyBudgetLease } = await import("../../src/server/api-key-budget");
    const { requestPolicyView } = await import("../../src/server/auth-cors");
    const { createAdmittedHttpTurn } = await import("../../src/server/admitted-http-turn");
    const { resetNotificationCooldownsForTests } = await import("../../src/notifications/hub");
    resetApiKeyBudgetsForTests();
    resetNotificationCooldownsForTests();

    const receivedPayloads: Array<Record<string, unknown>> = [];
    let notifyResolve!: () => void;
    const notified = new Promise<void>(resolve => { notifyResolve = resolve; });
    const hookSrv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        receivedPayloads.push(await req.json() as Record<string, unknown>);
        notifyResolve();
        return new Response("ok", { status: 200 });
      },
    });
    try {
      const apiKey = "epx_data_notify_budget_key_0001";
      const keyEntry = {
        id: "key-notify-1",
        name: "notify-key",
        key: apiKey,
        createdAt: "2026-01-01T00:00:00Z",
        maxConcurrentRequests: 1,
      };
      const cfg = {
        ...getDefaultConfig(),
        hostname: "0.0.0.0",
        apiKeys: [keyEntry],
        notifications: {
          enabled: true,
          webhookUrl: `http://127.0.0.1:${hookSrv.port}/hook`,
          allowPrivateNetwork: true,
          cooldownMs: 0,
          events: ["api_key_budget_threshold" as const],
        },
      };
      const policy = requestPolicyView(cfg, "0.0.0.0");
      expect(policy.notifications).toEqual(cfg.notifications);

      // Consume the 1 RPM slot so the next admitted turn trips the budget guard.
      const lease = acquireApiKeyBudgetLease(keyEntry);
      expect(lease.allowed).toBe(true);

      const runTurn = createAdmittedHttpTurn(() => undefined, () => new Response("busy", { status: 503 }));
      const req = new Request("http://127.0.0.1/v1/responses", {
        method: "POST",
        headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
        body: "{}",
      });
      const refusal = await runTurn(req, policy, async () => new Response("should not run", { status: 200 }));
      expect(refusal.status).toBe(429);

      await Promise.race([
        notified,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timed out waiting for budget notification")), 3_000)),
      ]);
      expect(receivedPayloads).toHaveLength(1);
      expect(receivedPayloads[0]?.type).toBe("api_key_budget_threshold");
      expect(receivedPayloads[0]?.keyId).toBe("key-notify-1");
      expect(receivedPayloads[0]?.metric).toBe("concurrency");
      if (lease.allowed) lease.lease.releaseUnused();
    } finally {
      await hookSrv.stop(true);
      resetApiKeyBudgetsForTests();
      resetNotificationCooldownsForTests();
    }
  });

  test("chat-completions, claude-messages, and embeddings log actual budgetHoldRefusal status (401 on expired key, not hardcoded 429)", async () => {
    const { getDefaultConfig } = await import("../../src/config");
    const { acquireApiKeyBudgetLease } = await import("../../src/server/api-key-budget");
    const { handleChatCompletions } = await import("../../src/server/chat-completions");
    const { handleClaudeMessages } = await import("../../src/server/claude-messages");
    const { handleEmbeddings } = await import("../../src/server/embeddings");
    const { clearRequestLogsForTests, getRequestLogEntries } = await import("../../src/server/request-log");
    resetApiKeyBudgetsForTests();

    const apiKey = "epx_data_expired_hold_status_0001";
    const activeEntry = {
      id: "key-expired-hold",
      name: "expired-hold",
      key: apiKey,
      createdAt: "2026-01-01T00:00:00Z",
      dailyCostLimitUsd: 10,
    };
    const expiredCfg = {
      ...getDefaultConfig(),
      hostname: "0.0.0.0",
      apiKeys: [{
        ...activeEntry,
        expiresAt: "2020-01-01T00:00:00Z",
      }],
      providers: {
        oai: { adapter: "openai-chat" as const, authMode: "key" as const, baseUrl: "https://oai.example/v1", apiKey: "k", models: ["gpt-test", "text-embedding-3-small"] },
        anth: { adapter: "anthropic" as const, authMode: "key" as const, baseUrl: "https://anth.example/v1", apiKey: "k", models: ["claude-sonnet-4-5"] },
      },
    };
    const mintLease = () => {
      const acquired = acquireApiKeyBudgetLease(activeEntry);
      expect(acquired.allowed).toBe(true);
      if (!acquired.allowed) throw new Error("expected lease");
      return acquired.lease;
    };

    // 1. Native chat completions
    clearRequestLogsForTests();
    const chatRes = await handleChatCompletions(
      new Request("http://127.0.0.1/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ model: "oai/gpt-test", messages: [{ role: "user", content: "hi" }] }),
      }),
      expiredCfg,
      { model: "unknown", provider: "unknown", admissionKind: "configured", apiKeyId: "key-expired-hold", apiKeyBudgetLease: mintLease() },
      { requestId: "req-chat-401", start: Date.now() },
    );
    expect(chatRes.status).toBe(401);
    expect(getRequestLogEntries()[0]?.status).toBe(401);

    // 2. Native claude messages
    clearRequestLogsForTests();
    const msgRes = await handleClaudeMessages(
      new Request("http://127.0.0.1/v1/messages", {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
        body: JSON.stringify({ model: "anth/claude-sonnet-4-5", max_tokens: 32, messages: [{ role: "user", content: "hi" }] }),
      }),
      expiredCfg,
      { model: "unknown", provider: "unknown", admissionKind: "configured", apiKeyId: "key-expired-hold", apiKeyBudgetLease: mintLease() },
      { requestId: "req-msg-401", start: Date.now() },
      expiredCfg,
    );
    expect(msgRes.status).toBe(401);
    expect(getRequestLogEntries()[0]?.status).toBe(401);

    // 3. Embeddings
    clearRequestLogsForTests();
    const embRes = await handleEmbeddings(
      new Request("http://127.0.0.1/v1/embeddings", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ model: "oai/text-embedding-3-small", input: "hello" }),
      }),
      expiredCfg,
      { model: "unknown", provider: "unknown", admissionKind: "configured", apiKeyId: "key-expired-hold", apiKeyBudgetLease: mintLease() },
      { requestId: "req-emb-401", start: Date.now() },
    );
    expect(embRes.status).toBe(401);
    expect(getRequestLogEntries()[0]?.status).toBe(401);
    clearRequestLogsForTests();
  });
});
