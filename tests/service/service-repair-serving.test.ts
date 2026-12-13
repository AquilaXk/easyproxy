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

const TEST_DIR = join(import.meta.dir, ".tmp-service-repair-test");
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


describe("service repair", () => {
  const baseDiag = {
    supported: true,
    installed: true,
    enabled: true,
    running: true,
    viable: false,
    startable: true,
    stale: true,
    conflict: false,
    backend: "scheduler" as const,
    summary: "stale",
  };

  test("scheduler repair rewrites assets and restarts without schtasks create", async () => {
    const calls: string[] = [];
    await repairService({
      platform: "win32",
      diagnose: () => baseDiag,
      assertEnv: () => { calls.push("env"); },
      assertAuth: () => { calls.push("auth"); },
      stopScheduler: () => { calls.push("stop"); },
      writeSchedulerAssets: () => { calls.push("assets"); },
      // This test owns every repair dependency. Leaving either default live probe/re-register
      // here would cross the temporary test home into the machine-global Task Scheduler.
      readSchedulerXml: () => buildWindowsTaskXml(),
      reregisterScheduler: async () => { calls.push("reregister"); },
      startScheduler: () => { calls.push("start"); },
      writeSchedulerState: () => { calls.push("state"); },
      repairNative: async () => { calls.push("native"); },
      repairSystemd: () => { calls.push("systemd"); },
    });
    expect(calls).toEqual(["env", "auth", "stop", "assets", "start", "state"]);
  });

  /**
   * Rewriting the on-disk assets leaves the definition Task Scheduler holds untouched, so a
   * task registered by an older version keeps its old triggers: status reports it stale and
   * sends the user to repair, and repair changes nothing status is complaining about. Repair
   * therefore re-registers, but only when the registered XML is actually stale, so the common
   * case stays free of `schtasks /create` and its UAC prompt.
   */
  test("repair re-registers a scheduler task whose registered definition is stale", async () => {
    const calls: string[] = [];
    let attemptNonce = "";
    const stale = buildWindowsTaskXml()
      .replace(/<SessionStateChangeTrigger>[\s\S]*?<\/SessionStateChangeTrigger>\s*/gi, "");
    expect(windowsTaskRegistrationHealthy(stale)).toBe(false);
    await repairService({
      platform: "win32",
      diagnose: () => baseDiag,
      assertEnv: () => { calls.push("env"); },
      assertAuth: () => { calls.push("auth"); },
      stopScheduler: () => { calls.push("stop"); },
      writeSchedulerAssets: () => { calls.push("assets"); },
      readSchedulerXml: () => attemptNonce
        ? buildWindowsTaskXml(undefined, undefined, attemptNonce)
        : stale,
      reregisterScheduler: async (nonce, previousXml) => {
        calls.push("reregister");
        expect(previousXml).toBe(stale);
        attemptNonce = nonce;
      },
      startScheduler: () => { calls.push("start"); },
      writeSchedulerState: () => { calls.push("state"); },
      repairNative: async () => { calls.push("native"); },
      repairSystemd: () => { calls.push("systemd"); },
    });
    // Re-registration happens after the assets exist and before the task is started.
    expect(calls).toEqual(["env", "auth", "stop", "assets", "reregister", "start", "state"]);
  });

  test.each(["7", "omitted", "4", "1"])("repair migrates only the background scheduler priority (%s)", async priority => {
    const calls: string[] = [];
    const previousXml = buildWindowsTaskXml().replace(/<Priority>\d<\/Priority>/,
      priority === "omitted" ? "" : `<Priority>${priority}</Priority>`);
    const shouldUpgrade = priority === "7" || priority === "omitted";
    let attemptNonce = "";
    await repairService({
      platform: "win32",
      diagnose: () => baseDiag,
      assertEnv: () => {},
      assertAuth: () => {},
      resolveExpectedUserId: () => TEST_WINDOWS_TASK_SID,
      stopScheduler: () => { calls.push("stop"); },
      writeSchedulerAssets: () => { calls.push("assets"); },
      readSchedulerXml: () => attemptNonce
        ? buildWindowsTaskXml(undefined, undefined, attemptNonce)
        : previousXml,
      reregisterScheduler: async (nonce, registeredXml) => {
        expect(registeredXml).toBe(previousXml);
        expect(buildWindowsTaskXmlDocument()).toContain("<Priority>4</Priority>");
        calls.push("reregister");
        attemptNonce = nonce;
      },
      startScheduler: () => { calls.push("start"); },
      writeSchedulerState: () => { calls.push("state"); },
    });
    expect(calls).toEqual(shouldUpgrade
      ? ["stop", "assets", "reregister", "start", "state"]
      : ["stop", "assets", "start", "state"]);
  });

  test("repair migrates an exact legacy account name to the preferred SID", async () => {
    const calls: string[] = [];
    const sid = "S-1-5-21-111-222-333-1001";
    const name = "MACHINE\\installer";
    const legacyNameXml = buildWindowsTaskXml(undefined, undefined, undefined, name);
    let attemptNonce = "";

    expect(windowsTaskRegistrationHealthy(legacyNameXml, undefined, undefined, [sid, name])).toBe(true);
    await repairService({
      platform: "win32",
      diagnose: () => baseDiag,
      assertEnv: () => {},
      assertAuth: () => {},
      resolveExpectedUserId: () => [sid, name],
      stopScheduler: () => { calls.push("stop"); },
      writeSchedulerAssets: () => { calls.push("assets"); },
      readSchedulerXml: () => attemptNonce
        ? buildWindowsTaskXml(undefined, undefined, attemptNonce, sid)
        : legacyNameXml,
      reregisterScheduler: async nonce => { calls.push("reregister"); attemptNonce = nonce; },
      startScheduler: () => { calls.push("start"); },
      writeSchedulerState: () => { calls.push("state"); },
    });

    expect(calls).toEqual(["stop", "assets", "reregister", "start", "state"]);
  });

  test("repair preserves a mangled legacy path instead of adopting it", async () => {
    const calls: string[] = [];
    const wscript = "C:\\Windows\\System32\\wscript.exe";
    const expectedLauncher = "C:\\Users\\김병준\\.easyproxy\\service-launcher.vbs";
    const reportedLauncher = "C:\\Users\\???\\.easyproxy\\service-launcher.vbs";
    const legacy = buildWindowsTaskXml("ignored.cmd", reportedLauncher, undefined, TEST_WINDOWS_TASK_SID)
      .replace(/<Command>.*?<\/Command>/, `<Command>${wscript}</Command>`)
      .replace(/<SessionStateChangeTrigger>[\s\S]*?<\/SessionStateChangeTrigger>\s*/gi, "");

    await expect(repairService({
      platform: "win32",
      diagnose: () => baseDiag,
      assertEnv: () => {},
      assertAuth: () => {},
      schedulerWscript: wscript,
      schedulerLauncher: expectedLauncher,
      resolveExpectedUserId: () => TEST_WINDOWS_TASK_SID,
      readSchedulerXml: () => legacy,
      stopScheduler: () => { calls.push("stop"); },
      reregisterScheduler: async () => { calls.push("reregister"); },
    })).rejects.toThrow(/preserved for manual review/i);
    expect(calls).toEqual([]);
  });

  test("repair leaves a healthy registration alone", async () => {
    const calls: string[] = [];
    await repairService({
      platform: "win32",
      diagnose: () => baseDiag,
      assertEnv: () => { calls.push("env"); },
      assertAuth: () => { calls.push("auth"); },
      stopScheduler: () => { calls.push("stop"); },
      writeSchedulerAssets: () => { calls.push("assets"); },
      readSchedulerXml: () => buildWindowsTaskXml(),
      reregisterScheduler: async () => { calls.push("reregister"); },
      startScheduler: () => { calls.push("start"); },
      writeSchedulerState: () => { calls.push("state"); },
      repairNative: async () => { calls.push("native"); },
      repairSystemd: () => { calls.push("systemd"); },
    });
    expect(calls).toEqual(["env", "auth", "stop", "assets", "start", "state"]);
  });

  /**
   * Only a recognizable EasyProxy definition that predates session triggers may be replaced
   * automatically. Anything else registered under the fixed task name belongs to someone
   * else, so repair preserves it instead of overwriting it with `/create /f`.
   */
  for (const [label, xml] of [
    ["a foreign definition", "<Task><Actions><Exec><Command>notepad.exe</Command></Exec></Actions></Task>"],
    ["a partially recognizable definition", buildWindowsTaskXml().replace(/<Principals>[\s\S]*?<\/Principals>/i, "")],
  ] as const) {
    test(`repair preserves ${label} instead of replacing it`, async () => {
      const calls: string[] = [];
      expect(windowsTaskRegistrationHealthy(xml)).toBe(false);
      await expect(repairService({
        platform: "win32",
        diagnose: () => baseDiag,
        assertEnv: () => { calls.push("env"); },
        assertAuth: () => { calls.push("auth"); },
        stopScheduler: () => { calls.push("stop"); },
        writeSchedulerAssets: () => { calls.push("assets"); },
        readSchedulerXml: () => { calls.push("read"); return xml; },
        reregisterScheduler: async () => { throw new Error("an unrecognized definition must not be replaced"); },
        restoreSchedulerIfAbsent: async () => { throw new Error("an unrecognized definition must not be restored over"); },
        startScheduler: () => { calls.push("start"); },
        writeSchedulerState: () => { calls.push("state"); },
      })).rejects.toThrow(/not a recognized legacy EasyProxy definition/);

      // Nothing was stopped, rewritten, replaced, or started.
      expect(calls).toEqual(["env", "auth", "read"]);
    });
  }

  for (const [label, read] of [
    ["is empty", () => ""],
    ["throws", () => { throw new Error("query denied"); }],
  ] as const) {
    test(`repair fails closed before stopping when the registered XML ${label}`, async () => {
      const calls: string[] = [];
      await expect(repairService({
        platform: "win32",
        diagnose: () => baseDiag,
        assertEnv: () => { calls.push("env"); },
        assertAuth: () => { calls.push("auth"); },
        stopScheduler: () => { calls.push("stop"); },
        writeSchedulerAssets: () => { calls.push("assets"); },
        readSchedulerXml: () => { calls.push("read"); return read(); },
        reregisterScheduler: async () => { calls.push("reregister"); },
        startScheduler: () => { calls.push("start"); },
        writeSchedulerState: () => { calls.push("state"); },
      })).rejects.toThrow(/could not be read|empty or unreadable/i);
      expect(calls).toEqual(["env", "auth", "read"]);
    });
  }

  /**
   * Repair stops the task before replacing a stale definition, so a failed replacement must
   * preserve whichever verified definition now owns the fixed task name. It may restart an
   * exact prior or healthy successor, but never overwrite or run foreign/unknown state.
   */
  for (const [label, failure] of [
    ["registration is rejected", new Error("ERROR: Access is denied.")],
    ["elevation is cancelled", new Error("The operation was canceled by the user.")],
  ] as const) {
    test(`repair restarts the existing task when ${label}`, async () => {
      const calls: string[] = [];
      let reads = 0;
      const stale = buildWindowsTaskXml()
        .replace(/<SessionStateChangeTrigger>[\s\S]*?<\/SessionStateChangeTrigger>\s*/gi, "");
      expect(windowsTaskRegistrationHealthy(stale)).toBe(false);

      await expect(repairService({
        platform: "win32",
        diagnose: () => baseDiag,
        assertEnv: () => { calls.push("env"); },
        assertAuth: () => { calls.push("auth"); },
        stopScheduler: () => { calls.push("stop"); },
        writeSchedulerAssets: () => { calls.push("assets"); },
        readSchedulerXml: () => {
          calls.push("read");
          reads += 1;
          return reads === 1 ? stale : `\uFEFF\r\n${stale.replace(/\n/g, "\r\n")}\r\n`;
        },
        reregisterScheduler: async nonce => {
          calls.push("reregister");
          expect(nonce).toMatch(/^[0-9a-f-]{36}$/);
          throw failure;
        },
        restoreSchedulerIfAbsent: async () => { throw new Error("unchanged registration must not be restored"); },
        startScheduler: () => { calls.push("start"); },
        writeSchedulerState: () => { calls.push("state"); },
        repairNative: async () => { calls.push("native"); },
        repairSystemd: () => { calls.push("systemd"); },
      })).rejects.toThrow(failure.message);

      // The definition is read before the task is stopped, so an unreadable registration
      // never costs the user a running proxy. The proxy is then running again on whatever
      // definition is still registered, and the install state is NOT rewritten. Skipping
      // restore also avoids a second UAC prompt.
      expect(calls).toEqual(["env", "auth", "read", "stop", "assets", "reregister", "read", "read", "start"]);
    });
  }

  test("repair recreates the prior task only after proven absence", async () => {
    const calls: string[] = [];
    let reads = 0;
    const stale = buildWindowsTaskXml()
      .replace(/<SessionStateChangeTrigger>[\s\S]*?<\/SessionStateChangeTrigger>\s*/gi, "");
    const failure = new Error("replacement failed");
    await expect(repairService({
      platform: "win32",
      diagnose: () => baseDiag,
      assertEnv: () => { calls.push("env"); },
      assertAuth: () => { calls.push("auth"); },
      stopScheduler: () => { calls.push("stop"); },
      writeSchedulerAssets: () => { calls.push("assets"); },
      readSchedulerXml: () => {
        calls.push("read");
        reads += 1;
        return reads === 1 || reads === 3 ? stale : "";
      },
      probeScheduler: () => { calls.push("probe"); return { status: "absent" }; },
      reregisterScheduler: async () => { calls.push("reregister"); throw failure; },
      restoreSchedulerIfAbsent: async xml => { calls.push("restore"); expect(xml).toBe(stale); },
      startScheduler: () => { calls.push("start"); },
      writeSchedulerState: () => { calls.push("state"); },
    })).rejects.toThrow(failure.message);
    expect(calls).toEqual(["env", "auth", "read", "stop", "assets", "reregister", "read", "probe", "restore", "read", "start"]);
  });

  test("repair preserves but does not start a healthy concurrent successor", async () => {
    const calls: string[] = [];
    let reads = 0;
    const stale = buildWindowsTaskXml().replace(/<SessionStateChangeTrigger>[\s\S]*?<\/SessionStateChangeTrigger>\s*/gi, "");
    const successor = buildWindowsTaskXml();
    const failure = new Error("replacement failed");
    const result = repairService({
      platform: "win32",
      diagnose: () => baseDiag,
      assertEnv: () => { calls.push("env"); },
      assertAuth: () => { calls.push("auth"); },
      stopScheduler: () => { calls.push("stop"); },
      writeSchedulerAssets: () => { calls.push("assets"); },
      readSchedulerXml: () => { calls.push("read"); reads += 1; return reads === 1 ? stale : successor; },
      reregisterScheduler: async () => { calls.push("reregister"); throw failure; },
      restoreSchedulerIfAbsent: async () => { throw new Error("concurrent registration must not be overwritten"); },
      startScheduler: () => { calls.push("start"); },
      writeSchedulerState: () => { calls.push("state"); },
    });
    await expect(result).rejects.toBeInstanceOf(AggregateError);
    await result.catch(error => {
      expect((error as AggregateError).errors[0]).toBe(failure);
      expect((error as AggregateError).errors[1]).toHaveProperty("message", expect.stringContaining("different healthy"));
    });
    expect(calls).toEqual(["env", "auth", "read", "stop", "assets", "reregister", "read"]);
  });

  test("repair does not start or publish when a successful refresh changes before restart", async () => {
    const calls: string[] = [];
    let reads = 0;
    let attemptNonce = "";
    const stale = buildWindowsTaskXml().replace(/<SessionStateChangeTrigger>[\s\S]*?<\/SessionStateChangeTrigger>\s*/gi, "");
    await expect(repairService({
      platform: "win32",
      diagnose: () => baseDiag,
      assertEnv: () => {},
      assertAuth: () => {},
      stopScheduler: () => { calls.push("stop"); },
      writeSchedulerAssets: () => { calls.push("assets"); },
      readSchedulerXml: () => {
        reads += 1;
        if (reads === 1) return stale;
        if (reads === 2) return buildWindowsTaskXml(undefined, undefined, attemptNonce);
        return buildWindowsTaskXml(undefined, undefined, "newer-attempt");
      },
      reregisterScheduler: async nonce => { calls.push("reregister"); attemptNonce = nonce; },
      startScheduler: () => { calls.push("start"); },
      writeSchedulerState: () => { calls.push("state"); },
    })).rejects.toThrow(/changed before restart/i);
    expect(calls).toEqual(["stop", "assets", "reregister"]);
  });

  /**
   * The default read turns a failed `schtasks /query` into an empty string, so an
   * unreadable pre-start readback must not be mistaken for a concurrent replacement.
   * The task was already stopped by this point, so aborting there would leave a
   * previously running proxy down for a purely transient query failure.
   */
  test("repair still restarts when the pre-start readback is only transiently unreadable", async () => {
    const calls: string[] = [];
    const delays: number[] = [];
    let reads = 0;
    let attemptNonce = "";
    const stale = buildWindowsTaskXml().replace(/<SessionStateChangeTrigger>[\s\S]*?<\/SessionStateChangeTrigger>\s*/gi, "");
    await repairService({
      platform: "win32",
      diagnose: () => baseDiag,
      assertEnv: () => {},
      assertAuth: () => {},
      stopScheduler: () => { calls.push("stop"); },
      writeSchedulerAssets: () => { calls.push("assets"); },
      readSchedulerXml: () => {
        reads += 1;
        if (reads === 1) return stale;
        if (reads === 2) return buildWindowsTaskXml(undefined, undefined, attemptNonce);
        // The verified replacement is already in place; only the first final query fails.
        if (reads === 3) throw new Error("query denied");
        return buildWindowsTaskXml(undefined, undefined, attemptNonce);
      },
      settleSchedulerRead: delayMs => { delays.push(delayMs); },
      reregisterScheduler: async nonce => { calls.push("reregister"); attemptNonce = nonce; },
      startScheduler: () => { calls.push("start"); },
      writeSchedulerState: () => { calls.push("state"); },
    });

    // The proxy is running again on the definition this attempt verified.
    expect(calls).toEqual(["stop", "assets", "reregister", "start", "state"]);
    expect(delays).toEqual([50]);
  });

  for (const [label, unreadable] of [
    ["is empty", () => ""],
    ["throws", () => { throw new Error("query denied"); }],
  ] as const) {
    test(`repair does not start when the pre-start registration ${label} persistently`, async () => {
      const calls: string[] = [];
      const delays: number[] = [];
      let reads = 0;
      const healthy = buildWindowsTaskXml();
      await expect(repairService({
        platform: "win32",
        diagnose: () => baseDiag,
        assertEnv: () => {},
        assertAuth: () => {},
        stopScheduler: () => { calls.push("stop"); },
        writeSchedulerAssets: () => { calls.push("assets"); },
        readSchedulerXml: () => {
          reads += 1;
          return reads === 1 ? healthy : unreadable();
        },
        settleSchedulerRead: delayMs => { delays.push(delayMs); },
        startScheduler: () => { calls.push("start"); },
        writeSchedulerState: () => { calls.push("state"); },
      })).rejects.toThrow(/became unreadable before restart/i);

      expect(calls).toEqual(["stop", "assets"]);
      expect(delays).toEqual([50, 150, 300, 600]);
    });
  }

  test("failed replacement recovery retries a transiently unreadable pre-start snapshot", async () => {
    const calls: string[] = [];
    const delays: number[] = [];
    let reads = 0;
    const stale = buildWindowsTaskXml().replace(/<SessionStateChangeTrigger>[\s\S]*?<\/SessionStateChangeTrigger>\s*/gi, "");
    const failure = new Error("replacement failed");
    await expect(repairService({
      platform: "win32",
      diagnose: () => baseDiag,
      assertEnv: () => {},
      assertAuth: () => {},
      stopScheduler: () => { calls.push("stop"); },
      writeSchedulerAssets: () => { calls.push("assets"); },
      readSchedulerXml: () => {
        reads += 1;
        if (reads <= 2) return stale;
        if (reads === 3) throw new Error("query denied");
        return stale;
      },
      settleSchedulerRead: delayMs => { delays.push(delayMs); },
      reregisterScheduler: async () => { calls.push("reregister"); throw failure; },
      startScheduler: () => { calls.push("start"); },
      writeSchedulerState: () => { calls.push("state"); },
    })).rejects.toThrow(failure.message);

    expect(calls).toEqual(["stop", "assets", "reregister", "start"]);
    expect(delays).toEqual([50]);
  });

  test("repair rejects a readable successor after an unreadable pre-start snapshot", async () => {
    const calls: string[] = [];
    const delays: number[] = [];
    let reads = 0;
    const healthy = buildWindowsTaskXml();
    const successor = healthy.replace("<Enabled>true</Enabled>", "<Enabled>false</Enabled>");
    await expect(repairService({
      platform: "win32",
      diagnose: () => baseDiag,
      assertEnv: () => {},
      assertAuth: () => {},
      stopScheduler: () => { calls.push("stop"); },
      writeSchedulerAssets: () => { calls.push("assets"); },
      readSchedulerXml: () => {
        reads += 1;
        if (reads === 1) return healthy;
        if (reads === 2) return "";
        return successor;
      },
      settleSchedulerRead: delayMs => { delays.push(delayMs); },
      startScheduler: () => { calls.push("start"); },
      writeSchedulerState: () => { calls.push("state"); },
    })).rejects.toThrow(/changed before restart/i);

    expect(calls).toEqual(["stop", "assets"]);
    expect(delays).toEqual([50]);
  });

  test("repair preserves and restarts a healthy residual owned by its attempt nonce", async () => {
    const calls: string[] = [];
    let reads = 0;
    let attemptNonce = "";
    const stale = buildWindowsTaskXml().replace(/<SessionStateChangeTrigger>[\s\S]*?<\/SessionStateChangeTrigger>\s*/gi, "");
    const failure = new Error("verification failed");
    await expect(repairService({
      platform: "win32",
      diagnose: () => baseDiag,
      assertEnv: () => {},
      assertAuth: () => {},
      stopScheduler: () => {},
      writeSchedulerAssets: () => {},
      readSchedulerXml: () => {
        reads += 1;
        return reads === 1 ? stale : buildWindowsTaskXml(undefined, undefined, attemptNonce);
      },
      reregisterScheduler: async nonce => { calls.push("reregister"); attemptNonce = nonce; throw failure; },
      restoreSchedulerIfAbsent: async () => { throw new Error("attempt-owned task must not be overwritten"); },
      startScheduler: () => { calls.push("start"); },
    })).rejects.toThrow(failure.message);
    expect(attemptNonce).not.toBe("");
    expect(calls).toEqual(["reregister", "start"]);
  });

  for (const [label, secondRead, probe] of [
    ["is foreign", () => "<Task>foreign</Task>", undefined],
    ["is unreadable", () => { throw new Error("query denied"); }, undefined],
    ["has unknown presence", () => "", () => ({ status: "unknown" as const, detail: "query denied" })],
  ] as const) {
    test(`repair preserves post-failure state and does not start it when it ${label}`, async () => {
      const calls: string[] = [];
      let reads = 0;
      const stale = buildWindowsTaskXml().replace(/<SessionStateChangeTrigger>[\s\S]*?<\/SessionStateChangeTrigger>\s*/gi, "");
      const result = repairService({
        platform: "win32",
        diagnose: () => baseDiag,
        assertEnv: () => {},
        assertAuth: () => {},
        stopScheduler: () => {},
        writeSchedulerAssets: () => {},
        readSchedulerXml: () => { reads += 1; return reads === 1 ? stale : secondRead(); },
        ...(probe ? { probeScheduler: () => { calls.push("probe"); return probe(); } } : {}),
        reregisterScheduler: async () => { calls.push("reregister"); throw new Error("replacement failed"); },
        restoreSchedulerIfAbsent: async () => { calls.push("restore"); },
        startScheduler: () => { calls.push("start"); },
      });
      await expect(result).rejects.toBeInstanceOf(AggregateError);
      expect(calls).toEqual(probe ? ["reregister", "probe"] : ["reregister"]);
    });
  }

  test("repair reports both replacement and absent-task recovery failures", async () => {
    const calls: string[] = [];
    let reads = 0;
    const stale = buildWindowsTaskXml()
      .replace(/<SessionStateChangeTrigger>[\s\S]*?<\/SessionStateChangeTrigger>\s*/gi, "");
    const registrationFailure = new Error("registration rejected");
    const rollbackFailure = new Error("rollback rejected");

    const result = repairService({
      platform: "win32",
      diagnose: () => baseDiag,
      assertEnv: () => { calls.push("env"); },
      assertAuth: () => { calls.push("auth"); },
      stopScheduler: () => { calls.push("stop"); },
      writeSchedulerAssets: () => { calls.push("assets"); },
      readSchedulerXml: () => {
        calls.push("read");
        reads += 1;
        return reads === 1 ? stale : "";
      },
      probeScheduler: () => { calls.push("probe"); return { status: "absent" }; },
      reregisterScheduler: async () => { calls.push("reregister"); throw registrationFailure; },
      restoreSchedulerIfAbsent: async () => { calls.push("restore"); throw rollbackFailure; },
      startScheduler: () => { calls.push("start"); },
      writeSchedulerState: () => { calls.push("state"); },
    });

    await expect(result).rejects.toBeInstanceOf(AggregateError);
    await result.catch(error => {
      expect(error).toBeInstanceOf(AggregateError);
      expect((error as AggregateError).errors).toEqual([registrationFailure, rollbackFailure]);
    });
    expect(calls).toEqual(["env", "auth", "read", "stop", "assets", "reregister", "read", "probe", "restore"]);
  });

  test("repair rejects when nothing is installed", async () => {
    await expect(repairService({
      platform: "win32",
      diagnose: () => ({ ...baseDiag, installed: false, backend: null, summary: "not installed" }),
      writeSchedulerAssets: () => { throw new Error("should not write"); },
      repairSystemd: () => { throw new Error("should not install systemd"); },
    })).rejects.toThrow(/not installed/i);
  });

  test("repair rejects conflict without touching assets", async () => {
    let wrote = false;
    await expect(repairService({
      platform: "win32",
      diagnose: () => ({ ...baseDiag, conflict: true, summary: "CONFLICT" }),
      writeSchedulerAssets: () => { wrote = true; },
      repairSystemd: () => { throw new Error("should not install systemd"); },
    })).rejects.toThrow(/both present/i);
    expect(wrote).toBe(false);
  });

  test("native repair uses the WinSW repair path and refreshes install state", async () => {
    const calls: string[] = [];
    await repairService({
      platform: "win32",
      diagnose: () => ({ ...baseDiag, backend: "native" }),
      assertEnv: () => {},
      assertAuth: () => {},
      repairNative: async () => { calls.push("native"); },
      writeNativeState: () => { calls.push("native-state"); },
      writeSchedulerAssets: () => { calls.push("scheduler"); },
      repairSystemd: () => { calls.push("systemd"); },
    });
    expect(calls).toEqual(["native", "native-state"]);
  });
});

