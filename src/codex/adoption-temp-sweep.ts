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
import { basename, dirname, join } from "node:path";

/** Live adoption holds its temp for milliseconds; ten minutes also covers a foreign pid namespace. */
export const ADOPTION_TEMP_MIN_AGE_MS = 10 * 60_000;
/** Directory entries inspected per sweep, so a very large lock directory cannot stall adoption. */
export const ADOPTION_TEMP_SCAN_LIMIT = 16_384;
/** Temp files removed per sweep. */
export const ADOPTION_TEMP_REMOVE_LIMIT = 32;
/** A coordinator temp is a few KiB; anything larger is not ours. */
const ADOPTION_TEMP_MAX_BYTES = 1 << 20;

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

export function sweepStaleAdoptionTemps(finalDatabasePath: string, now: number = Date.now()): number {
  const parent = dirname(finalDatabasePath);
  const namePattern = new RegExp(
    `^\\.${escapeRegExp(basename(finalDatabasePath))}\\.adopt-(\\d+)-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\\.tmp$`,
  );
  const uid = process.platform === "win32" ? undefined : process.getuid?.();
  let removed = 0;
  let scanned = 0;
  try {
    const directory = opendirSync(parent);
    try {
      for (let entry = directory.readSync(); entry !== null; entry = directory.readSync()) {
        if (++scanned > ADOPTION_TEMP_SCAN_LIMIT || removed >= ADOPTION_TEMP_REMOVE_LIMIT) break;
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
  } catch { /* an unreadable lock directory must never block adoption */ }
  return removed;
}
