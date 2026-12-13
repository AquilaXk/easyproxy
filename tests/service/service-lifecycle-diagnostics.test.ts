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

const TEST_DIR = join(import.meta.dir, ".tmp-service-lifecycle-test");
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


describe("service lifecycle cleanup ordering", () => {
  test("an armed test cannot fall through to a live Task Scheduler mutation", async () => {
    mkdirSync(TEST_DIR, { recursive: true });
    const attemptNonce = "test-home-guard-registration";
    const xmlPath = join(TEST_DIR, "guarded-task.xml");
    writeFileSync(
      xmlPath,
      `\uFEFF${buildWindowsTaskXml(undefined, undefined, attemptNonce)}`,
      { encoding: "utf16le" },
    );
    const observedCalls: string[][] = [];
    serviceModule.setQuerySchtasksForTests(args => {
      observedCalls.push([...args]);
      return "";
    });
    try {
      await expect(registerFreshWindowsSchedulerTask(xmlPath, attemptNonce)).rejects.toThrow(
        "refusing to mutate the machine-global Windows Task Scheduler from an armed test process",
      );
      // The guard runs before even the test recorder. Before this regression fix the recorder
      // receives `/create /tn easyproxy-proxy ... /f`, proving the live runner was reachable.
      expect(observedCalls).toEqual([]);
    } finally {
      serviceModule.setQuerySchtasksForTests(null);
    }
  });

  test("an armed partial install cannot fall through to live native-service removal", async () => {
    const calls: string[] = [];
    await expect(installFreshWindowsSchedulerSafely({
      stageRegistrationXml: () => { calls.push("stage"); return "attempt.xml"; },
      register: async () => { calls.push("register"); },
      recordOwnership: () => { calls.push("record-ownership"); return true; },
      prepare: async () => { calls.push("prepare"); },
      // Intentionally omit removeNativeService: the production default must fail closed.
      publishAssets: () => { calls.push("publish-assets"); },
      runTask: () => { calls.push("run-task"); },
      writeState: () => { calls.push("write-state"); },
      rollbackTask: async () => { calls.push("rollback-task"); return null; },
      removeStagedXml: () => { calls.push("remove-stage"); },
    })).rejects.toThrow(
      "refusing to mutate the machine-global Windows native service from an armed test process",
    );
    expect(calls).toEqual([
      "stage",
      "register",
      "remove-stage",
      "record-ownership",
      "prepare",
      "rollback-task",
    ]);
  });

  test("native service switch treats unknown as installed and requires confirmed absence", () => {
    const calls: string[] = [];
    const statuses: Array<"unknown" | "stopped" | "nonexistent"> = [
      "unknown",
      "stopped",
      "unknown",
      "nonexistent",
    ];
    removeNativeWindowsServiceForScheduler({
      status: () => {
        calls.push("status");
        return statuses.shift() ?? "nonexistent";
      },
      uninstall: () => { calls.push("uninstall"); },
      sleep: () => { calls.push("sleep"); },
    });
    expect(calls).toEqual([
      "status",
      "uninstall",
      "status",
      "sleep",
      "status",
      "sleep",
      "status",
    ]);

    expect(() => removeNativeWindowsServiceForScheduler({
      status: () => "stopped",
      uninstall: () => {},
      sleep: () => {},
      settleChecks: 3,
    })).toThrow(/could not be re-verified/);
  });

  const registrationAttemptNonce = "service-test-attempt";

  test("rollback preserves a task owned by another install attempt and reports residual state", async () => {
    const deleteCalls: string[] = [];
    const rollbackOwned = (serviceModule as unknown as {
      rollbackWindowsSchedulerTaskOwnedByAttempt: (
        attemptNonce: string,
        taskName: string,
        deps: {
          queryXml: () => string;
          deleteTask: () => Promise<void>;
          probe: () => { status: "absent" | "present" | "unknown"; detail: string };
        },
      ) => Promise<string | null>;
    }).rollbackWindowsSchedulerTaskOwnedByAttempt;

    const result = await rollbackOwned("attempt-a", "easyproxy-proxy", {
      queryXml: () => buildWindowsTaskXml("ignored.cmd", "launcher.vbs", "attempt-b"),
      deleteTask: async () => { deleteCalls.push("delete"); },
      probe: () => ({ status: "present", detail: "present" }),
    });

    expect(deleteCalls).toEqual([]);
    expect(result).toContain("ownership could not be proven");
    expect(result).toContain("Residual scheduler state: task easyproxy-proxy remains registered");
  });

  test("rollback deletes a task carrying this install attempt's nonce", async () => {
    const deleteCalls: string[] = [];
    const rollbackOwned = (serviceModule as unknown as {
      rollbackWindowsSchedulerTaskOwnedByAttempt: (
        attemptNonce: string,
        taskName: string,
        deps: {
          queryXml: () => string;
          deleteTask: () => Promise<void>;
          probe: () => { status: "absent" | "present" | "unknown"; detail: string };
        },
      ) => Promise<string | null>;
    }).rollbackWindowsSchedulerTaskOwnedByAttempt;

    const result = await rollbackOwned("attempt-a", "easyproxy-proxy", {
      queryXml: () => buildWindowsTaskXml("ignored.cmd", "launcher.vbs", "attempt-a"),
      deleteTask: async () => { deleteCalls.push("delete"); },
      probe: () => ({ status: "absent", detail: "absent" }),
    });

    expect(deleteCalls).toEqual(["delete"]);
    expect(result).toBeNull();
  });

  test("fresh registration elevates only the fixed create after a structured denial", async () => {
    const calls: string[] = [];
    const parent = mkdtempSync(join(tmpdir(), "epx-service-fixed-create-"));
    const stagedXml = join(parent, "attempt.xml");
    const expectedArgs = buildWindowsSchtasksCreateArgsForXml(stagedXml, false);
    const expectedXml = buildWindowsTaskXml(undefined, undefined, registrationAttemptNonce);
    try {
      writeFileSync(stagedXml, `\uFEFF${expectedXml}`, "utf16le");
      await registerFreshWindowsSchedulerTask(stagedXml, registrationAttemptNonce, {
        create: args => {
          calls.push(`create:${args.join(" ")}`);
          throw new WindowsSchtasksError("create", "access-denied", "denied");
        },
        elevate: async (taskName, xml, replace, previousXml) => {
          calls.push(`elevate:${taskName}`);
          expect(xml).toBe(expectedXml.trimEnd());
          expect(replace).toBe(false);
          expect(previousXml).toBeUndefined();
        },
        probe: () => ({ status: "present", detail: "present" }),
        queryXml: () => expectedXml,
        rollback: async () => { calls.push("rollback"); return null; },
      });

      expect(calls).toEqual([
        `create:${expectedArgs.join(" ")}`,
        "elevate:easyproxy-proxy",
      ]);
    } finally {
      removeTreeWithRetry(parent);
    }
  });

  test("fresh registration UAC denial returns before task probing or cleanup", async () => {
    const calls: string[] = [];
    const parent = mkdtempSync(join(tmpdir(), "epx-service-uac-denial-"));
    const stagedXml = join(parent, "attempt.xml");
    try {
      writeFileSync(stagedXml, `\uFEFF${buildWindowsTaskXml(undefined, undefined, registrationAttemptNonce)}`, "utf16le");
      await expect(registerFreshWindowsSchedulerTask(stagedXml, registrationAttemptNonce, {
        create: () => {
          calls.push("create");
          throw new WindowsSchtasksError("create", "access-denied", "denied");
        },
        elevate: async () => { calls.push("elevate"); throw new Error("UAC cancelled"); },
        probe: () => { calls.push("probe"); return { status: "present", detail: "present" }; },
        queryXml: () => { calls.push("query"); return buildWindowsTaskXml(undefined, undefined, registrationAttemptNonce); },
        rollback: async () => { calls.push("rollback"); return null; },
      })).rejects.toThrow("UAC cancelled");

      expect(calls).toEqual(["create", "elevate"]);
    } finally {
      removeTreeWithRetry(parent);
    }
  });

  test("fresh registration never elevates an unstructured scheduler failure", async () => {
    const calls: string[] = [];
    const parent = mkdtempSync(join(tmpdir(), "epx-service-unstructured-"));
    const stagedXml = join(parent, "attempt.xml");
    try {
      writeFileSync(stagedXml, `\uFEFF${buildWindowsTaskXml(undefined, undefined, registrationAttemptNonce)}`, "utf16le");
      await expect(registerFreshWindowsSchedulerTask(stagedXml, registrationAttemptNonce, {
        create: () => { calls.push("create"); throw new Error("scheduler unavailable"); },
        elevate: async () => { calls.push("elevate"); },
        probe: () => { calls.push("probe"); return { status: "present", detail: "present" }; },
        queryXml: () => buildWindowsTaskXml(undefined, undefined, registrationAttemptNonce),
        rollback: async () => { calls.push("rollback"); return null; },
      })).rejects.toThrow("scheduler unavailable");

      expect(calls).toEqual(["create"]);
    } finally {
      removeTreeWithRetry(parent);
    }
  });

  test("create success followed by proven absence does not request a pointless rollback UAC", async () => {
    const calls: string[] = [];
    const parent = mkdtempSync(join(tmpdir(), "epx-service-proven-absence-"));
    const stagedXml = join(parent, "attempt.xml");
    try {
      writeFileSync(stagedXml, `\uFEFF${buildWindowsTaskXml(undefined, undefined, registrationAttemptNonce)}`, "utf16le");
      await expect(registerFreshWindowsSchedulerTask(stagedXml, registrationAttemptNonce, {
        create: () => { calls.push("create"); },
        elevate: async () => { calls.push("elevate"); },
        probe: () => { calls.push("probe"); return { status: "absent", detail: "absent" }; },
        queryXml: () => { calls.push("query"); return buildWindowsTaskXml(undefined, undefined, registrationAttemptNonce); },
        rollback: async () => { calls.push("rollback"); return null; },
      })).rejects.toThrow(/registration is absent/);

      expect(calls).toEqual(["create", "probe"]);
    } finally {
      removeTreeWithRetry(parent);
    }
  });

  test("fresh registration requires the live Task Scheduler XML before cleanup can begin", async () => {
    const calls: string[] = [];
    const parent = mkdtempSync(join(tmpdir(), "epx-service-live-xml-"));
    const xml = join(parent, "attempt.xml");
    try {
      writeFileSync(xml, `\uFEFF${buildWindowsTaskXml(undefined, undefined, registrationAttemptNonce)}`, "utf16le");
      await expect(registerFreshWindowsSchedulerTask(xml, registrationAttemptNonce, {
        create: () => { calls.push("create"); },
        probe: () => { calls.push("probe"); return { status: "present", detail: "present" }; },
        queryXml: () => { calls.push("query"); throw new Error("query denied"); },
        rollback: async () => { calls.push("rollback"); return null; },
      })).rejects.toThrow(/live XML could not be verified/);

      expect(calls).toEqual(["create", "probe", "query", "rollback"]);
    } finally {
      removeTreeWithRetry(parent);
    }
  });

  test("fresh registration elevation uses captured XML bytes after the staged file changes", async () => {
    const parent = mkdtempSync(join(tmpdir(), "epx-service-elevated-xml-"));
    const xmlPath = join(parent, "attempt.xml");
    const originalXml = buildWindowsTaskXml(undefined, undefined, registrationAttemptNonce);
    const foreignXml = buildWindowsTaskXml("C:\\foreign.cmd", undefined, "foreign-attempt");
    let elevatedXml = "";
    try {
      writeFileSync(xmlPath, `\uFEFF${originalXml}`, "utf16le");
      await registerFreshWindowsSchedulerTask(xmlPath, registrationAttemptNonce, {
        create: () => {
          writeFileSync(xmlPath, `\uFEFF${foreignXml}`, "utf16le");
          throw new WindowsSchtasksError("create", "access-denied", "denied");
        },
        elevate: async (taskName, xml) => {
          expect(taskName).toBe("easyproxy-proxy");
          elevatedXml = xml;
        },
        probe: () => ({ status: "present", detail: "present" }),
        queryXml: () => originalXml,
        rollback: async () => null,
      });

      expect(elevatedXml).toContain(`install-attempt=${registrationAttemptNonce}`);
      expect(elevatedXml).not.toContain("foreign-attempt");
    } finally {
      removeTreeWithRetry(parent);
    }
  });

  test("fresh registration rejects a staged definition owned by another attempt before create", async () => {
    const parent = mkdtempSync(join(tmpdir(), "epx-service-foreign-stage-"));
    const xmlPath = join(parent, "attempt.xml");
    const calls: string[] = [];
    try {
      writeFileSync(
        xmlPath,
        `\uFEFF${buildWindowsTaskXml(undefined, undefined, "foreign-attempt")}`,
        "utf16le",
      );
      await expect(registerFreshWindowsSchedulerTask(xmlPath, registrationAttemptNonce, {
        create: () => { calls.push("create"); },
        elevate: async () => { calls.push("elevate"); },
        probe: () => { calls.push("probe"); return { status: "present", detail: "present" }; },
        queryXml: () => { calls.push("query"); return ""; },
        rollback: async () => { calls.push("rollback"); return null; },
      })).rejects.toThrow(/ownership or shape validation/);

      expect(calls).toEqual([]);
    } finally {
      removeTreeWithRetry(parent);
    }
  });

  test("fresh Windows scheduler install gets registration approval before destructive cleanup", async () => {
    const calls: string[] = [];
    let stagedNonce = "";
    await installFreshWindowsSchedulerSafely({
      stageRegistrationXml: nonce => { stagedNonce = nonce; calls.push("stage"); return "attempt.xml"; },
      register: async (path, nonce) => {
        expect(nonce).toBe(stagedNonce);
        calls.push(`register:${path}`);
      },
      recordOwnership: () => { calls.push("record-ownership"); return true; },
      prepare: async () => { calls.push("prepare:stop-managers-and-proxy"); },
      removeNativeService: () => { calls.push("remove-native-service"); },
      publishAssets: () => { calls.push("publish-assets"); },
      verifyBeforeRun: nonce => { expect(nonce).toBe(stagedNonce); calls.push("verify-before-run"); },
      runTask: () => { calls.push("run-task"); },
      writeState: () => { calls.push("write-state"); },
      rollbackTask: async () => { calls.push("rollback-task"); return null; },
      removeStagedXml: path => { calls.push(`remove:${path}`); },
    });

    expect(calls).toEqual([
      "stage",
      "register:attempt.xml",
      "remove:attempt.xml",
      "record-ownership",
      "prepare:stop-managers-and-proxy",
      "remove-native-service",
      "publish-assets",
      "verify-before-run",
      "run-task",
      "write-state",
    ]);
    expect(stagedNonce).not.toBe("");
  });

  for (const [label, unreadable] of [
    ["is empty", () => ""],
    ["throws", () => { throw new Error("query denied"); }],
  ] as const) {
    test(`fresh scheduler install retries when the pre-start registration ${label} transiently`, async () => {
      const calls: string[] = [];
      const delays: number[] = [];
      let reads = 0;
      let stagedNonce = "";

      await installFreshWindowsSchedulerSafely({
        stageRegistrationXml: nonce => {
          stagedNonce = nonce;
          calls.push("stage");
          return "attempt.xml";
        },
        register: async () => { calls.push("register"); },
        recordOwnership: () => { calls.push("record-ownership"); return true; },
        prepare: async () => { calls.push("prepare"); },
        removeNativeService: () => { calls.push("remove-native-service"); },
        publishAssets: () => { calls.push("publish-assets"); },
        readSchedulerXml: () => {
          calls.push("read");
          reads += 1;
          return reads === 1
            ? unreadable()
            : buildWindowsTaskXml(undefined, undefined, stagedNonce);
        },
        settleSchedulerRead: delayMs => { calls.push(`settle:${delayMs}`); delays.push(delayMs); },
        runTask: () => { calls.push("run-task"); },
        writeState: () => { calls.push("write-state"); },
        rollbackTask: async () => { calls.push("rollback-task"); return null; },
        removeStagedXml: () => { calls.push("remove-stage"); },
      });

      expect(calls).toEqual([
        "stage",
        "register",
        "remove-stage",
        "record-ownership",
        "prepare",
        "remove-native-service",
        "publish-assets",
        "read",
        "settle:50",
        "read",
        "run-task",
        "write-state",
      ]);
      expect(delays).toEqual([50]);
    });
  }

  test("fresh scheduler staging hardens its private directory and XML before registration", async () => {
    const parent = mkdtempSync(join(tmpdir(), "epx-service-stage-order-"));
    const stageDir = join(parent, "private-stage");
    const calls: string[] = [];
    try {
      await installFreshWindowsSchedulerSafely({
        stageRegistrationXml: nonce => serviceModule.stageWindowsSchedulerRegistrationXml(nonce, {
          createStageDir: () => {
            mkdirSync(stageDir, { mode: 0o700 });
            calls.push("create-stage-dir");
            return stageDir;
          },
          hardenDir: () => { calls.push("harden-dir"); },
          writeXml: (path, contents) => {
            calls.push("write-xml");
            writeFileSync(path, contents, { encoding: "utf16le", flag: "wx" });
          },
          hardenPath: () => { calls.push("harden-xml"); },
        }),
        register: async path => {
          calls.push("register");
          expect(existsSync(path)).toBe(true);
        },
        recordOwnership: () => true,
        prepare: async () => {},
        removeNativeService: () => {},
        publishAssets: () => {},
        verifyBeforeRun: () => {},
        runTask: () => {},
        writeState: () => {},
        rollbackTask: async () => null,
      });

      expect(calls).toEqual([
        "create-stage-dir",
        "harden-dir",
        "write-xml",
        "harden-xml",
        "register",
      ]);
      expect(existsSync(stageDir)).toBe(false);
    } finally {
      removeTreeWithRetry(parent);
    }
  });

  test("fresh scheduler staging removes a partially-written private directory on failure", () => {
    const parent = mkdtempSync(join(tmpdir(), "epx-service-stage-failure-"));
    const stageDir = join(parent, "private-stage");
    try {
      expect(() => serviceModule.stageWindowsSchedulerRegistrationXml("attempt", {
        createStageDir: () => {
          mkdirSync(stageDir, { mode: 0o700 });
          return stageDir;
        },
        hardenDir: () => {},
        writeXml: (path, contents) => {
          writeFileSync(path, contents, "utf16le");
          throw new Error("synthetic partial write failure");
        },
        hardenPath: () => { throw new Error("must not harden after write failure"); },
      })).toThrow("synthetic partial write failure");
      expect(existsSync(stageDir)).toBe(false);
    } finally {
      removeTreeWithRetry(parent);
    }
  });

  test("UAC cancellation removes only staged XML and never enters cleanup or asset publication", async () => {
    const calls: string[] = [];
    mkdirSync(TEST_DIR, { recursive: true });
    const routingPath = join(TEST_DIR, "config.toml");
    const routingBefore = 'openai_base_url = "http://127.0.0.1:10100/v1"\nmodel_catalog_json = "keep.json"\n';
    writeFileSync(routingPath, routingBefore, "utf8");
    await expect(installFreshWindowsSchedulerSafely({
      stageRegistrationXml: () => { calls.push("stage"); return "attempt.xml"; },
      register: async path => {
        calls.push(`register:${path}`);
        throw new Error("UAC prompt was cancelled");
      },
      recordOwnership: () => { calls.push("record-ownership"); return true; },
      prepare: async () => { calls.push("prepare"); },
      removeNativeService: () => { calls.push("remove-native-service"); },
      publishAssets: () => { calls.push("publish-assets"); },
      runTask: () => { calls.push("run-task"); },
      writeState: () => { calls.push("write-state"); },
      rollbackTask: async () => { calls.push("rollback-task"); return null; },
      removeStagedXml: path => { calls.push(`remove:${path}`); },
    })).rejects.toThrow("UAC prompt was cancelled");

    expect(calls).toEqual([
      "stage",
      "register:attempt.xml",
      "remove:attempt.xml",
    ]);
    expect(readFileSync(routingPath, "utf8")).toBe(routingBefore);
  });

  test("a pre-run commit failure rolls back only the newly-created registration", async () => {
    const calls: string[] = [];
    await expect(installFreshWindowsSchedulerSafely({
      stageRegistrationXml: () => "attempt.xml",
      register: async () => { calls.push("register"); },
      recordOwnership: () => { calls.push("record-ownership"); return true; },
      prepare: async () => { calls.push("prepare"); throw new Error("standalone stop failed"); },
      removeNativeService: () => { calls.push("remove-native-service"); },
      publishAssets: () => { calls.push("publish-assets"); },
      runTask: () => { calls.push("run-task"); },
      writeState: () => { calls.push("write-state"); },
      rollbackTask: async () => { calls.push("rollback-task"); return null; },
      removeStagedXml: () => { calls.push("remove-stage"); },
    })).rejects.toThrow(/previous proxy\/routing state was not assumed restored/);

    expect(calls).toEqual(["register", "remove-stage", "record-ownership", "prepare", "rollback-task"]);
  });

  test("fresh scheduler install rolls back before publication when native service removal fails", async () => {
    const calls: string[] = [];
    await expect(installFreshWindowsSchedulerSafely({
      stageRegistrationXml: () => "attempt.xml",
      register: async () => { calls.push("register"); },
      recordOwnership: () => { calls.push("record-ownership"); return true; },
      prepare: async () => { calls.push("prepare"); },
      removeNativeService: () => { calls.push("remove-native-service"); throw new Error("native service remains"); },
      publishAssets: () => { calls.push("publish-assets"); },
      runTask: () => { calls.push("run-task"); },
      writeState: () => { calls.push("write-state"); },
      rollbackTask: async () => { calls.push("rollback-task"); return null; },
      removeStagedXml: () => { calls.push("remove-stage"); },
    })).rejects.toThrow("native service remains");

    expect(calls).toEqual([
      "register",
      "remove-stage",
      "record-ownership",
      "prepare",
      "remove-native-service",
      "rollback-task",
    ]);
  });

  test("fresh scheduler install removes staging before initializing config ownership", async () => {
    const parent = mkdtempSync(join(tmpdir(), "epx-service-fresh-ownership-"));
    const home = join(parent, "config");
    const previousHome = process.env.EASYPROXY_HOME;
    process.env.EASYPROXY_HOME = home;
    let stagedPath = "";
    try {
      // Seed the exact stale-null lifecycle: a conservative legacy refusal is cached,
      // then the same root is deleted before this long-lived process installs fresh.
      mkdirSync(home, { recursive: true });
      writeFileSync(join(home, "legacy.txt"), "keep", "utf8");
      expect(recordOwnedConfigPath(home, join(home, "service-state.json"))).toBe(false);
      removeTreeWithRetry(home);

      await installFreshWindowsSchedulerSafely({
        register: async path => {
          stagedPath = path;
          expect(existsSync(path)).toBe(true);
          expect(path.startsWith(tmpdir())).toBe(true);
          expect(existsSync(home)).toBe(false);
        },
        prepare: async () => {},
        removeNativeService: () => {},
        publishAssets: () => {},
        verifyBeforeRun: () => {},
        runTask: () => {},
        writeState: () => {},
        rollbackTask: async () => null,
      });

      expect(stagedPath.startsWith(home)).toBe(false);
      expect(existsSync(stagedPath)).toBe(false);
      expect(existsSync(join(stagedPath, ".."))).toBe(false);
      expect(JSON.parse(readFileSync(join(home, CONFIG_OWNER_FILE), "utf8"))).toMatchObject({ version: 1 });
      const manifest = JSON.parse(readFileSync(join(home, CONFIG_UNINSTALL_MANIFEST), "utf8")) as { paths: string[] };
      expect(manifest.paths).toContain("service-state.json");
      expect(removeOwnedConfigState(home)).toEqual({ status: "removed", residualPaths: [] });
      expect(existsSync(home)).toBe(false);
    } finally {
      if (previousHome === undefined) delete process.env.EASYPROXY_HOME;
      else process.env.EASYPROXY_HOME = previousHome;
      removeOwnedConfigState(home);
      removeTreeWithRetry(parent);
    }
  });

  test("fresh scheduler install rolls back before cleanup when a new config root cannot be claimed", async () => {
    const parent = mkdtempSync(join(tmpdir(), "epx-service-ownership-race-"));
    const home = join(parent, "config");
    const foreign = join(home, "foreign.txt");
    const calls: string[] = [];
    const previousHome = process.env.EASYPROXY_HOME;
    process.env.EASYPROXY_HOME = home;
    let stagedPath = "";
    try {
      await expect(installFreshWindowsSchedulerSafely({
        register: async path => {
          stagedPath = path;
          calls.push("register");
          mkdirSync(home, { recursive: true });
          writeFileSync(foreign, "keep", "utf8");
        },
        prepare: async () => { calls.push("prepare"); },
        removeNativeService: () => { calls.push("remove-native-service"); },
        publishAssets: () => { calls.push("publish-assets"); },
        runTask: () => { calls.push("run-task"); },
        writeState: () => { calls.push("write-state"); },
        rollbackTask: async () => { calls.push("rollback-task"); return null; },
      })).rejects.toThrow(/fresh EasyProxy config root could not be claimed/);

      expect(calls).toEqual(["register", "rollback-task"]);
      expect(readFileSync(foreign, "utf8")).toBe("keep");
      expect(existsSync(join(home, CONFIG_OWNER_FILE))).toBe(false);
      expect(existsSync(join(home, CONFIG_UNINSTALL_MANIFEST))).toBe(false);
      expect(existsSync(stagedPath)).toBe(false);
    } finally {
      if (previousHome === undefined) delete process.env.EASYPROXY_HOME;
      else process.env.EASYPROXY_HOME = previousHome;
      removeOwnedConfigState(home);
      removeTreeWithRetry(parent);
    }
  });

  test("a fresh install that changes before start is preserved and never run", async () => {
    const calls: string[] = [];
    await expect(installFreshWindowsSchedulerSafely({
      stageRegistrationXml: () => "attempt.xml",
      register: async () => { calls.push("register"); },
      recordOwnership: () => { calls.push("record-ownership"); return true; },
      prepare: async () => { calls.push("prepare"); },
      removeNativeService: () => { calls.push("remove-native-service"); },
      publishAssets: () => { calls.push("publish-assets"); },
      verifyBeforeRun: () => {
        calls.push("verify-before-run");
        throw new Error("The fresh Task Scheduler registration changed before start; it was preserved and not run.");
      },
      runTask: () => { calls.push("run-task"); },
      writeState: () => { calls.push("write-state"); },
      rollbackTask: async () => { calls.push("rollback-task"); return null; },
      removeStagedXml: () => { calls.push("remove-stage"); },
    })).rejects.toThrow(/changed before start; it was preserved and not run/);

    // The task is never started and install state is never published, so a task that another
    // process registered under the fixed name cannot be adopted as this attempt's own.
    expect(calls).toEqual([
      "register",
      "remove-stage",
      "record-ownership",
      "prepare",
      "remove-native-service",
      "publish-assets",
      "verify-before-run",
      "rollback-task",
    ]);
  });

  test("a state-write failure leaves the already-started task for explicit diagnosis", async () => {
    const calls: string[] = [];
    await expect(installFreshWindowsSchedulerSafely({
      stageRegistrationXml: () => "attempt.xml",
      register: async () => { calls.push("register"); },
      recordOwnership: () => { calls.push("record-ownership"); return true; },
      prepare: async () => { calls.push("prepare"); },
      removeNativeService: () => { calls.push("remove-native-service"); },
      publishAssets: () => { calls.push("publish-assets"); },
      verifyBeforeRun: () => { calls.push("verify-before-run"); },
      runTask: () => { calls.push("run-task"); },
      writeState: () => { calls.push("write-state"); throw new Error("state write failed"); },
      rollbackTask: async () => { calls.push("rollback-task"); return null; },
      removeStagedXml: () => { calls.push("remove-stage"); },
    })).rejects.toThrow(/task was left in place/);

    expect(calls).toEqual([
      "register",
      "remove-stage",
      "record-ownership",
      "prepare",
      "remove-native-service",
      "publish-assets",
      "verify-before-run",
      "run-task",
      "write-state",
    ]);
  });

  test("Windows service install runs the checked stop, the standalone stop and Part B before loading assets", async () => {
    const calls: string[] = [];
    await installServiceSafely("native", () => { calls.push("install:native"); }, {
      platform: "win32",
      // #7771: Part A stops every registered manager (both on a conflicting install) and ends the bound wrappers.
      windowsPartA: async () => { calls.push("partA"); return partAResult("stopped"); },
      windowsPartB: async () => { calls.push("partB"); return partBResult("freed"); },
      stopTrackedProxy: async () => { calls.push("stop:standalone"); },
    });
    expect(calls).toEqual(["partA", "stop:standalone", "partB", "install:native"]);
  });

  test("legacy systemd reports an absent unit without stopping cleanup or blocking install", async () => {
    const commands: string[] = [];
    const manager = systemdServiceInstallCleanupOps({
      run: command => {
        commands.push(command);
        return "LoadState=not-found\n";
      },
    });

    expect(manager.status()).toBeNull();
    expect(commands).toEqual(["systemctl --user show -p LoadState easyproxy-proxy"]);
    expect(commands[0]).not.toContain("--value");

    commands.length = 0;
    let installed = false;
    await installServiceSafely("scheduler", () => { installed = true; }, {
      platform: "linux",
      managerOps: () => manager,
      stopTrackedProxy: async () => {},
    });

    expect(installed).toBe(true);
    expect(commands).toEqual(["systemctl --user show -p LoadState easyproxy-proxy"]);
  });

  test("legacy systemd still stops a loaded unit before installation", async () => {
    const commands: string[] = [];
    const manager = systemdServiceInstallCleanupOps({
      run: command => {
        commands.push(command);
        return command.includes(" show ") ? "LoadState=loaded\n" : "";
      },
    });
    let installed = false;

    await installServiceSafely("scheduler", () => { installed = true; }, {
      platform: "linux",
      managerOps: () => manager,
      stopTrackedProxy: async () => {},
    });

    expect(installed).toBe(true);
    expect(commands).toEqual([
      "systemctl --user show -p LoadState easyproxy-proxy",
      "systemctl --user stop easyproxy-proxy",
    ]);
  });

  test("legacy systemd status fails closed when LoadState is missing or empty", async () => {
    for (const output of ["ActiveState=inactive\n", "LoadState=\n"]) {
      const commands: string[] = [];
      let installed = false;
      const manager = systemdServiceInstallCleanupOps({
        run: command => {
          commands.push(command);
          return output;
        },
      });

      await expect(installServiceSafely("scheduler", () => { installed = true; }, {
        platform: "linux",
        managerOps: () => manager,
        stopTrackedProxy: async () => {},
      })).rejects.toThrow("systemd service status could not be verified");
      expect(installed).toBe(false);
      expect(commands).toEqual(["systemctl --user show -p LoadState easyproxy-proxy"]);
    }
  });

  test("legacy systemd uninstall stops and disables separately even when stop fails", () => {
    const commands: string[] = [];

    uninstallSystemd({
      run: command => {
        commands.push(command);
        if (command.includes(" stop ")) throw new Error("not running");
        return "";
      },
      unitExists: () => false,
    });

    expect(commands).toEqual([
      "systemctl --user stop easyproxy-proxy",
      "systemctl --user disable easyproxy-proxy",
      "systemctl --user daemon-reload",
    ]);
    expect(commands.join(" ")).not.toContain("--now");
  });

  test("service install fails closed before install on manager or standalone cleanup errors", async () => {
    for (const failure of ["partA", "partB", "standalone"] as const) {
      let installed = false;
      const run = installServiceSafely("scheduler", () => { installed = true; }, {
        platform: "win32",
        windowsPartA: async () => { if (failure === "partA") throw new Error("partA failed"); return partAResult("stopped"); },
        windowsPartB: async () => { if (failure === "partB") throw new Error("partB failed"); return partBResult("freed"); },
        stopTrackedProxy: async () => {
          if (failure === "standalone") throw new Error("standalone failed");
        },
      });
      await expect(run).rejects.toThrow(`${failure} failed`);
      expect(installed).toBe(false);
    }
  });

  test("Windows install preparation refuses before replacing anything unless Part A stopped or found nothing", async () => {
    for (const outcome of ALL_PART_A_FAILURES) {
      const stopped: string[] = [];
      await expect(prepareServiceInstall("scheduler", { platform: "win32", windowsPartA: async () => partAResult(outcome),
        windowsPartB: async () => { stopped.push("partB"); return partBResult("freed"); },
        stopTrackedProxy: async () => { stopped.push("standalone"); } })).rejects.toThrow(`could not be proven stopped (${outcome})`);
      expect(stopped).toEqual([]);
    }
  });

  test("direct service stop kills the tracked proxy before restoring native Codex", async () => {
    const service = await readText("src/service/cli.ts");
    const stopCase = service.slice(service.indexOf('case "stop":'), service.indexOf('case "status":'));

    expect(stopCase).toContain("ops.stop();");
    expect(stopCase).toContain("await stopTrackedProxyForServiceCommand();");
    expect(stopCase).toContain("restoreNativeCodexAsync();");
    expect(stopCase.indexOf("ops.stop();")).toBeLessThan(stopCase.indexOf("stopTrackedProxyForServiceCommand();"));
    expect(stopCase.indexOf("stopTrackedProxyForServiceCommand();")).toBeLessThan(stopCase.indexOf("restoreNativeCodexAsync();"));
  });

  test("direct service uninstall kills the tracked proxy before deleting service assets", async () => {
    const service = await readText("src/service/cli.ts");
    const uninstallCase = service.slice(service.indexOf('case "uninstall":'), service.indexOf("default:"));

    expect(uninstallCase).toContain("ops.stop();");
    expect(uninstallCase).toContain("await stopTrackedProxyForServiceCommand();");
    expect(uninstallCase).toContain("ops.uninstall();");
    expect(uninstallCase).toContain("restoreNativeCodexAsync();");
    expect(uninstallCase.indexOf("ops.stop();")).toBeLessThan(uninstallCase.indexOf("stopTrackedProxyForServiceCommand();"));
    expect(uninstallCase.indexOf("stopTrackedProxyForServiceCommand();")).toBeLessThan(uninstallCase.indexOf("ops.uninstall();"));
    expect(uninstallCase.indexOf("ops.uninstall();")).toBeLessThan(uninstallCase.indexOf("restoreNativeCodexAsync();"));
  });

  test("Windows service install ends the running task before rewriting its assets, with write retry", async () => {
    const service = await readText("src/service/windows-ops.ts");
    const assetsHelper = service.slice(
      service.indexOf("function writeWindowsSchedulerAssets("),
      service.indexOf("function installWindows("),
    );
    const installWindows = service.slice(service.indexOf("function installWindows("), service.indexOf("async function installWindowsNative("));

    const stopAt = installWindows.indexOf("(deps.stopScheduler ?? stopWindows)();");
    const assetsAt = installWindows.indexOf("(deps.writeSchedulerAssets ?? writeWindowsSchedulerAssets)(runtime);");
    const createAt = installWindows.indexOf("buildWindowsSchtasksCreateArgs");
    expect(stopAt).toBeGreaterThan(-1);
    expect(assetsAt).toBeGreaterThan(-1);
    expect(createAt).toBeGreaterThan(-1);
    expect(stopAt).toBeLessThan(assetsAt);
    expect(assetsAt).toBeLessThan(createAt);
    expect(installWindows).not.toContain("writeFileSync(script");
    expect(assetsHelper).toContain("writeServiceAssetWithRetry(script");
    expect(assetsHelper).toContain("windowsTaskXmlPath(),");
    // Retry helper tolerates transient Windows file locks from the just-ended task.
    expect(service).toContain('code !== "EBUSY" && code !== "EPERM" && code !== "EACCES"');
  });

  test("fresh Windows scheduler wiring selects the pre-registration transaction", async () => {
    const service = await readText("src/service/cli.ts");
    const installCase = service.slice(service.indexOf('case "install":'), service.indexOf('case "start":'));
    expect(installCase).toContain('scheduler.status === "absent"');
    expect(installCase).toContain("await installFreshWindowsSchedulerSafely({ supervisionLatch })");
    expect(installCase.indexOf('scheduler.status === "absent"')).toBeLessThan(
      installCase.indexOf("await installFreshWindowsSchedulerSafely({ supervisionLatch })"),
    );
  });

  test("Windows service uninstall verifies task deletion before removing assets", async () => {
    const service = await readText("src/service/windows-ops.ts");
    const uninstallWindows = service.slice(service.indexOf("function uninstallWindows()"));

    expect(uninstallWindows).toContain("probeWindowsSchedulerTask(TASK)");
    expect(uninstallWindows).toContain("windowsServiceScriptPath()");
    expect(uninstallWindows).toContain("windowsTaskXmlPath()");
    expect(uninstallWindows).toContain("unlinkSync(windowsTaskXmlPath())");
    expect(uninstallWindows).toContain("refusing to remove service assets");
  });

  test("service cleanup falls back to findLiveProxy and clears the pid file", async () => {
    const service = await readText("src/service/orchestration.ts");

    expect(service).toContain('verifyPidIdentity');
    expect(service).toContain("removeRuntimePort(pid);");
    expect(service).toContain('import { isProcessAlive, stopProxy } from "../lib/process-control";');
    expect(service).toContain('import { findLiveProxy, proveLiveProxyOwnedByHome, proxyIdentityAt, SERVICE_STOP_LIVENESS } from "../server/proxy-liveness";');
    expect(service).toContain('type TrackedProxyCleanupResult = "none" | "stale" | "stopped";');
    const health = await readText("src/service/health.ts");
    expect(health).toContain('import { proxyIdentityAt } from "../server/proxy-liveness";');
    expect(service).toContain("async function stopTrackedProxyIfRunning(io: TrackedProxyStopIo = {}): Promise<TrackedProxyCleanupResult>");
    expect(service).toContain("...SERVICE_STOP_LIVENESS");
    expect(service).toContain("deadlineAt:");
    expect(service).toContain("SERVICE_STOP_LIVENESS");
    expect(service).toContain("await stopProxy(trackedKillPid, io);");
    expect(service).toContain("await stopProxy(liveKillPid, io);");
    expect(service).toContain("removePid(pid);");
    expect(service).toContain('return "stopped";');
  });


  test("Windows scheduler stop does not wait on schtasks /end failure", async () => {
    const service = await readText("src/service/cli.ts");
    const stopCase = service.slice(service.indexOf('case "stop":'), service.indexOf('case "status":'));
    // #764 is an /end that succeeds while the wrapper respawns; waiting only when
    // /end errors cannot catch that path. Restart-window polling is proxyStillLiveAfterStop.
    expect(stopCase).not.toContain("WINDOWS_SCHEDULER_WRAPPER_RESTART_MS");
    expect(stopCase).not.toContain("schedulerEndOk");
    expect(stopCase).not.toContain("await Bun.sleep(");
    expect(stopCase).toContain("await proxyStillLiveAfterStop()");
  });

  test("tracked proxy cleanup verifies health-reported pids before stopProxy", async () => {
    const service = await readText("src/service/orchestration.ts");
    expect(service).toContain("function verifiedKillTarget(pid: number | null | undefined): number | null");
    expect(service).toContain("const liveKillPid = verifiedKillTarget(live?.pid);");
    expect(service).toContain("const trackedKillPid = verifiedKillTarget(pid);");
  });
  test("service stop refuses success while the proxy is still live", async () => {
    const service = await readText("src/service/cli.ts");
    const stopCase = service.slice(service.indexOf('case "stop":'), service.indexOf('case "status":'));
    expect(stopCase).toContain("await proxyStillLiveAfterStop()");
    expect(stopCase).toContain("a proxy is still listening on port");
    expect(stopCase).toContain("Native Codex was NOT restored");
    expect(stopCase).toContain("process.exitCode = 1");
  });

  test("native install refuses Microsoft-account logins before removing the scheduler backend", async () => {
    const service = await readText("src/service/windows-ops.ts");
    const installNative = service.slice(service.indexOf("async function installWindowsNative("), service.indexOf("function startWindows()"));
    expect(installNative.indexOf("(deps.assertNativeAccount ?? assertWindowsNativeServiceAccountSupported)()")).toBeLessThan(installNative.indexOf("(deps.uninstallScheduler ?? uninstallWindows)()"));
    expect(service).toContain("Microsoft-account Windows login");
  });

  test("service command cleanup logs kill failures without skipping restore/delete", async () => {
    const service = await readText("src/service/orchestration.ts");

    expect(service).toContain("async function stopTrackedProxyForServiceCommand(io: TrackedProxyStopIo = {}): Promise<TrackedProxyCleanupResult>");
    expect(service).toContain("catch (err)");
    expect(service).toContain("Failed to stop proxy");
    expect(service).toContain('return "none";');
  });
});

