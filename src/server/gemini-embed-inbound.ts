import type { EpxConfig } from "../types";
import { assertJsonNestingDepth } from "../lib/json-depth-guard";
import { createTranslatorBudget, isTranslatorBudgetExceededError } from "../lib/translator-budget";
import type { DataPlaneAdmission } from "./auth-cors";
import { handleEmbeddings } from "./embeddings";
import { geminiError } from "./gemini-inbound";
import { DecompressedBodyTooLargeError, readJsonRequestBody, resolveInboundBodyLimitBytes } from "./request-decompress";
import { addFinalRequestLog, type RequestLogContext } from "./request-log";

const MAX_GEMINI_BATCH_EMBED_REQUESTS = 2_048;
const MAX_GEMINI_EMBED_RESPONSE_BYTES = 32 * 1024 * 1024;
const MAX_GEMINI_EMBED_DIMENSIONS = 65_536;

type Rec = Record<string, unknown>;
const isRec = (value: unknown): value is Rec =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function extractContentText(content: unknown): string | null {
  if (!isRec(content) || !Array.isArray(content.parts) || content.parts.length === 0) {
    return null;
  }
  const texts: string[] = [];
  for (const part of content.parts) {
    if (!isRec(part)) return null;
    if (typeof part.text === "string") {
      texts.push(part.text);
    }
  }
  const joined = texts.join("\n");
  return joined.length > 0 ? joined : null;
}

function normalizeGeminiEmbedModel(rawModel: unknown, fallbackModel: string): string {
  if (typeof rawModel !== "string" || !rawModel.trim()) return fallbackModel;
  const trimmed = rawModel.trim();
  return trimmed.startsWith("models/") ? trimmed.slice("models/".length) : trimmed;
}

function parseOutputDimensionality(raw: unknown): { ok: true; dimensions?: number } | { ok: false; message: string } {
  if (raw === undefined) return { ok: true };
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 1 || raw > MAX_GEMINI_EMBED_DIMENSIONS) {
    return { ok: false, message: `outputDimensionality must be an integer between 1 and ${MAX_GEMINI_EMBED_DIMENSIONS}` };
  }
  return { ok: true, dimensions: raw };
}

function copyBridgeHeaders(original: Request): Headers {
  const headers = new Headers();
  headers.set("content-type", "application/json");
  for (const name of [
    "authorization",
    "x-api-key",
    "x-easyproxy-api-key",
    "x-epx-cache",
    "x-easyproxy-token-saver",
    "traceparent",
    "user-agent",
  ]) {
    const val = original.headers.get(name);
    if (val) headers.set(name, val);
  }
  return headers;
}

function failBeforeEmbeddings(
  requestId: string,
  start: number,
  logCtx: RequestLogContext,
  status: number,
  message: string,
): Response {
  logCtx.apiKeyBudgetLease?.releaseUnused();
  addFinalRequestLog(requestId, start, logCtx, status, { closeReason: "non_stream" });
  return geminiError(status, message);
}

/**
 * Bridge Gemini `:embedContent` and `:batchEmbedContents` into EasyProxy's `/v1/embeddings` handler
 * so routing, scope, API-key holds, outbound secret guard, response cache, and usage accounting stay unified.
 */
