/**
 * Full-stack local development runner: starts the EasyProxy backend in watch mode
 * against an isolated EASYPROXY_HOME and launches the Vite GUI dev server proxied
 * to that backend.
 *
 * Usage: bun run dev:full
 * Env overrides:
 *   - EASYPROXY_HOME: reuse an explicit directory instead of a fresh temp home
 *   - EPX_DEV_PORT:   pin the loopback proxy port instead of picking an ephemeral port
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const HEALTH_POLL_INTERVAL_MS = 150;
// WHY: Initial Bun transpilation + SQLite schema boot takes ~0.5–3s locally; 20s bounds hung starts.
const HEALTH_TIMEOUT_MS = 20_000;
const SHUTDOWN_GRACE_MS = 3_000;

const repoRoot = resolve(import.meta.dirname, "..");

function pickEphemeralPort(): number {
  const probe = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      return new Response("ok");
    },
  });
  const port = probe.port;
  probe.stop(true);
  if (typeof port !== "number" || port < 1024) {
    throw new Error("dev:full failed to allocate an ephemeral loopback port");
  }
  return port;
}

function resolveProxyPort(): number {
  const raw = process.env.EPX_DEV_PORT?.trim();
  if (!raw) return pickEphemeralPort();
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1024 || parsed > 65535) {
    throw new Error(`Invalid EPX_DEV_PORT: ${raw} (expected integer 1024..65535)`);
  }
  return parsed;
}

async function waitForHealthz(url: string, deadlineMs: number, child: Bun.Subprocess): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < deadlineMs) {
    if (child.exitCode !== null) {
      throw new Error(`Proxy process exited early with code ${child.exitCode}`);
    }
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(1_000) });
      if (response.ok) return;
    } catch {
      // Proxy still booting.
    }
    await Bun.sleep(HEALTH_POLL_INTERVAL_MS);
  }
  throw new Error(`Timed out waiting for proxy healthz at ${url} after ${deadlineMs}ms`);
}

async function stopChild(child: Bun.Subprocess | null): Promise<void> {
  if (!child || child.exitCode !== null) return;
  try {
    child.kill("SIGTERM");
  } catch {
    return;
  }
  await Promise.race([child.exited, Bun.sleep(SHUTDOWN_GRACE_MS)]);
  if (child.exitCode === null) {
    try {
      child.kill("SIGKILL");
    } catch {
      // Already exited.
    }
    await child.exited.catch(() => undefined);
  }
}

async function main(): Promise<void> {
  const smokeMode = process.argv.includes("--smoke");
  const explicitHome = process.env.EASYPROXY_HOME?.trim();
  const ownedTempHome = explicitHome ? null : mkdtempSync(join(tmpdir(), "epx-dev-full-"));
  const easyproxyHome = explicitHome || ownedTempHome!;
  const port = resolveProxyPort();
  const proxyTarget = `http://127.0.0.1:${port}`;

  let proxyChild: Bun.Subprocess | null = null;
  let guiChild: Bun.Subprocess | null = null;
  let shuttingDown = false;

  const cleanup = async (exitCode: number) => {
    if (shuttingDown) return;
    shuttingDown = true;
    await Promise.all([stopChild(guiChild), stopChild(proxyChild)]);
    if (ownedTempHome) {
      rmSync(ownedTempHome, { recursive: true, force: true });
    }
    process.exit(exitCode);
  };

  process.on("SIGINT", () => {
    void cleanup(0);
  });
  process.on("SIGTERM", () => {
    void cleanup(0);
  });

  console.log(`[dev:full] EASYPROXY_HOME=${easyproxyHome}`);
  console.log(`[dev:full] Starting proxy on ${proxyTarget} (watch mode)...`);

  proxyChild = Bun.spawn(
    [process.execPath, "--watch", "run", "src/cli/index.ts", "start", "--port", String(port)],
    {
      cwd: repoRoot,
      env: {
        ...process.env,
        EASYPROXY_HOME: easyproxyHome,
        CODEX_HOME: process.env.CODEX_HOME?.trim() || join(easyproxyHome, "codex-home"),
        EASYPROXY_NO_OPEN: "1",
      },
      stdout: "inherit",
      stderr: "inherit",
    },
  );

  try {
    await waitForHealthz(`${proxyTarget}/healthz`, HEALTH_TIMEOUT_MS, proxyChild);
  } catch (error) {
    console.error(`[dev:full] ${error instanceof Error ? error.message : String(error)}`);
    await cleanup(1);
    return;
  }

  console.log(`[dev:full] Proxy ready at ${proxyTarget}/healthz`);

  if (smokeMode) {
    console.log("[dev:full] Smoke check passed; shutting down isolated proxy.");
    await cleanup(0);
    return;
  }

  console.log("[dev:full] Starting Vite GUI dev server...");
  guiChild = Bun.spawn([process.execPath, "run", "dev"], {
    cwd: join(repoRoot, "gui"),
    env: {
      ...process.env,
      EASYPROXY_PROXY_TARGET: proxyTarget,
    },
    stdout: "inherit",
    stderr: "inherit",
  });

  const winner = await Promise.race([
    proxyChild.exited.then(code => ({ name: "proxy", code })),
    guiChild.exited.then(code => ({ name: "gui", code })),
  ]);
  console.log(`[dev:full] ${winner.name} exited with code ${winner.code}; stopping remaining process.`);
  await cleanup(winner.code === 0 ? 0 : 1);
}

void main();
