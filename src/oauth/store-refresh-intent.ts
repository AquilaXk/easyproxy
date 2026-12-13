import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { atomicWriteFile, getConfigDir, hardenConfigDir, hardenExistingSecret, withConfigMutationLockSync } from "../config";
import { atomicWriteFileNoFollowUnclaimed } from "../config/atomic-write";
import { assertNotRealHomeUnderTest } from "../lib/test-home-guard";
import {
  errorCode,
  getAuthRefreshIntentLockPath,
  sameSnapshot,
  snapshot,
  type LockSnapshot,
} from "./file-lock";
import type { OAuthCredentials, ProviderAccount } from "./types";

export { getAuthRefreshIntentLockPath };
export function getAuthRefreshIntentPath(provider: string, accountId: string): string {
  return `${getAuthRefreshIntentLockPath(provider, accountId)}.json`;
}
export type OAuthRefreshIntentCleanupPending = "pre-dispatch" | "definitive-rejection";
export interface OAuthRefreshIntent {
  version: 1;
  provider: string;
  accountId: string;
  generation: string;
  createdAt: number;
  attemptId?: string;
  flightId?: string;
  staleOwner?: true;
  uncertain?: true;
  cleanupPending?: OAuthRefreshIntentCleanupPending;
}

export class OAuthRefreshIntentIOError extends Error {
  readonly code = "OAUTH_REFRESH_INTENT_IO";
  constructor(
    readonly operation: "write-intent" | "mark-cleanup-pending" | "clear-cleanup-pending" | "resume-cleanup",
    cause?: unknown,
    readonly refreshError?: unknown,
  ) {
    super(`OAuth refresh intent ${operation} failed`, cause ? { cause } : undefined);
    this.name = "OAuthRefreshIntentIOError";
  }
}

// Both compare-and-swap sites in this file — the OAuth file lock and the refresh-intent
// file — must agree on what "the same file" means, so they share one snapshot shape and
// one identity check (`snapshot`/`sameSnapshot` below) rather than two copies that can drift.
type OAuthRefreshIntentFileSnapshot = LockSnapshot;

export interface OAuthRefreshIntentMutationHooks {
  beforeMarkCommit?: () => void;
  beforeClearRecheck?: () => void;
}

class OAuthRefreshIntentChangedError extends Error {}

function uncertainOAuthRefreshIntent(provider: string, accountId: string): OAuthRefreshIntent {
  return { version: 1, provider, accountId, generation: "", createdAt: 0, uncertain: true };
}

function parseOAuthRefreshIntent(
  provider: string,
  accountId: string,
  raw: string,
): OAuthRefreshIntent {
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return uncertainOAuthRefreshIntent(provider, accountId);
  }
  const value = parsed as Partial<OAuthRefreshIntent>;
  if (
    value.version !== 1
    || value.provider !== provider
    || value.accountId !== accountId
    || typeof value.generation !== "string"
    || !/^[0-9a-f]{64}$/.test(value.generation)
    || typeof value.createdAt !== "number"
    || !Number.isFinite(value.createdAt)
    || !Number.isInteger(value.createdAt)
    || value.createdAt < 0
    || (
      value.attemptId !== undefined
      && (typeof value.attemptId !== "string" || value.attemptId.length === 0 || value.attemptId.length > 128)
    )
    || (
      value.flightId !== undefined
      && (typeof value.flightId !== "string" || value.flightId.length === 0 || value.flightId.length > 128)
    )
    || (value.staleOwner !== undefined && value.staleOwner !== true)
    || (value.uncertain !== undefined && value.uncertain !== true)
    || (
      value.cleanupPending !== undefined
      && value.cleanupPending !== "pre-dispatch"
      && value.cleanupPending !== "definitive-rejection"
    )
    || (
      value.cleanupPending !== undefined
      && (
        value.attemptId === undefined
        || value.uncertain === true
        || value.staleOwner === true
      )
    )
  ) {
    return uncertainOAuthRefreshIntent(provider, accountId);
  }
  return value as OAuthRefreshIntent;
}