export async function handleGeminiEmbed(
  method: "embedContent" | "batchEmbedContents",
  model: string,
  req: Request,
  config: EpxConfig,
  logCtx: RequestLogContext,
  options: { requestId: string; start: number; admission: DataPlaneAdmission },
): Promise<Response> {
  const limit = resolveInboundBodyLimitBytes(config.maxInboundBodyBytes);
  const budget = createTranslatorBudget();
  let rawBody: unknown;
  try {
    rawBody = await readJsonRequestBody(req, budget, limit);
  } catch (error) {
    if (req.signal.aborted) return failBeforeEmbeddings(options.requestId, options.start, logCtx, 499, "request cancelled");
    if (error instanceof DecompressedBodyTooLargeError) {
      return failBeforeEmbeddings(options.requestId, options.start, logCtx, 413, "request body too large");
    }
    if (isTranslatorBudgetExceededError(error)) {
      return failBeforeEmbeddings(options.requestId, options.start, logCtx, 502, "request translation buffer exceeded the safe limit");
    }
    return failBeforeEmbeddings(options.requestId, options.start, logCtx, 400, "invalid JSON body");
  } finally {
    budget.dispose();
  }

  if (!isRec(rawBody)) {
    return failBeforeEmbeddings(options.requestId, options.start, logCtx, 400, "request body must be a JSON object");
  }

  let input: string | string[];
  let targetModel = model;
  let dimensions: number | undefined;

  if (method === "embedContent") {
    const text = extractContentText(rawBody.content);
    if (!text) {
      return failBeforeEmbeddings(options.requestId, options.start, logCtx, 400, "content.parts must contain non-empty text");
    }
    const dim = parseOutputDimensionality(rawBody.outputDimensionality);
    if (!dim.ok) {
      return failBeforeEmbeddings(options.requestId, options.start, logCtx, 400, dim.message);
    }
    targetModel = normalizeGeminiEmbedModel(rawBody.model, model);
    input = text;
    dimensions = dim.dimensions;
  } else {
    if (!Array.isArray(rawBody.requests) || rawBody.requests.length === 0) {
      return failBeforeEmbeddings(options.requestId, options.start, logCtx, 400, "requests must be a non-empty array");
    }
    if (rawBody.requests.length > MAX_GEMINI_BATCH_EMBED_REQUESTS) {
      return failBeforeEmbeddings(
        options.requestId,
        options.start,
        logCtx,
        400,
        `requests array exceeds ${MAX_GEMINI_BATCH_EMBED_REQUESTS} items`,
      );
    }
    const texts: string[] = [];
    for (const item of rawBody.requests) {
      if (!isRec(item)) {
        return failBeforeEmbeddings(options.requestId, options.start, logCtx, 400, "each batch request must be an object");
      }
      const text = extractContentText(item.content);
      if (!text) {
        return failBeforeEmbeddings(options.requestId, options.start, logCtx, 400, "each batch request must include content.parts with non-empty text");
      }
      const dim = parseOutputDimensionality(item.outputDimensionality);
      if (!dim.ok) {
        return failBeforeEmbeddings(options.requestId, options.start, logCtx, 400, dim.message);
      }
      if (dimensions === undefined && dim.dimensions !== undefined) {
        dimensions = dim.dimensions;
      } else if (dimensions !== undefined && dim.dimensions !== undefined && dimensions !== dim.dimensions) {
        return failBeforeEmbeddings(options.requestId, options.start, logCtx, 400, "batchEmbedContents requires matching outputDimensionality across requests");
      }
      if (item.model !== undefined) {
        const itemModel = normalizeGeminiEmbedModel(item.model, model);
        if (itemModel !== targetModel && texts.length === 0) {
          targetModel = itemModel;
        } else if (itemModel !== targetModel) {
          return failBeforeEmbeddings(options.requestId, options.start, logCtx, 400, "batchEmbedContents requires a single target model per batch");
        }
      }
      texts.push(text);
    }
    input = texts;
  }

  const openaiPayload = JSON.stringify({
    model: targetModel,
    input,
    encoding_format: "float",
    ...(dimensions !== undefined ? { dimensions } : {}),
  });
  if (Buffer.byteLength(openaiPayload) > limit) {
    return failBeforeEmbeddings(options.requestId, options.start, logCtx, 413, "request body too large");
  }

  const embedReq = new Request("http://127.0.0.1/v1/embeddings", {
    method: "POST",
    headers: copyBridgeHeaders(req),
    body: openaiPayload,
    signal: req.signal,
  });

  const inner = await handleEmbeddings(embedReq, config, logCtx, {
    requestId: options.requestId,
    start: options.start,
    admission: options.admission,
  });

  if (!inner.ok) {
    let message = "embedding request failed";
    try {
      const errBytes = new Uint8Array(await inner.arrayBuffer());
      if (errBytes.byteLength > 0 && errBytes.byteLength <= 64 * 1024) {
        assertJsonNestingDepth(errBytes);
        const parsed = JSON.parse(new TextDecoder().decode(errBytes)) as { error?: { message?: unknown } };
        if (typeof parsed?.error?.message === "string" && parsed.error.message.trim()) {
          message = parsed.error.message.trim();
        }
      }
    } catch {
      // Keep safe generic message.
    }
    return geminiError(inner.status, message, inner.headers.get("retry-after"));
  }

  let parsedBody: unknown;
  try {
    const rawBuf = new Uint8Array(await inner.arrayBuffer());
    if (rawBuf.byteLength > MAX_GEMINI_EMBED_RESPONSE_BYTES) {
      return geminiError(502, "upstream embedding response exceeded safe size limit");
    }
    assertJsonNestingDepth(rawBuf);
    parsedBody = JSON.parse(new TextDecoder().decode(rawBuf));
  } catch {
    return geminiError(502, "invalid upstream embedding response");
  }

  const data = isRec(parsedBody) && Array.isArray(parsedBody.data) ? parsedBody.data : null;
  if (!data || data.length === 0) {
    return geminiError(502, "upstream embedding response missing data");
  }

  const rows: Array<{ index: number; values: number[] }> = [];
  for (let i = 0; i < data.length; i++) {
    const row = data[i];
    if (!isRec(row) || !Array.isArray(row.embedding)) {
      return geminiError(502, "upstream embedding response contained non-numeric vector");
    }
    const values = row.embedding as unknown[];
    if (!values.every((v): v is number => typeof v === "number" && Number.isFinite(v))) {
      return geminiError(502, "upstream embedding response contained non-finite vector entry");
    }
    const index = typeof row.index === "number" && Number.isSafeInteger(row.index) ? row.index : i;
    rows.push({ index, values });
  }
  rows.sort((a, b) => a.index - b.index);
  if (method === "batchEmbedContents" && Array.isArray(input) && rows.length !== input.length) {
    return geminiError(502, "upstream embedding response vector count mismatch");
  }

  const responseHeaders = new Headers({ "content-type": "application/json" });
  const cacheStatus = inner.headers.get("x-epx-cache-status");
  if (cacheStatus) responseHeaders.set("x-epx-cache-status", cacheStatus);

  if (method === "embedContent") {
    return new Response(JSON.stringify({ embedding: { values: rows[0]!.values } }), {
      status: 200,
      headers: responseHeaders,
    });
  }
  return new Response(JSON.stringify({ embeddings: rows.map(r => ({ values: r.values })) }), {
    status: 200,
    headers: responseHeaders,
  });
}
