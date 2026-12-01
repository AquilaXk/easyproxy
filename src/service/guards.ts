import { execFileSync, execSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { getConfigDir, loadConfig } from "../config";
import { withConfigMutationLockSync } from "../config/mutation-lock";
import { hardenReusedServiceApiToken, serviceApiTokenFilePath } from "../lib/service-secrets";
import { tokenCollidesWithAdmin } from "../lib/admin-secrets";
import { randomBytes } from "node:crypto";
import { hardenSecretDir, hardenSecretPath } from "../lib/windows-secret-acl";
import { recordOwnedConfigPath } from "../lib/config-ownership";
import { isTestHomeGuardArmed } from "../lib/test-home-guard";
import { currentCodexHome, currentEasyProxyHome, resolveServiceState, serviceCodexHomeMatchesInstall, servicePathMatchesInstall } from "./state";
import { resolveCodexSqliteHome } from "../codex/paths";
import type { CodexHomeDeps } from "../codex/home";
import { isLoopbackHostname } from "../codex/loopback-target";
import { win32 } from "node:path";

/**
 * The service was installed under a different CODEX_HOME/EASYPROXY_HOME, so this process may not
 * touch it. Distinct from "stop failed": the manager was never even contacted, which means the
 * installed service is still live and shared state (native Codex config, the Grok fence) must be
 * left alone — tearing it down would strip config out from under a running service.
 */
export class ServiceOwnershipError extends Error {
  readonly code = "service-ownership-mismatch" as const;
}

export function isServiceOwnershipError(err: unknown): err is ServiceOwnershipError {
  return err instanceof ServiceOwnershipError;
}

/**
 * True when no installed service exists, or the installed one belongs to THIS
 * CODEX_HOME/EASYPROXY_HOME. Callers use it to decide whether they may tear down shared state
 * (native Codex config, the Grok fence) that a foreign service would still be relying on.
 */
export function serviceEnvironmentOwnedHere(): boolean {
  try {
    assertServiceEnvironmentMatchesInstall();
    return true;
  } catch (err) {
    if (isServiceOwnershipError(err)) return false;
    return true; // unrelated failure: fall back to the previous behavior rather than wedging
  }
}

export function assertServiceEnvironmentMatchesInstall(deps: CodexHomeDeps = {}): void {
  const resolution = resolveServiceState();
  // Unreadable state keeps its existing interactive semantics (see assertNativeTeardownOwned);
  // unattended writes use the tri-state inspector, which reports it as unknown.
  if (resolution.kind !== "state") return;
  const state = resolution.state;
  const actualCodexHome = currentCodexHome(deps);
  if (!serviceCodexHomeMatchesInstall(state.codexHome, deps)) {
    throw new ServiceOwnershipError(
      `Service was installed with CODEX_HOME=${state.codexHome}, but current CODEX_HOME=${actualCodexHome}. ` +
        `Rerun with CODEX_HOME=${state.codexHome} so native Codex restore updates the recorded home.`,
    );
  }
  const actualEasyProxyHome = currentEasyProxyHome();
  if (!servicePathMatchesInstall(state.easyproxyHome, actualEasyProxyHome, deps)) {
    throw new ServiceOwnershipError(
      `Service was installed with EASYPROXY_HOME=${state.easyproxyHome}, but current EASYPROXY_HOME=${currentEasyProxyHome()}. ` +
        "Run the service command from the same EasyProxy home so service state and secrets match.",
    );
  }
  if (state.codexSqliteHome !== undefined) {
    const actualCodexSqliteHome = resolveCodexSqliteHome({ codexHome: actualCodexHome });
    if (!servicePathMatchesInstall(state.codexSqliteHome, actualCodexSqliteHome, deps)) {
      throw new ServiceOwnershipError(
        `Service was installed with Codex SQLite home=${state.codexSqliteHome}, but the current Codex SQLite home=${actualCodexSqliteHome}. ` +
          "Run the service command with the same sqlite_home configuration and CODEX_SQLITE_HOME so native Codex history restore updates the correct database.",
      );
    }
  }
}

/**
 * Refuse a management (admin) token as the data-plane secret.
 *
 * The service exports the contents of the service token file as
 * `EASYPROXY_API_AUTH_TOKEN` before starting the proxy. When that value is the admin
 * token, the server treats the management credential as a data-plane admission secret
 * and fails the ENTIRE management plane closed at boot, so every `/api/*` request
 * returns 503 — even on a loopback install that never needed a data-plane secret.
 * Exporting the admin token in the CLI cannot recover it, because the fence is decided
 * server-side at startup (#2696).
 *
 * Nothing in this codebase puts an admin token in that env var; it arrives from the
 * installing shell. This function is the chokepoint that should refuse it rather than
 * writing a file that produces a broken service. Comparison is the same helper doctor
 * uses: minted `epx_admin_…` prefix, or byte-equal to configuredAdminToken (env or file).
 *
 * `source` selects the remedy, not the rule. The token can also arrive from an EXISTING
 * `service-api-token` that install/repair reuses, and there `unset` is meaningless advice —
 * the fix is to delete the file so a data-plane token is generated.
 */
export function assertNotAdminToken(
  token: string,
  env: NodeJS.ProcessEnv = process.env,
  source: "env" | "file" = "env",
): void {
  if (!tokenCollidesWithAdmin(token, env)) return;
  if (source === "file") {
    // The file branch of `writeServiceApiTokenFile` used to skip this check entirely, so a
    // hand-pasted admin token already on disk (pre-#2696, or the exact #4236 incident) was
    // silently reused: `epx status` said `present (file)` and the hub crash-looped at boot.
    // The remedy is NOT `unset` -- there is nothing in the environment to unset.
    throw new Error(
      `${serviceApiTokenFilePath()} holds a management (admin) token, not a data-plane token. `
        + "The service exports that file as the data-plane secret, which fences the whole management "
        + "API closed and makes every epx management command fail with 503, so the hub crash-loops at "
        + `boot. Delete the file (rm ${serviceApiTokenFilePath()}), then rerun \`epx service repair\` `
        + "(or `epx service install` when the service is not installed yet): a fresh owner-only "
        + "data-plane token is generated and nothing needs to be exported by hand.",
    );
  }
  throw new Error(
    "EASYPROXY_API_AUTH_TOKEN holds a management (admin) token. The service exports it "
      + "as the data-plane secret, which fences the whole management API closed and makes "
      + "every epx management command fail with 503. Run `unset EASYPROXY_API_AUTH_TOKEN` "
      + "and rerun: nothing needs to be exported by hand, because the service provisions "
      + `its own owner-only data-plane token at ${serviceApiTokenFilePath()}.`,
  );
}

/** How the data-plane token the service will export was obtained. */
export type ServiceApiTokenOrigin = "env" | "file" | "generated";

export interface ProvisionedServiceApiToken {
  path: string;
  origin: ServiceApiTokenOrigin;
}

function persistServiceApiToken(token: string): string {
  const path = serviceApiTokenFilePath();
  const dir = getConfigDir();
  recordOwnedConfigPath(dir, path);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform === "win32") hardenSecretDir(dir, { required: true });
  writeFileSync(path, `${token}\n`, { encoding: "utf8", mode: 0o600 });
  try { chmodSync(path, 0o600); } catch { /* best-effort */ }
  if (process.platform === "win32") hardenSecretPath(path, { required: true });
  return path;
}

