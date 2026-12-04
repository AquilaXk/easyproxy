import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Child programs for fault injection through `mock.module`. The mock must be installed before the
 * module under test is imported, and a module mock would leak into the rest of an in-process test
 * run, so each scenario gets its own bun process.
 */
export const DESCRIBE_ERROR = `
const describeError = error => ({
  name: error?.constructor?.name, message: error?.message, code: error?.code,
  suppressed: (error?.suppressed ?? []).map(entry => ({ message: entry?.message, code: entry?.code })),
});`;

export interface FaultChildResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** Run `source` as a module in a fresh bun process and wait for it. */
export async function runFaultChild(source: string, options: { args?: string[]; stdin?: string } = {}): Promise<FaultChildResult> {
  const dir = mkdtempSync(join(tmpdir(), "epx-fault-child-"));
  try {
    const script = join(dir, "child.mjs");
    writeFileSync(script, source);
    const child = Bun.spawn([process.execPath, script, ...(options.args ?? [])], {
      stdin: options.stdin === undefined ? "ignore" : new Blob([options.stdin]), stdout: "pipe", stderr: "pipe",
    });
    const [status, stdout, stderr] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ]);
    return { status, stdout, stderr };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
