import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  TerminalSquare,
  X,
} from 'lucide-react';

import type { MessageNode, ToolResult } from '../../types/messages';
import {
  formatDuration,
  hasRenderableOutput,
  parseToolOutput,
  sortExecutionEvents,
  toolResultEvent,
  toolStartedEvent,
  type ExecutionEvent,
} from '../../lib/execution-events';
import { UnifiedDiffViewer } from './UnifiedDiffViewer';
import styles from './ExecutionTerminal.module.css';

const TOOL_KINDS = new Set<ExecutionEvent['kind']>([
  'tool_started',
  'tool_progress',
  'tool_completed',
  'tool_failed',
  'search_started',
  'file_modified',
]);

const INITIAL_OUTPUT_LIMIT = 20_000;

interface TerminalRow {
  event: ExecutionEvent;
  callId: string;
  result?: ToolResult;
  command?: string;
}

function buildRows(message: MessageNode): TerminalRow[] {
  const results = new Map<string, ToolResult>();
  for (const result of message.toolResults ?? []) {
    results.set(result.toolCallId, result);
  }
  const calls = new Map((message.toolCalls ?? []).map((call) => [call.id, call]));
  const seen = new Set<string>();
  const rows: TerminalRow[] = [];

  for (const event of sortExecutionEvents(message.executionEvents ?? [])) {
    if (!TOOL_KINDS.has(event.kind)) continue;
    const callId = String(event.metadata?.toolCallId ?? '');
    if (!callId || seen.has(callId)) continue;
    seen.add(callId);
    const call = calls.get(callId);
    const args = call?.arguments ?? {};
    rows.push({
      event,
      callId,
      result: results.get(callId),
      command:
        typeof args.command === 'string'
          ? args.command
          : typeof args.path === 'string'
            ? args.path
            : undefined,
    });
  }

  // Older messages predate execution events. Their tool calls and results are
  // still real, so map them rather than showing an empty inspector.
  if (rows.length === 0) {
    for (const call of message.toolCalls ?? []) {
      const result = results.get(call.id);
      const args = call.arguments ?? {};
      rows.push({
        event: result
          ? toolResultEvent(call, result, message.id, message.timestamp)
          : toolStartedEvent(call, message.id, message.timestamp),
        callId: call.id,
        result,
        command:
          typeof args.command === 'string'
            ? args.command
            : typeof args.path === 'string'
              ? args.path
              : undefined,
      });
    }
  }

  return rows;
}

interface ExecutionTerminalProps {
  message: MessageNode;
  onClose: () => void;
}

/**
 * The collapsible execution inspector. It reads the tool results the runtime
 * already stored: stdout/stderr stay separate, exit status is the tool's own,
 * and diffs are the ones the sandbox computed from real before/after bytes.
 */
export function ExecutionTerminal({ message, onClose }: ExecutionTerminalProps): JSX.Element {
  const rows = useMemo(() => buildRows(message), [message]);
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);
  const [copiedAll, setCopiedAll] = useState(false);

  useEffect(() => {
    const element = scrollRef.current;
    if (!element || !stickToBottomRef.current) return;
    element.scrollTop = element.scrollHeight;
  }, [rows]);

  const allText = useMemo(
    () =>
      rows
        .map(({ event, result, command }) => {
          const view = parseToolOutput(result?.output);
          const stream = [view.stdout, view.stderr, view.text].filter(Boolean).join('\n');
          return `$ ${command || event.label}\n${stream}${view.diffs.length ? `\n\n${view.diffs.map((diff) => diff.diff).join('\n')}` : ''}`.trim();
        })
        .join('\n\n'),
    [rows],
  );

  const copyAll = async () => {
    if (!allText) return;
    try {
      await navigator.clipboard.writeText(allText);
      setCopiedAll(true);
      setTimeout(() => setCopiedAll(false), 1600);
    } catch {
      /* clipboard blocked; text remains selectable */
    }
  };

  const running = rows.some((row) => !row.result);

  return (
    <div className={styles.root} aria-label="Execution terminal">
      <div className={styles.header}>
        <div className={styles.headerTitle}>
          <TerminalSquare size={13} aria-hidden="true" />
          <span>Execution</span>
          <span className={styles.count}>{rows.length}</span>
          {running && <span className={styles.runningDot} aria-label="A command is still running" />}
        </div>
        <div className={styles.headerActions}>
          <button
            type="button"
            className={styles.iconButton}
            onClick={() => void copyAll()}
            title="Copy all output"
            aria-label="Copy all output"
          >
            {copiedAll ? <Check size={12} /> : <Copy size={12} />}
          </button>
          <button
            type="button"
            className={styles.iconButton}
            onClick={onClose}
            title="Close terminal"
            aria-label="Close terminal"
          >
            <X size={12} />
          </button>
        </div>
      </div>

      <div
        className={styles.scroll}
        ref={scrollRef}
        onScroll={(event) => {
          const element = event.currentTarget;
          stickToBottomRef.current =
            element.scrollHeight - element.scrollTop - element.clientHeight < 28;
        }}
      >
        {rows.length === 0 ? (
          <div className={styles.empty}>No tool execution recorded for this response.</div>
        ) : (
          rows.map((row) => (
            <TerminalRowView key={row.callId} row={row} />
          ))
        )}
      </div>
    </div>
  );
}

