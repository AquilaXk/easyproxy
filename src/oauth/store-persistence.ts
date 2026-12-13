import { publishCredentialSync } from "../local-credentials/generation";
/**
 * OAuth token store at ~/.easyproxy/auth.json, keyed by provider name.
 *
 * Multiauth shape (260706): each provider value is a ProviderAccountSet
 * `{ activeAccountId, accounts: [{ id, credential, needsReauth?, addedAt? }] }`.
 * Legacy single-credential values (`{ access, refresh, expires, ... }`) normalize on load,
 * and the first new-shape persist writes a one-time `auth.json.pre-multiauth` backup so a
 * downgraded loader (which silently drops unknown shapes) cannot destroy refresh tokens.
 * Destructive mutations (logout, account deletion, provider deletion) remove the affected
 * provider's entry from that backup, and the file once nothing is left, so deleted
 * credentials are not retained while other providers keep their downgrade recovery.
 *
 * Exceptions:
 * - `chatgpt` stays single-slot (always replaced): codex-auth-api uses it as a scratch slot
 *   for Codex pool logins, which have their own ledger (codex-accounts.json).
 * - Credentials without identity (no accountId/email) replace the active slot on a normal
 *   login: their refresh tokens rotate, so a derived id would duplicate the same human on every
 *   re-login. An explicit add-account login instead preserves the prior slot and appends a
 *   distinct one. Kimi extracts JWT `user_id`/`sub` as accountId; Cursor extracts JWT `sub` —
 *   both append distinct identified accounts under multiauth.
 */
import { notifyAuthStoreLoaded } from "../lib/decision-quota-sink";
import { isPassiveRead } from "../lib/passive-read";
import { accountPauseDetailsSchema, accountPauseEvidenceSchema } from "../config/schema/account-auto-pause";
import { mergeOAuthOrganizationName, normalizeOAuthOrganizationName, normalizeOAuthPlan, mergeOAuthPlan, withMergedOAuthLabels } from "./plan";
import { anthropicOrganization, anthropicOrganizationsConflict, normalizeAnthropicIdentity, normalizeAnthropicOrganizationScope,
  mergeAnthropicIdentity } from "./anthropic-identity";
import { findAnthropicImportSlot, findAnthropicLoginSlot, observeAnthropicLoginContinuity, observeAnthropicSlotOrganizations } from "./anthropic-login-slot";
import { normalizeWorkBuddyMetadata } from "../providers/workbuddy";
import { normalizeM365WebSession } from "../providers/m365-copilot-discovery";
import { findKiroAccountForLogin, withRetainedKiroUser } from "./kiro-account-identity";
import { isAnthropicInstanceId, type AnthropicInstanceId } from "../providers/anthropic-instance-id";
import { assertNoCrossAnthropicRegistration, assertAnthropicCredentialSource, assertAnthropicInstanceLoginConfig } from "./store-anthropic-instance";
// A sibling row (Kimi (Responses)) addresses its owner's slot in every account-set API below.
import { oauthCredentialSiblingsOf, oauthCredentialSlot } from "./credential-siblings";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, constants as fsConstants, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { getConfigDir, atomicWriteFile, backupInvalidConfig, hardenConfigDir, hardenExistingSecret, withConfigMutationLockSync, loadConfig } from "../config";
import { atomicWriteFileNoFollowUnclaimed } from "../config/atomic-write";
import { assertNotRealHomeUnderTest } from "../lib/test-home-guard";
import { CredentialVaultError, sealAuthStoreDocument, unsealOAuthCredentialObject } from "../lib/credential-vault";
import { StatFileCache } from "../lib/stat-file-cache";
import { recordOwnedConfigPath, registerOwnedConfigPath, type OwnedPathRegistration } from "../lib/config-ownership";
import {
  OAUTH_REFRESH_LOCK_WAIT_MS,
  OAuthFileLockError,
  createOAuthFileLock,
  createOAuthRefreshIntentLock,
  errorCode,
  getAuthRefreshIntentLockPath,
  sameSnapshot,
  snapshot,
  type LockSnapshot,
  type OAuthFileLockGuard,
  type OAuthFileLockOptions,
} from "./file-lock";
import { MAX_PENDING_OAUTH_MUTATIONS } from "../lib/translator-budget";
import { publishAccountSelection, publishOAuthAccountPauseChange, publishOAuthAccountRoutingPolicyChange } from "../lib/account-selection-events";
import {
  captureConfigGeneration,
  type GenerationContext,
} from "../lib/state-store-sweeper";
import { validateCopilotApiBaseUrl } from "./github-copilot";
import { validateDevinApiBaseUrl } from "./devin/api-base";
import { REFRESH_SKEW_MS } from "./refresh-policy";
import { parseAnthropicAccountThreshold } from "./anthropic-account-threshold";
import { providerEgressConfigError } from "../lib/provider-egress";
import type { OAuthAccountSelection, OAuthCredentialSource, OAuthCredentials, ProviderAccount, ProviderAccountSet } from "./types";

