import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { atomicWriteFileAsync, getConfigDir, type AtomicWriteAsyncTestSeam } from "../config";
import { enforceAppOwnedMemoryBudget } from "../lib/app-owned-memory";

/**
 * Gemini & Vertex `thoughtSignature` reasoning-replay ledger.
 *
 * Interleaved-thinking responses emit opaque `thoughtSignature` tokens on standalone thought parts
 * or functionCall parts; subsequent turns must echo those signatures back on matching
 * `functionCall` entries to satisfy upstream validation. Claude-on-Antigravity turns instead use
 * inline turn sanitization in `google-antigravity-wire.ts`.
 */

const MIN_SIGNATURE_CHARS = 16;
const MAX_SIGNATURES_PER_CALL = 32;
const ENTRY_TTL_MS = 60 * 60 * 1000;
const EVICTION_BATCH_SIZE = 128;
const DEFAULT_MAX_CALLS_PER_SESSION = 256;
const DEFAULT_MAX_SIGNATURE_BYTES = 64 * 1024;
const SESSION_KEY_OVERHEAD_BYTES = 64;
const LAZY_SWEEP_INTERVAL_MS = 30_000;

export const ANTIGRAVITY_REPLAY_MAX_ENTRIES = 10_240;
export const ANTIGRAVITY_REPLAY_MAX_BYTES_PER_SESSION = 2 * 1024 * 1024;
export const ANTIGRAVITY_REPLAY_MAX_TOTAL_BYTES = 64 * 1024 * 1024;

export const THOUGHT_SIGNATURE_BYPASS = "skip_thought_signature_validator";
export const THOUGHT_SIGNATURE_CONTEXT_BYPASS = "context_engineering_is_the_way_to_go";

const SNAPSHOT_FILENAME = "antigravity-replay.json";
const SNAPSHOT_SCHEMA_VERSION = 1;
const SNAPSHOT_DEBOUNCE_MS = 2_000;
const SNAPSHOT_FLUSH_MAX_ROUNDS = 8;
const SNAPSHOT_DEFAULT_WRITE_CAP_BYTES = 24 * 1024 * 1024;
const SNAPSHOT_READ_HARD_CAP_BYTES = 32 * 1024 * 1024;

const MAX_CANONICAL_ARG_BYTES = 64 * 1024;
const MAX_CANONICAL_DEPTH = 128;
const MAX_CANONICAL_OBJECT_KEYS = MAX_CANONICAL_ARG_BYTES / 4;
const ESCAPE_CHUNK_FLUSH_CHARS = 4096;
const HEX_SHA256_RE = /^[0-9a-f]{64}$/;
const GEMINI_WIRE_MODEL_RE = /^gemini[-.\d]/i;

const textEncoder = new TextEncoder();

export interface ReplayLimitsConfig {
  maxCallsPerSession: number;
  maxBytesPerSession: number;
  maxSignatureBytes: number;
}

interface StoredCallSignatures {
  signature: string;
  signatures?: string[];
  sizeBytes: number;
  touchedAtMs: number;
}

interface StoredSessionLedger {
  byCall: Map<string, StoredCallSignatures>;
  bytes: number;
  expiresAtMs: number;
  oldestAtMs: number | null;
  lastActiveAtMs: number;
}

const DEFAULT_LIMITS: ReplayLimitsConfig = {
  maxCallsPerSession: DEFAULT_MAX_CALLS_PER_SESSION,
  maxBytesPerSession: ANTIGRAVITY_REPLAY_MAX_BYTES_PER_SESSION,
  maxSignatureBytes: DEFAULT_MAX_SIGNATURE_BYTES,
};

const sessionLedgers = new Map<string, StoredSessionLedger>();
let activeLimits: ReplayLimitsConfig = { ...DEFAULT_LIMITS };
let retainedBytes = 0;
let oldestCandidateKey: string | undefined;
let oldestCandidateAtMs: number | null = null;
let lastLazySweepAtMs = Number.NEGATIVE_INFINITY;

let snapshotLoaded = false;
let snapshotLoadTrimmed = false;
let snapshotTimer: ReturnType<typeof setTimeout> | null = null;
let snapshotWriteGate: Promise<void> = Promise.resolve();
let mutationEpoch = 0;
let persistedEpoch = 0;
let writeSeamOverride: AtomicWriteAsyncTestSeam | undefined;
let snapshotWriteCapBytes = SNAPSHOT_DEFAULT_WRITE_CAP_BYTES;

