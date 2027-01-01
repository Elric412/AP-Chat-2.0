import React, { useState, useMemo } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import {
  Globe,
  Terminal,
  ListTodo,
  FileCode,
  CheckCircle2,
  AlertCircle,
  ChevronRight,
  Sparkles,
  ExternalLink,
  Code2,
  Check,
  Circle,
  Clock,
  Loader2,
  Atom,
} from 'lucide-react';
import type { ToolCall, ToolResult, WebSearchResult } from '../../types/messages';
import { normalizeUrl } from '../../web/url-policy';
import { pluginUiSurfaces } from '../../plugin/runtime';
import styles from './AgentExecutionFeed.module.css';

export interface ExecutionStepItem {
  id: string;
  type: 'think' | 'search' | 'bash' | 'todo' | 'file' | 'generic';
  label: string;
  summary: string;
  status: 'running' | 'completed' | 'failed' | 'pending';
  detail?: string | Record<string, unknown>;
  output?: string | Record<string, unknown>;
  citations?: WebSearchResult[];
  tasks?: Array<{ id: string; title: string; completed: boolean }>;
  toolName?: string;
  /** Host-rendered declarative plugin surface; never executable markup. */
  pluginRenderer?: { title: string; body?: string; pluginName: string };
  timestamp?: number;
}

interface AgentExecutionFeedProps {
  thinkingContent?: string | null;
  toolCalls?: ToolCall[];
  toolResults?: ToolResult[];
  webSearchResults?: WebSearchResult[];
  isStreaming?: boolean;
  onApproveToolCall?: (toolCallId: string) => void;
  onDenyToolCall?: (toolCallId: string) => void;
}

