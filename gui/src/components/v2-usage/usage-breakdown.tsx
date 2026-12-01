import { Fragment, useMemo, useState, type ReactNode } from "react";
import type { Locale, TFn } from "../../i18n/shared";
import { uxT } from "../../i18n/ux-overhaul-copy";
import { formatTokens } from "../../format-tokens";
import { cachedNumberFormat, formatEstimatedUsdValue as formatUsdEstimate } from "../../intl-formatters";
import { formatProviderDisplayName } from "../../provider-icons";
import { modelLabel } from "../../model-display";
import { IconChevron, IconSearch } from "../../icons";
import { cn } from "@/lib/utils";
import {
  cacheHitRateTitle,
  formatOptionalPct,
  formatOptionalTokens,
  formatPct,
  hasThroughput,
  throughputTitle,
  type UsageApp,
  type UsageModel,
  type UsageProvider,
  type UsageSummaryTotals,
} from "./usage-model";

type UsageCostRow = Pick<
  UsageModel,
  "estimatedCostUsd" | "estimatedCacheSavingsUsd" | "pricedRequests" | "unpricedRequests"
>;
type SortDirection = "ascending" | "descending";
type MetricSortColumn = "tokens" | "cost" | "requests" | "tokPerSec" | "cacheHitRate";
type ModelSortColumn = "model" | MetricSortColumn;
type ProviderSortColumn = "provider" | MetricSortColumn;

interface MetricRowLike {
  totalTokens: number;
  requests: number;
  estimatedCostUsd?: number;
  throughputTokensPerSec?: number;
  cacheHitRate?: number | null;
}

function readSortMetric(row: MetricRowLike, column: MetricSortColumn): number {
  switch (column) {
    case "cost":
      return row.estimatedCostUsd ?? -1;
    case "requests":
      return row.requests;
    case "tokPerSec":
      return hasThroughput(row.throughputTokensPerSec) ? row.throughputTokensPerSec : -1;
    case "cacheHitRate":
      return typeof row.cacheHitRate === "number" && Number.isFinite(row.cacheHitRate)
        ? row.cacheHitRate
        : -1;
    case "tokens":
    default:
      return row.totalTokens;
  }
}

function nextSortOrder<C extends string>(
  currentCol: C,
  currentDir: SortDirection,
  targetCol: C,
  textCol: C,
): SortDirection {
  if (currentCol === targetCol) {
    return currentDir === "descending" ? "ascending" : "descending";
  }
  return targetCol === textCol ? "ascending" : "descending";
}

function SortableHeader<C extends string>({
  column,
  label,
  activeColumn,
  direction,
  onSort,
  numeric = false,
  describedBy,
}: {
  column: C;
  label: string;
  activeColumn: C;
  direction: SortDirection;
  onSort: (column: C, label: string) => void;
  numeric?: boolean;
  describedBy?: string;
}) {
  const isActive = activeColumn === column;
  return (
    <th
      scope="col"
      className={cn(numeric && "num")}
      aria-sort={isActive ? direction : undefined}
      aria-describedby={describedBy}
    >
      <button
        type="button"
        onClick={() => onSort(column, label)}
        className={cn(
          "inline-flex min-h-6 w-full cursor-pointer appearance-none items-center gap-1 rounded-[4px] border-0 bg-transparent px-3 py-2 font-inherit text-inherit transition-colors hover:text-fg focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-highlight",
          numeric ? "justify-end" : "justify-start",
          isActive && "text-fg",
        )}
      >
        <span>{label}</span>
        <span
          aria-hidden="true"
          className={cn(
            "inline-flex shrink-0 transition-transform",
            isActive ? "opacity-90" : "opacity-35",
            isActive && direction === "ascending" ? "-rotate-90" : "rotate-90",
          )}
        >
          <IconChevron size={11} />
        </span>
      </button>
    </th>
  );
}

