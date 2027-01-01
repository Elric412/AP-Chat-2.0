import { chromium } from 'playwright';
import fs from 'node:fs';

const OUT = '/workspace/chats/436a77a48e18d133a9fa0898/artifacts/audit';
const BASE = 'http://127.0.0.1:4311';
fs.mkdirSync(OUT, { recursive: true });

const MD = [
  '### Refactoring the debounce helper',
  '',
  'Here is a short paragraph with **bold text**, *italic text*, an `inline code span`, and a [link to the docs](https://example.com/docs).',
  '',
  '- First bullet item',
  '- Second bullet item with `code`',
  '',
  '> A blockquote line that should render with a left rule.',
  '',
  '---',
  '',
  '| Model | Latency | Cost |',
  '| --- | --- | --- |',
  '| alpha | 320ms | $0.0012 |',
  '',
  '```typescript',
  'export function debounce<T extends (...args: unknown[]) => void>(',
  '  fn: T,',
  '  wait = 250,',
  ') {',
  '  return fn;',
  '}',
  '```',
].join('\n');

const seed = async ({ conversationId }) => {
  const open = () => new Promise((res, rej) => {
    const r = indexedDB.open('byok-chat', 2);
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  const db = await open();
  const tx = db.transaction(['messages', 'conversations'], 'readwrite');
  const msgStore = tx.objectStore('messages');
  await new Promise((res) => {
    const r = msgStore.index('by-conversationId').openCursor(conversationId);
    r.onsuccess = () => { const c = r.result; if (c) { c.delete(); c.continue(); } else res(); };
    r.onerror = () => res();
  });
  const base = {
    conversationId, branchId: 'b1', activeChildIndex: 0, parameters: {},
    tokenCounts: { input: 0, output: 0, thinking: 0, cached: 0 },
    costEstimate: { inputCost: 0, outputCost: 0, thinkingCost: 0, cachedDiscount: 0, totalCost: 0 },
    latency: 812, toolCalls: [], toolResults: [], thinkingContent: null, attachmentIds: [],
    webSearchResults: [], artifactRefs: [], comparisonId: null, summaryRefs: [],
    metadata: { pinned: false, bookmarked: false }, _clock: 1, _deleted: false,
  };
  const rootId = 'root-e2e', userId = 'user-e2e', asstId = 'asst-e2e';
  const t = Date.now();
  const recs = [
    { ...base, id: rootId, parentId: null, branchId: rootId, childIds: [userId], role: 'system', content: [], model: null, provider: null, timestamp: t, status: 'complete' },
    { ...base, id: userId, parentId: rootId, childIds: [asstId], role: 'user', content: [{ type: 'text', text: 'Short question?' }], model: null, provider: null, timestamp: t + 1000, status: 'complete' },
    { ...base, id: asstId, parentId: userId, childIds: [], role: 'assistant', content: [{ type: 'text', text: MD }], model: 'gemini-3.1-flash-lite', provider: 'google', timestamp: t + 2000, status: 'complete' },
  ];
  for (const m of recs) msgStore.put(m);
  const convStore = tx.objectStore('conversations');
  const conv = await new Promise((res) => { const r = convStore.get(conversationId); r.onsuccess = () => res(r.result); });
  if (conv) { conv.rootNodeId = rootId; conv.messageCount = 2; conv.updatedAt = t; convStore.put(conv); }
  await new Promise((res, rej) => { tx.oncomplete = res; tx.onerror = rej; tx.onabort = rej; });
  db.close();
  return { rootId, convId: conv?.id ?? null };
};

const parseRgb = (s) => {
  const m = String(s).match(/rgba?\(([^)]+)\)/);
  if (!m) return null;
  const p = m[1].split(/[,\s/]+/).filter(Boolean).map(Number);
  return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 };
};
const lum = ({ r, g, b }) => {
  const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
};
const contrast = (a, b) => {
  if (!a || !b) return null;
  const [l1, l2] = [lum(a), lum(b)].sort((x, y) => y - x);
  return Math.round(((l1 + 0.05) / (l2 + 0.05)) * 100) / 100;
};

const browser = await chromium.launch({ args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const results = {};

for (const theme of ['dark', 'light']) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript((t) => { try { localStorage.setItem('byok-theme', t); } catch {} }, theme);
  const page = await ctx.newPage();
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded', timeout: 90000 });
  await page.waitForSelector('textarea', { timeout: 60000 });
  await page.waitForTimeout(1200);
  await page.click('button[aria-label="New conversation"]');
  await page.waitForTimeout(900);
  const convId = new URL(page.url()).pathname.split('/').pop();
  await page.evaluate(seed, { conversationId: convId });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(3500);

  results[theme] = await page.evaluate(() => {
    const q = (s) => document.querySelector(s);
    const cs = (el, p) => (el ? getComputedStyle(el).getPropertyValue(p) : null);
    const heading = q('h3');
    const rule = q('hr');
    const link = q('a[href*="example.com"]');
    const inline = q('code');
    const th = q('th');
    const content = q('[class*="content"]');
    const prose = [...document.querySelectorAll('p')].find((p) => p.textContent.includes('short paragraph'));
    const ta = q('textarea');
    const pill = ta?.closest('div[class*="rounded"]');
    return {
      themeAttr: document.documentElement.getAttribute('data-theme'),
      transitioning: document.documentElement.hasAttribute('data-theme-transitioning'),
      bodyBg: cs(document.body, 'background-color'),
      bodyColor: cs(document.body, 'color'),
      contentColor: cs(content, 'color'),
      headingColor: cs(heading, 'color'),
      headingTag: heading?.tagName ?? null,
      proseColor: cs(prose, 'color'),
      proseFontSize: cs(prose, 'font-size'),
      ruleBorderTopWidth: cs(rule, 'border-top-width'),
      ruleBorderTopColor: cs(rule, 'border-top-color'),
      ruleHeight: rule ? Math.round(rule.getBoundingClientRect().height) : null,
      linkColor: cs(link, 'color'),
      inlineBg: cs(inline, 'background-color'),
      inlineBorder: cs(inline, 'border-top-width') + ' ' + cs(inline, 'border-top-color'),
      thBg: cs(th, 'background-color'),
      textareaColor: cs(ta, 'color'),
      textareaPlaceholderColor: cs(ta, 'color'),
      pillBg: cs(pill, 'background-color'),
      pillClass: (pill?.className || '').slice(0, 90),
      tokenText1: cs(document.documentElement, '--color-text-1').trim(),
      tokenBorder1: cs(document.documentElement, '--color-border-1').trim(),
      h1Size: (() => { const h = document.querySelector('h1'); return h ? cs(h, 'font-size') + '/' + Math.round(h.getBoundingClientRect().height) : null; })(),
    };
  });

  const r = results[theme];
  const bodyBg = parseRgb(r.bodyBg);
  const pillBg = parseRgb(r.pillBg) || bodyBg;
  results[theme].contrast = {
    contentOnBody: contrast(parseRgb(r.contentColor), bodyBg),
    headingOnBody: contrast(parseRgb(r.headingColor), bodyBg),
    proseOnBody: contrast(parseRgb(r.proseColor), bodyBg),
    linkOnBody: contrast(parseRgb(r.linkColor), bodyBg),
    textareaOnPill: contrast(parseRgb(r.textareaColor), pillBg),
  };

  await page.screenshot({ path: `${OUT}/rest-${theme}.png`, fullPage: false });
  await ctx.close();
}

await browser.close();
fs.writeFileSync(`${OUT}/probe-light-report.json`, JSON.stringify(results, null, 2));
console.log(JSON.stringify(results, null, 2));
