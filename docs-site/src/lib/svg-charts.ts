/**
 * Pure TypeScript responsive SVG chart renderer (scatter & stacked column)
 * for EasyProxy documentation boards and telemetry views.
 */

const SVG_NS = "http://www.w3.org/2000/svg";

export interface ScatterDatum {
  model: string;
  family: string;
  effort: string | null;
  score: number;
  cost: number;
}

export interface ScatterChartConfig {
  id: string;
  xLabel: string;
  yLabel: string;
  xUnit: string;
  yUnit: string;
  rows: ScatterDatum[];
}

export interface StackedBarSeries {
  providerKind: string;
  color: string;
  values: number[];
}

export interface StackedBarChartConfig {
  days: string[];
  series: StackedBarSeries[];
  metricLabel: string;
  emptyText: string;
  formatCompact: (value: number) => string;
  formatExact: (value: number) => string;
}

interface NiceAxis {
  min: number;
  max: number;
  ticks: number[];
}

function createSvgNode<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number> = {},
): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, String(v));
  }
  return el;
}

function niceStep(range: number, targetTicks: number): number {
  const safeRange = range > 0 ? range : 1;
  const rawStep = safeRange / Math.max(1, targetTicks - 1);
  const magnitude = 10 ** Math.floor(Math.log10(rawStep));
  const fraction = rawStep / magnitude;
  const rounded =
    fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 5 ? 5 : 10;
  return rounded * magnitude;
}

function computeNiceAxis(
  dataMin: number,
  dataMax: number,
  targetTicks = 5,
  anchorZero = false,
): NiceAxis {
  let lo = anchorZero ? Math.min(0, dataMin) : dataMin;
  let hi = dataMax;
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) {
    return { min: 0, max: 1, ticks: [0, 0.5, 1] };
  }
  if (lo === hi) {
    const pad = lo === 0 ? 1 : Math.abs(lo) * 0.2;
    lo = anchorZero ? 0 : Math.max(0, lo - pad);
    hi += pad;
  } else {
    const span = hi - lo;
    if (!anchorZero) lo = Math.max(0, lo - span * 0.06);
    hi += span * 0.06;
  }

  const step = niceStep(hi - lo, targetTicks);
  const min = anchorZero && lo >= 0 ? 0 : Math.floor(lo / step) * step;
  const max = Math.ceil(hi / step) * step;
  const ticks: number[] = [];
  const precision = Math.max(0, -Math.floor(Math.log10(step)) + 2);
  for (let v = min; v <= max + step * 0.001; v += step) {
    ticks.push(Number(v.toFixed(Math.min(10, precision))));
  }
  return { min, max, ticks };
}

function formatAxisNumber(val: number, unit: string): string {
  const num = Number.isInteger(val)
    ? String(val)
    : val.toFixed(Math.abs(val) < 1 ? 2 : 1).replace(/\.?0+$/, "");
  if (unit === "%") return `${num}%`;
  if (unit === "USD" || unit === "$") return `$${num}`;
  return num;
}

function resolveThemeColors(host: HTMLElement): {
  text: string;
  muted: string;
  grid: string;
  surface: string;
  border: string;
} {
  const styles = getComputedStyle(host);
  const docStyles = getComputedStyle(document.documentElement);
  const isLight = document.documentElement.dataset.theme === "light";
  const text = styles.color || (isLight ? "#1f2937" : "#e5e7eb");
  const muted = docStyles.getPropertyValue("--sl-color-gray-3").trim() || text;
  const border =
    docStyles.getPropertyValue("--sl-color-gray-5").trim() ||
    (isLight ? "rgba(15, 23, 42, 0.16)" : "rgba(148, 163, 184, 0.22)");
  const grid = isLight ? "rgba(15, 23, 42, 0.1)" : "rgba(148, 163, 184, 0.14)";
  const surface =
    docStyles.getPropertyValue("--epx-raised").trim() ||
    (isLight ? "#ffffff" : "#1f2430");
  return { text, muted, grid, surface, border };
}

