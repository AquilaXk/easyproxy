import { afterEach, describe, expect, test } from "bun:test";
import { PassThrough, Writable } from "node:stream";
import { z } from "zod";
import {
  CallToolRequestSchema,
  Client,
  ErrorCode,
  InMemoryTransport,
  LATEST_PROTOCOL_VERSION,
  ListToolsRequestSchema,
  MCP_PROTOCOL_LIMITS,
  McpError,
  McpServer,
  Server,
  StdioClientTransport,
  StdioServerTransport,
  StreamableHTTPClientTransport,
} from "../../src/lib/mcp-protocol";
import { CursorMcpManager } from "../../src/adapters/cursor/mcp-manager";

const encoder = new TextEncoder();
const serversToClose: Array<{ stop(closeActiveConnections?: boolean): unknown }> = [];

afterEach(async () => {
  while (serversToClose.length > 0) {
    const srv = serversToClose.pop()!;
    try {
      srv.stop(true);
    } catch {
      /* already stopped */
    }
  }
});

describe("MCP protocol cleanroom core", () => {
  test("negotiates initialize instructions, annotations, Zod v4 defaults, and resources", async () => {
    const server = new McpServer(
      { name: "cleanroom-test", version: "1.2.3" },
      { instructions: "Use exact schema bounds only." },
    );

    server.registerTool(
      "greet",
      {
        description: "Greets caller",
        inputSchema: {
          name: z.string().min(1),
          count: z.number().int().min(1).max(10).default(2),
        },
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      async ({ name, count }) => ({
        content: [{ type: "text", text: `${name}:${count}` }],
      }),
    );

    server.registerResource(
      "note",
      "memory://note",
      { description: "Sample note", mimeType: "text/plain" },
      async uri => ({ contents: [{ uri: uri.href, mimeType: "text/plain", text: "ok" }] }),
    );

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "0.1.0" });

    await server.connect(serverTransport);
    await client.connect(clientTransport);

    try {
      expect(client.getInstructions()).toBe("Use exact schema bounds only.");
      expect(client.getProtocolVersion()).toBe(LATEST_PROTOCOL_VERSION);
      expect(client.getServerVersion()).toEqual({ name: "cleanroom-test", version: "1.2.3" });
      expect(client.getServerCapabilities()).toEqual({ tools: {}, resources: {} });
      expect(await client.ping()).toEqual({});

      const listed = await client.listTools();
      expect(listed.tools).toHaveLength(1);
      const greet = listed.tools[0]!;
      expect(greet.annotations).toEqual({ readOnlyHint: true, openWorldHint: false });
      expect(greet.inputSchema.type).toBe("object");
      expect(greet.inputSchema.required).toEqual(["name"]);

      const callRes = await client.callTool({ name: "greet", arguments: { name: "Ada" } });
      expect(callRes.content[0]?.text).toBe("Ada:2");

      const invalidErr = await client.callTool({ name: "greet", arguments: { name: "" } }).catch(e => e);
      expect(invalidErr).toBeInstanceOf(McpError);
      expect((invalidErr as McpError).code).toBe(ErrorCode.InvalidParams);

      const unknownErr = await client.callTool({ name: "missing", arguments: {} }).catch(e => e);
      expect(unknownErr).toBeInstanceOf(McpError);
      expect((unknownErr as McpError).code).toBe(ErrorCode.InvalidParams);

      const resources = await client.listResources();
      expect(resources.resources).toEqual([
        { uri: "memory://note", name: "note", description: "Sample note", mimeType: "text/plain" },
      ]);
      const readRes = await client.readResource({ uri: "memory://note" });
      expect(readRes.contents[0]?.text).toBe("ok");
    } finally {
      await client.close();
      await server.close();
    }
  });

  test("propagates notifications/cancelled to server extra.signal and drops late response", async () => {
    const server = new McpServer({ name: "cancel-srv", version: "1.0.0" });
    let handlerAborted = false;
    let enteredResolve!: () => void;
    const entered = new Promise<void>(resolve => { enteredResolve = resolve; });

    server.registerTool("slow", { inputSchema: {} }, async (_args, extra) => {
      enteredResolve();
      await new Promise<void>(resolve => {
        if (extra.signal.aborted) {
          handlerAborted = true;
          resolve();
          return;
        }
        extra.signal.addEventListener("abort", () => {
          handlerAborted = true;
          resolve();
        }, { once: true });
      });
      return { content: [{ type: "text", text: "late" }] };
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "cancel-client", version: "1.0.0" });
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    const abort = new AbortController();
    const call = client.callTool({ name: "slow", arguments: {} }, undefined, { signal: abort.signal });
    await entered;
    abort.abort(new Error("user stopped"));

    await expect(call).rejects.toThrow("user stopped");
    const deadline = performance.now() + 1_000;
    while (!handlerAborted && performance.now() < deadline) await Bun.sleep(5);
    expect(handlerAborted).toBe(true);

    await client.close();
    await server.close();
  });

  test("Server low-level setRequestHandler propagates thrown Error messages as McpError", async () => {
    const server = new Server({ name: "low-level", version: "1.0.0" }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [{ name: "ping", description: "p", inputSchema: { type: "object" } }],
    }));
    server.setRequestHandler(CallToolRequestSchema, async req => {
      if (req.params.name !== "ping") throw new Error("unknown isolated tool");
      return { content: [{ type: "text", text: "pong" }] };
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "low-client", version: "1.0.0" });
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    try {
      expect((await client.listTools()).tools.map(t => t.name)).toEqual(["ping"]);
      const err = await client.callTool({ name: "other", arguments: {} }).catch(e => e);
      expect(err).toBeInstanceOf(McpError);
      expect((err as Error).message).toContain("unknown isolated tool");
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe("MCP NDJSON stdio framing and Fail-Closed bounds", () => {
  test("handles split multibyte UTF-8 and split CRLF across chunks cleanly", async () => {
    const clientToServer = new PassThrough();
    const serverToClient = new PassThrough();
    const serverTransport = new StdioServerTransport({ stdin: clientToServer, stdout: serverToClient });

    const server = new McpServer({ name: "chunked", version: "1.0.0" });
    server.registerTool("echo", { inputSchema: { text: z.string() } }, async ({ text }) => ({
      content: [{ type: "text", text }],
    }));

    const received: string[] = [];
    const customClientTransport = {
      async start() {},
      async send(msg: unknown) {
        const raw = encoder.encode(`${JSON.stringify(msg)}\r\n`);
        // Split every message byte-by-byte at small odd offsets to cross UTF-8 and CRLF boundaries.
        for (let i = 0; i < raw.byteLength; i += 3) {
          clientToServer.write(Buffer.from(raw.subarray(i, i + 3)));
        }
      },
      async close() {
        clientToServer.end();
      },
      onclose: undefined as (() => void) | undefined,
      onerror: undefined as ((e: Error) => void) | undefined,
      onmessage: undefined as ((m: any) => void) | undefined,
    };

    const rawFramerOut = new StdioServerTransport({ stdin: serverToClient, stdout: new PassThrough() });
    rawFramerOut.onmessage = msg => {
      received.push(JSON.stringify(msg));
      customClientTransport.onmessage?.(msg);
    };
    await rawFramerOut.start();
    await server.connect(serverTransport);

    const client = new Client({ name: "chunk-client", version: "1.0.0" });
    await client.connect(customClientTransport);
    const res = await client.callTool({ name: "echo", arguments: { text: "한글🚀boundary" } });
    expect(res.content[0]?.text).toBe("한글🚀boundary");
    expect(received.length).toBeGreaterThanOrEqual(2);

    await client.close();
    await rawFramerOut.close();
    await server.close();
  });

  test("rejects oversized NDJSON lines, invalid UTF-8, deep JSON, and malformed JSON-RPC frames Fail-Closed", async () => {
    const cases: Array<{ label: string; bytes: Uint8Array; maxLineBytes?: number; maxJsonDepth?: number }> = [
      {
        label: "oversized line without newline",
        bytes: encoder.encode("x".repeat(257)),
        maxLineBytes: 256,
      },
      {
        label: "oversized line with newline",
        bytes: encoder.encode(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", params: { pad: "a".repeat(300) } })}\n`),
        maxLineBytes: 256,
      },
      {
        label: "invalid UTF-8 bytes",
        bytes: new Uint8Array([0x7b, 0xff, 0xfe, 0x7d, 0x0a]),
      },
      {
        label: "JSON nesting depth exceeded",
        bytes: encoder.encode(`${"{\"a\":".repeat(12)}{}${"}".repeat(12)}\n`),
        maxJsonDepth: 8,
      },
      {
        label: "malformed JSON",
        bytes: encoder.encode("{broken-json\n"),
      },
      {
        label: "wrong jsonrpc version",
        bytes: encoder.encode(`${JSON.stringify({ jsonrpc: "1.0", id: 1, method: "ping" })}\n`),
      },
      {
        label: "mixed result and error",
        bytes: encoder.encode(`${JSON.stringify({ jsonrpc: "2.0", id: 1, result: {}, error: { code: -1, message: "x" } })}\n`),
      },
      {
        label: "array batch frame on stdio",
        bytes: encoder.encode(`${JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "ping" }])}\n`),
      },
    ];

    for (const testCase of cases) {
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const transport = new StdioServerTransport({
        stdin,
        stdout,
        maxLineBytes: testCase.maxLineBytes ?? 4096,
        maxJsonDepth: testCase.maxJsonDepth ?? 64,
      });
      const errors: Error[] = [];
      let closed = false;
      transport.onerror = err => { errors.push(err); };
      transport.onclose = () => { closed = true; };
      await transport.start();
      stdin.write(testCase.bytes);
      await Bun.sleep(10);
      expect(errors.length, testCase.label).toBeGreaterThan(0);
      expect(closed, testCase.label).toBe(true);
    }
  });

  test("rejects default >16 MiB NDJSON line without buffering past limit", async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const transport = new StdioServerTransport({ stdin, stdout });
    const errors: Error[] = [];
    let closed = false;
    transport.onerror = err => { errors.push(err); };
    transport.onclose = () => { closed = true; };
    await transport.start();

    const chunk = Buffer.alloc(1024 * 1024, 0x78);
    for (let i = 0; i < 16; i++) stdin.write(chunk);
    expect(errors).toHaveLength(0);
    stdin.write(Buffer.from("x"));
    await Bun.sleep(10);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0]!.message).toContain(String(MCP_PROTOCOL_LIMITS.maxLineBytes));
    expect(closed).toBe(true);
  });

  test("StdioClientTransport invokes Windows process-tree killer after closeGraceMs and handles ENOENT", async () => {
    const killedPids: number[] = [];
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ["-e", "setInterval(() => {}, 10_000);"],
      stderr: "pipe",
      closeGraceMs: 25,
      platform: "win32",
      killProcessTree: pid => {
        killedPids.push(pid);
        try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
      },
    });
    let stderrSeen = "";
    transport.stderr?.on("data", chunk => { stderrSeen += String(chunk); });
    await transport.start();
    const childPid = transport.pid;
    expect(childPid).toBeGreaterThan(0);
    await transport.close();
    expect(killedPids).toEqual([childPid!]);
    expect(stderrSeen).toBe("");

    const bad = new StdioClientTransport({ command: "/definitely/missing/epx-mcp-binary" });
    await expect(bad.start()).rejects.toThrow();
  });
});

