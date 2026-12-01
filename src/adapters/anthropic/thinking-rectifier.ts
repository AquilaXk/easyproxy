import { claudeFamilyVersion, usesAdaptiveThinking } from "../anthropic-model-contract";
import { ANTHROPIC_MODEL_MAX_OUTPUT_TOKENS } from "../../providers/registry/model-seeds";
import type { EpxProviderConfig } from "../../types";

type Rec = Record<string, unknown>;

export const MIN_ANTHROPIC_THINKING_BUDGET = 1024;
export const MAX_ANTHROPIC_THINKING_BUDGET = 32_000;
export const DEFAULT_ANTHROPIC_RECTIFIED_MAX_TOKENS = 64_000;
export const MIN_ANTHROPIC_MAX_TOKENS_FOR_MAX_BUDGET = MAX_ANTHROPIC_THINKING_BUDGET + 1;
export const DEFAULT_ANTHROPIC_BUDGET_OUTPUT_HEADROOM = 8_192;

const MAX_ERROR_SCAN_CHARS = 8_192;
const NON_BUDGET_THINKING_MODES = new Set(["adaptive", "disabled", "between_tools"]);

export interface RectifyAnthropicThinkingBudgetOptions {
  modelId?: string | null;
  modelMaxOutputTokens?: number | null;
  minBudget?: number;
  enforceBudgetHeadroom?: boolean;
}

export interface RectifyAnthropicThinkingBudgetResult<T extends Rec = Rec> {
  body: T;
  applied: boolean;
}

function asPlainRecord(value: unknown): Rec | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Rec)
    : undefined;
}

function positiveFiniteInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  const truncated = Math.trunc(value);
  return truncated > 0 ? truncated : undefined;
}

function normalizedModelKey(modelId: string): string {
  const trimmed = modelId.trim().toLowerCase();
  const slash = trimmed.lastIndexOf("/");
  return slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
}

function intrinsicClaudeHardCeiling(modelId: string): number | undefined {
  const slug = normalizedModelKey(modelId);
  if (slug.startsWith("claude-3-7-sonnet")) return 64_000;
  if (slug.startsWith("claude-3-5-")) return 8_192;
  if (slug.startsWith("claude-3-")) return 4_096;

  const family = claudeFamilyVersion(slug);
  if (family?.family === "opus" && family.major === 4 && family.minor <= 1) {
    return 32_000;
  }

  if (Object.hasOwn(ANTHROPIC_MODEL_MAX_OUTPUT_TOKENS, slug)) {
    return ANTHROPIC_MODEL_MAX_OUTPUT_TOKENS[slug];
  }
  return undefined;
}

/**
 * Classifies Anthropic HTTP 400 validation bodies caused by manual Extended Thinking constraints
 * (`thinking.budget_tokens >= 1024` and `max_tokens > thinking.budget_tokens`).
 */
