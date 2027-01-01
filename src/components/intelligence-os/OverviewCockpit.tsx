import { useMemo, useState } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  GitBranch,
  Layers,
  Play,
  RefreshCw,
  ShieldAlert,
  Sparkles,
} from 'lucide-react';
import { useAppStore } from '../../store';
import { getAnimSpeedProfile } from '../../lib/motion';
import type { EffectKind, EvidenceStrength } from '../../intelligence-os/types';
import {
  compileDraftFromBrief,
  formatBudgetCompact,
  formatRelativeTime,
  missionStatusMeta,
  type IntelligencePerspectiveId,
} from './types';
import type { IntelligenceWorkspaceState } from './useIntelligenceWorkspace';
import {
  DisclosureChevron,
  GridDisclosure,
  RevealSection,
  RollingMetric,
  StatusIndicatorDot,
  TapButton,
  toneClass,
} from './MotionPrimitives';
import styles from './IntelligenceCommand.module.css';

interface OverviewCockpitProps {
  readonly ws: IntelligenceWorkspaceState;
  readonly onNavigate: (tab: IntelligencePerspectiveId) => void;
}

interface MissionStarter {
  readonly label: string;
  readonly title: string;
  readonly desiredOutcome: string;
  readonly objectiveLines: string;
  readonly maxEffect: EffectKind;
  readonly minimumEvidence: EvidenceStrength;
  readonly constraintsText: string;
}

const MISSION_STARTERS: readonly MissionStarter[] = [
  {
    label: 'Code audit & tests',
    title: 'Audit changes and verify tests',
    desiredOutcome: 'Review recent code changes, verify test coverage, and surface regressions before shipping.',
    objectiveLines: 'Scan modified files and dependencies\nRun automated test and type checks\nSummarize findings with proof',
    maxEffect: 'read_only',
    minimumEvidence: 'deterministic',
    constraintsText: 'Do not modify source files during the audit',
  },
  {
    label: 'Safe refactor',
    title: 'Refactor module safely',
    desiredOutcome: 'Clean up target module structure while keeping all public APIs and regression tests passing.',
    objectiveLines: 'Map callers and affected tests\nApply focused refactor\nVerify build and regression suite',
    maxEffect: 'idempotent_write',
    minimumEvidence: 'deterministic',
    constraintsText: 'Preserve existing public exports and types',
  },
  {
    label: 'Docs sync',
    title: 'Sync docs with code',
    desiredOutcome: 'Update documentation and examples so they accurately reflect the current codebase.',
    objectiveLines: 'Compare current APIs against docs\nUpdate outdated sections\nReview changes for clarity',
    maxEffect: 'idempotent_write',
    minimumEvidence: 'human',
    constraintsText: 'Keep edits scoped to documentation files only',
  },
];