let canonicalScanUnits = 0;

class CanonicalOverflowSignal extends Error {
  constructor() {
    super("canonical overflow");
  }
}

function asObjectRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function snapshotFilePath(): string {
  return join(getConfigDir(), SNAPSHOT_FILENAME);
}

/**
 * Feeds raw UTF-16 code units prefixed by string length into SHA-256 so neither NUL characters
 * nor unpaired surrogates can cause key collisions across distinct tuples.
 */
function feedUtf16LengthPrefixed(hash: ReturnType<typeof createHash>, input: string): void {
  hash.update(String(input.length));
  hash.update("\0");
  const chunk = Buffer.allocUnsafe(8192);
  let pos = 0;
  for (let i = 0; i < input.length; i += 1) {
    chunk.writeUInt16LE(input.charCodeAt(i), pos);
    pos += 2;
    if (pos === chunk.length) {
      hash.update(chunk);
      pos = 0;
    }
  }
  if (pos > 0) {
    hash.update(chunk.subarray(0, pos));
  }
}

function deriveSessionKey(model: string, sessionId: string): string {
  const hash = createHash("sha256");
  feedUtf16LengthPrefixed(hash, model);
  feedUtf16LengthPrefixed(hash, sessionId);
  return hash.digest("hex");
}

function streamEscapedJsonString(str: string, emit: (piece: string) => void): void {
  emit('"');
  let chunk = "";
  for (const ch of str) {
    canonicalScanUnits += 1;
    const cp = ch.codePointAt(0)!;
    let encoded: string;
    if (ch === '"') encoded = '\\"';
    else if (ch === "\\") encoded = "\\\\";
    else if (ch === "\b") encoded = "\\b";
    else if (ch === "\f") encoded = "\\f";
    else if (ch === "\n") encoded = "\\n";
    else if (ch === "\r") encoded = "\\r";
    else if (ch === "\t") encoded = "\\t";
    else if (cp < 0x20 || (cp >= 0xd800 && cp <= 0xdfff)) {
      encoded = `\\u${cp.toString(16).padStart(4, "0")}`;
    } else {
      encoded = ch;
    }
    chunk += encoded;
    if (chunk.length >= ESCAPE_CHUNK_FLUSH_CHARS) {
      emit(chunk);
      chunk = "";
    }
  }
  if (chunk.length > 0) emit(chunk);
  emit('"');
}

function streamCanonicalValue(value: unknown, emit: (piece: string) => void, depth: number): void {
  canonicalScanUnits += 1;
  if (depth > MAX_CANONICAL_DEPTH) {
    throw new CanonicalOverflowSignal();
  }
  if (typeof value === "string") {
    streamEscapedJsonString(value, emit);
    return;
  }
  if (value === null || typeof value !== "object") {
    emit(JSON.stringify(value) ?? "null");
    return;
  }
  if (Array.isArray(value)) {
    emit("[");
    for (let i = 0; i < value.length; i += 1) {
      if (i > 0) emit(",");
      if (i in value) {
        streamCanonicalValue(value[i], emit, depth + 1);
      }
    }
    emit("]");
    return;
  }
  const record = value as Record<string, unknown>;
  const sortedKeys = Object.keys(record);
  if (sortedKeys.length > MAX_CANONICAL_OBJECT_KEYS) {
    throw new CanonicalOverflowSignal();
  }
  sortedKeys.sort();
  emit("{");
  for (let i = 0; i < sortedKeys.length; i += 1) {
    if (i > 0) emit(",");
    const k = sortedKeys[i]!;
    streamEscapedJsonString(k, emit);
    emit(":");
    streamCanonicalValue(record[k], emit, depth + 1);
  }
  emit("}");
}

function serializeCanonicalJsonBounded(value: unknown, maxBytes: number): string | null {
  let byteCount = 0;
  const pieces: string[] = [];
  const emit = (piece: string) => {
    byteCount += textEncoder.encode(piece).byteLength;
    if (byteCount > maxBytes) {
      throw new CanonicalOverflowSignal();
    }
    pieces.push(piece);
  };
  try {
    streamCanonicalValue(value, emit, 0);
  } catch (err) {
    if (err instanceof CanonicalOverflowSignal) return null;
    throw err;
  }
  return pieces.join("");
}

