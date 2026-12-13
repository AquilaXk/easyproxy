/**
 * Repeatable micro-benchmark harness for EasyProxy hot paths.
 *
 * Usage:
 *   bun run bench
 *   bun run bench -- --filter sse-decoder
 *   bun run bench -- --json --iterations 200
 */
import { jsonUtf8Bytes } from "../src/lib/json-byte-size";
import { assertJsonNestingDepth } from "../src/lib/json-depth-guard";
import { createPiiMaskTurnContext } from "../src/lib/pii-reversible-mask";
import { redactSecrets, redactSecretString } from "../src/lib/redact";
import { CrLfLineScanner, sseFieldOffset } from "../src/lib/sse-decoder";
import { estimateTokens } from "../src/lib/token-estimate";
import { compressToolOutputText } from "../src/lib/tool-output-compression";

interface BenchCase {
  name: string;
  iterations: number;
  run: () => unknown;
}

interface BenchResult {
  name: string;
  iterations: number;
  medianUs: number;
  p95Us: number;
  meanUs: number;
  opsPerSec: number;
}

function parseNumberFlag(args: string[], flag: string): number | null {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return null;
  const parsed = Number(args[idx + 1]);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`Invalid ${flag} value: ${args[idx + 1]}`);
  }
  return parsed;
}

function parseStringFlag(args: string[], flag: string): string | null {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return null;
  return args[idx + 1] ?? null;
}

function buildSsePayload(): string {
  const chunks: string[] = [];
  for (let i = 0; i < 64; i++) {
    chunks.push(
      `event: response.output_text.delta\r\ndata: {"type":"response.output_text.delta","sequence_number":${i},"delta":"token_${i} "}\r\n\r\n`,
    );
  }
  return chunks.join("");
}

function buildNestedJsonPayload(): Record<string, unknown> {
  const items = Array.from({ length: 40 }, (_, i) => ({
    id: `msg_${i}`,
    role: i % 2 === 0 ? "user" : "assistant",
    content: [
      { type: "input_text", text: `Turn ${i}: inspect routing table and verify SSE frame decoding.` },
      { type: "tool_result", ok: true, latencyMs: 12 + i, tags: ["proxy", "stream", "hot-path"] },
    ],
  }));
  return {
    model: "gpt-5.4",
    stream: true,
    metadata: { traceId: "bench-trace-0001", nested: { level: 3, flags: { strict: true } } },
    input: items,
  };
}

function buildRedactStringPayload(): string {
  const bearerPrefix = ["Bea", "rer "].join("");
  const lines = Array.from(
    { length: 24 },
    (_, i) =>
      `req=${i} authorization="${bearerPrefix}synthetic_token_value_${i}_abcdef0123456789" url="https://api.example.invalid/v1/responses?api_key=demo_key_${i}"`,
  );
  return lines.join("\n");
}

function buildPiiPayload(): string {
  return Array.from(
    { length: 16 },
    (_, i) =>
      `Contact person-${i}@example.invalid or call +1-555-010-${String(1000 + i).slice(-4)} regarding invoice #${1000 + i}.`,
  ).join("\n");
}

function buildToolOutputPayload(): string {
  const lines: string[] = [];
  for (let i = 0; i < 120; i++) {
    lines.push(`\u001b[32mPASS\u001b[0m tests/suite/case-${i % 8}.test.ts > assertion batch ${i} [1.2ms]`);
  }
  lines.push(JSON.stringify({ summary: { total: 120, passed: 120, failed: 0 }, details: Array.from({ length: 20 }, (_, i) => ({ id: i, ok: true })) }, null, 2));
  return lines.join("\n");
}

function buildTokenEstimatePayload(): string {
  return (
    "EasyProxy streams OpenAI Responses, Anthropic Messages, and Gemini GenerateContent frames locally.\n"
    + "한국어와 日本語와 English가 섞인 프롬프트에서 토큰 추정 핫 경로를 측정합니다.\n"
  ).repeat(32);
}