function createTooltipNode(
  host: HTMLElement,
  palette: ReturnType<typeof resolveThemeColors>,
): HTMLDivElement {
  host.style.position = "relative";
  const tip = document.createElement("div");
  tip.setAttribute("role", "status");
  tip.style.position = "absolute";
  tip.style.zIndex = "20";
  tip.style.pointerEvents = "none";
  tip.style.display = "none";
  tip.style.minWidth = "140px";
  tip.style.maxWidth = "260px";
  tip.style.padding = "7px 10px";
  tip.style.borderRadius = "8px";
  tip.style.border = `1px solid ${palette.border}`;
  tip.style.background = palette.surface;
  tip.style.color = palette.text;
  tip.style.fontSize = "12px";
  tip.style.lineHeight = "1.45";
  tip.style.boxShadow = "0 8px 22px rgba(0, 0, 0, 0.28)";
  tip.style.fontVariantNumeric = "tabular-nums";
  host.appendChild(tip);
  return tip;
}

function positionTooltip(
  tip: HTMLDivElement,
  hostWidth: number,
  px: number,
  py: number,
  lines: readonly string[],
): void {
  tip.replaceChildren(
    ...lines.map((line, idx) => {
      const row = document.createElement("div");
      row.textContent = line;
      if (idx === 0) row.style.fontWeight = "600";
      return row;
    }),
  );
  tip.style.display = "block";
  const tipW = tip.offsetWidth || 180;
  const tipH = tip.offsetHeight || 56;
  const rawLeft = px + tipW + 16 > hostWidth ? px - tipW - 12 : px + 12;
  const left = Math.max(6, Math.min(rawLeft, Math.max(6, hostWidth - tipW - 6)));
  const top = Math.max(6, py - tipH / 2);
  tip.style.left = `${left}px`;
  tip.style.top = `${top}px`;
}