function TerminalRowView({ row }: { row: TerminalRow }): JSX.Element {
  const [expanded, setExpanded] = useState(true);
  const [showFull, setShowFull] = useState(false);
  const view = useMemo(
    () => parseToolOutput(row.result?.output),
    [row.result],
  );
  const failed = row.result?.isError === true || row.event.status === 'failed';
  const running = !row.result;
  const duration = formatDuration(row.event.durationMs ?? view.durationMs ?? undefined);
  const title = row.command || row.event.detail || row.event.label;

  const raw = view.stdout ?? '';
  const truncated = raw.length > INITIAL_OUTPUT_LIMIT && !showFull;

  return (
    <div className={styles.row} data-status={failed ? 'failed' : running ? 'running' : 'success'}>
      <button
        type="button"
        className={styles.rowHeader}
        onClick={() => setExpanded((value) => !value)}
        aria-expanded={expanded}
      >
        {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
        <span className={styles.rowState} aria-hidden="true">
          {failed ? (
            <AlertTriangle size={12} />
          ) : running ? (
            <span className={styles.runningDot} />
          ) : (
            <Check size={12} />
          )}
        </span>
        <span className={styles.rowTitle}>{title}</span>
        <span className={styles.rowMeta}>
          {duration && <span>{duration}</span>}
          {view.exitCode !== null && <span>exit {view.exitCode}</span>}
          {!running && (
            <span className={failed ? styles.failedText : styles.successText}>
              {failed ? 'failed' : 'ok'}
            </span>
          )}
        </span>
      </button>

      {expanded && (
        <div className={styles.rowBody}>
          {view.command && <div className={styles.command}>$ {view.command}</div>}

          {view.stdout !== null && (
            <section className={styles.stream} data-stream="stdout">
              <div className={styles.streamLabel}>stdout</div>
              <pre className={styles.pre}>
                {truncated ? raw.slice(0, INITIAL_OUTPUT_LIMIT) : raw || '(empty)'}
              </pre>
            </section>
          )}

          {view.stderr !== null && view.stderr.length > 0 && (
            <section className={styles.stream} data-stream="stderr">
              <div className={styles.streamLabel}>stderr</div>
              <pre className={styles.pre}>{view.stderr}</pre>
            </section>
          )}

          {view.stdout === null && view.stderr === null && view.text && (
            <pre className={styles.pre}>{view.text}</pre>
          )}

          {truncated && (
            <button type="button" className={styles.more} onClick={() => setShowFull(true)}>
              Show all output
            </button>
          )}

          {view.diffs.map((diff) => (
            <UnifiedDiffViewer
              key={diff.path + diff.diff.slice(0, 24)}
              path={diff.path}
              diff={diff.diff}
              status={failed ? 'failed' : 'applied'}
              additions={typeof row.result?.output === 'object' && row.result?.output
                ? (row.result.output as Record<string, unknown>).additions as number | undefined
                : undefined}
              deletions={typeof row.result?.output === 'object' && row.result?.output
                ? (row.result.output as Record<string, unknown>).deletions as number | undefined
                : undefined}
            />
          ))}

          {!hasRenderableOutput(view) && (
            <div className={styles.emptyOutput}>
              {running ? 'Waiting for output…' : 'No output captured.'}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