import { anthropicCredentialFingerprint, credentialGeneration } from "./store-refresh-intent";

export type AuthStore = Record<string, ProviderAccountSet>;

export type AuthStoreBufferSnapshot =
  | { readonly kind: "ready"; readonly store: AuthStore }
  | { readonly kind: "absent" }
  | { readonly kind: "malformed" };

const authStoreDecoder = new TextDecoder("utf-8", { fatal: true });

export function getAuthStorePath(): string {
  return join(getConfigDir(), "auth.json");
}
export function getAuthStoreLockPath(): string { return join(getConfigDir(), "auth.store.lock"); }

export function loadAuthStoreInternal(): { store: AuthStore; hadLegacy: boolean } {
  const path = getAuthStorePath();
  hardenConfigDir();
  hardenExistingSecret(path);
  if (!existsSync(path)) { notifyAuthStoreLoaded({}); return { store: {}, hadLegacy: false }; }
  let result: { store: AuthStore; hadLegacy: boolean };
  try {
    result = normalizeAuthStore(JSON.parse(readFileSync(path, "utf-8")));
  } catch (error) {
    if (error instanceof CredentialVaultError) {
      peekAuthStoreCache.invalidate(path);
      notifyAuthStoreLoaded({});
      throw error;
    }
    backupInvalidConfig(path);
    peekAuthStoreCache.invalidate(path);
    notifyAuthStoreLoaded({});
    return { store: {}, hadLegacy: false };
  }
  // Outside the parse try: roster publication is advisory and must never route a loaded store into the invalid-config backup path.
  notifyAuthStoreLoaded(result.store);
  return result;
}

export function loadAuthStore(): AuthStore {
  // A passive ownership check (a Remote Link Child, #6959) must see an external replacement
  // without repairing, hardening, or publishing a roster. It cannot establish ownership of an
  // unreadable store, so a corrupt file reads as empty rather than being backed up here.
  if (isPassiveRead()) {
    try { return peekAuthStore(); } catch { return {}; }
  }
  return loadAuthStoreInternal().store;
}

/**
 * Pure normalization for auth-store bytes already read by another owner.
 * This function performs no filesystem consultation, hardening, backup, or persistence.
 */
export function normalizeAuthStoreBuffer(buffer: Uint8Array | null): AuthStoreBufferSnapshot {
  if (buffer === null) return { kind: "absent" };
  try {
    const parsed: unknown = JSON.parse(authStoreDecoder.decode(buffer));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { kind: "malformed" };
    }
    const { store } = normalizeAuthStore(parsed);
    if (Object.keys(parsed).length > 0 && Object.keys(store).length === 0) {
      return { kind: "malformed" };
    }
    return { kind: "ready", store };
  } catch {
    return { kind: "malformed" };
  }
}

const peekAuthStoreCache = new StatFileCache<AuthStore>(bytes => {
  const snapshot = normalizeAuthStoreBuffer(bytes);
  return snapshot.kind === "ready" ? snapshot.store : {};
});

export function invalidateAuthStoreCache(path = getAuthStorePath()): void {
  peekAuthStoreCache.invalidate(path);
}

/**
 * Observe-only auth store read for diagnostics (`epx doctor` / status).
 * Does not chmod paths or backup invalid JSON — corrupt files are treated as empty.
 */
export function peekAuthStore(): AuthStore {
  return peekAuthStoreCache.read(getAuthStorePath()) ?? {};
}

