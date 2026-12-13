import { existsSync } from "node:fs";
import { getConfigDir, getConfigPath, readConfigDiagnostics } from "../config";
import { findLiveProxy } from "../server/proxy-liveness";
import { inspectResponseSpillStorage } from "../responses/state";
import { loadSyncedPricingCache, pricingOverlayCachePath } from "../usage/pricing-sync";
import { pluginDirectory, pluginDirectoryTrustError } from "../plugins/loader";
import { cliCommandDoctorChecks, collectCliPathDiagnostics } from "./cli-path-diagnostics";

export type DoctorCheckStatus = "ok" | "warn" | "error";

export interface DoctorCheck {
  readonly id: string;
  readonly category: "config" | "proxy" | "runtime" | "cli" | "pricing" | "storage" | "plugins";
  readonly status: DoctorCheckStatus;
  readonly summary: string;
  readonly detail?: Record<string, unknown>;
}

export interface DoctorJsonReport {
  readonly schemaVersion: 1;
  readonly ok: boolean;
  readonly generatedAt: string;
  readonly configDir: string;
  readonly checks: readonly DoctorCheck[];
}

/**
 * Collect read-only, secret-free structured diagnostics for `epx doctor --json`.
 * Never mutates config, credentials, or external state.
 */
export async function buildDoctorJsonReport(): Promise<DoctorJsonReport> {
  const checks: DoctorCheck[] = [];
  const configDir = getConfigDir();
  const configPath = getConfigPath();

  // 1. Runtime check
  checks.push({
    id: "runtime.bun",
    category: "runtime",
    status: "ok",
    summary: `Bun ${Bun.version} on ${process.platform}/${process.arch}`,
    detail: { bunVersion: Bun.version, platform: process.platform, arch: process.arch },
  });

  // 2. Config diagnostics (read-only, no secrets)
  try {
    const diag = readConfigDiagnostics();
    if (diag.error === null && diag.source === "file") {
      checks.push({
        id: "config.file",
        category: "config",
        status: "ok",
        summary: `Configuration valid at ${configPath}`,
        detail: { source: diag.source, path: configPath },
      });
    } else if (diag.error === null && diag.source === "default") {
      checks.push({
        id: "config.file",
        category: "config",
        status: "warn",
        summary: `Configuration not initialized yet (${configPath})`,
        detail: { source: diag.source, path: configPath },
      });
    } else {
      checks.push({
        id: "config.file",
        category: "config",
        status: "error",
        summary: `Configuration problem (${diag.source}) at ${configPath}`,
        detail: { source: diag.source, path: configPath },
      });
    }
  } catch (err) {
    checks.push({
      id: "config.file",
      category: "config",
      status: "error",
      summary: `Failed to inspect configuration: ${err instanceof Error ? err.message : String(err)}`,
    });
  }

  // 3. Live proxy check
  try {
    const live = await findLiveProxy();
    if (live) {
      checks.push({
        id: "proxy.liveness",
        category: "proxy",
        status: "ok",
        summary: `Proxy running on ${live.hostname}:${live.port} (pid ${live.pid})`,
        detail: { running: true, hostname: live.hostname, port: live.port, pid: live.pid },
      });
    } else {
      checks.push({
        id: "proxy.liveness",
        category: "proxy",
        status: "warn",
        summary: "No live EasyProxy instance detected for this home",
        detail: { running: false },
      });
    }
  } catch (err) {
    checks.push({
      id: "proxy.liveness",
      category: "proxy",
      status: "warn",
      summary: `Proxy liveness check failed: ${err instanceof Error ? err.message : String(err)}`,
    });
  }

  // 4. CLI PATH checks
  try {
    const cliDiag = collectCliPathDiagnostics();
    const cliChecks = cliCommandDoctorChecks(cliDiag);
    const hasFail = cliChecks.some(c => c.level === "FAIL");
    const hasWarn = cliChecks.some(c => c.level === "WARN");
    checks.push({
      id: "cli.path",
      category: "cli",
      status: hasFail ? "error" : hasWarn ? "warn" : "ok",
      summary: `${cliChecks.length} CLI PATH checks inspected`,
      detail: {
        checks: cliChecks.map(c => ({ level: c.level, message: c.message })),
      },
    });
  } catch {
    checks.push({
      id: "cli.path",
      category: "cli",
      status: "warn",
      summary: "CLI PATH diagnostics unavailable",
    });
  }

  // 5. Pricing overlay cache check
  try {
    const cache = loadSyncedPricingCache(configDir);
    const cachePath = pricingOverlayCachePath(configDir);
    checks.push({
      id: "pricing.cache",
      category: "pricing",
      status: "ok",
      summary: cache
        ? `Synced pricing cache loaded (${cache.modelCount} models from ${cache.source})`
        : "Using bundled pricing snapshot (pricing-overlay-cache.json not synced)",
      detail: { synced: Boolean(cache), path: cachePath, modelCount: cache?.modelCount ?? 0 },
    });
  } catch {
    checks.push({
      id: "pricing.cache",
      category: "pricing",
      status: "warn",
      summary: "Pricing cache could not be inspected",
    });
  }

  // 6. Response spill storage check
  try {
    const spill = inspectResponseSpillStorage();
    checks.push({
      id: "storage.response_spill",
      category: "storage",
      status: "ok",
      summary: `Response spill storage inspected (${spill.files} files, ${spill.bytes} bytes)`,
      detail: { files: spill.files, bytes: spill.bytes },
    });
  } catch {
    checks.push({
      id: "storage.response_spill",
      category: "storage",
      status: "warn",
      summary: "Response spill storage unavailable",
    });
  }

  // 7. Plugins directory trust check
  const pDir = pluginDirectory();
  if (existsSync(pDir)) {
    const trustErr = pluginDirectoryTrustError(pDir);
    checks.push({
      id: "plugins.directory",
      category: "plugins",
      status: trustErr ? "error" : "ok",
      summary: trustErr ? `Plugins directory untrusted: ${trustErr}` : `Plugins directory trusted (${pDir})`,
      detail: { path: pDir, trusted: !trustErr },
    });
  } else {
    checks.push({
      id: "plugins.directory",
      category: "plugins",
      status: "ok",
      summary: "No local plugins directory present",
      detail: { path: pDir, present: false },
    });
  }

  const ok = !checks.some(c => c.status === "error");
  return {
    schemaVersion: 1,
    ok,
    generatedAt: new Date().toISOString(),
    configDir,
    checks,
  };
}
