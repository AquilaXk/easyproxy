/**
 * `epx doctor` - read-only environment diagnostics.
 *
 * Explains WHY ChatGPT quota may never populate (and thus why account
 * auto-switch can appear stuck), especially on WSL2 where outbound fetch to
 * chatgpt.com can be blocked by NAT/DNS/VPN/proxy differences. Observe-only:
 * it never sets proxy env, relocates state dirs, mutates quota, or changes
 * networking. See devlog/_plan/260630_wsl-account-autoswitch/30_*.
 */
import { cliCommandDoctorChecks, collectCliPathDiagnostics } from "./cli-path-diagnostics";
import { collectBundledBunDiagnostic, formatBundledBunDiagnosticLines } from "./bundled-bun-diagnostic";
import { accessSync, constants, existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { getConfigDir, getConfigPath, readConfigDiagnostics } from "../config";
import { readPid } from "../config/process-state";
import { inspectDesktopSupervision } from "../service/desktop-supervision.mjs";
import { fetchLiveStartupHealth, probeUncleanExitState, selectStatusStartupHealth } from "./status";
import { findLiveProxy, probeHostname, type LiveProxy } from "../server/proxy-liveness";
import { directLocalHttpFetch } from "../server/direct-local-http";
import { BUN_RUNTIME_SOURCES } from "../lib/bun-runtime";
import type { BunRuntimeSource } from "../lib/bun-runtime";
import { maskAccountId } from "../lib/privacy";
import { tokenCollidesWithAdmin } from "../lib/admin-secrets";
import { readInstalledServiceToken } from "../lib/service-secrets";
import { PROXY_ENV_KEYS, proxyEnvPresent } from "../lib/proxy-env";
import { LOCAL_MANAGEMENT_READ_PATHS } from "../lib/local-management-capability";
import { readCodexTokens } from "../codex/auth-collision";
import { withNativeMainSharedClaim } from "../codex/native-main-claim";
import { inspectNativeCodexOwnership, type OwnershipInspection } from "../integrations/native/ownership-preflight";
import { probeNativeProfileRecoveryState, resolveNativeProfileContext } from "../codex/native-profile-store";
import { NativeProfileError } from "../codex/native-profile-types";
import { collectOrcaCodexHomeDiagnostic, resolveCodexHomeDir as resolveCodexHomeDirImpl, isWslRuntime, listWslWindowsCodexHomes, wslAutomountRoot, type CodexHomeDeps } from "../codex/home";
import {
  scanCodexAgentRolesWithTomlModelFallback,
  scanEasyproxyDerivedCodexAgentRolesWithoutModelPin,
} from "../codex/subagent-model-fallback";
import { readCatalog, readCodexCatalogPath, readConfiguredDefaultModel } from "../codex/catalog/parsing";
import { diagnoseCodexShim, findCodexOnPath, isWindowsInteropDir, type CodexShimDiagnostic } from "../codex/shim";
import { overlayActivationHint } from "../codex/shim-overlay";
import { providerTableString, rootTomlString } from "../codex/injected-marker";
import { countPendingEasyproxyHistory } from "../codex/history-provider";
import {
  inspectCodexCoordinator,
  recoverZeroByteCodexCoordinator,
  type CodexCoordinatorDiagnostic,
} from "../codex/coordinator-doctor";
import {
  inspectAbandonedResponseStateTemps,
  inspectResponseSpillStorage,
  reclaimAbandonedResponseStateTemps,
  type ResponseSpillDirInspection,
  type ResponseStateTempRecoveryResult,
} from "../responses/state";
import {
  CodexUserIdentityRefusal,
  probeCodexCoordinatorNamespace,
  resolveEffectiveUserIdentity,
} from "../codex/user-identity";
import { isCanonicalOpenAiForwardProvider } from "../providers/openai-tiers-destination";
import type { EpxProviderConfig } from "../types/provider";
import { routedProviderConfig } from "../router";
import { collectProjectCodexConfigWarnings, formatProjectCodexConfigWarningsForDoctor } from "../codex/project-config-warnings";
import {
  collectLegacyCodexConfigKeyDiagnostics,
  formatLegacyCodexConfigKeyDiagnosticsForDoctor,
} from "../codex/legacy-config-keys";
import { collectStartupHealth, formatStartupRoutingDetail, startupHealthSummary } from "../codex/autostart-health";
import { collectDesktopSystemProxy, formatDesktopSystemProxyLines } from "../claude/desktop-system-proxy";
import {
  displayCodexRuntimePath,
  effortClampAppliesToRuntime,
  liveRemovedEfforts,
  loadLastEffortClamp,
  persistCodexRuntimeAsync,
  resolveAndPersistCodexRuntimeAsync,
  resolveCodexRuntime,
} from "../codex/runtime";
import { CODEX_REAUTH_ACTION, collectOAuthHealthEntriesForCli, MASKED_ACCOUNT_FALLBACK, type OAuthHealthEntry } from "../oauth/health";
import { getAccountSet, getAuthRefreshIntentLockPath, getAuthStorePath } from "../oauth/store";
import { RETIRED_GOOGLE_ANTIGRAVITY_MESSAGE, RETIRED_GOOGLE_ANTIGRAVITY_PROVIDER, usesRetiredWebSearchBackend } from "../providers/retired-google-antigravity";
import {
  fetchBoundLocalManagementRead,
  type LocalManagementReadDeps,
} from "../server/local-management-read-client";

export * from "./doctor-oauth";
export * from "./doctor-system";
import {
  collectOAuthDoctorChecks,
  dataPlaneCredentialCollisionCheck,
  fetchNativeMainAdmission,
  formatNativeMainAdmissionLines,
  isOwnershipFence,
  localOwnershipRecheck,
} from "./doctor-oauth";
import {
  RECLAIM_RESPONSE_TEMPS_FLAG,
  RECOVER_ZERO_BYTE_COORDINATOR_FLAG,
  RESPONSE_TEMP_RECLAIM_MAX_CLEANUPS,
  WHAM_USAGE_URL,
  chatgptPublicEndpointHint,
  collectCodexEnvKeyReadiness,
  collectConfiguredProxy,
  collectPaths,
  collectProviderApiKeyDiagnostics,
  collectProxyEnv,
  collectRunningProxyEnv,
  collectWslDualInstall,
  detectFsType,
  fetchServiceMemory,
  formatCodexShimDoctorLines,
  formatCoordinatorDoctorLines,
  formatResponseSpillLines,
  formatResponseTempLines,
  formatServiceMemoryLines,
  probeWham,
  proxyDownRestartHint,
  readMounts,
} from "./doctor-system";

export { resolveCodexHomeDir } from "../codex/home";

/**
 * `FAIL` exists for a condition that makes the surface unusable rather than degraded.
 * A review of the #2696 work pointed out that reporting a fully fenced management plane
 * — every `/api/*` returning 503 — at the same level as a directory-permission note
 * misleads the reader about severity.
 *
 * Doctor's own exit code still belongs to the uniform contract in wp3b (devlog 025);
 * this type only fixes what the operator is told.
 */
let doctorSawFailure = false;

function recordDoctorFailure(): void {
  doctorSawFailure = true;
}

/** True when the last `runDoctor` pass saw a FAIL-level condition. */
export function doctorFailed(): boolean {
  return doctorSawFailure;
}


const EXPOSED_MODELS_TIMEOUT_MS = 8000;

/**
 * Whether Codex's pinned default model is one this proxy exposes (#4646).
 *
 * Three states, not two. Reporting "not exposed" when the exposed set could not be read would
 * be a fabricated failure on exactly the installs least able to check it (proxy down, catalog
 * never synced), so an unreadable set is its own verdict.
 */
export type DefaultModelExposureStatus = "not_configured" | "exposed" | "not_exposed" | "undeterminable";

export interface DefaultModelExposure {
  status: DefaultModelExposureStatus;
  /** The configured pin, or null when Codex's config.toml has no root `model`. */
  model: string | null;
  /** Which surface answered; null when neither could be read. */
  source: "proxy" | "catalog" | null;
  detail: string;
  action?: string;
}

/** Exactly the catalog's own `RawEntry` shape, so an on-disk row needs no conversion. */
type CatalogVisibilityRow = Record<string, unknown>;
type ExposedModelsFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
const EXPOSED_MODELS_MAX_ROWS = 10_000;
const EXPOSED_MODEL_ID_MAX_LENGTH = 1_024;

export interface DefaultModelExposureDeps {
  readConfiguredModelFn?: () => string | null;
  /** The live proxy doctor already resolved, or null/absent when none is running. */
  live?: LiveProxy | null;
  fetchFn?: ExposedModelsFetch;
  readCatalogModelsFn?: () => readonly CatalogVisibilityRow[] | null;
}

/**
 * Ids the running proxy advertises, or null when the read did not produce a usable answer.
 *
 * Null is deliberately indistinguishable across transport failure, a non-200, and a malformed
 * body, because every one of them means the same thing to the caller: this surface did not
 * answer, ask the next one. The 401 case is real rather than theoretical — `/v1/models` requires
 * data-plane admission on a non-loopback bind (`isApiAuthRequired`), and doctor deliberately
 * holds no data-plane key, so a remote-bound proxy always falls through to the catalog.
 */
async function fetchExposedModelIds(live: LiveProxy, fetchFn: ExposedModelsFetch): Promise<Set<string> | null | "timeout"> {
  try {
    // directLocalHttpFetch never follows redirects and aborts past its byte cap, so the
    // unbounded-body and redirect cases are covered below the JSON parse, not by options here.
    const res = await fetchFn(`http://${probeHostname(live.hostname)}:${live.port}/v1/models`, {
      signal: AbortSignal.timeout(EXPOSED_MODELS_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const body = await res.json() as { data?: unknown };
    if (!Array.isArray(body?.data)) return null;
    if (body.data.length > EXPOSED_MODELS_MAX_ROWS) return null;
    const ids = new Set<string>();
    for (const row of body.data) {
      const id = (row as { id?: unknown } | null)?.id;
      if (typeof id !== "string") return null;
      if (id.length === 0) continue;
      if (id.length > EXPOSED_MODEL_ID_MAX_LENGTH) return null;
      ids.add(id);
      const nativeId = (row as { native_id?: unknown }).native_id;
      if (nativeId !== undefined) {
        if (typeof nativeId !== "string" || nativeId.length > EXPOSED_MODEL_ID_MAX_LENGTH) return null;
        if (nativeId.length > 0) ids.add(nativeId);
      }
    }
    return ids;
  } catch (error) {
    // Past the deadline the proxy is usually still gathering, for example a provider CLI that is
    // still listing models (#8115); the caller says so instead of implying a failed check.
    return error instanceof Error && error.name === "TimeoutError" ? "timeout" : null;
  }
}

/** Picker-visible catalog slugs, or null when the catalog is absent or unparseable. */
function catalogExposedModelIds(rows: readonly CatalogVisibilityRow[] | null): Set<string> | null {
  if (rows === null) return null;
  const ids = new Set<string>();
  for (const row of rows) {
    // `visibility: "hide"` rows are retained on purpose (see the native-toggle contract in
    // structure/catalog.md); they are exactly the rows a pin must not resolve to.
    if (!row || row.visibility !== "list") continue;
    const slug = row.slug;
    if (typeof slug === "string" && slug.length > 0) ids.add(slug);
  }
  return ids;
}

function defaultCatalogModels(): readonly CatalogVisibilityRow[] | null {
  const models = readCatalog(readCodexCatalogPath())?.models;
  return Array.isArray(models) ? models : null;
}

/**
 * Compare Codex's root `model` pin against the models this install actually exposes (#4646).
 *
 * The exposed set is read, never recomputed. Reproducing the live assembly in the CLI would mean
 * duplicating an entitlements snapshot, a provider gather and account-selector expansion, and the
 * duplicate would drift — the same failure `formatStartupRoutingDetail` and `computeVersionSkew`
 * were extracted to prevent. So the running proxy answers when there is one, the on-disk catalog
 * answers otherwise, and neither is reconstructed here.
 *
 * Both surfaces are consulted before any negative verdict. They name a routed row through the
 * same `<provider>/<id>` slug space, but they are built by different code at different times, so
 * requiring both to disagree is what keeps an encoding or staleness difference from being
 * reported to the operator as a broken pin.
 */
export async function collectDefaultModelExposure(
  deps: DefaultModelExposureDeps = {},
): Promise<DefaultModelExposure> {
  const configured = (deps.readConfiguredModelFn ?? readConfiguredDefaultModel)();
  const model = typeof configured === "string" ? configured.trim() : "";
  if (!model) {
    return {
      status: "not_configured",
      model: null,
      source: null,
      detail: "Codex config.toml pins no root `model`, so Codex picks from the exposed catalog",
    };
  }

  const live = deps.live ?? null;
  const proxyRead = live ? await fetchExposedModelIds(live, deps.fetchFn ?? directLocalHttpFetch) : null;
  const proxyIds = proxyRead === "timeout" ? null : proxyRead;
  const stillGathering = proxyRead === "timeout"
    ? ` (the running proxy was still gathering its model list after ${EXPOSED_MODELS_TIMEOUT_MS / 1000} s; a provider may still be discovering models)`
    : "";
  const catalogIds = catalogExposedModelIds((deps.readCatalogModelsFn ?? defaultCatalogModels)());
  if (proxyIds === null && catalogIds === null) {
    return {
      status: "undeterminable",
      model,
      source: null,
      detail: `could not read the exposed model set, so Codex \`model = "${model}"\` was not checked${stillGathering}`,
      action: "Start the proxy with 'epx start', or run 'epx sync' to write the Codex catalog, then re-run 'epx doctor'",
    };
  }

  const source = proxyIds !== null ? "proxy" as const : "catalog" as const;
  // `source` reports which surface produced the verdict, so a match names the surface that
  // matched rather than the one we happened to read first.
  const matched = proxyIds?.has(model) === true
    ? "proxy" as const
    : catalogIds?.has(model) === true ? "catalog" as const : null;
  if (matched !== null) {
    return {
      status: "exposed",
      model,
      source: matched,
      detail: `Codex \`model = "${model}"\` is exposed by this install${matched === "catalog" ? stillGathering : ""}`,
    };
  }
  // Name only the surfaces that actually answered: claiming a check that did not happen is the
  // same defect as claiming an exposure verdict we could not reach.
  const checked = [
    ...(proxyIds !== null ? ["the running proxy's /v1/models"] : []),
    ...(catalogIds !== null ? ["the on-disk Codex catalog"] : []),
  ].join(" and ");
  return {
    status: "not_exposed",
    model,
    source,
    detail: `Codex \`model = "${model}"\` is NOT exposed by this install (checked ${checked})${stillGathering}, so every new Codex session starts on a model this proxy does not serve`,
    action: "Expose that model (enable it in the dashboard or drop it from 'disabledModels') and run 'epx sync', or pin an exposed id as 'model' in CODEX_HOME/config.toml",
  };
}

export async function runDoctor(args: string[] = []): Promise<void> {
  if (args.includes("--fix-codex-runtime")) {
    const resolved = resolveCodexRuntime();
    if (!resolved.newerAvailable) {
      console.log("No newer Codex runtime found; keeping current selection.");
      const current = await resolveAndPersistCodexRuntimeAsync();
      console.log(`Selected: ${displayCodexRuntimePath(current?.runtime.command ?? "codex")} (${current?.runtime.version ?? "unknown"})`);
      return;
    }
    if (resolved.runtime.source === "environment") {
      console.log("CODEX_CLI_PATH currently overrides configured runtimes.");
      console.log(`Unset or update CODEX_CLI_PATH to use ${displayCodexRuntimePath(resolved.newerAvailable.command)} (${resolved.newerAvailable.version ?? "unknown"}).`);
      console.log("Then run epx sync.");
      return;
    }
    await persistCodexRuntimeAsync({
      command: resolved.newerAvailable.command,
      version: resolved.newerAvailable.version,
      source: "configured",
    });
    console.log(`Updated Codex runtime to ${displayCodexRuntimePath(resolved.newerAvailable.command)} (${resolved.newerAvailable.version ?? "unknown"}).`);
    console.log("Run epx sync to refresh the catalog against this runtime.");
    return;
  }

  if (args.includes(RECOVER_ZERO_BYTE_COORDINATOR_FLAG)) {
    if (!args.includes("--yes")) {
      console.log(`Recovery is explicit and creates a same-directory backup. Re-run: epx doctor ${RECOVER_ZERO_BYTE_COORDINATOR_FLAG} --yes`);
      process.exitCode = 1;
      return;
    }
    const diagnostics = readConfigDiagnostics().config;
    const live = await findLiveProxy({
      configFn: () => ({ port: diagnostics.port, hostname: diagnostics.hostname }),
    });
    if (live) {
      console.log(`Recovery refused: EasyProxy proxy pid ${live.pid} is still running. Stop the proxy/service and retry.`);
      process.exitCode = 1;
      return;
    }
    const recovered = recoverZeroByteCodexCoordinator();
    if (!recovered.ok) {
      console.log(`Recovery refused: ${recovered.reason}.`);
      process.exitCode = 1;
      return;
    }
    console.log(`Moved the non-authoritative coordinator to ${recovered.backupPath}`);
    console.log("Run `epx sync` to retry Codex config injection. The backup was preserved and no Codex config/catalog file was changed by recovery.");
    process.exitCode = 0;
    return;
  }

  console.log("easyproxy doctor\n");
  // Reset per pass: the suite drives runDoctor several times in one process, and a sticky
  // flag would fail the second call because the first saw a problem.
  doctorSawFailure = false;

  // Ordering note: the memory/runtime section renders after "Running proxy
  // process proxy env" below; helpers live above runDoctor for testability.

  const paths = collectPaths();
  const mounts = readMounts();
  console.log("Paths");
  for (const row of paths) {
    const fs = detectFsType(row.path, mounts);
    const flags = [fs.fstype !== "n/a" ? `fs=${fs.fstype}` : null, fs.isDrvfs || fs.isMntDrive ? "WSL /mnt drive" : null]
      .filter(Boolean).join(", ");
    console.log(`  ${row.exists ? "ok " : "-- "} ${row.label}: ${row.path}${flags ? `  (${flags})` : ""}`);
  }

  console.log("\nepx command selection");
  for (const check of cliCommandDoctorChecks(collectCliPathDiagnostics())) {
    console.log(`  ${check.level === "OK" ? "ok " : "!! "} ${check.message}`);
    if (check.level === "FAIL") recordDoctorFailure();
  }

  // Runs without the proxy on purpose: the worst accumulation happens when the proxy will
  // not start, which is exactly when the in-process periodic reclaim never ticks.
  const reclaimTemps = args.includes(RECLAIM_RESPONSE_TEMPS_FLAG);
  console.log("\nResponse-state temp files");
  // A typo must not silently degrade into "nothing to reclaim" — the operator would read the
  // report as an answer to a question they never actually asked.
  for (const arg of args) {
    if (arg !== RECLAIM_RESPONSE_TEMPS_FLAG && /^--reclaim/.test(arg)) {
      console.log(`  !!  Unrecognized flag ${arg}; did you mean ${RECLAIM_RESPONSE_TEMPS_FLAG}? Reporting only.`);
    }
  }
  for (const line of formatResponseTempLines(
    // The reclaim budget matches the report budget: a report bounded by entries and a removal
    // bounded by a smaller cleanup cap would tell an operator 816 and then silently free 512.
    reclaimTemps
      ? reclaimAbandonedResponseStateTemps({ maxCleanups: RESPONSE_TEMP_RECLAIM_MAX_CLEANUPS })
      : inspectAbandonedResponseStateTemps(),
    reclaimTemps,
  )) console.log(line);

  console.log("\nResponse-state spill files");
  for (const line of formatResponseSpillLines(inspectResponseSpillStorage())) console.log(line);

  const orcaHome = collectOrcaCodexHomeDiagnostic();
  console.log("\nCodex app home targeting");
  console.log(`  ${orcaHome.mismatch ? "!! " : "ok "} Effective Codex home: ${orcaHome.effectiveCodexHome}`);
  if (orcaHome.mismatch) {
    console.log(`  !!  ${orcaHome.warning}`);
    console.log(`      Action: ${orcaHome.action}`);
  } else {
    console.log("      No Orca-owned CODEX_HOME mismatch detected.");
  }

  const doctorConfig = readConfigDiagnostics().config;
  const codexConfigPath = join(resolveCodexHomeDirImpl(), "config.toml");
  const codexConfigText = (() => {
    try { return readFileSync(codexConfigPath, "utf8"); } catch { return null; }
  })();
  const serviceTokenPresent = Boolean(readInstalledServiceToken()?.trim());
  const codexShim = diagnoseCodexShim();
  const codexShimLines = formatCodexShimDoctorLines(codexShim);
  const codexEnvKeyReadiness = collectCodexEnvKeyReadiness(
    codexConfigText,
    process.env,
    codexShim,
    serviceTokenPresent,
    codexShimLines.length > 0,
  );
  // Use the same attested live startup verdict as `epx status` when the proxy is already
  // identity-verified. A shell-local systemd probe can be a false negative for a system-wide
  // service because the shell does not inherit the manager-owned environment.
  const live = await findLiveProxy({
    configFn: () => ({ port: doctorConfig.port, hostname: doctorConfig.hostname }),
  });
  const liveStartup = live ? await fetchLiveStartupHealth(live) : null;
  const { startup } = selectStatusStartupHealth(liveStartup, () => collectStartupHealth(doctorConfig),
    live?.pid != null ? () => inspectDesktopSupervision({ targetPid: live.pid! }) : undefined, live?.pid);
  console.log("\nCodex restart safety");
  console.log(`  ${startup.rebootSafe ? "ok " : "!! "} ${startupHealthSummary(startup)}`);
  console.log(`       ${formatStartupRoutingDetail(startup)}`);
  for (const line of codexShimLines) console.log(line);

  console.log("\nCodex runtime selection");
  {
    const resolved = resolveCodexRuntime();
    const selected = resolved.runtime;
    console.log(`  ok  Selected runtime: ${displayCodexRuntimePath(selected.command)} (${selected.version ?? "unknown"}, source=${selected.source})`);
    const envFailures = resolved.failures.filter(item => item.source === "environment");
    for (const failure of envFailures) {
      console.log(`  !!  Invalid CODEX_CLI_PATH: ${failure.reason}`);
    }
    const shimFailures = resolved.failures.filter(item => item.source === "shim");
    if (shimFailures.length > 0) {
      console.log(`  !!  Stale shim target rejected (${shimFailures.length})`);
    }
    if (resolved.replacedConfigured) {
      console.log(`  !!  Preferred runtime unavailable; fell back to ${displayCodexRuntimePath(selected.command)}`);
    }
    if (resolved.newerAvailable) {
      console.log(`  !!  Multiple Codex installations found.`);
      console.log(`  ok  Newer usable runtime found: ${displayCodexRuntimePath(resolved.newerAvailable.command)} (${resolved.newerAvailable.version ?? "unknown"})`);
      console.log("       Suggested: set CODEX_CLI_PATH to the desired binary and run epx sync.");
      console.log("       Optional: epx doctor --fix-codex-runtime");
    }
    // Doctor used to warn on any non-empty `removedEfforts`, while `epx status` asked
    // `effortClampAppliesToRuntime` — so the two could disagree about the same file, and doctor
    // would tell an operator to install a newer Codex while the resolved runtime was already
    // newer than the one the diagnostic described. Both surfaces now read the same predicate.
    const lastClamp = loadLastEffortClamp();
    if (effortClampAppliesToRuntime(lastClamp, resolved.runtime)) {
      const live = liveRemovedEfforts(lastClamp);
      console.log(`  !!  ${live.join(" and ")} were removed during catalog sync.`);
      console.log("       Suggested: set CODEX_CLI_PATH to a newer Codex binary and run epx sync.");
    }
  }

  // #2999: which process refreshes the native main login in CODEX_HOME.
  console.log("\nNative main refresh");
  {
    const { loadConfig } = await import("../config");
    const { formatNativeMainRefreshDoctorLines, resolveNativeMainRefreshMode } = await import("../codex/native-main-refresh-mode");
    const resolution = await resolveNativeMainRefreshMode(loadConfig());
    for (const line of formatNativeMainRefreshDoctorLines(resolution)) console.log(line);
  }
  const admission = live
    ? await fetchNativeMainAdmission(live)
    : { status: "unavailable" as const, reason: "proxy-not-found" };
  const recheck = isOwnershipFence(admission) ? localOwnershipRecheck() : undefined;
  for (const line of formatNativeMainAdmissionLines(admission, recheck)) console.log(line);

  // Mirrors `epx status` through the same comparison rather than a second implementation:
  // two diagnostics disagreeing about whether an install is stale is worse than one (#2701).
  // No extra probe -- findLiveProxy already carried the version back.
  {
    const { packageVersion } = await import("./help");
    const { computeVersionSkew, isConfirmedVersionMatch } = await import("./version-skew");
    const skew = computeVersionSkew(packageVersion(), live?.version);
    if (skew.skewed && skew.warning) {
      console.log(`!! ${skew.warning}`);
    } else if (isConfirmedVersionMatch(skew)) {
      console.log(`ok epx ${skew.cliVersion} matches the running proxy`);
    }
  }

  const currentProxyEnv = collectProxyEnv();
  const configuredProxy = collectConfiguredProxy();
  const runningProxyEnv = collectRunningProxyEnv({
    readPidFn: () => (live ? live.pid : readPid()),
  });

  console.log("\nCurrent doctor process proxy env (presence only)");
  for (const row of currentProxyEnv) {
    console.log(`  ${row.present ? "set    " : "unset  "} ${row.key}`);
  }

  console.log("\nConfigured proxy (value hidden)");
  console.log(`  ${configuredProxy.present ? "set    " : "unset  "} ${configuredProxy.key} (${configuredProxy.source}; ${configuredProxy.detail})`);

  // Observe-only and warning-level: a bypassed Desktop first-party install still serves the
  // CLI and every non-Desktop client, so this never records a doctor failure.
  const desktopSystemProxyLines = formatDesktopSystemProxyLines(await collectDesktopSystemProxy(doctorConfig));
  if (desktopSystemProxyLines.length > 0) {
    console.log("\nClaude Desktop first-party vs Windows system proxy");
    for (const line of desktopSystemProxyLines) console.log(line);
  }

  const providerApiKeys = collectProviderApiKeyDiagnostics(doctorConfig.providers);
  console.log("\nProvider API keys (value hidden)");
  if (providerApiKeys.length === 0) {
    console.log("  ok     no empty env-referenced provider keys detected in this process");
  } else {
    for (const row of providerApiKeys) {
      console.log(`  !!     ${row.detail}`);
    }
  }

  console.log("\nCodex env_key launch readiness");
  if (codexEnvKeyReadiness) {
    console.log(`  !!     ${codexEnvKeyReadiness.detail}`);
    console.log(`         Action: ${codexEnvKeyReadiness.action}`);
  } else {
    console.log("  ok     no broken EasyProxy env_key launch path detected");
  }

  console.log("\nRunning proxy process proxy env (presence only)");
  if (runningProxyEnv.status === "not_running") {
    console.log("  --     no running epx proxy process found");
  } else if (runningProxyEnv.status === "unavailable") {
    console.log(`  --     pid ${runningProxyEnv.pid}: ${runningProxyEnv.reason}`);
  } else {
    console.log(`  ok     pid ${runningProxyEnv.pid}`);
    for (const row of runningProxyEnv.rows) {
      console.log(`  ${row.present ? "set    " : "unset  "} ${row.key}`);
    }
  }

  console.log("\nMemory / runtime");
  {
    if (!live) {
      console.log(`  --     doctor process Bun ${Bun.version} (this is NOT the service process)`);
      console.log("  --     no running epx proxy found (no live pid/runtime record)");
    } else {
      const report = await fetchServiceMemory(live);
      for (const line of formatServiceMemoryLines(report)) console.log(line);
    }
  }

  // The bundled dependency is the install's own runtime, distinct from whatever Bun is running
  // doctor or serving the proxy. A skipped postinstall (#8361) is invisible here otherwise.
  // A source checkout or standalone binary has no bundled `bun` dependency, so the
  // section has nothing to say there and prints no heading.
  const bundledBunLines = formatBundledBunDiagnosticLines(collectBundledBunDiagnostic());
  if (bundledBunLines.length > 0) {
    console.log("\nBundled Bun runtime");
    for (const line of bundledBunLines) console.log(line);
  }

  console.log("\nWHAM reachability");
  const probe = await probeWham();
  const detail = probe.status !== null ? `status=${probe.status}` : `error=${probe.classification}`;
  console.log(`  ${probe.ok ? "ok " : "-- "} ${WHAM_USAGE_URL}`);
  console.log(`       ${detail}, ${probe.durationMs}ms, ${probe.authenticated ? "authenticated" : "unauthenticated"}`);

  // Design B upgrade visibility: only the backup manifest authorizes restoring provider
  // metadata. Bare routed rows have unknown provenance and remain unchanged. This read-only
  // probe reports manifest work and database readability; it never mutates.
  console.log("\nCodex history metadata restore");
  // The history failure messages point here; make the visit worthwhile by
  // probing the coordinator namespace the locks live in. The probe exercises
  // identity, runtime-root, and permission checks without taking any lock or
  // creating anything (a doctor run must observe, not initialize).
  try {
    const identity = resolveEffectiveUserIdentity();
    const probe = probeCodexCoordinatorNamespace(identity);
    if (probe.status === "missing") {
      console.log("  ok     history coordinator namespace not created yet (no history operation has run)");
    } else {
      console.log("  ok     history coordinator namespace resolves");
    }
  } catch (cause) {
    const reason = cause instanceof CodexUserIdentityRefusal ? cause.message : String(cause);
    console.log(`  --     history coordinator namespace refused: ${reason}`);
  }
  console.log("\nCodex native-write coordinator");
  for (const line of formatCoordinatorDoctorLines(inspectCodexCoordinator())) console.log(line);
  const pending = countPendingEasyproxyHistory();
  if (pending.failed) {
    if (pending.failureReason === "busy") {
      console.log("  --     history database, backup manifest, or rollout file is busy — exact metadata restore is pending");
    } else if (pending.failureReason === "permission") {
      console.log("  --     state DB or backup manifest access was denied — restore state unknown");
    } else {
      console.log("  --     backup manifest or restore target failed integrity checks — manual review required");
    }
  } else if (pending.pendingRows === 0 && pending.backupEntries === 0) {
    console.log("  ok     no manifest-backed provider metadata pending; untracked routed history is unchanged");
  } else {
    console.log(`  --     ${pending.backupEntries} backup manifest entr${pending.backupEntries === 1 ? "y" : "ies"} pending exact metadata restore`);
  }

  console.log("\nProject Codex configs");
  const projectWarnings = collectProjectCodexConfigWarnings();
  if (projectWarnings.length === 0) {
    console.log("  ok     no project-local provider bypass detected");
  } else {
    for (const line of formatProjectCodexConfigWarningsForDoctor(projectWarnings)) {
      console.log(line);
    }
  }

  console.log("\nCodex config compatibility");
  const legacyKeyResult = collectLegacyCodexConfigKeyDiagnostics();
  for (const line of formatLegacyCodexConfigKeyDiagnosticsForDoctor(legacyKeyResult)) {
    console.log(line);
  }

  // Adjacent to the section above because both read Codex's config.toml, and an operator
  // debugging "Codex config" wants the pinned model checked in the same place.
  console.log("\nCodex default model exposure");
  const defaultModelExposure = await collectDefaultModelExposure({ live });
  if (defaultModelExposure.status === "not_exposed") {
    console.log(`  !!     ${defaultModelExposure.detail}`);
    console.log(`         Action: ${defaultModelExposure.action}`);
  } else if (defaultModelExposure.status === "undeterminable") {
    // Not `!!`: nothing is known to be wrong. The one thing this must never do is report an
    // unread set as a broken pin.
    console.log(`  --     ${defaultModelExposure.detail}`);
    console.log(`         Action: ${defaultModelExposure.action}`);
  } else {
    console.log(`  ok     ${defaultModelExposure.detail}`);
  }
  // Deliberately no `recordDoctorFailure()` and no `process.exitCode` write. A pin that is not
  // exposed is a degraded install, not an unusable one — the operator can still pick another
  // model in the session — and the rule above reserves FAIL for an unusable surface so a warning
  // cannot break a legitimately green pipeline.

  console.log("\nCodex agent role files");
  let roleScanError: unknown;
  const tomlFallbackRoles = scanCodexAgentRolesWithTomlModelFallback(
    resolveCodexHomeDirImpl(),
    cause => {
      roleScanError = cause;
    },
  );
  if (roleScanError) {
    console.log(`  [WARN] unable to scan $CODEX_HOME/agents/*.toml: ${String(roleScanError)}`);
  } else if (tomlFallbackRoles.length === 0) {
    console.log("  ok     no per-role model_fallback fields in $CODEX_HOME/agents/*.toml");
  } else {
    console.log(`  [WARN] ${tomlFallbackRoles.length} agent role file${tomlFallbackRoles.length === 1 ? "" : "s"} contain${tomlFallbackRoles.length === 1 ? "s" : ""} \`model_fallback\`: ${tomlFallbackRoles.join(", ")}`);
    console.log("        Codex >= 0.146 rejects that field as unknown and skips the whole role. Move the chains to easyproxy config `subagentModelFallbackByModel` (keyed by primary model) and remove the field from the TOML files.");
  }
  // easyproxy does not write these files; the Codex desktop external-agent import does, and it
  // drops the model pin on the way in. Observe-only: doctor never repairs or removes them.
  // Both role scans share the same directory listing, so a failure above already reported the
  // cause; skip the second scan rather than warn twice or print a false "ok".
  if (!roleScanError) {
    const unpinnedDerivedRoles = scanEasyproxyDerivedCodexAgentRolesWithoutModelPin(
      resolveCodexHomeDirImpl(),
      cause => {
        roleScanError = cause;
      },
    );
    if (roleScanError) {
      console.log(`  [WARN] unable to scan $CODEX_HOME/agents/*.toml: ${String(roleScanError)}`);
    } else if (unpinnedDerivedRoles.length === 0) {
      console.log("  ok     every easyproxy-derived role file in $CODEX_HOME/agents/*.toml pins a model");
    } else {
      console.log(`  [WARN] ${unpinnedDerivedRoles.length} easyproxy-derived role file${unpinnedDerivedRoles.length === 1 ? "" : "s"} without a \`model\` pin: ${unpinnedDerivedRoles.map(role => `${role}.toml`).join(", ")}`);
      console.log("        Codex runs these roles on the parent model, so a spawn records one role and another model. The `epx-route` directive in the file cannot pin them: it is honoured only on the Claude Code `/v1/messages` path and is inert on `/v1/responses`.");
      console.log("        Add `model = \"<id>\"` to each file, or remove them. They usually come from the Codex desktop external-agent import of ~/.claude/agents/epx-*.md; set `[desktop] external-agent-import-sync-item-types` with `SUBAGENTS = false` to stop it recreating them.");
    }
  }

  const dual = collectWslDualInstall();
  if (dual.wsl) {
    console.log("\nWSL Codex installs");
    console.log(`  ${dual.linuxCodexConfigured ? "ok " : "-- "} Linux ~/.codex/config.toml`);
    if (dual.windowsCodexHomes.length > 0) {
      for (const winHome of dual.windowsCodexHomes) console.log(`  ok  Windows ${winHome}`);
    } else {
      console.log("  --  no Windows-profile .codex detected under /mnt/c/Users");
    }
    console.log(`      effective CODEX_HOME: ${dual.effectiveCodexHome}${dual.effectiveIsWindowsMount ? " (Windows mount)" : ""}`);
    if (dual.interopCodexOnPath) {
      console.log(`  --  codex on PATH is the Windows launcher via interop: ${dual.interopCodexOnPath}`);
    }
  }

  // OAuth reliability: observe-only (no mutations / auto-repair).
  console.log("\nOAuth reliability");
  for (const check of await collectOAuthDoctorChecks()) {
    console.log(`  [${check.level}] ${check.message}`);
    // A diagnostic that always exits 0 cannot gate anything, which defeats the point of
    // running it from a script (#2697's sibling defect). FAIL is the level reserved for a
    // surface that is unusable rather than degraded, so it -- and only it -- fails the
    // command. WARN stays exit 0 on purpose: warning on a degraded-but-working install
    // must not break a pipeline that is legitimately green.
    if (check.level === "FAIL") recordDoctorFailure();
  }

  // #857: a running Codex app-server can keep an older in-memory catalog than
  // the one on disk — surface it outside sync time.
  const { collectCodexAppServerCatalogState } = await import("../codex/app-server-processes");
  const catalogState = collectCodexAppServerCatalogState();
  if (catalogState.state === "stale") {
    console.log(`  [WARN] Codex app-server (PID(s): ${catalogState.processes.map(p => p.pid).join(", ")}) started before the on-disk catalog changed; its in-memory model list disagrees with epx. Action: run \`epx sync --restart-codex\`, which restarts the app-servers and the Codex desktop app`);
  } else if (catalogState.state === "unknown") {
    console.log("  [WARN] Could not verify whether the running Codex app-server's model catalog is current (start time or catalog unreadable). Action: if the model list looks stale, restart Codex");
  } else if (catalogState.state === "fresh") {
    console.log("  [OK] Codex app-server model catalog is current with the on-disk catalog.");
  }

  // Hints, not fixes.
  const hints: string[] = [];
  const chatgptHint = chatgptPublicEndpointHint(doctorConfig.providers);
  if (chatgptHint) hints.push(chatgptHint);
  const proxyDown = proxyDownRestartHint({
    proxyRunning: Boolean(live),
    port: live?.port ?? doctorConfig.port ?? 10100,
    serviceViable: startup.serviceViable,
    serviceInstalled: startup.serviceInstalled,
    serviceConflict: startup.serviceConflict,
    // Threaded through the same decision helper `epx status` uses, so the two
    // diagnostics cannot drift. A helper-only change would satisfy a unit test while
    // real `epx doctor` output never mentioned the crash (#1419).
    staleProcessState: await probeUncleanExitState({
      live: Boolean(live),
      port: doctorConfig.port,
      hostname: doctorConfig.hostname,
    }),
  });
  if (proxyDown) hints.push(proxyDown);
  for (const row of providerApiKeys) {
    hints.push(`${row.detail}. Set ${row.envName} in the shell that starts the proxy, or store a literal key in config (value hidden here).`);
  }
  if (codexEnvKeyReadiness) hints.push(`${codexEnvKeyReadiness.detail}. ${codexEnvKeyReadiness.action}.`);
  // Only the negative verdict becomes a hint. "Could not determine" is usually just a proxy that
  // is not running, which `proxyDownRestartHint` already reports; repeating it here would put a
  // second line in the hint list for one fact.
  if (defaultModelExposure.status === "not_exposed") {
    hints.push(`${defaultModelExposure.detail}. ${defaultModelExposure.action}.`);
  }
  const anyDrvfs = paths.some(p => detectFsType(p.path, mounts).isDrvfs || detectFsType(p.path, mounts).isMntDrive);
  const noProxy = currentProxyEnv.every(p => !p.present) && !configuredProxy.present;
  if (!startup.rebootSafe) {
    if (startup.recommendedAction || startup.desktop?.supervisor) {
      hints.push(`Codex is pinned to the local proxy without persistent startup protection. ${startup.recommendedAction ?? "Reopen EasyProxy and check Start at Login."}`);
    } else {
      const command = startup.recommendedCommand ?? startup.commands.restoreNative;
      hints.push(`Codex is pinned to the local proxy without persistent startup protection. After restart, requests can reconnect indefinitely. Run '${command}'.`);
    }
  }
  if (anyDrvfs) {
    hints.push("State dir is on a Windows-mounted (/mnt) drive. Prefer the Linux home (~) under WSL for token/lock reliability.");
  }
  if (!probe.ok) {
    if (probe.classification === "timeout" || probe.classification === "connect_error") {
      hints.push("WHAM probe could not reach chatgpt.com. On WSL2 this is often NAT/DNS/VPN. Quota cannot prime, so auto-switch stays on unknown scores.");
      if (noProxy) {
        hints.push("No proxy is visible to this doctor process and config.proxy is unset or unresolved. If Windows uses a proxy/VPN, set config.proxy or start epx from a shell with HTTP(S)_PROXY.");
      }
    }
  }
  if (pending.failed && pending.failureReason === "busy") {
    hints.push("Backed-up history metadata is pending or its state is unreadable. The running proxy retries exact restoration automatically; to force it now, close the Codex app and run 'epx sync'. Untracked routed history is not relabeled.");
  } else if (pending.failed && pending.failureReason === "permission") {
    hints.push("Backed-up history metadata could not be inspected because access was denied. Fix access to the reported Codex history paths, then run 'epx sync'; repeated retries do not repair permissions.");
  } else if (pending.failed) {
    hints.push("The history manifest or its target is invalid or changed. Preserve both, inspect the manifest/database/rollout identity, and do not repeatedly run 'epx sync' until the mismatch is understood. Untracked routed history is not relabeled.");
  } else if (pending.backupEntries > 0) {
    hints.push("Backed-up history metadata is pending. The running proxy retries exact restoration automatically; to force it now, close the Codex app and run 'epx sync'. Untracked routed history is not relabeled.");
  }
  if (dual.dualInstall && !dual.effectiveIsWindowsMount) {
    hints.push(`Codex is installed on BOTH WSL and Windows. Each side keeps its own ~/.codex (logins, config, catalog are separate); epx here manages the Linux one. To share a single home, set CODEX_HOME=${dual.windowsCodexHomes[0] ?? `${dual.automountRoot}/c/Users/<you>/.codex`} in WSL (drvfs file locking is less reliable).`);
    hints.push("localhost is one-way in WSL2 NAT mode: Windows-side codex reaches this WSL proxy via localhost (localhostForwarding, on by default), but a Windows-side proxy is NOT reachable from WSL via localhost — use networkingMode=mirrored in .wslconfig for both directions.");
  }
  if (dual.interopCodexOnPath) {
    hints.push("The `codex` found on PATH is the Windows launcher reached through WSL interop; epx will not shim it (a WSL shim breaks Windows invocations). Install codex inside WSL (npm i -g @openai/codex) or run 'epx ensure' from Windows.");
  }
  if (hints.length > 0) {
    console.log("\nHints");
    for (const h of hints) console.log(`  - ${h}`);
  }
}
