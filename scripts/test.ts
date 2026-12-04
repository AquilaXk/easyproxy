import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { SUPERVISOR_MARKER_ENVS } from "../src/lib/supervisor-markers";
import { gitRepositoryEnvNames, withoutGitRepositoryEnv } from "./git-repository-env";
import { withLaneCoverageDirs } from "./lib/coverage-lane-dirs";
import { getTestRunnerBun } from "./lib/test-runner-bun";
import {
  acquireTestRunLock,
  resolveWrappedTestRunLockPath,
  TEST_RUN_ID_ENV,
  TEST_RUN_LOCK_PATH_ENV,
  TEST_RUN_LOCK_TOKEN_ENV,
} from "./test-run-lock";
import {
  createContainedTestTemp,
  recoverStaleTestTempArtifactsOnce,
  removeTestTempTree,
  writeTestTempOwner,
} from "./test-temp";
import { listQuarantinedTestTemps } from "./test-temp-lock";

export interface IsolatedTestEnvironment {
  root: string;
  env: Record<string, string | undefined>;
  cleanup(): void;
}

/**
 * Live credentials, service identity, and settings from the developer's own EasyProxy install that
 * the sandbox must not inherit. A
 * Windows install stores its data-plane token as a user environment variable, so every shell on
 * that machine carries it; a test that then builds a service definition or starts a proxy reads
 * the live token instead of its fixture and fails only on a developer machine.
 */
export const LIVE_INSTALL_ENV = [
  "EASYPROXY_API_AUTH_TOKEN",
  "EASYPROXY_ADMIN_AUTH_TOKEN",
  "EPX_API_TOKEN_FILE",
  "EPX_MANAGED_RELEASE",
  "EPX_SERVICE",
  ...SUPERVISOR_MARKER_ENVS,
] as const;

export function liveInstallEnvNames(env: NodeJS.ProcessEnv): string[] {
  return Object.keys(env).filter(name => {
    const match = process.platform === "win32" ? name.toUpperCase() : name;
    return LIVE_INSTALL_ENV.some(liveName => liveName === match);
  });
}

/**
 * Forced-color overrides (`FORCE_COLOR`, `CLICOLOR_FORCE`) cause child processes — including Bun
 * `--parallel` workers under a PTY — to inject ANSI escape sequences into piped stdout/stderr,
 * overriding `NO_COLOR=1` and breaking strict CLI output assertions.
 */
export const TERMINAL_COLOR_OVERRIDE_ENV = [
  "FORCE_COLOR",
  "CLICOLOR_FORCE",
] as const;

export function terminalColorOverrideEnvNames(env: NodeJS.ProcessEnv): string[] {
  return Object.keys(env).filter(name => {
    const match = process.platform === "win32" ? name.toUpperCase() : name;
    return TERMINAL_COLOR_OVERRIDE_ENV.some(colorName => colorName === match);
  });
}

export function createIsolatedTestEnvironment(
  baseEnv: Record<string, string | undefined> = process.env,
): IsolatedTestEnvironment {
  const hostTemp = tmpdir();
  const recovery = recoverStaleTestTempArtifactsOnce({ tempRoot: hostTemp });
  if (recovery && (recovery.removed > 0 || recovery.errors > 0 || recovery.truncated)) {
    console.warn(
      `[test] stale TEMP recovery removed ${recovery.removed} EasyProxy test root(s)`
      + (recovery.errors > 0 ? `; ${recovery.errors} could not be reclaimed` : "")
      + (recovery.truncated ? "; the bounded scan will continue on a later run" : "")
      + ".",
    );
  }
  const root = mkdtempSync(join(hostTemp, "easyproxy-test-"));
  const easyproxyHome = join(root, ".easyproxy");
  const codexHome = join(root, ".codex");
  const containedTemp = createContainedTestTemp(root);
  const transpilerCache = baseEnv.BUN_RUNTIME_TRANSPILER_CACHE_PATH ?? join(root, "bun-transpiler-cache");
  if (baseEnv.BUN_RUNTIME_TRANSPILER_CACHE_PATH === undefined) mkdirSync(transpilerCache, { mode: 0o700 });
  mkdirSync(easyproxyHome, { recursive: true });
  mkdirSync(codexHome, { recursive: true });
  if (process.platform === "win32") {
    // A Windows sandbox has to look like a real profile, because the known-folder APIs
    // resolve relative to USERPROFILE and .NET returns an EMPTY STRING — not an error —
    // when the folder it computes does not exist. `resolveWindowsRuntimeRoot` asks
    // PowerShell for `GetFolderPath(LocalApplicationData)`, so without these directories
    // every Codex coordinator lookup refuses with "Windows effective-account lookup
    // returned an empty value" and each refusal surfaces as an unrelated assertion in
    // whichever suite happened to touch a Codex home.
    mkdirSync(join(root, "AppData", "Local"), { recursive: true });
    mkdirSync(join(root, "AppData", "Roaming"), { recursive: true });
  }
  writeTestTempOwner(root, baseEnv[TEST_RUN_ID_ENV]);
  const inherited = { ...baseEnv };
  for (const name of liveInstallEnvNames(inherited)) delete inherited[name];
  for (const name of terminalColorOverrideEnvNames(inherited)) delete inherited[name];
  // A GIT_DIR/GIT_WORK_TREE inherited from a hook or wrapper re-points every git command the suite
  // spawns, and fixture helpers then init, configure and commit into that repository. Starting the
  // children without them also covers Bun.spawn calls that pass no env (scripts/git-repository-env.ts).
  for (const name of gitRepositoryEnvNames(inherited)) delete inherited[name];

  return {
    root,
    env: {
      ...inherited,
      // Captured BEFORE HOME is overwritten: once the child starts with a rewritten
      // HOME, `homedir()` returns the sandbox, so this hand-off is the only way the
      // real-home write guard can still know which path to protect.
      // (devlog 260730_codex_rs_upstream_v2_live_handoff/070.)
      EPX_REAL_HOME: baseEnv.EPX_REAL_HOME ?? homedir(),
      // Same hand-off for the guard's Claude entry: the child gets a sandboxed
      // CLAUDE_CONFIG_DIR below, so the developer's own value only survives here.
      EPX_REAL_CLAUDE_CONFIG_DIR: baseEnv.EPX_REAL_CLAUDE_CONFIG_DIR
        ?? (baseEnv.CLAUDE_CONFIG_DIR?.trim() || join(baseEnv.EPX_REAL_HOME ?? homedir(), ".claude")),
      // Pin git's global config to the developer's real one before HOME moves.
      //
      // git resolves ~/.gitconfig from HOME, so a sandboxed HOME makes it invisible.
      // That silently drops `safe.directory`, and on a checkout whose directory owner
      // differs from the running account -- ordinary on Windows when a tool or
      // installer created the tree -- every `git` call a test makes then fails with
      // "detected dubious ownership". The test reads that as "this is not a git
      // repository" and asserts against a fallback, which looks like a product bug in
      // whichever adapter collected the metadata. Naming the file keeps the sandbox
      // (git still writes nothing here) while leaving git's own trust decisions intact.
      GIT_CONFIG_GLOBAL: baseEnv.GIT_CONFIG_GLOBAL ?? join(homedir(), ".gitconfig"),
      // Cached JavaScript is executable input. Keep the default beneath the exclusively created
      // private root; nested sandboxes and fixture children retain this path even when HOME moves.
      // Independent runs start cold. A protected explicit cache can share across runs; "" and "0"
      // still disable caching. Never adopt, repair or reclaim the old shared host-TEMP cache.
      BUN_RUNTIME_TRANSPILER_CACHE_PATH: transpilerCache,
      HOME: root,
      USERPROFILE: root,
      EASYPROXY_HOME: easyproxyHome,
      // Pin per process for both the preload and children that inherit this environment.
      EPX_OWNER_REGISTRY_DIR: join(easyproxyHome, "epx-homes"),
      CODEX_HOME: codexHome,
      // Client homes that otherwise default to os.homedir(). Bun keeps the home it read at
      // startup, so a preload that only rewrites HOME leaves these at the developer's real
      // directories, and Claude agent sync prunes generated files there (#6775). Pin them in
      // the sandbox; never inherit a live override.
      CLAUDE_CONFIG_DIR: join(root, ".claude"),
      GROK_HOME: join(root, ".grok"),
      TEMP: containedTemp,
      TMP: containedTemp,
      TMPDIR: containedTemp,
    },
    cleanup() {
      removeTestTempTree(root);
    },
  };
}

