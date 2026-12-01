/**
 * Headless Windows Desktop update (`epx update --desktop`, #8246).
 *
 * One pass: read the published channel, and when it announces a newer version, download the
 * Windows MSI under the acquisition contract, verify it with the GUI updater's embedded key,
 * stage it where nothing with fewer rights than the installer can change it (`./staging.ts`) and
 * verify the staged copy again, install it non-interactively and wait for the installer's exit
 * code, read the installed `epx.exe` version back, then make the serving
 * runtime that version. When nothing newer is published, the same pass still finishes an
 * earlier install whose old runtime is still serving. Every dependency is injected; the
 * production wiring is in `./cli.ts`.
 */
import { win32 } from "node:path";
import { DESKTOP_ACQUIRE_LIMITS, DESKTOP_AUTHENTICODE_SUBJECT_PATTERN, DESKTOP_UPDATE_FEED_URL } from "./trust";
import { DesktopAcquireError, type AcquireTimers } from "./acquire";
import { compareToInstalled, DesktopUpdateRefusal, parseDesktopFeed, verifyDesktopInstaller } from "./release";
import { describeMsiOutcome, isInstalled, runMsiInstall, type InstallerSpawn, type MsiOutcome } from "./msi";
import { settleRuntime, type RuntimeOutcome, type RuntimeReplaceDeps } from "./runtime";
import { desktopUpdateCommand, type WindowsDesktopInstall } from "./install";
import { computeVersionSkew } from "../cli/version-skew";
import { trustedWindowsSystemDirectory } from "../service/desktop-supervision.mjs";

export const HEADLESS_RESULT_SCHEMA = "epx.desktop.headless-update/1";

/** 0 done; 1 nothing installed; 2 installed but the old runtime still serves; 3 uncertain; 64 usage. */
export const HEADLESS_EXIT = Object.freeze({ ok: 0, unchanged: 1, runtimeStale: 2, uncertain: 3, usage: 64 });

export type HeadlessOutcome =
  | "up-to-date"
  | "available"
  | "updated"
  | "runtime-replaced"
  | "installed-stopped"
  | "refused"
  | "failed"
  | "installer-failed"
  | "installer-uncertain"
  | "reboot-required"
  | "installed-version-mismatch"
  | "old-runtime-serving";

export interface HeadlessResult {
  schema: typeof HEADLESS_RESULT_SCHEMA;
  outcome: HeadlessOutcome;
  exitCode: number;
  installedVersion: string;
  targetVersion: string | null;
  runtime: { pid: number | null; port: number; version: string | null } | null;
  installer: { exitCode: number | null; log: string | null; rebootRequired: boolean } | null;
  reason: string | null;
  message: string;
}

export interface StagingArea {
  /** Create a private, operation-owned directory and return its path. */
  create(): string;
  write(path: string, bytes: Uint8Array): void;
  read(path: string): Uint8Array;
  join(dir: string, name: string): string;
  /** Remove this operation's directory, keeping only the named files when any are given. */
  discard(dir: string, keep: readonly string[]): void;
}

export interface HeadlessDeps {
  install: WindowsDesktopInstall;
  /** The version of the `epx.exe` running this command, which is the installed version. */
  currentVersion: string;
  fetch(url: string, maxBytes: number): Promise<Uint8Array>;
  staging: StagingArea;
  /**
   * Rename the running `epx.exe` image aside inside the installation (Windows allows renaming a
   * running executable) and return its new path, or null when this process is not running the
   * installed image. Without this, Windows Installer's Restart Manager closes this very process,
   * and everything sharing its console, to replace the file, and the install rolls back. Throws
   * when the image cannot be moved.
   */
  moveAsideOwnImage(): string | null;
  /**
   * After an install that did not complete, make sure the installed path holds an `epx.exe`:
   * true when it already does or the moved image was put back.
   */
  restoreOwnImage(moved: string): boolean;
  /** Best effort: delete images earlier runs moved aside, and schedule `current` for deletion. */
  retireMovedImages(current: string | null): void;
  msiexecPath(): string;
  spawnInstaller: InstallerSpawn;
  timers: AcquireTimers;
  installerTimeoutMs?: number;
  runtimeDeadlineMs?: number;
  readInstalledVersion(epxExe: string): Promise<string | null>;
  runtime: RuntimeReplaceDeps;
  log(line: string): void;
  /** Optional override or test hook for OS Authenticode verification of the staged MSI. */
  verifyAuthenticode?: (msiPath: string) => Promise<void> | void;
  /** Fixture key for tests only; the production composition never sets it and uses the embedded key. */
  fixturePublicKey?: string;
}

