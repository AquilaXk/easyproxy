import { expect, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { isAbsolute, join } from "node:path";
import { repoPath } from "../helpers/repo-root";
import { assertNotRealHomeUnderTest } from "../../src/lib/test-home-guard";
import { encodeOrchestratedExpect, issueOrchestratedResultCapability } from "../../src/update/orchestrated-session.mjs";
import { createUpdatePlanToken } from "../../src/update/orchestrated-token.mjs";
import { inspectUpdateMarker, inspectUpdateSyncMutex, tryAcquireUpdateSyncMutex } from "../../src/update/sync-update-mutex.mjs";
import { isUpdateInFlight } from "../../src/update/sync-update-mutex";
import { watch } from "node:fs";

// These scenarios run sequentially in one disposable home. Simulate the bound
// passing only after the fixture worker and recorded installer have settled.
function expireFixtureFence(home: string) {
  const path = join(home, "update-orchestrated.json"), marker = JSON.parse(readFileSync(path, "utf8"));
  expect(["failed", "installed", "refused"]).toContain(marker.phase);
  expect(inspectUpdateSyncMutex(home)).toBe("free");
  if (marker.fenceUntil === undefined) { expect(inspectUpdateMarker(home)).toBe("free"); return; }
  expect(inspectUpdateMarker(home, { now: () => marker.fenceUntil })).toBe("free");
  marker.fenceUntil = marker.startedAt;
  writeFileSync(path, JSON.stringify(marker));
}

interface SpawnResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

const sharedNodeCompileCache = mkdtempSync(join(tmpdir(), "epx-orch-ncache-"));
process.once("exit", () => { rmSync(sharedNodeCompileCache, { recursive: true, force: true }); });

let cachedNodeExecutable: string | undefined;
function resolveNodeExecutable(): string {
  if (cachedNodeExecutable) return cachedNodeExecutable;
  const executable = Bun.which("node");
  if (!executable) throw new Error("Node required");
  const resolved = spawnSync(executable, ["-p", "process.execPath"], { encoding: "utf8" }).stdout.trim();
  if (!resolved || !isAbsolute(resolved)) throw new Error("Node executable is not an absolute path");
  return cachedNodeExecutable = resolved;
}

async function spawnAsync(
  command: string,
  args: string[],
  options: { cwd: string; env: Record<string, string | undefined>; timeout?: number; ignoreStderr?: boolean },
): Promise<SpawnResult> {
  const proc = Bun.spawn([command, ...args], {
    cwd: options.cwd,
    env: { NODE_COMPILE_CACHE: sharedNodeCompileCache, ...options.env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: options.ignoreStderr ? "ignore" : "pipe",
    windowsHide: true,
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (options.timeout) {
    timer = setTimeout(() => { try { proc.kill(); } catch {} }, options.timeout);
  }
  try {
    const [stdout, stderr, status] = await Promise.all([
      new Response(proc.stdout).text(),
      options.ignoreStderr ? Promise.resolve("") : new Response(proc.stderr!).text(),
      proc.exited,
    ]);
    return { status, stdout, stderr };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function expectSyncAdmission(pkg: string, cwd: string, env: Record<string, string | undefined>, admitted: boolean) {
  const sync = await spawnAsync(process.execPath, [join(pkg, "src/cli/index.ts"), "sync", "--local-only", "--expect-link", "lnk_0000000000000000"],
    { cwd, env, timeout: 30000 });
  // A disconnected-link refusal is reached only after the update guard admits sync.
  expect({ status: sync.status, stderr: sync.stderr }).toMatchObject({ status: admitted ? 5 : 7 });
}

for (const scenario of ["child admission", "parent apply", "parent uncertainty"] as const) {
test.skipIf(process.platform === "win32").concurrent(`npm orchestration: ${scenario}`, async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "epx-node-pin-")));
  const home = join(root, "home"), pkg = join(root, "lib/node_modules/easyproxy"), path = join(root, "path");
  const result = join(root, "result.json"), log = join(root, "npm.log"), cache = join(root, "cache");
  mkdirSync(home); mkdirSync(path); mkdirSync(cache); mkdirSync(pkg, { recursive: true });
  try {
    cpSync(repoPath("src"), join(pkg, "src"), { recursive: true });
    cpSync(repoPath("bin"), join(pkg, "bin"), { recursive: true });
    const launcher = join(pkg, "bin/epx.mjs");
    const originalLauncher = readFileSync(launcher, "utf8");
    writeFileSync(launcher, originalLauncher.replace("#!/usr/bin/env node\n", `#!/usr/bin/env node\nif (process.env.EPX_UPDATE_ORCHESTRATED_CHILD === '1' && process.env.EPX_FIXTURE_EXIT_EFFECT) {\n  const once = process.once.bind(process);\n  process.once = function(event, listener) {\n    const result = once(event, listener);\n    if (event === 'exit') once('exit', () => {\n      const fs = requireFixtureFs;\n      const output = process.argv[process.argv.indexOf('--orchestrated-result') + 1];\n      if (process.env.EPX_FIXTURE_EXIT_EFFECT === 'missing') fs.unlinkSync(output);\n      if (process.env.EPX_FIXTURE_EXIT_EFFECT === 'damage') fs.unlinkSync(process.env.EPX_FIXTURE_PKG + '/src/cli/index.ts');\n    });\n    return result;\n  };\n}\nimport * as requireFixtureFs from 'node:fs';\n`));
    const timedLauncher = readFileSync(launcher, "utf8").replace("import * as requireFixtureFs from 'node:fs';", `import * as requireFixtureFs from 'node:fs';
if (process.env.EPX_FIXTURE_OVERRUN === '1' && process.argv.includes('--yes')) {
  const start = globalThis.setTimeout, clear = globalThis.clearTimeout;
  globalThis.setTimeout = (fn, ms, ...args) => {
    if (ms < 800000) return start(fn, ms, ...args);
    const state = { watcher: null, timer: null };
    state.watcher = requireFixtureFs.watch(process.env.EASYPROXY_HOME, () => {
      try {
        const marker = JSON.parse(requireFixtureFs.readFileSync(process.env.EASYPROXY_HOME + '/update-orchestrated.json'));
        if (marker.phase === 'mutating') { state.watcher.close(); clear(state.timer); fn(...args); }
      } catch (error) {
        // The marker is published by atomic rename: only absence or a not-yet-JSON read is expected here.
        if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
      }
    });
    state.timer = start(() => { state.watcher.close(); fn(...args); }, 15000);
    return state;
  };
  globalThis.clearTimeout = handle => {
    if (handle && handle.watcher) { handle.watcher.close(); clear(handle.timer); }
    else clear(handle);
  };
}`);
    const supervisedLauncher = timedLauncher.replace('markerPath: join(configDir(), "update-orchestrated.json"), authorizeMutation:',
      'markerPath: join(configDir(), "update-orchestrated.json"), timeoutMs: process.env.EPX_FIXTURE_TIMEOUT ? 1000 : 180000, authorizeMutation:');
    if (supervisedLauncher === timedLauncher) throw new Error("installer timeout injection point missing");
    writeFileSync(launcher, supervisedLauncher);
    const manifest = JSON.parse(readFileSync(repoPath("package.json"), "utf8")); manifest.version = "2.0.0";
    writeFileSync(join(pkg, "package.json"), JSON.stringify(manifest));
    symlinkSync(repoPath("node_modules"), join(pkg, "node_modules"));
    writeFileSync(join(home, "config.json"), JSON.stringify({ port: 1 }));
    const node = resolveNodeExecutable();
    writeFileSync(join(path, "npm"), `#!${node}\nconst fs=require('node:fs'), p=require('node:path'), a=process.argv.slice(2);\nfs.appendFileSync(process.env.EPX_FIXTURE_LOG,JSON.stringify({args:a,capability:process.env.EPX_UPDATE_RESULT_CAPABILITY??null,outcome:JSON.parse(fs.readFileSync(process.env.EPX_FIXTURE_RESULT))})+'\\n');\nif(a[0]==='config') console.log(process.env.EPX_FIXTURE_CACHE);\nelse if(a[0]==='view') console.log(a.includes('dist.integrity')?'sha512-YWJj':(process.env.EPX_FIXTURE_MOVED==='1' && a.some(x=>x.endsWith('@2.1.0'))?'2.2.0':'2.1.0'));\nelse if(a[0]==='install'){const s=a[a.indexOf('--prefix')+1],d=p.join(s,'lib/node_modules/easyproxy');fs.cpSync(process.env.EPX_FIXTURE_PKG,d,{recursive:true});const m=JSON.parse(fs.readFileSync(p.join(d,'package.json')));m.version='2.1.0';fs.writeFileSync(p.join(d,'package.json'),JSON.stringify(m));if(process.env.EPX_FIXTURE_ROLLBACK==='1'){const l=p.join(d,'bin/epx.mjs'),t=p.join(s,'temporary-launcher');fs.copyFileSync(l,t);fs.unlinkSync(l);fs.symlinkSync(p.relative(p.dirname(l),t),l);}}\nelse process.exit(90);\n`);
    chmodSync(join(path, "npm"), 0o755);
    const npmScript = join(path, "npm"), npmSource = readFileSync(npmScript, "utf8");
    const npmTimed = npmSource.replace("const s=a[a.indexOf('--prefix')+1]", "if(process.env.EPX_FIXTURE_TIMEOUT==='1'){const c=require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});fs.writeFileSync(process.env.EPX_FIXTURE_DESCENDANT,String(c.pid));setInterval(()=>{},1000);return;}const s=a[a.indexOf('--prefix')+1]");
    if (npmTimed === npmSource) throw new Error("installer fixture injection point missing");
    writeFileSync(npmScript, npmTimed);
    const token = createUpdatePlanToken({ currentVersion: "2.0.0", targetVersion: "2.1.0", installer: "npm", cliRoot: pkg, servingRoot: null, runtimeOwner: "none", runtime: null });
    const env = { ...process.env, HOME: root, USERPROFILE: root, EASYPROXY_HOME: home, CODEX_HOME: join(root, "codex"),
      EPX_TEST_HOME_GUARD: "1", EPX_REAL_HOME: process.env.EPX_REAL_HOME ?? homedir(), EPX_UPDATE_ORCHESTRATED_CHILD: "1",
      EASYPROXY_BUN_PATH: process.execPath, PATH: path, EPX_FIXTURE_LOG: log, EPX_FIXTURE_CACHE: cache, EPX_FIXTURE_PKG: pkg, EPX_FIXTURE_RESULT: result };
    const backup = join(root, "lib/node_modules/@aquilaxk/.epx-backup-sync/easyproxy");
    mkdirSync(backup, { recursive: true });
    writeFileSync(join(backup, "package.json"), JSON.stringify({ version: "1.9.0" }));
    const update = tryAcquireUpdateSyncMutex(home, "update");
    if (update.kind !== "acquired") throw new Error("fixture update mutex unavailable");
    try {
      const blockedSync = await spawnAsync(node, [launcher, "sync", "--local-only"], { cwd: root, env, timeout: 30000 });
      expect({ status: blockedSync.status, stderr: blockedSync.stderr }).toMatchObject({ status: 7, stderr: expect.stringContaining("update-in-flight") });
      expect(existsSync(join(backup, "package.json"))).toBe(true);
      expect(JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")).version).toBe("2.0.0");
    } finally { update.release(); }
    if (scenario !== "child admission") {
      rmSync(backup, { recursive: true });
      // The fake npm logger reads this even during the parent’s pre-child plan.
      writeFileSync(result, JSON.stringify({ phase: "preflight" }));
    }
    const run = (planToken: string, deadline?: number, rollback = false) => {
      const encoded = encodeOrchestratedExpect({ home, cliRoot: pkg, servingRoot: null, runtimePid: null, planToken });
      const args = [join(pkg, "bin/epx.mjs"), "update", "--version", "2.1.0", "--orchestrated-expect", encoded, "--orchestrated-result", result];
      if (deadline) args.push("--not-after", String(deadline));
      rmSync(result, { force: true });
      const { capability } = issueOrchestratedResultCapability(result);
      return spawnAsync(node, args, { cwd: root, env: { ...env, EPX_UPDATE_RESULT_CAPABILITY: capability, EPX_FIXTURE_ROLLBACK: rollback ? "1" : "0" }, timeout: 30000 });
    };
    const encoded = encodeOrchestratedExpect({ home, cliRoot: pkg, servingRoot: null, runtimePid: null, planToken: token });
    const descendant = join(root, "installer-descendant");
    const parentArgs = [join(pkg, "bin/epx.mjs"), "update", "--yes", "--json", "--tag", "preview"];
    const parentEnv = { ...env, EPX_UPDATE_ORCHESTRATED_CHILD: "0" };
    const parent = (extraEnv = {}) => spawnAsync(node, parentArgs, { cwd: root, env: { ...parentEnv, ...extraEnv }, timeout: 30000 });
    if (scenario === "child admission") {
      const { capability } = issueOrchestratedResultCapability(result);
      const timeout = await spawnAsync(node, [launcher, "update", "--version", "2.1.0", "--orchestrated-expect", encoded, "--orchestrated-result", result], {
        cwd: root, env: { ...env, EPX_UPDATE_RESULT_CAPABILITY: capability, EPX_FIXTURE_TIMEOUT: "1", EPX_FIXTURE_DESCENDANT: descendant }, timeout: 30000,
      });
      expect({ status: timeout.status, stderr: timeout.stderr }).toMatchObject({ status: 1 });
      expect(JSON.parse(readFileSync(result, "utf8"))).toMatchObject({ phase: "failed", terminationConfirmed: false });
      expect(() => process.kill(Number(readFileSync(descendant, "utf8")), 0)).toThrow();
      expect(isUpdateInFlight(home)).toBe(true);
      await expectSyncAdmission(pkg, root, env, false);
      expireFixtureFence(home);
      rmSync(result); rmSync(log);
      const unauthorized = await spawnAsync(node, [join(pkg, "bin/epx.mjs"), "update", "--version", "2.1.0", "--orchestrated-expect", encoded, "--orchestrated-result", result], {
        cwd: root, env: { ...env, EPX_UPDATE_ORCHESTRATED_CHILD: "0" }, timeout: 30000,
      });
      expect(unauthorized.status).toBe(64); expect(existsSync(result)).toBe(false); expect(existsSync(log)).toBe(false);
      const holder = tryAcquireUpdateSyncMutex(home, "sync");
      expect(holder.kind).toBe("acquired");
      try { expect((await run(token)).status).toBe(10); expect(JSON.parse(readFileSync(result, "utf8"))).toMatchObject({ phase: "refused", error: "sync-in-progress" }); }
      finally { if (holder.kind === "acquired") holder.release(); }
      const deadline = await run(token, 1);
      expect({ status: deadline.status, stderr: deadline.stderr }).toMatchObject({ status: 10 });
      expect(JSON.parse(readFileSync(result, "utf8"))).toMatchObject({ phase: "refused", error: "deadline-passed" });
      const changed = await run("a".repeat(43));
      expect({ status: changed.status, stderr: changed.stderr }).toMatchObject({ status: 10 });
      expect(JSON.parse(readFileSync(result, "utf8"))).toMatchObject({ phase: "refused", error: "plan-changed" });
      expect(JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")).version).toBe("2.0.0");
      expect(readFileSync(log, "utf8")).not.toContain('"install"');
      const rolledBack = await run(token, undefined, true);
      expect({ status: rolledBack.status, stdout: rolledBack.stdout, stderr: rolledBack.stderr }).toMatchObject({ status: 1 });
      expect(JSON.parse(readFileSync(result, "utf8"))).toEqual({ phase: "failed", rollbackPerformed: true });
      expect(JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")).version).toBe("2.0.0");
      expireFixtureFence(home);
      const updated = await run(token);
      expect({ status: updated.status, stdout: updated.stdout, stderr: updated.stderr }).toMatchObject({ status: 0 });
      expect(JSON.parse(readFileSync(result, "utf8"))).toEqual({ phase: "installed", activeRoot: pkg });
      expect(JSON.parse(readFileSync(join(home, "update-orchestrated.json"), "utf8")).fenceUntil).toBeUndefined();
      expect(isUpdateInFlight(home)).toBe(false);
      await expectSyncAdmission(pkg, root, env, true);
      expect(JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")).version).toBe("2.1.0");
      expect(readFileSync(log, "utf8")).toContain("easyproxy@2.1.0");
      const calls = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
      // The child takes the result capability out of its environment before any probe or installer runs.
      expect(calls.length).toBeGreaterThan(0); expect(calls.filter(call => call.capability !== null)).toEqual([]);
      expect(calls.find(call => call.args[0] === "view").outcome.phase).toBe("preflight");
      expect(calls.some(call => call.args[0] === "view" && call.args.includes("dist.integrity") && call.args.includes("easyproxy@2.1.0"))).toBe(true);
      expect(calls.find(call => call.args[0] === "install").outcome.phase).toBe("mutating");
      expect(calls.find(call => call.args[0] === "install").args).toContain("easyproxy@2.1.0");
      const installs = calls.filter(call => call.args[0] === "install").length;
      expireFixtureFence(home);
      const current = await run(token);
      expect({ status: current.status, stderr: current.stderr }).toMatchObject({ status: 0 });
      expect(JSON.parse(readFileSync(result, "utf8"))).toEqual({ phase: "preflight" });
      expect(readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line)).filter(call => call.args[0] === "install")).toHaveLength(installs);
    }
    if (scenario === "parent apply") {
      const parentTimeout = await parent({ EPX_FIXTURE_TIMEOUT: "1", EPX_FIXTURE_DESCENDANT: descendant });
      expect({ status: parentTimeout.status, stderr: parentTimeout.stderr }).toMatchObject({ status: 12 });
      expect(JSON.parse(parentTimeout.stdout)).toMatchObject({ applied: false, error: "installer-termination-unconfirmed" });
      expect(isUpdateInFlight(home)).toBe(true);
      expireFixtureFence(home);
      const sync = tryAcquireUpdateSyncMutex(home, "sync");
      expect(sync.kind).toBe("acquired");
      try { const blocked = await parent(); expect(blocked.status).toBe(10); expect(JSON.parse(blocked.stdout).error).toBe("sync-in-progress"); }
      finally { if (sync.kind === "acquired") sync.release(); }
      const parentRollback = await parent({ EPX_FIXTURE_ROLLBACK: "1" });
      expect({ status: parentRollback.status, stderr: parentRollback.stderr }).toMatchObject({ status: 11 });
      expect(JSON.parse(parentRollback.stdout)).toMatchObject({ rolledBack: true, applied: false });
      expireFixtureFence(home);
      const parentApplied = await parent({ EPX_FIXTURE_MOVED: "1" });
      expect({ status: parentApplied.status, stderr: parentApplied.stderr }).toMatchObject({ status: 0 });
      expect(JSON.parse(parentApplied.stdout)).toMatchObject({ applied: true, toVersion: "2.1.0" });
      expect(readFileSync(log, "utf8")).toContain("easyproxy@2.1.0");
      expect(readFileSync(log, "utf8")).toContain("easyproxy@preview");
      expect(readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line)).filter(call => call.capability !== null)).toEqual([]);
      expireFixtureFence(home);
    }
    if (scenario === "parent uncertainty") {
      const resetVersion = () => {
        const m = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")); m.version = "2.0.0";
        writeFileSync(join(pkg, "package.json"), JSON.stringify(m));
      };
      resetVersion();
      const overrun = await spawnAsync(node, parentArgs, { cwd: root, env: { ...parentEnv, EPX_FIXTURE_OVERRUN: "1" },
        timeout: 30000, ignoreStderr: true });
      expect(overrun.status).toBe(12);
      expect(JSON.parse(overrun.stdout).error).toBe("overrun");
      const marker = JSON.parse(readFileSync(join(home, "update-orchestrated.json"), "utf8"));
      expect(marker.phase).toBe("mutating");
      expect(() => process.kill(marker.pid, 0)).not.toThrow();
      expect(isUpdateInFlight(home)).toBe(true);
      await new Promise<void>((resolveDone, rejectDone) => {
        const timer = setTimeout(() => { observer.close(); rejectDone(new Error("fixture child did not finish")); }, 30000);
        const check = () => {
          const current = JSON.parse(readFileSync(join(home, "update-orchestrated.json"), "utf8"));
          if (["installed", "failed", "refused"].includes(current.phase) && inspectUpdateSyncMutex(home) === "free") {
            clearTimeout(timer); observer.close(); resolveDone();
          }
        };
        const observer = watch(home, check);
        check();
      });
      expireFixtureFence(home);
      resetVersion();
      const missing = await parent({ EPX_FIXTURE_EXIT_EFFECT: "missing" });
      expect({ status: missing.status, stderr: missing.stderr }).toMatchObject({ status: 12 });
      expect(JSON.parse(missing.stdout).error).toBe("outcome-unverified");
      expireFixtureFence(home);
      resetVersion();
      const damaged = await parent({ EPX_FIXTURE_EXIT_EFFECT: "damage" });
      expect({ status: damaged.status, stderr: damaged.stderr }).toMatchObject({ status: 12 });
      expect(JSON.parse(damaged.stdout)).toMatchObject({ error: "install-unverified", applied: false });
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 90000);
}

test.skipIf(process.platform === "win32").concurrent("identity probe is passive through both Node and Bun entrypoints", async () => {
  const root = mkdtempSync(join(tmpdir(), "epx-identity-probe-"));
  const home = join(root, "home"), pkg = join(root, "node_modules/easyproxy");
  mkdirSync(home); mkdirSync(pkg, { recursive: true });
  try {
    cpSync(repoPath("src"), join(pkg, "src"), { recursive: true });
    cpSync(repoPath("bin"), join(pkg, "bin"), { recursive: true });
    cpSync(repoPath("package.json"), join(pkg, "package.json"));
    symlinkSync(repoPath("node_modules"), join(pkg, "node_modules"));
    writeFileSync(join(home, "config.json"), JSON.stringify({ port: 1 }));
    const backup = join(root, "node_modules/@aquilaxk/.epx-backup-fixture/easyproxy");
    mkdirSync(backup, { recursive: true }); writeFileSync(join(backup, "keep"), "backup");
    mkdirSync(join(root, ".easyproxy-desktop"));
    writeFileSync(join(root, ".easyproxy-desktop/cli.json"), "malformed desktop record");
    const node = resolveNodeExecutable();
    const env = { ...process.env, HOME: root, USERPROFILE: root, EASYPROXY_HOME: home, CODEX_HOME: join(root, "codex"),
      EPX_TEST_HOME_GUARD: "1", EPX_REAL_HOME: process.env.EPX_REAL_HOME ?? homedir(), EASYPROXY_BUN_PATH: process.execPath,
      EASYPROXY_CODEX_SHIM_AUTO_RESTORE: "1", PATH: root };
    const probes = await Promise.all(
      ([[node, join(pkg, "bin/epx.mjs")], [process.execPath, join(pkg, "src/cli/index.ts")]] as const)
        .map(([bin, entry]) => spawnAsync(bin, [entry, "__update-orchestrated-identity"], { cwd: root, env, timeout: 15000 })),
    );
    for (const result of probes) {
      expect({ status: result.status, stderr: result.stderr }).toMatchObject({ status: 0 });
      expect(JSON.parse(result.stdout)).toMatchObject({ kind: "absent", cliRoot: realpathSync.native(pkg) });
    }
    expect(readdirSync(home)).toEqual(["config.json"]);
    expect(readFileSync(join(backup, "keep"), "utf8")).toBe("backup");
    const missing = join(root, "missing/node_modules/easyproxy");
    mkdirSync(join(missing, "bin"), { recursive: true }); mkdirSync(join(missing, "node_modules/bun"), { recursive: true });
    cpSync(repoPath("bin/epx.mjs"), join(missing, "bin/epx.mjs")); symlinkSync(repoPath("src"), join(missing, "src"));
    writeFileSync(join(missing, "package.json"), JSON.stringify({ name: "easyproxy", version: "2.0.0" }));
    writeFileSync(join(missing, "node_modules/bun/package.json"), JSON.stringify({ name: "bun", version: "1.0.0" }));
    writeFileSync(join(missing, "node_modules/bun/install.js"), `require('node:fs').writeFileSync(${JSON.stringify(join(root, "bun-installed"))},'bad')`);
    const noBun = await spawnAsync(node, [join(missing, "bin/epx.mjs"), "__update-orchestrated-identity"], {
      cwd: root, env: { ...env, EASYPROXY_BUN_PATH: "" }, timeout: 15000,
    });
    expect(noBun.status).not.toBe(0);
    expect(existsSync(join(root, "bun-installed"))).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 40000);

test.skipIf(process.platform === "win32").concurrent("authorized npm launcher child writes a preflight outcome before package checks", async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "epx-node-child-")));
  const home = join(root, "home"), pkg = join(root, "node_modules/easyproxy");
  const result = join(root, "result.json");
  try {
    mkdirSync(home); mkdirSync(join(pkg, "bin"), { recursive: true });
    cpSync(repoPath("bin/epx.mjs"), join(pkg, "bin/epx.mjs"));
    symlinkSync(repoPath("src"), join(pkg, "src"));
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "easyproxy", version: "2.0.0", type: "module" }));
    const node = resolveNodeExecutable();
    const expected = encodeOrchestratedExpect({ home, cliRoot: pkg, servingRoot: null, runtimePid: null, planToken: "a".repeat(43) });
    const { capability } = issueOrchestratedResultCapability(result);
    const child = await spawnAsync(node, [join(pkg, "bin/epx.mjs"), "update", "--version", "2.1.0", "--orchestrated-expect", expected, "--orchestrated-result", result], {
      cwd: root, timeout: 30000,
      env: { ...process.env, HOME: root, USERPROFILE: root, EASYPROXY_HOME: home, CODEX_HOME: join(root, "codex"),
        EPX_TEST_HOME_GUARD: "1", EPX_REAL_HOME: process.env.EPX_REAL_HOME ?? homedir(), EPX_UPDATE_ORCHESTRATED_CHILD: "1", EPX_UPDATE_RESULT_CAPABILITY: capability, PATH: root },
    });
    expect(child.status).not.toBe(64);
    expect(JSON.parse(readFileSync(result, "utf8"))).toMatchObject({ phase: "preflight" });
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 35000);

test.concurrent("authorized child reaches Bun update preflight while internal flags without authorization are rejected", async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "epx-child-entry-")));
  const home = join(root, "home"), codex = join(root, "codex"), result = join(root, "result.json");
  mkdirSync(home); mkdirSync(codex); assertNotRealHomeUnderTest(home);
  const expectValue = encodeOrchestratedExpect({ home, cliRoot: repoPath(), servingRoot: null, runtimePid: null, planToken: "a".repeat(43) });
  const args = ["update", "--version", "99.0.0", "--orchestrated-expect", expectValue, "--orchestrated-result", result];
  const run = async (authorized: boolean, launcher: "bun" | "node" = "bun") => {
    const capability = authorized ? issueOrchestratedResultCapability(result).capability : undefined;
    const [cmd, entry] = launcher === "bun"
      ? [process.execPath, repoPath("src/cli/index.ts")]
      : [resolveNodeExecutable(), repoPath("bin/epx.mjs")];
    const r = await spawnAsync(cmd, [entry, ...args], {
      cwd: root,
      env: { ...process.env, HOME: root, USERPROFILE: root, EASYPROXY_HOME: home, CODEX_HOME: codex,
        EPX_TEST_HOME_GUARD: "1", EPX_REAL_HOME: process.env.EPX_REAL_HOME ?? homedir(),
        EPX_UPDATE_ORCHESTRATED_CHILD: authorized ? "1" : "0", EPX_UPDATE_RESULT_CAPABILITY: capability },
    });
    return { stdout: r.stdout, stderr: r.stderr, code: r.status };
  };
  try {
    const rejected = await run(false);
    expect(rejected.code).toBe(64); expect(JSON.parse(rejected.stdout)).toEqual({ error: "usage" }); expect(existsSync(result)).toBe(false);
    const child = await run(true);
    expect(child.code).toBe(1);
    expect(JSON.parse(readFileSync(result, "utf8"))).toEqual({ phase: "preflight" });
    // Through the Node launcher, the source checkout hands the same child to the Bun CLI with its capability.
    rmSync(result);
    await run(true, "node");
    expect(JSON.parse(readFileSync(result, "utf8"))).toEqual({ phase: "preflight" });
    expect(JSON.parse(readFileSync(join(home, "update-orchestrated.json"), "utf8")).phase).toBe("failed");
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 30000);

