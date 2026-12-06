import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";

import {
  CodexUserIdentityRefusal,
  probeCodexCoordinatorNamespace,
  resolveCodexCatalogSerializationDatabasePath,
  resolveCodexCoordinatorDatabasePath,
  resolveCodexHistorySerializationDatabasePath,
  resolveEffectiveUserIdentity,
  resolveEffectiveUserRuntimeRoot,
} from "../../src/codex/user-identity";
import { TEST_RUNTIME_TMP_ENV, testRuntimeRootEnvForWorker } from "../../src/lib/test-home-guard";
import { resolveDefaultTestRunLockPath } from "../../scripts/test-run-lock";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const posixOnly = process.platform === "win32";
const FAKE_UID = 2_147_483_646;
const FAKE_WINDOWS_SID = "S-1-5-21-1000-2000-3000-1001";

let scratch = "";
const previousOverride = process.env[TEST_RUNTIME_TMP_ENV];

function insideSandbox(path: string): boolean {
  const sandbox = realpathSync.native(process.env.HOME!);
  const rel = relative(sandbox, path);
  return rel !== "" && !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
}

beforeEach(() => {
  scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "epx-runtime-root-")));
});

afterEach(() => {
  if (previousOverride === undefined) delete process.env[TEST_RUNTIME_TMP_ENV];
  else process.env[TEST_RUNTIME_TMP_ENV] = previousOverride;
  removeTreeWithRetry(scratch);
});

test("the preload keeps every Codex lock domain inside the per-run sandbox", () => {
  const identity = resolveEffectiveUserIdentity();
  const home = realpathSync.native(scratch);
  const state = join(home, "state_5.sqlite");
  const paths = [
    resolveEffectiveUserRuntimeRoot(identity),
    resolveCodexCoordinatorDatabasePath(identity, home),
    resolveCodexCatalogSerializationDatabasePath(identity, home),
    resolveCodexHistorySerializationDatabasePath(identity, home, state),
  ];
  for (const path of paths) {
    expect(insideSandbox(path), path).toBe(true);
    if (process.platform !== "win32") {
      expect(path).not.toContain("/tmp/easyproxy-runtime-v1-");
    }
  }
});

