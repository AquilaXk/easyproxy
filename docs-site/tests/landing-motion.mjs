// Run against the docs dev server with PLAYWRIGHT_CORE pointing to an installed
// playwright-core entry and CHROME_PATH pointing to a Chromium executable.
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_CORE).href);
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, headless: true });
const url = process.env.DOCS_URL ?? 'http://127.0.0.1:4317/easyproxy/';
const pause = (page, ms = 150) => page.waitForTimeout(ms);
const withHeaderCount = html => html.replace(/<a class="github-link[\s\S]*?<\/a>/, link => {
  const scope = link.match(/<span class="gh-main([^\"]*)"/)?.[1];
  assert.ok(scope?.includes('astro-'), 'header star fixture retains the component scope');
  const withoutCount = link.replace(/<span class="gh-count[^>]*data-gh-stars="\d+"[^>]*>[^<]*<\/span>/, '');
  return withoutCount.replace('</a>', `<span class="gh-count${scope}" data-gh-stars="18300" aria-hidden="true">18.3k</span></a>`);
});
const open = async (page, waitUntil = 'load') => {
  // Keep the counter test deterministic when GitHub is unavailable at build time.
  await page.route(url, async (route) => {
    const response = await route.fetch();
    const html = await response.text();
    const landing = html.replace(/<a class="lp-github-cta"[\s\S]*?<\/a>/, (link) => {
      const withoutCount = link.replace(/<span data-gh-stars="\d+">[^<]*<\/span>/, '');
      return withoutCount.replace('</a>', '<span data-gh-stars="18300">18.3k</span></a>');
    });
    const body = withHeaderCount(landing);
    await route.fulfill({ response, body });
  });
  await page.goto(url, { waitUntil });
};
try {
  // On docs pages Starlight's fixed menu button must not cover the GitHub link.
  for (const width of [320, 375, 414, 640, 768, 799]) {
    const docsHeader = await browser.newPage({ viewport: { width, height: 800 }, reducedMotion: 'reduce' });
    await docsHeader.route('https://api.github.com/**', route => route.abort());
    const docsUrl = new URL('guides/providers/', url).href;
    await docsHeader.route(docsUrl, async route => {
      const response = await route.fetch();
      await route.fulfill({ response, body: withHeaderCount(await response.text()) });
    });
    await docsHeader.goto(docsUrl, { waitUntil: 'load' });
    const github = docsHeader.locator('.github-link');
    const hitTest = await github.evaluate(el => {
      const rect = el.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      const menu = document.querySelector('starlight-menu-button button').getBoundingClientRect();
      return { receivesPointer: !!hit && el.contains(hit), linkRight: rect.right, menuLeft: menu.left };
    });
    assert.equal(hitTest.receivesPointer, true, `GitHub link receives pointer input at ${width}px`);
    assert.ok(hitTest.linkRight <= hitTest.menuLeft + 1, `GitHub link does not overlap the docs menu at ${width}px`);
    await github.click({ trial: true, timeout: 2000 });
    await docsHeader.close();
  }

  // A short desktop viewport must keep the entire dropdown reachable by keyboard,
  // and reduced motion must also stop the two sliding navigation highlights.
  const shortNav = await browser.newPage({ viewport: { width: 1280, height: 360 }, reducedMotion: 'reduce' });
  await shortNav.route('https://api.github.com/**', route => route.abort());
  await shortNav.goto(new URL('guides/providers/', url).href, { waitUntil: 'load' });
  await shortNav.locator('[aria-controls="nav-drop-2"]').click();
  const referencePanel = shortNav.locator('#nav-drop-2 .nav-panel');
  const referenceLinks = referencePanel.locator('ul a');
  await referenceLinks.first().focus();
  for (let i = 1; i < await referenceLinks.count(); i++) await shortNav.keyboard.press('Tab');
  assert.equal(await referenceLinks.last().evaluate(el => el === document.activeElement), true, 'Tab reaches the last reference link');
  const shortNavState = await referencePanel.evaluate(panel => {
    const link = document.activeElement.getBoundingClientRect();
    const rect = panel.getBoundingClientRect();
    const highlight = panel.querySelector('.nav-hl');
    const topHighlight = document.querySelector('.nav-top-hl');
    const hlRect = highlight.getBoundingClientRect();
    return { bottom: rect.bottom, viewport: innerHeight, overflow: getComputedStyle(panel).overflowY,
      scrollTop: panel.scrollTop, linkTop: link.top, linkBottom: link.bottom, panelTop: rect.top,
      highlightTop: hlRect.top, highlightTransitions: getComputedStyle(highlight).transitionDuration,
      topTransitions: getComputedStyle(topHighlight).transitionDuration };
  });
  assert.ok(shortNavState.bottom <= shortNavState.viewport + 1, `dropdown fits viewport: ${JSON.stringify(shortNavState)}`);
  assert.equal(shortNavState.overflow, 'auto', 'dropdown scrolls when its contents exceed the viewport');
  assert.ok(shortNavState.scrollTop > 0 && shortNavState.linkTop >= shortNavState.panelTop && shortNavState.linkBottom <= shortNavState.bottom,
    `last keyboard-focused link is visible: ${JSON.stringify(shortNavState)}`);
  assert.ok(Math.abs(shortNavState.highlightTop - shortNavState.linkTop) <= 2, `highlight follows the scrolled link: ${JSON.stringify(shortNavState)}`);
  for (const transitions of [shortNavState.highlightTransitions, shortNavState.topTransitions]) {
    assert.ok(transitions.split(',').every(duration => parseFloat(duration) === 0), `reduced-motion highlights do not animate: ${transitions}`);
  }
  await shortNav.close();

  const animatedNav = await browser.newPage({ viewport: { width: 1280, height: 360 }, reducedMotion: 'no-preference' });
  await animatedNav.route('https://api.github.com/**', route => route.abort());
  await animatedNav.goto(new URL('guides/providers/', url).href, { waitUntil: 'load' });
  await animatedNav.locator('[aria-controls="nav-drop-2"]').click();
  const animatedPanel = animatedNav.locator('#nav-drop-2 .nav-panel');
  const animatedLinks = animatedPanel.locator('ul a');
  await animatedLinks.first().focus();
  for (let i = 1; i < await animatedLinks.count(); i++) await animatedNav.keyboard.press('Tab');
  await animatedNav.waitForFunction(() => {
    const panel = document.querySelector('#nav-drop-2 .nav-panel');
    const highlight = panel.querySelector('.nav-hl').getBoundingClientRect();
    const link = document.activeElement.getBoundingClientRect();
    return panel.scrollTop > 0 && Math.abs(highlight.top - link.top) <= 2;
  }, null, { timeout: 3000 });
  await animatedNav.close();

  // The desktop header must contain its controls even when translations are wide.
  // Cover both the landing and docs headers at the nav breakpoint and wide rail cap.
  for (const locale of ['', 'es/', 'fr/', 'ko/', 'zh-cn/', 'zh-tw/', 'ru/', 'ja/', 'tr/']) {
    for (const path of ['', 'guides/providers/']) {
      for (const width of [1152, 1180, 1280, 1920, 2560]) {
        const navPage = await browser.newPage({ viewport: { width, height: 900 }, reducedMotion: 'reduce' });
        await navPage.route('https://api.github.com/**', route => route.abort());
        const navUrl = new URL(`${locale}${path}`, url).href;
        await navPage.route(navUrl, async route => {
          const response = await route.fetch();
          const html = await response.text();
          const body = withHeaderCount(html);
          await route.fulfill({ response, body });
        });
        await navPage.goto(navUrl, { waitUntil: 'load' });
        await navPage.evaluate(() => document.fonts.ready);
        const bounds = await navPage.evaluate(() => {
          const bar = document.querySelector('header.header > .header');
          const barRect = bar.getBoundingClientRect();
          const items = [...bar.children].filter(el => getComputedStyle(el).display !== 'none').map(el => {
            const rect = el.getBoundingClientRect();
            return { name: el.className, left: rect.left - barRect.left, right: rect.right - barRect.right };
          });
          const nav = bar.querySelector('.glass-nav');
          if (nav && getComputedStyle(nav).display !== 'none') {
            const navRect = nav.getBoundingClientRect();
            for (const el of nav.querySelectorAll(':scope > ul > li > .nav-link')) {
              const rect = el.getBoundingClientRect();
              items.push({ name: `nav control ${el.textContent.trim()}`,
                left: rect.left - navRect.left, right: rect.right - navRect.right });
            }
          }
          return items;
        });
        for (const item of bounds) {
          assert.ok(item.left >= -1 && item.right <= 1,
            `${locale || 'en/'}${path} ${width}px: ${item.name} escapes header: ${JSON.stringify(item)}`);
        }
        await navPage.close();
      }
    }
  }

  const cssPage = await browser.newPage({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });
  await open(cssPage);
  await cssPage.locator('.lp-menu-btn').focus();
  await cssPage.keyboard.press('Enter');
  const summary = cssPage.locator('.lp-menu-group > summary').first();
  await summary.focus();
  await cssPage.keyboard.press('Enter');
  assert.equal(await summary.locator('..').getAttribute('open'), '', 'accordion opens by keyboard');
  assert.equal(await summary.locator('svg').evaluate(el => getComputedStyle(el).transitionDuration), '0s', 'accordion arrow does not animate');
  await cssPage.keyboard.press('Escape');
  await cssPage.close();
  const headerPage = await browser.newPage({ viewport: { width: 1280, height: 800 }, reducedMotion: 'no-preference' });
  await open(headerPage, 'domcontentloaded');
  await headerPage.waitForFunction(() => document.querySelector('.github-link [data-gh-stars]')?.style.filter);
  await headerPage.emulateMedia({ reducedMotion: 'reduce' });
  await pause(headerPage);
  const headerCount = headerPage.locator('.github-link [data-gh-stars]');
  assert.equal(await headerCount.textContent(), '18.3k', 'header counter finishes immediately');
  assert.deepEqual(await headerCount.evaluate(el => [el.style.filter, el.style.transform]), ['', '']);
  await pause(headerPage, 400);
  assert.equal(await headerCount.textContent(), '18.3k', 'header counter stays final');
  await headerPage.close();

  const reduced = await browser.newPage({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });
  await open(reduced);
  const menu = reduced.locator('.lp-menu-btn');
  await menu.focus();
  await reduced.keyboard.press('Enter');
  assert.equal(await menu.getAttribute('aria-expanded'), 'true');
  await reduced.keyboard.press('Tab');
  assert.equal(await reduced.evaluate(() => document.activeElement?.closest('#lp-menu-panel') !== null), true, 'open menu reachable by keyboard');
  await reduced.keyboard.press('Escape');
  assert.equal(await menu.getAttribute('aria-expanded'), 'false');
  assert.equal(await menu.evaluate(el => document.activeElement === el), true, 'Escape restores focus');
  await reduced.keyboard.press('Tab');
  assert.equal(await reduced.evaluate(() => document.activeElement?.closest('#lp-menu-panel') === null), true, 'closed menu is not tabbable');
  await reduced.close();

  // Regression guard: 320px narrow mobile header clearance & zh-cn CJK headline wrapping.
  const narrowZh = await browser.newPage({ viewport: { width: 320, height: 700 }, reducedMotion: 'reduce' });
  await narrowZh.route('https://api.github.com/**', route => route.abort());
  await narrowZh.goto(new URL('zh-cn/', url).href, { waitUntil: 'load' });
  const narrowMetrics = await narrowZh.evaluate(() => {
    const title = document.querySelector('.site-title')?.getBoundingClientRect();
    const search = document.querySelector('button[data-open-modal]')?.getBoundingClientRect();
    const h1 = document.querySelector('.lp-hero-copy h1')?.getBoundingClientRect();
    const sub = document.querySelector('.lp-sub')?.getBoundingClientRect();
    return {
      overflow: document.documentElement.scrollWidth - innerWidth,
      titleSearchGap: title && search ? search.left - title.right : -1,
      h1Right: h1?.right ?? 999,
      subRight: sub?.right ?? 999,
      vw: innerWidth,
    };
  });
  assert.equal(narrowMetrics.overflow, 0, `zh-cn 320px has no page overflow: ${JSON.stringify(narrowMetrics)}`);
  assert.ok(narrowMetrics.titleSearchGap >= 0, `320px site title clears Search button: ${JSON.stringify(narrowMetrics)}`);
  assert.ok(narrowMetrics.h1Right <= narrowMetrics.vw + 1, `zh-cn 320px h1 stays inside viewport: ${JSON.stringify(narrowMetrics)}`);
  assert.ok(narrowMetrics.subRight <= narrowMetrics.vw + 1, `zh-cn 320px subtitle stays inside viewport: ${JSON.stringify(narrowMetrics)}`);
  await narrowZh.close();

  // Regression guard: inverted Download card link WCAG AA contrast (light + dark),
  // quickstart reveal on sticky pin, demo tabs keyboard + Pause/Play, and copy fallback.
  const uxContrast = (fgCss, bgCss) => {
    const parse = (s) => {
      const m = s.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
      if (m) return [+m[1], +m[2], +m[3]];
      // color-mix() computes to color(srgb r g b) with 0-1 channels
      const c = s.match(/color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)/);
      return c ? [+c[1] * 255, +c[2] * 255, +c[3] * 255] : null;
    };
    const lum = ([r, g, b]) => [r, g, b].reduce((acc, c, i) => {
      const v = c / 255;
      const lin = v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
      return acc + lin * [0.2126, 0.7152, 0.0722][i];
    }, 0);
    const l1 = lum(parse(fgCss));
    const l2 = lum(parse(bgCss));
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  };
  for (const theme of ['light', 'dark']) {
    const uxPage = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'no-preference' });
    await uxPage.addInitScript((t) => localStorage.setItem('starlight-theme', t), theme);
    await uxPage.route('https://api.github.com/**', route => route.abort());
    await open(uxPage);
    const altColors = await uxPage.evaluate(() => {
      const card = document.querySelector('.lp-dl-card[data-recommended]');
      const alt = card?.querySelector('.lp-dl-alt');
      return card && alt ? { fg: getComputedStyle(alt).color, bg: getComputedStyle(card).backgroundColor } : null;
    });
    assert.ok(altColors, `recommended download card alt link exists (${theme})`);
    const ratio = uxContrast(altColors.fg, altColors.bg);
    assert.ok(ratio >= 4.5, `download alt link meets WCAG AA in ${theme} (${ratio.toFixed(2)}:1)`);

    // Demo tabs keyboard navigation, active panel tabindex, and Pause/Play poster toggle.
    const tab0 = uxPage.locator('.lp-demo-tab').nth(0);
    await tab0.focus();
    await uxPage.keyboard.press('ArrowRight');
    assert.equal((await uxPage.locator('.lp-demo-tab[aria-selected="true"]').textContent())?.trim(), 'Claude Code', 'ArrowRight selects the next tab');
    assert.equal(await uxPage.locator('.lp-demo-panel').nth(1).getAttribute('tabindex'), '0', 'active tabpanel is keyboard focusable');
    assert.equal(await uxPage.locator('.lp-demo-panel').nth(0).getAttribute('tabindex'), null, 'hidden tabpanel removes tabindex');
    await uxPage.keyboard.press('End');
    assert.equal((await uxPage.locator('.lp-demo-tab[aria-selected="true"]').textContent())?.trim(), 'Grok Build', 'End selects last tab');
    await uxPage.keyboard.press('Home');
    assert.equal((await uxPage.locator('.lp-demo-tab[aria-selected="true"]').textContent())?.trim(), 'Codex App', 'Home selects first tab');
    await uxPage.locator('.lp-demo-pause').click();
    assert.equal(await uxPage.locator('.lp-demo-pause').getAttribute('aria-pressed'), null, 'Pause/Play label-swap button omits aria-pressed');
    assert.equal(await uxPage.locator('.lp-demo-pause').getAttribute('data-paused'), '', 'Pause sets data-paused');
    assert.equal((await uxPage.locator('.lp-demo-pause').textContent())?.trim(), 'Play animation', 'Pause swaps label to Play animation');
    const pausedSrcs = await uxPage.evaluate(() =>
      Array.from(document.querySelectorAll('.lp-demo-panel img[data-poster]')).map(img => img.getAttribute('src'))
    );
    assert.ok(pausedSrcs.every(src => src?.endsWith('.webp')), `Pause swaps demo GIFs to static WebP posters: ${JSON.stringify(pausedSrcs)}`);

    // Copy button fallback when navigator.clipboard is unavailable + failure feedback.
    const copyResult = await uxPage.evaluate(async () => {
      const btn = document.querySelector('.lp-copy-btn');
      const status = btn.nextElementSibling;
      Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
      btn.focus();
      btn.click();
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const fallback = {
        copied: btn.hasAttribute('data-copied'),
        statusRole: status?.getAttribute('role'),
        statusText: status?.textContent?.trim(),
        focusRestored: document.activeElement === btn,
      };
      const origExec = document.execCommand;
      document.execCommand = () => false;
      btn.click();
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const failed = {
        failed: btn.hasAttribute('data-failed'),
        statusText: status?.textContent?.trim(),
      };
      document.execCommand = origExec;
      return { fallback, failed };
    });
    assert.equal(copyResult.fallback.copied, true, `copy fallback succeeds without navigator.clipboard (${theme})`);
    assert.equal(copyResult.fallback.statusRole, 'status', 'copy status region uses role=status');
    assert.ok(copyResult.fallback.statusText.length > 0, 'copy announces success in status region');
    assert.equal(copyResult.fallback.focusRestored, true, 'legacyCopy restores button focus');
    assert.equal(copyResult.failed.failed, true, 'copy failure sets data-failed');
    assert.ok(copyResult.failed.statusText.length > 0, 'copy announces failure in status region');
    await uxPage.close();
  }

  // Regression guard: the landing has no horizontal overflow, the download section
  // hydrates release data (also when it arrives late), and "Other platforms" expands.
  for (const viewport of [
    { width: 1440, height: 900 },
    { width: 1280, height: 720 },
    { width: 1280, height: 600 },
    { width: 390, height: 844 },
  ]) {
    const downloadPage = await browser.newPage({ viewport, reducedMotion: 'no-preference' });
    let releaseResolve;
    const releaseReady = new Promise((r) => { releaseResolve = r; });
    await downloadPage.route('https://api.github.com/**', async route => {
      if (route.request().url().endsWith('/releases/latest')) {
        // Delay release hydration on the 1280x720 pass so we also cover late-arriving version copy.
        if (viewport.height === 720) await releaseReady;
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ tag_name: 'v0.1.0', assets: [] }),
        });
      }
      return route.abort();
    });
    await open(downloadPage);
    assert.equal(
      await downloadPage.evaluate(() => document.documentElement.scrollWidth - innerWidth),
      0,
      `landing has no horizontal overflow (${viewport.width}x${viewport.height})`,
    );
    await downloadPage.locator('#download').scrollIntoViewIfNeeded();
    if (viewport.height === 720) releaseResolve();
    await downloadPage.waitForFunction(() => !document.querySelector('[data-lp-version-wrap]')?.hasAttribute('hidden'));

    // Expanding "Other platforms" must show the moved secondary download cards.
    if (await downloadPage.locator('.lp-dl-more').isVisible()) {
      await downloadPage.locator('.lp-dl-more > summary').click();
      const movedCards = downloadPage.locator('.lp-dl-more .lp-dl-card');
      assert.ok(await movedCards.count() > 0, `Other platforms contains secondary download cards (${viewport.width}x${viewport.height})`);
      assert.equal(await movedCards.first().isVisible(), true, 'moved download card is visible once expanded');
      await downloadPage.locator('.lp-dl-more > summary').click();
    }

    // The macOS card keeps the unsigned first-launch hint next to the download.
    const macNote = await downloadPage.locator('.lp-dl-card[data-platform="macos"], .lp-dl-more .lp-dl-card[data-platform="macos"]').first().textContent();
    assert.ok(macNote.includes('xattr -dr com.apple.quarantine'), 'macOS card shows the quarantine command');

    // Redesigned translucent sea hero, connectivity topology map, bento grid, and closing sea CTA.
    const redesignMetrics = await downloadPage.evaluate(() => {
      const activeTheme = document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
      const inactiveTheme = activeTheme === 'light' ? 'dark' : 'light';
      const heroSeaImg = document.querySelector(`[data-sea="hero"] .lp-field-${activeTheme} img`);
      const inactiveHeroImg = document.querySelector(`[data-sea="hero"] .lp-field-${inactiveTheme} img`);
      const ctaSeaImg = document.querySelector(`[data-sea="cta"] .lp-field-${activeTheme} img`);
      return {
        activeTheme,
        hasHeroField: Boolean(document.querySelector('.lp-hero-field')),
        hasSeaPanels: document.querySelectorAll('[data-sea]').length,
        hasLegacyCloud: document.querySelectorAll('[data-cloud], .lp-cloud-cta').length,
        heroSeaLoaded: Boolean(heroSeaImg && heroSeaImg.complete && heroSeaImg.naturalWidth > 0),
        inactiveHeroSkipped: Boolean(inactiveHeroImg && inactiveHeroImg.naturalWidth === 0),
        heroSeaSrc: heroSeaImg?.currentSrc ?? '',
        ctaSeaSrc: ctaSeaImg?.getAttribute('src') ?? '',
        hasReducedPosterSources: document.querySelectorAll('[data-sea] source[media="(prefers-reduced-motion: reduce)"]').length,
        hasTopology: document.querySelectorAll('.epx-topo-grid .epx-topo-card').length,
        hasBentoCells: document.querySelectorAll('.epx-grid .epx-card').length,
        hasClosingCta: Boolean(document.querySelector('.lp-sea-cta')),
        hasDefaultPort: document.body.textContent?.includes('10100') ?? false,
        hasWrongPort: document.body.textContent?.includes('8317') ?? false,
        firstLogBarColor: getComputedStyle(document.querySelector('.epx-vis-telemetry tbody tr:first-child .epx-latency-bar')).backgroundColor,
      };
    });
    assert.equal(redesignMetrics.hasHeroField, true, 'sea hero card renders');
    assert.equal(redesignMetrics.hasSeaPanels, 2, 'hero and closing CTA mount animated sea backdrops');
    assert.equal(redesignMetrics.hasLegacyCloud, 0, 'legacy sky/cloud backdrop elements are removed');
    assert.equal(redesignMetrics.heroSeaLoaded, true, 'active theme hero animated sea WebP loads cleanly');
    assert.equal(redesignMetrics.inactiveHeroSkipped, true, 'inactive theme hero sea WebP is not eagerly fetched');
    assert.ok(redesignMetrics.heroSeaSrc.endsWith(`hero-sea-${redesignMetrics.activeTheme}.webp`), `hero sea loads active animated WebP: ${redesignMetrics.heroSeaSrc}`);
    assert.ok(redesignMetrics.ctaSeaSrc.endsWith(`hero-sea-${redesignMetrics.activeTheme}.webp`), `closing CTA mounts active animated WebP: ${redesignMetrics.ctaSeaSrc}`);
    assert.equal(redesignMetrics.hasReducedPosterSources, 4, 'hero and CTA provide light+dark static reduced-motion sea posters');
    assert.equal(redesignMetrics.hasTopology, 4, 'connectivity topology map renders hub + 3 target nodes');
    assert.ok(redesignMetrics.hasBentoCells >= 8, `feature bento grid renders illustrated cards: ${redesignMetrics.hasBentoCells}`);
    assert.equal(redesignMetrics.hasClosingCta, true, 'closing sea CTA renders');
    assert.equal(redesignMetrics.hasDefaultPort, true, 'landing shows EasyProxy default port 10100');
    assert.equal(redesignMetrics.hasWrongPort, false, 'landing does not show wrong proxy port 8317');
    assert.equal(redesignMetrics.firstLogBarColor, 'rgb(255, 107, 26)', 'first request-log bento bar carries warm accent');
    await downloadPage.close();
  }

  // Regression guard: 320px narrow mobile across all 9 locales under no-preference motion
  // (split headings active), mobile CLI pill unwrapped, 2x2 demo dock visible, gutter resize hydration,
  // and single-theme / reduced-motion sea backdrop loading and transitions.
  for (const locale of ['', 'es/', 'fr/', 'ko/', 'zh-cn/', 'zh-tw/', 'ru/', 'ja/', 'tr/']) {
    const mobPage = await browser.newPage({ viewport: { width: 320, height: 844 }, reducedMotion: 'no-preference' });
    await mobPage.route('https://api.github.com/**', route => route.abort());
    await mobPage.goto(new URL(locale, url).href, { waitUntil: 'load' });
    await mobPage.evaluate(() => document.fonts.ready);
    const mobMetrics = await mobPage.evaluate(() => {
      const dlCmd = document.querySelector('.lp-dl-cmd code');
      const demoTabs = document.querySelector('.lp-demo-tabs');
      const poolArt = document.querySelector('.epx-vis-quota');
      const clippedTab = Array.from(document.querySelectorAll('.lp-demo-tab'))
        .map((el) => ({ label: el.textContent?.trim(), overflow: Math.round(el.scrollWidth - el.clientWidth) }))
        .filter((item) => item.overflow > 1);
      const clippedPill = Array.from(document.querySelectorAll('.epx-vis-matrix .epx-matrix-tile'))
        .map((el) => ({ label: el.textContent?.trim(), overflow: Math.round(el.scrollWidth - el.clientWidth) }))
        .filter((item) => item.overflow > 1);
      return {
        overflow: document.documentElement.scrollWidth - window.innerWidth,
        dlClipped: dlCmd ? dlCmd.scrollWidth - dlCmd.clientWidth : 0,
        demoTabsOverflow: demoTabs ? demoTabs.scrollWidth - demoTabs.clientWidth : 0,
        poolOverflow: poolArt ? Math.round(poolArt.scrollWidth - poolArt.clientWidth) : 0,
        clippedTab,
        clippedPill,
      };
    });
    assert.equal(mobMetrics.overflow, 0, `${locale || 'en/'} 320px no-preference has zero horizontal overflow: ${JSON.stringify(mobMetrics)}`);
    assert.equal(mobMetrics.dlClipped, 0, `${locale || 'en/'} 320px hero install command is not clipped: ${JSON.stringify(mobMetrics)}`);
    assert.equal(mobMetrics.demoTabsOverflow, 0, `${locale || 'en/'} 320px demo dock tabs stay visible without horizontal clip: ${JSON.stringify(mobMetrics)}`);
    assert.deepEqual(mobMetrics.clippedTab, [], `${locale || 'en/'} 320px demo dock tab labels do not clip: ${JSON.stringify(mobMetrics.clippedTab)}`);
    assert.ok(mobMetrics.poolOverflow <= 1, `${locale || 'en/'} 320px account pool bento art does not clip: ${JSON.stringify(mobMetrics)}`);
    assert.deepEqual(mobMetrics.clippedPill, [], `${locale || 'en/'} 320px bento tool/auth pills do not clip: ${JSON.stringify(mobMetrics.clippedPill)}`);
    await mobPage.close();
  }

  const resiliencePage = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'no-preference', colorScheme: 'dark' });
  const pageErrors = [];
  const darkColdSeaRequests = [];
  resiliencePage.on('pageerror', (err) => pageErrors.push(String(err)));
  resiliencePage.on('request', (req) => {
    if (req.url().includes('hero-sea-')) darkColdSeaRequests.push(req.url().split('/').pop());
  });
  await resiliencePage.route('https://api.github.com/**', route => route.abort());
  await open(resiliencePage);
  await resiliencePage.waitForFunction(() => {
    const img = document.querySelector('[data-sea="hero"] .lp-field-dark img');
    return Boolean(img && img.complete && img.naturalWidth > 0);
  }, null, { timeout: 5000 });
  assert.equal(darkColdSeaRequests.includes('hero-sea-dark.webp'), true, `dark cold load fetches dark sea WebP: ${JSON.stringify(darkColdSeaRequests)}`);
  assert.equal(darkColdSeaRequests.some((name) => name.includes('light')), false, `dark cold load does not fetch inactive light sea assets: ${JSON.stringify(darkColdSeaRequests)}`);

  // Verify live animation actually updates rendered hero pixels under no-preference motion.
  const animShotA = await resiliencePage.locator('.lp-hero-field').screenshot();
  await pause(resiliencePage, 450);
  const animShotB = await resiliencePage.locator('.lp-hero-field').screenshot();
  assert.equal(Buffer.compare(animShotA, animShotB) !== 0, true, 'animated sea backdrop visibly updates across frames');

  // Verify light cold load only fetches light sea assets (no inactive dark WebP download).
  const lightColdPage = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'no-preference' });
  const lightColdSeaRequests = [];
  await lightColdPage.addInitScript(() => { localStorage.setItem('starlight-theme', 'light'); });
  lightColdPage.on('request', (req) => {
    if (req.url().includes('hero-sea-')) lightColdSeaRequests.push(req.url().split('/').pop());
  });
  await lightColdPage.route('https://api.github.com/**', route => route.abort());
  await open(lightColdPage);
  await lightColdPage.waitForFunction(() => {
    const img = document.querySelector('[data-sea="hero"] .lp-field-light img');
    return Boolean(img && img.complete && img.naturalWidth > 0 && img.currentSrc.endsWith('hero-sea-light.webp'));
  }, null, { timeout: 5000 });
  assert.equal(lightColdSeaRequests.includes('hero-sea-light.webp'), true, `light cold load fetches light sea WebP: ${JSON.stringify(lightColdSeaRequests)}`);
  assert.equal(lightColdSeaRequests.some((name) => name.includes('dark')), false, `light cold load does not fetch inactive dark sea assets: ${JSON.stringify(lightColdSeaRequests)}`);
  await lightColdPage.close();

  await resiliencePage.setViewportSize({ width: 1920, height: 900 });
  await pause(resiliencePage, 150);
  const resilience = await resiliencePage.evaluate(() => {
    const gutTrack = document.querySelector('.epx-rail-stream--left .epx-stream-loop');
    return {
      gutReady: gutTrack?.getAttribute('data-roll-ready'),
      gutHeight: gutTrack?.offsetHeight ?? 0,
    };
  });
  assert.equal(resilience.gutReady, '1', 'rolling gutter hydrates after resizing from 1440px to 1920px');
  assert.ok(resilience.gutHeight >= 900, `rolling gutter duplicates past viewport height: ${resilience.gutHeight}`);

  // Reduced motion swaps animated sea WebPs to crisp static posters across dark and light themes.
  await resiliencePage.emulateMedia({ reducedMotion: 'reduce' });
  await resiliencePage.waitForFunction(() =>
    document.querySelector('[data-sea="hero"] .lp-field-dark img')?.currentSrc?.endsWith('hero-sea-dark-poster.webp'),
    null,
    { timeout: 3000 },
  );
  await resiliencePage.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
  await resiliencePage.waitForFunction(() => {
    const img = document.querySelector('[data-sea="hero"] .lp-field-light img');
    return Boolean(img && img.complete && img.naturalWidth > 0 && img.currentSrc.endsWith('hero-sea-light-poster.webp'));
  }, null, { timeout: 3000 });
  await resiliencePage.emulateMedia({ reducedMotion: 'no-preference' });
  await resiliencePage.waitForFunction(() => {
    const img = document.querySelector('[data-sea="hero"] .lp-field-light img');
    return Boolean(img && img.complete && img.naturalWidth > 0 && img.currentSrc.endsWith('hero-sea-light.webp'));
  }, null, { timeout: 3000 });
  await resiliencePage.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });

  // Closing CTA lazy-loads its animated sea backdrop cleanly when scrolled into view.
  await resiliencePage.locator('.lp-sea-cta').scrollIntoViewIfNeeded();
  await resiliencePage.waitForFunction(() => {
    const img = document.querySelector('[data-sea="cta"] .lp-field-dark img');
    return Boolean(img && img.complete && img.naturalWidth > 0 && img.currentSrc.endsWith('hero-sea-dark.webp'));
  }, null, { timeout: 5000 });
  assert.deepEqual(pageErrors, [], `no uncaught errors during resize/theme/motion transitions: ${JSON.stringify(pageErrors)}`);

  await resiliencePage.setViewportSize({ width: 1440, height: 900 });
  await resiliencePage.locator('.epx-vis-preview').scrollIntoViewIfNeeded();
  await resiliencePage.waitForFunction(() => {
    const img = document.querySelector('.epx-vis-preview img');
    return Boolean(img && img.complete && img.naturalWidth > 0);
  }, null, { timeout: 5000 });
  await pause(resiliencePage, 80);
  const bentoCheck = await resiliencePage.evaluate(() => {
    const cells = Array.from(document.querySelectorAll('.epx-grid .epx-card'));
    const card3Art = document.querySelector('.epx-vis-preview');
    const card3Img = card3Art?.querySelector('img');
    const card4Art = document.querySelector('.epx-vis-roster');
    const card3ArtRect = card3Art?.getBoundingClientRect();
    const card3ImgRect = card3Img?.getBoundingClientRect();
    const card4ArtRect = card4Art?.getBoundingClientRect();
    const pills = (cell) => Array.from(cell?.querySelectorAll('.epx-vis-matrix .epx-matrix-tile') ?? []).map((el) => el.textContent?.trim());
    return {
      cardCount: cells.length,
      card3Fit: card3Img ? getComputedStyle(card3Img).objectFit : '',
      card3FillRatio: card3ArtRect && card3ImgRect && card3ArtRect.width > 0 ? card3ImgRect.width / card3ArtRect.width : 0,
      row2ArtHeightDiff: card3ArtRect && card4ArtRect ? Math.abs(card3ArtRect.height - card4ArtRect.height) : 999,
      card8Title: cells[7]?.querySelector('h3')?.textContent?.trim(),
      card8Pills: pills(cells[7]),
      card9Title: cells[8]?.querySelector('h3')?.textContent?.trim(),
      card9Pills: pills(cells[8]),
    };
  });
  assert.equal(bentoCheck.cardCount, 9, `bento grid renders 9 cards: ${bentoCheck.cardCount}`);
  assert.equal(bentoCheck.card3Fit, 'contain', 'bento card 3 picker screenshot stays unclipped');
  assert.ok(bentoCheck.card3FillRatio >= 0.6, `bento card 3 picker fills >=60% of art stage width: ratio=${bentoCheck.card3FillRatio}`);
  assert.ok(bentoCheck.row2ArtHeightDiff <= 1, `bento row 2 art panels stay horizontally aligned: diff=${bentoCheck.row2ArtHeightDiff}px`);
  assert.equal(bentoCheck.card8Title, 'OAuth or API key', 'bento card 8 is OAuth or API key');
  assert.deepEqual(bentoCheck.card8Pills, ['xAI · OAuth', 'Anthropic · OAuth', 'Kimi · OAuth', 'ChatGPT · API key'], 'bento card 8 pills match auth copy');
  assert.equal(bentoCheck.card9Title, 'Other tools', 'bento card 9 is Other tools');
  assert.deepEqual(bentoCheck.card9Pills, ['OpenCode', 'Cline · Kilo', 'Pi · Hermes', 'epx export'], 'bento card 9 pills match tool export copy');

  // Regression guard: site-theme docs table styles never leak into .epx-vis-telemetry in light or dark mode,
  // and tablet 2-column bento spans the odd 9th card full-width without leaving an orphan gap.
  for (const theme of ['light', 'dark']) {
    await resiliencePage.evaluate((t) => { document.documentElement.dataset.theme = t; }, theme);
    const logTh = await resiliencePage.evaluate(() => {
      const th = document.querySelector('.epx-vis-telemetry th');
      const s = th ? getComputedStyle(th) : null;
      return s ? { bg: s.backgroundColor, padTop: s.paddingTop } : null;
    });
    assert.equal(logTh?.bg, 'rgba(0, 0, 0, 0)', `bento card 7 table header stays transparent in ${theme}: ${JSON.stringify(logTh)}`);
    assert.equal(logTh?.padTop, '0px', `bento card 7 table header keeps compact padding in ${theme}: ${JSON.stringify(logTh)}`);
  }
  for (const width of [820, 1024]) {
    await resiliencePage.setViewportSize({ width, height: 900 });
    const tabletBento = await resiliencePage.evaluate(() => {
      const gridW = document.querySelector('.epx-grid')?.getBoundingClientRect().width ?? 0;
      const card9W = document.querySelectorAll('.epx-grid .epx-card')[8]?.getBoundingClientRect().width ?? 0;
      return { width: window.innerWidth, ratio: gridW > 0 ? card9W / gridW : 0 };
    });
    assert.ok(tabletBento.ratio >= 0.95, `tablet ${width}px spans odd card 9 full width (no orphan): ${JSON.stringify(tabletBento)}`);
  }
  await resiliencePage.close();

  // Regression guard: docs tables wrap cleanly (no dead void on narrow tables, keyboard focusable,
  // wide table horizontal scroll + sticky column) and mobile TOC has an opaque/frosted background.
  const tablePage = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
  await tablePage.route('https://api.github.com/**', route => route.abort());
  await tablePage.goto(new URL('guides/providers/', url).href, { waitUntil: 'load' });
  const narrowTables = await tablePage.evaluate(() =>
    Array.from(document.querySelectorAll('.epx-table-wrap')).map(w => {
      const thSum = Array.from(w.querySelectorAll('thead th')).reduce((sum, th) => sum + th.getBoundingClientRect().width, 0);
      return { tabIndex: w.getAttribute('tabindex'), role: w.getAttribute('role'), deadSpace: w.clientWidth - thSum };
    })
  );
  assert.ok(narrowTables.length > 0, 'providers page wraps Markdown tables in .epx-table-wrap');
  for (const t of narrowTables) {
    assert.equal(t.tabIndex, '0', 'table wrapper is keyboard focusable');
    assert.equal(t.role, 'region', 'table wrapper has region landmark');
    assert.ok(t.deadSpace <= 4, `table has no empty right dead void inside border: ${JSON.stringify(t)}`);
  }
  await tablePage.goto(new URL('ko/reference/client-support/', url).href, { waitUntil: 'load' });
  const wideInfo = await tablePage.locator('.epx-table-wrap').first().evaluate(w => ({
    wide: w.hasAttribute('data-wide'),
    overflows: w.scrollWidth > w.clientWidth,
    sticky: getComputedStyle(w.querySelector('thead th:first-child')).position,
    maxThH: Math.max(...Array.from(w.querySelectorAll('thead th')).map(th => th.getBoundingClientRect().height)),
  }));
  assert.equal(wideInfo.wide, true, 'wide client-support table is marked data-wide');
  assert.equal(wideInfo.overflows, true, 'wide client-support table scrolls horizontally');
  assert.equal(wideInfo.sticky, 'sticky', 'wide table pins its first column on desktop');
  assert.ok(wideInfo.maxThH <= 48, `Korean table headers stay single-line: maxThH=${wideInfo.maxThH}`);
  await tablePage.setViewportSize({ width: 390, height: 844 });
  const mobileTocBg = await tablePage.evaluate(() => getComputedStyle(document.querySelector('mobile-starlight-toc nav')).backgroundColor);
  assert.notEqual(mobileTocBg, 'rgba(0, 0, 0, 0)', `mobile TOC bar is not transparent: ${mobileTocBg}`);
  await tablePage.close();

  // Regression guard: floating glass header keeps backdrop-filter unblocked,
  // WCAG 1.4.13 Escape dismissal persists across scroll/pointerleave without
  // poisoning sibling nav items, Tab-out / cross-hover never leave dual or stuck
  // dropdowns, language menu closes on focusout, hero install copy works and keeps
  // mobile 44px touch targets, Starlight asides keep semantic border accents,
  // Benchmarks keep h1->h2 hierarchy, and populated Dashboard/Leaderboard align cleanly.
  const navDismiss = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
  await navDismiss.route('https://api.github.com/**', route => route.abort());
  await open(navDismiss);
  const headerIsolation = await navDismiss.evaluate(() =>
    getComputedStyle(document.querySelector('header.header > .header')).isolation,
  );
  assert.equal(headerIsolation, 'auto', 'floating glass header does not create an isolation backdrop root');

  const guidesTrigger = navDismiss.locator('[aria-controls="nav-drop-1"]');
  const guidesDrop = navDismiss.locator('#nav-drop-1');
  const refTrigger = navDismiss.locator('[aria-controls="nav-drop-2"]');
  const refDrop = navDismiss.locator('#nav-drop-2');
  await guidesTrigger.click();
  assert.equal(await guidesTrigger.getAttribute('aria-expanded'), 'true', 'Guides trigger opens dropdown');
  assert.equal(await guidesDrop.evaluate(el => getComputedStyle(el).visibility), 'visible', 'Guides dropdown is visible when opened');
  await navDismiss.keyboard.press('Escape');
  assert.equal(await guidesTrigger.getAttribute('aria-expanded'), 'false', 'Escape collapses Guides trigger');
  assert.equal(await guidesDrop.evaluate(el => getComputedStyle(el).visibility), 'hidden', 'Escape hides Guides dropdown even while focused');
  await navDismiss.locator('.lp-features').scrollIntoViewIfNeeded();
  await pause(navDismiss, 200);
  assert.equal(
    await guidesDrop.evaluate(el => getComputedStyle(el).visibility),
    'hidden',
    'Dismissed Guides dropdown stays hidden after scrolling and pointerleave',
  );
  // Escape on Guides must not poison sibling Reference trigger against keyboard focus.
  await refTrigger.focus();
  await navDismiss.waitForFunction(() => getComputedStyle(document.querySelector('#nav-drop-2')).visibility === 'visible', null, { timeout: 2000 });
  await navDismiss.keyboard.press('Escape');
  assert.equal(await refDrop.evaluate(el => getComputedStyle(el).visibility), 'hidden', 'Escape hides Reference dropdown');
  await navDismiss.mouse.move(10, 400);
  await guidesTrigger.hover();
  await navDismiss.waitForFunction(() => getComputedStyle(document.querySelector('#nav-drop-1')).visibility === 'visible', null, { timeout: 2000 });
  await navDismiss.mouse.move(10, 400);
  await guidesTrigger.focus();
  await navDismiss.keyboard.press('ArrowDown');
  await navDismiss.waitForFunction(() => document.activeElement?.closest('#nav-drop-1 .nav-panel') !== null, null, { timeout: 2000 });
  await navDismiss.keyboard.press('Escape');
  assert.equal(await guidesTrigger.evaluate(el => document.activeElement === el), true, 'Escape inside dropdown restores focus to trigger');
  assert.equal(await guidesDrop.evaluate(el => getComputedStyle(el).visibility), 'hidden', 'Escape inside dropdown closes menu');
  // Clicking Guides then focusing outside collapses aria-expanded; clicking Guides then hovering Reference never opens two menus.
  await guidesTrigger.click();
  await navDismiss.locator('.glass-nav a').last().focus();
  assert.equal(await guidesTrigger.getAttribute('aria-expanded'), 'false', 'Tab-out collapses click-opened dropdown');
  await guidesTrigger.click();
  await navDismiss.mouse.move(10, 400);
  await refTrigger.hover();
  await navDismiss.waitForFunction(() => (
    getComputedStyle(document.querySelector('#nav-drop-1')).visibility === 'hidden'
    && getComputedStyle(document.querySelector('#nav-drop-2')).visibility === 'visible'
  ), null, { timeout: 2000 });
  // Language menu collapses on focusout.
  const langTrigger = navDismiss.locator('.language-trigger');
  await langTrigger.click();
  assert.equal(await langTrigger.getAttribute('aria-expanded'), 'true', 'Language trigger opens menu');
  await navDismiss.locator('.site-title').focus();
  assert.equal(await langTrigger.getAttribute('aria-expanded'), 'false', 'Language menu collapses when focus leaves');

  // Hero install copy button actually copies and announces via live region.
  const dlCopyResult = await navDismiss.evaluate(async () => {
    const btn = document.querySelector('.lp-install .lp-dl-cmd .lp-copy-btn');
    const cmd = btn?.getAttribute('data-copy');
    btn?.click();
    await new Promise(r => setTimeout(r, 80));
    return {
      cmd,
      copied: btn?.hasAttribute('data-copied') ?? false,
      status: btn?.nextElementSibling?.textContent?.trim() ?? '',
    };
  });
  assert.equal(dlCopyResult.cmd, 'npm install -g --allow-scripts=bun easyproxy', 'Hero install copy button carries install command');
  assert.equal(dlCopyResult.copied, true, 'Hero install copy button enters copied state on click');
  assert.ok(dlCopyResult.status.length > 0, 'Hero install copy button announces status in live region');

  // Mobile 390px touch targets preserved across site-theme cascade; 320px docs menu has >= 4px gap.
  await navDismiss.setViewportSize({ width: 390, height: 844 });
  const mobTargets = await navDismiss.evaluate(() => ({
    copyInlineH: document.querySelector('.lp-install .lp-dl-cmd .lp-copy-btn')?.getBoundingClientRect().height ?? 0,
    nextLinkDisplay: getComputedStyle(document.querySelector('.lp-next-col a')).display,
    nextLinkH: document.querySelector('.lp-next-col a')?.getBoundingClientRect().height ?? 0,
    overflow: document.documentElement.scrollWidth > window.innerWidth,
  }));
  assert.ok(mobTargets.copyInlineH >= 44, `mobile inline CLI copy button keeps 44px target: ${mobTargets.copyInlineH}`);
  assert.equal(mobTargets.nextLinkDisplay, 'flex', 'mobile docs map links keep flex vertical centering');
  assert.ok(mobTargets.nextLinkH >= 44, `mobile docs map links keep 44px target: ${mobTargets.nextLinkH}`);
  assert.equal(mobTargets.overflow, false, 'mobile landing has no horizontal overflow with CLI copy pill');

  // Starlight aside preserves semantic border-inline-start accent color.
  await navDismiss.setViewportSize({ width: 1440, height: 900 });
  await navDismiss.goto(new URL('getting-started/installation/', url).href, { waitUntil: 'load' });
  const asideStyle = await navDismiss.locator('.starlight-aside--note').first().evaluate(el => {
    const s = getComputedStyle(el);
    return { borderLeftColor: s.borderLeftColor, borderTopColor: s.borderTopColor, borderLeftWidth: s.borderLeftWidth };
  });
  assert.equal(asideStyle.borderLeftWidth, '3px', 'Starlight aside keeps 3px accent stripe');
  assert.notEqual(asideStyle.borderLeftColor, asideStyle.borderTopColor, `Starlight aside keeps semantic accent border color: ${JSON.stringify(asideStyle)}`);
  const innerDocsTheme = await navDismiss.evaluate(() => {
    const htmlBg = getComputedStyle(document.documentElement).backgroundColor;
    const sidebarBg = getComputedStyle(document.querySelector('#starlight__sidebar')).backgroundColor;
    return { theme: document.documentElement.dataset.theme ?? 'dark', htmlBg, sidebarBg };
  });
  assert.equal(innerDocsTheme.sidebarBg, innerDocsTheme.htmlBg, `inner docs sidebar matches canvas background with zero seam: ${JSON.stringify(innerDocsTheme)}`);

  // Pagefind search index ignores duplicate drum words and decorative gutters on the landing page.
  await navDismiss.locator('button[data-open-modal]').click();
  await navDismiss.waitForSelector('dialog[open] input', { timeout: 3000 });
  await navDismiss.locator('dialog[open] input').fill('codex');
  await navDismiss.waitForSelector('.pagefind-ui__result', { timeout: 5000 });
  const searchTitles = await navDismiss.evaluate(() =>
    Array.from(document.querySelectorAll('.pagefind-ui__result')).map((r) => r.textContent?.replace(/\s+/g, ' ').trim() ?? '')
  );
  assert.ok(searchTitles.length > 0, 'Pagefind returns results for codex');
  assert.ok(searchTitles.every((t) => !t.includes('CodexClaude')), `Pagefind index omits duplicate drum words: ${JSON.stringify(searchTitles.slice(0, 3))}`);
  assert.ok(searchTitles.every((t) => !t.includes('Zero client patches Desktop beta')), `Pagefind index omits decorative gutters: ${JSON.stringify(searchTitles.slice(0, 3))}`);
  await navDismiss.keyboard.press('Escape');

  // Mobile 320px docs header keeps >= 4px clearance between GitHub pill and sidebar menu button.
  await navDismiss.setViewportSize({ width: 320, height: 568 });
  const mob320Gap = await navDismiss.evaluate(() => {
    const gh = document.querySelector('.github-link')?.getBoundingClientRect();
    const menu = document.querySelector('starlight-menu-button button')?.getBoundingClientRect();
    return gh && menu ? menu.left - gh.right : -1;
  });
  assert.ok(mob320Gap >= 4, `320px docs header keeps >= 4px gap before menu button: ${mob320Gap}`);

  // Benchmarks use h2 under h1 (no skipped heading level) and wrapped focusable tables.
  await navDismiss.setViewportSize({ width: 1440, height: 900 });
  await navDismiss.goto(new URL('benchmarks/coding/', url).href, { waitUntil: 'load' });
  const benchTable = await navDismiss.locator('.frontier-board .epx-table-wrap').first().evaluate(w => ({
    tabIndex: w.getAttribute('tabindex'),
    role: w.getAttribute('role'),
    labelledBy: w.getAttribute('aria-labelledby'),
    headingTag: document.querySelector('.frontier-board')?.querySelector('h2, h3')?.tagName,
    numNoWrap: Array.from(w.querySelectorAll('td.frontier-num')).every(td => getComputedStyle(td).whiteSpace === 'nowrap'),
  }));
  assert.equal(benchTable.headingTag, 'H2', 'benchmark boards render h2 under page h1');
  assert.equal(benchTable.tabIndex, '0', 'benchmark table wrapper is keyboard focusable');
  assert.equal(benchTable.role, 'region', 'benchmark table wrapper has region role');
  assert.ok(benchTable.labelledBy, 'benchmark table wrapper links heading via aria-labelledby');
  assert.equal(benchTable.numNoWrap, true, 'benchmark numeric cells keep nowrap');

  // Populated Dashboard & Leaderboard layout regression guards.
  await navDismiss.route('https://api.npmjs.org/**', route => route.abort());
  await navDismiss.route('https://telemetry.easyproxy.me/v1/stats**', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      schemaVersion: 1,
      generatedAt: '2026-12-02T12:00:00Z',
      range: '30d',
      totals: { activeInstalls: 100, avgDailyActiveInstalls: 50, newInstalls: 10, activeMinutes: 600, requests: 5000, tokens: { input: 1000, cacheRead: 2000, cacheWrite: 300, output: 400, reasoning: 100 } },
      daily: [], dailyByProvider: [], heatmap: [], providers: [], models: [], versions: [], platforms: [], channels: [],
      outcomes: { completed: 4900, failed: 100, incomplete: 0, aborted: 0 }, errors: [],
    }),
  }));
  await navDismiss.route('https://telemetry.easyproxy.me/v1/leaderboard**', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      period: 'week', metric: 'tokens', total: 2,
      entries: [
        { rank: 1, handle: 'alex-dev', displayName: 'Alex Rivera', avatar: 'blue', tokens: 482000, requests: 124 },
        { rank: 2, handle: 'mina-k', displayName: 'Mina Kim', avatar: 'violet', tokens: 315000, requests: 89 },
      ],
    }),
  }));
  await navDismiss.route('https://telemetry.easyproxy.me/v1/profiles/by-handle/**', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      profile: { handle: 'alex-dev', displayName: 'Alex Rivera', avatar: 'blue' },
      periods: {
        day: { rank: 1, of: 2, tokens: 82000, requests: 21 },
        week: { rank: 1, of: 2, tokens: 482000, requests: 124 },
        month: { rank: 1, of: 2, tokens: 1640000, requests: 412 },
      },
      families: [{ family: 'claude', tokens: 310000, requests: 81 }],
    }),
  }));
  await navDismiss.goto(new URL('dashboard/', url).href, { waitUntil: 'load' });
  await navDismiss.waitForSelector('[data-tl-rows] .tl-who', { timeout: 3000 });
  await navDismiss.locator('[data-tl-rows] .tl-who').first().click();
  await navDismiss.waitForSelector('.tl-profile-period', { timeout: 3000 });
  const dashCheck = await navDismiss.evaluate(() => {
    const kpiPad = getComputedStyle(document.querySelector('.td-kpi-value')).paddingInlineStart;
    const tdPillBg = getComputedStyle(document.querySelector('.td-pill[aria-pressed="true"]')).backgroundColor;
    const tlPillBg = getComputedStyle(document.querySelector('.tl-segment button[aria-pressed="true"]')).backgroundColor;
    const wrap = document.querySelector('.tl-table-wrap');
    const table = document.querySelector('.tl-table');
    const periods = Array.from(document.querySelectorAll('.tl-profile-period')).map(el => Math.round(el.getBoundingClientRect().top));
    return {
      kpiPad,
      tdPillBg,
      tlPillBg,
      wrapTabIndex: wrap?.getAttribute('tabindex'),
      wrapRole: wrap?.getAttribute('role'),
      tableFillRatio: wrap && table ? table.getBoundingClientRect().width / (wrap.getBoundingClientRect().width - 44) : 0,
      periodTopSpread: periods.length ? Math.max(...periods) - Math.min(...periods) : 999,
    };
  });
  assert.equal(dashCheck.kpiPad, '0px', 'dashboard KPI values align flush without dd indentation');
  assert.equal(dashCheck.tdPillBg, dashCheck.tlPillBg, 'dashboard and leaderboard share monochrome active pill styling');
  assert.equal(dashCheck.wrapTabIndex, '0', 'leaderboard table wrapper is keyboard focusable');
  assert.equal(dashCheck.wrapRole, 'region', 'leaderboard table wrapper has region role');
  assert.ok(dashCheck.tableFillRatio >= 0.98, `leaderboard table fills its container width: ratio=${dashCheck.tableFillRatio}`);
  assert.ok(dashCheck.periodTopSpread <= 1, `profile period cards align on one horizontal row: spread=${dashCheck.periodTopSpread}px`);
  await navDismiss.close();

  console.log('landing motion and keyboard checks passed');
} finally {
  await browser.close();
}
