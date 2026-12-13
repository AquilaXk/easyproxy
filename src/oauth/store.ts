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

import {
  anthropicCredentialFingerprint,
  clearOAuthRefreshIntent,
  credentialGeneration,
} from "./store-refresh-intent";
import {
  clearAutomaticPauseForLogin,
  distinctAccountId,
  isStorableKiroClientPart,
  loadAuthStore,
  mutateStore,
  newAccountId,
  normalizeCredential,
  peekAuthStore,
  scrubLegacyBackup,
  type AuthStore,
} from "./store-persistence";

export {
  OAuthRefreshIntentIOError,
  anthropicCredentialEvidenceKey,
  clearOAuthRefreshIntent,
  clearOAuthRefreshIntentIfMatch,
  credentialGeneration,
  getAuthRefreshIntentLockPath,
  getAuthRefreshIntentPath,
  markOAuthRefreshIntentCleanupPending,
  markOAuthRefreshIntentStaleOwner,
  peekOAuthRefreshIntent,
  readOAuthRefreshIntent,
  writeOAuthRefreshIntent,
  type OAuthRefreshIntent,
  type OAuthRefreshIntentCleanupPending,
  type OAuthRefreshIntentMutationHooks,
} from "./store-refresh-intent";
export {
  OAUTH_REFRESH_LOCK_WAIT_MS,
  OAuthFileLockError,
  OAuthMutationBusyError,
  countLocalOAuthCredentialSlots,
  createOAuthFileLock,
  createOAuthRefreshIntentLock,
  getAuthStoreLockPath,
  getAuthStorePath,
  invalidateAuthStoreCache,
  isStorableKiroClientPart,
  loadAuthStore,
  mutateStore,
  normalizeAuthStoreBuffer,
  oauthMutationTailSnapshot,
  peekAuthStore,
  type AuthStore,
  type AuthStoreBufferSnapshot,
  type OAuthFileLockGuard,
  type OAuthFileLockOptions,
} from "./store-persistence";

let lastReconciledGeneration = 0;
let liveOAuthAccountKeys = new Set<string>();

function oauthAccountKey(provider: string, accountId: string): string {
  return `${provider}\0${accountId}`;
}

export function reconcileOAuthReauthState(context: GenerationContext): number {
  if (context.generation <= lastReconciledGeneration) return 0;
  liveOAuthAccountKeys = new Set(context.oauthAccountKeys);
  lastReconciledGeneration = context.generation;
  return 0;
}

/** Test-only isolation for suites that exercise generation reconciliation. */
export function resetOAuthReauthReconcileStateForTests(): void {
  lastReconciledGeneration = 0;
  liveOAuthAccountKeys = new Set();
}

/** Providers whose account set is pinned to a single slot (see module doc). */
const SINGLE_SLOT_PROVIDERS = new Set(["chatgpt"]);


export function getCredential(provider: string): OAuthCredentials | null {
  const set = loadAuthStore()[oauthCredentialSlot(provider)];
  if (!set) return null;
  return set.accounts.find(a => a.id === set.activeAccountId)?.credential ?? null;
}

/**
 * Persist a credential as the ACTIVE account. Identity-matching (accountId ?? email) upserts
 * the same human's slot; a new identity appends a new account. Credentials without identity
 * (rotating refresh tokens would fabricate duplicates) and single-slot providers replace the
 * active slot / whole set instead. An explicit add-account login can preserve the legacy slot;
 * an identity-less credential then gets its deterministic refresh-derived account id.
 */
export interface OAuthCredentialWriteReceipt {
  provider: string;
  accountId: string;
  credentialGeneration: string;
  selectionRevision: string | undefined;
  previousActiveAccountId: string | undefined;
  previousAccount: ProviderAccount | undefined;
}

/** Recheck B immediately before persist, including writes queued behind another mutation. */
function registrationPersistGuard(provider: string, assertBeforePersist?: () => void): (() => void) | undefined {
  if (provider !== "anthropic2") return assertBeforePersist;
  return () => {
    assertBeforePersist?.();
    assertAnthropicInstanceLoginConfig(loadConfig(), provider);
  };
}

/** Both credentials are store-normalized. A write of the same bearer can keep its exchange proof. */
function retainAnthropicExchangeScope(fresh: OAuthCredentials, previous?: OAuthCredentials): OAuthCredentials {
  const retained = previous?.access === fresh.access ? previous.anthropicOrganizationScope : undefined;
  return retained && !fresh.anthropicOrganizationScope ? { ...fresh, anthropicOrganizationScope: retained } : fresh;
}

/** The caller holds the auth-store writer lock. Each slot refreshes its own grant. */
function assertAnthropicRefreshTokenOwnership(accounts: readonly ProviderAccount[], accountId: string, refresh: string): void {
  if (refresh && accounts.some(account => account.id !== accountId && account.credential.refresh === refresh)) {
    throw new Error("This Anthropic refresh token already belongs to another slot. Try signing in again.");
  }
}

