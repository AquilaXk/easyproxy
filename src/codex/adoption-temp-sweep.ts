/**
 * Best-effort removal of adoption temp files that a crashed process left behind.
 *
 * `publishAdoptionDatabase` writes `.<db>.adopt-<pid>-<uuid>.tmp`, hard-links it to the final
 * database and unlinks the temp in a `finally`. A SIGKILL, OOM kill or power loss between the
 * exclusive create and that unlink leaves the temp for good, and nothing else names it.
 *
 * The sweep runs when the same database is next adopted. It touches only this database's own
 * temp names, and it skips on any doubt: a live or unprobeable pid, a file younger than the
 * minimum age, a foreign owner, a link count other than one, a non-regular file, or any error.
 */
import { lstatSync, opendirSync, unlinkSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

/** Live adoption holds its temp for milliseconds; ten minutes also covers a foreign pid namespace. */
export const ADOPTION_TEMP_MIN_AGE_MS = 10 * 60_000;
/** Directory entries inspected per sweep, so a very large lock directory cannot stall adoption. */
export const ADOPTION_TEMP_SCAN_LIMIT = 16_384;
/** Temp files removed per sweep. */
export const ADOPTION_TEMP_REMOVE_LIMIT = 32;
/** WHY: a coordinator temp is a few KiB; anything larger is not ours. */
const ADOPTION_TEMP_MAX_BYTES = 1 << 20;
/** WHY: upper bound on skip offset so a multi-million-entry directory still wraps back to entry 0. */
const ADOPTION_TEMP_MAX_SKIP = ADOPTION_TEMP_SCAN_LIMIT * 64;
/** WHY: bound in-process cursor memory across arbitrary test or transient database paths. */
const ADOPTION_TEMP_CURSOR_CACHE_LIMIT = 256;
/** WHY: amortize readdir syscalls when resuming past earlier directory entries. */
const ADOPTION_TEMP_DIR_BUFFER_SIZE = 256;

export interface AdoptionTempSweepOptions {
  readonly scanLimit?: number;
  readonly removeLimit?: number;
}

const sweepCursors = new Map<string, number>();

function setSweepCursor(key: string, offset: number): void {
  if (offset <= 0 || offset >= ADOPTION_TEMP_MAX_SKIP) {
    sweepCursors.delete(key);
    return;
  }
  sweepCursors.delete(key);
  sweepCursors.set(key, offset);
  while (sweepCursors.size > ADOPTION_TEMP_CURSOR_CACHE_LIMIT) {
    const oldest = sweepCursors.keys().next().value;
    if (oldest === undefined) break;
    sweepCursors.delete(oldest);
  }
}

/** Test-only cursor reset so suites do not inherit another case's offset. */
export function resetAdoptionTempSweepCursorsForTests(): void {
  sweepCursors.clear();
}

/** Test-only readback of the saved resume offset for a database path. */
export function adoptionTempSweepCursorForTests(finalDatabasePath: string): number {
  return sweepCursors.get(resolve(finalDatabasePath)) ?? 0;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Only an ESRCH answer proves the pid is gone; EPERM and success both mean it exists. */
function processIsGone(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as { code?: unknown } | null)?.code === "ESRCH";
  }
}

interface SweepPassResult {
  readonly removed: number;
  readonly inspected: number;
  readonly exhausted: boolean;
}

function runSweepPass(
  parent: string,
  namePattern: RegExp,
  uid: number | undefined,
  now: number,
  skip: number,
  scanLimit: number,
  removeLimit: number,
): SweepPassResult {
  let removed = 0;
  let inspected = 0;
  let exhausted = true;
  const directory = opendirSync(parent, { bufferSize: ADOPTION_TEMP_DIR_BUFFER_SIZE });
  try {
    for (let skipped = 0; skipped < skip; skipped += 1) {
      if (directory.readSync() === null) {
        return { removed: 0, inspected: 0, exhausted: true };
      }
    }
    for (let entry = directory.readSync(); entry !== null; entry = directory.readSync()) {
      if (inspected >= scanLimit || removed >= removeLimit) {
        exhausted = false;
        break;
      }
      inspected += 1;
      const match = namePattern.exec(entry.name);
      if (!match || !processIsGone(Number(match[1]))) continue;
      const path = join(parent, entry.name);
      try {
        const info = lstatSync(path);
        if (!info.isFile() || info.nlink !== 1 || info.size > ADOPTION_TEMP_MAX_BYTES) continue;
        if (uid !== undefined && info.uid !== uid) continue;
        if (now - info.mtimeMs < ADOPTION_TEMP_MIN_AGE_MS) continue;
        unlinkSync(path);
        removed += 1;
      } catch { /* raced with another sweeper or unreadable: leave it */ }
    }
  } finally {
    directory.closeSync();
  }
  return { removed, inspected, exhausted };
}

export function sweepStaleAdoptionTemps(
  finalDatabasePath: string,
  now: number = Date.now(),
  options: AdoptionTempSweepOptions = {},
): number {
  const scanLimit = options.scanLimit ?? ADOPTION_TEMP_SCAN_LIMIT;
  const removeLimit = options.removeLimit ?? ADOPTION_TEMP_REMOVE_LIMIT;
  if (!Number.isSafeInteger(scanLimit) || scanLimit <= 0 || !Number.isSafeInteger(removeLimit) || removeLimit <= 0) {
    return 0;
  }
  const cursorKey = resolve(finalDatabasePath);
  const parent = dirname(finalDatabasePath);
  const namePattern = new RegExp(
    `^\\.${escapeRegExp(basename(finalDatabasePath))}\\.adopt-(\\d+)-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\\.tmp$`,
  );
  const uid = process.platform === "win32" ? undefined : process.getuid?.();
  const startSkip = sweepCursors.get(cursorKey) ?? 0;
  try {
    const first = runSweepPass(parent, namePattern, uid, now, startSkip, scanLimit, removeLimit);
    if (!first.exhausted) {
      setSweepCursor(cursorKey, startSkip + Math.max(0, first.inspected - first.removed));
      return first.removed;
    }
    sweepCursors.delete(cursorKey);
    if (startSkip > 0 && first.inspected === 0) {
      // Directory shrank below the saved offset; wrap immediately so this sweep still inspects entries.
      const wrapped = runSweepPass(parent, namePattern, uid, now, 0, scanLimit, removeLimit);
      if (!wrapped.exhausted) {
        setSweepCursor(cursorKey, Math.max(0, wrapped.inspected - wrapped.removed));
      }
      return wrapped.removed;
    }
    return first.removed;
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      sweepCursors.delete(cursorKey);
    }
    /* an unreadable lock directory must never block adoption */
    return 0;
  }
}
