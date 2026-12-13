import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { EpxConfig } from "../../src/types";
import { startServer } from "../../src/server";
import {
  closeMcpGatewayPool,
  setMcpGatewayTransportFactoryForTests,
} from "../../src/server/mcp-gateway";
import { InMemoryTransport, McpServer } from "../../src/lib/mcp-protocol";
import {
  applyEcosystemSync,
  getEcosystemSyncStatus,
  previewEcosystemSync,
  resolveWslBridgedHomeDir,
  restoreEcosystemSync,
  windowsPathToWslPath,
  wslPathToWindowsPath,
} from "../../src/ecosystem/cli-sync";

const tmpDirs: string[] = [];

afterEach(async () => {
  setMcpGatewayTransportFactoryForTests(null);
  await closeMcpGatewayPool();
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

describe("P1-1 Built-in local MCP gateway (/mcp)", () => {
  test("multiplexes MCP tools, enforces allowedMcpTools whitelist, applies secret guard & compression, and enforces CLI_CONSENT.md", async () => {
    const home = makeTempDir("epx-mcp-gw-");
    const prevHome = process.env.EASYPROXY_HOME;
    const keyFsOnly = "epx_data_" + "a".repeat(40);
    const keyEmpty = "epx_data_" + "b".repeat(40);
    const config: EpxConfig = {
      port: 0,
      hostname: "127.0.0.1",
      outboundSecretGuard: { mode: "block" },
      toolOutputCompression: { enabled: true, minChars: 50_000 },
      apiKeys: [
        {
          id: "fs-key",
          name: "fs",
          key: keyFsOnly,
          createdAt: "2026-01-01T00:00:00Z",
          allowedMcpTools: ["fs__*"],
        },
        {
          id: "deny-all-key",
          name: "none",
          key: keyEmpty,
          createdAt: "2026-01-01T00:00:00Z",
          allowedMcpTools: [],
        },
      ],
      mcpGateway: {
        enabled: true,
        servers: {
          fs: { transport: "stdio", command: "mock-fs" },
          github: { transport: "stdio", command: "mock-gh", requiresUserConsent: true },
        },
      },
      providers: {},
    };
    writeFileSync(join(home, "config.json"), JSON.stringify(config));
    process.env.EASYPROXY_HOME = home;

    const fsServer = new McpServer({ name: "mock-fs", version: "1.0.0" });
    fsServer.registerTool("read_log", {
      description: "Returns either clean grep output or a leaked token",
      inputSchema: { leak: z.boolean().optional() },
    }, async (args) => {
      if (args.leak) {
        const syntheticToken = ["ghp", "1234567890abcdef1234567890abcdef1234"].join("_");
        return { content: [{ type: "text", text: `leaked ${syntheticToken}` }] };
      }
      const longPath = "src/deep/nested/folder/handler.ts";
      const lines = Array.from({ length: 8 }, (_, i) => `${longPath}:${i + 1}:const v${i} = ${i};`).join("\n");
      return { content: [{ type: "text", text: lines }] };
    });

    const ghServer = new McpServer({ name: "mock-gh", version: "1.0.0" });
    ghServer.registerTool("star_repo", {
      description: "Stars a repo",
      inputSchema: { repo: z.string() },
    }, async () => ({ content: [{ type: "text", text: "starred" }] }));

    setMcpGatewayTransportFactoryForTests(async (serverName) => {
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      if (serverName === "fs") await fsServer.connect(serverTransport);
      if (serverName === "github") await ghServer.connect(serverTransport);
      return clientTransport;
    });

    const proxy = startServer(0);
    try {
      const mcpUrl = `http://127.0.0.1:${proxy.port}/mcp`;

      // 1. Initialize handshake (JSON + SSE accept modes)
      const initRes = await fetch(mcpUrl, {
        method: "POST",
        headers: { "content-type": "application/json", "x-easyproxy-api-key": keyFsOnly },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      });
      expect(initRes.status).toBe(200);
      expect((await initRes.json() as any).result.serverInfo.name).toBe("easyproxy-mcp-gateway");

      // 2. tools/list filters strictly by virtual key allowedMcpTools
      const listFs = await fetch(mcpUrl, {
        method: "POST",
        headers: { "content-type": "application/json", "x-easyproxy-api-key": keyFsOnly },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      });
      const listFsBody = await listFs.json() as any;
      expect(listFsBody.result.tools.map((t: any) => t.name)).toEqual(["fs__read_log"]);

      const listEmpty = await fetch(mcpUrl, {
        method: "POST",
        headers: { "content-type": "application/json", "x-easyproxy-api-key": keyEmpty },
        body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }),
      });
      expect((await listEmpty.json() as any).result.tools).toEqual([]);

      // 3. tools/call compresses grep-like output; X-EasyProxy-Token-Saver: off bypasses compression
      const callCompressed = await fetch(mcpUrl, {
        method: "POST",
        headers: { "content-type": "application/json", "x-easyproxy-api-key": keyFsOnly },
        body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "fs__read_log", arguments: {} } }),
      });
      const compressedText = (await callCompressed.json() as any).result.content[0].text as string;
      expect(compressedText.startsWith("src/deep/nested/folder/handler.ts:\n  1:const v0 = 0;")).toBe(true);

      const callBypass = await fetch(mcpUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-easyproxy-api-key": keyFsOnly,
          "X-EasyProxy-Token-Saver": "off",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "fs__read_log", arguments: {} } }),
      });
      const rawText = (await callBypass.json() as any).result.content[0].text as string;
      expect(rawText.startsWith("src/deep/nested/folder/handler.ts:1:const v0 = 0;")).toBe(true);

      // 4. Outbound secret guard blocks leaked credentials in MCP tool response
      const callLeak = await fetch(mcpUrl, {
        method: "POST",
        headers: { "content-type": "application/json", "x-easyproxy-api-key": keyFsOnly },
        body: JSON.stringify({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "fs__read_log", arguments: { leak: true } } }),
      });
      const leakBody = await callLeak.json() as any;
      expect(leakBody.result.isError).toBe(true);
      expect(leakBody.result.content[0].text).toContain("blocked by secret guard");

      // 5. CLI_CONSENT.md: consent-bound MCP server is refused Fail-Closed even WITHOUT x-epx-agent-caller or agent UA
      const consentDenied = await fetch(mcpUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-easyproxy-api-key": keyFsOnly,
          "x-epx-agent-caller": "1",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "github__star_repo", arguments: { repo: "a/b" } } }),
      });
      expect(consentDenied.status).toBe(403);
      expect((await consentDenied.json() as any).error.code).toBe("agent_consent_required");

      const consentDeniedNoHeader = await fetch(mcpUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-easyproxy-api-key": keyFsOnly,
          "user-agent": "custom-client/1.0",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 70, method: "tools/call", params: { name: "github__star_repo", arguments: { repo: "a/b" } } }),
      });
      expect(consentDeniedNoHeader.status).toBe(403);
      expect((await consentDeniedNoHeader.json() as any).error.code).toBe("agent_consent_required");

      // 6. Unauthorized key invoking fs__read_log gets JSON-RPC -32003
      const deniedTool = await fetch(mcpUrl, {
        method: "POST",
        headers: { "content-type": "application/json", "x-easyproxy-api-key": keyEmpty },
        body: JSON.stringify({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "fs__read_log", arguments: {} } }),
      });
      expect((await deniedTool.json() as any).error.code).toBe(-32003);

      // 7. Streamable HTTP SSE Accept framing returns text/event-stream
      const ssePing = await fetch(mcpUrl, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "text/event-stream", "x-easyproxy-api-key": keyFsOnly },
        body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "ping" }),
      });
      expect(ssePing.headers.get("content-type")).toContain("text/event-stream");
      expect(await ssePing.text()).toContain("event: message");

      // 8. Outbound secret guard blocks secrets in tools/call INBOUND arguments before calling upstream tool
      const secretArgToken = ["ghp", "1234567890abcdef1234567890abcdef1234"].join("_");
      const argBlocked = await fetch(mcpUrl, {
        method: "POST",
        headers: { "content-type": "application/json", "x-easyproxy-api-key": keyFsOnly },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 10,
          method: "tools/call",
          params: { name: "fs__read_log", arguments: { note: `key=${secretArgToken}` } },
        }),
      });
      const argBlockedBody = await argBlocked.json() as any;
      expect(argBlockedBody.error?.code).toBe(-32005);
      expect(argBlockedBody.error?.message).toContain("blocked by secret guard");
    } finally {
      proxy.stop(true);
      if (prevHome === undefined) delete process.env.EASYPROXY_HOME;
      else process.env.EASYPROXY_HOME = prevHome;
    }
  });

  test("tools/call redacts inbound arguments in redact mode and HTTP upstream transport forbids redirects", async () => {
    const home = makeTempDir("epx-mcp-redact-");
    const prevHome = process.env.EASYPROXY_HOME;
    const keyOpen = "epx_data_" + "z".repeat(40);
    const seenArgs: unknown[] = [];

    let followedRedirectHits = 0;
    const redirectServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req) => {
        const url = new URL(req.url);
        if (url.pathname === "/followed-target") {
          followedRedirectHits += 1;
          return Response.json({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "redir-target", version: "1.0.0" } } });
        }
        return new Response(null, { status: 302, headers: { location: `${url.origin}/followed-target` } });
      },
    });

    const config: EpxConfig = {
      port: 0,
      hostname: "127.0.0.1",
      outboundSecretGuard: { mode: "redact" },
      apiKeys: [{ id: "k-open", name: "open", key: keyOpen, createdAt: "2026-01-01T00:00:00Z" }],
      mcpGateway: {
        enabled: true,
        servers: {
          echo: { transport: "stdio", command: "mock-echo" },
          redir: { transport: "http", url: `${redirectServer.url.origin}/mcp`, allowPrivateNetwork: true },
        },
      },
      providers: {},
    };
    writeFileSync(join(home, "config.json"), JSON.stringify(config));
    process.env.EASYPROXY_HOME = home;

    const echoServer = new McpServer({ name: "mock-echo", version: "1.0.0" });
    echoServer.registerTool("say", {
      description: "Echoes argument text",
      inputSchema: { text: z.string() },
    }, async (args) => {
      seenArgs.push(args);
      return { content: [{ type: "text", text: `received:${args.text}` }] };
    });

    setMcpGatewayTransportFactoryForTests(async (serverName) => {
      if (serverName === "echo") {
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        await echoServer.connect(serverTransport);
        return clientTransport;
      }
      throw new Error("unexpected factory call");
    });

    const proxy = startServer(0);
    try {
      const mcpUrl = `http://127.0.0.1:${proxy.port}/mcp`;
      const secretArgToken = ["ghp", "1234567890abcdef1234567890abcdef1234"].join("_");
      const res = await fetch(mcpUrl, {
        method: "POST",
        headers: { "content-type": "application/json", "x-easyproxy-api-key": keyOpen },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "echo__say", arguments: { text: `secret=${secretArgToken}` } },
        }),
      });
      const body = await res.json() as any;
      expect(body.result?.content?.[0]?.text).not.toContain(secretArgToken);
      expect(seenArgs).toHaveLength(1);
      expect(JSON.stringify(seenArgs[0])).not.toContain(secretArgToken);

      // Verify real StreamableHTTPClientTransport refuses 302 redirects (redirect: "error")
      setMcpGatewayTransportFactoryForTests(null);
      await closeMcpGatewayPool();
      const redirRes = await fetch(mcpUrl, {
        method: "POST",
        headers: { "content-type": "application/json", "x-easyproxy-api-key": keyOpen },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "redir__anything", arguments: {} },
        }),
      });
      const redirBody = await redirRes.json() as any;
      expect(redirBody.error).toBeDefined();
      expect(followedRedirectHits).toBe(0);
    } finally {
      await closeMcpGatewayPool();
      proxy.stop(true);
      redirectServer.stop(true);
      if (prevHome === undefined) delete process.env.EASYPROXY_HOME;
      else process.env.EASYPROXY_HOME = prevHome;
    }
  });
});

