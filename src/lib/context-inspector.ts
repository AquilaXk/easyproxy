/**
 * Pure request-payload context composition analyzer and prompt-cache breakeven calculator.
 *
 * Decomposes OpenAI Responses, OpenAI Chat Completions, and Anthropic Messages payloads into
 * 8 token categories, proportional 128-cell window/fit maps, ranked heavy entries, prefix
 * stability warnings, and prompt-cache amortization economics without performing network I/O.
 */
import { findVendorCostByModelId, getModelMetadata } from "../generated/model-metadata";

export const CONTEXT_CATEGORIES = [
  "system",
  "tools",
  "mcp",
  "user",
  "assistant",
  "toolResults",
  "reasoning",
  "attachments",
] as const;

export type ContextCategoryId = (typeof CONTEXT_CATEGORIES)[number];
export type ContextCellKind = ContextCategoryId | "free";
export type ContextWireFormat = "anthropic-messages" | "openai-responses" | "openai-chat" | "unknown";

export type ContextWarningCode =
  | "volatile_iso_timestamp_in_system"
  | "missing_anthropic_cache_breakpoints"
  | "ttl_ordering_hazard"
  | "tool_schema_heavy"
  | "duplicate_tool_outputs"
  | "oversized_tool_output";

export interface ContextCategorySummary {
  id: ContextCategoryId;
  tokens: number;
  cachedTokens: number;
  itemCount: number;
  shareOfUsed: number;
  shareOfWindow: number;
}

export interface ContextEntryItem {
  id: string;
  category: ContextCategoryId;
  label: string;
  tokens: number;
  shareOfUsed: number;
  cached: boolean;
  preview?: string;
  previewTruncated?: boolean;
}

export interface ContextGridCell {
  index: number;
  kind: ContextCellKind;
  cached: boolean;
}

export interface PromptCacheBreakevenRates {
  inputPerMTok: number;
  outputPerMTok: number;
  cacheReadPerMTok: number;
  cacheWritePerMTok: number;
}

export interface PromptCacheBreakevenDiagnostics {
  prefixTokens: number;
  writeTtl: "5m" | "1h";
  economicsAvailable: boolean;
  writePremiumUsd: number;
  perHitSavingsUsd: number;
  breakevenFollowUpHits: number | null;
  breakevenHitCount: number | null;
  warmRefreshCostUsd: number;
  missPenaltyUsd: number;
  activeExpectedSavingsUsd: number;
  idleExpectedSavingsUsd: number;
  worthwhileActive: boolean;
  worthwhileIdle: boolean;
}

export interface ContextCacheDiagnostics {
  wireFormat: ContextWireFormat;
  explicitBreakpoints: number;
  cacheablePrefixTokens: number;
  uncachedActiveTokens: number;
  cacheablePrefixShare: number;
  hasPromptCacheKey: boolean;
  promptCacheRetention: string | null;
  warnings: ContextWarningCode[];
  breakeven?: PromptCacheBreakevenDiagnostics;
}

export interface ContextInspectionReport {
  ok: boolean;
  error?: string;
  model: string | null;
  contextWindowTokens: number;
  usedTokens: number;
  freeTokens: number;
  utilizationRatio: number;
  categories: ContextCategorySummary[];
  cells: ContextGridCell[];
  cellsFit: ContextGridCell[];
  topEntries: ContextEntryItem[];
  entries: ContextEntryItem[];
  cache: ContextCacheDiagnostics;
}

export interface ContextInspectionOptions {
  contextWindowTokens?: number;
  rates?: PromptCacheBreakevenRates;
  autoResolveRates?: boolean;
  writeTtl?: "5m" | "1h";
}

export const CONTEXT_GRID_CELLS = 128;
export const MAX_CONTEXT_INSPECT_CHARS = 2 * 1024 * 1024;
export const MAX_CONTEXT_JSON_DEPTH = 48;
export const MAX_ENTRY_PREVIEW_CHARS = 8_192;
export const CACHE_BREAKEVEN_IDLE_CONTINUATION_PROBABILITY = 0.15;
export const CACHE_BREAKEVEN_MIN_EXPECTED_SAVINGS_USD = 0.05;
export const CACHE_WRITE_1H_MULTIPLIER = 2 / 1.25;

const MAX_SCAN_SEGMENTS = 2_048;
const CHARS_PER_TOKEN = 4;
const MEDIA_ATTACHMENT_TOKEN_COST = 1_000;
const MICRO_DOLLAR_DIVISOR = 1_000_000;
const TOOL_HEAVY_RATIO_THRESHOLD = 0.35;
const OVERSIZED_TOOL_RESULT_TOKENS = 3_000;
const MIN_DEDUP_TOOL_CHARS = 256;
const MIN_CACHE_PREFIX_TOKENS = 1_024;

const MEDIA_PART_TYPES = new Set([
  "image",
  "image_url",
  "input_image",
  "document",
  "input_file",
  "audio",
  "input_audio",
]);
const REDACTED_PREVIEW_KEYS = new Set(["signature", "encrypted_content", "data", "file_data"]);
const ISO_WALLCLOCK_RE = /\b20\d{2}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2}|\s*UTC)?\b/;
// eslint-disable-next-line no-control-regex
const UNSAFE_CONTROL_CHAR_RE = /[\x00-\x08\x0b-\x1f\x7f]/g;

type Rec = Record<string, unknown>;

interface AnalyzedSegment {
  id: string;
  category: ContextCategoryId;
  label: string;
  tokens: number;
  hasExplicitBreakpoint: boolean;
  ttlRank?: 1 | 2;
  cached: boolean;
  preview?: string;
  previewTruncated?: boolean;
}

