/**
 * Every hard-coded link to the public docs has to land on a page the site actually builds.
 *
 * The public site is hosted at https://aquilaxk.github.io/easyproxy/ (project Pages under the
 * /easyproxy base path). Links targeting the retired easyproxy.me custom domain or missing the
 * /easyproxy prefix 404.
 *
 * Two layers guard this, because CI reaches the sources through different jobs:
 *
 * - docs-site/src/integrations/internal-links.mjs runs inside the Astro build (the CI docs job and
 *   Deploy Docs) and checks every rendered href, src and fragment. A docs-only pull request never
 *   starts this Bun suite, so that is where docs content is checked.
 * - This file checks the URLs other surfaces hard-code - README, the locale READMEs, src/, gui/src/,
 *   skills/ - against the content tree, and pins the resolver behaviour the build check relies on.
 *
 * Not checked here: fragments on hard-coded URLs (only the rendered pages carry the real heading
 * ids).
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

import { repoPath } from "../helpers/repo-root";

type PageScan = { ids: ReadonlySet<string>; links: readonly string[] };
type BrokenLink = { page: string; href: string; reason: string };
type InternalLinks = {
  internalTarget(value: string, base: string): { path: string; fragment: string; missingBase?: true; retiredDomain?: true } | null;
  scanHtml(html: string): PageScan;
  checkInternalLinks(files: ReadonlySet<string>, pages: ReadonlyMap<string, PageScan>): { checked: number; broken: BrokenLink[] };
};

const CONTENT = repoPath("docs-site/src/content/docs");
const PUBLIC = repoPath("docs-site/public");
const URL_PATTERN = /https:\/\/(aquilaxk\.github\.io\/easyproxy|easyproxy\.me)(\/[^\s"'<>)\]\x60]*)?/gi;
const SKIPPED_URL = /\$\{|\.(?:xml|png|jpe?g|gif|svg|ico|txt|webp)$/;
const SURFACE_DIRS = ["readme", "src", "gui/src", "skills", "docs-site/src/components", ".github/ISSUE_TEMPLATE"];
const SURFACE_EXTENSIONS = /\.(?:md|mdx|ts|tsx|json|astro|mjs|ya?ml)$/;

function walk(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === "dist") continue;
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) walk(path, out);
    else out.push(path);
  }
  return out;
}

function localeKeys(): string[] {
  const config = readFileSync(repoPath("docs-site/astro.config.mjs"), "utf8");
  const block = /locales:\s*\{([\s\S]*?)\n\s*\},/.exec(config);
  if (!block) throw new Error("astro.config.mjs has no locales block");
  return [...block[1].matchAll(/^\s*"?([a-z]{2}(?:-[a-z]{2})?)"?\s*:/gm)]
    .map(match => match[1])
    .filter(key => key !== "root");
}

function routeTable(): Set<string> {
  const routes = new Set<string>();
  for (const file of walk(CONTENT)) {
    if (!/\.mdx?$/.test(file)) continue;
    const route = relative(CONTENT, file).split("\\").join("/").replace(/\.mdx?$/, "").replace(/(^|\/)index$/, "");
    // Astro serves slugs in lower case; a URL is checked against them exactly, so /Guides/ fails.
    routes.add(route.toLowerCase());
  }
  return routes;
}

const ROUTES = routeTable();
const LOCALES = localeKeys();

/** Resolves a site path the way the built site serves it, including Starlight's locale fallback. */
function resolvesOnSite(sitePath: string): boolean {
  const path = decodeURI(sitePath).replace(/^\/+|\/+$/g, "");
  if (path !== "" && existsSync(join(PUBLIC, path))) return true;
  if (ROUTES.has(path)) return true;
  const [first, ...rest] = path.split("/");
  return LOCALES.includes(first) && ROUTES.has(rest.join("/"));
}

