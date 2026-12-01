import { homedir } from "node:os";
import { posix, win32 } from "node:path";

/**
 * Resolve Claude Desktop's third-party `configLibrary` directory across platforms.
 *
 * Path precedence:
 * 1. `EASYPROXY_CLAUDE_DESKTOP_CONFIG_DIR`: returned verbatim (used by tests and explicit overrides).
 * 2. `CLAUDE_USER_DATA_DIR`: used verbatim as the userData root (no `-3p` suffix), then joined with `configLibrary`.
 * 3. On `win32` when `LOCALAPPDATA` is non-empty: `<LOCALAPPDATA>\Claude-3p\configLibrary`.
 * 4. Otherwise, resolve the standard Electron `userData` directory (`Claude` under `APPDATA` or
 *    `AppData\Roaming` on Windows, `~/Library/Application Support` on macOS, or `XDG_CONFIG_HOME` /
 *    `~/.config` on Linux), append `-3p` unless already suffixed, and join `configLibrary`.
 *
 * Resolution is a pure function of `(env, platform, home)` so tests can exercise every
 * platform branch on any host: stubbing `process.platform` does not propagate to
 * `os.platform()` under Bun.
 */
const SUFFIX = "-3p";
const APP_DIR = `Claude${SUFFIX}`;

function joinForPlatform(platform: NodeJS.Platform, ...parts: string[]): string {
  return platform === "win32" ? win32.join(...parts) : posix.join(...parts);
}

export interface DesktopPathInputs {
  env: Record<string, string | undefined>;
  platform: NodeJS.Platform;
  home: string;
}

/** Electron `app.getPath("userData")`: per-platform appData + productName ("Claude"). */
export function resolveElectronUserData(inputs: DesktopPathInputs): string {
  const { env, platform, home } = inputs;
  if (platform === "win32") {
    const appData = env.APPDATA?.trim();
    return appData ? win32.join(appData, "Claude") : win32.join(home, "AppData", "Roaming", "Claude");
  }
  if (platform === "darwin") return posix.join(home, "Library", "Application Support", "Claude");
  const xdg = env.XDG_CONFIG_HOME?.trim();
  return xdg ? posix.join(xdg, "Claude") : posix.join(home, ".config", "Claude");
}

/** Resolve the desktop app's userData root across override, Windows LocalAppData, and default Electron paths. */
export function resolveUserDataDir(inputs: DesktopPathInputs): string {
  const explicit = inputs.env.CLAUDE_USER_DATA_DIR?.trim();
  // Desktop calls app.setPath("userData", CLAUDE_USER_DATA_DIR) at startup, so this
  // path is used verbatim — notably WITHOUT the "-3p" suffix.
  if (explicit) return explicit;

  if (inputs.platform === "win32") {
    const localAppData = inputs.env.LOCALAPPDATA?.trim();
    if (localAppData) return win32.join(localAppData, APP_DIR);
  }

  const root = resolveElectronUserData(inputs);
  // Concatenated, not joined: "Claude-3p" is one path component.
  return root.endsWith(SUFFIX) ? root : `${root}${SUFFIX}`;
}

/**
 * The directory easyproxy writes its 3P profile into.
 *
 * EASYPROXY_CLAUDE_DESKTOP_CONFIG_DIR wins over every other branch and is returned
 * verbatim (no `join`), because tests point it straight at a temp directory.
 */
export function resolveConfigLibraryDir(inputs: DesktopPathInputs): string {
  const override = inputs.env.EASYPROXY_CLAUDE_DESKTOP_CONFIG_DIR?.trim();
  if (override) return override;
  return joinForPlatform(inputs.platform, resolveUserDataDir(inputs), "configLibrary");
}

/** Runtime wrapper. Keep it thin: all branching lives in the pure functions above. */
export function claudeDesktopConfigLibraryDir(): string {
  return resolveConfigLibraryDir({ env: process.env, platform: process.platform, home: homedir() });
}