test.skipIf(process.platform === "win32").concurrent("Bun-global apply runs the real child with the plan's exact target", async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "epx-bun-global-")));
  const home = join(root, "home"), epxHome = join(home, ".easyproxy"), path = join(root, "path");
  const pkg = join(home, ".bun/install/global/node_modules/easyproxy"), log = join(root, "commands");
  mkdirSync(pkg, { recursive: true }); mkdirSync(epxHome, { recursive: true }); mkdirSync(path);
  writeFileSync(join(epxHome, "config.json"), JSON.stringify({ port: 1, hostname: "127.0.0.1" }));
  cpSync(repoPath("src"), join(pkg, "src"), { recursive: true });
  cpSync(repoPath("bin"), join(pkg, "bin"), { recursive: true });
  const manifest = JSON.parse(readFileSync(repoPath("package.json"), "utf8")); manifest.version = "2.0.0";
  writeFileSync(join(pkg, "package.json"), JSON.stringify(manifest));
  symlinkSync(repoPath("node_modules"), join(pkg, "node_modules"));
  writeFileSync(join(path, "npm"), `#!/bin/sh\nprintf '%s\\n' "$*" >> "$EPX_FIXTURE_LOG"\nprintf 'CAP=%s\\n' "\${EPX_UPDATE_RESULT_CAPABILITY:-none}" >> "$EPX_FIXTURE_LOG"\ncase "$*" in *dist.integrity*) printf 'sha512-YWJj\\n';; *) if [ -e "$EPX_FIXTURE_PKG/tag-queried" ]; then printf '2.2.0\\n'; else : > "$EPX_FIXTURE_PKG/tag-queried"; printf '2.1.0\\n'; fi;; esac\n`);
  chmodSync(join(path, "npm"), 0o755);
  writeFileSync(join(path, "bun"), `#!/bin/sh\nprintf '%s\\n' "$*" >> "$EPX_FIXTURE_LOG"\nprintf 'CAP=%s\\n' "\${EPX_UPDATE_RESULT_CAPABILITY:-none}" >> "$EPX_FIXTURE_LOG"\nexec '${process.execPath}' -e 'const fs=require("node:fs"),root=process.env.EPX_FIXTURE_PKG;fs.writeFileSync(root+"/installer-ready","");const end=Date.now()+10000;const t=setInterval(()=>{if(!fs.existsSync(root+"/installer-release") && Date.now()<end)return;clearInterval(t);const p=root+"/package.json",m=JSON.parse(fs.readFileSync(p,"utf8"));m.version="2.1.0";fs.writeFileSync(p,JSON.stringify(m));},10);'\n`);
  chmodSync(join(path, "bun"), 0o755);
  const proc = Bun.spawn([process.execPath, join(pkg, "src/cli/index.ts"), "update", "--yes", "--json", "--tag", "preview"], {
    cwd: root, stdout: "pipe", stderr: "pipe", env: { ...process.env, NODE_COMPILE_CACHE: sharedNodeCompileCache, HOME: home, USERPROFILE: home, EASYPROXY_HOME: epxHome,
      CODEX_HOME: join(home, ".codex"), CLAUDE_CONFIG_DIR: join(home, ".claude"), PATH: `${path}:/usr/bin:/bin`,
      EPX_TEST_HOME_GUARD: "1", EPX_REAL_HOME: process.env.EPX_REAL_HOME ?? homedir(), EPX_FIXTURE_LOG: log, EPX_FIXTURE_PKG: pkg },
  });
  try {
    const ready = join(pkg, "installer-ready"), release = join(pkg, "installer-release"), deadline = Date.now() + 15000;
    while (!existsSync(ready) && Date.now() < deadline && proc.exitCode === null) await Bun.sleep(10);
    expect(existsSync(ready)).toBe(true);
    proc.kill("SIGTERM");
    await Bun.sleep(150);
    expect(tryAcquireUpdateSyncMutex(epxHome, "sync")).toMatchObject({ kind: "busy", holder: "update" });
    expect(isUpdateInFlight(epxHome)).toBe(true);
    writeFileSync(release, "release");
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect({ code, stderr, stdout }).toMatchObject({ code: 0 });
    expect(JSON.parse(stdout)).toMatchObject({ schema: "epx.update.result/1", applied: true, healthy: true, toVersion: "2.1.0" });
    expect(JSON.parse(readFileSync(join(epxHome, "update-orchestrated.json"), "utf8")).fenceUntil).toBeUndefined();
    expect(isUpdateInFlight(epxHome)).toBe(false);
    await expectSyncAdmission(pkg, root, { ...process.env, HOME: home, USERPROFILE: home, EASYPROXY_HOME: epxHome,
      CODEX_HOME: join(home, ".codex"), CLAUDE_CONFIG_DIR: join(home, ".claude"), PATH: `${path}:/usr/bin:/bin`,
      EPX_TEST_HOME_GUARD: "1", EPX_REAL_HOME: process.env.EPX_REAL_HOME ?? homedir() }, true);
    expect(readFileSync(log, "utf8")).toContain("add -g easyproxy@2.1.0");
    expect(readFileSync(log, "utf8").match(/@preview version/g)).toHaveLength(1);
    const noCapability = () => { const seen = readFileSync(log, "utf8").split("\n").filter(line => line.startsWith("CAP="));
      expect(seen.length).toBeGreaterThan(0); expect(seen.filter(line => line !== "CAP=none")).toEqual([]); };
    noCapability();
    expect(JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")).version).toBe("2.1.0");
    expireFixtureFence(epxHome);
    const reset = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")); reset.version = "2.0.0";
    writeFileSync(join(pkg, "package.json"), JSON.stringify(reset));
    rmSync(join(pkg, "tag-queried"));
    const updateSource = join(pkg, "src/update/index.ts");
    const source = readFileSync(updateSource, "utf8");
    const point = '  if (r.status === 0) {\n    if (homePolicy.packageOnly)';
    if (!source.includes(point)) throw new Error("recovery injection point missing");
    writeFileSync(updateSource, source.replace(point, '  if (r.status === 0) {\n    throw new Error("fixture recovery failure");\n    if (homePolicy.packageOnly)'));
    const failed = await spawnAsync(process.execPath, [join(pkg, "src/cli/index.ts"), "update", "--yes", "--json"], {
      cwd: root, env: { ...process.env, HOME: home, USERPROFILE: home, EASYPROXY_HOME: epxHome,
        CODEX_HOME: join(home, ".codex"), CLAUDE_CONFIG_DIR: join(home, ".claude"), PATH: `${path}:/usr/bin:/bin`,
        EPX_TEST_HOME_GUARD: "1", EPX_REAL_HOME: process.env.EPX_REAL_HOME ?? homedir(), EPX_FIXTURE_LOG: log, EPX_FIXTURE_PKG: pkg },
    });
    expect({ code: failed.status, stderr: failed.stderr }).toMatchObject({ code: 12 });
    expect(JSON.parse(failed.stdout)).toMatchObject({ applied: true, healthy: false, error: "runtime-unhealthy" });
    expect(JSON.parse(readFileSync(join(epxHome, "update-orchestrated.json"), "utf8")).phase).toBe("installed");
    expireFixtureFence(epxHome);
    writeFileSync(join(pkg, "package.json"), JSON.stringify(reset));
    const childResult = join(root, "result.json"), cliRoot = realpathSync.native(pkg), childHome = epxHome;
    const planToken = createUpdatePlanToken({ currentVersion: "2.0.0", targetVersion: "2.1.0", installer: "bun", cliRoot,
      servingRoot: null, runtimeOwner: "none", runtime: null });
    const childExpect = encodeOrchestratedExpect({ home: childHome, cliRoot, servingRoot: null, runtimePid: null, planToken });
    const { capability } = issueOrchestratedResultCapability(childResult);
    const worker = await spawnAsync(process.execPath, [join(pkg, "src/cli/index.ts"), "update", "--version", "2.1.0",
      "--orchestrated-expect", childExpect, "--orchestrated-result", childResult], {
      cwd: root, env: { ...process.env, HOME: home, USERPROFILE: home, EASYPROXY_HOME: epxHome,
        CODEX_HOME: join(home, ".codex"), CLAUDE_CONFIG_DIR: join(home, ".claude"), PATH: `${path}:/usr/bin:/bin`,
        EPX_UPDATE_ORCHESTRATED_CHILD: "1", EPX_UPDATE_RESULT_CAPABILITY: capability, EPX_TEST_HOME_GUARD: "1", EPX_REAL_HOME: process.env.EPX_REAL_HOME ?? homedir(),
        EPX_FIXTURE_LOG: log, EPX_FIXTURE_PKG: pkg },
    });
    expect({ code: worker.status, stderr: worker.stderr }).toMatchObject({ code: 1 });
    expect(JSON.parse(readFileSync(childResult, "utf8"))).toMatchObject({ phase: "installed", activeRoot: cliRoot, recoveryFailed: true, error: "runtime-unhealthy" });
    noCapability();
  } finally {
    if (proc.exitCode === null) {
      writeFileSync(join(pkg, "installer-release"), "release");
      const ended = await Promise.race([proc.exited.then(() => true), Bun.sleep(15000).then(() => false)]);
      if (!ended) throw new Error(`test worker did not exit; retained ${root}`);
    }
    rmSync(root, { recursive: true, force: true });
  }
}, 60000);

