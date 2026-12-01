/**
 * Cohere-compatible `/v1/rerank` data-plane specification built atop the shared
 * auxiliary upstream failover pipeline.
 */
import type { EpxConfig, EpxProviderConfig, EpxUsage } from "../types";
import {
  handleAuxiliaryEndpointRequest,
  resolveAuxiliaryEndpointUrl,
  type AuxiliaryEndpointSpec,
  type AuxiliaryHandlerOptions,
} from "./auxiliary-upstream";
import type { RequestLogContext } from "./request-log";

const MAX_RERANK_DOCS = 1_000;
const MAX_QUERY_CHARS = 128_000;
const MAX_TOTAL_PAYLOAD_CHARS = 2_000_000;
const MAX_UPSTREAM_RESPONSE_BYTES = 16 * 1024 * 1024;
const UPSTREAM_TIMEOUT_MS = 120_000;
const MAX_CHUNK_DOCS_CAP = 10_000;
const MAX_RANK_FIELDS = 64;
const MAX_RANK_FIELD_LEN = 128;

const STRIP_PATH_SUFFIXES = ["/embeddings", "/responses", "/chat/completions"] as const;

type RerankDocument = string | Record<string, unknown>;

interface ParsedRerankBody {
  model: string;
  query: string;
  documents: RerankDocument[];
  topN?: number;
  returnDocuments?: boolean;
  maxChunksPerDoc?: number;
  rawScores?: boolean;
  rankFields?: string[];
  estimatedTokens: number;
}

