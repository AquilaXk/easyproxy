import { createHash, randomUUID } from "node:crypto";
import type { EpxConfig, EpxMcpUpstreamServerConfig } from "../types";
import {
  Client,
  ErrorCode,
  LATEST_PROTOCOL_VERSION,
  MCP_PROTOCOL_LIMITS,
  McpError,
  parseJsonRpcBytes,
  StdioClientTransport,
  StreamableHTTPClientTransport,
  type JsonRpcId,
  type McpCallToolResult,
  type McpToolDefinition,
  type Transport,
} from "../lib/mcp-protocol";
import { inspectAndApplyOutboundSecretGuard } from "../lib/outbound-secret-guard";
import { compressToolOutputText } from "../lib/tool-output-compression";
import { providerDestinationConfigError, providerDestinationResolvedError } from "../lib/destination-policy";
import { registerOptionalShutdownHook } from "../lib/optional-shutdown-hooks";
import { isTokenSaverBypassed } from "./outbound-payload-hygiene";
import {
  admissionFields,
  isAllowedRequestOrigin,
  resolveApiAuth,
  withCors,
  type DataPlaneAdmission,
  type RequestPolicyView,
} from "./auth-cors";
import { isDraining } from "./lifecycle";
import { addFinalRequestLog, nextRequestLogId, type RequestLogContext } from "./request-log";
import { isOtlpTracingEnabled, startOtlpRequestSpan } from "../telemetry/otlp";
import { classifyUsageClient } from "../usage/client";
import { VERSION } from "./management-api";

// WHY: Bound concurrent upstream MCP servers and active tool calls so a noisy client cannot exhaust file descriptors or memory.
const MAX_UPSTREAM_MCP_SERVERS = 32;
const DEFAULT_MAX_CONCURRENT_MCP_CALLS = 16;
const DEFAULT_MCP_TOOL_TIMEOUT_MS = 30_000;
const MAX_MCP_TOOL_TIMEOUT_MS = 120_000;
const MCP_TOOL_SEPARATOR = "__";
const MAX_MCP_REQUEST_BODY_BYTES = MCP_PROTOCOL_LIMITS.maxResponseBytes;

interface PooledMcpClient {
  fingerprint: string;
  client: Client;
  connecting?: Promise<Client>;
}

const clientPool = new Map<string, PooledMcpClient>();
let shutdownHookRegistered = false;
let activeToolCalls = 0;

export type McpTransportFactory = (
  serverName: string,
  serverConfig: EpxMcpUpstreamServerConfig,
) => Promise<Transport> | Transport;

let testTransportFactory: McpTransportFactory | null = null;

/** Test seam to inject an InMemoryTransport / mock transport for deterministic `/mcp` gateway tests. */
export function setMcpGatewayTransportFactoryForTests(factory: McpTransportFactory | null): void {
  testTransportFactory = factory;
}

export async function closeMcpGatewayPool(): Promise<void> {
  const entries = [...clientPool.values()];
  clientPool.clear();
  for (const entry of entries) {
    try { await entry.client.close(); } catch { /* ignore */ }
  }
}

function serverFingerprint(server: EpxMcpUpstreamServerConfig): string {
  return createHash("sha256").update(JSON.stringify(server)).digest("hex");
}

function isAutomatedAgentRequest(req: Request): boolean {
  if (req.headers.get("x-epx-agent-caller")?.trim() === "1") return true;
  const ua = req.headers.get("user-agent")?.toLowerCase() ?? "";
  return ua.includes("claude-code") || ua.includes("codex") || ua.includes("opencode") || ua.includes("agent");
}

/**
 * Evaluate virtual-key `allowedMcpTools` whitelist for a namespaced `<server>__<tool>` name.
 * - Absent (`undefined`): allowed.
 * - Empty array (`[]`): denies all MCP tools (fail-closed).
 * - Entry ending with `*`: prefix match (e.g. `fs__*` matches `fs__read_file`).
 * - Otherwise exact match.
 */
export function isMcpToolAllowedForKey(
  qualifiedToolName: string,
  config: EpxConfig,
  admission: DataPlaneAdmission,
): boolean {
  if (admission.kind !== "configured") return true;
  const entry = config.apiKeys?.find(k => k.id === admission.keyId);
  if (!entry) return false;
  if (entry.allowedMcpTools === undefined) return true;
  if (entry.allowedMcpTools.length === 0) return false;
  for (const pattern of entry.allowedMcpTools) {
    if (pattern.endsWith("*")) {
      const prefix = pattern.slice(0, -1);
      if (qualifiedToolName.startsWith(prefix)) return true;
    } else if (qualifiedToolName === pattern) {
      return true;
    }
  }
  return false;
}