export const WINDOWS_AUTHENTICODE_PS_SCRIPT = [
  "$ErrorActionPreference='Stop'",
  "$s=Microsoft.PowerShell.Security\\Get-AuthenticodeSignature -LiteralPath $env:EPX_MSI_PATH",
  "[pscustomobject]@{ status=[string]$s.Status; hasSigner=($null -ne $s.SignerCertificate); hasTimestamp=($null -ne $s.TimeStamperCertificate); subject=$(if ($s.SignerCertificate) { [string]$s.SignerCertificate.Subject } else { '' }); message=[string]$s.StatusMessage } | Microsoft.PowerShell.Utility\\ConvertTo-Json -Compress",
].join("; ");

const AUTHENTICODE_TIMEOUT_MS = 20_000;
const MAX_AUTHENTICODE_OUTPUT_BYTES = 64 * 1024;

export interface AuthenticodeSpawnResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}

export interface VerifyAuthenticodeDeps {
  powershellPath?: () => string;
  /** Pin the Authenticode signer Subject DN (defaults to `DESKTOP_AUTHENTICODE_SUBJECT_PATTERN`; pass `null` only to disable). */
  expectedSubjectPattern?: RegExp | string | null;
  spawn?: (
    command: string,
    args: readonly string[],
    env: Record<string, string | undefined>,
    timeoutMs: number,
  ) => Promise<AuthenticodeSpawnResult>;
}

async function readBoundedStream(stream: ReadableStream<Uint8Array> | null, maxBytes: number): Promise<string> {
  if (!stream) return "";
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const take = Math.min(value.byteLength, maxBytes - total);
      if (take > 0) {
        chunks.push(take === value.byteLength ? value : value.subarray(0, take));
        total += take;
      }
      if (total >= maxBytes) {
        await reader.cancel().catch(() => {});
        break;
      }
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function defaultAuthenticodeSpawn(
  command: string,
  args: readonly string[],
  env: Record<string, string | undefined>,
  timeoutMs: number,
): Promise<AuthenticodeSpawnResult> {
  const child = Bun.spawn([command, ...args], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env,
    windowsHide: true,
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try { child.kill(); } catch { /* exited */ }
  }, timeoutMs);
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      readBoundedStream(child.stdout, MAX_AUTHENTICODE_OUTPUT_BYTES),
      readBoundedStream(child.stderr, MAX_AUTHENTICODE_OUTPUT_BYTES),
      child.exited,
    ]);
    return { exitCode, stdout, stderr, timedOut };
  } finally {
    clearTimeout(timer);
  }
}

