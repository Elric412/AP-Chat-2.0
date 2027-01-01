/**
 * Rendered visual verification of static HTML artifacts.
 *
 * File inspection can see what was written; this module checks what the browser
 * actually lays out. A written HTML document is rendered off-screen at mobile
 * and desktop widths, then computed colours, geometry and controls are measured
 * and compared with the selected design constraints (contrast, horizontal
 * overflow, touch target size, blank renders). The browser surface runs the
 * real layout engine, so CSS inheritance, media queries and flex/grid layout
 * are evaluated rather than guessed.
 *
 * Scripts are never executed inside the check frame. Pages that depend on a
 * client bundle may therefore report `rendered-empty`; that limit is stated in
 * the report note instead of being hidden.
 */

import type {
  DesignArtifact,
  DesignConstraintSet,
  DesignFinding,
  DesignFindingSeverity,
  DesignRenderedCheck,
  DesignVerificationCheckId,
  DesignVerificationReport,
} from '../types/design-systems';
import { verifyDesignArtifacts } from './verify';

const RENDERABLE_FILE = /\.html?$/i;
const RENDER_WIDTHS = [390, 1280] as const;
const RENDER_MAX_FILES = 2;
const RENDER_TIMEOUT_MS = 2500;
const MAX_FINDINGS_PER_CHECK = 6;
const MIN_TAP_TARGET_PX = 40;

export interface RenderedTextSample {
  /** Composite text colour as `rgb(r, g, b)`. */
  color: string;
  /** Effective opaque background behind the text as `rgb(r, g, b)`. */
  background: string;
  fontSizePx: number;
  fontWeight: number;
  text: string;
}

export interface RenderedControlSample {
  tag: string;
  label: string;
  width: number;
  height: number;
}

export interface RenderedSnapshot {
  width: number;
  scrollWidth: number;
  clientWidth: number;
  visible: boolean;
  text: RenderedTextSample[];
  controls: RenderedControlSample[];
}

export type DesignHtmlRenderer = (html: string, width: number) => Promise<RenderedSnapshot>;

interface Rgb {
  r: number;
  g: number;
  b: number;
}

function normalizePath(value: string): string {
  return value.replace(/\\/g, '/').replace(/^\.?\/+/, '').trim();
}

function resolveRelativePath(fromPath: string, href: string): string {
  const clean = href.split(/[?#]/)[0] ?? '';
  const base = normalizePath(fromPath).split('/').slice(0, -1);
  const parts = [...base, ...clean.split('/')];
  const out: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') out.pop();
    else out.push(part);
  }
  return out.join('/');
}

/**
 * Inline local stylesheets and strip scripts so a static artifact renders as a
 * self-contained document without executing generated code.
 */
export function prepareHtmlForRender(
  path: string,
  content: string,
  artifacts: readonly DesignArtifact[],
): string {
  const byPath = new Map(artifacts.map((artifact) => [normalizePath(artifact.path), artifact.content]));
  return content
    .replace(/<link\b[^>]*>/gi, (tag) => {
      if (!/\brel\s*=\s*["']?stylesheet/i.test(tag)) return tag;
      const href = /\bhref\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1];
      if (!href || /^(?:https?:)?\/\//i.test(href) || href.startsWith('data:')) return tag;
      const css = byPath.get(resolveRelativePath(path, href));
      return css ? `<style>\n${css}\n</style>` : tag;
    })
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<script\b[^>]*\/?>/gi, '');
}

function parseColor(value: string): { rgb: Rgb; alpha: number } | null {
  const input = value.trim().toLowerCase();
  if (!input || input === 'transparent' || input === 'none') return null;
  const rgbMatch = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[\s,/]+([\d.]+%?))?\s*\)$/i.exec(input);
  if (rgbMatch) {
    const alphaRaw = rgbMatch[4];
    const alpha = alphaRaw === undefined
      ? 1
      : alphaRaw.endsWith('%')
        ? Number(alphaRaw.slice(0, -1)) / 100
        : Number(alphaRaw);
    return {
      rgb: {
        r: Math.min(255, Math.max(0, Number(rgbMatch[1]))),
        g: Math.min(255, Math.max(0, Number(rgbMatch[2]))),
        b: Math.min(255, Math.max(0, Number(rgbMatch[3]))),
      },
      alpha: Number.isFinite(alpha) ? Math.min(1, Math.max(0, alpha)) : 1,
    };
  }
  const hexMatch = /^#([0-9a-f]{3,8})$/i.exec(input);
  if (hexMatch) {
    const hex = hexMatch[1];
    const expand = hex.length === 3 || hex.length === 4
      ? hex.split('').map((char) => char + char).join('')
      : hex;
    if (expand.length !== 6 && expand.length !== 8) return null;
    return {
      rgb: {
        r: parseInt(expand.slice(0, 2), 16),
        g: parseInt(expand.slice(2, 4), 16),
        b: parseInt(expand.slice(4, 6), 16),
      },
      alpha: expand.length === 8 ? parseInt(expand.slice(6, 8), 16) / 255 : 1,
    };
  }
  return null;
}

