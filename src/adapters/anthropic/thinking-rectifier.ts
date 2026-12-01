import { claudeFamilyVersion, usesAdaptiveThinking } from "../anthropic-model-contract";
import { ANTHROPIC_MODEL_MAX_OUTPUT_TOKENS } from "../../providers/registry/model-seeds";
import { modelRecordValue } from "../../reasoning-effort";
import type { EpxProviderConfig } from "../../types";

export const MIN_ANTHROPIC_THINKING_BUDGET = 1024;
export const MAX_ANTHROPIC_THINKING_BUDGET = 32_000;
export const DEFAULT_ANTHROPIC_RECTIFIED_MAX_TOKENS = 64_000;
export const MIN_ANTHROPIC_MAX_TOKENS_FOR_MAX_BUDGET = MAX_ANTHROPIC_THINKING_BUDGET + 1;
export const DEFAULT_ANTHROPIC_BUDGET_OUTPUT_HEADROOM = 8_192;

const MIN_VALID_OUTPUT_CEILING = MIN_ANTHROPIC_THINKING_BUDGET + 2;
const MAX_ERROR_SCAN_CHARS = 8_192;
const INELIGIBLE_THINKING_MODES = new Set(["adaptive", "disabled", "between_tools"]);

type Rec = Record<string, unknown>;

export interface RectifyAnthropicThinkingBudgetOptions {
  modelId?: string | null;
  modelMaxOutputTokens?: number | null;
  rectifyMaxTokensMismatch?: boolean;
  outputHeadroom?: number;
}

export interface RectifyAnthropicThinkingBudgetResult<T extends Rec = Rec> {
  body: T;
  applied: boolean;
}

function asPlainObject(value: unknown): Rec | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Rec)
    : undefined;
}

function validOutputCeiling(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  const truncated = Math.trunc(value);
  return truncated >= MIN_VALID_OUTPUT_CEILING ? truncated : undefined;
}

function canonicalClaudeModelSlug(modelId: string): string {
  const lower = modelId.trim().toLowerCase();
  const slashIdx = lower.lastIndexOf("/");
  const bare = slashIdx >= 0 ? lower.slice(slashIdx + 1) : lower;
  const atIdx = bare.indexOf("@");
  const bracketIdx = bare.indexOf("[");
  let end = bare.length;
  if (atIdx >= 0 && atIdx < end) end = atIdx;
  if (bracketIdx >= 0 && bracketIdx < end) end = bracketIdx;
  return bare.slice(0, end).trim();
}

function lookupIntrinsicClaudeCap(slug: string): number | undefined {
  if (!slug) return undefined;
  const parsed = claudeFamilyVersion(slug);
  if (parsed?.family === "opus" && parsed.major === 4 && parsed.minor <= 1) {
    return 32_000;
  }
  if (
    slug.startsWith("claude-3-7-sonnet")
    || slug.startsWith("claude-3.7-sonnet")
  ) {
    return 64_000;
  }
  if (
    slug.startsWith("claude-3-5-sonnet")
    || slug.startsWith("claude-3.5-sonnet")
    || slug.startsWith("claude-3-5-haiku")
    || slug.startsWith("claude-3.5-haiku")
  ) {
    return 8_192;
  }
  if (
    slug.startsWith("claude-3-opus")
    || slug.startsWith("claude-3-sonnet")
    || slug.startsWith("claude-3-haiku")
  ) {
    return 4_096;
  }
  if (Object.hasOwn(ANTHROPIC_MODEL_MAX_OUTPUT_TOKENS, slug)) {
    return validOutputCeiling(ANTHROPIC_MODEL_MAX_OUTPUT_TOKENS[slug]);
  }
  return undefined;
}

function selectTargetModelId(body: Rec, optionModelId?: string | null): string | undefined {
  if (typeof optionModelId === "string" && optionModelId.trim().length > 0) {
    return optionModelId.trim();
  }
  if (typeof body.model === "string" && body.model.trim().length > 0) {
    return body.model.trim();
  }
  return undefined;
}

function hasIncompatibleThinkingState(body: Rec, modelId?: string): boolean {
  if (modelId && usesAdaptiveThinking(modelId)) {
    return true;
  }
  const thinking = asPlainObject(body.thinking);
  if (!thinking) return false;
  const mode = typeof thinking.type === "string" ? thinking.type.trim().toLowerCase() : "";
  return INELIGIBLE_THINKING_MODES.has(mode);
}

