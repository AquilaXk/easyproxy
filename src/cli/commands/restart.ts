import { spawn } from "node:child_process";
import type { LiveProxy } from "../../server/proxy-liveness";
import type { ProxyRestartIo, ProxyRestartStartOutcome } from "../tray-proxy";
import type { RestartSupervisor } from "../restart-failure";
import { codexAutoStartEnabled, loadConfig } from "../../config";
import { startArgv } from "../../lib/self-launch-argv";
import { MEMORY_DRAIN_RESTART_MS, REPLACEMENT_READY_TIMEOUT_MS, RESTART_REOBSERVE_RESERVE_MS } from "../../lib/system-restart-contract";
import { findLiveProxy } from "../../server/proxy-liveness";
import { diagnoseService, serviceCommand, serviceStartableFromTray } from "../../service";
import { runDesktopAwareProxyRestart } from "../desktop-runtime-guidance";
import { deferSupervisedRestart, reportRestartFailure } from "../restart-failure";
import { requestBoundSystemRestart } from "../system-restart-client";
import { discoverStableProxyForRestart, recheckRestartFailedStart, reobserveRestartReplacement, restartStartOutcome, runTrayProxyStart, waitForProxyReplacement } from "../tray-proxy";
import { reportUpdateRestartFailure, restartFromCurrentInstallation } from "../update-restart";
import { UpdateRestartRequired } from "../update-restart-candidate";

const PROXY_RESTART_OBSERVE_MS = MEMORY_DRAIN_RESTART_MS + REPLACEMENT_READY_TIMEOUT_MS + 15_000;

export async function runTrayProxyStartCommand(
  deps: {
    detachedStartEnvironment: () => NodeJS.ProcessEnv;
    waitForProxy: (timeoutMs?: number) => Promise<LiveProxy | null>;
  },
  existingIsSuccess = true,
): Promise<boolean> {
  const ok = await runTrayProxyStart({
    findLive: findLiveProxy,
    existingIsSuccess,
    diagnoseService: () => {
      const service = diagnoseService();
      return { installed: service.installed, startable: serviceStartableFromTray(service), summary: service.summary };
    },
    startService: () => serviceCommand("start"),
    startDirect: () => {
      const config = loadConfig();
      const port = (config.port ?? 10100) > 0 ? (config.port ?? 10100) : 10100;
      const child = spawn(process.execPath, startArgv(port), {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
        env: deps.detachedStartEnvironment(),
      });
      child.unref();
    },
    // serviceCommand("start") already spends up to 20s confirming the supervised
    // child. Slow Windows hosts can still be publishing native-main state after that
    // first window, so keep one shared follow-up budget instead of returning a false
    // failure while Task Scheduler is still starting the approved child.
    waitForProxy: () => deps.waitForProxy(40_000),
    info: message => console.log(message),
    error: message => console.error(message),
  });
  // serviceCommand("start") can set exitCode=1 after its own 20s probe, while
  // the coordinator's bounded follow-up observes the same service become live.
  // The final observed state, not the earlier probe, owns this command result.
  process.exitCode = ok ? 0 : 1;
  return ok;
}

export async function runProxyRestartCommand(
  deps: { detachedStartEnvironment: () => NodeJS.ProcessEnv },
  startWhenStopped: (recoveringLiveRestart: boolean) => Promise<ProxyRestartStartOutcome>,
  onSupervised?: (supervisor: RestartSupervisor) => void,
  bindIo: (io: ProxyRestartIo, deadlineAt: number) => ProxyRestartIo = io => io,
): Promise<boolean> {
  const deadlineAt = Date.now() + PROXY_RESTART_OBSERVE_MS;
  const result = await runDesktopAwareProxyRestart({ ...bindIo({
    findLive: () => discoverStableProxyForRestart({
      findLive: () => findLiveProxy({ deadlineAt, attempts: 2, acceptPackageTreeFenced: true }),
      expired: () => Date.now() >= deadlineAt,
    }),
    startWhenStopped,
    requestInPlaceRestart: previous => requestBoundSystemRestart(previous, deadlineAt),
    waitForReplacement: previous => waitForProxyReplacement(previous, deadlineAt - RESTART_REOBSERVE_RESERVE_MS, end => findLiveProxy({ deadlineAt: end })),
    reobserveAfterReplacement: previous => reobserveRestartReplacement(previous, deadlineAt, end =>
      discoverStableProxyForRestart({
        findLive: () => findLiveProxy({ deadlineAt: end, attempts: 2, acceptPackageTreeFenced: true }),
        waitBetweenChecks: () => Bun.sleep(250),
        expired: () => Date.now() >= end,
      })),
    recheckAfterFailedStart: () => recheckRestartFailedStart(end => discoverStableProxyForRestart({
      findLive: () => findLiveProxy({ deadlineAt: end, attempts: 2, acceptPackageTreeFenced: true }), expired: () => Date.now() >= end,
    })),
  }, deadlineAt) });
  if (!result.ok && result.phase === "request" && result.error instanceof UpdateRestartRequired) {
    const candidate = result.error.candidate();
    console.log(`🔄 Running proxy ${candidate.target.version} is older than this CLI (${candidate.cliVersion}); restarting it from the current installation...`);
    const update = await restartFromCurrentInstallation(candidate, deadlineAt, deps.detachedStartEnvironment());
    if (update.ok) console.log(`✅ Proxy updated to ${update.live.version} (PID ${update.live.pid}).`);
    else reportUpdateRestartFailure(update);
    process.exitCode = update.ok ? 0 : 1;
    return update.ok;
  }
  if (onSupervised && deferSupervisedRestart(result, onSupervised)) return false;
  if (!result.ok) reportRestartFailure(result);
  process.exitCode = result.ok ? 0 : 1;
  return result.ok;
}

export async function runRestartStartWhenStoppedCommand(
  handleEnsure: (options: { existingIsSuccess?: boolean; forceStart?: boolean; onSpawn?: (child: ReturnType<typeof spawn>) => void }) => Promise<boolean>,
  recoveringLiveRestart = false,
): Promise<ProxyRestartStartOutcome> {
  if (!recoveringLiveRestart && !codexAutoStartEnabled(loadConfig())) {
    console.log("Codex autostart is disabled; no proxy was started.");
    return { status: "skipped" };
  }
  let child: ReturnType<typeof spawn> | null = null;
  try {
    const started = await handleEnsure({ existingIsSuccess: false, forceStart: recoveringLiveRestart, onSpawn: spawned => { child = spawned; } });
    return restartStartOutcome(started, child);
  } catch (error) {
    return restartStartOutcome(false, child, error);
  }
}
