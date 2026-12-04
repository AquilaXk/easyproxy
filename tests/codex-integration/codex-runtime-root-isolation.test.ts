import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

import {
  probeCodexCoordinatorNamespace,
  resolveCodexCatalogSerializationDatabasePath,
  resolveCodexCoordinatorDatabasePath,
  resolveCodexHistorySerializationDatabasePath,
  resolveEffectiveUserIdentity,
  resolveEffectiveUserRuntimeRoot,
} from "../../src/codex/user-identity";
import { TEST_RUNTIME_TMP_ENV, testRuntimeRootEnvForWorker } from "../../src/lib/test-home-guard";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const posixOnly = process.platform === "win32";
const FAKE_UID = 2_147_483_646;

let scratch = "";
const previousOverride = process.env[TEST_RUNTIME_TMP_ENV];

function insideSandbox(path: string): boolean {
  const sandbox = realpathSync.native(process.env.HOME!);
  const rel = relative(sandbox, path);
  return rel !== "" && !rel.startsWith("..") && !rel.startsWith("/");
}

beforeEach(() => {
  scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "epx-runtime-root-")));
});

afterEach(() => {
  if (previousOverride === undefined) delete process.env[TEST_RUNTIME_TMP_ENV];
  else process.env[TEST_RUNTIME_TMP_ENV] = previousOverride;
  removeTreeWithRetry(scratch);
});

test.skipIf(posixOnly)("the preload keeps every Codex lock domain inside the per-run sandbox", () => {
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
    expect(path).not.toContain("/tmp/easyproxy-runtime-v1-");
  }
});

test.skipIf(posixOnly)("a child that inherits the environment resolves the same sandboxed root", () => {
  const identity = resolveEffectiveUserIdentity();
  const child = Bun.spawnSync([
    process.execPath,
    "--eval",
    `import { resolveEffectiveUserIdentity, resolveEffectiveUserRuntimeRoot } from ${JSON.stringify(join(import.meta.dir, "../../src/codex/user-identity.ts"))};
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
  const child = Bun.spawnSync([
    process.execPath,
    "--eval",
    `import { probeCodexCoordinatorNamespace } from ${JSON.stringify(join(import.meta.dir, "../../src/codex/user-identity.ts"))};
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