/**
 * `launchctl load` reports failure on stderr and exits 0 for an already-bootstrapped
 * job, so `sh()` (execSync — throws only on a non-zero exit) treated a load that did
 * nothing as success. launchd then kept running the PREVIOUS plist while a freshly
 * written one sat unused, which is the 2026-08-02 report: `epx service` prints a
 * checkmark, `launchctl list` shows the job, and the port answers nothing.
 *
 * Measured on macOS 27.0:
 *   $ launchctl load -w ~/Library/LaunchAgents/com.easyproxy.proxy.plist
 *   Load failed: 5: Input/output error
 *   $ echo $?
 *   0
 */
describe("launchctl load verification", () => {
  describe("launchctlLoadFailed", () => {
    test("detects the legacy load failure that exits 0", () => {
      expect(launchctlLoadFailed(
        "Load failed: 5: Input/output error\nTry running `launchctl bootstrap` as root for richer errors.",
      )).toBe(true);
    });

    test("detects a bootstrap failure", () => {
      expect(launchctlLoadFailed("Bootstrap failed: 37: Operation already in progress")).toBe(true);
    });

    test("stays false for clean output", () => {
      expect(launchctlLoadFailed("")).toBe(false);
    });
  });

  describe("runLaunchctl", () => {
    test("reports ok with trimmed stdout on a clean run", () => {
      const out = runLaunchctl(["print", "gui/501/x"], {
        run: (() => ({ status: 0, stdout: "  ok  ", stderr: "" })) as never,
      });
      // `status` is carried through now: a boolean cannot tell "no such service"
      // (113) from "no such domain" (112), and only the first is an answer.
      expect(out).toEqual({ ok: true, stdout: "ok", stderr: "", status: 0 });
    });

    /**
     * The regression guard. `execFileSync` discards stderr when the child exits 0,
     * so a runner built on it returns stderr:"" here and the whole fix silently
     * no-ops on a real machine while its unit tests stay green.
     */
    test("surfaces stderr even when the child exits 0", () => {
      const out = runLaunchctl(["load", "-w", "/x.plist"], {
        run: (() => ({
          status: 0,
          stdout: "",
          stderr: "Load failed: 5: Input/output error\nTry running `launchctl bootstrap` as root...",
        })) as never,
      });
      expect(out.ok).toBe(true);
      expect(launchctlLoadFailed(out.stderr)).toBe(true);
    });

    test("reports not-ok on a real non-zero exit (bootstrap)", () => {
      const out = runLaunchctl(["bootstrap", "gui/501", "/x.plist"], {
        run: (() => ({ status: 5, stdout: "", stderr: "Bootstrap failed: 5: Input/output error" })) as never,
      });
      expect(out.ok).toBe(false);
      expect(launchctlLoadFailed(out.stderr)).toBe(true);
    });

    test("treats a spawn failure as not-ok rather than success", () => {
      const out = runLaunchctl(["load", "-w", "/x.plist"], {
        run: (() => ({ error: new Error("spawn /bin/launchctl ENOENT"), status: null, stdout: null, stderr: null })) as never,
      });
      expect(out.ok).toBe(false);
      expect(out.stderr).toContain("ENOENT");
    });
  });

  describe("launchdJobMatchesPlist", () => {
    // Shape captured from a real `launchctl print gui/$(id -u)/com.easyproxy.proxy`
    // run on macOS 27.0: the arguments block is tab-indented one level, entries two.
    const cmd = "exec '/pkg/bun' '/pkg/src/cli/index.ts' start --port 10100";
    const printed = (command: string) => [
      "\targuments = {",
      "\t\t/bin/sh",
      "\t\t-lc",
      `\t\tif [ -f '/h/.easyproxy/service-api-token' ]; then EASYPROXY_API_AUTH_TOKEN="$(cat '/h/.easyproxy/service-api-token')"; export EASYPROXY_API_AUTH_TOKEN; fi; ${command}`,
      "\t}",
    ].join("\n");

    test("reports matching when print shows the current arguments", () => {
      expect(launchdJobMatchesPlist(cmd, {
        run: () => ({ ok: true, stdout: printed(cmd), stderr: "" }),
      })).toEqual({ loaded: true, matchesPlist: true });
    });

    test("reports loaded-but-stale when print shows different arguments", () => {
      const old = "exec '/old/pkg/bun' '/old/pkg/src/cli/index.ts' start --port 10100";
      expect(launchdJobMatchesPlist(cmd, {
        run: () => ({ ok: true, stdout: printed(old), stderr: "" }),
      })).toEqual({ loaded: true, matchesPlist: false });
    });

    test("reports not loaded when print fails", () => {
      expect(launchdJobMatchesPlist(cmd, {
        run: () => ({ ok: false, stdout: "", stderr: "Could not find service" }),
      })).toEqual({ loaded: false, matchesPlist: false });
    });
  });


  // #3464. start and status compare the live job against the command the plist SHOULD carry.
  // A launcher install carries the launcher line, so the comparison must follow the recorded
  // install state or every healthy launcher-backed service reads as "an OLDER plist".
  describe("expectedLaunchdCommand follows the recorded launcher", () => {
    const entry = { bun: "/opt/easyproxy/versioned/bun", cli: "/opt/easyproxy/versioned/src/cli/index.ts" };
    const base = { version: 2 as const, codexHome: "/h/.codex", easyproxyHome: "/h/.easyproxy", backend: "scheduler" as const };

    test("a recorded launcher yields the launcher exec line at the installed port", () => {
      const command = expectedLaunchdCommand(14001, {
        state: { ...base, bunPath: entry.bun, cliPath: entry.cli, launcherPath: "/home/u/.local/share/mise/shims/epx" },
        entry,
      });
      expect(command).toContain("exec '/home/u/.local/share/mise/shims/epx' start --port 14001");
      expect(command).not.toContain(entry.cli);
    });

    test("v1 / legacy state without a launcher yields the Bun + CLI pair", () => {
      const command = expectedLaunchdCommand(14001, {
        state: { version: 1, codexHome: "/h/.codex", easyproxyHome: "/h/.easyproxy", bunPath: entry.bun, cliPath: entry.cli },
        entry,
      });
      expect(command).toContain(`exec '${entry.bun}' '${entry.cli}' start --port 14001`);
    });

    test("missing state falls back to the Bun + CLI pair and never re-walks PATH", () => {
      const command = expectedLaunchdCommand(14001, { state: null, entry });
      expect(command).toContain(`exec '${entry.bun}' '${entry.cli}' start --port 14001`);
      expect(command).not.toContain("shims/epx");
    });
  });

  describe("startLaunchd", () => {
    // A runLaunchctl RESULT, not a spawnSync result.
    const failedLoad = () => ({ ok: true, stdout: "", stderr: "Load failed: 5: Input/output error" });
    const cleanLoad = () => ({ ok: true, stdout: "", stderr: "" });
    const readPlist = () => "<plist/>";

    test("returns without consulting launchd when the load is clean", () => {
      expect(() => startLaunchd({
        launchctl: cleanLoad,
        readPlist: () => { throw new Error("must not read a plist on a clean load"); },
        matches: () => { throw new Error("must not be consulted on a clean load"); },
      })).not.toThrow();
    });

    /**
     * launchctl emits `Load failed` for EVERY already-bootstrapped job, including a
     * correct one, so `epx service start` on a healthy service hits it every time.
     * An unconditional throw would break the most common benign invocation.
     */
    test("treats an already-loaded matching job as a no-op", () => {
      const log = spyOn(console, "log").mockImplementation(() => {});
      try {
        expect(() => startLaunchd({
          launchctl: failedLoad, readPlist,
          matches: () => ({ loaded: true, matchesPlist: true }),
        })).not.toThrow();
      } finally {
        log.mockRestore();
      }
    });

    // not.toThrow() alone would still pass if the guard regressed; assert the branch.
    test("says so when the job was already loaded from the current plist", () => {
      const lines: string[] = [];
      const log = spyOn(console, "log").mockImplementation(m => { lines.push(String(m)); });
      try {
        startLaunchd({ launchctl: failedLoad, readPlist, matches: () => ({ loaded: true, matchesPlist: true }) });
      } finally {
        log.mockRestore();
      }
      expect(lines.join("\n")).toContain("already loaded");
    });

    test("throws with the bootout hint when the loaded job is stale", () => {
      expect(() => startLaunchd({
        launchctl: failedLoad, readPlist,
        matches: () => ({ loaded: true, matchesPlist: false }),
      })).toThrow(/bootout/);
    });

    test("throws with the repair hint when no job is loaded", () => {
      // The plist exists (this is an installed service) — reloading it is `repair`,
      // not a re-registration.
      expect(() => startLaunchd({
        launchctl: failedLoad, readPlist,
        matches: () => ({ loaded: false, matchesPlist: false }),
      })).toThrow(/service repair/);
    });
  });

  /**
   * `installLaunchd` coverage lives in `tests/service/launchd-repair.test.ts`. It moved
   * out of this file when the repair protocol grew a no-op pre-check, a plist backup and
   * a rollback: those cases need an injected plist path (os.homedir() ignores HOME, so
   * the suite sandbox does not move `~/Library/LaunchAgents`) and a full fixture per case.
   */
});

