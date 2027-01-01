import { useEffect, useMemo, useRef, useState, type ComponentType } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import { ExternalLink, Square, TerminalSquare } from 'lucide-react';

import type { MessageNode, ToolCall, ToolResult } from '../../types/messages';
import {
  formatDuration,
  mergeExecutionEvent,
  parseToolOutput,
  sortExecutionEvents,
  type ExecutionEvent,
} from '../../lib/execution-events';
import { deriveSearchActivity } from '../../lib/assistant-activity';
import { presentTool } from '../../tools/presenters';
import { useAppStore } from '../../store';
import { WebSearchStatus } from '../chat/WebSearchStatus';
import { ThinkingOrb, inferLLMOrbState } from '../orb';
import { ExecutionTerminal } from './ExecutionTerminal';
import { UnifiedDiffViewer } from './UnifiedDiffViewer';
import {
  AlertErrorIcon,
  FileEditIcon,
  FileReadIcon,
  InspectBracketsIcon,
  PackageCubeIcon,
  SkillLoadIcon,
  StatusChevronIcon,
  StatusDoneCheckIcon,
  TerminalPromptIcon,
  ThinkingAtomIcon,
  ToolSparkleIcon,
  VerificationShieldIcon,
  WaitingClockIcon,
  WebGlobeIcon,
  type StatusIconProps,
} from './StatusIcons';
import styles from './ExecutionTimeline.module.css';

type Glyph = ComponentType<StatusIconProps>;

const DETAIL_KEYS: Array<[string, string]> = [
  ['path', 'Path'],
  ['sourceCount', 'Sources'],
  ['stepStatus', 'Step'],
  ['outcome', 'Outcome'],
  ['additions', 'Added lines'],
  ['deletions', 'Removed lines'],
  ['agentRole', 'Agent'],
];

const RUN_MARKER_KINDS = new Set(['task_started', 'execution_completed', 'task_cancelled']);

type RunStatus =
  | 'running'
  | 'planning'
  | 'waiting'
  | 'paused'
  | 'recovering'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'needs_attention';

const RUN_STATUS_LABEL: Record<RunStatus, string> = {
  running: 'Working',
  planning: 'Planning',
  waiting: 'Waiting',
  paused: 'Paused',
  recovering: 'Recovering',
  completed: 'Completed',
  failed: 'Failed',
  cancelled: 'Cancelled',
  needs_attention: 'Needs attention',
};

type ExecutionPhaseId =
  | 'preparation'
  | 'understanding'
  | 'research'
  | 'implementation'
  | 'verification'
  | 'finalization';

const PHASE_META: Record<ExecutionPhaseId, { label: string }> = {
  preparation: { label: 'Preparation' },
  understanding: { label: 'Understanding' },
  research: { label: 'Research' },
  implementation: { label: 'Implementation' },
  verification: { label: 'Verification' },
  finalization: { label: 'Finalization' },
};

const PHASE_GROUP_MIN_ITEMS = 5;
const OUTPUT_PREVIEW_MAX_CHARS = 900;

function safeHttpUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
}

function formatClock(at: number): string {
  try {
    return new Date(at).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    return '';
  }
}

function diffCounts(diffs: Array<{ diff: string }>): { additions: number; deletions: number } | null {
  if (diffs.length === 0) return null;
  let additions = 0;
  let deletions = 0;
  for (const { diff } of diffs) {
    for (const line of diff.split('\n')) {
      if (line.startsWith('+++') || line.startsWith('---')) continue;
      if (line.startsWith('+')) additions += 1;
      else if (line.startsWith('-')) deletions += 1;
    }
  }
  return { additions, deletions };
}

