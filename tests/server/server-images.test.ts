/**
 * /v1/images/{generations,edits} relay (issue #83): codex-rs's image_gen extension POSTs these
 * paths against the injected base_url, so the proxy must relay them to an OpenAI-family upstream
 * instead of the /v1/* JSON-404 guard.
 */
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync} from "node:fs";
import { join } from "node:path";
import { saveCodexAccountCredential } from "../../src/codex/account-store";
import { clearAccountNeedsReauth, clearAccountQuota } from "../../src/codex/auth-api";
import { clearCodexUpstreamHealth, clearThreadAccountMap, getCodexUpstreamHealth } from "../../src/codex/routing";
import { loadConfig, saveConfig } from "../../src/config";
import { clearKeyCooldowns, rotateKeyOn429 } from "../../src/providers/key-failover";
import { selectImagesProvider } from "../../src/providers/openai-sidecar";
import { startServer } from "../../src/server";
import { handleImages, IMAGES_RESPONSE_MAX_BYTES, readImageResponseBytes, setXaiResultPinnedDownloadForTests } from "../../src/server/images";
import { MAX_ENCODED_BYTES_PER_IMAGE } from "../../src/images/artifacts";
import { saveCredential } from "../../src/oauth/store";
import type { EpxConfig } from "../../src/types";
import { fakeChatGptJwt } from "../helpers/codex/fake-chatgpt-jwt";
import { installIsolatedCodexHome, type IsolatedCodexHome } from "../helpers/codex/isolated-codex-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { SERVER_BUDGET_MS } from "../helpers/test-budget";

setDefaultTimeout(SERVER_BUDGET_MS);

const previousApiToken = process.env.EASYPROXY_API_AUTH_TOKEN;
const previousEasyproxyHome = process.env.EASYPROXY_HOME;
const previousImagesApiKey = process.env.EASYPROXY_TEST_IMAGES_API_KEY;
const originalFetch = globalThis.fetch;
const TEST_DIR = join(import.meta.dir, ".tmp-server-images-test");
let isolatedCodexHome: IsolatedCodexHome | null = null;
const DIRECT_CHATGPT_TOKEN = fakeChatGptJwt({ chatgpt_account_id: "acct-123" });

beforeEach(() => {
  if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
  mkdirSync(TEST_DIR, { recursive: true });
  process.env.EASYPROXY_HOME = TEST_DIR;
  delete process.env.EASYPROXY_API_AUTH_TOKEN;
  process.env.EASYPROXY_TEST_IMAGES_API_KEY = "custom-images-key";
  isolatedCodexHome = installIsolatedCodexHome("epx-server-images-codex-");
  clearCodexUpstreamHealth();
  clearThreadAccountMap();
  clearAccountNeedsReauth("pool-a");
  clearAccountQuota();
  globalThis.fetch = originalFetch;
});

afterEach(() => {
  setXaiResultPinnedDownloadForTests(undefined);
  globalThis.fetch = originalFetch;
  if (previousApiToken === undefined) delete process.env.EASYPROXY_API_AUTH_TOKEN;
  else process.env.EASYPROXY_API_AUTH_TOKEN = previousApiToken;
  if (previousEasyproxyHome === undefined) delete process.env.EASYPROXY_HOME;
  else process.env.EASYPROXY_HOME = previousEasyproxyHome;
  if (previousImagesApiKey === undefined) delete process.env.EASYPROXY_TEST_IMAGES_API_KEY;
  else process.env.EASYPROXY_TEST_IMAGES_API_KEY = previousImagesApiKey;
  isolatedCodexHome?.restore();
  isolatedCodexHome = null;
  clearCodexUpstreamHealth();
  clearThreadAccountMap();
  clearAccountNeedsReauth("pool-a");
  clearAccountQuota();
  if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
});

interface CapturedRequest {
  path: string;
  headers: Headers;
  body: unknown;
}

function fakeImagesUpstream(captured: CapturedRequest[], status = 200, payload?: unknown) {
  const upstream = Bun.serve({
    port: 0,
    async fetch(req) {
      captured.push({
        path: new URL(req.url).pathname,
        headers: req.headers,
        body: await req.json(),
      });
      return Response.json(
        payload ?? { created: 1_767_000_000, data: [{ b64_json: "aGVsbG8=" }] },
        { status },
      );
    },
  });
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const requestUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(requestUrl);
    let path: string | undefined;
    if (url.hostname === "chatgpt.com" && url.pathname.startsWith("/backend-api/codex")) {
      path = url.pathname.slice("/backend-api/codex".length);
    } else if (url.hostname === "api.openai.com" && url.pathname.startsWith("/v1")) {
      path = url.pathname;
    }
    if (path) return originalFetch(new URL(`${path}${url.search}`, upstream.url), init);
    return originalFetch(input, init);
  }) as typeof fetch;
  return upstream;
}

function forwardConfig(_baseUrl = ""): EpxConfig {
  return {
    port: 0,
    defaultProvider: "openai",
    openaiProviderTierVersion: 2,
    providers: {
      openai: {
        adapter: "openai-responses",
        baseUrl: "https://chatgpt.com/backend-api/codex",
        authMode: "forward",
        codexAccountMode: "direct",
      },
    },
  } as EpxConfig;
}

const disabledOpenAiProvider = {
  adapter: "openai-responses",
  baseUrl: "https://chatgpt.com/backend-api/codex",
  authMode: "forward",
  disabled: true,
} as const;

const canonicalOpenAiProvider = {
  adapter: "openai-responses",
  baseUrl: "https://chatgpt.com/backend-api/codex",
  authMode: "forward",
  codexAccountMode: "direct",
} as const;

function keyedProvider(_baseUrl = "") {
  return { adapter: "openai-responses", baseUrl: "https://api.openai.com/v1", apiKey: "sk-platform-key" };
}

test("image response byte reader enforces the stream cap when Content-Length is understated", async () => {
  const chunks = [
    new Uint8Array(5),
    new Uint8Array([0x01]),
    new Uint8Array([0x7f]),
    new Uint8Array([0x7e]),
  ];
  let canceled = false;
  let tailPulled = false;
  const response = new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks.shift();
      if (!chunk) return controller.close();
      if (chunk.byteLength === 1 && chunk[0] === 0x7e) tailPulled = true;
      controller.enqueue(chunk);
    },
    cancel() { canceled = true; },
  }), { headers: { "content-length": "1" } });

  const observed = await readImageResponseBytes(response, { maxBytes: 5 });
  expect(observed.oversized).toBe(true);
  expect(observed.bytes.byteLength).toBe(0);
  expect(canceled).toBe(true);
  // One queued chunk may be prefetched; cancellation must stop later draining.
  expect(tailPulled).toBe(false);
}, 5_000);

function xaiBridgeConfig(): EpxConfig {
  return {
    ...forwardConfig(),
    images: { bridgeEnabled: true },
    providers: {
      ...forwardConfig().providers,
      xai: { adapter: "openai-chat", baseUrl: "https://api.x.ai/v1", apiKey: "xai-test-token" },
    },
  } as EpxConfig;
}

