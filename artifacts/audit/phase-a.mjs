import { chromium } from 'playwright';
import fs from 'node:fs';

const OUT = '/workspace/chats/436a77a48e18d133a9fa0898/artifacts/audit';
const BASE = 'http://127.0.0.1:3000';
fs.mkdirSync(OUT, { recursive: true });

const viewports = [
  { n: 'w360', w: 360, h: 740 },
  { n: 'w414', w: 414, h: 896 },
  { n: 'w768', w: 768, h: 1024 },
  { n: 'w1280', w: 1280, h: 800 },
  { n: 'w1920', w: 1920, h: 1080 },
];

const probe = () => {
  const rect = (el) => { const r = el.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), right: Math.round(r.right), bottom: Math.round(r.bottom) }; };
  const lum = (c) => {
    const m = c.match(/rgba?\(([^)]+)\)/); if (!m) return null;
    const [r, g, b, a] = m[1].split(',').map((s) => parseFloat(s));
    if (a === 0) return null;
    const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
  };
  const contrast = (fg, bg) => {
    const L1 = lum(fg), L2 = lum(bg);
    if (L1 === null || L2 === null) return null;
    const [hi, lo] = L1 > L2 ? [L1, L2] : [L2, L1];
    return Math.round(((hi + 0.05) / (lo + 0.05)) * 100) / 100;
  };
  const css = (el, p) => (el ? getComputedStyle(el).getPropertyValue(p) : null);

  const out = {};

  // ---- page-level overflow ----
  const de = document.documentElement;
  out.docScrollWidth = de.scrollWidth;
  out.docClientWidth = de.clientWidth;
  out.horizontalOverflow = de.scrollWidth > de.clientWidth;

  // ---- header ----
  const header = document.querySelector('header');
  if (header) {
    const hr = rect(header);
    out.header = { rect: hr, scrollWidth: header.scrollWidth, clientWidth: header.clientWidth, overflow: header.scrollWidth - header.clientWidth };
    const ctrls = [...header.querySelectorAll('button')].map((b) => ({
      label: b.getAttribute('aria-label') || b.textContent.trim().slice(0, 22),
      ...rect(b),
      visible: b.offsetParent !== null,
    }));
    out.header.controls = ctrls;
    // overlap detection among visible controls
    const vis = ctrls.filter((c) => c.visible);
    const overlaps = [];
    for (let i = 0; i < vis.length; i++) for (let j = i + 1; j < vis.length; j++) {
      const a = vis[i], b = vis[j];
      const ox = Math.min(a.right, b.right) - Math.max(a.x, b.x);
      const oy = Math.min(a.bottom, b.bottom) - Math.max(a.y, b.y);
      if (ox > 1 && oy > 1) overlaps.push(`${a.label} <> ${b.label} (${ox}x${oy}px)`);
    }
    out.header.overlaps = overlaps;
    out.header.offRightEdge = vis.filter((c) => c.right > window.innerWidth).map((c) => c.label);
    out.header.minX = Math.min(...vis.map((c) => c.x));
  }

  // ---- composer colours (the main chat input) ----
  const ta = document.querySelector('textarea.composer-textarea') || document.querySelector('textarea');
  if (ta) {
    let pill = ta;
    for (let i = 0; i < 6 && pill.parentElement; i++) { pill = pill.parentElement; const bg = css(pill, 'background-color'); if (bg && bg !== 'rgba(0, 0, 0, 0)') break; }
    const taStyle = getComputedStyle(ta);
    const pillStyle = getComputedStyle(pill);
    out.composer = {
      textColor: taStyle.color,
      fontSize: taStyle.fontSize,
      lineHeight: taStyle.lineHeight,
      caretColor: taStyle.caretColor,
      placeholderClass: ta.className.slice(0, 60),
      pillTag: pill.tagName + '.' + String(pill.className).slice(0, 40),
      pillBg: pillStyle.backgroundColor,
      pillBorderRadius: pillStyle.borderRadius,
      pillHeight: Math.round(pill.getBoundingClientRect().height),
      contrastTextOnPill: contrast(taStyle.color, pillStyle.backgroundColor),
    };
    out.composer.placeholderColor = (() => {
      const s = document.createElement('span'); s.textContent = 'x'; ta.parentElement.appendChild(s);
      const c = getComputedStyle(s).color; s.remove(); return c;
    })();
  }

  // ---- composer send/attach hit targets ----
  const tiny = [];
  for (const el of document.querySelectorAll('button, a[href], [role="button"], input, textarea, select')) {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) continue;
    const name = el.getAttribute('aria-label') || el.getAttribute('title') || el.textContent.trim().slice(0, 24) || '(no accessible name)';
    if (r.width < 24 || r.height < 24) tiny.push(`${Math.round(r.width)}x${Math.round(r.height)} "${name}"`);
    if (!el.getAttribute('aria-label') && !el.textContent.trim() && !el.getAttribute('title') && el.tagName === 'BUTTON') tiny.push(`NONAME <button> ${Math.round(r.width)}x${Math.round(r.height)}`);
  }
  out.smallTargets = tiny.slice(0, 25);

  // ---- empty-state prompt cards: intended zig-zag offsets ----
  const cards = [...document.querySelectorAll('button')].filter((b) => /Refactor Code|Debug & Fix|Draft Email|Explain Complex Topic|Brainstorm Products|Creative Story|Architecture Design|Agent Swarm/.test(b.textContent));
  out.promptCards = cards.slice(0, 8).map((c, i) => ({ i: i + 1, ...rect(c), transform: getComputedStyle(c).transform, inlineTransform: c.style.transform || null }));

  // ---- sidebar ----
  const nav = document.querySelector('nav[aria-label="Conversations"]');
  if (nav) {
    out.sidebar = { rect: rect(nav), visible: nav.offsetParent !== null, overflowX: nav.scrollWidth - nav.clientWidth };
    const shortcuts = [...nav.querySelectorAll('[data-glide-item]')].map((b) => ({ label: b.textContent.trim(), ...rect(b), visible: b.offsetParent !== null }));
    out.sidebar.shortcuts = shortcuts;
  }

  // ---- fonts ----
  out.fonts = {
    body: css(document.body, 'font-family'),
    h1: css(document.querySelector('h1'), 'font-family'),
    bodySize: css(document.body, 'font-size'),
    outfitLoaded: document.fonts.check('16px Outfit'),
    groteskLoaded: document.fonts.check('16px "Space Grotesk"'),
    monoLoaded: document.fonts.check('16px "JetBrains Mono"'),
  };

  // ---- theme ----
  out.theme = document.documentElement.getAttribute('data-theme');
  out.glass = document.documentElement.getAttribute('data-glass');

  // ---- content-visibility on transcript children ----
  const inner = document.querySelector('[role="log"] > div');
  out.transcript = inner ? { childCount: inner.children.length, firstChildStyles: { contentVisibility: css(inner.children[0], 'content-visibility'), containIntrinsicSize: css(inner.children[0], 'contain-intrinsic-size') } } : null;

  return out;
};

