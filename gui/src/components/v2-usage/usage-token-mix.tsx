/**
 * Prompt-cache telemetry and active token composition bar.
 */
import type { Locale, TFn } from "../../i18n/shared";
import { uxT } from "../../i18n/ux-overhaul-copy";
import { formatTokens } from "../../format-tokens";
import { formatEstimatedUsdValue } from "../../intl-formatters";
import { formatPct, type UsageSummaryTotals } from "./usage-model";

interface MixSegment {
  part: "uncached-input" | "cache-write" | "output";
  labelKey: "tokenMix.uncachedInput" | "tokenMix.cacheWrites" | "tokenMix.output";
  tokens: number;
  pct: number;
  colorVar: string;
}

interface TokenMixSnapshot {
  uncachedInput: number;
  cacheWrite: number;
  cacheRead: number;
  output: number;
  reasoning: number;
  activeTotal: number;
  hitRatio: number | null;
  savingsUsd: number | null;
  segments: MixSegment[];
}

function resolveHitRatio(summary: UsageSummaryTotals, cacheRead: number): number | null {
  if (summary.cacheHitRate === null) return null;
  if (typeof summary.cacheHitRate === "number" && Number.isFinite(summary.cacheHitRate)) {
    return summary.cacheHitRate;
  }
  const observedDenominator =
    typeof summary.cacheObservedInputTokens === "number" && summary.cacheObservedInputTokens > 0
      ? summary.cacheObservedInputTokens
      : summary.inputTokens;
  if (observedDenominator <= 0 || cacheRead <= 0) return null;
  return Math.max(0, Math.min(1, cacheRead / observedDenominator));
}

function buildTokenMixSnapshot(summary: UsageSummaryTotals): TokenMixSnapshot {
  const cacheRead = Math.max(0, summary.cacheReadInputTokens ?? summary.cachedInputTokens ?? 0);
  const cacheWrite = Math.max(0, summary.cacheCreationInputTokens ?? 0);
  const uncachedInput = Math.max(0, summary.inputTokens - cacheRead - cacheWrite);
  const output = Math.max(0, summary.outputTokens);
  const reasoning = Math.max(0, summary.reasoningOutputTokens ?? 0);
  const activeTotal = uncachedInput + cacheWrite + output;

  const pctOf = (value: number) => (activeTotal > 0 ? (value / activeTotal) * 100 : 0);
  const segments: MixSegment[] = [
    {
      part: "uncached-input",
      labelKey: "tokenMix.uncachedInput",
      tokens: uncachedInput,
      pct: pctOf(uncachedInput),
      colorVar: "var(--epx-chart-1)",
    },
    {
      part: "cache-write",
      labelKey: "tokenMix.cacheWrites",
      tokens: cacheWrite,
      pct: pctOf(cacheWrite),
      colorVar: "var(--epx-chart-4)",
    },
    {
      part: "output",
      labelKey: "tokenMix.output",
      tokens: output,
      pct: pctOf(output),
      colorVar: "var(--epx-chart-2)",
    },
  ];

  const savingsUsd =
    typeof summary.estimatedCacheSavingsUsd === "number"
    && Number.isFinite(summary.estimatedCacheSavingsUsd)
    && summary.estimatedCacheSavingsUsd > 0
      ? summary.estimatedCacheSavingsUsd
      : null;

  return {
    uncachedInput,
    cacheWrite,
    cacheRead,
    output,
    reasoning,
    activeTotal,
    hitRatio: resolveHitRatio(summary, cacheRead),
    savingsUsd,
    segments,
  };
}

