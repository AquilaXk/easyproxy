import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EpxConfig } from "../../src/types";
import {
  clearProviderCacheAffinityForTests,
  consultProviderCacheAffinity,
  recordProviderCacheAffinity,
} from "../../src/providers/cache-affinity";
import { currentCacheAffinityIdentity } from "../../src/providers/cache-affinity-identity";
import { readQuotaPool } from "../../src/quota-pool/assemble";
import { ensureQuotaPoolIdentity, resetQuotaPoolIdentityMemoForTests } from "../../src/quota-pool/identity";
import { appendUsageEntry } from "../../src/usage/log";
import {
  getUsageAppendFanoutStats,
  registerUsageAppendFanoutListener,
  resetUsageAppendFanoutForTests,
} from "../../src/usage/append-fanout";
import { buildDoctorJsonReport } from "../../src/cli/doctor-json";
import { runCcSwitchProviderImport } from "../../src/providers/cc-switch-import";
import { resetApiKeyBudgetsForTests } from "../../src/server/api-key-budget";

const tmpDirs: string[] = [];

afterEach(() => {
  resetUsageAppendFanoutForTests();
  resetApiKeyBudgetsForTests();
  resetQuotaPoolIdentityMemoForTests();
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

function withIsolatedHome(): { dir: string; restore: () => void } {
  const prev = process.env.EASYPROXY_HOME;
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "epx-block8-")));
  tmpDirs.push(dir);
  process.env.EASYPROXY_HOME = dir;
  return {
    dir,
    restore: () => {
      if (prev === undefined) delete process.env.EASYPROXY_HOME;
      else process.env.EASYPROXY_HOME = prev;
    },
  };
}