function UsageListPrice({ row, locale, t }: { row: UsageCostRow; locale: Locale; t: TFn }) {
  const hasCoverage =
    row.estimatedCostUsd !== undefined
    || row.pricedRequests !== undefined
    || row.unpricedRequests !== undefined;
  if (!hasCoverage) {
    return <span className="muted">—</span>;
  }

  const excludedCount = row.unpricedRequests ?? 0;
  const excludedNote = excludedCount > 0
    ? t(excludedCount === 1 ? "usage.cost.excludedOne" : "usage.cost.excluded", {
        count: excludedCount,
      })
    : null;

  if (row.estimatedCostUsd === undefined) {
    return (
      <>
        <span className="muted">—</span>
        {excludedNote && (
          <span className="muted text-caption usage-cost-note"> {excludedNote}</span>
        )}
      </>
    );
  }

  const savedUsd =
    typeof row.estimatedCacheSavingsUsd === "number"
    && Number.isFinite(row.estimatedCacheSavingsUsd)
    && row.estimatedCacheSavingsUsd > 0
      ? row.estimatedCacheSavingsUsd
      : null;

  return (
    <>
      <span className="mono">{formatUsdEstimate(row.estimatedCostUsd, locale)}</span>
      {savedUsd !== null && (
        <span className="block font-sans text-[11px] font-medium text-success tabular-nums">
          {uxT(locale, "tokenMix.estSavings", {
            amount: formatUsdEstimate(savedUsd, locale).replace(/^~/, ""),
          })}
        </span>
      )}
      {excludedNote && (
        <span className="muted text-caption usage-cost-note"> {excludedNote}</span>
      )}
    </>
  );
}

function ShareBar({ ratio }: { ratio: number }) {
  const bounded = Math.max(0, Math.min(1, ratio));
  return (
    <div className="flex items-center gap-2.5">
      <div className="usage-bar h-1.5 min-w-16 flex-1 overflow-hidden rounded-full bg-surface-2">
        <div
          className="usage-bar-fill h-full rounded-full bg-fg/75"
          style={{ width: `${Math.round(bounded * 100)}%` }}
        />
      </div>
      <span className="w-9 shrink-0 text-right font-mono text-xs text-fg-muted tabular-nums">
        {formatPct(bounded)}
      </span>
    </div>
  );
}

export function UsageWorkspaceSection({
  title,
  titleId,
  meta,
  actions,
  children,
}: {
  title: string;
  titleId: string;
  meta?: string;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section
      className="usw-section flex min-w-0 flex-col gap-3 rounded-[12px] bg-surface p-5 ring-1 ring-line"
      aria-labelledby={titleId}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-baseline gap-2">
          <h3
            id={titleId}
            className="h-section m-0 text-[15px] leading-6 font-semibold tracking-normal text-fg"
          >
            {title}
          </h3>
          {meta && <span className="text-[13px] text-fg-subtle tabular-nums">{meta}</span>}
        </div>
        {actions}
      </div>
      {children}
    </section>
  );
}