/**
 * Classifies Anthropic HTTP 400 validation messages triggered by Extended Thinking budget
 * constraints (`budget_tokens >= 1024` or `max_tokens > budget_tokens`).
 */
export function shouldRectifyAnthropicThinkingBudgetError(errorText?: string | null): boolean {
  if (typeof errorText !== "string" || errorText.length === 0) return false;
  const text = (errorText.length > MAX_ERROR_SCAN_CHARS
    ? errorText.slice(0, MAX_ERROR_SCAN_CHARS)
    : errorText).toLowerCase();

  if (!text.includes("thinking")) return false;
  const mentionsBudgetField = text.includes("budget_tokens") || text.includes("budget tokens");
  if (!mentionsBudgetField) return false;

  if (
    text.includes("1024")
    && (
      text.includes(">= 1024")
      || text.includes("greater than or equal to 1024")
      || text.includes("at least 1024")
      || text.includes("input should be")
    )
  ) {
    return true;
  }

  if (
    text.includes("max_tokens")
    && (
      text.includes("max_tokens must be greater than")
      || text.includes("must be less than max_tokens")
      || text.includes("less than or equal to")
      || text.includes("must be greater than thinking")
    )
  ) {
    return true;
  }

  return false;
}

/**
 * Resolves the safe output token ceiling for a Claude model during Extended Thinking rectification,
 * honoring explicit per-model overrides while respecting hardware/API family caps.
 */
export function resolveAnthropicThinkingModelMaxOutputTokens(
  modelId?: string | null,
  provider?: Pick<EpxProviderConfig, "defaultMaxOutputTokens" | "modelMaxOutputTokens">,
): number {
  const trimmed = typeof modelId === "string" ? modelId.trim() : "";
  const slug = trimmed ? canonicalClaudeModelSlug(trimmed) : "";

  if (provider?.modelMaxOutputTokens && trimmed) {
    const direct = modelRecordValue(provider.modelMaxOutputTokens, trimmed)
      ?? (slug ? modelRecordValue(provider.modelMaxOutputTokens, slug) : undefined);
    const validDirect = validOutputCeiling(direct);
    if (validDirect !== undefined) return validDirect;
  }

  const providerCap = validOutputCeiling(provider?.defaultMaxOutputTokens);
  const intrinsicCap = lookupIntrinsicClaudeCap(slug);

  if (intrinsicCap !== undefined) {
    return providerCap !== undefined ? Math.min(intrinsicCap, providerCap) : intrinsicCap;
  }
  return providerCap ?? DEFAULT_ANTHROPIC_RECTIFIED_MAX_TOKENS;
}

/**
 * Normalizes pre-flight Anthropic Extended Thinking payloads (`thinking.type === "enabled"`):
 * enforces `budget_tokens >= 1024` and `max_tokens > budget_tokens` within model output bounds,
 * while leaving adaptive, disabled, and between_tools configurations untouched.
 */
