import { accessSync, constants, existsSync } from "node:fs";
import { dirname } from "node:path";
import { getConfigDir, readConfigDiagnostics } from "../config";
import type { LiveProxy } from "../server/proxy-liveness";
import { RETIRED_GOOGLE_ANTIGRAVITY_MESSAGE, RETIRED_GOOGLE_ANTIGRAVITY_PROVIDER, usesRetiredWebSearchBackend } from "../providers/retired-google-antigravity";
import { maskAccountId } from "../lib/privacy";
import { tokenCollidesWithAdmin } from "../lib/admin-secrets";
import { readInstalledServiceToken } from "../lib/service-secrets";
import { LOCAL_MANAGEMENT_READ_PATHS } from "../lib/local-management-capability";
import { inspectNativeCodexOwnership, type OwnershipInspection } from "../integrations/native/ownership-preflight";
import { CODEX_REAUTH_ACTION, collectOAuthHealthEntriesForCli, MASKED_ACCOUNT_FALLBACK, type OAuthHealthEntry } from "../oauth/health";
import { getAccountSet, getAuthRefreshIntentLockPath, getAuthStorePath } from "../oauth/store";
import {
  fetchBoundLocalManagementRead,
  type LocalManagementReadDeps,
} from "../server/local-management-read-client";

/** The live proxy’s native-main admission report, or why it could not be read. */
export type NativeMainAdmissionBlockReason =
  | "foreign-ownership"
  | "ownership-unknown"
  | "recovery-pending"
  | "manual-recovery"
  | "owner-conflict"
  | "owner-unavailable"
  | "stage-cleanup-required";

export type NativeMainAdmissionReport =
  | { status: "ready" }
  | { status: "blocked"; reason: NativeMainAdmissionBlockReason }
  | { status: "unavailable"; reason: string };

const NATIVE_MAIN_ADMISSION_BLOCK_REASONS: ReadonlySet<string> = new Set([
  "foreign-ownership", "ownership-unknown", "recovery-pending", "manual-recovery",
  "owner-conflict", "owner-unavailable", "stage-cleanup-required",
]);

function isNativeMainAdmissionBlockReason(value: unknown): value is NativeMainAdmissionBlockReason {
  return typeof value === "string" && NATIVE_MAIN_ADMISSION_BLOCK_REASONS.has(value);
}

/**
 * Read native-main admission from the running proxy, never this doctor process.
 *
 * A separate `epx doctor` run has its own process-global gate, usually `ready`, while the
 * proxy answering native traffic can be fenced. The proxy's side-effect-free admission
 * endpoint carries its own admissionStatus; the bound read stays on the existing short-lived,
 * path-signed capability rather than exposing the admin token to doctor. An older proxy
 * without that route answers 404, which is reported as unavailable.
 */
export async function fetchNativeMainAdmission(
  target: LiveProxy,
  deps: LocalManagementReadDeps = {},
): Promise<NativeMainAdmissionReport> {
  const read = await fetchBoundLocalManagementRead(
    target,
    LOCAL_MANAGEMENT_READ_PATHS.nativeMainAdmission,
    { timeoutMs: 4_000, ...deps, requireResponseProof: true },
  );
  if (read.kind !== "response") return { status: "unavailable", reason: read.reason };
  if (read.response.status === 401 || read.response.status === 403) return { status: "unavailable", reason: "unauthorized" };
  if (!read.response.ok) return { status: "unavailable", reason: `http ${read.response.status}` };
  let payload: unknown;
  try { payload = await read.response.json(); } catch { return { status: "unavailable", reason: "malformed" }; }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return { status: "unavailable", reason: "malformed" };
  const row = payload as Record<string, unknown>;
  if (row.admissionStatus !== "ready" && row.admissionStatus !== "blocked") return { status: "unavailable", reason: "malformed" };
  if (row.admissionStatus === "ready") return { status: "ready" };
  if (!isNativeMainAdmissionBlockReason(row.admissionBlockReason)) return { status: "unavailable", reason: "malformed" };
  return { status: "blocked", reason: row.admissionBlockReason };
}

/** Ownership fences whose cause a local, read-only re-inspection can name. */
export function isOwnershipFence(report: NativeMainAdmissionReport): boolean {
  return report.status === "blocked" && (report.reason === "ownership-unknown" || report.reason === "foreign-ownership");
}

/**
 * The proxy reports only the fence category (its admission route stays free of paths), so
 * repeat the same read-only inspection here to say which file or registration failed.
 */
export function localOwnershipRecheck(inspect = inspectNativeCodexOwnership): OwnershipInspection {
  try { return inspect(); }
  catch (error) { return { ownership: "unknown", reason: `inspection failed: ${error instanceof Error ? error.message : String(error)}` }; }
}