test.concurrent("a source checkout update plan emits one JSON refusal in a temporary home", async () => {
  const root = mkdtempSync(join(tmpdir(), "epx-update-entry-"));
  const home = join(root, "epx"), codex = join(root, "codex");
  mkdirSync(home); mkdirSync(codex); assertNotRealHomeUnderTest(home);
  writeFileSync(join(home, "config.json"), JSON.stringify({ port: 1 }));
  const env = { ...process.env, HOME: root, USERPROFILE: root, EASYPROXY_HOME: home, CODEX_HOME: codex,
    CODEX_SQLITE_HOME: codex, CLAUDE_CONFIG_DIR: join(root, "claude"), EPX_REAL_HOME: process.env.EPX_REAL_HOME ?? homedir(), EPX_TEST_HOME_GUARD: "1" };
  try {
    const first = await spawnAsync(process.execPath, [repoPath("src/cli/index.ts"), "update", "--plan", "--json"], { cwd: root, env });
    expect(first.status).toBe(0);
    expect(JSON.parse(first.stdout)).toMatchObject({ schema: "epx.update.plan/1", installer: "source", canApply: false, reason: "source-checkout", updateInFlight: false });
    expect(first.stderr).not.toContain("shim repair");
    writeFileSync(join(home, "update-orchestrated.json"), JSON.stringify({ pid: process.pid, phase: "mutating", startedAt: Date.now() }));
    const active = await spawnAsync(process.execPath, [repoPath("src/cli/index.ts"), "update", "--plan", "--json"], { cwd: root, env });
    expect(active.status).toBe(0);
    expect(active.stderr).not.toContain("shim repair");
    expect(JSON.parse(active.stdout).updateInFlight).toBe(true);
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 30000);

test.skipIf(process.platform === "win32").concurrent("npm-shaped launcher plans without repair or Desktop handoff, including missing Bun", async () => {
  const root = mkdtempSync(join(tmpdir(), "epx-plan-launcher-"));
  const home = join(root, "home"), epxHome = join(home, ".easyproxy"), path = join(root, "path");
  const pkg = join(root, "lib", "node_modules", "@aquilaxk", "easyproxy");
  const backup = join(root, "lib", "node_modules", "@aquilaxk", ".epx-backup-123", "easyproxy");
  const npmLog = join(root, "npm-log");
  const envLog = join(root, "npm-env");
  mkdirSync(pkg, { recursive: true }); mkdirSync(epxHome, { recursive: true }); mkdirSync(path); mkdirSync(backup, { recursive: true });
  mkdirSync(join(home, ".easyproxy-desktop"), { recursive: true });
  writeFileSync(join(home, ".easyproxy-desktop", "cli.json"), JSON.stringify({ version: 1, enabled: true, bundle: { platform: process.platform, kind: process.platform === "darwin" ? "macos-app" : "linux-deb", cliExecutable: join(root, "no-desktop") } }));
  writeFileSync(join(backup, "keep"), "backup");
  mkdirSync(join(epxHome, "codex-shim.json"));
  writeFileSync(join(epxHome, "config.json"), JSON.stringify({ port: 1 }));
  cpSync(repoPath("src"), join(pkg, "src"), { recursive: true });
  cpSync(repoPath("bin"), join(pkg, "bin"), { recursive: true });
  cpSync(repoPath("package.json"), join(pkg, "package.json"));
  mkdirSync(join(pkg, "node_modules"));
  for (const name of readdirSync(repoPath("node_modules"))) {
    if (name !== "bun") symlinkSync(repoPath("node_modules", name), join(pkg, "node_modules", name));
  }
  symlinkSync(repoPath("node_modules", "bun"), join(pkg, "node_modules", "bun"));
  writeFileSync(join(path, "npm"), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${npmLog}'\nprintf '%s|%s|%s|%s|%s|%s\\n' "$npm_config_cache" "$npm_config_logs_dir" "$npm_config_logs_max" "$npm_config_update_notifier" "$pnpm_config_cache_dir" "$BUN_INSTALL_CACHE_DIR" >> '${envLog}'\n/bin/mkdir -p "$npm_config_cache"\n: > "$npm_config_cache/probe-write"\n[ "$1" = view ] || exit 1\nprintf '99.0.0\\n'\n`); chmodSync(join(path, "npm"), 0o755);
  const node = resolveNodeExecutable();
  const env = { ...process.env, HOME: home, USERPROFILE: home, EASYPROXY_HOME: epxHome, CODEX_HOME: join(home, ".codex"),
    CLAUDE_CONFIG_DIR: join(home, ".claude"), PATH: path, npm_config_cache: join(home, "user-cache"), EASYPROXY_BUN_PATH: "", EPX_TEST_HOME_GUARD: "1", EPX_REAL_HOME: process.env.EPX_REAL_HOME ?? homedir(), EASYPROXY_CODEX_SHIM_AUTO_RESTORE: "1" };
  const launch = async (args = ["--plan", "--json", "--version", "99.0.0"]) => {
    const r = await spawnAsync(node, [join(pkg, "bin", "epx.mjs"), "update", ...args], { cwd: root, env });
    return { stdout: r.stdout, stderr: r.stderr, code: r.status };
  };
  try {
    const usageCases: Array<[string, string, string[]]> = [];
    for (const [executable, entry] of [[node, join(pkg, "bin/epx.mjs")], [process.execPath, join(pkg, "src/cli/index.ts")]] as const) {
      for (const args of [["--plan=true"], ["--plan=true", "--json=true"], ["--yes=1", "--json"], ["--json=false"]]) {
        usageCases.push([executable, entry, args]);
      }
    }
    const usageResults = await Promise.all(
      usageCases.map(async ([executable, entry, args]) => ({
        args,
        result: await spawnAsync(executable, [entry, "update", ...args], { cwd: root, env }),
      })),
    );
    for (const { args, result } of usageResults) {
      expect({ args, code: result.status }).toEqual({ args, code: 64 });
      expect(JSON.parse(result.stdout)).toEqual({ error: "usage" });
    }
    expect(existsSync(npmLog)).toBe(false);
    expect(readFileSync(join(backup, "keep"), "utf8")).toBe("backup");
    expect(existsSync(join(epxHome, "update-orchestrated.json"))).toBe(false);
    expect(existsSync(join(epxHome, "codex-shim.json"))).toBe(true);
    const first = await launch();
    const [cache, logs, logsMax, notifier, pnpmCache, bunCache] = readFileSync(envLog, "utf8").trim().split("|");
    expect(cache).toBeTruthy(); expect(cache!.startsWith(home)).toBe(false);
    expect(logs!.startsWith(cache!)).toBe(true); expect(logsMax).toBe("0"); expect(notifier).toBe("false");
    expect(pnpmCache!.startsWith(cache!)).toBe(true); expect(bunCache!.startsWith(cache!)).toBe(true);
    expect(existsSync(cache!)).toBe(false); expect(existsSync(join(home, "user-cache"))).toBe(false);
    expect({ code: first.code, stderr: first.stderr }).toMatchObject({ code: 0 });
    expect({ stderr: first.stderr, npmLog: existsSync(npmLog) ? readFileSync(npmLog, "utf8") : "missing" }).toMatchObject({ npmLog: expect.stringContaining("easyproxy@99.0.0") });
    expect(first.stderr).not.toContain("auto-restore");
    expect(JSON.parse(first.stdout)).toMatchObject({ installer: "npm", targetVersion: "99.0.0", canApply: true });
    const mismatch = await launch(["--yes", "--json", "--version", "99.0.0", "--expect-plan", "a".repeat(43)]);
    expect(mismatch.code).toBe(10);
    expect(JSON.parse(mismatch.stdout)).toMatchObject({ error: "plan-changed" });
    const deadline = await launch(["--yes", "--json", "--version", "99.0.0", "--not-after", "1"]);
    expect(deadline.code).toBe(10);
    expect(JSON.parse(deadline.stdout)).toMatchObject({ error: "deadline-passed" });
    const apply = await launch(["--yes", "--json", "--version", "99.0.0"]);
    expect(apply.stderr).toContain("easyproxy v");
    expect(JSON.parse(apply.stdout).error).not.toBe("plan-unavailable");
    expect(readFileSync(npmLog, "utf8")).toContain("easyproxy@99.0.0");
    const entry = join(pkg, "src/cli/index.ts"), originalEntry = readFileSync(entry, "utf8");
    for (const invalidPlan of ["console.log('not json')", "process.stdout.write('x'.repeat(65537))", "process.exit(1)"]) {
      writeFileSync(entry, invalidPlan);
      const invalid = await launch(["--yes", "--json", "--version", "99.0.0"]);
      expect(invalid.code).toBe(10);
      expect(JSON.parse(invalid.stdout)).toMatchObject({ error: "plan-unavailable", applied: false });
    }
    writeFileSync(entry, originalEntry);
    rmSync(join(pkg, "node_modules", "bun"));
    const missing = await launch();
    expect(missing.code).toBe(0);
    expect(JSON.parse(missing.stdout)).toMatchObject({ installer: "npm", reason: "plan-unavailable", canApply: false });
    const missingApply = await launch(["--yes", "--json", "--version", "99.0.0"]);
    expect(missingApply.code).toBe(10);
    expect(JSON.parse(missingApply.stdout)).toMatchObject({ error: "plan-unavailable", applied: false });
    const bunDir = join(pkg, "node_modules", "bun"), installed = join(root, "unexpected-bun-install");
    mkdirSync(bunDir); writeFileSync(join(bunDir, "package.json"), JSON.stringify({ name: "bun", version: "1.4.4" }));
    writeFileSync(join(bunDir, "install.js"), `require('node:fs').writeFileSync(${JSON.stringify(installed)},'unexpected')`);
    const sync = await spawnAsync(node, [join(pkg, "bin/epx.mjs"), "sync", "--local-only"], { cwd: root, env: { ...env, EPX_NO_DESKTOP_HANDOFF: "1" }, timeout: 30000 });
    expect({ status: sync.status, stderr: sync.stderr }).toMatchObject({ status: 1, stderr: expect.stringContaining("Bun is unavailable") });
    expect(existsSync(installed)).toBe(false);
    expect(readFileSync(join(backup, "keep"), "utf8")).toBe("backup");
    expect(missing.stderr).not.toContain("auto-restore");
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 60000);

test("the Node launcher classifies orchestration before package-manager update and boot recovery", () => {
  const source = readFileSync(repoPath("bin/epx.mjs"), "utf8");
  const classification = source.indexOf("const orchestratedUpdate =");
  expect(classification).toBeGreaterThan(-1);
  expect(classification).toBeLessThan(source.indexOf('process.argv[2] === "update" && installMethod === "mise"'));
  expect(classification).toBeLessThan(source.indexOf('const probe = bootRestoreProbe('));
});

test.concurrent("malformed and unsupported internal orchestration is rejected before legacy update", async () => {
  const root = mkdtempSync(join(tmpdir(), "epx-update-help-"));
  const home = join(root, "epx"), codex = join(root, "codex");
  mkdirSync(home); mkdirSync(codex); assertNotRealHomeUnderTest(home);
  const node = resolveNodeExecutable();
  const env = { ...process.env, HOME: root, USERPROFILE: root, EASYPROXY_HOME: home, CODEX_HOME: codex,
    EPX_REAL_HOME: process.env.EPX_REAL_HOME ?? homedir(), EPX_TEST_HOME_GUARD: "1" };
  try {
    const cases: Array<[string, string, string[]]> = [];
    for (const [executable, entry] of [[node, repoPath("bin/epx.mjs")], [process.execPath, repoPath("src/cli/index.ts")]] as const) {
      for (const args of [["--plan", "--json", "--help"], ["--version", "99.0.0", "--orchestrated-result", join(root, "result.json")]]) {
        cases.push([executable, entry, args]);
      }
    }
    const results = await Promise.all(
      cases.map(([executable, entry, args]) => spawnAsync(executable, [entry, "update", ...args], { cwd: root, env })),
    );
    for (const r of results) {
      expect(r.status).toBe(64);
      expect(JSON.parse(r.stdout)).toEqual({ error: "usage" });
      expect(r.stderr).toContain("Usage:");
    }
    expect(existsSync(join(root, "result.json"))).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 30000);