function isPlainRecord(value: unknown): value is Rec {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function positiveTokensFromChars(chars: number): number {
  return chars <= 0 ? 0 : Math.max(1, Math.ceil(chars / CHARS_PER_TOKEN));
}

function cleanPositiveRate(raw: number): number {
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? raw : 0;
}

function validateJsonNestingDepth(rawText: string, maxDepth: number): boolean {
  let depth = 0;
  let insideString = false;
  for (let i = 0; i < rawText.length; i += 1) {
    const code = rawText.charCodeAt(i);
    if (insideString) {
      if (code === 0x5c) i += 1;
      else if (code === 0x22) insideString = false;
      continue;
    }
    if (code === 0x22) {
      insideString = true;
    } else if (code === 0x7b || code === 0x5b) {
      depth += 1;
      if (depth > maxDepth) return false;
    } else if (code === 0x7d || code === 0x5d) {
      depth -= 1;
      if (depth < 0) return false;
    }
  }
  return !insideString && depth === 0;
}

export function inferContextWindowTokens(model: string | null | undefined, explicitWindow?: number): number {
  if (typeof explicitWindow === "number" && Number.isFinite(explicitWindow) && explicitWindow >= 4_096) {
    return Math.min(10_000_000, Math.trunc(explicitWindow));
  }
  const lower = (model ?? "").trim().toLowerCase();
  if (!lower) return 200_000;
  if (
    lower.includes("1m")
    || lower.includes("gemini-3")
    || lower.includes("gemini-2.5")
    || lower.includes("gemini-2.0")
    || lower.includes("gemini-1.5")
  ) {
    return 1_000_000;
  }
  if (lower.includes("gpt-5") || lower.includes("gpt-4.1")) return 400_000;
  if (lower.includes("claude")) return 200_000;
  if (lower.includes("gpt-4o") || lower.includes("o3") || lower.includes("o4") || lower.includes("deepseek")) {
    return 128_000;
  }
  return 200_000;
}

function isEmbeddedBase64DataUri(value: string): boolean {
  return value.length >= 128 && value.startsWith("data:") && value.slice(0, 96).includes(";base64,");
}

function estimatePayloadNodeTokens(root: unknown, maxDepth = 14): { tokens: number; isMedia: boolean } {
  let charTotal = 0;
  let mediaTotal = 0;
  let visited = 0;

  const stack: Array<{ node: unknown; depth: number }> = [{ node: root, depth: 0 }];
  while (stack.length > 0 && visited < 512) {
    const { node, depth } = stack.pop()!;
    if (depth > maxDepth) continue;
    visited += 1;

    if (typeof node === "string") {
      if (isEmbeddedBase64DataUri(node)) mediaTotal += MEDIA_ATTACHMENT_TOKEN_COST;
      else charTotal += node.length;
      continue;
    }
    if (Array.isArray(node)) {
      for (let i = node.length - 1; i >= 0; i -= 1) {
        stack.push({ node: node[i], depth: depth + 1 });
      }
      continue;
    }
    if (!isPlainRecord(node)) continue;

    const kind = typeof node.type === "string" ? node.type : "";
    if (MEDIA_PART_TYPES.has(kind)) {
      mediaTotal += MEDIA_ATTACHMENT_TOKEN_COST;
      continue;
    }
    for (const [k, v] of Object.entries(node)) {
      if (k === "data" && typeof v === "string" && v.length > 256) {
        mediaTotal += MEDIA_ATTACHMENT_TOKEN_COST;
        continue;
      }
      charTotal += k.length;
      stack.push({ node: v, depth: depth + 1 });
    }
  }

  return {
    tokens: positiveTokensFromChars(charTotal) + mediaTotal,
    isMedia: mediaTotal > 0 && charTotal < 64,
  };
}

function classifyWireFormat(body: Rec): ContextWireFormat {
  if (Array.isArray(body.input) || typeof body.instructions === "string") return "openai-responses";
  if (Array.isArray(body.messages)) {
    if (body.system !== undefined || typeof body.max_tokens === "number" || isPlainRecord(body.thinking)) {
      const openAiRolePresent = body.messages.slice(0, 32).some(
        msg => isPlainRecord(msg)
          && (msg.role === "system" || msg.role === "developer" || msg.role === "tool" || Array.isArray(msg.tool_calls)),
      );
      if (!openAiRolePresent) return "anthropic-messages";
    }
    return "openai-chat";
  }
  return body.system !== undefined ? "anthropic-messages" : "unknown";
}

function isMcpToolEntry(tool: Rec, name: string): boolean {
  const lower = name.toLowerCase();
  return (
    tool.type === "mcp"
    || typeof tool.server_label === "string"
    || lower.startsWith("mcp__")
    || lower.startsWith("mcp_")
    || lower.includes("::mcp")
  );
}

function resolveToolLabel(tool: Rec, idx: number): string {
  if (typeof tool.name === "string" && tool.name.trim()) return tool.name.trim();
  if (typeof tool.server_label === "string" && tool.server_label.trim()) return `mcp:${tool.server_label.trim()}`;
  if (isPlainRecord(tool.function) && typeof tool.function.name === "string" && tool.function.name.trim()) {
    return tool.function.name.trim();
  }
  if (typeof tool.type === "string" && tool.type.trim()) return tool.type.trim();
  return `tool_${idx + 1}`;
}

function compactSingleLineLabel(text: string, fallback: string): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length === 0) return fallback;
  return normalized.length > 52 ? `${normalized.slice(0, 49)}...` : normalized;
}

