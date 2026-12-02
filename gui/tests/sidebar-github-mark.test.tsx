import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import { IconGithub } from "../src/icons";
import { SidebarGithubRow } from "../src/components/sidebar-github-row";
import { LanguageProvider } from "../src/i18n/provider";

const INVERTOCAT_HEAD = "M12 .3a12 12 0 0 0-3.8 23.38";
const INVERTOCAT_TAIL = "A12 12 0 0 0 12 .3Z";

test("IconGithub renders the official filled GitHub Invertocat mark", () => {
  const svg = renderToStaticMarkup(createElement(IconGithub, { size: 16, "aria-hidden": "true" }));
  expect(svg).toContain('viewBox="0 0 24 24"');
  expect(svg).toContain('fill="currentColor"');
  expect(svg).toContain('width="16"');
  expect(svg).toContain('height="16"');
  expect(svg).toContain('aria-hidden="true"');
  expect(svg).toContain(INVERTOCAT_HEAD);
  expect(svg).toContain(INVERTOCAT_TAIL);
  expect(svg).not.toContain("<circle");
  expect(svg).not.toContain('stroke="currentColor"');
});

test("SidebarGithubRow renders the GitHub Invertocat mark inside the sidebar footer link", () => {
  const html = renderToStaticMarkup(
    createElement(
      LanguageProvider,
      null,
      createElement(SidebarGithubRow, {
        apiBase: "http://127.0.0.1:10100",
        onOpenUpdate: () => {},
        onOpenTerminalCommand: () => {},
      }),
    ),
  );
  const linkMatch = /<a[^>]*sidebar-github-link[^>]*>([\s\S]*?)<\/a>/.exec(html);
  expect(linkMatch).not.toBeNull();
  const linkMarkup = linkMatch![1]!;
  expect(linkMarkup).toContain(INVERTOCAT_HEAD);
  expect(linkMarkup).toContain('fill="currentColor"');
  expect(linkMarkup).toContain('aria-hidden="true"');
  expect(linkMarkup).not.toContain("<circle");
});