function hasCliFlag(requested: string[], name: string): boolean {
  const delimiterIndex = requested.indexOf("--");
  const wrapperArgs = delimiterIndex === -1 ? requested : requested.slice(0, delimiterIndex);
  return wrapperArgs.some(arg => arg === name || arg.startsWith(`${name}=`));
}

const DEFAULT_TEST_PARALLELISM = 4;

// Bun 1.4.0 builds `bun test` options from its test, runtime, transpiler, and base tables.
// Only required values consume the next argument. Optional values such as `--parallel=2`
// must stay attached so a bare option cannot hide the positional filter that follows it.
const BUN_TEST_OPTIONS_REQUIRING_VALUES = new Set([
  // Test options.
  "--timeout",
  "--rerun-each",
  "--retry",
  "--seed",
  "--coverage-reporter",
  "--coverage-dir",
  "-t",
  "--test-name-pattern",
  "--grep",
  "--reporter",
  "--reporter-outfile",
  "--max-concurrency",
  "--path-ignore-patterns",
  "--parallel-delay",
  "--shard",
  "--timings",
  // Runtime options accepted by `bun test`.
  "--watch-kill-signal",
  "-r",
  "--preload",
  "--require",
  "--import",
  "--cpu-prof-name",
  "--cpu-prof-dir",
  "--cpu-prof-interval",
  "--heap-prof-name",
  "--heap-prof-dir",
  "--heap-prof-interval",
  "--install",
  "-e",
  "--eval",
  "-p",
  "--print",
  "--port",
  "--origin",
  "--conditions",
  "--fetch-preconnect",
  "--max-http-header-size",
  "--dns-result-order",
  "--redirect-warnings",
  "--disable-warning",
  "--title",
  "--unhandled-rejections",
  "--console-depth",
  "--user-agent",
  "--cron-title",
  "--cron-period",
  "--trace-event-categories",
  "--trace-event-file-pattern",
  "--stack-trace-limit",
  // Transpiler and base options accepted by `bun test`.
  "--main-fields",
  "--extension-order",
  "--tsconfig-override",
  "-d",
  "--define",
  "--drop",
  "--feature",
  "-l",
  "--loader",
  "--jsx-factory",
  "--jsx-fragment",
  "--jsx-import-source",
  "--jsx-runtime",
  "--env-file",
  "--cwd",
  "-c",
  "--config",
]);

export interface ChangedRunPreflight {
  comparisonRef: string;
  comparisonCommit: string;
  changedFiles: string[];
}

const changedComparisonRefs = ["upstream/main", "origin/main", "main"] as const;

/** Choose the highest-priority conventional main ref without assuming which remote is canonical. */
export function selectChangedComparisonRef(refExists: (ref: string) => boolean): string | null {
  return changedComparisonRefs.find(refExists) ?? null;
}

function decodeOutput(output: Uint8Array | undefined): string {
  return output ? new TextDecoder().decode(output) : "";
}

function changedComparisonRef(requested: string[]): string | null {
  const delimiterIndex = requested.indexOf("--");
  const wrapperArgs = delimiterIndex === -1 ? requested : requested.slice(0, delimiterIndex);
  const changedArg = wrapperArgs.find(arg => arg === "--changed" || arg.startsWith("--changed="));
  if (!changedArg) return null;
  if (changedArg === "--changed" || changedArg === "--changed=") {
    throw new Error(
      "[test] changed mode requires an explicit comparison ref; use --changed=<ref> so the selection can be validated.",
    );
  }
  return changedArg.slice("--changed=".length);
}

function gitRefExists(
  ref: string,
  cwd: string,
  env: Record<string, string | undefined>,
): boolean {
  const result = Bun.spawnSync(["git", "rev-parse", "--verify", "--quiet", `${ref}^{commit}`], {
    cwd,
    env,
    stdout: "ignore",
    stderr: "ignore",
  });
  return result.exitCode === 0;
}