export function shouldRectifyAnthropicThinkingBudgetError(errorText?: string | null): boolean {
  if (typeof errorText !== "string" || errorText.length === 0) return false;
  const bounded = (errorText.length > MAX_ERROR_SCAN_CHARS
    ? errorText.slice(0, MAX_ERROR_SCAN_CHARS)
    : errorText).toLowerCase();

  const mentionsBudget = bounded.includes("budget_tokens");
  const mentionsThinking = bounded.includes("thinking");
  const mentionsMaxTokens = bounded.includes("max_tokens");

  if (!mentionsThinking && !mentionsBudget) return false;

  if (mentionsBudget) {
    if (
      bounded.includes("1024")
      || bounded.includes("max_tokens")
      || bounded.includes("greater than")
      || bounded.includes("must be at least")
      || bounded.includes("minimum")
      || bounded.includes("too small")
      || bounded.includes("must be positive")
    ) {
      return true;
    }
  }

  if (mentionsMaxTokens && mentionsThinking) {
    if (
      bounded.includes("greater than")
      || bounded.includes("exceed")
      || bounded.includes("less than")
      || bounded.includes("budget")
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Resolves the effective synchronous output token ceiling for an Anthropic model, honoring
 * explicit per-model config overrides while respecting hard per-family Anthropic API caps.
 */
export function resolveAnthropicThinkingModelMaxOutputTokens(
  modelId?: string | null,
  provider?: Pick<EpxProviderConfig, "defaultMaxOutputTokens" | "modelMaxOutputTokens">,
): number {
  const normalizedSlug = typeof modelId === "string" ? normalizedModelKey(modelId) : "";

  if (provider?.modelMaxOutputTokens && typeof modelId === "string") {
    const exact = positiveFiniteInt(provider.modelMaxOutputTokens[modelId]);
    if (exact !== undefined) return exact;

    const bySlug = positiveFiniteInt(provider.modelMaxOutputTokens[normalizedSlug]);
    if (bySlug !== undefined) return bySlug;

    for (const [key, cap] of Object.entries(provider.modelMaxOutputTokens)) {
      if (normalizedModelKey(key) === normalizedSlug) {
        const parsed = positiveFiniteInt(cap);
        if (parsed !== undefined) return parsed;
      }
    }
  }

  const physicalCeiling = normalizedSlug ? intrinsicClaudeHardCeiling(normalizedSlug) : undefined;
  const providerDefault = positiveFiniteInt(provider?.defaultMaxOutputTokens);

  if (physicalCeiling !== undefined) {
    return providerDefault !== undefined ? Math.min(physicalCeiling, providerDefault) : physicalCeiling;
  }
  return providerDefault ?? DEFAULT_ANTHROPIC_RECTIFIED_MAX_TOKENS;
}

function resolveEffectiveModelId(body: Rec, optionModelId?: string | null): string | undefined {
  if (typeof optionModelId === "string" && optionModelId.trim().length > 0) {
    return optionModelId.trim();
  }
  if (typeof body.model === "string" && body.model.trim().length > 0) {
    return body.model.trim();
  }
  return undefined;
}

function resolveEffectiveCeiling(
  body: Rec,
  options?: Pick<RectifyAnthropicThinkingBudgetOptions, "modelId" | "modelMaxOutputTokens">,
): number {
  const explicit = positiveFiniteInt(options?.modelMaxOutputTokens);
  if (explicit !== undefined) return explicit;
  return resolveAnthropicThinkingModelMaxOutputTokens(resolveEffectiveModelId(body, options?.modelId));
}

function isThinkingEligibleForBudgetRectification(body: Rec, effectiveModel?: string): {
  eligible: boolean;
  thinkingObj?: Rec;
} {
  if (effectiveModel && usesAdaptiveThinking(effectiveModel)) {
    return { eligible: false };
  }
  const thinkingObj = asPlainRecord(body.thinking);
  if (thinkingObj) {
    const mode = typeof thinkingObj.type === "string" ? thinkingObj.type.trim().toLowerCase() : "";
    if (mode.length > 0 && NON_BUDGET_THINKING_MODES.has(mode)) {
      return { eligible: false, thinkingObj };
    }
  }
  return { eligible: true, thinkingObj };
}

/**
 * Normalizes pre-flight Extended Thinking payloads to satisfy Anthropic Messages constraints:
 * `budget_tokens >= 1024` (when manual thinking is active) and `max_tokens > budget_tokens` within
 * the model's synchronous output ceiling.
 */
export function rectifyAnthropicThinkingBudgetPreRequest<T extends Rec>(
  body: T,
  options: RectifyAnthropicThinkingBudgetOptions = {},
): RectifyAnthropicThinkingBudgetResult<T> {
  const effectiveModel = resolveEffectiveModelId(body, options.modelId);
  const { eligible, thinkingObj } = isThinkingEligibleForBudgetRectification(body, effectiveModel);
  if (!eligible || !thinkingObj) {
    return { body, applied: false };
  }

  const thinkingType = typeof thinkingObj.type === "string" ? thinkingObj.type.trim().toLowerCase() : "";
  const hasExplicitBudget = thinkingObj.budget_tokens !== undefined;
  if (thinkingType !== "enabled" && !hasExplicitBudget) {
    return { body, applied: false };
  }

  const ceiling = Math.max(2, resolveEffectiveCeiling(body, options));
  const minBudget = Math.max(
    1,
    Math.min(
      positiveFiniteInt(options.minBudget) ?? MIN_ANTHROPIC_THINKING_BUDGET,
      ceiling - 1,
    ),
  );
  const rawBudget = typeof thinkingObj.budget_tokens === "number" && Number.isFinite(thinkingObj.budget_tokens)
    ? Math.trunc(thinkingObj.budget_tokens)
    : undefined;
  const rawMaxTokens = positiveFiniteInt(body.max_tokens);

  let nextBudget = rawBudget !== undefined ? rawBudget : minBudget;
  let changed = rawBudget === undefined;

  if (nextBudget < minBudget) {
    nextBudget = minBudget;
    changed = true;
  }
  if (nextBudget >= ceiling) {
    nextBudget = Math.max(minBudget, ceiling - 1);
    changed = true;
  }

  let nextMaxTokens = rawMaxTokens;
  const needsMaxTokensRepair = options.enforceBudgetHeadroom !== false
    && (rawMaxTokens === undefined || rawMaxTokens <= nextBudget || rawMaxTokens > ceiling);

  if (needsMaxTokensRepair) {
    const desiredMax = Math.min(ceiling, nextBudget + DEFAULT_ANTHROPIC_BUDGET_OUTPUT_HEADROOM);
    const boundedMax = Math.max(nextBudget + 1, desiredMax);
    const clampedMax = Math.min(ceiling, boundedMax);
    if (clampedMax !== rawMaxTokens) {
      nextMaxTokens = clampedMax;
      changed = true;
    }
  }

  if (!changed) {
    return { body, applied: false };
  }

  const nextThinking: Rec = {
    ...thinkingObj,
    type: thinkingType || "enabled",
    budget_tokens: nextBudget,
  };
  const nextBody: Rec = {
    ...body,
    thinking: nextThinking,
  };
  if (nextMaxTokens !== undefined) {
    nextBody.max_tokens = nextMaxTokens;
  }
  return { body: nextBody as T, applied: true };
}

/**
 * Builds a single-step recovery payload after an Anthropic HTTP 400 Extended Thinking budget error,
 * elevating `budget_tokens` up to `MAX_ANTHROPIC_THINKING_BUDGET` (bounded strictly below the model
 * output cap) and ensuring `max_tokens > budget_tokens`.
 */
export function rectifyAnthropicThinkingBudgetOnError<T extends Rec>(
  body: T,
  options: Pick<RectifyAnthropicThinkingBudgetOptions, "modelId" | "modelMaxOutputTokens"> = {},
): RectifyAnthropicThinkingBudgetResult<T> {
  const effectiveModel = resolveEffectiveModelId(body, options.modelId);
  const { eligible, thinkingObj } = isThinkingEligibleForBudgetRectification(body, effectiveModel);
  if (!eligible) {
    return { body, applied: false };
  }

  const ceiling = Math.max(2, resolveEffectiveCeiling(body, options));
  const targetBudget = Math.max(1, Math.min(MAX_ANTHROPIC_THINKING_BUDGET, ceiling - 1));
  const existingMax = positiveFiniteInt(body.max_tokens);
  const targetMaxTokens = Math.min(
    ceiling,
    Math.max(existingMax ?? 0, DEFAULT_ANTHROPIC_RECTIFIED_MAX_TOKENS, targetBudget + 1),
  );

  const existingBudget = thinkingObj && typeof thinkingObj.budget_tokens === "number" && Number.isFinite(thinkingObj.budget_tokens)
    ? Math.trunc(thinkingObj.budget_tokens)
    : undefined;
  const existingType = thinkingObj && typeof thinkingObj.type === "string"
    ? thinkingObj.type.trim().toLowerCase()
    : "";

  if (
    existingType === "enabled"
    && existingBudget === targetBudget
    && existingMax === targetMaxTokens
  ) {
    return { body, applied: false };
  }

  const nextBody: Rec = {
    ...body,
    max_tokens: targetMaxTokens,
    thinking: {
      ...(thinkingObj ?? {}),
      type: "enabled",
      budget_tokens: targetBudget,
    },
  };
  return { body: nextBody as T, applied: true };
}