/**
 * Put a usable data-plane token on disk for the service to read at launch, and say where.
 *
 * EVERY backend funnels through here — launchd, systemd, the Windows scheduler wrapper and
 * WinSW native — because the launch wrapper's only source of the secret is this file
 * (`buildServiceShellCommand` cats it into the environment; WinSW reads it through
 * `EPX_API_TOKEN_FILE`). One chokepoint is also what makes the admin-token refusal
 * unskippable (#2696).
 *
 * Precedence, in order:
 *  1. `EASYPROXY_API_AUTH_TOKEN` from the installing shell — still refused outright when it is
 *     an admin token. An operator who deliberately exports a key keeps full control of it.
 *  2. An existing owner-only `service-api-token`. Reusing it is what makes `repair`, a
 *     reinstall and a restart idempotent; regenerating would silently invalidate every client
 *     key-exchange already performed against the old value.
 *  3. 32 fresh random bytes, hex. This is the branch that removes the manual step: a hub
 *     install on a non-loopback hostname provisions its own secret.
 *
 * A loopback install with no env token gets nothing: admission is not required there, so
 * creating a credential would be inventing a secret nobody asked for — and on a machine
 * connected to a hub the same file holds that hub's issued client key, which must not be
 * overwritten by a local install.
 *
 * Provisioning runs inside the cross-process config mutation lock: client-key rotation
 * replaces `service-api-token` and records the new fingerprint under the same lock, so a
 * reuse republish or a fresh write here can never interleave with a committed rotation and
 * silently roll its bytes back.
 *
 * The PATH is logged; the value never is, and never reaches argv, a unit file or a plist.
 */
