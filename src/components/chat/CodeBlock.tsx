"use client";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import { motion, AnimatePresence } from 'framer-motion';
import {
  ChevronDown,
  ChevronUp,
  Code2,
  Download,
  Eye,
  Maximize2,
  Minimize2,
  WrapText,
} from 'lucide-react';
import { useAppStore } from '../../store';
import type { ArtifactType } from '../../types/artifacts';
import { tokenizeCodeLines, type CodeTokenType } from '../../lib/code-highlight';
import { backdropTransition, modalMotion } from '../../lib/motion';
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip';
import styles from './CodeBlock.module.css';

const useIsoLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

type CopyState = 'idle' | 'copied' | 'failed';

const INLINE_COLLAPSE_THRESHOLD = 22;

const TOKEN_CLASS: Record<CodeTokenType, string> = {
  plain: styles.tokPlain,
  keyword: styles.tokKeyword,
  string: styles.tokString,
  number: styles.tokNumber,
  function: styles.tokFunction,
  type: styles.tokType,
  comment: styles.tokComment,
  operator: styles.tokOperator,
  property: styles.tokProperty,
  tag: styles.tokTag,
};

export async function copyCodeText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall back to execCommand on restricted origins or mobile webviews.
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.top = '0';
    area.style.left = '0';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.focus();
    area.select();
    area.setSelectionRange(0, text.length);
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

export function useCodeScrollFade(
  ref: RefObject<HTMLElement | null>,
  deps: unknown[] = [],
): { canScrollRight: boolean; hasOverflow: boolean } {
  const [canScrollRight, setCanScrollRight] = useState(false);
  const [hasOverflow, setHasOverflow] = useState(false);

  useIsoLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    let frame = 0;
    const update = () => {
      frame = 0;
      const max = el.scrollWidth - el.clientWidth;
      if (max <= 2) {
        el.removeAttribute('data-overflow');
        setHasOverflow(false);
        setCanScrollRight(false);
        return;
      }
      const x = Math.max(0, Math.min(max, el.scrollLeft));
      el.style.setProperty('--cb-fl', `${Math.min(16, x)}px`);
      el.style.setProperty('--cb-fr', `${Math.min(16, max - x)}px`);
      el.setAttribute('data-overflow', '');
      setHasOverflow(true);
      setCanScrollRight(max - x > 4);
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    update();
    el.addEventListener('scroll', schedule, { passive: true });
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedule);
    ro?.observe(el);
    if (el.firstElementChild) ro?.observe(el.firstElementChild);
    return () => {
      el.removeEventListener('scroll', schedule);
      ro?.disconnect();
      if (frame) cancelAnimationFrame(frame);
    };
  }, deps);

  return { canScrollRight, hasOverflow };
}

const LABELS: Record<CopyState, string> = { idle: 'Copy', copied: 'Copied', failed: 'Failed' };

export function CodeBlockCopy({
  text,
  disabled = false,
  label = 'Copy code',
}: {
  text: string | (() => string);
  disabled?: boolean;
  label?: string;
}) {
  const [state, setState] = useState<CopyState>('idle');
  const [width, setWidth] = useState<number | undefined>(undefined);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const labels = useRef<HTMLSpanElement>(null);

  useEffect(() => () => clearTimeout(timer.current), []);

  useIsoLayoutEffect(() => {
    const measure = () => {
      const el = labels.current?.querySelector<HTMLElement>(`[data-key="${state}"]`);
      if (el) setWidth(el.offsetWidth);
    };
    measure();
    document.fonts?.ready.then(measure).catch(() => {});
  }, [state]);

  const copy = async () => {
    if (disabled) return;
    const ok = await copyCodeText(typeof text === 'function' ? text() : text);
    setState(ok ? 'copied' : 'failed');
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setState('idle'), ok ? 1400 : 2000);
  };

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          className={styles.cbCopy}
          data-state={state}
          disabled={disabled}
          onClick={copy}
          aria-label={state === 'copied' ? 'Copied' : state === 'failed' ? 'Copy failed' : label}
        >
          <span className={styles.cbCopyIcons} aria-hidden="true">
            <svg data-on={state === 'idle'} viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><rect x="9" y="9" width="11" height="11" rx="2.5" /><path d="M5 15a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2" /></svg>
            <svg data-on={state === 'copied'} viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path className={styles.cbCheckPath} d="m4.5 12.75 6 6 9-13.5" /></svg>
            <svg data-on={state === 'failed'} viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="9" /><path d="M12 7.5v5.25M12 16.25v.25" /></svg>
          </span>
          <span ref={labels} className={styles.cbCopyLabel} style={{ width }} aria-hidden="true">
            {(Object.keys(LABELS) as CopyState[]).map((k) => (
              <span key={k} data-key={k} data-on={state === k}>{LABELS[k]}</span>
            ))}
          </span>
          <span className={styles.cbSrOnly} role="status">
            {state === 'copied' ? 'Copied to clipboard' : state === 'failed' ? 'Copy failed' : ''}
          </span>
        </button>
      </TooltipTrigger>
      <TooltipContent side="top">
        {state === 'copied' ? 'Copied' : state === 'failed' ? 'Copy failed' : label}
      </TooltipContent>
    </Tooltip>
  );
}