export async function saveCredentialWithReceipt(
  provider: string,
  cred: OAuthCredentials,
  opts: { preserveIdentityless?: boolean; assertBeforePersist?: () => void } = {},
): Promise<OAuthCredentialWriteReceipt | null> {
  provider = oauthCredentialSlot(provider);
  if (isAnthropicInstanceId(provider)) assertAnthropicCredentialSource(provider, cred);
  const safe = normalizeCredential(cred);
  if (!safe) return null;
  // Network reads stay outside the store lock; the answers are bound to bearers rechecked inside.
  const anthropicAccounts = isAnthropicInstanceId(provider) ? getAccountSet(provider)?.accounts ?? [] : undefined;
  const [anthropicOrganizations, anthropicContinuity] = anthropicAccounts ? await Promise.all([
    observeAnthropicSlotOrganizations(anthropicAccounts, safe),
    observeAnthropicLoginContinuity(anthropicAccounts, safe),
  ]) : [];
  // A login that clears an automatic pause publishes it once the write commits (#8398).
  let pauseCleared = false;
  const receipt = await mutateStore(store => {
    pauseCleared = false;
    if (provider === "anthropic2") assertAnthropicInstanceLoginConfig(loadConfig(), provider);
    if (isAnthropicInstanceId(provider)) assertNoCrossAnthropicRegistration(store, provider, safe);
    const set = store[provider];
    const previousActiveAccountId = set?.activeAccountId;
    const previousSelectionRevision = set?.selectionRevision;
    const previousAccounts = new Map(
      set?.accounts.map(account => [account.id, structuredClone(account)]) ?? [],
    );
    // Login explicitly selects an account, including a re-login to the same slot.
    if (set) set.selectionRevision = randomUUID();
    const identity = safe.accountId ?? safe.email;
    let accountId: string;
    if (!set || SINGLE_SLOT_PROVIDERS.has(provider)) {
      const id = newAccountId(safe);
      store[provider] = { activeAccountId: id, accounts: [{ id, credential: safe, addedAt: Date.now() }] };
      accountId = id;
    } else if (provider === "anthropic" && safe.source === "local-cli") {
      const existing = findAnthropicImportSlot(set.accounts, safe, anthropicOrganizations, set.activeAccountId);
      if (existing) {
        const identity = mergeAnthropicIdentity(safe, existing.credential);
        existing.credential = { ...safe, ...identity, plan: mergeOAuthPlan(safe, existing.credential),
          organizationName: mergeOAuthOrganizationName({ ...safe, ...identity }, existing.credential),
          accountId: safe.accountId ?? existing.credential.accountId, email: safe.email ?? existing.credential.email };
        set.selectionRevision = previousSelectionRevision;
        delete existing.needsReauth;
        delete existing.needsReauthReason;
        delete existing.refreshAttentionGeneration;
        if (clearAutomaticPauseForLogin(set, existing)) pauseCleared = true;
        accountId = existing.id;
      } else {
        const id = distinctAccountId(safe, set.accounts);
        set.accounts.push({ id, credential: safe, addedAt: Date.now() });
        set.activeAccountId = id;
        accountId = id;
      }
    } else if (identity) {
      // Kiro: a shared organization profile ARN is not a user, so its identity also carries the
      // same-session whoami email (#6641); the helper never guesses between identified users.
      const existing = provider === "kiro"
        ? findKiroAccountForLogin(set.accounts, safe)
        : isAnthropicInstanceId(provider)
          ? findAnthropicLoginSlot(set.accounts, safe, anthropicOrganizations, set.activeAccountId, anthropicContinuity)
          : set.accounts.find(a => (a.credential.accountId ?? a.credential.email) === identity);
      if (existing) {
        const incoming = provider === "kiro" ? withRetainedKiroUser(safe, existing.credential) : safe;
        // Same identity: a login whose tier read failed keeps the stored label (plan absent),
        // while an observed unknown (plan null) still clears it.
        existing.credential = withMergedOAuthLabels(incoming, existing.credential);
        delete existing.needsReauth;
        delete existing.needsReauthReason;
        delete existing.refreshAttentionGeneration;
        if (clearAutomaticPauseForLogin(set, existing)) pauseCleared = true;
        if (existing.paused !== true) set.activeAccountId = existing.id;
        accountId = existing.id;
      } else {
        // Keep the historical upgrade of an active pre-identity row. Scoped Anthropic email
        // logins require a matching slot, including when recovering an account UUID.
        const active = set.accounts.find(a => a.id === set.activeAccountId);
        const scopedAnthropicEmail = isAnthropicInstanceId(provider) && Boolean(safe.email)
          && anthropicOrganization(safe) !== undefined;
        // Kiro rows of one organization differ only by user: while another row shares the profile,
        // an unmatched Kiro login claims an identity-less slot only as the same CLI session (#6641).
        const legacyUpgrade = active !== undefined && active.credential.accountId === undefined
          && active.credential.email === undefined
          && !scopedAnthropicEmail
          && (!isAnthropicInstanceId(provider) || !anthropicOrganizationsConflict(active.credential, safe))
          && (provider !== "kiro" || (Boolean(safe.refresh) && active.credential.refresh === safe.refresh)
            || !set.accounts.some(a => safe.accountId !== undefined && a.credential.accountId === safe.accountId));
        if (!opts.preserveIdentityless && active && legacyUpgrade) {
          active.credential = safe;
          delete active.needsReauth;
          delete active.needsReauthReason;
          delete active.refreshAttentionGeneration;
          if (clearAutomaticPauseForLogin(set, active)) pauseCleared = true;
          accountId = active.id;
        } else {
          const id = distinctAccountId(safe, set.accounts);
          set.accounts.push({ id, credential: safe, addedAt: Date.now() });
          set.activeAccountId = id;
          accountId = id;
        }
      }
    } else if (opts.preserveIdentityless) {
      const id = distinctAccountId(safe, set.accounts);
      set.accounts.push({ id, credential: safe, addedAt: Date.now() });
      set.activeAccountId = id;
      accountId = id;
    } else {
      // Without account identity, reuse the active slot unless both grants prove different organizations.
      const active = set.accounts.find(a => a.id === set.activeAccountId);
      if (active && (!isAnthropicInstanceId(provider) || !anthropicOrganizationsConflict(active.credential, safe))) {
        active.credential = safe;
        delete active.needsReauth;
        delete active.needsReauthReason;
        delete active.refreshAttentionGeneration;
        if (clearAutomaticPauseForLogin(set, active)) pauseCleared = true;
        accountId = active.id;
      } else {
        const id = distinctAccountId(safe, set.accounts);
        set.accounts.push({ id, credential: safe, addedAt: Date.now() });
        set.activeAccountId = id;
        accountId = id;
      }
    }
    const updatedSet = store[provider];
    const savedAccount = updatedSet?.accounts.find(account => account.id === accountId);
    if (savedAccount && isAnthropicInstanceId(provider)) {
      assertAnthropicRefreshTokenOwnership(updatedSet.accounts, accountId, safe.refresh);
      savedAccount.credential = retainAnthropicExchangeScope(savedAccount.credential, previousAccounts.get(accountId)?.credential);
    }
    const activeAccount = updatedSet?.accounts.find(account => account.id === updatedSet.activeAccountId);
    // A login that cleared this account's automatic pause hands it a selection still parked on a
    // paused row (the local-cli import branch does not select on its own), as reauth does below.
    if (pauseCleared && updatedSet && savedAccount && savedAccount.paused !== true && savedAccount.needsReauth !== true
      && activeAccount?.id !== accountId && (!activeAccount || activeAccount.paused === true || activeAccount.needsReauth === true)) {
      updatedSet.activeAccountId = accountId;
    }
    if (savedAccount?.paused === true
      && (!activeAccount || activeAccount.paused === true || activeAccount.needsReauth === true)) {
      const fallback = updatedSet.accounts.find(account => account.id !== accountId
        && account.paused !== true && account.needsReauth !== true);
      if (fallback) updatedSet.activeAccountId = fallback.id;
    }
    // Every explicit login, including an in-place legacy slot upgrade, starts new evidence.
    const finalAccount = store[provider]!.accounts.find(account => account.id === accountId)!;
    finalAccount.loginId = randomUUID();
    return {
      provider,
      accountId,
      credentialGeneration: credentialGeneration(safe),
      selectionRevision: store[provider]?.selectionRevision,
      previousActiveAccountId,
      previousAccount: previousAccounts.get(accountId),
    };
  }, [provider, safe], {
    assertBeforePersist: registrationPersistGuard(provider, opts.assertBeforePersist),
    finalizeResult: (receipt, store) => {
      receipt.selectionRevision = store[provider]?.selectionRevision;
    },
  });
  if (pauseCleared) publishOAuthAccountPauseChange(provider);
  // An explicit login retires that account's failover evidence: a cooldown recorded
  // against the old grant must not hold out the fresh credential. Dynamic import
  // keeps the store free of a static edge into the failover module, which reads the
  // store itself.
  try {
    const { clearGenericFailoverHealthForAccount } = await import("./generic-account-failover");
    clearGenericFailoverHealthForAccount(provider, receipt.accountId);
  } catch {
    // The credential write has already committed. A cleanup failure must not
    // surface as a failed login, or the Kiro path rolls the new grant back.
  }
  return receipt;
}