async function createUpstreamTransport(
  serverName: string,
  serverConfig: EpxMcpUpstreamServerConfig,
): Promise<Transport> {
  if (testTransportFactory) {
    return testTransportFactory(serverName, serverConfig);
  }
  if (serverConfig.transport === "http") {
    const rawUrl = serverConfig.url?.trim();
    if (!rawUrl) {
      throw new McpError(ErrorCode.InvalidParams, `MCP server "${serverName}" missing http url`);
    }
    const target = { baseUrl: rawUrl, allowPrivateNetwork: serverConfig.allowPrivateNetwork === true };
    const cfgErr = providerDestinationConfigError(`mcp:${serverName}`, target);
    if (cfgErr) throw new McpError(ErrorCode.InvalidRequest, cfgErr);
    const dnsErr = await providerDestinationResolvedError(`mcp:${serverName}`, target);
    if (dnsErr) throw new McpError(ErrorCode.InvalidRequest, dnsErr);
    return new StreamableHTTPClientTransport(new URL(rawUrl), {
      requestInit: serverConfig.headers ? { headers: { ...serverConfig.headers } } : undefined,
    });
  }
  const command = serverConfig.command?.trim();
  if (!command) {
    throw new McpError(ErrorCode.InvalidParams, `MCP server "${serverName}" missing stdio command`);
  }
  return new StdioClientTransport({
    command,
    args: serverConfig.args ?? [],
    env: serverConfig.env ? { ...serverConfig.env } : undefined,
    stderr: "pipe",
  });
}

async function getOrConnectClient(
  serverName: string,
  serverConfig: EpxMcpUpstreamServerConfig,
): Promise<Client> {
  if (!shutdownHookRegistered) {
    shutdownHookRegistered = true;
    registerOptionalShutdownHook("mcp-gateway-close", () => { void closeMcpGatewayPool(); });
  }
  const fp = serverFingerprint(serverConfig);
  const existing = clientPool.get(serverName);
  if (existing && existing.fingerprint === fp) {
    return existing.connecting ? existing.connecting : existing.client;
  }
  if (existing) {
    clientPool.delete(serverName);
    try { await existing.client.close(); } catch { /* ignore */ }
  }
  if (clientPool.size >= MAX_UPSTREAM_MCP_SERVERS) {
    throw new McpError(ErrorCode.InternalError, "MCP upstream server pool limit reached");
  }
  const client = new Client({ name: "easyproxy-mcp-gateway", version: VERSION });
  const connecting = (async () => {
    const transport = await createUpstreamTransport(serverName, serverConfig);
    await client.connect(transport, { timeout: Math.min(serverConfig.timeoutMs ?? DEFAULT_MCP_TOOL_TIMEOUT_MS, MAX_MCP_TOOL_TIMEOUT_MS) });
    const slot = clientPool.get(serverName);
    if (slot && slot.client === client) delete slot.connecting;
    return client;
  })().catch(async err => {
    const slot = clientPool.get(serverName);
    if (slot && slot.client === client) clientPool.delete(serverName);
    try { await client.close(); } catch { /* ignore */ }
    throw err;
  });

  clientPool.set(serverName, { fingerprint: fp, client, connecting });
  return connecting;
}

function sanitizeMcpToolResult(
  result: McpCallToolResult,
  config: EpxConfig,
  req: Request,
): { blocked: boolean; result: McpCallToolResult } {
  const bypassCompression = isTokenSaverBypassed(req.headers);
  const sanitizedBlocks = [];
  for (const block of result.content) {
    if (block.type === "text" && typeof block.text === "string") {
      let text = block.text;
      if (config.outboundSecretGuard && config.outboundSecretGuard.mode !== "off") {
        const guard = inspectAndApplyOutboundSecretGuard({ output: text }, config.outboundSecretGuard);
        if (guard.blocked) {
          return {
            blocked: true,
            result: {
              isError: true,
              content: [{ type: "text", text: "MCP tool output blocked by secret guard policy" }],
            },
          };
        }
        if (guard.body && typeof (guard.body as { output?: unknown }).output === "string") {
          text = (guard.body as { output: string }).output;
        }
      }
      if (!bypassCompression && config.toolOutputCompression?.enabled === true) {
        text = compressToolOutputText(text, config.toolOutputCompression);
      }
      sanitizedBlocks.push({ ...block, text });
    } else {
      sanitizedBlocks.push(block);
    }
  }
  return {
    blocked: false,
    result: {
      ...result,
      content: sanitizedBlocks,
    },
  };
}