function stubXaiImagine(payload: unknown): CapturedRequest[] {
  const captured: CapturedRequest[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(url);
    if (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost") {
      return originalFetch(input, init);
    }
    captured.push({
      path: parsed.pathname,
      headers: new Headers(init?.headers),
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    if (parsed.hostname === "api.x.ai") {
      return Response.json(payload);
    }
    throw new Error(`unexpected upstream ${parsed.host}`);
  }) as typeof fetch;
  return captured;
}

test("POST /v1/images/generations relays to xAI Imagine when the image bridge is enabled", async () => {
  const captured = stubXaiImagine({ data: [{ b64_json: TINY_PNG }] });
  saveConfig(xaiBridgeConfig());

  const server = startServer(0);
  try {
    const response = await fetch(new URL("/v1/images/generations", server.url), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${DIRECT_CHATGPT_TOKEN}` },
      body: JSON.stringify({ prompt: "a train", model: "gpt-image-2", size: "1024x1024" }),
    });
    expect(response.status).toBe(200);
    const json = await response.json() as { data?: Array<{ b64_json?: string }> };
    expect(json.data?.[0]?.b64_json).toBe(TINY_PNG);
    expect(captured).toHaveLength(1);
    expect(captured[0]!.path).toBe("/v1/images/generations");
    expect(JSON.stringify(captured[0]!.body)).toContain("grok-imagine-image-2.0");
    expect(captured[0]!.headers.get("authorization")).toBe("Bearer xai-test-token");
    expect(captured[0]!.headers.get("chatgpt-account-id")).toBeNull();
    expect(captured[0]!.headers.get("session_id")).toBeNull();
    expect(captured[0]!.headers.get("x-codex-turn-metadata")).toBeNull();
  } finally {
    await server.stop(true);
  }
});

test("POST /v1/images/generations with an empty prompt does not resolve xAI auth", async () => {
  const captured = stubXaiImagine({ data: [{ b64_json: TINY_PNG }] });
  saveConfig(xaiBridgeConfig());

  const server = startServer(0);
  try {
    const response = await fetch(new URL("/v1/images/generations", server.url), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${DIRECT_CHATGPT_TOKEN}` },
      body: JSON.stringify({ prompt: "   ", model: "gpt-image-2" }),
    });
    expect(response.status).toBe(400);
    const json = await response.json() as { error?: { message?: string } };
    expect(json.error?.message).toContain("image generation requires a prompt");
    expect(captured).toHaveLength(0);
  } finally {
    await server.stop(true);
  }
});

test("POST /v1/images/generations relays with Grok OAuth and no ChatGPT headers", async () => {
  const captured = stubXaiImagine({ data: [{ b64_json: TINY_PNG }] });
  saveConfig({
    ...forwardConfig(),
    images: { bridgeEnabled: true },
    providers: {
      ...forwardConfig().providers,
      xai: { adapter: "openai-chat", baseUrl: "https://api.x.ai/v1", authMode: "oauth" },
    },
  } as EpxConfig);
  await saveCredential("xai", {
    access: "xai-oauth-token",
    refresh: "xai-refresh",
    expires: Date.now() + 10 * 60_000,
    source: "oauth",
  });

  const server = startServer(0);
  try {
    const response = await fetch(new URL("/v1/images/generations", server.url), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${DIRECT_CHATGPT_TOKEN}`,
        "chatgpt-account-id": "acct-123",
        "session_id": "sess-9",
        "x-codex-turn-metadata": "meta",
      },
      body: JSON.stringify({ prompt: "a train", model: "gpt-image-2" }),
    });
    expect(response.status).toBe(200);
    expect(captured).toHaveLength(1);
    expect(captured[0]!.path).toBe("/v1/images/generations");
    expect(captured[0]!.headers.get("authorization")).toBe("Bearer xai-oauth-token");
    expect(captured[0]!.headers.get("chatgpt-account-id")).toBeNull();
    expect(captured[0]!.headers.get("session_id")).toBeNull();
    expect(captured[0]!.headers.get("x-codex-turn-metadata")).toBeNull();
  } finally {
    await server.stop(true);
  }
});

test("POST /v1/images/generations does not reach api.x.ai when OAuth token resolution fails", async () => {
  const captured = stubXaiImagine({ data: [{ b64_json: TINY_PNG }] });
  saveConfig({
    ...forwardConfig(),
    images: { bridgeEnabled: true },
    providers: {
      openai: { ...disabledOpenAiProvider },
      xai: { adapter: "openai-chat", baseUrl: "https://api.x.ai/v1", authMode: "oauth" },
    },
  } as EpxConfig);

  const server = startServer(0);
  try {
    const response = await fetch(new URL("/v1/images/generations", server.url), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${DIRECT_CHATGPT_TOKEN}` },
      body: JSON.stringify({ prompt: "a train", model: "gpt-image-2" }),
    });
    expect(response.status).toBe(400);
    const json = await response.json() as { error?: { message?: string } };
    expect(json.error?.message).toContain("epx login xai");
    expect(captured.filter(call => call.path.includes("/images/"))).toHaveLength(0);
  } finally {
    await server.stop(true);
  }
});

test("POST /v1/images/generations does not bill ChatGPT when Imagine is opted in without a Grok token", async () => {
  const chatgptCaptured: CapturedRequest[] = [];
  const upstream = fakeImagesUpstream(chatgptCaptured);
  const innerFetch = globalThis.fetch;
  const xaiCaptured: CapturedRequest[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(url);
    if (parsed.hostname === "api.x.ai") {
      xaiCaptured.push({
        path: parsed.pathname,
        headers: new Headers(init?.headers),
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      return Response.json({ data: [{ b64_json: TINY_PNG }] });
    }
    return innerFetch(input, init);
  }) as typeof fetch;

  saveConfig({
    ...forwardConfig(),
    images: { bridgeEnabled: true },
    providers: {
      ...forwardConfig().providers,
      xai: { adapter: "openai-chat", baseUrl: "https://api.x.ai/v1", authMode: "oauth" },
    },
  } as EpxConfig);

  const server = startServer(0);
  try {
    const response = await fetch(new URL("/v1/images/generations", server.url), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${DIRECT_CHATGPT_TOKEN}` },
      body: JSON.stringify({ prompt: "a train", model: "gpt-image-2" }),
    });
    expect(response.status).toBe(400);
    const json = await response.json() as { error?: { message?: string } };
    expect(json.error?.message).toContain("epx login xai");
    expect(json.error?.message).toContain("not forwarded to ChatGPT");
    expect(xaiCaptured).toHaveLength(0);
    expect(chatgptCaptured).toHaveLength(0);
  } finally {
    await server.stop(true);
    await upstream.stop(true);
  }
});

test("POST /v1/images/generations rejects oversized xAI inline payloads", async () => {
  const oversized = "A".repeat(MAX_ENCODED_BYTES_PER_IMAGE + 4);
  stubXaiImagine({ data: [{ b64_json: oversized }] });
  saveConfig(xaiBridgeConfig());

  const server = startServer(0);
  try {
    const response = await fetch(new URL("/v1/images/generations", server.url), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${DIRECT_CHATGPT_TOKEN}` },
      body: JSON.stringify({ prompt: "a train", model: "gpt-image-2" }),
    });
    expect(response.status).toBe(502);
    const json = await response.json() as { error?: { message?: string } };
    expect(json.error?.message).toContain("per-image size cap");
  } finally {
    await server.stop(true);
  }
});

test("POST /v1/images/generations rejects invalid xAI inline image bytes", async () => {
  stubXaiImagine({ data: [{ b64_json: "dHJhaW4=" }] });
  saveConfig(xaiBridgeConfig());

  const server = startServer(0);
  try {
    const response = await fetch(new URL("/v1/images/generations", server.url), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${DIRECT_CHATGPT_TOKEN}` },
      body: JSON.stringify({ prompt: "a train", model: "gpt-image-2" }),
    });
    expect(response.status).toBe(502);
    const json = await response.json() as { error?: { message?: string } };
    expect(json.error?.message).toMatch(/base64|magic|validation/i);
  } finally {
    await server.stop(true);
  }
});

test("POST /v1/images/edits with no image URL does not call xAI generation", async () => {
  const captured = stubXaiImagine({ data: [{ b64_json: "dHJhaW4=" }] });
  saveConfig(xaiBridgeConfig());

  const server = startServer(0);
  try {
    const response = await fetch(new URL("/v1/images/edits", server.url), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${DIRECT_CHATGPT_TOKEN}` },
      body: JSON.stringify({ prompt: "make it blue", model: "gpt-image-2" }),
    });
    expect(response.status).toBe(400);
    const json = await response.json() as { error?: { message?: string } };
    expect(json.error?.message).toContain("image edits require an image URL");
    expect(captured).toHaveLength(0);
  } finally {
    await server.stop(true);
  }
});