function deriveFunctionCallKey(name: unknown, args: unknown): string | undefined {
  if (typeof name !== "string" || name.length === 0) return undefined;
  let canonicalArgs: string | null;
  try {
    canonicalArgs = serializeCanonicalJsonBounded(args ?? {}, MAX_CANONICAL_ARG_BYTES);
  } catch {
    canonicalArgs = "";
  }
  if (canonicalArgs === null) return undefined;
  const hash = createHash("sha256");
  feedUtf16LengthPrefixed(hash, name);
  feedUtf16LengthPrefixed(hash, canonicalArgs);
  return hash.digest("hex");
}

function extractValidSignature(part: Record<string, unknown>): string | undefined {
  const topLevel = part.thoughtSignature ?? part.thought_signature;
  if (
    typeof topLevel === "string"
    && topLevel.length >= MIN_SIGNATURE_CHARS
    && topLevel !== THOUGHT_SIGNATURE_BYPASS
    && topLevel !== THOUGHT_SIGNATURE_CONTEXT_BYPASS
  ) {
    return topLevel;
  }
  const extra = asObjectRecord(part.extra_content);
  const google = asObjectRecord(extra?.google);
  const nested = google?.thought_signature;
  if (
    typeof nested === "string"
    && nested.length >= MIN_SIGNATURE_CHARS
    && nested !== THOUGHT_SIGNATURE_BYPASS
    && nested !== THOUGHT_SIGNATURE_CONTEXT_BYPASS
  ) {
    return nested;
  }
  return undefined;
}

function recomputeOldestCandidate(): void {
  oldestCandidateKey = undefined;
  oldestCandidateAtMs = null;
  for (const [sessionKey, ledger] of sessionLedgers) {
    if (ledger.oldestAtMs === null) continue;
    if (oldestCandidateAtMs === null || ledger.oldestAtMs < oldestCandidateAtMs) {
      oldestCandidateKey = sessionKey;
      oldestCandidateAtMs = ledger.oldestAtMs;
    }
  }
}

function updateOldestCandidateForSession(sessionKey: string, ledger: StoredSessionLedger): void {
  const firstEntry = ledger.byCall.values().next().value;
  ledger.oldestAtMs = firstEntry ? firstEntry.touchedAtMs : null;
  if (oldestCandidateKey === sessionKey) {
    recomputeOldestCandidate();
    return;
  }
  if (ledger.oldestAtMs !== null && (oldestCandidateAtMs === null || ledger.oldestAtMs < oldestCandidateAtMs)) {
    oldestCandidateKey = sessionKey;
    oldestCandidateAtMs = ledger.oldestAtMs;
  }
}

function removeSession(sessionKey: string): number {
  const ledger = sessionLedgers.get(sessionKey);
  if (!ledger) return 0;
  sessionLedgers.delete(sessionKey);
  retainedBytes -= ledger.bytes;
  if (oldestCandidateKey === sessionKey) {
    recomputeOldestCandidate();
  }
  return ledger.bytes;
}

function removeCall(ledger: StoredSessionLedger, callKey: string): number {
  const call = ledger.byCall.get(callKey);
  if (!call) return 0;
  ledger.byCall.delete(callKey);
  ledger.bytes -= call.sizeBytes;
  retainedBytes -= call.sizeBytes;
  return call.sizeBytes;
}

function trimSessionCalls(ledger: StoredSessionLedger): void {
  while (
    ledger.byCall.size > activeLimits.maxCallsPerSession
    || ledger.bytes > activeLimits.maxBytesPerSession
  ) {
    const oldestCallKey = ledger.byCall.keys().next().value;
    if (oldestCallKey === undefined) break;
    removeCall(ledger, oldestCallKey);
  }
}

function enforceGlobalLedgerCaps(): void {
  if (sessionLedgers.size > ANTIGRAVITY_REPLAY_MAX_ENTRIES) {
    const victimKeys = [...sessionLedgers.entries()]
      .sort((a, b) => a[1].expiresAtMs - b[1].expiresAtMs)
      .slice(0, EVICTION_BATCH_SIZE);
    for (const [k] of victimKeys) {
      removeSession(k);
    }
  }
  while (retainedBytes > ANTIGRAVITY_REPLAY_MAX_TOTAL_BYTES) {
    let minKey: string | undefined;
    let minExpires = Number.POSITIVE_INFINITY;
    for (const [k, ledger] of sessionLedgers) {
      if (ledger.expiresAtMs < minExpires) {
        minExpires = ledger.expiresAtMs;
        minKey = k;
      }
    }
    if (minKey === undefined) return;
    removeSession(minKey);
  }
}