export function formatNativeMainAdmissionLines(report: NativeMainAdmissionReport, recheck?: OwnershipInspection): string[] {
  if (report.status === "blocked") {
    const homeGuidance = report.reason === "foreign-ownership"
      ? "Repair the service definition and restart the proxy so it uses the recorded CODEX_HOME."
      : report.reason === "ownership-unknown"
        ? "Resolve native Codex ownership evidence, then restart the proxy."
        : report.reason === "owner-conflict" || report.reason === "owner-unavailable"
          ? "Ensure exactly one EasyProxy proxy owns CODEX_HOME, then restart the proxy."
          : report.reason === "recovery-pending" || report.reason === "manual-recovery"
            ? "Run `epx account main recover` and inspect native-profile doctor before retrying."
            : "Inspect native-profile doctor and clean up the pending staging state before retrying.";
    return [
      `  !!  native-main admission is fenced (reason: ${report.reason})`,
      `       Native model requests return 503 until this clears. ${homeGuidance}`,
      ...(recheck ? [`       Local re-check (${recheck.ownership}): ${recheck.reason}`] : []),
    ];
  }
  if (report.status === "unavailable") {
    return ["  --  native-main admission unavailable from the running proxy"];
  }
  return [];
}


export type OAuthDoctorCheck = { level: "OK" | "WARN" | "FAIL"; message: string };

/**
 * Whether any FAIL-level condition was seen during this `runDoctor` pass.
 *
 * Module-scoped and reset at the top of `runDoctor` rather than threaded through, because
 * `runDoctor` reports by direct `console.log` across a dozen sections and has no checks
 * collection to inspect. Reset matters for the test suite, which calls `runDoctor` several
 * times in one process; a sticky flag would make the second call fail because the first did.
 */