const browser = await chromium.launch({ args: ['--no-sandbox', '--disable-dev-shm-usage', '--font-render-hinting=none'] });
const report = {};
const logs = [];

for (const theme of ['dark', 'light']) {
  for (const vp of viewports) {
    const ctx = await browser.newContext({ viewport: { width: vp.w, height: vp.h }, deviceScaleFactor: 1 });
    await ctx.addInitScript((t) => { try { localStorage.setItem('byok-theme', t); } catch {} }, theme);
    const page = await ctx.newPage();
    page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') logs.push(`[${theme}/${vp.n}] console.${m.type()}: ${m.text().slice(0, 220)}`); });
    page.on('pageerror', (e) => logs.push(`[${theme}/${vp.n}] pageerror: ${String(e.message).slice(0, 220)}`));
    page.on('requestfailed', (r) => logs.push(`[${theme}/${vp.n}] requestfailed: ${r.url().slice(0, 120)} ${r.failure()?.errorText}`));
    page.on('response', (r) => { if (r.status() >= 400) logs.push(`[${theme}/${vp.n}] HTTP ${r.status()} ${r.url().slice(0, 120)}`); });

    await page.goto(BASE + '/', { waitUntil: 'load' });
    await page.waitForTimeout(1500);
    try { await page.evaluate(() => document.fonts.ready); } catch {}
    await page.screenshot({ path: `${OUT}/empty-${theme}-${vp.n}.png` });
    report[`${theme}-${vp.n}`] = await page.evaluate(probe);
    await ctx.close();
  }
}

