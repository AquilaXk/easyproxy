import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EpxConfig } from "../../src/types";
import { startServer } from "../../src/server";
import { closeResponseCache } from "../../src/cache/response-cache";
import {
  closeSemanticCache,
  computeSemanticScopeHash,
  lookupSemanticCache,
  putSemanticCacheEntry,
  resolveSemanticCachePolicy,
} from "../../src/cache/semantic-cache";
import { resetApiKeyBudgetsForTests } from "../../src/server/api-key-budget";

const tmpDirs: string[] = [];

afterEach(() => {
  closeResponseCache();
  closeSemanticCache();
  resetApiKeyBudgetsForTests();
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

function withHome(config?: EpxConfig): () => void {
  const prev = process.env.EASYPROXY_HOME;
  const dir = mkdtempSync(join(tmpdir(), "epx-gw-cache-"));
  tmpDirs.push(dir);
  if (config) writeFileSync(join(dir, "config.json"), JSON.stringify(config));
  process.env.EASYPROXY_HOME = dir;
  return () => {
    closeResponseCache();
    closeSemanticCache();
    if (prev === undefined) delete process.env.EASYPROXY_HOME;
    else process.env.EASYPROXY_HOME = prev;
  };
}

describe("P1-2 Gateway response cache across Chat/Messages/Responses + SSE replay", () => {
  test("caches deterministic /v1/chat/completions JSON and SSE streams, respects bypass/refresh, and isolates tenants", async () => {
    let upstreamHits = 0;
    const upstream = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const body = await req.json() as { stream?: boolean };
        upstreamHits += 1;
        const callNum = upstreamHits;
        if (body.stream === true) {
          const sse = [
            `data: ${JSON.stringify({ id: `chatcmpl-${callNum}`, object: "chat.completion.chunk", created: 1, model: "m1", choices: [{ index: 0, delta: { role: "assistant", content: `stream-${callNum}` }, finish_reason: null }] })}\n\n`,
            `data: ${JSON.stringify({ id: `chatcmpl-${callNum}`, object: "chat.completion.chunk", created: 1, model: "m1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 } })}\n\n`,
            "data: [DONE]\n\n",
          ].join("");
          return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
        }
        return Response.json({
          id: `chatcmpl-${callNum}`,
          object: "chat.completion",
          created: 1,
          model: "m1",
          choices: [{ index: 0, message: { role: "assistant", content: `reply-${callNum}` }, finish_reason: "stop" }],
          usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
        });
      },
    });
    const keyA = "epx_data_" + "1".repeat(40);
    const keyB = "epx_data_" + "2".repeat(40);
    const config: EpxConfig = {
      port: 0,
      hostname: "127.0.0.1",
      defaultProvider: "fx",
      responseCache: { enabled: true, ttlSec: 60 },
      apiKeys: [
        { id: "tenant-a", name: "A", key: keyA, createdAt: "2026-01-01T00:00:00Z" },
        { id: "tenant-b", name: "B", key: keyB, createdAt: "2026-01-01T00:00:00Z" },
      ],
      providers: {
        fx: {
          adapter: "openai-chat",
          baseUrl: `${upstream.url.origin}/v1`,
          authMode: "key",
          apiKey: "provider-key",
          allowPrivateNetwork: true,
          models: ["m1"],
        },
      },
    };
    const restore = withHome(config);
    const proxy = startServer(0);
    try {
      const payload = {
        model: "fx/m1",
        temperature: 0,
        messages: [{ role: "user", content: "deterministic hello" }],
      };

      // 1. First deterministic request -> MISS
      const r1 = await fetch(`http://127.0.0.1:${proxy.port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-easyproxy-api-key": keyA },
        body: JSON.stringify(payload),
      });
      expect(r1.status).toBe(200);
      expect(r1.headers.get("x-epx-cache-status")).toBe("MISS");
      expect((await r1.json() as any).choices[0].message.content).toBe("reply-1");
      expect(upstreamHits).toBe(1);

      // 2. Identical request from same tenant -> HIT (zero upstream call!)
      const r2 = await fetch(`http://127.0.0.1:${proxy.port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-easyproxy-api-key": keyA },
        body: JSON.stringify(payload),
      });
      expect(r2.status).toBe(200);
      expect(r2.headers.get("x-epx-cache-status")).toBe("HIT");
      expect((await r2.json() as any).choices[0].message.content).toBe("reply-1");
      expect(upstreamHits).toBe(1);

      // 3. Different tenant key -> strict tenant isolation (MISS)
      const r3 = await fetch(`http://127.0.0.1:${proxy.port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-easyproxy-api-key": keyB },
        body: JSON.stringify(payload),
      });
      expect(r3.status).toBe(200);
      expect(r3.headers.get("x-epx-cache-status")).toBe("MISS");
      expect((await r3.json() as any).choices[0].message.content).toBe("reply-2");
      expect(upstreamHits).toBe(2);

      // 4. x-epx-cache: bypass skips read & write
      const rBypass = await fetch(`http://127.0.0.1:${proxy.port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-easyproxy-api-key": keyA, "x-epx-cache": "bypass" },
        body: JSON.stringify(payload),
      });
      expect(rBypass.headers.get("x-epx-cache-status")).toBe("BYPASS");
      expect(upstreamHits).toBe(3);

      // 5. x-epx-cache: refresh forces fresh upstream and updates cached value
      const rRefresh = await fetch(`http://127.0.0.1:${proxy.port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-easyproxy-api-key": keyA, "x-epx-cache": "refresh" },
        body: JSON.stringify(payload),
      });
      expect(rRefresh.headers.get("x-epx-cache-status")).toBe("MISS");
      expect((await rRefresh.json() as any).choices[0].message.content).toBe("reply-4");
      expect(upstreamHits).toBe(4);

      const rAfterRefresh = await fetch(`http://127.0.0.1:${proxy.port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-easyproxy-api-key": keyA },
        body: JSON.stringify(payload),
      });
      expect(rAfterRefresh.headers.get("x-epx-cache-status")).toBe("HIT");
      expect((await rAfterRefresh.json() as any).choices[0].message.content).toBe("reply-4");
      expect(upstreamHits).toBe(4);

      // 6. SSE streaming deterministic request -> MISS then HIT replay
      const ssePayload = { ...payload, stream: true };
      const s1 = await fetch(`http://127.0.0.1:${proxy.port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-easyproxy-api-key": keyA },
        body: JSON.stringify(ssePayload),
      });
      expect(s1.status).toBe(200);
      expect(s1.headers.get("x-epx-cache-status")).toBe("MISS");
      const s1Text = await s1.text();
      expect(s1Text).toContain("stream-5");
      expect(upstreamHits).toBe(5);

      const s2 = await fetch(`http://127.0.0.1:${proxy.port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-easyproxy-api-key": keyA },
        body: JSON.stringify(ssePayload),
      });
      expect(s2.status).toBe(200);
      expect(s2.headers.get("x-epx-cache-status")).toBe("HIT");
      expect(await s2.text()).toBe(s1Text);
      expect(upstreamHits).toBe(5);

      // 7. Non-deterministic request (temperature > 0) is never cached
      const nonDet = { ...payload, temperature: 0.7 };
      const nd1 = await fetch(`http://127.0.0.1:${proxy.port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-easyproxy-api-key": keyA },
        body: JSON.stringify(nonDet),
      });
      expect(nd1.headers.get("x-epx-cache-status")).toBeNull();
      expect(upstreamHits).toBe(6);
    } finally {
      proxy.stop(true);
      upstream.stop(true);
      restore();
    }
  });

  test("local semantic cache matches Float32 BLOB cosine >= 0.96, isolates scopes, and clamps candidate ceiling to 4096", () => {
    const restore = withHome();
    try {
      expect(resolveSemanticCachePolicy({ enabled: true, maxCandidates: 99_999 }).maxCandidates).toBe(4_096);

      const scopeA = computeSemanticScopeHash({
        endpoint: "/v1/chat/completions",
        tenantId: "tenant-a",
        credentialMaterial: "cred-a",
        modelId: "fx/m1",
        stream: false,
      });
      const scopeB = computeSemanticScopeHash({
        endpoint: "/v1/chat/completions",
        tenantId: "tenant-b",
        credentialMaterial: "cred-b",
        modelId: "fx/m1",
        stream: false,
      });

      const body = new TextEncoder().encode(JSON.stringify({ answer: "semantic-ok" }));
      const stored = putSemanticCacheEntry({
        cacheKey: "sem-1",
        scopeHash: scopeA,
        vector: [1.0, 0.0, 0.0, 0.0],
        status: 200,
        contentType: "application/json",
        body,
        ttlMs: 60_000,
        config: { enabled: true, threshold: 0.96 },
      });
      expect(stored).toBe(true);

      // High cosine similarity (~0.995) in same scope -> HIT
      const hit = lookupSemanticCache({
        scopeHash: scopeA,
        queryVector: [0.995, 0.1, 0.0, 0.0],
        config: { enabled: true, threshold: 0.96 },
      });
      expect(hit).not.toBeNull();
      expect(hit!.similarity).toBeGreaterThanOrEqual(0.96);
      expect(new TextDecoder().decode(hit!.body)).toContain("semantic-ok");

      // Orthogonal vector (0.0) -> MISS
      const miss = lookupSemanticCache({
        scopeHash: scopeA,
        queryVector: [0.0, 1.0, 0.0, 0.0],
        config: { enabled: true, threshold: 0.96 },
      });
      expect(miss).toBeNull();

      // Identical vector in different tenant scope -> strict tenant isolation (MISS)
      const crossTenant = lookupSemanticCache({
        scopeHash: scopeB,
        queryVector: [1.0, 0.0, 0.0, 0.0],
        config: { enabled: true, threshold: 0.96 },
      });
      expect(crossTenant).toBeNull();
    } finally {
      restore();
    }
  });
});
