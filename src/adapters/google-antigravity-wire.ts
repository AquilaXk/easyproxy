import { createHash, randomBytes } from "node:crypto";
import type { EpxContentPart, EpxParsedRequest } from "../types";
import { antigravityCliUserAgent, antigravityUserAgent } from "./client-fingerprint";

export const ANTIGRAVITY_REQUEST_UA = antigravityUserAgent();
export const ANTIGRAVITY_CLI_REQUEST_UA = antigravityCliUserAgent();
export const ANTIGRAVITY_DISCOVERY_UA = ANTIGRAVITY_CLI_REQUEST_UA;

const CLI_UA_WIRE_MODEL_RE = /^gemini-4-[a-z][a-z0-9]*(?:-(?:low|medium|high|xhigh))?$/;
const FOREIGN_TOOL_CALL_ID_PREFIX_RE = /^(?:fc|ctc|tsc|call|msg|rs|resp|reasoning|item|ws|toolu|tool|func|function)[-_]/i;
const OPAQUE_BASE64_SIGNATURE_RE = /^[A-Za-z0-9+/_=-]+$/;
const VALIDATOR_SENTINEL_TOKENS = new Set([
  "skip_thought_signature_validator",
  "context_engineering_is_the_way_to_go",
]);
const MIN_THOUGHT_SIGNATURE_LENGTH = 16;

export type AntigravitySessionAnchor = "parent-and-own" | "parent-only" | "text" | "none";

interface ResolvedSessionAnchor {
  anchor: AntigravitySessionAnchor;
  seed?: string;
}

interface WireContentPart {
  thought?: boolean;
  thoughtSignature?: string;
  thought_signature?: string;
  [key: string]: unknown;
}

interface WireContentTurn {
  role?: string;
  parts?: WireContentPart[];
  [key: string]: unknown;
}

/**
 * Selects the Cloud Code Assist User-Agent required by the target wire model family
 * (`gemini-4-*` codenames use the CLI fingerprint; other IDE-hosted models use the IDE fingerprint).
 */
export function antigravityUserAgentForWireModel(wireModelId: string, hostPlatform?: string): string {
  const requiresCliFingerprint = CLI_UA_WIRE_MODEL_RE.test(wireModelId);
  if (hostPlatform !== undefined) {
    return requiresCliFingerprint
      ? antigravityCliUserAgent(undefined, undefined, hostPlatform)
      : antigravityUserAgent(undefined, undefined, hostPlatform);
  }
  return requiresCliFingerprint ? ANTIGRAVITY_CLI_REQUEST_UA : ANTIGRAVITY_REQUEST_UA;
}

/** Model discovery (`:fetchAvailableModels`) always advertises the CLI fingerprint. */
export function antigravityDiscoveryUserAgent(hostPlatform?: string): string {
  return hostPlatform !== undefined
    ? antigravityCliUserAgent(undefined, undefined, hostPlatform)
    : ANTIGRAVITY_DISCOVERY_UA;
}

/**
 * Validates that a signature string represents an authentic upstream Gemini continuity blob rather
 * than a synthetic validator-bypass sentinel or a foreign Responses/Anthropic tool-call identifier.
 */
export function isLikelyRealThoughtSignature(sig: string | undefined): boolean {
  if (typeof sig !== "string" || sig.length < MIN_THOUGHT_SIGNATURE_LENGTH) return false;
  if (VALIDATOR_SENTINEL_TOKENS.has(sig)) return false;
  if (FOREIGN_TOOL_CALL_ID_PREFIX_RE.test(sig)) return false;
  return OPAQUE_BASE64_SIGNATURE_RE.test(sig);
}

function extractLeadingUserText(parsed: EpxParsedRequest): string | undefined {
  for (const msg of parsed.context.messages) {
    if (msg.role !== "user") continue;
    if (typeof msg.content === "string") return msg.content;
    if (!Array.isArray(msg.content)) continue;
    for (const part of msg.content as EpxContentPart[]) {
      if ((part.type === "text" || part.type === "document") && typeof part.text === "string") {
        return part.text;
      }
    }
  }
  return undefined;
}

function resolveSessionAnchor(parsed: EpxParsedRequest): ResolvedSessionAnchor {
  const ownThreadId = parsed._codexOwnThreadId?.trim();
  const parentThreadId = parsed._clientThreadId?.trim();
  if (ownThreadId && parentThreadId) {
    return { anchor: "parent-and-own", seed: `codex-thread:${parentThreadId}\u0000${ownThreadId}` };
  }
  if (parentThreadId) {
    return { anchor: "parent-only", seed: `codex-thread:${parentThreadId}` };
  }
  const leadingText = extractLeadingUserText(parsed);
  if (leadingText) {
    return { anchor: "text", seed: leadingText };
  }
  return { anchor: "none" };
}

function resolveAccountScope(parsed: EpxParsedRequest, explicitScope?: string): string {
  const replayScope = parsed._reasoningReplayScope?.current;
  const durable = replayScope?.credentialDurableIdentity?.trim();
  if (durable) return durable;
  const runtime = replayScope?.credentialIdentity?.trim();
  if (runtime) return runtime;
  return explicitScope?.trim() ?? "";
}

/**
 * Derives the stable Cloud Code Assist opaque `sessionId` wire token (`-<63-bit-hash>`) from thread
 * headers when present or opening user message text otherwise, falling back to a random token.
 */
export function antigravitySessionId(parsed: EpxParsedRequest, accountScope?: string): string {
  const { seed } = resolveSessionAnchor(parsed);
  if (!seed) {
    const rand63 = randomBytes(8).readBigUInt64BE(0) & 0x7fff_ffff_ffff_ffffn;
    return `-${rand63.toString()}`;
  }
  const scope = resolveAccountScope(parsed, accountScope);
  const preimage = scope.length > 0 ? `acct:${scope}\0${seed}` : seed;
  const hashBytes = createHash("sha256").update(preimage, "utf8").digest();
  const signedInt63 = hashBytes.readBigUInt64BE(0) & 0x7fff_ffff_ffff_ffffn;
  return `-${signedInt63.toString()}`;
}

/** Reports which stability anchor class produced the session id without exposing the digest. */
export function antigravitySessionAnchor(parsed: EpxParsedRequest): AntigravitySessionAnchor {
  return resolveSessionAnchor(parsed).anchor;
}

function partCarriesSignature(part: WireContentPart): boolean {
  return (typeof part.thoughtSignature === "string" && part.thoughtSignature.length > 0)
    || (typeof part.thought_signature === "string" && part.thought_signature.length > 0);
}

/**
 * Sanitizes Claude-on-Antigravity turn contents in place: drops unsigned `thought` blocks on model
 * turns and strips residual signature properties from non-model turns.
 */
export function sanitizeAntigravityClaudeSignatures(contents: unknown[]): unknown[] {
  if (!Array.isArray(contents)) return contents;
  for (const rawTurn of contents as WireContentTurn[]) {
    if (!rawTurn || typeof rawTurn !== "object" || !Array.isArray(rawTurn.parts)) continue;
    if (rawTurn.role === "model") {
      rawTurn.parts = rawTurn.parts.filter(part => !(part && part.thought === true && !partCarriesSignature(part)));
    } else {
      for (const part of rawTurn.parts) {
        if (!part || typeof part !== "object") continue;
        delete part.thoughtSignature;
        delete part.thought_signature;
      }
    }
  }
  return contents;
}