function redactPreviewNode(node: unknown, depth = 0): unknown {
  if (depth > 8) return "[...]";
  if (typeof node === "string") {
    if (isEmbeddedBase64DataUri(node)) return `[data-uri omitted (${node.length} chars)]`;
    return node.length > MAX_ENTRY_PREVIEW_CHARS + 64 ? node.slice(0, MAX_ENTRY_PREVIEW_CHARS + 64) : node;
  }
  if (Array.isArray(node)) {
    return node.slice(0, 32).map(item => redactPreviewNode(item, depth + 1));
  }
  if (isPlainRecord(node)) {
    const out: Rec = {};
    for (const [k, v] of Object.entries(node).slice(0, 32)) {
      if (REDACTED_PREVIEW_KEYS.has(k) && typeof v === "string" && v.length > 48) {
        out[k] = `[opaque ${k} omitted (${v.length} chars)]`;
      } else {
        out[k] = redactPreviewNode(v, depth + 1);
      }
    }
    return out;
  }
  return node;
}

function renderBoundedPreview(raw: unknown): { preview?: string; previewTruncated?: boolean } {
  if (raw === undefined || raw === null) return {};
  let text = "";
  if (typeof raw === "string") {
    text = isEmbeddedBase64DataUri(raw) ? `[data-uri attachment (${raw.length} chars)]` : raw;
  } else {
    try {
      text = JSON.stringify(redactPreviewNode(raw), null, 2) ?? "";
    } catch {
      text = "";
    }
  }
  const safeText = text.replace(UNSAFE_CONTROL_CHAR_RE, "");
  if (safeText.length === 0) return {};
  if (safeText.length > MAX_ENTRY_PREVIEW_CHARS) {
    return { preview: safeText.slice(0, MAX_ENTRY_PREVIEW_CHARS), previewTruncated: true };
  }
  return { preview: safeText };
}

function extractCombinedSystemText(content: unknown, maxChars = MAX_CONTEXT_INSPECT_CHARS): string {
  if (typeof content === "string") return content.slice(0, maxChars);
  if (Array.isArray(content)) {
    const chunks: string[] = [];
    let accumulated = 0;
    const limit = Math.min(content.length, 256);
    for (let i = 0; i < limit && accumulated < maxChars; i += 1) {
      const part = content[i];
      let textChunk = "";
      if (typeof part === "string") {
        textChunk = part;
      } else if (isPlainRecord(part)) {
        if (typeof part.text === "string") textChunk = part.text;
        else if (typeof part.input_text === "string") textChunk = part.input_text;
        else if (typeof part.content === "string") textChunk = part.content;
        else {
          try {
            textChunk = JSON.stringify(part) ?? "";
          } catch {
            textChunk = "";
          }
        }
      }
      if (textChunk) {
        chunks.push(textChunk);
        accumulated += textChunk.length + 1;
      }
    }
    return chunks.join("\n").slice(0, maxChars);
  }
  try {
    return (JSON.stringify(content ?? "") ?? "").slice(0, maxChars);
  } catch {
    return "";
  }
}

export function promptCacheRateLookupCandidates(modelId: string): string[] {
  const candidates = [modelId];
  if (modelId.includes("@")) {
    const alternates = [
      modelId.replace("@", "-"),
      modelId.replace(/-v\d+@/, "-"),
      modelId.split("@", 1)[0] ?? "",
    ];
    for (const alt of alternates) {
      if (alt && !candidates.includes(alt)) candidates.push(alt);
    }
  }
  return candidates;
}

function mapCostTableToRates(cost: {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}): PromptCacheBreakevenRates {
  return {
    inputPerMTok: cost.input,
    outputPerMTok: cost.output,
    cacheReadPerMTok: cost.cacheRead,
    cacheWritePerMTok: cost.cacheWrite,
  };
}

export function resolveDefaultPromptCacheRates(model: string | null | undefined): PromptCacheBreakevenRates | undefined {
  if (typeof model !== "string" || model.trim().length === 0) return undefined;
  const trimmed = model.trim();
  const slash = trimmed.indexOf("/");
  if (slash > 0) {
    const provider = trimmed.slice(0, slash);
    const modelId = trimmed.slice(slash + 1);
    for (const candidate of promptCacheRateLookupCandidates(modelId)) {
      const meta = getModelMetadata(provider, candidate);
      if (meta?.cost) return mapCostTableToRates(meta.cost);
    }
    for (const candidate of promptCacheRateLookupCandidates(modelId)) {
      const vendor = findVendorCostByModelId(candidate);
      if (vendor) return mapCostTableToRates(vendor.cost);
    }
    return undefined;
  }
  for (const candidate of promptCacheRateLookupCandidates(trimmed)) {
    const vendor = findVendorCostByModelId(candidate);
    if (vendor) return mapCostTableToRates(vendor.cost);
  }
  return undefined;
}

/**
 * Computes prompt-cache amortization break-even hit counts and expected active/idle dollar savings
 * from caller-supplied per-MTok token rates.
 */