describe("P2-2 / P3-1 / P3-2 Persistence, quota-pool slots, usage fanout, doctor --json, live CC-Switch", () => {
  test("provider cache affinity persists bounded entries to disk without leaking secrets", () => {
    const { dir, restore } = withIsolatedHome();
    try {
      clearProviderCacheAffinityForTests();
      const provider = {
        adapter: "openai-chat" as const,
        baseUrl: "https://api.example/v1",
        authMode: "key" as const,
        apiKeyPool: [
          { id: "k1", key: "super-secret-raw-key-1" },
          { id: "k2", key: "super-secret-raw-key-2" },
        ],
      };
      const identity = currentCacheAffinityIdentity("p1", provider, "k1")!;
      const now = Date.now();
      recordProviderCacheAffinity({
        lane: "lane-persist-1",
        providerName: "p1",
        entryId: "k1",
        identity,
        model: "gpt-4.1",
        cacheRead: 2048,
        cacheWrite: 1024,
        now,
      });

      const persistPath = join(dir, "provider-cache-affinity.json");
      expect(existsSync(persistPath)).toBe(true);
      const rawText = readFileSync(persistPath, "utf8");
      expect(rawText).toContain("lane-persist-1");
      expect(rawText).not.toContain("super-secret-raw-key-1");

      const hit = consultProviderCacheAffinity({
        lane: "lane-persist-1",
        providerName: "p1",
        provider,
        model: "gpt-4.1",
        now: now + 1000,
      });
      expect(hit).toEqual({ entryId: "k1", reason: "cache" });
    } finally {
      clearProviderCacheAffinityForTests();
      restore();
    }
  });

  test("quota-pool assemble includes optional apiKeyPools & virtualKeyBudgets without raw secrets, and omits when absent", async () => {
    const { dir, restore } = withIsolatedHome();
    try {
      ensureQuotaPoolIdentity(dir);
      const emptyCfg: EpxConfig = {
        port: 0,
        providers: {
          plain: { adapter: "openai-chat", baseUrl: "https://api.example/v1", authMode: "key", apiKey: "k" },
        },
      };
      const emptyRes = await readQuotaPool(emptyCfg);
      expect(emptyRes.ok).toBe(true);
      if (emptyRes.ok) {
        expect(emptyRes.pool.apiKeyPools).toBeUndefined();
        expect(emptyRes.pool.virtualKeyBudgets).toBeUndefined();
      }

      const richCfg: EpxConfig = {
        port: 0,
        apiKeys: [
          {
            id: "vk-team-a",
            name: "Team A",
            key: "epx_data_" + "9".repeat(40),
            createdAt: "2026-01-01T00:00:00Z",
            dailyCostLimitUsd: 10,
            monthlyCostLimitUsd: 100,
            maxConcurrentRequests: 4,
          },
        ],
        providers: {
          pooled: {
            adapter: "openai-chat",
            baseUrl: "https://api.example/v1",
            authMode: "key",
            apiKeyPool: [
              { id: "k1", key: "secret-pool-1" },
              { id: "k2", key: "secret-pool-2", disabled: true },
            ],
          },
        },
      };
      const richRes = await readQuotaPool(richCfg);
      expect(richRes.ok).toBe(true);
      if (richRes.ok) {
        expect(richRes.pool.apiKeyPools).toEqual([
          { provider: "pooled", totalKeys: 2, activeKeys: 1, disabledKeys: 1 },
        ]);
        expect(richRes.pool.virtualKeyBudgets).toHaveLength(1);
        expect(richRes.pool.virtualKeyBudgets![0]).toMatchObject({
          keyId: "vk-team-a",
          name: "Team A",
          dailyCostLimitUsd: 10,
          monthlyCostLimitUsd: 100,
          maxConcurrentRequests: 4,
        });
        expect(JSON.stringify(richRes.pool)).not.toContain("epx_data_");
        expect(JSON.stringify(richRes.pool)).not.toContain("secret-pool-1");
      }
    } finally {
      restore();
    }
  });

  test("usage.jsonl appendUsageEntry fans out in-process single-pass to independent listeners with error isolation", () => {
    const { restore } = withIsolatedHome();
    try {
      const filterIndexEvents: string[] = [];
      const routingHistoryEvents: string[] = [];
      const u1 = registerUsageAppendFanoutListener("usage-filter-index", ev => {
        filterIndexEvents.push(ev.entry.requestId ?? "missing");
      });
      const uBad = registerUsageAppendFanoutListener("faulty-consumer", () => {
        throw new Error("isolated consumer failure");
      });
      const u2 = registerUsageAppendFanoutListener("routing-history", ev => {
        routingHistoryEvents.push(`${ev.entry.provider}/${ev.entry.model}`);
      });

      appendUsageEntry({
        ts: Date.now(),
        requestId: "req-fanout-1",
        provider: "openai",
        model: "gpt-4.1-mini",
        status: 200,
        durationMs: 42,
        inputTokens: 10,
        outputTokens: 5,
      });

      expect(filterIndexEvents).toEqual(["req-fanout-1"]);
      expect(routingHistoryEvents).toEqual(["openai/gpt-4.1-mini"]);
      const stats = getUsageAppendFanoutStats();
      expect(stats.totalFannedOutEntries).toBe(1);
      expect(stats.totalListenerDeliveries).toBe(2);
      expect(stats.totalListenerErrors).toBe(1);

      u1();
      uBad();
      u2();
    } finally {
      restore();
    }
  });

  test("usage.jsonl single-pass append fanout feeds both isolated routing-history and usage-filter-index SQLite stores", async () => {
    const { restore } = withIsolatedHome();
    const { closeRequestHistoryIndex, queryRequestHistory } = await import("../../src/routing/history/indexer");
    const { readUsageFilterCandidates, resetUsageFilterIndexForTests } = await import("../../src/usage/filter-index");
    try {
      // Seed initial entry so both SQLite projections initialize cleanly.
      const baseTs = Date.now() - 1000;
      appendUsageEntry({
        timestamp: baseTs,
        requestId: "req-seed-1",
        provider: "openai",
        model: "gpt-4.1-mini",
        status: 200,
        durationMs: 25,
        usageStatus: "complete",
        totalTokens: 15,
      });

      const hist1 = await queryRequestHistory({});
      expect(hist1.rows.map(r => r.requestId)).toContain("req-seed-1");
      const filter1 = await readUsageFilterCandidates({
        provider: "openai",
        model: null,
        apiKeyId: null,
      });
      expect(filter1).not.toBeNull();
      const offsets1 = filter1!.nextPage();
      filter1!.close();
      expect(offsets1.length).toBeGreaterThanOrEqual(1);

      const beforeConsumptions = getUsageAppendFanoutStats().totalFastPathConsumptions;

      // Append a fresh entry while BOTH isolated SQLite stores are subscribed to in-process fanout.
      appendUsageEntry({
        timestamp: Date.now(),
        requestId: "req-fanout-dual-2",
        provider: "openai",
        model: "gpt-4.1-mini",
        status: 200,
        durationMs: 31,
        usageStatus: "complete",
        totalTokens: 30,
      });

      const hist2 = await queryRequestHistory({});
      expect(hist2.rows.map(r => r.requestId)).toContain("req-fanout-dual-2");

      const filter2 = await readUsageFilterCandidates({
        provider: "openai",
        model: null,
        apiKeyId: null,
      });
      expect(filter2).not.toBeNull();
      const offsets2 = filter2!.nextPage();
      filter2!.close();
      expect(offsets2.length).toBe(offsets1.length + 1);

      // Both isolated SQLite projections consumed the single-pass in-process fanout!
      const afterConsumptions = getUsageAppendFanoutStats().totalFastPathConsumptions;
      expect(afterConsumptions - beforeConsumptions).toBeGreaterThanOrEqual(2);
    } finally {
      closeRequestHistoryIndex();
      resetUsageFilterIndexForTests();
      restore();
    }
  });

  test("buildDoctorJsonReport emits structured checks and runCcSwitchProviderImport supports zero-downtime allowLiveProxy", async () => {
    const { dir, restore } = withIsolatedHome();
    try {
      writeFileSync(join(dir, "config.json"), JSON.stringify({ port: 8787, defaultProvider: "openai", providers: {} }));
      const report = await buildDoctorJsonReport();
      expect(report.schemaVersion).toBe(1);
      expect(report.configDir).toBe(dir);
      expect(report.checks.some(c => c.id === "config.file" && c.status === "ok")).toBe(true);
      expect(report.checks.some(c => c.id === "runtime.bun" && c.status === "ok")).toBe(true);

      // Simulate a live proxy PID file for this home.
      writeFileSync(join(dir, "epx.pid"), String(process.pid));
      const ccSwitchSource = join(dir, "cc-switch.json");
      writeFileSync(ccSwitchSource, JSON.stringify({
        providers: {
          "cc-test": {
            name: "cc-test",
            appType: "codex",
            settingsConfig: {
              base_url: "https://api.example.com/v1",
              model: "gpt-4.1-mini",
            },
          },
        },
      }));

      // Offline default refuses while proxy PID is alive.
      await expect(runCcSwitchProviderImport({
        mode: "apply",
        sourcePath: ccSwitchSource,
      })).rejects.toThrow("Stop the easyproxy proxy");

      // Zero-downtime allowLiveProxy succeeds safely via config mutation lock!
      const liveApplied = await runCcSwitchProviderImport({
        mode: "apply",
        sourcePath: ccSwitchSource,
        allowLiveProxy: true,
      });
      expect(liveApplied.mode).toBe("apply");
      expect(liveApplied.imported).toBe(1);
      const savedCfg = JSON.parse(readFileSync(join(dir, "config.json"), "utf8"));
      expect(savedCfg.providers["cc-test"]).toBeDefined();

      // Zero-downtime restore also works cleanly!
      const liveRestored = await runCcSwitchProviderImport({
        mode: "restore",
        allowLiveProxy: true,
      });
      expect(liveRestored.mode).toBe("restore");
      expect(liveRestored.restored).toBe(1);
    } finally {
      restore();
    }
  });
});