/** Ordinary callers do not acquire rollback authority merely by saving a credential. */
export async function saveCredential(
  provider: string,
  cred: OAuthCredentials,
  opts: { preserveIdentityless?: boolean; assertBeforePersist?: () => void } = {},
): Promise<OAuthCredentialWriteReceipt | null> {
  provider = oauthCredentialSlot(provider);
  return await saveCredentialWithReceipt(provider, cred, opts);
}

/**
 * Record the same-session whoami user on a Kiro row saved before whoami named it (#6641).
 * Applies only while the row still holds the proven session's refresh token and profile ARN
 * and has no user yet; tokens, routing, plan and health are left exactly as stored.
 */
export async function bindKiroAccountUserEmail(
  accountId: string,
  proof: { profileArn: string; refresh: string; email: string },
): Promise<boolean> {
  return await mutateStore(store => {
    const account = store.kiro?.accounts.find(candidate => candidate.id === accountId);
    const credential = account?.credential;
    if (!credential || credential.email !== undefined) return false;
    if (credential.accountId !== proof.profileArn || credential.refresh !== proof.refresh) return false;
    credential.email = proof.email;
    return true;
  }, [accountId, proof]);
}

/** Native device approval always gets a new slot; no unverified identity can replace one. */
export async function appendKiroAccountFromDeviceLogin(
  cred: OAuthCredentials,
  opts: { assertBeforePersist?: () => void } = {},
): Promise<{ receipt: OAuthCredentialWriteReceipt; warning?: "duplicate_profile_arn" }> {
  const safe = normalizeCredential(cred);
  if (!safe || !safe.access || !safe.refresh) throw new Error("Invalid Kiro device credential");
  if (safe.kiro?.clientId || safe.kiro?.clientSecret) {
    if (!isStorableKiroClientPart(cred.kiro?.clientId) || !isStorableKiroClientPart(cred.kiro?.clientSecret)) {
      throw new Error("Invalid Kiro client registration");
    }
  }
  return await mutateStore(store => {
    const set = store.kiro;
    const id = distinctAccountId(safe, set?.accounts ?? []);
    const warning = safe.kiro?.profileArn && set?.accounts.some(a => a.credential.kiro?.profileArn === safe.kiro?.profileArn
      && (!safe.email || !a.credential.email || a.credential.email.toLowerCase() === safe.email.toLowerCase()))
      ? "duplicate_profile_arn" as const : undefined;
    const account: ProviderAccount = { id, credential: safe, addedAt: Date.now(), loginId: randomUUID(), loginOrigin: "kiro-device" };
    if (set) set.accounts.push(account);
    else store.kiro = { activeAccountId: id, accounts: [account] };
    const receipt: OAuthCredentialWriteReceipt = {
      provider: "kiro", accountId: id, credentialGeneration: credentialGeneration(safe),
      selectionRevision: store.kiro.selectionRevision,
      previousActiveAccountId: set?.activeAccountId, previousAccount: undefined,
    };
    return { receipt, ...(warning ? { warning } : {}) };
  }, [safe], {
    assertBeforePersist: opts.assertBeforePersist,
    finalizeResult: (result, store) => { result.receipt.selectionRevision = store.kiro?.selectionRevision; },
  });
}