/** Atomically write the auth store with owner-only permissions, then hand it to the opt-in decision-quota slot. */
export function persist(store: AuthStore): void {
  const dir = getConfigDir();
  assertNotRealHomeUnderTest(dir);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } else {
    try { chmodSync(dir, 0o700); } catch { /* best-effort on existing dir */ }
  }
  hardenConfigDir();
  const path = getAuthStorePath();
  const sealed = sealAuthStoreDocument(store);
  publishCredentialSync(() => atomicWriteFile(path, JSON.stringify(sealed, null, 2) + "\n"));
  peekAuthStoreCache.invalidate(path);
  notifyAuthStoreLoaded(store);
}

export {
  OAUTH_REFRESH_LOCK_WAIT_MS,
  OAuthFileLockError,
  createOAuthFileLock,
  createOAuthRefreshIntentLock,
  type OAuthFileLockGuard,
  type OAuthFileLockOptions,
} from "./file-lock";

/**
 * One-time downgrade safety net: the first time we persist the NEW shape over a file that
 * still contains legacy single-credential entries, keep a pristine copy. An older easyproxy
 * would silently drop the new shape (normalizeCredential -> null) and then persist an empty
 * store, destroying refresh tokens; the backup makes that recoverable.
 */
function backupLegacyOnce(): void {
  const path = getAuthStorePath();
  const backup = `${path}.pre-multiauth`;
  // Any existing entry, including a dangling symlink existsSync would call absent, is left
  // alone, and the copy is exclusive, so credentials are never written through a link.
  if (!existsSync(path) || directoryEntryExists(backup)) return;
  // Register before creating, so no credential copy ever exists without its manifest entry. The
  // entry is checked absent above and the copy below is exclusive, so nothing existing is adopted.
  let registration: OwnedPathRegistration;
  try {
    registration = registerOwnedConfigPath(getConfigDir(), backup);
  } catch {
    // Uninstall in progress, or a busy ownership lock: defer the migration. The legacy store stays
    // as it is and the next mutation backs it up again.
    throw new Error("OAuth store migration deferred: its recovery backup could not be registered for uninstall; retry shortly.");
  }
  if (registration === "full") {
    // An owned home whose manifest is full: a copy made now would survive uninstall with the legacy
    // credentials in it. Migrate without the downgrade copy instead of blocking credential writes.
    console.warn("[oauth] Recovery backup skipped: the uninstall ownership manifest is full.");
    return;
  }
  try {
    publishCredentialSync(() => copyFileSync(path, backup, fsConstants.COPYFILE_EXCL));
    try { chmodSync(backup, 0o600); } catch { /* best-effort */ }
  } catch { return; /* best-effort */ }
  // An unowned home still needs downgrade recovery; it has no manifest to record the copy in.
  if (registration === "unowned") console.warn("[oauth] Recovery backup created, but uninstall ownership registration failed.");
}

/**
 * Destructive mutations (logout, account deletion, provider deletion) remove the affected
 * providers from the downgrade backup: it holds a copy of the very credentials the user
 * removed. Entries for other providers stay, so their downgrade recovery survives; the file
 * goes once nothing is left. Account deletion drops the provider's whole legacy entry, since
 * a refreshed token cannot be matched to the account it came from. A backup entry that is
 * not a regular file is never followed or rewritten; a symlink is removed, while a directory
 * is left in place with a warning. A regular backup is replaced atomically when providers
 * remain and removed when none do. Best-effort like the create path: this runs after
 * persist, so a failure must not report a failed logout for an account that is already
 * gone; it warns instead. A stale uninstall-manifest entry is harmless:
 * removeOwnedConfigState skips paths that no longer exist.
 */
