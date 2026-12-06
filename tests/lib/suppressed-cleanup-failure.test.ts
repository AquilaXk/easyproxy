import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCleanup, runCleanupAsync, suppressedErrors, unlinkIfPresent } from "../../src/lib/cleanup-failure.mjs";
import { finalizeRuntimeSmokeTeardown } from "../../scripts/openai-provider-option-runtime-smoke";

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

test("runtime-smoke teardown keeps the primary body error and attaches teardown failures as suppressed", async () => {
  const primary = Object.assign(new Error("smoke probe failed"), { code: "EPROBE" });
  let removed = false;
  let thrown: unknown;
  try {
    let bodyFailure: { error: unknown } | undefined;
    try {
      throw primary;
    } catch (error) {
      bodyFailure = { error };
      throw error;
    } finally {
      await finalizeRuntimeSmokeTeardown({
        stopChildren: async () => {},
        readStateHashes: () => ({ a: "changed" }),
        readListenerIdentity: () => ({ present: true }),
        removeRoot: () => { removed = true; },
        hashesBefore: { a: "before" },
        liveBefore: { present: false },
      }, bodyFailure);
    }
  } catch (error) {
    thrown = error;
  }
  expect(removed).toBe(true);
  expect(thrown).toBe(primary);
  const suppressed = suppressedErrors(primary);
  expect(suppressed).toHaveLength(2);
  expect((suppressed[0] as Error).message).toContain("real user state changed");
  expect((suppressed[1] as Error).message).toContain("live 127.0.0.1:10100 listener identity changed");
});

test("runtime-smoke teardown throws the teardown failure after a clean body and suppresses secondary checks", async () => {
  let removed = false;
  let thrown: unknown;
  try {
    await finalizeRuntimeSmokeTeardown({
      stopChildren: async () => {},
      readStateHashes: () => ({ a: "changed" }),
      readListenerIdentity: () => ({ present: true }),
      removeRoot: () => { removed = true; },
      hashesBefore: { a: "before" },
      liveBefore: { present: false },
    }, undefined);
  } catch (error) {
    thrown = error;
  }
  expect(removed).toBe(true);
  expect(thrown).toBeInstanceOf(Error);
  expect((thrown as Error).message).toContain("real user state changed");
  const suppressed = suppressedErrors(thrown);
  expect(suppressed).toHaveLength(1);
  expect((suppressed[0] as Error).message).toContain("live 127.0.0.1:10100 listener identity changed");
});

test("runtime-smoke teardown still removes root and preserves a non-extensible primary error", async () => {
  const frozenPrimary = Object.freeze({ reason: "frozen" });
  let removed = false;
  let thrown: unknown;
  try {
    await finalizeRuntimeSmokeTeardown({
      stopChildren: async () => { throw new Error("child stop failed"); },
      readStateHashes: () => ({ a: "changed" }),
      readListenerIdentity: () => ({ present: false }),
      removeRoot: () => { removed = true; },
      hashesBefore: { a: "before" },
      liveBefore: { present: false },
    }, { error: frozenPrimary });
  } catch (error) {
    thrown = error;
  }
  expect(removed).toBe(true);
  expect(thrown).toBeInstanceOf(AggregateError);
  expect((thrown as AggregateError).errors[0]).toBe(frozenPrimary);
  expect((thrown as AggregateError).errors).toHaveLength(3);
});

test("runtime-smoke teardown preserves all teardown failures when clean-body first error is non-extensible", async () => {
  const frozenFirst = Object.freeze({ reason: "frozen-stop" });
  let removed = false;
  let thrown: unknown;
  try {
    await finalizeRuntimeSmokeTeardown({
      stopChildren: async () => { throw frozenFirst; },
      readStateHashes: () => ({ a: "changed" }),
      readListenerIdentity: () => ({ present: true }),
      removeRoot: () => { removed = true; },
      hashesBefore: { a: "before" },
      liveBefore: { present: false },
    }, undefined);
  } catch (error) {
    thrown = error;
  }
  expect(removed).toBe(true);
  expect(thrown).toBeInstanceOf(AggregateError);
  expect((thrown as AggregateError).errors[0]).toBe(frozenFirst);
  expect((thrown as AggregateError).errors).toHaveLength(3);
});