test("POST /v1/images/generations rejects xAI batches that exceed the aggregate output budget", async () => {
  stubXaiImagine({
    data: [
      { b64_json: TINY_PNG },
      { url: "https://8.8.8.8/huge.png" },
    ],
  });
  setXaiResultPinnedDownloadForTests(async () => new Response(new ReadableStream<Uint8Array>({
    start(controller) { controller.close(); },
  }), {
    status: 200,
    headers: { "content-length": String(IMAGES_RESPONSE_MAX_BYTES) },
  }));
  saveConfig(xaiBridgeConfig());

  const server = startServer(0);
  try {
    const response = await fetch(new URL("/v1/images/generations", server.url), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${DIRECT_CHATGPT_TOKEN}` },
      body: JSON.stringify({ prompt: "a train", model: "gpt-image-2", n: 2 }),
    });
    expect(response.status).toBe(502);
    const json = await response.json() as { error?: { message?: string } };
    expect(json.error?.message).toContain("xAI image generation output too large");
  } finally {
    await server.stop(true);
  }
});

test("POST /v1/images/generations returns multiple xAI URL images under the aggregate budget", async () => {
  const png = new Uint8Array(Buffer.from(TINY_PNG, "base64"));
  const pinned: Array<{ address: string; family: number }> = [];
  stubXaiImagine({
    data: [
      { url: "https://8.8.8.8/one.png" },
      { url: "https://8.8.8.8/two.png" },
    ],
  });
  setXaiResultPinnedDownloadForTests(async (_url, peer) => {
    pinned.push(peer);
    return new Response(png, { status: 200, headers: { "content-length": String(png.byteLength) } });
  });
  saveConfig(xaiBridgeConfig());

  const server = startServer(0);
  try {
    const response = await fetch(new URL("/v1/images/generations", server.url), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${DIRECT_CHATGPT_TOKEN}` },
      body: JSON.stringify({ prompt: "two trains", model: "gpt-image-2", n: 2 }),
    });
    expect(response.status).toBe(200);
    const json = await response.json() as { data?: Array<{ b64_json?: string }> };
    expect(json.data).toHaveLength(2);
    expect(json.data?.[0]?.b64_json).toBe(Buffer.from(png).toString("base64"));
    expect(json.data?.[1]?.b64_json).toBe(Buffer.from(png).toString("base64"));
    expect(pinned).toEqual([
      { address: "8.8.8.8", family: 4 },
      { address: "8.8.8.8", family: 4 },
    ]);
  } finally {
    await server.stop(true);
  }
});

test("POST /v1/images/generations rejects a non-image xAI result URL", async () => {
  stubXaiImagine({ data: [{ url: "https://8.8.8.8/page.html" }] });
  setXaiResultPinnedDownloadForTests(async () => new Response("<html>not an image</html>", {
    status: 200,
    headers: { "content-type": "text/html" },
  }));
  saveConfig(xaiBridgeConfig());

  const server = startServer(0);
  try {
    const response = await fetch(new URL("/v1/images/generations", server.url), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${DIRECT_CHATGPT_TOKEN}` },
      body: JSON.stringify({ prompt: "a train", model: "gpt-image-2" }),
    });
    expect(response.status).toBe(502);
    const json = await response.json() as { error?: { message?: string } };
    expect(json.error?.message).toBe("xAI image download failed");
  } finally {
    await server.stop(true);
  }
});

test("POST /v1/images/generations rejects a private xAI result URL without fetching it", async () => {
  let pinnedCalls = 0;
  stubXaiImagine({ data: [{ url: "https://127.0.0.1/secret.png" }] });
  setXaiResultPinnedDownloadForTests(async () => {
    pinnedCalls += 1;
    return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
  });
  saveConfig(xaiBridgeConfig());

  const server = startServer(0);
  try {
    const response = await fetch(new URL("/v1/images/generations", server.url), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${DIRECT_CHATGPT_TOKEN}` },
      body: JSON.stringify({ prompt: "a train", model: "gpt-image-2" }),
    });
    expect(response.status).toBe(502);
    const json = await response.json() as { error?: { message?: string } };
    expect(json.error?.message).toBe("xAI image download failed");
    expect(json.error?.message).not.toContain("127.0.0.1");
    expect(pinnedCalls).toBe(0);
  } finally {
    await server.stop(true);
  }
});

test("POST /v1/images/generations does not follow a 3xx on an xAI result URL", async () => {
  const seen: string[] = [];
  stubXaiImagine({ data: [{ url: "https://8.8.8.8/img.png" }] });
  setXaiResultPinnedDownloadForTests(async (url, pinned) => {
    seen.push(`${pinned.address}:${url}`);
    return new Response(null, {
      status: 302,
      headers: { location: "https://127.0.0.1/secret.png" },
    });
  });
  saveConfig(xaiBridgeConfig());

  const server = startServer(0);
  try {
    const response = await fetch(new URL("/v1/images/generations", server.url), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${DIRECT_CHATGPT_TOKEN}` },
      body: JSON.stringify({ prompt: "a train", model: "gpt-image-2" }),
    });
    expect(response.status).toBe(502);
    const json = await response.json() as { error?: { message?: string } };
    expect(json.error?.message).toBe("xAI image download failed");
    expect(json.error?.message).not.toContain("127.0.0.1");
    expect(seen).toEqual(["8.8.8.8:https://8.8.8.8/img.png"]);
  } finally {
    await server.stop(true);
  }
});

test("POST /v1/images/generations relays to the ChatGPT forward provider with forwarded auth", async () => {
  const captured: CapturedRequest[] = [];
  const upstream = fakeImagesUpstream(captured);
  const config = forwardConfig();
  config.providers.openai!.baseUrl = "https://chatgpt.com/backend-api/codex///";
  saveConfig(config);

  const server = startServer(0);
  try {
    const response = await fetch(new URL("/v1/images/generations", server.url), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${DIRECT_CHATGPT_TOKEN}`,
        "chatgpt-account-id": "acct-123",
      },
      body: JSON.stringify({ prompt: "a halftone gothic hero", model: "gpt-image-2", size: "auto" }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ created: 1_767_000_000, data: [{ b64_json: "aGVsbG8=" }] });

    expect(captured).toHaveLength(1);
    expect(captured[0].path).toBe("/images/generations");
    expect(captured[0].headers.get("authorization")).toBe(`Bearer ${DIRECT_CHATGPT_TOKEN}`);
    expect(captured[0].headers.get("chatgpt-account-id")).toBe("acct-123");
    expect(captured[0].body).toMatchObject({ prompt: "a halftone gothic hero", model: "gpt-image-2" });
  } finally {
    await server.stop(true);
    await upstream.stop(true);
  }
});

