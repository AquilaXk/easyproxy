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
      await proxy.stop(true);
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

  test("live HTTP semantic cache hits rephrased deterministic prompt, blocks revoked-scope key HITs, and never caches errored SSE", async () => {
    let chatCalls = 0;
    let sseErrorCalls = 0;
    const upstream = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (req) => {
        const url = new URL(req.url);
        const body = await req.json() as any;
        if (url.pathname.endsWith("/embeddings")) {
          const text = String(body.input ?? "");
          // Rephrased prompts about "capital of france" produce near-identical vectors; unrelated prompt is orthogonal.
          const vec = text.toLowerCase().includes("france")
            ? (text.includes("what is") ? [1.0, 0.0, 0.0, 0.0] : [0.996, 0.089, 0.0, 0.0])
            : [0.0, 1.0, 0.0, 0.0];
          return Response.json({ object: "list", data: [{ object: "embedding", index: 0, embedding: vec }] });
        }
        if (body.stream === true) {
          sseErrorCalls += 1;
          return new Response("event: error\ndata: {\"type\":\"error\",\"error\":{\"message\":\"boom\"}}\n\n", {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        }
        chatCalls += 1;
        return Response.json({
          id: `chat-${chatCalls}`,
          object: "chat.completion",
          created: 1700000000,
          model: body.model,
          choices: [{ index: 0, message: { role: "assistant", content: `Paris-${chatCalls}` }, finish_reason: "stop" }],
          usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
        });
      },
    });
    const keyAllowed = "epx_data_" + "e".repeat(40);
    const keyScopedOther = "epx_data_" + "f".repeat(40);
    const restore = withHome({
      port: 0,
      hostname: "127.0.0.1",
      responseCache: {
        enabled: true,
        ttlSec: 60,
        semantic: {
          enabled: true,
          threshold: 0.96,
          embeddingModel: "fx/embed",
        },
      },
      apiKeys: [
        { id: "k-allow", name: "allow", key: keyAllowed, createdAt: "2026-01-01T00:00:00Z" },
        { id: "k-other", name: "other", key: keyScopedOther, createdAt: "2026-01-01T00:00:00Z", allowedModels: ["fx/other-only"] },
      ],
      providers: {
        fx: {
          adapter: "openai-chat",
          baseUrl: `${upstream.url.origin}/v1`,
          authMode: "key",
          apiKey: "sk-fx",
          allowPrivateNetwork: true,
          models: ["m1", "embed", "other-only"],
        },
      },
    });
    const proxy = startServer(0);
    try {
      const base = `http://127.0.0.1:${proxy.port}`;
      // 1. Exact + semantic store on first deterministic call
      const r1 = await fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-easyproxy-api-key": keyAllowed },
        body: JSON.stringify({ model: "fx/m1", temperature: 0, messages: [{ role: "user", content: "what is the capital of france" }] }),
      });
      expect(r1.status).toBe(200);
      expect(r1.headers.get("x-epx-cache-status")).toBe("MISS");
      expect((await r1.json() as any).choices[0].message.content).toBe("Paris-1");
      expect(chatCalls).toBe(1);

      // 2. Rephrased deterministic prompt hits LIVE 2nd-tier local semantic cache without calling upstream chat!
      const r2 = await fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-easyproxy-api-key": keyAllowed },
        body: JSON.stringify({ model: "fx/m1", temperature: 0, messages: [{ role: "user", content: "capital city of france please" }] }),
      });
      expect(r2.status).toBe(200);
      expect(r2.headers.get("x-epx-cache-status")).toBe("HIT");
      expect(r2.headers.get("x-epx-cache-tier")).toBe("semantic");
      expect((await r2.json() as any).choices[0].message.content).toBe("Paris-1");
      expect(chatCalls).toBe(1);

      // 3. Key not allowed to access fx/m1 is refused 403 (never gets cached HIT)
      const rDenied = await fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-easyproxy-api-key": keyScopedOther },
        body: JSON.stringify({ model: "fx/m1", temperature: 0, messages: [{ role: "user", content: "what is the capital of france" }] }),
      });
      expect(rDenied.status).toBe(403);

      // 4. Errored SSE stream is never cached for subsequent identical requests
      const ssePayload = JSON.stringify({ model: "fx/m1", temperature: 0, stream: true, messages: [{ role: "user", content: "trigger error sse" }] });
      const s1 = await fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-easyproxy-api-key": keyAllowed },
        body: ssePayload,
      });
      await s1.text();
      const s2 = await fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-easyproxy-api-key": keyAllowed },
        body: ssePayload,
      });
      expect(s2.headers.get("x-epx-cache-status")).not.toBe("HIT");
      await s2.text();
      expect(sseErrorCalls).toBe(2);
    } finally {
      await proxy.stop(true);
      upstream.stop(true);
      restore();
    }
  });

  test("piiMasking.enabled=true skips semantic cache Fail-Closed and keeps exact-match isolated across prompts and tenants", async () => {
    let embedCalls = 0;
    let chatCalls = 0;
    const upstream = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (req) => {
        const url = new URL(req.url);
        const body = await req.json() as any;
        if (url.pathname.endsWith("/embeddings")) {
          embedCalls += 1;
          return Response.json({ object: "list", data: [{ object: "embedding", index: 0, embedding: [1, 0, 0, 0] }] });
        }
        chatCalls += 1;
        const userText = String(body.messages?.[0]?.content ?? "");
        return Response.json({
          id: `pii-${chatCalls}`,
          object: "chat.completion",
          created: 1700000000,
          model: body.model,
          choices: [{ index: 0, message: { role: "assistant", content: `reply-${chatCalls}: ${userText}` }, finish_reason: "stop" }],
          usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
        });
      },
    });
    const keyTenantA = "epx_data_" + "a".repeat(40);
    const keyTenantB = "epx_data_" + "b".repeat(40);
    const restore = withHome({
      port: 0,
      hostname: "127.0.0.1",
      piiMasking: { enabled: true },
      responseCache: {
        enabled: true,
        ttlSec: 60,
        semantic: { enabled: true, threshold: 0.9, embeddingModel: "fx/embed" },
      },
      apiKeys: [
        { id: "tenant-a", name: "a", key: keyTenantA, createdAt: "2026-01-01T00:00:00Z" },
        { id: "tenant-b", name: "b", key: keyTenantB, createdAt: "2026-01-01T00:00:00Z" },
      ],
      providers: {
        fx: {
          adapter: "openai-chat",
          baseUrl: `${upstream.url.origin}/v1`,
          authMode: "key",
          apiKey: "sk-fx",
          allowPrivateNetwork: true,
          models: ["m1", "embed"],
        },
      },
    });
    const proxy = startServer(0);
    try {
      const base = `http://127.0.0.1:${proxy.port}`;
      // 1. Alice's request: piiMasking masks/restores email; semantic cache MUST NOT call external embeddingModel!
      const rAlice = await fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-easyproxy-api-key": keyTenantA },
        body: JSON.stringify({ model: "fx/m1", temperature: 0, messages: [{ role: "user", content: "Contact alice@example.com for invoice" }] }),
      });
      expect(rAlice.status).toBe(200);
      const aliceContent = (await rAlice.json() as any).choices[0].message.content as string;
      expect(aliceContent).toContain("alice@example.com");
      expect(embedCalls).toBe(0);
      expect(chatCalls).toBe(1);

      // 2. Similar PII prompt (Bob) MUST NOT hit Alice's response via semantic or exact cache!
      const rBob = await fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-easyproxy-api-key": keyTenantA },
        body: JSON.stringify({ model: "fx/m1", temperature: 0, messages: [{ role: "user", content: "Contact bob@example.com for invoice" }] }),
      });
      expect(rBob.status).toBe(200);
      expect(rBob.headers.get("x-epx-cache-status")).toBe("MISS");
      const bobContent = (await rBob.json() as any).choices[0].message.content as string;
      expect(bobContent).toContain("bob@example.com");
      expect(bobContent).not.toContain("alice@example.com");
      expect(embedCalls).toBe(0);
      expect(chatCalls).toBe(2);

      // 3. Different tenant sending Alice's exact prompt MUST MISS exact-match cache (tenant isolation)!
      const rTenantB = await fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-easyproxy-api-key": keyTenantB },
        body: JSON.stringify({ model: "fx/m1", temperature: 0, messages: [{ role: "user", content: "Contact alice@example.com for invoice" }] }),
      });
      expect(rTenantB.status).toBe(200);
      expect(rTenantB.headers.get("x-epx-cache-status")).toBe("MISS");
      expect(chatCalls).toBe(3);
      expect(embedCalls).toBe(0);
    } finally {
      await proxy.stop(true);
      upstream.stop(true);
      restore();
    }
  });

  test("internal semantic embedding calls are silent (no log/hook pollution) and obey virtual-key scope, budget, and >16KiB skip", async () => {
    const { clearLifecyclePluginHooks, registerRequestCompletedHook } = await import("../../src/plugins/lifecycle-hooks");
    const { getRequestLogEntries, clearRequestLogsForTests } = await import("../../src/server/request-log");

    let embedCalls = 0;
    let chatCalls = 0;
    const upstream = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (req) => {
        const url = new URL(req.url);
        const body = await req.json() as any;
        if (url.pathname.endsWith("/embeddings")) {
          embedCalls += 1;
          return Response.json({
            object: "list",
            data: [{ object: "embedding", index: 0, embedding: [1, 0, 0, 0] }],
            usage: { prompt_tokens: 5, total_tokens: 5 },
          });
        }
        chatCalls += 1;
        return Response.json({
          id: `c-${chatCalls}`,
          object: "chat.completion",
          created: 1700000000,
          model: body.model,
          choices: [{ index: 0, message: { role: "assistant", content: `ans-${chatCalls}` }, finish_reason: "stop" }],
          usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
        });
      },
    });

    const keyOpen = "epx_data_" + "1".repeat(40);
    const keyChatOnly = "epx_data_" + "2".repeat(40);
    const keyRpmOne = "epx_data_" + "3".repeat(40);
    const restore = withHome({
      port: 0,
      hostname: "127.0.0.1",
      responseCache: {
        enabled: true,
        ttlSec: 60,
        semantic: { enabled: true, threshold: 0.96, embeddingModel: "fx/embed" },
      },
      apiKeys: [
        { id: "k-open", name: "open", key: keyOpen, createdAt: "2026-01-01T00:00:00Z" },
        { id: "k-chat-only", name: "chat-only", key: keyChatOnly, createdAt: "2026-01-01T00:00:00Z", allowedModels: ["fx/m1"] },
        { id: "k-rpm-1", name: "rpm-1", key: keyRpmOne, createdAt: "2026-01-01T00:00:00Z", rpmLimit: 1 },
      ],
      providers: {
        fx: {
          adapter: "openai-chat",
          baseUrl: `${upstream.url.origin}/v1`,
          authMode: "key",
          apiKey: "sk-fx",
          allowPrivateNetwork: true,
          models: ["m1", "embed"],
        },
      },
    });

    const completedEvents: Array<{ provider: string; model: string }> = [];
    clearRequestLogsForTests();
    clearLifecyclePluginHooks();
    registerRequestCompletedHook("obs-sem", (ev) => {
      completedEvents.push({ provider: ev.provider, model: ev.model });
    });

    const proxy = startServer(0);
    try {
      const base = `http://127.0.0.1:${proxy.port}`;

      // 1. Open key: internal embedding runs, but MUST NOT appear in /api/logs or onRequestCompleted hooks!
      const rOpen = await fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-easyproxy-api-key": keyOpen },
        body: JSON.stringify({ model: "fx/m1", temperature: 0, messages: [{ role: "user", content: "hello semantic logs" }] }),
      });
      expect(rOpen.status).toBe(200);
      expect(embedCalls).toBe(1);
      expect(completedEvents.some(e => e.model === "fx/embed" || e.provider === "semantic-cache-embed")).toBe(false);
      expect(getRequestLogEntries().some(e => e.model === "fx/embed" || e.provider === "semantic-cache-embed")).toBe(false);

      // 2. Virtual key scoped ONLY to fx/m1 (not fx/embed) MUST NOT invoke external embeddingModel!
      const rScoped = await fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-easyproxy-api-key": keyChatOnly },
        body: JSON.stringify({ model: "fx/m1", temperature: 0, messages: [{ role: "user", content: "scoped key prompt" }] }),
      });
      expect(rScoped.status).toBe(200);
      expect(embedCalls).toBe(1);

      // 3. Virtual key with rpmLimit=1 (already consumed by the outer chat turn) MUST NOT make an unbudgeted embedding call!
      const rBudget = await fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-easyproxy-api-key": keyRpmOne },
        body: JSON.stringify({ model: "fx/m1", temperature: 0, messages: [{ role: "user", content: "tight rpm prompt" }] }),
      });
      expect(rBudget.status).toBe(200);
      expect(embedCalls).toBe(1);

      // 4. Prompts exceeding 16 KiB UTF-8 bytes (both ASCII and multi-byte CJK/Korean) MUST skip semantic caching instead of truncating
      const sharedPrefix = "A".repeat(16_500);
      const rLong1 = await fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-easyproxy-api-key": keyOpen },
        body: JSON.stringify({ model: "fx/m1", temperature: 0, messages: [{ role: "user", content: `${sharedPrefix} QUESTION_ONE` }] }),
      });
      expect(rLong1.status).toBe(200);
      const longAns1 = (await rLong1.json() as any).choices[0].message.content;
      const rLong2 = await fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-easyproxy-api-key": keyOpen },
        body: JSON.stringify({ model: "fx/m1", temperature: 0, messages: [{ role: "user", content: `${sharedPrefix} QUESTION_TWO` }] }),
      });
      expect(rLong2.status).toBe(200);
      expect(rLong2.headers.get("x-epx-cache-status")).toBe("MISS");
      const longAns2 = (await rLong2.json() as any).choices[0].message.content;
      expect(longAns2).not.toBe(longAns1);
      // 6,000 Korean chars = 18,000 UTF-8 bytes (> 16 KiB) despite length < 16,384 chars -> MUST skip semantic embedding
      const cjkPrefix = "가".repeat(6_000);
      const rCjk = await fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-easyproxy-api-key": keyOpen },
        body: JSON.stringify({ model: "fx/m1", temperature: 0, messages: [{ role: "user", content: `${cjkPrefix} 질문` }] }),
      });
      expect(rCjk.status).toBe(200);
      expect(embedCalls).toBe(1);
    } finally {
      clearLifecyclePluginHooks();
      await proxy.stop(true);
      upstream.stop(true);
      restore();
    }
  });

  test("isCacheableSsePayload validates structured SSE terminal events and makeReplayReq preserves session lane", async () => {
    const { isCacheableSsePayload, withDeterministicGatewayResponseCache } = await import("../../src/cache/gateway-route-cache");
    const { getOrAllocateRequestSessionLane } = await import("../../src/server/request-log-conversation");
    const enc = new TextEncoder();

    // Truncated /v1/messages stream mentioning "message_stop" in delta text MUST NOT be cacheable
    expect(isCacheableSsePayload(
      enc.encode('event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"text":"mentioning message_stop mid-stream"}}\n\n'),
      "/v1/messages",
    )).toBe(false);
    // Genuine /v1/messages message_stop event IS cacheable
    expect(isCacheableSsePayload(
      enc.encode('event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"text":"ok"}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n'),
      "/v1/messages",
    )).toBe(true);

    // Truncated /v1/responses stream mentioning "response.completed" in delta text MUST NOT be cacheable
    expect(isCacheableSsePayload(
      enc.encode('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"response.completed is not here yet"}\n\n'),
      "/v1/responses",
    )).toBe(false);
    // Genuine /v1/responses response.completed event IS cacheable
    expect(isCacheableSsePayload(
      enc.encode('event: response.completed\ndata: {"type":"response.completed","response":{"id":"r1","status":"completed"}}\n\n'),
      "/v1/responses",
    )).toBe(true);
    // /v1/responses with response.failed or response.incomplete (or non-completed status) is NEVER cacheable
    expect(isCacheableSsePayload(
      enc.encode('event: response.failed\ndata: {"type":"response.failed","response":{"id":"r1","status":"failed"}}\n\n'),
      "/v1/responses",
    )).toBe(false);
    expect(isCacheableSsePayload(
      enc.encode('event: response.completed\ndata: {"type":"response.completed","response":{"id":"r1","status":"completed"}}\n\nevent: response.failed\ndata: not-json\n\n'),
      "/v1/responses",
    )).toBe(false);
    expect(isCacheableSsePayload(
      enc.encode('event: response.incomplete\ndata: {"type":"response.incomplete","response":{"id":"r1","status":"incomplete"}}\n\n'),
      "/v1/responses",
    )).toBe(false);
    expect(isCacheableSsePayload(
      enc.encode('event: response.completed\ndata: {"type":"response.completed","response":{"id":"r1","status":"failed"}}\n\n'),
      "/v1/responses",
    )).toBe(false);

    // makeReplayReq preserves linkRequestSessionLane across the replayed Request object
    const originalReq = new Request("http://127.0.0.1/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "fx/m1", temperature: 0.7, messages: [{ role: "user", content: "lane check" }] }),
    });
    const expectedLane = getOrAllocateRequestSessionLane(originalReq);
    let dispatchedLane = "";
    const restore = withHome();
    try {
      await withDeterministicGatewayResponseCache({
        endpoint: "/v1/chat/completions",
        req: originalReq,
        config: { port: 0, hostname: "127.0.0.1", responseCache: { enabled: true }, providers: {} },
        admission: { kind: "loopback", source: "loopback" },
        logCtx: { model: "fx/m1", provider: "fx" },
        requestId: "req-lane",
        start: Date.now(),
        dispatch: async (effectiveReq) => {
          dispatchedLane = getOrAllocateRequestSessionLane(effectiveReq);
          return Response.json({ ok: true });
        },
      });
      expect(dispatchedLane).toBe(expectedLane);
    } finally {
      restore();
    }
  });
});
