import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EpxConfig } from "../../src/types";
import {
  clearLifecyclePluginHooks,
  emitPluginRequestCompleted,
  hasPluginGuardrails,
  hasRequestCompletedHooks,
  hasRouteAdvisors,
  registerGuardrail,
  registerRequestCompletedHook,
  registerRouteAdvisor,
  runPluginGuardrails,
  runPluginRouteAdvisors,
} from "../../src/plugins/lifecycle-hooks";
import {
  clearSyncedPricingCacheForTests,
  lookupSyncedPricingEntry,
  parseModelsDevPricingCatalog,
  syncPricingOverlayCache,
} from "../../src/usage/pricing-sync";
import { resolveMatchedPrice } from "../../src/usage/cost";
import { startServer } from "../../src/server";
import { resetApiKeyBudgetsForTests } from "../../src/server/api-key-budget";

const tmpDirs: string[] = [];

afterEach(() => {
  clearLifecyclePluginHooks();
  clearSyncedPricingCacheForTests();
  resetApiKeyBudgetsForTests();
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

describe("P2-4c Plugin lifecycle hooks (routeAdvisor, guardrail, onRequestCompleted)", () => {
  test("preserves 0-allocation fastpath when empty and isolates throws/timeouts", async () => {
    expect(hasRouteAdvisors()).toBe(false);
    expect(hasPluginGuardrails()).toBe(false);
    expect(hasRequestCompletedHooks()).toBe(false);

    // 1. Throwing + slow route advisors are isolated; healthy subsequent advisor succeeds.
    const unreg1 = registerRouteAdvisor("bad-throw", () => {
      throw new Error("boom");
    });
    const unreg2 = registerRouteAdvisor("slow-timeout", async () => {
      await Bun.sleep(200);
      return { preferredModel: "never-returned" };
    }, { timeoutMs: 20 });
    const unreg3 = registerRouteAdvisor("good-advisor", input => ({
      preferredModel: `${input.candidateProviders[0]}/fast-model`,
      reason: "cost-optimized",
    }));

    expect(hasRouteAdvisors()).toBe(true);
    const advice = await runPluginRouteAdvisors({
      protocol: "chat",
      requestedModel: "auto",
      candidateProviders: ["p1", "p2"],
    });
    expect(advice).toEqual({ plugin: "good-advisor", preferredModel: "p1/fast-model", reason: "cost-optimized" });
    unreg1();
    unreg2();
    unreg3();
    expect(hasRouteAdvisors()).toBe(false);

    // 2. Guardrail fail-open vs fail-closed and explicit block.
    const g1 = registerGuardrail("fail-open-throw", () => { throw new Error("oops"); });
    const g2 = registerGuardrail("blocker", input =>
      input.textPreview?.includes("forbidden") ? { action: "block", reason: "policy violation", status: 403 } : { action: "allow" },
    );
    expect(await runPluginGuardrails({ phase: "pre_request", protocol: "chat", model: "m1", textPreview: "hello" }))
      .toEqual({ action: "allow" });
    expect(await runPluginGuardrails({ phase: "pre_request", protocol: "chat", model: "m1", textPreview: "contains forbidden token" }))
      .toEqual({ action: "block", plugin: "blocker", reason: "policy violation", status: 403 });
    g1();
    g2();

    const g3 = registerGuardrail("fail-closed-timeout", async () => {
      await Bun.sleep(100);
      return { action: "allow" };
    }, { failClosed: true, timeoutMs: 15 });
    const closedRes = await runPluginGuardrails({ phase: "pre_request", protocol: "chat", model: "m1" });
    expect(closedRes.action).toBe("block");
    g3();

    // 3. onRequestCompleted emits metadata-only event and isolates throwing listeners.
    let builderCalls = 0;
    emitPluginRequestCompleted(() => {
      builderCalls += 1;
      return { requestId: "r0", protocol: "chat", provider: "p1", model: "m1", status: 200, durationMs: 10 };
    });
    expect(builderCalls).toBe(0); // 0-allocation fastpath!

    const received: unknown[] = [];
    const c1 = registerRequestCompletedHook("thrower", () => { throw new Error("listener boom"); });
    const c2 = registerRequestCompletedHook("collector", ev => { received.push(ev); });
    emitPluginRequestCompleted(() => {
      builderCalls += 1;
      return { requestId: "r1", protocol: "chat", provider: "p1", model: "m1", status: 200, durationMs: 42, inputTokens: 10, outputTokens: 5 };
    });
    await Bun.sleep(20);
    expect(builderCalls).toBe(1);
    expect(received).toHaveLength(1);
    expect(received[0]).toEqual({
      requestId: "r1",
      protocol: "chat",
      provider: "p1",
      model: "m1",
      status: 200,
      durationMs: 42,
      inputTokens: 10,
      outputTokens: 5,
    });
    c1();
    c2();
  });
});

describe("P2-5b Opt-in models.dev pricing sync", () => {
  test("syncs models.dev catalog fail-closed into pricing-overlay-cache.json and integrates with cost precedence", async () => {
    const home = makeTempDir("epx-pricing-sync-");
    const prevHome = process.env.EASYPROXY_HOME;
    process.env.EASYPROXY_HOME = home;

    const catalogServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch() {
        return Response.json({
          openai: {
            models: {
              "custom-synced-model": {
                cost: { input: 2.5, output: 10.0, cache_read: 0.25, cache_write: 3.0 },
              },
            },
          },
        });
      },
    });

    try {
      const synced = await syncPricingOverlayCache({
        url: `${catalogServer.url.origin}/api.json`,
        configDir: home,
        allowPrivateNetwork: true,
      });
      expect(synced.document.modelCount).toBe(1);
      expect(synced.document.license).toBe("MIT");
      expect(readFileSync(synced.path, "utf8")).toContain("custom-synced-model");

      const hit = lookupSyncedPricingEntry("openai", "custom-synced-model", home);
      expect(hit?.cost4).toEqual({ input: 2.5, output: 10.0, cacheRead: 0.25, cacheWrite: 3.0 });

      // Precedence: synced cache resolves price for model absent from bundled snapshot
      const matched = resolveMatchedPrice("openai", "custom-synced-model");
      expect(matched?.cost4.input).toBe(2.5);
      expect(matched?.sourceRef).toBe("models.dev");

      // Precedence: user overlay still overrides synced pricing cache!
      const userMatched = resolveMatchedPrice("openai", "custom-synced-model", undefined, [{
        provider: "openai",
        modelId: "custom-synced-model",
        cost4: { input: 9.9, output: 19.9, cacheRead: 0, cacheWrite: 0 },
        source: "user",
        verifiedAt: "2026-12-13",
        status: "verified",
      }]);
      expect(userMatched?.cost4.input).toBe(9.9);
      expect(userMatched?.source).toBe("user");

      // Fail-closed validation checks
      expect(() => parseModelsDevPricingCatalog("not-json")).toThrow();
      expect(() => parseModelsDevPricingCatalog("{}")).toThrow();
      expect(() => parseModelsDevPricingCatalog(JSON.stringify({
        p: { models: { m: { cost: { input: 999_999, output: 1 } } } },
      }))).toThrow();
    } finally {
      catalogServer.stop(true);
      if (prevHome === undefined) delete process.env.EASYPROXY_HOME;
      else process.env.EASYPROXY_HOME = prevHome;
    }
  });
});