test("POST /v1/images/edits relays to the /images/edits upstream path", async () => {
  const captured: CapturedRequest[] = [];
  const upstream = fakeImagesUpstream(captured);
  saveConfig(forwardConfig(upstream.url.toString().replace(/\/$/, "")));

  const server = startServer(0);
  try {
    const response = await fetch(new URL("/v1/images/edits", server.url), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${DIRECT_CHATGPT_TOKEN}`,
        "chatgpt-account-id": "acct-123",
      },
      body: JSON.stringify({
        prompt: "add gold ink",
        model: "gpt-image-2",
        images: [{ image_url: "data:image/png;base64,aGk=" }],
      }),
    });
    expect(response.status).toBe(200);
    expect(captured).toHaveLength(1);
    expect(captured[0].path).toBe("/images/edits");
    expect(captured[0].body).toMatchObject({ prompt: "add gold ink" });
  } finally {
    await server.stop(true);
    await upstream.stop(true);
  }
});

test("a routed pool account's token overrides the caller bearer on the forward relay", async () => {
  const captured: CapturedRequest[] = [];
  const upstream = fakeImagesUpstream(captured);
  saveConfig({
    ...forwardConfig(upstream.url.toString().replace(/\/$/, "")),
    defaultProvider: "openai",
    providers: {
      openai: { ...canonicalOpenAiProvider, codexAccountMode: "pool" },
    },
    codexAccounts: [
      { id: "main", email: "main@example.test", isMain: true },
      { id: "pool-a", email: "pool@example.test", isMain: false, chatgptAccountId: "acct-pool-a" },
    ],
    activeCodexAccountId: "pool-a",
  } as EpxConfig);
  saveCodexAccountCredential("pool-a", {
    accessToken: "pool-access-token",
    refreshToken: "pool-refresh-token",
    expiresAt: Date.now() + 3_600_000,
    chatgptAccountId: "acct-pool-a",
  });

  const server = startServer(0);
  try {
    const response = await fetch(new URL("/v1/images/generations", server.url), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer caller-token" },
      body: JSON.stringify({ prompt: "a cat", model: "gpt-image-2" }),
    });
    expect(response.status).toBe(200);
    expect(captured).toHaveLength(1);
    // Pool routing selected pool-a; the caller token must NOT reach upstream.
    expect(captured[0].headers.get("authorization")).toBe("Bearer pool-access-token");
    expect(captured[0].headers.get("chatgpt-account-id")).toBe("acct-pool-a");
  } finally {
    await server.stop(true);
    await upstream.stop(true);
  }
});

test("zstd-compressed request bodies are decoded before the relay", async () => {
  const captured: CapturedRequest[] = [];
  const upstream = fakeImagesUpstream(captured);
  saveConfig(forwardConfig(upstream.url.toString().replace(/\/$/, "")));

  const server = startServer(0);
  try {
    const raw = JSON.stringify({ prompt: "compressed prompt", model: "gpt-image-2" });
    const response = await fetch(new URL("/v1/images/generations", server.url), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-encoding": "zstd",
        authorization: `Bearer ${DIRECT_CHATGPT_TOKEN}`,
        "chatgpt-account-id": "acct-123",
      },
      body: Bun.zstdCompressSync(Buffer.from(raw)),
    });
    expect(response.status).toBe(200);
    expect(captured).toHaveLength(1);
    expect(captured[0].headers.get("content-encoding")).toBeNull();
    expect(captured[0].body).toMatchObject({ prompt: "compressed prompt" });
  } finally {
    await server.stop(true);
    await upstream.stop(true);
  }
});


test("a cooled committed key is replaced before the first keyed image send", async () => {
  const captured: CapturedRequest[] = [];
  const upstream = fakeImagesUpstream(captured);
  clearKeyCooldowns();
  const pooled = {
    ...keyedProvider(upstream.url.toString().replace(/\/$/, "")),
    apiKeyPoolStrategy: "round-robin",
    apiKeyPool: [
      { id: "first", key: "sk-platform-key" },
      { id: "second", key: "sk-warm-key" },
    ],
  };
  saveConfig({
    port: 0,
    defaultProvider: "openai-apikey",
    openaiProviderTierVersion: 2,
    providers: { openai: disabledOpenAiProvider, "openai-apikey": pooled },
  } as unknown as EpxConfig);

  // Cool the committed key the way a real 429 does, then point the stored selection back at it.
  // This is the state an operator lands in after a rotation plus a restart or a config reload.
  const live = loadConfig();
  rotateKeyOn429(live, "openai-apikey", null, Date.now(), "sk-platform-key");
  const restored = loadConfig();
  restored.providers["openai-apikey"]!.apiKey = "sk-platform-key";
  saveConfig(restored);

  const server = startServer(0);
  try {
    const response = await fetch(new URL("/v1/images/generations", server.url), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${DIRECT_CHATGPT_TOKEN}` },
      body: JSON.stringify({ prompt: "a cat", model: "gpt-image-2" }),
    });
    expect(response.status).toBe(200);
    expect(captured).toHaveLength(1);
    // The warm key, on the FIRST send. This path builds its own Authorization header from a
    // snapshot resolved before the pick, so a naive wiring would have sent sk-platform-key here
    // while the picker had already committed sk-warm-key to config.
    expect(captured[0].headers.get("authorization")).toBe("Bearer sk-warm-key");
  } finally {
    await server.stop(true);
    await upstream.stop(true);
    clearKeyCooldowns();
  }
});

/**
 * The pick COMMITS its choice before returning, so an unresolvable selection is not a reason to
 * quietly reuse the previous key: that would authenticate a non-idempotent image POST with a
 * credential the config no longer treats as active, and the previous key is the one that was
 * cooling. Raised by audit on #4292.
 */
test("an unresolvable selected key fails the keyed image send instead of reusing the old one", async () => {
  const captured: CapturedRequest[] = [];
  const upstream = fakeImagesUpstream(captured);
  clearKeyCooldowns();
  delete process.env.EPX_IMAGES_MISSING_KEY;
  const pooled = {
    ...keyedProvider(upstream.url.toString().replace(/\/$/, "")),
    apiKeyPoolStrategy: "round-robin",
    apiKeyPool: [
      { id: "first", key: "sk-platform-key" },
      // An env reference that is deliberately not set: a revoked keychain entry looks the same.
      { id: "second", key: "\${EPX_IMAGES_MISSING_KEY}" },
    ],
  };
  saveConfig({
    port: 0,
    defaultProvider: "openai-apikey",
    openaiProviderTierVersion: 2,
    providers: { openai: disabledOpenAiProvider, "openai-apikey": pooled },
  } as unknown as EpxConfig);
  const live = loadConfig();
  rotateKeyOn429(live, "openai-apikey", null, Date.now(), "sk-platform-key");
  const restored = loadConfig();
  restored.providers["openai-apikey"]!.apiKey = "sk-platform-key";
  saveConfig(restored);

  const server = startServer(0);
  try {
    const response = await fetch(new URL("/v1/images/generations", server.url), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${DIRECT_CHATGPT_TOKEN}` },
      body: JSON.stringify({ prompt: "a cat", model: "gpt-image-2" }),
    });
    expect(response.status).toBe(500);
    // Nothing was sent. Red control: restore the `?? candidates.keyed.apiKey` fallback and this
    // becomes a 200 carrying Bearer sk-platform-key -- the cooled key the pool had left.
    expect(captured).toHaveLength(0);
  } finally {
    await server.stop(true);
    await upstream.stop(true);
    clearKeyCooldowns();
  }
});

test("without a configured strategy the keyed image send keeps the cooled key", async () => {
  const captured: CapturedRequest[] = [];
  const upstream = fakeImagesUpstream(captured);
  clearKeyCooldowns();
  const pooled = {
    ...keyedProvider(upstream.url.toString().replace(/\/$/, "")),
    apiKeyPool: [
      { id: "first", key: "sk-platform-key" },
      { id: "second", key: "sk-warm-key" },
    ],
  };
  saveConfig({
    port: 0,
    defaultProvider: "openai-apikey",
    openaiProviderTierVersion: 2,
    providers: { openai: disabledOpenAiProvider, "openai-apikey": pooled },
  } as unknown as EpxConfig);
  const live = loadConfig();
  rotateKeyOn429(live, "openai-apikey", null, Date.now(), "sk-platform-key");
  const restored = loadConfig();
  restored.providers["openai-apikey"]!.apiKey = "sk-platform-key";
  saveConfig(restored);

  const server = startServer(0);
  try {
    const response = await fetch(new URL("/v1/images/generations", server.url), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${DIRECT_CHATGPT_TOKEN}` },
      body: JSON.stringify({ prompt: "a cat", model: "gpt-image-2" }),
    });
    expect(response.status).toBe(200);
    // Rotation stays reactive-only for an install that never asked for a strategy.
    expect(captured[0].headers.get("authorization")).toBe("Bearer sk-platform-key");
  } finally {
    await server.stop(true);
    await upstream.stop(true);
    clearKeyCooldowns();
  }
});