export function AgentExecutionFeed({
  thinkingContent,
  toolCalls = [],
  toolResults = [],
  webSearchResults = [],
  isStreaming = false,
  onApproveToolCall,
  onDenyToolCall,
}: AgentExecutionFeedProps): JSX.Element | null {
  const [expandedIds, setExpandedIds] = useState<Set<string>>(new Set());

  const toggleExpand = (id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  // Build sequential list of steps matching the screenshot
  const steps: ExecutionStepItem[] = useMemo(() => {
    const items: ExecutionStepItem[] = [];

    // 1. Thinking steps (if present, parse into logical blocks or concise step)
    if (thinkingContent && thinkingContent.trim().length > 0) {
      const cleanThoughts = thinkingContent.trim();
      // Split into paragraphs or sections if multi-thought
      const thoughtBlocks = cleanThoughts
        .split(/\n\s*\n/)
        .map((b) => b.trim())
        .filter((b) => b.length > 0);

      if (thoughtBlocks.length > 1 && toolCalls.length > 0) {
        // If multiple distinct paragraphs, we can create interleaved thought items
        thoughtBlocks.forEach((block, idx) => {
          const firstSentence = block.split(/[.\n]/)[0]?.trim() || block;
          const summary = firstSentence.length > 110 ? firstSentence.slice(0, 107) + '…' : firstSentence;
          items.push({
            id: `think-${idx}`,
            type: 'think',
            label: 'Think',
            summary: summary,
            status: isStreaming && idx === thoughtBlocks.length - 1 && toolCalls.length === 0 ? 'running' : 'completed',
            detail: block,
          });
        });
      } else {
        const firstSentence = cleanThoughts.split(/[.\n]/)[0]?.trim() || cleanThoughts;
        const summary = firstSentence.length > 120 ? firstSentence.slice(0, 117) + '…' : firstSentence;
        items.push({
          id: 'think-primary',
          type: 'think',
          label: 'Think',
          summary: summary,
          status: isStreaming && toolCalls.length === 0 ? 'running' : 'completed',
          detail: cleanThoughts,
        });
      }
    }

    // 2. Tool calls (Search, Bash, Todo, File, etc.)
    const resultRenderers = pluginUiSurfaces('tool-result-renderer');
    toolCalls.forEach((tc, idx) => {
      const result = toolResults.find((r) => r.toolCallId === tc.id);
      const renderer = resultRenderers.find((entry) => entry.definition.toolName === tc.toolName);
      const name = tc.toolName.toLowerCase();
      const args = tc.arguments || {};

      let type: ExecutionStepItem['type'] = 'generic';
      let label = 'Tool';
      let summary = '';
      let citations: WebSearchResult[] | undefined;
      let tasks: Array<{ id: string; title: string; completed: boolean }> | undefined;

      if (name.includes('search') || name.includes('google') || name.includes('web')) {
        type = 'search';
        label = 'Search';
        const q = (args.query as string) || (args.q as string) || (args.searchQuery as string) || 'search query';
        summary = q;
        citations = webSearchResults.length > 0 ? webSearchResults : undefined;
      } else if (name.includes('bash') || name.includes('command') || name.includes('shell') || name.includes('run') || name.includes('terminal')) {
        type = 'bash';
        label = 'Bash';
        const cmd = (args.command as string) || (args.cmd as string) || (args.commandLine as string) || (args.input as string) || 'command';
        summary = cmd;
      } else if (name.includes('todo') || name.includes('task')) {
        type = 'todo';
        label = 'Update to-do list';
        const taskList = (args.tasks as Array<{ id?: string; title?: string; text?: string; completed?: boolean; done?: boolean }>) || [];
        if (taskList.length > 0) {
          const completedCount = taskList.filter((t) => t.completed || t.done).length;
          summary = `${completedCount}/${taskList.length} completed`;
          tasks = taskList.map((t, i) => ({
            id: t.id || `task-${i}`,
            title: t.title || t.text || `Task ${i + 1}`,
            completed: Boolean(t.completed || t.done),
          }));
        } else {
          summary = (args.summary as string) || 'Tasks updated';
        }
      } else if (name.includes('file') || name.includes('write') || name.includes('read') || name.includes('edit')) {
        type = 'file';
        label = name.includes('write') ? 'Write file' : name.includes('edit') ? 'Edit file' : 'Read file';
        const path = (args.path as string) || (args.filePath as string) || (args.filename as string) || 'file';
        summary = path;
      } else {
        type = 'generic';
        label = tc.toolName.replace(/([A-Z])/g, ' $1').replace(/^./, (s) => s.toUpperCase()).trim();
        const firstVal = Object.values(args)[0];
        summary = typeof firstVal === 'string' ? firstVal : JSON.stringify(args).slice(0, 80);
      }

      let status: ExecutionStepItem['status'] = 'completed';
      if (tc.status === 'executing' || (tc.status as string) === 'running') {
        status = 'running';
      } else if (tc.status === 'failed' || result?.isError) {
        status = 'failed';
      } else if (tc.status === 'pending_approval') {
        status = 'pending';
      }

      items.push({
        id: tc.id || `tool-${idx}`,
        type,
        label,
        summary,
        status,
        detail: tc.arguments,
        output: result?.output,
        citations,
        tasks,
        toolName: tc.toolName,
        pluginRenderer: renderer
          ? { title: renderer.title, body: renderer.definition.body, pluginName: renderer.pluginName }
          : undefined,
      });
    });

    return items;
  }, [thinkingContent, toolCalls, toolResults, webSearchResults, isStreaming]);

  if (steps.length === 0) return null;

  return (
    <div className={styles.executionFeed} role="region" aria-label="Agent execution steps">
      <div className={styles.stepsList}>
        {steps.map((step) => {
          const isExpanded = expandedIds.has(step.id);
          const hasDetails = Boolean(step.detail || step.output || step.citations || step.tasks || step.pluginRenderer);

          return (
            <div key={step.id} className={styles.stepRowWrapper} data-type={step.type} data-status={step.status}>
              <button
                type="button"
                className={styles.stepRow}
                onClick={() => hasDetails && toggleExpand(step.id)}
                aria-expanded={isExpanded}
                data-expandable={hasDetails}
              >
                {/* Step Icon */}
                <span className={styles.stepIconWrap} aria-hidden="true">
                  {step.type === 'think' && <Atom size={14} className={styles.iconAtom} />}
                  {step.type === 'search' && <Globe size={14} className={styles.iconSearch} />}
                  {step.type === 'bash' && <Terminal size={14} className={styles.iconBash} />}
                  {step.type === 'todo' && <ListTodo size={14} className={styles.iconTodo} />}
                  {step.type === 'file' && <FileCode size={14} className={styles.iconFile} />}
                  {step.type === 'generic' && <Sparkles size={14} className={styles.iconGeneric} />}
                </span>

                {/* Status Dot (e.g. red/failed or green/active) */}
                {step.status === 'failed' && (
                  <span className={styles.statusDotFailed} title="Failed" />
                )}
                {step.status === 'running' && (
                  <span className={styles.statusDotRunning} title="Running" />
                )}

                {/* Category Label */}
                <span className={styles.stepLabel}>{step.label}</span>

                {/* Middle Dot separator */}
                <span className={styles.stepDot}>·</span>

                {/* Summary snippet */}
                <span className={styles.stepSummary} title={step.summary}>
                  {step.summary}
                </span>

                {/* Expand Indicator */}
                {hasDetails && (
                  <ChevronRight
                    size={13}
                    className={`${styles.chevron} ${isExpanded ? styles.chevronOpen : ''}`}
                    aria-hidden="true"
                  />
                )}
              </button>

              {/* Collapsible Details Drawer */}
              <AnimatePresence>
                {isExpanded && hasDetails && (
                  <motion.div
                    className={styles.stepDetailContainer}
                    initial={{ height: 0, opacity: 0 }}
                    animate={{ height: 'auto', opacity: 1 }}
                    exit={{ height: 0, opacity: 0 }}
                    transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
                  >
                    <div className={styles.stepDetailContent}>
                      {/* Thinking Detail */}
                      {step.type === 'think' && typeof step.detail === 'string' && (
                        <div className={styles.thoughtTrace}>
                          <p className={styles.thoughtText}>{step.detail}</p>
                        </div>
                      )}

                      {/* Bash / Terminal output */}
                      {step.type === 'bash' && (
                        <div className={styles.terminalBox}>
                          <div className={styles.terminalHeader}>
                            <span className={styles.terminalTitle}>Command & Execution</span>
                          </div>
                          {step.detail && (
                            <pre className={styles.terminalCode}>
                              $ {typeof step.detail === 'object' ? (step.detail as Record<string, unknown>).command as string || JSON.stringify(step.detail) : String(step.detail)}
                            </pre>
                          )}
                          {step.output && (
                            <div className={styles.terminalOutput}>
                              <div className={styles.outputLabel}>Output:</div>
                              <pre className={styles.terminalCode}>
                                {typeof step.output === 'object' ? JSON.stringify(step.output, null, 2) : String(step.output)}
                              </pre>
                            </div>
                          )}
                        </div>
                      )}

                      {/* To-Do Checklist */}
                      {step.type === 'todo' && step.tasks && (
                        <div className={styles.todoList}>
                          {step.tasks.map((task) => (
                            <div key={task.id} className={styles.todoItem} data-completed={task.completed}>
                              {task.completed ? (
                                <CheckCircle2 size={14} className={styles.todoCheckDone} />
                              ) : (
                                <Circle size={14} className={styles.todoCheckPending} />
                              )}
                              <span className={styles.todoTitle}>{task.title}</span>
                            </div>
                          ))}
                        </div>
                      )}

                      {/* Web Search Sources */}
                      {step.type === 'search' && step.citations && step.citations.length > 0 && (
                        <div className={styles.citationsBox}>
                          <div className={styles.citationHeading}>Retrieved Sources ({step.citations.length})</div>
                          <div className={styles.citationLinks}>
                            {step.citations.map((c, i) => (
                              <a
                                key={i}
                                href={normalizeUrl(c.url) ?? undefined}
                                target="_blank"
                                rel="noopener noreferrer"
                                className={styles.citationLink}
                              >
                                <span className={styles.citationTitle}>{c.title || c.url}</span>
                                <ExternalLink size={11} className={styles.citationIcon} />
                              </a>
                            ))}
                          </div>
                        </div>
                      )}

                      {/* Generic Arguments / Output */}
                      {step.type !== 'think' && step.type !== 'bash' && (!step.citations || step.citations.length === 0) && (!step.tasks) && (
                        <div className={styles.rawArgsOutput}>
                          {step.detail && (
                            <div className={styles.argsBlock}>
                              <span className={styles.argsKey}>Arguments:</span>
                              <pre className={styles.rawJson}>
                                {typeof step.detail === 'object' ? JSON.stringify(step.detail, null, 2) : String(step.detail)}
                              </pre>
                            </div>
                          )}
                          {step.pluginRenderer && (
                            <div className={styles.pluginResultSurface}>
                              <span className={styles.argsKey}>{step.pluginRenderer.title} · {step.pluginRenderer.pluginName}</span>
                              {step.pluginRenderer.body && <p>{step.pluginRenderer.body}</p>}
                            </div>
                          )}
                          {step.output && (
                            <div className={styles.argsBlock}>
                              <span className={styles.argsKey}>Result:</span>
                              <pre className={styles.rawJson}>
                                {typeof step.output === 'object' ? JSON.stringify(step.output, null, 2) : String(step.output)}
                              </pre>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  </motion.div>
                )}
              </AnimatePresence>
            </div>
          );
        })}
      </div>
    </div>
  );
}