interface CodeBlockProps {
  language: string;
  code: string;
  messageId: string;
  conversationId: string;
  streaming?: boolean;
}

const PREVIEWABLE: Record<string, ArtifactType> = {
  html: 'html',
  svg: 'svg',
  mermaid: 'mermaid',
  markdown: 'markdown',
  md: 'markdown',
  latex: 'latex',
  tex: 'latex',
};

const EXTENSION_MAP: Record<string, string> = {
  typescript: 'ts',
  ts: 'ts',
  tsx: 'tsx',
  javascript: 'js',
  js: 'js',
  jsx: 'jsx',
  python: 'py',
  py: 'py',
  html: 'html',
  css: 'css',
  json: 'json',
  markdown: 'md',
  md: 'md',
  sql: 'sql',
  rust: 'rs',
  go: 'go',
  c: 'c',
  cpp: 'cpp',
  bash: 'sh',
  sh: 'sh',
  yaml: 'yml',
  yml: 'yml',
  latex: 'tex',
  tex: 'tex',
  svg: 'svg',
  mermaid: 'mmd',
};

export function CodeBlock({
  language,
  code,
  messageId,
  conversationId,
  streaming = false,
}: CodeBlockProps): JSX.Element {
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [wrapLines, setWrapLines] = useState(false);
  const [inlineExpanded, setInlineExpanded] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const expandBtnRef = useRef<HTMLButtonElement>(null);
  const lang = (language || 'text').toLowerCase();
  const previewType = PREVIEWABLE[lang];

  const normalizedCode = useMemo(() => code.replace(/\r\n?/g, '\n'), [code]);
  const tokenizedLines = useMemo(
    () => tokenizeCodeLines(normalizedCode, lang),
    [normalizedCode, lang],
  );
  const lineCount = tokenizedLines.length;
  const lineDigits = Math.max(2, String(lineCount).length);
  const isTall = lineCount >= INLINE_COLLAPSE_THRESHOLD;

  const { canScrollRight, hasOverflow } = useCodeScrollFade(bodyRef, [
    normalizedCode,
    isFullscreen,
    wrapLines,
    inlineExpanded,
  ]);

  const handleDownload = useCallback(() => {
    const ext = EXTENSION_MAP[lang] || 'txt';
    const filename = `code-snippet-${Date.now().toString().slice(-4)}.${ext}`;
    const blob = new Blob([code], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    useAppStore.getState().addToast({
      type: 'info',
      title: `Downloaded as ${filename}`,
      duration: 2000,
      dismissible: true,
    });
  }, [code, lang]);

  const handlePreview = useCallback(() => {
    const store = useAppStore.getState();
    store.addArtifact({
      conversationId,
      messageNodeId: messageId,
      type: previewType ?? 'code',
      title: previewType ? `${lang.toUpperCase()} preview` : `${lang.toUpperCase()} snippet`,
      language: lang,
      content: code,
      source: 'message',
    });
    store.setCanvasOpen(true);
  }, [code, conversationId, lang, messageId, previewType]);

  useEffect(() => {
    if (!isFullscreen) return;

    const focusables = () =>
      Array.from(
        dialogRef.current?.querySelectorAll<HTMLElement>(
          'button:not([disabled]), [href], input:not([disabled]), select, textarea, [tabindex]:not([tabindex="-1"])',
        ) ?? [],
      );

    const handleKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setIsFullscreen(false);
        return;
      }
      if (e.key !== 'Tab') return;
      const items = focusables();
      if (items.length === 0) return;
      const first = items[0];
      const last = items[items.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    dialogRef.current?.focus();
    const trigger = expandBtnRef.current;

    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      document.body.style.overflow = prevOverflow;
      trigger?.focus();
    };
  }, [isFullscreen]);

  const renderContent = (fullscreen: boolean) => (
    <figure
      className={`${styles.cb} ${fullscreen ? styles.fullscreenBlock : ''}`}
        data-streaming={streaming || undefined}
        data-wrap={wrapLines ? 'true' : 'false'}
        data-expanded={!fullscreen && inlineExpanded ? 'true' : undefined}
      >
        <figcaption className={styles.cbHead}>
          <span className={styles.cbFile}>
            <Code2 className={styles.cbIcon} size={14} aria-hidden="true" />
            <span className={styles.cbLang}>{lang}</span>
            <span className={styles.cbLineCount}>{lineCount}L</span>
          </span>
          <div className={styles.cbActions}>
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  className={styles.cbIconBtn}
                  data-active={wrapLines ? 'true' : 'false'}
                  aria-pressed={wrapLines}
                  onClick={() => setWrapLines((prev) => !prev)}
                  aria-label={wrapLines ? 'Disable line wrapping' : 'Wrap long lines'}
                >
                  <WrapText size={13} aria-hidden="true" />
                </button>
              </TooltipTrigger>
              <TooltipContent side="top">
                {wrapLines ? 'Disable line wrap' : 'Wrap long lines'}
              </TooltipContent>
            </Tooltip>
            {previewType && !streaming && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    className={styles.cbIconBtn}
                    onClick={handlePreview}
                    aria-label="Preview in canvas"
                  >
                    <Eye size={13} aria-hidden="true" />
                  </button>
                </TooltipTrigger>
                <TooltipContent side="top">Preview in canvas</TooltipContent>
              </Tooltip>
            )}
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  className={styles.cbIconBtn}
                  onClick={handleDownload}
                  aria-label="Download code"
                >
                  <Download size={13} aria-hidden="true" />
                </button>
              </TooltipTrigger>
              <TooltipContent side="top">Download snippet</TooltipContent>
            </Tooltip>
            <CodeBlockCopy text={code} />
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  ref={fullscreen ? undefined : expandBtnRef}
                  type="button"
                  className={styles.cbIconBtn}
                  onClick={() => setIsFullscreen((f) => !f)}
                  aria-label={fullscreen ? 'Exit fullscreen' : 'Open fullscreen viewer'}
                >
                  {fullscreen ? <Minimize2 size={13} aria-hidden="true" /> : <Maximize2 size={13} aria-hidden="true" />}
                </button>
              </TooltipTrigger>
              <TooltipContent side="top">
                {fullscreen ? 'Exit fullscreen (Esc)' : 'Fullscreen code view'}
              </TooltipContent>
            </Tooltip>
          </div>
        </figcaption>

        <div className={styles.cbBodyWrap}>
          <div ref={fullscreen ? undefined : bodyRef} className={styles.cbBody}>
            <div
              className={styles.cbLines}
              style={{ '--cb-gutter-digits': lineDigits } as CSSProperties}
            >
              {tokenizedLines.map((tokens, i) => (
                <div className={styles.cbRow} key={i}>
                  <span className={styles.cbLn} aria-hidden="true">{i + 1}</span>
                  <code className={styles.cbCode}>
                    {tokens.length === 0
                      ? ' '
                      : tokens.map((tok, tIdx) => (
                          <span key={tIdx} className={TOKEN_CLASS[tok.type]}>
                            {tok.text}
                          </span>
                        ))}
                  </code>
                </div>
              ))}
            </div>
          </div>
          {!fullscreen && !wrapLines && (
            <div
              className={styles.cbScrollFadeRight}
              data-visible={canScrollRight ? 'true' : 'false'}
              aria-hidden="true"
            />
          )}
        </div>

        {!fullscreen && (isTall || hasOverflow) && (
          <div className={styles.cbFooter}>
            {hasOverflow && !wrapLines && (
              <span className={styles.cbFooterHint}>Scroll horizontally or toggle wrap</span>
            )}
            {isTall && (
              <button
                type="button"
                className={styles.cbExpandBtn}
                onClick={() => setInlineExpanded((prev) => !prev)}
                aria-expanded={inlineExpanded}
              >
                {inlineExpanded ? (
                  <>
                    <ChevronUp size={12} aria-hidden="true" />
                    <span>Collapse</span>
                  </>
                ) : (
                  <>
                    <ChevronDown size={12} aria-hidden="true" />
                    <span>Expand ({lineCount} lines)</span>
                  </>
                )}
              </button>
            )}
          </div>
        )}
    </figure>
  );

  return (
    <>
      {renderContent(false)}

      {typeof document !== 'undefined' &&
        createPortal(
          <AnimatePresence>
            {isFullscreen && (
              <div key="codeblock-fullscreen" className={styles.fullscreenPortal}>
                <motion.div
                  className={styles.backdrop}
                  onClick={() => setIsFullscreen(false)}
                  aria-hidden="true"
                  {...backdropTransition}
                />
                <motion.div
                  ref={dialogRef}
                  className={styles.fullscreenModal}
                  role="dialog"
                  aria-modal="true"
                  aria-label={`Code viewer - ${lang}`}
                  tabIndex={-1}
                  {...modalMotion}
                >
                  {renderContent(true)}
                </motion.div>
              </div>
            )}
          </AnimatePresence>,
          document.body,
        )}
    </>
  );
}