export function evaluatePromptCacheBreakeven(input: {
  prefixTokens: number;
  rates: PromptCacheBreakevenRates;
  writeTtl?: "5m" | "1h";
  idleContinuationProbability?: number;
  minimumExpectedSavingsUsd?: number;
}): PromptCacheBreakevenDiagnostics {
  const prefixTokens =
    typeof input.prefixTokens === "number" && Number.isFinite(input.prefixTokens) && input.prefixTokens > 0
      ? Math.trunc(input.prefixTokens)
      : 0;
  const writeTtl = input.writeTtl === "1h" ? "1h" : "5m";

  const inRate = cleanPositiveRate(input.rates.inputPerMTok);
  const outRate = cleanPositiveRate(input.rates.outputPerMTok);
  const readRate = cleanPositiveRate(input.rates.cacheReadPerMTok);
  const baseWriteRate = cleanPositiveRate(input.rates.cacheWritePerMTok);
  const effectiveWriteRate = writeTtl === "1h" && baseWriteRate > 0
    ? baseWriteRate * CACHE_WRITE_1H_MULTIPLIER
    : baseWriteRate;

  const economicsAvailable = prefixTokens > 0 && (inRate > 0 || readRate > 0 || effectiveWriteRate > 0);
  if (!economicsAvailable) {
    return {
      prefixTokens,
      writeTtl,
      economicsAvailable: false,
      writePremiumUsd: 0,
      perHitSavingsUsd: 0,
      breakevenFollowUpHits: null,
      breakevenHitCount: null,
      warmRefreshCostUsd: 0,
      missPenaltyUsd: 0,
      activeExpectedSavingsUsd: 0,
      idleExpectedSavingsUsd: 0,
      worthwhileActive: false,
      worthwhileIdle: false,
    };
  }

  const writePremiumUsd = (prefixTokens * Math.max(0, effectiveWriteRate - inRate)) / MICRO_DOLLAR_DIVISOR;
  const perHitSavingsUsd = (prefixTokens * Math.max(0, inRate - readRate)) / MICRO_DOLLAR_DIVISOR;

  let breakevenFollowUpHits: number | null = null;
  if (effectiveWriteRate <= inRate) {
    breakevenFollowUpHits = inRate > readRate ? 0 : null;
  } else if (inRate > readRate) {
    breakevenFollowUpHits = (effectiveWriteRate - inRate) / (inRate - readRate);
  }
  const breakevenHitCount = breakevenFollowUpHits === null ? null : Math.ceil(breakevenFollowUpHits);

  const cacheHitCostUsd = (prefixTokens * readRate) / MICRO_DOLLAR_DIVISOR;
  const missRatePerMTok = effectiveWriteRate > 0 ? effectiveWriteRate : inRate;
  const cacheMissCostUsd = (prefixTokens * missRatePerMTok) / MICRO_DOLLAR_DIVISOR;
  const warmRefreshCostUsd = (prefixTokens * readRate + outRate) / MICRO_DOLLAR_DIVISOR;
  const missPenaltyUsd = Math.max(0, cacheMissCostUsd - cacheHitCostUsd);

  const idleProb =
    typeof input.idleContinuationProbability === "number" && Number.isFinite(input.idleContinuationProbability)
      ? Math.max(0, Math.min(1, input.idleContinuationProbability))
      : CACHE_BREAKEVEN_IDLE_CONTINUATION_PROBABILITY;
  const minSavingsUsd =
    typeof input.minimumExpectedSavingsUsd === "number"
      && Number.isFinite(input.minimumExpectedSavingsUsd)
      && input.minimumExpectedSavingsUsd >= 0
      ? input.minimumExpectedSavingsUsd
      : CACHE_BREAKEVEN_MIN_EXPECTED_SAVINGS_USD;

  const activeExpectedSavingsUsd = missPenaltyUsd - warmRefreshCostUsd;
  const idleExpectedSavingsUsd = idleProb * missPenaltyUsd - warmRefreshCostUsd;

  return {
    prefixTokens,
    writeTtl,
    economicsAvailable: true,
    writePremiumUsd,
    perHitSavingsUsd,
    breakevenFollowUpHits,
    breakevenHitCount,
    warmRefreshCostUsd,
    missPenaltyUsd,
    activeExpectedSavingsUsd,
    idleExpectedSavingsUsd,
    worthwhileActive: activeExpectedSavingsUsd >= minSavingsUsd,
    worthwhileIdle: idleExpectedSavingsUsd >= minSavingsUsd,
  };
}

function buildEmptyInspectionReport(error: string, explicitWindow?: number): ContextInspectionReport {
  const windowTokens = inferContextWindowTokens(null, explicitWindow);
  const freeGrid = Array.from({ length: CONTEXT_GRID_CELLS }, (_, index) => ({
    index,
    kind: "free" as const,
    cached: false,
  }));
  return {
    ok: false,
    error,
    model: null,
    contextWindowTokens: windowTokens,
    usedTokens: 0,
    freeTokens: windowTokens,
    utilizationRatio: 0,
    categories: CONTEXT_CATEGORIES.map(id => ({
      id,
      tokens: 0,
      cachedTokens: 0,
      itemCount: 0,
      shareOfUsed: 0,
      shareOfWindow: 0,
    })),
    cells: freeGrid,
    cellsFit: freeGrid.map(cell => ({ ...cell })),
    topEntries: [],
    entries: [],
    cache: {
      wireFormat: "unknown",
      explicitBreakpoints: 0,
      cacheablePrefixTokens: 0,
      uncachedActiveTokens: 0,
      cacheablePrefixShare: 0,
      hasPromptCacheKey: false,
      promptCacheRetention: null,
      warnings: [],
    },
  };
}