/**
 * Registration is not service. `launchctl load` succeeding (or `systemctl enable`,
 * or `schtasks /run`) proves the manager accepted the job, not that the proxy bound
 * a port — so `install`/`start` printed a green checkmark for a service that never
 * served. These helpers answer the second question.
 */
describe("auth preflight retry command (260804 #970 follow-up)", () => {
  // Calls the PRODUCTION selector, not a copy of its logic. An earlier version of this
  // test re-implemented the predicate as a local lambda and would have stayed green with
  // the fix reverted — a guard that cannot fail is worse than no guard.
  test("serviceRetryCommand picks the command that can actually succeed", () => {
    // Registered and healthy enough to refresh in place: repair, no elevation needed.
    expect(serviceRetryCommand({ installed: true, conflict: false })).toBe("epx service repair");
    // Nothing registered: repairService() would refuse, so install is the only option.
    expect(serviceRetryCommand({ installed: false, conflict: false })).toBe("epx service install");
    // Task Scheduler AND WinSW both present: repairService() refuses this outright
    // (see the conflict guard in repairService), and installWindows removes the native
    // backend first, so install is the valid recovery.
    expect(serviceRetryCommand({ installed: true, conflict: true })).toBe("epx service install");
  });
});

describe("service serving confirmation", () => {
  describe("launchdListenPort", () => {
    test("reads the port baked into the plist, not the current config", () => {
      expect(launchdListenPort({
        readPlist: () => "<string>exec '/b' '/c' start --port 18222</string>",
      })).toBe(18222);
    });

    // The command's own Bun/CLI paths precede the argument; a path containing the
    // literal must not shadow it.
    test("prefers the argument tail over a path that looks like one", () => {
      expect(launchdListenPort({
        readPlist: () => "<string>exec '/opt/start --port 9999/bun' '/c' start --port 18222</string>",
      })).toBe(18222);
    });

    test("returns null when there is no port to read", () => {
      expect(launchdListenPort({ readPlist: () => "<string>no port here</string>" })).toBeNull();
    });

    test("rejects out-of-range ports rather than probing them", () => {
      expect(launchdListenPort({ readPlist: () => "<string>start --port 0</string>" })).toBeNull();
      expect(launchdListenPort({ readPlist: () => "<string>start --port 70000</string>" })).toBeNull();
    });

    // Linux/Windows hit this on every call: plistPath() has nothing to read.
    test("returns null when the plist cannot be read", () => {
      expect(launchdListenPort({ readPlist: () => { throw new Error("ENOENT"); } })).toBeNull();
    });
  });

  describe("systemdListenPort", () => {
    test("reads the port out of the unit's ExecStart line", () => {
      expect(systemdListenPort({
        readUnit: () => 'ExecStart="/bin/sh" -lc "exec \'/b\' \'/c\' start --port 18222"\n',
      })).toBe(18222);
    });

    test("returns null when the unit cannot be read", () => {
      expect(systemdListenPort({ readUnit: () => { throw new Error("ENOENT"); } })).toBeNull();
    });

    test("rejects out-of-range ports", () => {
      expect(systemdListenPort({ readUnit: () => "ExecStart=... start --port 0\n" })).toBeNull();
    });
  });

  describe("confirmServiceServing", () => {
    test("returns the baked port once the proxy answers", async () => {
      let calls = 0;
      const out = await confirmServiceServing({
        port: 10100,
        hostname: "127.0.0.1",
        probe: async () => ++calls >= 2,
        sleep: async () => {},
        now: () => 0,
        timeoutMs: 5_000,
      });
      expect(out).toEqual({ ok: true, port: 10100 });
    });

    test("gives up at the deadline instead of hanging", async () => {
      let now = 0;
      const out = await confirmServiceServing({
        port: 10100,
        probe: async () => false,
        sleep: async ms => { now += ms; },
        now: () => now,
        timeoutMs: 2_000,
      });
      expect(out).toEqual({ ok: false, port: 10100 });
    });

    test("probes at least once even with a zero budget", async () => {
      let probes = 0;
      await confirmServiceServing({
        port: 10100,
        probe: async () => { probes += 1; return false; },
        sleep: async () => {},
        now: () => 0,
        timeoutMs: 0,
      });
      // Exactly one. "At least one" would also pass against a version that
      // sleeps and knocks again, which is the opposite of what a zero budget
      // asks for — #3039 relaxed this to toBeGreaterThanOrEqual and that is
      // precisely the assertion the grace probe must not be allowed to satisfy.
      expect(probes).toBe(1);
    });

    // #3009: a Windows cold start does NTFS ACL hardening and previous-session
    // journal recovery before the listener exists, so the service can bind
    // seconds after the deadline and then stay healthy. `epx service repair`
    // reported that as a terminal failure with exit 1, and the caller's fallback
    // is to start a second proxy against a port that is about to be taken.
    test("accepts a service that binds during the grace after the deadline", async () => {
      let now = 0;
      let probes = 0;
      const out = await confirmServiceServing({
        port: 10100,
        // Answers only once the clock is past the deadline, which is the shape
        // the report describes: healthy, just not within the budget.
        probe: async () => { probes += 1; return now > 2_000; },
        sleep: async ms => { now += ms; },
        now: () => now,
        timeoutMs: 2_000,
      });
      expect(out).toEqual({ ok: true, port: 10100 });
      expect(probes).toBeGreaterThan(1);
    });

    test("still fails a service that never binds", async () => {
      let now = 0;
      const out = await confirmServiceServing({
        port: 10100,
        probe: async () => false,
        sleep: async ms => { now += ms; },
        now: () => now,
        timeoutMs: 2_000,
      });
      expect(out).toEqual({ ok: false, port: 10100 });
    });

    // Windows is the platform the extra budget exists for; everything else keeps
    // the original 20s so this cannot slow a healthy Linux install down. Pinned
    // absolutely, not relatively: a relational assertion accepts 21s, and the
    // reported service bound past 20s, so the number is the contract.
    test("gives Windows a longer cold-start budget than the other platforms", () => {
      expect(serviceInstallHealthMs("win32")).toBe(SERVICE_INSTALL_HEALTH_WINDOWS_MS);
      expect(SERVICE_INSTALL_HEALTH_WINDOWS_MS).toBe(45_000);
      expect(serviceInstallHealthMs("linux")).toBe(SERVICE_INSTALL_HEALTH_MS);
      expect(serviceInstallHealthMs("darwin")).toBe(SERVICE_INSTALL_HEALTH_MS);
    });

    // The failure line reports what the run actually spent, not what it was allowed to.
    // With the Windows budget the loop exits at 45s and the post-deadline grace knock
    // adds its 500ms sleep, so the real wait is 45.5s. Reporting the budget printed 45s
    // for a 45.5s wait -- a small gap here, but the same expression understates every
    // future grace the loop grows, and the reader is using this number to judge whether
    // the service was still coming up (#3009).
    test("reports the wait it actually spent, grace knock included", async () => {
      const errors: string[] = [];
      const previousError = console.error;
      const previousExitCode = process.exitCode;
      let now = 0;
      console.error = (...values: unknown[]) => { errors.push(values.join(" ")); };
      try {
        await reportServiceServing("repaired", {
          port: 10100,
          probe: async () => false,
          sleep: async ms => { now += ms; },
          now: () => now,
          timeoutMs: SERVICE_INSTALL_HEALTH_WINDOWS_MS,
        });
        expect(now).toBe(SERVICE_INSTALL_HEALTH_WINDOWS_MS + 500);
        expect(errors.join("\n")).toContain("after 46s");
        expect(errors.join("\n")).not.toContain("45s");
        expect(errors.join("\n")).not.toContain("20s");
      } finally {
        console.error = previousError;
        process.exitCode = previousExitCode ?? 0;
      }
    });

    // A caller that asked not to wait must not be told it waited: with a zero budget
    // confirmServiceServing takes its single probe and skips the grace entirely, so the
    // reported wait is 0 rather than the budget.
    test("reports no wait when the caller asked not to wait", async () => {
      const errors: string[] = [];
      const previousError = console.error;
      const previousExitCode = process.exitCode;
      let now = 0;
      console.error = (...values: unknown[]) => { errors.push(values.join(" ")); };
      try {
        await reportServiceServing("started", {
          port: 10100,
          probe: async () => false,
          sleep: async ms => { now += ms; },
          now: () => now,
          timeoutMs: 0,
        });
        expect(now).toBe(0);
        expect(errors.join("\n")).toContain("after 0s");
      } finally {
        console.error = previousError;
        process.exitCode = previousExitCode ?? 0;
      }
    });

    // A service reinstall invalidates the pidfile, so resolving the target through
    // it (findLiveProxy) would report a serving service as dead. Ask the baked port.
    test("probes the port it was given rather than resolving one", async () => {
      const seen: number[] = [];
      await confirmServiceServing({
        port: 18999,
        probe: async p => { seen.push(p); return true; },
        sleep: async () => {},
        now: () => 0,
      });
      expect(seen).toEqual([18999]);
    });
  });

  /**
   * `epx service status` printed raw `launchctl list` output, which reports a
   * registered job identically whether it is serving, bound to nothing, or running
   * an older plist. The reporter hit exactly that: a checkmark next to a dead port.
   */
  describe("serviceStatusReport", () => {
    const installedDiag = (): ServiceDiagnostic => ({
      supported: true,
      installed: true,
      enabled: true,
      running: true,
      viable: true,
      startable: true,
      stale: false,
      conflict: false,
      backend: "launchd",
      summary: "installed and loaded (launchd)",
    });

    test("reports the serving port when a proxy answers", async () => {
      const out = await serviceStatusReport({
        diagnose: installedDiag,
        serving: async () => ({ ok: true, port: 10100 }),
      });
      expect(out).toContain("Serving on port 10100");
    });

    test("names the log path and the repair command when nothing answers", async () => {
      const out = await serviceStatusReport({
        diagnose: installedDiag,
        serving: async () => ({ ok: false, port: 10100 }),
        matchesPlist: () => ({ loaded: true, matchesPlist: true }),
      });
      expect(out).toContain("no proxy is answering on port 10100");
      // Registered but not serving: repair refreshes it without demanding elevation.
      expect(out).toContain("epx service repair");
      expect(out).toContain("epx start");
    });

    // The injected seam must win on every platform: the default is darwin-gated,
    // the dep is not, so this case has to run on Linux and Windows CI too.
    test("adds the bootout hint when launchd runs an older plist", async () => {
      const out = await serviceStatusReport({
        diagnose: installedDiag,
        serving: async () => ({ ok: false, port: 10100 }),
        matchesPlist: () => ({ loaded: true, matchesPlist: false }),
      });
      expect(out).toContain("OLDER plist");
      expect(out).toContain("bootout");
    });

    test("reports not-installed without probing", async () => {
      let probed = false;
      const out = await serviceStatusReport({
        diagnose: () => ({ ...installedDiag(), installed: false, summary: "not installed" }),
        serving: async () => { probed = true; return { ok: false, port: 0 }; },
      });
      expect(out).toContain("not installed");
      expect(probed).toBe(false);
    });
  });

  /**
   * systemd's analogue of the macOS stale-plist case: writing the unit file does not
   * change the definition systemd has loaded until `daemon-reload`, so `epx service
   * start` would run the PREVIOUS ExecStart.
   */
  describe("systemdNeedsDaemonReload", () => {
    test("detects a unit changed on disk", () => {
      expect(systemdNeedsDaemonReload({ show: () => "NeedDaemonReload=yes" })).toBe(true);
    });

    test("is false when systemd is already in sync", () => {
      expect(systemdNeedsDaemonReload({ show: () => "NeedDaemonReload=no" })).toBe(false);
    });

    // No user bus, or not installed: never block a start we cannot judge.
    test("is false when the query fails", () => {
      expect(systemdNeedsDaemonReload({ show: () => { throw new Error("no bus"); } })).toBe(false);
    });
  });

  test("systemdListenPort reads the port out of a real generated unit", () => {
    expect(systemdListenPort({ readUnit: () => buildUnit() })).toBe(resolveServiceListenPort());
  });

  /**
   * The defect is an ORDERING property of startSystemd, and this host is macOS so the
   * systemd path cannot be executed. Pin the order in source instead — the same
   * instrument this file already uses for the adjacent install-ordering invariant.
   */
  test("service start reloads and restarts systemd for a changed unit", async () => {
    const service = await readText("src/service/systemd.ts");
    const startSystemd = service.slice(
      service.indexOf("function startSystemd()"),
      service.indexOf("function stopSystemd()"),
    );

    const needsReloadAt = startSystemd.indexOf("systemdNeedsDaemonReload()");
    const reloadAt = startSystemd.indexOf("systemctl --user daemon-reload");
    const restartAt = startSystemd.indexOf("systemctl --user restart");
    const startAt = startSystemd.indexOf("systemctl --user start");

    expect(needsReloadAt).toBeGreaterThan(-1);
    expect(needsReloadAt).toBeLessThan(reloadAt);
    expect(reloadAt).toBeLessThan(restartAt);
    // A changed unit must be RESTARTED, not started: `start` is a no-op on an active
    // unit and would leave the stale process running the old ExecStart.
    expect(restartAt).toBeLessThan(startAt);
  });

  /**
   * Windows bakes the port into two different artifacts depending on backend: the
   * scheduler wrapper (`easyproxy-service.cmd`) and the WinSW XML. Both must be
   * readable or `start` probes a port the service was never told to use.
   */
  describe("windowsListenPort", () => {
    test("reads the port baked into the scheduler wrapper", () => {
      expect(windowsListenPort({
        readScript: () => '"%EPX_BUN%" "%EPX_CLI%" start --port 18222 >>"%LOG%" 2>&1',
      })).toBe(18222);
    });

    // Every `set "…"` line precedes the exec line, so a decoy in a path must lose.
    test("prefers the argument tail over a path that looks like one", () => {
      expect(windowsListenPort({
        readScript: () => 'set "EPX_BUN=C:\\start --port 9999\\bun.exe"\r\n"%EPX_BUN%" "%EPX_CLI%" start --port 18222\r\n',
      })).toBe(18222);
    });

    test("returns null when the wrapper cannot be read", () => {
      expect(windowsListenPort({ readScript: () => { throw new Error("ENOENT"); } })).toBeNull();
    });

    test("rejects out-of-range ports", () => {
      expect(windowsListenPort({ readScript: () => "start --port 0 " })).toBeNull();
      expect(windowsListenPort({ readScript: () => "start --port 70000 " })).toBeNull();
    });

    // The generated wrapper is the real contract; assert against it, not a sketch.
    test("reads the port out of a real generated wrapper", () => {
      expect(windowsListenPort({ readScript: () => buildWindowsServiceScript() }))
        .toBe(resolveServiceListenPort());
    });
  });

  describe("winswListenPort", () => {
    test("reads the port out of the WinSW <arguments> element", () => {
      expect(winswListenPort({
        readXml: () => "  <arguments>&quot;C:\\pkg\\cli.ts&quot; start --port 18222</arguments>",
      })).toBe(18222);
    });

    // Scheduler install, or any non-Windows host: the XML is simply absent.
    test("returns null when the XML cannot be read", () => {
      expect(winswListenPort({ readXml: () => { throw new Error("ENOENT"); } })).toBeNull();
    });

    test("reads the port out of a real generated WinSW XML", () => {
      const xml = buildWinswXml({ bun: "C:\\pkg\\bun.exe", bunRuntimeSource: "bundled", cli: "C:\\pkg\\src\\cli\\index.ts" });
      expect(winswListenPort({ readXml: () => xml })).toBe(resolveServiceListenPort());
    });
  });
});

