/**
 * Heuristic token-estimation sidecar.
 *
 * Some providers (notably kiro / CodeWhisperer) return no token usage in their stream, so Codex's
 * usage display and auto-compact (which read response.completed.usage) never engage. This module
 * provides a cheap, dependency-free char-based estimate to fill that gap.
 *
 * Grounding (web): 1 token ~= 4 chars for English prose; empirical model ratios are ~Claude 3.5,
 * ~GPT 3.6, ~Gemini 3.8 chars/token (within ~10%). Code / JSON / tool-args (the dominant Codex
 * traffic) pack MORE tokens per char, so a lower chars-per-token ratio is used for those models.
 * Over-counting fails safe (auto-compact fires earlier); under-counting risks context overflow.
 *
 * ## Why the estimate is segmented by script rather than a single divisor
 *
 * A single chars-per-token divisor cannot describe mixed text. Latin prose and code run near
 * 3.2 chars/token; Hangul and Han run near 1.2-1.5, because a Latin-trained BPE spends a token
 * on roughly every CJK character. That is a ~2.5x spread inside one blob, and essentially all
 * real agent traffic is mixed: English code and JSON framing with Korean prose threaded through
 * it.
 *
 * The earlier model divided the whole blob by one ratio and then clamped to a denser ratio only
 * when a SAMPLED CJK share crossed 30%. Two failures followed from that shape. The clamp was a
 * cliff: 29% CJK counted at the sparse ratio, 31% at the dense one, and the band where real
 * traffic actually sits (roughly 1-30% CJK) never triggered it at all. And the sampler read
 * every stride-th character on long blobs, so the share it measured was noisy — a payload of
 * fixed-width records could sample as 100% CJK while being 1.6% CJK, a case still documented in
 * `server/responses/input-admission.ts`.
 *
 * Counting the two scripts separately and adding them removes both problems at once. There is no
 * threshold to sit beside, no sampling error, and the result is continuous in the CJK share, so a
 * blob that gains one Korean character gains a fraction of a token instead of jumping a ratio.
 */

/** Generic English-prose fallback ratio (chars per token). */
const DEFAULT_CHARS_PER_TOKEN = 4;

/**
 * Kiro routes code/JSON-heavy agent traffic: diffs, file paths, tool arguments, identifiers.
 * That material tokenizes markedly denser than the "4 chars per token" English-prose rule.
 *
 * Measured two independent ways, which agree. Recorded conversations pair exact text with the
 * provider's authoritative input-token count; over 5,799 pure-Latin samples that aggregates to
 * 2.80 chars/token. Separately, recorded Kiro request bodies charge ~2.43 bytes per token, and
 * those bodies run ~1.12 bytes per counted character of JSON escaping and framing, which implies
 * ~2.17 chars/token at the wire.
 *
 * 2.8 takes the conservative end of that pair. All kiro models are text LLMs, so one Latin ratio
 * applies to the whole family.
 *
 * Applied ONLY to `kiro/`-prefixed ids. The measurement is Kiro's charge for Kiro's payload
 * shape, and the id families below (`claude`, `deepseek`, `qwen`, ...) are also routed by
 * Cursor and Anthropic direct, whose consumers read this same helper to size
 * admission ceilings, `count_tokens` answers, and overflow-vs-429 classification. Widening a
 * Kiro-derived constant to those callers would retune three unrelated subsystems from evidence
 * that says nothing about them.
 */
const KIRO_CHARS_PER_TOKEN = 2.8;

/**
 * Ratio for the model families Kiro shares with other providers, when NOT routed through Kiro.
 *
 * These are code-heavy agent models, so 3.5 remains right for them; it is the value every
 * non-Kiro consumer of this helper was calibrated against.
 */
const AGENT_MODEL_CHARS_PER_TOKEN = 3.5;

const AGENT_MODEL_PREFIXES = ["kiro", "claude", "deepseek", "minimax", "glm", "qwen"];

/**
 * Model-aware chars-per-token ratio for LATIN text. Unknown models fall back to the generic
 * English ratio.
 *
 * This is the sparse-script ratio only. It stays exported, and keeps returning a single number,
 * because callers and tests use it to compare model families; the CJK component is applied by
 * `estimateTokens` per character rather than by rewriting this ratio.
 */
export function charsPerToken(modelId?: string): number {
  if (!modelId) return DEFAULT_CHARS_PER_TOKEN;
  const id = modelId.toLowerCase();
  // `estimateKiroTokens` always prefixes `kiro/`, so the Kiro-measured ratio reaches Kiro traffic
  // and only Kiro traffic.
  if (id.startsWith("kiro")) return KIRO_CHARS_PER_TOKEN;
  if (AGENT_MODEL_PREFIXES.some(p => id.startsWith(p))) return AGENT_MODEL_CHARS_PER_TOKEN;
  return DEFAULT_CHARS_PER_TOKEN;
}

