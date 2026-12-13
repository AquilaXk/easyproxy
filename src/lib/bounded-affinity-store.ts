import { chmodSync, lstatSync, mkdirSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { atomicWriteFileNoFollowUnclaimed } from "../config/atomic-write";
import { getConfigDir } from "../config/paths";
import { readBoundedRegularFileSync } from "./bounded-file-read";
import { assertJsonNestingDepth } from "./json-depth-guard";
import { isPassiveRead } from "./passive-read";
import { isProtectedHomeUnderTest } from "./test-home-guard";

// WHY: Affinity persistence files hold bounded non-secret session/lane maps only; 512 KiB prevents unbounded growth.
export const MAX_BOUNDED_AFFINITY_FILE_BYTES = 512 * 1024;
const MAX_BOUNDED_AFFINITY_JSON_DEPTH = 10;

export function loadBoundedAffinityJson<T>(
  filename: string,
  maxBytes = MAX_BOUNDED_AFFINITY_FILE_BYTES,
  configDir = getConfigDir(),
): T | null {
  if (isProtectedHomeUnderTest(configDir)) return null;
  const path = join(configDir, filename);
  try {
    const st = lstatSync(path);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    const raw = readBoundedRegularFileSync(path, Math.min(maxBytes, MAX_BOUNDED_AFFINITY_FILE_BYTES));
    assertJsonNestingDepth(raw, MAX_BOUNDED_AFFINITY_JSON_DEPTH);
    return JSON.parse(raw.toString("utf8")) as T;
  } catch {
    return null;
  }
}

export function saveBoundedAffinityJson(
  filename: string,
  payload: unknown,
  maxBytes = MAX_BOUNDED_AFFINITY_FILE_BYTES,
  configDir = getConfigDir(),
): boolean {
  if (isPassiveRead() || isProtectedHomeUnderTest(configDir)) return false;
  const path = join(configDir, filename);
  try {
    const serialized = JSON.stringify(payload);
    if (Buffer.byteLength(serialized, "utf8") > Math.min(maxBytes, MAX_BOUNDED_AFFINITY_FILE_BYTES)) {
      return false;
    }
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    try {
      const st = lstatSync(path);
      if (st.isSymbolicLink() || !st.isFile()) return false;
    } catch {
      /* ENOENT is expected on first write */
    }
    atomicWriteFileNoFollowUnclaimed(path, serialized);
    if (process.platform !== "win32") {
      try { chmodSync(path, 0o600); } catch { /* best effort */ }
    }
    return true;
  } catch {
    return false;
  }
}

export function removeBoundedAffinityFile(filename: string, configDir = getConfigDir()): void {
  if (isPassiveRead() || isProtectedHomeUnderTest(configDir)) return;
  const path = join(configDir, filename);
  try {
    const st = lstatSync(path);
    if (!st.isSymbolicLink() && st.isFile()) unlinkSync(path);
  } catch {
    /* ignore */
  }
}