function purgeExpiredSessions(nowMs: number): number {
  let removedCount = 0;
  for (const [sessionKey, ledger] of sessionLedgers) {
    if (ledger.expiresAtMs > nowMs) continue;
    removeSession(sessionKey);
    removedCount += 1;
  }
  if (removedCount > 0) {
    scheduleSnapshotPersist();
  }
  return removedCount;
}

function maybeSweepExpired(nowMs: number): void {
  if (nowMs - lastLazySweepAtMs < LAZY_SWEEP_INTERVAL_MS) return;
  lastLazySweepAtMs = nowMs;
  purgeExpiredSessions(nowMs);
}

function scheduleSnapshotPersist(): void {
  mutationEpoch += 1;
  if (snapshotTimer) return;
  snapshotTimer = setTimeout(() => {
    void writeSnapshotToDisk().catch(() => {
      console.warn("[antigravity] replay snapshot persist failed; cached signatures will not survive a restart");
    });
  }, SNAPSHOT_DEBOUNCE_MS);
  (snapshotTimer as { unref?: () => void }).unref?.();
}

async function writeSnapshotToDisk(): Promise<void> {
  if (snapshotTimer) {
    clearTimeout(snapshotTimer);
    snapshotTimer = null;
  }
  const priorGate = snapshotWriteGate;
  let releaseGate!: () => void;
  snapshotWriteGate = new Promise<void>(resolve => {
    releaseGate = resolve;
  });
  await priorGate;
  const targetEpoch = mutationEpoch;
  try {
    const docPrefix = `{"version":${JSON.stringify(SNAPSHOT_SCHEMA_VERSION)},"sessions":[`;
    const docSuffix = "]}";
    let byteLen = Buffer.byteLength(docPrefix, "utf8") + Buffer.byteLength(docSuffix, "utf8");
    const serializedRows: string[] = [];

    const orderedSessions = [...sessionLedgers.entries()].sort(
      (a, b) => b[1].lastActiveAtMs - a[1].lastActiveAtMs,
    );
    for (const [sessionKey, ledger] of orderedSessions) {
      const serializedCalls = [...ledger.byCall.entries()].map(([ck, entry]) => [
        ck,
        {
          signature: entry.signature,
          ...(entry.signatures && entry.signatures.length > 1 ? { signatures: entry.signatures } : {}),
          touchedAtMs: entry.touchedAtMs,
        },
      ]);
      const encodedRow = JSON.stringify([
        sessionKey,
        {
          byCall: serializedCalls,
          expiresAtMs: ledger.expiresAtMs,
          lastActiveAtMs: ledger.lastActiveAtMs,
        },
      ]);
      const delta = Buffer.byteLength(encodedRow, "utf8") + (serializedRows.length > 0 ? 1 : 0);
      if (byteLen + delta > snapshotWriteCapBytes) break;
      byteLen += delta;
      serializedRows.push(encodedRow);
    }

    serializedRows.reverse();
    const documentText = `${docPrefix}${serializedRows.join(",")}${docSuffix}`;
    if (Buffer.byteLength(documentText, "utf8") > snapshotWriteCapBytes) {
      throw new Error("Antigravity replay snapshot exceeded its configured byte cap.");
    }

    const filePath = snapshotFilePath();
    const dir = dirname(filePath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(dir, 0o700);
    } catch {
      // Non-POSIX filesystems ignore mode changes.
    }
    await atomicWriteFileAsync(filePath, documentText, undefined, writeSeamOverride);
    persistedEpoch = targetEpoch;
  } finally {
    releaseGate();
  }
}