function mapSegmentsToGrid(
  segments: readonly AnalyzedSegment[],
  usedTokens: number,
  occupiedCellBudget: number,
): ContextGridCell[] {
  const cells: ContextGridCell[] = [];
  if (occupiedCellBudget > 0 && usedTokens > 0 && segments.length > 0) {
    let runningTokens = 0;
    let cursor = 0;
    for (let idx = 0; idx < segments.length; idx += 1) {
      const seg = segments[idx]!;
      runningTokens += seg.tokens;
      const boundary = idx === segments.length - 1
        ? occupiedCellBudget
        : Math.min(occupiedCellBudget, Math.round((runningTokens / usedTokens) * occupiedCellBudget));
      for (let cellIdx = cursor; cellIdx < boundary; cellIdx += 1) {
        cells.push({ index: cellIdx, kind: seg.category, cached: seg.cached });
      }
      cursor = boundary;
    }
  }
  while (cells.length < CONTEXT_GRID_CELLS) {
    cells.push({ index: cells.length, kind: "free", cached: false });
  }
  return cells;
}

export function inspectPromptContextJson(
  jsonText: string,
  options?: ContextInspectionOptions,
): ContextInspectionReport {
  if (typeof jsonText !== "string" || jsonText.trim().length === 0) {
    return buildEmptyInspectionReport(
      "Paste a JSON request payload to inspect context composition.",
      options?.contextWindowTokens,
    );
  }
  if (jsonText.length > MAX_CONTEXT_INSPECT_CHARS) {
    return buildEmptyInspectionReport(
      `Payload exceeds maximum inspection size (${MAX_CONTEXT_INSPECT_CHARS.toLocaleString()} chars).`,
      options?.contextWindowTokens,
    );
  }
  const trimmed = jsonText.trim();
  if (!validateJsonNestingDepth(trimmed, MAX_CONTEXT_JSON_DEPTH)) {
    return buildEmptyInspectionReport(
      "Invalid JSON syntax or nesting depth exceeds safe limit.",
      options?.contextWindowTokens,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return buildEmptyInspectionReport("Invalid JSON payload.", options?.contextWindowTokens);
  }
  return inspectPromptContextPayload(parsed, options);
}

export function inspectPromptContextPayload(
  payload: unknown,
  options?: ContextInspectionOptions,
): ContextInspectionReport {
  if (!isPlainRecord(payload)) {
    return buildEmptyInspectionReport("Request payload must be a JSON object.", options?.contextWindowTokens);
  }

  const model = typeof payload.model === "string" && payload.model.trim() ? payload.model.trim() : null;
  const contextWindowTokens = inferContextWindowTokens(model, options?.contextWindowTokens);
  const wireFormat = classifyWireFormat(payload);

  const segments: AnalyzedSegment[] = [];
  const warnings = new Set<ContextWarningCode>();
  const toolResultFingerprints = new Set<string>();
  const breakpointRanksInOrder: Array<1 | 2> = [];
  let explicitBreakpoints = 0;
  let nextSegId = 0;

  const appendSegment = (
    category: ContextCategoryId,
    label: string,
    tokens: number,
    bpNode?: unknown,
    previewRaw?: unknown,
  ): void => {
    if (tokens <= 0 || segments.length >= MAX_SCAN_SEGMENTS) return;
    nextSegId += 1;
    const hasExplicitBreakpoint = isPlainRecord(bpNode);
    let ttlRank: 1 | 2 | undefined;
    if (hasExplicitBreakpoint) {
      explicitBreakpoints += 1;
      ttlRank = bpNode.ttl === "1h" ? 2 : 1;
      breakpointRanksInOrder.push(ttlRank);
    }
    const previewMeta = segments.length < 128 ? renderBoundedPreview(previewRaw) : {};
    segments.push({
      id: `seg-${nextSegId}`,
      category,
      label,
      tokens,
      hasExplicitBreakpoint,
      ttlRank,
      cached: false,
      ...previewMeta,
    });
  };

  const inspectSystemText = (text: string): void => {
    if (text.length > 0 && ISO_WALLCLOCK_RE.test(text)) {
      warnings.add("volatile_iso_timestamp_in_system");
    }
  };

  const appendToolResultSegment = (rawText: string, label: string, tokens: number, bpNode?: unknown): void => {
    if (tokens >= OVERSIZED_TOOL_RESULT_TOKENS) warnings.add("oversized_tool_output");
    if (rawText.length >= MIN_DEDUP_TOOL_CHARS) {
      const fingerprint = `${rawText.length}:${rawText.slice(0, 96)}:${rawText.slice(-96)}`;
      if (toolResultFingerprints.has(fingerprint)) {
        warnings.add("duplicate_tool_outputs");
      } else if (toolResultFingerprints.size < 256) {
        toolResultFingerprints.add(fingerprint);
      }
    }
    appendSegment("toolResults", label, tokens, bpNode, rawText);
  };

  // 1) Tool declarations (tools / MCP).
  if (Array.isArray(payload.tools)) {
    const toolLimit = Math.min(payload.tools.length, 256);
    for (let i = 0; i < toolLimit; i += 1) {
      const tool = payload.tools[i];
      if (!isPlainRecord(tool)) continue;
      const name = resolveToolLabel(tool, i);
      const category: ContextCategoryId = isMcpToolEntry(tool, name) ? "mcp" : "tools";
      appendSegment(category, name, estimatePayloadNodeTokens(tool).tokens, tool.cache_control, tool);
    }
  }

  // 2) Top-level instructions / system fields.
  if (typeof payload.instructions === "string" && payload.instructions.length > 0) {
    inspectSystemText(payload.instructions);
    appendSegment(
      "system",
      compactSingleLineLabel(payload.instructions, "instructions"),
      positiveTokensFromChars(payload.instructions.length),
      undefined,
      payload.instructions,
    );
  }
  if (typeof payload.system === "string" && payload.system.length > 0) {
    inspectSystemText(payload.system);
    appendSegment(
      "system",
      compactSingleLineLabel(payload.system, "system"),
      positiveTokensFromChars(payload.system.length),
      undefined,
      payload.system,
    );
  } else if (Array.isArray(payload.system)) {
    const sysLimit = Math.min(payload.system.length, 64);
    for (let i = 0; i < sysLimit; i += 1) {
      const block = payload.system[i];
      if (!isPlainRecord(block)) continue;
      const text = typeof block.text === "string" ? block.text : "";
      inspectSystemText(text);
      appendSegment(
        "system",
        compactSingleLineLabel(text, `system[${i}]`),
        estimatePayloadNodeTokens(block).tokens,
        block.cache_control,
        text || block,
      );
    }
  }

  // 3) Responses API `input[]` items.
  if (Array.isArray(payload.input)) {
    const inputLimit = Math.min(payload.input.length, 512);
    for (let i = 0; i < inputLimit; i += 1) {
      const item = payload.input[i];
      if (typeof item === "string") {
        appendSegment("user", compactSingleLineLabel(item, `input[${i}]`), positiveTokensFromChars(item.length), undefined, item);
        continue;
      }
      if (!isPlainRecord(item)) continue;
      const itemType = typeof item.type === "string" ? item.type : "";
      if (itemType === "function_call_output" || itemType === "custom_tool_call_output") {
        const rawOut = typeof item.output === "string" ? item.output : JSON.stringify(item.output ?? "");
        const callLabel = typeof item.call_id === "string" ? `output:${item.call_id}` : `tool_output[${i}]`;
        appendToolResultSegment(rawOut, callLabel, estimatePayloadNodeTokens(item.output).tokens);
      } else if (itemType === "reasoning") {
        appendSegment("reasoning", `reasoning[${i}]`, estimatePayloadNodeTokens(item).tokens, undefined, item);
      } else if (itemType === "function_call" || itemType === "custom_tool_call") {
        const label = typeof item.name === "string" ? `call:${item.name}` : `tool_call[${i}]`;
        appendSegment("assistant", label, estimatePayloadNodeTokens(item).tokens, undefined, item);
      } else {
        const role = typeof item.role === "string" ? item.role : "user";
        if (role === "system" || role === "developer") {
          if (typeof item.content === "string") {
            inspectSystemText(item.content);
            appendSegment(
              "system",
              compactSingleLineLabel(item.content, `${role}[${i}]`),
              estimatePayloadNodeTokens(item.content).tokens,
              undefined,
              item.content,
            );
          } else if (Array.isArray(item.content)) {
            const fullText = extractCombinedSystemText(item.content);
            inspectSystemText(fullText);
            const blockLimit = Math.min(item.content.length, 64);
            let emitted = false;
            for (let b = 0; b < blockLimit; b += 1) {
              const block = item.content[b];
              if (typeof block === "string") {
                if (block.length > 0) {
                  emitted = true;
                  appendSegment("system", compactSingleLineLabel(block, `${role}[${i}]`), positiveTokensFromChars(block.length), undefined, block);
                }
                continue;
              }
              if (!isPlainRecord(block)) continue;
              const blockText = typeof block.text === "string"
                ? block.text
                : typeof block.input_text === "string"
                  ? block.input_text
                  : typeof block.content === "string"
                    ? block.content
                    : "";
              const tokens = estimatePayloadNodeTokens(block).tokens;
              if (tokens > 0) {
                emitted = true;
                appendSegment("system", compactSingleLineLabel(blockText, `${role}[${i}]`), tokens, block.cache_control, blockText || block);
              }
            }
            if (!emitted) {
              appendSegment("system", compactSingleLineLabel(fullText, `${role}[${i}]`), estimatePayloadNodeTokens(item.content).tokens, undefined, item.content);
            }
          } else {
            const fullText = extractCombinedSystemText(item.content ?? "");
            inspectSystemText(fullText);
            appendSegment("system", compactSingleLineLabel(fullText, `${role}[${i}]`), estimatePayloadNodeTokens(item.content).tokens, undefined, item.content ?? item);
          }
        } else {
          const est = estimatePayloadNodeTokens(item.content ?? item);
          const category: ContextCategoryId = est.isMedia ? "attachments" : role === "assistant" ? "assistant" : "user";
          const label = typeof item.content === "string" ? compactSingleLineLabel(item.content, `${role}[${i}]`) : `${role}[${i}]`;
          appendSegment(category, label, est.tokens, undefined, item.content ?? item);
        }
      }
    }
  }

  // 4) Chat Completions & Anthropic `messages[]`.
  if (Array.isArray(payload.messages)) {
    const msgLimit = Math.min(payload.messages.length, 512);
    for (let i = 0; i < msgLimit; i += 1) {
      const msg = payload.messages[i];
      if (!isPlainRecord(msg)) continue;
      const role = typeof msg.role === "string" ? msg.role : "user";

      if (role === "system" || role === "developer") {
        if (typeof msg.content === "string") {
          inspectSystemText(msg.content);
          appendSegment("system", compactSingleLineLabel(msg.content, `${role}[${i}]`), estimatePayloadNodeTokens(msg.content).tokens, msg.cache_control, msg.content);
        } else if (Array.isArray(msg.content)) {
          const fullText = extractCombinedSystemText(msg.content);
          inspectSystemText(fullText);
          const blockLimit = Math.min(msg.content.length, 64);
          let emitted = false;
          let attachedOuterBp = false;
          for (let b = 0; b < blockLimit; b += 1) {
            const block = msg.content[b];
            const outerFallbackBp = !attachedOuterBp && b === blockLimit - 1 ? msg.cache_control : undefined;
            if (typeof block === "string") {
              if (block.length > 0) {
                emitted = true;
                if (outerFallbackBp) attachedOuterBp = true;
                appendSegment("system", compactSingleLineLabel(block, `${role}[${i}]`), positiveTokensFromChars(block.length), outerFallbackBp, block);
              }
              continue;
            }
            if (!isPlainRecord(block)) continue;
            const blockText = typeof block.text === "string"
              ? block.text
              : typeof block.input_text === "string"
                ? block.input_text
                : typeof block.content === "string"
                  ? block.content
                  : "";
            const tokens = estimatePayloadNodeTokens(block).tokens;
            if (tokens > 0) {
              emitted = true;
              const bp = isPlainRecord(block.cache_control) ? block.cache_control : outerFallbackBp;
              if (bp === outerFallbackBp && outerFallbackBp) attachedOuterBp = true;
              appendSegment("system", compactSingleLineLabel(blockText, `${role}[${i}]`), tokens, bp, blockText || block);
            }
          }
          if (!emitted) {
            appendSegment("system", compactSingleLineLabel(fullText, `${role}[${i}]`), estimatePayloadNodeTokens(msg.content).tokens, msg.cache_control, msg.content);
          }
        } else {
          const fullText = extractCombinedSystemText(msg.content ?? "");
          inspectSystemText(fullText);
          appendSegment("system", compactSingleLineLabel(fullText, `${role}[${i}]`), estimatePayloadNodeTokens(msg.content).tokens, msg.cache_control, msg.content);
        }
        continue;
      }

      if (role === "tool" || role === "function") {
        const raw = typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content ?? "");
        const label = typeof msg.tool_call_id === "string" ? `tool:${msg.tool_call_id}` : `tool[${i}]`;
        appendToolResultSegment(raw, label, estimatePayloadNodeTokens(msg.content).tokens, msg.cache_control);
        continue;
      }

      if (typeof msg.content === "string") {
        const category: ContextCategoryId = role === "assistant" ? "assistant" : "user";
        appendSegment(category, compactSingleLineLabel(msg.content, `${role}[${i}]`), positiveTokensFromChars(msg.content.length), msg.cache_control, msg.content);
      } else if (Array.isArray(msg.content)) {
        const blockLimit = Math.min(msg.content.length, 64);
        for (let b = 0; b < blockLimit; b += 1) {
          const block = msg.content[b];
          if (!isPlainRecord(block)) continue;
          const blockType = typeof block.type === "string" ? block.type : "text";
          if (blockType === "tool_result") {
            const raw = typeof block.content === "string" ? block.content : JSON.stringify(block.content ?? "");
            const label = typeof block.tool_use_id === "string" ? `tool_result:${block.tool_use_id}` : `tool_result[${i}.${b}]`;
            appendToolResultSegment(raw, label, estimatePayloadNodeTokens(block.content).tokens, block.cache_control);
          } else if (blockType === "thinking" || blockType === "redacted_thinking") {
            const previewSrc = typeof block.thinking === "string" ? block.thinking : `[${blockType}]`;
            appendSegment("reasoning", `${blockType}[${i}]`, estimatePayloadNodeTokens(block).tokens, block.cache_control, previewSrc);
          } else if (blockType === "image" || blockType === "image_url" || blockType === "document" || blockType === "audio") {
            appendSegment("attachments", `${blockType}[${i}]`, MEDIA_ATTACHMENT_TOKEN_COST, block.cache_control, `[${blockType} attachment]`);
          } else if (blockType === "tool_use") {
            const label = typeof block.name === "string" ? `tool_use:${block.name}` : `tool_use[${i}]`;
            appendSegment("assistant", label, estimatePayloadNodeTokens(block).tokens, block.cache_control, block);
          } else {
            const txt = typeof block.text === "string" ? block.text : "";
            const category: ContextCategoryId = role === "assistant" ? "assistant" : "user";
            appendSegment(category, compactSingleLineLabel(txt, `${role}[${i}]`), estimatePayloadNodeTokens(block).tokens, block.cache_control, txt || block);
          }
        }
      }

      if (Array.isArray(msg.tool_calls)) {
        appendSegment("assistant", `tool_calls[${i}] (${msg.tool_calls.length})`, estimatePayloadNodeTokens(msg.tool_calls).tokens, undefined, msg.tool_calls);
      }
    }
  }

  // Automatic top-level Anthropic cache control sits at the end of the static prefix.
  if (isPlainRecord(payload.cache_control)) {
    explicitBreakpoints += 1;
    breakpointRanksInOrder.push(payload.cache_control.ttl === "1h" ? 2 : 1);
  }

  const usedTokens = segments.reduce((acc, seg) => acc + seg.tokens, 0);
  if (wireFormat === "anthropic-messages") {
    if (isPlainRecord(payload.cache_control)) {
      const prefixTailIdx = Math.max(0, segments.length - 1);
      for (let i = 0; i <= prefixTailIdx && i < segments.length; i += 1) {
        segments[i]!.cached = true;
      }
    } else {
      let lastBpIdx = -1;
      for (let i = 0; i < segments.length; i += 1) {
        if (segments[i]!.hasExplicitBreakpoint) lastBpIdx = i;
      }
      if (lastBpIdx >= 0) {
        for (let i = 0; i <= lastBpIdx; i += 1) segments[i]!.cached = true;
      } else if (usedTokens >= MIN_CACHE_PREFIX_TOKENS) {
        warnings.add("missing_anthropic_cache_breakpoints");
      }
    }
    for (let i = 1; i < breakpointRanksInOrder.length; i += 1) {
      if (breakpointRanksInOrder[i]! > breakpointRanksInOrder[i - 1]!) {
        warnings.add("ttl_ordering_hazard");
        break;
      }
    }
  } else if (wireFormat === "openai-responses" || wireFormat === "openai-chat") {
    if (usedTokens >= MIN_CACHE_PREFIX_TOKENS && segments.length > 0) {
      const prefixCount = segments.length > 1 ? segments.length - 1 : 1;
      let prefixTokens = 0;
      for (let i = 0; i < prefixCount; i += 1) {
        prefixTokens += segments[i]!.tokens;
      }
      if (prefixTokens >= MIN_CACHE_PREFIX_TOKENS && !warnings.has("volatile_iso_timestamp_in_system")) {
        for (let i = 0; i < prefixCount; i += 1) segments[i]!.cached = true;
      }
    }
  }

  const categoryTotals = new Map<ContextCategoryId, { tokens: number; cachedTokens: number; count: number }>();
  for (const id of CONTEXT_CATEGORIES) {
    categoryTotals.set(id, { tokens: 0, cachedTokens: 0, count: 0 });
  }
  for (const seg of segments) {
    const bucket = categoryTotals.get(seg.category)!;
    bucket.tokens += seg.tokens;
    if (seg.cached) bucket.cachedTokens += seg.tokens;
    bucket.count += 1;
  }

  const schemaTokens = (categoryTotals.get("tools")?.tokens ?? 0) + (categoryTotals.get("mcp")?.tokens ?? 0);
  if (usedTokens >= 2_000 && schemaTokens / usedTokens >= TOOL_HEAVY_RATIO_THRESHOLD) {
    warnings.add("tool_schema_heavy");
  }

  const categories: ContextCategorySummary[] = CONTEXT_CATEGORIES.map(id => {
    const bucket = categoryTotals.get(id)!;
    return {
      id,
      tokens: bucket.tokens,
      cachedTokens: bucket.cachedTokens,
      itemCount: bucket.count,
      shareOfUsed: usedTokens > 0 ? bucket.tokens / usedTokens : 0,
      shareOfWindow: contextWindowTokens > 0 ? Math.min(1, bucket.tokens / contextWindowTokens) : 0,
    };
  });

  const denom = Math.max(contextWindowTokens, usedTokens, 1);
  const occupiedWindowCells = usedTokens <= 0
    ? 0
    : Math.min(CONTEXT_GRID_CELLS, Math.max(1, Math.round((usedTokens / denom) * CONTEXT_GRID_CELLS)));

  const cells = mapSegmentsToGrid(segments, usedTokens, occupiedWindowCells);
  const cellsFit = mapSegmentsToGrid(segments, usedTokens, usedTokens > 0 ? CONTEXT_GRID_CELLS : 0);

  const cacheablePrefixTokens = segments.reduce((sum, seg) => sum + (seg.cached ? seg.tokens : 0), 0);
  const uncachedActiveTokens = Math.max(0, usedTokens - cacheablePrefixTokens);
  const freeTokens = Math.max(0, contextWindowTokens - usedTokens);

  const projectEntry = (seg: AnalyzedSegment): ContextEntryItem => ({
    id: seg.id,
    category: seg.category,
    label: seg.label,
    tokens: seg.tokens,
    shareOfUsed: usedTokens > 0 ? seg.tokens / usedTokens : 0,
    cached: seg.cached,
    ...(seg.preview !== undefined ? { preview: seg.preview } : {}),
    ...(seg.previewTruncated ? { previewTruncated: true } : {}),
  });

  const entries = segments.slice(0, 128).map(projectEntry);
  const topEntries = [...segments].sort((a, b) => b.tokens - a.tokens).slice(0, 20).map(projectEntry);

  const hasPromptCacheKey = typeof payload.prompt_cache_key === "string" && payload.prompt_cache_key.trim().length > 0;
  const promptCacheRetention = typeof payload.prompt_cache_retention === "string" ? payload.prompt_cache_retention : null;
  const inferredWriteTtl: "5m" | "1h" =
    options?.writeTtl
    ?? ((segments.some(seg => seg.cached && seg.ttlRank === 2)
      || (isPlainRecord(payload.cache_control) && payload.cache_control.ttl === "1h"))
      ? "1h"
      : "5m");

  const resolvedRates = options?.rates ?? (options?.autoResolveRates ? resolveDefaultPromptCacheRates(model) : undefined);
  const breakeven = resolvedRates && cacheablePrefixTokens > 0
    ? evaluatePromptCacheBreakeven({
        prefixTokens: cacheablePrefixTokens,
        rates: resolvedRates,
        writeTtl: inferredWriteTtl,
      })
    : undefined;

  return {
    ok: true,
    model,
    contextWindowTokens,
    usedTokens,
    freeTokens,
    utilizationRatio: Math.min(1, usedTokens / Math.max(1, contextWindowTokens)),
    categories,
    cells,
    cellsFit,
    topEntries,
    entries,
    cache: {
      wireFormat,
      explicitBreakpoints,
      cacheablePrefixTokens,
      uncachedActiveTokens,
      cacheablePrefixShare: usedTokens > 0 ? cacheablePrefixTokens / usedTokens : 0,
      hasPromptCacheKey,
      promptCacheRetention,
      warnings: [...warnings],
      ...(breakeven ? { breakeven } : {}),
    },
  };
}