export function readOAuthRefreshIntent(provider: string, accountId: string): OAuthRefreshIntent | undefined {
  const path = getAuthRefreshIntentPath(provider, accountId);
  try {
    hardenConfigDir();
    hardenExistingSecret(path);
    return parseOAuthRefreshIntent(provider, accountId, readFileSync(path, "utf8"));
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    return uncertainOAuthRefreshIntent(provider, accountId);
  }
}

/** Observe-only intent read for diagnostics: no chmod/ACL hardening. */
export function peekOAuthRefreshIntent(provider: string, accountId: string): OAuthRefreshIntent | undefined {
  const path = getAuthRefreshIntentPath(provider, accountId);
  try {
    return parseOAuthRefreshIntent(provider, accountId, readFileSync(path, "utf8"));
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    return uncertainOAuthRefreshIntent(provider, accountId);
  }
}
export function writeOAuthRefreshIntent(provider: string, accountId: string, generation: string, createdAt = Date.now(), flightId?: string): OAuthRefreshIntent {
  const dir = getConfigDir();
  assertNotRealHomeUnderTest(dir);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  hardenConfigDir();
  const intent: OAuthRefreshIntent = {
    version: 1,
    provider,
    accountId,
    generation,
    createdAt,
    attemptId: randomUUID(),
    ...(flightId ? { flightId } : {}),
  };
  return withConfigMutationLockSync(() => {
    if (readOAuthRefreshIntent(provider, accountId) !== undefined) {
      throw new OAuthRefreshIntentIOError(
        "write-intent",
        new Error("An OAuth refresh intent already exists; refusing to overwrite its replay guard"),
      );
    }
    atomicWriteFile(getAuthRefreshIntentPath(provider, accountId), `${JSON.stringify(intent)}\n`);
    return intent;
  });
}

function sameOAuthRefreshIntentAttempt(current: OAuthRefreshIntent, expected: OAuthRefreshIntent): boolean {
  return current.provider === expected.provider
    && current.accountId === expected.accountId
    && current.generation === expected.generation
    && current.createdAt === expected.createdAt
    && current.attemptId === expected.attemptId
    && current.flightId === expected.flightId;
}

function exactOAuthRefreshIntentFile(
  provider: string,
  accountId: string,
): { intent: OAuthRefreshIntent; snapshot: OAuthRefreshIntentFileSnapshot } | undefined {
  const path = getAuthRefreshIntentPath(provider, accountId);
  try {
    hardenConfigDir();
    hardenExistingSecret(path);
    const file = snapshot(path);
    let intent: OAuthRefreshIntent;
    try { intent = parseOAuthRefreshIntent(provider, accountId, file.bytes); }
    catch { intent = uncertainOAuthRefreshIntent(provider, accountId); }
    return { intent, snapshot: file };
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    throw error;
  }
}

export function markOAuthRefreshIntentCleanupPending(
  provider: string,
  accountId: string,
  expected: OAuthRefreshIntent,
  cleanupPending: OAuthRefreshIntentCleanupPending,
  hooks: OAuthRefreshIntentMutationHooks = {},
): OAuthRefreshIntent | undefined {
  return withConfigMutationLockSync(() => {
    const path = getAuthRefreshIntentPath(provider, accountId);
    const observed = exactOAuthRefreshIntentFile(provider, accountId);
    const current = observed?.intent;
    if (
      !observed
      || !current
      || expected.attemptId === undefined
      || current.uncertain
      || current.staleOwner
      || !sameOAuthRefreshIntentAttempt(current, expected)
      || (current.cleanupPending !== undefined && current.cleanupPending !== cleanupPending)
    ) return undefined;
    const marked: OAuthRefreshIntent = { ...current, cleanupPending };
    try {
      atomicWriteFile(path, `${JSON.stringify(marked)}\n`, undefined, {
        beforeRename: hooks.beforeMarkCommit,
        validateBeforeRename: targetPath => {
          let latest: OAuthRefreshIntentFileSnapshot;
          try { latest = snapshot(targetPath); }
          catch (error) {
            throw new OAuthRefreshIntentChangedError("OAuth refresh intent changed before marker commit", { cause: error });
          }
          if (!sameSnapshot(observed.snapshot, latest)) {
            throw new OAuthRefreshIntentChangedError("OAuth refresh intent changed before marker commit");
          }
        },
      });
    } catch (error) {
      if (error instanceof OAuthRefreshIntentChangedError) return undefined;
      throw error;
    }
    return marked;
  });
}