export function UsageModelsTable({
  models,
  totalModels,
  modelQuery,
  onModelQuery,
  locale,
  t,
}: {
  models: UsageModel[];
  totalModels: number;
  modelQuery: string;
  onModelQuery: (query: string) => void;
  locale: Locale;
  t: TFn;
}) {
  const searchPlaceholder = t("usage.search.models");
  const disclaimerId = "usage-models-list-price-disclaimer";
  const unavailable = t("usage.unavailable");
  const [sortCol, setSortCol] = useState<ModelSortColumn>("tokens");
  const [sortDir, setSortDir] = useState<SortDirection>("descending");
  const [announcement, setAnnouncement] = useState("");

  const handleSort = (column: ModelSortColumn, label: string) => {
    const dir = nextSortOrder(sortCol, sortDir, column, "model");
    setSortCol(column);
    setSortDir(dir);
    setAnnouncement(
      uxT(locale, "usageSort.status", {
        column: label,
        direction: uxT(locale, dir === "ascending" ? "usageSort.asc" : "usageSort.desc"),
      }),
    );
  };

  const collator = useMemo(
    () => new Intl.Collator(locale, { numeric: true, sensitivity: "base" }),
    [locale],
  );

  const orderedModels = useMemo(() => {
    const dirFactor = sortDir === "ascending" ? 1 : -1;
    if (sortCol === "model") {
      return models.toSorted((a, b) => dirFactor * collator.compare(a.model, b.model));
    }
    return models.toSorted(
      (a, b) => dirFactor * (readSortMetric(a, sortCol) - readSortMetric(b, sortCol)),
    );
  }, [models, sortCol, sortDir, collator]);

  const countFmt = cachedNumberFormat(locale);

  return (
    <UsageWorkspaceSection
      title={t("usage.section.models")}
      titleId="usage-models-title"
      meta={String(totalModels)}
      actions={
        <label className="usw-section-toolbar relative m-0 flex w-full max-w-60 items-center">
          <span
            className="pointer-events-none absolute left-2.5 text-fg-subtle [&_svg]:size-3.5"
            aria-hidden="true"
          >
            <IconSearch />
          </span>
          <input
            className="input h-[var(--epx-control-h)] w-full rounded-control pl-8 text-[13px]"
            aria-label={searchPlaceholder}
            placeholder={searchPlaceholder}
            value={modelQuery}
            onChange={(event) => onModelQuery(event.target.value)}
          />
        </label>
      }
    >
      <span role="status" aria-live="polite" className="sr-only">
        {announcement}
      </span>
      <div
        className="tbl-wrap usage-v2-tbl"
        tabIndex={0}
        role="region"
        aria-labelledby="usage-models-title"
      >
        <table className="tbl usage-models-tbl">
          <thead>
            <tr>
              <SortableHeader
                column="model"
                label={t("logs.col.model")}
                activeColumn={sortCol}
                direction={sortDir}
                onSort={handleSort}
              />
              <th scope="col">{t("logs.col.provider")}</th>
              <th scope="col">{t("usage.col.share")}</th>
              <SortableHeader
                column="tokens"
                label={t("usage.col.tokens")}
                activeColumn={sortCol}
                direction={sortDir}
                onSort={handleSort}
                numeric
              />
              <SortableHeader
                column="cost"
                label={t("usage.col.apiListPrice")}
                activeColumn={sortCol}
                direction={sortDir}
                onSort={handleSort}
                numeric
                describedBy={disclaimerId}
              />
              <SortableHeader
                column="requests"
                label={t("usage.col.requests")}
                activeColumn={sortCol}
                direction={sortDir}
                onSort={handleSort}
                numeric
              />
              <th scope="col" className="num">
                {t("usage.col.measured")}
              </th>
              <th scope="col" className="num">
                {t("usage.col.inputTokens")}
              </th>
              <th scope="col" className="num">
                {t("usage.col.outputTokens")}
              </th>
              <SortableHeader
                column="tokPerSec"
                label={t("usage.col.tokPerSec")}
                activeColumn={sortCol}
                direction={sortDir}
                onSort={handleSort}
                numeric
              />
              <th scope="col" className="num">
                {t("usage.col.cacheHits")}
              </th>
              <th scope="col" className="num">
                {t("usage.col.cacheWrites")}
              </th>
              <SortableHeader
                column="cacheHitRate"
                label={t("usage.col.cacheHitRate")}
                activeColumn={sortCol}
                direction={sortDir}
                onSort={handleSort}
                numeric
              />
            </tr>
          </thead>
          <tbody>
            {orderedModels.map((model) => {
              const providerName = formatProviderDisplayName(model.provider, t);
              const cacheCoverage = cacheHitRateTitle(model, locale, t);
              const tpTitle = throughputTitle(model, t);
              const tpReady = hasThroughput(model.throughputTokensPerSec);
              const tpLabel = hasThroughput(model.throughputTokensPerSec)
                ? `${model.throughputTokensPerSec.toFixed(1)} tok/s`
                : unavailable;
              const cacheReadText = formatOptionalTokens(
                model.cacheReadInputTokens ?? model.cachedInputTokens,
                locale,
                unavailable,
              );
              const cacheWriteText = formatOptionalTokens(
                model.cacheCreationInputTokens,
                locale,
                unavailable,
              );
              const cacheHitText = formatOptionalPct(model.cacheHitRate, unavailable);

              return (
                <tr key={`${model.provider}/${model.model}`}>
                  <td className="mono font-medium text-fg" title={model.model}>
                    {modelLabel(model.model)}
                  </td>
                  <td className="muted" title={providerName}>
                    {providerName}
                  </td>
                  <td>
                    <ShareBar ratio={model.shareRatio} />
                  </td>
                  <td className="num mono">{formatTokens(model.totalTokens, locale)}</td>
                  <td className="num">
                    <UsageListPrice row={model} locale={locale} t={t} />
                  </td>
                  <td className="num mono">{countFmt.format(model.requests)}</td>
                  <td className="num mono">{countFmt.format(model.measuredRequests)}</td>
                  <td className="num mono">{formatTokens(model.inputTokens, locale)}</td>
                  <td className="num mono">{formatTokens(model.outputTokens, locale)}</td>
                  <td
                    className={cn("num", tpReady ? "mono" : "font-sans text-fg-subtle")}
                    title={tpTitle}
                  >
                    <span className="usage-hit-rate">{tpLabel}</span>
                    {tpReady && <span className="sr-only">{tpTitle}</span>}
                  </td>
                  <td
                    className={cn(
                      "num",
                      cacheReadText !== unavailable ? "mono" : "font-sans text-fg-subtle",
                    )}
                  >
                    {cacheReadText}
                  </td>
                  <td
                    className={cn(
                      "num",
                      cacheWriteText !== unavailable ? "mono" : "font-sans text-fg-subtle",
                    )}
                  >
                    {cacheWriteText}
                  </td>
                  <td
                    className={cn(
                      "num",
                      cacheHitText !== unavailable ? "mono" : "font-sans text-fg-subtle",
                    )}
                    title={cacheCoverage}
                  >
                    <span className="usage-hit-rate">{cacheHitText}</span>
                    {cacheCoverage !== undefined && (
                      <span className="sr-only">{cacheCoverage}</span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p id={disclaimerId} className="m-0 text-xs text-fg-subtle">
        {t("usage.cost.disclaimer")}
      </p>
    </UsageWorkspaceSection>
  );
}

export function UsageAppsTable({
  apps,
  locale,
  t,
}: {
  apps?: UsageApp[];
  locale: Locale;
  t: TFn;
}) {
  const clientLabels: Record<UsageApp["client"], string> = {
    codex: "Codex",
    claude_code: "Claude Code",
    claude_desktop: "Claude Desktop",
    grok: "Grok",
    opencode: "OpenCode",
    aside: "Aside",
    other: t("usageV2.other"),
    unknown: t("usageV2.unknown"),
    unclassified: t("usageV2.unclassified"),
  };
  const disclaimerId = "usage-apps-list-price-disclaimer";
  const countFmt = cachedNumberFormat(locale);

  return (
    <UsageWorkspaceSection
      title={t("usageV2.apps")}
      titleId="usage-apps-title"
      meta={apps ? String(apps.length) : undefined}
    >
      {!apps || apps.length === 0 ? (
        <p className="m-0 text-[13px] text-fg-muted" role="status">
          {t(apps ? "usageV2.appsEmpty" : "usageV2.appsUnavailable")}
        </p>
      ) : (
        <>
          <div
            className="tbl-wrap usage-v2-tbl"
            tabIndex={0}
            role="region"
            aria-labelledby="usage-apps-title"
          >
            <table className="tbl">
              <thead>
                <tr>
                  <th scope="col">{t("usageV2.app")}</th>
                  <th scope="col">{t("usage.col.share")}</th>
                  <th scope="col" className="num">
                    {t("usage.col.tokens")}
                  </th>
                  <th scope="col" className="num" aria-describedby={disclaimerId}>
                    {t("usage.col.apiListPrice")}
                  </th>
                  <th scope="col" className="num">
                    {t("usage.col.requests")}
                  </th>
                  <th scope="col" className="num">
                    {t("usage.col.measured")}
                  </th>
                </tr>
              </thead>
              <tbody>
                {apps
                  .toSorted((a, b) => b.totalTokens - a.totalTokens)
                  .map((app) => (
                    <tr key={app.client}>
                      <td className="font-medium text-fg">{clientLabels[app.client]}</td>
                      <td>
                        <ShareBar ratio={app.shareRatio} />
                      </td>
                      <td className="num mono">{formatTokens(app.totalTokens, locale)}</td>
                      <td className="num">
                        <UsageListPrice row={app} locale={locale} t={t} />
                      </td>
                      <td className="num mono">{countFmt.format(app.requests)}</td>
                      <td className="num mono">{countFmt.format(app.measuredRequests)}</td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
          <p id={disclaimerId} className="m-0 text-xs text-fg-subtle">
            {t("usage.cost.disclaimer")}
          </p>
        </>
      )}
    </UsageWorkspaceSection>
  );
}

const NO_MODELS: readonly UsageModel[] = [];

export function UsageProvidersTable({
  providers,
  models = NO_MODELS,
  locale,
  t,
}: {
  providers: UsageProvider[];
  models?: readonly UsageModel[];
  locale: Locale;
  t: TFn;
}) {
  const unavailable = t("usage.unavailable");
  const disclaimerId = "usage-providers-list-price-disclaimer";
  const [sortCol, setSortCol] = useState<ProviderSortColumn>("tokens");
  const [sortDir, setSortDir] = useState<SortDirection>("descending");
  const [announcement, setAnnouncement] = useState("");
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());

  const toggleExpand = (providerKey: string) => {
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(providerKey)) next.delete(providerKey);
      else next.add(providerKey);
      return next;
    });
  };

  const modelsByProvider = useMemo(() => {
    const index = new Map<string, UsageModel[]>();
    for (const model of models) {
      const group = index.get(model.provider);
      if (group) group.push(model);
      else index.set(model.provider, [model]);
    }
    for (const group of index.values()) {
      group.sort((a, b) => b.totalTokens - a.totalTokens);
    }
    return index;
  }, [models]);

  const handleSort = (column: ProviderSortColumn, label: string) => {
    const dir = nextSortOrder(sortCol, sortDir, column, "provider");
    setSortCol(column);
    setSortDir(dir);
    setAnnouncement(
      uxT(locale, "usageSort.status", {
        column: label,
        direction: uxT(locale, dir === "ascending" ? "usageSort.asc" : "usageSort.desc"),
      }),
    );
  };

  const collator = useMemo(
    () => new Intl.Collator(locale, { numeric: true, sensitivity: "base" }),
    [locale],
  );

  const orderedProviders = useMemo(() => {
    const dirFactor = sortDir === "ascending" ? 1 : -1;
    if (sortCol === "provider") {
      return providers.toSorted(
        (a, b) =>
          dirFactor
          * collator.compare(
            formatProviderDisplayName(a.provider, t),
            formatProviderDisplayName(b.provider, t),
          ),
      );
    }
    return providers.toSorted(
      (a, b) => dirFactor * (readSortMetric(a, sortCol) - readSortMetric(b, sortCol)),
    );
  }, [providers, sortCol, sortDir, collator, t]);

  const countFmt = cachedNumberFormat(locale);

  return (
    <UsageWorkspaceSection
      title={t("usage.section.providers")}
      titleId="usage-providers-title"
      meta={String(providers.length)}
    >
      <span role="status" aria-live="polite" className="sr-only">
        {announcement}
      </span>
      <div
        className="tbl-wrap usage-v2-tbl"
        tabIndex={0}
        role="region"
        aria-labelledby="usage-providers-title"
      >
        <table className="tbl usage-providers-tbl">
          <thead>
            <tr>
              <SortableHeader
                column="provider"
                label={t("logs.col.provider")}
                activeColumn={sortCol}
                direction={sortDir}
                onSort={handleSort}
              />
              <th scope="col">{t("usage.col.share")}</th>
              <SortableHeader
                column="tokens"
                label={t("usage.col.tokens")}
                activeColumn={sortCol}
                direction={sortDir}
                onSort={handleSort}
                numeric
              />
              <SortableHeader
                column="cost"
                label={t("usage.col.apiListPrice")}
                activeColumn={sortCol}
                direction={sortDir}
                onSort={handleSort}
                numeric
                describedBy={disclaimerId}
              />
              <SortableHeader
                column="requests"
                label={t("usage.col.requests")}
                activeColumn={sortCol}
                direction={sortDir}
                onSort={handleSort}
                numeric
              />
              <th scope="col" className="num">
                {t("usage.col.measured")}
              </th>
              <th scope="col" className="num">
                {t("usage.col.cacheHits")}
              </th>
              <SortableHeader
                column="cacheHitRate"
                label={t("usage.col.cacheHitRate")}
                activeColumn={sortCol}
                direction={sortDir}
                onSort={handleSort}
                numeric
              />
              <SortableHeader
                column="tokPerSec"
                label={t("usage.col.tokPerSec")}
                activeColumn={sortCol}
                direction={sortDir}
                onSort={handleSort}
                numeric
              />
            </tr>
          </thead>
          <tbody>
            {orderedProviders.map((provider) => {
              const displayName = formatProviderDisplayName(provider.provider, t);
              const children = modelsByProvider.get(provider.provider) ?? [];
              const expandable = children.length > 0;
              const isOpen = expandable && expanded.has(provider.provider);
              const cacheCoverage = cacheHitRateTitle(provider, locale, t);
              const cacheReadText = formatOptionalTokens(
                provider.cacheReadInputTokens ?? provider.cachedInputTokens,
                locale,
                unavailable,
              );
              const cacheHitText = formatOptionalPct(provider.cacheHitRate, unavailable);
              const tpTitle = throughputTitle(provider, t);
              const tpReady = hasThroughput(provider.throughputTokensPerSec);

              return (
                <Fragment key={provider.provider}>
                  <tr>
                    <td className="font-medium text-fg">
                      {expandable ? (
                        <button
                          type="button"
                          data-provider-expand={provider.provider}
                          aria-expanded={isOpen}
                          aria-label={uxT(
                            locale,
                            isOpen ? "usage.providerCollapse" : "usage.providerExpand",
                            { provider: displayName },
                          )}
                          onClick={() => toggleExpand(provider.provider)}
                          className="inline-flex min-h-6 cursor-pointer appearance-none items-center gap-1.5 rounded-[4px] border-0 bg-transparent p-0 font-inherit text-fg transition-colors hover:text-highlight focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-highlight"
                        >
                          <span
                            aria-hidden="true"
                            className={cn(
                              "inline-flex shrink-0 text-fg-subtle transition-transform",
                              isOpen && "rotate-90",
                            )}
                          >
                            <IconChevron size={12} />
                          </span>
                          <span>{displayName}</span>
                          <span className="rounded-full bg-surface-2 px-1.5 py-0.2 text-[11px] font-normal text-fg-subtle tabular-nums">
                            {children.length}
                          </span>
                        </button>
                      ) : (
                        displayName
                      )}
                    </td>
                    <td>
                      <ShareBar ratio={provider.shareRatio} />
                    </td>
                    <td className="num mono">{formatTokens(provider.totalTokens, locale)}</td>
                    <td className="num">
                      <UsageListPrice row={provider} locale={locale} t={t} />
                    </td>
                    <td className="num mono">{countFmt.format(provider.requests)}</td>
                    <td className="num mono">{countFmt.format(provider.measuredRequests)}</td>
                    <td
                      className={cn(
                        "num",
                        cacheReadText !== unavailable ? "mono" : "font-sans text-fg-subtle",
                      )}
                    >
                      {cacheReadText}
                    </td>
                    <td
                      className={cn(
                        "num",
                        cacheHitText !== unavailable ? "mono" : "font-sans text-fg-subtle",
                      )}
                      title={cacheCoverage}
                    >
                      <span className="usage-hit-rate">{cacheHitText}</span>
                      {cacheCoverage !== undefined && (
                        <span className="sr-only">{cacheCoverage}</span>
                      )}
                    </td>
                    <td className="num mono" title={tpTitle}>
                      <span className="usage-hit-rate">
                        {hasThroughput(provider.throughputTokensPerSec)
                          ? `${provider.throughputTokensPerSec.toFixed(1)} tok/s`
                          : unavailable}
                      </span>
                      {tpReady && <span className="sr-only">{tpTitle}</span>}
                    </td>
                  </tr>
                  {isOpen
                    && children.map((child) => {
                      const childCacheRead = formatOptionalTokens(
                        child.cacheReadInputTokens ?? child.cachedInputTokens,
                        locale,
                        unavailable,
                      );
                      const childHitText = formatOptionalPct(child.cacheHitRate, unavailable);
                      const childTpReady = hasThroughput(child.throughputTokensPerSec);
                      const childTp = hasThroughput(child.throughputTokensPerSec)
                        ? `${child.throughputTokensPerSec.toFixed(1)} tok/s`
                        : unavailable;
                      const shareWithinProvider =
                        provider.totalTokens > 0 ? child.totalTokens / provider.totalTokens : 0;

                      return (
                        <tr
                          key={`${provider.provider}::${child.model}`}
                          className="usage-provider-child-row"
                        >
                          <td className="mono text-fg-muted" title={child.model}>
                            <span className="usage-provider-tree-branch inline-block">
                              {modelLabel(child.model)}
                            </span>
                          </td>
                          <td>
                            <ShareBar ratio={shareWithinProvider} />
                          </td>
                          <td className="num mono">{formatTokens(child.totalTokens, locale)}</td>
                          <td className="num">
                            <UsageListPrice row={child} locale={locale} t={t} />
                          </td>
                          <td className="num mono">{countFmt.format(child.requests)}</td>
                          <td className="num mono">{countFmt.format(child.measuredRequests)}</td>
                          <td
                            className={cn(
                              "num",
                              childCacheRead !== unavailable ? "mono" : "font-sans text-fg-subtle",
                            )}
                          >
                            {childCacheRead}
                          </td>
                          <td
                            className={cn(
                              "num",
                              childHitText !== unavailable ? "mono" : "font-sans text-fg-subtle",
                            )}
                          >
                            {childHitText}
                          </td>
                          <td
                            className={cn(
                              "num",
                              childTpReady ? "mono" : "font-sans text-fg-subtle",
                            )}
                          >
                            {childTp}
                          </td>
                        </tr>
                      );
                    })}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
      <p id={disclaimerId} className="m-0 text-xs text-fg-subtle">
        {t("usage.cost.disclaimer")}
      </p>
    </UsageWorkspaceSection>
  );
}

export function UsageCoveragePanel({
  summary,
  locale,
  t,
}: {
  summary: UsageSummaryTotals;
  locale: Locale;
  t: TFn;
}) {
  const countFmt = cachedNumberFormat(locale);
  const totalRequests = Math.max(1, summary.requests);
  const residualMeasured = Math.max(
    0,
    summary.measuredRequests - summary.reportedRequests - summary.estimatedRequests,
  );

  const buckets = [
    {
      key: "reported",
      label: t("usage.coverage.reported"),
      barCount: summary.reportedRequests + residualMeasured,
      displayCount: summary.reportedRequests,
      tone: "bg-fg",
    },
    {
      key: "estimated",
      label: t("usage.coverage.estimated"),
      barCount: summary.estimatedRequests,
      displayCount: summary.estimatedRequests,
      tone: "bg-fg/45",
    },
    {
      key: "unreported",
      label: t("logs.tokens.unreported"),
      barCount: summary.unreportedRequests,
      displayCount: summary.unreportedRequests,
      tone: "bg-warning",
    },
    {
      key: "unsupported",
      label: t("logs.tokens.unsupported"),
      barCount: summary.unsupportedRequests,
      displayCount: summary.unsupportedRequests,
      tone: "bg-line-strong",
    },
  ];

  return (
    <UsageWorkspaceSection
      title={t("usage.section.coverage")}
      titleId="usage-coverage-title"
      meta={formatPct(summary.coverageRatio)}
    >
      <div
        className="flex h-2 w-full gap-0.5 overflow-hidden rounded-full bg-surface-2"
        aria-hidden="true"
      >
        {buckets
          .filter((bucket) => bucket.barCount > 0)
          .map((bucket) => (
            <span
              key={bucket.key}
              className={cn("block h-full first:rounded-l-full last:rounded-r-full", bucket.tone)}
              style={{ width: `${(bucket.barCount / totalRequests) * 100}%` }}
            />
          ))}
      </div>
      <dl className="m-0 grid grid-cols-2 gap-x-6 gap-y-3 sm:grid-cols-3 lg:grid-cols-5">
        <div className="flex flex-col gap-0.5">
          <dt className="text-xs text-fg-subtle">{t("usage.coverage.measured")}</dt>
          <dd className="m-0 text-[17px] font-semibold text-fg tabular-nums">
            {countFmt.format(summary.measuredRequests)}
          </dd>
        </div>
        {buckets.map((bucket) => (
          <div key={bucket.key} className="flex flex-col gap-0.5">
            <dt className="flex items-center gap-1.5 text-xs text-fg-subtle">
              <span
                className={cn("size-2 shrink-0 rounded-[2px]", bucket.tone)}
                aria-hidden="true"
              />
              {bucket.label}
            </dt>
            <dd className="m-0 text-[17px] font-semibold text-fg tabular-nums">
              {countFmt.format(bucket.displayCount)}
            </dd>
          </div>
        ))}
      </dl>
      <p className="m-0 text-xs leading-5 text-fg-subtle">{t("usage.coverage.note")}</p>
    </UsageWorkspaceSection>
  );
}
