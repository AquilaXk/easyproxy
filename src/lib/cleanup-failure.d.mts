/** `{ error }` when the body threw, undefined when it completed. */
export type BodyFailure = { error: unknown } | undefined;

/** Run `cleanup`; a failure is thrown after a clean body and attached to the body error otherwise. */
export function runCleanup(cleanup: () => void, failure: BodyFailure): void;
export function runCleanupAsync(cleanup: () => Promise<void> | void, failure: BodyFailure): Promise<void>;
/** Cleanup failures recorded on a body error by `runCleanup`/`runCleanupAsync`. */
export function suppressedErrors(error: unknown): unknown[];
/** Remove a temporary file; only ENOENT is tolerated. */
export function unlinkIfPresent(path: string): void;