export function clearOAuthRefreshIntentIfMatch(
  provider: string,
  accountId: string,
  expected: OAuthRefreshIntent,
  hooks: OAuthRefreshIntentMutationHooks = {},
): boolean {
  return withConfigMutationLockSync(() => {
    const path = getAuthRefreshIntentPath(provider, accountId);
    const observed = exactOAuthRefreshIntentFile(provider, accountId);
    if (!observed) return true;
    const current = observed.intent;
    if (
      current.uncertain
      || expected.uncertain
      || current.attemptId === undefined
      || expected.attemptId === undefined
      || current.staleOwner !== expected.staleOwner
      || current.cleanupPending !== expected.cleanupPending
      || !sameOAuthRefreshIntentAttempt(current, expected)
    ) return false;
    hooks.beforeClearRecheck?.();
    let latest: OAuthRefreshIntentFileSnapshot;
    try { latest = snapshot(path); }
    catch (error) {
      if (errorCode(error) === "ENOENT") return true;
      throw error;
    }
    if (!sameSnapshot(observed.snapshot, latest)) return false;
    try { unlinkSync(path); return true; }
    catch (error) { if (errorCode(error) === "ENOENT") return true; throw error; }
  });
}

export function markOAuthRefreshIntentStaleOwner(provider: string, accountId: string, generation: string, flightId: string): boolean {
  return withConfigMutationLockSync(() => {
    const current = readOAuthRefreshIntent(provider, accountId);
    if (
      current?.uncertain
      || current?.cleanupPending
      || current?.generation !== generation
      || current.flightId !== flightId
    ) return false;
    atomicWriteFile(getAuthRefreshIntentPath(provider, accountId), `${JSON.stringify({ ...current, staleOwner: true })}\n`);
    return true;
  });
}
export function clearOAuthRefreshIntent(provider: string, accountId: string, generation: string): boolean {
  return withConfigMutationLockSync(() => {
    const current = readOAuthRefreshIntent(provider, accountId);
    if (!current || current.generation !== generation) return false;
    try { unlinkSync(getAuthRefreshIntentPath(provider, accountId)); return true; }
    catch (error) { if (errorCode(error) === "ENOENT") return false; throw error; }
  });
}
export function credentialGeneration(cred: OAuthCredentials): string {
  return createHash("sha256").update(JSON.stringify([cred.refresh, cred.access, cred.expires, ...(cred.workbuddy ? [cred.workbuddy] : []), ...(cred.m365 ? [cred.m365] : [])])).digest("hex");
}

export function anthropicCredentialFingerprint(account: ProviderAccount): string {
  return JSON.stringify([credentialGeneration(account.credential), account.credential.source,
    account.credential.accountId, account.loginId, account.addedAt]);
}

/** Opaque ownership for evidence. The revision distinguishes replacements that restore identical bytes. */
export function anthropicCredentialEvidenceKey(account: ProviderAccount): string {
  return createHash("sha256").update(JSON.stringify([
    account.credentialRevision?.sequence, account.credentialRevision?.id, anthropicCredentialFingerprint(account),
  ])).digest("hex");
}

/** Load and normalize the OAuth auth store with hardened permissions, and hand the result to the opt-in decision-quota slot (a no-op unless JEV quota signals are active). */
