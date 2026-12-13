import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { repoPath } from "../helpers/repo-root";

const TEST_DIR = join(import.meta.dir, ".tmp-stale-state-purge-test");
let prevEasyproxyHome: string | undefined;

describe("snapshot-guarded stale-state purge", () => {
  beforeEach(() => {
    prevEasyproxyHome = process.env.EASYPROXY_HOME;
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.EASYPROXY_HOME = TEST_DIR;
  });

  afterEach(() => {
    if (prevEasyproxyHome === undefined) delete process.env.EASYPROXY_HOME;
    else process.env.EASYPROXY_HOME = prevEasyproxyHome;
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
  });

  test("removePidIfValueIs deletes only when the file still matches the snapshot", async () => {
    const { getPidPath, removePidIfValueIs } = await import("../../src/config");

    writeFileSync(getPidPath(), "123");
    removePidIfValueIs(999); // concurrent start rewrote the file since the snapshot
    expect(existsSync(getPidPath())).toBe(true);
    expect(readFileSync(getPidPath(), "utf-8")).toBe("123");

    removePidIfValueIs(123);
    expect(existsSync(getPidPath())).toBe(false);

    removePidIfValueIs(null); // nothing on disk: no-op, no throw
  });

  test("removeRuntimePortIfPidIs deletes matching and invalid-snapshot records, keeps fresh ones", async () => {
    const { getConfigDir, removeRuntimePortIfPidIs } = await import("../../src/config");
    const runtimePath = join(getConfigDir(), "runtime-port.json");

    writeFileSync(runtimePath, JSON.stringify({ pid: 42, port: 58195 }));
    removeRuntimePortIfPidIs(7); // a different (fresh) record — keep it
    expect(existsSync(runtimePath)).toBe(true);

    removeRuntimePortIfPidIs(42);
    expect(existsSync(runtimePath)).toBe(false);

    // Invalid content snapshots as null and is purged as stale.
    writeFileSync(runtimePath, "not json");
    removeRuntimePortIfPidIs(null);
    expect(existsSync(runtimePath)).toBe(false);
  });

  test("handleStop snapshots stale state before probing and purges through the guards", () => {
    const cliSource = readFileSync(repoPath("src", "cli", "index.ts"), "utf8");
    expect(cliSource).toContain("return runStopCommand(args, approval);");
    const stopFn = readFileSync(repoPath("src", "cli", "commands", "stop.ts"), "utf8");

    const snapshotAt = stopFn.indexOf("const stalePidValue = readPidFileValue()");
    // The orphan probe opts into package-tree fenced identity (#5496); its position is what matters.
    const probeAt = stopFn.indexOf("await findLiveProxy(");
    expect(snapshotAt).toBeGreaterThan(-1);
    expect(probeAt).toBeGreaterThan(-1);
    expect(snapshotAt).toBeLessThan(probeAt);
    expect(stopFn).toContain("removePidIfValueIs(stalePidValue)");
    expect(stopFn).toContain("removeRuntimePortIfPidIs(staleRuntimePid)");
    expect(stopFn).not.toContain("removePid();");
    expect(stopFn).not.toContain("removeRuntimePort();");
  });

  test("gui opens the actual bind host and recover-history surfaces a locked DB", () => {
    const cliSource = readFileSync(repoPath("src", "cli", "index.ts"), "utf8");
    expect(cliSource).toContain("return runRecoverHistoryCommand(args);");
    const recoverFn = readFileSync(repoPath("src", "cli", "commands", "recover-history.ts"), "utf8");
    const dispatchSource = readFileSync(repoPath("src", "cli", "dispatch.ts"), "utf8");
    // The gui URL is chosen by selectDefaultGuiUrl: a hub with the management ingress opens the
    // loopback-only dashboard, everything else still opens the actual bind host (#4236).
    expect(dispatchSource).toContain("const guiUrl = selectDefaultGuiUrl(config, live, deps.probeHostname)");
    expect(dispatchSource).toContain("const guiHost = probeHostname(live?.hostname ?? config.hostname)");
    expect(recoverFn).toContain("if (r.failed)");
    expect(recoverFn).toContain("process.exit(1)");
  });
});