describe("P2-5c OpenAI-compatible /v1/files and /v1/batches passthrough", () => {
  test("proxies /v1/files and /v1/batches with provider scope, secret guard, API key hold, and traversal rejection", async () => {
    const home = makeTempDir("epx-files-batches-");
    const prevHome = process.env.EASYPROXY_HOME;
    const seen: Array<{ method: string; path: string; auth: string | null }> = [];
    const upstream = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        seen.push({ method: req.method, path: url.pathname, auth: req.headers.get("authorization") });
        if (url.pathname === "/v1/files" && req.method === "POST") {
          return Response.json({ id: "file-abc123", object: "file", purpose: "batch" });
        }
        if (url.pathname === "/v1/files/file-abc123/content") {
          return new Response("{\"custom_id\":\"1\"}\n", { status: 200, headers: { "content-type": "application/jsonl" } });
        }
        if (url.pathname === "/v1/batches" && req.method === "POST") {
          return Response.json({ id: "batch-xyz789", object: "batch", status: "validating" });
        }
        if (url.pathname === "/v1/batches/batch-xyz789/cancel" && req.method === "POST") {
          return Response.json({ id: "batch-xyz789", object: "batch", status: "cancelling" });
        }
        return Response.json({ object: "list", data: [] });
      },
    });

    const openKey = "epx_data_" + "f".repeat(40);
    const scopedOutKey = "epx_data_" + "e".repeat(40);
    const tightKey = "epx_data_" + "d".repeat(40);
    const config: EpxConfig = {
      port: 0,
      hostname: "127.0.0.1",
      defaultProvider: "openai-fx",
      outboundSecretGuard: { mode: "block" },
      apiKeys: [
        { id: "open", name: "open", key: openKey, createdAt: "2026-01-01T00:00:00Z" },
        { id: "scoped-out", name: "other-only", key: scopedOutKey, createdAt: "2026-01-01T00:00:00Z", allowedProviders: ["other"] },
        { id: "tight", name: "tight", key: tightKey, createdAt: "2026-01-01T00:00:00Z", tpmLimit: 1 },
      ],
      providers: {
        "openai-fx": {
          adapter: "openai-chat",
          baseUrl: `${upstream.url.origin}/v1`,
          authMode: "key",
          apiKey: "upstream-secret-key",
          allowPrivateNetwork: true,
          models: ["gpt-4.1-mini"],
        },
      },
    };
    writeFileSync(join(home, "config.json"), JSON.stringify(config));
    process.env.EASYPROXY_HOME = home;

    const proxy = startServer(0);
    try {
      const base = `http://127.0.0.1:${proxy.port}`;

      // 1. Provider scope blocks disallowed key (403)
      const denied = await fetch(`${base}/v1/files`, {
        headers: { "x-easyproxy-api-key": scopedOutKey },
      });
      expect(denied.status).toBe(403);
      expect(seen).toHaveLength(0);

      // 2. Secret guard blocks leaked credentials in file upload (400)
      const syntheticToken = ["ghp", "1234567890abcdef1234567890abcdef1234"].join("_");
      const secretBlocked = await fetch(`${base}/v1/files`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-easyproxy-api-key": openKey },
        body: JSON.stringify({ data: syntheticToken }),
      });
      expect(secretBlocked.status).toBe(400);
      expect(seen).toHaveLength(0);

      // 3. Pre-dispatch API key hold refuses over-TPM POST (429)
      const held = await fetch(`${base}/v1/batches`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-easyproxy-api-key": tightKey },
        body: JSON.stringify({ input_file_id: "file-abc123", endpoint: "/v1/chat/completions", completion_window: "24h" }),
      });
      expect(held.status).toBe(429);
      expect(seen).toHaveLength(0);

      // 4. Path traversal is rejected with 404 (never reaches upstream)
      const traversal = await fetch(`${base}/v1/files/..%2Fadmin`, {
        headers: { "x-easyproxy-api-key": openKey },
      });
      expect(traversal.status).toBe(404);
      expect(seen).toHaveLength(0);

      // 5. Happy path: POST /v1/files, GET /v1/files/:id/content, POST /v1/batches, POST /v1/batches/:id/cancel
      const upload = await fetch(`${base}/v1/files`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-easyproxy-api-key": openKey },
        body: JSON.stringify({ purpose: "batch", content: "clean jsonl line" }),
      });
      expect(upload.status).toBe(200);
      expect((await upload.json() as any).id).toBe("file-abc123");

      const content = await fetch(`${base}/v1/files/file-abc123/content`, {
        headers: { "x-easyproxy-api-key": openKey },
      });
      expect(content.status).toBe(200);
      expect(await content.text()).toContain("custom_id");

      const batch = await fetch(`${base}/v1/batches`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-easyproxy-api-key": openKey },
        body: JSON.stringify({ input_file_id: "file-abc123", endpoint: "/v1/chat/completions", completion_window: "24h" }),
      });
      expect(batch.status).toBe(200);
      expect((await batch.json() as any).id).toBe("batch-xyz789");

      const cancel = await fetch(`${base}/v1/batches/batch-xyz789/cancel`, {
        method: "POST",
        headers: { "x-easyproxy-api-key": openKey },
      });
      expect(cancel.status).toBe(200);
      expect((await cancel.json() as any).status).toBe("cancelling");

      expect(seen.map(s => `${s.method} ${s.path}`)).toEqual([
        "POST /v1/files",
        "GET /v1/files/file-abc123/content",
        "POST /v1/batches",
        "POST /v1/batches/batch-xyz789/cancel",
      ]);
      expect(seen[0]!.auth).toBe("Bearer upstream-secret-key");
    } finally {
      proxy.stop(true);
      upstream.stop(true);
      if (prevHome === undefined) delete process.env.EASYPROXY_HOME;
      else process.env.EASYPROXY_HOME = prevHome;
    }
  });
});