describe("service diagnostics", () => {
  // deriveWindowsServiceDiagnostic now reads the registration XML itself, so these
  // helpers express the old boolean fixtures as the documents that produce them.
  // buildWindowsTaskXml() emits exactly the Command/Arguments the validator expects
  // when both use the same defaults, so the fixture leaves the launcher default alone.
  const healthyTaskXml = () => buildWindowsTaskXml();
  /** Registered but reporting an explicitly disabled task. */
  const disabledTaskXml = () => healthyTaskXml()
    .replace("<Enabled>true</Enabled>\n    <Hidden>", "<Enabled>false</Enabled>\n    <Hidden>");

  const base = {
    schedulerXml: "",
    schedulerAssetsPresent: true,
    nativeStatus: "nonexistent" as const,
    recordedBackend: null,
    staleBakedPaths: false,
    nativeRepairAssetsOnly: false,
    diagnostics: "logs: test",
    schedulerExpectedUserId: TEST_WINDOWS_TASK_SID,
  };
  const installedEnabled = { schedulerXml: healthyTaskXml() };
  const installedDisabled = { schedulerXml: disabledTaskXml() };

  test("resolves an explicit scheduler scope once at the Windows diagnostic boundary", () => {
    const sid = "S-1-5-21-111-222-333-1001";
    const scoped = buildWindowsTaskXml(undefined, undefined, undefined, sid);
    const foreign = scoped.replaceAll(sid, "S-1-5-21-999-888-777-1002");
    const unscoped = buildWindowsTaskXml(undefined, undefined, undefined, "");
    let identity: Readonly<{ sid: string; name: string }> | null = null;
    let resolutions = 0;
    const timeouts: number[] = [];
    const deps = {
      currentIdentity: () => identity,
      resolvePrincipal: (timeoutMs: number) => {
        timeouts.push(timeoutMs);
        resolutions += 1;
        identity = { sid, name: "MACHINE\\installer" };
        return "*S-1-5-21-111-222-333-1001";
      },
    };

    const matching = deriveWindowsServiceDiagnosticForCurrentUser({
      ...base,
      schedulerXml: scoped,
      recordedBackend: "scheduler",
    }, deps);
    expect(identity).toEqual({ sid, name: "MACHINE\\installer" });
    expect(resolutions).toBe(1);
    expect(matching).toMatchObject({ viable: true, stale: false });
    expect(deriveWindowsServiceDiagnosticForCurrentUser({
      ...base,
      schedulerXml: foreign,
      recordedBackend: "scheduler",
    }, deps)).toMatchObject({ viable: false, stale: true });

    // The cached identity suppresses another resolver call. Empty and unscoped registrations
    // also skip resolution when no identity has been cached, avoiding repeated sync timeouts.
    expect(deriveWindowsServiceDiagnosticForCurrentUser({
      ...base,
      schedulerXml: scoped,
      recordedBackend: "scheduler",
    }, deps)).toMatchObject({ viable: true, stale: false });
    expect(resolutions).toBe(1);
    identity = null;
    expect(deriveWindowsServiceDiagnosticForCurrentUser({ ...base, schedulerXml: "" }, deps)).toMatchObject({ installed: false });
    expect(deriveWindowsServiceDiagnosticForCurrentUser({
      ...base,
      schedulerXml: unscoped,
      recordedBackend: "scheduler",
    }, deps)).toMatchObject({ viable: false, stale: true });
    expect(resolutions).toBe(1);
    expect(timeouts).toEqual([30_000]);
  });

  test("keeps scoped diagnostics stale when identity resolution fails", () => {
    const scoped = buildWindowsTaskXml(undefined, undefined, undefined, "MACHINE\\installer");
    const unscoped = buildWindowsTaskXml(undefined, undefined, undefined, "");
    let resolutions = 0;
    const deps = {
      currentIdentity: () => null,
      resolvePrincipal: () => {
        resolutions += 1;
        throw new Error("identity unavailable");
      },
    };

    expect(deriveWindowsServiceDiagnosticForCurrentUser({
      ...base,
      schedulerXml: scoped,
      recordedBackend: "scheduler",
    }, deps)).toMatchObject({ viable: false, stale: true });
    expect(resolutions).toBe(1);
    expect(deriveWindowsServiceDiagnosticForCurrentUser({
      ...base,
      schedulerXml: unscoped,
      recordedBackend: "scheduler",
    }, deps)).toMatchObject({ viable: false, stale: true });
    expect(resolutions).toBe(1);
  });

  test("fails closed for disabled, stale, conflicting, stopped, and ghost Windows services", () => {
    expect(deriveWindowsServiceDiagnostic({ ...base, ...installedEnabled, recordedBackend: "scheduler" })).toMatchObject({ viable: true, backend: "scheduler" });
    expect(deriveWindowsServiceDiagnostic({ ...base, ...installedDisabled })).toMatchObject({ viable: false, enabled: false });
    expect(deriveWindowsServiceDiagnostic({ ...base, ...installedEnabled, staleBakedPaths: true })).toMatchObject({ viable: false, stale: true });
    expect(deriveWindowsServiceDiagnostic({ ...base, ...installedEnabled, nativeStatus: "started" })).toMatchObject({ viable: false, conflict: true });
    expect(deriveWindowsServiceDiagnostic({ ...base, nativeStatus: "stopped" })).toMatchObject({ installed: true, viable: false, startable: false, stale: true, running: false });
    expect(deriveWindowsServiceDiagnostic({ ...base, nativeRepairAssetsOnly: true })).toMatchObject({ installed: false, viable: false, stale: true });
    // Missing on-disk assets while the task remains registered — the post-update status line.
    const missingAssets = deriveWindowsServiceDiagnostic({
      ...base,
      ...installedEnabled,
      recordedBackend: "scheduler",
      schedulerAssetsPresent: false,
    });
    expect(missingAssets).toMatchObject({ installed: true, viable: false, stale: true, startable: false });
    expect(missingAssets.summary).toContain("stale or missing service assets");
  });

  test("a stopped healthy WinSW service remains startable from the tray", () => {
    const stoppedNative = deriveWindowsServiceDiagnostic({ ...base, nativeStatus: "stopped", recordedBackend: "native" });
    expect(serviceStartableFromTray(stoppedNative)).toBe(true);
    expect(serviceStartableFromTray({ ...stoppedNative, stale: true })).toBe(false);
    expect(serviceStartableFromTray({ ...stoppedNative, conflict: true })).toBe(false);
    expect(serviceStartableFromTray(deriveWindowsServiceDiagnostic({ ...base, nativeStatus: "unknown" }))).toBe(false);
    const disabledScheduler = deriveWindowsServiceDiagnostic({ ...base, ...installedDisabled });
    expect(serviceStartableFromTray(disabledScheduler)).toBe(false);
    const mismatchedScheduler = deriveWindowsServiceDiagnostic({
      ...base,
      ...installedEnabled,
      recordedBackend: "native",
    });
    expect(mismatchedScheduler).toMatchObject({ backend: "scheduler", stale: true, viable: false, startable: false });
  });

  test("rejects malformed service backend state instead of defaulting it to scheduler", () => {
    const valid = {
      version: 2,
      codexHome: "C:\\codex",
      easyproxyHome: "C:\\easyproxy",
      backend: "scheduler",
    };
    expect(parseServiceInstallState(valid)?.backend).toBe("scheduler");
    expect(parseServiceInstallState({ ...valid, backend: "garbage" })).toBeNull();
    expect(parseServiceInstallState({ ...valid, backend: undefined })).toBeNull();
    expect(parseServiceInstallState({ ...valid, version: 1, backend: "scheduler" })).toBeNull();
    expect(parseServiceInstallState({ ...valid, version: 1, backend: undefined })?.version).toBe(1);
  });

  test("status summary exposes the service log path", () => {
    const summary = serviceStatusSummary();

    expectTextToContainPath(summary, serviceLogPath());
  });

  test("flags stale baked service paths recorded at install time", () => {
    const oldEasyProxyHome = process.env.EASYPROXY_HOME;
    const stateDir = join(TEST_DIR, "baked-paths-home");
    try {
      process.env.EASYPROXY_HOME = stateDir;
      mkdirSync(stateDir, { recursive: true });
      const statePath = join(stateDir, "service-state.json");

      const missing = join(stateDir, "gone", "bun");
      writeFileSync(statePath, JSON.stringify({
        version: 1,
        codexHome: stateDir,
        easyproxyHome: stateDir,
        bunPath: missing,
        cliPath: join(import.meta.dir, "service.test.ts"),
      }), "utf8");
      const diagnostic = bakedServicePathsDiagnostic();
      expect(diagnostic).toContain("STALE baked paths");
      expect(diagnostic).toContain(missing);

      writeFileSync(statePath, JSON.stringify({
        version: 1,
        codexHome: stateDir,
        easyproxyHome: stateDir,
        bunPath: join(import.meta.dir, "service.test.ts"),
        cliPath: join(import.meta.dir, "service.test.ts"),
      }), "utf8");
      expect(bakedServicePathsDiagnostic()).toBeNull();

      // Pre-loop-3 state files without baked paths stay silent.
      writeFileSync(statePath, JSON.stringify({ version: 1, codexHome: stateDir, easyproxyHome: stateDir }), "utf8");
      expect(bakedServicePathsDiagnostic()).toBeNull();
    } finally {
      if (oldEasyProxyHome === undefined) delete process.env.EASYPROXY_HOME;
      else process.env.EASYPROXY_HOME = oldEasyProxyHome;
    }
  });

  // #2898: a version manager (mise, asdf) installs EasyProxy into a VERSIONED directory and
  // deletes the old one on upgrade. The baked Bun and CLI both live in that directory, so the
  // unit's `exec <old-bun> <old-cli>` stops resolving and Restart=on-failure restart-loops.
  // When the install went through a stable launcher, the launcher is what systemd runs, so it
  // is the only path whose absence means anything — and the replaced version directory must
  // NOT be reported as stale. (Launchd installs never record a launcherPath; one found there
  // is always reported stale.)
  test("a launcher install judges staleness by the launcher, not the replaced version dir", () => {
    const oldEasyProxyHome = process.env.EASYPROXY_HOME;
    const stateDir = join(TEST_DIR, "launcher-paths-home");
    try {
      process.env.EASYPROXY_HOME = stateDir;
      mkdirSync(stateDir, { recursive: true });
      const statePath = join(stateDir, "service-state.json");
      const launcher = join(import.meta.dir, "service.test.ts");
      const removedVersionDir = join(stateDir, "installs", "2.35.0");

      // The upgrade case: version directory gone, launcher intact. Healthy on systemd.
      writeFileSync(statePath, JSON.stringify({
        version: 2,
        codexHome: stateDir,
        easyproxyHome: stateDir,
        bunPath: join(removedVersionDir, "bun"),
        cliPath: join(removedVersionDir, "cli", "index.ts"),
        launcherPath: launcher,
        backend: "scheduler",
      }), "utf8");
      // launchd never bakes a launcher anymore, so a recorded launcherPath on darwin can
      // only have come from an install that ran a mutable PATH shim with the service token
      // and proxy environment — stale whether or not the file it names still exists.
      expect(bakedServicePathsDiagnostic("darwin")).toContain("STALE mutable launchd launcher");
      expect(bakedServicePathsDiagnostic("linux")).toBeNull();

      // A launcher that is itself gone is genuinely stale, and names the launcher.
      const missingLauncher = join(stateDir, "shims", "epx");
      writeFileSync(statePath, JSON.stringify({
        version: 2,
        codexHome: stateDir,
        easyproxyHome: stateDir,
        bunPath: join(import.meta.dir, "service.test.ts"),
        cliPath: join(import.meta.dir, "service.test.ts"),
        launcherPath: missingLauncher,
        backend: "scheduler",
      }), "utf8");
      expect(bakedServicePathsDiagnostic("darwin")).toContain("STALE mutable launchd launcher");
      const diagnostic = bakedServicePathsDiagnostic("linux");
      expect(diagnostic).toContain("STALE baked paths");
      expect(diagnostic).toContain(missingLauncher);
    } finally {
      if (oldEasyProxyHome === undefined) delete process.env.EASYPROXY_HOME;
      else process.env.EASYPROXY_HOME = oldEasyProxyHome;
    }
  });

  test("direct service status prints the diagnostics line", async () => {
    const service = await readText("src/service/cli.ts");
    const statusCase = service.slice(service.indexOf('case "status":'), service.indexOf('case "uninstall":'));

    expect(statusCase).toContain("Diagnostics:");
    expect(statusCase).toContain("serviceDiagnosticsSummary()");
  });
});
