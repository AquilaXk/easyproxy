import { createHash, randomBytes } from "node:crypto";
import type { EpxContentPart, EpxParsedRequest } from "../types";

const FOREIGN_TOOL_CALL_ID_PREFIX_RE = /^(?:fc|ctc|tsc|call|msg|rs|resp|reasoning|item|ws|toolu|tool|func|function)[-_]/i;
const OPAQUE_BASE64_SIGNATURE_RE = /^[A-Za-z0-9+/_=-]+$/;
const VALIDATOR_SENTINEL_TOKENS = new Set([
  "skip_thought_signature_validator",
  "context_engineering_is_the_way_to_go",
]);
const MIN_THOUGHT_SIGNATURE_LENGTH = 16;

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

function resolveSessionSeed(parsed: EpxParsedRequest): string | undefined {
  const ownThreadId = parsed._codexOwnThreadId?.trim();
  const parentThreadId = parsed._clientThreadId?.trim();
  if (ownThreadId && parentThreadId) return `codex-thread:${parentThreadId}\u0000${ownThreadId}`;
  if (parentThreadId) return `codex-thread:${parentThreadId}`;
  return extractLeadingUserText(parsed) || undefined;
}

function resolveAccountScope(parsed: EpxParsedRequest): string {
  const replayScope = parsed._reasoningReplayScope?.current;
  const durable = replayScope?.credentialDurableIdentity?.trim();
  if (durable) return durable;
  return replayScope?.credentialIdentity?.trim() ?? "";
}

/**
 * Derives the stable opaque replay session token (`-<63-bit-hash>`) from thread headers when
 * present or opening user message text otherwise, falling back to a random token.
 */
export function googleSessionId(parsed: EpxParsedRequest): string {
  const seed = resolveSessionSeed(parsed);
  if (!seed) {
    const rand63 = randomBytes(8).readBigUInt64BE(0) & 0x7fff_ffff_ffff_ffffn;
    return `-${rand63.toString()}`;
  }
  const scope = resolveAccountScope(parsed);
  const preimage = scope.length > 0 ? `acct:${scope}\0${seed}` : seed;
  const hashBytes = createHash("sha256").update(preimage, "utf8").digest();
  const signedInt63 = hashBytes.readBigUInt64BE(0) & 0x7fff_ffff_ffff_ffffn;
  return `-${signedInt63.toString()}`;
}