/** Compensate one owned login write without deleting or selecting over concurrent work. */
export async function rollbackCredentialWriteIfMatch(
  receipt: OAuthCredentialWriteReceipt,
): Promise<"rolled-back" | "stale"> {
  return await mutateStore(store => {
    const set = store[receipt.provider];
    const index = set?.accounts.findIndex(account => account.id === receipt.accountId) ?? -1;
    if (!set || index < 0) return "stale" as const;
    const current = set.accounts[index]!;
    if (credentialGeneration(current.credential) !== receipt.credentialGeneration) return "stale" as const;
    // A later explicit selection of the same account owns that choice. Do not remove or rewrite
    // the selected slot underneath it; the failed login can report failure without erasing newer state.
    if (set.activeAccountId === receipt.accountId
      && set.selectionRevision !== receipt.selectionRevision) return "stale" as const;

    if (receipt.previousAccount) set.accounts[index] = structuredClone(receipt.previousAccount);
    else set.accounts.splice(index, 1);
    if (set.accounts.length === 0) {
      delete store[receipt.provider];
      return "rolled-back" as const;
    }
    if (set.activeAccountId === receipt.accountId) {
      const previousStillExists = receipt.previousActiveAccountId
        && set.accounts.some(account => account.id === receipt.previousActiveAccountId);
      set.activeAccountId = previousStillExists ? receipt.previousActiveAccountId! : set.accounts[0]!.id;
    }
    return "rolled-back" as const;
  }, [receipt]);
}

/**
 * Atomically insert or replace an identity-bearing credential and report the disposition.
 * Importers use this instead of a read-then-save pair so duplicate detection and persistence
 * happen inside the existing serialized temp-then-rename store mutation.
 */
export async function upsertCredentialByIdentity(
  provider: string,
  cred: OAuthCredentials,
): Promise<"inserted" | "updated"> {
  provider = oauthCredentialSlot(provider);
  if (isAnthropicInstanceId(provider)) assertAnthropicCredentialSource(provider, cred);
  const safe = normalizeCredential(cred);
  if (!safe || (!safe.accountId && !safe.email)) {
    throw new Error("Refusing to persist OAuth credential without verified identity");
  }
  return await mutateStore(store => {
    if (provider === "anthropic2") assertAnthropicInstanceLoginConfig(loadConfig(), provider);
    if (isAnthropicInstanceId(provider)) assertNoCrossAnthropicRegistration(store, provider, safe);
    const set = store[provider];
    const matchesEmailOnly = (account: ProviderAccount): boolean => {
      if (account.credential.accountId) return false;
      return Boolean(
        safe.email
        && account.credential.email
        && account.credential.email.trim().toLowerCase() === safe.email.trim().toLowerCase(),
      );
    };
    const existing = safe.accountId
      ? set?.accounts.find(account => account.credential.accountId === safe.accountId)
        ?? set?.accounts.find(matchesEmailOnly)
      : set?.accounts.find(matchesEmailOnly);
    if (existing && set) {
      existing.credential = safe;
      delete existing.needsReauth;
      delete existing.needsReauthReason;
      delete existing.refreshAttentionGeneration;
      set.activeAccountId ??= existing.id;
      return "updated";
    }
    const id = newAccountId(safe);
    const account: ProviderAccount = {
      id,
      credential: safe,
      addedAt: Date.now(),
    };
    if (set) {
      set.accounts.push(account);
      set.activeAccountId ??= id;
    } else {
      store[provider] = { activeAccountId: id, accounts: [account] };
    }
    return "inserted";
  }, [provider, safe], { assertBeforePersist: registrationPersistGuard(provider) });
}

/**
 * Remove the ACTIVE account; promote the first usable survivor when available.
 *
 * Returns what actually happened, which a caller cannot otherwise know. A read-then-remove
 * preflight is not equivalent: `mutateStore` serializes mutations, so between a caller's
 * `getAccountSet` check and its `removeCredential` call another process can remove the same
 * account, and both callers would then report a removal that only one of them performed.
 * Deciding inside the mutation is the only place the answer is true when it is returned.
 */
export async function removeCredential(provider: string): Promise<"removed" | "not-found"> {
  provider = oauthCredentialSlot(provider);
  return await mutateStore(store => {
    const set = store[provider];
    if (!set) return "not-found" as const;
    set.accounts = set.accounts.filter(a => a.id !== set.activeAccountId);
    if (set.accounts.length === 0) {
      delete store[provider];
      return "removed" as const;
    }
    set.activeAccountId = set.accounts.find(account => account.paused !== true && account.needsReauth !== true)?.id
      ?? set.accounts[0]!.id;
    return "removed" as const;
  }, [provider], {
    shouldPersist: result => result === "removed",
    scrubLegacyBackup: result => result === "removed" ? [provider] : [],
  });
}

// ---------------------------------------------------------------------------
// Multi-account API
// ---------------------------------------------------------------------------

export function getAccountSet(provider: string): ProviderAccountSet | null {
  return loadAuthStore()[oauthCredentialSlot(provider)] ?? null;
}

export function listAccounts(provider: string): ProviderAccount[] {
  return loadAuthStore()[oauthCredentialSlot(provider)]?.accounts ?? [];
}

export function listLiveOAuthAccountKeys(
  providerNames: ReadonlySet<string>,
): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const [provider, accountSet] of Object.entries(loadAuthStore())) {
    if (!providerNames.has(provider) && !oauthCredentialSiblingsOf(provider).some(row => providerNames.has(row))) continue;
    for (const account of accountSet.accounts) keys.add(`${provider}\0${account.id}`);
  }
  return keys;
}