interface RerankHygieneSlice {
  [key: string]: unknown;
  query: string;
  documents: RerankDocument[];
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function parseRerankRequest(raw: unknown): { ok: true; value: ParsedRerankBody } | { ok: false; error: string } {
  const obj = asObject(raw);
  if (!obj) return { ok: false, error: "request body must be a JSON object" };

  if (typeof obj.model !== "string" || !obj.model.trim() || obj.model.length > 256) {
    return { ok: false, error: "model must be a non-empty string (<= 256 chars)" };
  }
  const model = obj.model.trim();

  if (typeof obj.query !== "string" || obj.query.trim().length === 0) {
    return { ok: false, error: "query must be a non-empty string" };
  }
  if (obj.query.length > MAX_QUERY_CHARS) {
    return { ok: false, error: `query exceeds ${MAX_QUERY_CHARS} characters` };
  }

  if (!Array.isArray(obj.documents) || obj.documents.length === 0) {
    return { ok: false, error: "documents must be a non-empty array" };
  }
  if (obj.documents.length > MAX_RERANK_DOCS) {
    return { ok: false, error: `documents exceeds ${MAX_RERANK_DOCS} items` };
  }

  let totalChars = obj.query.length;
  for (const item of obj.documents) {
    if (typeof item === "string") {
      totalChars += item.length;
    } else if (asObject(item)) {
      totalChars += JSON.stringify(item).length;
    } else {
      return { ok: false, error: "documents items must be strings or objects" };
    }
    if (totalChars > MAX_TOTAL_PAYLOAD_CHARS) {
      return { ok: false, error: `rerank payload exceeds ${MAX_TOTAL_PAYLOAD_CHARS} total characters` };
    }
  }

  let topN: number | undefined;
  if (obj.top_n !== undefined) {
    if (
      typeof obj.top_n !== "number"
      || !Number.isSafeInteger(obj.top_n)
      || obj.top_n < 1
      || obj.top_n > MAX_RERANK_DOCS
    ) {
      return { ok: false, error: `top_n must be an integer between 1 and ${MAX_RERANK_DOCS}` };
    }
    topN = obj.top_n;
  }

  let returnDocuments: boolean | undefined;
  if (obj.return_documents !== undefined) {
    if (typeof obj.return_documents !== "boolean") {
      return { ok: false, error: "return_documents must be a boolean" };
    }
    returnDocuments = obj.return_documents;
  }

  let maxChunksPerDoc: number | undefined;
  if (obj.max_chunks_per_doc !== undefined) {
    if (
      typeof obj.max_chunks_per_doc !== "number"
      || !Number.isSafeInteger(obj.max_chunks_per_doc)
      || obj.max_chunks_per_doc < 1
      || obj.max_chunks_per_doc > MAX_CHUNK_DOCS_CAP
    ) {
      return { ok: false, error: "max_chunks_per_doc must be a positive integer" };
    }
    maxChunksPerDoc = obj.max_chunks_per_doc;
  }

  let rawScores: boolean | undefined;
  if (obj.raw_scores !== undefined) {
    if (typeof obj.raw_scores !== "boolean") {
      return { ok: false, error: "raw_scores must be a boolean" };
    }
    rawScores = obj.raw_scores;
  }

  let rankFields: string[] | undefined;
  if (obj.rank_fields !== undefined) {
    if (
      !Array.isArray(obj.rank_fields)
      || obj.rank_fields.length > MAX_RANK_FIELDS
      || !obj.rank_fields.every(field => typeof field === "string" && field.length > 0 && field.length <= MAX_RANK_FIELD_LEN)
    ) {
      return { ok: false, error: "rank_fields must be a bounded array of non-empty strings" };
    }
    rankFields = obj.rank_fields;
  }

  return {
    ok: true,
    value: {
      model,
      query: obj.query,
      documents: obj.documents as RerankDocument[],
      ...(topN !== undefined ? { topN } : {}),
      ...(returnDocuments !== undefined ? { returnDocuments } : {}),
      ...(maxChunksPerDoc !== undefined ? { maxChunksPerDoc } : {}),
      ...(rawScores !== undefined ? { rawScores } : {}),
      ...(rankFields !== undefined ? { rankFields } : {}),
      estimatedTokens: Math.max(1, Math.ceil(totalChars / 4)),
    },
  };
}

export function resolveRerankUrl(provider: Pick<EpxProviderConfig, "baseUrl">): string {
  return resolveAuxiliaryEndpointUrl(provider, "rerank", STRIP_PATH_SUFFIXES);
}

function extractRerankUsage(payload: unknown, fallbackTokens: number): EpxUsage {
  const root = asObject(payload);
  if (root) {
    const meta = asObject(root.meta);
    const metaTokens = asObject(meta?.tokens);
    const usageObj = asObject(root.usage);

    const rawInput = metaTokens?.input_tokens ?? usageObj?.prompt_tokens ?? usageObj?.total_tokens;
    const rawTotal = usageObj?.total_tokens ?? metaTokens?.input_tokens;

    const input = typeof rawInput === "number" && Number.isFinite(rawInput) && rawInput >= 0
      ? Math.trunc(rawInput)
      : undefined;
    const total = typeof rawTotal === "number" && Number.isFinite(rawTotal) && rawTotal >= 0
      ? Math.trunc(rawTotal)
      : undefined;

    if (input !== undefined || total !== undefined) {
      const resolvedInput = input ?? total ?? fallbackTokens;
      const resolvedTotal = total ?? resolvedInput;
      return {
        inputTokens: resolvedInput,
        outputTokens: 0,
        totalTokens: resolvedTotal,
        upstreamReported: true,
      };
    }
  }
  return {
    inputTokens: fallbackTokens,
    outputTokens: 0,
    totalTokens: fallbackTokens,
    estimated: true,
  };
}

const RERANK_SPEC: AuxiliaryEndpointSpec<ParsedRerankBody, RerankHygieneSlice> = {
  endpointPath: "/v1/rerank",
  endpointLabel: "rerank",
  invalidRequestCode: "invalid_rerank_request",
  unsupportedProviderCode: "rerank_unsupported_provider",
  maxResponseBytes: MAX_UPSTREAM_RESPONSE_BYTES,
  defaultTimeoutMs: UPSTREAM_TIMEOUT_MS,
  parseRequest: parseRerankRequest,
  pickHygieneBody: parsed => ({ query: parsed.query, documents: parsed.documents }),
  applyCleanBody: (parsed, clean) => {
    parsed.query = clean.query;
    parsed.documents = clean.documents;
  },
  resolveUrl: resolveRerankUrl,
  buildUpstreamPayload: (parsed, candidate) => ({
    model: candidate.modelId,
    query: parsed.query,
    documents: parsed.documents,
    ...(parsed.topN !== undefined ? { top_n: parsed.topN } : {}),
    ...(parsed.returnDocuments !== undefined ? { return_documents: parsed.returnDocuments } : {}),
    ...(parsed.maxChunksPerDoc !== undefined ? { max_chunks_per_doc: parsed.maxChunksPerDoc } : {}),
    ...(parsed.rawScores !== undefined ? { raw_scores: parsed.rawScores } : {}),
    ...(parsed.rankFields !== undefined ? { rank_fields: parsed.rankFields } : {}),
  }),
  buildSuccessResponse: (parsed, outcome, logCtx) => {
    const text = new TextDecoder().decode(outcome.bytes);
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      return { ok: false, code: "invalid_upstream_json", message: "upstream returned invalid JSON for rerank" };
    }

    const payloadObj = asObject(payload);
    if (!payloadObj || !Array.isArray(payloadObj.results)) {
      return { ok: false, code: "invalid_upstream_payload", message: "upstream returned a malformed rerank payload" };
    }

    const usage = extractRerankUsage(payloadObj, parsed.estimatedTokens);
    logCtx.usage = usage;
    logCtx.usageWireParsed = !usage.estimated;
    return {
      ok: true,
      response: new Response(JSON.stringify(payloadObj), {
        status: 200,
        headers: { "Content-Type": "application/json", "cache-control": "no-store" },
      }),
    };
  },
};

export async function handleRerank(
  req: Request,
  config: EpxConfig,
  logCtx: RequestLogContext,
  options: AuxiliaryHandlerOptions,
): Promise<Response> {
  return handleAuxiliaryEndpointRequest(req, config, logCtx, options, RERANK_SPEC);
}