function composite(foreground: { rgb: Rgb; alpha: number }, background: Rgb): Rgb {
  const alpha = Math.min(1, Math.max(0, foreground.alpha));
  return {
    r: Math.round(foreground.rgb.r * alpha + background.r * (1 - alpha)),
    g: Math.round(foreground.rgb.g * alpha + background.g * (1 - alpha)),
    b: Math.round(foreground.rgb.b * alpha + background.b * (1 - alpha)),
  };
}

function rgbString(rgb: Rgb): string {
  return `rgb(${Math.round(rgb.r)}, ${Math.round(rgb.g)}, ${Math.round(rgb.b)})`;
}

function channel(value: number): number {
  const normalized = value / 255;
  return normalized <= 0.03928 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4;
}

function luminance(rgb: Rgb): number {
  return 0.2126 * channel(rgb.r) + 0.7152 * channel(rgb.g) + 0.0722 * channel(rgb.b);
}

export function contrastRatio(a: Rgb, b: Rgb): number {
  const first = luminance(a);
  const second = luminance(b);
  const lighter = Math.max(first, second);
  const darker = Math.min(first, second);
  return (lighter + 0.05) / (darker + 0.05);
}

function finding(
  check: DesignVerificationCheckId,
  severity: DesignFindingSeverity,
  path: string,
  message: string,
  evidence?: string,
): DesignFinding {
  return { check, severity, path, message, ...(evidence ? { evidence } : {}) };
}

export function evaluateRenderedSnapshot(input: {
  path: string;
  width: number;
  snapshot: RenderedSnapshot;
}): DesignFinding[] {
  const { path, width, snapshot } = input;
  const out: DesignFinding[] = [];
  if (!snapshot.visible) {
    out.push(finding(
      'rendered-empty',
      'warning',
      path,
      `Rendered page has no visible content at ${width}px (scripts are not executed during the visual check).`,
    ));
  }
  if (width <= 480 && snapshot.scrollWidth > snapshot.clientWidth + 1) {
    out.push(finding(
      'rendered-overflow',
      'warning',
      path,
      `Page overflows horizontally at ${width}px (${Math.round(snapshot.scrollWidth)}px wide in a ${Math.round(snapshot.clientWidth)}px viewport).`,
      `${snapshot.scrollWidth}>${snapshot.clientWidth}`,
    ));
  }
  if (width <= 480) {
    for (const control of snapshot.controls) {
      if (control.width >= MIN_TAP_TARGET_PX && control.height >= MIN_TAP_TARGET_PX) continue;
      out.push(finding(
        'rendered-tap-target',
        'warning',
        path,
        `Control "${control.label || control.tag}" is ${Math.round(control.width)}×${Math.round(control.height)}px; touch targets should be at least ${MIN_TAP_TARGET_PX}×${MIN_TAP_TARGET_PX}px.`,
        `${control.tag}:${Math.round(control.width)}x${Math.round(control.height)}`,
      ));
    }
  }
  const seenContrast = new Set<string>();
  for (const sample of snapshot.text) {
    const fg = parseColor(sample.color);
    const bg = parseColor(sample.background);
    if (!fg || !bg) continue;
    const ratio = contrastRatio(fg.rgb, bg.rgb);
    const large = sample.fontSizePx >= 24 || (sample.fontSizePx >= 18.66 && sample.fontWeight >= 700);
    const threshold = large ? 3 : 4.5;
    if (ratio >= threshold) continue;
    const key = `${sample.color}|${sample.background}`;
    if (seenContrast.has(key)) continue;
    seenContrast.add(key);
    const snippet = sample.text.length > 36 ? `${sample.text.slice(0, 33)}…` : sample.text;
    out.push(finding(
      'rendered-contrast',
      'warning',
      path,
      `Text "${snippet}" has contrast ratio ${ratio.toFixed(2)}:1 (needs ${threshold}:1).`,
      `${sample.color} on ${sample.background}`,
    ));
  }
  return out;
}