export function getAccountCredential(provider: string, accountId: string): OAuthCredentials | null {
  return loadAuthStore()[oauthCredentialSlot(provider)]?.accounts.find(a => a.id === accountId)?.credential ?? null;
}

/**
 * Credential plus the account's reauth flag, from ONE store read.
 *
 * A caller that checks `needsReauth` separately pays a second `loadAuthStore`, which
 * chmods and re-parses the whole credential file. Returning both together lets an
 * account-scoped resolver reject a revoked account without that extra read.
 */
export function getAccountCredentialWithStatus(
  provider: string,
  accountId: string,
): { credential: OAuthCredentials; needsReauth: boolean; paused: boolean; proxy?: string } | null {
  provider = oauthCredentialSlot(provider);
  const account = loadAuthStore()[provider]?.accounts.find(a => a.id === accountId);
  if (!account?.credential) return null;
  return {
    credential: account.credential,
    needsReauth: account.needsReauth === true,
    paused: account.paused === true,
    ...(account.proxy ? { proxy: account.proxy } : {}),
  };
}

/**
 * Persist an explicit login/reauth credential for one account; runtime rotations use
 * mergeAccountCredential. Resolves false when nothing was written (the account is gone).
 */
export async function saveAccountCredential(
  provider: string,
  accountId: string,
  cred: OAuthCredentials,
  /**
   * `clearAutomaticPause`: only an operator's explicit reauthentication of this account may clear a
   * pause auto-pause recorded (#8398); other writers (Kiro's pre-login identity binding) leave it.
   * `assertAccounts`: re-checks a caller's decision against the rows this writer loaded, under the
   * lock and before the row changes; throwing aborts the write.
   */
  opts: {
    assertBeforePersist?: () => void; rotateLoginId?: boolean; clearAutomaticPause?: boolean;
    assertAccounts?: (accounts: readonly ProviderAccount[]) => void;
  } = {},
): Promise<boolean> {
  provider = oauthCredentialSlot(provider);
  if (isAnthropicInstanceId(provider)) assertAnthropicCredentialSource(provider, cred);
  const safe = normalizeCredential(cred);
  if (!safe) return false;
  let written = false;
  let pauseCleared = false;
  await mutateStore(store => {
    written = false;
    pauseCleared = false;
    if (provider === "anthropic2") assertAnthropicInstanceLoginConfig(loadConfig(), provider);
    if (isAnthropicInstanceId(provider)) assertNoCrossAnthropicRegistration(store, provider, safe);
    const set = store[provider];
    const account = set?.accounts.find(a => a.id === accountId);
    if (!set || !account) return;
    opts.assertAccounts?.(set.accounts);
    if (isAnthropicInstanceId(provider)) {
      assertAnthropicRefreshTokenOwnership(set.accounts, accountId, safe.refresh);
      account.credential = retainAnthropicExchangeScope(safe, account.credential);
    } else {
      account.credential = safe;
    }
    written = true;
    if (opts.rotateLoginId) account.loginId = randomUUID();
    delete account.needsReauth;
    delete account.needsReauthReason;
    delete account.refreshAttentionGeneration;
    if (opts.clearAutomaticPause === true && clearAutomaticPauseForLogin(set, account)) pauseCleared = true;
    // A pause that found no usable fallback leaves the active id on a paused row. Once this
    // reauthentication makes an unpaused account usable, hand the selection to it.
    const active = set.accounts.find(a => a.id === set.activeAccountId);
    if (active?.paused === true && account.paused !== true && account.id !== active.id) {
      set.activeAccountId = account.id;
      set.selectionRevision = randomUUID();
    }
  }, [provider, accountId, safe], { assertBeforePersist: registrationPersistGuard(provider, opts.assertBeforePersist) });
  if (pauseCleared) publishOAuthAccountPauseChange(provider);
  return written;
}

function accountSelection(set: ProviderAccountSet): OAuthAccountSelection {
  return {
    accountId: set.activeAccountId,
    ...(set.selectionRevision !== undefined ? { revision: set.selectionRevision } : {}),
  };
}

export function captureOAuthAccountSelection(provider: string): OAuthAccountSelection | null {
  const set = getAccountSet(provider);
  return set ? accountSelection(set) : null;
}

/**
 * Shared manual/automatic selection owner. An expected snapshot marks an automatic
 * proposal: validating an unchanged selection preserves its revision. An unconditional
 * (manual) selection always advances it, even when reselecting the current account.
 */
export async function commitOAuthAccountSelection(
  provider: string,
  accountId: string,
  options: {
    expectedSelection?: OAuthAccountSelection;
    expectedCredentialGeneration?: string;
    requireUsableAccount?: boolean;
  } = {},
): Promise<OAuthAccountSelection | null> {
  provider = oauthCredentialSlot(provider);
  // Snapshot caller-owned options before waiting for the serialized writer.
  const expected = options.expectedSelection ? { ...options.expectedSelection } : undefined;
  const { expectedCredentialGeneration, requireUsableAccount } = options;
  const valid = (set: ProviderAccountSet): boolean => {
    if (expected && (set.activeAccountId !== expected.accountId || set.selectionRevision !== expected.revision)) return false;
    const account = set.accounts.find(account => account.id === accountId);
    if (!account || account.paused === true || (requireUsableAccount && account.needsReauth === true)) return false;
    return expectedCredentialGeneration === undefined || credentialGeneration(account.credential) === expectedCredentialGeneration;
  };
  if (expected?.accountId === accountId) {
    // Ordinary admission is one synchronous read/validation, with no await, writer
    // queue, or persistence. A changed selection must still take the guarded writer.
    const set = getAccountSet(provider);
    return set && valid(set) ? accountSelection(set) : null;
  }
  return await mutateStore(store => {
    const set = store[provider];
    if (!set || !valid(set)) return null;
    if (!expected || set.activeAccountId !== accountId) {
      set.activeAccountId = accountId;
      set.selectionRevision = randomUUID();
    }
    return accountSelection(set);
  }, [provider, accountId, expected, expectedCredentialGeneration]);
}

