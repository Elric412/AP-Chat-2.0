/**
 * SandboxOutputView
 *
 * Rich terminal-style view of a session's sandbox executions.
 * Features: live streaming stdout/stderr, cancel in-flight runs,
 * collapsible per-execution cards, copy code / copy output, and
 * clickable file chips that surface artifacts in the Canvas.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check, Copy, Loader2, Play, Square, Trash2,
  CheckCircle2, XCircle, ChevronDown, ChevronRight, Clock,
} from 'lucide-react';
import { useAppStore } from '../../store';
import { sandboxManager } from '../../sandbox/manager';
import type { SandboxExecutionResult, SandboxOutputChunk } from '../../sandbox/types';
import styles from './SandboxOutputView.module.css';

/** Stable empty array — a fresh `[]` from a selector loops React (#185). */
const EMPTY_EXECUTIONS: SandboxExecutionResult[] = [];

interface Props {
  conversationId: string;
  onOpenFile?: (path: string) => void;
}

export function SandboxOutputView({ conversationId, onOpenFile }: Props): JSX.Element {
  const executions = useAppStore((s) => s.executions.get(conversationId)) ?? EMPTY_EXECUTIONS;
  const runningId = useAppStore((s) => s.runningByConversation.get(conversationId));
  const clearExecutions = useAppStore((s) => s.clearExecutions);

  const totalRuns = executions.length;
  const totalMs = useMemo(() => executions.reduce((a, e) => a + (e.status === 'running' ? 0 : e.durationMs), 0), [executions]);
  const successCount = executions.filter((e) => e.status === 'success').length;

  const handleReset = () => {
    if (!confirm('Reset the sandbox? This clears the filesystem and history for this chat.')) return;
    sandboxManager.reset(conversationId);
    clearExecutions(conversationId);
  };

  if (executions.length === 0) {
    return (
      <div className={styles.empty}>
        <Play size={22} className={styles.emptyIcon} />
        <div className={styles.emptyTitle}>Sandbox ready</div>
        <div className={styles.emptyDesc}>
          Ask the model to compute, plot, or transform files — Python &amp; JS executions stream here in real time.
        </div>
      </div>
    );
  }

  return (
    <div className={styles.root}>
      <div className={styles.toolbar}>
        <div className={styles.stats}>
          <span className={styles.statChip}><Play size={11} /> {totalRuns}</span>
          <span className={styles.statChip} data-tone="success"><CheckCircle2 size={11} /> {successCount}</span>
          <span className={styles.statChip}><Clock size={11} /> {formatMs(totalMs)}</span>
        </div>
        <button
          type="button"
          className={styles.toolbarBtn}
          onClick={handleReset}
          title="Reset sandbox (clears VFS and history)"
        >
          <Trash2 size={12} /> Reset
        </button>
      </div>

      <div className={styles.list}>
        {executions.map((ex, i) => (
          <ExecutionCard
            key={ex.executionId}
            execution={ex}
            isLatest={i === executions.length - 1}
            isRunning={runningId === ex.executionId}
            onOpenFile={onOpenFile}
            onCancel={() => sandboxManager.cancel(conversationId)}
          />
        ))}
      </div>
    </div>
  );
}