/**
 * Render one HTML document inside a hidden, same-origin iframe with scripts
 * disabled, and measure the rendered DOM. Works only in a browser document.
 */
export async function renderHtmlInBrowserFrame(html: string, width: number): Promise<RenderedSnapshot> {
  if (typeof document === 'undefined' || !document.body) {
    throw new Error('No browser document is available for rendering.');
  }
  const frame = document.createElement('iframe');
  frame.setAttribute('sandbox', 'allow-same-origin');
  frame.setAttribute('aria-hidden', 'true');
  frame.setAttribute('tabindex', '-1');
  frame.style.cssText =
    `position:fixed;left:-10000px;top:0;width:${width}px;height:900px;border:0;opacity:0;pointer-events:none;`;
  frame.srcdoc = html;

  const loaded = new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    frame.addEventListener('load', done, { once: true });
    setTimeout(done, 900);
  });
  document.body.appendChild(frame);
  try {
    await loaded;
    const win = frame.contentWindow;
    const doc = frame.contentDocument;
    if (!win || !doc || !doc.body) throw new Error('Rendered frame is unavailable.');
    await Promise.race([
      doc.fonts?.ready ?? Promise.resolve(),
      new Promise((resolve) => setTimeout(resolve, 250)),
    ]);
    await new Promise<void>((resolve) => {
      win.requestAnimationFrame(() => win.requestAnimationFrame(() => resolve()));
    });

    const text: RenderedTextSample[] = [];
    const controls: RenderedControlSample[] = [];
    let mediaCount = 0;
    let paintedCount = 0;
    const elements = Array.from(doc.body.querySelectorAll('*')).slice(0, 600);
    for (const element of elements) {
      const style = win.getComputedStyle(element);
      if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) continue;
      const rect = element.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      const tag = element.tagName.toLowerCase();
      if (tag === 'img' || tag === 'svg' || tag === 'canvas' || tag === 'video') mediaCount += 1;
      const bgProbe = parseColor(style.backgroundColor);
      if (bgProbe && bgProbe.alpha > 0.05) paintedCount += 1;

      if (element.matches('button, [role="button"], input:not([type="hidden"]), select, textarea') && controls.length < 50) {
        const label = (
          element.getAttribute('aria-label')
          || element.textContent
          || element.getAttribute('type')
          || tag
        ).replace(/\s+/g, ' ').trim().slice(0, 40);
        controls.push({ tag, label, width: rect.width, height: rect.height });
      }

      if (text.length >= 200) continue;
      const directText = Array.from(element.childNodes)
        .filter((node) => node.nodeType === 3)
        .map((node) => node.textContent ?? '')
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim();
      if (directText.length < 2) continue;

      let background: Rgb = { r: 255, g: 255, b: 255 };
      let overImage = false;
      let node: Element | null = element;
      while (node) {
        const nodeStyle = win.getComputedStyle(node);
        if (nodeStyle.backgroundImage && nodeStyle.backgroundImage !== 'none') {
          overImage = true;
          break;
        }
        const parsedBg = parseColor(nodeStyle.backgroundColor);
        if (parsedBg && parsedBg.alpha > 0.05) {
          background = composite(parsedBg, background);
          break;
        }
        node = node.parentElement;
      }
      if (overImage) continue;
      const fg = parseColor(style.color);
      if (!fg) continue;
      const foreground = composite(fg, background);
      const fontSize = Number.parseFloat(style.fontSize) || 16;
      const fontWeight = Number.parseInt(style.fontWeight, 10) || (style.fontWeight === 'bold' ? 700 : 400);
      text.push({
        color: rgbString(foreground),
        background: rgbString(background),
        fontSizePx: fontSize,
        fontWeight,
        text: directText.slice(0, 60),
      });
    }

    const root = doc.documentElement;
    const bodyText = (doc.body.innerText ?? doc.body.textContent ?? '').trim();
    return {
      width,
      scrollWidth: Math.max(root.scrollWidth, doc.body.scrollWidth),
      clientWidth: root.clientWidth || width,
      visible: bodyText.length > 0 || controls.length > 0 || mediaCount > 0 || paintedCount > 0,
      text,
      controls,
    };
  } finally {
    frame.remove();
  }
}

