import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join, posix, win32 } from "node:path";
import { pathToFileURL } from "node:url";
import * as serviceModule from "../../src/service";
import { saveConfig } from "../../src/config";
import { windowsEnvIndirectBatchValue } from "../../src/lib/win-paths";
import { assertServiceAuthEnvironment, assertServiceEnvironmentMatchesInstall, bakedServicePathsDiagnostic, confirmServiceServing, launchdListenPort, systemdListenPort, buildPlist, buildUnit, buildWindowsLauncherVbs, buildWindowsSchtasksCreateArgs, buildWindowsSchtasksCreateArgsForXml, buildWindowsServiceScript, buildWindowsTaskXml as buildWindowsTaskXmlProduction, buildWindowsTaskXmlDocument, deriveWindowsServiceDiagnostic, deriveWindowsServiceDiagnosticForCurrentUser, expectedLaunchdCommand, installFreshWindowsSchedulerSafely, installServiceSafely, launchctlLoadFailed, launchdJobMatchesPlist, normalizeServiceSubcommand, parseServiceArgs, parseServiceInstallState, planServiceCommand, prepareServiceInstall, probeServiceInstallation, readWindowsSchedulerXmlState, registerFreshWindowsSchedulerTask, removeNativeWindowsServiceForScheduler, repairService, reportServiceServing, resolveServiceListenPort, runLaunchctl, selectServiceSubcommand, SERVICE_INSTALL_HEALTH_MS, SERVICE_INSTALL_HEALTH_WINDOWS_MS, serviceInstallHealthMs, serviceLogPath, serviceStartableFromTray, serviceStatusReport, serviceRetryCommand, serviceStatusSummary, stableLauncherEntry, systemdNeedsDaemonReload, systemdServiceInstallCleanupOps, uninstallSystemd, windowsListenPort, winswListenPort, startLaunchd, windowsTaskRegistrationHealthy as windowsTaskRegistrationHealthyProduction } from "../../src/service";
import type { ServiceDiagnostic } from "../../src/service";
import { definitionCarriesCredential, resolvedProxyEnv, writeServiceApiTokenFile, writeServiceDefinitionFile } from "../../src/service";
import { buildWinswXml } from "../../src/lib/winsw";
import { CONFIG_OWNER_FILE, CONFIG_UNINSTALL_MANIFEST, recordOwnedConfigPath, removeOwnedConfigState } from "../../src/lib/config-ownership";
import { serviceApiTokenFilePath } from "../../src/lib/service-secrets";
import { WindowsSchtasksError } from "../../src/lib/windows-elevation";
import { resolveCurrentWindowsPrincipal, setWindowsPrincipalRunnerForTests } from "../../src/lib/windows-user-principal";
import { setAsyncIcaclsRunnerForTests, setIcaclsRunnerForTests } from "../../src/lib/windows-secret-acl";
import type { EpxConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { ALL_PART_A_FAILURES, partAResult, partBResult } from "../helpers/windows/windows-stop-caller-fixtures";
import { repoRoot } from "../helpers/repo-root";

const TEST_WINDOWS_TASK_SID = "S-1-5-21-111-222-333-1001";
// The synthetic SID above exists nowhere. On a real Windows host every saveConfig() in this
// file would hand it to a REAL icacls, which rejects the unknown principal (EICACLS) and
// fails the config write. Stub both runners so the SID stays a scheduler-XML fixture only.
const ICACLS_OK = { success: true, exitCode: 0, timedOut: false, stdout: "" };
setIcaclsRunnerForTests(() => ICACLS_OK);
setAsyncIcaclsRunnerForTests(async () => ICACLS_OK);
setWindowsPrincipalRunnerForTests(() => ({
  success: true,
  exitCode: 0,
  timedOut: false,
  stdout: `${TEST_WINDOWS_TASK_SID}\nMACHINE\\tester\n`,
}));
resolveCurrentWindowsPrincipal(1_000);
afterAll(() => {
  setWindowsPrincipalRunnerForTests(null);
  setIcaclsRunnerForTests(null);
  setAsyncIcaclsRunnerForTests(null);
});

const buildWindowsTaskXml = (...args: Parameters<typeof buildWindowsTaskXmlProduction>) =>
  buildWindowsTaskXmlProduction(args[0], args[1], args[2], args[3] ?? TEST_WINDOWS_TASK_SID);
const windowsTaskRegistrationHealthy = (...args: Parameters<typeof windowsTaskRegistrationHealthyProduction>) =>
  windowsTaskRegistrationHealthyProduction(args[0], args[1], args[2], args[3] === undefined ? TEST_WINDOWS_TASK_SID : args[3]);

/** The exact LogonTrigger block the builder emits for the default test SID (#4425). */
const LOGON_TRIGGER_BLOCK =
  `<LogonTrigger>\n      <Enabled>true</Enabled>\n      <UserId>${TEST_WINDOWS_TASK_SID}</UserId>\n    </LogonTrigger>`;

const TEST_DIR = join(import.meta.dir, ".tmp-service-test");
const previousEasyProxyHome = process.env.EASYPROXY_HOME;
const previousCodexHome = process.env.CODEX_HOME;
const previousApiAuthToken = process.env.EASYPROXY_API_AUTH_TOKEN;

afterEach(() => {
  if (previousEasyProxyHome === undefined) delete process.env.EASYPROXY_HOME;
  else process.env.EASYPROXY_HOME = previousEasyProxyHome;
  if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = previousCodexHome;
  if (previousApiAuthToken === undefined) delete process.env.EASYPROXY_API_AUTH_TOKEN;
  else process.env.EASYPROXY_API_AUTH_TOKEN = previousApiAuthToken;
  if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
});

const root = pathToFileURL(repoRoot() + "/");

async function readText(path: string): Promise<string> {
  return await Bun.file(new URL(path, root)).text();
}

function windowsBatchValue(value: string): string {
  return value
    .replace(/%/g, "%%")
    .replace(/"/g, "")
    .replace(/[\r\n]/g, "");
}

function pathVariants(path: string): string[] {
  const batchPath = windowsEnvIndirectBatchValue(path, windowsBatchValue);
  return [...new Set([
    path,
    path.replace(/\\/g, "\\\\"),
    batchPath,
    batchPath.replace(/\\/g, "\\\\"),
  ])];
}

function expectTextToContainPath(text: string, path: string): void {
  expect(pathVariants(path).some(candidate => text.includes(candidate))).toBe(true);
}

function expectTextNotToContainPath(text: string, path: string): void {
  expect(pathVariants(path).every(candidate => !text.includes(candidate))).toBe(true);
}

describe("service listen-port bake", () => {
  test("service ownership state paths stay pinned to the captured EasyProxy home", () => {
    const pinned = join(TEST_DIR, "pinned-easyproxy");
    process.env.EASYPROXY_HOME = join(TEST_DIR, "ambient-easyproxy");
    const paths = serviceModule.serviceStatePathsForEasyProxyHome(pinned);
    expect(paths[0]).toBe(join(pinned, "service-state.json"));
    expect(paths).not.toContain(join(process.env.EASYPROXY_HOME, "service-state.json"));
  });

  test("resolveServiceListenPort prefers override, then EPX_BAKE_PORT, then config", () => {
    process.env.EASYPROXY_HOME = TEST_DIR;
    mkdirSync(TEST_DIR, { recursive: true });
    saveConfig({ port: 10100, hostname: "127.0.0.1", defaultProvider: "openai", providers: {} } as EpxConfig);
    expect(resolveServiceListenPort(18765)).toBe(18765);
    const prev = process.env.EPX_BAKE_PORT;
    try {
      process.env.EPX_BAKE_PORT = "15555";
      expect(resolveServiceListenPort()).toBe(15555);
      delete process.env.EPX_BAKE_PORT;
      expect(resolveServiceListenPort()).toBe(10100);
      saveConfig({ port: 0, hostname: "127.0.0.1", defaultProvider: "openai", providers: {} } as EpxConfig);
      expect(resolveServiceListenPort()).toBe(10100);
    } finally {
      if (prev === undefined) delete process.env.EPX_BAKE_PORT;
      else process.env.EPX_BAKE_PORT = prev;
    }
  });

  test("Windows batch and launchd/systemd shell commands bake start --port", () => {
    process.env.EASYPROXY_HOME = TEST_DIR;
    mkdirSync(TEST_DIR, { recursive: true });
    saveConfig({ port: 13337, hostname: "127.0.0.1", defaultProvider: "openai", providers: {} } as EpxConfig);
    const script = buildWindowsServiceScript({ bun: "C:\\EasyProxy\\bun.exe", bunRuntimeSource: "bundled", cli: "C:\\EasyProxy\\cli.ts" });
    expect(script).toContain("start --port 13337");
    expect(buildPlist()).toContain("start --port 13337");
    expect(buildUnit()).toContain("start --port 13337");
  });
});

describe("systemd service unit", () => {
  test("stable launcher discovery skips invalid PATH candidates and keeps the lexical executable", () => {
    const first = join(TEST_DIR, "first");
    const second = join(TEST_DIR, "second");
    const probes: string[] = [];
    const result = stableLauncherEntry({
      // `state: null` is what keeps this a PATH-discovery test. The recorded install
      // launcher now wins over discovery (#4236 defect 1g), and the default reads the real
      // `~/.easyproxy/service-state.json` through the legacy fallback path, so leaving it
      // out would make this assert the developer's own install instead.
      state: null,
      env: { PATH: [first, second].join(delimiter) },
      isExecutableFile: candidate => {
        probes.push(candidate);
        return candidate === join(second, "epx");
      },
    });

    expect(probes).toEqual([join(first, "epx"), join(second, "epx")]);
    expect(result).toBe(join(second, "epx"));
  });

  test("stable launcher discovery requires a regular executable file", () => {
    if (process.platform === "win32") return;
    const root = mkdtempSync(join(tmpdir(), "epx-launcher-path-"));
    const directoryEntry = join(root, "directory-entry");
    const nonExecutableEntry = join(root, "non-executable-entry");
    const executableEntry = join(root, "executable-entry");
    for (const entry of [directoryEntry, nonExecutableEntry, executableEntry]) mkdirSync(entry);
    mkdirSync(join(directoryEntry, "epx"));
    writeFileSync(join(nonExecutableEntry, "epx"), "#!/bin/sh\nexit 0\n", { mode: 0o644 });
    writeFileSync(join(executableEntry, "epx"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    try {
      expect(stableLauncherEntry({
        state: null,
        env: { PATH: [directoryEntry, nonExecutableEntry, executableEntry].join(delimiter) },
      })).toBe(join(executableEntry, "epx"));
    } finally {
      removeTreeWithRetry(root);
    }
  });

  /**
   * #4236 defect 1g: `epx service repair` run from a context without `epx` on PATH — a
   * tray helper, `epx update`'s child, a cron/ssh session — resolved null here, rewrote a
   * working launcher-form plist into the version-pinned Bun + CLI pair, and then booted the
   * healthy job out to load it. The launcher the install already recorded is what launchd
   * is running, so repair must keep naming it.
   */
  test("a recorded launcher that still exists wins over an empty PATH", () => {
    const recorded = join(TEST_DIR, "recorded", "epx");
    const state = { version: 2, backend: "scheduler", launcherPath: recorded } as never;

    expect(stableLauncherEntry({
      state,
      env: { PATH: "" },
      isExecutableFile: candidate => candidate === recorded,
    })).toBe(recorded);

    // A recorded launcher that has disappeared falls through to discovery rather than
    // baking a path launchd cannot resolve.
    const discovered = join(TEST_DIR, "discovered", "epx");
    expect(stableLauncherEntry({
      state,
      env: { PATH: join(TEST_DIR, "discovered") },
      isExecutableFile: candidate => candidate === discovered,
    })).toBe(discovered);

    // A relative recorded value is refused for the same reason a bare `epx` is: launchd
    // would re-resolve it through PATH on every restart.
    expect(stableLauncherEntry({
      state: { version: 2, backend: "scheduler", launcherPath: "epx" } as never,
      env: { PATH: "" },
      isExecutableFile: () => true,
    })).toBe(null);
  });

  /**
   * Review nit 8. `stableLauncherEntry` is shared: `installSystemd` resolves it too, so
   * "the recorded launcher wins over a fresh PATH walk" is a LINUX change as well as a macOS
   * one. The unit keeps the `ExecStart` the install recorded instead of rewriting it to the
   * version-pinned Bun + CLI pair — the #2898 shape launcher mode exists to avoid — when a
   * repair runs from a context without `epx` on PATH.
   */
  test("a repair without epx on PATH keeps the recorded launcher in the systemd unit too", async () => {
    const recorded = join(TEST_DIR, "recorded-systemd", "epx");
    const launcher = stableLauncherEntry({
      state: { version: 2, backend: "scheduler", launcherPath: recorded } as never,
      env: { PATH: "" },
      isExecutableFile: candidate => candidate === recorded,
    });
    expect(launcher).toBe(recorded);

    const unit = buildUnit(resolvedProxyEnv(), { launcher });
    expectTextToContainPath(unit, recorded);
    // Launcher mode means the unit must NOT pin the package-local Bun + CLI pair.
    expect(unit).not.toContain("EPX_BUN_RUNTIME_PATH");

    // And the installer feeds exactly this resolver into exactly that builder, so the
    // preference above is the one Linux gets.
    const service = await readText("src/service/systemd.ts");
    const installSystemd = service.slice(
      service.indexOf("function installSystemd()"),
      service.indexOf("function startSystemd()"),
    );
    expect(installSystemd).toContain("const launcher = stableLauncherEntry();");
    expect(installSystemd).toContain("buildUnit(resolvedProxyEnv(), { launcher })");
  });

  test("bare service installs only when absent and otherwise selects no-admin repair", async () => {
    expect(normalizeServiceSubcommand()).toBe("install");
    // `restart` is NOT folded into `repair` any more (#4249). It shares the whole repair path
    // and diverges only in `repairService`, which kickstarts the macOS job that repair's
    // no-op deliberately leaves running — collapsing the verbs here made `epx service
    // restart` of a healthy service restart nothing.
    expect(normalizeServiceSubcommand("restart")).toBe("restart");
    expect(normalizeServiceSubcommand("start")).toBe("start");
    expect(normalizeServiceSubcommand("nope")).toBe("nope");

    const bare = parseServiceArgs([]);
    expect(selectServiceSubcommand(bare, { hasExplicitSubcommand: false, installed: false })).toBe("install");
    expect(selectServiceSubcommand(bare, { hasExplicitSubcommand: false, installed: true })).toBe("repair");
    expect(selectServiceSubcommand(parseServiceArgs(["install"]), {
      hasExplicitSubcommand: true,
      installed: true,
    })).toBe("install");
    expect(selectServiceSubcommand(parseServiceArgs(["--native"]), {
      hasExplicitSubcommand: false,
      installed: true,
    })).toBe("install");

    let probes = 0;
    const installed = planServiceCommand([], {
      probeInstallation: () => { probes += 1; return { state: "installed" }; },
    });
    expect(installed).toMatchObject({ ok: true, command: "repair" });
    expect(probes).toBe(1);

    const absent = planServiceCommand([], {
      probeInstallation: () => ({ state: "absent" }),
    });
    expect(absent).toMatchObject({ ok: true, command: "install" });

    const unknown = planServiceCommand([], {
      probeInstallation: () => ({ state: "unknown", detail: "query failed" }),
    });
    expect(unknown).toMatchObject({ ok: false });
    if (!unknown.ok) expect(unknown.message).toContain("Could not safely determine");

    probes = 0;
    const invalid = planServiceCommand(["--bogus"], {
      probeInstallation: () => { probes += 1; return { state: "installed" }; },
    });
    expect(invalid).toMatchObject({ ok: false, message: "Unknown service option: --bogus" });
    expect(probes).toBe(0);

    const explicitInstall = planServiceCommand(["install"], {
      probeInstallation: () => { probes += 1; return { state: "unknown" }; },
    });
    expect(explicitInstall).toMatchObject({ ok: true, command: "install" });
    expect(probes).toBe(0);

    // An explicit `restart` survives planning as itself, and like every explicit subcommand
    // it never probes for installation. A BARE invocation still chooses `repair`: it is an
    // idempotent "make it current", not a request to bounce a healthy hub.
    probes = 0;
    const explicitRestart = planServiceCommand(["restart"], {
      probeInstallation: () => { probes += 1; return { state: "installed" }; },
    });
    expect(explicitRestart).toMatchObject({ ok: true, command: "restart" });
    expect(probes).toBe(0);
    expect(selectServiceSubcommand(parseServiceArgs(["restart"]), {
      hasExplicitSubcommand: true,
      installed: true,
    })).toBe("restart");

    const service = await readText("src/service/cli.ts");
    const serviceCommand = service.slice(service.indexOf("export async function serviceCommand"));
    expect(serviceCommand).toContain("const plan = planServiceCommand(filteredArgs);");
    expect(serviceCommand).toContain("const { parsed, command } = plan;");
    expect(serviceCommand).toContain("switch (command)");
    // Both verbs enter the shared repair branch, which hands the distinction to
    // `repairService` rather than dispatching twice. Without the second half of the
    // condition, `restart` would fall through to the usage error.
    expect(serviceCommand).toContain('if (command === "repair" || command === "restart") {');
    expect(serviceCommand).toContain('const verb: ServiceRepairVerb = command === "restart" ? "restart" : "repair";');
    expect(serviceCommand).toContain("await repairService({ verb, supervisionLatch });");
  });

  test("Windows install presence distinguishes unknown queries from proven absence", () => {
    const present = probeServiceInstallation({
      platform: "win32",
      probeWindowsTask: () => ({ status: "present" }),
      nativeStatus: () => "unknown",
    });
    expect(present.state).toBe("installed");

    const absent = probeServiceInstallation({
      platform: "win32",
      probeWindowsTask: () => ({ status: "absent" }),
      nativeStatus: () => "nonexistent",
    });
    expect(absent.state).toBe("absent");

    const schedulerUnknown = probeServiceInstallation({
      platform: "win32",
      probeWindowsTask: () => ({ status: "unknown", detail: "localized query failure" }),
      nativeStatus: () => "nonexistent",
    });
    expect(schedulerUnknown).toMatchObject({ state: "unknown" });
    expect(schedulerUnknown.detail).toContain("localized query failure");

    const nativeUnknown = probeServiceInstallation({
      platform: "win32",
      probeWindowsTask: () => ({ status: "absent" }),
      nativeStatus: () => "unknown",
    });
    expect(nativeUnknown).toMatchObject({ state: "unknown" });
    expect(nativeUnknown.detail).toContain("WinSW status");
  });

  test("redirects service output through the ExecStart shell for legacy systemd", () => {
    const unit = buildUnit();

    expect(unit).toMatch(/ExecStart=.* start --port \d+ >> '[^'\n]*service\.log' 2>&1/);
    expect(unit).not.toContain("StandardOutput=");
    expect(unit).not.toContain("StandardError=");
  });

  test("bakes outbound proxy env into the unit so the service is not cut off from upstream (#2107)", () => {
    // systemd does not inherit the installing shell's environment, and ExecStart runs
    // /bin/sh -lc — which is dash on Ubuntu/WSL and reads .profile, not .bashrc. A user
    // whose proxy lives in the shell therefore gets a service that dials upstream direct,
    // the socket is reset, and the request surfaces as 502 Provider unreachable.
    //
    // The shell is passed in rather than assigned onto `process.env`. Mutating the real
    // environment here leaked `HTTP_PROXY` out of this file: Bun runs a `bun test a b`
    // invocation in ONE process, and the Lab sandbox calls `rejectProxyEnvironment()` on
    // the live `process.env`, so every Lab file that loaded afterwards died with
    // `harness_failure`. That was 73 failures on the unsharded macOS lane and zero when
    // the Lab suites ran alone.
    const proxyEnv = resolvedProxyEnv({
      HTTP_PROXY: "http://127.0.0.1:7890",
      HTTPS_PROXY: "http://127.0.0.1:7890",
      NO_PROXY: "localhost,127.0.0.1",
    });

    const unit = buildUnit(proxyEnv);
    expect(unit).toContain('Environment="HTTP_PROXY=http://127.0.0.1:7890"');
    expect(unit).toContain('Environment="HTTPS_PROXY=http://127.0.0.1:7890"');
    expect(unit).toContain("NO_PROXY=");
    // An unset key must not produce an empty assignment.
    expect(unit).not.toContain('Environment="ALL_PROXY="');

    const plist = buildPlist(proxyEnv);
    expect(plist).toContain("<key>HTTP_PROXY</key><string>http://127.0.0.1:7890</string>");
    expect(plist).not.toContain("<key>ALL_PROXY</key>");
  });

  test("omits proxy env entirely when the installing shell has none (#2107)", () => {
    const unit = buildUnit(resolvedProxyEnv({}));
    for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"]) {
      expect(unit).not.toContain(`${key}=`);
    }
  });

  test("lower-case shell spellings are baked under the canonical name (#2107)", () => {
    // curl-style tooling sets the lower-case pair; only the upper-case name is emitted so a
    // definition never carries two spellings of one setting.
    const unit = buildUnit(resolvedProxyEnv({ http_proxy: "http://127.0.0.1:7890" }));

    expect(unit).toContain('Environment="HTTP_PROXY=http://127.0.0.1:7890"');
    expect(unit).not.toContain("http_proxy=");
  });

  test("Claude first-party's own intercept URL is never baked; a plain loopback proxy is", () => {
    // A shell started by Claude Code inherits HTTPS_PROXY from ~/.claude/settings.json.
    const own = "http://easyproxy:tok@127.0.0.1:10200";
    expect(resolvedProxyEnv({ HTTPS_PROXY: own }, own)).toEqual([]);
    expect(resolvedProxyEnv({ HTTPS_PROXY: own, https_proxy: "http://127.0.0.1:7897" }, own))
      .toEqual([{ name: "HTTPS_PROXY", value: "http://127.0.0.1:7897" }]);
    expect(resolvedProxyEnv({ HTTPS_PROXY: "http://127.0.0.1:7897", HTTP_PROXY: "http://user:pw@127.0.0.1:7897" }))
      .toEqual([{ name: "HTTP_PROXY", value: "http://user:pw@127.0.0.1:7897" }, { name: "HTTPS_PROXY", value: "http://127.0.0.1:7897" }]);
    expect(resolvedProxyEnv({ HTTPS_PROXY: "http://easyproxy:corporate-password@127.0.0.1:8080" }, own))
      .toEqual([{ name: "HTTPS_PROXY", value: "http://easyproxy:corporate-password@127.0.0.1:8080" }]);
  });

  test("the Windows wrapper bakes proxy env the same way the unit and plist do (#2107)", () => {
    // This builder was the only one of the three with no proxy assertion, because the only way
    // to reach it was to assign process.env — the pattern that leaked HTTP_PROXY across files.
    const script = buildWindowsServiceScript(
      { bun: "C:\\EasyProxy\\bun.exe", bunRuntimeSource: "bundled", cli: "C:\\EasyProxy\\cli.ts" },
      10100,
      resolvedProxyEnv({ HTTP_PROXY: "http://127.0.0.1:7890", no_proxy: "localhost" }),
    );

    expect(script).toContain("HTTP_PROXY=http://127.0.0.1:7890");
    // Lower-case spellings are baked under the canonical name, never both.
    expect(script).toContain("NO_PROXY=localhost");
    expect(script).not.toContain("no_proxy=");
    expect(script).not.toContain("HTTPS_PROXY=");
  });


  test("service start checks for the systemd user unit before shelling out", async () => {
    const service = await readText("src/service/systemd.ts");
    const installSystemd = service.slice(service.indexOf("function installSystemd()"), service.indexOf("function startSystemd()"));
    const startSystemd = service.slice(service.indexOf("function startSystemd()"), service.indexOf("function stopSystemd()"));

    const unitCheckAt = startSystemd.indexOf("existsSync(unitPath())");
    const startAt = startSystemd.indexOf("systemctl --user start");
    expect(unitCheckAt).toBeGreaterThan(-1);
    expect(startAt).toBeGreaterThan(-1);
    expect(unitCheckAt).toBeLessThan(startAt);
    expect(startSystemd).toContain("epx service install");
    expect(startSystemd).toContain("process.exit(1)");

    // The write goes through writeServiceDefinitionFile so the unit lands 0600: it can carry a
    // proxy credential (#2107). What this test pins is the ORDER — write, then reload.
    const writeAt = installSystemd.indexOf("writeServiceDefinitionFile(unitPath(), buildUnit(");
    const reloadAt = installSystemd.indexOf("systemctl --user daemon-reload");
    const enableAt = installSystemd.indexOf("systemctl --user enable");
    const restartAt = installSystemd.indexOf("systemctl --user restart");
    expect(writeAt).toBeGreaterThan(-1);
    expect(writeAt).toBeLessThan(reloadAt);
    expect(reloadAt).toBeLessThan(enableAt);
    expect(enableAt).toBeLessThan(restartAt);
    expect(installSystemd).not.toContain("epx service install");
    expect(installSystemd).not.toContain("process.exit(1)");

    // #2898: the unit and the recorded install state must agree about WHAT is launched, so
    // the launcher is resolved once and handed to both. Resolving twice would let the
    // staleness check validate a path the unit does not run.
    const resolveAt = installSystemd.indexOf("stableLauncherEntry()");
    expect(resolveAt).toBeGreaterThan(-1);
    expect(resolveAt).toBeLessThan(writeAt);
    expect(installSystemd).toContain("writeServiceInstallState(\"scheduler\", launcher)");
    expect(installSystemd.match(/stableLauncherEntry\(\)/g)).toHaveLength(1);
  });
});

describe("service install auth preflight", () => {
  /**
   * #4236. The preflight used to DEMAND EASYPROXY_API_AUTH_TOKEN here, which is what taught an
   * operator to export the ADMIN token to make `install` proceed -- and then `repair` demanded it
   * again. Nobody should have to export a token by hand to run a hub, so install provisions one.
   */
  test("a non-loopback install no longer demands the env token", () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    delete process.env.EASYPROXY_API_AUTH_TOKEN;
    saveConfig({
      port: 10100,
      hostname: "0.0.0.0",
      providers: { openai: { adapter: "openai-chat", baseUrl: "https://api.example.test/v1" } },
      defaultProvider: "openai",
    } as EpxConfig);

    expect(() => assertServiceAuthEnvironment()).not.toThrow();
  });

  test("provisioning generates an owner-only token, then reuses it on repair and reinstall", () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    delete process.env.EASYPROXY_API_AUTH_TOKEN;
    saveConfig({
      port: 10100,
      hostname: "0.0.0.0",
      providers: { openai: { adapter: "openai-chat", baseUrl: "https://api.example.test/v1" } },
      defaultProvider: "openai",
    } as EpxConfig);

    const first = writeServiceApiTokenFile();
    expect(first).toEqual({ path: serviceApiTokenFilePath(), origin: "generated" });
    const token = readFileSync(serviceApiTokenFilePath(), "utf8").trim();
    // 32 random bytes, hex.
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    if (process.platform !== "win32") {
      expect(statSync(serviceApiTokenFilePath()).mode & 0o777).toBe(0o600);
    }

    // Repair/reinstall must be idempotent: regenerating would silently invalidate every
    // client key exchange already performed against the old value.
    expect(writeServiceApiTokenFile()).toEqual({ path: serviceApiTokenFilePath(), origin: "file" });
    expect(readFileSync(serviceApiTokenFilePath(), "utf8").trim()).toBe(token);
    expect(() => assertServiceAuthEnvironment()).not.toThrow();
  });

  test("an env token still wins, and a loopback install generates nothing", () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    process.env.EASYPROXY_API_AUTH_TOKEN = "operator-chosen-data-key";
    saveConfig({
      port: 10100,
      hostname: "0.0.0.0",
      providers: { openai: { adapter: "openai-chat", baseUrl: "https://api.example.test/v1" } },
      defaultProvider: "openai",
    } as EpxConfig);
    expect(writeServiceApiTokenFile()).toEqual({ path: serviceApiTokenFilePath(), origin: "env" });
    expect(readFileSync(serviceApiTokenFilePath(), "utf8").trim()).toBe("operator-chosen-data-key");

    // Loopback needs no data-plane credential, and on a machine connected to a hub the same
    // file holds that hub's issued client key: a local install must not invent or clobber one.
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    delete process.env.EASYPROXY_API_AUTH_TOKEN;
    saveConfig({
      port: 10100,
      hostname: "127.0.0.1",
      providers: { openai: { adapter: "openai-chat", baseUrl: "https://api.example.test/v1" } },
      defaultProvider: "openai",
    } as EpxConfig);
    expect(writeServiceApiTokenFile()).toBeNull();
    expect(existsSync(serviceApiTokenFilePath())).toBe(false);
  });

  test("an unusable token file is reported by the preflight instead of failing mid-install", () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    delete process.env.EASYPROXY_API_AUTH_TOKEN;
    saveConfig({
      port: 10100,
      hostname: "0.0.0.0",
      providers: { openai: { adapter: "openai-chat", baseUrl: "https://api.example.test/v1" } },
      defaultProvider: "openai",
    } as EpxConfig);
    writeFileSync(serviceApiTokenFilePath(), "\n", "utf8");

    expect(() => assertServiceAuthEnvironment()).toThrow(/cannot be used/);
    expect(() => assertServiceAuthEnvironment()).toThrow(/epx service/);
    expect(() => writeServiceApiTokenFile()).toThrow(/empty/);
  });

  test("the admin-token refusal tells the operator to unset, not to invent a key", () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    process.env.EASYPROXY_API_AUTH_TOKEN = `epx_admin_${"f".repeat(40)}`;
    saveConfig({
      port: 10100,
      hostname: "0.0.0.0",
      providers: { openai: { adapter: "openai-chat", baseUrl: "https://api.example.test/v1" } },
      defaultProvider: "openai",
    } as EpxConfig);

    expect(() => assertServiceAuthEnvironment()).toThrow(/unset EASYPROXY_API_AUTH_TOKEN/);
    expect(() => assertServiceAuthEnvironment()).toThrow(/provisions/);
    // The chokepoint refuses it too, so no caller can write the broken state (#2696).
    expect(() => writeServiceApiTokenFile()).toThrow(/management \(admin\) token/);
    expect(existsSync(serviceApiTokenFilePath())).toBe(false);
  });

  test("a reused token file that holds the ADMIN token is refused, not silently accepted", () => {
    // The incident shape, and the gap the first round left: the `origin: "file"` branch never
    // re-checked the collision, so a hand-pasted admin token on disk was reused, `epx status`
    // said `present (file)`, and the hub crash-looped at boot with nothing naming the cause.
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    delete process.env.EASYPROXY_API_AUTH_TOKEN;
    saveConfig({
      port: 10100,
      hostname: "0.0.0.0",
      providers: { openai: { adapter: "openai-chat", baseUrl: "https://api.example.test/v1" } },
      defaultProvider: "openai",
    } as EpxConfig);
    const admin = `epx_admin_${"f".repeat(43)}`;
    writeFileSync(serviceApiTokenFilePath(), `${admin}\n`, "utf8");

    // Install/repair stops at the preflight, where the operator can still act.
    expect(() => assertServiceAuthEnvironment()).toThrow(/management \(admin\) token/);
    expect(() => assertServiceAuthEnvironment()).toThrow(/epx service repair/);
    // `unset` is the WRONG remedy here: nothing is exported. Deleting the file is.
    expect(() => assertServiceAuthEnvironment()).not.toThrow(/unset EASYPROXY_API_AUTH_TOKEN/);
    // And the writer is still the last line of defence, whichever caller got there.
    expect(() => writeServiceApiTokenFile()).toThrow(/not a data-plane token/);
    // Refusing must not mutate the file; the operator deletes it deliberately.
    expect(readFileSync(serviceApiTokenFilePath(), "utf8").trim()).toBe(admin);

    // And a LOOPBACK install is refused too: `buildServiceShellCommand` cats the file into
    // EASYPROXY_API_AUTH_TOKEN whenever it exists, whatever the hostname, so the management
    // plane is fenced closed at boot there as well.
    saveConfig({
      port: 10100,
      hostname: "127.0.0.1",
      providers: { openai: { adapter: "openai-chat", baseUrl: "https://api.example.test/v1" } },
      defaultProvider: "openai",
    } as EpxConfig);
    expect(() => assertServiceAuthEnvironment()).toThrow(/management \(admin\) token/);
  });

  test("reusing an existing token file makes 'owner-only' true rather than assumed", () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    delete process.env.EASYPROXY_API_AUTH_TOKEN;
    saveConfig({
      port: 10100,
      hostname: "0.0.0.0",
      providers: { openai: { adapter: "openai-chat", baseUrl: "https://api.example.test/v1" } },
      defaultProvider: "openai",
    } as EpxConfig);
    // `readServiceApiTokenState` accepts any bounded regular file, so a reused token can be
    // world-readable -- and `epx status` calls that path "owner-only".
    writeFileSync(serviceApiTokenFilePath(), `${"c".repeat(64)}\n`, { encoding: "utf8", mode: 0o644 });
    if (process.platform !== "win32") chmodSync(serviceApiTokenFilePath(), 0o644);

    expect(writeServiceApiTokenFile()).toEqual({ path: serviceApiTokenFilePath(), origin: "file" });
    expect(readFileSync(serviceApiTokenFilePath(), "utf8").trim()).toBe("c".repeat(64));
    if (process.platform !== "win32") {
      expect(statSync(serviceApiTokenFilePath()).mode & 0o777).toBe(0o600);
    }
  });

  test("allows non-loopback service install when the API token is in the service environment", () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    process.env.EASYPROXY_API_AUTH_TOKEN = "local-secret";
    saveConfig({
      port: 10100,
      hostname: "0.0.0.0",
      providers: { openai: { adapter: "openai-chat", baseUrl: "https://api.example.test/v1" } },
      defaultProvider: "openai",
    } as EpxConfig);

    expect(() => assertServiceAuthEnvironment()).not.toThrow();
  });

  test("hub-mode launchd and systemd installs reuse the protected data-token file", () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    process.env.EASYPROXY_API_AUTH_TOKEN = "phase5-data-secret";
    saveConfig({
      port: 10100,
      hostname: "0.0.0.0",
      runtimeRole: "hub",
      hub: {
        managementPublicOrigin: "https://hub.example.test",
        managementIngress: { enabled: true, port: 10101 },
      },
      providers: { openai: { adapter: "openai-chat", baseUrl: "https://api.example.test/v1" } },
      defaultProvider: "openai",
    } as EpxConfig);

    expect(() => assertServiceAuthEnvironment()).not.toThrow();
    for (const definition of [buildUnit(), buildPlist()]) {
      expectTextToContainPath(definition, serviceApiTokenFilePath());
      expect(definition).not.toContain("phase5-data-secret");
    }
  });

  test("rejects restore operations from a different CODEX_HOME than service install", () => {
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
    process.env.CODEX_HOME = "/tmp/current-codex-home";
    writeFileSync(join(TEST_DIR, "service-state.json"), JSON.stringify({
      version: 1,
      codexHome: "/tmp/installed-codex-home",
      easyproxyHome: TEST_DIR,
    }) + "\n");

    expect(() => assertServiceEnvironmentMatchesInstall()).toThrow("Service was installed with CODEX_HOME");
  });
});