describe("StreamableHTTPClientTransport JSON, SSE, session, cancellation, and Fail-Closed bounds", () => {
  test("handles POST JSON, Mcp-Session-Id persistence, POST SSE stream, and DELETE session termination via CursorMcpManager", async () => {
    let deleteCount = 0;
    const seenSessionIds: Array<string | null> = [];

    const httpServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        if (req.method === "DELETE") {
          deleteCount += 1;
          expect(req.headers.get("mcp-session-id")).toBe("sess-cleanroom-1");
          return new Response(null, { status: 405 });
        }
        seenSessionIds.push(req.headers.get("mcp-session-id"));
        const body = await req.json() as { id?: number; method: string; params?: Record<string, unknown> };

        if (body.method === "initialize") {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: {
                protocolVersion: LATEST_PROTOCOL_VERSION,
                capabilities: { tools: {} },
                serverInfo: { name: "http-mcp", version: "1.0.0" },
              },
            }),
            {
              status: 200,
              headers: {
                "content-type": "application/json",
                "mcp-session-id": "sess-cleanroom-1",
              },
            },
          );
        }
        if (body.method === "notifications/initialized") {
          return new Response(null, { status: 202 });
        }
        if (body.method === "tools/list") {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: {
                tools: [{
                  name: "lookup",
                  description: "HTTP SSE lookup",
                  inputSchema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
                }],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (body.method === "tools/call") {
          const q = String((body.params?.arguments as Record<string, unknown>)?.q ?? "");
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              // Exercise SSE comment, empty priming event, notification (with split CRLF across chunks),
              // multi-line data: event, and split multibyte UTF-8.
              const part1 = encoder.encode(": heartbeat\r\ndata: \r\n\r\ndata:{\"jsonrpc\":\"2.0\",\"method\":\"notifications/progress\",\"params\":{\"p\":1}}\r\n\r");
              const respJson = JSON.stringify({
                jsonrpc: "2.0",
                id: body.id,
                result: { content: [{ type: "text", text: `sse:${q}:✨` }] },
              });
              const splitAt = respJson.indexOf(',"id":') + 1;
              const part2 = encoder.encode(`\ndata: ${respJson.slice(0, splitAt)}\ndata: ${respJson.slice(splitAt)}\n\n`);
              controller.enqueue(part1);
              controller.enqueue(part2.subarray(0, part2.byteLength - 7));
              controller.enqueue(part2.subarray(part2.byteLength - 7));
              controller.close();
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { "content-type": "text/event-stream; charset=utf-8" },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });
    serversToClose.push(httpServer);

    const url = `http://127.0.0.1:${httpServer.port}/mcp`;
    const manager = new CursorMcpManager([
      { serverName: "remote", url, toolPrefix: "remote_", headers: { Authorization: "Bearer test" } },
    ]);

    try {
      const tools = await manager.listToolHandles();
      expect(tools.map(t => t.advertisedName)).toEqual(["remote_lookup"]);
      const result = await manager.callTool("remote_lookup", { q: "alpha" });
      expect(result.isError).toBe(false);
      expect(result.content[0]?.text).toBe("sse:alpha:✨");
      expect(seenSessionIds).toEqual([null, "sess-cleanroom-1", "sess-cleanroom-1", "sess-cleanroom-1"]);

      const directTransport = new StreamableHTTPClientTransport(new URL(url), { sessionId: "sess-cleanroom-1" });
      await directTransport.start();
      await directTransport.terminateSession();
      expect(deleteCount).toBe(1);
      expect(directTransport.sessionId).toBeUndefined();
      await directTransport.close();
    } finally {
      await manager.dispose();
    }
  });

  test("rejects malformed/oversized HTTP & SSE responses and aborts hanging SSE streams on cancel", async () => {
    expect(() => new StreamableHTTPClientTransport("ftp://example.test/mcp")).toThrow("Unsupported MCP HTTP protocol");

    // 1. Rejects invalid Mcp-Session-Id (control characters via mock header & oversized > 4096)
    {
      const transport = new StreamableHTTPClientTransport("http://127.0.0.1:1/mcp", {
        fetch: async () => ({
          ok: true,
          status: 200,
          statusText: "OK",
          headers: new Map([
            ["content-type", "application/json"],
            ["mcp-session-id", "bad\r\nid"],
          ]) as unknown as Headers,
          body: null,
        }) as unknown as Response,
      });
      await transport.start();
      await expect(transport.send({ jsonrpc: "2.0", id: 1, method: "ping" })).rejects.toThrow("Invalid Mcp-Session-Id");
      await transport.close();

      const oversizeSid = new StreamableHTTPClientTransport("http://127.0.0.1:1/mcp", {
        fetch: async () => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }), {
          status: 200,
          headers: { "content-type": "application/json", "mcp-session-id": "s".repeat(MCP_PROTOCOL_LIMITS.maxSessionIdChars + 1) },
        }),
      });
      await oversizeSid.start();
      await expect(oversizeSid.send({ jsonrpc: "2.0", id: 1, method: "ping" })).rejects.toThrow("Invalid Mcp-Session-Id");
      await oversizeSid.close();
    }

    // 2. Rejects HTTP 202 for a JSON-RPC request
    {
      const transport = new StreamableHTTPClientTransport("http://127.0.0.1:1/mcp", {
        fetch: async () => new Response(null, { status: 202 }),
      });
      await transport.start();
      await expect(transport.send({ jsonrpc: "2.0", id: 1, method: "ping" })).rejects.toThrow("Unexpected 202");
      await transport.close();
    }

    // 3. Rejects oversized JSON body above maxResponseBytes
    {
      const transport = new StreamableHTTPClientTransport("http://127.0.0.1:1/mcp", {
        maxResponseBytes: 128,
        fetch: async () => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { big: "x".repeat(256) } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      });
      await transport.start();
      await expect(transport.send({ jsonrpc: "2.0", id: 1, method: "ping" })).rejects.toThrow("exceeds 128 bytes");
      await transport.close();
    }

    // 4. Rejects SSE event exceeding maxSseEventBytes and unbounded line exceeding maxSseBufferBytes
    {
      const sseOversize = new StreamableHTTPClientTransport("http://127.0.0.1:1/mcp", {
        maxSseEventBytes: 128,
        fetch: async () => new Response(`data: ${"x".repeat(200)}\n\n`, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
      });
      await sseOversize.start();
      await expect(sseOversize.send({ jsonrpc: "2.0", id: 1, method: "ping" })).rejects.toThrow("exceeds 128 bytes");
      await sseOversize.close();

      const sseDeepJson = new StreamableHTTPClientTransport("http://127.0.0.1:1/mcp", {
        maxJsonDepth: 6,
        fetch: async () => new Response(`data: ${"{\"a\":".repeat(10)}{}${"}".repeat(10)}\n\n`, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
      });
      await sseDeepJson.start();
      await expect(sseDeepJson.send({ jsonrpc: "2.0", id: 1, method: "ping" })).rejects.toThrow("nesting depth");
      await sseDeepJson.close();

      const sseEmptyEnd = new StreamableHTTPClientTransport("http://127.0.0.1:1/mcp", {
        fetch: async () => new Response(": keepalive\n\n", {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
      });
      await sseEmptyEnd.start();
      await expect(sseEmptyEnd.send({ jsonrpc: "2.0", id: 1, method: "ping" })).rejects.toThrow("without JSON-RPC response");
      await sseEmptyEnd.close();
    }

    // 5. Aborting Client callTool over StreamableHTTP aborts the live SSE fetch signal
    {
      let fetchSignalAborted = false;
      const transport = new StreamableHTTPClientTransport("http://127.0.0.1:1/mcp", {
        fetch: async (_url, init) => {
          const body = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method?: string };
          if (body.method === "initialize") {
            return new Response(JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: { name: "h", version: "1" } },
            }), { status: 200, headers: { "content-type": "application/json" } });
          }
          if (body.method === "notifications/initialized" || body.method === "notifications/cancelled") {
            return new Response(null, { status: 202 });
          }
          return new Response(new ReadableStream({
            start(controller) {
              init?.signal?.addEventListener("abort", () => {
                fetchSignalAborted = true;
                try { controller.close(); } catch { /* ignore */ }
              }, { once: true });
            },
          }), { status: 200, headers: { "content-type": "text/event-stream" } });
        },
      });
      const client = new Client({ name: "c", version: "1" });
      await client.connect(transport);
      const abort = new AbortController();
      const pending = client.callTool({ name: "hang", arguments: {} }, undefined, { signal: abort.signal });
      await Bun.sleep(15);
      abort.abort();
      await expect(pending).rejects.toThrow();
      expect(fetchSignalAborted).toBe(true);
      await client.close();
    }
  });
});

