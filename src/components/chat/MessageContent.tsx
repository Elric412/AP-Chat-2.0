/**
 * MessageContent
 *
 * Splits assistant/user text into conversational prose segments, display math
 * blocks, and fenced code blocks, so code and equations render on their own
 * surfaces without flickering while tokens stream.
 *
 * Prose segments support rich markdown (headings, nested lists, task lists,
 * multi-line blockquotes, aligned tables, strikethrough, bold/italic/code,
 * inline math, images, video links, and interactive inline citations).
 */

import { memo, useMemo, useState, type ReactNode } from 'react';
import { Check, ExternalLink } from 'lucide-react';
import { useSmoothStream } from '../../hooks/use-smooth-stream';
import {
  compactCitationLabel,
  isCitationStyleLink,
  matchSourceByUrl,
  sourceFromInlineLink,
  type StructuredSource,
} from '../../lib/citations';
import { CodeBlock } from './CodeBlock';
import { InlineCitationChip } from './SourcesSection';
import { StreamCursor } from './StreamCursor';
import styles from './MessageContent.module.css';

interface MessageContentProps {
  text: string;
  messageId: string;
  conversationId: string;
  isStreaming?: boolean;
  /** Real structured sources extracted for this message (optional). */
  sources?: readonly StructuredSource[];
}

type Segment =
  | { kind: 'text'; value: string }
  | { kind: 'code'; language: string; value: string; open: boolean }
  | { kind: 'math'; value: string; open: boolean };

/** Parse fenced code blocks and $$...$$ display math, tolerating unclosed blocks while streaming. */
export function parseSegments(text: string): Segment[] {
  const segments: Segment[] = [];
  const blockPattern = /```([\w+.-]*)[ \t]*\r?\n?([\s\S]*?)(?:```|$)|\$\$([\s\S]*?)(?:\$\$|$)/g;
  let cursor = 0;
  let match: RegExpExecArray | null;

  while ((match = blockPattern.exec(text)) !== null) {
    if (match.index > cursor) {
      segments.push({ kind: 'text', value: text.slice(cursor, match.index) });
    }
    const rawMatch = text.slice(match.index, blockPattern.lastIndex);
    if (rawMatch.startsWith('```')) {
      const closed = rawMatch.trimEnd().endsWith('```') && rawMatch.length >= 6;
      segments.push({
        kind: 'code',
        language: match[1] || 'text',
        value: (match[2] ?? '').replace(/\r?\n$/, ''),
        open: !closed,
      });
    } else {
      const closed = rawMatch.trimEnd().endsWith('$$') && rawMatch.length >= 4;
      segments.push({
        kind: 'math',
        value: (match[3] ?? '').trim(),
        open: !closed,
      });
    }
    cursor = blockPattern.lastIndex;
    if (blockPattern.lastIndex === match.index) break;
  }

  if (cursor < text.length) segments.push({ kind: 'text', value: text.slice(cursor) });
  return segments.filter((s) => s.kind !== 'text' || s.value.trim().length > 0);
}

/* ── math formatting (zero-dependency, safe text) ───────────────── */

const MATH_SYMBOLS: Array<[RegExp, string]> = [
  [/\\alpha\b/g, 'α'],
  [/\\beta\b/g, 'β'],
  [/\\gamma\b/g, 'γ'],
  [/\\delta\b/g, 'δ'],
  [/\\Delta\b/g, 'Δ'],
  [/\\epsilon\b/g, 'ε'],
  [/\\theta\b/g, 'θ'],
  [/\\lambda\b/g, 'λ'],
  [/\\mu\b/g, 'μ'],
  [/\\sigma\b/g, 'σ'],
  [/\\Sigma\b/g, 'Σ'],
  [/\\pi\b/g, 'π'],
  [/\\omega\b/g, 'ω'],
  [/\\Omega\b/g, 'Ω'],
  [/\\infty\b/g, '∞'],
  [/\\sum\b/g, '∑'],
  [/\\prod\b/g, '∏'],
  [/\\int\b/g, '∫'],
  [/\\partial\b/g, '∂'],
  [/\\nabla\b/g, '∇'],
  [/\\times\b/g, '×'],
  [/\\cdot\b/g, '·'],
  [/\\pm\b/g, '±'],
  [/\\approx\b/g, '≈'],
  [/\\neq\b/g, '≠'],
  [/\\leq\b/g, '≤'],
  [/\\geq\b/g, '≥'],
  [/\\rightarrow\b|\\to\b/g, '→'],
  [/\\leftarrow\b/g, '←'],
  [/\\Rightarrow\b/g, '⇒'],
  [/\\in\b/g, '∈'],
  [/\\notin\b/g, '∉'],
  [/\\subset\b/g, '⊂'],
  [/\\sqrt\{([^}]+)\}/g, '√($1)'],
  [/\\frac\{([^}]+)\}\{([^}]+)\}/g, '($1)/($2)'],
  [/\\text\{([^}]+)\}/g, '$1'],
  [/\\left|\\right/g, ''],
];