describe("Windows service task", () => {
  test("builds schtasks create args from XML instead of runtime flags", () => {
    const script = "C:\\Users\\a&b\\.easyproxy\\easyproxy-service.cmd";
    const args = buildWindowsSchtasksCreateArgs(script);

    expect(args).toContain("/create");
    expect(args).toContain("/xml");
    expect(args[args.indexOf("/xml") + 1]).toBe(`${script}.xml`);
    expect(args).not.toContain("/tr");
    expect(args).not.toContain("/sc");
    expect(args).not.toContain("/du");
    expect(buildWindowsSchtasksCreateArgsForXml("recovery.xml", false)).not.toContain("/f");
    expect(args).not.toContain("/rl");
    expect(args).not.toContain("highest");
    expect(args.join(" ")).toContain("a&b");
  });

  test("builds service-like Task Scheduler XML settings", () => {
    const script = "C:\\Users\\a&b\\.easyproxy\\easyproxy-service.cmd";
    const launcher = "C:\\Users\\a&b\\.easyproxy\\easyproxy-service-launcher.vbs";
    const xml = buildWindowsTaskXml(script, launcher);

    expect(xml).toContain('<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">');
    expect(xml).toContain("<LogonTrigger>");
    expect(xml).toContain("<RunLevel>LeastPrivilege</RunLevel>");
    expect(xml).toContain("<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>");
    expect(xml).toContain("<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>");
    expect(xml).toContain("<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>");
    expect(xml).toContain("<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>");
    expect(xml).toContain("<Priority>4</Priority>");
    expect(xml).toContain("<RestartOnFailure>");
    expect(xml).toContain("<Interval>PT1M</Interval>");
    expect(xml).toContain("<Count>3</Count>");
    // The action is wscript running the hidden VBS launcher, never the console batch directly.
    expect(xml).toMatch(/<Command>.*wscript\.exe<\/Command>/);
    expect(xml).toContain('<Arguments>/b /nologo &quot;C:\\Users\\a&amp;b\\.easyproxy\\easyproxy-service-launcher.vbs&quot;</Arguments>');
    expect(xml).not.toContain("<Command>C:\\Users\\a&amp;b\\.easyproxy\\easyproxy-service.cmd</Command>");
  });

  /**
   * The task runs under InteractiveToken, so Windows kills the proxy with the interactive
   * session and the wrapper records exit code 1073807364 (STATUS_CONTROL_C_EXIT). With a lone
   * LogonTrigger there was no way back before the next interactive logon, so signing out of a
   * Remote Desktop session left the proxy down — observed gaps of up to ~60 hours in the
   * wrapper log. These triggers do not prevent the kill; they make it recoverable on connect.
   */
  test("registers session-reconnect triggers so a disconnected session can restart the proxy", () => {
    const xml = buildWindowsTaskXml("s.cmd", "l.vbs");
    const triggers = /<Triggers>([\s\S]*?)<\/Triggers>/i.exec(xml)?.[1] ?? "";
    // Logon recovery is kept; the session triggers are additive.
    expect(triggers).toContain("<LogonTrigger>");
    for (const stateChange of ["RemoteConnect", "SessionUnlock", "ConsoleConnect"]) {
      expect(triggers).toContain(`<StateChange>${stateChange}</StateChange>`);
    }
    // Re-entry is safe only because a live proxy is not started twice.
    expect(xml).toContain("<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>");
  });

  test("a task registered without session-reconnect triggers reads as unhealthy", () => {
    const wscript = "C:\\Windows\\System32\\wscript.exe";
    const launcher = "C:\\Users\\Test\\.easyproxy\\service-launcher.vbs";
    const xml = buildWindowsTaskXml("ignored.cmd", launcher).replace(/<Command>.*?<\/Command>/, `<Command>${wscript}</Command>`);
    expect(windowsTaskRegistrationHealthy(xml, wscript, launcher)).toBe(true);

    // A task left over from an older install must be repaired, not accepted as-is.
    const legacy = xml.replace(/<SessionStateChangeTrigger>[\s\S]*?<\/SessionStateChangeTrigger>\s*/gi, "");
    expect(legacy).not.toContain("SessionStateChangeTrigger");
    expect(windowsTaskRegistrationHealthy(legacy, wscript, launcher)).toBe(false);

    // Present but disabled is not recovery either, and the Enabled/StateChange pair must be
    // matched within ONE element rather than found in two unrelated ones.
    const disabled = xml.replace(
      /<SessionStateChangeTrigger>(?:(?!<\/SessionStateChangeTrigger>)[\s\S])*?<StateChange>RemoteConnect<\/StateChange>[\s\S]*?<\/SessionStateChangeTrigger>/i,
      "<SessionStateChangeTrigger><Enabled>false</Enabled><StateChange>RemoteConnect</StateChange></SessionStateChangeTrigger>",
    );
    expect(disabled).toContain("<StateChange>RemoteConnect</StateChange>");
    expect(disabled).toContain("<Enabled>false</Enabled>");
    expect(windowsTaskRegistrationHealthy(disabled, wscript, launcher)).toBe(false);
  });

  /**
   * #3064: `schtasks /query /xml` converts the document through the console code
   * page before the bytes exist, so a profile named outside that page comes back
   * with substitution characters. An exact comparison rejected a registration this
   * process had just created correctly, and `epx service install` rolled it back.
   *
   * The tolerance has to stay narrow enough that a MANGLED path still cannot match
   * a DIFFERENT account's path. A wildcard as wide as `[^\\/]*` leaves a fully
   * non-ASCII segment with no anchors at all, so `...\\김병준\\...` would match
   * `...\\Admin\\...` and this process would adopt another account's task.
   */
  describe("a scheduler path the console code page could not carry", () => {
    const wscript = "C:\\Windows\\System32\\wscript.exe";
    const launcher = "C:\\Users\\김병준\\.easyproxy\\service-launcher.vbs";
    const healthy = (reportedLauncher: string, expectedLauncher = launcher) =>
      windowsTaskRegistrationHealthy(
        buildWindowsTaskXml("ignored.cmd", reportedLauncher)
          .replace(/<Command>.*?<\/Command>/, `<Command>${wscript}</Command>`),
        wscript,
        expectedLauncher,
      );

    test.each([
      ["question marks, one per character", "C:\\Users\\???\\.easyproxy\\service-launcher.vbs"],
      ["a single replacement character", "C:\\Users\\\uFFFD\\.easyproxy\\service-launcher.vbs"],
    ])("accepts a registration whose profile came back as %s", (_label, reported) => {
      expect(healthy(reported)).toBe(true);
    });

    // The reason the tolerance is a substitution class and not a wildcard.
    test("rejects another account's path that is merely the same shape", () => {
      expect(healthy("C:\\Users\\Admin\\.easyproxy\\service-launcher.vbs")).toBe(false);
    });

    test("rejects a path whose ASCII structure differs", () => {
      expect(healthy("C:\\Users\\???\\.easyproxy\\other-launcher.vbs")).toBe(false);
      expect(healthy("D:\\Users\\???\\.easyproxy\\service-launcher.vbs")).toBe(false);
    });

    // An expectation with nothing unrepresentable in it has nothing to forgive.
    test("does not forgive substitutions when the expected path is pure ASCII", () => {
      const ascii = "C:\\Users\\Test\\.easyproxy\\service-launcher.vbs";
      expect(healthy("C:\\Users\\???\\.easyproxy\\service-launcher.vbs", ascii)).toBe(false);
    });
  });

  /**
   * `UserId` is optional in the schema, and omitting it makes a SessionStateChangeTrigger fire
   * for any account's session change. Scope it to the installing account when that account is
   * known. The builder is synchronous and cannot force an account lookup, so an unknown
   * account degrades every trigger to the unscoped form — still better than having no
   * recovery trigger at all, and the position `LogonTrigger` was in before #4425.
   */
  test("scopes session-recovery triggers to the installing account when it is known", () => {
    const scoped = buildWindowsTaskXml("s.cmd", "l.vbs", undefined, "MACHINE\\installer");
    const elements = scoped.match(/<SessionStateChangeTrigger>[\s\S]*?<\/SessionStateChangeTrigger>/gi) ?? [];
    expect(elements).toHaveLength(3);
    for (const element of elements) expect(element).toContain("<UserId>MACHINE\\installer</UserId>");

    // Unknown account: unscoped rather than absent. Passed explicitly because the parameter
    // defaults to a process-cached identity that other tests in this file may have populated.
    const unscoped = buildWindowsTaskXml("s.cmd", "l.vbs", undefined, "");
    expect(unscoped).toContain("<StateChange>RemoteConnect</StateChange>");
    expect(unscoped).not.toContain("<UserId>");
  });

  /**
   * sessionStateChangeTriggerType orders its children as optional `UserId`, optional `Delay`,
   * then required `StateChange`. Keep the generated document in schema order even though
   * some Windows builds accept and normalize the reversed form; a local string validator
   * alone cannot prove that a document is portable across Task Scheduler implementations.
   */
  test("emits UserId before StateChange so a scoped task passes schema validation", () => {
    const scoped = buildWindowsTaskXml("s.cmd", "l.vbs", undefined, "MACHINE\\installer");
    const elements = scoped.match(/<SessionStateChangeTrigger>[\s\S]*?<\/SessionStateChangeTrigger>/gi) ?? [];
    expect(elements).toHaveLength(3);
    for (const element of elements) {
      const userIdAt = element.indexOf("<UserId>");
      const stateChangeAt = element.indexOf("<StateChange>");
      expect(userIdAt).toBeGreaterThan(-1);
      expect(stateChangeAt).toBeGreaterThan(-1);
      expect(userIdAt).toBeLessThan(stateChangeAt);
    }
  });

  /**
   * #4425: an unscoped LogonTrigger means "any user's logon", which a non-elevated user may
   * not register — schtasks /create answers "Access is denied" even though the task design
   * (InteractiveToken + LeastPrivilege) needs no elevation, and the old diagnostic then
   * misread that denial as a privilege problem. The logon trigger consumes the same
   * scoped-user element as its sibling session triggers, and logonTriggerType orders
   * Enabled before UserId.
   */
  test("scopes the logon trigger to the installing account so a non-elevated create succeeds", () => {
    const scoped = buildWindowsTaskXml("s.cmd", "l.vbs", undefined, "MACHINE\\installer");
    const logon = /<LogonTrigger>[\s\S]*?<\/LogonTrigger>/i.exec(scoped)?.[0] ?? "";
    expect(logon).toContain("<Enabled>true</Enabled>");
    expect(logon).toContain("<UserId>MACHINE\\installer</UserId>");
    expect(logon.indexOf("<Enabled>")).toBeLessThan(logon.indexOf("<UserId>"));

    // Unknown account: unscoped rather than absent — the pre-#4425 shape, which only an
    // elevated shell can register. Production always resolves a SID before staging.
    const unscoped = buildWindowsTaskXml("s.cmd", "l.vbs", undefined, "");
    const unscopedLogon = /<LogonTrigger>[\s\S]*?<\/LogonTrigger>/i.exec(unscoped)?.[0] ?? "";
    expect(unscopedLogon).toContain("<Enabled>true</Enabled>");
    expect(unscopedLogon).not.toContain("<UserId>");
  });

  test("accepts an explicit session scope only for the known matching identity", () => {
    const wscript = "C:\\Windows\\System32\\wscript.exe";
    const launcher = "C:\\Users\\Test\\.easyproxy\\service-launcher.vbs";
    const scoped = buildWindowsTaskXml("ignored.cmd", launcher, undefined, "MACHINE\\installer")
      .replace(/<Command>.*?<\/Command>/, `<Command>${wscript}</Command>`);
    const foreign = scoped.replaceAll("MACHINE\\installer", "OTHER\\account");
    const unscoped = buildWindowsTaskXml("ignored.cmd", launcher, undefined, "")
      .replace(/<Command>.*?<\/Command>/, `<Command>${wscript}</Command>`);

    expect(windowsTaskRegistrationHealthy(scoped, wscript, launcher, null)).toBe(false);
    expect(windowsTaskRegistrationHealthy(scoped, wscript, launcher, "MACHINE\\installer")).toBe(true);
    expect(windowsTaskRegistrationHealthy(foreign, wscript, launcher, "MACHINE\\installer")).toBe(false);
    expect(windowsTaskRegistrationHealthy(unscoped, wscript, launcher, null)).toBe(false);
  });

  test("never code-page-folds an explicit session identity", () => {
    const wscript = "C:\\Windows\\System32\\wscript.exe";
    const launcher = "C:\\Users\\Test\\.easyproxy\\service-launcher.vbs";
    const expected = "MACHINE\\김병준";
    const scoped = buildWindowsTaskXml("ignored.cmd", launcher, undefined, expected)
      .replace(/<Command>.*?<\/Command>/, `<Command>${wscript}</Command>`);
    const mangled = scoped.replaceAll(expected, "MACHINE\\???");

    expect(windowsTaskRegistrationHealthy(scoped, wscript, launcher, expected)).toBe(true);
    expect(windowsTaskRegistrationHealthy(mangled, wscript, launcher, expected)).toBe(false);
  });

  test("validates the registered scheduler action, trigger, principal, and settings", () => {
    // Guard first: a prefixed <t:UserId> is a real scope the unprefixed element counter cannot
    // see. Treating it as ABSENT would accept a task bound to somebody else's session as
    // healthy, and repair would then leave that foreign scope in place.
    const guardWscript = "C:\\Windows\\System32\\wscript.exe";
    const guardLauncher = "C:\\Users\\Test\\.easyproxy\\service-launcher.vbs";
    const guardXml = buildWindowsTaskXml("ignored.cmd", guardLauncher, undefined, TEST_WINDOWS_TASK_SID)
      .replace(/<Command>.*?<\/Command>/, `<Command>${guardWscript}</Command>`);
    expect(windowsTaskRegistrationHealthy(guardXml, guardWscript, guardLauncher)).toBe(true);
    const foreignPrefixed = guardXml.replace(
      /(<SessionStateChangeTrigger>\s*<Enabled>true<\/Enabled>)/i,
      "$1\n      <t:UserId>OTHER\\\\account</t:UserId>",
    );
    expect(foreignPrefixed).toContain("<t:UserId>");
    expect(windowsTaskRegistrationHealthy(foreignPrefixed, guardWscript, guardLauncher)).toBe(false);

    const scoped = buildWindowsTaskXml("ignored.cmd", guardLauncher, undefined, "MACHINE\\installer")
      .replace(/<Command>.*?<\/Command>/, `<Command>${guardWscript}</Command>`);
    const duplicateScope = scoped.replace(
      "<UserId>MACHINE\\installer</UserId>\n      <StateChange>",
      "<UserId>MACHINE\\installer</UserId><UserId>MACHINE\\installer</UserId>\n      <StateChange>",
    );
    const emptyScope = scoped.replace(
      "<UserId>MACHINE\\installer</UserId>\n      <StateChange>",
      "<UserId></UserId>\n      <StateChange>",
    );
    expect(windowsTaskRegistrationHealthy(duplicateScope, guardWscript, guardLauncher, "MACHINE\\installer")).toBe(false);
    expect(windowsTaskRegistrationHealthy(emptyScope, guardWscript, guardLauncher, "MACHINE\\installer")).toBe(false);

    const wscript = "C:\\Windows\\System32\\wscript.exe";
    const launcher = "C:\\Users\\Test\\.easyproxy\\service-launcher.vbs";
    const xml = buildWindowsTaskXml("ignored.cmd", launcher).replace(/<Command>.*?<\/Command>/, `<Command>${wscript}</Command>`);
    expect(windowsTaskRegistrationHealthy(xml, wscript, launcher)).toBe(true);
    for (const mutated of [
      xml.replace("<LogonTrigger>", "<BootTrigger>"),
      xml.replace("InteractiveToken", "Password"),
      xml.replace("LeastPrivilege", "InvalidLevel"),
      xml.replace("IgnoreNew", "Parallel"),
      xml.replace(wscript, "C:\\Windows\\System32\\cmd.exe"),
      xml.replace(launcher, "C:\\Temp\\foreign.vbs"),
    ]) expect(windowsTaskRegistrationHealthy(mutated, wscript, launcher)).toBe(false);
  });

  // --- #432: Task Scheduler omits schema defaults when exporting ---------------

  test("accepts canonicalized scheduler XML with omitted defaults", () => {
    const wscript = "C:\\Windows\\System32\\wscript.exe";
    const launcher = "C:\\Users\\Test\\.easyproxy\\service-launcher.vbs";
    const xml = buildWindowsTaskXml("ignored.cmd", launcher)
      .replace(/<Command>.*?<\/Command>/, `<Command>${wscript}</Command>`);
    // Windows drops elements equal to their schema default when it exports a task:
    // Trigger/Settings Enabled default to true and RunLevel defaults to LeastPrivilege.
    const canonical = xml
      .replace(LOGON_TRIGGER_BLOCK, `<LogonTrigger><UserId>${TEST_WINDOWS_TASK_SID}</UserId></LogonTrigger>`)
      .replace("    <RunLevel>LeastPrivilege</RunLevel>\n", "")
      .replace("    <Enabled>true</Enabled>\n    <Hidden>", "    <Hidden>");
    expect(canonical).toContain(`<LogonTrigger><UserId>${TEST_WINDOWS_TASK_SID}</UserId></LogonTrigger>`);
    expect(canonical).not.toContain("RunLevel");

    expect(windowsTaskRegistrationHealthy(canonical, wscript, launcher)).toBe(true);
    expect(readWindowsSchedulerXmlState(canonical, wscript, launcher, TEST_WINDOWS_TASK_SID)).toMatchObject({
      installed: true,
      enabled: true,
      registrationHealthy: true,
    });
  });

  // --- #608: Task Scheduler canonicalizes escaped text when exporting ---------

  test("accepts an export whose Arguments quotes were canonicalized", () => {
    const wscript = "C:\\Windows\\System32\\wscript.exe";
    const launcher = "C:\\Users\\Test\\.easyproxy\\service-launcher.vbs";
    const xml = buildWindowsTaskXml("ignored.cmd", launcher)
      .replace(/<Command>.*?<\/Command>/, `<Command>${wscript}</Command>`);
    // We write `&quot;`; Task Scheduler hands the same value back with literal
    // quotes. Comparing encodings made a healthy task read as permanently stale.
    const canonical = xml.replace(
      `<Arguments>/b /nologo &quot;${launcher}&quot;</Arguments>`,
      `<Arguments>/b /nologo "${launcher}"</Arguments>`,
    );
    expect(canonical).toContain(`<Arguments>/b /nologo "${launcher}"</Arguments>`);
    expect(windowsTaskRegistrationHealthy(canonical, wscript, launcher)).toBe(true);
    // The escaped form we emit must keep working too.
    expect(windowsTaskRegistrationHealthy(xml, wscript, launcher)).toBe(true);
  });

  test("accepts a canonicalized export whose launcher path contains an ampersand", () => {
    const wscript = "C:\\Windows\\System32\\wscript.exe";
    const launcher = "C:\\Users\\a&b\\.easyproxy\\service-launcher.vbs";
    const xml = buildWindowsTaskXml("ignored.cmd", launcher)
      .replace(/<Command>.*?<\/Command>/, `<Command>${wscript}</Command>`);
    // `&` stays `&amp;` (it must, or the XML is malformed); only the quotes flip.
    const canonical = xml.replace(
      "<Arguments>/b /nologo &quot;C:\\Users\\a&amp;b\\.easyproxy\\service-launcher.vbs&quot;</Arguments>",
      "<Arguments>/b /nologo \"C:\\Users\\a&amp;b\\.easyproxy\\service-launcher.vbs\"</Arguments>",
    );
    expect(windowsTaskRegistrationHealthy(canonical, wscript, launcher)).toBe(true);
  });

  test("the canonicalization tolerance does not weaken the launcher check", () => {
    const wscript = "C:\\Windows\\System32\\wscript.exe";
    const launcher = "C:\\Users\\Test\\.easyproxy\\service-launcher.vbs";
    const xml = buildWindowsTaskXml("ignored.cmd", launcher)
      .replace(/<Command>.*?<\/Command>/, `<Command>${wscript}</Command>`);
    const canonicalArgs = `<Arguments>/b /nologo "${launcher}"</Arguments>`;
    const canonical = xml.replace(
      `<Arguments>/b /nologo &quot;${launcher}&quot;</Arguments>`,
      canonicalArgs,
    );

    for (const [reason, mutated] of [
      // A foreign launcher must still be refused in the canonical shape.
      ["foreign launcher", canonical.replace(launcher, "C:\\Temp\\foreign.vbs")],
      // A foreign interpreter, likewise.
      ["foreign command", canonical.replace(wscript, "C:\\Windows\\System32\\cmd.exe")],
      // Decoding twice would accept this; we decode once.
      ["double-encoded quotes", xml.replace(
        `<Arguments>/b /nologo &quot;${launcher}&quot;</Arguments>`,
        `<Arguments>/b /nologo &amp;quot;${launcher}&amp;quot;</Arguments>`,
      )],
      // Absence is not a schema default here — it means nothing runs.
      ["missing Arguments", canonical.replace(canonicalArgs, "")],
      // Two elements make "which one runs?" ambiguous.
      ["duplicate Arguments", canonical.replace(canonicalArgs, `${canonicalArgs}${canonicalArgs}`)],
      // A namespace-prefixed element must not read as absent.
      ["prefixed Arguments", canonical.replace("<Arguments>", "<t:Arguments>").replace("</Arguments>", "</t:Arguments>")],
    ] as const) {
      expect(windowsTaskRegistrationHealthy(mutated, wscript, launcher), reason).toBe(false);
    }
  });

  test("accepts elevated-create rewrites (HighestAvailable, path casing, raw quotes)", () => {
    const wscript = "C:\\Windows\\System32\\wscript.exe";
    const launcher = "C:\\Users\\Test\\.easyproxy\\service-launcher.vbs";
    const xml = buildWindowsTaskXml("ignored.cmd", launcher)
      .replace(/<Command>.*?<\/Command>/, `<Command>C:\\WINDOWS\\System32\\wscript.exe</Command>`)
      .replace("<RunLevel>LeastPrivilege</RunLevel>", "<RunLevel>HighestAvailable</RunLevel>")
      .replace(
        `<Arguments>/b /nologo &quot;${launcher}&quot;</Arguments>`,
        `<Arguments>/b /nologo "${launcher}"</Arguments>`,
      );
    expect(windowsTaskRegistrationHealthy(xml, wscript, launcher)).toBe(true);
  });

  test("rejects explicit unsafe values even though defaults may be omitted", () => {
    const wscript = "C:\\Windows\\System32\\wscript.exe";
    const launcher = "C:\\Users\\Test\\.easyproxy\\service-launcher.vbs";
    const xml = buildWindowsTaskXml("ignored.cmd", launcher)
      .replace(/<Command>.*?<\/Command>/, `<Command>${wscript}</Command>`);

    // Trigger disabled explicitly.
    expect(windowsTaskRegistrationHealthy(
      xml.replace("<LogonTrigger>\n      <Enabled>true</Enabled>", "<LogonTrigger>\n      <Enabled>false</Enabled>"),
      wscript,
      launcher,
    )).toBe(false);
    // Settings disabled explicitly.
    const settingsDisabled = xml.replace("    <Enabled>true</Enabled>\n    <Hidden>", "    <Enabled>false</Enabled>\n    <Hidden>");
    expect(windowsTaskRegistrationHealthy(settingsDisabled, wscript, launcher)).toBe(false);
    expect(readWindowsSchedulerXmlState(settingsDisabled, wscript, launcher).enabled).toBe(false);
  });

  test("a decoy trigger outside Triggers does not satisfy the logon requirement", () => {
    const wscript = "C:\\Windows\\System32\\wscript.exe";
    const launcher = "C:\\Users\\Test\\.easyproxy\\service-launcher.vbs";
    const xml = buildWindowsTaskXml("ignored.cmd", launcher)
      .replace(/<Command>.*?<\/Command>/, `<Command>${wscript}</Command>`);
    const bootOnly = xml.replace(LOGON_TRIGGER_BLOCK, "<BootTrigger />");

    // The schema allows arbitrary XML under Task/Data, and comments could smuggle a
    // decoy too — neither may stand in for a real logon trigger.
    for (const decoyed of [
      bootOnly.replace("<Triggers>", "<Data><LogonTrigger /></Data>\n  <Triggers>"),
      bootOnly.replace("<Triggers>", "<!-- <LogonTrigger /> -->\n  <Triggers>"),
    ]) expect(windowsTaskRegistrationHealthy(decoyed, wscript, launcher)).toBe(false);
  });

  test("namespace-prefixed values are not mistaken for omissions", () => {
    const wscript = "C:\\Windows\\System32\\wscript.exe";
    const launcher = "C:\\Users\\Test\\.easyproxy\\service-launcher.vbs";
    const xml = buildWindowsTaskXml("ignored.cmd", launcher)
      .replace(/<Command>.*?<\/Command>/, `<Command>${wscript}</Command>`);

    // A prefixed element carries a real value; reading it as "absent, use the
    // default" would turn an explicitly disabled or elevated task into a healthy one.
    for (const prefixed of [
      xml.replace("    <Enabled>true</Enabled>\n    <Hidden>", "    <t:Enabled>false</t:Enabled>\n    <Hidden>"),
      xml.replace("<RunLevel>LeastPrivilege</RunLevel>", "<t:RunLevel>HighestAvailable</t:RunLevel>"),
    ]) expect(windowsTaskRegistrationHealthy(prefixed, wscript, launcher)).toBe(false);
  });

  test("a Data block disqualifies the registration", () => {
    const wscript = "C:\\Windows\\System32\\wscript.exe";
    const launcher = "C:\\Users\\Test\\.easyproxy\\service-launcher.vbs";
    const xml = buildWindowsTaskXml("ignored.cmd", launcher)
      .replace(/<Command>.*?<\/Command>/, `<Command>${wscript}</Command>`);
    // taskXmlSection() takes the first match, so a Data block placed ahead of the
    // real sections could shadow them. We never emit Data, prefixed or not.
    const shadowedSettings = xml
      .replace("    <Enabled>true</Enabled>\n    <Hidden>", "    <Enabled>false</Enabled>\n    <Hidden>")
      .replace("<Triggers>", "<Data><Settings><Enabled>true</Enabled></Settings></Data>\n  <Triggers>");
    const shadowedPrincipal = xml
      .replace("LeastPrivilege", "HighestAvailable")
      .replace("<Triggers>", "<Data><Principal><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Data>\n  <Triggers>");
    const prefixedData = xml
      .replace("    <Enabled>true</Enabled>\n    <Hidden>", "    <Enabled>false</Enabled>\n    <Hidden>")
      .replace("<Triggers>", "<t:Data><Settings><Enabled>true</Enabled></Settings></t:Data>\n  <Triggers>");

    for (const shadowed of [shadowedSettings, shadowedPrincipal, prefixedData]) {
      expect(windowsTaskRegistrationHealthy(shadowed, wscript, launcher)).toBe(false);
      expect(readWindowsSchedulerXmlState(shadowed, wscript, launcher).enabled).toBe(false);
    }
  });

  test("duplicate elements are not trusted", () => {
    const wscript = "C:\\Windows\\System32\\wscript.exe";
    const launcher = "C:\\Users\\Test\\.easyproxy\\service-launcher.vbs";
    const xml = buildWindowsTaskXml("ignored.cmd", launcher)
      .replace(/<Command>.*?<\/Command>/, `<Command>${wscript}</Command>`);
    const duplicated = xml.replace(
      "    <Enabled>true</Enabled>\n    <Hidden>",
      "    <Enabled>true</Enabled>\n    <Enabled>false</Enabled>\n    <Hidden>",
    );
    expect(windowsTaskRegistrationHealthy(duplicated, wscript, launcher)).toBe(false);
  });

  test("hidden launcher VBS stays resident and escapes quotes in the wrapper path", () => {
    const vbs = buildWindowsLauncherVbs('C:\\Users\\quo"te\\.easyproxy\\easyproxy-service.cmd');

    // windowStyle 0 (hidden) + bWaitOnReturn True (resident, so IgnoreNew and /end keep working).
    expect(vbs).toContain(", 0, True");
    expect(vbs).toContain('shell.Run """C:\\Users\\quo""te\\.easyproxy\\easyproxy-service.cmd""", 0, True');
    expect(vbs).toContain('CreateObject("WScript.Shell")');
  });

  test("hidden launcher VBS carries non-ASCII profile paths verbatim", () => {
    const vbs = buildWindowsLauncherVbs("C:\\Users\\한글사용자\\.easyproxy\\easyproxy-service.cmd");

    expect(vbs).toContain("C:\\Users\\한글사용자\\.easyproxy\\easyproxy-service.cmd");
  });

  test("writes the launcher VBS with a UTF-16 BOM so non-ASCII paths survive WSH decoding", async () => {
    const service = await Bun.file(new URL("../../src/service/windows-ops.ts", import.meta.url)).text();

    expect(service).toContain('writeServiceAssetWithRetry(windowsLauncherVbsPath(), `\\uFEFF${buildWindowsLauncherVbs(script)}`, "utf16le")');
    // Uninstall must clean the launcher asset alongside the script and task XML.
    expect(service).toContain("if (existsSync(windowsLauncherVbsPath())) unlinkSync(windowsLauncherVbsPath());");
  });

  test("writes Task Scheduler XML with an exact SID and UTF-16 BOM", () => {
    const document = buildWindowsTaskXmlDocument("service.cmd", "launcher.vbs");
    expect(document.charCodeAt(0)).toBe(0xFEFF);
    expect(document).toContain(`<UserId>${TEST_WINDOWS_TASK_SID}</UserId>`);
  });

  test("escapes environment values that would break out of set quotes", () => {
    const oldPath = process.env.PATH;
    const oldCodexHome = process.env.CODEX_HOME;
    const oldEasyProxyHome = process.env.EASYPROXY_HOME;
    const oldApiAuthToken = process.env.EASYPROXY_API_AUTH_TOKEN;
    try {
      process.env.PATH = 'C:\\safe" & echo PWNED & rem "';
      process.env.CODEX_HOME = 'C:\\codex" & del C:\\important & rem "';
      process.env.EASYPROXY_HOME = 'C:\\epx" & del C:\\important & rem "';
      process.env.EASYPROXY_API_AUTH_TOKEN = 'token" & echo LEAK & rem "';
      const script = buildWindowsServiceScript();
      expect(script).toContain('set "PATH=C:\\safe & echo PWNED & rem "');
      expect(script).toContain('set "CODEX_HOME=C:\\codex & del C:\\important & rem "');
      expect(script).toContain('C:\\epx & del C:\\important & rem ');
      expect(script).toContain('set "EPX_API_TOKEN_FILE=');
      expect(script).toContain('set /p EASYPROXY_API_AUTH_TOKEN=<"%EPX_API_TOKEN_FILE%"');
      expect(script).not.toContain('set "PATH=C:\\safe" & echo PWNED');
      expect(script).not.toContain('set "CODEX_HOME=C:\\codex" & del');
      expect(script).not.toContain('C:\\epx" & del');
      expect(script).not.toContain("token & echo LEAK");
    } finally {
      if (oldPath === undefined) delete process.env.PATH;
      else process.env.PATH = oldPath;
      if (oldCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = oldCodexHome;
      if (oldEasyProxyHome === undefined) delete process.env.EASYPROXY_HOME;
      else process.env.EASYPROXY_HOME = oldEasyProxyHome;
      if (oldApiAuthToken === undefined) delete process.env.EASYPROXY_API_AUTH_TOKEN;
      else process.env.EASYPROXY_API_AUTH_TOKEN = oldApiAuthToken;
    }
  });

  test("escapes service executable paths through variables", () => {
    const script = buildWindowsServiceScript({
      bun: "C:\\Bun&Dir\\100%bun^\\bun.exe",
      bunRuntimeSource: "bundled",
      cli: "C:\\EasyProxy&Dir\\cli.ts",
    });

    expect(script).toContain('set "EPX_BUN=C:\\Bun&Dir\\100%%bun^\\bun.exe"');
    expect(script).toContain('set "EPX_CLI=C:\\EasyProxy&Dir\\cli.ts"');
    expect(script).toContain('"%EPX_BUN%" "%EPX_CLI%" start --port');
    expect(script).not.toContain('"C:\\Bun&Dir\\100%bun^\\bun.exe"');
  });

  test("switches the wrapper console to UTF-8 and sleeps via ping (timeout dies without console stdin)", () => {
    const script = buildWindowsServiceScript({ bun: "C:\\EasyProxy\\bun.exe", bunRuntimeSource: "bundled", cli: "C:\\EasyProxy\\cli.ts" });

    expect(script).toContain("chcp 65001 >nul");
    expect(script.indexOf("chcp 65001 >nul")).toBeLessThan(script.indexOf('set "EPX_SERVICE=1"'));
    expect(script).toContain("ping -n 6 127.0.0.1 >nul");
    expect(script).not.toContain("timeout /t");
  });

  test("stops instead of restart-looping when an update removed the baked runtime or CLI (#1849)", () => {
    const script = buildWindowsServiceScript({
      bun: "C:\\EasyProxy\\bun.exe",
      bunRuntimeSource: "bundled",
      cli: "C:\\EasyProxy\\cli.ts",
    });
    const loopAt = script.indexOf(":loop");
    const bunCheckAt = script.indexOf('if not exist "%EPX_BUN%"');
    const cliCheckAt = script.indexOf('if not exist "%EPX_CLI%"');
    const launchAt = script.indexOf('"%EPX_BUN%" "%EPX_CLI%" start --port');
    const retryAt = script.indexOf("goto loop");

    expect(loopAt).toBeGreaterThanOrEqual(0);
    expect(bunCheckAt).toBeGreaterThan(loopAt);
    expect(cliCheckAt).toBeGreaterThan(bunCheckAt);
    expect(launchAt).toBeGreaterThan(cliCheckAt);
    expect(retryAt).toBeGreaterThan(launchAt);
    expect(script).toContain("installation is incomplete: bundled Bun is missing");
    expect(script).toContain("installation is incomplete: CLI entry is missing");
    expect(script.match(/exit \/b 3/g)).toHaveLength(2);
    // #1942: each missing-artifact branch first attempts a transactional-update backup
    // restore, then re-checks before the hard stop — 2 artifacts x (probe + recheck).
    expect(script.slice(loopAt, launchAt).match(/if not exist/g)).toHaveLength(4);
    expect(script).toContain(":restore_backup");
    expect(script).toContain(".epx-backup-*");
  });

  test("rewrites profile-relative paths to env indirection so non-ASCII usernames survive OEM-codepage batch parsing", () => {
    const oldUserProfile = process.env.USERPROFILE;
    const oldAppData = process.env.APPDATA;
    try {
      process.env.USERPROFILE = "C:\\Users\\한글사용자";
      process.env.APPDATA = "C:\\Users\\한글사용자\\AppData\\Roaming";
      const script = buildWindowsServiceScript({
        bun: "C:\\Users\\한글사용자\\AppData\\Roaming\\npm\\node_modules\\bun\\bin\\bun.exe",
        bunRuntimeSource: "bundled",
        cli: "C:\\Users\\한글사용자\\AppData\\Roaming\\npm\\node_modules\\easyproxy\\src\\cli.ts",
      });

      expect(script).toContain('set "EPX_BUN=%APPDATA%\\npm\\node_modules\\bun\\bin\\bun.exe"');
      expect(script).toContain('set "EPX_CLI=%APPDATA%\\npm\\node_modules\\easyproxy\\src\\cli.ts"');
      expect(script).not.toContain('set "EPX_BUN=C:\\Users\\한글사용자');
    } finally {
      if (oldUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = oldUserProfile;
      if (oldAppData === undefined) delete process.env.APPDATA;
      else process.env.APPDATA = oldAppData;
    }
  });

  test("writes token-safe startup identity and child output to the service log", () => {
    const oldCodexHome = process.env.CODEX_HOME;
    const oldCodexSqliteHome = process.env.CODEX_SQLITE_HOME;
    const oldEasyProxyHome = process.env.EASYPROXY_HOME;
    const oldApiAuthToken = process.env.EASYPROXY_API_AUTH_TOKEN;
    try {
      process.env.CODEX_HOME = "C:\\codex-home";
      process.env.CODEX_SQLITE_HOME = "C:\\codex-sqlite-home";
      process.env.EASYPROXY_HOME = TEST_DIR;
      process.env.EASYPROXY_API_AUTH_TOKEN = "local-secret";
      const script = buildWindowsServiceScript({
        bun: "C:\\EasyProxy\\bun.exe",
        bunRuntimeSource: "bundled",
        cli: "C:\\EasyProxy\\cli.ts",
      });

      expectTextToContainPath(script, serviceLogPath());
      expect(script).toContain('set "EPX_SERVICE_LOG=');
      expect(script).toContain("easyproxy service wrapper start");
      expect(script).toContain('echo bun="%EPX_BUN%"');
      expect(script).toContain('echo bun_source="');
      expect(script).toContain('echo cli="%EPX_CLI%"');
      expect(script).toContain('echo easyproxy_home="%EASYPROXY_HOME%"');
      expect(script).toContain('echo codex_home="%CODEX_HOME%"');
      expect(script).toContain('set "CODEX_SQLITE_HOME=C:\\codex-sqlite-home"');
      expect(script).toContain('echo token_file="%EPX_API_TOKEN_FILE%"');
      expect(script).toMatch(/"%EPX_BUN%" "%EPX_CLI%" start --port \d+ >>"%EPX_SERVICE_LOG%" 2>&1/);
      expect(script).toContain("child exited with code %ERRORLEVEL%");
      expect(script).not.toContain("local-secret");
      expect(script).not.toContain('set "EASYPROXY_API_AUTH_TOKEN=');
    } finally {
      if (oldCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = oldCodexHome;
      if (oldCodexSqliteHome === undefined) delete process.env.CODEX_SQLITE_HOME;
      else process.env.CODEX_SQLITE_HOME = oldCodexSqliteHome;
      if (oldEasyProxyHome === undefined) delete process.env.EASYPROXY_HOME;
      else process.env.EASYPROXY_HOME = oldEasyProxyHome;
      if (oldApiAuthToken === undefined) delete process.env.EASYPROXY_API_AUTH_TOKEN;
      else process.env.EASYPROXY_API_AUTH_TOKEN = oldApiAuthToken;
    }
  });
});

describe("launchd service plist", () => {
  test("restarts after unsuccessful exits and stays down after a deliberate stand-down", () => {
    expect(buildPlist()).toContain("<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>");
  });

  test("every durable launcher stamps the Bun provenance paired with the binary it baked (#848)", () => {
    const inheritedOverride = process.env.EASYPROXY_BUN_PATH;
    const inheritedSource = process.env.EPX_BUN_RUNTIME_SOURCE;
    const inheritedPath = process.env.EPX_BUN_RUNTIME_PATH;
    const overrideBun = join(TEST_DIR, "provenance-override-bun.exe");
    mkdirSync(TEST_DIR, { recursive: true });
    writeFileSync(overrideBun, "x".repeat(2 * 1024 * 1024));
    try {
      // EASYPROXY_BUN_PATH is consumed by the Node launcher before Bun can load a
      // project dotenv. Once Bun is running, an unpaired value is untrusted and
      // must never be persisted into a durable launcher.
      delete process.env.EPX_BUN_RUNTIME_SOURCE;
      delete process.env.EPX_BUN_RUNTIME_PATH;
      process.env.EASYPROXY_BUN_PATH = overrideBun;
      const plist = buildPlist();
      expect(plist).not.toContain("<key>EPX_BUN_RUNTIME_SOURCE</key><string>override</string>");
      expect(plist).not.toContain(overrideBun);

      const unit = buildUnit();
      expect(unit).not.toContain('Environment="EPX_BUN_RUNTIME_SOURCE=override"');
      expect(unit).not.toContain(overrideBun);

      const script = buildWindowsServiceScript();
      expect(script).not.toContain('set "EPX_BUN_RUNTIME_SOURCE=override"');
      expect(script).not.toContain(overrideBun);

      // A source/path pair stamped by the Node launcher is accepted only when it
      // names the Bun executable that is actually running this process.
      process.env.EPX_BUN_RUNTIME_SOURCE = "override";
      process.env.EPX_BUN_RUNTIME_PATH = process.execPath;
      const trustedPlist = buildPlist();
      expect(trustedPlist).toContain("<key>EPX_BUN_RUNTIME_SOURCE</key><string>override</string>");
      expectTextToContainPath(trustedPlist, process.execPath);
      // The systemd unit stamps the pair only when it BAKES that pair. A stable-launcher
      // install runs `epx` and lets it resolve the current package's Bun, so stamping a
      // path there would pin the runtime to the directory a version upgrade deletes
      // (#2898) — the opposite of what #848 asks for. Assert both modes explicitly.
      expect(buildUnit(resolvedProxyEnv(), { launcher: null })).toContain('Environment="EPX_BUN_RUNTIME_SOURCE=override"');
      const launched = buildUnit(resolvedProxyEnv(), { launcher: "/opt/shims/epx" });
      expect(launched).not.toContain("EPX_BUN_RUNTIME_SOURCE");
      expect(launched).not.toContain("EPX_BUN_RUNTIME_PATH");
      expectTextToContainPath(launched, process.execPath);
      expect(launched).toContain("EASYPROXY_BUN_PATH=");
      expect(buildWindowsServiceScript()).toContain('set "EPX_BUN_RUNTIME_SOURCE=override"');
    } finally {
      if (inheritedOverride === undefined) delete process.env.EASYPROXY_BUN_PATH;
      else process.env.EASYPROXY_BUN_PATH = inheritedOverride;
      if (inheritedSource === undefined) delete process.env.EPX_BUN_RUNTIME_SOURCE;
      else process.env.EPX_BUN_RUNTIME_SOURCE = inheritedSource;
      if (inheritedPath === undefined) delete process.env.EPX_BUN_RUNTIME_PATH;
      else process.env.EPX_BUN_RUNTIME_PATH = inheritedPath;
    }
  });

  test("preserves custom Codex and EasyProxy homes", () => {
    const oldCodexHome = process.env.CODEX_HOME;
    const oldCodexSqliteHome = process.env.CODEX_SQLITE_HOME;
    const oldEasyProxyHome = process.env.EASYPROXY_HOME;
    const oldApiAuthToken = process.env.EASYPROXY_API_AUTH_TOKEN;
    const root = mkdtempSync(join(tmpdir(), "epx-plist-&'-"));
    const codexHome = join(root, "codex-home");
    const easyProxyHome = join(root, "easyproxy-home");
    const xml = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&apos;")
      .replaceAll("\t", "&#9;").replaceAll("\n", "&#10;").replaceAll("\r", "&#13;");
    try {
      process.env.CODEX_HOME = codexHome;
      process.env.CODEX_SQLITE_HOME = "/tmp/codex-sqlite-home";
      process.env.EASYPROXY_HOME = easyProxyHome;
      process.env.EASYPROXY_API_AUTH_TOKEN = "local-secret";
      const plist = buildPlist();
      expect(plist).toContain(`<key>CODEX_HOME</key><string>${xml(codexHome)}</string>`);
      expect(plist).toContain("<key>CODEX_SQLITE_HOME</key><string>/tmp/codex-sqlite-home</string>");
      expect(plist).toContain(`<key>EASYPROXY_HOME</key><string>${xml(easyProxyHome)}</string>`);
      const quotedTokenPath = "'" + serviceApiTokenFilePath().split("'").join("'\\''") + "'";
      expect(plist).toContain(xml(quotedTokenPath));
      expect(plist).not.toContain("local-secret");
      expect(plist).not.toContain("<key>EASYPROXY_API_AUTH_TOKEN</key>");
    } finally {
      if (oldCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = oldCodexHome;
      if (oldCodexSqliteHome === undefined) delete process.env.CODEX_SQLITE_HOME;
      else process.env.CODEX_SQLITE_HOME = oldCodexSqliteHome;
      if (oldEasyProxyHome === undefined) delete process.env.EASYPROXY_HOME;
      else process.env.EASYPROXY_HOME = oldEasyProxyHome;
      if (oldApiAuthToken === undefined) delete process.env.EASYPROXY_API_AUTH_TOKEN;
      else process.env.EASYPROXY_API_AUTH_TOKEN = oldApiAuthToken;
      removeTreeWithRetry(root);
    }
  });

  // A POSIX unit must carry the literal POSIX path no matter which host writes it. The two
  // cases above are where this actually bites: on a Windows host `resolve("/tmp/x")` anchors
  // to the current drive and the generated file said `D:\tmp\codex-sqlite-home`, while
  // CODEX_HOME beside it kept `/tmp/codex-home`. The same file disagreed with itself about two
  // variables holding the same kind of value. This states the rule directly so the intent
  // survives; on a POSIX host `resolve()` is identity here, so only Windows can catch it.
  test("carries an absolute POSIX sqlite home into POSIX units without host anchoring", () => {
    const inherited = process.env.CODEX_SQLITE_HOME;
    try {
      process.env.CODEX_SQLITE_HOME = "/var/lib/easyproxy/codex-sqlite";

      expect(buildPlist()).toContain(
        "<key>CODEX_SQLITE_HOME</key><string>/var/lib/easyproxy/codex-sqlite</string>",
      );
      expect(buildUnit()).toContain(
        'Environment="CODEX_SQLITE_HOME=/var/lib/easyproxy/codex-sqlite"',
      );
    } finally {
      if (inherited === undefined) delete process.env.CODEX_SQLITE_HOME;
      else process.env.CODEX_SQLITE_HOME = inherited;
    }
  });

  // #2898. A version manager installs EasyProxy under a versioned directory and deletes the
  // old one on upgrade; the baked Bun and CLI both live there. The shim does not move, so the
  // unit has to name the shim and nothing from inside the version directory.
  test("a stable launcher install names the launcher and bakes no versioned path", () => {
    const launcher = "/home/u/.local/share/mise/shims/epx";
    const unit = buildUnit(resolvedProxyEnv({}), {
      launcher,
      runtime: { path: "/opt/easyproxy/versioned/bun", source: "bundled", overrideEnv: "EASYPROXY_BUN_PATH" },
    });

    expect(unit).toContain(launcher);
    expect(unit).toContain("start --port");
    // The versioned pair must be absent from BOTH the command and the environment: either one
    // pins the service to a directory the next upgrade removes.
    expect(unit).not.toContain("EPX_BUN_RUNTIME_PATH");
    expect(unit).not.toContain("EPX_BUN_RUNTIME_SOURCE");
    expect(unit).not.toContain("EASYPROXY_BUN_PATH");
    expect(unit).not.toContain("/opt/easyproxy/versioned/bun");
    expect(unit).not.toContain("cli/index.ts");
    // The token still comes from the file at start, never from the unit (#2107).
    expectTextToContainPath(unit, serviceApiTokenFilePath());
    expect(unit).toContain("EASYPROXY_API_AUTH_TOKEN");

    // Without a launcher the unit keeps the previous shape, so source checkouts are unaffected.
    const direct = buildUnit(resolvedProxyEnv({}), { launcher: null });
    expectTextToContainPath(direct, join("cli", "index.ts"));
    expect(direct).toContain("EPX_BUN_RUNTIME_PATH");
  });


  test("launchd stays bound to the package runtime instead of a mutable PATH launcher", async () => {
    // A supplied launcher must not reach the credential-bearing ProgramArguments
    // command. Assert on the extracted command rather than the whole plist: the
    // same Bun path also legitimately appears under EPX_BUN_RUNTIME_PATH, so a
    // plist-wide substring check cannot tell command from environment.
    const launcher = "/home/u/.local/share/mise/shims/epx";
    const plist = buildPlist(resolvedProxyEnv({}), {
      launcher,
      runtime: { path: "/opt/easyproxy/versioned/bun", source: "bundled", overrideEnv: "EASYPROXY_BUN_PATH" },
    });

    const command = /<key>ProgramArguments<\/key>\s*<array>\s*<string>\/bin\/sh<\/string>\s*<string>-lc<\/string>\s*<string>([^<]*)<\/string>/.exec(plist)?.[1];
    expect(command).toBeDefined();
    expectTextToContainPath(command!, "/opt/easyproxy/versioned/bun");
    expectTextToContainPath(command!, join("cli", "index.ts"));
    expect(command!).not.toContain(launcher);
    expect(command!).not.toContain("mise/shims");

    expectTextToContainPath(plist, "/opt/easyproxy/versioned/bun");
    expectTextToContainPath(plist, join("cli", "index.ts"));
    expect(plist).toContain("EPX_BUN_RUNTIME_PATH");
    expect(plist).toContain("EPX_BUN_RUNTIME_SOURCE");
    expect(plist).not.toContain(launcher);

    const service = await readText("src/service/launchd.ts");
    const installLaunchd = service.slice(
      service.indexOf("export function installLaunchd("),
      service.indexOf("export function restartLaunchdJob"),
    );
    expect(installLaunchd).not.toContain("stableLauncherEntry");
    expect(installLaunchd).toContain("buildPlist(resolvedProxyEnv(), { homes })");
    expect(installLaunchd).toContain('writeServiceInstallState("scheduler")');
  });

  // The scenario itself, executed rather than asserted: retarget the shim the way an upgrade
  // does, delete the old version, and check the generated command still reaches live code.
  test("the generated launcher command follows a retargeted shim after the old version is gone", () => {
    const root = mkdtempSync(join(tmpdir(), "epx-shim-"));
    const shimDir = join(root, "shims");
    const v1 = join(root, "installs", "2.35.0 package's");
    const v2 = join(root, "installs", "2.36.0 package's");
    mkdirSync(shimDir, { recursive: true });
    mkdirSync(v1, { recursive: true });
    mkdirSync(v2, { recursive: true });
    const v1Entry = join(v1, "epx");
    const v2Entry = join(v2, "epx");
    writeFileSync(v1Entry, 'console.log("V1", Bun.argv.slice(2).join(" "));\n');
    writeFileSync(v2Entry, 'console.log("V2", Bun.argv.slice(2).join(" "));\n');

    const shim = join(shimDir, "epx");
    const retargetShim = (target: string): void => {
      writeFileSync(shim, `await import(${JSON.stringify(pathToFileURL(target).href)});\n`);
    };
    const runShim = (): string => execFileSync(
      process.execPath,
      [shim, "start", "--port", "1"],
      { encoding: "utf8" },
    );
    retargetShim(v1Entry);

    // stableLauncherEntry finds the shim lexically from PATH — not its versioned target.
    const found = buildUnit(resolvedProxyEnv({}), { launcher: shim });
    expectTextToContainPath(found, shim);
    expectTextNotToContainPath(found, v1);

    // Reproduce Windows' host-path serialization on every platform. systemdQuote() must
    // escape each backslash in the unit, so raw path substring assertions are invalid.
    const windowsShim = win32.join("C:\\Users\\runneradmin", "mise", "shims", "epx");
    const windowsUnit = buildUnit(resolvedProxyEnv({}), { launcher: windowsShim });
    expectTextToContainPath(windowsUnit, windowsShim);

    // Exercise the retarget through Bun on every host. Directly executing the old
    // extensionless #!/bin/sh fixture was itself a POSIX-only assumption.
    expect(runShim()).toContain("V1");

    // The upgrade: shim retargeted, old version removed.
    retargetShim(v2Entry);
    removeTreeWithRetry(v1);
    expect(existsSync(v1Entry)).toBe(false);
    expect(runShim()).toContain("V2");

    removeTreeWithRetry(root);
  });

  // The relative case is why the resolve() is there at all: a service unit has no meaningful
  // working directory, so a relative home must still be made absolute.
  test("still absolutizes a relative sqlite home", () => {
    const inherited = process.env.CODEX_SQLITE_HOME;
    try {
      process.env.CODEX_SQLITE_HOME = "relative-sqlite-home";
      const plist = buildPlist();

      // Assert the emitted value is actually absolute. Rejecting only the raw string would
      // stay green for any other non-absolute transform, which is the whole thing this test
      // exists to catch. The two artifact formats differ, so each is extracted on its own
      // terms: launchd is XML, systemd is a quoted Environment= line.
      const plistValue = /<key>CODEX_SQLITE_HOME<\/key>\s*<string>([^<]*)<\/string>/.exec(plist)?.[1];
      expect(plistValue).toBeDefined();
      expect(
        isAbsolute(plistValue!) || posix.isAbsolute(plistValue!) || win32.isAbsolute(plistValue!),
      ).toBe(true);
      expect(plistValue!.endsWith("relative-sqlite-home")).toBe(true);

      const unit = buildUnit();
      const unitValue = /Environment="CODEX_SQLITE_HOME=([^"]*)"/.exec(unit)?.[1];
      expect(unitValue).toBeDefined();
      expect(
        isAbsolute(unitValue!) || posix.isAbsolute(unitValue!) || win32.isAbsolute(unitValue!),
      ).toBe(true);
      expect(unitValue!.endsWith("relative-sqlite-home")).toBe(true);
    } finally {
      if (inherited === undefined) delete process.env.CODEX_SQLITE_HOME;
      else process.env.CODEX_SQLITE_HOME = inherited;
    }
  });
});