function ExecutionCard({
  execution, isLatest, isRunning, onOpenFile, onCancel,
}: {
  execution: SandboxExecutionResult;
  isLatest: boolean;
  isRunning: boolean;
  onOpenFile?: (path: string) => void;
  onCancel: () => void;
}): JSX.Element {
  // Latest and running are open by default; older ones start collapsed.
  const [open, setOpen] = useState<boolean>(isLatest || isRunning);
  useEffect(() => { if (isRunning) setOpen(true); }, [isRunning]);

  const [copiedCode, setCopiedCode] = useState(false);
  const outputsRef = useRef<HTMLDivElement | null>(null);

  // Auto-scroll to bottom while streaming so users see live output land.
  useEffect(() => {
    if (isRunning && outputsRef.current) {
      outputsRef.current.scrollTop = outputsRef.current.scrollHeight;
    }
  }, [isRunning, execution.outputs.length]);

  const copyCode = async () => {
    try { await navigator.clipboard.writeText(execution.code); setCopiedCode(true); setTimeout(() => setCopiedCode(false), 1500); } catch { /* noop */ }
  };

  const StatusIcon =
    execution.status === 'running' ? Loader2
      : execution.status === 'success' ? CheckCircle2
      : XCircle;

  return (
    <div className={styles.execution} data-status={execution.status}>
      <button type="button" className={styles.execHeader} onClick={() => setOpen(!open)}>
        <span className={styles.chev}>{open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}</span>
        <StatusIcon size={13} className={execution.status === 'running' ? styles.spin : ''} />
        <span className={styles.lang}>{execution.language}</span>
        <span className={styles.statusText}>
          {execution.status === 'running' ? 'running…' : execution.status}
        </span>
        <span className={styles.duration}>{execution.status === 'running' ? '' : formatMs(execution.durationMs)}</span>
        {isRunning && (
          <span
            role="button"
            tabIndex={0}
            className={styles.cancelBtn}
            onClick={(e) => { e.stopPropagation(); onCancel(); }}
            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.stopPropagation(); onCancel(); } }}
            title="Cancel this execution"
          >
            <Square size={10} /> Cancel
          </span>
        )}
      </button>

      {open && (
        <>
          {execution.code && (
            <div className={styles.codeWrap}>
              <button type="button" className={styles.copyBtn} onClick={copyCode} title="Copy code">
                {copiedCode ? <Check size={11} /> : <Copy size={11} />}
              </button>
              <pre className={styles.code}>{execution.code}</pre>
            </div>
          )}

          <div className={styles.outputs} ref={outputsRef}>
            {execution.outputs.length === 0 && execution.status === 'running' && (
              <div className={styles.chunk} data-kind="status">
                <span className={styles.pulseDot} />
                Waiting for output…
              </div>
            )}
            {execution.outputs.map((o) => <OutputChunk key={o.id} chunk={o} />)}
            {execution.error && (
              <div className={styles.chunk} data-kind="error">
                <div className={styles.chunkLabel}>error</div>{execution.error}
              </div>
            )}
          </div>

          {execution.changedFiles.length > 0 && (
            <div className={styles.files}>
              <span className={styles.filesLabel}>Files</span>
              {execution.changedFiles.map((p) =>
                onOpenFile ? (
                  <button
                    key={p}
                    type="button"
                    className={styles.fileChip}
                    data-clickable="true"
                    onClick={() => onOpenFile(p)}
                    title={`Open ${p} in Canvas`}
                  >
                    {p}
                  </button>
                ) : (
                  <span key={p} className={styles.fileChip}>{p}</span>
                ),
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}

function OutputChunk({ chunk }: { chunk: SandboxOutputChunk }): JSX.Element | null {
  switch (chunk.kind) {
    case 'stdout':
    case 'stderr':
    case 'result':
      return (
        <div className={styles.chunk} data-kind={chunk.kind}>
          <div className={styles.chunkLabel}>{chunk.kind}</div>
          {chunk.text}
        </div>
      );
    case 'log':
      return (
        <div className={styles.chunk} data-kind="status">
          <span className={styles.pulseDot} />
          {chunk.text}
        </div>
      );
    case 'image':
      return (
        <div className={styles.chunk} data-kind="image">
          <div className={styles.chunkLabel}>image</div>
          {chunk.dataUrl ? <img className={styles.image} src={chunk.dataUrl} alt="" /> : null}
        </div>
      );
    case 'html':
      return (
        <div className={styles.chunk} data-kind="html">
          <div className={styles.chunkLabel}>html</div>
          {/* Security: sandbox output is untrusted (LLM/agent generated) — render
              it in a fully isolated, script-less iframe, never in the app DOM. */}
          <iframe
            className={styles.htmlFrame}
            sandbox=""
            title="Sandbox HTML output"
            srcDoc={`<!DOCTYPE html><html><body style="margin:0;font-family:system-ui;color:#111;background:#fff">${chunk.text ?? ''}</body></html>`}
          />
        </div>
      );
    case 'table': {
      const data = (chunk.data as Array<Record<string, unknown>>) ?? [];
      if (!Array.isArray(data) || data.length === 0) return null;
      const headers = Array.from(new Set(data.flatMap((r) => Object.keys(r))));
      return (
        <div className={styles.chunk} data-kind="table">
          <div className={styles.chunkLabel}>table · {data.length} rows</div>
          <table className={styles.table}>
            <thead><tr>{headers.map((h) => <th key={h}>{h}</th>)}</tr></thead>
            <tbody>
              {data.slice(0, 100).map((row, i) => (
                <tr key={i}>{headers.map((h) => <td key={h}>{String(row[h] ?? '')}</td>)}</tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    }
    // Special-case: worker sends a { kind: 'status', text: '…' } chunk
    // during Pyodide boot / long-running phases (typed as any 'log' variant).
    default: {
      const anyChunk = chunk as unknown as { kind: string; text?: string };
      if (anyChunk.kind === 'status' && anyChunk.text) {
        return (
          <div className={styles.chunk} data-kind="status">
            <span className={styles.pulseDot} />
            {anyChunk.text}
          </div>
        );
      }
      return null;
    }
  }
}

function formatMs(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)}s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.round((ms % 60_000) / 1000);
  return `${m}m ${s}s`;
}