export async function verifyWindowsMsiAuthenticode(
  msiPath: string,
  deps: VerifyAuthenticodeDeps = {},
): Promise<void> {
  let result: AuthenticodeSpawnResult;
  try {
    const psPath = deps.powershellPath
      ? deps.powershellPath()
      : win32.join(trustedWindowsSystemDirectory(), "WindowsPowerShell", "v1.0", "powershell.exe");
    const runner = deps.spawn ?? defaultAuthenticodeSpawn;
    result = await runner(
      psPath,
      ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_AUTHENTICODE_PS_SCRIPT],
      { ...process.env, EPX_MSI_PATH: msiPath },
      AUTHENTICODE_TIMEOUT_MS,
    );
  } catch (error) {
    throw new DesktopUpdateRefusal(
      "signature_invalid",
      `Authenticode verification could not run (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  if (result.timedOut) {
    throw new DesktopUpdateRefusal(
      "signature_invalid",
      "Authenticode verification timed out before validating the MSI",
    );
  }
  if (result.exitCode !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim() || `exit code ${String(result.exitCode)}`;
    throw new DesktopUpdateRefusal(
      "signature_invalid",
      `Authenticode verification failed (${detail.slice(0, 240)})`,
    );
  }
  let parsed: {
    status?: unknown;
    hasSigner?: unknown;
    hasTimestamp?: unknown;
    subject?: unknown;
    message?: unknown;
  };
  try {
    parsed = JSON.parse(result.stdout.trim()) as typeof parsed;
  } catch {
    throw new DesktopUpdateRefusal(
      "signature_invalid",
      "Authenticode verification returned unreadable output",
    );
  }
  if (!parsed || typeof parsed !== "object") {
    throw new DesktopUpdateRefusal("signature_invalid", "Authenticode output is empty");
  }
  const status = typeof parsed.status === "string" ? parsed.status : "Unknown";
  if (status !== "Valid" || parsed.hasSigner !== true || parsed.hasTimestamp !== true) {
    const reason = typeof parsed.message === "string" && parsed.message.trim()
      ? parsed.message.trim()
      : `status=${status}, signer=${String(parsed.hasSigner)}, timestamp=${String(parsed.hasTimestamp)}`;
    throw new DesktopUpdateRefusal(
      "signature_invalid",
      `MSI Authenticode check rejected package (${reason.slice(0, 240)})`,
    );
  }
  let subjectPattern: RegExp | null;
  if (deps.expectedSubjectPattern === null) {
    subjectPattern = null;
  } else if (deps.expectedSubjectPattern instanceof RegExp) {
    subjectPattern = deps.expectedSubjectPattern;
  } else if (typeof deps.expectedSubjectPattern === "string") {
    try {
      subjectPattern = new RegExp(deps.expectedSubjectPattern);
    } catch {
      throw new DesktopUpdateRefusal("signature_invalid", "MSI Authenticode subject pattern is invalid");
    }
  } else {
    subjectPattern = DESKTOP_AUTHENTICODE_SUBJECT_PATTERN;
  }
  if (subjectPattern !== null) {
    const subject = typeof parsed.subject === "string" ? parsed.subject.trim() : "";
    if (!subject || !subjectPattern.test(subject)) {
      throw new DesktopUpdateRefusal(
        "signature_invalid",
        `MSI Authenticode signer subject rejected (${(subject || "missing").slice(0, 240)})`,
      );
    }
  }
}

export const INSTALLER_TIMEOUT_MS = 15 * 60_000;
/**
 * Room for a connected client's 90-second restart budget, or a 75-second drain or service
 * restart, followed by the owner's respawn and the replacement's startup.
 */
export const RUNTIME_DEADLINE_MS = 240_000;

function runtimeView(live: { pid: number | null; port: number; version?: string } | null): HeadlessResult["runtime"] {
  return live ? { pid: live.pid, port: live.port, version: live.version ?? null } : null;
}

function staleMessage(outcome: Extract<RuntimeOutcome, { kind: "stale" }>, target: string, install: WindowsDesktopInstall): string {
  const live = outcome.live;
  const who = live ? `The proxy on port ${live.port}${live.pid !== null ? ` (pid ${live.pid})` : ""} still serves ${live.version ?? "an unknown version"}` : "No proxy answers with the installed version";
  const retry = `Replace it with: ${desktopUpdateCommand(install)} (or quit and reopen EasyProxy Desktop).`;
  switch (outcome.reason) {
    case "foreign-image":
      return `${who}; this installation is ${target}. It runs from ${outcome.detail ?? "another executable"}, not ${install.epxExe}, so it was not stopped. Restart it from the installation that owns it.`;
    case "runtime-newer":
      return `${who}, which is newer than this installation (${target}); it was left running.`;
    case "unattested":
    case "unknown-version":
    case "incomparable":
      return `${who}; this installation is ${target}. Its identity or version could not be verified, so it was not stopped. Run 'epx status', then restart it through its owner. ${retry}`;
    case "restart-refused":
      return `${who}; this installation is ${target}. The runtime refused a restart (${outcome.detail ?? "refused"}), so nothing was stopped. ${retry}`;
    case "drain-failed":
      return `${who}; this installation is ${target}. Stopping it for EasyProxy Desktop to restart did not complete (${outcome.detail ?? "unconfirmed"}). Run 'epx status'. ${retry}`;
    case "service-restart-failed":
      return `${who}; this installation is ${target}. Its background service owns it, and '${install.epxExe}' service restart did not replace it (${outcome.detail ?? "unconfirmed"}). `
        + `Nothing else was stopped; the installed version starts the next time that service starts the proxy, for example after Windows restarts. Run 'epx service status'. ${retry}`;
    case "replacement-timeout":
      return `${who}; this installation is ${target}. A restart was requested but the new version was not observed answering in time. Run 'epx status'. ${retry}`;
  }
}

export async function runHeadlessDesktopUpdate(options: { check: boolean }, deps: HeadlessDeps): Promise<HeadlessResult> {
  const installed = deps.currentVersion;
  const base = { schema: HEADLESS_RESULT_SCHEMA, installedVersion: installed, installer: null, reason: null } as const;
  const finish = (fields: Partial<HeadlessResult> & Pick<HeadlessResult, "outcome" | "exitCode" | "message">): HeadlessResult =>
    ({ ...base, targetVersion: null, runtime: null, ...fields });

  // 1. The published channel.
  let candidate;
  try {
    candidate = parseDesktopFeed(await deps.fetch(DESKTOP_UPDATE_FEED_URL, DESKTOP_ACQUIRE_LIMITS.maxFeedBytes));
  } catch (error) {
    return failure(error, null);
  }
  const relation = compareToInstalled(installed, candidate.version);
  const runtimeDeadline = () => deps.runtime.now() + (deps.runtimeDeadlineMs ?? RUNTIME_DEADLINE_MS);

  // 2. Nothing newer: an earlier install may still have an old runtime serving.
  if (relation !== "newer") {
    if (relation === "unknown") {
      return finish({ outcome: "refused", exitCode: HEADLESS_EXIT.unchanged, targetVersion: candidate.version, reason: "version_unknown",
        message: `The installed version ${installed} cannot be compared with the published ${candidate.version}; nothing was changed.` });
    }
    const live = await deps.runtime.findLive();
    // Only this home's attested runtime, older than this installation, is one an install left behind.
    const stale = live?.source === "runtime" && live.version !== undefined
      && computeVersionSkew(installed, live.version).relation === "cli-newer";
    if (options.check || !stale) {
      return finish({
        outcome: stale ? "old-runtime-serving" : "up-to-date",
        exitCode: stale ? HEADLESS_EXIT.runtimeStale : HEADLESS_EXIT.ok,
        targetVersion: candidate.version, runtime: runtimeView(live),
        message: stale
          ? `EasyProxy Desktop ${installed} is installed, but the running proxy still serves ${live!.version}. Replace it with: ${desktopUpdateCommand(deps.install)}`
          : `EasyProxy Desktop is up to date (${installed}).`,
      });
    }
    deps.log(`EasyProxy Desktop ${installed} is installed, but the running proxy serves ${live!.version}; replacing it.`);
    const settled = await settleRuntime({ installedExe: deps.install.epxExe, targetVersion: installed, deadlineAt: runtimeDeadline(), wasRunning: true, expectedPort: live!.port }, deps.runtime);
    return fromRuntime(settled, installed, null, "runtime-replaced");
  }

  if (options.check) {
    const live = await deps.runtime.findLive();
    return finish({ outcome: "available", exitCode: HEADLESS_EXIT.ok, targetVersion: candidate.version, runtime: runtimeView(live),
      message: `EasyProxy Desktop ${candidate.version} is available (installed: ${installed}). Install it with: ${desktopUpdateCommand(deps.install)}` });
  }

  // 3. Download and verify.
  const found = await deps.runtime.findLive();
  // A proxy without this home's runtime record is not the one this update must replace.
  const before = found?.source === "runtime" ? found : null;
  deps.log(`Downloading EasyProxy Desktop ${candidate.version}…`);
  let bytes: Uint8Array;
  try {
    bytes = await deps.fetch(candidate.url, DESKTOP_ACQUIRE_LIMITS.maxArtifactBytes);
    verifyDesktopInstaller(bytes, candidate, deps.fixturePublicKey);
  } catch (error) {
    return failure(error, candidate.version);
  }
  deps.log(`Verified the installer signature for ${candidate.version}.`);

  // 4. Stage privately, verify the staged bytes again, install.
  let dir: string | null = null;
  let logPath: string | null = null;
  let moved: string | null = null;
  let installer: MsiOutcome;
  // Best effort: a file still held open (msiexec, an indexer) stays in this operation's directory.
  const discard = (keep: readonly string[]) => {
    if (!dir) return;
    try { deps.staging.discard(dir, keep); } catch { /* left for the user or the next temp cleanup */ }
  };
  try {
    deps.retireMovedImages(null);
    dir = deps.staging.create();
    const msiPath = deps.staging.join(dir, `EasyProxy-${candidate.version}-windows-x64.msi`);
    logPath = deps.staging.join(dir, "msiexec.log");
    deps.staging.write(msiPath, bytes);
    verifyDesktopInstaller(deps.staging.read(msiPath), candidate, deps.fixturePublicKey);
    if (deps.verifyAuthenticode) {
      await deps.verifyAuthenticode(msiPath);
    } else if (!deps.fixturePublicKey && process.platform === "win32") {
      await verifyWindowsMsiAuthenticode(msiPath, {
        expectedSubjectPattern: DESKTOP_AUTHENTICODE_SUBJECT_PATTERN,
      });
    }
    try { moved = deps.moveAsideOwnImage(); }
    catch (error) {
      throw new Error(`the running ${deps.install.epxExe} could not be moved aside for the installer (${error instanceof Error ? error.message : String(error)}); run this from an elevated terminal`);
    }
    deps.log("Installing (Windows Installer, no UI)…");
    installer = await runMsiInstall({ msiexec: deps.msiexecPath(), msiPath, logPath, timeoutMs: deps.installerTimeoutMs ?? INSTALLER_TIMEOUT_MS },
      { spawn: deps.spawnInstaller, timers: deps.timers });
  } catch (error) {
    if (moved) deps.restoreOwnImage(moved);
    discard([]);
    return failure(error, candidate.version);
  }
  const installerView = { exitCode: installer.code, log: logPath, rebootRequired: installer.kind === "installed-reboot-required" };
  const previous = moved ? ` The previous epx.exe is at ${moved}.` : "";
  if (!isInstalled(installer)) {
    // A finished, rolled-back install has restored the copy at the installed path; the moved image
    // goes back only if that path is empty. An installer that may still be running is left alone
    // with everything it may hold open: the package, the log and the moved image.
    const uncertain = installer.kind === "uncertain";
    const restored = moved && !uncertain ? deps.restoreOwnImage(moved) : false;
    const stranded = moved && !restored ? ` The previous epx.exe is at ${moved}.` : "";
    if (!uncertain) discard(logPath ? [logPath] : []);
    return finish({ outcome: uncertain ? "installer-uncertain" : "installer-failed",
      exitCode: uncertain ? HEADLESS_EXIT.uncertain : HEADLESS_EXIT.unchanged,
      targetVersion: candidate.version, runtime: runtimeView(before), installer: installerView, reason: installer.kind,
      message: `${describeMsiOutcome(installer)} Log: ${logPath}${uncertain ? ` The staged installer is kept in ${dir}.` : ""}${stranded}` });
  }
  deps.log(describeMsiOutcome(installer));

  // 5. Read the installed binary back; the moved image is retired only once it matches.
  const readBack = await deps.readInstalledVersion(deps.install.epxExe);
  if (readBack !== candidate.version) {
    discard(logPath ? [logPath] : []);
    const reboot = installer.kind === "installed-reboot-required";
    return finish({ outcome: reboot ? "reboot-required" : "installed-version-mismatch",
      exitCode: reboot ? HEADLESS_EXIT.runtimeStale : HEADLESS_EXIT.uncertain,
      targetVersion: candidate.version, runtime: runtimeView(before), installer: installerView, reason: "installed_version",
      message: reboot
        ? `The installer finished but ${deps.install.epxExe} still reports ${readBack ?? "no version"}; restart Windows to complete the update to ${candidate.version}. Log: ${logPath}${previous}`
        : `The installer reported success but ${deps.install.epxExe} reports ${readBack ?? "no version"}, not ${candidate.version}. Log: ${logPath}${previous}` });
  }
  deps.retireMovedImages(moved);
  discard([]);

  // 6. Replace the runtime that still serves the old version.
  const settled = await settleRuntime({ installedExe: deps.install.epxExe, targetVersion: candidate.version, deadlineAt: runtimeDeadline(), wasRunning: before !== null, ...(before ? { expectedPort: before.port } : {}) }, deps.runtime);
  return fromRuntime(settled, candidate.version, { ...installerView, log: null }, "updated");

  function fromRuntime(settled: RuntimeOutcome, target: string, installerResult: HeadlessResult["installer"], done: "updated" | "runtime-replaced"): HeadlessResult {
    const reboot = installerResult?.rebootRequired ? " Windows still has to restart to replace some files." : "";
    if (settled.kind === "serving-target") {
      return finish({ outcome: installerResult || settled.replaced ? done : "up-to-date", exitCode: HEADLESS_EXIT.ok, targetVersion: target,
        runtime: runtimeView(settled.live), installer: installerResult,
        message: `EasyProxy Desktop ${target} is installed and the proxy on port ${settled.live.port} serves ${target}.${reboot}` });
    }
    if (settled.kind === "not-running") {
      return finish({ outcome: "installed-stopped", exitCode: HEADLESS_EXIT.ok, targetVersion: target, installer: installerResult,
        message: `EasyProxy Desktop ${target} is installed. No proxy for this home was found, so none was started.${reboot}` });
    }
    return finish({ outcome: "old-runtime-serving", exitCode: HEADLESS_EXIT.runtimeStale, targetVersion: target,
      runtime: runtimeView(settled.live), installer: installerResult, reason: settled.reason,
      message: staleMessage(settled, target, deps.install) });
  }

  function failure(error: unknown, target: string | null): HeadlessResult {
    if (error instanceof DesktopUpdateRefusal) {
      return finish({ outcome: "refused", exitCode: HEADLESS_EXIT.unchanged, targetVersion: target, reason: error.code,
        message: `Update refused: ${error.message}. Nothing was installed.` });
    }
    if (error instanceof DesktopAcquireError) {
      return finish({ outcome: "failed", exitCode: HEADLESS_EXIT.unchanged, targetVersion: target, reason: error.code,
        message: `Download failed: ${error.message}${error.retryable ? " (retryable)" : ""}. Nothing was installed.` });
    }
    return finish({ outcome: "failed", exitCode: HEADLESS_EXIT.unchanged, targetVersion: target, reason: "internal",
      message: `Update failed before installation: ${error instanceof Error ? error.message : String(error)}. Nothing was installed.` });
  }
}
