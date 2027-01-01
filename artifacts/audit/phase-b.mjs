import { chromium } from 'playwright';
import fs from 'node:fs';

const OUT = '/workspace/chats/436a77a48e18d133a9fa0898/artifacts/audit';
const BASE = 'http://127.0.0.1:3002';
fs.mkdirSync(OUT, { recursive: true });

const MD = [
  '### Refactoring the debounce helper',
  '',
  'Here is a short paragraph with **bold text**, *italic text*, an `inline code span`, and a [link to the docs](https://example.com/docs). It also contains a very long unbroken token that should not break layout: supercalifragilisticexpialidocious-supercalifragilisticexpialidocious.',
  '',
  '- First bullet item',
  '- Second bullet item with `code`',
  '- Third bullet item',
  '',
  '1. Ordered one',
  '2. Ordered two',
  '',
  '> A blockquote line that should render with a left rule.',
  '',
  '---',
  '',
  '| Model | Latency | Cost |',
  '| --- | --- | --- |',
  '| alpha | 320ms | $0.0012 |',
  '| beta | 810ms | $0.0034 |',
  '',
  '```typescript',
  'export function debounce<T extends (...args: unknown[]) => void>(',
  '  fn: T,',
  '  wait = 250,',
  ') {',
  '  let timer: ReturnType<typeof setTimeout> | null = null;',
  '  return (...args: Parameters<T>) => {',
  '    if (timer) clearTimeout(timer);',
  '    timer = setTimeout(() => fn(...args), wait);',
  '  };',
  '}',
  '```',
  '',
  'Closing sentence after the code block.',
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
  // wipe existing messages for this conversation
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
  const rootId = 'root-e2e';
  const userId = 'user-e2e';
  const asstId = 'asst-e2e';
  const t = Date.now();
  const recs = [
    { ...base, id: rootId, parentId: null, branchId: rootId, childIds: [userId], role: 'system', content: [], model: null, provider: null, timestamp: t, status: 'complete' },
    { ...base, id: userId, parentId: rootId, childIds: [asstId], role: 'user', content: [{ type: 'text', text: 'Short question?' }], model: null, provider: null, timestamp: t + 1000, status: 'complete' },
    { ...base, id: asstId, parentId: userId, childIds: [], role: 'assistant', content: [{ type: 'text', text: MD }], model: 'gemini-3.1-flash-lite', provider: 'google', timestamp: t + 2000, status: 'complete' },
  ];
  for (const m of recs) msgStore.put(m);
  // point the conversation at our root
  const convStore = tx.objectStore('conversations');
  const conv = await new Promise((res) => { const r = convStore.get(conversationId); r.onsuccess = () => res(r.result); });
  if (conv) { conv.rootNodeId = rootId; conv.messageCount = 2; conv.updatedAt = t; convStore.put(conv); }
  await new Promise((res, rej) => { tx.oncomplete = res; tx.onerror = rej; tx.onabort = rej; });
  db.close();
  return { rootId, conv: conv ? { id: conv.id, title: conv.title } : null };
};

