import { useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Cpu,
  GitBranch,
  Pause,
  Play,
  RefreshCw,
  Search,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import { useAppStore } from '../../store';
import { getAnimSpeedProfile, getTabSlideMotion } from '../../lib/motion';
import { TabSlidePanel } from '../workspace/TabSlidePanel';
import {
  missionEvidenceGate,
  objectiveReadiness,
} from '../../intelligence-os/mission';
import {
  BUDGET_DIMENSIONS,
  MISSION_TERMINAL,
  MISSION_TRANSITIONS,
  budget,
  type EvidenceRecord,
  type Mission,
  type Objective,
} from '../../intelligence-os/types';
import {
  TOPOLOGY_LABELS,
  formatBudgetCompact,
  formatEffectLabel,
  formatEnumLabel,
  formatEvidenceLabel,
  formatRelativeTime,
  missionStatusMeta,
  objectiveStateMeta,
  type IntelligencePerspectiveId,
} from './types';
import type { IntelligenceWorkspaceState } from './useIntelligenceWorkspace';
import {
  DisclosureChevron,
  GridDisclosure,
  RevealSection,
  StatusIndicatorDot,
  TapButton,
  toneClass,
  useSlidingIndicator,
} from './MotionPrimitives';
import { ObjectiveDagCanvas } from './ObjectiveDagCanvas';
import styles from './IntelligenceCommand.module.css';

const SUBVIEW_ORDER: Readonly<Record<WorkspaceSubView, number>> = {
  graph: 0,
  evidence: 1,
  cognition: 2,
  timeline: 3,
};

interface MissionWorkspaceProps {
  readonly ws: IntelligenceWorkspaceState;
  readonly onNavigate: (tab: IntelligencePerspectiveId) => void;
}

type MissionFilter = 'all' | 'active' | 'attention' | 'completed';
type WorkspaceSubView = 'graph' | 'evidence' | 'cognition' | 'timeline';

const SIGNAL_LABELS: Readonly<Record<string, string>> = {
  objectiveCount: 'Number of steps',
  unknownCount: 'Extra constraints',
  risk: 'Risk level',
  reversibility: 'Easy to undo',
  dependencyDensity: 'Step links',
  evidenceCoverage: 'Existing proof',
  capabilityCoverage: 'Tools available',
  novelty: 'Newness',
  competingStrategies: 'Competing options',
  verificationDemand: 'Strictness of checks',
  budgetPressure: 'Budget used',
  requiresApproval: 'Needs approval',
  isReadOnly: 'Read-only task',
};

function filterMatchesMission(mission: Mission, filter: MissionFilter, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (q) {
    const hay = `${mission.title} ${mission.outcome.desiredOutcome} ${mission.id}`.toLowerCase();
    if (!hay.includes(q)) return false;
  }
  switch (filter) {
    case 'active':
      return (
        mission.status === 'running' ||
        mission.status === 'ready' ||
        mission.status === 'waiting_external'
      );
    case 'attention':
      return (
        mission.status === 'awaiting_approval' ||
        mission.status === 'requires_reconciliation' ||
        mission.status === 'blocked' ||
        mission.status === 'failed' ||
        mission.pendingApprovals.length > 0
      );
    case 'completed':
      return mission.status === 'completed';
    case 'all':
    default:
      return true;
  }
}

export function MissionWorkspace({ ws, onNavigate }: MissionWorkspaceProps): JSX.Element {
  const [searchQuery, setSearchQuery] = useState('');
  const [filter, setFilter] = useState<MissionFilter>('all');
  const [subView, setSubView] = useState<WorkspaceSubView>('graph');
  const [selectedObjectiveId, setSelectedObjectiveId] = useState<string | null>(null);

  const [replanOpen, setReplanOpen] = useState(false);
  const [replanReason, setReplanReason] = useState('');
  const [newObjectiveTitle, setNewObjectiveTitle] = useState('');

  const [deliverablePath, setDeliverablePath] = useState('artifacts/report.md');
  const [deliverableContent, setDeliverableContent] = useState('');

  const [evidenceFilter, setEvidenceFilter] = useState<'all' | 'pass' | 'fail' | 'unknown'>('all');
  const [lineageRootId, setLineageRootId] = useState<string | null>(null);
  const [showTopologyCatalog, setShowTopologyCatalog] = useState(false);

  const animSpeed = useAppStore((s) => s.animSpeed);
  const reduced = useReducedMotion();
  const profile = useMemo(() => getAnimSpeedProfile(animSpeed), [animSpeed]);
  const isInstant = Boolean(reduced) || animSpeed === 'instant';
  const subViewMotion = useMemo(
    () => getTabSlideMotion(animSpeed, Boolean(reduced)),
    [animSpeed, reduced],
  );
  const subViewDirRef = useRef<{ view: WorkspaceSubView; dir: 1 | -1 }>({
    view: subView,
    dir: 1,
  });
  if (subViewDirRef.current.view !== subView) {
    subViewDirRef.current = {
      view: subView,
      dir: SUBVIEW_ORDER[subView] >= SUBVIEW_ORDER[subViewDirRef.current.view] ? 1 : -1,
    };
  }
  const subViewDir = subViewDirRef.current.dir;
  const swapEnterSec = Math.max(0.1, (profile.enterMs / 1000) * 0.72);
  const swapExitSec = Math.max(0.065, (profile.exitMs / 1000) * 0.62);

  const subNavRef = useRef<HTMLDivElement>(null);
  const { indicatorRef: subNavIndicatorRef } = useSlidingIndicator(
    subNavRef,
    subView,
    `[data-subview="${subView}"]`,
  );

  const filteredMissions = useMemo(
    () => ws.missions.filter((m) => filterMatchesMission(m, filter, searchQuery)),
    [ws.missions, filter, searchQuery],
  );

  const mission = ws.selectedMission;

  useEffect(() => {
    if (!mission) {
      setSelectedObjectiveId(null);
      return;
    }
    const stillExists =
      selectedObjectiveId !== null && mission.objectives.some((o) => o.id === selectedObjectiveId);
    if (!stillExists) {
      const ready = objectiveReadiness(mission);
      const preferred =
        mission.objectives.find((o) => o.state === 'running') ??
        mission.objectives.find((o) => o.state === 'failed' || o.state === 'blocked') ??
        mission.objectives.find((o) => ready.includes(o.id)) ??
        mission.objectives[0] ??
        null;
      setSelectedObjectiveId(preferred?.id ?? null);
    }
  }, [mission, selectedObjectiveId]);

  const readyObjectiveIds = useMemo(
    () => (mission ? objectiveReadiness(mission) : []),
    [mission],
  );

  const selectedObjective: Objective | null = useMemo(() => {
    if (!mission) return null;
    return (
      mission.objectives.find((o) => o.id === selectedObjectiveId) ?? mission.objectives[0] ?? null
    );
  }, [mission, selectedObjectiveId]);

  const evidenceGate = useMemo(() => {
    if (!mission) return null;
    return missionEvidenceGate(mission, ws.selectedMissionEvidence);
  }, [mission, ws.selectedMissionEvidence]);

  const lineageChain = useMemo(() => {
    if (!lineageRootId || ws.runtimeTarget !== 'local') return [];
    return ws.os.evidence.lineage(lineageRootId);
  }, [lineageRootId, ws.os, ws.runtimeTarget]);

  const budgetAllocation = mission ? ws.budgetAllocationFor(mission.id) : null;
  const activeCompiled = selectedObjective ? ws.compiledPlans[selectedObjective.id] ?? null : null;

  const filteredEvidence = useMemo(() => {
    if (evidenceFilter === 'all') return ws.selectedMissionEvidence;
    return ws.selectedMissionEvidence.filter((rec) => rec.result === evidenceFilter);
  }, [ws.selectedMissionEvidence, evidenceFilter]);

  const timelineItems = useMemo(() => {
    if (!mission) return [];
    const decisionEntries = mission.decisions.map((d) => ({
      id: `dec:${d.id}`,
      at: d.at,
      tag: d.kind,
      summary: d.summary,
      detail: d.detail,
      source: 'decision' as const,
    }));
    const eventEntries = ws.events
      .filter((e) => e.missionId === mission.id)
      .map((e) => ({
        id: `evt:${e.seq}`,
        at: e.at,
        tag: formatEnumLabel(e.kind),
        summary: e.summary,
        detail: Object.entries(e.payload)
          .filter(([, v]) => v !== null)
          .map(([k, v]) => `${k}=${String(v)}`)
          .join(' · '),
        source: 'journal' as const,
      }));
    return [...decisionEntries, ...eventEntries].sort((a, b) => b.at - a.at);
  }, [mission, ws.events]);

  const handleAppendObjectiveReplan = (): void => {
    if (!mission) return;
    const title = newObjectiveTitle.trim();
    const reason = replanReason.trim();
    if (!title || !reason) {
      ws.notify('Enter both a step name and why you are adding it.', 'warning');
      return;
    }
    const id = `obj_v${mission.planVersion + 1}_${mission.objectives.length + 1}`;
    const lastObjective = mission.objectives[mission.objectives.length - 1];
    const added: Objective = {
      id,
      title,
      description: '',
      dependsOn: lastObjective ? [lastObjective.id] : [],
      preconditions: [],
      expectedEffects: [],
      acceptance: [`Verified completion of: ${title}`],
      minimumEvidence: mission.outcome.verification.minimumEvidence,
      state: lastObjective && lastObjective.state !== 'succeeded' ? 'pending' : 'ready',
      attempts: 0,
      maxAttempts: 2,
      budget: budget({}),
      acceptanceConditionIds: [],
    };
    const ok = ws.replanMission(mission.id, [...mission.objectives, added], reason);
    if (ok) {
      setNewObjectiveTitle('');
      setReplanReason('');
      setReplanOpen(false);
      setSelectedObjectiveId(id);
    }
  };

  const handleDispatchObjective = async (): Promise<void> => {
    if (!mission || !selectedObjective) return;
    const deliverables = deliverableContent.trim()
      ? [
          {
            path: deliverablePath.trim() || 'artifacts/output.md',
            content: deliverableContent,
            criterion: selectedObjective.acceptance[0],
          },
        ]
      : undefined;
    const ok = await ws.dispatchServerObjective(mission.id, selectedObjective.id, deliverables);
    if (ok) {
      setDeliverableContent('');
    }
  };

  return (
    <div className={styles.stagePanel}>
      <div className={styles.missionShell}>
        <aside className={styles.surface} aria-label="Mission list">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-[var(--color-text-1)]">Missions</h2>
            <span className={`${styles.mono} text-[var(--color-text-3)]`}>
              {filteredMissions.length}/{ws.missions.length}
            </span>
          </div>

          <div className={`${styles.searchWrap} mt-3`}>
            <Search size={14} className={styles.searchIcon} aria-hidden="true" />
            <input
              type="search"
              aria-label="Filter missions"
              className={`${styles.field} ${styles.searchInput}`}
              placeholder="Search missions…"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
          </div>

          <div className="mt-2.5 flex flex-wrap gap-1" role="group" aria-label="Mission status filter">
            {(
              [
                ['all', 'All'],
                ['active', 'Active'],
                ['attention', 'Needs you'],
                ['completed', 'Done'],
              ] as const
            ).map(([key, label]) => (
              <TapButton
                key={key}
                type="button"
                size="small"
                variant={filter === key ? 'primary' : 'ghost'}
                aria-pressed={filter === key}
                onClick={() => setFilter(key)}
              >
                {label}
              </TapButton>
            ))}
          </div>

          {filteredMissions.length === 0 ? (
            <div className={`${styles.emptyState} mt-4`}>
              <p className={styles.emptyTitle}>
                {ws.missions.length === 0 ? 'No missions yet' : 'No matching missions'}
              </p>
              <p className={styles.emptyBody}>
                {ws.missions.length === 0
                  ? 'Start a new mission on Overview to see its steps and checks here.'
                  : 'Try another search term or status filter above.'}
              </p>
              {ws.missions.length === 0 && (
                <div className="pt-1">
                  <TapButton
                    type="button"
                    size="small"
                    variant="primary"
                    onClick={() => onNavigate('overview')}
                  >
                    <span>Start a mission</span>
                    <ArrowRight size={12} aria-hidden="true" />
                  </TapButton>
                </div>
              )}
            </div>
          ) : (
            <div className={`${styles.list} mt-3 gap-1`}>
              {filteredMissions.map((item) => {
                const meta = missionStatusMeta(item.status);
                const selected = mission?.id === item.id;
                const total = item.objectives.length;
                const done = item.objectives.filter((o) => o.state === 'succeeded').length;
                const running = item.objectives.filter((o) => o.state === 'running').length;
                const blocked = item.objectives.filter(
                  (o) => o.state === 'blocked' || o.state === 'failed',
                ).length;

                return (
                  <button
                    key={item.id}
                    type="button"
                    className={styles.rowButton}
                    data-selected={selected ? 'true' : 'false'}
                    onClick={() => ws.setSelectedMissionId(item.id)}
                  >
                    <div className="flex items-center justify-between gap-2 w-full">
                      <span className="flex items-center gap-2 text-xs font-medium text-[var(--color-text-1)] truncate">
                        <StatusIndicatorDot tone={meta.tone} pulse={meta.pulse} />
                        <span className="truncate">{item.title}</span>
                      </span>
                      <span className={`shrink-0 text-xs ${toneClass(meta.tone)}`}>
                        {meta.label}
                      </span>
                    </div>

                    {total > 0 && (
                      <div className={styles.segmentedProgress} aria-hidden="true">
                        {done > 0 && (
                          <span
                            className={styles.segSucceeded}
                            style={{ width: `${(done / total) * 100}%` }}
                          />
                        )}
                        {running > 0 && (
                          <span
                            className={styles.segRunning}
                            style={{ width: `${(running / total) * 100}%` }}
                          />
                        )}
                        {blocked > 0 && (
                          <span
                            className={styles.segBlocked}
                            style={{ width: `${(blocked / total) * 100}%` }}
                          />
                        )}
                      </div>
                    )}

                    <div className="flex items-center justify-between text-xs text-[var(--color-text-3)]">
                      <span className={styles.tabular}>
                        {done}/{total} steps · Plan v{item.planVersion}
                      </span>
                      <span className={styles.mono}>{formatRelativeTime(item.updatedAt)}</span>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </aside>

        <section className="flex flex-col gap-5 min-w-0" aria-label="Mission details">
          {!mission ? (
            <RevealSection index={0}>
              <div className={styles.emptyState}>
                <p className={styles.emptyTitle}>Choose or create a mission</p>
                <p className={styles.emptyBody}>
                  Open Overview to describe a goal and turn it into steps, safety rules, and
                  automated checks.
                </p>
                <div className="pt-1">
                  <TapButton
                    type="button"
                    variant="primary"
                    size="small"
                    onClick={() => onNavigate('overview')}
                  >
                    <span>Start a mission</span>
                    <ArrowRight size={12} aria-hidden="true" />
                  </TapButton>
                </div>
              </div>
            </RevealSection>
          ) : (
            <>
              <RevealSection index={0}>
                <div className={styles.surface}>
                  <div className="flex flex-wrap items-start justify-between gap-4">
                    <div className="min-w-0 flex-1">
                      <div className={styles.statusRow}>
                        <StatusIndicatorDot
                          tone={missionStatusMeta(mission.status).tone}
                          pulse={missionStatusMeta(mission.status).pulse}
                        />
                        <span className={`font-medium ${toneClass(missionStatusMeta(mission.status).tone)}`}>
                          {missionStatusMeta(mission.status).label}
                        </span>
                        <span>·</span>
                        <span className={styles.mono}>Plan v{mission.planVersion}</span>
                        <span>·</span>
                        <span className={styles.mono}>
                          Updated {formatRelativeTime(mission.updatedAt)}
                        </span>
                      </div>

                      <h2 className="mt-1.5 text-lg font-semibold text-[var(--color-text-1)]">
                        {mission.title}
                      </h2>
                      <p className="mt-1 text-sm text-[var(--color-text-2)]">
                        {mission.outcome.desiredOutcome}
                      </p>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      {ws.runtimeTarget === 'local' && mission.pendingApprovals.length > 0 && (
                        <TapButton
                          type="button"
                          variant="primary"
                          size="small"
                          onClick={() =>
                            ws.approveMission(mission.id, mission.pendingApprovals[0]!)
                          }
                        >
                          <Play size={12} aria-hidden="true" />
                          <span>Approve</span>
                        </TapButton>
                      )}

                      {ws.runtimeTarget === 'local' && mission.status === 'running' && (
                        <TapButton
                          type="button"
                          size="small"
                          onClick={() =>
                            ws.setMissionStatus(mission.id, 'paused', 'Operator paused mission')
                          }
                        >
                          <Pause size={12} aria-hidden="true" />
                          <span>Pause</span>
                        </TapButton>
                      )}

                      {ws.runtimeTarget === 'local' && mission.status === 'paused' && (
                        <TapButton
                          type="button"
                          variant="primary"
                          size="small"
                          onClick={() =>
                            ws.setMissionStatus(mission.id, 'ready', 'Operator resumed mission')
                          }
                        >
                          <Play size={12} aria-hidden="true" />
                          <span>Resume</span>
                        </TapButton>
                      )}

                      {ws.runtimeTarget === 'local' &&
                        !MISSION_TERMINAL.includes(mission.status) && (
                          <TapButton
                            type="button"
                            size="small"
                            aria-expanded={replanOpen}
                            onClick={() => setReplanOpen((v) => !v)}
                          >
                            <GitBranch size={12} aria-hidden="true" />
                            <span>Edit plan</span>
                            <DisclosureChevron open={replanOpen} />
                          </TapButton>
                        )}

                      {ws.runtimeTarget === 'local' &&
                        MISSION_TRANSITIONS[mission.status].includes('cancelled') && (
                          <TapButton
                            type="button"
                            variant="danger"
                            size="small"
                            onClick={() =>
                              ws.setMissionStatus(
                                mission.id,
                                'cancelled',
                                'Operator cancelled mission',
                              )
                            }
                          >
                            <XCircle size={12} aria-hidden="true" />
                            <span>Cancel</span>
                          </TapButton>
                        )}

                      {ws.runtimeTarget === 'server' && (
                        <TapButton
                          type="button"
                          size="small"
                          disabled={ws.busy}
                          onClick={() => void ws.reconcileServer()}
                        >
                          <RefreshCw size={12} aria-hidden="true" />
                          <span>Check runs</span>
                        </TapButton>
                      )}
                    </div>
                  </div>

                  {(() => {
                    const total = mission.objectives.length;
                    const succeeded = mission.objectives.filter((o) => o.state === 'succeeded').length;
                    const running = mission.objectives.filter((o) => o.state === 'running').length;
                    const blocked = mission.objectives.filter(
                      (o) => o.state === 'blocked' || o.state === 'failed',
                    ).length;
                    const waiting = Math.max(0, total - succeeded - running - blocked);

                    return (
                      <div className="mt-4 flex flex-col gap-2">
                        {total > 0 && (
                          <div className={styles.segmentedProgress} aria-hidden="true">
                            {succeeded > 0 && (
                              <span
                                className={styles.segSucceeded}
                                style={{ width: `${(succeeded / total) * 100}%` }}
                              />
                            )}
                            {running > 0 && (
                              <span
                                className={styles.segRunning}
                                style={{ width: `${(running / total) * 100}%` }}
                              />
                            )}
                            {blocked > 0 && (
                              <span
                                className={styles.segBlocked}
                                style={{ width: `${(blocked / total) * 100}%` }}
                              />
                            )}
                            {waiting > 0 && (
                              <span
                                className={styles.segWaiting}
                                style={{ width: `${(waiting / total) * 100}%` }}
                              />
                            )}
                          </div>
                        )}
                        <div className="flex flex-wrap items-center gap-4 text-xs text-[var(--color-text-2)]">
                          <span className={styles.tabular}>
                            <strong>{succeeded}</strong>/{total} steps done
                          </span>
                          <span className={styles.tabular}>{running} running</span>
                          <span className={styles.tabular}>{waiting} waiting / ready</span>
                          {blocked > 0 && (
                            <span className={`${styles.tabular} ${styles.toneError}`}>
                              {blocked} blocked / failed
                            </span>
                          )}
                          <span className={styles.mono}>
                            {formatEffectLabel(mission.outcome.authorization.maxEffect)}
                          </span>
                          <span className={styles.mono}>
                            Proof: {formatEvidenceLabel(mission.outcome.verification.minimumEvidence)}
                          </span>
                          <span className={styles.mono}>
                            {mission.runIds.length} run(s) · {mission.evidenceIds.length} check(s)
                          </span>
                        </div>
                      </div>
                    );
                  })()}

                  <GridDisclosure open={replanOpen}>
                    <div className={`${styles.insetPanel} mt-4 flex flex-col gap-3`}>
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-semibold text-[var(--color-text-1)]">
                          Add a step (keeps your goal and already-finished work)
                        </span>
                        <span className={styles.mono}>Plan v{mission.planVersion} → v{mission.planVersion + 1}</span>
                      </div>
                      <div className="grid gap-3 sm:grid-cols-2">
                        <label className={styles.fieldLabel}>
                          New step name
                          <input
                            className={styles.field}
                            value={newObjectiveTitle}
                            onChange={(e) => setNewObjectiveTitle(e.target.value)}
                            placeholder="Verify edge-case tests pass"
                          />
                        </label>
                        <label className={styles.fieldLabel}>
                          Why are you adding this?
                          <input
                            className={styles.field}
                            value={replanReason}
                            onChange={(e) => setReplanReason(e.target.value)}
                            placeholder="Added missing edge-case check"
                          />
                        </label>
                      </div>
                      <div className="flex justify-end gap-2">
                        <TapButton
                          type="button"
                          size="small"
                          variant="ghost"
                          onClick={() => setReplanOpen(false)}
                        >
                          Cancel
                        </TapButton>
                        <TapButton
                          type="button"
                          size="small"
                          variant="primary"
                          onClick={handleAppendObjectiveReplan}
                        >
                          Save Plan v{mission.planVersion + 1}
                        </TapButton>
                      </div>
                    </div>
                  </GridDisclosure>
                </div>
              </RevealSection>

              <div className="flex flex-wrap items-center justify-between gap-3">
                <div
                  ref={subNavRef}
                  role="tablist"
                  aria-label="Mission sections"
                  className={styles.segmentedTrack}
                >
                  <span ref={subNavIndicatorRef} className={styles.segmentedIndicator} aria-hidden="true" />
                  {(
                    [
                      ['graph', 'Plan & Steps'],
                      ['evidence', `Checks & Proof (${ws.selectedMissionEvidence.length})`],
                      ['cognition', 'Strategy & Limits'],
                      ['timeline', `Activity Log (${timelineItems.length})`],
                    ] as const
                  ).map(([id, label]) => (
                    <button
                      key={id}
                      type="button"
                      role="tab"
                      data-subview={id}
                      aria-selected={subView === id}
                      className={styles.segmentedOption}
                      onClick={() => setSubView(id)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              <div className={styles.stage}>
                <AnimatePresence mode="sync" initial={false} custom={subViewDir}>
                  <TabSlidePanel
                    key={subView}
                    direction={subViewDir}
                    variants={subViewMotion.variants}
                    className={styles.stagePanel}
                  >
                    {subView === 'graph' && (
                      <div className={styles.graphWorkbench}>
                        <ObjectiveDagCanvas
                          mission={mission}
                          readyObjectiveIds={readyObjectiveIds}
                          selectedObjectiveId={selectedObjective?.id ?? null}
                          onSelectObjective={(id) => setSelectedObjectiveId(id)}
                        />

                        <aside className={styles.graphInspector} aria-label="Step details">
                          <AnimatePresence mode="wait" initial={false}>
                            <motion.div
                              key={selectedObjective?.id ?? 'empty'}
                              className="flex flex-col gap-3 min-w-0"
                              initial={isInstant ? false : { opacity: 0, y: 4 }}
                              animate={{ opacity: 1, y: 0 }}
                              exit={
                                isInstant
                                  ? undefined
                                  : {
                                      opacity: 0,
                                      y: -2,
                                      transition: { duration: swapExitSec, ease: profile.easeOut },
                                    }
                              }
                              transition={{ duration: swapEnterSec, ease: profile.easeOut }}
                            >
                              {!selectedObjective ? (
                                <p className="text-xs text-[var(--color-text-3)]">
                                  Click any step in the flow to see what it needs to pass, what it depends
                                  on, and how to run it.
                                </p>
                              ) : (
                                <>
                                  <div className="flex items-start justify-between gap-2">
                                    <div className="min-w-0">
                              <span className={`${styles.mono} text-[var(--color-text-3)]`}>
                                {selectedObjective.id}
                              </span>
                              <h3 className="mt-0.5 text-sm font-semibold text-[var(--color-text-1)]">
                                {selectedObjective.title}
                              </h3>
                            </div>
                            <span
                              className={`shrink-0 text-xs font-medium ${toneClass(objectiveStateMeta(selectedObjective.state).tone)}`}
                            >
                              {objectiveStateMeta(selectedObjective.state).label}
                            </span>
                          </div>

                          {selectedObjective.description && (
                            <p className="text-xs text-[var(--color-text-2)]">
                              {selectedObjective.description}
                            </p>
                          )}

                          <div className="flex flex-col">
                            <div className={styles.kvRow}>
                              <span className="text-[var(--color-text-2)]">Proof required</span>
                              <span className={styles.mono}>
                                {formatEvidenceLabel(selectedObjective.minimumEvidence)}
                              </span>
                            </div>
                            <div className={styles.kvRow}>
                              <span className="text-[var(--color-text-2)]">Attempts</span>
                              <span className={styles.mono}>
                                {selectedObjective.attempts} / {selectedObjective.maxAttempts}
                              </span>
                            </div>
                            <div className={styles.kvRow}>
                              <span className="text-[var(--color-text-2)]">Status</span>
                              <span className={styles.mono}>
                                {readyObjectiveIds.includes(selectedObjective.id)
                                  ? 'Ready to run'
                                  : 'Waiting or finished'}
                              </span>
                            </div>
                          </div>

                          {selectedObjective.acceptance.length > 0 && (
                            <div>
                              <span className="text-xs font-medium text-[var(--color-text-2)]">
                                Done when
                              </span>
                              <ul className="mt-1 flex flex-col gap-1 text-xs text-[var(--color-text-1)]">
                                {selectedObjective.acceptance.map((criterion) => (
                                  <li key={criterion} className="flex items-start gap-1.5">
                                    <CheckCircle2
                                      size={12}
                                      className="mt-0.5 shrink-0 text-[var(--color-text-3)]"
                                      aria-hidden="true"
                                    />
                                    <span>{criterion}</span>
                                  </li>
                                ))}
                              </ul>
                            </div>
                          )}

                          {selectedObjective.dependsOn.length > 0 && (
                            <div>
                              <span className="text-xs font-medium text-[var(--color-text-2)]">
                                Runs after
                              </span>
                              <div className="mt-1 flex flex-wrap gap-1.5">
                                {selectedObjective.dependsOn.map((depId) => {
                                  const dep = mission.objectives.find((o) => o.id === depId);
                                  const depLabel = dep?.title ?? depId;
                                  const met = dep?.state === 'succeeded';
                                  return (
                                    <TapButton
                                      key={depId}
                                      type="button"
                                      size="small"
                                      onClick={() => setSelectedObjectiveId(depId)}
                                    >
                                      <StatusIndicatorDot tone={met ? 'success' : 'warning'} />
                                      <span className="truncate max-w-[190px]">{depLabel}</span>
                                    </TapButton>
                                  );
                                })}
                              </div>
                            </div>
                          )}

                          <div className="pt-1 flex flex-wrap gap-2">
                            {ws.runtimeTarget === 'local' && (
                              <TapButton
                                type="button"
                                size="small"
                                variant="primary"
                                onClick={() => {
                                  ws.compileObjectivePlan(mission, selectedObjective.id);
                                }}
                              >
                                <Cpu size={12} aria-hidden="true" />
                                <span>Plan strategy & reserve budget</span>
                              </TapButton>
                            )}
                            {activeCompiled && (
                              <TapButton
                                type="button"
                                size="small"
                                onClick={() => setSubView('cognition')}
                              >
                                <span>View {TOPOLOGY_LABELS[activeCompiled.plan.topology]}</span>
                              </TapButton>
                            )}
                          </div>

                          {ws.runtimeTarget === 'server' && (
                            <div className={`${styles.insetPanel} flex flex-col gap-2`}>
                              <span className="text-xs font-medium text-[var(--color-text-1)]">
                                Run step on server
                              </span>
                              {readyObjectiveIds.includes(selectedObjective.id) &&
                              (mission.status === 'ready' || mission.status === 'running') ? (
                                <>
                                  <label className={styles.fieldLabel}>
                                    Output file path (optional)
                                    <input
                                      className={styles.field}
                                      value={deliverablePath}
                                      onChange={(e) => setDeliverablePath(e.target.value)}
                                    />
                                  </label>
                                  <label className={styles.fieldLabel}>
                                    Output file content (optional)
                                    <textarea
                                      className={styles.textarea}
                                      style={{ minHeight: '56px' }}
                                      value={deliverableContent}
                                      onChange={(e) => setDeliverableContent(e.target.value)}
                                      placeholder="Optional deliverable text for this run…"
                                    />
                                  </label>
                                  <TapButton
                                    type="button"
                                    size="small"
                                    variant="primary"
                                    disabled={ws.busy}
                                    onClick={() => void handleDispatchObjective()}
                                  >
                                    <Play size={12} aria-hidden="true" />
                                    <span>Run this step</span>
                                  </TapButton>
                                </>
                              ) : (
                                <p className="text-xs text-[var(--color-text-3)]">
                                  This step can run once the mission is approved and earlier steps
                                  finish.
                                </p>
                              )}
                            </div>
                          )}

                          {(() => {
                            const objRuns = ws.selectedMissionRuns.filter(
                              (r) => r.objectiveId === selectedObjective.id,
                            );
                            if (objRuns.length === 0) return null;
                            return (
                              <div>
                                <span className="text-xs font-medium text-[var(--color-text-2)]">
                                  Recent runs
                                </span>
                                <div className="mt-1 flex flex-col gap-1">
                                  {objRuns.map((run) => (
                                    <div key={run.runId} className={styles.kvRow}>
                                      <span className={styles.mono}>
                                        {run.runtime} · {run.runId}
                                      </span>
                                      <span className={`${styles.mono} text-[var(--color-text-3)]`}>
                                        {formatRelativeTime(run.startedAt)}
                                      </span>
                                    </div>
                                  ))}
                                </div>
                              </div>
                            );
                          })()}
                                </>
                              )}
                            </motion.div>
                          </AnimatePresence>
                        </aside>
                      </div>
                    )}

                    {subView === 'evidence' && evidenceGate && (
                      <div className="flex flex-col gap-5">
                    <div
                      className={`${styles.callout} ${evidenceGate.ok ? styles.calloutInfo : ''}`}
                    >
                      {evidenceGate.ok ? (
                        <ShieldCheck size={16} className={styles.toneSuccess} aria-hidden="true" />
                      ) : (
                        <AlertTriangle size={16} className={styles.toneWarning} aria-hidden="true" />
                      )}
                      <div className="flex flex-col gap-1">
                        <p className="font-medium text-[var(--color-text-1)]">
                          {evidenceGate.ok
                            ? 'All required checks passed — this mission is verified.'
                            : 'Waiting for proof — mission cannot finish until all required checks pass.'}
                        </p>
                        {evidenceGate.reasons.length > 0 && (
                          <p className="text-xs text-[var(--color-text-2)]">
                            {evidenceGate.reasons.join(' · ')}
                          </p>
                        )}
                      </div>
                    </div>

                    <section className={styles.surface}>
                      <h3 className="text-sm font-semibold text-[var(--color-text-1)]">
                        Completion checklist
                      </h3>
                      <div className={`${styles.tableWrap} mt-3`}>
                        <table className={styles.table}>
                          <thead>
                            <tr>
                              <th>Requirement</th>
                              <th>Type</th>
                              <th>Proof needed</th>
                              <th>Status</th>
                            </tr>
                          </thead>
                          <tbody>
                            {mission.outcome.successConditions.map((cond) => {
                              const missing = evidenceGate.missing.includes(cond.id);
                              return (
                                <tr key={cond.id}>
                                  <td>
                                    <div className="font-medium">{cond.description}</div>
                                    <div className={`${styles.mono} text-[var(--color-text-3)]`}>
                                      {cond.id}
                                    </div>
                                  </td>
                                  <td className={styles.mono}>{formatEnumLabel(cond.kind)}</td>
                                  <td className={styles.mono}>{formatEvidenceLabel(cond.minimumEvidence)}</td>
                                  <td className={missing ? styles.toneWarning : styles.toneSuccess}>
                                    {missing ? 'Still needed' : 'Passed'}
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    </section>

                    <section className={styles.surface}>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <h3 className="text-sm font-semibold text-[var(--color-text-1)]">
                          Recorded checks & proof
                        </h3>
                        <div className="flex gap-1">
                          {(['all', 'pass', 'fail', 'unknown'] as const).map((key) => (
                            <TapButton
                              key={key}
                              type="button"
                              size="small"
                              variant={evidenceFilter === key ? 'primary' : 'ghost'}
                              onClick={() => setEvidenceFilter(key)}
                            >
                              {key}
                            </TapButton>
                          ))}
                        </div>
                      </div>

                      {filteredEvidence.length === 0 ? (
                        <div className={`${styles.emptyState} mt-3`}>
                          <p className={styles.emptyTitle}>No checks recorded yet</p>
                          <p className={styles.emptyBody}>
                            Test results, file hashes, and runtime checks appear here automatically
                            as steps run.
                          </p>
                        </div>
                      ) : (
                        <div className={`${styles.tableWrap} mt-3`}>
                          <table className={styles.table}>
                            <thead>
                              <tr>
                                <th>Check / Trust</th>
                                <th>Proof level</th>
                                <th>Result</th>
                                <th>Expected → Actual</th>
                                <th>Source</th>
                              </tr>
                            </thead>
                            <tbody>
                              {filteredEvidence.map((rec: EvidenceRecord) => (
                                <tr key={rec.id}>
                                  <td>
                                    <div className="font-medium">{rec.kind}</div>
                                    <div
                                      className={`${styles.mono} ${
                                        rec.trust === 'trusted' ? styles.toneSuccess : styles.toneWarning
                                      }`}
                                    >
                                      {rec.trust} · {rec.method}
                                    </div>
                                  </td>
                                  <td className={styles.mono}>{formatEvidenceLabel(rec.strength)}</td>
                                  <td
                                    className={`${styles.mono} ${
                                      rec.result === 'pass'
                                        ? styles.toneSuccess
                                        : rec.result === 'fail'
                                          ? styles.toneError
                                          : styles.toneWarning
                                    }`}
                                  >
                                    {rec.result}
                                  </td>
                                  <td className="max-w-[320px]">
                                    <div className="text-xs text-[var(--color-text-3)] truncate">
                                      {rec.expected}
                                    </div>
                                    <div className="text-xs text-[var(--color-text-1)] truncate">
                                      {rec.observed}
                                    </div>
                                  </td>
                                  <td>
                                    {ws.runtimeTarget === 'local' ? (
                                      <TapButton
                                        type="button"
                                        size="small"
                                        variant={lineageRootId === rec.id ? 'primary' : 'ghost'}
                                        onClick={() =>
                                          setLineageRootId((cur) => (cur === rec.id ? null : rec.id))
                                        }
                                      >
                                        <span>
                                          {rec.derivedFrom.length > 0
                                            ? `${rec.derivedFrom.length} source(s)`
                                            : 'Inspect'}
                                        </span>
                                      </TapButton>
                                    ) : (
                                      <span className={styles.mono}>
                                        {rec.derivedFrom.length} ref(s)
                                      </span>
                                    )}
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      )}

                      <AnimatePresence initial={false}>
                        {lineageChain.length > 0 && (
                          <motion.div
                            key={lineageRootId ?? 'lineage'}
                            className={`${styles.insetPanel} mt-3 flex flex-col gap-1.5`}
                            initial={isInstant ? false : { opacity: 0, y: 4 }}
                            animate={{ opacity: 1, y: 0 }}
                            exit={
                              isInstant
                                ? undefined
                                : {
                                    opacity: 0,
                                    y: -2,
                                    transition: { duration: swapExitSec, ease: profile.easeOut },
                                  }
                            }
                            transition={{ duration: swapEnterSec, ease: profile.easeOut }}
                          >
                            <span className="text-xs font-semibold text-[var(--color-text-1)]">
                              Proof chain ({lineageChain.length} record(s))
                            </span>
                            {lineageChain.map((item) => (
                              <div key={item.id} className={styles.kvRow}>
                                <span className={styles.mono}>
                                  {item.kind} ({item.trust}/{item.strength}) — {item.method}
                                </span>
                                <span className={styles.mono}>{item.result}</span>
                              </div>
                            ))}
                          </motion.div>
                        )}
                      </AnimatePresence>
                    </section>
                  </div>
                    )}

                    {subView === 'cognition' && (
                      <div className={styles.splitHalf}>
                    <section className={styles.surface}>
                      <div className={styles.sectionHeader}>
                        <div>
                          <h3 className="text-sm font-semibold text-[var(--color-text-1)]">
                            Execution strategy
                          </h3>
                          <p className={styles.sectionDesc}>
                            Automatically picks the safest way to tackle a step based on risk,
                            complexity, and available tools.
                          </p>
                        </div>
                        {selectedObjective && ws.runtimeTarget === 'local' && (
                          <TapButton
                            type="button"
                            size="small"
                            variant="primary"
                            onClick={() => ws.compileObjectivePlan(mission, selectedObjective.id)}
                          >
                            <Cpu size={12} aria-hidden="true" />
                            <span>
                              {activeCompiled ? 'Re-pick strategy' : 'Pick strategy'}
                            </span>
                          </TapButton>
                        )}
                      </div>

                      {!activeCompiled ? (
                        <div className={`${styles.emptyState} mt-4`}>
                          <p className={styles.emptyTitle}>
                            No strategy picked for this step yet
                          </p>
                          <p className={styles.emptyBody}>
                            Select a step and click &ldquo;Pick strategy&rdquo; to see how
                            Intelligence OS plans to run it and reserve its token budget.
                          </p>
                        </div>
                      ) : (
                        <div className="mt-4 flex flex-col gap-4">
                          <div className={styles.insetPanel}>
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <span className="text-sm font-semibold text-[var(--color-text-1)]">
                                {TOPOLOGY_LABELS[activeCompiled.plan.topology]}
                              </span>
                              <span className={`${styles.mono} ${styles.toneBrand}`}>
                                confidence {Math.round(activeCompiled.plan.confidence * 100)}% · check:{' '}
                                {activeCompiled.plan.verification}
                              </span>
                            </div>
                            <p className="mt-1 text-xs text-[var(--color-text-2)]">
                              {activeCompiled.plan.reasons.join(' · ')}
                            </p>
                            <p className="mt-1.5 text-xs text-[var(--color-text-3)]">
                              Stops after {activeCompiled.plan.stopping.maxAttempts} attempts ·{' '}
                              {activeCompiled.reservationId ? `budget reserved (${activeCompiled.reservationId})` : 'no budget reserved'}
                            </p>
                          </div>

                          <div>
                            <span className="text-xs font-medium text-[var(--color-text-2)]">
                              Planned phases
                            </span>
                            <div className={`${styles.tableWrap} mt-1.5`}>
                              <table className={styles.table}>
                                <thead>
                                  <tr>
                                    <th>Phase</th>
                                    <th>Parallel</th>
                                    <th>Check</th>
                                  </tr>
                                </thead>
                                <tbody>
                                  {activeCompiled.plan.stages.map((stage) => (
                                    <tr key={stage.id}>
                                      <td className={styles.mono}>{stage.role}</td>
                                      <td className={styles.mono}>
                                        {stage.parallel ? 'yes' : 'no'}
                                      </td>
                                      <td className={styles.mono}>{stage.verification}</td>
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                            </div>
                          </div>

                          <div>
                            <span className="text-xs font-medium text-[var(--color-text-2)]">
                              Why this strategy was chosen
                            </span>
                            <div className="mt-2 grid gap-2 sm:grid-cols-2">
                              {Object.entries(activeCompiled.plan.signals).map(([key, val]) => (
                                <div key={key} className="flex flex-col gap-1">
                                  <div className="flex justify-between text-xs">
                                    <span className="text-[var(--color-text-2)]">
                                      {SIGNAL_LABELS[key] ?? key}
                                    </span>
                                    <span className={styles.mono}>{(val as number).toFixed(2)}</span>
                                  </div>
                                  <div className={styles.budgetTrack}>
                                    <div
                                      className={styles.budgetFill}
                                      style={{ width: `${Math.round((val as number) * 100)}%` }}
                                    />
                                  </div>
                                </div>
                              ))}
                            </div>
                          </div>
                        </div>
                      )}

                      <div className="mt-4">
                        <button
                          type="button"
                          className={`${styles.btn} ${styles.btnGhost} ${styles.btnSmall} ${styles.tTap}`}
                          aria-expanded={showTopologyCatalog}
                          onClick={() => setShowTopologyCatalog((v) => !v)}
                        >
                          <DisclosureChevron open={showTopologyCatalog} />
                          <span>Available strategies ({ws.os.topologies().length})</span>
                        </button>
                        <GridDisclosure open={showTopologyCatalog}>
                          <div className="mt-2 flex flex-col">
                            {ws.os.topologies().map((top) => (
                              <div key={top.kind} className={styles.kvRow}>
                                <span className="text-[var(--color-text-1)]">{top.label}</span>
                                <span className="text-xs text-[var(--color-text-3)] text-right max-w-[240px]">
                                  {top.description}
                                </span>
                              </div>
                            ))}
                          </div>
                        </GridDisclosure>
                      </div>
                    </section>

                    <section className={styles.surface}>
                      <h3 className="text-sm font-semibold text-[var(--color-text-1)]">
                        Budget & usage limits
                      </h3>
                      <p className={styles.sectionDesc}>
                        Hard caps on tokens, tool calls, time, and cost shared across the mission
                        and its steps.
                      </p>

                      {!budgetAllocation || budgetAllocation.scopes.length === 0 ? (
                        <div className={`${styles.emptyState} mt-4`}>
                          <p className={styles.emptyTitle}>No budget details loaded</p>
                          <p className={styles.emptyBody}>
                            Pick a strategy or switch to Browser (Local) to inspect mission limits.
                          </p>
                        </div>
                      ) : (
                        <div className="mt-4 flex flex-col gap-4">
                          {budgetAllocation.scopes.map((scope) => (
                            <div key={scope.id} className={styles.insetPanel}>
                              <div className="flex items-center justify-between gap-2 pb-2 border-b border-[var(--color-border-1)]">
                                <span className="text-xs font-semibold text-[var(--color-text-1)]">
                                  {scope.parentId === null ? 'Mission total budget' : scope.id}
                                </span>
                                <span className={styles.mono}>
                                  {scope.parentId ? `part of ${scope.parentId}` : 'total'}
                                </span>
                              </div>

                              <div className="mt-2 flex flex-col gap-2.5">
                                {BUDGET_DIMENSIONS.map((dim) => {
                                  const limit = scope.limit[dim];
                                  const consumed = scope.consumed[dim];
                                  const reserved = scope.reserved[dim];
                                  const avail = scope.available[dim];
                                  const ratio =
                                    limit > 0 ? Math.min(1, (consumed + reserved) / limit) : 0;

                                  return (
                                    <div key={dim} className="flex flex-col gap-1">
                                      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                                        <span className="text-[var(--color-text-2)]">
                                          {formatEnumLabel(dim)}
                                        </span>
                                        <span className={styles.mono}>
                                          {formatBudgetCompact(dim, consumed)} used ·{' '}
                                          {formatBudgetCompact(dim, reserved)} reserved ·{' '}
                                          {formatBudgetCompact(dim, avail)} left /{' '}
                                          {formatBudgetCompact(dim, limit)}
                                        </span>
                                      </div>
                                      <div className={styles.budgetTrack}>
                                        <div
                                          className={`${styles.budgetFill} ${
                                            ratio >= 0.9
                                              ? styles.budgetFillDanger
                                              : ratio >= 0.7
                                                ? styles.budgetFillWarn
                                                : ''
                                          }`.trim()}
                                          style={{ width: `${Math.round(ratio * 100)}%` }}
                                        />
                                      </div>
                                    </div>
                                  );
                                })}
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </section>
                  </div>
                    )}

                    {subView === 'timeline' && (
                      <section className={styles.surface}>
                        <h3 className="text-sm font-semibold text-[var(--color-text-1)]">
                          Activity & decision log
                        </h3>
                        <p className={styles.sectionDesc}>
                          Every plan change, approval, step update, and blocked action recorded in
                          order.
                        </p>

                        {timelineItems.length === 0 ? (
                          <div className={`${styles.emptyState} mt-4`}>
                            <p className={styles.emptyTitle}>No activity yet</p>
                          </div>
                        ) : (
                          <ul className="mt-4 flex flex-col">
                            {timelineItems.map((entry) => (
                              <li key={entry.id} className={styles.dividerRow}>
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                  <span className="text-xs font-semibold text-[var(--color-text-1)]">
                                    {entry.summary}
                                  </span>
                                  <span className={`${styles.mono} text-[var(--color-text-3)]`}>
                                    {entry.tag} · {formatRelativeTime(entry.at)}
                                  </span>
                                </div>
                                {entry.detail && (
                                  <p className="text-xs text-[var(--color-text-2)]">{entry.detail}</p>
                                )}
                              </li>
                            ))}
                          </ul>
                        )}
                      </section>
                    )}
                  </TabSlidePanel>
                </AnimatePresence>
              </div>
            </>
          )}
        </section>
      </div>
    </div>
  );
}
