import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EpxConfig } from "../../src/types";
import { startServer } from "../../src/server";
import { resetApiKeyBudgetsForTests } from "../../src/server/api-key-budget";

const tmpDirs: string[] = [];

afterEach(() => {
  resetApiKeyBudgetsForTests();
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function withIsolatedHome(config: EpxConfig): () => void {
  const prev = process.env.EASYPROXY_HOME;
  const dir = mkdtempSync(join(tmpdir(), "epx-direct-pt-"));
  tmpDirs.push(dir);
  writeFileSync(join(dir, "config.json"), JSON.stringify(config));
  process.env.EASYPROXY_HOME = dir;
  return () => {
    if (prev === undefined) delete process.env.EASYPROXY_HOME;
    else process.env.EASYPROXY_HOME = prev;
  };
}

describe("P2-1 Gemini embed bridge and Gemini/Ollama direct passthrough", () => {
  test(":embedContent and :batchEmbedContents bridge cleanly through /v1/embeddings", async () => {
    const seen: Array<{ path: string; body: any }> = [];
    const upstream = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        const body = await req.json();
        seen.push({ path: url.pathname, body });
        const inputs = Array.isArray(body.input) ? body.input : [body.input];
        return Response.json({
          object: "list",
          model: body.model,
          data: inputs.map((_: unknown, index: number) => ({
            object: "embedding",
            index,
            embedding: [index + 0.1, index + 0.2],
          })),
          usage: { prompt_tokens: 8, total_tokens: 8 },
        });
      },
    });
    const config: EpxConfig = {
      port: 0,
      hostname: "127.0.0.1",
      defaultProvider: "embedder",
      providers: {
        embedder: {
          adapter: "openai-chat",
          baseUrl: `${upstream.url.origin}/v1`,
          authMode: "key",
          apiKey: "test-embed-key",
          allowPrivateNetwork: true,
          models: ["text-embedding-3-small"],
        },
      },
    };
    const restoreHome = withIsolatedHome(config);
    const proxy = startServer(0);
    try {
      const single = await fetch(`http://127.0.0.1:${proxy.port}/v1beta/models/embedder/text-embedding-3-small:embedContent`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          content: { parts: [{ text: "hello embeddings" }] },
          outputDimensionality: 2,
        }),
      });
      expect(single.status).toBe(200);
      expect(await single.json()).toEqual({ embedding: { values: [0.1, 0.2] } });
      expect(seen[0]!.path).toBe("/v1/embeddings");
      expect(seen[0]!.body).toMatchObject({ model: "text-embedding-3-small", input: "hello embeddings", dimensions: 2 });

      const batch = await fetch(`http://127.0.0.1:${proxy.port}/v1beta/models/embedder/text-embedding-3-small:batchEmbedContents`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          requests: [
            { content: { parts: [{ text: "first" }] } },
            { content: { parts: [{ text: "second" }] } },
          ],
        }),
      });
      expect(batch.status).toBe(200);
      expect(await batch.json()).toEqual({
        embeddings: [{ values: [0.1, 0.2] }, { values: [1.1, 1.2] }],
      });
      expect(seen[1]!.body.input).toEqual(["first", "second"]);
    } finally {
      proxy.stop(true);
      upstream.stop(true);
      restoreHome();
    }
  });

  test("Gemini -> Google direct passthrough relays native wire, enforces API key hold, and blocks secrets", async () => {
    const seen: Array<{ path: string; search: string; key: string | null; body: any }> = [];
    const upstream = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        const body = await req.json();
        seen.push({ path: url.pathname, search: url.search, key: req.headers.get("x-goog-api-key"), body });
        if (url.pathname.endsWith(":streamGenerateContent")) {
          return new Response(
            `data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "hi direct" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 3, totalTokenCount: 8 } })}\r\n\r\n`,
            { status: 200, headers: { "content-type": "text/event-stream" } },
          );
        }
        return Response.json({
          candidates: [{ content: { role: "model", parts: [{ text: "native google reply" }] }, finishReason: "STOP" }],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 4, totalTokenCount: 14 },
        });
      },
    });
    const tightKey = "epx_data_" + "a".repeat(40);
    const openKey = "epx_data_" + "b".repeat(40);
    const config: EpxConfig = {
      port: 0,
      hostname: "127.0.0.1",
      defaultProvider: "google-custom",
      outboundSecretGuard: { mode: "block" },
      apiKeys: [
        {
          id: "key-tight",
          name: "tight",
          key: tightKey,
          createdAt: "2026-01-01T00:00:00Z",
          tpmLimit: 1,
        },
        {
          id: "key-open",
          name: "open",
          key: openKey,
          createdAt: "2026-01-01T00:00:00Z",
        },
      ],
      providers: {
        "google-custom": {
          adapter: "google",
          baseUrl: upstream.url.origin,
          authMode: "key",
          apiKey: "google-official-api-key",
          allowPrivateNetwork: true,
          models: ["gemini-2.5-flash"],
        },
      },
    };
    const restoreHome = withIsolatedHome(config);
    const proxy = startServer(0);
    try {
      // 1. Pre-dispatch hold refuses before any upstream send when TPM limit is exceeded.
      const held = await fetch(`http://127.0.0.1:${proxy.port}/v1beta/models/google-custom/gemini-2.5-flash:generateContent`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": tightKey },
        body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hello budget test" }] }] }),
      });
      expect(held.status).toBe(429);
      expect(seen).toHaveLength(0);

      // 2. Outbound secret guard blocks leaked credentials before upstream send.
      const syntheticToken = ["ghp", "1234567890abcdef1234567890abcdef1234"].join("_");
      const blocked = await fetch(`http://127.0.0.1:${proxy.port}/v1beta/models/google-custom/gemini-2.5-flash:generateContent`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": openKey },
        body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: `token ${syntheticToken}` }] }] }),
      });
      expect(blocked.status).toBe(400);
      expect(seen).toHaveLength(0);

      // 3. Direct non-streaming passthrough hits Google native endpoint directly with x-goog-api-key.
      const ok = await fetch(`http://127.0.0.1:${proxy.port}/v1beta/models/google-custom/gemini-2.5-flash:generateContent`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": openKey },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: "direct ping" }] }],
          cachedContent: "cachedContents/abc123",
        }),
      });
      expect(ok.status).toBe(200);
      expect(await ok.json()).toMatchObject({
        candidates: [{ content: { parts: [{ text: "native google reply" }] } }],
      });
      expect(seen).toHaveLength(1);
      expect(seen[0]!.path).toBe("/v1beta/models/gemini-2.5-flash:generateContent");
      expect(seen[0]!.key).toBe("google-official-api-key");
      expect(seen[0]!.body.cachedContent).toBe("cachedContents/abc123");

      // 4. Direct streaming passthrough relays SSE directly.
      const streamed = await fetch(`http://127.0.0.1:${proxy.port}/v1beta/models/google-custom/gemini-2.5-flash:streamGenerateContent?alt=sse`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": openKey },
        body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "stream ping" }] }] }),
      });
      expect(streamed.status).toBe(200);
      expect(await streamed.text()).toContain("hi direct");
      expect(seen[1]!.path).toBe("/v1beta/models/gemini-2.5-flash:streamGenerateContent");
      expect(seen[1]!.search).toBe("?alt=sse");
    } finally {
      proxy.stop(true);
      upstream.stop(true);
      restoreHome();
    }
  });

  test("Ollama -> Ollama direct passthrough relays /api/chat and /api/generate and enforces API key hold", async () => {
    const seen: Array<{ path: string; body: any }> = [];
    const upstream = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        const body = await req.json();
        seen.push({ path: url.pathname, body });
        if (body.stream === false) {
          return Response.json({
            model: body.model,
            message: { role: "assistant", content: "ollama direct ok" },
            done: true,
            prompt_eval_count: 12,
            eval_count: 6,
          });
        }
        return new Response(
          `${JSON.stringify({ model: body.model, response: "chunk1", done: false })}\n${JSON.stringify({ model: body.model, response: "", done: true, prompt_eval_count: 5, eval_count: 2 })}\n`,
          { status: 200, headers: { "content-type": "application/x-ndjson" } },
        );
      },
    });
    const tightKey = "epx_data_" + "c".repeat(40);
    const openKey = "epx_data_" + "d".repeat(40);
    const config: EpxConfig = {
      port: 0,
      hostname: "127.0.0.1",
      defaultProvider: "local-ollama",
      apiKeys: [
        { id: "ollama-tight", name: "tight", key: tightKey, createdAt: "2026-01-01T00:00:00Z", tpmLimit: 1 },
        { id: "ollama-open", name: "open", key: openKey, createdAt: "2026-01-01T00:00:00Z" },
      ],
      providers: {
        "local-ollama": {
          adapter: "ollama-native",
          baseUrl: upstream.url.origin,
          authMode: "key",
          apiKey: "ollama",
          allowPrivateNetwork: true,
          models: ["llama3.2"],
        },
      },
    };
    const restoreHome = withIsolatedHome(config);
    const proxy = startServer(0);
    try {
      const held = await fetch(`http://127.0.0.1:${proxy.port}/api/chat`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-easyproxy-api-key": tightKey },
        body: JSON.stringify({ model: "local-ollama/llama3.2", messages: [{ role: "user", content: "hi" }], stream: false }),
      });
      expect(held.status).toBe(429);
      expect(seen).toHaveLength(0);

      const chatRes = await fetch(`http://127.0.0.1:${proxy.port}/api/chat`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-easyproxy-api-key": openKey },
        body: JSON.stringify({ model: "local-ollama/llama3.2", messages: [{ role: "user", content: "hi" }], stream: false }),
      });
      expect(chatRes.status).toBe(200);
      expect(await chatRes.json()).toMatchObject({
        model: "llama3.2",
        message: { content: "ollama direct ok" },
        done: true,
      });
      expect(seen[0]!.path).toBe("/api/chat");
      expect(seen[0]!.body.model).toBe("llama3.2");

      const genRes = await fetch(`http://127.0.0.1:${proxy.port}/api/generate`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-easyproxy-api-key": openKey },
        body: JSON.stringify({ model: "local-ollama/llama3.2", prompt: "say chunk1", stream: true }),
      });
      expect(genRes.status).toBe(200);
      expect(await genRes.text()).toContain("chunk1");
      expect(seen[1]!.path).toBe("/api/generate");
    } finally {
      proxy.stop(true);
      upstream.stop(true);
      restoreHome();
    }
  });

  test("rejects antigravity cloudcode-pa direct bypass and truncated batchEmbedContents vector counts", async () => {
    const seenDirect: string[] = [];
    const upstream = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (req) => {
        const url = new URL(req.url);
        seenDirect.push(url.pathname);
        if (url.pathname.endsWith("/embeddings")) {
          // Return only 1 vector for a 2-item batchEmbedContents request (malformed truncated response).
          return Response.json({
            object: "list",
            data: [{ object: "embedding", index: 0, embedding: [0.1, 0.2] }],
          });
        }
        return Response.json({ candidates: [{ content: { parts: [{ text: "ok" }] } }] });
      },
    });
    const config: EpxConfig = {
      port: 0,
      hostname: "127.0.0.1",
      providers: {
        "custom-antigravity-alias": {
          adapter: "google",
          baseUrl: upstream.url.origin,
          authMode: "key",
          apiKey: "fake-key",
          allowPrivateNetwork: true,
          models: ["gemini-2.5-pro"],
        },
        "embed-trunc": {
          adapter: "openai-chat",
          baseUrl: `${upstream.url.origin}/v1`,
          authMode: "key",
          apiKey: "sk-embed",
          allowPrivateNetwork: true,
          models: ["text-embedding-3-small"],
        },
      },
    };
    const restoreHome = withIsolatedHome(config);
    const proxy = startServer(0);
    try {
      // Truncated batchEmbedContents returns 502 fail-closed.
      const batchRes = await fetch(`http://127.0.0.1:${proxy.port}/v1beta/models/embed-trunc/text-embedding-3-small:batchEmbedContents`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          requests: [
            { content: { parts: [{ text: "one" }] } },
            { content: { parts: [{ text: "two" }] } },
          ],
        }),
      });
      expect(batchRes.status).toBe(502);

      // Direct passthrough must NOT fire for any provider name containing "antigravity".
      const { tryGeminiDirectPassthrough } = await import("../../src/server/native-direct-passthrough");
      const directResult = await tryGeminiDirectPassthrough({
        method: "generateContent",
        sse: false,
        req: new Request("http://127.0.0.1/v1beta/models/custom-antigravity-alias/gemini-2.5-pro:generateContent", { method: "POST" }),
        originalBody: { contents: [{ parts: [{ text: "hi" }] }] },
        route: {
          providerName: "custom-antigravity-alias",
          provider: config.providers["custom-antigravity-alias"]!,
          modelId: "gemini-2.5-pro",
          staticPolicy: { effectiveAlias: undefined, fallbackTargets: [] } as any,
        } as any,
        config,
        logCtx: { model: "gemini-2.5-pro", provider: "custom-antigravity-alias" },
        ids: { requestId: "req-agy-test", start: Date.now(), admission: { kind: "loopback" } } as any,
      });
      expect(directResult).toBeNull();
    } finally {
      proxy.stop(true);
      upstream.stop(true);
      restoreHome();
    }
  });
});