// #2107 baked the outbound proxy environment into the installed service definition, and a
// proxy URL routinely carries user:password. That made these files credential-bearing, so
// they must not be written at the umask default.
describe("service definitions are not world-readable", () => {
  const modeOf = (path: string): string => (statSync(path).mode & 0o777).toString(8);

  // Windows does not implement POSIX permission bits — Bun reports 0666 for an ordinary
  // file regardless of what `mode` asked for, and the real boundary there is the NTFS ACL
  // applied by hardenSecretPath. Asserting the octal on Windows tests the emulation layer
  // rather than the security property, so these three pin the POSIX half only. The Windows
  // half is covered by the credential-detection tests below, which decide whether that ACL
  // is applied strictly.
  const posixOnly = process.platform === "win32" ? test.skip : test;

  posixOnly("a freshly written definition is owner-only", () => {
    const dir = mkdtempSync(join(tmpdir(), "epx-service-mode-"));
    try {
      const path = join(dir, "unit");
      writeServiceDefinitionFile(path, buildUnit(resolvedProxyEnv({ HTTP_PROXY: "http://u:p@127.0.0.1:7890" })), "utf8");

      expect(modeOf(path)).toBe("600");
      // The credential is still written — this test pins who can read it, not that it is absent.
      expect(readFileSync(path, "utf8")).toContain("u:p@127.0.0.1");
    } finally {
      removeTreeWithRetry(dir);
    }
  });

  posixOnly("an install over a loose definition from an older version tightens it", () => {
    // `mode` applies only on creation, so a reinstall would otherwise leave 0644 standing.
    const dir = mkdtempSync(join(tmpdir(), "epx-service-mode-"));
    try {
      const path = join(dir, "plist");
      writeFileSync(path, "stale", { encoding: "utf8", mode: 0o644 });
      expect(modeOf(path)).toBe("644");

      writeServiceDefinitionFile(path, buildPlist(resolvedProxyEnv({})), "utf8");

      expect(modeOf(path)).toBe("600");
    } finally {
      removeTreeWithRetry(dir);
    }
  });

  posixOnly("utf16le scheduler assets take the same mode", () => {
    const dir = mkdtempSync(join(tmpdir(), "epx-service-mode-"));
    try {
      const path = join(dir, "task.xml");
      writeServiceDefinitionFile(path, "\uFEFF<Task />", "utf16le");

      expect(modeOf(path)).toBe("600");
    } finally {
      removeTreeWithRetry(dir);
    }
  });
});