test("a child that inherits the environment resolves the same sandboxed root", () => {
  const identity = resolveEffectiveUserIdentity();
  const userIdentityUrl = pathToFileURL(join(import.meta.dir, "../../src/codex/user-identity.ts")).href;
  const child = Bun.spawnSync([
    process.execPath,
    "--eval",
    `import { resolveEffectiveUserIdentity, resolveEffectiveUserRuntimeRoot } from ${JSON.stringify(userIdentityUrl)};
     process.stdout.write(resolveEffectiveUserRuntimeRoot(resolveEffectiveUserIdentity()));`,
  ], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
  expect(child.exitCode, child.stderr.toString()).toBe(0);
  expect(child.stdout.toString()).toBe(resolveEffectiveUserRuntimeRoot(identity));
});

test.skipIf(posixOnly)("the override is ignored when the test guard is not armed", () => {
  // uid FAKE_UID owns no directory anywhere, so the read-only probe reports `missing` for the
  // real runtime root. A child that honoured the override would find the planted directory
  // below instead and refuse it for the wrong owner.
  mkdirSync(join(scratch, `easyproxy-runtime-v1-${FAKE_UID}`), { mode: 0o700 });
  const userIdentityUrl = pathToFileURL(join(import.meta.dir, "../../src/codex/user-identity.ts")).href;
  const child = Bun.spawnSync([
    process.execPath,
    "--eval",
    `import { probeCodexCoordinatorNamespace } from ${JSON.stringify(userIdentityUrl)};
     process.stdout.write(probeCodexCoordinatorNamespace({ platform: "posix", uid: ${FAKE_UID} }).status);`,
  ], {
    env: { ...process.env, EPX_TEST_HOME_GUARD: "0", [TEST_RUNTIME_TMP_ENV]: scratch },
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(child.exitCode, child.stderr.toString()).toBe(0);
  expect(child.stdout.toString()).toBe("missing");
  expect(probeCodexCoordinatorNamespace({ platform: "posix", uid: FAKE_UID }).status).toBe("missing");
});

test.skipIf(posixOnly)("an unsafe override is refused instead of falling back to the shared root", () => {
  const identity = resolveEffectiveUserIdentity();
  const target = join(scratch, "target");
  mkdirSync(target, { mode: 0o700 });
  const link = join(scratch, "link");
  symlinkSync(target, link);
  const loose = join(scratch, "loose");
  mkdirSync(loose, { mode: 0o755 });
  chmodSync(loose, 0o755);

  for (const override of ["relative/path", link, loose, join(scratch, "missing"), `${scratch}/./target`]) {
    process.env[TEST_RUNTIME_TMP_ENV] = override;
    expect(() => resolveEffectiveUserRuntimeRoot(identity), override).toThrow();
  }

  process.env[TEST_RUNTIME_TMP_ENV] = target;
  expect(resolveEffectiveUserRuntimeRoot(identity)).toBe(join(target, `easyproxy-runtime-v1-${identity.platform === "posix" ? identity.uid : 0}`));
});

test("Windows runtime root honors EPX_TEST_RUNTIME_TMP while armed and rejects unsafe overrides", () => {
  const winIdentity = { platform: "win32" as const, sid: FAKE_WINDOWS_SID };
  const target = join(scratch, "win-target");
  mkdirSync(target, { mode: 0o700 });
  const filePath = join(scratch, "not-a-dir");
  writeFileSync(filePath, "x");
  const link = join(scratch, "win-link");
  symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");

  for (const override of ["relative/path", link, filePath, join(scratch, "missing"), `${scratch}${sep}.${sep}win-target`]) {
    process.env[TEST_RUNTIME_TMP_ENV] = override;
    expect(() => resolveEffectiveUserRuntimeRoot(winIdentity), override).toThrow(CodexUserIdentityRefusal);
    expect(() => probeCodexCoordinatorNamespace(winIdentity), override).toThrow(CodexUserIdentityRefusal);
  }

  process.env[TEST_RUNTIME_TMP_ENV] = target;
  const expectedRoot = join(target, "EasyProxy", "Runtime", "v1", FAKE_WINDOWS_SID);
  expect(probeCodexCoordinatorNamespace(winIdentity)).toEqual({ status: "missing" });
  expect(resolveEffectiveUserRuntimeRoot(winIdentity)).toBe(expectedRoot);
  expect(probeCodexCoordinatorNamespace(winIdentity)).toEqual({ status: "ok", root: expectedRoot });

  const home = realpathSync.native(scratch);
  const state = join(home, "state_5.sqlite");
  expect(resolveCodexCoordinatorDatabasePath(winIdentity, home)).toStartWith(join(expectedRoot, "native-write-locks"));
  expect(resolveCodexCatalogSerializationDatabasePath(winIdentity, home)).toStartWith(join(expectedRoot, "catalog-write-locks"));
  expect(resolveCodexHistorySerializationDatabasePath(winIdentity, home, state)).toStartWith(join(expectedRoot, "history-write-locks"));
});

test("Windows ignoreTestRuntimeOverride and scripts/test-run-lock bypass EPX_TEST_RUNTIME_TMP", () => {
  const winIdentity = { platform: "win32" as const, sid: FAKE_WINDOWS_SID };
  const target = join(scratch, "win-worker-sandbox");
  mkdirSync(target, { mode: 0o700 });
  process.env[TEST_RUNTIME_TMP_ENV] = target;

  // With the override active, the worker root lands in the sandbox and is observable via probe.
  const sandboxRoot = join(target, "EasyProxy", "Runtime", "v1", FAKE_WINDOWS_SID);
  expect(resolveEffectiveUserRuntimeRoot(winIdentity)).toBe(sandboxRoot);
  expect(probeCodexCoordinatorNamespace(winIdentity)).toEqual({ status: "ok", root: sandboxRoot });

  // When ignoreTestRuntimeOverride is set, it must NOT resolve into the worker sandbox.
  // On Windows use the read-only probe so we never create a fake SID directory inside real LocalAppData.
  if (process.platform === "win32") {
    expect(probeCodexCoordinatorNamespace(winIdentity, { ignoreTestRuntimeOverride: true })).toEqual({ status: "missing" });
    const lockPath = resolveDefaultTestRunLockPath({
      platform: "win32",
      hostName: "test-host",
      hardenWindowsDirectory: () => {},
    });
    expect(lockPath.toLowerCase().startsWith(target.toLowerCase())).toBe(false);
  } else {
    expect(() => resolveEffectiveUserRuntimeRoot(winIdentity, { ignoreTestRuntimeOverride: true })).toThrow(CodexUserIdentityRefusal);
    // resolveDefaultTestRunLockPath for Windows must also bypass EPX_TEST_RUNTIME_TMP rather than resolving into the worker sandbox.
    expect(() => resolveDefaultTestRunLockPath({
      platform: "win32",
      hostName: "test-host",
      resolveIdentity: () => winIdentity,
      hardenWindowsDirectory: () => {},
    })).toThrow(/Windows effective-user runtime is unavailable/);
  }

  // Disarming EPX_TEST_HOME_GUARD must also ignore EPX_TEST_RUNTIME_TMP on Windows (read-only probe).
  const previousGuard = process.env.EPX_TEST_HOME_GUARD;
  try {
    process.env.EPX_TEST_HOME_GUARD = "0";
    if (process.platform === "win32") {
      expect(probeCodexCoordinatorNamespace(winIdentity)).toEqual({ status: "missing" });
    } else {
      expect(() => resolveEffectiveUserRuntimeRoot(winIdentity)).toThrow(CodexUserIdentityRefusal);
    }
  } finally {
    if (previousGuard === undefined) delete process.env.EPX_TEST_HOME_GUARD;
    else process.env.EPX_TEST_HOME_GUARD = previousGuard;
  }
});

test("a Worker is handed the armed guard and the override, and nothing outside an armed run", () => {
  expect(testRuntimeRootEnvForWorker()).toEqual({
    EPX_TEST_HOME_GUARD: "1",
    [TEST_RUNTIME_TMP_ENV]: previousOverride!,
  });

  const previousGuard = process.env.EPX_TEST_HOME_GUARD;
  try {
    process.env.EPX_TEST_HOME_GUARD = "0";
    expect(testRuntimeRootEnvForWorker()).toEqual({});
    process.env.EPX_TEST_HOME_GUARD = "1";
    delete process.env[TEST_RUNTIME_TMP_ENV];
    expect(testRuntimeRootEnvForWorker()).toEqual({});
  } finally {
    if (previousGuard === undefined) delete process.env.EPX_TEST_HOME_GUARD;
    else process.env.EPX_TEST_HOME_GUARD = previousGuard;
  }
});