export function rectifyAnthropicThinkingBudgetPreRequest<T extends Rec>(
  body: T,
  options: RectifyAnthropicThinkingBudgetOptions = {},
): RectifyAnthropicThinkingBudgetResult<T> {
  const bodyObj = asPlainObject(body);
  if (!bodyObj) return { body, applied: false };

  const thinkingObj = asPlainObject(bodyObj.thinking);
  if (!thinkingObj || thinkingObj.type !== "enabled") {
    return { body, applied: false };
  }

  const targetModel = selectTargetModelId(bodyObj, options.modelId);
  if (hasIncompatibleThinkingState(bodyObj, targetModel)) {
    return { body, applied: false };
  }

  const ceiling = validOutputCeiling(options.modelMaxOutputTokens)
    ?? resolveAnthropicThinkingModelMaxOutputTokens(targetModel);

  const rawBudget = thinkingObj.budget_tokens;
  const parsedBudget = typeof rawBudget === "number" && Number.isFinite(rawBudget)
    ? Math.trunc(rawBudget)
    : undefined;
  let nextBudget = parsedBudget !== undefined && parsedBudget >= MIN_ANTHROPIC_THINKING_BUDGET
    ? parsedBudget
    : MIN_ANTHROPIC_THINKING_BUDGET;

  if (nextBudget >= ceiling) {
    nextBudget = Math.max(MIN_ANTHROPIC_THINKING_BUDGET, ceiling - 1);
  }

  const rawMax = bodyObj.max_tokens;
  const parsedMax = typeof rawMax === "number" && Number.isFinite(rawMax) && rawMax > 0
    ? Math.trunc(rawMax)
    : undefined;

  let nextMax = parsedMax;
  const repairMismatch = options.rectifyMaxTokensMismatch !== false;

  if (parsedMax !== undefined && parsedMax > ceiling) {
    nextMax = ceiling;
  }

  if (repairMismatch && (nextMax === undefined || nextMax <= nextBudget)) {
    const rawHeadroom = options.outputHeadroom;
    const headroom = typeof rawHeadroom === "number" && Number.isFinite(rawHeadroom) && rawHeadroom >= 1
      ? Math.trunc(rawHeadroom)
      : DEFAULT_ANTHROPIC_BUDGET_OUTPUT_HEADROOM;
    const targetMax = Math.max(nextBudget + headroom, MIN_ANTHROPIC_MAX_TOKENS_FOR_MAX_BUDGET);
    nextMax = Math.min(ceiling, targetMax);
    if (nextMax <= nextBudget) {
      nextBudget = Math.max(MIN_ANTHROPIC_THINKING_BUDGET, nextMax - 1);
      if (nextMax <= nextBudget) nextMax = nextBudget + 1;
    }
  }

  const budgetChanged = nextBudget !== rawBudget;
  const maxChanged = nextMax !== undefined && nextMax !== rawMax;
  if (!budgetChanged && !maxChanged) {
    return { body, applied: false };
  }

  const nextBody: Rec = {
    ...bodyObj,
    thinking: {
      ...thinkingObj,
      type: "enabled",
      budget_tokens: nextBudget,
    },
  };
  if (maxChanged && nextMax !== undefined) {
    nextBody.max_tokens = nextMax;
  }
  return { body: nextBody as T, applied: true };
}

/**
 * Produces a single-step HTTP 400 recovery payload raising `thinking.budget_tokens` up to
 * `MAX_ANTHROPIC_THINKING_BUDGET` (bounded strictly below model output cap) and lifting
 * `max_tokens` when missing or insufficient.
 */
export function rectifyAnthropicThinkingBudgetOnError<T extends Rec>(
  body: T,
  options: Pick<RectifyAnthropicThinkingBudgetOptions, "modelId" | "modelMaxOutputTokens"> = {},
): RectifyAnthropicThinkingBudgetResult<T> {
  const bodyObj = asPlainObject(body);
  if (!bodyObj) return { body, applied: false };

  const targetModel = selectTargetModelId(bodyObj, options.modelId);
  if (hasIncompatibleThinkingState(bodyObj, targetModel)) {
    return { body, applied: false };
  }

  const explicitCeiling = validOutputCeiling(options.modelMaxOutputTokens);
  const ceiling = explicitCeiling ?? resolveAnthropicThinkingModelMaxOutputTokens(targetModel);
  const clampExistingToCeiling = explicitCeiling !== undefined || ceiling !== DEFAULT_ANTHROPIC_RECTIFIED_MAX_TOKENS;

  const rawMax = bodyObj.max_tokens;
  const parsedMax = typeof rawMax === "number" && Number.isFinite(rawMax) && rawMax > 0
    ? Math.trunc(rawMax)
    : undefined;
  const boundedExistingMax = parsedMax !== undefined && clampExistingToCeiling
    ? Math.min(ceiling, parsedMax)
    : parsedMax;

  const minNeededMax = Math.min(ceiling, MIN_ANTHROPIC_MAX_TOKENS_FOR_MAX_BUDGET);
  const desiredMax = boundedExistingMax === undefined || boundedExistingMax < minNeededMax
    ? ceiling
    : boundedExistingMax;

  const targetBudget = Math.min(
    MAX_ANTHROPIC_THINKING_BUDGET,
    Math.max(MIN_ANTHROPIC_THINKING_BUDGET, desiredMax - 1),
  );
  const finalMax = desiredMax <= targetBudget ? targetBudget + 1 : desiredMax;

  const existingThinking = asPlainObject(bodyObj.thinking) ?? {};
  const thinkingChanged = existingThinking.type !== "enabled" || existingThinking.budget_tokens !== targetBudget;
  const maxChanged = rawMax !== finalMax;

  if (!thinkingChanged && !maxChanged) {
    return { body, applied: false };
  }

  const nextBody: Rec = {
    ...bodyObj,
    thinking: {
      ...existingThinking,
      type: "enabled",
      budget_tokens: targetBudget,
    },
    max_tokens: finalMax,
  };
  return { body: nextBody as T, applied: true };
}