function formatMathDisplay(raw: string): string {
  let out = raw;
  for (const [pattern, replacement] of MATH_SYMBOLS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

/* ── safe media ─────────────────────────────────────────────────── */

/** Only these schemes may become a clickable href. */
const SAFE_SCHEME = /^(?:https?:|mailto:)/i;

function safeHref(raw: string): string | null {
  const href = raw.trim();
  if (SAFE_SCHEME.test(href)) return href;
  if (/^[a-z][a-z0-9+.-]*:/i.test(href)) return null;
  return href.startsWith('/') || href.startsWith('#') ? href : null;
}

function isVideoUrl(url: string): boolean {
  return /\.(?:mp4|webm|ogg)(?:[?#].*)?$/i.test(url);
}

function SafeImage({ src, alt }: { src: string; alt: string }): JSX.Element {
  const [failed, setFailed] = useState(false);

  if (failed) {
    return (
      <a
        href={src}
        target="_blank"
        rel="noopener noreferrer nofollow"
        className={styles.mediaFallback}
      >
        <span>{alt || 'Open image'}</span>
        <ExternalLink size={12} aria-hidden="true" />
      </a>
    );
  }

  return (
    <figure className={styles.mediaFigure}>
      <img
        src={src}
        alt={alt}
        className={styles.mediaImage}
        loading="lazy"
        decoding="async"
        referrerPolicy="no-referrer"
        onError={() => setFailed(true)}
      />
      {alt && <figcaption className={styles.mediaCaption}>{alt}</figcaption>}
    </figure>
  );
}

/* ── inline markdown ────────────────────────────────────────────── */

const INLINE =
  /(!\[[^\]\n]*\]\([^)\s]+\))|(`[^`\n]+`)|(\$(?!\s)[^$\n]+?(?<!\s)\$)|(\*\*[^*\n]+?\*\*)|(~~[^~\n]+?~~)|(\*[^*\n]+?\*|_[^_\n]+?_)|(\[[^\]\n]+\]\([^)\s]+\))|(\[\d{1,3}\])|(https?:\/\/[^\s<>()]+)/g;

function renderInline(
  text: string,
  keyPrefix: string,
  sources: readonly StructuredSource[] = [],
  depth = 0,
): ReactNode[] {
  if (depth > 3) return [text];
  const out: ReactNode[] = [];
  let cursor = 0;
  let m: RegExpExecArray | null;
  const regex = new RegExp(INLINE.source, 'g');

  while ((m = regex.exec(text)) !== null) {
    if (m.index > cursor) out.push(text.slice(cursor, m.index));
    const key = `${keyPrefix}-${m.index}`;
    const [raw, image, code, math, bold, strike, italic, link, bracketCite, url] = m;

    if (image) {
      const altEnd = image.indexOf('](');
      const alt = image.slice(2, altEnd);
      const src = safeHref(image.slice(altEnd + 2, -1));
      if (src) {
        if (isVideoUrl(src)) {
          out.push(
            <figure key={key} className={styles.mediaFigure}>
              <video className={styles.mediaVideo} src={src} controls preload="metadata" />
              {alt && <figcaption className={styles.mediaCaption}>{alt}</figcaption>}
            </figure>,
          );
        } else {
          out.push(<SafeImage key={key} src={src} alt={alt} />);
        }
      } else {
        out.push(alt || raw);
      }
    } else if (code) {
      out.push(<code key={key} className={styles.inlineCode}>{code.slice(1, -1)}</code>);
    } else if (math) {
      const expr = math.slice(1, -1);
      // Avoid mis-parsing currency like "$5 and $10"
      if (/^\d[\d,.]*$/.test(expr)) {
        out.push(raw);
      } else {
        out.push(
          <span key={key} className={styles.mathInline} title={expr}>
            {formatMathDisplay(expr)}
          </span>,
        );
      }
    } else if (bold) {
      out.push(
        <strong key={key}>
          {renderInline(bold.slice(2, -2), `${key}-b`, sources, depth + 1)}
        </strong>,
      );
    } else if (strike) {
      out.push(
        <del key={key} className={styles.strike}>
          {renderInline(strike.slice(2, -2), `${key}-s`, sources, depth + 1)}
        </del>,
      );
    } else if (italic) {
      out.push(
        <em key={key}>
          {renderInline(italic.slice(1, -1), `${key}-i`, sources, depth + 1)}
        </em>,
      );
    } else if (link) {
      const splitIdx = link.indexOf('](');
      const label = link.slice(1, splitIdx);
      const href = safeHref(link.slice(splitIdx + 2, -1));
      if (!href) {
        out.push(<span key={key}>{label}</span>);
      } else {
        const matched = matchSourceByUrl(sources, href);
        if (isCitationStyleLink(label, href) || Boolean(matched)) {
          const sourceObj = matched ?? sourceFromInlineLink(label, href);
          if (sourceObj) {
            const numeric = /^\d{1,3}$/.test(label.trim());
            const chipLabel = numeric ? label.trim() : compactCitationLabel(label, href);
            out.push(
              <InlineCitationChip
                key={key}
                source={sourceObj}
                label={chipLabel}
                numeric={numeric}
              />,
            );
          } else {
            out.push(
              <a key={key} className={styles.link} href={href} target="_blank" rel="noopener noreferrer nofollow">
                {label}
              </a>,
            );
          }
        } else {
          out.push(
            <a key={key} className={styles.link} href={href} target="_blank" rel="noopener noreferrer nofollow">
              {renderInline(label, `${key}-a`, sources, depth + 1)}
            </a>,
          );
        }
      }
    } else if (bracketCite) {
      const num = Number(bracketCite.slice(1, -1));
      const matched = sources.find((s) => s.index === num);
      if (matched) {
        out.push(
          <InlineCitationChip
            key={key}
            source={matched}
            label={String(num)}
            numeric
          />,
        );
      } else {
        out.push(raw);
      }
    } else if (url) {
      const href = safeHref(url);
      if (!href) {
        out.push(<span key={key}>{url}</span>);
      } else {
        const matched = matchSourceByUrl(sources, href);
        if (isCitationStyleLink(url, href) || Boolean(matched)) {
          const sourceObj = matched ?? sourceFromInlineLink(url, href);
          if (sourceObj) {
            out.push(
              <InlineCitationChip
                key={key}
                source={sourceObj}
                label={compactCitationLabel(url, href)}
              />,
            );
          } else {
            out.push(
              <a key={key} className={styles.link} href={href} target="_blank" rel="noopener noreferrer nofollow">
                {url}
              </a>,
            );
          }
        } else {
          out.push(
            <a key={key} className={styles.link} href={href} target="_blank" rel="noopener noreferrer nofollow">
              {url}
            </a>,
          );
        }
      }
    } else {
      out.push(raw);
    }
    cursor = m.index + raw.length;
  }

  if (cursor < text.length) out.push(text.slice(cursor));
  return out;
}

/* ── block-level markdown ───────────────────────────────────────── */

type ListAlign = 'left' | 'center' | 'right';

interface ListItemNode {
  text: string;
  indent: number;
  ordered: boolean;
  checked?: boolean;
}

function parseTableAlignments(line: string): ListAlign[] {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((cell) => {
      const t = cell.trim();
      const left = t.startsWith(':');
      const right = t.endsWith(':');
      if (left && right) return 'center';
      if (right) return 'right';
      return 'left';
    });
}

function renderListItems(
  items: ListItemNode[],
  keyPrefix: string,
  sources: readonly StructuredSource[],
  showCursorOnLast: boolean,
): ReactNode {
  const isTaskList = items.every((item) => item.checked !== undefined);
  const ordered = items[0]?.ordered ?? false;
  const Tag = ordered ? 'ol' : 'ul';

  const rendered: ReactNode[] = [];
  let i = 0;
  while (i < items.length) {
    const item = items[i];
    const nested: ListItemNode[] = [];
    let j = i + 1;
    while (j < items.length && items[j].indent > item.indent) {
      nested.push(items[j]);
      j += 1;
    }
    const isVeryLast = showCursorOnLast && j === items.length && nested.length === 0;
    const itemKey = `${keyPrefix}-${i}`;
    if (item.checked !== undefined) {
      rendered.push(
        <li key={itemKey} className={styles.taskItem}>
          <span
            className={styles.taskCheck}
            data-checked={item.checked ? 'true' : undefined}
            aria-label={item.checked ? 'Completed' : 'Not completed'}
          >
            {item.checked && <Check size={11} strokeWidth={2.6} aria-hidden="true" />}
          </span>
          <span className={item.checked ? styles.taskCheckedText : undefined}>
            {renderInline(item.text, itemKey, sources)}
            {isVeryLast && <StreamCursor visible />}
          </span>
        </li>,
      );
    } else {
      rendered.push(
        <li key={itemKey}>
          {renderInline(item.text, itemKey, sources)}
          {isVeryLast && <StreamCursor visible />}
          {nested.length > 0 && renderListItems(nested, `${itemKey}-sub`, sources, showCursorOnLast && j === items.length)}
        </li>,
      );
    }
    i = j;
  }

  return (
    <Tag key={keyPrefix} className={`${styles.list}${isTaskList ? ` ${styles.taskList}` : ''}`}>
      {rendered}
    </Tag>
  );
}

/** Block-level markdown for a prose segment. Cheap single pass over lines. */
function renderProse(
  text: string,
  keyPrefix: string,
  sources: readonly StructuredSource[],
  isLastSegment = false,
  isStreaming = false,
): ReactNode[] {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const blocks: ReactNode[] = [];
  let paragraph: string[] = [];
  let quoteLines: string[] = [];
  let listItems: ListItemNode[] = [];
  let tableRows: string[][] | null = null;
  let tableAligns: ListAlign[] = [];

  const flushParagraph = (isEnd = false) => {
    if (paragraph.length === 0) return;
    const value = paragraph.join('\n');
    const isVeryLast = isEnd && isLastSegment && isStreaming;
    blocks.push(
      <p key={`${keyPrefix}-p${blocks.length}`} className={styles.prose}>
        {renderInline(value, `${keyPrefix}-p${blocks.length}`, sources)}
        {isVeryLast && <StreamCursor visible />}
      </p>,
    );
    paragraph = [];
  };

  const flushQuote = (isEnd = false) => {
    if (quoteLines.length === 0) return;
    const value = quoteLines.join('\n');
    const isVeryLast = isEnd && isLastSegment && isStreaming;
    const key = `${keyPrefix}-q${blocks.length}`;
    blocks.push(
      <blockquote key={key} className={styles.quote}>
        {renderInline(value, key, sources)}
        {isVeryLast && <StreamCursor visible />}
      </blockquote>,
    );
    quoteLines = [];
  };

  const flushList = (isEnd = false) => {
    if (listItems.length === 0) return;
    const key = `${keyPrefix}-l${blocks.length}`;
    const showCursorOnLast = isEnd && isLastSegment && isStreaming;
    blocks.push(renderListItems(listItems, key, sources, showCursorOnLast));
    listItems = [];
  };

  const flushTable = (isEnd = false) => {
    if (!tableRows || tableRows.length === 0) {
      tableRows = null;
      tableAligns = [];
      return;
    }
    const key = `${keyPrefix}-tbl${blocks.length}`;
    const header = tableRows[0];
    const body = tableRows.slice(1);
    const aligns = tableAligns;
    const showCursorAfterTable = isEnd && isLastSegment && isStreaming;
    blocks.push(
      <div key={key} className={styles.tableWrapper}>
        <table className={styles.table}>
          <thead>
            <tr>
              {header.map((col, idx) => (
                <th
                  key={`${key}-th-${idx}`}
                  style={aligns[idx] && aligns[idx] !== 'left' ? { textAlign: aligns[idx] } : undefined}
                >
                  {renderInline(col.trim(), `${key}-th-${idx}`, sources)}
                </th>
              ))}
            </tr>
          </thead>
          {body.length > 0 && (
            <tbody>
              {body.map((row, rowIdx) => (
                <tr key={`${key}-tr-${rowIdx}`}>
                  {row.map((cell, cellIdx) => (
                    <td
                      key={`${key}-td-${rowIdx}-${cellIdx}`}
                      style={aligns[cellIdx] && aligns[cellIdx] !== 'left' ? { textAlign: aligns[cellIdx] } : undefined}
                    >
                      {renderInline(cell.trim(), `${key}-td-${rowIdx}-${cellIdx}`, sources)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          )}
        </table>
        {showCursorAfterTable && <StreamCursor visible />}
      </div>,
    );
    tableRows = null;
    tableAligns = [];
  };

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const line = lines[lineIdx];
    const isFinalLine = lineIdx === lines.length - 1;
    const showLineCursor = isFinalLine && isLastSegment && isStreaming;
    const heading = /^(#{1,4})\s+(.*)$/.exec(line);
    const taskBullet = /^(\s*)[-*+]\s+\[([ xX])\]\s+(.*)$/.exec(line);
    const bullet = /^(\s*)[-*+]\s+(.*)$/.exec(line);
    const ordered = /^(\s*)\d+[.)]\s+(.*)$/.exec(line);
    const quote = /^>\s?(.*)$/.exec(line);
    const rule = /^\s*([-*_])\1{2,}\s*$/.test(line);
    const isTableSeparator = /^\s*\|?\s*:?-{2,}:?(?:\s*\|\s*:?-{2,}:?)*\s*\|?\s*$/.test(line) && line.includes('|');
    const isTableRow = /^\s*\|(.+)\|\s*$/.exec(line);

    if (line.trim() === '') {
      flushParagraph();
      flushQuote();
      flushList();
      flushTable();
      continue;
    }
    if (rule) {
      flushParagraph(); flushQuote(); flushList(); flushTable();
      blocks.push(<hr key={`${keyPrefix}-hr${blocks.length}`} className={styles.rule} />);
      continue;
    }
    if (isTableSeparator) {
      tableAligns = parseTableAlignments(line);
      continue;
    }
    if (isTableRow) {
      flushParagraph(); flushQuote(); flushList();
      const cells = isTableRow[1].split('|').map((c) => c.trim());
      if (!tableRows) tableRows = [];
      tableRows.push(cells);
      continue;
    }
    flushTable();
    if (heading) {
      flushParagraph(); flushQuote(); flushList();
      const level = Math.min(heading[1].length + 1, 6);
      const Tag = `h${level}` as 'h2' | 'h3' | 'h4' | 'h5';
      const key = `${keyPrefix}-h${blocks.length}`;
      blocks.push(
        <Tag key={key} className={styles.heading}>
          {renderInline(heading[2], key, sources)}
          {showLineCursor && <StreamCursor visible />}
        </Tag>,
      );
      continue;
    }
    if (quote) {
      flushParagraph(); flushList();
      quoteLines.push(quote[1]);
      continue;
    }
    flushQuote();
    if (taskBullet) {
      flushParagraph();
      listItems.push({
        text: taskBullet[3],
        indent: taskBullet[1].length,
        ordered: false,
        checked: taskBullet[2].toLowerCase() === 'x',
      });
      continue;
    }
    if (bullet || ordered) {
      flushParagraph();
      const isOrdered = Boolean(ordered);
      const indent = (ordered ? ordered[1] : bullet![1]).length;
      const itemText = ordered ? ordered[2] : bullet![2];
      // Start a fresh top-level list if switching ordered/unordered at root indent
      if (listItems.length > 0 && indent === 0 && listItems[0].indent === 0 && listItems[0].ordered !== isOrdered) {
        flushList();
      }
      listItems.push({ text: itemText, indent, ordered: isOrdered });
      continue;
    }
    flushList();
    paragraph.push(line);
  }

  flushParagraph(true);
  flushQuote(true);
  flushList(true);
  flushTable(true);
  return blocks;
}

/** Memoized so completed segments don't re-render while later tokens stream. */
const ProseSegment = memo(function ProseSegment({
  value,
  id,
  sources,
  isLast,
  isStreaming,
}: {
  value: string;
  id: string;
  sources: readonly StructuredSource[];
  isLast?: boolean;
  isStreaming?: boolean;
}) {
  const rendered = useMemo(
    () => renderProse(value, id, sources, isLast, isStreaming),
    [value, id, sources, isLast, isStreaming],
  );
  return <>{rendered}</>;
});

const EMPTY_SOURCES: readonly StructuredSource[] = [];

function MessageContentImpl({
  text,
  messageId,
  conversationId,
  isStreaming = false,
  sources = EMPTY_SOURCES,
}: MessageContentProps): JSX.Element {
  const revealedText = useSmoothStream(text, isStreaming);
  const segments = useMemo(() => parseSegments(revealedText), [revealedText]);

  return (
    <>
      {segments.map((seg, i) => {
        const isLast = i === segments.length - 1;
        const segmentValue = isStreaming && isLast ? seg.value : seg.value.trim();
        if (seg.kind === 'code') {
          return (
            <CodeBlock
              key={`c${i}`}
              language={seg.language}
              code={seg.value}
              messageId={messageId}
              conversationId={conversationId}
              streaming={seg.open}
            />
          );
        }
        if (seg.kind === 'math') {
          return (
            <div key={`m${i}`} className={styles.mathBlock} role="math" aria-label={seg.value}>
              {formatMathDisplay(seg.value)}
            </div>
          );
        }
        return (
          <ProseSegment
            key={`t${i}`}
            id={`${messageId}-${i}`}
            value={segmentValue}
            sources={sources}
            isLast={isLast}
            isStreaming={isStreaming}
          />
        );
      })}
    </>
  );
}

export const MessageContent = memo(MessageContentImpl);