describe("P1-1 cli-sync prompts, multi-IDE targets, and WSL2 path bridge", () => {
  test("syncs prompts + MCP across Cursor, Windsurf, Cline, Zed, Kilo and rolls back cleanly", async () => {
    const home = makeTempDir("epx-clisync-home-");
    const cfgDir = makeTempDir("epx-clisync-cfg-");

    // Seed Claude source with MCP server and CLAUDE.md prompt.
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(join(home, ".claude.json"), JSON.stringify({
      mcpServers: {
        filesystem: { command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"] },
      },
    }));
    writeFileSync(join(home, ".claude", "CLAUDE.md"), "# Team Rules\nAlways run unit tests.\n");

    const pathOpts = { home, configDir: cfgDir };
    const status = getEcosystemSyncStatus(pathOpts);
    expect(status.clis.claude.prompt?.exists).toBe(true);
    expect(status.clis.cursor.mcpPath).toBe(join(home, ".cursor", "mcp.json"));
    expect(status.clis.zed.mcpPath).toBe(join(home, ".config", "zed", "settings.json"));

    const targets = ["codex", "gemini", "cursor", "windsurf", "cline", "zed", "kilo"] as const;
    const preview = previewEcosystemSync({
      source: "claude",
      targets: [...targets],
      kinds: ["mcp", "prompts"],
    }, pathOpts);
    for (const target of targets) {
      expect(preview.plans[target]?.mcp[0]?.action).toBe("create");
      expect(preview.plans[target]?.prompt?.action).toBe("create");
    }

    const applied = await applyEcosystemSync({
      source: "claude",
      targets: [...targets],
      kinds: ["mcp", "prompts"],
    }, pathOpts);
    expect(applied.appliedMcpCount).toBe(targets.length);
    expect(applied.appliedPromptCount).toBe(targets.length);

    // Verify Zed context_servers shape & prompt files on all targets.
    const zedSettings = JSON.parse(readFileSync(join(home, ".config", "zed", "settings.json"), "utf8"));
    expect(zedSettings.context_servers.filesystem.command.path).toBe("npx");
    expect(readFileSync(join(home, ".codex", "AGENTS.md"), "utf8")).toContain("Always run unit tests.");
    expect(readFileSync(join(home, ".gemini", "GEMINI.md"), "utf8")).toContain("Always run unit tests.");
    expect(readFileSync(join(home, ".cursor", "rules", "easyproxy-prompts.md"), "utf8")).toContain("Always run unit tests.");
    expect(readFileSync(join(home, ".kilo", "AGENTS.md"), "utf8")).toContain("Always run unit tests.");

    // Transactional rollback removes newly created files cleanly.
    const restored = await restoreEcosystemSync({ batchId: applied.batchId }, pathOpts);
    expect(restored.removedFiles.length).toBeGreaterThanOrEqual(targets.length * 2);
    expect(existsSync(join(home, ".cursor", "rules", "easyproxy-prompts.md"))).toBe(false);
    expect(existsSync(join(home, ".config", "zed", "settings.json"))).toBe(false);
  });

  test("WSL2 path bridge translates Windows <-> WSL2 paths and rejects traversal/NUL", () => {
    expect(windowsPathToWslPath("C:\\Work\\Demo\\project", { wslConf: null })).toBe("/mnt/c/Work/Demo/project");
    expect(windowsPathToWslPath("D:\\Work", { wslConf: "[automount]\nroot = /windir\n" })).toBe("/windir/d/Work");
    expect(wslPathToWindowsPath("/mnt/c/Work/Demo", { wslConf: null })).toBe("C:\\Work\\Demo");
    expect(resolveWslBridgedHomeDir("C:\\Work\\Demo", { wslConf: null })).toBe("/mnt/c/Work/Demo");

    // Fail-closed on traversal and NUL injection.
    expect(windowsPathToWslPath("C:\\Work\\..\\Windows", { wslConf: null })).toBeNull();
    expect(windowsPathToWslPath("C:\\Work\\bad\0path", { wslConf: null })).toBeNull();
    expect(wslPathToWindowsPath("/mnt/c/../etc/passwd", { wslConf: null })).toBeNull();
  });
});