/**
 * Chars per token for CJK text, applied to the CJK characters alone.
 *
 * Solved from the same recorded ground truth: holding the Latin ratio fixed and attributing the
 * remainder of CJK-heavy samples to their Hangul/Han characters gives ~1.50 chars/token. A Korean
 * character therefore costs roughly TWICE what a Latin character does, which is precisely what a
 * single blended divisor cannot express.
 */
const CJK_CHARS_PER_TOKEN = 1.5;
const DENSE_SCRIPT_CHARS_PER_TOKEN = 1.5;
const MEDIUM_SCRIPT_CHARS_PER_TOKEN = 2.0;

const BMP_MEDIUM = 1;
const BMP_DENSE_NON_CJK = 2;
const BMP_DENSE_CJK = 3;

// WHY: 2-bit packed 16 KiB lookup table for all 65,536 BMP code units (0=sparse, 1=medium, 2=dense non-CJK, 3=dense CJK) replaces 21 range branches per char.
const BMP_SCRIPT_TABLE = /* @__PURE__ */ (() => {
  const table = new Uint32Array(4096);
  const fillRange = (start: number, end: number, cls: number) => {
    for (let c = start; c <= end; c += 1) {
      const shift = (c & 15) << 1;
      table[c >>> 4] = (table[c >>> 4]! & ~(3 << shift)) | (cls << shift);
    }
  };
  // Medium multilingual: Greek, Cyrillic, Armenian, Hebrew, Arabic, Syriac, Thaana, NKo, Samaritan, Mandaic,
  // Georgian, Ethiopic, Cyrillic/Georgian Extended, Hebrew/Arabic Presentation Forms.
  fillRange(0x0370, 0x08ff, BMP_MEDIUM);
  fillRange(0x10a0, 0x10ff, BMP_MEDIUM);
  fillRange(0x1200, 0x137f, BMP_MEDIUM);
  fillRange(0x1c80, 0x1cbf, BMP_MEDIUM);
  fillRange(0x2de0, 0x2dff, BMP_MEDIUM);
  fillRange(0xa640, 0xa69f, BMP_MEDIUM);
  fillRange(0xfb1d, 0xfdff, BMP_MEDIUM);
  fillRange(0xfe70, 0xfeff, BMP_MEDIUM);
  // Dense non-CJK: Indic / Tibetan / Thai / Lao / Myanmar / Khmer + non-Han BMP emoji/pictographs.
  fillRange(0x0900, 0x109f, BMP_DENSE_NON_CJK);
  fillRange(0x1780, 0x17ff, BMP_DENSE_NON_CJK);
  fillRange(0x231a, 0x231b, BMP_DENSE_NON_CJK);
  fillRange(0x23e9, 0x23fa, BMP_DENSE_NON_CJK);
  fillRange(0x2600, 0x27bf, BMP_DENSE_NON_CJK);
  fillRange(0x2b50, 0x2b50, BMP_DENSE_NON_CJK);
  fillRange(0x2b55, 0x2b55, BMP_DENSE_NON_CJK);
  // Dense CJK: Hangul jamo/syllables, Hiragana/Katakana, CJK Extension A, CJK Unified Ideographs.
  fillRange(0x1100, 0x11ff, BMP_DENSE_CJK);
  fillRange(0x3040, 0x30ff, BMP_DENSE_CJK);
  fillRange(0x3130, 0x318f, BMP_DENSE_CJK);
  fillRange(0x3400, 0x4dbf, BMP_DENSE_CJK);
  fillRange(0x4e00, 0x9fff, BMP_DENSE_CJK);
  fillRange(0xac00, 0xd7a3, BMP_DENSE_CJK);
  return table;
})();

function isAstralHanCodePoint(cp: number): boolean {
  return (
    (cp >= 0x20000 && cp <= 0x2a6df)
    || (cp >= 0x2a700 && cp <= 0x2ee5d)
    || (cp >= 0x2f800 && cp <= 0x2fa1d)
    || (cp >= 0x30000 && cp <= 0x33479)
    || cp === 0x16fe2
    || cp === 0x16fe3
    || (cp >= 0x16ff0 && cp <= 0x16ff6)
  );
}

function isAstralEmojiCodePoint(cp: number): boolean {
  return cp >= 0x1f000 && cp <= 0x1faff;
}

