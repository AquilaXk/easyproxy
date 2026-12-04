import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCleanup, runCleanupAsync, suppressedErrors, unlinkIfPresent } from "../../src/lib/cleanup-failure.mjs";

const cleanupFailure = Object.assign(new Error("cleanup failed"), { code: "EIO" });
const failing = () => { throw cleanupFailure; };

test("a body failure stays primary and carries the cleanup failure", () => {
  const primary = Object.assign(new Error("body failed"), { code: "EXDEV" });
  const run = () => {
    let failure: { error: unknown } | undefined;
    try { throw primary; } catch (error) { failure = { error }; throw error; } finally { runCleanup(failing, failure); }
  };
  expect(run).toThrow(primary);
  expect(suppressedErrors(primary)).toEqual([cleanupFailure]);
  expect(Object.keys(primary)).not.toContain("suppressed");
});

test("a cleanup failure after a completed body is thrown unchanged", () => {
  expect(() => runCleanup(failing, undefined)).toThrow(cleanupFailure);
});

test("a cleanup that succeeds changes nothing", () => {
  const primary = new Error("body failed");
  runCleanup(() => {}, { error: primary });
  expect(suppressedErrors(primary)).toEqual([]);
});

test("repeated cleanup failures accumulate on the same body error", () => {
  const primary = new Error("body failed");
  const second = new Error("second cleanup failed");
  runCleanup(failing, { error: primary });
  runCleanup(() => { throw second; }, { error: primary });
  expect(suppressedErrors(primary)).toEqual([cleanupFailure, second]);
});

test("a thrown primitive cannot carry the cleanup failure, so both stay reachable", () => {
  let thrown: unknown;
  try { runCleanup(failing, { error: "plain string" }); } catch (error) { thrown = error; }
  expect(thrown).toBeInstanceOf(AggregateError);
  expect((thrown as AggregateError).errors).toEqual(["plain string", cleanupFailure]);
});

test("the async variant keeps the same contract", async () => {
  const primary = new Error("body failed");
  await runCleanupAsync(async () => { throw cleanupFailure; }, { error: primary });
  expect(suppressedErrors(primary)).toEqual([cleanupFailure]);
  await expect(runCleanupAsync(async () => { throw cleanupFailure; }, undefined)).rejects.toBe(cleanupFailure);
});

test("unlinkIfPresent tolerates a missing file and surfaces any other failure", () => {
  const dir = mkdtempSync(join(tmpdir(), "epx-cleanup-failure-"));
  try {
    const file = join(dir, "temp");
    writeFileSync(file, "x");
    unlinkIfPresent(file);
    expect(() => unlinkIfPresent(file)).not.toThrow();
    expect(() => unlinkIfPresent(dir)).toThrow();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