function sitePathOf(url: string): string | null {
  const parsed = new URL(url);
  if (parsed.hostname !== "aquilaxk.github.io") return null;
  if (parsed.pathname === "/easyproxy") return "/";
  if (parsed.pathname.startsWith("/easyproxy/")) return parsed.pathname.slice("/easyproxy".length);
  return null;
}

function hardCodedUrls(): Array<{ where: string; url: string }> {
  const UNTRACKED_LOCAL_DOCS = new Set(["AGENTS.md", "GEMINI.md", "CLAUDE.md", "CLAUDE.local.md"]);
  const files = [
    ...readdirSync(repoPath("."))
      .filter(name => (/\.md$/.test(name) && !UNTRACKED_LOCAL_DOCS.has(name)) || name === "package.json")
      .map(name => repoPath(name)),
    ...SURFACE_DIRS.flatMap(dir => walk(repoPath(dir)).filter(file => SURFACE_EXTENSIONS.test(file))),
  ];
  const found: Array<{ where: string; url: string }> = [];
  for (const file of files) {
    readFileSync(file, "utf8").split("\n").forEach((line, index) => {
      for (const match of line.matchAll(URL_PATTERN)) {
        const url = match[0].replace(/[.,;:]+$/, "");
        if (SKIPPED_URL.test(url.split("#")[0])) continue;
        found.push({ where: relative(repoPath("."), file) + ":" + (index + 1), url });
      }
    });
  }
  return found;
}

async function loadIntegration(): Promise<InternalLinks> {
  return (await import(repoPath("docs-site/src/integrations/internal-links.mjs"))) as InternalLinks;
}