function hydrateSnapshotEntry(sessionKey: string, rawEntry: unknown): void {
  if (!HEX_SHA256_RE.test(sessionKey)) return;
  const entryRec = asObjectRecord(rawEntry);
  if (!entryRec) return;
  if (typeof entryRec.expiresAtMs !== "number" || !Number.isFinite(entryRec.expiresAtMs)) return;
  if (entryRec.expiresAtMs <= Date.now()) {
    snapshotLoadTrimmed = true;
    return;
  }
  if (!Array.isArray(entryRec.byCall)) return;

  const byCall = new Map<string, StoredCallSignatures>();
  let totalBytes = SESSION_KEY_OVERHEAD_BYTES;

  for (const row of entryRec.byCall) {
    if (!Array.isArray(row) || row.length !== 2 || typeof row[0] !== "string") continue;
    const callKey = row[0];
    if (!HEX_SHA256_RE.test(callKey)) continue;
    const callRec = asObjectRecord(row[1]);
    if (!callRec) continue;
    if (typeof callRec.signature !== "string" || callRec.signature.length < MIN_SIGNATURE_CHARS) continue;
    if (typeof callRec.touchedAtMs !== "number" || !Number.isFinite(callRec.touchedAtMs)) continue;

    let sigs: string[] = [];
    if (Array.isArray(callRec.signatures)) {
      for (const candidate of callRec.signatures) {
        if (typeof candidate === "string" && candidate.length >= MIN_SIGNATURE_CHARS) {
          sigs.push(candidate);
        }
      }
    }
    if (sigs.length === 0) {
      sigs = [callRec.signature];
    } else if (!sigs.includes(callRec.signature)) {
      sigs.push(callRec.signature);
    }
    if (sigs.length > MAX_SIGNATURES_PER_CALL) {
      sigs = sigs.slice(-MAX_SIGNATURES_PER_CALL);
    }

    let sigByteTotal = 0;
    let oversized = false;
    for (const s of sigs) {
      const sBytes = textEncoder.encode(s).byteLength;
      if (sBytes > activeLimits.maxSignatureBytes) {
        oversized = true;
        break;
      }
      sigByteTotal += sBytes;
    }
    if (oversized) continue;

    const callBytes = textEncoder.encode(callKey).byteLength + sigByteTotal;
    if (callBytes > activeLimits.maxBytesPerSession) continue;

    if (byCall.has(callKey)) {
      snapshotLoadTrimmed = true;
      continue;
    }

    byCall.set(callKey, {
      signature: callRec.signature,
      signatures: sigs,
      sizeBytes: callBytes,
      touchedAtMs: callRec.touchedAtMs,
    });
    totalBytes += callBytes;
  }

  if (byCall.size === 0) {
    snapshotLoadTrimmed = true;
    return;
  }

  const lastActiveAtMs = typeof entryRec.lastActiveAtMs === "number" && Number.isFinite(entryRec.lastActiveAtMs)
    ? entryRec.lastActiveAtMs
    : entryRec.expiresAtMs;
  const ledger: StoredSessionLedger = {
    byCall,
    bytes: totalBytes,
    expiresAtMs: entryRec.expiresAtMs,
    oldestAtMs: null,
    lastActiveAtMs,
  };
  const loadedCount = byCall.size;
  sessionLedgers.set(sessionKey, ledger);
  retainedBytes += ledger.bytes;
  trimSessionCalls(ledger);
  if (ledger.byCall.size < loadedCount) snapshotLoadTrimmed = true;
  if (ledger.byCall.size === 0) {
    removeSession(sessionKey);
    return;
  }
  updateOldestCandidateForSession(sessionKey, ledger);
}

function ensureSnapshotLoaded(): void {
  if (snapshotLoaded) return;
  snapshotLoaded = true;
  snapshotLoadTrimmed = false;

  try {
    const filePath = snapshotFilePath();
    if (!existsSync(filePath)) return;
    const stats = statSync(filePath);
    if (!stats.isFile() || stats.size > SNAPSHOT_READ_HARD_CAP_BYTES) return;
    const raw = JSON.parse(readFileSync(filePath, "utf8")) as { version?: unknown; sessions?: unknown };
    if (raw.version !== SNAPSHOT_SCHEMA_VERSION || !Array.isArray(raw.sessions)) return;
    for (const pair of raw.sessions) {
      if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string") continue;
      hydrateSnapshotEntry(pair[0], pair[1]);
    }
  } catch {
    // Corrupt or unreadable snapshot resets to an empty cache.
  }

  const beforeGlobalCap = sessionLedgers.size;
  enforceGlobalLedgerCaps();
  if (sessionLedgers.size < beforeGlobalCap) snapshotLoadTrimmed = true;
  if (snapshotLoadTrimmed) scheduleSnapshotPersist();
  enforceAppOwnedMemoryBudget();
}

