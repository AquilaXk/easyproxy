import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import { IconGithub } from "../src/icons";
import { SidebarGithubRow } from "../src/components/sidebar-github-row";
import { LanguageProvider } from "../src/i18n/provider";

const INVERTOCAT_PATH =
  "M12 .3a12 12 0 0 0-3.8 23.38c.6.12.83-.26.83-.57L9 21.07c-3.34.72-4.04-1.61-4.04-1.61-.55-1.39-1.34-1.76-1.34-1.76-1.08-.74.09-.73.09-.73 1.2.09 1.83 1.24 1.83 1.24 1.08 1.83 2.81 1.3 3.5 1 .1-.78.42-1.31.76-1.61-2.67-.3-5.47-1.33-5.47-5.93 0-1.31.47-2.38 1.24-3.22-.14-.3-.54-1.52.1-3.18 0 0 1-.32 3.3 1.23a11.5 11.5 0 0 1 6 0c2.28-1.55 3.29-1.23 3.29-1.23.64 1.66.24 2.88.12 3.18a4.65 4.65 0 0 1 1.23 3.22c0 4.61-2.8 5.63-5.48 5.92.42.36.81 1.1.81 2.22l-.01 3.29c0 .31.2.69.82.57A12 12 0 0 0 12 .3Z";

test("IconGithub renders the official filled GitHub Invertocat mark and forwards sizing props", () => {
  const svg = renderToStaticMarkup(createElement(IconGithub, { size: 16, "aria-hidden": "true" }));
  expect(svg).toContain('viewBox="0 0 24 24"');
  expect(svg).toContain('fill="currentColor"');
  expect(svg).toContain('width="16"');
  expect(svg).toContain('height="16"');
  expect(svg).toContain('aria-hidden="true"');
  expect(svg).toContain(`d="${INVERTOCAT_PATH}"`);
  expect(svg).not.toContain("<circle");
  expect(svg).not.toContain('stroke="currentColor"');

  const unsized = renderToStaticMarkup(createElement(IconGithub, { className: "custom-gh" }));
  expect(unsized).toContain('class="custom-gh"');
  expect(unsized).not.toContain("width=");
  expect(unsized).not.toContain("height=");

  const overridden = renderToStaticMarkup(createElement(IconGithub, { size: 16, width: 20, height: 18 }));
  expect(overridden).toContain('width="20"');
  expect(overridden).toContain('height="18"');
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
  expect(linkMarkup).toContain(`d="${INVERTOCAT_PATH}"`);
  expect(linkMarkup).toContain('viewBox="0 0 24 24"');
  expect(linkMarkup).toContain('fill="currentColor"');
  expect(linkMarkup).toContain('aria-hidden="true"');
  expect(linkMarkup).not.toContain("<circle");
});