/**
 * Count CJK characters exactly, in one pass, with no allocation and no regex object per char.
 *
 * Ranges: Hangul syllables and jamo, BMP CJK ideographs, hiragana/katakana, and astral Han.
 * Surrogate pairs (rare CJK extensions beyond the BMP) are counted as their two code units,
 * which slightly over-counts them — again the safe direction.
 */
export function countCjk(text: string): number {
  let cjk = 0;
  const len = text.length;
  for (let i = 0; i < len; i += 1) {
    const c = text.charCodeAt(i);
    if (c < 0x1100) continue;
    if (c >= 0xd800 && c <= 0xdbff) {
      if (i + 1 < len) {
        const lo = text.charCodeAt(i + 1);
        if (lo >= 0xdc00 && lo <= 0xdfff) {
          const cp = 0x10000 + (((c - 0xd800) << 10) | (lo - 0xdc00));
          i += 1;
          if (isAstralHanCodePoint(cp)) cjk += 2;
        }
      }
      continue;
    }
    if (((BMP_SCRIPT_TABLE[c >>> 4]! >>> ((c & 15) << 1)) & 3) === BMP_DENSE_CJK) {
      cjk += 1;
    }
  }
  return cjk;
}

/**
 * Cap an estimated token count at a model's context window.
 *
 * A request the provider answered cannot have exceeded the window, so the estimate is never
 * allowed to claim it did: the estimate only ever substitutes a reported-zero (or missing)
 * input count, and a value above the window would be provably false. Positive or missing
 * reported counts are never rewritten here — this bounds the heuristic estimate itself.
 * Non-positive or non-integer windows (unknown model) leave the estimate untouched.
 */
export function capEstimateAtContextWindow(estimate: number, contextWindow: number | undefined): number {
  return typeof contextWindow === "number" && Number.isInteger(contextWindow) && contextWindow > 0
    ? Math.min(estimate, contextWindow)
    : estimate;
}

/**
 * Estimate the token count of a text blob. Pure and deterministic.
 * Returns 0 for empty/whitespace-free-empty input; otherwise ceil(length / ratio), min 1.
 * When `contextWindow` is a positive integer the estimate is capped at it: a request the
 * provider answered cannot have exceeded the window, so the estimate must not claim it did.
 */
export function estimateTokens(text: string, modelId?: string, contextWindow?: number): number {
  if (!text) return 0;
  const len = text.length;
  if (len === 0) return 0;

  let dense = 0;
  let medium = 0;
  for (let i = 0; i < len; i += 1) {
    const c = text.charCodeAt(i);
    if (c < 0x0370) continue;
    if (c >= 0xd800 && c <= 0xdbff) {
      if (i + 1 < len) {
        const lo = text.charCodeAt(i + 1);
        if (lo >= 0xdc00 && lo <= 0xdfff) {
          const cp = 0x10000 + (((c - 0xd800) << 10) | (lo - 0xdc00));
          i += 1;
          if (isAstralHanCodePoint(cp) || isAstralEmojiCodePoint(cp)) dense += 2;
        }
      }
      continue;
    }
    const cls = (BMP_SCRIPT_TABLE[c >>> 4]! >>> ((c & 15) << 1)) & 3;
    if (cls >= BMP_DENSE_NON_CJK) dense += 1;
    else if (cls === BMP_MEDIUM) medium += 1;
  }

  const sparse = len - dense - medium;
  const latinRatio = charsPerToken(modelId);
  const estimate = dense === 0 && medium === 0
    ? Math.ceil(len / latinRatio)
    : Math.ceil(sparse / latinRatio + dense / DENSE_SCRIPT_CHARS_PER_TOKEN + medium / MEDIUM_SCRIPT_CHARS_PER_TOKEN);
  return capEstimateAtContextWindow(Math.max(1, estimate), contextWindow);
}

/**
 * Estimate tokens from already-counted script buckets without materializing replacement text.
 * `latin` and `cjk` are non-negative integer character counts, as produced from a string.
 */
export function estimateTokensFromCharacterCounts(
  latin: number,
  cjk: number,
  modelId?: string,
  contextWindow?: number,
): number {
  const len = latin + cjk;
  if (len === 0) return 0;
  const latinRatio = charsPerToken(modelId);
  // Continuous in the CJK share: no threshold, so one added Korean character moves the estimate
  // by a fraction of a token instead of switching the whole blob to a different divisor.
  const estimate = cjk === 0
    ? Math.ceil(len / latinRatio)
    : Math.ceil(latin / latinRatio + cjk / CJK_CHARS_PER_TOKEN);
  return capEstimateAtContextWindow(Math.max(1, estimate), contextWindow);
}