// A pre-promotion audit flagged that this file's proxy-credential write used a soft-failing
// Windows ACL while the two adjacent secret writes — the API token and the install state —
// both fail closed. On Windows the POSIX mode bits are advisory, so a soft ACL failure can
// leave a proxy password readable by other local principals.
describe("credential-bearing definitions harden the Windows ACL strictly", () => {
  test("a proxy URL with userinfo is treated as a secret publication", () => {
    // `pw@chatgpt.com` is the repo's existing URL-userinfo fixture: the privacy scanner
    // reads "pw@host" as an email otherwise, and this exact pair is already allowlisted for
    // tests/ (scripts/privacy-scan.ts:102). The shape under test is the userinfo authority,
    // not the particular credential.
    const unit = buildUnit(resolvedProxyEnv({ HTTPS_PROXY: "https://user:pw@chatgpt.com:8080" }));

    expect(definitionCarriesCredential(unit)).toBe(true);
  });

  test("a bare proxy URL is not a secret, so an icacls stall must not fail the install", () => {
    // Before #2107 these files had no hardening at all; refusing an install over a stall
    // would regress a user who has nothing to protect.
    const unit = buildUnit(resolvedProxyEnv({ HTTP_PROXY: "http://127.0.0.1:7890", NO_PROXY: "localhost" }));

    expect(definitionCarriesCredential(unit)).toBe(false);
  });

  test("lower-case spellings and the plist form are covered too", () => {
    const plist = buildPlist(resolvedProxyEnv({ all_proxy: "socks5://u:p@127.0.0.1:1080" }));

    expect(definitionCarriesCredential(plist)).toBe(true);
  });

  test("a definition with no proxy env at all carries no credential", () => {
    expect(definitionCarriesCredential(buildUnit(resolvedProxyEnv({})))).toBe(false);
  });
});