export async function setActiveAccount(provider: string, accountId: string): Promise<boolean> {
  return (await commitOAuthAccountSelection(provider, accountId)) !== null;
}

export async function setAccountAlias(provider: string, accountId: string, alias: string | undefined): Promise<boolean> {
  provider = oauthCredentialSlot(provider);
  return await mutateStore(store => {
    const account = store[provider]?.accounts.find(a => a.id === accountId);
    if (!account) return false;
    if (alias) account.alias = alias;
    else delete account.alias;
    return true;
  }, [provider, accountId, alias]);
}

export async function setAccountProxy(provider: string, accountId: string, proxy: string | undefined | null): Promise<boolean> {
  provider = oauthCredentialSlot(provider);
  const trimmed = typeof proxy === "string" ? proxy.trim() : "";
  if (trimmed) {
    const error = providerEgressConfigError({ proxy: trimmed });
    if (error) throw new Error(error);
  }
  return await mutateStore(store => {
    const account = store[provider]?.accounts.find(a => a.id === accountId);
    if (!account) return false;
    if (trimmed) account.proxy = trimmed;
    else delete account.proxy;
    return true;
  }, [provider, accountId, trimmed || null]);
}

export type SetAccountPausedResult =
  | { status: "updated"; activeAccountId: string; activeAccountChanged: boolean }
  | { status: "unchanged"; activeAccountId: string; activeAccountChanged: boolean }
  /** A guarded resume found the pause or credential replaced since its health check. */
  | { status: "changed" }
  | { status: "not-found" };

/** Serialize policy with refresh/removal; stale pre-wait selection proposals must retry. */
export async function setAnthropicAccountThreshold(
  accountId: string,
  threshold: number | null,
  options: { assertBeforePersist?: () => void } = {},
): Promise<boolean> {
  return setAnthropicAccountThresholdForInstance("anthropic", accountId, threshold, options);
}

export async function setAnthropicAccountThresholdForInstance(
  instance: AnthropicInstanceId, accountId: string, threshold: number | null,
  options: { assertBeforePersist?: () => void } = {},
): Promise<boolean> {
  const normalizedThreshold = threshold === null ? null : parseAnthropicAccountThreshold(threshold);
  if (threshold !== null && normalizedThreshold === null) {
    throw new Error("threshold must be an integer 0-100 or null");
  }
  const result = await mutateStore(store => {
    const set = store[instance];
    const account = set?.accounts.find(row => row.id === accountId);
    if (!set || !account) return { status: "not-found" as const };
    if ((account.autoSwitchThresholdOverride ?? null) === normalizedThreshold) return { status: "unchanged" as const };
    const before = accountSelection(set);
    if (normalizedThreshold === null) delete account.autoSwitchThresholdOverride;
    else account.autoSwitchThresholdOverride = normalizedThreshold;
    set.selectionRevision = randomUUID();
    return { status: "updated" as const, before, after: accountSelection(set) };
  }, [instance, accountId, normalizedThreshold], { assertBeforePersist: options.assertBeforePersist, afterPersist: result => {
    if (result.status !== "updated") return;
    // Publish the policy-owned transition before the generic selection event. This
    // preserves an exact previous-revision manual intent without opening an ABA gap.
    publishOAuthAccountRoutingPolicyChange(Object.freeze({
      provider: instance,
      before: Object.freeze(result.before),
      after: Object.freeze(result.after),
    }));
  } });
  return result.status !== "not-found";
}

/** Persist an operator pause and move an active account to the next usable unpaused slot when available. */
export async function setAccountPaused(
  provider: string,
  accountId: string,
  paused: boolean,
  automatic?: { generation: string; pauseRevision?: string; details: import("../types/account-auto-pause").AccountPauseDetails; evidence?: import("../types/account-auto-pause").AccountPauseEvidence; isCurrent?: () => boolean; assertPolicyBeforePersist?: () => void },
  /** Resume only while the pause and credential are the ones a health check observed (#8398). */
  resumeGuard?: { generation: string; pauseRevision: string | undefined },
): Promise<SetAccountPausedResult> {
  provider = oauthCredentialSlot(provider);
  const result = await mutateStore(store => {
    const set = store[provider];
    const account = set?.accounts.find(candidate => candidate.id === accountId);
    if (!set || !account) return { status: "not-found" } as const;
    if (automatic && (automatic.isCurrent?.() === false || credentialGeneration(account.credential) !== automatic.generation
      || account.pauseRevision !== automatic.pauseRevision)) return { status: "not-found" } as const;
    if (resumeGuard && (paused || account.paused !== true || account.pauseRevision !== resumeGuard.pauseRevision
      || credentialGeneration(account.credential) !== resumeGuard.generation)) return { status: "changed" } as const;
    if (paused && account.paused === true) {
      return { status: "unchanged", activeAccountId: set.activeAccountId, activeAccountChanged: false } as const;
    }

    if (paused) account.paused = true;
    else delete account.paused;
    account.pauseRevision = randomUUID();
    if (automatic) account.pauseDetails = automatic.details;
    else delete account.pauseDetails;
    if (automatic?.evidence) account.pauseEvidence = automatic.evidence;
    else delete account.pauseEvidence;
    // Pause is part of selection eligibility even when the operator changes a non-active
    // account. Bump the provider selection revision so observers receive the existing
    // post-persistence roster invalidation and stale automatic proposals cannot commit.
    set.selectionRevision = randomUUID();

    let activeAccountChanged = false;
    if (paused && set.activeAccountId === accountId) {
      const start = set.accounts.findIndex(candidate => candidate.id === accountId);
      const ring = [...set.accounts.slice(start + 1), ...set.accounts.slice(0, start)];
      const fallback = ring.find(candidate => candidate.paused !== true && candidate.needsReauth !== true
        && !(provider === "anthropic" && candidate.credential.source === "local-cli"
          && candidate.credential.expires <= Date.now() + REFRESH_SKEW_MS));
      if (fallback) {
        set.activeAccountId = fallback.id;
        set.selectionRevision = randomUUID();
        activeAccountChanged = true;
      }
    } else if (!paused) {
      // If all accounts had been paused, the active id still points at a paused
      // slot. Resuming the first usable account must restore a usable selection.
      const active = set.accounts.find(candidate => candidate.id === set.activeAccountId);
      if ((!active || active.paused === true || active.needsReauth === true) && account.needsReauth !== true) {
        set.activeAccountId = accountId;
        set.selectionRevision = randomUUID();
        activeAccountChanged = true;
      }
    }

    return {
      status: "updated",
      activeAccountId: set.activeAccountId,
      activeAccountChanged,
    } as const;
  }, [provider, accountId, paused], { withConfigLock: !!automatic, assertBeforePersist: () => {
    automatic?.assertPolicyBeforePersist?.();
    if (automatic?.isCurrent?.() === false) throw new Error("Account auto-pause policy changed before persistence");
  } });
  if (result.status === "updated") publishOAuthAccountPauseChange(provider);
  return result;
}

