import { readCoreStylesCss } from "./helpers/read-styles-css";
import { expect, test } from "bun:test";
import { existsSync } from "node:fs";

/*
 * The professional pass (design-system/foundations.md, "Professional pass"): a flat canvas,
 * hairline cards, tight radii, a short type scale, tabular figures, no decorative motion or
 * gradients, and a quiet sidebar. Each check below names the rule it holds.
 */
const read = (path: string) => Bun.file(new URL(path, import.meta.url)).text();

test("flat canvas: no ambient gradient wash and no glass rail", async () => {
  const styles = readCoreStylesCss();
  expect(styles).not.toContain("radial-gradient(");
  const bridge = await read("../src/design/bridge.css");
  expect(bridge).toMatch(/\.sidebar \{\s*background: var\(--rail\);\s*backdrop-filter: none;/);
});

test("tight radii and hairline cards", async () => {
  const theme = await read("../src/design/theme.css");
  expect(theme).toContain("--radius-control: 0.5rem;");
  expect(theme).toContain("--radius-card: 0.625rem;");
  expect(theme).toContain("--radius-panel: 0.75rem;");
  // rounded-full must stay finite: Tailwind's calc(infinity * 1px) default builds to
  // 2147483647px, which macOS WKWebView can paint as square corners (#8281).
  expect(theme).toMatch(/@theme inline \{[^}]*--radius-full: 9999px;/);
  const bridge = await read("../src/design/bridge.css");
  expect(bridge).toMatch(/\.card,\s*\.panel \{\s*border: 1px solid var\(--epx-line\);/);
});

test("a short type scale with tabular figures", async () => {
  const theme = await read("../src/design/theme.css");
  expect(theme).toContain("--text-title: 1.25rem;");
  expect(theme).toContain("--text-stat: 1.375rem;");
  const bridge = await read("../src/design/bridge.css");
  expect(bridge).toContain(":is(.stat .value, .stat .value.mono, .stat-value) {");
  expect(bridge).toContain(".page-head > :is(h1, h2) {\n  font-size: 20px;");
});

test("no decorative motion, gradient fills or oversized titles in v2 code", async () => {
  // Status dots do not pulse and buttons are flat fills. Page titles use text-title, so a
  // hand-sized 24px/26px heading cannot creep back in.
  const roots = ["src/components/ui-v2", "src/pages", "src/components/v2-accounts", "src/components/v2-connect",
    "src/components/v2-logs", "src/components/v2-models", "src/components/v2-proxy", "src/components/v2-startup",
    "src/components/v2-subagents", "src/components/v2-usage"];
  const offenders: string[] = [];
  let scanned = 0;
  for (const root of roots) {
    if (!existsSync(new URL(`../${root}`, import.meta.url))) continue;
    for await (const file of new Bun.Glob("**/*.tsx").scan(new URL(`../${root}`, import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"))) {
      scanned++;
      const src = await Bun.file(new URL(`../${root}/${file.split(String.fromCharCode(92)).join("/")}`, import.meta.url)).text();
      for (const [rule, rx] of [
        ["pulse", /\banimate-(ping|pulse)\b/],
        ["gradient", /\bbg-(linear|radial|conic)-|\bbg-gradient-to-|\bbg-\[(linear|radial)-gradient/],
        ["title size", /<h[12][^>]*className="[^"]*\btext-\[(2[3-9]|3\d)px\]/],
      ] as const) {
        if (rx.test(src)) offenders.push(`${root}/${file}: ${rule}`);
      }
    }
  }
  expect(scanned).toBeGreaterThan(50);
  expect(offenders).toEqual([]);
});

test("the sidebar is quiet: flat rows, no raised plate on the current page", async () => {
  const bridge = await read("../src/design/bridge.css");
  expect(bridge).toMatch(/\.nav-item \{\s*min-height: 32px;/);
  expect(bridge).toMatch(/\.nav-item\.active \{[^}]*box-shadow: none;/);
  expect(bridge).toMatch(/\.nav-tier-label \{[^}]*text-transform: none;/);
  const proxy = await read("../src/components/ui-v2/proxy-controls.tsx");
  expect(proxy).not.toContain("epx-beam");
  expect(proxy).not.toContain("animate-ping");
});

test("foundations.md documents the Obsidian-Slate and Cobalt tokens from theme.css", async () => {
  const [foundations, theme] = await Promise.all([
    read("../design-system/foundations.md"),
    read("../src/design/theme.css"),
  ]);
  for (const [token, lightHex, darkHex] of [
    ["--epx-bg", "#f8fafc", "#0b0e14"],
    ["--epx-accent", "#1d4ed8", "#2563eb"],
  ] as const) {
    expect(theme).toContain(`${token}: light-dark(${lightHex}, ${darkHex});`);
    expect(foundations).toContain(lightHex);
    expect(foundations).toContain(darkHex);
  }
});

test("segmented controls keep distinct dark-mode track/thumb surfaces and accessibility media guards exist", async () => {
  const [theme, bridge, connect, models, segCtrl, segThumb, button, settingsLayout, sectionIndex] = await Promise.all([
    read("../src/design/theme.css"),
    read("../src/design/bridge.css"),
    read("../src/design/pages/connect.css"),
    read("../src/design/pages/models.css"),
    read("../src/components/ui-v2/segmented-control.tsx"),
    read("../src/components/ui-v2/segment-thumb.tsx"),
    read("../src/components/ui-v2/button.tsx"),
    read("../src/components/v2-proxy/settings-layout.tsx"),
    read("../src/components/v2-proxy/section-index.tsx"),
  ]);
  expect(segCtrl).toContain("bg-inset");
  expect(segCtrl).toContain("ring-line");
  expect(segCtrl).toContain("forced-colors:border");
  expect(segThumb).toContain("bg-raised");
  expect(segThumb).toContain("ring-line-strong");
  expect(segThumb).toContain("forced-colors:border-[Highlight]");
  expect(button).toContain("forced-colors:border");
  expect(button).toContain("motion-reduce:active:scale-100");
  expect(settingsLayout).toContain("forced-colors:border");
  expect(sectionIndex).toContain("forced-colors:border-[Highlight]");
  expect(theme).toContain("accent-color: var(--epx-accent);");
  expect(theme).toContain("--epx-card-shadow: 0 1px 2px light-dark(");
  expect(theme).toContain("@media (prefers-contrast: more)");
  expect(bridge).toContain("@media (forced-colors: active)");
  expect(bridge).toContain("@media (prefers-contrast: more)");
  // Section switcher & segmented tracks stay recessed (--epx-inset) so light mode avoids white-on-white pills
  // and keep their 44px touch target floor on mobile (<= 760px).
  expect(bridge).toMatch(/\.section-switcher \{[^}]*background: var\(--epx-inset\);/);
  expect(bridge).toMatch(/@media \(max-width: 760px\) \{\s*:is\([^)]*\.section-switcher\) > :is\([^)]*\.section-switcher-btn\) \{\s*min-height: 44px;/);
  // CSS Color 5 light-dark() accepts only <color>, never <shadow> or `none`.
  for (const [name, css] of [["theme.css", theme], ["bridge.css", bridge], ["connect.css", connect], ["models.css", models]] as const) {
    expect(css, `${name} must not pass shadow values to light-dark()`).not.toMatch(/light-dark\([^)]*(?:--epx-shadow|0 0 #0000|,\s*none\s*\))/);
  }
});