const browser = await chromium.launch({ args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const logs = [];
const results = {};

for (const theme of ['dark', 'light']) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript((t) => { try { localStorage.setItem('byok-theme', t); } catch {} }, theme);
  const page = await ctx.newPage();
  page.on('console', (m) => { if (['error', 'warning'].includes(m.type())) logs.push(`[${theme}] console.${m.type()}: ${m.text().slice(0, 200)}`); });
  page.on('pageerror', (e) => logs.push(`[${theme}] pageerror: ${String(e.message).slice(0, 200)}`));
  page.on('requestfailed', (r) => logs.push(`[${theme}] reqfail: ${r.url().slice(0, 110)} ${r.failure()?.errorText}`));
  page.on('response', (r) => { if (r.status() >= 400) logs.push(`[${theme}] HTTP ${r.status()} ${r.url().slice(0, 110)}`); });

  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded', timeout: 90000 });
  await page.waitForSelector('textarea', { timeout: 60000 });
  await page.waitForTimeout(1200);

  // create a conversation through the UI so we get a valid record shape
  await page.click('button[aria-label="New conversation"]');
  await page.waitForTimeout(900);
  const convId = new URL(page.url()).pathname.split('/').pop();
  const seeded = await page.evaluate(seed, { conversationId: convId });

  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(3000);

  // ---- measurements ----
  results[`${theme}-messages`] = await page.evaluate(() => {
    const rect = (el) => { const r = el.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }; };
    const cs = (el, p) => (el ? getComputedStyle(el).getPropertyValue(p) : null);
    const out = {};
    const bubbles = [...document.querySelectorAll('[data-role]')].filter((b) => b.getAttribute('data-role') !== 'system');
    out.bubbles = bubbles.map((b) => ({ role: b.getAttribute('data-role'), ...rect(b), alignSelf: cs(b, 'align-self'), maxWidth: cs(b, 'max-width'), padding: cs(b, 'padding'), marginBottom: cs(b, 'margin-bottom') }));
    const inner = document.querySelector('[class*="messageListInner"]');
    out.container = inner ? rect(inner) : null;
    // inline code + hr + table + links
    const inline = document.querySelector('code[class*="inlineCode"]');
    out.inlineCode = inline ? { ...rect(inline), bg: cs(inline, 'background-color'), border: cs(inline, 'border-top-width') + ' ' + cs(inline, 'border-top-style'), radius: cs(inline, 'border-radius') } : null;
    const hr = document.querySelector('hr');
    out.hr = hr ? { ...rect(hr), borderTop: cs(hr, 'border-top-width') + ' ' + cs(hr, 'border-top-style') + ' ' + cs(hr, 'border-top-color') } : null;
    const table = document.querySelector('table');
    out.table = table ? { ...rect(table), border: cs(table, 'border-top-width') + ' ' + cs(table, 'border-top-style'), thBg: cs(table.querySelector('th'), 'background-color') } : null;
    const link = document.querySelector('a[class*="link"]');
    out.link = link ? { color: cs(link, 'color'), textDecoration: cs(link, 'text-decoration-line') } : null;
    const heading = document.querySelector('h3[class*="heading"]');
    out.heading = heading ? { color: cs(heading, 'color'), fontSize: cs(heading, 'font-size'), ...rect(heading) } : null;
    // footer actions
    const footer = document.querySelector('[class*="footerActions"]');
    out.footerActions = footer ? { opacity: cs(footer, 'opacity') } : null;
    // code block
    const fig = document.querySelector('figure[class*="block"]');
    out.codeBlock = fig ? { ...rect(fig), overflow: cs(fig, 'overflow'), contain: cs(fig, 'contain') } : null;
    const head = fig ? fig.querySelector('[class*="head"]') : null;
    out.codeHead = head ? { ...rect(head), scrollWidth: head.scrollWidth, clientWidth: head.clientWidth, clipped: head.scrollWidth > head.clientWidth } : null;
    const btns = head ? [...head.querySelectorAll('button')] : [];
    out.codeButtons = btns.map((b) => ({ label: b.getAttribute('aria-label') || b.textContent.trim(), ...rect(b) }));
    out.codeButtonsOverflow = btns.filter((b) => { const r = b.getBoundingClientRect(); const hr2 = head.getBoundingClientRect(); return r.right > hr2.right + 1 || r.left < hr2.left - 1; }).map((b) => b.getAttribute('aria-label') || b.textContent.trim());
    const overflowContainer = fig ? fig.querySelector('[class*="codeFlexWrap"]') : null;
    out.codeScroll = overflowContainer ? { scrollWidth: overflowContainer.scrollWidth, clientWidth: overflowContainer.clientWidth, maxHeight: cs(overflowContainer, 'max-height') } : null;
    // transcript container
    const log = document.querySelector('[role="log"]');
    out.log = log ? { ...rect(log), scrollHeight: log.scrollHeight, clientHeight: log.clientHeight } : null;
    return out;
  });
  await page.screenshot({ path: `${OUT}/chat-${theme}-1280.png`, fullPage: false });

  // ---- line numbers toggle ----
  const linesBtn = page.locator('button[aria-label="Toggle line numbers"]').first();
  if (await linesBtn.count()) {
    await linesBtn.click();
    await page.waitForTimeout(400);
    results[`${theme}-lines`] = await page.evaluate(() => {
      const nums = [...document.querySelectorAll('[class*="lineNumber"]')];
      const codeEl = document.querySelector('pre[class*="pre"] code');
      const codeText = codeEl ? codeEl.textContent.split('\n') : [];
      const codeLines = [...document.querySelectorAll('[class*="lineNumber"]')].length;
      const firstNum = nums[0] ? nums[0].getBoundingClientRect() : null;
      const codeRect = codeEl ? codeEl.getBoundingClientRect() : null;
      const numLineHeight = nums[0] ? getComputedStyle(nums[0]).lineHeight : null;
      const codeLineHeight = codeEl ? getComputedStyle(codeEl).lineHeight : null;
      const numFont = nums[0] ? getComputedStyle(nums[0]).fontSize : null;
      const codeFont = codeEl ? getComputedStyle(codeEl).fontSize : null;
      // measure the vertical distance between line 1 and line 5 in the gutter vs code
      const num5 = nums[4] ? nums[4].getBoundingClientRect() : null;
      const range = document.createRange();
      let codeFifthY = null;
      if (codeEl && codeText.length > 4) {
        const lines = codeEl.textContent.split('\n');
        let idx = 0; for (let i = 0; i < 4; i++) idx += lines[i].length + 1;
        range.setStart(codeEl.firstChild, Math.min(idx, codeEl.firstChild.length));
        range.setEnd(codeEl.firstChild, Math.min(idx + 1, codeEl.firstChild.length));
        const r = range.getBoundingClientRect();
        codeFifthY = Math.round(r.y);
      }
      return {
        gutterCount: nums.length, codeLineCount: codeText.length,
        numFont, codeFont, numLineHeight, codeLineHeight,
        num1Y: firstNum ? Math.round(firstNum.y) : null,
        num5Y: num5 ? Math.round(num5.y) : null,
        codeTopY: codeRect ? Math.round(codeRect.y) : null,
        codeLine5Y: codeFifthY,
        gutterSpacing: num5 && firstNum ? Math.round((num5.y - firstNum.y) / 4 * 100) / 100 : null,
      };
    });
    await page.screenshot({ path: `${OUT}/chat-${theme}-linenumbers.png` });
  }

  // ---- fullscreen expand ----
  const fsBtn = page.locator('button[aria-label="Expand full screen"]').first();
  if (await fsBtn.count()) {
    await fsBtn.click();
    await page.waitForTimeout(700);
    results[`${theme}-fullscreen`] = await page.evaluate(() => {
      const fig = document.querySelector('[class*="fullscreenBlock"]');
      if (!fig) return { found: false };
      const r = fig.getBoundingClientRect();
      const style = getComputedStyle(fig);
      let clippedBy = [];
      let p = fig.parentElement;
      while (p) {
        const s = getComputedStyle(p);
        if (/(hidden|auto|scroll|clip)/.test(s.overflow + s.overflowY + s.overflowX) || s.contain.includes('paint') || s.contentVisibility === 'auto') {
          clippedBy.push({ tag: p.tagName, cls: String(p.className).slice(0, 40), overflow: s.overflow, contain: s.contain, cv: s.contentVisibility, box: (() => { const b = p.getBoundingClientRect(); return { x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width), h: Math.round(b.height) }; })() });
        }
        p = p.parentElement;
      }
      return { found: true, rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }, position: style.position, zIndex: style.zIndex, viewport: { w: window.innerWidth, h: window.innerHeight }, expected: { x: window.innerWidth * 0.05, y: window.innerHeight * 0.05, w: window.innerWidth * 0.9, h: window.innerHeight * 0.9 }, clippingAncestors: clippedBy.slice(0, 6) };
    });
    await page.screenshot({ path: `${OUT}/chat-${theme}-fullscreen.png` });
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);
    results[`${theme}-fullscreen-esc`] = await page.evaluate(() => ({ stillFullscreen: !!document.querySelector('[class*="fullscreenBlock"]') }));
    if (await page.locator('button[aria-label="Exit fullscreen"]').count()) { await page.locator('button[aria-label="Exit fullscreen"]').first().click(); await page.waitForTimeout(300); }
  }

  // ---- sidebar hover reflow ----
  const item = page.locator('nav[aria-label="Conversations"] [role="button"]').first();
  if (await item.count()) {
    const before = await page.evaluate(() => {
      const t = document.querySelector('nav[aria-label="Conversations"] [class*="title"]');
      return t ? { w: Math.round(t.getBoundingClientRect().width), text: t.textContent, scrollW: t.scrollWidth } : null;
    });
    await item.hover();
    await page.waitForTimeout(350);
    const after = await page.evaluate(() => {
      const t = document.querySelector('nav[aria-label="Conversations"] [class*="title"]');
      const actions = document.querySelector('nav[aria-label="Conversations"] [class*="actionsWrap"]');
      return t ? { w: Math.round(t.getBoundingClientRect().width), text: t.textContent, scrollW: t.scrollWidth, actionsDisplay: actions ? getComputedStyle(actions).display : null, actionBtn: actions ? (() => { const b = actions.querySelector('button'); const r = b.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height) }; })() : null } : null;
    });
    results[`${theme}-sidebarHover`] = { before, after, widthDelta: before && after ? after.w - before.w : null };
    await page.screenshot({ path: `${OUT}/chat-${theme}-sidebar-hover.png` });
  }

  await ctx.close();
}

fs.writeFileSync(`${OUT}/phase-b-report.json`, JSON.stringify(results, null, 2));
fs.writeFileSync(`${OUT}/console-log-b.txt`, logs.join('\n'));
console.log(JSON.stringify(results, null, 1));
console.log('=== LOGS (' + logs.length + ') ===');
console.log([...new Set(logs)].slice(0, 25).join('\n'));
await browser.close();
