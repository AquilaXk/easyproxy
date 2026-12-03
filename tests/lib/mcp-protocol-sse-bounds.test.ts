import { describe, expect, test } from "bun:test";
import { consumeSseStream, ErrorCode, MCP_PROTOCOL_LIMITS, McpError } from "../../src/lib/mcp-protocol-framing";
import type { JsonRpcMessage } from "../../src/lib/mcp-protocol-framing";

const encoder = new TextEncoder();
const MIB = 1024 * 1024;
const CHUNK_BYTES = 64 * 1024;
// Generous bound: linear parsing finishes far below this, quadratic rescans take tens of seconds.
const TIME_BOUND_MS = 5_000;

function streamOf(chunks: Iterable<Uint8Array>): ReadableStream<Uint8Array> {
  const it = chunks[Symbol.iterator]();
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = it.next();
      if (next.done) controller.close();
      else controller.enqueue(next.value);
    },
  });
}

function* repeatedChunks(fill: number, totalBytes: number): Generator<Uint8Array> {
  const chunk = new Uint8Array(CHUNK_BYTES).fill(fill);
  for (let sent = 0; sent < totalBytes; sent += CHUNK_BYTES) yield chunk;
}

async function consume(
  chunks: Iterable<Uint8Array>,
  overrides: { maxStreamBytes?: number } = {},
): Promise<JsonRpcMessage[]> {
  const messages: JsonRpcMessage[] = [];
  await consumeSseStream(streamOf(chunks), {
    maxEventBytes: MCP_PROTOCOL_LIMITS.maxSseEventBytes,
    maxBufferBytes: MCP_PROTOCOL_LIMITS.maxSseBufferBytes,
    maxStreamBytes: overrides.maxStreamBytes ?? 64 * MIB,
    maxJsonDepth: MCP_PROTOCOL_LIMITS.maxJsonDepth,
    onMessage: (msg) => messages.push(msg),
  });
  return messages;
}

describe("consumeSseStream malicious-input bounds", () => {
  test("parses 16 MiB of LF-only chunks in linear time", async () => {
    const started = performance.now();
    const messages = await consume(repeatedChunks(0x0a, 16 * MIB));
    const elapsed = performance.now() - started;
    expect(messages).toEqual([]);
    expect(elapsed).toBeLessThan(TIME_BOUND_MS);
  });

  test("parses 16 MiB of CR-only chunks in linear time", async () => {
    const started = performance.now();
    const messages = await consume(repeatedChunks(0x0d, 16 * MIB));
    const elapsed = performance.now() - started;
    expect(messages).toEqual([]);
    expect(elapsed).toBeLessThan(TIME_BOUND_MS);
  });

  test("parses 16 MiB of CRLF-only chunks in linear time", async () => {
    const chunk = new Uint8Array(CHUNK_BYTES);
    for (let i = 0; i < chunk.length; i += 2) {
      chunk[i] = 0x0d;
      chunk[i + 1] = 0x0a;
    }
    const started = performance.now();
    const messages = await consume((function* () {
      for (let sent = 0; sent < 16 * MIB; sent += CHUNK_BYTES) yield chunk;
    })());
    const elapsed = performance.now() - started;
    expect(messages).toEqual([]);
    expect(elapsed).toBeLessThan(TIME_BOUND_MS);
  });

  test("keeps CRLF intact when split across chunk boundaries", async () => {
    const parts = [
      "data: {\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{}}\r",
      "\n\r",
      "\n: comment\r",
      "\ndata: {\"jsonrpc\":\"2.0\",\"method\":\"ping\"}\r\n\r\n",
      "data: {\"jsonrpc\":\"2.0\",\"method\":\"lone-cr\"}\r\r",
      "data: {\"jsonrpc\":\"2.0\",\"method\":\"lone-lf\"}\n\n",
    ];
    const messages = await consume(parts.map((p) => encoder.encode(p)));
    expect(messages.map((m) => ("method" in m ? m.method : `id:${(m as { id: unknown }).id}`)))
      .toEqual(["id:1", "ping", "lone-cr", "lone-lf"]);
  });

  test("handles a BOM on the first line and mixed terminators in one chunk", async () => {
    const payload = "﻿data: {\"jsonrpc\":\"2.0\",\"method\":\"a\"}\r\n\r\ndata: {\"jsonrpc\":\"2.0\",\"method\":\"b\"}\n\rdata: {\"jsonrpc\":\"2.0\",\"method\":\"c\"}\n\n";
    const messages = await consume([encoder.encode(payload)]);
    expect(messages.map((m) => (m as { method: string }).method)).toEqual(["a", "b", "c"]);
  });

  test("rejects a stream that exceeds the total byte cap", async () => {
    const error = await consume(repeatedChunks(0x0a, 4 * MIB), { maxStreamBytes: MIB }).catch((e) => e);
    expect(error).toBeInstanceOf(McpError);
    expect((error as McpError).code).toBe(ErrorCode.InvalidRequest);
    expect((error as McpError).message).toContain(`SSE stream exceeds ${MIB} bytes`);
  });

  test("accepts a stream exactly at the total byte cap", async () => {
    await expect(consume(repeatedChunks(0x0a, MIB), { maxStreamBytes: MIB })).resolves.toEqual([]);
  });

  test("exposes a default total stream cap larger than the per-event cap", () => {
    expect(MCP_PROTOCOL_LIMITS.maxSseStreamBytes).toBeGreaterThan(MCP_PROTOCOL_LIMITS.maxSseBufferBytes);
  });
});