export async function flushAntigravityReplay(): Promise<void> {
  for (let round = 0; round < SNAPSHOT_FLUSH_MAX_ROUNDS; round += 1) {
    if (snapshotTimer || mutationEpoch > persistedEpoch) {
      await writeSnapshotToDisk();
    }
    await snapshotWriteGate;
    if (mutationEpoch === persistedEpoch && snapshotTimer === null) return;
  }
  throw new Error("Antigravity replay snapshot flush did not converge.");
}

export function sweepExpiredAntigravityReplay(now = Date.now()): number {
  return purgeExpiredSessions(now);
}

/** True for non-Claude models that participate in Cloud Code Assist / Vertex signature replay. */
export function antigravityUsesReplayCache(model: string): boolean {
  return !/claude/i.test(model);
}

/**
 * True when the target wire model speaks Gemini tool-calling semantics that require a
 * `thoughtSignature` (or validator-bypass sentinel) on the first `functionCall` of each model turn.
 */
export function antigravitySupportsThoughtSignatureSentinel(model: string): boolean {
  const afterTransport = model.slice(model.lastIndexOf(":") + 1);
  const wireModel = afterTransport.slice(afterTransport.lastIndexOf("/") + 1);
  return GEMINI_WIRE_MODEL_RE.test(wireModel);
}

/**
 * Ensures the first `functionCall` of every Gemini model turn carries a valid `thoughtSignature`,
 * filling in `THOUGHT_SIGNATURE_BYPASS` only when replay and upstream metadata both left it blank.
 */
export function applyAntigravityThoughtSignatureFallback(model: string, contents: unknown[]): unknown[] {
  if (!antigravitySupportsThoughtSignatureSentinel(model) || !Array.isArray(contents)) {
    return contents;
  }
  for (const rawTurn of contents) {
    const turn = asObjectRecord(rawTurn);
    if (!turn || turn.role !== "model" || !Array.isArray(turn.parts)) continue;
    for (const rawPart of turn.parts) {
      const part = asObjectRecord(rawPart);
      if (!part || !part.functionCall) continue;
      if (!extractValidSignature(part)) {
        part.thoughtSignature = THOUGHT_SIGNATURE_BYPASS;
      }
      break;
    }
  }
  return contents;
}

/**
 * Observes `candidates[0].content.parts` from an upstream response chunk and records emitted
 * `thoughtSignature` values keyed by `(model, sessionId)` and canonical `functionCall` identity.
 */
export function observeAntigravityReplay(
  model: string,
  sessionId: string,
  parts: unknown[],
  carriedThoughtSig?: string,
): string | undefined {
  if (!antigravityUsesReplayCache(model) || !Array.isArray(parts) || parts.length === 0) {
    return carriedThoughtSig;
  }

  ensureSnapshotLoaded();
  const now = Date.now();
  maybeSweepExpired(now);

  const sessionKey = deriveSessionKey(model, sessionId);
  let existing = sessionLedgers.get(sessionKey);
  if (existing && existing.expiresAtMs > 0 && existing.expiresAtMs <= now) {
    removeSession(sessionKey);
    scheduleSnapshotPersist();
    existing = undefined;
  }
  const ledger: StoredSessionLedger = existing ?? {
    byCall: new Map<string, StoredCallSignatures>(),
    bytes: SESSION_KEY_OVERHEAD_BYTES,
    expiresAtMs: 0,
    oldestAtMs: null,
    lastActiveAtMs: 0,
  };

  let modified = false;
  let pendingThoughtSig = carriedThoughtSig;

  for (const rawPart of parts) {
    const part = asObjectRecord(rawPart);
    if (!part) continue;
    const extracted = extractValidSignature(part);
    const fc = asObjectRecord(part.functionCall);
    if (!fc) {
      if (extracted && part.thought === true) {
        pendingThoughtSig = extracted;
      }
      continue;
    }

    const effectiveSig = extracted ?? pendingThoughtSig;
    if (!effectiveSig) continue;

    const callKey = deriveFunctionCallKey(fc.name, fc.args);
    if (!callKey) continue;
    if (textEncoder.encode(effectiveSig).byteLength > activeLimits.maxSignatureBytes) continue;

    const existingCall = ledger.byCall.get(callKey);
    const sigHistory = existingCall
      ? (existingCall.signatures && existingCall.signatures.length > 0
        ? [...existingCall.signatures]
        : [existingCall.signature])
      : [];

    if (!sigHistory.includes(effectiveSig)) {
      if (sigHistory.length >= MAX_SIGNATURES_PER_CALL) {
        sigHistory.shift();
      }
      sigHistory.push(effectiveSig);
    }

    let sigBytes = 0;
    for (const s of sigHistory) {
      sigBytes += textEncoder.encode(s).byteLength;
    }
    const callTotalBytes = textEncoder.encode(callKey).byteLength + sigBytes;
    if (callTotalBytes > activeLimits.maxBytesPerSession) continue;

    removeCall(ledger, callKey);
    ledger.byCall.set(callKey, {
      signature: effectiveSig,
      signatures: sigHistory,
      sizeBytes: callTotalBytes,
      touchedAtMs: now,
    });
    ledger.bytes += callTotalBytes;
    retainedBytes += callTotalBytes;
    modified = true;
  }

  if (!modified) {
    return pendingThoughtSig;
  }

  if (!existing) {
    retainedBytes += SESSION_KEY_OVERHEAD_BYTES;
  }
  trimSessionCalls(ledger);
  if (ledger.byCall.size === 0) {
    if (existing) {
      removeSession(sessionKey);
      scheduleSnapshotPersist();
    } else {
      retainedBytes -= SESSION_KEY_OVERHEAD_BYTES;
    }
    return pendingThoughtSig;
  }

  ledger.expiresAtMs = now + ENTRY_TTL_MS;
  ledger.lastActiveAtMs = now;
  sessionLedgers.set(sessionKey, ledger);
  updateOldestCandidateForSession(sessionKey, ledger);
  enforceGlobalLedgerCaps();
  enforceAppOwnedMemoryBudget();
  scheduleSnapshotPersist();
  return pendingThoughtSig;
}