// hover a prompt card to capture hover state + reduced motion check
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  await page.goto(BASE + '/', { waitUntil: 'load' });
  await page.waitForTimeout(1200);
  const card = page.locator('button', { hasText: 'Refactor Code' }).first();
  if (await card.count()) {
    const before = await card.boundingBox();
    await card.hover();
    await page.waitForTimeout(300);
    const after = await card.boundingBox();
    report.hoverPromptCard = { before, after, deltaY: after && before ? Math.round((after.y - before.y) * 100) / 100 : null };
    await page.screenshot({ path: `${OUT}/empty-hover-card.png` });
  }
  await ctx.close();
}

// reduced-motion context
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' });
  const page = await ctx.newPage();
  await page.goto(BASE + '/', { waitUntil: 'load' });
  await page.waitForTimeout(1800);
  await page.screenshot({ path: `${OUT}/empty-reduced-motion.png` });
  report.reducedMotion = await page.evaluate(() => {
    const orb = document.querySelector('canvas, svg');
    const running = document.getAnimations().filter((a) => a.playState === 'running').map((a) => a.animationName || a.constructor.name);
    return { runningAnimationCount: running.length, sample: [...new Set(running)].slice(0, 12) };
  });
  await ctx.close();
}

fs.writeFileSync(`${OUT}/phase-a-report.json`, JSON.stringify(report, null, 2));
fs.writeFileSync(`${OUT}/console-log.txt`, logs.join('\n'));
console.log('=== CONSOLE/NETWORK (' + logs.length + ') ===');
console.log([...new Set(logs)].slice(0, 40).join('\n'));
console.log('=== KEY MEASUREMENTS ===');
for (const [k, v] of Object.entries(report)) {
  if (k.startsWith('hover') || k.startsWith('reduced')) { console.log(k, JSON.stringify(v)); continue; }
  console.log(`\n--- ${k} ---`);
  console.log(' theme=', v.theme, 'glass=', v.glass, 'hOverflow=', v.horizontalOverflow, `doc ${v.docScrollWidth}/${v.docClientWidth}`);
  if (v.header) console.log(' header:', JSON.stringify(v.header.overflow), 'overlaps:', JSON.stringify(v.header.overlaps), 'offRight:', JSON.stringify(v.header.offRightEdge), 'controls:', v.header.controls.filter((c) => c.visible).length);
  if (v.composer) console.log(' composer:', JSON.stringify({ textColor: v.composer.textColor, pillBg: v.composer.pillBg, contrast: v.composer.contrastTextOnPill, radius: v.composer.pillBorderRadius, h: v.composer.pillHeight, fs: v.composer.fontSize }));
  if (v.sidebar) console.log(' sidebar:', JSON.stringify({ rect: v.sidebar.rect, visible: v.sidebar.visible }));
  if (v.promptCards?.length) console.log(' promptCards y:', v.promptCards.map((c) => `${c.i}:y=${c.y} t=${c.transform}`).join(' | '));
  if (v.smallTargets?.length) console.log(' smallTargets:', JSON.stringify(v.smallTargets.slice(0, 8)));
  if (v.fonts) console.log(' fonts:', JSON.stringify(v.fonts));
}
await browser.close();