export function renderScatterChart(
  host: HTMLElement,
  config: ScatterChartConfig,
  familyColors: Readonly<Record<string, string>>,
): void {
  host.replaceChildren();
  const rows = Array.isArray(config.rows)
    ? config.rows.filter((r) => Number.isFinite(r.cost) && Number.isFinite(r.score))
    : [];
  const palette = resolveThemeColors(host);
  if (rows.length === 0) return;

  const families = [...new Set(rows.map((r) => r.family))];
  const legend = document.createElement("div");
  legend.style.display = "flex";
  legend.style.flexWrap = "wrap";
  legend.style.justifyContent = "center";
  legend.style.gap = "8px 14px";
  legend.style.marginBottom = "6px";
  legend.style.fontSize = "12px";
  legend.style.color = palette.text;
  for (const family of families) {
    const item = document.createElement("span");
    item.style.display = "inline-flex";
    item.style.alignItems = "center";
    item.style.gap = "5px";
    const dot = document.createElement("span");
    dot.style.width = "9px";
    dot.style.height = "9px";
    dot.style.borderRadius = "50%";
    dot.style.backgroundColor = familyColors[family] ?? familyColors.other ?? "#6b7280";
    dot.setAttribute("aria-hidden", "true");
    const label = document.createElement("span");
    label.textContent = family;
    item.append(dot, label);
    legend.appendChild(item);
  }
  host.appendChild(legend);

  const width = Math.max(320, Math.round(host.clientWidth || 640));
  const legendHeight = legend.offsetHeight ? legend.offsetHeight + 8 : 28;
  const totalHeight = Math.max(240, Math.round((host.clientHeight || 340) - legendHeight));
  const margin = { top: 12, right: 20, bottom: 44, left: 64 };
  const plotW = Math.max(120, width - margin.left - margin.right);
  const plotH = Math.max(120, totalHeight - margin.top - margin.bottom);

  const xAxis = computeNiceAxis(
    Math.min(...rows.map((r) => r.cost)),
    Math.max(...rows.map((r) => r.cost)),
    5,
  );
  const yAxis = computeNiceAxis(
    Math.min(...rows.map((r) => r.score)),
    Math.max(...rows.map((r) => r.score)),
    5,
  );
  const mapX = (v: number) =>
    margin.left + ((v - xAxis.min) / Math.max(1e-9, xAxis.max - xAxis.min)) * plotW;
  const mapY = (v: number) =>
    margin.top + plotH - ((v - yAxis.min) / Math.max(1e-9, yAxis.max - yAxis.min)) * plotH;

  const svg = createSvgNode("svg", {
    viewBox: `0 0 ${width} ${totalHeight}`,
    width: "100%",
    height: totalHeight,
    style: "display:block;overflow:visible;",
    role: "group",
    "aria-label": `${config.yLabel} vs ${config.xLabel}`,
  });

  for (const tick of yAxis.ticks) {
    const y = mapY(tick);
    svg.appendChild(
      createSvgNode("line", {
        x1: margin.left,
        x2: margin.left + plotW,
        y1: y,
        y2: y,
        stroke: palette.grid,
        "stroke-width": 1,
        "aria-hidden": "true",
      }),
    );
    const label = createSvgNode("text", {
      x: margin.left - 8,
      y: y + 4,
      "text-anchor": "end",
      fill: palette.muted,
      "font-size": 11,
      "aria-hidden": "true",
    });
    label.textContent = formatAxisNumber(tick, config.yUnit);
    svg.appendChild(label);
  }

  for (const tick of xAxis.ticks) {
    const x = mapX(tick);
    svg.appendChild(
      createSvgNode("line", {
        x1: x,
        x2: x,
        y1: margin.top,
        y2: margin.top + plotH,
        stroke: palette.grid,
        "stroke-width": 1,
        "aria-hidden": "true",
      }),
    );
    const label = createSvgNode("text", {
      x,
      y: margin.top + plotH + 16,
      "text-anchor": "middle",
      fill: palette.muted,
      "font-size": 11,
      "aria-hidden": "true",
    });
    label.textContent = formatAxisNumber(tick, config.xUnit || "USD");
    svg.appendChild(label);
  }

  svg.appendChild(
    createSvgNode("line", {
      x1: margin.left,
      x2: margin.left + plotW,
      y1: margin.top + plotH,
      y2: margin.top + plotH,
      stroke: palette.border,
      "stroke-width": 1,
      "aria-hidden": "true",
    }),
  );
  svg.appendChild(
    createSvgNode("line", {
      x1: margin.left,
      x2: margin.left,
      y1: margin.top,
      y2: margin.top + plotH,
      stroke: palette.border,
      "stroke-width": 1,
      "aria-hidden": "true",
    }),
  );

  const xTitle = createSvgNode("text", {
    x: margin.left + plotW / 2,
    y: totalHeight - 6,
    "text-anchor": "middle",
    fill: palette.text,
    "font-size": 11.5,
    "aria-hidden": "true",
  });
  xTitle.textContent = config.xLabel;
  svg.appendChild(xTitle);

  const yTitle = createSvgNode("text", {
    x: 12,
    y: margin.top + plotH / 2,
    "text-anchor": "middle",
    fill: palette.text,
    "font-size": 11.5,
    transform: `rotate(-90 12 ${margin.top + plotH / 2})`,
    "aria-hidden": "true",
  });
  yTitle.textContent = config.yLabel;
  svg.appendChild(yTitle);

  host.appendChild(svg);
  const tip = createTooltipNode(host, palette);

  for (const row of rows) {
    const cx = mapX(row.cost);
    const cy = mapY(row.score);
    const color = familyColors[row.family] ?? familyColors.other ?? "#6b7280";
    const title = `${row.model}${row.effort ? ` (${row.effort})` : ""}`;
    const yText = `${config.yLabel}: ${row.score}${config.yUnit === "%" ? "%" : ""}`;
    const xText = `${config.xLabel}: $${row.cost}`;

    const point = createSvgNode("circle", {
      cx,
      cy,
      r: 5.5,
      fill: color,
      "fill-opacity": 0.9,
      stroke: palette.surface,
      "stroke-width": 1.5,
      tabindex: 0,
      role: "graphics-symbol",
      "aria-label": `${title}, ${yText}, ${xText}`,
      style: "cursor:pointer;outline:none;",
    });

    const show = () => {
      point.setAttribute("r", "7.5");
      const topOffset = legend.offsetHeight || 22;
      positionTooltip(tip, width, cx, cy + topOffset, [title, yText, xText]);
    };
    const hide = () => {
      point.setAttribute("r", "5.5");
      tip.style.display = "none";
    };
    point.addEventListener("mouseenter", show);
    point.addEventListener("focus", show);
    point.addEventListener("mouseleave", hide);
    point.addEventListener("blur", hide);
    svg.appendChild(point);
  }
}