export function scrubLegacyBackup(providers: readonly string[]): void {
  const backup = `${getAuthStorePath()}.pre-multiauth`;
  try {
    const remaining = readLegacyBackupEntries(backup);
    for (const provider of providers) delete remaining[provider];
    publishCredentialSync(() => {
      if (Object.keys(remaining).length > 0) atomicWriteFileNoFollowUnclaimed(backup, `${JSON.stringify(remaining, null, 2)}\n`);
      else unlinkSync(backup);
    });
  } catch (error) {
    if (errorCode(error) !== "ENOENT") {
      console.warn(`[oauth] could not remove deleted credentials from the legacy credential backup: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

/** Provider entries of the backup; empty (so the file is removed) when unreadable or not a regular file. */
function readLegacyBackupEntries(backup: string): Record<string, unknown> {
  if (!lstatSync(backup).isFile()) return {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(backup, "utf-8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? { ...(parsed as Record<string, unknown>) } : {};
  } catch {
    return {};
  }
}

function directoryEntryExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    return errorCode(error) !== "ENOENT";
  }
}

function isCredentialSource(value: unknown): value is OAuthCredentialSource {
  return value === "oauth" || value === "local-cli" || value === "credential-file" || value === "environment" || value === "manual";
}

/** Registration values must survive store normalization unchanged. */
export function isStorableKiroClientPart(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 4096
    && value === value.trim() && !/[\x00-\x1f\x7f]/.test(value);
}

export function normalizeCredential(cred: unknown, vaultSlotId?: string): OAuthCredentials | null {
  if (!cred || typeof cred !== "object") return null;
  const unwrapped = vaultSlotId ? unsealOAuthCredentialObject(cred, vaultSlotId) : cred;
  if (!unwrapped || typeof unwrapped !== "object") return null;
  const candidate = unwrapped as Partial<OAuthCredentials>;
  if (typeof candidate.access !== "string" || typeof candidate.refresh !== "string" || typeof candidate.expires !== "number") {
    return null;
  }
  const normalized: OAuthCredentials = {
    access: candidate.access,
    refresh: candidate.refresh,
    expires: candidate.expires,
  };
  if (typeof candidate.email === "string" && candidate.email.length > 0) normalized.email = candidate.email;
  if (typeof candidate.accountId === "string" && candidate.accountId.length > 0) normalized.accountId = candidate.accountId;
  const workbuddy = normalizeWorkBuddyMetadata(candidate.workbuddy);
  if (workbuddy) normalized.workbuddy = workbuddy;
  const m365 = normalizeM365WebSession(candidate.m365);
  if (m365 && m365.accountId.toLowerCase() === normalized.accountId?.toLowerCase()) normalized.m365 = m365;
  const identity = normalizeAnthropicIdentity(candidate.anthropicIdentity, candidate.access);
  if (identity) normalized.anthropicIdentity = identity;
  const organizationScope = normalizeAnthropicOrganizationScope(candidate.anthropicOrganizationScope, candidate.access);
  if (organizationScope) normalized.anthropicOrganizationScope = organizationScope;
  if (candidate.plan !== undefined) normalized.plan = normalizeOAuthPlan(candidate.plan) ?? null;
  if (candidate.organizationName !== undefined) {
    normalized.organizationName = normalizeOAuthOrganizationName(candidate.organizationName) ?? null;
  }
  if (isCredentialSource(candidate.source)) normalized.source = candidate.source;
  if (typeof candidate.apiBaseUrl === "string" && candidate.apiBaseUrl.length > 0) {
    // Persist only allowlisted origins; drop anything else so auth.json cannot
    // become an SSRF springboard across reloads. Copilot and Devin are the two
    // providers whose host comes back from the network, and each owns its own
    // allowlist.
    const validated =
      validateCopilotApiBaseUrl(candidate.apiBaseUrl) ?? validateDevinApiBaseUrl(candidate.apiBaseUrl);
    if (validated) normalized.apiBaseUrl = validated;
  }
  if (candidate.kiro && typeof candidate.kiro === "object") {
    const kiro = candidate.kiro;
    const clean = (value: unknown, max: number): string | undefined => {
      if (typeof value !== "string") return undefined;
      const trimmed = value.trim();
      return trimmed && trimmed.length <= max && !/[\x00-\x1f\x7f]/.test(trimmed) ? trimmed : undefined;
    };
    const profileArn = clean(kiro.profileArn, 1024);
    const ssoRegion = clean(kiro.ssoRegion, 64);
    const apiRegion = clean(kiro.apiRegion, 64);
    const clientId = isStorableKiroClientPart(kiro.clientId) ? kiro.clientId : undefined;
    const clientSecret = isStorableKiroClientPart(kiro.clientSecret) ? kiro.clientSecret : undefined;
    if (profileArn || ssoRegion || apiRegion || clientId || clientSecret) {
      normalized.kiro = {
        ...(profileArn ? { profileArn } : {}),
        ...(ssoRegion ? { ssoRegion } : {}),
        ...(apiRegion ? { apiRegion } : {}),
        ...(clientId ? { clientId } : {}),
        ...(clientSecret ? { clientSecret } : {}),
      };
    }
  }
  if (candidate.muse && typeof candidate.muse === "object") {
    const muse = candidate.muse;
    const cleanMuse = (value: unknown, max: number): string | undefined => {
      if (typeof value !== "string") return undefined;
      const trimmed = value.trim();
      return trimmed && trimmed.length <= max && !/[\x00-\x1f\x7f]/.test(trimmed) ? trimmed : undefined;
    };
    const oauthAccessToken = cleanMuse(muse.oauthAccessToken, 4096);
    const userId = cleanMuse(muse.userId, 128);
    const tierName = cleanMuse(muse.tierName, 128);
    const mintedAt = typeof muse.mintedAt === "number" && Number.isFinite(muse.mintedAt)
      ? muse.mintedAt
      : undefined;
    // oauthAccessToken is the only load-bearing member: without it there is nothing to
    // mint or probe with, and a row carrying only a tier label would be noise.
    if (oauthAccessToken) {
      normalized.muse = {
        oauthAccessToken,
        ...(userId ? { userId } : {}),
        ...(tierName ? { tierName } : {}),
        ...(mintedAt !== undefined ? { mintedAt } : {}),
      };
    }
  }
  return normalized;
}

/**
 * Stable collision-resistant account id. MUST be deterministic for a given credential:
 * legacy single-credential stores are re-normalized on EVERY load without being persisted,
 * so a time-salted id would differ between two loads (getAccountSet vs
 * getAccountCredential), surfacing as a spurious OAuthLoginRequiredError and making
 * refresh persists silently miss the account (rotated refresh token lost).
 *
 * Keep 128 bits of SHA-256 rather than the historical 32-bit prefix. Existing persisted
 * account ids are read as-is; only newly-derived ids and legacy normalization use this width.
 */
export function newAccountId(cred: OAuthCredentials): string {
  const identity = cred.accountId ?? cred.email ?? cred.refresh;
  return createHash("sha256").update(identity).digest("hex").slice(0, 32);
}

/**
 * An explicit login or reauthentication clears an AUTOMATIC pause (one that recorded
 * `pauseDetails`), because the evidence behind it described the replaced credential (#8398).
 * An operator pause carries no details and stays. Eligibility changed, so the selection revision
 * moves with a fresh pause revision, which also retires any auto-pause proposal captured before.
 */
export function clearAutomaticPauseForLogin(set: ProviderAccountSet, account: ProviderAccount): boolean {
  if (account.paused !== true || !account.pauseDetails) return false;
  delete account.paused;
  delete account.pauseDetails;
  delete account.pauseEvidence;
  account.pauseRevision = randomUUID();
  set.selectionRevision = randomUUID();
  return true;
}

/** Allocate a persisted slot id without reusing any existing account's ownership key. */
export function distinctAccountId(cred: OAuthCredentials, accounts: readonly ProviderAccount[]): string {
  const base = newAccountId(cred);
  const occupied = new Set(accounts.map(account => account.id));
  if (!occupied.has(base)) return base;
  for (let suffix = 1; ; suffix += 1) {
    const candidate = `${base}-${suffix}`;
    if (!occupied.has(candidate)) return candidate;
  }
}

export function normalizeAccount(provider: string, value: unknown): ProviderAccount | null {
  if (!value || typeof value !== "object") return null;
  const candidate = value as Partial<ProviderAccount>;
  if (typeof candidate.id !== "string" || candidate.id.length === 0) return null;
  const credential = normalizeCredential(candidate.credential, `${provider}:${candidate.id}`);
  if (!credential) return null;
  const account: ProviderAccount = { id: candidate.id, credential };
  if (typeof candidate.alias === "string" && candidate.alias.trim()) account.alias = candidate.alias.trim();
  if (candidate.needsReauth === true) account.needsReauth = true;
  if (candidate.refreshAttentionGeneration === credentialGeneration(credential)) {
    account.refreshAttentionGeneration = candidate.refreshAttentionGeneration;
  }
  if (candidate.paused === true) {
    account.paused = true;
    const details = accountPauseDetailsSchema.safeParse(candidate.pauseDetails);
    if (details.success) account.pauseDetails = details.data;
    // Display-only and parsed on its own, so a malformed evidence row never costs the details.
    const evidence = details.success ? accountPauseEvidenceSchema.safeParse(candidate.pauseEvidence) : undefined;
    if (evidence?.success) account.pauseEvidence = evidence.data;
  }
  if (typeof candidate.pauseRevision === "string") account.pauseRevision = candidate.pauseRevision;
  const threshold = parseAnthropicAccountThreshold(candidate.autoSwitchThresholdOverride);
  if (threshold !== null) account.autoSwitchThresholdOverride = threshold;
  if (candidate.needsReauth === true && candidate.needsReauthReason === "verify_account") {
    account.needsReauthReason = "verify_account";
    if (candidate.needsReauthCause === "tos_violation") account.needsReauthCause = "tos_violation";
  }
  if (typeof candidate.addedAt === "number") account.addedAt = candidate.addedAt;
  if (typeof candidate.loginId === "string"
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(candidate.loginId)) {
    account.loginId = candidate.loginId;
  }
  const revision = candidate.credentialRevision;
  if (revision && Number.isSafeInteger(revision.sequence) && revision.sequence > 0
    && typeof revision.id === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(revision.id)) {
    account.credentialRevision = { sequence: revision.sequence, id: revision.id };
  }
  if (candidate.loginOrigin === "kiro-device") account.loginOrigin = candidate.loginOrigin;
  if (typeof candidate.proxy === "string" && candidate.proxy.trim() && providerEgressConfigError({ proxy: candidate.proxy.trim() }) === null) {
    account.proxy = candidate.proxy.trim();
  }
  return account;
}

export function normalizeAccountSet(provider: string, raw: unknown): { set: ProviderAccountSet | null; wasLegacy: boolean } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { set: null, wasLegacy: false };
  const candidate = raw as Partial<ProviderAccountSet>;
  if (Array.isArray(candidate.accounts)) {
    const accounts = candidate.accounts.map(entry => normalizeAccount(provider, entry)).filter((a): a is ProviderAccount => a !== null);
    if (accounts.length === 0) return { set: null, wasLegacy: false };
    const active = typeof candidate.activeAccountId === "string" && accounts.some(a => a.id === candidate.activeAccountId)
      ? candidate.activeAccountId
      : accounts[0]!.id;
    const set: ProviderAccountSet = { activeAccountId: active, accounts };
    // Healing a dangling active id invalidates its old selection generation. Reads stay
    // deterministic; only the serialized writer creates new revisions.
    if (active === candidate.activeAccountId
      && typeof candidate.selectionRevision === "string"
      && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(candidate.selectionRevision)) {
      set.selectionRevision = candidate.selectionRevision;
    }
    return { set, wasLegacy: false };
  }
  // Legacy single-credential value.
  const cred = normalizeCredential(raw, `${provider}:legacy`);
  if (!cred) return { set: null, wasLegacy: false };
  const id = newAccountId(cred);
  return { set: { activeAccountId: id, accounts: [{ id, credential: cred }] }, wasLegacy: true };
}

export function countLocalOAuthCredentialSlots(raw: Record<string, unknown> | null): number {
  if (raw === null) return 0;
  let count = 0;
  for (const [provider, value] of Object.entries(raw)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid OAuth provider row");
    const row = value as Record<string, unknown>;
    if (Object.hasOwn(row, "accounts")) {
      if (!Array.isArray(row.accounts) || typeof row.activeAccountId !== "string") throw new Error("Invalid OAuth account set");
      const ids = new Set<string>();
      for (const entry of row.accounts) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error("Invalid OAuth account");
        const account = entry as Record<string, unknown>;
        if (typeof account.id !== "string" || !account.id || ids.has(account.id)
          || !normalizeCredential(account.credential, `${provider}:${account.id}`)) throw new Error("Invalid OAuth credential slot");
        ids.add(account.id);
        count += 1;
      }
    } else {
      if (!normalizeCredential(row, `${provider}:legacy`)) throw new Error("Invalid legacy OAuth credential");
      count += 1;
    }
  }
  return count;
}

export function normalizeAuthStore(raw: unknown): { store: AuthStore; hadLegacy: boolean } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { store: {}, hadLegacy: false };
  const normalized: AuthStore = {};
  let hadLegacy = false;
  for (const [provider, value] of Object.entries(raw)) {
    const { set, wasLegacy } = normalizeAccountSet(provider, value);
    if (set) normalized[provider] = set;
    if (wasLegacy) hadLegacy = true;
  }
  return { store: normalized, hadLegacy };
}

/**
 * In-process write serialization: every mutation runs load-modify-persist under this queue so
 * a guardian refresh persisting a non-active account cannot roll back a concurrent
 * active-account switch (lost update). Cross-process races are accepted (single proxy).
 */
const OAUTH_MUTATION_WAIT_MS = 30_000;
const oauthMutationEncoder = new TextEncoder();
let mutationTail: Promise<void> = Promise.resolve();
let pendingMutations = 0;
let mutationCurrentBytes = 0;
let mutationHighWaterBytes = 0;
interface QueuedOAuthMutation {
  started: boolean;
  settled: boolean;
  timeout?: ReturnType<typeof setTimeout>;
  run(): Promise<void>;
}
const mutationWaiters: QueuedOAuthMutation[] = [];
let mutationRunning = false;

export class OAuthMutationBusyError extends Error {
  readonly code = "oauth_mutation_busy";
  constructor(message = "OAuth mutation queue is busy") {
    super(message);
    this.name = "OAuthMutationBusyError";
  }
}

export function oauthMutationTailSnapshot(): { currentBytes: number; highWaterBytes: number; active: number } {
  return { currentBytes: mutationCurrentBytes, highWaterBytes: mutationHighWaterBytes, active: pendingMutations };
}

function retainedClosureStringBytes(values: readonly unknown[]): number {
  const visit = (value: unknown): number => {
    if (typeof value === "string") return oauthMutationEncoder.encode(value).byteLength;
    if (Array.isArray(value)) return value.reduce((sum, entry) => sum + visit(entry), 0);
    if (value && typeof value === "object") {
      return Object.entries(value as Record<string, unknown>)
        .reduce((sum, [key, entry]) => sum + oauthMutationEncoder.encode(key).byteLength + visit(entry), 0);
    }
    return 0;
  };
  return values.reduce<number>((sum, value) => sum + visit(value), 0);
}

function drainOAuthMutations(): void {
  if (mutationRunning) return;
  const next = mutationWaiters.shift();
  if (!next) return;
  if (next.settled) {
    drainOAuthMutations();
    return;
  }
  next.started = true;
  if (next.timeout) clearTimeout(next.timeout);
  mutationRunning = true;
  mutationTail = next.run().finally(() => {
    mutationRunning = false;
    drainOAuthMutations();
  });
}

export function serializeMutation<T>(work: () => Promise<T>, retainedValues: readonly unknown[], waitMs = OAUTH_MUTATION_WAIT_MS): Promise<T> {
  if (pendingMutations >= MAX_PENDING_OAUTH_MUTATIONS) return Promise.reject(new OAuthMutationBusyError());
  pendingMutations += 1;
  const retainedBytes = retainedClosureStringBytes(retainedValues);
  mutationCurrentBytes += retainedBytes;
  mutationHighWaterBytes = Math.max(mutationHighWaterBytes, mutationCurrentBytes);

  let resolveResult!: (value: T | PromiseLike<T>) => void;
  let rejectResult!: (reason?: unknown) => void;
  const result = new Promise<T>((resolve, reject) => {
    resolveResult = resolve;
    rejectResult = reject;
  });
  const entry: QueuedOAuthMutation = {
    started: false,
    settled: false,
    async run() {
      try {
        resolveResult(await work());
      } catch (error) {
        rejectResult(error);
      } finally {
        release();
      }
    },
  };
  const release = () => {
    if (entry.settled) return;
    entry.settled = true;
    pendingMutations -= 1;
    mutationCurrentBytes = Math.max(0, mutationCurrentBytes - retainedBytes);
  };
  entry.timeout = setTimeout(() => {
    if (entry.started || entry.settled) return;
    const index = mutationWaiters.indexOf(entry);
    if (index >= 0) mutationWaiters.splice(index, 1);
    release();
    rejectResult(new OAuthMutationBusyError("OAuth mutation queue wait timed out"));
  }, waitMs);
  // Only unref the long default wait. Short waitMs (tests) must stay ref'd:
  // on Windows Bun under `bun test --isolate`, an unref'd timer can fail to
  // fire while the head mutation holds an unresolved Promise, hanging the
  // waiter forever (#827 / full admission queue hang on windows-latest).
  if (waitMs >= OAUTH_MUTATION_WAIT_MS) entry.timeout.unref?.();
  mutationWaiters.push(entry);
  drainOAuthMutations();
  return result;
}
export function mutateStore<T>(
  fn: (store: AuthStore) => T | Promise<T>,
  retainedValues: readonly unknown[] = [],
  options?: {
    waitMs?: number;
    assertBeforePersist?: () => void;
    scrubLegacyBackup?: (result: T) => readonly string[];
    finalizeResult?: (result: T, store: AuthStore) => void;
    afterPersist?: (result: T) => void;
    shouldPersist?: (result: T) => boolean;
    withConfigLock?: boolean;
  },
): Promise<T> {
  return serializeMutation(async () => {
    const guard = await createOAuthFileLock({ path: getAuthStoreLockPath(), staleAfterMs: 30000 }).acquire();
    try {
    const { store, hadLegacy } = loadAuthStoreInternal();
    if (hadLegacy) backupLegacyOnce();
    const selections = new Map(Object.entries(store).map(([provider, set]) => [provider, {
      set,
      accountId: set.activeAccountId,
      revision: set.selectionRevision,
      accountIds: set.accounts.map(account => account.id),
      credentialRevisions: isAnthropicInstanceId(provider) ? new Map(set.accounts.map(account => [account.id, {
        fingerprint: anthropicCredentialFingerprint(account),
        revision: account.credentialRevision && { ...account.credentialRevision },
      }])) : undefined,
    }]));
    const result = await fn(store);
    // Only providers whose credentials this mutation actually removed leave the downgrade
    // backup; a no-op removal names none. The result decides, so it is read here.
    const scrubbedProviders = options?.scrubLegacyBackup?.(result) ?? [];
    if (!options?.withConfigLock) options?.assertBeforePersist?.();
    const changedProviders: string[] = [];
    for (const provider of new Set([...selections.keys(), ...Object.keys(store)])) {
      const before = selections.get(provider);
      const after = store[provider];
      if (!after) {
        if (before) changedProviders.push(provider);
        continue;
      }
      const replaced = before?.set !== after;
      if (isAnthropicInstanceId(provider)) {
        for (const account of after.accounts) {
          const previous = before?.credentialRevisions?.get(account.id);
          // Only this lock assigns revisions. A restored snapshot cannot reinstate an old proof.
          if (!replaced && previous?.fingerprint === anthropicCredentialFingerprint(account)) {
            account.credentialRevision = previous.revision;
          } else {
            const sequence = (previous?.revision?.sequence ?? 0) + 1;
            if (!Number.isSafeInteger(sequence)) throw new Error("OAuth credential revision exhausted");
            account.credentialRevision = { sequence, id: randomUUID() };
          }
        }
      }
      const removed = before?.accountIds.some(id => !after.accounts.some(account => account.id === id));
      if (replaced || removed || before?.accountId !== after.activeAccountId) {
        // Replacement/rollback must never restore a previous generation. A common
        // selection commit already assigned its revision before forming its result.
        if (replaced || before?.revision === after.selectionRevision) after.selectionRevision = randomUUID();
      }
      if (!before || before.accountId !== after.activeAccountId || before.revision !== after.selectionRevision) {
        changedProviders.push(provider);
      }
    }
    // Receipt-producing mutations need the revision assigned by the bookkeeping above, not the
    // provisional value visible inside their callback. Finalization cannot await or mutate disk.
    options?.finalizeResult?.(result, store);
    const publish = () => { if (options?.withConfigLock) options.assertBeforePersist?.(); persist(store); };
    const shouldPersist = options?.shouldPersist ? options.shouldPersist(result) : true;
    if (shouldPersist) {
      if (options?.withConfigLock) withConfigMutationLockSync(publish); else publish();
    }
    if (scrubbedProviders.length > 0) scrubLegacyBackup(scrubbedProviders);
    if (shouldPersist) {
      // A committed observer may establish ordering before the generic selection
      // publication, but its failure can never turn a durable write into a reported failure.
      try { options?.afterPersist?.(result); } catch { /* The authoritative write already committed. */ }
      for (const provider of changedProviders) publishAccountSelection(provider, "oauth");
    }
    return result;
  }finally{guard.release();}}, retainedValues, options?.waitMs);
}

/** The ACTIVE account's credential for a provider (what requests should use). */