function lookupFreeformInputCall(
  ledger: StoredSessionLedger,
  name: unknown,
  args: Record<string, unknown>,
): { callKey: string; call: StoredCallSignatures } | undefined {
  if (typeof name !== "string" || typeof args.input !== "string") return undefined;
  const trimmed = args.input.trim();
  if (trimmed.length > MAX_CANONICAL_ARG_BYTES) return undefined;
  if (textEncoder.encode(trimmed).byteLength > MAX_CANONICAL_ARG_BYTES) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    const parsedObj = asObjectRecord(parsed);
    if (!parsedObj) return undefined;
    const altKey = deriveFunctionCallKey(name, parsedObj);
    if (!altKey) return undefined;
    const found = ledger.byCall.get(altKey);
    return found ? { callKey: altKey, call: found } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Re-attaches cached `thoughtSignature` values onto outgoing `request.contents` across all model
 * turns from newest occurrence backwards so compacted histories keep chronological alignment.
 */
export function applyAntigravityReplay(model: string, sessionId: string, contents: unknown[]): unknown[] {
  if (!antigravityUsesReplayCache(model) || !Array.isArray(contents)) {
    return contents;
  }

  ensureSnapshotLoaded();
  const now = Date.now();
  maybeSweepExpired(now);

  const sessionKey = deriveSessionKey(model, sessionId);
  const ledger = sessionLedgers.get(sessionKey);
  if (!ledger) return contents;
  if (ledger.expiresAtMs > 0 && ledger.expiresAtMs <= now) {
    removeSession(sessionKey);
    scheduleSnapshotPersist();
    return contents;
  }

  let modified = false;
  const reverseCounts = new Map<string, number>();

  for (let turnIdx = contents.length - 1; turnIdx >= 0; turnIdx -= 1) {
    const turn = asObjectRecord(contents[turnIdx]);
    if (!turn || turn.role !== "model" || !Array.isArray(turn.parts)) continue;

    for (let partIdx = turn.parts.length - 1; partIdx >= 0; partIdx -= 1) {
      const part = asObjectRecord(turn.parts[partIdx]);
      if (!part) continue;
      const fc = asObjectRecord(part.functionCall);
      if (!fc) continue;

      let matchedKey = deriveFunctionCallKey(fc.name, fc.args);
      let call = matchedKey ? ledger.byCall.get(matchedKey) : undefined;

      if (!call) {
        const argsObj = asObjectRecord(fc.args);
        if (argsObj) {
          const alt = lookupFreeformInputCall(ledger, fc.name, argsObj);
          if (alt) {
            matchedKey = alt.callKey;
            call = alt.call;
          }
        }
      }

      if (!matchedKey) {
        continue;
      }

      const reverseIdx = reverseCounts.get(matchedKey) ?? 0;
      reverseCounts.set(matchedKey, reverseIdx + 1);

      if (part.thoughtSignature !== undefined || part.thought_signature !== undefined) {
        continue;
      }
      if (!call) continue;

      const sigList = call.signatures && call.signatures.length > 0 ? call.signatures : [call.signature];
      const chosen = reverseIdx < sigList.length
        ? sigList[sigList.length - 1 - reverseIdx]
        : (sigList[sigList.length - 1] ?? call.signature);
      part.thoughtSignature = chosen;

      ledger.byCall.delete(matchedKey);
      ledger.byCall.set(matchedKey, { ...call, touchedAtMs: now });
      modified = true;
    }
  }

  if (modified) {
    ledger.lastActiveAtMs = now;
    updateOldestCandidateForSession(sessionKey, ledger);
    scheduleSnapshotPersist();
  }
  return contents;
}

export function clearAntigravityReplay(model: string, sessionId: string): void {
  ensureSnapshotLoaded();
  if (removeSession(deriveSessionKey(model, sessionId)) > 0) {
    scheduleSnapshotPersist();
  }
}

export function antigravityReplayMetrics(): {
  sessions: number;
  calls: number;
  totalBytes: number;
  largestSessionBytes: number;
} {
  ensureSnapshotLoaded();
  let calls = 0;
  let largestSessionBytes = 0;
  for (const ledger of sessionLedgers.values()) {
    calls += ledger.byCall.size;
    if (ledger.bytes > largestSessionBytes) {
      largestSessionBytes = ledger.bytes;
    }
  }
  return {
    sessions: sessionLedgers.size,
    calls,
    totalBytes: retainedBytes,
    largestSessionBytes,
  };
}

export function antigravityReplayRetainedStoreSnapshot(): {
  count: number;
  bytes: number;
  evictableBytes: number;
  pinnedBytes: number;
  oldestAt: number | null;
} {
  ensureSnapshotLoaded();
  return {
    count: sessionLedgers.size,
    bytes: retainedBytes,
    evictableBytes: retainedBytes,
    pinnedBytes: 0,
    oldestAt: oldestCandidateAtMs,
  };
}

export function evictOldestAntigravityReplayForBudget(): number {
  ensureSnapshotLoaded();
  const evicted = oldestCandidateKey === undefined ? 0 : removeSession(oldestCandidateKey);
  if (evicted > 0) scheduleSnapshotPersist();
  return evicted;
}

export function canonicalScanUnitsForTestsValue(): number {
  return canonicalScanUnits;
}

export function resetCanonicalScanUnitsForTests(): void {
  canonicalScanUnits = 0;
}

export function antigravityReplayKeyForTests(model: string, sessionId: string): string {
  return deriveSessionKey(model, sessionId);
}

export function antigravityFunctionCallKeyForTests(name: unknown, args: unknown): string | undefined {
  return deriveFunctionCallKey(name, args);
}

export function antigravityCanonicalJsonBoundedForTests(value: unknown, maxBytes: number): string | null {
  return serializeCanonicalJsonBounded(value, maxBytes);
}

export function antigravityReplaySessionKeysForTests(): string[] {
  return [...sessionLedgers.keys()];
}

export function setAntigravityReplayLimitsForTests(limits?: Partial<ReplayLimitsConfig>): void {
  __resetAntigravityReplayCache();
  activeLimits = limits ? { ...DEFAULT_LIMITS, ...limits } : { ...DEFAULT_LIMITS };
}

export function setAntigravityReplayWriteSeamForTests(seam: AtomicWriteAsyncTestSeam | undefined): void {
  writeSeamOverride = seam;
}

export function setAntigravityReplaySnapshotMaxBytesForTests(maxBytes: number): void {
  snapshotWriteCapBytes = maxBytes;
}

export function __resetAntigravityReplayCache(): void {
  if (snapshotTimer) {
    clearTimeout(snapshotTimer);
    snapshotTimer = null;
  }
  snapshotLoaded = false;
  snapshotLoadTrimmed = false;
  lastLazySweepAtMs = Number.NEGATIVE_INFINITY;
  sessionLedgers.clear();
  retainedBytes = 0;
  oldestCandidateKey = undefined;
  oldestCandidateAtMs = null;
  mutationEpoch = 0;
  persistedEpoch = 0;
  writeSeamOverride = undefined;
  snapshotWriteCapBytes = SNAPSHOT_DEFAULT_WRITE_CAP_BYTES;
}