function pathIsWritable(path: string): boolean {
  try {
    // Directories need execute/search as well as write for create+rename.
    accessSync(path, constants.W_OK | constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Observe-only: can we atomically replace auth.json (sibling tmp + rename)? */
function isOAuthCredentialStorageWritable(): boolean {
  const storePath = getAuthStorePath();
  const dir = existsSync(storePath) ? dirname(storePath) : getConfigDir();
  if (existsSync(dir)) return pathIsWritable(dir);
  // Config dir missing: check nearest existing ancestor (no mkdir — observe-only).
  let parent = dirname(dir);
  for (let i = 0; i < 8; i++) {
    if (existsSync(parent)) return pathIsWritable(parent);
    const next = dirname(parent);
    if (next === parent) break;
    parent = next;
  }
  return false;
}

/** Observe-only: refresh lock paths resolve and their parent dir is writable. */
function isOAuthRefreshSingleFlightReady(): boolean {
  try {
    const sample = getAuthRefreshIntentLockPath("doctor-probe", "probe-account");
    if (!sample.includes("auth.refresh.")) return false;
    const dir = getConfigDir();
    if (existsSync(dir)) return pathIsWritable(dir);
    return isOAuthCredentialStorageWritable();
  } catch {
    return false;
  }
}

function actionForDoctorEntry(entry: OAuthHealthEntry): string {
  if (entry.action) return entry.action;
  if (entry.provider === "codex") {
    return CODEX_REAUTH_ACTION;
  }
  if (entry.health.status === "warning" && entry.health.reason === "stale_credentials") {
    return `run \`epx login ${entry.provider}\``;
  }
  if (entry.health.status === "warning" && entry.health.reason === "metadata_mismatch") {
    return `run \`epx login ${entry.provider}\` to refresh credentials`;
  }
  return `run \`epx doctor\` again after fixing OAuth state for ${entry.provider}`;
}

function describeDoctorHealth(entry: OAuthHealthEntry): string {
  const masked = maskAccountId(entry.accountId) ?? MASKED_ACCOUNT_FALLBACK;
  const health = entry.health;
  switch (health.status) {
    case "reauth_required":
      return `Account ${masked} requires reauthentication`;
    case "cooldown":
      return health.reason === "rate_limit"
        ? `Account ${masked} is rate limited until ${health.until}`
        : `Account ${masked} is quota limited until ${health.until}`;
    case "warning": {
      const reason = health.reason;
      switch (reason) {
        case "refresh_conflict":
          return `Account ${masked} has a refresh conflict`;
        case "metadata_mismatch":
          return `Account ${masked} has a metadata mismatch`;
        case "stale_credentials":
          return `Account ${masked} has incomplete credentials`;
        case "validation_pending":
          return `Account ${masked} is awaiting validation`;
        default: {
          const _exhaustive: never = reason;
          return _exhaustive;
        }
      }
    }
    case "healthy":
      return `Account ${masked} is healthy`;
  }
}

/**
 * Detect the management/data-plane credential collision behind #2696.
 *
 * The service exports the service token file as `EASYPROXY_API_AUTH_TOKEN` before
 * starting the proxy. When that value is the admin token, the server treats the
 * management credential as a data-plane admission secret and fences the ENTIRE
 * management plane closed at boot: every `/api/*` returns 503, including on a loopback
 * install that never needed a data-plane secret.
 *
 * `assertNotAdminToken` in src/service.ts now refuses to create this state, but an
 * install made before that guard existed is already broken on disk, and the symptom
 * (every management command failing) points nowhere. This is the check that names it.
 *
 * Observe-only, like the rest of doctor: it compares shapes and never prints, logs, or
 * returns a credential value.
 */
export function dataPlaneCredentialCollisionCheck(
  env: NodeJS.ProcessEnv = process.env,
  installedServiceToken: string | null = readInstalledServiceToken(),
): OAuthDoctorCheck {
  const dataPlane = env.EASYPROXY_API_AUTH_TOKEN?.trim() || installedServiceToken?.trim() || "";
  if (!dataPlane) {
    return { level: "OK", message: "No data-plane token is set, so it cannot collide with the management token." };
  }
  // Same comparison as assertNotAdminToken: minted prefix or configuredAdminToken
  // (env or admin-api-token file). The file token is the one the service wrapper
  // actually exports; inspecting only the doctor process env reported OK on every
  // already-broken install (#2696).
  if (!tokenCollidesWithAdmin(dataPlane, env)) {
    return { level: "OK", message: "Data-plane and management credentials are distinct." };
  }
  return {
    // Not a degradation: while this holds, every /api/* returns 503 and no epx
    // management command can work at all.
    level: "FAIL",
    message:
      "The data-plane secret (EASYPROXY_API_AUTH_TOKEN or the service token file) holds the "
      + "management (admin) token, so the proxy fences the whole management API closed and "
      + "every epx management command fails with 503. "
      + "Action: unset EASYPROXY_API_AUTH_TOKEN, replace the service token file with a distinct "
      + "data-plane key, then re-run `epx service install` and restart the proxy",
  };
}

/**
 * OAuth reliability checks for `epx doctor`. Observe-only: never mutates
 * credentials, locks, or networking. Every WARN includes a recovery Action.
 */
export async function collectOAuthDoctorChecks(
  now = Date.now(),
  deps: Parameters<typeof collectOAuthHealthEntriesForCli>[1] = {},
): Promise<OAuthDoctorCheck[]> {
  const checks: OAuthDoctorCheck[] = [];

  checks.push(dataPlaneCredentialCollisionCheck());

  if (isOAuthCredentialStorageWritable()) {
    checks.push({ level: "OK", message: "OAuth credential storage directory is writable for atomic auth.json updates." });
  } else {
    checks.push({
      level: "WARN",
      message:
        "OAuth credential storage directory is not writable. Action: fix permissions on EASYPROXY_HOME so epx can create temp files and rename auth.json",
    });
  }

  if (isOAuthRefreshSingleFlightReady()) {
    checks.push({ level: "OK", message: "Token refresh single-flight is active." });
  } else {
    checks.push({
      level: "WARN",
      message:
        "Token refresh single-flight is unavailable. Action: fix permissions on EASYPROXY_HOME so epx can create refresh lock files",
    });
  }

  const loadedConfig = readConfigDiagnostics().config;
  if (loadedConfig.providers?.[RETIRED_GOOGLE_ANTIGRAVITY_PROVIDER] !== undefined
    || usesRetiredWebSearchBackend(loadedConfig)
    || getAccountSet(RETIRED_GOOGLE_ANTIGRAVITY_PROVIDER)) {
    checks.push({ level: "WARN", message: RETIRED_GOOGLE_ANTIGRAVITY_MESSAGE });
  }

  const report = await collectOAuthHealthEntriesForCli(now, deps);
  if (report.codexHealthSource === "unavailable") {
    checks.push({
      level: "WARN",
      message:
        "Codex account health unavailable (proxy not running). Action: start the proxy and re-run `epx doctor` to inspect live cooldown/reauth",
    });
  } else if (report.codexHealthSource === "management-auth-failed") {
    checks.push({
      level: "WARN",
      message:
        "Codex account health unavailable (proxy running; management authentication failed). Action: verify the admin token configuration, restart the proxy, and re-run `epx doctor`",
    });
  } else if (report.codexHealthSource === "management-api-unavailable") {
    checks.push({
      level: "WARN",
      message:
        "Codex account health unavailable (proxy running; management API response failed). Action: inspect the proxy service log, restart the proxy if needed, and re-run `epx doctor`",
    });
  }
  for (const entry of report.entries) {
    if (entry.health.status === "healthy") continue;
    const action = actionForDoctorEntry(entry);
    checks.push({
      level: "WARN",
      message: `${describeDoctorHealth(entry)}. Action: ${action}`,
    });
  }

  // Build-time / architecture note — not a runtime fabrication scanner.
  checks.push({
    level: "OK",
    message: "Codex forward path uses pass-through client metadata (build-time invariant; not a runtime scan).",
  });

  return checks;
}

