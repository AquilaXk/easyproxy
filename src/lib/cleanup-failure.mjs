import { unlinkSync } from "node:fs";

/**
 * Cleanup that runs in a `finally` block must not hide the error the body already threw.
 *
 * `failure` is `{ error }` when the body threw and undefined when it completed. A cleanup failure
 * after a body failure is attached to the body error as a non-enumerable `suppressed` array, so the
 * body error keeps its identity, type and code. After a body that completed, the cleanup failure is
 * thrown unchanged.
 */

/**
 * @param {() => void} cleanup
 * @param {{ error: unknown } | undefined} failure
 */
export function runCleanup(cleanup, failure) {
  try { cleanup(); } catch (cleanupError) { settleCleanupFailure(failure, cleanupError); }
}

/**
 * @param {() => Promise<void> | void} cleanup
 * @param {{ error: unknown } | undefined} failure
 */
export async function runCleanupAsync(cleanup, failure) {
  try { await cleanup(); } catch (cleanupError) { settleCleanupFailure(failure, cleanupError); }
}

/** Cleanup failures recorded on a body error by `runCleanup`/`runCleanupAsync`. */
export function suppressedErrors(error) {
  const recorded = typeof error === "object" && error !== null ? error.suppressed : undefined;
  return Array.isArray(recorded) ? recorded : [];
}

function settleCleanupFailure(failure, cleanupError) {
  if (!failure) throw cleanupError;
  const primary = failure.error;
  if (typeof primary !== "object" || primary === null || !Object.isExtensible(primary)) {
    // A thrown primitive or frozen object cannot carry the cleanup failure; keep both reachable.
    throw new AggregateError([primary, cleanupError], "Cleanup failed after the operation failed.");
  }
  Object.defineProperty(primary, "suppressed", {
    value: [...suppressedErrors(primary), cleanupError], configurable: true, writable: true, enumerable: false,
  });
}

/** Remove a temporary file; one that cannot be removed is surfaced, and only ENOENT is tolerated. */
export function unlinkIfPresent(path) {
  try { unlinkSync(path); } catch (error) { if (error?.code !== "ENOENT") throw error; }
}