describe("MCP concurrency and timeout bounds", () => {
  test("enforces maxPendingRequests on client outbound and server inbound, and times out stalled requests", async () => {
    const server = new McpServer({ name: "bounded", version: "1.0.0" }, { maxPendingRequests: 2 });
    server.registerTool("park", { inputSchema: {} }, async (_args, extra) => {
      await new Promise<void>(resolve => {
        if (extra.signal.aborted) { resolve(); return; }
        extra.signal.addEventListener("abort", () => resolve(), { once: true });
      });
      return { content: [] };
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "bounded-client", version: "1.0.0" }, {
      maxPendingRequests: 3,
      requestTimeoutMs: 40,
    });
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    // 1. Client concurrency cap of 3 (server cap of 2 hits on the 3rd!)
    const p1 = client.callTool({ name: "park", arguments: {} }, undefined, { timeout: 5_000 }).catch(e => e);
    const p2 = client.callTool({ name: "park", arguments: {} }, undefined, { timeout: 5_000 }).catch(e => e);
    await Bun.sleep(10);
    // 3rd reaches server, hits server maxPendingRequests=2 -> returns InternalError "Too many concurrent requests"
    const p3 = await client.callTool({ name: "park", arguments: {} }, undefined, { timeout: 5_000 }).catch(e => e);
    expect(p3).toBeInstanceOf(McpError);
    expect((p3 as McpError).message).toContain("Too many concurrent requests");

    // Fill client's own 3-request cap locally with 3rd pending request and verify 4th fails locally
    const p3b = client.callTool({ name: "park", arguments: {} }, undefined, { timeout: 5_000 }).catch(e => e);
    const p4 = await client.callTool({ name: "park", arguments: {} }, undefined, { timeout: 5_000 }).catch(e => e);
    expect(p4).toBeInstanceOf(McpError);
    expect((p4 as McpError).message).toContain("Exceeded max pending MCP requests");

    // 2. Default 40ms timeout on client cancels and rejects stalled request
    await client.close();
    await Promise.all([p1, p2, p3b]);
    await server.close();

    // Separate pair for clean timeout assertion
    const timeoutServer = new McpServer({ name: "timeout-srv", version: "1.0.0" });
    let serverSawCancel = false;
    timeoutServer.registerTool("stall", { inputSchema: {} }, async (_args, extra) => {
      await new Promise<void>(resolve => {
        extra.signal.addEventListener("abort", () => {
          serverSawCancel = true;
          resolve();
        }, { once: true });
      });
      return { content: [] };
    });
    const [ct2, st2] = InMemoryTransport.createLinkedPair();
    const timeoutClient = new Client({ name: "timeout-cli", version: "1.0.0" }, { requestTimeoutMs: 30 });
    await timeoutServer.connect(st2);
    await timeoutClient.connect(ct2);
    await expect(timeoutClient.callTool({ name: "stall", arguments: {} })).rejects.toThrow("timed out");
    await Bun.sleep(15);
    expect(serverSawCancel).toBe(true);
    await timeoutClient.close();
    await timeoutServer.close();
  });

  test("rejects aborted/unterminated SSE & bounded JSON reads, handles BOM/event-reset/404/null-id errors, and validates Client responses", async () => {
    // 1. Direct StreamableHTTPClientTransport.send abort on partial SSE MUST throw abort reason and NOT dispatch incomplete event
    {
      const delivered: unknown[] = [];
      const transport = new StreamableHTTPClientTransport("http://127.0.0.1:1/mcp", {
        fetch: async () => new Response(new ReadableStream({
          start(c) {
            c.enqueue(encoder.encode('data: {"jsonrpc":"2.0","id":1,"result":{}}\n'));
          },
        }), { status: 200, headers: { "content-type": "text/event-stream" } }),
      });
      transport.onmessage = msg => { delivered.push(msg); };
      await transport.start();
      const abort = new AbortController();
      setTimeout(() => abort.abort(new Error("aborted-mid-sse")), 15);
      await expect(transport.send({ jsonrpc: "2.0", id: 1, method: "ping" }, { signal: abort.signal })).rejects.toThrow("aborted-mid-sse");
      expect(delivered).toEqual([]);
      await transport.close();
    }

    // 2. Unterminated SSE event at EOF without trailing blank line MUST be discarded Fail-Closed
    {
      const delivered: unknown[] = [];
      const transport = new StreamableHTTPClientTransport("http://127.0.0.1:1/mcp", {
        fetch: async () => new Response('data: {"jsonrpc":"2.0","id":1,"result":{}}\n', {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
      });
      transport.onmessage = msg => { delivered.push(msg); };
      await transport.start();
      await expect(transport.send({ jsonrpc: "2.0", id: 1, method: "ping" })).rejects.toThrow("without JSON-RPC response");
      expect(delivered).toEqual([]);
      await transport.close();
    }

    // 3. Aborting readBoundedResponseBytes on a hanging application/json body MUST reject with abort error (never return truncated bytes)
    {
      const transport = new StreamableHTTPClientTransport("http://127.0.0.1:1/mcp", {
        fetch: async () => new Response(new ReadableStream({
          start(c) {
            c.enqueue(encoder.encode('{"jsonrpc":"2.0","id":1,"result":{}}'));
          },
        }), { status: 200, headers: { "content-type": "application/json" } }),
      });
      await transport.start();
      const abort = new AbortController();
      setTimeout(() => abort.abort(new Error("aborted-mid-json")), 15);
      await expect(transport.send({ jsonrpc: "2.0", id: 1, method: "ping" }, { signal: abort.signal })).rejects.toThrow("aborted-mid-json");
      await transport.close();
    }

    // 4. SSE handles leading UTF-8 BOM and empty `event:` reset to default message, plus JSON-RPC id:null error, 204 notification, and 404 session clear
    {
      const bomAndReset = new Uint8Array([
        0xef, 0xbb, 0xbf,
        ...encoder.encode('event: custom\ndata: {"jsonrpc":"2.0","id":1,"result":{"ignored":true}}\n\nevent:\ndata: {"jsonrpc":"2.0","id":1,"result":{"ok":true}}\n\n'),
      ]);
      const delivered: unknown[] = [];
      const transport = new StreamableHTTPClientTransport("http://127.0.0.1:1/mcp", {
        sessionId: "sess-1",
        fetch: async (_url, init) => {
          const body = JSON.parse(String(init?.body ?? "{}")) as { method?: string };
          if (body.method === "notifications/initialized") return new Response(null, { status: 204 });
          if (body.method === "ping") return new Response(bomAndReset, { status: 200, headers: { "content-type": "text/event-stream" } });
          if (body.method === "errnull") {
            return new Response(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "bad null-id request" } }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          return new Response("expired", { status: 404 });
        },
      });
      transport.onmessage = m => delivered.push(m);
      await transport.start();
      await transport.send({ jsonrpc: "2.0", method: "notifications/initialized" });
      await transport.send({ jsonrpc: "2.0", id: 1, method: "ping" });
      expect(delivered).toEqual([{ jsonrpc: "2.0", id: 1, result: { ok: true } }]);

      const nullErr = await transport.send({ jsonrpc: "2.0", id: 2, method: "errnull" }).catch(e => e);
      expect(nullErr).toBeInstanceOf(McpError);
      expect((nullErr as McpError).rawMessage).toBe("bad null-id request");

      await expect(transport.send({ jsonrpc: "2.0", id: 3, method: "expired" })).rejects.toThrow("HTTP 404");
      expect(transport.sessionId).toBeUndefined();
      await transport.close();

      expect(() => new StreamableHTTPClientTransport("http://127.0.0.1:1/mcp", { sessionId: "bad\nsid" })).toThrow("Invalid Mcp-Session-Id");
    }

    // 5. Client rejects CRLF protocolVersion & malformed tools/list/callTool elements Fail-Closed, and cleans up failed connect
    {
      const [ct, st] = InMemoryTransport.createLinkedPair();
      const badInitServer = new Server({ name: "bad", version: "1" });
      // Override initialize to inject CRLF into protocolVersion
      badInitServer.setRequestHandler({ method: "initialize" }, async () => ({
        protocolVersion: "2025-11-25\r\nX-Evil: 1",
        capabilities: {},
        serverInfo: { name: "bad", version: "1" },
      }));
      await badInitServer.connect(st);
      const client = new Client({ name: "c", version: "1" });
      await expect(client.connect(ct)).rejects.toThrow("invalid initialize response");
      await badInitServer.close();

      // Malformed tools/list item
      const [ct2, st2] = InMemoryTransport.createLinkedPair();
      const badListServer = new Server({ name: "bad-list", version: "1" }, { capabilities: { tools: {} } });
      badListServer.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [null] }));
      badListServer.setRequestHandler(CallToolRequestSchema, async () => ({ content: [null] }));
      await badListServer.connect(st2);
      const c2 = new Client({ name: "c2", version: "1" });
      await c2.connect(ct2);
      await expect(c2.listTools()).rejects.toThrow("invalid tools/list");
      await expect(c2.callTool({ name: "x", arguments: {} })).rejects.toThrow("invalid tools/call");
      await c2.close();
      await badListServer.close();
    }

    // 6. McpServer supports async Zod refinements, preserves capabilities.tools, and StdioServerTransport unblocks backpressure on close
    {
      const server = new McpServer(
        { name: "async-zod", version: "1.0.0" },
        { capabilities: { tools: { listChanged: true } } },
      );
      server.registerTool(
        "asyncCheck",
        { inputSchema: z.object({ val: z.string().refine(async v => v === "ok", "must be ok") }) },
        async ({ val }) => ({ content: [{ type: "text", text: val }] }),
      );
      const [ct, st] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "c", version: "1" });
      await server.connect(st);
      await client.connect(ct);
      expect(client.getServerCapabilities()).toEqual({ tools: { listChanged: true } });
      expect((await client.callTool({ name: "asyncCheck", arguments: { val: "ok" } })).content[0]?.text).toBe("ok");
      const bad = await client.callTool({ name: "asyncCheck", arguments: { val: "no" } }).catch(e => e);
      expect(bad).toBeInstanceOf(McpError);
      expect((bad as McpError).code).toBe(ErrorCode.InvalidParams);
      await client.close();
      await server.close();

      // Backpressured StdioServerTransport stdout closing must reject send() instead of hanging
      const stdin = new PassThrough();
      const blockedStdout = new Writable({
        highWaterMark: 1,
        write(_chunk, _enc, _cb) {
          // Intentionally never invoke callback to keep write() returning false (backpressured).
        },
      });
      const stdio = new StdioServerTransport({ stdin, stdout: blockedStdout });
      await stdio.start();
      const writePromise = stdio.send({ jsonrpc: "2.0", method: "notifications/ping" });
      await Bun.sleep(10);
      blockedStdout.destroy();
      await expect(writePromise).rejects.toThrow();
      await stdio.close();

      // Client.connect failure on ENOENT cleanly resets/closes without throwing "Already connected"
      const failedClient = new Client({ name: "c-fail", version: "1" });
      await expect(failedClient.connect(new StdioClientTransport({ command: "/definitely/missing/epx-mcp-binary" }))).rejects.toThrow();

      // StdioClientTransport concurrent close() during start() kills child and throws ConnectionClosed
      const racing = new StdioClientTransport({
        command: process.execPath,
        args: ["-e", "setInterval(() => {}, 10_000);"],
        closeGraceMs: 25,
      });
      const startPromise = racing.start();
      const closePromise = racing.close();
      await expect(startPromise).rejects.toThrow();
      await closePromise;
      if (racing.pid) {
        expect(() => process.kill(racing.pid!, 0)).toThrow();
      }
    }
  });
});
