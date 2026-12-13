export interface EpxMcpUpstreamServerConfig {
  /** Transport: local stdio child process or Streamable HTTP MCP endpoint. */
  transport: "stdio" | "http";
  /** For stdio: executable path/name (argv[0]). Never a shell string. */
  command?: string;
  /** For stdio: explicit argv arguments. */
  args?: string[];
  /** Optional explicit env overrides for stdio child process. */
  env?: Record<string, string>;
  /** For http: Streamable HTTP MCP endpoint URL. */
  url?: string;
  /** For http: optional static headers. */
  headers?: Record<string, string>;
  /** For http: permit loopback/private network destinations (default false, SSRF-guarded). */
  allowPrivateNetwork?: boolean;
  /** Per-tool call timeout in ms. Default 30000; range 1000..120000. */
  timeoutMs?: number;
  /** Disable this upstream server without removing its config. */
  disabled?: boolean;
  /** Marks server tools as external-account actions subject to CLI_CONSENT.md (refused for automated agents). */
  requiresUserConsent?: boolean;
}

/**
 * Opt-in built-in local MCP gateway (`/mcp`, Streamable HTTP + SSE).
 * Multiplexes configured upstream MCP servers behind virtual-key `allowedMcpTools` whitelists,
 * outbound secret guard, tool-output compression, and OTLP/usage telemetry.
 */
export interface EpxMcpGatewayConfig {
  /** Master opt-in switch. Default false. */
  enabled?: boolean;
  /** Named upstream MCP servers exposed under `<serverName>__<toolName>`. */
  servers?: Record<string, EpxMcpUpstreamServerConfig>;
  /** Max concurrent in-flight MCP tool calls. Default 16; range 1..128. */
  maxConcurrentCalls?: number;
}
