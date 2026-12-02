import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { repoPath } from "../helpers/repo-root";

const GITHUB_INVERTOCAT_PATH =
  "M12 .3a12 12 0 0 0-3.8 23.38c.6.12.83-.26.83-.57L9 21.07c-3.34.72-4.04-1.61-4.04-1.61-.55-1.39-1.34-1.76-1.34-1.76-1.08-.74.09-.73.09-.73 1.2.09 1.83 1.24 1.83 1.24 1.08 1.83 2.81 1.3 3.5 1 .1-.78.42-1.31.76-1.61-2.67-.3-5.47-1.33-5.47-5.93 0-1.31.47-2.38 1.24-3.22-.14-.3-.54-1.52.1-3.18 0 0 1-.32 3.3 1.23a11.5 11.5 0 0 1 6 0c2.28-1.55 3.29-1.23 3.29-1.23.64 1.66.24 2.88.12 3.18a4.65 4.65 0 0 1 1.23 3.22c0 4.61-2.8 5.63-5.48 5.92.42.36.81 1.1.81 2.22l-.01 3.29c0 .31.2.69.82.57A12 12 0 0 0 12 .3Z";

test("docs Landing CTA, Header, and GUI sidebar share the official GitHub Invertocat mark", () => {
  const landing = readFileSync(repoPath("docs-site/src/components/Landing.astro"), "utf8");
  const header = readFileSync(repoPath("docs-site/src/components/Header.astro"), "utf8");
  const guiIcons = readFileSync(repoPath("gui/src/icons.tsx"), "utf8");
  const notices = readFileSync(repoPath("THIRD_PARTY_NOTICES.md"), "utf8");

  expect(header).toContain('<Icon name="github" />');

  const ctaStart = landing.indexOf('class="lp-github-cta"');
  expect(ctaStart).toBeGreaterThan(-1);
  const ctaBlock = landing.slice(ctaStart, landing.indexOf("</a>", ctaStart));
  expect(ctaBlock).toContain('viewBox="0 0 24 24"');
  expect(ctaBlock).toContain('fill="currentColor"');
  expect(ctaBlock).toContain('aria-hidden="true"');
  expect(ctaBlock).toContain("GITHUB_MARK_PATH");
  expect(ctaBlock).not.toContain("icons.star");
  expect(landing).toContain(GITHUB_INVERTOCAT_PATH);

  expect(guiIcons).toContain(GITHUB_INVERTOCAT_PATH);

  expect(notices).toContain("gui/src/icons.tsx");
  expect(notices).toContain("docs-site/src/components/Landing.astro");

  const starlightIconsPath = repoPath("docs-site/node_modules/@astrojs/starlight/components-internals/Icons.ts");
  if (existsSync(starlightIconsPath)) {
    const starlightIcons = readFileSync(starlightIconsPath, "utf8");
    expect(starlightIcons).toContain(GITHUB_INVERTOCAT_PATH);
  }

  const builtLandingPath = repoPath("docs-site/dist/index.html");
  if (existsSync(builtLandingPath)) {
    const builtHtml = readFileSync(builtLandingPath, "utf8");
    const headerMatch = /<a class="github-link[\s\S]*?<\/a>/.exec(builtHtml);
    const ctaMatch = /<a class="lp-github-cta"[\s\S]*?<\/a>/.exec(builtHtml);
    expect(headerMatch).not.toBeNull();
    expect(ctaMatch).not.toBeNull();
    expect(headerMatch![0]).toContain(GITHUB_INVERTOCAT_PATH);
    expect(ctaMatch![0]).toContain(GITHUB_INVERTOCAT_PATH);
    expect(ctaMatch![0]).toContain('fill="currentColor"');
  }
});