/** Remove one account by id; active removal promotes the first usable survivor when available. */
export async function removeAccount(provider: string, accountId: string): Promise<boolean> {
  provider = oauthCredentialSlot(provider);
  const removed = await mutateStore(store => {
    const set = store[provider];
    if (!set) return false;
    const before = set.accounts.length;
    set.accounts = set.accounts.filter(a => a.id !== accountId);
    if (set.accounts.length === before) return false;
    if (set.accounts.length === 0) {
      delete store[provider];
      return true;
    }
    if (set.activeAccountId === accountId) {
      const next = set.accounts.find(account => account.paused !== true && account.needsReauth !== true)
        ?? set.accounts[0]!;
      set.activeAccountId = next.id;
    }
    return true;
  }, [provider, accountId], { scrubLegacyBackup: removed => removed ? [provider] : [] });
  return removed;
}

/**
 * Replace or clear a provider account set (provider deletion, transactional Kiro add-account
 * rollback). Clearing a provider that had credentials is a destructive mutation, so it also removes
 * the provider from the legacy downgrade backup, like logout and account deletion. A non-empty
 * replacement leaves the backup alone: a future caller that removes accounts through a
 * replacement needs its own decision here.
 */
export async function replaceProviderAccountSet(
  provider: string,
  set: ProviderAccountSet | null,
): Promise<void> {
  provider = oauthCredentialSlot(provider);
  await mutateStore(store => {
    if (!set || set.accounts.length === 0) {
      const cleared = store[provider] !== undefined;
      delete store[provider];
      return cleared;
    }
    store[provider] = {
      activeAccountId: set.activeAccountId,
      accounts: set.accounts.map(account => ({
        id: account.id,
        credential: { ...account.credential, ...(account.credential.kiro ? { kiro: { ...account.credential.kiro } } : {}) },
        ...(account.alias ? { alias: account.alias } : {}),
        ...(account.needsReauth ? { needsReauth: true } : {}),
        ...(account.refreshAttentionGeneration ? { refreshAttentionGeneration: account.refreshAttentionGeneration } : {}),
        ...(account.paused ? { paused: true } : {}),
        ...(account.pauseDetails ? { pauseDetails: account.pauseDetails } : {}),
        ...(account.pauseDetails && account.pauseEvidence ? { pauseEvidence: account.pauseEvidence } : {}),
        ...(account.pauseRevision ? { pauseRevision: account.pauseRevision } : {}),
        ...(account.autoSwitchThresholdOverride !== undefined ? { autoSwitchThresholdOverride: account.autoSwitchThresholdOverride } : {}),
        ...(account.needsReauthReason === "verify_account" ? { needsReauthReason: account.needsReauthReason, ...(account.needsReauthCause === "tos_violation" ? { needsReauthCause: account.needsReauthCause } : {}) } : {}),
        ...(account.addedAt !== undefined ? { addedAt: account.addedAt } : {}),
        ...(account.loginId ? { loginId: account.loginId } : {}),
        ...(account.proxy ? { proxy: account.proxy } : {}),
      })),
    };
    return false;
  }, [provider, set], { scrubLegacyBackup: cleared => cleared ? [provider] : [] });
}

export type ProviderCredentialRekeyOutcome = "moved" | "absent" | "conflict";

/**
 * Clear `provider`'s login slot unless `retain()` reports that a remaining row still signs in
 * through it. `retain` runs inside the serialized store write, so a row published while this
 * release waited is seen before the credential is removed. Returns whether a slot was cleared.
 */
export async function releaseProviderAccountSetUnlessRetained(
  provider: string,
  retain: () => boolean,
): Promise<"released" | "retained"> {
  provider = oauthCredentialSlot(provider);
  return mutateStore<"released" | "retained">(store => {
    if (retain()) return "retained";
    delete store[provider];
    return "released";
  }, [provider], { scrubLegacyBackup: outcome => outcome === "released" ? [provider] : [] });
}