test("falls back to a keyed openai-responses provider when no forward provider exists", async () => {
  const captured: CapturedRequest[] = [];
  const upstream = fakeImagesUpstream(captured);
  saveConfig({
    port: 0,
    defaultProvider: "openai-apikey",
    openaiProviderTierVersion: 2,
    providers: {
      openai: disabledOpenAiProvider,
      "openai-apikey": keyedProvider(upstream.url.toString().replace(/\/$/, "")),
    },
  } as EpxConfig);

  const server = startServer(0);
  try {
    const response = await fetch(new URL("/v1/images/generations", server.url), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        // The caller's ChatGPT OAuth token must NOT reach a platform API-key upstream.
        authorization: `Bearer ${DIRECT_CHATGPT_TOKEN}`,
      },
      body: JSON.stringify({ prompt: "a cat", model: "gpt-image-2" }),
    });
    expect(response.status).toBe(200);
    expect(captured).toHaveLength(1);
    expect(captured[0].headers.get("authorization")).toBe("Bearer sk-platform-key");
    // Keyed baseUrl had no /v1 suffix — the relay normalizes to the platform path.
    expect(captured[0].path).toBe("/v1/images/generations");
  } finally {
    await server.stop(true);
    await upstream.stop(true);
  }
});

test("an explicit custom Images provider uses its configured endpoint, key, and headers", async () => {
  const captured: CapturedRequest[] = [];
  const upstream = Bun.serve({
    port: 0,
    async fetch(req) {
      captured.push({
        path: new URL(req.url).pathname,
        headers: req.headers,
        body: await req.json(),
      });
      return Response.json({ created: 1_767_000_000, data: [{ b64_json: "aGVsbG8=" }] });
    },
  });
  saveConfig({
    port: 0,
    defaultProvider: "custom-images",
    openaiProviderTierVersion: 2,
    providers: {
      "custom-images": {
        adapter: "openai-responses",
        baseUrl: `${upstream.url.toString().replace(/\/$/, "")}/v1`,
        allowPrivateNetwork: true,
        authMode: "key",
        apiKey: "${EASYPROXY_TEST_IMAGES_API_KEY}",
        headers: { "x-provider-route": "images" },
      },
    },
    images: { provider: "custom-images" },
  } as EpxConfig);

  const server = startServer(0);
  try {
    const response = await fetch(new URL("/v1/images/generations", server.url), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${DIRECT_CHATGPT_TOKEN}`,
      },
      body: JSON.stringify({ prompt: "a cat", model: "gpt-image-2" }),
    });
    expect(response.status).toBe(200);
    expect(captured).toHaveLength(1);
    expect(captured[0].path).toBe("/v1/images/generations");
    expect(captured[0].headers.get("authorization")).toBe("Bearer custom-images-key");
    expect(captured[0].headers.get("x-provider-route")).toBe("images");
    expect(captured[0].body).toMatchObject({ prompt: "a cat", model: "gpt-image-2" });
  } finally {
    await server.stop(true);
    await upstream.stop(true);
  }
});

test("an explicit Images provider wins over the xAI Imagine relay", async () => {
  const xaiCaptured = stubXaiImagine({ data: [{ b64_json: TINY_PNG }] });
  const captured: CapturedRequest[] = [];
  const upstream = Bun.serve({
    port: 0,
    async fetch(req) {
      captured.push({
        path: new URL(req.url).pathname,
        headers: req.headers,
        body: await req.json(),
      });
      return Response.json({ created: 1_767_000_000, data: [{ b64_json: "aGVsbG8=" }] });
    },
  });
  saveConfig({
    port: 0,
    defaultProvider: "custom-images",
    openaiProviderTierVersion: 2,
    providers: {
      "custom-images": {
        adapter: "openai-responses",
        baseUrl: `${upstream.url.toString().replace(/\/$/, "")}/v1`,
        allowPrivateNetwork: true,
        authMode: "key",
        apiKey: "${EASYPROXY_TEST_IMAGES_API_KEY}",
      },
      xai: { adapter: "openai-chat", baseUrl: "https://api.x.ai/v1", apiKey: "xai-test-token" },
    },
    images: { bridgeEnabled: true, provider: "custom-images" },
  } as EpxConfig);

  const server = startServer(0);
  try {
    const response = await fetch(new URL("/v1/images/generations", server.url), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${DIRECT_CHATGPT_TOKEN}`,
      },
      body: JSON.stringify({ prompt: "a cat", model: "gpt-image-2" }),
    });
    expect(response.status).toBe(200);
    expect(captured).toHaveLength(1);
    expect(captured[0].headers.get("authorization")).toBe("Bearer custom-images-key");
    expect(xaiCaptured).toHaveLength(0);
  } finally {
    await server.stop(true);
    await upstream.stop(true);
  }
});

test("an explicit Images provider accepts bearer admission without leaking the proxy secret", async () => {
  process.env.EASYPROXY_API_AUTH_TOKEN = "proxy-admission-secret";
  const captured: CapturedRequest[] = [];
  const upstream = Bun.serve({
    port: 0,
    async fetch(req) {
      captured.push({
        path: new URL(req.url).pathname,
        headers: req.headers,
        body: await req.json(),
      });
      return Response.json({ created: 1_767_000_000, data: [{ b64_json: "aGVsbG8=" }] });
    },
  });
  saveConfig({
    port: 0,
    hostname: "0.0.0.0",
    defaultProvider: "custom-images",
    openaiProviderTierVersion: 2,
    providers: {
      "custom-images": {
        adapter: "openai-responses",
        baseUrl: `${upstream.url.toString().replace(/\/$/, "")}/v1`,
        allowPrivateNetwork: true,
        authMode: "key",
        apiKey: "${EASYPROXY_TEST_IMAGES_API_KEY}",
      },
    },
    images: { provider: "custom-images" },
  } as EpxConfig);

  const server = startServer(0);
  try {
    const response = await fetch(`http://127.0.0.1:${server.port}/v1/images/generations`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer proxy-admission-secret",
      },
      body: JSON.stringify({ prompt: "a cat", model: "gpt-image-2" }),
    });
    expect(response.status).toBe(200);
    expect(captured).toHaveLength(1);
    expect(captured[0].headers.get("authorization")).toBe("Bearer custom-images-key");
    expect([...captured[0].headers.values()].some(value => value.includes("proxy-admission-secret"))).toBe(false);
  } finally {
    await server.stop(true);
    await upstream.stop(true);
  }
});

test("an invalid explicit Images provider returns 400 after bearer admission", async () => {
  process.env.EASYPROXY_API_AUTH_TOKEN = "proxy-admission-secret";
  saveConfig({
    port: 0,
    hostname: "0.0.0.0",
    defaultProvider: "custom-images",
    openaiProviderTierVersion: 2,
    providers: {
      "custom-images": {
        adapter: "openai-chat",
        baseUrl: "https://images.example.test/v1",
        apiKey: "custom-images-key",
      },
    },
    images: { provider: "custom-images" },
  } as EpxConfig);

  const server = startServer(0);
  try {
    const response = await fetch(`http://127.0.0.1:${server.port}/v1/images/generations`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer proxy-admission-secret",
      },
      body: JSON.stringify({ prompt: "a cat", model: "gpt-image-2" }),
    });
    expect(response.status).toBe(400);
    const json = await response.json() as { error: { type: string; message: string } };
    expect(json.error.type).toBe("invalid_request_error");
    expect(json.error.message).toContain("must be an API-key openai-responses provider");
  } finally {
    await server.stop(true);
  }
});

