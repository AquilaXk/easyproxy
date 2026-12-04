/**
 * First-party client fingerprints.
 *
 * Routed OAuth providers reject — or quietly flag — requests whose header signature doesn't match
 * the real first-party client that minted the token. Sending a valid OAuth token with an empty
 * header set is a non-first-party signature. These constants mirror the headers the real Claude
 * Code CLI sends, so the proxy's request fingerprint matches the credential.
 *
 * Pinned versions live HERE (single source) so they're trivial to bump. Values that need a
 * cryptographic billing signature (Claude cch) are intentionally NOT modeled — those are brittle
 * and a wrong guess does more harm than the gap.
 */
import { createHash } from "node:crypto";
import {
  CLAUDE_CLI_RUNTIME_VERSION,
  CLAUDE_CLI_SDK_PACKAGE_VERSION,
} from "../providers/claude-cli-identity";

export function stainlessOsName(platform: string = process.platform): string {
  switch (platform.toLowerCase()) {
    case "darwin":
      return "MacOS";
    case "linux":
      return "Linux";
    case "win32":
      return "Windows";
    case "freebsd":
      return "FreeBSD";
    case "openbsd":
      return "OpenBSD";
    default:
      return platform ? `Other:${platform}` : "Unknown";
  }
}

export function stainlessArchName(arch: string = process.arch): string {
  if (arch === "x64" || arch === "x86_64") return "x64";
  if (arch === "arm64" || arch === "aarch64") return "arm64";
  if (arch === "arm") return "arm";
  if (arch === "ia32" || arch === "x32") return "x32";
  return arch ? `other:${arch}` : "unknown";
}

// ── Claude Code CLI (matches Claude Code 2.1.321 / @anthropic-ai/sdk 0.128.0) ──
export const CLAUDE_CODE_HEADERS: Record<string, string> = {
  "X-App": "cli",
  "anthropic-dangerous-direct-browser-access": "true",
  "X-Stainless-Retry-Count": "0",
  "X-Stainless-Runtime": "node",
  "X-Stainless-Lang": "js",
  "X-Stainless-Timeout": "600",
  "X-Stainless-Arch": stainlessArchName(),
  "X-Stainless-OS": stainlessOsName(),
  "X-Stainless-Package-Version": CLAUDE_CLI_SDK_PACKAGE_VERSION,
  "X-Stainless-Runtime-Version": CLAUDE_CLI_RUNTIME_VERSION,
};

/**
 * Stable per-credential session id, matching Claude Code's `X-Claude-Code-Session-Id`. Real Claude
 * Code keeps one session id per CLI session; we derive a deterministic UUIDv4-shaped id from the
 * OAuth token and optional conversation key so concurrent conversations do not collide while turns
 * within a conversation stay stable without persisting state. The token
 * itself never leaves this function (only its hash drives the id).
 */
export function claudeCodeSessionId(token: string | undefined, sessionKey?: string | null): string {
  const seed = token && token.length > 0 ? token : "easyproxy-anon";
  const conv = typeof sessionKey === "string" ? sessionKey.trim() : "";
  const input = conv ? `claude-code-session:${seed}:conv:${conv}` : `claude-code-session:${seed}`;
  const h = createHash("sha256").update(input, "utf8").digest("hex");
  // Shape the hash into a v4-looking UUID (version nibble 4, variant nibble 8-b).
  const variant = ((parseInt(h[16], 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
