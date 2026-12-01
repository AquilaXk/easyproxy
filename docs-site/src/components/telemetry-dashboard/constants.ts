import type {
  HeatmapGrade,
  OutcomeClassId,
  TelemetryStatsRange,
  TokenBucketId,
} from "./types";

export const TELEMETRY_STATS_ENDPOINT = "https://telemetry.easyproxy.me/v1/stats";

export const TELEMETRY_RANGES: readonly TelemetryStatsRange[] = Object.freeze([
  "7d",
  "30d",
  "90d",
  "365d",
]);

export const TELEMETRY_RANGE_DAYS: Readonly<Record<TelemetryStatsRange, number>> =
  Object.freeze({
    "7d": 7,
    "30d": 30,
    "90d": 90,
    "365d": 365,
  });

export const DEFAULT_TELEMETRY_RANGE: TelemetryStatsRange = "30d";

export const NPM_PACKAGE_NAME = "easyproxy";
export const GITHUB_REPO_SLUG = "AquilaXk/easyproxy";
export const GITHUB_RELEASES_PER_PAGE = 100;
export const GITHUB_RELEASES_MAX_PAGES = 10;

export const NPM_DOWNLOADS_WEEKLY_URL =
  "https://api.npmjs.org/downloads/point/last-week/easyproxy";
export const NPM_DOWNLOADS_MONTHLY_URL =
  "https://api.npmjs.org/downloads/point/last-month/easyproxy";
export const NPM_DOWNLOADS_YEARLY_URL =
  "https://api.npmjs.org/downloads/point/last-year/easyproxy";
export const GITHUB_RELEASES_URL =
  `https://api.github.com/repos/${GITHUB_REPO_SLUG}/releases?per_page=${GITHUB_RELEASES_PER_PAGE}`;

export const TELEMETRY_GUIDE_PATH = "guides/telemetry/";

export const TOKEN_MIX_COLORS: Readonly<Record<TokenBucketId, string>> = Object.freeze({
  input: "#3b82f6",
  cacheRead: "#10b981",
  cacheWrite: "#f59e0b",
  output: "#0ea5e9",
  reasoning: "#8b5cf6",
});

export const TOKEN_BUCKET_ORDER: readonly TokenBucketId[] = Object.freeze([
  "input",
  "cacheRead",
  "cacheWrite",
  "output",
  "reasoning",
]);

export const OUTCOME_COLORS: Readonly<Record<OutcomeClassId, string>> = Object.freeze({
  completed: "#10b981",
  incomplete: "#f59e0b",
  aborted: "#6b7280",
  failed: "#ef4444",
});

export const HEATMAP_GRADE_COLORS: Readonly<{
  light: readonly [string, string, string, string, string];
  dark: readonly [string, string, string, string, string];
}> = Object.freeze({
  light: ["#eff2f5", "#9ec5fe", "#4f8df7", "#2563eb", "#1d4ed8"],
  dark: ["#181e29", "#1e3a8a", "#2563eb", "#60a5fa", "#93c5fd"],
});

export function getHeatmapGradeColor(
  theme: "light" | "dark",
  grade: HeatmapGrade,
): string {
  const palette = theme === "light" ? HEATMAP_GRADE_COLORS.light : HEATMAP_GRADE_COLORS.dark;
  return palette[grade] ?? palette[0];
}

const PROVIDER_COLORS: Readonly<Record<string, string>> = Object.freeze({
  openai: "#10a37f",
  chatgpt: "#14b8a6",
  anthropic: "#d97757",
  "claude-subscription": "#e39980",
  google: "#4285f4",
  vertex: "#3b82f6",
  xai: "#1da1f2",
  deepseek: "#06b6d4",
  moonshot: "#8b5cf6",
  qwen: "#6366f1",
  zai: "#0ea5e9",
  minimax: "#ec4899",
  mistral: "#f97316",
  openrouter: "#a855f7",
  groq: "#ef4444",
  cerebras: "#eab308",
  together: "#22c55e",
  fireworks: "#f59e0b",
  cursor: "#f59e0b",
  kiro: "#14b8a6",
  copilot: "#38bdf8",
  devin: "#84cc16",
  ollama: "#94a3b8",
  lmstudio: "#64748b",
  "local-other": "#78716c",
  other: "#6b7280",
});

const MODEL_FAMILY_COLORS: Readonly<Record<string, string>> = Object.freeze({
  "gpt-6": "#059669",
  "gpt-5": "#10b981",
  "gpt-4": "#34d399",
  "o-series": "#6366f1",
  codex: "#f59e0b",
  "claude-opus": "#da7756",
  "claude-sonnet": "#e39980",
  "claude-haiku": "#ecb8a6",
  "gemini-3": "#2563eb",
  "gemini-2": "#60a5fa",
  grok: "#1da1f2",
  deepseek: "#06b6d4",
  qwen: "#1a73e8",
  kimi: "#a855f7",
  glm: "#0ea5e9",
  minimax: "#ec4899",
  mistral: "#f97316",
  llama: "#84cc16",
  other: "#6b7280",
});

const FALLBACK_PALETTE = [
  "#3b82f6",
  "#10b981",
  "#d97757",
  "#8b5cf6",
  "#f59e0b",
  "#06b6d4",
  "#ec4899",
  "#84cc16",
] as const;

function pickDeterministicColor(key: string): string {
  let acc = 2166136261;
  for (let i = 0; i < key.length; i += 1) {
    acc ^= key.charCodeAt(i);
    acc = Math.imul(acc, 16777619);
  }
  return FALLBACK_PALETTE[(acc >>> 0) % FALLBACK_PALETTE.length]!;
}

export function getProviderColor(providerKind: string): string {
  const key = providerKind.trim().toLowerCase();
  return PROVIDER_COLORS[key] ?? pickDeterministicColor(key);
}

export function getModelFamilyColor(modelFamily: string): string {
  const key = modelFamily.trim().toLowerCase();
  if (MODEL_FAMILY_COLORS[key]) return MODEL_FAMILY_COLORS[key]!;
  for (const part of key.split(/[^a-z0-9]+/)) {
    if (part === "opus") return MODEL_FAMILY_COLORS["claude-opus"]!;
    if (part === "sonnet") return MODEL_FAMILY_COLORS["claude-sonnet"]!;
    if (part === "haiku") return MODEL_FAMILY_COLORS["claude-haiku"]!;
    if (part.startsWith("claude")) return MODEL_FAMILY_COLORS["claude-sonnet"]!;
    if (part.startsWith("gpt")) return MODEL_FAMILY_COLORS["gpt-5"]!;
    if (part.startsWith("gemini")) return MODEL_FAMILY_COLORS["gemini-3"]!;
    if (MODEL_FAMILY_COLORS[part]) return MODEL_FAMILY_COLORS[part]!;
  }
  return pickDeterministicColor(key);
}