test("an invalid explicit Images provider fails closed instead of using another upstream", async () => {
  const captured: CapturedRequest[] = [];
  const upstream = fakeImagesUpstream(captured);
  saveConfig({
    port: 0,
    defaultProvider: "openai-apikey",
    openaiProviderTierVersion: 2,
    providers: {
      openai: disabledOpenAiProvider,
      "openai-apikey": keyedProvider(upstream.url.toString().replace(/\/$/, "")),
      "custom-images": {
        adapter: "openai-chat",
        baseUrl: "https://images.example.test/v1",
        apiKey: "custom-images-key",
      },
    },
    images: { provider: "custom-images" },
  } as EpxConfig);

  const server = startServer(0);
  try {
    const response = await fetch(new URL("/v1/images/generations", server.url), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "a cat", model: "gpt-image-2" }),
    });
    expect(response.status).toBe(400);
    expect(captured).toHaveLength(0);
    const json = await response.json() as { error: { message: string } };
    expect(json.error.message).toContain("must be an API-key openai-responses provider");
  } finally {
    await server.stop(true);
    await upstream.stop(true);
  }
});

test("an explicit Images provider cannot reuse a registry-managed provider id", async () => {
  saveConfig({
    port: 0,
    defaultProvider: "openai-apikey",
    openaiProviderTierVersion: 2,
    providers: {
      openai: disabledOpenAiProvider,
      "openai-apikey": keyedProvider(),
    },
    images: { provider: "openai-apikey" },
  } as EpxConfig);

  const server = startServer(0);
  try {
    const response = await fetch(new URL("/v1/images/generations", server.url), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "a cat", model: "gpt-image-2" }),
    });
    expect(response.status).toBe(400);
    const json = await response.json() as { error: { message: string } };
    expect(json.error.message).toContain("must name a custom provider");
  } finally {
    await server.stop(true);
  }
});

test.each([
  ["missing", undefined, "is not configured"],
  ["disabled", { adapter: "openai-responses", baseUrl: "https://images.example.test/v1", apiKey: "key", disabled: true }, "is disabled"],
  ["wrong adapter", { adapter: "openai-chat", baseUrl: "https://images.example.test/v1", apiKey: "key" }, "must be an API-key openai-responses provider"],
  ["forward auth", { adapter: "openai-responses", baseUrl: "https://images.example.test/v1", apiKey: "key", authMode: "forward" }, "must be an API-key openai-responses provider"],
  ["oauth auth", { adapter: "openai-responses", baseUrl: "https://images.example.test/v1", apiKey: "key", authMode: "oauth" }, "must be an API-key openai-responses provider"],
  ["local auth", { adapter: "openai-responses", baseUrl: "https://images.example.test/v1", apiKey: "key", authMode: "local" }, "must be an API-key openai-responses provider"],
  ["missing key", { adapter: "openai-responses", baseUrl: "https://images.example.test/v1", authMode: "key" }, "has no usable API key"],
] as const)("explicit Images provider rejects %s configuration", (_case, provider, expectedError) => {
  const selection = selectImagesProvider({
    port: 0,
    defaultProvider: "custom-images",
    providers: provider ? { "custom-images": provider } : {},
    images: { provider: "custom-images" },
  } as EpxConfig);

  expect(selection.keyed).toBeUndefined();
  expect(selection.forwardCandidates).toHaveLength(0);
  expect(selection.error).toContain(expectedError);
}, 5_000);

test("keyed baseUrl with a /v1 suffix is normalized (no double /v1)", async () => {
  const captured: CapturedRequest[] = [];
  const upstream = fakeImagesUpstream(captured);
  saveConfig({
    port: 0,
    defaultProvider: "openai-apikey",
    openaiProviderTierVersion: 2,
    providers: {
      openai: disabledOpenAiProvider,
      "openai-apikey": keyedProvider(`${upstream.url.toString().replace(/\/$/, "")}/v1`),
    },
  } as EpxConfig);

  const server = startServer(0);
  try {
    const response = await fetch(new URL("/v1/images/generations", server.url), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "a cat", model: "gpt-image-2" }),
    });
    expect(response.status).toBe(200);
    expect(captured).toHaveLength(1);
    expect(captured[0].path).toBe("/v1/images/generations");
  } finally {
    await server.stop(true);
    await upstream.stop(true);
  }
});

test("an unauthenticated request skips the forward provider when a keyed provider exists", async () => {
  const captured: CapturedRequest[] = [];
  const upstream = fakeImagesUpstream(captured);
  saveConfig({
    port: 0,
    defaultProvider: "openai",
    openaiProviderTierVersion: 2,
    providers: {
      // ENABLED forward provider: an accidental forward relay would fail loudly (port 1).
      openai: canonicalOpenAiProvider,
      "openai-apikey": keyedProvider(upstream.url.toString().replace(/\/$/, "")),
    },
  } as EpxConfig);

  const server = startServer(0);
  try {
    const response = await fetch(new URL("/v1/images/generations", server.url), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "a cat", model: "gpt-image-2" }),
    });
    expect(response.status).toBe(200);
    expect(captured).toHaveLength(1);
    expect(captured[0].headers.get("authorization")).toBe("Bearer sk-platform-key");
  } finally {
    await server.stop(true);
    await upstream.stop(true);
  }
});

test("an unauthenticated request gets 401 when only the forward provider exists", async () => {
  saveConfig({
    port: 0,
    defaultProvider: "openai",
    openaiProviderTierVersion: 2,
    providers: { openai: canonicalOpenAiProvider },
  } as EpxConfig);

  const server = startServer(0);
  try {
    const response = await fetch(new URL("/v1/images/generations", server.url), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "a cat", model: "gpt-image-2" }),
    });
    expect(response.status).toBe(401);
    const json = await response.json() as { error: { message: string } };
    expect(json.error.message).toContain("ChatGPT auth");
  } finally {
    await server.stop(true);
  }
});

test("pool auth failure is not hidden by the keyed API provider", async () => {
  const captured: CapturedRequest[] = [];
  const upstream = fakeImagesUpstream(captured);
  saveConfig({
    port: 0,
    defaultProvider: "openai",
    openaiProviderTierVersion: 2,
    providers: {
      openai: { ...canonicalOpenAiProvider, codexAccountMode: "pool" },
      "openai-apikey": keyedProvider(upstream.url.toString().replace(/\/$/, "")),
    },
    codexAccounts: [
      { id: "main", email: "main@example.test", isMain: true },
      { id: "pool-a", email: "pool@example.test", isMain: false, chatgptAccountId: "acct-pool-a" },
    ],
    // pool-a has NO stored credential, so forward-auth resolution throws CodexAuthContextError.
    activeCodexAccountId: "pool-a",
  } as EpxConfig);

  const server = startServer(0);
  try {
    const response = await fetch(new URL("/v1/images/generations", server.url), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer caller-token" },
      body: JSON.stringify({ prompt: "a cat", model: "gpt-image-2" }),
    });
    expect(response.status).toBe(401);
    expect(captured).toHaveLength(0);
    const json = await response.json() as { error: { message: string } };
    expect(json.error.message).toContain("reauthentication");
  } finally {
    await server.stop(true);
    await upstream.stop(true);
  }
});

