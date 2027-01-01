import { useMemo, useState } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import { ArrowRight } from 'lucide-react';
import { useAppStore } from '../../store';
import { getAnimSpeedProfile } from '../../lib/motion';
import {
  APNI_ENGINES,
  type ApniObservatoryView,
  type ControlsSectionAnchor,
  type LearningLoopStageId,
  type ObservatoryLens,
} from './apni-types';
import { TapButton } from './MotionPrimitives';
import styles from './ApniObservatory.module.css';

interface LoopStage {
  readonly id: LearningLoopStageId;
  readonly label: string;
  readonly phaseLabel: string;
  readonly expertHook: string;
  readonly shortRole: string;
  readonly x: number;
  readonly y: number;
}

const STAGES: readonly LoopStage[] = [
  {
    id: 'observe',
    label: 'Observe',
    phaseLabel: 'Before reply',
    expertHook: 'beginTurn() · preferences & scope',
    shortRole: 'Notices rules you asked for directly as well as helpful habits in how you work.',
    x: 112,
    y: 112,
  },
  {
    id: 'interpret',
    label: 'Interpret',
    phaseLabel: 'Before reply',
    expertHook: 'beginTurn() · relationships & meta-controller',
    shortRole: 'Matches past experience and proven tool or model combinations to your current task.',
    x: 316,
    y: 112,
  },
  {
    id: 'adapt',
    label: 'Adapt',
    phaseLabel: 'Before reply',
    expertHook: 'beginTurn() · behaviour compiler',
    shortRole: 'Shapes tone, detail level, and tool choices before the assistant begins writing.',
    x: 520,
    y: 112,
  },
  {
    id: 'evaluate',
    label: 'Evaluate',
    phaseLabel: 'After reply',
    expertHook: 'completeTurn() · self-model & friction',
    shortRole: 'Checks whether the answer worked, tracks verification, and flags any friction.',
    x: 724,
    y: 112,
  },
  {
    id: 'consolidate',
    label: 'Consolidate',
    phaseLabel: 'After reply',
    expertHook: 'completeTurn() · plasticity & recipes',
    shortRole: 'Groups repeated patterns over several chats into suggested improvements.',
    x: 928,
    y: 112,
  },
];

function stageStatus(stage: LearningLoopStageId, view: ApniObservatoryView): {
  readonly state: 'active' | 'observing' | 'paused';
  readonly stateLabel: string;
  readonly metric: string;
} {
  const { mode, consent } = view.controls;
  if (mode === 'off') {
    return { state: 'paused', stateLabel: 'Paused', metric: 'using defaults' };
  }

  switch (stage) {
    case 'observe':
      return consent.preferenceLearning
        ? {
            state: 'active',
            stateLabel: 'Active',
            metric: `${view.overview.beliefs.total} saved`,
          }
        : {
            state: 'paused',
            stateLabel: 'Paused',
            metric: `${view.overview.beliefs.explicit} direct only`,
          };

    case 'interpret':
      return {
        state: mode === 'adaptive' ? 'active' : 'observing',
        stateLabel: mode === 'adaptive' ? 'Active' : 'Observing',
        metric: `${view.overview.relationships.active} active links`,
      };

    case 'adapt':
      return mode === 'adaptive'
        ? {
            state: 'active',
            stateLabel: 'Applying',
            metric: view.latest
              ? `${view.latest.decisions.filter((d) => d.tier !== 'default').length} rules active`
              : 'ready for chat',
          }
        : {
            state: 'observing',
            stateLabel: mode === 'advisory' ? 'Suggesting' : 'Direct only',
            metric: `${view.overview.policies} snapshots`,
          };

    case 'evaluate':
      return consent.executionLearning
        ? {
            state: 'active',
            stateLabel: 'Tracking',
            metric: `${view.overview.competenceCells} records`,
          }
        : {
            state: 'paused',
            stateLabel: 'Paused',
            metric: 'tracking off',
          };

    case 'consolidate':
      return consent.consolidation
        ? {
            state: view.episodesSinceConsolidation > 0 ? 'active' : 'observing',
            stateLabel: 'Batched',
            metric: `${view.episodesSinceConsolidation} of ${view.learningPolicy.consolidationWindow} chats`,
          }
        : {
            state: 'paused',
            stateLabel: 'Paused',
            metric: `${view.overview.proposals.candidate} pending`,
          };
  }
}

