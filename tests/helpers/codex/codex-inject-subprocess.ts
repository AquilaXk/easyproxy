import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTreeWithRetry } from "../remove-tree";
import { repoRoot } from "../repo-root";
import { SPAWN_BUDGET_MS } from "../test-budget";

const MAX_CONCURRENT_SUBPROCESSES = 4;
let activeSubprocesses = 0;
const subprocessWaiters: Array<() => void> = [];

async function withSubprocessSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (activeSubprocesses >= MAX_CONCURRENT_SUBPROCESSES) {
    await new Promise<void>((resolve) => subprocessWaiters.push(resolve));
  }
  activeSubprocesses += 1;
  try {
    return await fn();
  } finally {
    activeSubprocesses -= 1;
    subprocessWaiters.shift()?.();
  }
}

export interface CodexEvalResult {
  stdout: string;
  stderr: string;
  status: number | null;
  signal: string | null;
  error?: NodeJS.ErrnoException;
}

export async function withCodexHomes<T>(
  fn: (codexHome: string, epxHome: string) => Promise<T>,
): Promise<T> {
  const codexHome = realpathSync.native(mkdtempSync(join(tmpdir(), "epx-inject-codex-")));
  const epxHome = realpathSync.native(mkdtempSync(join(tmpdir(), "epx-inject-home-")));
  try {
    return await fn(codexHome, epxHome);
  } finally {
    removeTreeWithRetry(codexHome);
    removeTreeWithRetry(epxHome);
  }
}

export async function runCodexEval(
  codexHome: string,
  epxHome: string,
  script: string,
  extraEnv?: Record<string, string | undefined>,
): Promise<CodexEvalResult> {
  return withSubprocessSlot(async () => {
    const proc = Bun.spawn([process.execPath, "--eval", script], {
      cwd: repoRoot(),
      env: { ...process.env, CODEX_HOME: codexHome, EASYPROXY_HOME: epxHome, ...extraEnv },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      windowsHide: true,
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { proc.kill(); } catch {}
    }, SPAWN_BUDGET_MS - 5_000);
    try {
      const [stdout, stderr, status] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      const signal = proc.signalCode ? String(proc.signalCode) : null;
      const error = timedOut
        ? Object.assign(new Error("spawnSync timed out"), { code: "ETIMEDOUT" }) as NodeJS.ErrnoException
        : undefined;
      return { stdout, stderr, status: signal ? null : status, signal, error };
    } finally {
      clearTimeout(timer);
    }
  });
}

export async function runInject(
  codexHome: string,
  epxHome: string,
  configJson = "{}",
): Promise<{ stdout: string; stderr: string; status: number }> {
  const script = `
    const { injectCodexConfig } = require("./src/codex/inject");
    injectCodexConfig(10100, JSON.parse(process.env.TEST_EPX_CONFIG)).then(r => {
      console.log(JSON.stringify(r));
    });
  `;
  const result = await runCodexEval(codexHome, epxHome, script, { TEST_EPX_CONFIG: configJson });
  return {
    stdout: result.stdout.trim(),
    stderr: result.stderr.trim(),
    status: result.status ?? 1,
  };
}

export async function runRestore(
  codexHome: string,
  epxHome: string,
  asyncRestore = false,
): Promise<{ stdout: string; status: number }> {
  const script = `
    const { restoreNativeCodex, restoreNativeCodexAsync } = require("./src/codex/inject");
    console.log(JSON.stringify(${asyncRestore ? "await restoreNativeCodexAsync()" : "restoreNativeCodex()"}));
  `;
  const result = await runCodexEval(codexHome, epxHome, script);
  return { stdout: result.stdout.trim(), status: result.status ?? 1 };
}