function createBenchCases(): BenchCase[] {
  const ssePayload = buildSsePayload();
  const sseSplitA = ssePayload.slice(0, Math.floor(ssePayload.length / 2));
  const sseSplitB = ssePayload.slice(Math.floor(ssePayload.length / 2));
  const nestedJson = buildNestedJsonPayload();
  const nestedJsonBytes = new TextEncoder().encode(JSON.stringify(nestedJson));
  const redactString = buildRedactStringPayload();
  const bearerPrefix = ["Bea", "rer "].join("");
  const redactObj = {
    headers: {
      authorization: `${bearerPrefix}synthetic_bench_bearer_0123456789abcdef`,
      "x-api-key": "synthetic_bench_key_0123456789abcdef",
    },
    body: {
      text: redactString.slice(0, 512),
      items: [1, 2, 3, { token: "synthetic_nested_token_abcdef012345" }],
    },
  };
  const piiText = buildPiiPayload();
  const toolOutput = buildToolOutputPayload();
  const tokenText = buildTokenEstimatePayload();

  return [
    {
      name: "sse-decoder",
      iterations: 600,
      run: () => {
        const scanner = new CrLfLineScanner();
        let count = 0;
        for (const chunk of [sseSplitA, sseSplitB]) {
          scanner.beginString(chunk);
          while (scanner.nextString(chunk)) {
            if (sseFieldOffset(chunk, scanner.segStart, scanner.segEnd, "data") >= 0) {
              count += 1;
            }
          }
        }
        return count;
      },
    },
    {
      name: "json-byte-size",
      iterations: 600,
      run: () => jsonUtf8Bytes(nestedJson),
    },
    {
      name: "json-depth-guard",
      iterations: 1_000,
      run: () => {
        assertJsonNestingDepth(nestedJsonBytes, 64);
        return nestedJsonBytes.byteLength;
      },
    },
    {
      name: "redact",
      iterations: 400,
      run: () => {
        const s = redactSecretString(redactString);
        const o = redactSecrets(redactObj);
        return s.length + (o ? 1 : 0);
      },
    },
    {
      name: "pii-reversible-mask",
      iterations: 400,
      run: () => {
        const ctx = createPiiMaskTurnContext({ enabled: true, entities: ["email", "phone", "card"] });
        const masked = ctx.maskText(piiText);
        const restored = ctx.restoreText(masked.text);
        ctx.dispose();
        return restored.length;
      },
    },
    {
      name: "tool-output-compression",
      iterations: 400,
      run: () => compressToolOutputText(toolOutput, { enabled: true }).length,
    },
    {
      name: "token-estimate",
      iterations: 800,
      run: () => estimateTokens(tokenText, "gpt-5.4"),
    },
  ];
}

function measureCase(bench: BenchCase, warmup: number, overrideIterations: number | null): BenchResult {
  const iterations = overrideIterations ?? bench.iterations;
  let sink = 0;
  for (let i = 0; i < warmup; i++) {
    sink ^= Number(Boolean(bench.run()));
  }

  const samplesUs = new Float64Array(iterations);
  for (let i = 0; i < iterations; i++) {
    const startNs = Bun.nanoseconds();
    sink ^= Number(Boolean(bench.run()));
    samplesUs[i] = (Bun.nanoseconds() - startNs) / 1_000;
  }

  // Prevent dead-code elimination without mutating observable output.
  if (sink === Number.MAX_SAFE_INTEGER) console.log(sink);

  const sorted = Array.from(samplesUs).sort((a, b) => a - b);
  let sum = 0;
  for (let i = 0; i < sorted.length; i++) sum += sorted[i]!;
  const meanUs = sum / sorted.length;
  const medianUs = sorted[Math.floor(sorted.length * 0.5)]!;
  const p95Us = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))]!;
  const opsPerSec = meanUs > 0 ? Math.round(1_000_000 / meanUs) : 0;

  return {
    name: bench.name,
    iterations,
    medianUs: Number(medianUs.toFixed(2)),
    p95Us: Number(p95Us.toFixed(2)),
    meanUs: Number(meanUs.toFixed(2)),
    opsPerSec,
  };
}

function main(): void {
  const args = process.argv.slice(2);
  const asJson = args.includes("--json");
  const filter = parseStringFlag(args, "--filter");
  const overrideIterations = parseNumberFlag(args, "--iterations");
  const warmup = parseNumberFlag(args, "--warmup") ?? 30;

  const cases = createBenchCases().filter(c => !filter || c.name.includes(filter));
  if (cases.length === 0) {
    console.error(`No benchmark matched filter: ${filter}`);
    process.exit(1);
  }

  const results = cases.map(c => measureCase(c, warmup, overrideIterations));

  if (asJson) {
    console.log(JSON.stringify({ bun: Bun.version, platform: process.platform, arch: process.arch, results }, null, 2));
    return;
  }

  console.log(`EasyProxy hot-path micro-benchmarks (Bun ${Bun.version}, ${process.platform}/${process.arch})`);
  console.log("");
  console.log(
    `${"Benchmark".padEnd(26)} ${"Iters".padStart(7)} ${"Median (us)".padStart(12)} ${"p95 (us)".padStart(11)} ${"Mean (us)".padStart(11)} ${"ops/sec".padStart(11)}`,
  );
  console.log("-".repeat(82));
  for (const r of results) {
    console.log(
      `${r.name.padEnd(26)} ${String(r.iterations).padStart(7)} ${r.medianUs.toFixed(2).padStart(12)} ${r.p95Us.toFixed(2).padStart(11)} ${r.meanUs.toFixed(2).padStart(11)} ${r.opsPerSec.toLocaleString("en-US").padStart(11)}`,
    );
  }
}

main();