function numeric(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function fileBasename(filePath: string): string {
  const cleaned = filePath.replace(/\\/g, '/').replace(/\/+$/, '');
  const parts = cleaned.split('/');
  return parts[parts.length - 1] || filePath;
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars - 1)}…`;
}

type RowTone = 'default' | 'accent';
type IconAnim = 'none' | 'atom' | 'pulse';

interface RowModel {
  verb: string;
  secondaryVerb?: string;
  detail?: string;
  path?: string;
  additions?: number;
  deletions?: number;
  icon: Glyph;
  tone: RowTone;
  anim: IconAnim;
  monoDetail?: boolean;
}

function iconForKind(event: ExecutionEvent): { icon: Glyph; tone: RowTone; anim: IconAnim } {
  switch (event.kind) {
    case 'search_started':
      return { icon: WebGlobeIcon, tone: 'default', anim: 'pulse' };
    case 'file_modified':
      return { icon: FileEditIcon, tone: 'default', anim: 'none' };
    case 'memory_recalled':
    case 'memory_learned':
    case 'recursive_context':
      return { icon: InspectBracketsIcon, tone: 'accent', anim: 'pulse' };
    case 'verification_started':
    case 'verification_completed':
      return { icon: VerificationShieldIcon, tone: 'default', anim: 'pulse' };
    case 'agent_waiting':
      return { icon: WaitingClockIcon, tone: 'default', anim: 'pulse' };
    case 'agent_failed':
    case 'tool_failed':
      return { icon: AlertErrorIcon, tone: 'default', anim: 'none' };
    case 'improvement':
      return { icon: ToolSparkleIcon, tone: 'accent', anim: 'pulse' };
    default:
      return { icon: ToolSparkleIcon, tone: 'default', anim: 'pulse' };
  }
}

function resolveToolPath(event: ExecutionEvent, toolCall?: ToolCall): string | undefined {
  if (typeof event.metadata?.path === 'string' && event.metadata.path.trim()) {
    return event.metadata.path.trim();
  }
  const argPath = toolCall?.arguments?.path ?? toolCall?.arguments?.filePath ?? toolCall?.arguments?.targetFile;
  if (typeof argPath === 'string' && argPath.trim()) {
    return argPath.trim();
  }
  return event.detail?.trim() || undefined;
}

function rowFor(
  event: ExecutionEvent,
  counts: { additions: number; deletions: number } | null,
  toolCall?: ToolCall,
): RowModel {
  const toolName =
    typeof event.metadata?.toolName === 'string'
      ? event.metadata.toolName
      : (toolCall?.toolName ?? '');
  const running = event.status === 'running';
  const failed = event.status === 'failed';
  const resolvedPath = resolveToolPath(event, toolCall);
  const presented = toolName ? presentTool(toolName, toolCall?.arguments) : null;
  const detail = event.detail ?? (presented?.subtitle && presented.subtitle !== '{}' ? presented.subtitle : undefined);

  switch (toolName) {
    case 'update_plan':
      return {
        verb: failed
          ? 'Plan update failed'
          : running
            ? 'Updating execution plan'
            : 'Updated execution plan',
        icon: InspectBracketsIcon,
        tone: 'accent',
        anim: 'pulse',
      };
    case 'read_file':
    case 'view_file':
      return {
        verb: failed ? 'Read failed' : running ? 'Inspecting' : 'Inspected',
        path: resolvedPath,
        icon: FileReadIcon,
        tone: 'default',
        anim: 'none',
      };
    case 'read_spill':
      return {
        verb: running ? 'Reading stored output' : 'Read stored output',
        detail,
        icon: FileReadIcon,
        tone: 'default',
        anim: 'none',
      };
    case 'list_files':
      return {
        verb: failed ? 'Inspection failed' : running ? 'Inspecting' : 'Inspected',
        path: resolvedPath || '/sandbox',
        icon: FileReadIcon,
        tone: 'default',
        anim: 'none',
      };
    case 'write_file': {
      const target = resolvedPath ? fileBasename(resolvedPath) : undefined;
      return {
        verb: failed ? 'Write failed' : running ? 'Creating' : 'Created',
        path: target,
        detail: resolvedPath && target && resolvedPath !== target ? resolvedPath : undefined,
        icon: FileEditIcon,
        tone: 'default',
        anim: 'none',
        ...(counts ?? {}),
      };
    }
    case 'edit_file': {
      const target = resolvedPath ? fileBasename(resolvedPath) : undefined;
      return {
        verb: failed ? 'Edit failed' : running ? 'Updating' : 'Updated',
        path: target,
        detail: resolvedPath && target && resolvedPath !== target ? resolvedPath : undefined,
        icon: FileEditIcon,
        tone: 'default',
        anim: 'none',
        ...(counts ?? {}),
      };
    }
    case 'skill_load':
    case 'load_skill':
      return {
        verb: failed ? 'Skill load failed' : running ? 'Loading skill' : 'Loaded skill',
        detail,
        icon: SkillLoadIcon,
        tone: 'default',
        anim: 'pulse',
      };
    case 'run_skill_script':
      return {
        verb: failed ? 'Skill script failed' : running ? 'Running skill script' : 'Ran skill script',
        detail,
        icon: SkillLoadIcon,
        tone: 'default',
        anim: 'pulse',
      };
    case 'web_search':
      return {
        verb: failed ? 'Search failed' : running ? 'Researching' : event.label || 'Searched',
        detail,
        icon: WebGlobeIcon,
        tone: 'default',
        anim: 'pulse',
      };
    case 'web_open':
      return {
        verb: failed ? 'Open source failed' : running ? 'Opening source' : 'Opened source',
        detail,
        icon: WebGlobeIcon,
        tone: 'default',
        anim: 'pulse',
      };
    case 'web_find':
      return {
        verb: running ? 'Checking sources' : 'Checked sources',
        detail,
        icon: WebGlobeIcon,
        tone: 'default',
        anim: 'pulse',
      };
    case 'web_plan':
    case 'web_research':
      return { verb: event.label, detail, icon: WebGlobeIcon, tone: 'accent', anim: 'pulse' };
    case 'research_inspect':
    case 'research_continue':
    case 'research_control':
    case 'memory_search':
    case 'memory_write':
      return { verb: event.label, detail, icon: InspectBracketsIcon, tone: 'accent', anim: 'pulse' };
    case 'run_shell':
    case 'run_code':
      return {
        verb: event.label || presented?.title || 'Run command',
        detail,
        icon: TerminalPromptIcon,
        tone: 'default',
        anim: 'pulse',
        monoDetail: true,
      };
    case 'install_package':
      return {
        verb: event.label || presented?.title || 'Install packages',
        detail,
        icon: PackageCubeIcon,
        tone: 'default',
        anim: 'pulse',
      };
    default:
      break;
  }

  if (event.kind === 'file_modified') {
    const target = resolvedPath ? fileBasename(resolvedPath) : undefined;
    return {
      verb: event.label || 'Updated file',
      path: target ?? resolvedPath,
      detail: resolvedPath && target && resolvedPath !== target ? resolvedPath : undefined,
      icon: FileEditIcon,
      tone: 'default',
      anim: 'none',
      ...(counts ?? {}),
    };
  }

  if (event.kind === 'verification_started') {
    return {
      verb: 'Checking output',
      detail,
      icon: VerificationShieldIcon,
      tone: 'default',
      anim: 'pulse',
    };
  }

  if (event.kind === 'verification_completed') {
    return {
      verb: failed ? 'Verification failed' : 'Verified output',
      detail,
      icon: VerificationShieldIcon,
      tone: 'default',
      anim: 'none',
    };
  }

  if (toolName && (event.kind === 'tool_started' || event.kind === 'tool_completed')) {
    const isInspectLike = /^(inspect|query|list|get|describe)_/i.test(toolName);
    if (isInspectLike) {
      return {
        verb: event.label || presented?.title || 'Inspected',
        detail,
        icon: InspectBracketsIcon,
        tone: 'accent',
        anim: 'pulse',
      };
    }
    return {
      verb: presented?.title || event.label || 'Tool call',
      secondaryVerb: toolName,
      detail,
      icon: ToolSparkleIcon,
      tone: 'default',
      anim: 'pulse',
    };
  }

  const kindVisual = iconForKind(event);
  return { verb: event.label, detail, ...kindVisual };
}

function classifyPhase(item: TimelineRenderItem): ExecutionPhaseId {
  if (item.kind === 'search') return 'research';
  if (item.kind === 'thinking') return item.phaseHint;

  const event = item.event;
  const toolName = typeof event.metadata?.toolName === 'string' ? event.metadata.toolName : '';

  if (event.kind === 'verification_started' || event.kind === 'verification_completed') {
    return 'verification';
  }
  if (event.kind === 'memory_learned' || event.kind === 'improvement') {
    return event.metadata?.stage === 'apply' || event.metadata?.stage === 'select'
      ? 'preparation'
      : 'finalization';
  }
  if (event.kind === 'memory_recalled' || toolName === 'skill_load' || toolName === 'load_skill' || toolName === 'update_plan') {
    return 'preparation';
  }
  if (
    toolName === 'read_file' ||
    toolName === 'view_file' ||
    toolName === 'list_files' ||
    toolName === 'read_spill' ||
    toolName === 'memory_search' ||
    toolName === 'research_inspect' ||
    event.kind === 'recursive_context'
  ) {
    return 'understanding';
  }
  if (
    event.kind === 'search_started' ||
    toolName === 'web_search' ||
    toolName === 'web_open' ||
    toolName === 'web_find' ||
    toolName === 'web_plan' ||
    toolName === 'web_research'
  ) {
    return 'research';
  }
  return 'implementation';
}

function safeThinkingSummary(
  running: boolean,
  hasImplementationWork: boolean,
  hasVerificationWork: boolean,
): string {
  if (hasVerificationWork) {
    return running ? 'Checking verification requirements' : 'Reviewed verification requirements';
  }
  if (hasImplementationWork) {
    return running ? 'Evaluating task dependencies' : 'Reviewed implementation requirements';
  }
  return running ? 'Preparing execution strategy' : 'Reviewed task requirements';
}

function formatArgsPreview(toolCall?: ToolCall): string | null {
  if (!toolCall?.arguments) return null;
  const keys = Object.keys(toolCall.arguments);
  if (keys.length === 0) return null;
  try {
    const compact: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(toolCall.arguments)) {
      if (typeof v === 'string' && v.length > 260) {
        compact[k] = `${v.slice(0, 259)}… (${v.length} chars)`;
      } else {
        compact[k] = v;
      }
    }
    return truncateText(JSON.stringify(compact, null, 2), OUTPUT_PREVIEW_MAX_CHARS);
  } catch {
    return null;
  }
}

function formatOutputPreview(result?: ToolResult): string | null {
  if (!result) return null;
  const parsed = parseToolOutput(result.output);
  if (parsed.stderr && parsed.stderr.trim()) {
    return truncateText(parsed.stderr.trim(), OUTPUT_PREVIEW_MAX_CHARS);
  }
  if (parsed.stdout && parsed.stdout.trim()) {
    return truncateText(parsed.stdout.trim(), OUTPUT_PREVIEW_MAX_CHARS);
  }
  if (parsed.text && parsed.text.trim()) {
    return truncateText(parsed.text.trim(), OUTPUT_PREVIEW_MAX_CHARS);
  }
  return null;
}

function rowAriaLabel(event: ExecutionEvent, row: RowModel): string {
  const duration = formatDuration(event.durationMs);
  return [row.verb, row.path ?? row.detail, event.status, duration].filter(Boolean).join(', ');
}

function deriveRunStatus(
  message: MessageNode,
  isStreaming: boolean,
  rows: readonly ExecutionEvent[],
  runMarkers: readonly ExecutionEvent[],
): RunStatus {
  const taskStatus = message.metadata?.agentTaskStatus;
  const hasPendingApproval = Boolean(
    message.toolCalls?.some((call) => call.status === 'pending_approval'),
  );
  const cancelled =
    runMarkers.some((event) => event.kind === 'task_cancelled') ||
    message.status === 'cancelled' ||
    message.status === 'aborted';
  const failedRow = rows.some((event) => event.status === 'failed');
  const waitingRow = rows.some((event) => event.status === 'waiting');

  if (cancelled) return 'cancelled';
  if (hasPendingApproval || taskStatus === 'waiting_for_approval') return 'waiting';
  if (taskStatus === 'paused') return 'paused';
  if (taskStatus === 'recovering') return 'recovering';

  if (isStreaming) {
    if (taskStatus === 'planning') return 'planning';
    if (waitingRow) return 'waiting';
    return 'running';
  }

  if (message.status === 'error') return 'failed';
  if (message.status === 'partial') return 'needs_attention';
  if (failedRow) return 'failed';
  return 'completed';
}

function EventRow({
  event,
  sources,
  toolCall,
  toolResult,
  expanded,
  entering,
  onToggle,
}: {
  event: ExecutionEvent;
  sources: ExecutionEvent[];
  toolCall?: ToolCall;
  toolResult?: ToolResult;
  expanded: boolean;
  entering: boolean;
  onToggle: () => void;
}): JSX.Element {
  const reduced = Boolean(useReducedMotion());
  const duration = formatDuration(event.durationMs);
  const callId = typeof event.metadata?.toolCallId === 'string' ? event.metadata.toolCallId : null;
  const diffs = toolResult ? parseToolOutput(toolResult.output).diffs : [];
  const counts = diffCounts(diffs);
  const matchedSources = callId
    ? sources.filter((source) => source.metadata?.toolCallId === callId)
    : [];
  const detailEntries = event.metadata
    ? DETAIL_KEYS.filter(([key]) => event.metadata?.[key] !== undefined).map(([key, label]) => ({
        key,
        label,
        value: String(event.metadata?.[key]),
      }))
    : [];
  const argsPreview = useMemo(
    () => (expanded ? formatArgsPreview(toolCall) : null),
    [expanded, toolCall],
  );
  const outputPreview = useMemo(
    () => (expanded ? formatOutputPreview(toolResult) : null),
    [expanded, toolResult],
  );

  const hasDetails =
    matchedSources.length > 0 ||
    diffs.length > 0 ||
    detailEntries.length > 0 ||
    Boolean(event.detail) ||
    Boolean(toolCall && Object.keys(toolCall.arguments ?? {}).length > 0) ||
    Boolean(toolResult?.output !== undefined);

  const row = rowFor(event, counts, toolCall);
  const Icon = row.icon;
  const additions = numeric(event.metadata?.additions) ?? row.additions;
  const deletions = numeric(event.metadata?.deletions) ?? row.deletions;
  const showCounts = row.path !== undefined && (additions !== undefined || deletions !== undefined);
  const trailingDetail =
    row.path !== undefined && row.detail && row.detail !== row.path ? row.detail : undefined;
  const iconClassName =
    row.anim === 'atom'
      ? styles.iconAtom
      : row.anim === 'pulse'
        ? styles.iconPulse
        : undefined;

  return (
    <div
      className={styles.row}
      role="listitem"
      data-entering={entering && !reduced ? 'true' : undefined}
      data-status={event.status}
    >
      <button
        type="button"
        className={styles.rowButton}
        onClick={() => hasDetails && onToggle()}
        aria-expanded={hasDetails ? expanded : undefined}
        aria-label={rowAriaLabel(event, row)}
        data-status={event.status}
        data-tone={row.tone}
      >
        <span className={styles.rowIcon} aria-hidden="true">
          <Icon size={15} className={iconClassName} />
        </span>
        <span className={styles.verb}>{row.verb}</span>
        {row.secondaryVerb && (
          <>
            <span className={styles.dot} aria-hidden="true">·</span>
            <span className={styles.detail}>{row.secondaryVerb}</span>
          </>
        )}
        {row.path ? (
          <>
            <span className={styles.dot} aria-hidden="true">·</span>
            <span className={styles.path} title={trailingDetail ?? row.path}>
              {row.path}
            </span>
          </>
        ) : (
          row.detail && (
            <span
              className={`${styles.detail}${row.monoDetail ? ` ${styles.detailMono}` : ''}`}
              title={row.detail}
            >
              {`· ${row.detail}`}
            </span>
          )
        )}
        {showCounts && (
          <span className={styles.diffCounts}>
            {additions !== undefined && <span className={styles.additions}>+{additions}</span>}
            {deletions !== undefined && <span className={styles.deletions}>−{deletions}</span>}
          </span>
        )}
        {(duration || hasDetails) && (
          <span className={styles.rowTrailing}>
            {duration && <span className={styles.duration}>{duration}</span>}
            {hasDetails && (
              <StatusChevronIcon size={12} className={styles.rowExpandCue} />
            )}
          </span>
        )}
      </button>

      <AnimatePresence initial={false}>
        {expanded && hasDetails && (
          <motion.div
            className={styles.panelWrap}
            initial={reduced ? { opacity: 0 } : { height: 0, opacity: 0 }}
            animate={reduced ? { opacity: 1 } : { height: 'auto', opacity: 1 }}
            exit={reduced ? { opacity: 0 } : { height: 0, opacity: 0 }}
            transition={{ duration: reduced ? 0.01 : 0.18, ease: [0.23, 1, 0.32, 1] }}
          >
            <div className={styles.panel}>
              <dl className={styles.meta}>
                <div>
                  <dt>State</dt>
                  <dd>{event.status}</dd>
                </div>
                <div>
                  <dt>At</dt>
                  <dd>{formatClock(event.at)}</dd>
                </div>
                {duration && (
                  <div>
                    <dt>Duration</dt>
                    <dd>{duration}</dd>
                  </div>
                )}
                {detailEntries.map((entry) => (
                  <div key={entry.key}>
                    <dt>{entry.label}</dt>
                    <dd>{entry.value}</dd>
                  </div>
                ))}
              </dl>

              {argsPreview && (
                <div className={styles.previewBlock}>
                  <span className={styles.previewLabel}>Arguments</span>
                  <pre className={styles.previewCode}>{argsPreview}</pre>
                </div>
              )}

              {outputPreview && (
                <div className={styles.previewBlock}>
                  <span className={styles.previewLabel}>
                    {event.status === 'failed' ? 'Error output' : 'Output'}
                  </span>
                  <pre
                    className={styles.previewCode}
                    data-error={event.status === 'failed' ? 'true' : undefined}
                  >
                    {outputPreview}
                  </pre>
                </div>
              )}

              {matchedSources.length > 0 && (
                <ul className={styles.sources}>
                  {matchedSources.map((source) => {
                    const href = safeHttpUrl(source.metadata?.url);
                    return (
                      <li key={source.id}>
                        {href ? (
                          <a href={href} target="_blank" rel="noopener noreferrer">
                            <span>{source.detail || href}</span>
                            <ExternalLink size={10} aria-hidden="true" />
                          </a>
                        ) : (
                          <span>{source.detail}</span>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}

              {diffs.map((diff) => (
                <UnifiedDiffViewer
                  key={diff.path + diff.diff.slice(0, 24)}
                  path={diff.path}
                  diff={diff.diff}
                  status={event.status === 'failed' ? 'failed' : 'applied'}
                  defaultExpanded={false}
                />
              ))}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

/** Safe activity row — communicates reasoning state without exposing raw chain-of-thought. */
function ActivitySummaryRow({
  summary,
  isRunning,
  entering,
}: {
  summary: string;
  isRunning: boolean;
  entering: boolean;
}): JSX.Element {
  const reduced = Boolean(useReducedMotion());

  return (
    <div
      className={styles.row}
      role="listitem"
      data-slot="activity-summary"
      data-entering={entering && !reduced ? 'true' : undefined}
    >
      <div
        className={styles.rowButton}
        data-status={isRunning ? 'running' : 'success'}
        data-tone="default"
        aria-label={isRunning ? `Working: ${summary}` : summary}
      >
        <span className={styles.rowIcon} aria-hidden="true">
          <ThinkingAtomIcon size={15} className={styles.iconAtom} />
        </span>
        <span className={styles.verb}>{summary}</span>
      </div>
    </div>
  );
}

type TimelineRenderItem =
  | { kind: 'event'; key: string; event: ExecutionEvent }
  | { kind: 'thinking'; key: string; summary: string; running: boolean; phaseHint: ExecutionPhaseId }
  | { kind: 'search'; key: string };

interface PhaseGroup {
  id: ExecutionPhaseId;
  label: string;
  items: TimelineRenderItem[];
  status: 'running' | 'waiting' | 'failed' | 'completed';
}

interface ExecutionTimelineProps {
  message: MessageNode;
  isStreaming?: boolean;
  defaultCollapsed?: boolean;
}

export function ExecutionTimeline({
  message,
  isStreaming = false,
  defaultCollapsed,
}: ExecutionTimelineProps): JSX.Element | null {
  const reduced = Boolean(useReducedMotion());
  const terminalOpen = useAppStore(
    (state) => state.executionTerminalMessageId === message.id,
  );
  const setExecutionTerminalMessageId = useAppStore(
    (state) => state.setExecutionTerminalMessageId,
  );
  const planSteps = useAppStore((state) => state.getPlanFor(message.conversationId));

  const [collapsed, setCollapsed] = useState(defaultCollapsed ?? false);
  const userToggledCollapse = useRef(false);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [phaseOverrides, setPhaseOverrides] = useState<Record<string, boolean>>({});
  const [now, setNow] = useState(() => Date.now());
  const listRef = useRef<HTMLDivElement>(null);
  const seenKeysRef = useRef<Set<string> | null>(null);

  useEffect(() => {
    if (isStreaming || defaultCollapsed === undefined) return;
    if (!userToggledCollapse.current) setCollapsed(defaultCollapsed);
  }, [isStreaming, defaultCollapsed]);

  const chronological = useMemo(() => {
    const merged = (message.executionEvents ?? []).reduce<ExecutionEvent[]>(
      (events, event) => mergeExecutionEvent(events, event),
      [],
    );
    return sortExecutionEvents(merged);
  }, [message.executionEvents]);

  const toolCallsById = useMemo(() => {
    const map = new Map<string, ToolCall>();
    for (const call of message.toolCalls ?? []) {
      map.set(call.id, call);
    }
    return map;
  }, [message.toolCalls]);

  const toolResultsById = useMemo(() => {
    const map = new Map<string, ToolResult>();
    for (const result of message.toolResults ?? []) {
      map.set(result.toolCallId, result);
    }
    return map;
  }, [message.toolResults]);

  const sources = useMemo(
    () => chronological.filter((event) => event.kind === 'source_discovered'),
    [chronological],
  );

  const runMarkers = useMemo(
    () => chronological.filter((event) => RUN_MARKER_KINDS.has(event.kind)),
    [chronological],
  );

  const rows = useMemo(
    () =>
      chronological.filter(
        (event) =>
          event.kind !== 'source_discovered' &&
          !RUN_MARKER_KINDS.has(event.kind) &&
          !(event.kind === 'agent_failed' && event.status === 'failed' && !event.detail),
      ),
    [chronological],
  );

  const searchActivity = useMemo(
    () => deriveSearchActivity(message, isStreaming),
    [message, isStreaming],
  );

  const hasThinkingEvidence = useMemo(() => {
    if (message.thinkingContent?.trim()) return true;
    return Boolean(message.blocks?.some((b) => b.type === 'think' && b.content.trim().length > 0));
  }, [message.thinkingContent, message.blocks]);

  const items = useMemo<TimelineRenderItem[]>(() => {
    const list: TimelineRenderItem[] = [];
    let searchInserted = false;
    let thinkingInserted = false;

    const isSearchRow = (event: ExecutionEvent) =>
      event.kind === 'search_started' || event.metadata?.toolName === 'web_search';

    const hasImplementationWork = rows.some((row) =>
      ['write_file', 'edit_file', 'run_shell', 'run_code'].includes(
        String(row.metadata?.toolName ?? ''),
      ) || row.kind === 'file_modified',
    );
    const hasVerificationWork = rows.some(
      (row) => row.kind === 'verification_started' || row.kind === 'verification_completed',
    );

    const thinkingRunning =
      isStreaming &&
      (message.content ?? []).every((part) => part.type !== 'text' || !part.text.trim()) &&
      rows.every((row) => row.status !== 'running');

    const safeSummary = safeThinkingSummary(
      thinkingRunning,
      hasImplementationWork,
      hasVerificationWork,
    );
    const phaseHint: ExecutionPhaseId = hasVerificationWork
      ? 'verification'
      : hasImplementationWork
        ? 'implementation'
        : 'preparation';

    const maybeInsertThinking = (beforeEvent?: ExecutionEvent) => {
      if (thinkingInserted || !hasThinkingEvidence) return;
      if (
        !beforeEvent ||
        (beforeEvent.kind !== 'memory_recalled' &&
          beforeEvent.metadata?.toolName !== 'skill_load' &&
          beforeEvent.metadata?.toolName !== 'load_skill' &&
          beforeEvent.metadata?.toolName !== 'read_file' &&
          beforeEvent.metadata?.toolName !== 'view_file' &&
          beforeEvent.metadata?.toolName !== 'list_files' &&
          beforeEvent.metadata?.toolName !== 'read_spill' &&
          beforeEvent.metadata?.toolName !== 'memory_search' &&
          beforeEvent.metadata?.toolName !== 'research_inspect')
      ) {
        thinkingInserted = true;
        list.push({
          kind: 'thinking',
          key: `thinking:${message.id}`,
          summary: safeSummary,
          running: thinkingRunning,
          phaseHint,
        });
      }
    };

    for (const event of rows) {
      maybeInsertThinking(event);

      if (searchActivity && isSearchRow(event) && event.status !== 'failed') {
        if (!searchInserted) {
          searchInserted = true;
          list.push({ kind: 'search', key: `search:${message.id}` });
        }
        continue;
      }

      list.push({ kind: 'event', key: event.id, event });
    }

    maybeInsertThinking();

    if (searchActivity && !searchInserted) {
      list.push({ kind: 'search', key: `search:${message.id}` });
    }

    return list;
  }, [rows, searchActivity, hasThinkingEvidence, isStreaming, message.id, message.content]);

  const phaseGroups = useMemo<PhaseGroup[] | null>(() => {
    if (items.length < PHASE_GROUP_MIN_ITEMS) return null;
    const groups: PhaseGroup[] = [];
    for (const item of items) {
      const phaseId = classifyPhase(item);
      const last = groups[groups.length - 1];
      if (last && last.id === phaseId) {
        last.items.push(item);
      } else {
        groups.push({
          id: phaseId,
          label: PHASE_META[phaseId].label,
          items: [item],
          status: 'completed',
        });
      }
    }
    const distinctPhases = new Set(groups.map((g) => g.id));
    if (distinctPhases.size < 2) return null;

    // Preserve sequential phase transitions so chronological order stays exact.
    return groups.map((group) => {
      const hasFailed = group.items.some(
        (item) => item.kind === 'event' && item.event.status === 'failed',
      );
      const hasWaiting = group.items.some(
        (item) => item.kind === 'event' && item.event.status === 'waiting',
      );
      const hasRunning = group.items.some((item) =>
        item.kind === 'event'
          ? item.event.status === 'running'
          : item.kind === 'thinking'
            ? item.running
            : Boolean(searchActivity?.searching),
      );
      return {
        ...group,
        status: hasFailed
          ? 'failed'
          : hasWaiting
            ? 'waiting'
            : hasRunning
              ? 'running'
              : 'completed',
      };
    });
  }, [items, searchActivity?.searching]);

  // Only animate items that appear *after* initial mount so history never replays.
  const newlyAddedKeys = useMemo(() => {
    const added = new Set<string>();
    if (seenKeysRef.current === null) {
      seenKeysRef.current = new Set(items.map((item) => item.key));
      return added;
    }
    for (const item of items) {
      if (!seenKeysRef.current.has(item.key)) {
        added.add(item.key);
        seenKeysRef.current.add(item.key);
      }
    }
    return added;
  }, [items]);

  const headStatus = deriveRunStatus(message, isStreaming, rows, runMarkers);
  const isActivelyTicking =
    isStreaming && (headStatus === 'running' || headStatus === 'planning' || headStatus === 'recovering');

  const startedAt = chronological.length > 0 ? chronological[0].at : null;

  useEffect(() => {
    if (!isActivelyTicking) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [isActivelyTicking]);

  useEffect(() => {
    const el = listRef.current;
    if (!el || !isStreaming || collapsed) return;
    const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (distFromBottom < 80) {
      el.scrollTop = el.scrollHeight;
    }
  }, [items.length, isStreaming, collapsed]);

  if (chronological.length === 0) return null;

  const taskStartedLabel = runMarkers.find((event) => event.kind === 'task_started')?.label;
  const activeStep = planSteps.find((step) => step.status === 'active');
  const completedPlanCount = planSteps.filter((step) => step.status === 'done').length;
  const hasRealPlan = planSteps.length > 0;

  const statusText = RUN_STATUS_LABEL[headStatus];
  const activityHeadline =
    taskStartedLabel && taskStartedLabel !== 'Working…' && taskStartedLabel !== 'Working'
      ? taskStartedLabel
      : headStatus === 'waiting'
        ? 'Waiting for approval'
        : headStatus === 'paused'
          ? 'Run paused'
          : headStatus === 'cancelled'
            ? 'Run cancelled'
            : headStatus === 'failed'
              ? 'Run failed'
              : headStatus === 'needs_attention'
                ? 'Needs attention'
                : headStatus === 'completed'
                  ? 'Run activity'
                  : activeStep?.title ?? `${statusText}…`;

  const measuredSpan =
    chronological.length > 1
      ? Math.max(...chronological.map((event) => event.at + (event.durationMs ?? 0))) -
        chronological[0].at
      : undefined;
  const latency = numeric(message.latency);
  const runDuration =
    measuredSpan !== undefined && measuredSpan > 0
      ? measuredSpan
      : latency !== undefined && latency > 0
        ? latency
        : undefined;
  const settledDurationLabel = !isStreaming ? formatDuration(runDuration) : null;
  const elapsedLabel =
    isStreaming && startedAt !== null
      ? formatDuration(Math.max(0, (isActivelyTicking ? now : chronological[chronological.length - 1].at) - startedAt))
      : null;

  const visibleCount = items.length;
  const progressMeta = hasRealPlan
    ? `${completedPlanCount} / ${planSteps.length}`
    : `${visibleCount} ${visibleCount === 1 ? 'event' : 'events'}`;

  const recapVerbs = items
    .map((item) => {
      if (item.kind === 'thinking') return item.summary;
      if (item.kind === 'search') return searchActivity?.searching ? 'Researching' : 'Researched';
      const callId = typeof item.event.metadata?.toolCallId === 'string' ? item.event.metadata.toolCallId : undefined;
      return rowFor(item.event, null, callId ? toolCallsById.get(callId) : undefined).verb;
    })
    .filter((verb, index, all) => index === 0 || verb !== all[index - 1]);

  const hasTools = chronological.some((event) => event.metadata?.toolCallId);
  const showOrb = headStatus === 'running' || headStatus === 'planning' || headStatus === 'recovering';
  const orbInfo = inferLLMOrbState(message, isStreaming);

  const renderItem = (item: TimelineRenderItem) => {
    if (item.kind === 'search') {
      return (
        <div
          key={item.key}
          className={`${styles.row} ${styles.searchEmbeddedSlot}`}
          role="listitem"
          data-entering={newlyAddedKeys.has(item.key) && !reduced ? 'true' : undefined}
        >
          <WebSearchStatus message={message} isStreaming={isStreaming} embedded />
        </div>
      );
    }
    if (item.kind === 'thinking') {
      return (
        <ActivitySummaryRow
          key={item.key}
          summary={item.summary}
          isRunning={item.running}
          entering={newlyAddedKeys.has(item.key)}
        />
      );
    }
    const callId = typeof item.event.metadata?.toolCallId === 'string' ? item.event.metadata.toolCallId : null;
    return (
      <EventRow
        key={item.key}
        event={item.event}
        sources={sources}
        toolCall={callId ? toolCallsById.get(callId) : undefined}
        toolResult={callId ? toolResultsById.get(callId) : undefined}
        expanded={expandedId === item.event.id}
        entering={newlyAddedKeys.has(item.key)}
        onToggle={() =>
          setExpandedId((current) => (current === item.event.id ? null : item.event.id))
        }
      />
    );
  };

  return (
    <section
      className={styles.root}
      aria-label="Execution activity"
      data-streaming={showOrb ? 'true' : undefined}
      data-status={headStatus}
    >
      <header className={styles.header}>
        <button
          type="button"
          className={styles.headerButton}
          onClick={() => {
            userToggledCollapse.current = true;
            setCollapsed((value) => !value);
          }}
          aria-expanded={!collapsed}
          title={collapsed ? 'Show execution activity' : 'Collapse execution activity'}
        >
          <span className={styles.headerTitleGroup}>
            <AnimatePresence initial={false}>
              {showOrb && (
                <motion.span
                  key="header-orb"
                  className={styles.headerOrb}
                  data-slot="execution-header-orb"
                  aria-hidden="true"
                  initial={reduced ? { opacity: 0 } : { opacity: 0, width: 0, scale: 0.75 }}
                  animate={reduced ? { opacity: 1 } : { opacity: 1, width: 20, scale: 1 }}
                  exit={reduced ? { opacity: 0 } : { opacity: 0, width: 0, scale: 0.75 }}
                  transition={{ duration: reduced ? 0.01 : 0.18, ease: [0.23, 1, 0.32, 1] }}
                >
                  <ThinkingOrb state={orbInfo.state} size={20} theme="auto" />
                </motion.span>
              )}
            </AnimatePresence>
            <span className={styles.headerLabelBlock}>
              {isStreaming && (
                <span className={styles.headerStatusTag} data-status={headStatus}>
                  {statusText}
                </span>
              )}
              <span className={styles.headerLabel}>{activityHeadline}</span>
            </span>
            <StatusChevronIcon
              size={13}
              className={styles.chevron}
              data-collapsed={collapsed ? 'true' : undefined}
            />
          </span>

          <span className={styles.headerRight}>
            {(hasRealPlan || visibleCount > 0) && (
              <span className={styles.headerMeta}>
                {progressMeta}
                {settledDurationLabel ? ` · ${settledDurationLabel}` : ''}
              </span>
            )}
            {elapsedLabel && <span className={styles.headerTimer}>{elapsedLabel}</span>}
            {!showOrb && (
              <span className={styles.headerStatusDot} data-status={headStatus} aria-hidden="true">
                {headStatus === 'failed' || headStatus === 'needs_attention' ? (
                  <AlertErrorIcon size={13} />
                ) : headStatus === 'waiting' || headStatus === 'paused' ? (
                  <WaitingClockIcon size={13} />
                ) : headStatus === 'cancelled' ? (
                  <Square size={8} fill="currentColor" />
                ) : (
                  <StatusDoneCheckIcon size={13} />
                )}
              </span>
            )}
          </span>
        </button>
      </header>

      <AnimatePresence initial={false}>
        {collapsed && visibleCount > 0 && (
          <motion.div
            key="recap"
            className={styles.recapWrap}
            data-visible="true"
            initial={reduced ? { opacity: 0 } : { height: 0, opacity: 0 }}
            animate={reduced ? { opacity: 1 } : { height: 'auto', opacity: 1 }}
            exit={reduced ? { opacity: 0 } : { height: 0, opacity: 0 }}
            transition={{ duration: reduced ? 0.01 : 0.18, ease: [0.23, 1, 0.32, 1] }}
          >
            <div className={styles.recap}>{recapVerbs.slice(0, 6).join(' · ')}</div>
          </motion.div>
        )}
      </AnimatePresence>

      <div className={styles.accordion} data-collapsed={collapsed ? 'true' : undefined}>
        <div className={styles.accordionInner}>
          <div
            ref={listRef}
            className={styles.list}
            role="list"
            aria-live={isStreaming ? 'polite' : 'off'}
            aria-relevant="additions text"
          >
            {phaseGroups
              ? phaseGroups.map((group, groupIndex) => {
                  const groupKey = `${group.id}-${groupIndex}`;
                  const isLastGroup = groupIndex === phaseGroups.length - 1;
                  const defaultOpen =
                    !isStreaming ||
                    isLastGroup ||
                    group.status === 'running' ||
                    group.status === 'failed' ||
                    group.status === 'waiting';
                  const isOpen = phaseOverrides[groupKey] ?? defaultOpen;

                  return (
                    <div
                      key={groupKey}
                      className={styles.phaseGroup}
                      data-status={group.status}
                    >
                      <button
                        type="button"
                        className={styles.phaseHeader}
                        onClick={() =>
                          setPhaseOverrides((prev) => ({ ...prev, [groupKey]: !isOpen }))
                        }
                        aria-expanded={isOpen}
                      >
                        <span className={styles.phaseTitle}>{group.label}</span>
                        <span className={styles.phaseMeta}>
                          {group.items.length} {group.items.length === 1 ? 'event' : 'events'}
                          <span aria-hidden="true"> · </span>
                          <span data-phase-state={group.status}>
                            {group.status === 'running'
                              ? 'Active'
                              : group.status === 'waiting'
                                ? 'Waiting'
                                : group.status === 'failed'
                                  ? 'Failed'
                                  : 'Done'}
                          </span>
                        </span>
                        <StatusChevronIcon
                          size={11}
                          className={styles.phaseChevron}
                          data-collapsed={!isOpen ? 'true' : undefined}
                        />
                      </button>
                      <AnimatePresence initial={false}>
                        {isOpen && (
                          <motion.div
                            className={styles.phaseBody}
                            initial={reduced ? { opacity: 0 } : { height: 0, opacity: 0 }}
                            animate={reduced ? { opacity: 1 } : { height: 'auto', opacity: 1 }}
                            exit={reduced ? { opacity: 0 } : { height: 0, opacity: 0 }}
                            transition={{ duration: reduced ? 0.01 : 0.16, ease: [0.23, 1, 0.32, 1] }}
                          >
                            <div className={styles.phaseItems}>
                              {group.items.map(renderItem)}
                            </div>
                          </motion.div>
                        )}
                      </AnimatePresence>
                    </div>
                  );
                })
              : items.map(renderItem)}
          </div>
        </div>
      </div>

      {hasTools && (
        <div className={styles.footer}>
          <button
            type="button"
            className={styles.terminalButton}
            onClick={() =>
              setExecutionTerminalMessageId(terminalOpen ? null : message.id)
            }
            aria-expanded={terminalOpen}
            title="Toggle execution terminal (Alt+T)"
          >
            <TerminalSquare size={12} aria-hidden="true" />
            <span>Terminal</span>
          </button>
        </div>
      )}

      <AnimatePresence initial={false}>
        {terminalOpen && (
          <motion.div
            initial={reduced ? { opacity: 0 } : { height: 0, opacity: 0 }}
            animate={reduced ? { opacity: 1 } : { height: 'auto', opacity: 1 }}
            exit={reduced ? { opacity: 0 } : { height: 0, opacity: 0 }}
            transition={{ duration: reduced ? 0.01 : 0.2, ease: [0.22, 1, 0.36, 1] }}
            className={styles.terminalWrap}
          >
            <ExecutionTerminal
              message={message}
              onClose={() => setExecutionTerminalMessageId(null)}
            />
          </motion.div>
        )}
      </AnimatePresence>
    </section>
  );
}