export function renderStackedBarChart(
  host: HTMLElement,
  config: StackedBarChartConfig,
): void {
  host.replaceChildren();
  const palette = resolveThemeColors(host);
  const { days, series, emptyText, formatCompact, formatExact, metricLabel } = config;

  if (days.length === 0 || series.length === 0) {
    const empty = document.createElement("div");
    empty.style.display = "flex";
    empty.style.alignItems = "center";
    empty.style.justifyContent = "center";
    empty.style.minHeight = "210px";
    empty.style.fontSize = "13px";
    empty.style.color = palette.muted;
    empty.textContent = emptyText;
    host.appendChild(empty);
    return;
  }

  const legend = document.createElement("div");
  legend.style.display = "flex";
  legend.style.flexWrap = "wrap";
  legend.style.justifyContent = "center";
  legend.style.gap = "6px 12px";
  legend.style.marginBottom = "6px";
  legend.style.fontSize = "11px";
  legend.style.color = palette.text;
  for (const s of series) {
    const item = document.createElement("span");
    item.style.display = "inline-flex";
    item.style.alignItems = "center";
    item.style.gap = "5px";
    const swatch = document.createElement("span");
    swatch.style.width = "10px";
    swatch.style.height = "7px";
    swatch.style.borderRadius = "2px";
    swatch.style.backgroundColor = s.color;
    swatch.setAttribute("aria-hidden", "true");
    const label = document.createElement("span");
    label.textContent = s.providerKind;
    item.append(swatch, label);
    legend.appendChild(item);
  }
  host.appendChild(legend);

  const dayTotals = days.map((_, idx) =>
    series.reduce((sum, s) => sum + Math.max(0, s.values[idx] ?? 0), 0),
  );
  const maxTotal = Math.max(1, ...dayTotals);
  const yAxis = computeNiceAxis(0, maxTotal, 4, true);

  const width = Math.max(300, Math.round(host.clientWidth || 640));
  const svgHeight = 200;
  const margin = { top: 8, right: 12, bottom: 26, left: 52 };
  const plotW = Math.max(100, width - margin.left - margin.right);
  const plotH = Math.max(80, svgHeight - margin.top - margin.bottom);

  const mapY = (v: number) =>
    margin.top + plotH - (v / Math.max(1e-9, yAxis.max)) * plotH;

  const svg = createSvgNode("svg", {
    viewBox: `0 0 ${width} ${svgHeight}`,
    width: "100%",
    height: svgHeight,
    style: "display:block;overflow:visible;",
    role: "group",
    "aria-label": metricLabel,
  });

  for (const tick of yAxis.ticks) {
    const y = mapY(tick);
    svg.appendChild(
      createSvgNode("line", {
        x1: margin.left,
        x2: margin.left + plotW,
        y1: y,
        y2: y,
        stroke: palette.grid,
        "stroke-width": 1,
        "aria-hidden": "true",
      }),
    );
    const label = createSvgNode("text", {
      x: margin.left - 8,
      y: y + 4,
      "text-anchor": "end",
      fill: palette.muted,
      "font-size": 11,
      "aria-hidden": "true",
    });
    label.textContent = formatCompact(tick);
    svg.appendChild(label);
  }

  svg.appendChild(
    createSvgNode("line", {
      x1: margin.left,
      x2: margin.left + plotW,
      y1: margin.top + plotH,
      y2: margin.top + plotH,
      stroke: palette.border,
      "stroke-width": 1,
      "aria-hidden": "true",
    }),
  );

  const slotW = plotW / days.length;
  const barW = slotW >= 2.8 ? Math.min(28, slotW * 0.72) : Math.max(1, slotW * 0.82);
  const labelStride = Math.max(1, Math.ceil(days.length / Math.max(2, Math.floor(plotW / 76))));
  const minTailGapSlots = Math.max(1, Math.ceil(labelStride * 0.65));

  const highlightBand = createSvgNode("rect", {
    x: margin.left,
    y: margin.top,
    width: slotW,
    height: plotH,
    fill: palette.grid,
    visibility: "hidden",
    "aria-hidden": "true",
  });
  svg.appendChild(highlightBand);

  host.appendChild(svg);
  const tip = createTooltipNode(host, palette);

  days.forEach((day, dayIdx) => {
    const xCenter = margin.left + slotW * (dayIdx + 0.5);
    const xBar = xCenter - barW / 2;

    const isLast = dayIdx === days.length - 1;
    const isStrideTick = dayIdx % labelStride === 0 && (days.length <= 2 || days.length - 1 - dayIdx >= minTailGapSlots);
    if (isStrideTick || isLast) {
      const tickLabel = createSvgNode("text", {
        x: xCenter,
        y: margin.top + plotH + 16,
        "text-anchor": "middle",
        fill: palette.muted,
        "font-size": 10.5,
        "aria-hidden": "true",
      });
      tickLabel.textContent = day.slice(5);
      svg.appendChild(tickLabel);
    }

    let running = 0;
    for (const s of series) {
      const val = Math.max(0, s.values[dayIdx] ?? 0);
      if (val <= 0) continue;
      const yTop = mapY(running + val);
      const yBase = mapY(running);
      const rectH = Math.max(1, yBase - yTop);
      svg.appendChild(
        createSvgNode("rect", {
          x: xBar,
          y: yTop,
          width: barW,
          height: rectH,
          rx: 1,
          fill: s.color,
          "aria-hidden": "true",
        }),
      );
      running += val;
    }

    const totalVal = dayTotals[dayIdx] ?? 0;
    const hit = createSvgNode("rect", {
      x: margin.left + slotW * dayIdx,
      y: margin.top,
      width: slotW,
      height: plotH,
      fill: "transparent",
      tabindex: 0,
      role: "graphics-symbol",
      "aria-label": `${day} — ${metricLabel}: ${formatExact(totalVal)}`,
      style: "cursor:pointer;outline:none;",
    });

    const showDay = () => {
      highlightBand.setAttribute("x", String(margin.left + slotW * dayIdx));
      highlightBand.setAttribute("visibility", "visible");
      const breakdown = series
        .map((s) => ({ name: s.providerKind, value: Math.max(0, s.values[dayIdx] ?? 0) }))
        .filter((item) => item.value > 0)
        .sort((a, b) => b.value - a.value)
        .slice(0, 6)
        .map((item) => `${item.name}: ${formatExact(item.value)}`);
      const topOffset = legend.offsetHeight || 20;
      positionTooltip(tip, width, xCenter, topOffset + margin.top + plotH * 0.3, [
        `${day} (${metricLabel})`,
        `Total: ${formatExact(totalVal)}`,
        ...breakdown,
      ]);
    };
    const hideDay = () => {
      highlightBand.setAttribute("visibility", "hidden");
      tip.style.display = "none";
    };
    hit.addEventListener("mouseenter", showDay);
    hit.addEventListener("focus", showDay);
    hit.addEventListener("mouseleave", hideDay);
    hit.addEventListener("blur", hideDay);
    svg.appendChild(hit);
  });
}