test("forward-auth failure surfaces its own error when no keyed provider exists", async () => {
  saveConfig({
    port: 0,
    defaultProvider: "openai",
    openaiProviderTierVersion: 2,
    providers: {
      openai: { ...canonicalOpenAiProvider, codexAccountMode: "pool" },
    },
    codexAccounts: [
      { id: "main", email: "main@example.test", isMain: true },
      { id: "pool-a", email: "pool@example.test", isMain: false, chatgptAccountId: "acct-pool-a" },
    ],
    activeCodexAccountId: "pool-a",
  } as EpxConfig);

  const server = startServer(0);
  try {
    const response = await fetch(new URL("/v1/images/generations", server.url), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer caller-token" },
      body: JSON.stringify({ prompt: "a cat", model: "gpt-image-2" }),
    });
    expect(response.status).toBe(401);
    const json = await response.json() as { error: { message: string } };
    expect(json.error.message).toContain("reauthentication");
  } finally {
    await server.stop(true);
  }
});

test("returns an honest 400 when no OpenAI-family upstream is configured", async () => {
  saveConfig({
    port: 0,
    defaultProvider: "groq",
    openaiProviderTierVersion: 2,
    providers: {
      openai: disabledOpenAiProvider,
      groq: { adapter: "openai-chat", baseUrl: "https://api.groq.example/v1", apiKey: "gsk-x" },
    },
  } as EpxConfig);

  const server = startServer(0);
  try {
    const response = await fetch(new URL("/v1/images/generations", server.url), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "a cat", model: "gpt-image-2" }),
    });
    // 4xx (not 5xx): codex retries every 5xx up to 5 total attempts, and this is a permanent
    // configuration state. The actionable part is the message, which codex Debug-prints into
    // the model-visible tool failure.
    expect(response.status).toBe(400);
    const json = await response.json() as { error: { type: string; message: string } };
    expect(json.error.message).toContain("image generation");
    expect(json.error.message).toContain("disable image_generation");
  } finally {
    await server.stop(true);
  }
});

test("relays upstream error status and body verbatim", async () => {
  const captured: CapturedRequest[] = [];
  const upstream = fakeImagesUpstream(captured, 403, {
    error: { message: "Your plan does not allow image generation.", type: "forbidden" },
  });
  saveConfig(forwardConfig(upstream.url.toString().replace(/\/$/, "")));

  const server = startServer(0);
  try {
    const response = await fetch(new URL("/v1/images/generations", server.url), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${DIRECT_CHATGPT_TOKEN}`,
        "chatgpt-account-id": "acct-123",
      },
      body: JSON.stringify({ prompt: "a cat", model: "gpt-image-2" }),
    });
    expect(response.status).toBe(403);
    const json = await response.json() as { error: { message: string } };
    expect(json.error.message).toBe("Your plan does not allow image generation.");
  } finally {
    await server.stop(true);
    await upstream.stop(true);
  }
});

test("relays arbitrary upstream image bytes with status and content-type unchanged", async () => {
  const payload = new Uint8Array([0x00, 0xff, 0x80, 0x7f]);
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const requestUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (new URL(requestUrl).hostname === "chatgpt.com") {
      return new Response(payload, {
        status: 418,
        headers: { "content-type": "application/octet-stream" },
      });
    }
    return originalFetch(input, init);
  }) as typeof fetch;
  saveConfig(forwardConfig());

  const server = startServer(0);
  try {
    const response = await fetch(new URL("/v1/images/generations", server.url), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${DIRECT_CHATGPT_TOKEN}`,
        "chatgpt-account-id": "acct-123",
      },
      body: JSON.stringify({ prompt: "a cat", model: "gpt-image-2" }),
    });
    expect(response.status).toBe(418);
    expect(response.headers.get("content-type")).toContain("application/octet-stream");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(payload);
  } finally {
    await server.stop(true);
  }
});

test("relays a bodyless upstream image status without synthesizing a body", async () => {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const requestUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (new URL(requestUrl).hostname === "chatgpt.com") {
      return new Response(null, {
        status: 204,
        headers: { "content-length": String(IMAGES_RESPONSE_MAX_BYTES + 1) },
      });
    }
    return originalFetch(input, init);
  }) as typeof fetch;
  saveConfig(forwardConfig());

  const server = startServer(0);
  try {
    const response = await fetch(new URL("/v1/images/generations", server.url), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${DIRECT_CHATGPT_TOKEN}`,
        "chatgpt-account-id": "acct-123",
      },
      body: JSON.stringify({ prompt: "a cat", model: "gpt-image-2" }),
    });
    expect(response.status).toBe(204);
    expect((await response.arrayBuffer()).byteLength).toBe(0);
  } finally {
    await server.stop(true);
  }
});

test("records an oversized forward response status before returning the size error", async () => {
  let upstreamCanceled = false;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const requestUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (new URL(requestUrl).hostname === "chatgpt.com") {
      return new Response(new ReadableStream<Uint8Array>({
        cancel() { upstreamCanceled = true; },
      }), {
        status: 429,
        headers: {
          "content-length": String(IMAGES_RESPONSE_MAX_BYTES + 1),
          "content-type": "application/json",
          "retry-after": "60",
        },
      });
    }
    return originalFetch(input, init);
  }) as typeof fetch;
  saveConfig({
    ...forwardConfig(),
    providers: { openai: { ...canonicalOpenAiProvider, codexAccountMode: "pool" } },
    codexAccounts: [
      { id: "main", email: "main@example.test", isMain: true },
      { id: "pool-a", email: "pool@example.test", isMain: false, chatgptAccountId: "acct-pool-a" },
    ],
    activeCodexAccountId: "pool-a",
  } as EpxConfig);
  saveCodexAccountCredential("pool-a", {
    accessToken: "pool-access-token",
    refreshToken: "pool-refresh-token",
    expiresAt: Date.now() + 3_600_000,
    chatgptAccountId: "acct-pool-a",
  });

  const server = startServer(0);
  try {
    const response = await fetch(new URL("/v1/images/generations", server.url), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer caller-token" },
      body: JSON.stringify({ prompt: "a cat", model: "gpt-image-2" }),
    });
    expect(response.status).toBe(502);
    expect(((await response.json()) as { error: { message: string } }).error.message)
      .toContain("response too large");
    expect(upstreamCanceled).toBe(true);
    expect(getCodexUpstreamHealth("pool-a")).toMatchObject({ lastFailureStatus: 429 });
  } finally {
    await server.stop(true);
  }
});

test("an image body that stalls after headers retains the 504 deadline", async () => {
  let upstreamCanceled = false;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const requestUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (new URL(requestUrl).hostname === "chatgpt.com") {
      return new Response(new ReadableStream<Uint8Array>({
        cancel() { upstreamCanceled = true; },
      }), { headers: { "content-type": "application/json" } });
    }
    return originalFetch(input, init);
  }) as typeof fetch;
  saveConfig({ ...forwardConfig(), images: { timeoutMs: 50 } } as EpxConfig);

  const server = startServer(0);
  try {
    const response = await fetch(new URL("/v1/images/generations", server.url), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${DIRECT_CHATGPT_TOKEN}`,
        "chatgpt-account-id": "acct-123",
      },
      body: JSON.stringify({ prompt: "a cat", model: "gpt-image-2" }),
    });
    expect(response.status).toBe(504);
    expect(((await response.json()) as { error: { message: string } }).error.message).toContain("timed out");
    expect(upstreamCanceled).toBe(true);
  } finally {
    await server.stop(true);
  }
});