export function writeServiceApiTokenFile(): ProvisionedServiceApiToken | null {
  return withConfigMutationLockSync(() => {
    const token = process.env.EASYPROXY_API_AUTH_TOKEN?.trim();
    if (token) {
      // Last line of defence: every install/repair path funnels through here, so a
      // collision cannot reach disk regardless of which caller ran (#2696).
      assertNotAdminToken(token);
      const path = persistServiceApiToken(token);
      console.log(`🔐 Data-plane token taken from EASYPROXY_API_AUTH_TOKEN and stored at ${path} (owner-only).`);
      return { path, origin: "env" };
    }
    if (isLoopbackHostname(loadConfig().hostname)) return null;
    const existing = hardenReusedServiceApiToken(token => assertNotAdminToken(token, process.env, "file"));
    if (existing.kind === "present") {
      // The collision check is NOT only for the env branch. A file that already holds the admin
      // token -- hand-pasted before #2696, or written by the very incident this unit closes --
      // was silently accepted here, so `epx status` reported `present (file)` and the hub
      // crash-looped at boot with no command pointing at the cause.
      const path = serviceApiTokenFilePath();
      // No log line: repair/restart hit this on every run and an unconditional notice about a
      // credential file trains operators to ignore the one that matters.
      return { path, origin: "file" };
    }
    if (existing.kind === "unsafe") throw new Error(`${existing.reason}: ${serviceApiTokenFilePath()}`);
    const path = persistServiceApiToken(randomBytes(32).toString("hex"));
    console.log(`🔐 Provisioned an owner-only data-plane token at ${path}; nothing needs to be exported by hand.`);
    console.log("   Remote machines get their own per-client key — run 'epx hub invite' instead of copying this file.");
    return { path, origin: "generated" };
  });
}

export function sh(cmd: string): string {
  assertLiveServiceManagerAllowed(cmd);
  return execSync(cmd, { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
}

/** Run a service-manager binary directly without shell interpolation. */
export function runServiceCommand(command: string, args: readonly string[]): string {
  assertLiveServiceManagerAllowed([command, ...args].join(" "));
  return execFileSync(command, [...args], { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
}

/**
 * Service-manager invocations that only observe. Everything else changes a job that
 * launchd or the systemd user manager is running right now.
 */
const READ_ONLY_SERVICE_MANAGER = new RegExp(
  "^(?:launchctl\\s+(?:list|print|print-disabled|blame|managerpid|manageruid)\\b"
  + "|systemctl\\s+(?:--user\\s+)?(?:show|show-environment|status|is-active|is-enabled|is-failed|cat|list-units|list-unit-files|--version)\\b)",
);

const SERVICE_MANAGER_COMMAND = /^(?:launchctl|systemctl)\b/;

/**
 * Refuse to mutate a live service manager from an armed test process.
 *
 * The test preload isolates HOME, EASYPROXY_HOME and CODEX_HOME, and that is enough for
 * anything addressed by path. It is not enough here. `systemctl --user stop
 * easyproxy-proxy.service` is addressed by job NAME and talks to the user manager that is
 * already running, so it stops the proxy the developer is actually using no matter what
 * HOME says. `launchctl bootout gui/<uid>/com.easyproxy.proxy` has the same shape.
 *
 * Windows already had this guard: `querySchtasks` refuses every non-query call while the
 * test-home guard is armed, after a partially-faked test replaced a real scheduled task
 * with a launcher inside a temporary test home. macOS and Linux were left without the
 * equivalent, which means the person most likely to run this suite - someone running
 * easyproxy on the machine they are developing it on - is the person it can disrupt.
 *
 * Read-only verbs stay allowed: probing what the manager reports is the whole point of
 * the diagnostics, and observation cannot take a service down.
 */
export function assertLiveServiceManagerAllowed(command: string): void {
  if (!isTestHomeGuardArmed()) return;
  const trimmed = command.trim();
  if (!SERVICE_MANAGER_COMMAND.test(trimmed)) return;
  if (READ_ONLY_SERVICE_MANAGER.test(trimmed)) return;
  throw new Error(
    `refusing to run \`${trimmed}\` from an armed test process: launchd and the systemd user `
    + "manager address a job by name, not by HOME, so this reaches the service the developer is "
    + "actually running. Inject the service operation instead of calling the live manager.",
  );
}