export function UsageTokenMixPanel({
  summary,
  locale,
  t: _t,
}: {
  summary: UsageSummaryTotals;
  locale: Locale;
  t: TFn;
}) {
  const mix = buildTokenMixSnapshot(summary);
  const visibleSegments = mix.segments.filter((seg) => seg.tokens > 0);
  const barSummaryText = mix.segments
    .filter((seg) => seg.part !== "cache-write" || seg.tokens > 0)
    .map((seg) => `${uxT(locale, seg.labelKey)} ${formatTokens(seg.tokens, locale)}`)
    .join(", ");

  return (
    <section
      className="usw-section flex min-w-0 flex-col gap-3.5 rounded-[12px] bg-surface p-5 ring-1 ring-line"
      aria-labelledby="usage-token-mix-title"
    >
      <header className="flex flex-wrap items-center justify-between gap-2.5">
        <h3
          id="usage-token-mix-title"
          className="h-section m-0 text-[15px] leading-6 font-semibold tracking-normal text-fg"
        >
          {uxT(locale, "tokenMix.title")}
        </h3>
        <div className="flex flex-wrap items-center gap-2">
          {mix.hitRatio !== null && (
            <span className="inline-flex items-center rounded-full bg-inset px-2.5 py-0.5 text-xs font-medium text-fg-muted ring-1 ring-inset ring-line tabular-nums">
              {uxT(locale, "tokenMix.hitRate", { rate: formatPct(mix.hitRatio) })}
            </span>
          )}
          {mix.savingsUsd !== null && (
            <span className="inline-flex items-center rounded-full bg-success-soft px-2.5 py-0.5 text-xs font-semibold text-success tabular-nums">
              {uxT(locale, "tokenMix.estSavings", {
                amount: formatEstimatedUsdValue(mix.savingsUsd, locale).replace(/^~/, ""),
              })}
            </span>
          )}
        </div>
      </header>

      <div
        role="img"
        aria-label={`${uxT(locale, "tokenMix.barLabel")}: ${barSummaryText}`}
        className="flex h-2.5 w-full gap-0.5 overflow-hidden rounded-full bg-surface-2"
      >
        {mix.activeTotal > 0 ? (
          visibleSegments.map((seg) => (
            <span
              key={seg.part}
              data-part={seg.part}
              className="block h-full first:rounded-l-full last:rounded-r-full"
              style={{ width: `${seg.pct}%`, background: seg.colorVar }}
            />
          ))
        ) : (
          <span className="block h-full w-full rounded-full bg-line" />
        )}
      </div>

      <dl className="m-0 grid grid-cols-2 gap-x-6 gap-y-3 sm:grid-cols-4">
        {mix.segments.map((seg) => (
          <div key={seg.part} className="flex min-w-0 flex-col gap-0.5">
            <dt className="flex items-center gap-1.5 text-xs text-fg-subtle">
              <span
                className="size-2 shrink-0 rounded-[2px]"
                style={{ background: seg.colorVar }}
                aria-hidden="true"
              />
              <span className="truncate">{uxT(locale, seg.labelKey)}</span>
            </dt>
            <dd className="m-0 flex flex-col">
              <span className="font-mono text-[16px] font-semibold text-fg tabular-nums">
                {formatTokens(seg.tokens, locale)}
              </span>
              {seg.part === "output" && mix.reasoning > 0 && (
                <span className="truncate text-[11px] text-fg-subtle tabular-nums">
                  {uxT(locale, "tokenMix.reasoningSub", {
                    tokens: formatTokens(mix.reasoning, locale),
                  })}
                </span>
              )}
            </dd>
          </div>
        ))}

        <div className="flex min-w-0 flex-col gap-0.5 sm:border-0 sm:border-l sm:border-solid sm:border-line sm:pl-5">
          <dt className="flex items-center gap-1.5 text-xs text-fg-subtle">
            <span
              className="size-2 shrink-0 rounded-full border border-solid border-success bg-success-soft"
              aria-hidden="true"
            />
            <span className="truncate">{uxT(locale, "tokenMix.cacheHits")}</span>
          </dt>
          <dd className="m-0 font-mono text-[16px] font-semibold text-fg tabular-nums">
            {formatTokens(mix.cacheRead, locale)}
          </dd>
        </div>
      </dl>
    </section>
  );
}