describe("docs link targets", () => {
  test("CI runs URL checks on main pushes, pull requests, and manual dispatches", () => {
    const workflow = Bun.YAML.parse(readFileSync(repoPath(".github/workflows/ci.yml"), "utf8")) as {
      on?: { push?: { branches?: string[] }; pull_request?: { branches?: string[] }; workflow_dispatch?: unknown };
      jobs?: { gates?: { steps?: Array<{ run?: string }> } };
    };
    expect(workflow.on?.push?.branches).toEqual(["main"]);
    expect(workflow.on?.pull_request?.branches).toEqual(["main"]);
    expect("workflow_dispatch" in (workflow.on ?? {})).toBe(true);
    const gateRuns = (workflow.jobs?.gates?.steps ?? []).map(step => step.run ?? "").join("\n");
    expect(gateRuns).toContain("tests/ci-workflows/");
  });

  test("every hard-coded docs URL names a page the site builds", () => {
    const urls = hardCodedUrls();
    // An extractor that silently matched nothing would pass the check below.
    expect(urls.length).toBeGreaterThan(20);
    const retired = urls.filter(({ url }) => new URL(url).hostname === "easyproxy.me");
    expect(retired.map(({ where, url }) => where + " " + url)).toEqual([]);
    const broken = urls.filter(({ url }) => {
      const sitePath = sitePathOf(url);
      return sitePath === null || !resolvesOnSite(sitePath);
    });
    expect(broken.map(({ where, url }) => where + " " + url)).toEqual([]);
  });

  test("locale URLs fall back to English pages, and missing project base or retired domain does not resolve", () => {
    expect(LOCALES).toEqual(expect.arrayContaining(["es", "fr", "ja", "ko", "ru", "tr", "zh-cn", "zh-tw"]));
    expect(resolvesOnSite(sitePathOf("https://aquilaxk.github.io/easyproxy/guides/macos-menu-bar/")!)).toBe(true);
    expect(resolvesOnSite(sitePathOf("https://aquilaxk.github.io/easyproxy/ko/guides/desktop-app/")!)).toBe(true);
    expect(sitePathOf("https://aquilaxk.github.io/guides/macos-menu-bar/")).toBeNull();
    expect(sitePathOf("https://easyproxy.me/guides/macos-menu-bar/")).toBeNull();
    expect(resolvesOnSite(sitePathOf("https://aquilaxk.github.io/easyproxy/Guides/Providers/")!)).toBe(false);
    expect(resolvesOnSite(sitePathOf("https://aquilaxk.github.io/easyproxy/guides/cursor-private-inference/")!)).toBe(true);
    expect(resolvesOnSite("/favicon.png")).toBe(true);
  });

  test("the build check resolves links the way the site serves them", async () => {
    const { internalTarget } = await loadIntegration();
    const server = "https://aquilaxk.github.io/easyproxy/reference/configuration/server/";
    expect(internalTarget("/easyproxy/guides/macos-menu-bar/", server)).toEqual({ path: "/guides/macos-menu-bar/", fragment: "" });
    expect(internalTarget("../../guides/codex-integration.md#steering", server)).toEqual({
      path: "/reference/guides/codex-integration.md",
      fragment: "steering",
    });
    expect(internalTarget("#remote-access", server)).toEqual({ path: "/reference/configuration/server/", fragment: "remote-access" });
    expect(internalTarget("https://aquilaxk.github.io/easyproxy/guides/pi/", server)).toEqual({ path: "/guides/pi/", fragment: "" });
    expect(internalTarget("/guides/pi/", server)).toEqual({ path: "/guides/pi/", fragment: "", missingBase: true });
    expect(internalTarget("https://easyproxy.me/guides/pi/", server)).toEqual({ path: "/guides/pi/", fragment: "", retiredDomain: true });
    expect(internalTarget("https://github.com/AquilaXk/easyproxy", server)).toBeNull();
    expect(internalTarget("mailto:someone@example.com", server)).toBeNull();
    expect(internalTarget("/easyproxy/_astro/page.css", server)).toBeNull();
    expect(internalTarget("/_astro/page.css", server)).toEqual({ path: "/_astro/page.css", fragment: "", missingBase: true });
    expect(internalTarget("&#47;easyproxy/guides/pi/", server)).toEqual({ path: "/guides/pi/", fragment: "" });
    expect(internalTarget("/easyproxy/guides/pi/?a=1&amp;b=2#x", server)).toEqual({ path: "/guides/pi/", fragment: "x" });
  });

  test("the build check reads every attribute quoting form", async () => {
    const { scanHtml } = await loadIntegration();
    const scan = scanHtml("<h2 id='one'>x</h2><h3 id=two>y</h3><a href=\"/a/\">a</a><a href='/b/'>b</a><img src=/c.png>");
    expect([...scan.ids]).toEqual(["one", "two"]);
    expect(scan.links).toEqual(["/a/", "/b/", "/c.png"]);
  });

  test("the build check reports missing pages, missing bases, retired domains, and fragments, exempting only the 404 page locale picker", async () => {
    const { checkInternalLinks } = await loadIntegration();
    const files = new Set(["/guides/macos-menu-bar/index.html", "/guides/desktop-app/index.html", "/404.html", "/favicon.png"]);
    const pages = new Map<string, PageScan>([
      ["/guides/macos-menu-bar/index.html", { ids: new Set(["widget"]), links: [] }],
      [
        "/guides/desktop-app/index.html",
        {
          ids: new Set(["install"]),
          links: [
            "/easyproxy/guides/macos-menu-bar/",
            "/easyproxy/guides/macos-menu-bar",
            "/easyproxy/guides/macos-menu-bar/#widget",
            "#install",
            "/easyproxy/favicon.png",
            "/guides/macos-menu-bar/",
            "https://easyproxy.me/guides/macos-menu-bar/",
            "/easyproxy/guides/macos-menu-bar/#missing",
            "#missing",
          ],
        },
      ],
      ["/404.html", { ids: new Set(), links: ["/easyproxy/ko/404/", "/easyproxy/zh-cn/404/", "/easyproxy/guides/desktop-app/", "/easyproxy/guides/removed/"] }],
    ]);
    const { checked, broken } = checkInternalLinks(files, pages);
    expect(checked).toBe(11);
    expect(broken).toEqual([
      { page: "/guides/desktop-app/index.html", href: "/guides/macos-menu-bar/", reason: "missing-base" },
      { page: "/guides/desktop-app/index.html", href: "https://easyproxy.me/guides/macos-menu-bar/", reason: "retired-domain" },
      { page: "/guides/desktop-app/index.html", href: "/easyproxy/guides/macos-menu-bar/#missing", reason: "missing-fragment" },
      { page: "/guides/desktop-app/index.html", href: "#missing", reason: "missing-fragment" },
      { page: "/404.html", href: "/easyproxy/guides/removed/", reason: "missing-page" },
    ]);
  });

  test("the docs site build runs the check", () => {
    const config = readFileSync(repoPath("docs-site/astro.config.mjs"), "utf8");
    expect(config).toContain('from "./src/integrations/internal-links.mjs"');
    expect(config).toMatch(/internalLinks\(\)/);
  });

  test("README, code-signing policy, telemetry guide, server reference, and structure doc match D1-D19", () => {
    const expectedPrivacy =
      "Privacy: easyproxy sends one anonymous daily usage summary (a per-day install hash that changes daily, version, release channel, platform, install channel, provider kind, coarse model family, active minutes and request, token and error counts; never prompts, model outputs, keys, accounts, hostnames or paths) to telemetry.easyproxy.me, and only after the person installing or operating it has seen the notice in the dashboard or an interactive CLI prompt and has not declined. It can be turned off in that notice, in the Windows installer (\"Send anonymous usage statistics\", checked by default), in Proxy details, or with epx telemetry disable, EPX_TELEMETRY=0 or DO_NOT_TRACK=1. Only project-wide aggregates of this anonymous data are public. A separate public leaderboard profile is off unless you connect one yourself (dashboard Home or epx telemetry profile connect); it shares only a chosen handle, display name and colour and your daily request, token and model-family totals, never your anonymous telemetry ID, and disconnecting deletes it. Everything else goes only to the providers and services you configure.";

    const readme = readFileSync(repoPath("README.md"), "utf8");
    expect(readme).not.toContain("will not transfer any information to other networked systems");
    expect(readme).toContain(expectedPrivacy + " See the [telemetry guide](https://aquilaxk.github.io/easyproxy/guides/telemetry/).");

    const manifest = JSON.parse(readFileSync(repoPath("readme/i18n-manifest.json"), "utf8")) as {
      locales: Record<string, { file: string; docsPath: string }>;
    };
    for (const entry of Object.values(manifest.locales)) {
      const localeReadme = readFileSync(repoPath(entry.file), "utf8");
      expect(localeReadme, entry.file).not.toContain("will not transfer any information to other networked systems");
      expect(localeReadme, entry.file).toContain(
        expectedPrivacy + " See the [telemetry guide](https://aquilaxk.github.io/easyproxy/" + entry.docsPath + "/guides/telemetry/).",
      );
    }

    const codeSigning = readFileSync(repoPath("docs-site/src/content/docs/reference/code-signing.md"), "utf8");
    expect(codeSigning).not.toContain("will not transfer any information to other networked systems");
    expect(codeSigning).not.toContain("carry none of your prompts,\ncredentials or usage data");
    // The page has its own Privacy heading, so the statement starts without the README's label.
    expect(codeSigning).toContain(expectedPrivacy.slice("Privacy: ".length));
    expect(codeSigning).not.toContain("\nPrivacy: easyproxy");
    expect(codeSigning).toContain("(/guides/telemetry/)");

    const trCodeSigning = readFileSync(repoPath("docs-site/src/content/docs/tr/reference/code-signing.md"), "utf8");
    expect(trCodeSigning).toContain("(/tr/guides/telemetry/)");

    const guide = readFileSync(repoPath("docs-site/src/content/docs/guides/telemetry.md"), "utf8");
    // D13: POST /api/telemetry/notice is removed; popup dismissal records nothing
    expect(guide).not.toContain("/api/telemetry/notice");
    expect(guide).toContain("records **nothing**");
    // D1: strictly after the UTC day of (decidedAt ?? noticeShownAt)
    expect(guide).toContain("day > formatUtcDay(decidedAt ?? noticeShownAt)");
    expect(guide).not.toContain("day < formatUtcDay(decidedAt ?? noticeShownAt)");
    // D2: env opt-out persists ineligibleThroughDay and deletes install id
    expect(guide).toContain("ineligibleThroughDay");
    // D3: version regex and dated preview vectors
    expect(guide).toContain("^\\d+\\.\\d+\\.\\d+(-preview\\.\\d{8}(\\.\\d+)?)?$");
    expect(guide).toContain("2.6.15-preview.20260701.1");
    expect(guide).toContain("2.7.9-preview.20260712.2");
    // D4 & D5: interactive TTY requirement and disclosure block
    expect(guide).toContain("tty_required");
    expect(guide).toContain("aquilaxk.github.io/easyproxy/dashboard");
    // D6, D7, D8, D9
    expect(guide).toContain("for every caller");
    expect(guide).toContain("AbortSignal");
    expect(guide).toContain("onEntry");
    expect(guide).toContain("mutatePersistedConfig");
    // D10: preview uses next eligible unsent day or previewEligible: false
    expect(guide).toContain("previewEligible");
    // D11: honors 429/503 Retry-After via retryAfterUntil
    expect(guide).toContain("retryAfterUntil");
    expect(guide).toContain("Retry-After");
    // D14: install-days and avgDailyActiveInstalls
    expect(guide).toContain("avgDailyActiveInstalls");
    expect(guide).toContain("install-days");
    // D15: small-cohort protection per day on distinct installs, subtraction risk
    expect(guide).toContain("daily_models");
    expect(guide).toContain("10 distinct\n  installs");
    expect(guide).not.toContain("10 install-days");
    expect(guide).toContain("subtraction");
    // D16 & D19: 120 reports per hour per salted hourly key; IPv6 keyed on the /64
    expect(guide).toContain("/64 prefix");
    expect(guide).toContain("120 reports per hour");
    expect(guide).not.toContain("30 reports per hour");
    expect(guide).toContain("RATE_LIMIT_SALT");
    // D17: self-reported and unauthenticated
    expect(guide).toContain("self-reported by easyproxy installs");
    expect(guide).toContain("unauthenticated");
    // D18: collector-first rollout
    expect(guide).toContain("collector-first");

    const serverDoc = readFileSync(repoPath("docs-site/src/content/docs/reference/configuration/server.md"), "utf8");
    expect(serverDoc).toContain("day > formatUtcDay(decidedAt ?? noticeShownAt)");
    expect(serverDoc).toContain("ineligibleThroughDay");
    expect(serverDoc).toContain("tty_required");
    for (const locale of ["fr", "ja", "ko", "ru", "tr", "zh-cn", "zh-tw"]) {
      const localizedServer = readFileSync(
        repoPath("docs-site/src/content/docs/" + locale + "/reference/configuration/server.md"),
        "utf8",
      );
      expect(localizedServer, locale).toContain("ineligibleThroughDay");
    }

    const structureDoc = readFileSync(repoPath("structure/telemetry.md"), "utf8");
    expect(structureDoc).not.toContain("/api/telemetry/notice");
    for (const token of [
      "day > formatUtcDay(decidedAt ?? noticeShownAt)",
      "ineligibleThroughDay",
      "^\\d+\\.\\d+\\.\\d+(-preview\\.\\d{8}(\\.\\d+)?)?$",
      "tty_required",
      "previewEligible",
      "retryAfterUntil",
      "avgDailyActiveInstalls",
      "120 reports/hour",
      "self-reported",
      "collector-first",
    ]) {
      expect(structureDoc).toContain(token);
    }
  });
});
