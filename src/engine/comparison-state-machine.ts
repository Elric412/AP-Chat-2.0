export type ComparisonPaneStatus = 'idle' | 'streaming' | 'complete' | 'error' | 'aborted';

export const TERMINAL_COMPARISON_PANE_STATUSES: ReadonlySet<ComparisonPaneStatus> = new Set([
  'complete',
  'error',
  'aborted',
]);

export const VALID_COMPARISON_PANE_TRANSITIONS: Record<
  ComparisonPaneStatus,
  readonly ComparisonPaneStatus[]
> = {
  idle: ['streaming', 'complete', 'error', 'aborted'],
  streaming: ['complete', 'error', 'aborted'],
  complete: [],
  error: [],
  aborted: [],
};

export function canTransitionComparisonPane(
  from: ComparisonPaneStatus,
  to: ComparisonPaneStatus,
): boolean {
  if (from === to) return true;
  const allowed = VALID_COMPARISON_PANE_TRANSITIONS[from];
  return allowed ? allowed.includes(to) : false;
}

export function transitionComparisonPane(
  pane: { status: ComparisonPaneStatus; startedAt: number | null },
  to: ComparisonPaneStatus,
  now = Date.now(),
): boolean {
  if (!canTransitionComparisonPane(pane.status, to)) {
    return false;
  }
  pane.status = to;
  if (to === 'streaming' && pane.startedAt === null) {
    pane.startedAt = now;
  }
  return true;
}

export type ComparisonSessionPhase =
  | 'idle'
  | 'streaming'
  | 'completed'
  | 'partial'
  | 'aborted'
  | 'failed';

export function deriveComparisonSessionPhase(
  panes: ReadonlyArray<{ status: ComparisonPaneStatus }>,
): ComparisonSessionPhase {
  if (panes.length === 0) return 'idle';

  const hasStreamingOrIdle = panes.some((p) => p.status === 'streaming' || p.status === 'idle');
  if (panes.every((p) => p.status === 'idle')) return 'idle';
  if (hasStreamingOrIdle) return 'streaming';

  const completeCount = panes.filter((p) => p.status === 'complete').length;
  const abortedCount = panes.filter((p) => p.status === 'aborted').length;
  const errorCount = panes.filter((p) => p.status === 'error').length;

  if (completeCount === panes.length) return 'completed';
  if (abortedCount === panes.length) return 'aborted';
  if (errorCount === panes.length) return 'failed';
  return 'partial';
}