export function LearningLoopViz({
  view,
  onNavigateLens,
}: {
  readonly view: ApniObservatoryView;
  readonly onNavigateLens: (lens: ObservatoryLens, anchor?: ControlsSectionAnchor) => void;
}): JSX.Element {
  const [selectedStage, setSelectedStage] = useState<LearningLoopStageId>('observe');
  const reduced = Boolean(useReducedMotion());
  const animSpeed = useAppStore((s) => s.animSpeed);
  const profile = useMemo(() => getAnimSpeedProfile(animSpeed), [animSpeed]);
  const isInstant = reduced || animSpeed === 'instant';

  const stageInfo = useMemo(() => {
    return STAGES.map((stage) => ({
      ...stage,
      status: stageStatus(stage.id, view),
      engines: APNI_ENGINES.filter((eng) => eng.stage === stage.id),
    }));
  }, [view]);

  const activeStage = stageInfo.find((item) => item.id === selectedStage) ?? stageInfo[0];
  const consolidationPct = Math.min(
    100,
    Math.round(
      (view.episodesSinceConsolidation / Math.max(1, view.learningPolicy.consolidationWindow)) * 100,
    ),
  );

  return (
    <div className={styles.vizCanvasWrap}>
      <div className={styles.vizToolbar}>
        <div>
          <h3 className={styles.sectionTitle}>How APNI-X Learns</h3>
          <p className={styles.sectionDesc}>
            Every chat passes through five steps — first preparing the reply, then learning from how it went. Select any step to inspect what it does.
          </p>
        </div>
        <div className={styles.inlineMeta}>
          <span className={styles.monoTag}>
            Review batch {view.episodesSinceConsolidation}/{view.learningPolicy.consolidationWindow}
          </span>
          <span aria-hidden="true">·</span>
          <span className={styles.monoTag}>
            {view.controls.mode === 'adaptive' ? 'Applying learned rules' : `${view.controls.mode} mode`}
          </span>
        </div>
      </div>

      <div className="p-4">
        <div className={styles.vizDesktop}>
          <svg
            viewBox="0 0 1040 232"
            className="w-full h-auto"
            role="img"
            aria-label="APNI-X five-stage adaptive learning loop connecting all eight engines"
          >
            <defs>
              <marker
                id="apni-loop-arrow"
                viewBox="0 0 10 10"
                refX="8"
                refY="5"
                markerWidth="6"
                markerHeight="6"
                orient="auto-start-reverse"
              >
                <path d="M 1 2 L 8 5 L 1 8 z" fill="var(--color-border-3)" />
              </marker>
              <marker
                id="apni-loop-arrow-active"
                viewBox="0 0 10 10"
                refX="8"
                refY="5"
                markerWidth="6"
                markerHeight="6"
                orient="auto-start-reverse"
              >
                <path d="M 1 2 L 8 5 L 1 8 z" fill="var(--color-brand)" />
              </marker>
            </defs>

            <rect
              x="24"
              y="18"
              width="584"
              height="172"
              rx="12"
              fill="color-mix(in srgb, var(--color-surface-2) 45%, transparent)"
              stroke="var(--color-border-2)"
              strokeDasharray="4 4"
            />
            <text
              x="40"
              y="38"
              fill="var(--color-text-2)"
              fontSize="11"
              fontFamily="var(--font-sans)"
              fontWeight="500"
            >
              Before each reply · Prepares rules
            </text>

            <rect
              x="626"
              y="18"
              width="390"
              height="172"
              rx="12"
              fill="color-mix(in srgb, var(--color-surface-2) 30%, transparent)"
              stroke="var(--color-border-2)"
              strokeDasharray="4 4"
            />
            <text
              x="642"
              y="38"
              fill="var(--color-text-2)"
              fontSize="11"
              fontFamily="var(--font-sans)"
              fontWeight="500"
            >
              After each reply · Learns from results
            </text>

            {stageInfo.slice(0, -1).map((stage, index) => {
              const next = stageInfo[index + 1];
              const linkActive = stage.status.state === 'active' && next.status.state !== 'paused';
              return (
                <line
                  key={`${stage.id}-${next.id}`}
                  className={styles.svgEdge}
                  x1={stage.x + 76}
                  y1={stage.y}
                  x2={next.x - 78}
                  y2={next.y}
                  stroke={linkActive ? 'var(--color-brand)' : 'var(--color-border-2)'}
                  strokeWidth={linkActive ? 1.75 : 1.25}
                  strokeOpacity={linkActive ? 0.9 : 0.75}
                  markerEnd={linkActive ? 'url(#apni-loop-arrow-active)' : 'url(#apni-loop-arrow)'}
                />
              );
            })}

            <path
              className={styles.svgEdge}
              d="M 928 160 C 928 214, 112 214, 112 162"
              fill="none"
              stroke={view.overview.episodes > 0 ? 'var(--color-brand)' : 'var(--color-border-2)'}
              strokeWidth="1.25"
              strokeDasharray="5 4"
              strokeOpacity={view.overview.episodes > 0 ? 0.75 : 0.6}
              markerEnd={view.overview.episodes > 0 ? 'url(#apni-loop-arrow-active)' : 'url(#apni-loop-arrow)'}
            />
            <text
              x="520"
              y="214"
              textAnchor="middle"
              fill="var(--color-text-2)"
              fontSize="11"
              fontFamily="var(--font-sans)"
            >
              Confirmed improvements guide future replies
            </text>

            {stageInfo.map((stage, idx) => {
              const selected = stage.id === selectedStage;
              const toneColor =
                stage.status.state === 'active'
                  ? 'var(--color-success)'
                  : stage.status.state === 'observing'
                    ? 'var(--color-brand)'
                    : 'var(--color-text-3)';

              return (
                <g
                  key={stage.id}
                  role="button"
                  tabIndex={0}
                  aria-pressed={selected}
                  aria-label={`${stage.label} stage: ${stage.status.stateLabel}, ${stage.status.metric}`}
                  className={styles.loopStageNode}
                  onClick={() => setSelectedStage(stage.id)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault();
                      setSelectedStage(stage.id);
                    }
                  }}
                >
                  <rect
                    className={styles.svgNodeRect}
                    x={stage.x - 74}
                    y={stage.y - 44}
                    width="148"
                    height="88"
                    rx="10"
                    fill={selected ? 'var(--color-surface-3)' : 'var(--color-surface-2)'}
                    stroke={selected ? 'var(--color-brand)' : 'var(--color-border-2)'}
                    strokeWidth={selected ? 1.5 : 1}
                  />
                  <circle cx={stage.x - 54} cy={stage.y - 22} r="3.5" fill={toneColor} />
                  <text
                    x={stage.x - 44}
                    y={stage.y - 18}
                    fill="var(--color-text-2)"
                    fontSize="10"
                    fontFamily="var(--font-mono)"
                  >
                    0{idx + 1} · {stage.status.stateLabel}
                  </text>
                  <text
                    x={stage.x - 58}
                    y={stage.y + 5}
                    fill="var(--color-text-1)"
                    fontSize="14"
                    fontWeight="600"
                    fontFamily="var(--font-sans)"
                  >
                    {stage.label}
                  </text>
                  <text
                    x={stage.x - 58}
                    y={stage.y + 26}
                    fill="var(--color-text-2)"
                    fontSize="11"
                    fontFamily="var(--font-sans)"
                  >
                    {stage.status.metric}
                  </text>
                </g>
              );
            })}
          </svg>
        </div>

        <div className={styles.vizMobile}>
          <div className={styles.mobileFlow} role="group" aria-label="Five-stage learning loop">
            {stageInfo.map((stage, idx) => {
              const selected = stage.id === selectedStage;
              const dotTone =
                stage.status.state === 'active'
                  ? styles.toneSuccess
                  : stage.status.state === 'observing'
                    ? styles.toneBrand
                    : styles.toneMuted;

              return (
                <button
                  key={stage.id}
                  type="button"
                  aria-pressed={selected}
                  className={styles.mobileStageCard}
                  onClick={() => setSelectedStage(stage.id)}
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className={`${styles.statusDot} ${dotTone}`} aria-hidden="true" />
                      <span className="font-mono text-[11px] text-[var(--color-text-3)]">
                        0{idx + 1} · {stage.phaseLabel}
                      </span>
                    </div>
                    <p className="mt-0.5 text-sm font-semibold text-[var(--color-text-1)]">
                      {stage.label}
                    </p>
                  </div>
                  <div className="text-right shrink-0">
                    <span className="block text-xs font-medium text-[var(--color-text-1)]">
                      {stage.status.stateLabel}
                    </span>
                    <span className="block text-[11px] text-[var(--color-text-2)]">
                      {stage.status.metric}
                    </span>
                  </div>
                </button>
              );
            })}
          </div>
        </div>

        <div className="mt-4 border-t border-[var(--color-border-1)] pt-4">
          <AnimatePresence mode="wait" initial={false}>
            <motion.div
              key={activeStage.id}
              className={styles.twoCol}
              initial={isInstant ? false : { opacity: 0, y: 4 }}
              animate={{ opacity: 1, y: 0 }}
              exit={
                isInstant
                  ? { opacity: 0, transition: { duration: 0 } }
                  : {
                      opacity: 0,
                      y: -2,
                      transition: {
                        duration: Math.max(0.08, profile.exitMs / 1000 * 0.8),
                        ease: profile.easeOut,
                      },
                    }
              }
              transition={{
                duration: isInstant ? 0 : Math.max(0.12, profile.enterMs / 1000 * 0.85),
                ease: profile.easeOut,
              }}
            >
              <div className="flex flex-col gap-2 min-w-0">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-sm font-semibold text-[var(--color-text-1)]">
                    {activeStage.label}
                  </span>
                  <span className={styles.monoTag}>
                    {activeStage.phaseLabel} · {activeStage.status.stateLabel}
                  </span>
                </div>
                <p className="text-xs leading-relaxed text-[var(--color-text-2)]">
                  {activeStage.shortRole}
                </p>
                <p className="font-mono text-[11px] text-[var(--color-text-3)]">
                  Runtime hook: {activeStage.expertHook}
                </p>
                <div className="mt-1">
                  <div className="mb-1 flex items-center justify-between gap-2 text-[11px] text-[var(--color-text-2)]">
                    <span>Progress toward next batch review</span>
                    <span className="font-mono tabular-nums">
                      {view.episodesSinceConsolidation} / {view.learningPolicy.consolidationWindow} chats
                    </span>
                  </div>
                  <div className={styles.progressTrack} aria-hidden="true">
                    <div className={styles.progressFill} style={{ width: `${consolidationPct}%` }} />
                  </div>
                </div>
              </div>

              <div className="flex flex-col gap-2 min-w-0">
                <span className="text-xs font-medium text-[var(--color-text-2)]">
                  Connected modules ({activeStage.engines.length})
                </span>
                <ul className="divide-y divide-[var(--color-border-1)] rounded-[var(--radius-md)] border border-[var(--color-border-1)] bg-[var(--color-surface-0)] px-3">
                  {activeStage.engines.map((engineItem) => (
                    <li key={engineItem.id} className="py-2.5 flex flex-col gap-1.5">
                      <div className="flex flex-wrap items-baseline justify-between gap-2">
                        <span className="text-xs font-semibold text-[var(--color-text-1)]">
                          {engineItem.index}. {engineItem.name}
                        </span>
                        <span className={styles.monoTag}>{engineItem.modulePath.replace('src/apni/', '')}</span>
                      </div>
                      <p className="text-[11px] leading-relaxed text-[var(--color-text-2)]">
                        {engineItem.responsibility}
                      </p>
                      <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                        <span className="text-[11px] text-[var(--color-text-3)]">
                          {engineItem.invariant}
                        </span>
                        <TapButton
                          type="button"
                          variant="ghost"
                          className="shrink-0"
                          onClick={() => onNavigateLens(engineItem.targetLens, engineItem.targetAnchor)}
                        >
                          <span>Open</span>
                          <ArrowRight size={12} aria-hidden="true" />
                        </TapButton>
                      </div>
                    </li>
                  ))}
                </ul>
              </div>
            </motion.div>
          </AnimatePresence>
        </div>
      </div>
    </div>
  );
}