export function defaultHtmlRenderer(): DesignHtmlRenderer | null {
  if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
    return renderHtmlInBrowserFrame;
  }
  return null;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Render timed out after ${timeoutMs}ms`)), timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function finalizeReport(input: {
  base: DesignVerificationReport;
  extraFindings: readonly DesignFinding[];
  rendered: DesignRenderedCheck;
  renderedFileCount: number;
}): DesignVerificationReport {
  const counts = new Map<DesignVerificationCheckId, number>();
  const findings: DesignFinding[] = [];
  for (const item of [...input.base.findings, ...input.extraFindings]) {
    const count = counts.get(item.check) ?? 0;
    if (count >= MAX_FINDINGS_PER_CHECK) continue;
    counts.set(item.check, count + 1);
    findings.push(item);
  }
  if (input.base.verdict === 'skipped') {
    return { ...input.base, rendered: input.rendered };
  }
  const errors = findings.filter((item) => item.severity === 'error').length;
  const fileCount = input.base.checkedFiles.length;
  const verdict: DesignVerificationReport['verdict'] = findings.length > 0 ? 'needs_changes' : 'pass';
  const renderedPart = input.renderedFileCount > 0
    ? `, including ${input.renderedFileCount} rendered HTML file${input.renderedFileCount === 1 ? '' : 's'}`
    : '';
  const summary = findings.length === 0
    ? `Design check passed for ${fileCount} UI file${fileCount === 1 ? '' : 's'}${renderedPart}.`
    : `Design check found ${findings.length} issue${findings.length === 1 ? '' : 's'} (${errors} error${errors === 1 ? '' : 's'}) in ${fileCount} UI file${fileCount === 1 ? '' : 's'}.`;
  return { ...input.base, verdict, findings, summary, rendered: input.rendered };
}

/**
 * Combine file inspection with a real rendered pass over written HTML files.
 * When no renderer exists (for example on a server without a browser), the
 * report states that honestly and keeps the file findings.
 */
export async function verifyDesignArtifactsWithRender(input: {
  constraints: DesignConstraintSet | null;
  artifacts: readonly DesignArtifact[];
  render?: DesignHtmlRenderer | null;
  timeoutMs?: number;
}): Promise<DesignVerificationReport> {
  const base = verifyDesignArtifacts({ constraints: input.constraints, artifacts: input.artifacts });
  const htmlFiles = input.artifacts
    .filter((artifact) => RENDERABLE_FILE.test(artifact.path) && artifact.content.trim().length > 0)
    .map((artifact) => {
      const path = normalizePath(artifact.path);
      return { path, content: artifact.content };
    })
    .slice(0, RENDER_MAX_FILES);

  if (!input.constraints || htmlFiles.length === 0) {
    return {
      ...base,
      rendered: { status: 'no-html', files: htmlFiles.map((file) => file.path), widths: [] },
    };
  }

  const renderer = input.render === undefined ? defaultHtmlRenderer() : input.render;
  const widths = [...RENDER_WIDTHS];
  if (!renderer) {
    return {
      ...base,
      rendered: {
        status: 'unavailable',
        files: htmlFiles.map((file) => file.path),
        widths,
        note: 'No browser renderer is available in this runtime; only file checks ran.',
      },
    };
  }

  const findings: DesignFinding[] = [];
  const renderedFiles: string[] = [];
  let renderedSnapshots = 0;
  let failureNote: string | undefined;
  const timeoutMs = input.timeoutMs ?? RENDER_TIMEOUT_MS;
  for (const file of htmlFiles) {
    const prepared = prepareHtmlForRender(file.path, file.content, input.artifacts);
    let fileRendered = false;
    for (const width of widths) {
      try {
        const snapshot = await withTimeout(renderer(prepared, width), timeoutMs);
        fileRendered = true;
        renderedSnapshots += 1;
        findings.push(...evaluateRenderedSnapshot({ path: file.path, width, snapshot }));
      } catch (error) {
        failureNote = error instanceof Error ? error.message : String(error);
      }
    }
    if (fileRendered) renderedFiles.push(file.path);
  }

  if (renderedSnapshots === 0) {
    return {
      ...base,
      rendered: {
        status: 'unavailable',
        files: htmlFiles.map((file) => file.path),
        widths,
        note: failureNote ? `Rendered check failed: ${failureNote}` : 'Rendered check produced no measurement.',
      },
    };
  }

  return finalizeReport({
    base,
    extraFindings: findings,
    renderedFileCount: renderedFiles.length,
    rendered: {
      status: 'rendered',
      files: renderedFiles,
      widths: [...new Set(widths)],
      ...(failureNote ? { note: `Some renders failed: ${failureNote}` } : {}),
    },
  });
}
