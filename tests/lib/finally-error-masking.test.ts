import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DESCRIBE_ERROR, runFaultChild } from "../helpers/fs-fault-child";
import { repoPath } from "../helpers/repo-root";

/**
 * A failed cleanup in a `finally` block must not replace the error the body already threw. Each
 * scenario injects the failing rename/close and the failing cleanup through `mock.module` in its
 * own bun process, then reads back which error the caller saw.
 */
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function scratch(): string {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "epx-finally-masking-")));
  roots.push(root);
  return root;
}
const moduleUrl = (...segments: string[]) => JSON.stringify(pathToFileURL(repoPath(...segments)).href);

const FS_FAULTS = `
import { mock } from "bun:test";
const fs = { ...await import("node:fs") };
let armed = true;
mock.module("node:fs", () => ({ ...fs,
  renameSync(from, to) {
    if (armed && String(from).endsWith(".tmp")) throw Object.assign(new Error("primary rename failure"), { code: "EXDEV" });
    return fs.renameSync(from, to);
  },
  unlinkSync(path) {
    if (armed && String(path).endsWith(".tmp")) throw Object.assign(new Error("cleanup unlink failure"), { code: "EIO" });
    return fs.unlinkSync(path);
  } }));
${DESCRIBE_ERROR}`;

async function reportOf(source: string, options?: Parameters<typeof runFaultChild>[1]) {
  const result = await runFaultChild(source, options);
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
  return JSON.parse(result.stdout.trim().split("\n").at(-1)!);
}

test("windows installer marker: a failed publish keeps its own error when the temp marker cannot be removed", async () => {
  const root = scratch();
  const marker = join(root, "update-orchestrated.json");
  writeFileSync(marker, JSON.stringify({ pid: 1111, phase: "mutating", startedAt: 1_000, terminationUnconfirmed: true }));
  const report = await reportOf(`${FS_FAULTS}
    const { publishWindowsInstallerPid } = await import(${moduleUrl("src/update/windows-installer-marker.mjs")});
    try { publishWindowsInstallerPid(${JSON.stringify(marker)}, 4242, { gone: () => true }); console.log(JSON.stringify({ threw: false })); }
    catch (error) { console.log(JSON.stringify({ threw: true, error: describeError(error) })); }`);
  expect(report.threw).toBe(true);
  expect(report.error).toMatchObject({ message: "primary rename failure", code: "EXDEV" });
  expect(report.error.suppressed).toEqual([{ message: "cleanup unlink failure", code: "EIO" }]);
});

test("posix install supervisor: the publish failure message names the rename, not the temp marker cleanup", async () => {
  const root = scratch();
  const marker = join(root, "update-orchestrated.json");
  writeFileSync(marker, JSON.stringify({ pid: 1111, phase: "mutating", startedAt: 1_000 }));
  const input = JSON.stringify({ file: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"], markerPath: marker, timeoutMs: 5_000, cwd: root });
  const result = await runFaultChild(`${FS_FAULTS}
    const { runPosixInstallerSupervisorMain } = await import(${moduleUrl("src/update/posix-install-supervisor.mjs")});
    await runPosixInstallerSupervisorMain();`, { args: ["supervise"], stdin: input });
  expect(result.status).toBe(0);
  const outcome = JSON.parse(result.stdout.trim().split("\n").at(-1)!);
  expect(outcome.error.code).toBe("EINSTALLJOIN");
  expect(outcome.error.message).toBe("could not publish installer group: primary rename failure");
}, 20_000);

test("mutation lease: a failed delegate publish keeps its own error when the temp owner file cannot be removed", async () => {
  const root = scratch();
  const report = await reportOf(`${FS_FAULTS}
    armed = false;
    const { acquireOwnershipMutationLease } = await import(${moduleUrl("src/service/ownership-mutation-lease.mjs")});
    const lease = acquireOwnershipMutationLease([${JSON.stringify(join(root, "service-state.json"))}], {});
    armed = true;
    let outcome;
    try { lease.addDelegate(4242); outcome = { threw: false }; }
    catch (error) { outcome = { threw: true, error: describeError(error) }; }
    armed = false;
    lease.release();
    console.log(JSON.stringify(outcome));`);
  expect(report.threw).toBe(true);
  expect(report.error).toMatchObject({ message: "primary rename failure", code: "EXDEV" });
  expect(report.error.suppressed).toEqual([{ message: "cleanup unlink failure", code: "EIO" }]);
});

const JSON_INPUT_FAULTS = (oversize: boolean) => `
import { mock } from "bun:test";
const fsp = { ...await import("node:fs/promises") };
mock.module("node:fs/promises", () => ({ ...fsp, open: async (...args) => {
  const handle = await fsp.open(...args);
  return new Proxy(handle, { get(target, key) {
    if (key === "close") return async () => { await target.close(); throw new Error("cleanup close failure"); };
    if (key === "stat" && ${oversize}) return async () => ({ isFile: () => true, size: 1 << 30 });
    const value = target[key];
    return typeof value === "function" ? value.bind(target) : value;
  } });
} }));
${DESCRIBE_ERROR}
const { readJsonInput } = await import(${moduleUrl("src/cli/json-input.ts")});`;

test("json input: a body refusal keeps its label when the file also fails to close", async () => {
  const root = scratch();
  const input = join(root, "input.json");
  writeFileSync(input, '{"a":1}');
  const report = await reportOf(`${JSON_INPUT_FAULTS(true)}
    try { await readJsonInput(${JSON.stringify(input)}); console.log(JSON.stringify({ threw: false })); }
    catch (error) { console.log(JSON.stringify({ threw: true, error: describeError(error) })); }`);
  expect(report.threw).toBe(true);
  expect(report.error.message).toBe("JSON input exceeds the 4 MiB management body limit");
  expect(report.error.suppressed).toEqual([{ message: "Unable to close JSON input file" }]);
});

test("json input: a failed close after a successful read still fails the read", async () => {
  const root = scratch();
  const input = join(root, "input.json");
  writeFileSync(input, '{"a":1}');
  const report = await reportOf(`${JSON_INPUT_FAULTS(false)}
    try { await readJsonInput(${JSON.stringify(input)}); console.log(JSON.stringify({ threw: false })); }
    catch (error) { console.log(JSON.stringify({ threw: true, error: describeError(error) })); }`);
  expect(report.threw).toBe(true);
  expect(report.error.message).toBe("Unable to close JSON input file");
  expect(report.error.suppressed).toEqual([]);
});