function jsonRpcResponse(
  id: JsonRpcId | null,
  payload: { result: unknown } | { error: { code: number; message: string; data?: unknown } },
  acceptsSse: boolean,
  sessionId: string,
): Response {
  const message = "result" in payload
    ? { jsonrpc: "2.0", id, result: payload.result }
    : { jsonrpc: "2.0", id, error: payload.error };
  const body = JSON.stringify(message);
  if (acceptsSse) {
    return new Response(`event: message\ndata: ${body}\n\n`, {
      status: 200,
      headers: {
        "content-type": "text/event-stream",
        "cache-control": "no-store",
        "mcp-session-id": sessionId,
      },
    });
  }
  return new Response(body, {
    status: 200,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
      "mcp-session-id": sessionId,
    },
  });
}

function activeServers(config: EpxConfig): Array<[string, EpxMcpUpstreamServerConfig]> {
  const servers = config.mcpGateway?.servers;
  if (!servers) return [];
  return Object.entries(servers)
    .filter(([, srv]) => srv && srv.disabled !== true)
    .slice(0, MAX_UPSTREAM_MCP_SERVERS);
}

/**
 * Built-in opt-in local MCP Gateway handler (`POST|GET|DELETE /mcp`).
 */
export async function handleMcpGatewayRoute(
  req: Request,
  config: EpxConfig,
  policy: RequestPolicyView,
  requestMetricsLogContext: Partial<RequestLogContext>,
): Promise<Response> {
  if (config.mcpGateway?.enabled !== true) {
    return withCors(
      Response.json({ error: { type: "not_found", code: "mcp_gateway_disabled", message: "MCP gateway is not enabled" } }, { status: 404 }),
      req,
      policy,
    );
  }
  if (isDraining()) {
    return withCors(
      Response.json({ error: { type: "server_error", code: "draining", message: "server is shutting down" } }, { status: 503 }),
      req,
      policy,
    );
  }
  const admission = resolveApiAuth(req, policy);
  if (!admission) {
    return withCors(
      Response.json({ error: { type: "authentication_error", code: "invalid_api_key", message: "easyproxy API key required" } }, { status: 401 }),
      req,
      policy,
    );
  }
  if (!isAllowedRequestOrigin(req, policy)) {
    return withCors(
      Response.json({ error: { type: "permission_error", code: "origin_rejected", message: "cross-origin data-plane request blocked" } }, { status: 403 }),
      req,
      policy,
    );
  }

  const sessionId = req.headers.get("mcp-session-id")?.trim() || randomUUID();

  if (req.method === "DELETE") {
    return withCors(new Response(null, { status: 204, headers: { "mcp-session-id": sessionId } }), req, policy);
  }

  if (req.method === "GET") {
    // Streamable HTTP SSE channel: emit an initial endpoint event and stay open until client aborts.
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(`event: endpoint\ndata: /mcp\n\n`));
        if (req.signal.aborted) {
          controller.close();
          return;
        }
        req.signal.addEventListener("abort", () => {
          try { controller.close(); } catch { /* ignore */ }
        }, { once: true });
      },
    });
    return withCors(
      new Response(stream, {
        status: 200,
        headers: {
          "content-type": "text/event-stream",
          "cache-control": "no-store",
          "mcp-session-id": sessionId,
        },
      }),
      req,
      policy,
    );
  }

  if (req.method !== "POST") {
    return withCors(new Response(null, { status: 405, headers: { Allow: "GET, POST, DELETE" } }), req, policy);
  }

  const start = Date.now();
  const requestId = nextRequestLogId(start);
  const logCtx: RequestLogContext = {
    model: "mcp-gateway",
    provider: "mcp",
    ...requestMetricsLogContext,
    client: classifyUsageClient(req.headers),
    ...admissionFields(admission),
    ...(isOtlpTracingEnabled(config)
      ? { otlpSpan: startOtlpRequestSpan(req, config, { method: req.method, pathname: "/mcp", protocol: "mcp" }) }
      : {}),
  };

  let rawBytes: Uint8Array;
  try {
    const buf = await req.arrayBuffer();
    if (buf.byteLength > MAX_MCP_REQUEST_BODY_BYTES) {
      addFinalRequestLog(requestId, start, logCtx, 413, { closeReason: "non_stream" });
      return withCors(Response.json({ error: { code: "payload_too_large", message: "MCP request exceeds byte limit" } }, { status: 413 }), req, policy);
    }
    rawBytes = new Uint8Array(buf);
  } catch {
    addFinalRequestLog(requestId, start, logCtx, 400, { closeReason: "non_stream" });
    return withCors(Response.json({ error: { code: "invalid_request", message: "failed to read MCP body" } }, { status: 400 }), req, policy);
  }

  let message;
  try {
    message = parseJsonRpcBytes(rawBytes, MAX_MCP_REQUEST_BODY_BYTES, MCP_PROTOCOL_LIMITS.maxJsonDepth);
  } catch {
    addFinalRequestLog(requestId, start, logCtx, 400, { closeReason: "non_stream" });
    return withCors(
      Response.json({ jsonrpc: "2.0", id: null, error: { code: ErrorCode.ParseError, message: "Invalid JSON-RPC message" } }, { status: 400 }),
      req,
      policy,
    );
  }

  const acceptsSse = (req.headers.get("accept") ?? "").toLowerCase().includes("text/event-stream");

  // Notification (no id) -> 202 Accepted
  if (!("id" in message)) {
    addFinalRequestLog(requestId, start, logCtx, 202, { closeReason: "non_stream" });
    return withCors(new Response(null, { status: 202, headers: { "mcp-session-id": sessionId } }), req, policy);
  }

  if (!("method" in message)) {
    addFinalRequestLog(requestId, start, logCtx, 400, { closeReason: "non_stream" });
    return withCors(
      jsonRpcResponse(message.id, { error: { code: ErrorCode.InvalidRequest, message: "Expected JSON-RPC request" } }, acceptsSse, sessionId),
      req,
      policy,
    );
  }

  const { id, method, params } = message;

  if (method === "initialize") {
    addFinalRequestLog(requestId, start, logCtx, 200, { terminalStatus: "completed", closeReason: "non_stream" });
    return withCors(
      jsonRpcResponse(id, {
        result: {
          protocolVersion: LATEST_PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "easyproxy-mcp-gateway", version: VERSION },
        },
      }, acceptsSse, sessionId),
      req,
      policy,
    );
  }

  if (method === "ping") {
    addFinalRequestLog(requestId, start, logCtx, 200, { terminalStatus: "completed", closeReason: "non_stream" });
    return withCors(jsonRpcResponse(id, { result: {} }, acceptsSse, sessionId), req, policy);
  }

  if (method === "tools/list") {
    const tools: McpToolDefinition[] = [];
    for (const [serverName, srvCfg] of activeServers(config)) {
      if (srvCfg.requiresUserConsent && isAutomatedAgentRequest(req)) continue;
      try {
        const client = await getOrConnectClient(serverName, srvCfg);
        const listed = await client.listTools(undefined, {
          timeout: Math.min(srvCfg.timeoutMs ?? DEFAULT_MCP_TOOL_TIMEOUT_MS, MAX_MCP_TOOL_TIMEOUT_MS),
          signal: req.signal,
        });
        for (const tool of listed.tools) {
          const qualified = `${serverName}${MCP_TOOL_SEPARATOR}${tool.name}`;
          if (!isMcpToolAllowedForKey(qualified, config, admission)) continue;
          tools.push({
            ...tool,
            name: qualified,
          });
        }
      } catch {
        // Keep listing remaining healthy upstream MCP servers if one fails.
      }
    }
    addFinalRequestLog(requestId, start, logCtx, 200, { terminalStatus: "completed", closeReason: "non_stream" });
    return withCors(jsonRpcResponse(id, { result: { tools } }, acceptsSse, sessionId), req, policy);
  }

  if (method === "tools/call") {
    const callParams = params && typeof params === "object" && !Array.isArray(params)
      ? params as { name?: unknown; arguments?: unknown }
      : undefined;
    const qualifiedName = typeof callParams?.name === "string" ? callParams.name.trim() : "";
    const sepIdx = qualifiedName.indexOf(MCP_TOOL_SEPARATOR);
    if (!qualifiedName || sepIdx <= 0 || sepIdx === qualifiedName.length - MCP_TOOL_SEPARATOR.length) {
      addFinalRequestLog(requestId, start, logCtx, 400, { closeReason: "non_stream" });
      return withCors(
        jsonRpcResponse(id, { error: { code: ErrorCode.InvalidParams, message: "Tool name must use <server>__<tool> format" } }, acceptsSse, sessionId),
        req,
        policy,
      );
    }
    const serverName = qualifiedName.slice(0, sepIdx);
    const rawToolName = qualifiedName.slice(sepIdx + MCP_TOOL_SEPARATOR.length);
    const srvCfg = config.mcpGateway.servers?.[serverName];
    if (!srvCfg || srvCfg.disabled === true) {
      addFinalRequestLog(requestId, start, logCtx, 404, { closeReason: "non_stream" });
      return withCors(
        jsonRpcResponse(id, { error: { code: ErrorCode.MethodNotFound, message: `Unknown MCP server "${serverName}"` } }, acceptsSse, sessionId),
        req,
        policy,
      );
    }

    // CLI_CONSENT.md enforcement: external account-mutating tools must not be executed by automated agents.
    if (srvCfg.requiresUserConsent && isAutomatedAgentRequest(req)) {
      logCtx.errorCode = "agent_consent_required";
      addFinalRequestLog(requestId, start, logCtx, 403, { closeReason: "non_stream" });
      return withCors(
        Response.json(
          {
            error: {
              type: "permission_error",
              code: "agent_consent_required",
              message: "This MCP tool modifies an external user account and requires explicit human consent (CLI_CONSENT.md).",
            },
          },
          { status: 403 },
        ),
        req,
        policy,
      );
    }

    if (!isMcpToolAllowedForKey(qualifiedName, config, admission)) {
      logCtx.errorCode = "mcp_tool_not_allowed";
      addFinalRequestLog(requestId, start, logCtx, 403, { closeReason: "non_stream" });
      return withCors(
        jsonRpcResponse(id, { error: { code: -32003, message: `API key is not permitted to invoke MCP tool "${qualifiedName}"` } }, acceptsSse, sessionId),
        req,
        policy,
      );
    }

    const maxConcurrent = Math.max(1, Math.min(128, config.mcpGateway.maxConcurrentCalls ?? DEFAULT_MAX_CONCURRENT_MCP_CALLS));
    if (activeToolCalls >= maxConcurrent) {
      addFinalRequestLog(requestId, start, logCtx, 429, { closeReason: "non_stream" });
      return withCors(
        jsonRpcResponse(id, { error: { code: -32004, message: "MCP gateway concurrency limit reached" } }, acceptsSse, sessionId),
        req,
        policy,
      );
    }

    logCtx.model = qualifiedName;
    logCtx.provider = `mcp:${serverName}`;
    activeToolCalls += 1;
    try {
      const client = await getOrConnectClient(serverName, srvCfg);
      const args = callParams?.arguments && typeof callParams.arguments === "object" && !Array.isArray(callParams.arguments)
        ? callParams.arguments as Record<string, unknown>
        : {};
      const rawResult = await client.callTool(
        { name: rawToolName, arguments: args },
        { timeout: Math.min(srvCfg.timeoutMs ?? DEFAULT_MCP_TOOL_TIMEOUT_MS, MAX_MCP_TOOL_TIMEOUT_MS), signal: req.signal },
      );
      const sanitized = sanitizeMcpToolResult(rawResult, config, req);
      if (sanitized.blocked) {
        logCtx.errorCode = "outbound_secret_blocked";
      }
      addFinalRequestLog(requestId, start, logCtx, 200, { terminalStatus: "completed", closeReason: "non_stream" });
      return withCors(jsonRpcResponse(id, { result: sanitized.result }, acceptsSse, sessionId), req, policy);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "MCP tool call failed";
      const code = err instanceof McpError ? err.code : ErrorCode.InternalError;
      logCtx.errorCode = "mcp_tool_error";
      addFinalRequestLog(requestId, start, logCtx, 502, { terminalStatus: "failed", closeReason: "non_stream" });
      return withCors(jsonRpcResponse(id, { error: { code, message: msg } }, acceptsSse, sessionId), req, policy);
    } finally {
      activeToolCalls = Math.max(0, activeToolCalls - 1);
    }
  }

  addFinalRequestLog(requestId, start, logCtx, 404, { closeReason: "non_stream" });
  return withCors(
    jsonRpcResponse(id, { error: { code: ErrorCode.MethodNotFound, message: `Method "${method}" is not supported` } }, acceptsSse, sessionId),
    req,
    policy,
  );
}
