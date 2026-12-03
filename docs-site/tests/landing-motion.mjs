// Run against the docs dev server with PLAYWRIGHT_CORE pointing to an installed
// playwright-core entry and CHROME_PATH pointing to a Chromium executable.
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const MAX_IMAGE_BYTES = 32 * 1024 * 1024;
const MAX_CHUNKS = 10_000;

function readUint32LE(bytes, offset) {
  return (
    bytes[offset]
    | (bytes[offset + 1] << 8)
    | (bytes[offset + 2] << 16)
    | ((bytes[offset + 3] << 24) >>> 0)
  ) >>> 0;
}

function skipGifSubBlocks(bytes, start) {
  let pos = start;
  let guard = 0;
  while (pos < bytes.length && guard < MAX_CHUNKS) {
    guard += 1;
    const len = bytes[pos];
    pos += 1;
    if (len === 0) return pos;
    pos += len;
  }
  throw new Error('Malformed GIF sub-block chain');
}

function countImageFrames(rawBytes) {
  const bytes = rawBytes instanceof Uint8Array ? rawBytes : new Uint8Array(rawBytes);
  assert.ok(bytes.length >= 12 && bytes.length <= MAX_IMAGE_BYTES, 'image byte length within safe bounds');
  const head4 = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
  if (head4 === 'RIFF' && String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]) === 'WEBP') {
    let pos = 12;
    let anmfCount = 0;
    let chunks = 0;
    while (pos + 8 <= bytes.length && chunks < MAX_CHUNKS) {
      chunks += 1;
      const fourcc = String.fromCharCode(bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3]);
      const chunkLen = readUint32LE(bytes, pos + 4);
      const dataEnd = pos + 8 + chunkLen;
      assert.ok(dataEnd <= bytes.length, 'truncated WebP chunk');
      if (fourcc === 'ANMF') anmfCount += 1;
      pos = dataEnd + (chunkLen & 1);
    }
    return Math.max(1, anmfCount);
  }
  const gifSig = String.fromCharCode(...bytes.slice(0, 6));
  if (gifSig === 'GIF87a' || gifSig === 'GIF89a') {
    assert.ok(bytes.length >= 13, 'truncated GIF header');
    const packed = bytes[10];
    let pos = 13 + ((packed & 0x80) ? 3 * (1 << ((packed & 0x07) + 1)) : 0);
    let frames = 0;
    let guard = 0;
    while (pos < bytes.length && guard < MAX_CHUNKS) {
      guard += 1;
      const block = bytes[pos++];
      if (block === 0x3b) break;
      if (block === 0x21) { pos = skipGifSubBlocks(bytes, pos + 1); continue; }
      if (block === 0x2c) {
        assert.ok(pos + 9 <= bytes.length, 'truncated GIF image descriptor');
        const imgPacked = bytes[pos + 8];
        pos += 9 + ((imgPacked & 0x80) ? 3 * (1 << ((imgPacked & 0x07) + 1)) : 0);
        pos = skipGifSubBlocks(bytes, pos + 1);
        frames += 1;
        continue;
      }
      throw new Error(`Unexpected GIF block byte: 0x${block.toString(16)}`);
    }
    return frames;
  }
  throw new Error('Unsupported poster image container format');
}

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
const readMotion = (page) => page.evaluate(() => {
  const hero = document.querySelector('.lp-hero-field');
  const button = document.querySelector('.lp-btn-primary');
  return { px: hero.style.getPropertyValue('--px'), sy: hero.style.getPropertyValue('--sy'),
    mx: button.style.getPropertyValue('--mgx'), my: button.style.getPropertyValue('--mgy') };
});
const move = async (page) => {
  await page.locator('.lp-hero-field').dispatchEvent('pointermove', { clientX: 1100, clientY: 450 });
  await page.locator('.lp-btn-primary').dispatchEvent('pointermove', { clientX: 1100, clientY: 450 });
  await pause(page);
};
const assertStillPoster = async (page) => {
  const poster = page.locator('.lp-scrub-poster');
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.lp-scrub-poster')).display !== 'none');
  await poster.scrollIntoViewIfNeeded();
  await page.waitForFunction(() => {
    const image = document.querySelector('.lp-scrub-poster');
    return image.complete && image.naturalWidth > 0;
  });
  await poster.evaluate(el => el.decode());
  assert.equal(await poster.isVisible(), true, 'poster is visible');
  const src = await poster.evaluate(el => el.currentSrc);
  const response = await page.request.get(src);
  assert.equal(response.ok(), true, 'poster asset is served');
  const bytes = await response.body();
  assert.equal(countImageFrames(bytes), 1, 'served poster has exactly one frame');
  const base = await page.locator('.lp-scrub-canvas').getAttribute('data-base');
  const firstFrame = await page.request.get(new URL(`${base}demo-frames/001.webp`, url).href);
  assert.equal(firstFrame.ok(), true, 'first scrub frame is served');
  assert.deepEqual(bytes, await firstFrame.body(), 'poster is the first scrub frame');
};
const assertScrubMoves = async (page) => {
  const canvas = page.locator('.lp-scrub-canvas');
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.lp-scrub-canvas')).display !== 'none', null, { timeout: 5000 });
  const section = page.locator('.lp-scene-scrub');
  await section.evaluate(el => scrollTo(0, el.getBoundingClientRect().top + scrollY));
  await page.waitForFunction(async () => {
    const canvas = document.querySelector('.lp-scrub-canvas');
    const image = document.querySelector('.lp-scrub-poster');
    await image.decode();
    const expected = document.createElement('canvas');
    expected.width = canvas.width; expected.height = canvas.height;
    expected.getContext('2d').drawImage(image, 0, 0, expected.width, expected.height);
    return canvas.toDataURL() === expected.toDataURL();
  }, null, { timeout: 5000 });
  const first = await canvas.evaluate(el => el.toDataURL());
  await section.evaluate(el => scrollTo(0, el.getBoundingClientRect().top + scrollY + (el.offsetHeight - innerHeight) * 0.8));
  await page.waitForFunction(previous => document.querySelector('.lp-scrub-canvas').toDataURL() !== previous, first, { timeout: 5000 });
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

  const switches = await browser.newPage({ viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' });
  await open(switches);
  await assertStillPoster(switches);
  await switches.emulateMedia({ reducedMotion: 'no-preference' });
  await switches.locator('.lp-scene-scrub').scrollIntoViewIfNeeded();
  await assertScrubMoves(switches);
  await switches.emulateMedia({ reducedMotion: 'reduce' });
  await pause(switches, 250);
  await assertStillPoster(switches);
  await switches.waitForFunction(() => !document.querySelector('.lp-scene-scrub').hasAttribute('data-scrub-active'), null, { timeout: 5000 });
  await switches.emulateMedia({ reducedMotion: 'no-preference' });
  await assertScrubMoves(switches);
  await switches.setViewportSize({ width: 390, height: 844 });
  await assertStillPoster(switches);
  assert.equal(await switches.locator('.lp-scrub-canvas').isVisible(), false, 'mobile hides the canvas');
  await switches.waitForFunction(() => !document.querySelector('.lp-scene-scrub').hasAttribute('data-scrub-active'), null, { timeout: 5000 });
  await switches.setViewportSize({ width: 1280, height: 800 });
  await switches.locator('.lp-scene-scrub').scrollIntoViewIfNeeded();
  await assertScrubMoves(switches);
  await switches.close();

  const mobileFirst = await browser.newPage({ viewport: { width: 390, height: 844 }, reducedMotion: 'no-preference' });
  await open(mobileFirst);
  await assertStillPoster(mobileFirst);
  await mobileFirst.setViewportSize({ width: 1280, height: 800 });
  await mobileFirst.locator('.lp-scene-scrub').scrollIntoViewIfNeeded();
  await assertScrubMoves(mobileFirst);
  await mobileFirst.close();

  const noScript = await browser.newPage({ viewport: { width: 1280, height: 800 }, javaScriptEnabled: false });
  await open(noScript);
  await assertStillPoster(noScript);
  assert.ok(await noScript.locator('.lp-scene-scrub').evaluate(el => el.offsetHeight < innerHeight * 2), 'static fallback has no long empty scroll');
  await noScript.close();

  const unsupported = await browser.newPage({ viewport: { width: 1280, height: 800 }, reducedMotion: 'no-preference' });
  await unsupported.addInitScript(() => {
    const supports = CSS.supports.bind(CSS);
    CSS.supports = (...args) => args[0] === 'animation-timeline: view()' ? false : supports(...args);
  });
  await open(unsupported);
  await assertStillPoster(unsupported);
  assert.equal(await unsupported.locator('.lp-scrub-canvas').isVisible(), false, 'unsupported timeline keeps the poster');
  assert.ok(await unsupported.locator('.lp-scene-scrub').evaluate(el => el.offsetHeight < innerHeight * 2), 'unsupported timeline has no long empty scroll');
  await unsupported.close();

  const missingFrames = await browser.newPage({ viewport: { width: 1280, height: 800 }, reducedMotion: 'no-preference' });
  await missingFrames.route('**/demo-frames/*.webp', route => /\/001\.webp$/.test(route.request().url()) ? route.continue() : route.abort());
  await open(missingFrames);
  await assertStillPoster(missingFrames);
  await pause(missingFrames, 500);
  assert.equal(await missingFrames.locator('.lp-scrub-canvas').isVisible(), false, 'missing sequence keeps the poster');
  assert.ok(await missingFrames.locator('.lp-scene-scrub').evaluate(el => el.offsetHeight < innerHeight * 2), 'missing sequence has no long empty scroll');
  await missingFrames.close();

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
  const glow = await cssPage.locator('.lp-cell').first().evaluate(el => getComputedStyle(el, '::before').transitionDuration);
  assert.ok(glow.split(',').every(duration => parseFloat(duration) === 0), `card glow does not animate: ${glow}`);
  const card = cssPage.locator('.lp-cell').first();
  const beforeGlow = await card.evaluate(el => getComputedStyle(el, '::before').transform);
  await card.hover();
  assert.equal(await card.evaluate(el => getComputedStyle(el, '::before').transform), beforeGlow, 'card glow does not scale on hover');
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

  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, reducedMotion: 'no-preference' });
  await open(page);
  await move(page);
  const moving = await readMotion(page);
  assert.notEqual(Number(moving.px), 0, 'parallax starts');
  assert.notEqual(parseFloat(moving.mx), 0, 'magnet starts');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await pause(page);
  assert.equal(await page.locator('.lp-drum-static').isVisible(), true, 'static headline is visible');
  const reset = await readMotion(page);
  assert.ok(!parseFloat(reset.px) && !parseFloat(reset.sy) && !parseFloat(reset.mx) && !parseFloat(reset.my), `motion resets: ${JSON.stringify(reset)}`);
  await move(page);
  assert.deepEqual(await readMotion(page), reset, 'pointer cannot restart reduced motion');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await move(page);
  assert.notEqual(parseFloat((await readMotion(page)).mx), 0, 'motion resumes on new input');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const pendingStars = page.locator('.lp-github-cta [data-gh-stars]');
  await pendingStars.scrollIntoViewIfNeeded();
  await pause(page, 400);
  assert.equal(await pendingStars.textContent(), '18.3k', 'counter cannot start after reduction');

  await page.close();
  const counterPage = await browser.newPage({ viewport: { width: 1280, height: 800 }, reducedMotion: 'no-preference' });
  await open(counterPage);
  const stars = counterPage.locator('.lp-github-cta [data-gh-stars]');
  assert.equal(await stars.count(), 1, 'star fixture is present');
  const final = await stars.textContent();
  await stars.scrollIntoViewIfNeeded();
  await counterPage.waitForFunction((expected) => {
    const el = document.querySelector('.lp-github-cta [data-gh-stars]');
    return el && el.textContent !== expected;
  }, final, { timeout: 2000 });
  await counterPage.emulateMedia({ reducedMotion: 'reduce' });
  await pause(counterPage);
  assert.equal(await stars.textContent(), final, 'counter finishes immediately');
  await pause(counterPage, 400);
  assert.equal(await stars.textContent(), final, 'counter stays final');
  await counterPage.close();

  const scrubPage = await browser.newPage({ viewport: { width: 1280, height: 800 }, reducedMotion: 'no-preference' });
  await open(scrubPage);
  await scrubPage.locator('.lp-scene-scrub').scrollIntoViewIfNeeded();
  await scrubPage.waitForFunction(() => getComputedStyle(document.querySelector('.lp-scrub-canvas')).display !== 'none');
  const initialFrame = await scrubPage.locator('.lp-scrub-canvas').evaluate(el => el.toDataURL());
  await scrubPage.locator('.lp-scene-scrub').evaluate(el => {
    const top = el.getBoundingClientRect().top + scrollY;
    scrollTo(0, top + (el.offsetHeight - innerHeight) * 0.8);
  });
  await scrubPage.waitForFunction(previous => document.querySelector('.lp-scrub-canvas').toDataURL() !== previous, initialFrame);
  await scrubPage.emulateMedia({ reducedMotion: 'reduce' });
  await pause(scrubPage, 500);
  assert.equal(await scrubPage.locator('.lp-scrub-canvas').isVisible(), false, 'scrub canvas stops');
  await assertStillPoster(scrubPage);
  await scrubPage.evaluate(() => scrollBy(0, 300));
  await pause(scrubPage, 300);
  assert.equal(await scrubPage.locator('.lp-scrub-canvas').isVisible(), false, 'scroll cannot restart scrub');
  await scrubPage.close();

  const reducedDesktop = await browser.newPage({ viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' });
  await open(reducedDesktop);
  await assertStillPoster(reducedDesktop);
  assert.equal(await reducedDesktop.locator('.lp-scrub-canvas').isVisible(), false, 'initial reduction leaves canvas hidden');
  const desktopBefore = await readMotion(reducedDesktop);
  await move(reducedDesktop);
  assert.deepEqual(await readMotion(reducedDesktop), desktopBefore, 'initial reduction blocks fine-pointer motion');
  const staticStars = reducedDesktop.locator('.lp-github-cta [data-gh-stars]');
  await staticStars.scrollIntoViewIfNeeded();
  await pause(reducedDesktop, 400);
  assert.equal(await staticStars.textContent(), '18.3k', 'initial reduction blocks counter');
  await reducedDesktop.close();

  const reduced = await browser.newPage({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });
  await open(reduced);
  await assertStillPoster(reduced);
  const before = await readMotion(reduced);
  await move(reduced);
  assert.deepEqual(await readMotion(reduced), before, 'initial reduced preference blocks motion');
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
      return m ? [+m[1], +m[2], +m[3]] : null;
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

    // Quickstart kinetic headline finishes revealing by the sticky settle point (frac = 0).
    const quickClips = await uxPage.evaluate(async () => {
      const scene = document.querySelector('.lp-scene-quick');
      window.scrollTo(0, window.scrollY + scene.getBoundingClientRect().top);
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      return Array.from(document.querySelectorAll('.lp-kline')).map(el => getComputedStyle(el).clipPath);
    });
    for (const clip of quickClips) {
      assert.ok(clip === 'none' || clip === 'inset(0px)' || clip === 'inset(0px 0% 0px 0px)',
        `quickstart line fully revealed at sticky pin (${theme}): ${clip}`);
    }

    // Demo tabs keyboard navigation, active panel tabindex, and Pause/Play poster toggle.
    const tab0 = uxPage.locator('.lp-demo-tab').nth(0);
    await tab0.focus();
    await uxPage.keyboard.press('ArrowRight');
    assert.equal(await uxPage.locator('.lp-demo-heading').textContent(), 'Claude Desktop', 'ArrowRight selects Claude Desktop');
    assert.equal(await uxPage.locator('.lp-demo-panel').nth(1).getAttribute('tabindex'), '0', 'active tabpanel is keyboard focusable');
    assert.equal(await uxPage.locator('.lp-demo-panel').nth(0).getAttribute('tabindex'), null, 'hidden tabpanel removes tabindex');
    await uxPage.keyboard.press('End');
    assert.equal(await uxPage.locator('.lp-demo-heading').textContent(), 'Grok Build', 'End selects last tab');
    await uxPage.keyboard.press('Home');
    assert.equal(await uxPage.locator('.lp-demo-heading').textContent(), 'Claude Code', 'Home selects first tab');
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

  // Regression guard: scroll reveal observer must settle elements near the viewport
  // bottom (.lp-dl-foot, split headings, bento cells, expanded download cards, and
  // .lp-disclaimer) to opacity: 1 and translate: 0 across desktop, short desktop,
  // and mobile viewports, while preserving card hover transitions under cl-motion.
  for (const viewport of [
    { width: 1440, height: 900 },
    { width: 1280, height: 720 },
    { width: 1280, height: 600 },
    { width: 390, height: 844 },
  ]) {
    const revealPage = await browser.newPage({ viewport, reducedMotion: 'no-preference' });
    let releaseResolve;
    const releaseReady = new Promise((r) => { releaseResolve = r; });
    await revealPage.route('https://api.github.com/**', async route => {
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
    await open(revealPage);
    if (viewport.height !== 720) {
      await revealPage.waitForFunction(() => !document.querySelector('[data-lp-version-wrap]')?.hasAttribute('hidden'));
    }
    await revealPage.locator('#download').scrollIntoViewIfNeeded();
    if (viewport.height === 720) {
      releaseResolve();
      await revealPage.waitForFunction(() => !document.querySelector('[data-lp-version-wrap]')?.hasAttribute('hidden'));
    }
    // On short desktop/mobile viewports where #download exceeds viewport height, scroll to the footer lines too.
    if (viewport.height < 700 || viewport.width < 600) {
      await revealPage.locator('#download .lp-dl-foot').last().scrollIntoViewIfNeeded();
    }
    await revealPage.waitForFunction(() => {
      const settled = (el) => {
        const cs = getComputedStyle(el);
        return el.classList.contains('is-in')
          && Number(cs.opacity) === 1
          && (cs.translate === 'none' || cs.translate === '0px' || cs.translate === '0px 0px');
      };
      const foots = Array.from(document.querySelectorAll('#download .lp-dl-foot'));
      const ver = document.querySelector('.lp-download-version');
      const words = Array.from(document.querySelectorAll('.lp-download-title .cl-word'));
      return foots.length >= 2
        && foots.every(settled)
        && !!ver && settled(ver)
        && words.length >= 2
        && words.every(w => Number(getComputedStyle(w).opacity) === 1 && getComputedStyle(w).filter === 'none');
    }, null, { timeout: 3000 });

    // Expanding "Other platforms" must reveal moved secondary download cards cleanly.
    if (await revealPage.locator('.lp-dl-more').isVisible()) {
      await revealPage.locator('.lp-dl-more > summary').click();
      const movedCards = revealPage.locator('.lp-dl-more .lp-dl-card');
      const movedCount = await movedCards.count();
      assert.ok(movedCount > 0, `Other platforms contains secondary download cards (${viewport.width}x${viewport.height})`);
      for (let i = 0; i < movedCount; i++) {
        await movedCards.nth(i).scrollIntoViewIfNeeded();
      }
      await revealPage.waitForFunction(() => {
        const settled = (el) => {
          const cs = getComputedStyle(el);
          return el.classList.contains('is-in')
            && Number(cs.opacity) === 1
            && (cs.translate === 'none' || cs.translate === '0px' || cs.translate === '0px 0px');
        };
        const cards = Array.from(document.querySelectorAll('.lp-dl-more .lp-dl-card'));
        return cards.length > 0 && cards.every(settled);
      }, null, { timeout: 3000 });
      await revealPage.locator('.lp-dl-more > summary').click();
    }

    // Lower bento cards (including Search & vision sidecars beside the picker) must settle
    // both opacity and translate (no stuck 24px vertical offset) and preserve hover transitions.
    // On desktop viewports where the scrub scene expands to 480dvh once its checkpoint frames
    // finish loading, let it settle before scrolling .lp-cell-picker into view so the viewport
    // stays anchored on the bento grid.
    await revealPage.locator('.lp-cell-picker').scrollIntoViewIfNeeded();
    if (viewport.width >= 768) {
      await revealPage.waitForFunction(
        () => document.querySelector('.lp-scene-scrub')?.hasAttribute('data-scrub-active'),
        null,
        { timeout: 5000 },
      );
      await revealPage.locator('.lp-cell-picker').scrollIntoViewIfNeeded();
    }
    const minVisibleCells = viewport.width >= 1024 ? 2 : 1;
    await revealPage.waitForFunction((minVisible) => {
      const settled = (el) => {
        const cs = getComputedStyle(el);
        return el.classList.contains('is-in')
          && Number(cs.opacity) === 1
          && (cs.translate === 'none' || cs.translate === '0px' || cs.translate === '0px 0px');
      };
      const visibleCells = Array.from(document.querySelectorAll('.lp-grid > .lp-cell')).filter(el => {
        const r = el.getBoundingClientRect();
        return r.bottom > 0 && r.top < innerHeight;
      });
      return visibleCells.length >= minVisible && visibleCells.every(settled);
    }, minVisibleCells, { timeout: 3000 });

    const hoverTransitions = await revealPage.evaluate(() => ({
      cell: getComputedStyle(document.querySelector('.lp-grid > .lp-cell')).transitionProperty,
      dlCard: getComputedStyle(document.querySelector('.lp-dl-card')).transitionProperty,
    }));
    assert.ok(
      hoverTransitions.cell.includes('transform') && hoverTransitions.cell.includes('box-shadow'),
      `bento cell retains hover lift transition under cl-motion: ${hoverTransitions.cell}`,
    );
    assert.ok(
      hoverTransitions.dlCard.includes('transform') && hoverTransitions.dlCard.includes('box-shadow'),
      `download card retains hover lift transition under cl-motion: ${hoverTransitions.dlCard}`,
    );

    // Page-bottom disclaimer must also reveal and settle when scrolled to the bottom.
    await revealPage.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    await revealPage.waitForFunction(() => {
      const disc = document.querySelector('.lp-disclaimer');
      if (!disc) return false;
      const cs = getComputedStyle(disc);
      return disc.classList.contains('is-in')
        && Number(cs.opacity) === 1
        && (cs.translate === 'none' || cs.translate === '0px' || cs.translate === '0px 0px');
    }, null, { timeout: 3000 });
    await revealPage.close();
  }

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
  // dropdowns, language menu closes on focusout, Download CLI copy works and keeps
  // mobile 44px touch targets, Starlight asides keep semantic border accents,
  // Benchmarks keep h1->h2 hierarchy, and populated Dashboard/Leaderboard align cleanly.
  const navDismiss = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
  await navDismiss.route('https://api.github.com/**', route => route.abort());
  await open(navDismiss);
  const headerIsolation = await navDismiss.evaluate(() =>
    getComputedStyle(document.querySelector('header.header > .header')).isolation,
  );
  assert.equal(headerIsolation, 'auto', 'floating glass header does not create an isolation backdrop root');
  const staticClaudeColor = await navDismiss.locator('.lp-drum-static .lp-drum-claude').evaluate(el => getComputedStyle(el).color);
  assert.equal(staticClaudeColor, 'rgb(245, 164, 132)', 'reduced-motion static hero keeps Claude coral accent');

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
  await navDismiss.locator('.lp-bento').scrollIntoViewIfNeeded();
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

  // Inline Download CLI copy button actually copies and announces via live region.
  const dlCopyResult = await navDismiss.evaluate(async () => {
    const btn = document.querySelector('#download .lp-dl-cmd .lp-copy-btn');
    const cmd = btn?.getAttribute('data-copy');
    btn?.click();
    await new Promise(r => setTimeout(r, 80));
    return {
      cmd,
      copied: btn?.hasAttribute('data-copied') ?? false,
      status: btn?.nextElementSibling?.textContent?.trim() ?? '',
    };
  });
  assert.equal(dlCopyResult.cmd, 'npm install -g --allow-scripts=bun easyproxy', 'Download CLI copy button carries install command');
  assert.equal(dlCopyResult.copied, true, 'Download CLI copy button enters copied state on click');
  assert.ok(dlCopyResult.status.length > 0, 'Download CLI copy button announces status in live region');

  // Mobile 390px touch targets preserved across site-theme cascade; 320px docs menu has >= 4px gap.
  await navDismiss.setViewportSize({ width: 390, height: 844 });
  const mobTargets = await navDismiss.evaluate(() => ({
    announceH: document.querySelector('.lp-announce')?.getBoundingClientRect().height ?? 0,
    copyInlineH: document.querySelector('#download .lp-dl-cmd .lp-copy-btn')?.getBoundingClientRect().height ?? 0,
    nextLinkDisplay: getComputedStyle(document.querySelector('.lp-next-col a')).display,
    nextLinkH: document.querySelector('.lp-next-col a')?.getBoundingClientRect().height ?? 0,
    overflow: document.documentElement.scrollWidth > window.innerWidth,
  }));
  assert.ok(mobTargets.announceH >= 44, `mobile announcement pill keeps 44px target: ${mobTargets.announceH}`);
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
