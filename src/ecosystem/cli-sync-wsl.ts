import { posix } from "node:path";
import { wslAutomountRoot, type CodexHomeDeps } from "../codex/home";

const WINDOWS_DRIVE_PATH_RE = /^([A-Za-z]):[\\/](.*)$/;
const MAX_WSL_PATH_CHARS = 4_096;

function hasUnsafePathChars(raw: string): boolean {
  if (!raw || raw.length > MAX_WSL_PATH_CHARS) return true;
  if (raw.includes("\0") || raw.includes("\r") || raw.includes("\n")) return true;
  return false;
}

/**
 * Convert a Windows absolute path (e.g. `C:\Users\alice`) to its WSL2 mount path
 * (e.g. `/mnt/c/Users/alice`, honoring `/etc/wsl.conf` `[automount] root`).
 * Returns `null` on invalid, relative, or traversal-containing paths (fail-closed).
 */
export function windowsPathToWslPath(
  rawWindowsPath: string,
  deps: CodexHomeDeps = {},
): string | null {
  const trimmed = rawWindowsPath.trim();
  if (hasUnsafePathChars(trimmed)) return null;
  const match = WINDOWS_DRIVE_PATH_RE.exec(trimmed);
  if (!match) return null;
  const drive = match[1]!.toLowerCase();
  const rest = match[2]!.replace(/\\/g, "/");
  const segments = rest.split("/").filter(seg => seg.length > 0);
  if (segments.some(seg => seg === ".." || seg === ".")) return null;
  const root = wslAutomountRoot(deps).replace(/\/+$/, "") || "/mnt";
  return posix.join(root, drive, ...segments);
}

/**
 * Convert a WSL2 automount path (e.g. `/mnt/c/Users/alice`) back to its Windows drive path
 * (e.g. `C:\Users\alice`). Returns `null` if the path does not live under the automount root.
 */
export function wslPathToWindowsPath(
  rawWslPath: string,
  deps: CodexHomeDeps = {},
): string | null {
  const trimmed = rawWslPath.trim();
  if (hasUnsafePathChars(trimmed) || !trimmed.startsWith("/")) return null;
  const root = (wslAutomountRoot(deps).replace(/\/+$/, "") || "/mnt") + "/";
  if (!trimmed.startsWith(root)) return null;
  const afterRoot = trimmed.slice(root.length);
  const parts = afterRoot.split("/").filter(seg => seg.length > 0);
  if (parts.length === 0) return null;
  const drive = parts[0]!;
  if (!/^[A-Za-z]$/.test(drive)) return null;
  const tail = parts.slice(1);
  if (tail.some(seg => seg === ".." || seg === ".")) return null;
  return tail.length === 0
    ? `${drive.toUpperCase()}:\\`
    : `${drive.toUpperCase()}:\\${tail.join("\\")}`;
}

/**
 * Resolve a Windows or WSL home path across the Windows <-> WSL2 boundary for `cli-sync`.
 */
export function resolveWslBridgedHomeDir(
  rawPath: string | undefined,
  deps: CodexHomeDeps = {},
): string | null {
  if (!rawPath) return null;
  const trimmed = rawPath.trim();
  if (hasUnsafePathChars(trimmed)) return null;
  if (WINDOWS_DRIVE_PATH_RE.test(trimmed)) {
    return windowsPathToWslPath(trimmed, deps);
  }
  if (trimmed.startsWith("/")) {
    const segments = trimmed.split("/").filter(seg => seg.length > 0);
    if (segments.some(seg => seg === ".." || seg === ".")) return null;
    return posix.normalize(trimmed);
  }
  return null;
}
