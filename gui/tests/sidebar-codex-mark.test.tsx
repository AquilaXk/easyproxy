import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement, type FC, type SVGProps } from "react";
import * as icons from "../src/icons";
import { NAV_GROUPS } from "../src/nav-groups";

/**
 * The codex-set nav row wears the cleanroom terminal-ring mark (`>_` inside a ring),
 * never reverting to `IconKey`.
 */
test("the codex-set nav row renders the cleanroom ring-and-prompt mark", () => {
  const row = NAV_GROUPS.find(group => group.pages[0] === "codex-set");
  expect(row, "NAV_GROUPS has no row led by codex-set").toBeDefined();
  const Icon = row!.Icon as FC<SVGProps<SVGSVGElement>>;
  expect(Object.values(icons), "the codex-set row's Icon is not exported by icons.tsx").toContain(Icon);

  const svg = renderToStaticMarkup(createElement(Icon!));
  const keySvg = renderToStaticMarkup(createElement(icons.IconKey));
  expect(svg).not.toBe(keySvg);

  expect(svg).toContain('viewBox="0 0 24 24"');
  expect(svg).toContain('stroke="currentColor"');
  expect(svg).toContain('fill="none"');
  expect(svg).toContain("<circle");
  expect(svg).toContain("<polyline");
  expect(svg).toContain("<line");
});