export function OverviewCockpit({ ws, onNavigate }: OverviewCockpitProps): JSX.Element {
  const [title, setTitle] = useState('');
  const [desiredOutcome, setDesiredOutcome] = useState('');
  const [objectiveLines, setObjectiveLines] = useState('');
  const [approvalMode, setApprovalMode] = useState<'approval_required' | 'direct_ready'>('approval_required');
  const [maxEffect, setMaxEffect] = useState<EffectKind>('idempotent_write');
  const [minimumEvidence, setMinimumEvidence] = useState<EvidenceStrength>('deterministic');
  const [tokenLimit, setTokenLimit] = useState(120_000);
  const [toolCallLimit, setToolCallLimit] = useState(80);
  const [constraintsText, setConstraintsText] = useState('');
  const [showAdvancedGuardrails, setShowAdvancedGuardrails] = useState(false);
  const animSpeed = useAppStore((s) => s.animSpeed);
  const reduced = useReducedMotion();
  const profile = useMemo(() => getAnimSpeedProfile(animSpeed), [animSpeed]);
  const isInstant = Boolean(reduced) || animSpeed === 'instant';
  const swapSec = Math.max(0.1, (profile.enterMs / 1000) * 0.72);
  const exitSec = Math.max(0.065, (profile.exitMs / 1000) * 0.6);

  const activeMissions = ws.missions.filter(
    (m) => m.status === 'running' || m.status === 'ready' || m.status === 'waiting_external',
  );
  const completedMissions = ws.missions.filter((m) => m.status === 'completed');
  const totalObjectives = ws.missions.reduce((sum, m) => sum + m.objectives.length, 0);
  const succeededObjectives = ws.missions.reduce(
    (sum, m) => sum + m.objectives.filter((o) => o.state === 'succeeded').length,
    0,
  );
  const stalledObjectives = ws.missions.reduce(
    (sum, m) =>
      sum + m.objectives.filter((o) => o.state === 'blocked' || o.state === 'failed').length,
    0,
  );
  const totalRuns = ws.missions.reduce((sum, m) => sum + m.runIds.length, 0);
  const totalEvidence = ws.missions.reduce((sum, m) => sum + m.evidenceIds.length, 0);

  const applyStarter = (starter: MissionStarter): void => {
    setTitle(starter.title);
    setDesiredOutcome(starter.desiredOutcome);
    setObjectiveLines(starter.objectiveLines);
    setMaxEffect(starter.maxEffect);
    setMinimumEvidence(starter.minimumEvidence);
    setConstraintsText(starter.constraintsText);
  };

  const handleCompileMission = async (): Promise<void> => {
    if (!desiredOutcome.trim() && !title.trim()) return;
    const draft = compileDraftFromBrief({
      title,
      desiredOutcome,
      objectiveLines,
      approvalMode,
      maxEffect,
      minimumEvidence,
      tokenLimit,
      toolCallLimit,
      constraintsText,
    });
    const created = await ws.createMission(draft);
    if (created) {
      setTitle('');
      setDesiredOutcome('');
      setObjectiveLines('');
      setConstraintsText('');
    }
  };

  return (
    <div className={styles.stagePanel}>
      <RevealSection index={0}>
        <section aria-label="Status summary" className={styles.readoutStrip}>
          <div className={styles.readoutCell}>
            <span className={styles.readoutLabel}>Active missions</span>
            <div className={styles.readoutValue}>
              <RollingMetric value={activeMissions.length} />
              <span className={styles.readoutSub}>of {ws.missions.length} total</span>
            </div>
            <span className={styles.readoutSub}>
              {completedMissions.length} finished
            </span>
          </div>

          <div className={styles.readoutCell}>
            <span className={styles.readoutLabel}>Steps done</span>
            <div className={styles.readoutValue}>
              <RollingMetric value={succeededObjectives} />
              <span className={styles.readoutSub}>/ {totalObjectives}</span>
            </div>
            <span className={`${styles.readoutSub} ${stalledObjectives > 0 ? styles.toneError : ''}`}>
              {stalledObjectives > 0 ? `${stalledObjectives} paused or failed` : 'No blocked steps'}
            </span>
          </div>

          <div className={styles.readoutCell}>
            <span className={styles.readoutLabel}>Waiting on you</span>
            <div className={styles.readoutValue}>
              <RollingMetric value={ws.attentionQueue.length} />
            </div>
            <span className={styles.readoutSub}>
              {ws.attentionQueue.length === 0
                ? 'All caught up'
                : `${ws.attentionQueue.length} item(s) to review`}
            </span>
          </div>

          <div className={styles.readoutCell}>
            <span className={styles.readoutLabel}>Runs & checks</span>
            <div className={styles.readoutValue}>
              <RollingMetric value={totalRuns} />
              <span className={styles.readoutSub}>runs · {totalEvidence} proof</span>
            </div>
            <span className={styles.readoutSub}>
              {ws.hostInventory.tools.length} tools ready
            </span>
          </div>

          <div className={styles.readoutCell}>
            <span className={styles.readoutLabel}>Token budget</span>
            <div className={styles.readoutValue}>
              {ws.tokenUtilization.limit > 0
                ? formatBudgetCompact('tokens', ws.tokenUtilization.consumed)
                : '0'}
              <span className={styles.readoutSub}>
                / {formatBudgetCompact('tokens', ws.tokenUtilization.limit)}
              </span>
            </div>
            <span className={styles.readoutSub}>
              {ws.runtimeTarget === 'server'
                ? ws.serverOverview?.sandbox.isolated
                  ? 'Server sandbox isolated'
                  : 'Server sandbox (no OS lock)'
                : 'Tracked locally in browser'}
            </span>
          </div>
        </section>
      </RevealSection>

      <div className={styles.overviewSplit}>
        <div className="flex flex-col gap-5 min-w-0">
          <RevealSection index={1}>
            <section className={styles.surface} aria-labelledby="mission-intake-heading">
              <div className={styles.sectionHeader}>
                <div>
                  <h2 id="mission-intake-heading" className={styles.sectionTitle}>
                    Start a new mission
                  </h2>
                  <p className={styles.sectionDesc}>
                    Describe what you want done. Intelligence OS turns your goal into steps,
                    safety rules, and a token limit before anything runs.
                  </p>
                </div>
              </div>

              <div className="mt-3 flex flex-wrap items-center gap-1.5">
                <span className="text-xs text-[var(--color-text-3)] mr-1">Try an example:</span>
                {MISSION_STARTERS.map((starter) => (
                  <TapButton
                    key={starter.label}
                    type="button"
                    size="small"
                    variant="ghost"
                    onClick={() => applyStarter(starter)}
                  >
                    {starter.label}
                  </TapButton>
                ))}
              </div>

              <div className="mt-3 flex flex-col gap-3">
                <label className={styles.fieldLabel}>
                  What do you want to achieve?
                  <textarea
                    className={styles.textarea}
                    value={desiredOutcome}
                    onChange={(e) => setDesiredOutcome(e.target.value)}
                    placeholder="Example: Review my authentication changes, check for edge cases, and make sure all tests pass."
                  />
                </label>

                <div className="grid gap-3 sm:grid-cols-2">
                  <label className={styles.fieldLabel}>
                    Mission name (optional)
                    <input
                      className={styles.field}
                      value={title}
                      onChange={(e) => setTitle(e.target.value)}
                      placeholder="Auto-filled from your goal if blank"
                    />
                  </label>

                  <label className={styles.fieldLabel}>
                    Start mode
                    <select
                      className={styles.select}
                      value={approvalMode}
                      onChange={(e) =>
                        setApprovalMode(
                          e.target.value === 'direct_ready' ? 'direct_ready' : 'approval_required',
                        )
                      }
                    >
                      <option value="approval_required">
                        Ask for my approval first
                      </option>
                      <option value="direct_ready">
                        Start right away (no pause)
                      </option>
                    </select>
                  </label>
                </div>

                <label className={styles.fieldLabel}>
                  Steps (optional — one per line, runs in order)
                  <textarea
                    className={styles.textarea}
                    style={{ minHeight: '72px' }}
                    value={objectiveLines}
                    onChange={(e) => setObjectiveLines(e.target.value)}
                    placeholder={'Scan project files\nApply changes or run checks\nVerify results'}
                  />
                </label>

                <div className="grid gap-3 sm:grid-cols-2">
                  <label className={styles.fieldLabel}>
                    Changes allowed
                    <select
                      className={styles.select}
                      value={maxEffect}
                      onChange={(e) => setMaxEffect(e.target.value as EffectKind)}
                    >
                      <option value="read_only">Read-only — inspect without editing files</option>
                      <option value="idempotent_write">Safe edits — repeatable changes</option>
                      <option value="deduplicated_write">Tracked edits — avoids duplicates</option>
                      <option value="compensatable">Reversible edits — can roll back</option>
                    </select>
                  </label>

                  <label className={styles.fieldLabel}>
                    Proof required to finish
                    <select
                      className={styles.select}
                      value={minimumEvidence}
                      onChange={(e) => setMinimumEvidence(e.target.value as EvidenceStrength)}
                    >
                      <option value="observed">Activity trace (runtime log)</option>
                      <option value="deterministic">Automated checks (tests & hashes)</option>
                      <option value="independent">Independent check (external)</option>
                      <option value="human">Your sign-off (manual approval)</option>
                    </select>
                  </label>
                </div>

                <div>
                  <button
                    type="button"
                    className={`${styles.btn} ${styles.btnGhost} ${styles.btnSmall} ${styles.tTap}`}
                    aria-expanded={showAdvancedGuardrails}
                    onClick={() => setShowAdvancedGuardrails((v) => !v)}
                  >
                    <DisclosureChevron open={showAdvancedGuardrails} />
                    <span>Limits & rules</span>
                  </button>

                  <GridDisclosure open={showAdvancedGuardrails}>
                    <div className="pt-3 grid gap-3 sm:grid-cols-2">
                      <label className={styles.fieldLabel}>
                        Max tokens
                        <input
                          type="number"
                          min={10_000}
                          step={10_000}
                          className={styles.field}
                          value={tokenLimit}
                          onChange={(e) => setTokenLimit(Number(e.target.value) || 120_000)}
                        />
                      </label>

                      <label className={styles.fieldLabel}>
                        Max tool calls
                        <input
                          type="number"
                          min={5}
                          step={5}
                          className={styles.field}
                          value={toolCallLimit}
                          onChange={(e) => setToolCallLimit(Number(e.target.value) || 80)}
                        />
                      </label>

                      <label className={`${styles.fieldLabel} sm:col-span-2`}>
                        Rules to follow (one per line)
                        <textarea
                          className={styles.textarea}
                          style={{ minHeight: '56px' }}
                          value={constraintsText}
                          onChange={(e) => setConstraintsText(e.target.value)}
                          placeholder="Do not edit protected test suites"
                        />
                      </label>
                    </div>
                  </GridDisclosure>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                  <p className="text-xs text-[var(--color-text-3)]">
                    Chat can launch a mission on its own when you describe a persistent,
                    multi-objective outcome. Manual missions below stay fully under your control.
                    {approvalMode === 'approval_required'
                      ? ' Waits for your approval before running.'
                      : ' Ready to run immediately.'}
                  </p>
                  <TapButton
                    type="button"
                    variant="primary"
                    disabled={ws.busy || (!desiredOutcome.trim() && !title.trim())}
                    onClick={() => void handleCompileMission()}
                  >
                    <Sparkles size={14} aria-hidden="true" />
                    <span>Create mission</span>
                  </TapButton>
                </div>
              </div>
            </section>
          </RevealSection>

          <RevealSection index={2}>
            <section className={styles.surface} aria-labelledby="active-missions-heading">
              <div className={styles.sectionHeader}>
                <div>
                  <h2 id="active-missions-heading" className={styles.sectionTitle}>
                    Your missions
                  </h2>
                  <p className={styles.sectionDesc}>
                    A mission is marked done only after its steps and required checks pass.
                  </p>
                </div>
                <TapButton
                  type="button"
                  size="small"
                  onClick={() => onNavigate('missions')}
                >
                  <span>Open Missions</span>
                  <ArrowRight size={13} aria-hidden="true" />
                </TapButton>
              </div>

              {ws.missions.length === 0 ? (
                <div className={`${styles.emptyState} mt-4`}>
                  <p className={styles.emptyTitle}>No missions yet</p>
                  <p className={styles.emptyBody}>
                    Describe a goal above to build a step-by-step plan, set safety limits, and
                    track verified progress.
                  </p>
                </div>
              ) : (
                <div className="mt-4 flex flex-col">
                  {ws.missions.map((mission) => {
                    const meta = missionStatusMeta(mission.status);
                    const total = mission.objectives.length;
                    const doneCount = mission.objectives.filter((o) => o.state === 'succeeded').length;
                    const runningCount = mission.objectives.filter((o) => o.state === 'running').length;
                    const blockedCount = mission.objectives.filter(
                      (o) => o.state === 'blocked' || o.state === 'failed',
                    ).length;

                    return (
                      <button
                        key={mission.id}
                        type="button"
                        className={`${styles.rowButton} ${styles.dividerRow}`}
                        data-selected={ws.selectedMissionId === mission.id ? 'true' : 'false'}
                        onClick={() => {
                          ws.setSelectedMissionId(mission.id);
                          onNavigate('missions');
                        }}
                      >
                        <div className="flex w-full items-center justify-between gap-3">
                          <span className="flex items-center gap-2 font-medium text-sm text-[var(--color-text-1)] truncate">
                            <StatusIndicatorDot tone={meta.tone} pulse={meta.pulse} />
                            <span className="truncate">{mission.title}</span>
                          </span>
                          <span className={`shrink-0 text-xs font-medium ${toneClass(meta.tone)}`}>
                            {meta.label}
                          </span>
                        </div>

                        <p className="text-xs text-[var(--color-text-2)] line-clamp-1">
                          {mission.outcome.desiredOutcome}
                        </p>

                        <div className="mt-1 flex w-full flex-col gap-1.5">
                          {total > 0 && (
                            <div className={styles.segmentedProgress} aria-hidden="true">
                              {doneCount > 0 && (
                                <span
                                  className={styles.segSucceeded}
                                  style={{ width: `${(doneCount / total) * 100}%` }}
                                />
                              )}
                              {runningCount > 0 && (
                                <span
                                  className={styles.segRunning}
                                  style={{ width: `${(runningCount / total) * 100}%` }}
                                />
                              )}
                              {blockedCount > 0 && (
                                <span
                                  className={styles.segBlocked}
                                  style={{ width: `${(blockedCount / total) * 100}%` }}
                                />
                              )}
                            </div>
                          )}

                          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--color-text-3)]">
                            <span className={styles.tabular}>
                              {doneCount}/{total} steps done · Plan v{mission.planVersion} ·{' '}
                              {mission.runIds.length} run(s)
                            </span>
                            <span className={styles.mono}>
                              {formatRelativeTime(mission.updatedAt)}
                            </span>
                          </div>
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </section>
          </RevealSection>
        </div>

        <div className="flex flex-col gap-5 min-w-0">
          <RevealSection index={2}>
            <section className={styles.surface} aria-labelledby="attention-queue-heading">
              <div className={styles.sectionHeader}>
                <div>
                  <h2 id="attention-queue-heading" className={styles.sectionTitle}>
                    Needs your attention
                  </h2>
                  <p className={styles.sectionDesc}>
                    Sorted by urgency: unconfirmed runs, approvals, blocked steps, and watcher alerts.
                  </p>
                </div>
              </div>

              {ws.attentionQueue.length === 0 ? (
                <div className={`${styles.insetPanel} mt-4 flex items-center gap-3`}>
                  <CheckCircle2 size={16} className={styles.toneSuccess} aria-hidden="true" />
                  <p className="text-xs text-[var(--color-text-2)]">
                    Nothing is waiting on you right now — no pending approvals, failed steps, or
                    urgent alerts.
                  </p>
                </div>
              ) : (
                <ul className="mt-4 flex flex-col">
                  {ws.attentionQueue.map((item) => {
                    const tone =
                      item.severity === 'critical'
                        ? 'error'
                        : item.severity === 'high'
                          ? 'warning'
                          : 'brand';
                    return (
                      <li key={item.id} className={styles.dividerRow}>
                        <div className="flex items-start justify-between gap-2">
                          <span className="flex items-center gap-2 text-xs font-semibold text-[var(--color-text-1)]">
                            {item.severity === 'critical' ? (
                              <ShieldAlert size={14} className={styles.toneError} aria-hidden="true" />
                            ) : (
                              <AlertTriangle size={14} className={toneClass(tone)} aria-hidden="true" />
                            )}
                            <span>{item.title}</span>
                          </span>
                          <span className={`shrink-0 ${styles.mono} ${toneClass(tone)}`}>
                            {item.severity}
                          </span>
                        </div>

                        <p className="text-xs text-[var(--color-text-2)]">{item.detail}</p>

                        <div className="flex flex-wrap items-center gap-2 pt-1">
                          {item.kind === 'approval' &&
                            item.missionId &&
                            item.approvalKey &&
                            ws.runtimeTarget === 'local' && (
                              <TapButton
                                type="button"
                                variant="primary"
                                size="small"
                                onClick={() =>
                                  ws.approveMission(item.missionId!, item.approvalKey!)
                                }
                              >
                                <Play size={12} aria-hidden="true" />
                                <span>Approve</span>
                              </TapButton>
                            )}
                          <TapButton
                            type="button"
                            size="small"
                            onClick={() => {
                              if (item.missionId) ws.setSelectedMissionId(item.missionId);
                              onNavigate(item.targetTab);
                            }}
                          >
                            <span>Inspect</span>
                            <ArrowRight size={12} aria-hidden="true" />
                          </TapButton>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
          </RevealSection>

          <RevealSection index={3}>
            <section className={styles.surfaceMuted} aria-labelledby="runtime-surface-heading">
              <div className={styles.sectionHeader}>
                <div>
                  <h2 id="runtime-surface-heading" className={styles.sectionTitle}>
                    Where tasks run & save
                  </h2>
                  <p className={styles.sectionDesc}>
                    {ws.runtimeTarget === 'server'
                      ? 'Connected to the AP-Chat server runner for background task execution.'
                      : 'Running locally in your browser. Great for planning steps, scanning files, and testing checks offline.'}
                  </p>
                </div>
                {ws.runtimeTarget === 'server' && (
                  <div className="flex gap-2">
                    <TapButton
                      type="button"
                      size="small"
                      disabled={ws.busy}
                      onClick={() => void ws.reconcileServer()}
                    >
                      <RefreshCw size={12} aria-hidden="true" />
                      <span>Check runs</span>
                    </TapButton>
                  </div>
                )}
              </div>

              <AnimatePresence mode="wait" initial={false}>
                {ws.runtimeTarget === 'server' && ws.serverError ? (
                  <motion.div
                    key="server-error"
                    className={`${styles.callout} ${styles.calloutError} mt-3`}
                    initial={isInstant ? false : { opacity: 0, y: 4 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={
                      isInstant
                        ? undefined
                        : { opacity: 0, y: -2, transition: { duration: exitSec, ease: profile.easeOut } }
                    }
                    transition={{ duration: swapSec, ease: profile.easeOut }}
                  >
                    <AlertTriangle size={16} className={styles.toneError} aria-hidden="true" />
                    <div className="flex flex-col gap-1">
                      <p className="font-medium text-[var(--color-text-1)]">
                        Server runner unreachable: {ws.serverError}
                      </p>
                      <p>
                        Switch to Browser (Local) above to keep planning offline, or start the AP-Chat
                        server to run tasks on the backend.
                      </p>
                    </div>
                  </motion.div>
                ) : (
                  <motion.div
                    key={`runtime-${ws.runtimeTarget}`}
                    className="mt-3 flex flex-col"
                    initial={isInstant ? false : { opacity: 0, y: 4 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={
                      isInstant
                        ? undefined
                        : { opacity: 0, y: -2, transition: { duration: exitSec, ease: profile.easeOut } }
                    }
                    transition={{ duration: swapSec, ease: profile.easeOut }}
                  >
                    <div className={styles.kvRow}>
                      <span className="text-[var(--color-text-2)]">Saved in</span>
                      <span className={styles.mono}>
                        {ws.runtimeTarget === 'server' ? 'Server storage' : 'Browser localStorage'}
                      </span>
                    </div>
                    <div className={styles.kvRow}>
                      <span className="text-[var(--color-text-2)]">Code sandbox</span>
                      <span
                        className={`${styles.mono} ${
                          ws.runtimeTarget === 'server' && ws.serverOverview?.sandbox.isolated
                            ? styles.toneSuccess
                            : styles.toneWarning
                        }`}
                      >
                        {ws.runtimeTarget === 'server'
                          ? ws.serverOverview?.sandbox.isolated
                            ? 'Isolated'
                            : 'Not OS-locked'
                          : 'Unavailable in browser'}
                      </span>
                    </div>
                    <div className={styles.kvRow}>
                      <span className="text-[var(--color-text-2)]">Workspace scans</span>
                      <span className={styles.mono}>{ws.environments.length}</span>
                    </div>
                    <div className={styles.kvRow}>
                      <span className="text-[var(--color-text-2)]">Project watchers</span>
                      <span className={styles.mono}>
                        {ws.stewards.filter((s) => s.enabled).length} / {ws.stewards.length}
                      </span>
                    </div>
                  </motion.div>
                )}
              </AnimatePresence>
            </section>
          </RevealSection>
        </div>
      </div>

      <RevealSection index={4}>
        <section className={styles.band} aria-labelledby="lifecycle-strip-heading">
          <div className={styles.sectionHeader}>
            <div>
              <h2 id="lifecycle-strip-heading" className={styles.sectionTitle}>
                How Intelligence OS works
              </h2>
              <p className={styles.sectionDesc}>
                Everything stays connected under one mission list, one shared budget, and clear
                verification rules.
              </p>
            </div>
          </div>

          <div className={styles.lifecycleStrip}>
            <button
              type="button"
              className={styles.lifecycleStage}
              onClick={() => onNavigate('missions')}
            >
              <span className={styles.lifecycleStepNum}>01 · PLAN & CHECK</span>
              <span className="flex items-center gap-1.5 text-xs font-semibold text-[var(--color-text-1)]">
                <GitBranch size={13} aria-hidden="true" />
                <span>Missions & Proof</span>
              </span>
              <span className={styles.lifecycleMeta}>
                {ws.missions.length} mission(s) · step graph, budgets, and proof checks
              </span>
            </button>

            <button
              type="button"
              className={styles.lifecycleStage}
              onClick={() => onNavigate('environment')}
            >
              <span className={styles.lifecycleStepNum}>02 · WATCH FILES</span>
              <span className="flex items-center gap-1.5 text-xs font-semibold text-[var(--color-text-1)]">
                <Layers size={13} aria-hidden="true" />
                <span>Workspace & Watchers</span>
              </span>
              <span className={styles.lifecycleMeta}>
                {ws.environments.length} scan(s) · {ws.findings.length} alert(s) · dependency map
              </span>
            </button>

            <button
              type="button"
              className={styles.lifecycleStage}
              onClick={() => onNavigate('capabilities')}
            >
              <span className={styles.lifecycleStepNum}>03 · ADD SKILLS</span>
              <span className="flex items-center gap-1.5 text-xs font-semibold text-[var(--color-text-1)]">
                <Sparkles size={13} aria-hidden="true" />
                <span>Tools & Safety Checks</span>
              </span>
              <span className={styles.lifecycleMeta}>
                {ws.hostInventory.tools.length} ready tools · {ws.capabilities.length} custom tool(s)
              </span>
            </button>

            <button
              type="button"
              className={styles.lifecycleStage}
              onClick={() => onNavigate('evolution')}
            >
              <span className={styles.lifecycleStepNum}>04 · LEARN SAFELY</span>
              <span className="flex items-center gap-1.5 text-xs font-semibold text-[var(--color-text-1)]">
                <CheckCircle2 size={13} aria-hidden="true" />
                <span>Improvements & Memory</span>
              </span>
              <span className={styles.lifecycleMeta}>
                {ws.experiments.length} test(s) · {ws.procedures.length} saved workflow(s) ·{' '}
                {ws.episodes.length} run log(s)
              </span>
            </button>
          </div>
        </section>
      </RevealSection>
    </div>
  );
}