test("a client abort during image body reading maps to 499 and cancels upstream", async () => {
  let markReaderAttached: (() => void) | undefined;
  const readerAttached = new Promise<void>(resolve => { markReaderAttached = resolve; });
  let pulls = 0;
  let upstreamCanceled = false;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const requestUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (new URL(requestUrl).hostname === "chatgpt.com") {
      return new Response(new ReadableStream<Uint8Array>({
        pull(controller) {
          pulls++;
          if (pulls === 1) {
            // Fill the initial queue. The second pull only happens after the
            // handler's reader consumes this chunk, proving reader attachment.
            controller.enqueue(new Uint8Array([0x01]));
            return;
          }
          markReaderAttached?.();
        },
        cancel() { upstreamCanceled = true; },
      }), { headers: { "content-type": "application/json" } });
    }
    return originalFetch(input, init);
  }) as typeof fetch;

  const parent = new AbortController();
  const request = new Request("http://127.0.0.1/v1/images/generations", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${DIRECT_CHATGPT_TOKEN}`,
      "chatgpt-account-id": "acct-123",
    },
    body: JSON.stringify({ prompt: "a cat", model: "gpt-image-2" }),
    signal: parent.signal,
  });
  const reading = handleImages(request, forwardConfig(), "generations", { model: "", provider: "" });
  await readerAttached;
  parent.abort(new Error("client stopped"));

  const response = await reading;
  expect(response.status).toBe(499);
  expect(upstreamCanceled).toBe(true);
}, 5_000);

test("a client abort before the image reader attaches cancels the untouched upstream body", async () => {
  const parent = new AbortController();
  let upstreamCanceled = false;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const requestUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (new URL(requestUrl).hostname === "chatgpt.com") {
      const response = new Response(new ReadableStream<Uint8Array>({
        cancel() { upstreamCanceled = true; },
      }), { headers: { "content-type": "application/json" } });
      parent.abort(new Error("client stopped before body read"));
      return response;
    }
    return originalFetch(input, init);
  }) as typeof fetch;

  const request = new Request("http://127.0.0.1/v1/images/generations", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${DIRECT_CHATGPT_TOKEN}`,
      "chatgpt-account-id": "acct-123",
    },
    body: JSON.stringify({ prompt: "a cat", model: "gpt-image-2" }),
    signal: parent.signal,
  });
  const response = await handleImages(request, forwardConfig(), "generations", { model: "", provider: "" });
  expect(response.status).toBe(499);
  expect(upstreamCanceled).toBe(true);
}, 5_000);

test("a hung upstream times out with 504 after config.images.timeoutMs", async () => {
  const upstream = Bun.serve({
    port: 0,
    fetch(req) {
      return new Promise<Response>((_, reject) => {
        req.signal.addEventListener("abort", () => reject(new Error("client aborted")), { once: true });
      });
    },
  });
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const requestUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(requestUrl);
    if (url.hostname === "chatgpt.com" && url.pathname.startsWith("/backend-api/codex")) {
      return originalFetch(new URL(url.pathname.slice("/backend-api/codex".length), upstream.url), init);
    }
    return originalFetch(input, init);
  }) as typeof fetch;
  saveConfig({
    ...forwardConfig(upstream.url.toString().replace(/\/$/, "")),
    images: { timeoutMs: 100 },
  } as EpxConfig);

  const server = startServer(0);
  try {
    const response = await fetch(new URL("/v1/images/generations", server.url), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${DIRECT_CHATGPT_TOKEN}`,
        "chatgpt-account-id": "acct-123",
      },
      body: JSON.stringify({ prompt: "a cat", model: "gpt-image-2" }),
    });
    expect(response.status).toBe(504);
    const json = await response.json() as { error: { message: string } };
    expect(json.error.message).toContain("timed out");
  } finally {
    await server.stop(true);
    await upstream.stop(true);
  }
});

test("GET /v1/images/generations still falls through to the JSON 404 guard", async () => {
  saveConfig(forwardConfig("https://chatgpt.example/backend-api/codex"));

  const server = startServer(0);
  try {
    const response = await fetch(new URL("/v1/images/generations", server.url));
    expect(response.status).toBe(404);
    expect(response.headers.get("content-type")).toContain("application/json");
  } finally {
    await server.stop(true);
  }
});

test("images routes require API auth and local Origin on non-loopback bindings", async () => {
  process.env.EASYPROXY_API_AUTH_TOKEN = "local-secret";
  saveConfig({
    ...forwardConfig("https://chatgpt.example/backend-api/codex"),
    hostname: "0.0.0.0",
  });

  const server = startServer(0);
  const imagesUrl = `http://127.0.0.1:${server.port}/v1/images/generations`;
  try {
    const missingAuth = await fetch(imagesUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "a cat" }),
    });
    expect(missingAuth.status).toBe(401);

    const badOrigin = await fetch(imagesUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-easyproxy-api-key": "local-secret",
        origin: "https://attacker.test",
      },
      body: JSON.stringify({ prompt: "a cat" }),
    });
    expect(badOrigin.status).toBe(403);
  } finally {
    await server.stop(true);
  }
});

test("the proxy admission secret is never relayed to the forward upstream", async () => {
  process.env.EASYPROXY_API_AUTH_TOKEN = "local-secret";
  const captured: CapturedRequest[] = [];
  const upstream = fakeImagesUpstream(captured);
  saveConfig({
    port: 0,
    hostname: "0.0.0.0",
    defaultProvider: "openai",
    openaiProviderTierVersion: 2,
    providers: {
      openai: canonicalOpenAiProvider,
      "openai-apikey": keyedProvider(upstream.url.toString().replace(/\/$/, "")),
    },
  } as EpxConfig);

  const server = startServer(0);
  try {
    // Authorization carries the proxy's OWN admission token — it authenticates the caller to the
    // proxy, but must never be forwarded as ChatGPT credentials. OpenAI forward is skipped; a
    // configured keyed provider may still serve the request with its own apiKey.
    const response = await fetch(`http://127.0.0.1:${server.port}/v1/images/generations`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer local-secret" },
      body: JSON.stringify({ prompt: "a cat", model: "gpt-image-2" }),
    });
    expect(response.status).toBe(200);
    expect(captured).toHaveLength(1);
    expect(captured[0].headers.get("authorization")).toBe("Bearer sk-platform-key");
    expect([...captured[0].headers.values()].some(v => v.includes("local-secret"))).toBe(false);
  } finally {
    await server.stop(true);
    await upstream.stop(true);
  }
});

const TINY_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwADhQGAWjR9awAAAABJRU5ErkJggg==";

test("GET /v1/easyproxy/artifacts/:id serves opaque artifacts with API auth", async () => {
  process.env.EASYPROXY_API_AUTH_TOKEN = "proxy-admission-secret";
  const { materializeInlineImage, createImageBudget, artifactHttpUrl } = await import("../../src/images/artifacts");
  const filePath = await materializeInlineImage(TINY_PNG, createImageBudget());
  const urlPath = artifactHttpUrl(filePath);

  // Non-loopback bind makes data-plane auth mandatory (same as production remote binds).
  saveConfig({ port: 0, hostname: "0.0.0.0", openaiProviderTierVersion: 2, providers: { openai: disabledOpenAiProvider } } as EpxConfig);
  const server = startServer(0);
  try {
    const denied = await fetch(`http://127.0.0.1:${server.port}${urlPath}`);
    expect(denied.status).toBe(401);

    const wrong = await fetch(`http://127.0.0.1:${server.port}${urlPath}`, {
      headers: { authorization: "Bearer wrong-secret" },
    });
    expect(wrong.status).toBe(401);

    const ok = await fetch(`http://127.0.0.1:${server.port}${urlPath}`, {
      headers: { authorization: "Bearer proxy-admission-secret" },
    });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type")).toBe("image/png");
    const bytes = new Uint8Array(await ok.arrayBuffer());
    expect(bytes[0]).toBe(0x89);
    expect(bytes[1]).toBe(0x50);

    const traversal = await fetch(`http://127.0.0.1:${server.port}/v1/easyproxy/artifacts/../package.json`, {
      headers: { authorization: "Bearer proxy-admission-secret" },
    });
    expect(traversal.status).toBe(404);
  } finally {
    await server.stop(true);
    delete process.env.EASYPROXY_API_AUTH_TOKEN;
  }
});