/**
 * Move a provider's whole account set to a different provider key.
 *
 * Used by provider-id merge migrations (e.g. devin-cli -> devin): the
 * credential itself stays valid under the canonical id, only the slot name is
 * stale. The move goes through mutateStore so it takes the same file lock and
 * revision bookkeeping as every other auth.json write.
 *
 * Both slots occupied is a REFUSAL, not a merge: two account sets may belong
 * to different humans, and picking a survivor is a user decision, so the
 * outcome is reported and both are left in place.
 *
 * Orphaned auth.refresh.<provider>.<hash>.json intent files are not moved.
 * They are keyed by provider name plus an account-id hash, so a file left
 * under the old id simply never matches a lookup again — harmless litter, and
 * rewriting them would have to guess at an intent's in-flight state anyway.
 */
export async function rekeyProviderCredentials(
  from: string,
  to: string,
): Promise<ProviderCredentialRekeyOutcome> {
  return await mutateStore(store => {
    const source = store[from];
    if (!source) return "absent";
    if (store[to]) return "conflict";
    store[to] = source;
    delete store[from];
    return "moved";
  }, [from, to]);
}

/** A suspension is stored as a verify hold plus its cause, so older builds keep the hold. */
function applyReauthReason(account: ProviderAccount, reason: "verify_account" | "tos_violation" | undefined): void {
  if (reason === undefined) return;
  account.needsReauthReason = "verify_account";
  if (reason === "tos_violation") account.needsReauthCause = "tos_violation";
}

export async function markAccountNeedsReauth(
  provider: string,
  accountId: string,
  needsReauth: boolean,
  reason?: "verify_account" | "tos_violation",
  writerGeneration = captureConfigGeneration(),
): Promise<void> {
  provider = oauthCredentialSlot(provider);
  if (writerGeneration < lastReconciledGeneration && !liveOAuthAccountKeys.has(oauthAccountKey(provider, accountId))) return;
  await mutateStore(store => {
    const account = store[provider]?.accounts.find(a => a.id === accountId);
    if (!account) return;
    if (needsReauth) {
      account.needsReauth = true;
      applyReauthReason(account, reason);
    } else {
      delete account.needsReauth;
      delete account.needsReauthReason;
      delete account.needsReauthCause;
    }
  }, [provider, accountId]);
}

export async function mergeAccountCredential(
  provider: string,
  accountId: string,
  credential: OAuthCredentials,
  opts: {
    expectedGeneration?: string;
    afterPrePersistRead?: () => void | Promise<void>;
    assertOwnership?: (store: AuthStore) => void;
    keepReauthMarkedAfterDispatch?: boolean;
  } = {},
): Promise<{ superseded: false } | { superseded: true; stored: OAuthCredentials }> {
  provider = oauthCredentialSlot(provider);
  const safe = normalizeCredential(credential);
  if (!safe) throw new Error("Refusing to persist invalid OAuth credential");
  if (isAnthropicInstanceId(provider)) assertAnthropicCredentialSource(provider, safe);
  return await mutateStore(async store => {
    await opts.afterPrePersistRead?.();
    const account = store[provider]?.accounts.find(x => x.id === accountId);
    if (!account) throw new Error(`OAuth account disappeared before persist: ${provider}`);
    if (opts.expectedGeneration !== undefined && credentialGeneration(account.credential) !== opts.expectedGeneration) {
      return { superseded: true, stored: account.credential };
    }
    opts.assertOwnership?.(store);
    account.credential = safe;
    delete account.refreshAttentionGeneration;
    if (account.needsReauthReason !== "verify_account" && !(opts.keepReauthMarkedAfterDispatch && account.needsReauth)) {
      delete account.needsReauth;
      delete account.needsReauthReason;
    }
    return { superseded: false };
  }, [provider, accountId, safe, opts.expectedGeneration]);
}
// A late refresh failure must not change an operator-paused account's health. Check under
// the mutation lock, not before awaiting it, so a concurrent pause cannot be overwritten.
export async function markAccountNeedsReauthIfGeneration(
  provider: string,
  accountId: string,
  generation: string,
  writerGeneration = captureConfigGeneration(),
  reason?: "verify_account" | "tos_violation",
  isCurrent?: (store: AuthStore) => boolean,
): Promise<boolean> {
  provider = oauthCredentialSlot(provider);
  const key = oauthAccountKey(provider, accountId);
  if (writerGeneration < lastReconciledGeneration && !liveOAuthAccountKeys.has(key)) return false;
  return await mutateStore(store => {
    const account = store[provider]?.accounts.find(x => x.id === accountId);
    if (!account?.credential || account.paused || credentialGeneration(account.credential) !== generation) return false;
    if (writerGeneration < lastReconciledGeneration && !liveOAuthAccountKeys.has(key)) return false;
    if (isCurrent && !isCurrent(store)) return false;
    account.needsReauth = true;
    applyReauthReason(account, reason);
    return true;
  }, [provider, accountId, generation]);
}

/** Attention is projected only; refresh selection continues to use the stored terminal flag. */
export function accountNeedsReauthForStatus(provider: string, account: ProviderAccount, now = Date.now()): boolean {
  return account.needsReauth === true || (provider === "kiro" && account.credential.expires <= now
    && account.refreshAttentionGeneration === credentialGeneration(account.credential));
}

/** Record refresh evidence under the same generation/config/pause fences as terminal health. */
export async function markAccountRefreshAttentionIfGeneration(
  provider: string, accountId: string, generation: string, writerGeneration = captureConfigGeneration(),
): Promise<boolean> {
  if (provider !== "kiro") return false;
  const key = oauthAccountKey(provider, accountId);
  return await mutateStore(store => {
    const account = store[provider]?.accounts.find(a => a.id === accountId);
    if (!account || account.paused || credentialGeneration(account.credential) !== generation) return false;
    if (writerGeneration < lastReconciledGeneration && !liveOAuthAccountKeys.has(key)) return false;
    account.refreshAttentionGeneration = generation;
    return true;
  }, [provider, accountId, generation]);
}