function gitOutput(
  args: string[],
  cwd: string,
  env: Record<string, string | undefined>,
): string {
  const result = Bun.spawnSync(["git", ...args], {
    cwd,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) {
    const detail = decodeOutput(result.stderr).trim() || `exit ${result.exitCode ?? "unknown"}`;
    throw new Error(`[test] git ${args[0]} failed while validating changed mode: ${detail}`);
  }
  return decodeOutput(result.stdout);
}

/** Resolve changed mode and inventory the diff against that commit before invoking Bun. */
export function inspectChangedRun(
  requested: string[],
  cwd: string = process.cwd(),
  env: Record<string, string | undefined> = process.env,
): ChangedRunPreflight | null {
  const requestedComparisonRef = changedComparisonRef(requested);
  if (!requestedComparisonRef) return null;
  // `cwd` names the checkout to compare; an inherited GIT_DIR must not substitute another one.
  env = withoutGitRepositoryEnv(env);
  if (requestedComparisonRef.startsWith("-")) {
    throw new Error(
      `[test] --changed comparison ref ${JSON.stringify(requestedComparisonRef)} is invalid.`,
    );
  }

  const comparisonRef = requestedComparisonRef === "main" || requestedComparisonRef === "dev"
    ? selectChangedComparisonRef(ref => gitRefExists(ref, cwd, env))
    : requestedComparisonRef;
  if (!comparisonRef) {
    throw new Error(
      `[test] --changed=${requestedComparisonRef} could not resolve a comparison ref; none of ${changedComparisonRefs.join(", ")} exists.`,
    );
  }

  if (!gitRefExists(comparisonRef, cwd, env)) {
    throw new Error(
      `[test] --changed comparison ref ${JSON.stringify(comparisonRef)} does not resolve to a commit.`,
    );
  }

  const comparisonCommit = gitOutput(["merge-base", "HEAD", comparisonRef], cwd, env).trim();
  if (!comparisonCommit) {
    throw new Error(
      `[test] --changed comparison ref ${JSON.stringify(comparisonRef)} has no merge base with HEAD.`,
    );
  }

  const diff = gitOutput(["diff", "--name-only", comparisonCommit, "--"], cwd, env);
  const changedFiles = [...new Set(diff.split("\n").filter(Boolean))];
  return { comparisonRef, comparisonCommit, changedFiles };
}

/** Refuse a successful changed-mode run when Bun silently selected no tests for a real diff. */
export function changedSelectionFailure(
  preflight: ChangedRunPreflight,
  output: string,
): string | null {
  if (preflight.changedFiles.length === 0) return null;
  const summary = output
    .replace(/\u001B\[[0-?]*[ -/]*[@-~]/g, "")
    .match(/Ran\s+(\d+)\s+tests?\s+across\s+(\d+)\s+files?\b/i);
  if (!summary) {
    return `[test] could not validate --changed=${preflight.comparisonCommit} (${preflight.comparisonRef} merge base): Bun did not emit a recognizable selection summary for a diff containing ${preflight.changedFiles.length} changed file(s).`;
  }
  const ranTests = Number(summary[1]);
  const ranFiles = Number(summary[2]);
  if (ranTests !== 0) return null;
  return `[test] --changed=${preflight.comparisonCommit} (${preflight.comparisonRef} merge base) selected 0 tests across ${ranFiles} ${ranFiles === 1 ? "file" : "files"}, but the diff contains ${preflight.changedFiles.length} changed file(s). Bun follows only the parsed module graph; run the relevant focused tests for subprocess, read-as-data, or golden-file dependencies, or run the full suite.`;
}

/** Reject unsupported wrapper options such as --filter before invoking bun test. */
export function validateRequestedTestArgs(requested: readonly string[]): void {
  const delimiterIndex = requested.indexOf("--");
  const wrapperArgs = delimiterIndex === -1 ? requested : requested.slice(0, delimiterIndex);
  for (let i = 0; i < wrapperArgs.length; i += 1) {
    const arg = wrapperArgs[i]!;
    if (arg === "--filter" || arg.startsWith("--filter=")) {
      throw new Error(
        `[test] unsupported option ${arg}: bun test does not accept --filter; use -t <pattern> or --test-name-pattern <pattern>.`,
      );
    }
    if (!arg.includes("=") && BUN_TEST_OPTIONS_REQUIRING_VALUES.has(arg)) {
      i += 1;
    }
  }
}

/**
 * True for a filter-less `bun run test`: no file arguments and no `--changed`.
 * `--timeout` / `--dots` / `--parallel=N` still count as full.
 */
/** True for a filter-less `bun run test`. `--timeout` / `--dots` / `--parallel=N` still count. */
function isFullSuiteRun(requested: string[]): boolean {
  const delimiterIndex = requested.indexOf("--");
  const wrapperArgs = delimiterIndex === -1 ? requested : requested.slice(0, delimiterIndex);
  const passedThrough = delimiterIndex === -1 ? [] : requested.slice(delimiterIndex + 1);
  if (passedThrough.length > 0) return false;
  if (hasCliFlag(requested, "--changed")) return false;

  for (let index = 0; index < wrapperArgs.length; index++) {
    const arg = wrapperArgs[index];
    if (arg === "-" || !arg.startsWith("-")) return false;
    if (!arg.includes("=") && BUN_TEST_OPTIONS_REQUIRING_VALUES.has(arg)) index++;
  }
  return true;
}

/**
 * Default `bun test` argv for this repo.
 *
 * `--isolate` keeps a fresh global per file. Bounded parallelism is what makes the suite
 * finishable: with isolate alone Bun re-evaluates
 * the module graph once per file on a single core, so past ~900 files the run stops looking slow
 * and starts looking hung — measured here at 1 h 29 m with zero output, ~57 % CPU and 8.5 MB RSS,
 * against a few minutes for the identical suite with four workers. Leaving Bun to select all ten
 * workers made deadline-sensitive tests fail under load, so the repository default is deterministic.
 * A caller-supplied `--parallel` or `--parallel=N` is left alone.
 */
export function resolveBunTestArgs(
  requested: string[],
  comparisonCommit?: string,
): string[] {
  const delimiterIndex = requested.indexOf("--");
  const effectiveRequested = comparisonCommit
    ? requested.map((arg, index) => (
        (delimiterIndex === -1 || index < delimiterIndex)
          && (arg === "--changed" || arg.startsWith("--changed="))
          ? "--changed=" + comparisonCommit
          : arg
      ))
    : requested;
  const args = ["--isolate"];
  if (!hasCliFlag(effectiveRequested, "--parallel")) {
    args.push(`--parallel=${DEFAULT_TEST_PARALLELISM}`);
  }
  args.push(...effectiveRequested);
  if (isFullSuiteRun(effectiveRequested)) args.push("./tests/");
  return args;
}

// Paths relative to tests/. An entry moves with its file (scripts/test-layout/move.ts rewrites
// it); the lane label, the ignore glob, and the timeout table all key on the basename.
export const SERIAL_FULL_SUITE_FILES = [
  "codex-integration/codex-shim.test.ts",
  "providers/cursor/cursor-native-exec-shell.test.ts",
  "codex-integration/issue-452-empty-503.test.ts",
  "adapters/openai/openai-provider-option-e2e.test.ts",
  // The full macOS isolate pool stalled in the structure gate's synchronous Git
  // child after earlier files; fresh-process execution retains the same assertions.
  "ci-workflows/structure-ssot.test.ts",
  // Synchronous injection subprocesses can wedge the long-lived macOS isolate
  // parent while reaping a history Worker; contain them in a fresh bounded lane.
  "codex-integration/codex-inject-write-lock.test.ts",
  // Its management API import stalled the long-lived macOS isolate pool before
  // any case ran; the complete file finishes in under a second in a fresh process.
  "routing/subagent-roster-retention.test.ts",
  // Linux run 36610213506 stalled this file after its WebSocket admission case
  // in a multi-file process; all 11 cases completed in the attribution process.
  // Keep its real listener lifecycle in a fresh process on every platform.
  "codex-integration/active-registry-admission.test.ts",
  "update/update-stop-first.test.ts",
  // Relays a 50 MiB WebSocket frame end to end against a 15s deadline, so its result is a
  // measurement of the whole process, not of the relay. On a healthy 3-CPU macOS runner the
  // echo leg alone spends 7.4s of that budget; whichever half of `--shard=N/2` it lands in
  // decides whether it finishes. It has been passing by accident: it sat in the lighter half
  // until three unrelated test files were added elsewhere in the tree, Bun repartitioned, and
  // it went from 7.4s to over 15s twice in a row without anything on the sideband path
  // changing. Quarantining it here is what keeps it a test of the relay instead of a test of
  // its neighbours.
  "server/server-live.test.ts",
  // These exercise the default-home service authority, shared by parallel Bun workers.
  // A fresh process/home prevents another file's authority from becoming this fixture's input.
  "service/service-ownership-state.test.ts",
  "service/service-sqlite-home.test.ts",
  "service/service.test.ts",
  "service/service-claim.test.ts",
  "service/service-wsl-home-ownership.test.ts",
  "service/launchd-repair.test.ts",
  "cli/cli-update-restart-home.test.ts",
  "codex-integration/native-codex-toggle.test.ts",
  "codex-integration/native-grok-toggle.test.ts",
  // Keep these subprocess-heavy Link stop groups in fresh processes. Separate duration
  // rows let the hosted planner spread them across shards under the default batch deadline.
  "clients/client-link-stop.test.ts",
  "clients/client-link-stop-recovery.test.ts",
  "clients/client-link-stop-sibling.test.ts",
  // Each compiles native/epx-child (without, then with the link-ws-test-gate feature) and runs one Cargo
  // test set; a cold build can take a minute, so each runs alone rather than inside a 12-file batch.
  "clients/link-epx-child-ws-gate.test.ts",
  "clients/link-epx-child-ws-feature.test.ts",
  // The same cold build, for the conformance target; it is the only Cargo run of epx-child on Windows (dev run
  // 43483630535 cut it at 90 s while it was still compiling inside a shared batch).
  "clients/link-epx-child-conformance.test.ts",
] as const;

type SerialLaneBasename = (typeof SERIAL_FULL_SUITE_FILES)[number] extends infer P
  ? P extends `${string}/${infer B}` ? B : P
  : never;
/**
 * The epx-child conformance case's two Cargo bounds (tests/clients/link-epx-child-conformance.test.ts): a cold build of
 * the crate, then the conformance run. Its serial lane is derived from them, so a build that uses its whole bound still
 * leaves the run its own. The hosted batch runner also uses this override, keeping a longer platform default.
 */
export const EPX_CHILD_CONFORMANCE_BUILD_MS = 180_000;
export const EPX_CHILD_CONFORMANCE_RUN_MS = 90_000;
const SERIAL_LANE_TIMEOUT_MS: Partial<Record<SerialLaneBasename, number>> = {
  // Both Cargo bounds plus 30 s for Bun startup and the file's other cases.
  "link-epx-child-conformance.test.ts": EPX_CHILD_CONFORMANCE_BUILD_MS + EPX_CHILD_CONFORMANCE_RUN_MS + 30_000,
};

function serialLaneTimeoutMs(file: (typeof SERIAL_FULL_SUITE_FILES)[number]): number | undefined {
  return SERIAL_LANE_TIMEOUT_MS[basename(file) as SerialLaneBasename];
}

/** Hosted manifest rows carry an optional process deadline in seconds. */
export function serialFullSuiteBatchManifest(): string {
  return SERIAL_FULL_SUITE_FILES.map(file => {
    const timeoutMs = serialLaneTimeoutMs(file);
    return timeoutMs === undefined ? file : `${file}\t${Math.ceil(timeoutMs / 1000)}`;
  }).join("\n");
}

export interface BunTestLane {
  label: string;
  args: string[];
  timeoutMs: number;
}

function withoutParallelOverride(requested: string[]): string[] {
  return requested.filter(arg => arg !== "--parallel" && !arg.startsWith("--parallel="));
}

function canUseSerialLanes(requested: string[]): boolean {
  if (!isFullSuiteRun(requested)) return false;
  return !["--changed", "--shard", "--reporter-outfile", "--update-timings"].some(flag => hasCliFlag(requested, flag));
}

/** Build the default full-suite plan: one bounded main lane plus isolated risky files. */
export function resolveBunTestPlan(
  requested: string[], comparisonCommit?: string,
  env: Record<string, string | undefined> = process.env,
): BunTestLane[] {
  const rawTimeout = env.EPX_TEST_MAIN_TIMEOUT_MS;
  const mainTimeout = rawTimeout === undefined ? 900_000 : Number(rawTimeout);
  if (rawTimeout !== undefined && (!/^\d+$/.test(rawTimeout)
    || !Number.isSafeInteger(mainTimeout) || mainTimeout < 60_000 || mainTimeout > 3_600_000)) {
    throw new Error("EPX_TEST_MAIN_TIMEOUT_MS must be an integer between 60000 and 3600000");
  }
  if (!canUseSerialLanes(requested)) {
    return [{ label: "suite", args: resolveBunTestArgs(requested, comparisonCommit), timeoutMs: mainTimeout }];
  }

  const mainArgs = resolveBunTestArgs(requested, comparisonCommit);
  const rootIndex = mainArgs.lastIndexOf("./tests/");
  const ignores = SERIAL_FULL_SUITE_FILES.flatMap(file => ["--path-ignore-patterns", `**/${basename(file)}`]);
  mainArgs.splice(rootIndex === -1 ? mainArgs.length : rootIndex, 0, ...ignores);
  const serialRequested = withoutParallelOverride(requested);
  return withLaneCoverageDirs([
    { label: "parallel suite", args: mainArgs, timeoutMs: mainTimeout },
    ...SERIAL_FULL_SUITE_FILES.map(file => ({
      label: basename(file),
      args: resolveBunTestArgs(["--parallel=1", ...serialRequested, `./tests/${file}`]),
      timeoutMs: serialLaneTimeoutMs(file) ?? 3 * 60 * 1000,
    })),
  ]);
}

function waitWithTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | null> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(null), timeoutMs);
    promise.then(
      value => {
        clearTimeout(timer);
        resolve(value);
      },
      error => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

const ANSI_ESCAPE_RE = /\x1b\[[0-9;]*[A-Za-z]/g;
const TEST_FILE_HEADER_RE = /^([^\s].*\.test\.(?:ts|tsx|js|mjs)):$/;
const TEST_LINE_TIMING_RE = /^(?:\((?:pass|fail|skip|todo)\)|[✓✗»-])\s+.*\[(\d+(?:\.\d+)?)(ms|s)\]\s*$/;
const RAN_SUMMARY_RE = /^Ran\s+(\d+)\s+tests?\s+across\s+(\d+)\s+files?\b/i;
// Bun 1.4.x appends ` in --cwd="<dir>"` to the filter-miss line on some platforms.
const NO_MATCHING_FILES_RE = /^(?:The following filters did not match any test files(?: in --cwd=".*")?:|No tests found!?$)/i;
const REGEX_ZERO_MATCH_RE = /^error:\s+regex\s+.*\s+matched\s+0\s+tests?\b/i;
const MAX_TRACKER_PARTIAL_CHARS = 16_384;

export interface TestSummarySnapshot {
  ranTests: number | null;
  ranFiles: number | null;
  noFilesMatched: boolean;
  zeroRegexMatch: boolean;
}

/** Incrementally observe Bun's stderr test summary lines to fail closed on 0-test runs. */
export function createTestSummaryObserver() {
  let partial = "";
  let discarding = false;
  let ranTests: number | null = null;
  let ranFiles: number | null = null;
  let noFilesMatched = false;
  let zeroRegexMatch = false;

  const processLine = (rawLine: string): void => {
    const line = rawLine.replace(ANSI_ESCAPE_RE, "").replace(/\r$/, "").trim();
    if (!line) return;
    const ran = RAN_SUMMARY_RE.exec(line);
    if (ran) {
      ranTests = Number(ran[1]);
      ranFiles = Number(ran[2]);
      return;
    }
    if (NO_MATCHING_FILES_RE.test(line)) {
      noFilesMatched = true;
      return;
    }
    if (REGEX_ZERO_MATCH_RE.test(line)) {
      zeroRegexMatch = true;
    }
  };

  return {
    feed(stream: "stdout" | "stderr", chunk: string): void {
      if (stream !== "stderr" || !chunk) return;
      let start = 0;
      let nl = chunk.indexOf("\n", start);
      while (nl !== -1) {
        if (discarding) {
          discarding = false;
        } else {
          const segmentLen = nl - start;
          if (partial.length + segmentLen <= MAX_TRACKER_PARTIAL_CHARS) {
            processLine(partial + chunk.slice(start, nl));
          }
          partial = "";
        }
        start = nl + 1;
        nl = chunk.indexOf("\n", start);
      }
      if (discarding) return;
      const tailLen = chunk.length - start;
      if (tailLen === 0) return;
      if (partial.length + tailLen > MAX_TRACKER_PARTIAL_CHARS) {
        partial = "";
        discarding = true;
      } else {
        partial += chunk.slice(start);
      }
    },
    flush(): void {
      if (!discarding && partial) processLine(partial);
      partial = "";
      discarding = false;
    },
    snapshot(): TestSummarySnapshot {
      return { ranTests, ranFiles, noFilesMatched, zeroRegexMatch };
    },
  };
}

export function zeroSelectionFailure(
  summary: TestSummarySnapshot,
  label: string,
  options: { allowZeroSelection?: boolean } = {},
): string | null {
  if (summary.noFilesMatched) {
    return `[test] ${label} did not match any test files; refusing zero-selection exit 0.`;
  }
  if (summary.zeroRegexMatch) {
    return `[test] ${label} test name filter matched 0 tests; refusing zero-selection exit 0.`;
  }
  if (summary.ranTests === 0 && !options.allowZeroSelection) {
    const fileCount = summary.ranFiles ?? 0;
    return `[test] ${label} ran 0 tests across ${fileCount} ${fileCount === 1 ? "file" : "files"}; refusing zero-selection false pass.`;
  }
  return null;
}

function normalizeTestFilePath(file: string): string {
  return file.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
}

export interface TestFileTiming {
  file: string;
  durationMs: number;
  tests: number;
}

export interface TestTimingSnapshot {
  files: TestFileTiming[];
  unfinished: string[];
  lastActiveFile: string | null;
}

/** Incrementally parse Bun test file headers and per-test `[...ms]` timings from streamed chunks. */
export function createTestTimingTracker(expectedFiles: readonly string[] = []) {
  const byFile = new Map<string, TestFileTiming>();
  const normalizedExpected = expectedFiles.map(normalizeTestFilePath);
  const partial: Record<"stdout" | "stderr", string> = { stdout: "", stderr: "" };
  const discarding: Record<"stdout" | "stderr", boolean> = { stdout: false, stderr: false };
  const currentFileByStream: Record<"stdout" | "stderr", string | null> = { stdout: null, stderr: null };
  let lastActiveFile: string | null = null;

  const ensureEntry = (file: string): TestFileTiming => {
    let entry = byFile.get(file);
    if (!entry) {
      entry = { file, durationMs: 0, tests: 0 };
      byFile.set(file, entry);
    }
    return entry;
  };

  const processLine = (stream: "stdout" | "stderr", rawLine: string): void => {
    const line = rawLine.replace(ANSI_ESCAPE_RE, "").replace(/\r$/, "").trim();
    if (!line) return;
    const header = TEST_FILE_HEADER_RE.exec(line);
    if (header) {
      const normalized = normalizeTestFilePath(header[1]!);
      currentFileByStream[stream] = normalized;
      // Bun emits test headers and per-test timings on stderr; ignore stray stdout log lines
      // matching `*.test.ts:` once stderr is active so test console output cannot hijack timing attribution.
      if (stream === "stderr" || currentFileByStream.stderr === null) {
        lastActiveFile = normalized;
        ensureEntry(normalized);
      }
      return;
    }
    const timing = TEST_LINE_TIMING_RE.exec(line);
    const activeFile = currentFileByStream[stream];
    if (timing && activeFile) {
      const value = Number(timing[1]);
      if (Number.isFinite(value)) {
        const ms = timing[2] === "s" ? value * 1_000 : value;
        const entry = ensureEntry(activeFile);
        entry.durationMs += ms;
        entry.tests += 1;
        if (stream === "stderr" || currentFileByStream.stderr === null) {
          lastActiveFile = activeFile;
        }
      }
    }
  };

  return {
    feed(stream: "stdout" | "stderr", chunk: string): void {
      if (!chunk) return;
      let start = 0;
      let nl = chunk.indexOf("\n", start);
      while (nl !== -1) {
        if (discarding[stream]) {
          discarding[stream] = false;
        } else {
          const segmentLen = nl - start;
          if (partial[stream].length + segmentLen <= MAX_TRACKER_PARTIAL_CHARS) {
            processLine(stream, partial[stream] + chunk.slice(start, nl));
          }
          partial[stream] = "";
        }
        start = nl + 1;
        nl = chunk.indexOf("\n", start);
      }
      if (discarding[stream]) return;
      const tailLen = chunk.length - start;
      if (tailLen === 0) return;
      if (partial[stream].length + tailLen > MAX_TRACKER_PARTIAL_CHARS) {
        partial[stream] = "";
        discarding[stream] = true;
      } else {
        partial[stream] += chunk.slice(start);
      }
    },
    flush(): void {
      for (const stream of ["stdout", "stderr"] as const) {
        if (!discarding[stream] && partial[stream]) {
          processLine(stream, partial[stream]);
        }
        partial[stream] = "";
        discarding[stream] = false;
      }
    },
    snapshot(): TestTimingSnapshot {
      const files = [...byFile.values()].sort((a, b) => b.durationMs - a.durationMs);
      const unfinished: string[] = [];
      for (const expected of normalizedExpected) {
        const entry = byFile.get(expected);
        if (!entry || entry.tests === 0) unfinished.push(expected);
      }
      if (unfinished.length === 0 && lastActiveFile) {
        const active = byFile.get(lastActiveFile);
        if (active && active.tests === 0) unfinished.push(lastActiveFile);
      }
      return { files, unfinished, lastActiveFile };
    },
    formatReport(options: { label: string; timedOut: boolean; topCount?: number }): string | null {
      this.flush();
      const { files, unfinished, lastActiveFile } = this.snapshot();
      const lines: string[] = [];
      const top = files.filter(entry => entry.durationMs > 0).slice(0, options.topCount ?? 8);
      if (top.length > 0) {
        lines.push(`[test] slowest files in ${options.label}:`);
        for (const entry of top) {
          lines.push(`  - ${(entry.durationMs / 1_000).toFixed(2)}s (${entry.tests} tests) ${entry.file}`);
        }
      }
      if (options.timedOut) {
        if (lastActiveFile) {
          lines.push(`[test] last active file at timeout in ${options.label}: ${lastActiveFile}`);
        }
        if (unfinished.length > 0) {
          const shown = unfinished.slice(0, 12);
          const more = unfinished.length > shown.length ? ` (+${unfinished.length - shown.length} more)` : "";
          lines.push(`[test] unfinished files at timeout in ${options.label} (${unfinished.length}): ${shown.join(", ")}${more}`);
        }
      }
      return lines.length > 0 ? lines.join("\n") : null;
    },
  };
}

/** Read continuously so a timeout can still report output received before EOF. */
export function captureTestOutput(
  stdout: ReadableStream<Uint8Array>,
  stderr: ReadableStream<Uint8Array>,
  options: {
    onChunk?: (stream: "stdout" | "stderr", chunk: string) => void;
    retain?: boolean;
  } = {},
) {
  const retain = options.retain !== false;
  const collect = (name: "stdout" | "stderr", stream: ReadableStream<Uint8Array>) => {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let text = "";
    let reading = true;
    let complete = false;
    const emit = (decoded: string) => {
      if (!decoded) return;
      if (retain) text += decoded;
      options.onChunk?.(name, decoded);
    };
    const done = (async () => {
      try {
        while (reading) {
          const chunk = await reader.read();
          if (!reading) break;
          if (chunk.done) {
            complete = true;
            break;
          }
          emit(decoder.decode(chunk.value, { stream: true }));
        }
      } catch {
        // Retain the prefix without turning a pipe error into an unhandled rejection.
      } finally {
        if (reading) emit(decoder.decode());
        reading = false;
        reader.releaseLock();
      }
    })();
    return {
      done,
      snapshot: () => ({ text, complete }),
      cancel() {
        if (!reading) return;
        reading = false;
        emit(decoder.decode());
        // A descendant may own a pipe, or a stream's cancellation may never settle.
        // Cancellation is best effort; neither it nor EOF may extend the drain bound.
        void reader.cancel().catch(() => {});
      },
    };
  };
  const out = collect("stdout", stdout);
  const err = collect("stderr", stderr);
  return {
    async finish(timeoutMs: number) {
      const drained = await waitWithTimeout(Promise.all([out.done, err.done]), timeoutMs);
      if (drained === null) {
        out.cancel();
        err.cancel();
      }
      const stdout = out.snapshot();
      const stderr = err.snapshot();
      return {
        stdout: stdout.text,
        stderr: stderr.text,
        complete: drained !== null && stdout.complete && stderr.complete,
      };
    },
  };
}

/**
 * Remove a sandbox root after its lane exits.
 *
 * A contained subtree that was only renamed aside (`.trash-*`) is still inside this root.
 * If that rename-aside is still locked when the root itself cannot be removed, the lane
 * fails: swallowing it would hide a hold that outlasted the whole batch. A root that cannot
 * be removed and has no quarantine left keeps the previous deferral, because a later run's
 * stale-temp recovery is what retries that case.
 */
/** A green lane does not stay green when a quarantined tree is still locked at the end of the run. */
export function exitCodeAfterTempSweep(
  exitCode: number,
  sweep: "removed" | "deferred" | "quarantine-remains",
): number {
  return sweep === "quarantine-remains" && exitCode === 0 ? 1 : exitCode;
}

export function settleIsolatedTestRoot(
  root: string,
  remove: (path: string) => void = removeTestTempTree,
): "removed" | "deferred" | "quarantine-remains" {
  try {
    remove(root);
    return "removed";
  } catch (error) {
    const remaining = listQuarantinedTestTemps(root);
    if (remaining.length === 0) {
      console.error("[test] deferred cleanup of one test root after Windows kept a handle open; a later run will retry it.");
      return "deferred";
    }
    console.error(`[test] quarantined temp still could not be deleted: ${remaining.join(", ")}`);
    console.error(error instanceof Error ? error.message : String(error));
    return "quarantine-remains";
  }
}

export async function runTestLane(
  lane: BunTestLane,
  runId: string,
  inheritedLock: { lockPath: string; ownerToken: string } | undefined,
  capture = false,
  writers = {
    stdout: (value: string) => { process.stdout.write(value); },
    stderr: (value: string) => { process.stderr.write(value); },
  },
  testRunner = getTestRunnerBun(),
  options: { allowZeroSelection?: boolean } = {},
): Promise<{ exitCode: number; output: string }> {
  const isolated = createIsolatedTestEnvironment({
    ...process.env,
    [TEST_RUN_ID_ENV]: runId,
    [TEST_RUN_LOCK_PATH_ENV]: inheritedLock?.lockPath,
    [TEST_RUN_LOCK_TOKEN_ENV]: inheritedLock?.ownerToken,
    // Lanes run many files in parallel, so a test that shortened a PRODUCT timing budget
    // (not its own test timeout) needs headroom for process startup on a busy machine.
    // See tests/helpers/ci-watchdog.ts `isolationBudgetMs`.
    EPX_TEST_FULL_SUITE: "1",
    // Bun `--parallel` injects FORCE_COLOR=1 into every worker when stdout is a TTY unless NO_COLOR is set.
    NO_COLOR: "1",
  });
  const startedAt = Date.now();
  let interrupted: NodeJS.Signals | null = null;
  const expectedFiles: string[] = [];
  for (let i = 0; i < lane.args.length; i += 1) {
    const arg = lane.args[i]!;
    if (
      arg === "--path-ignore-glob"
      || arg === "--path-ignore-patterns"
      || arg === "--preload"
      || arg === "--test-name-pattern"
      || arg === "-t"
      || arg === "--timeout"
    ) {
      i += 1;
      continue;
    }
    if (arg.startsWith("-") || arg.includes("*") || arg.includes("?")) continue;
    if (/\.test\.(?:ts|tsx|js|mjs)$/.test(arg)) expectedFiles.push(arg);
  }
  const timings = createTestTimingTracker(expectedFiles);
  const summaryObserver = createTestSummaryObserver();
  const child = Bun.spawn([testRunner, "test", ...lane.args], {
    env: isolated.env,
    stdin: "inherit",
    stdout: "pipe",
    stderr: "pipe",
  });
  const captured = captureTestOutput(child.stdout!, child.stderr!, {
    retain: capture,
    onChunk(stream, chunk) {
      timings.feed(stream, chunk);
      summaryObserver.feed(stream, chunk);
      if (!capture) {
        if (stream === "stdout") writers.stdout(chunk);
        else writers.stderr(chunk);
      }
    },
  });
  const forward = (signal: NodeJS.Signals) => {
    interrupted = signal;
    try { child.kill(signal); } catch { /* child already exited */ }
  };
  const onInterrupt = () => forward("SIGINT");
  const onTerminate = () => forward("SIGTERM");
  process.once("SIGINT", onInterrupt);
  process.once("SIGTERM", onTerminate);

  const exited = child.exited;
  let laneResult: { exitCode: number; output: string } | undefined;
  try {
    let exitCode = await waitWithTimeout(exited, lane.timeoutMs);
    if (exitCode === null) {
      console.error(`[test] ${lane.label} exceeded ${Math.round(lane.timeoutMs / 1000)}s; terminating pid ${child.pid}.`);
      try { child.kill("SIGTERM"); } catch { /* child already exited */ }
      const graceful = await waitWithTimeout(exited, 5_000);
      if (graceful === null) {
        try { child.kill("SIGKILL"); } catch { /* child already exited */ }
        await waitWithTimeout(exited, 2_000);
      }
    }
    // Process exit does not guarantee EOF when a descendant inherited the pipe.
    const result = await captured.finish(1_000);
    const stdout = result.stdout;
    const stderr = result.stderr;
    if (capture) {
      if (stdout) writers.stdout(stdout);
      if (stderr) writers.stderr(stderr);
    }
    const output = capture ? stdout + "\n" + stderr : "";
    if (capture && !result.complete) {
      console.error("[test] captured output is incomplete; collected output is shown above.");
      if (exitCode === 0) exitCode = 1;
    }
    if (exitCode === null) {
      const report = timings.formatReport({ label: lane.label, timedOut: true });
      if (report) console.error(report);
      laneResult = { exitCode: 124, output };
      return laneResult;
    }
    if (interrupted === "SIGINT") {
      laneResult = { exitCode: 130, output };
      return laneResult;
    }
    if (interrupted === "SIGTERM") {
      laneResult = { exitCode: 143, output };
      return laneResult;
    }
    if (exitCode === 0) {
      summaryObserver.flush();
      const zeroFailure = zeroSelectionFailure(summaryObserver.snapshot(), lane.label, options);
      if (zeroFailure) {
        writers.stderr(`${zeroFailure}\n`);
        exitCode = 1;
      }
    }
    const elapsedMs = Date.now() - startedAt;
    const seconds = (elapsedMs / 1000).toFixed(1);
    console.warn(`[test] ${lane.label} finished in ${seconds}s (exit ${exitCode}).`);
    if (timings.snapshot().files.length >= 5 || elapsedMs >= 10_000) {
      const report = timings.formatReport({ label: lane.label, timedOut: false });
      if (report) console.warn(report);
    }
    laneResult = { exitCode, output };
    return laneResult;
  } finally {
    process.off("SIGINT", onInterrupt);
    process.off("SIGTERM", onTerminate);
    if (laneResult) {
      laneResult.exitCode = exitCodeAfterTempSweep(laneResult.exitCode, settleIsolatedTestRoot(isolated.root));
    } else {
      settleIsolatedTestRoot(isolated.root);
    }
  }
}

/**
 * `gui` is not a workspace of the root package and declares React only in `gui/package.json`, so a
 * root `bun install` never creates `gui/node_modules`. Twenty-six files under `tests/` import
 * modules from `gui/src`, which makes those tests fail on a fresh clone or worktree with
 * `Cannot find package 'react'` — reported as an "Unhandled error between tests" that names no
 * test, so the cause is not obvious from the output.
 *
 * `.github/workflows/ci.yml` already installs them explicitly for exactly this reason; the local
 * runner had no equivalent. Install on demand rather than fail, because the tests genuinely
 * require the dependency and `gui/node_modules` is a gitignored build artifact, not source.
 */
export function ensureGuiDependencies(io: {
  cwd?: string;
  exists?: (path: string) => boolean;
  install?: (guiDir: string) => { ok: boolean; detail: string };
  log?: (message: string) => void;
} = {}): { kind: "present" | "installed" | "absent" | "failed"; detail?: string } {
  const cwd = io.cwd ?? process.cwd();
  const exists = io.exists ?? existsSync;
  const log = io.log ?? (message => console.warn(message));
  const guiDir = join(cwd, "gui");
  if (!exists(join(guiDir, "package.json"))) return { kind: "absent" };
  if (exists(join(guiDir, "node_modules", "react", "package.json"))) return { kind: "present" };

  log("[test] gui dependencies are missing or incomplete; installing them so tests importing gui/src can resolve React.");
  const install = io.install ?? ((dir: string) => {
    const result = Bun.spawnSync(["bun", "install", "--frozen-lockfile"], {
      cwd: dir,
      stdout: "pipe",
      stderr: "pipe",
    });
    return {
      ok: result.exitCode === 0,
      detail: decodeOutput(result.stderr) || decodeOutput(result.stdout),
    };
  });
  const outcome = install(guiDir);
  if (outcome.ok) return { kind: "installed" };
  return { kind: "failed", detail: outcome.detail };
}

if (import.meta.main) {
  let testRunner: string;
  try { testRunner = getTestRunnerBun(); } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
  const requestedTests = process.argv.slice(2);
  try {
    validateRequestedTestArgs(requestedTests);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
  const guiDependencies = ensureGuiDependencies();
  if (guiDependencies.kind === "failed") {
    console.error(
      "[test] could not install gui/node_modules, which tests importing gui/src need to resolve React.\n"
      + "       Run it manually: cd gui && bun install --frozen-lockfile\n"
      + (guiDependencies.detail ? `       ${guiDependencies.detail.trim().split("\n").slice(-3).join("\n       ")}` : ""),
    );
    process.exitCode = 1;
  }
  let changedRun: ReturnType<typeof inspectChangedRun> = null;
  if (process.exitCode !== 1) {
    try {
      changedRun = inspectChangedRun(requestedTests);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  }
  if (process.exitCode !== 1) {
    if (changedRun) {
      console.warn(
        `[test] changed mode comparison ref: ${changedRun.comparisonRef}; merge base: ${changedRun.comparisonCommit}`,
      );
    }
    const runId = randomUUID();
    const lockPath = resolveWrappedTestRunLockPath({ env: process.env });
    const lock = await acquireTestRunLock({
      runId,
      lockPath,
      validatedRuntimePath: lockPath !== undefined,
      onWait: owner => console.warn(
        `[test] another Bun test run${owner ? ` (pid ${owner.pid})` : ""} holds the user lock; waiting. `
        + "Set EPX_TEST_NO_QUEUE=1 only for intentional overlap.",
      ),
      onAcquiredAfterWait: elapsedMs => console.warn(`[test] acquired the user lock after ${Math.round(elapsedMs / 1000)}s.`),
    });
    const startedAt = Date.now();
    try {
      const inheritedLock = process.platform === "win32" && lockPath && lock.owner
        ? { lockPath, ownerToken: lock.owner.token }
        : undefined;
      let exitCode = 0;
      let captured = "";
      const allowZeroSelection = Boolean(changedRun && changedRun.changedFiles.length === 0);
      for (const lane of resolveBunTestPlan(requestedTests, changedRun?.comparisonCommit)) {
        const result = await runTestLane(
          lane,
          runId,
          inheritedLock,
          Boolean(changedRun),
          undefined,
          testRunner,
          { allowZeroSelection },
        );
        captured += result.output;
        if (result.exitCode !== 0 && exitCode === 0) exitCode = result.exitCode;
        if ([124, 130, 143].includes(result.exitCode)) break;
      }
      if (exitCode === 0 && changedRun) {
        const selectionFailure = changedSelectionFailure(changedRun, captured);
        if (selectionFailure) {
          console.error(selectionFailure);
          exitCode = 1;
        }
      }
      const elapsedSeconds = Math.round((Date.now() - startedAt) / 1000);
      if (isFullSuiteRun(requestedTests) && elapsedSeconds > 600) {
        console.warn(
          `[test] the suite took ${elapsedSeconds}s; with --parallel=${DEFAULT_TEST_PARALLELISM} it should finish in a few minutes on an idle machine. `
          + "Check for another test runner, a busy CPU, or a test that started polling something real.",
        );
      }
      process.exitCode = exitCode;
    } finally {
      lock.release();
    }
  }
}
