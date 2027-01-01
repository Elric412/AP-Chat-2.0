import { useEffect, useMemo, useState } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import {
  ArrowRight,
  Copy,
  Download,
  Plus,
  RotateCcw,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
} from 'lucide-react';
import { useAppStore } from '../../store';
import { getAnimSpeedProfile } from '../../lib/motion';
import type { ApniEngine } from '../../apni/engine';
import { STATIC_DEFAULTS } from '../../apni/compile';
import {
  DEFAULT_LEARNING_POLICY,
  FREE_TEXT_DIMENSIONS,
  PREFERENCE_DIMENSIONS,
  PREFERENCE_TIERS,
  PREFERENCE_VALUES,
  type ApniConsent,
  type ApniMode,
  type BehaviourPolicySnapshot,
  type PreferenceBelief,
  type PreferenceDimension,
  type PreferenceTier,
} from '../../apni/types';
import {
  APNI_ENGINES,
  MODE_DESCRIPTIONS,
  PREFERENCE_TOPIC_GROUPS,
  formatDateTime,
  formatDimensionLabel,
  humanizeToken,
  type ApniObservatoryView,
  type ControlsSectionAnchor,
  type ObservatoryLens,
} from './apni-types';
import {
  DisclosureChevron,
  GridDisclosure,
  ObservatoryReveal,
  SpringSwitch,
  SwapActionButton,
  TapButton,
} from './MotionPrimitives';
import styles from './ApniObservatory.module.css';

interface RulesAndControlsViewProps {
  readonly view: ApniObservatoryView;
  readonly engine: ApniEngine;
  readonly userId: string;
  readonly refresh: () => void;
  readonly onNotify: (message: string) => void;
  readonly onNavigateLens: (lens: ObservatoryLens, anchor?: ControlsSectionAnchor) => void;
  readonly focusAnchor?: ControlsSectionAnchor | null;
  readonly anchorNonce?: number;
}

const MODES: readonly ApniMode[] = ['off', 'shadow', 'advisory', 'adaptive'];

const SECTION_ANCHORS: readonly { readonly id: ControlsSectionAnchor; readonly label: string }[] = [
  { id: 'mode', label: 'Mode' },
  { id: 'preferences', label: 'Preferences' },
  { id: 'next-reply-rules', label: 'Reply Rules' },
  { id: 'privacy', label: 'Privacy' },
  { id: 'topics', label: 'Topics' },
  { id: 'guardrails', label: 'Guardrails' },
  { id: 'data', label: 'Data' },
];

const CONSENT_LABELS: Readonly<Record<keyof ApniConsent, { readonly title: string; readonly detail: string }>> = {
  preferenceLearning: {
    title: 'Style & preferences',
    detail: 'Remembers formatting and tone habits. Turning this off clears guessed habits immediately while keeping your direct rules.',
  },
  executionLearning: {
    title: 'Model & tool tracking',
    detail: 'Tracks which models and tools perform best. Turning this off clears learned tool links.',
  },
  productAdaptation: {
    title: 'Workspace workflow cues',
    detail: 'Learns how you move between Chat, Studio, and Tasks.',
  },
  crossSession: {
    title: 'Remember across sessions',
    detail: 'Keeps verified preferences between chats; switching off limits learning to the current session only.',
  },
  consolidation: {
    title: 'Automatic pattern reviews',
    detail: 'Groups completed chats in the background to draft helpful workflow ideas.',
  },
  proactive: {
    title: 'Helpful tips',
    detail: 'Lets APNI-X show an occasional high-value suggestion when warranted.',
  },
};

function tierToneClass(tier: PreferenceTier | string): string {
  switch (tier) {
    case 'explicit_instruction':
    case 'explicit_preference':
      return styles.toneSuccess;
    case 'project_constraint':
    case 'constraint':
      return styles.toneBrand;
    case 'validated_learned':
      return styles.toneWarning;
    default:
      return styles.toneMuted;
  }
}

function beliefScopeLabel(belief: PreferenceBelief): string {
  const parts: string[] = [belief.scope.taskType ?? 'global'];
  if (belief.scope.projectId) parts.push(belief.scope.projectId);
  if (belief.scope.interactionMode) parts.push(belief.scope.interactionMode);
  if (belief.scope.executionStage) parts.push(belief.scope.executionStage);
  return parts.join(' · ');
}

function engineCountLabel(engineId: string, view: ApniObservatoryView): string {
  switch (engineId) {
    case 'preferences':
      return `${view.overview.beliefs.active}/${view.overview.beliefs.total} saved`;
    case 'self-model':
      return `${view.overview.competenceCells} record(s)`;
    case 'context':
      return `${view.controls.disabledDimensions.length} ignored`;
    case 'relationships':
      return `${view.overview.relationships.active}/${view.overview.relationships.total} links`;
    case 'plasticity':
      return `${view.episodesSinceConsolidation}/${view.learningPolicy.consolidationWindow} queued`;
    case 'meta-controller':
      return `${view.meta.length} actions`;
    case 'compiler':
      return `${view.overview.policies} snapshot(s)`;
    case 'experience':
      return `${view.overview.episodes} chats · ${view.overview.recipes.total} workflows`;
    default:
      return '';
  }
}

function clampNumber(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

export function RulesAndControlsView({
  view,
  engine,
  userId,
  refresh,
  onNotify,
  onNavigateLens,
  focusAnchor = null,
  anchorNonce = 0,
}: RulesAndControlsViewProps): JSX.Element {
  const { intelligence, policies, latest } = view;
  const resolved = intelligence.resolved.resolved;
  const consent = view.controls.consent;

  // Preference add / edit / filter state
  const [addOpen, setAddOpen] = useState(false);
  const [newDimension, setNewDimension] = useState<PreferenceDimension>('detail_level');
  const [newValue, setNewValue] = useState<string>(PREFERENCE_VALUES.detail_level[1] ?? 'concise');
  const [newQuote, setNewQuote] = useState('');
  const [originFilter, setOriginFilter] = useState<'all' | 'explicit' | 'inferred'>('all');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editValue, setEditValue] = useState('');
  const [expandedHistoryId, setExpandedHistoryId] = useState<string | null>(null);

  // Reply rule snapshot inspector state
  const [selectedPolicyId, setSelectedPolicyId] = useState<string | null>(null);

  // Topic search state
  const [topicQuery, setTopicQuery] = useState('');

  // Guardrails & architecture progressive disclosure state
  const [tuningOpen, setTuningOpen] = useState(false);
  const [archOpen, setArchOpen] = useState(false);
  const [openEngineId, setOpenEngineId] = useState<string | null>(APNI_ENGINES[0].id);

  // Guardrail draft fields synced when policy changes or panel opens
  const [draftActivation, setDraftActivation] = useState(String(view.learningPolicy.activationSamples));
  const [draftConfidence, setDraftConfidence] = useState(String(Math.round(view.learningPolicy.runtimeConfidence * 100)));
  const [draftRelSamples, setDraftRelSamples] = useState(String(view.learningPolicy.relationshipSamples));
  const [draftDrift, setDraftDrift] = useState(String(view.learningPolicy.driftThreshold));
  const [draftWindow, setDraftWindow] = useState(String(view.learningPolicy.consolidationWindow));
  const [draftExploration, setDraftExploration] = useState(String(Math.round(view.learningPolicy.explorationRate * 100)));
  const [draftHalfLife, setDraftHalfLife] = useState(String(view.learningPolicy.beliefHalfLifeDays));

  // Two-step data reset confirmation
  const [confirmReset, setConfirmReset] = useState(false);
  const reduced = Boolean(useReducedMotion());
  const animSpeed = useAppStore((s) => s.animSpeed);
  const profile = useMemo(() => getAnimSpeedProfile(animSpeed), [animSpeed]);
  const isInstant = reduced || animSpeed === 'instant';

  useEffect(() => {
    setDraftActivation(String(view.learningPolicy.activationSamples));
    setDraftConfidence(String(Math.round(view.learningPolicy.runtimeConfidence * 100)));
    setDraftRelSamples(String(view.learningPolicy.relationshipSamples));
    setDraftDrift(String(view.learningPolicy.driftThreshold));
    setDraftWindow(String(view.learningPolicy.consolidationWindow));
    setDraftExploration(String(Math.round(view.learningPolicy.explorationRate * 100)));
    setDraftHalfLife(String(view.learningPolicy.beliefHalfLifeDays));
  }, [view.learningPolicy]);

  const scrollToAnchor = (anchor: ControlsSectionAnchor) => {
    const el = document.getElementById(`apni-section-${anchor}`);
    if (el && typeof el.scrollIntoView === 'function') {
      const reducedMotion =
        typeof window !== 'undefined' &&
        window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      el.scrollIntoView({ behavior: reducedMotion ? 'auto' : 'smooth', block: 'start' });
    }
  };

  useEffect(() => {
    if (!focusAnchor) return;
    const raf = window.requestAnimationFrame(() => scrollToAnchor(focusAnchor));
    return () => window.cancelAnimationFrame(raf);
  }, [focusAnchor, anchorNonce]);

  const filteredBeliefs = useMemo(() => {
    return intelligence.beliefs.filter((belief) => {
      if (originFilter === 'explicit') return belief.origin === 'explicit';
      if (originFilter === 'inferred') return belief.origin !== 'explicit';
      return true;
    });
  }, [intelligence.beliefs, originFilter]);

  const activePolicy: BehaviourPolicySnapshot | null = useMemo(() => {
    if (selectedPolicyId) {
      const found = policies.find((p) => p.id === selectedPolicyId);
      if (found) return found;
    }
    return latest ?? policies[0] ?? null;
  }, [policies, latest, selectedPolicyId]);

  const previousPolicy: BehaviourPolicySnapshot | null = useMemo(() => {
    if (!activePolicy) return null;
    if (activePolicy.parentPolicyId) {
      return policies.find((p) => p.id === activePolicy.parentPolicyId) ?? null;
    }
    const idx = policies.findIndex((p) => p.id === activePolicy.id);
    return idx >= 0 && idx + 1 < policies.length ? policies[idx + 1] : null;
  }, [activePolicy, policies]);

  const appliedDecisions = activePolicy
    ? activePolicy.decisions.filter((d) => d.tier !== 'default' && d.tier !== 'weak_inferred')
    : [];
  const heldOrDefaultDecisions = activePolicy
    ? activePolicy.decisions.filter((d) => d.tier === 'default' || d.tier === 'weak_inferred')
    : [];
  const directiveText = activePolicy ? engine.directiveFor(activePolicy) : '';
  const isLatestActive = activePolicy ? latest?.id === activePolicy.id && activePolicy.retractedAt === null : false;
  const prevDecisionMap = new Map((previousPolicy?.decisions ?? []).map((d) => [d.lever, d]));

  const filteredTopicGroups = useMemo(() => {
    const q = topicQuery.trim().toLowerCase();
    return PREFERENCE_TOPIC_GROUPS.map((group) => {
      const dimensions = q
        ? group.dimensions.filter(
            (dim) =>
              formatDimensionLabel(dim).toLowerCase().includes(q) ||
              dim.toLowerCase().includes(q) ||
              group.label.toLowerCase().includes(q),
          )
        : group.dimensions;
      return { ...group, dimensions };
    }).filter((group) => group.dimensions.length > 0);
  }, [topicQuery]);

  const handleDimensionChange = (dimension: PreferenceDimension) => {
    setNewDimension(dimension);
    if (FREE_TEXT_DIMENSIONS.has(dimension)) {
      setNewValue('');
    } else {
      const options = PREFERENCE_VALUES[dimension] ?? [];
      setNewValue(options[0] ?? '');
    }
  };

  return (
    <div className={styles.settingsFlow}>
      <nav className={styles.anchorStrip} aria-label="Jump to control section">
        {SECTION_ANCHORS.map((anchor) => (
          <button
            key={anchor.id}
            type="button"
            className={styles.anchorLink}
            onClick={() => scrollToAnchor(anchor.id)}
          >
            {anchor.label}
          </button>
        ))}
      </nav>

      <ObservatoryReveal index={0}>
        <section id="apni-section-mode" className={styles.bandSection}>
          <div className={styles.sectionHeader}>
            <div>
              <h2 className={styles.sectionTitle}>Learning Mode</h2>
              <p className={styles.sectionDesc}>
                Choose how actively APNI-X adapts to you. Changes take effect on your next message — active replies finish untouched.
              </p>
            </div>
            <span className={styles.sectionMeta}>
              active: {MODE_DESCRIPTIONS[view.controls.mode].label}
            </span>
          </div>

          <div className={styles.modeCardGrid} role="group" aria-label="APNI learning mode">
            {MODES.map((mode) => {
              const info = MODE_DESCRIPTIONS[mode];
              const selected = view.controls.mode === mode;
              return (
                <button
                  key={mode}
                  type="button"
                  aria-pressed={selected}
                  className={`${styles.modeCard} ${styles.tTap}`}
                  onClick={() => {
                    if (selected) return;
                    engine.setMode(mode, userId);
                    refresh();
                    onNotify(`Learning mode set to ${info.label}`);
                  }}
                >
                  <div className="flex w-full items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-[var(--color-text-1)]">{info.label}</span>
                    <span className={`font-mono text-[10px] ${selected ? styles.toneBrand : styles.toneMuted}`}>
                      {info.shortStatus}
                    </span>
                  </div>
                  <p className="text-xs leading-relaxed text-[var(--color-text-2)]">{info.summary}</p>
                </button>
              );
            })}
          </div>
        </section>
      </ObservatoryReveal>

      <ObservatoryReveal index={1}>
        <section id="apni-section-preferences" className={styles.bandSection}>
          <div className={styles.sectionHeader}>
            <div>
              <h2 className={styles.sectionTitle}>Rule Priority &amp; Active Preferences</h2>
              <p className={styles.sectionDesc}>
                Direct instructions always outrank habits APNI-X noticed. Unproven guesses wait until enough examples confirm them.
              </p>
            </div>
            <TapButton
              type="button"
              variant="primary"
              aria-expanded={addOpen}
              onClick={() => setAddOpen((prev) => !prev)}
            >
              <Plus size={13} aria-hidden="true" />
              <span>Set preference</span>
              <DisclosureChevron open={addOpen} />
            </TapButton>
          </div>

          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 border-y border-[var(--color-border-1)] py-2 text-[11px] text-[var(--color-text-3)]">
            {PREFERENCE_TIERS.map((tier, idx) => (
              <span key={tier} className="inline-flex items-center gap-2">
                <span className={tierToneClass(tier)}>
                  {idx + 1}. {humanizeToken(tier)}
                </span>
                {idx < PREFERENCE_TIERS.length - 1 && <span aria-hidden="true">›</span>}
              </span>
            ))}
          </div>

          <GridDisclosure open={addOpen}>
            <form
              className={`${styles.insetPanel} grid gap-3 sm:grid-cols-3`}
              onSubmit={(event) => {
                event.preventDefault();
                const trimmed = newValue.trim();
                if (!trimmed) return;
                engine.setExplicitPreference({
                  userId,
                  dimension: newDimension,
                  value: trimmed,
                  quote: newQuote.trim() || 'Set directly in APNI-X Rules & Controls',
                });
                setNewQuote('');
                setAddOpen(false);
                refresh();
                onNotify(`Saved preference: ${formatDimensionLabel(newDimension)} = ${trimmed}`);
              }}
            >
              <label className="flex flex-col gap-1 text-xs text-[var(--color-text-2)]">
                <span>Setting</span>
                <select
                  className={styles.field}
                  value={newDimension}
                  onChange={(event) => handleDimensionChange(event.target.value as PreferenceDimension)}
                >
                  {PREFERENCE_DIMENSIONS.map((dim) => (
                    <option key={dim} value={dim}>
                      {formatDimensionLabel(dim)}
                    </option>
                  ))}
                </select>
              </label>

              <label className="flex flex-col gap-1 text-xs text-[var(--color-text-2)]">
                <span>Preferred choice</span>
                {FREE_TEXT_DIMENSIONS.has(newDimension) ? (
                  <input
                    className={styles.field}
                    value={newValue}
                    placeholder="Enter convention or instruction"
                    onChange={(event) => setNewValue(event.target.value)}
                  />
                ) : (
                  <select
                    className={styles.field}
                    value={newValue}
                    onChange={(event) => setNewValue(event.target.value)}
                  >
                    {(PREFERENCE_VALUES[newDimension] ?? []).map((opt) => (
                      <option key={opt} value={opt}>
                        {opt}
                      </option>
                    ))}
                  </select>
                )}
              </label>

              <label className="flex flex-col gap-1 text-xs text-[var(--color-text-2)]">
                <span>Note (optional)</span>
                <input
                  className={styles.field}
                  value={newQuote}
                  placeholder="Why this rule applies"
                  onChange={(event) => setNewQuote(event.target.value)}
                />
              </label>

              <div className="sm:col-span-3 flex flex-wrap justify-end gap-2">
                <TapButton type="button" variant="ghost" onClick={() => setAddOpen(false)}>
                  Cancel
                </TapButton>
                <TapButton type="submit" variant="primary" disabled={!newValue.trim()}>
                  Save preference
                </TapButton>
              </div>
            </form>
          </GridDisclosure>

          {resolved.length === 0 ? (
            <div className={styles.emptyState}>
              <p className={styles.emptyTitle}>No active style rules yet</p>
              <p className={styles.emptyBody}>
                Ask for a style in chat (for example, “Keep answers brief”) or click “Set preference” above.
              </p>
            </div>
          ) : (
            <div className={styles.surface}>
              <div className={styles.metaTableDesktop}>
                <div className={styles.tableWrap}>
                  <table className={styles.table}>
                    <thead>
                      <tr>
                        <th>Setting</th>
                        <th>Active choice</th>
                        <th>Source level</th>
                        <th>Confidence</th>
                        <th>Applies to</th>
                        <th>Reason</th>
                      </tr>
                    </thead>
                    <tbody>
                      {resolved.map((item) => (
                        <tr key={item.dimension}>
                          <td className="text-xs font-medium">{formatDimensionLabel(item.dimension)}</td>
                          <td className="font-mono text-xs">{item.value}</td>
                          <td>
                            <span className={`text-[11px] ${tierToneClass(item.tier)}`}>
                              {humanizeToken(item.tier)}
                            </span>
                          </td>
                          <td className="font-mono tabular-nums">{Math.round(item.confidence * 100)}%</td>
                          <td className="text-[var(--color-text-2)]">{item.scopeMatch}</td>
                          <td className="text-[var(--color-text-2)] max-w-[34ch]">{item.why}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>

              <ul className={`${styles.metaMobileList} ${styles.rowList}`}>
                {resolved.map((item) => (
                  <li key={item.dimension} className={styles.rowItem}>
                    <div className="flex flex-wrap items-baseline justify-between gap-2 text-xs">
                      <span className="font-medium text-[var(--color-text-1)]">
                        {formatDimensionLabel(item.dimension)}
                      </span>
                      <span className="font-mono text-[var(--color-brand-text)]">{item.value}</span>
                    </div>
                    <p className="text-[11px] text-[var(--color-text-2)] tabular-nums">
                      <span className={tierToneClass(item.tier)}>{humanizeToken(item.tier)}</span> ·{' '}
                      {Math.round(item.confidence * 100)}% confident · {item.scopeMatch}
                    </p>
                    <p className="text-[11px] text-[var(--color-text-3)]">{item.why}</p>
                  </li>
                ))}
              </ul>
            </div>
          )}

          <div className={styles.surface}>
            <div className={styles.sectionHeader}>
              <div>
                <h3 className={styles.sectionTitle}>Saved Preferences &amp; Habits</h3>
                <p className={styles.sectionDesc}>
                  Inspect confidence, override any setting, or undo a change in one click.
                </p>
              </div>
              <div className={styles.filterGroup} role="group" aria-label="Filter preferences by origin">
                {(
                  [
                    { id: 'all', label: `All (${intelligence.beliefs.length})` },
                    {
                      id: 'explicit',
                      label: `You set (${intelligence.beliefs.filter((b) => b.origin === 'explicit').length})`,
                    },
                    {
                      id: 'inferred',
                      label: `Noticed (${intelligence.beliefs.filter((b) => b.origin !== 'explicit').length})`,
                    },
                  ] as const
                ).map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    aria-pressed={originFilter === item.id}
                    className={styles.filterBtn}
                    onClick={() => setOriginFilter(item.id)}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            </div>

            {filteredBeliefs.length === 0 ? (
              <p className="mt-4 text-xs text-[var(--color-text-2)]">
                No saved preferences match this filter yet.
              </p>
            ) : (
              <ul className={`${styles.rowList} mt-4`}>
                {filteredBeliefs.map((belief) => {
                  const isEditing = editingId === belief.id;
                  const historyOpen = expandedHistoryId === belief.id;
                  const pct = Math.round(belief.confidence * 100);
                  const statusTone =
                    belief.status === 'active'
                      ? styles.toneSuccess
                      : belief.status === 'disputed'
                        ? styles.toneWarning
                        : styles.toneMuted;

                  return (
                    <li key={belief.id} className={styles.rowItem}>
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-xs font-semibold text-[var(--color-text-1)]">
                              {formatDimensionLabel(belief.dimension)} = <span className="font-mono">{belief.value}</span>
                            </span>
                            <span className={styles.inlineMeta}>
                              <span className={belief.origin === 'explicit' ? styles.toneSuccess : styles.toneBrand}>
                                {belief.origin === 'explicit' ? 'you set' : 'noticed'}
                              </span>
                              <span>·</span>
                              <span className={statusTone}>{belief.status}</span>
                            </span>
                          </div>
                          <p className="mt-1 text-xs text-[var(--color-text-2)] tabular-nums">
                            {pct}% confident · {belief.sampleCount} example(s) · applies to {beliefScopeLabel(belief)}
                          </p>
                          <p className="mt-0.5 font-mono text-[10px] text-[var(--color-text-3)] tabular-nums">
                            Evidence balance: α {belief.alpha.toFixed(1)} / β {belief.beta.toFixed(1)} · rev {belief.revision}
                          </p>
                        </div>

                        <div className="w-28 shrink-0 pt-1">
                          <div className={styles.progressTrack} aria-label={`Confidence ${pct}%`}>
                            <div
                              className={styles.progressFill}
                              style={{ width: `${Math.max(4, pct)}%` }}
                            />
                          </div>
                        </div>
                      </div>

                      {belief.disputedBy.length > 0 && (
                        <p className="text-xs text-[var(--color-warning-text)]">
                          Conflicting examples seen: {belief.disputedBy.join(', ')}
                        </p>
                      )}

                      <div className="mt-1 flex flex-wrap items-center gap-2">
                        <TapButton
                          type="button"
                          onClick={() => {
                            if (isEditing) {
                              setEditingId(null);
                            } else {
                              setEditingId(belief.id);
                              setEditValue(belief.value);
                            }
                          }}
                        >
                          <SlidersHorizontal size={12} aria-hidden="true" />
                          <span>Edit</span>
                        </TapButton>
                        <TapButton
                          type="button"
                          onClick={() => {
                            engine.retractPreference(belief.id, userId, 'removed from Rules & Controls');
                            refresh();
                            onNotify(`Removed ${formatDimensionLabel(belief.dimension)}`);
                          }}
                        >
                          <Trash2 size={12} aria-hidden="true" />
                          <span>Remove</span>
                        </TapButton>
                        <TapButton
                          type="button"
                          disabled={belief.history.length < 2}
                          onClick={() => {
                            engine.rollbackBelief(belief.id, userId);
                            refresh();
                            onNotify(`Undid latest change to ${formatDimensionLabel(belief.dimension)}`);
                          }}
                        >
                          <RotateCcw size={12} aria-hidden="true" />
                          <span>Undo</span>
                        </TapButton>
                        {belief.history.length > 0 && (
                          <TapButton
                            type="button"
                            variant="ghost"
                            aria-expanded={historyOpen}
                            onClick={() => setExpandedHistoryId(historyOpen ? null : belief.id)}
                          >
                            <span>History ({belief.history.length})</span>
                            <DisclosureChevron open={historyOpen} />
                          </TapButton>
                        )}
                      </div>

                      <GridDisclosure open={isEditing}>
                        <form
                          className={`${styles.insetPanel} mt-2 flex flex-wrap items-end gap-2`}
                          onSubmit={(event) => {
                            event.preventDefault();
                            engine.correctPreference(belief.id, userId, editValue);
                            setEditingId(null);
                            refresh();
                            onNotify(`Updated ${formatDimensionLabel(belief.dimension)} to ${editValue}`);
                          }}
                        >
                          <label className="flex flex-col gap-1 text-[11px] text-[var(--color-text-2)] min-w-[200px] flex-1">
                            <span>New choice</span>
                            {FREE_TEXT_DIMENSIONS.has(belief.dimension) ? (
                              <input
                                className={styles.field}
                                value={editValue}
                                onChange={(event) => setEditValue(event.target.value)}
                              />
                            ) : (
                              <select
                                className={styles.field}
                                value={editValue}
                                onChange={(event) => setEditValue(event.target.value)}
                              >
                                {(PREFERENCE_VALUES[belief.dimension] ?? []).map((option) => (
                                  <option key={option} value={option}>
                                    {option}
                                  </option>
                                ))}
                              </select>
                            )}
                          </label>
                          <TapButton type="submit" variant="primary">
                            Save change
                          </TapButton>
                          <TapButton type="button" variant="ghost" onClick={() => setEditingId(null)}>
                            Cancel
                          </TapButton>
                        </form>
                      </GridDisclosure>

                      <GridDisclosure open={historyOpen}>
                        <div className={`${styles.insetPanel} mt-2 text-[11px]`}>
                          <ul className="space-y-1.5">
                            {belief.history
                              .toReversed()
                              .map((rev, idx) => (
                                <li key={`${rev.at}:${idx}`} className="flex flex-wrap items-baseline justify-between gap-2">
                                  <span className="font-mono text-[var(--color-text-1)]">
                                    {rev.value} ({Math.round(rev.confidence * 100)}%)
                                  </span>
                                  <span className="text-[var(--color-text-2)] flex-1 min-w-[180px]">{rev.reason}</span>
                                  <span className="font-mono text-[var(--color-text-3)] tabular-nums">
                                    {formatDateTime(rev.at)} · v{rev.policyVersion}
                                  </span>
                                </li>
                              ))}
                          </ul>
                        </div>
                      </GridDisclosure>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          {(intelligence.conflicts.length > 0 || intelligence.drift.length > 0) && (
            <div className={styles.splitHalf}>
              {intelligence.conflicts.length > 0 && (
                <div className={styles.surface}>
                  <h3 className={styles.sectionTitle}>Conflicting Preferences</h3>
                  <p className={styles.sectionDesc}>
                    When recent examples clash with older ones, both stay visible so you can pick the winner.
                  </p>
                  <ul className={`${styles.rowList} mt-3`}>
                    {intelligence.conflicts.map((conflict) => (
                      <li
                        key={`${conflict.dimension}:${conflict.values.join(',')}`}
                        className={styles.rowItem}
                      >
                        <p className="font-mono text-[11px] text-[var(--color-warning-text)]">
                          {formatDimensionLabel(conflict.dimension)}: {conflict.values.join(' vs ')}
                        </p>
                        <p className="text-xs text-[var(--color-text-2)]">{conflict.note}</p>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {intelligence.drift.length > 0 && (
                <div className={styles.surface}>
                  <h3 className={styles.sectionTitle}>Recent Style Shifts</h3>
                  <p className={styles.sectionDesc}>
                    Your recent choices differ from earlier habits.
                  </p>
                  <ul className={`${styles.rowList} mt-3`}>
                    {intelligence.drift.map((signal) => (
                      <li key={signal.beliefId} className={styles.rowItem}>
                        <p className="font-mono text-[11px] text-[var(--color-brand-text)]">
                          {formatDimensionLabel(signal.dimension)}: {signal.from} → {signal.to}
                        </p>
                        <p className="text-xs text-[var(--color-text-2)]">{signal.reason}</p>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}
        </section>
      </ObservatoryReveal>

      <ObservatoryReveal index={2}>
        <section id="apni-section-next-reply-rules" className={styles.bandSection}>
          {activePolicy === null ? (
            <>
              <div className={styles.sectionHeader}>
                <div>
                  <h2 className={styles.sectionTitle}>Next-Reply Rules</h2>
                  <p className={styles.sectionDesc}>
                    Locked snapshots built before each reply so you can inspect or roll back any rule set.
                  </p>
                </div>
              </div>
              <div className={styles.emptyState}>
                <p className={styles.emptyTitle}>No active reply rules yet</p>
                <p className={styles.emptyBody}>
                  APNI-X creates a fresh set of rules when you send a message in Chat, Agent, Research, or Swarm. Ongoing replies stay locked until finished — any changes take effect on your next message.
                </p>
              </div>
            </>
          ) : (
            <div className="flex flex-col gap-5">
              <div className={styles.sectionHeader}>
                <div>
                  <h2 className={styles.sectionTitle}>
                    Reply Rules v{activePolicy.version}
                    {activePolicy.retractedAt !== null ? ' (Removed)' : isLatestActive ? ' (Current)' : ''}
                  </h2>
                  <p className={styles.sectionDesc}>
                    Locked rule snapshot for {activePolicy.surface} ({humanizeToken(activePolicy.taskType)}) · {activePolicy.mode} mode · memory saving {activePolicy.constraints.memoryConsent ? 'on' : 'off'}.
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {policies.length > 1 && (
                    <label className="flex items-center gap-2 text-xs text-[var(--color-text-2)]">
                      <span>Snapshot</span>
                      <select
                        className={styles.field}
                        aria-label="Policy snapshot version"
                        value={activePolicy.id}
                        onChange={(event) => setSelectedPolicyId(event.target.value)}
                      >
                        {policies.map((snap) => (
                          <option key={snap.id} value={snap.id}>
                            v{snap.version} · {snap.mode}
                            {snap.retractedAt !== null ? ' (removed)' : snap.id === latest?.id ? ' (current)' : ''}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}

                  {!isLatestActive && activePolicy.retractedAt === null && (
                    <TapButton
                      type="button"
                      variant="primary"
                      onClick={() => {
                        engine.rollbackToPolicy(activePolicy.id, userId);
                        setSelectedPolicyId(activePolicy.id);
                        refresh();
                        onNotify(`Restored rules v${activePolicy.version}`);
                      }}
                    >
                      <RotateCcw size={13} aria-hidden="true" />
                      <span>Restore this snapshot</span>
                    </TapButton>
                  )}
                </div>
              </div>

              <AnimatePresence mode="wait" initial={false}>
                <motion.div
                  key={activePolicy.id}
                  className="flex flex-col gap-5"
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
                  <div className={styles.telemetryStrip}>
                <div className={styles.telemetryCell}>
                  <span className={styles.telemetryLabel}>Active rules</span>
                  <div className={`${styles.telemetryValue} ${styles.toneSuccess}`}>
                    {appliedDecisions.length} / {activePolicy.decisions.length}
                  </div>
                </div>
                <div className={styles.telemetryCell}>
                  <span className={styles.telemetryLabel}>Using defaults</span>
                  <div className={styles.telemetryValue}>{heldOrDefaultDecisions.length}</div>
                </div>
                <div className={styles.telemetryCell}>
                  <span className={styles.telemetryLabel}>Context memory</span>
                  <div className={styles.telemetryValue}>
                    <span>{activePolicy.context.retrievalDepth}</span>
                    <span className={styles.telemetrySub}>{activePolicy.context.memoryBudgetChars} chars</span>
                  </div>
                </div>
                <div className={styles.telemetryCell}>
                  <span className={styles.telemetryLabel}>Rule ID</span>
                  <div className="font-mono text-xs text-[var(--color-text-2)] break-all">
                    {activePolicy.fingerprint}
                  </div>
                </div>
              </div>

              <div className={styles.splitHalf}>
                <div className={styles.surface}>
                  <h3 className="text-xs font-semibold uppercase tracking-[0.06em] text-[var(--color-success-text)]">
                    Active on Next Reply ({appliedDecisions.length})
                  </h3>
                  {appliedDecisions.length === 0 ? (
                    <p className="mt-2 text-xs text-[var(--color-text-2)]">
                      No personalized rules applied here — standard defaults control this reply.
                    </p>
                  ) : (
                    <ul className={`${styles.rowList} mt-3`}>
                      {appliedDecisions.map((decision) => {
                        const prev = prevDecisionMap.get(decision.lever);
                        const changed = prev && prev.value !== decision.value;
                        return (
                          <li key={decision.lever} className={styles.rowItem}>
                            <div className="flex flex-wrap items-baseline justify-between gap-2 text-xs">
                              <span className="font-medium text-[var(--color-text-1)]">
                                {humanizeToken(decision.lever)} = <span className="font-mono">{decision.value}</span>
                              </span>
                              <span className={`text-[11px] ${tierToneClass(decision.tier)}`}>
                                {humanizeToken(decision.tier)}
                              </span>
                            </div>
                            <p className="text-[11px] text-[var(--color-text-2)]">{decision.why}</p>
                            {changed && (
                              <p className="font-mono text-[10px] text-[var(--color-brand-text)]">
                                Changed from v{previousPolicy?.version}: {prev.value} → {decision.value}
                              </p>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>

                <div className={styles.surface}>
                  <h3 className="text-xs font-semibold uppercase tracking-[0.06em] text-[var(--color-text-3)]">
                    Waiting / Defaults ({heldOrDefaultDecisions.length})
                  </h3>
                  {heldOrDefaultDecisions.length === 0 ? (
                    <p className="mt-2 text-xs text-[var(--color-text-2)]">
                      Every setting is guided by your direct rules or constraints.
                    </p>
                  ) : (
                    <ul className={`${styles.rowList} mt-3`}>
                      {heldOrDefaultDecisions.map((decision) => (
                        <li key={decision.lever} className={styles.rowItem}>
                          <div className="flex flex-wrap items-baseline justify-between gap-2 text-xs">
                            <span className="text-[var(--color-text-2)]">
                              {humanizeToken(decision.lever)} = <span className="font-mono">{decision.value}</span>
                            </span>
                            <span className="text-[11px] text-[var(--color-text-3)]">
                              {humanizeToken(decision.tier)}
                            </span>
                          </div>
                          <p className="text-[11px] text-[var(--color-text-3)]">{decision.why}</p>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </div>

              <div className={styles.splitHalf}>
                <div className={styles.surface}>
                  <div className={styles.sectionHeader}>
                    <div>
                      <h3 className={styles.sectionTitle}>Instructions Sent to Assistant</h3>
                      <p className={styles.sectionDesc}>
                        Exact guidance added to the system prompt for rules v{activePolicy.version}.
                      </p>
                    </div>
                    {directiveText && (
                      <SwapActionButton
                        idleLabel="Copy instructions"
                        doneLabel="Copied"
                        idleIcon={<Copy size={12} aria-hidden="true" />}
                        onAction={() => {
                          if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
                            void navigator.clipboard.writeText(directiveText);
                          }
                        }}
                      />
                    )}
                  </div>

                  {directiveText ? (
                    <pre className={styles.directivePre}>{directiveText}</pre>
                  ) : (
                    <p className="mt-3 text-xs text-[var(--color-text-2)]">
                      No extra style instructions added. The assistant runs with its standard prompt.
                    </p>
                  )}
                  <p className="mt-2 flex items-start gap-1.5 text-[11px] text-[var(--color-text-3)]">
                    <ShieldCheck size={13} className="mt-0.5 shrink-0" aria-hidden="true" />
                    <span>
                      Permission limit:{' '}
                      <strong className="font-mono text-[var(--color-text-2)]">
                        {activePolicy.constraints.authorizationCeiling}
                      </strong>
                      . Style rules can never unlock restricted tools or skip confirmations.
                    </span>
                  </p>
                </div>

                <div className={styles.surface}>
                  <h3 className={styles.sectionTitle}>Model, Memory &amp; Paused Tools</h3>
                  <div className="mt-3 flex flex-col gap-3 text-xs">
                    <dl className="grid grid-cols-2 gap-3">
                      <div>
                        <dt className="text-[11px] text-[var(--color-text-3)]">Recommended model</dt>
                        <dd className="font-mono text-[var(--color-text-1)] break-all">
                          {activePolicy.intelligence.recommendedModelId ?? 'use current model'}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-[11px] text-[var(--color-text-3)]">Thinking effort</dt>
                        <dd className="font-mono text-[var(--color-text-1)]">
                          {activePolicy.intelligence.reasoningEffort ?? 'default'}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-[11px] text-[var(--color-text-3)]">Active workflow</dt>
                        <dd className="font-mono text-[var(--color-text-1)]">
                          {activePolicy.intelligence.recipeId ?? 'none'}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-[11px] text-[var(--color-text-3)]">Helpful skills</dt>
                        <dd className="font-mono text-[var(--color-text-1)]">
                          {activePolicy.intelligence.preferredSkills.join(', ') || 'none'}
                        </dd>
                      </div>
                    </dl>

                    <div className="border-t border-[var(--color-border-1)] pt-3">
                      <span className="text-[11px] text-[var(--color-text-3)]">Memory &amp; context note</span>
                      <p className="mt-1 text-[var(--color-text-2)]">{activePolicy.context.note}</p>
                    </div>

                    <div className="border-t border-[var(--color-border-1)] pt-3">
                      <span className="text-[11px] text-[var(--color-text-3)]">
                        Paused tools ({activePolicy.execution.deniedToolReasons.length})
                      </span>
                      {activePolicy.execution.deniedToolReasons.length === 0 ? (
                        <p className="mt-1 text-[var(--color-text-2)]">No tools held back due to past failures.</p>
                      ) : (
                        <ul className="mt-1.5 space-y-1">
                          {activePolicy.execution.deniedToolReasons.map((item) => (
                            <li key={item.name} className="text-[var(--color-warning-text)]">
                              <span className="font-mono">{item.name}</span>:{' '}
                              <span className="text-[var(--color-text-2)]">{item.reason}</span>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>

                    <p className="font-mono text-[10px] text-[var(--color-text-3)]">
                      Built {formatDateTime(activePolicy.createdAt)} · {activePolicy.sourceBeliefVersions.length} preference ref(s) · {activePolicy.relationshipIds.length} link ref(s)
                    </p>
                  </div>
                </div>
              </div>
                </motion.div>
              </AnimatePresence>
            </div>
          )}
        </section>
      </ObservatoryReveal>

      <ObservatoryReveal index={3}>
        <section id="apni-section-privacy" className={styles.bandSection}>
          <div className={styles.sectionHeader}>
            <div>
              <h2 className={styles.sectionTitle}>Privacy &amp; Learning Permissions</h2>
              <p className={styles.sectionDesc}>
                Control each area separately. Switching one off stops learning there and immediately removes guessed habits in that category.
              </p>
            </div>
          </div>

          <div className={styles.surface}>
            <div>
              {(Object.keys(consent) as (keyof ApniConsent)[]).map((purpose) => {
                const copy = CONSENT_LABELS[purpose];
                const enabled = consent[purpose];
                return (
                  <div key={purpose} className={styles.settingRow}>
                    <div className={styles.settingText}>
                      <p className="text-xs font-semibold text-[var(--color-text-1)]">{copy.title}</p>
                      <p className="mt-1 text-xs leading-relaxed text-[var(--color-text-2)]">{copy.detail}</p>
                    </div>
                    <div className={styles.settingControl}>
                      <span
                        className={`font-mono text-[11px] ${enabled ? styles.toneSuccess : styles.toneMuted}`}
                        aria-hidden="true"
                      >
                        {enabled ? 'On' : 'Off'}
                      </span>
                      <SpringSwitch
                        checked={enabled}
                        label={purpose}
                        onToggle={() => {
                          engine.setConsent(userId, { [purpose]: !enabled } as Partial<ApniConsent>);
                          refresh();
                          onNotify(`${copy.title} ${!enabled ? 'enabled' : 'disabled'}`);
                        }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </section>
      </ObservatoryReveal>

      <ObservatoryReveal index={4}>
        <section id="apni-section-topics" className={styles.bandSection}>
          <div className={styles.sectionHeader}>
            <div>
              <h2 className={styles.sectionTitle}>Ignored Preference Topics</h2>
              <p className={styles.sectionDesc}>
                Stop APNI-X from learning or applying rules on specific topics. Ignored topics stay untouched everywhere.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <span className={styles.monoTag}>
                {view.controls.disabledDimensions.length} of {PREFERENCE_DIMENSIONS.length} ignored
              </span>
              {view.controls.disabledDimensions.length > 0 && (
                <TapButton
                  type="button"
                  variant="ghost"
                  onClick={() => {
                    engine.setDisabledDimensions(userId, []);
                    refresh();
                    onNotify('Re-enabled all preference topics');
                  }}
                >
                  Re-enable all
                </TapButton>
              )}
            </div>
          </div>

          <div className={styles.surface}>
            <div className="relative mb-4 max-w-sm">
              <Search
                size={14}
                aria-hidden="true"
                className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-[var(--color-text-3)]"
              />
              <input
                type="search"
                aria-label="Filter preference topics"
                placeholder="Filter topics (e.g., tone, coding, tools)..."
                value={topicQuery}
                onChange={(event) => setTopicQuery(event.target.value)}
                className={`${styles.field} ${styles.searchField}`}
              />
            </div>

            {filteredTopicGroups.length === 0 ? (
              <p className="text-xs text-[var(--color-text-2)]">
                No topics matched “{topicQuery.trim()}”.
              </p>
            ) : (
              <div className={styles.topicGroups}>
                {filteredTopicGroups.map((group) => (
                  <div key={group.id} className={styles.topicGroupBlock}>
                    <div>
                      <h3 className="text-xs font-semibold text-[var(--color-text-1)]">{group.label}</h3>
                      <p className="mt-0.5 text-[11px] text-[var(--color-text-3)]">{group.description}</p>
                    </div>
                    <div className={styles.dimensionGrid}>
                      {group.dimensions.map((dimension) => {
                        const disabled = view.controls.disabledDimensions.includes(dimension);
                        return (
                          <button
                            key={dimension}
                            type="button"
                            aria-pressed={disabled}
                            className={styles.dimensionBtn}
                            onClick={() => {
                              const next = disabled
                                ? view.controls.disabledDimensions.filter((item) => item !== dimension)
                                : [...view.controls.disabledDimensions, dimension as PreferenceDimension];
                              engine.setDisabledDimensions(userId, next);
                              refresh();
                              onNotify(
                                disabled
                                  ? `Re-enabled ${formatDimensionLabel(dimension)}`
                                  : `Ignored ${formatDimensionLabel(dimension)}`,
                              );
                            }}
                          >
                            <span className="min-w-0 truncate">{formatDimensionLabel(dimension)}</span>
                            <span className="shrink-0 font-mono text-[10px]">
                              {disabled ? 'off' : 'on'}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </section>
      </ObservatoryReveal>

      <ObservatoryReveal index={5}>
        <section id="apni-section-guardrails" className={styles.bandSection}>
          <div className={styles.sectionHeader}>
            <div>
              <h2 className={styles.sectionTitle}>
                Safety Guardrails &amp; Sensitivity (v{view.learningPolicy.version})
              </h2>
              <p className={styles.sectionDesc}>
                Built-in thresholds that keep APNI-X from jumping to conclusions on too few chats.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <TapButton
                type="button"
                aria-expanded={tuningOpen}
                onClick={() => setTuningOpen((prev) => !prev)}
              >
                <SlidersHorizontal size={12} aria-hidden="true" />
                <span>Tune guardrails</span>
                <DisclosureChevron open={tuningOpen} />
              </TapButton>
              <TapButton
                type="button"
                variant="ghost"
                aria-expanded={archOpen}
                onClick={() => setArchOpen((prev) => !prev)}
              >
                <span>How the 8 parts work together</span>
                <DisclosureChevron open={archOpen} />
              </TapButton>
            </div>
          </div>

          <div className={styles.guardrailGrid}>
            <div className={styles.guardrailItem}>
              <span className="text-[11px] text-[var(--color-text-3)]">Examples to activate</span>
              <span className="font-mono text-sm font-semibold text-[var(--color-text-1)] tabular-nums">
                {view.learningPolicy.activationSamples} chats
              </span>
              <span className="text-[11px] text-[var(--color-text-2)]">
                Minimum examples before a guessed habit turns on
              </span>
            </div>

            <div className={styles.guardrailItem}>
              <span className="text-[11px] text-[var(--color-text-3)]">Confidence needed</span>
              <span className="font-mono text-sm font-semibold text-[var(--color-text-1)] tabular-nums">
                {Math.round(view.learningPolicy.runtimeConfidence * 100)}%
              </span>
              <span className="text-[11px] text-[var(--color-text-2)]">
                Certainty required before shaping replies
              </span>
            </div>

            <div className={styles.guardrailItem}>
              <span className="text-[11px] text-[var(--color-text-3)]">Examples per link</span>
              <span className="font-mono text-sm font-semibold text-[var(--color-text-1)] tabular-nums">
                {view.learningPolicy.relationshipSamples} runs
              </span>
              <span className="text-[11px] text-[var(--color-text-2)]">
                Runs required before a model-tool connection activates
              </span>
            </div>

            <div className={styles.guardrailItem}>
              <span className="text-[11px] text-[var(--color-text-3)]">Style shift threshold</span>
              <span className="font-mono text-sm font-semibold text-[var(--color-text-1)] tabular-nums">
                {Math.round(view.learningPolicy.driftThreshold * 100)}%
              </span>
              <span className="text-[11px] text-[var(--color-text-2)]">
                Change needed to flag a habit shift for review
              </span>
            </div>

            <div className={styles.guardrailItem}>
              <span className="text-[11px] text-[var(--color-text-3)]">Trial rate</span>
              <span className="font-mono text-sm font-semibold text-[var(--color-text-1)] tabular-nums">
                {Math.round(view.learningPolicy.explorationRate * 100)}%
              </span>
              <span className="text-[11px] text-[var(--color-text-2)]">
                Cap on testing alternative strategies safely
              </span>
            </div>

            <div className={styles.guardrailItem}>
              <span className="text-[11px] text-[var(--color-text-3)]">Memory half-life</span>
              <span className="font-mono text-sm font-semibold text-[var(--color-text-1)] tabular-nums">
                {view.learningPolicy.beliefHalfLifeDays} days
              </span>
              <span className="text-[11px] text-[var(--color-text-2)]">
                Inferred habits gradually fade if not reinforced
              </span>
            </div>
          </div>

          <GridDisclosure open={tuningOpen}>
            <form
              className={`${styles.surface} grid gap-3 sm:grid-cols-3`}
              onSubmit={(event) => {
                event.preventDefault();
                engine.setLearningPolicy(
                  {
                    activationSamples: Math.round(
                      clampNumber(Number(draftActivation), 1, 20, view.learningPolicy.activationSamples),
                    ),
                    runtimeConfidence:
                      clampNumber(Number(draftConfidence), 50, 99, view.learningPolicy.runtimeConfidence * 100) / 100,
                    relationshipSamples: Math.round(
                      clampNumber(Number(draftRelSamples), 1, 25, view.learningPolicy.relationshipSamples),
                    ),
                    driftThreshold: clampNumber(
                      Number(draftDrift),
                      0.1,
                      0.9,
                      view.learningPolicy.driftThreshold,
                    ),
                    consolidationWindow: Math.round(
                      clampNumber(Number(draftWindow), 2, 50, view.learningPolicy.consolidationWindow),
                    ),
                    explorationRate:
                      clampNumber(Number(draftExploration), 0, 50, view.learningPolicy.explorationRate * 100) / 100,
                    beliefHalfLifeDays: Math.round(
                      clampNumber(Number(draftHalfLife), 7, 365, view.learningPolicy.beliefHalfLifeDays),
                    ),
                  },
                  userId,
                );
                refresh();
                onNotify('Guardrail thresholds updated');
              }}
            >
              <label className="flex flex-col gap-1 text-xs text-[var(--color-text-2)]">
                <span>Examples to activate (1–20)</span>
                <input
                  type="number"
                  min={1}
                  max={20}
                  className={styles.field}
                  value={draftActivation}
                  onChange={(event) => setDraftActivation(event.target.value)}
                />
              </label>
              <label className="flex flex-col gap-1 text-xs text-[var(--color-text-2)]">
                <span>Confidence needed % (50–99)</span>
                <input
                  type="number"
                  min={50}
                  max={99}
                  className={styles.field}
                  value={draftConfidence}
                  onChange={(event) => setDraftConfidence(event.target.value)}
                />
              </label>
              <label className="flex flex-col gap-1 text-xs text-[var(--color-text-2)]">
                <span>Examples per link (1–25)</span>
                <input
                  type="number"
                  min={1}
                  max={25}
                  className={styles.field}
                  value={draftRelSamples}
                  onChange={(event) => setDraftRelSamples(event.target.value)}
                />
              </label>
              <label className="flex flex-col gap-1 text-xs text-[var(--color-text-2)]">
                <span>Style shift threshold (0.1–0.9)</span>
                <input
                  type="number"
                  step="0.05"
                  min={0.1}
                  max={0.9}
                  className={styles.field}
                  value={draftDrift}
                  onChange={(event) => setDraftDrift(event.target.value)}
                />
              </label>
              <label className="flex flex-col gap-1 text-xs text-[var(--color-text-2)]">
                <span>Batch review size (2–50 chats)</span>
                <input
                  type="number"
                  min={2}
                  max={50}
                  className={styles.field}
                  value={draftWindow}
                  onChange={(event) => setDraftWindow(event.target.value)}
                />
              </label>
              <label className="flex flex-col gap-1 text-xs text-[var(--color-text-2)]">
                <span>Trial rate % (0–50)</span>
                <input
                  type="number"
                  min={0}
                  max={50}
                  className={styles.field}
                  value={draftExploration}
                  onChange={(event) => setDraftExploration(event.target.value)}
                />
              </label>
              <label className="flex flex-col gap-1 text-xs text-[var(--color-text-2)]">
                <span>Memory half-life (7–365 days)</span>
                <input
                  type="number"
                  min={7}
                  max={365}
                  className={styles.field}
                  value={draftHalfLife}
                  onChange={(event) => setDraftHalfLife(event.target.value)}
                />
              </label>
              <div className="sm:col-span-2 flex flex-wrap items-end justify-end gap-2">
                <TapButton
                  type="button"
                  variant="ghost"
                  onClick={() => {
                    engine.setLearningPolicy(DEFAULT_LEARNING_POLICY, userId);
                    refresh();
                    onNotify('Guardrails restored to safe defaults');
                  }}
                >
                  Restore defaults
                </TapButton>
                <TapButton type="submit" variant="primary">
                  Save guardrails
                </TapButton>
              </div>
            </form>
          </GridDisclosure>

          <GridDisclosure open={archOpen}>
            <div className={styles.surface}>
              <div className={styles.sectionHeader}>
                <div>
                  <h3 className={styles.sectionTitle}>How the 8 Parts Work Together</h3>
                  <p className={styles.sectionDesc}>
                    Expand any module to read what it handles, its safety rule, and where to inspect it.
                  </p>
                </div>
                <span className={styles.monoTag}>
                  default detail: {STATIC_DEFAULTS.detail_level} · {PREFERENCE_TIERS.length} priority levels
                </span>
              </div>

              <div className={`${styles.engineGrid} mt-4`}>
                {APNI_ENGINES.map((item) => {
                  const open = openEngineId === item.id;
                  return (
                    <div key={item.id} className={styles.engineItem} data-open={open ? 'true' : 'false'}>
                      <button
                        type="button"
                        className={styles.engineHead}
                        aria-expanded={open}
                        onClick={() => setOpenEngineId(open ? null : item.id)}
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <span className="font-mono text-[11px] text-[var(--color-text-3)]">
                              0{item.index}
                            </span>
                            <span className="text-xs font-semibold text-[var(--color-text-1)]">{item.name}</span>
                          </div>
                          <p className="mt-0.5 text-[11px] text-[var(--color-text-3)]">
                            step: {item.stage} · {engineCountLabel(item.id, view)}
                          </p>
                        </div>
                        <DisclosureChevron open={open} />
                      </button>

                      <GridDisclosure open={open}>
                        <div className="border-t border-[var(--color-border-1)] px-4 py-3 text-xs space-y-2">
                          <p className="text-[var(--color-text-2)]">{item.responsibility}</p>
                          <p className="text-[11px] text-[var(--color-text-3)]">
                            <strong className="text-[var(--color-text-2)]">Safety guarantee:</strong> {item.invariant}
                          </p>
                          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                            <span className="font-mono text-[10px] text-[var(--color-text-3)]">{item.modulePath}</span>
                            <TapButton
                              type="button"
                              variant="ghost"
                              onClick={() => onNavigateLens(item.targetLens, item.targetAnchor)}
                            >
                              <span>Open view</span>
                              <ArrowRight size={12} aria-hidden="true" />
                            </TapButton>
                          </div>
                        </div>
                      </GridDisclosure>
                    </div>
                  );
                })}
              </div>
            </div>
          </GridDisclosure>
        </section>
      </ObservatoryReveal>

      <ObservatoryReveal index={6}>
        <section id="apni-section-data" className={styles.bandSection}>
          <div className={styles.surface}>
            <div className={styles.sectionHeader}>
              <div>
                <h2 className={styles.sectionTitle}>Export or Erase Your Data</h2>
                <p className={styles.sectionDesc}>
                  Exports learned settings and patterns only — never chat transcripts. Resetting clears learned habits while keeping an audit record.
                </p>
              </div>
            </div>

            <div className="mt-4 flex flex-wrap items-center gap-2.5">
              <SwapActionButton
                idleLabel="Export learned data"
                doneLabel="Exported JSON"
                idleIcon={<Download size={13} aria-hidden="true" />}
                onAction={() => {
                  const payload = JSON.stringify(
                    {
                      beliefs: view.intelligence.beliefs,
                      policies: view.policies,
                      relationships: view.relationships,
                      recipes: view.recipes,
                    },
                    null,
                    2,
                  );
                  const blob = new Blob([payload], { type: 'application/json' });
                  const url = URL.createObjectURL(blob);
                  const anchor = document.createElement('a');
                  anchor.href = url;
                  anchor.download = 'apni-x-export.json';
                  anchor.click();
                  URL.revokeObjectURL(url);
                }}
              />

              {!confirmReset ? (
                <motion.div
                  key="reset-idle"
                  initial={isInstant ? false : { opacity: 0, scale: 0.98 }}
                  animate={{ opacity: 1, scale: 1 }}
                  transition={{
                    duration: isInstant ? 0 : Math.max(0.11, profile.releaseMs / 1000),
                    ease: profile.easeOut,
                  }}
                >
                  <TapButton
                    type="button"
                    variant="danger"
                    onClick={() => setConfirmReset(true)}
                  >
                    <RotateCcw size={13} aria-hidden="true" />
                    <span>Reset personalization</span>
                  </TapButton>
                </motion.div>
              ) : (
                <motion.div
                  key="reset-confirm"
                  className="flex flex-wrap items-center gap-2"
                  initial={isInstant ? false : { opacity: 0, x: 4, scale: 0.98 }}
                  animate={{ opacity: 1, x: 0, scale: 1 }}
                  transition={{
                    duration: isInstant ? 0 : Math.max(0.12, profile.enterMs / 1000 * 0.8),
                    ease: profile.easeOut,
                  }}
                >
                  <TapButton
                    type="button"
                    variant="danger"
                    onClick={() => {
                      const removed = engine.resetPersonalization(userId);
                      setConfirmReset(false);
                      refresh();
                      onNotify(`Personalization reset (${removed} record(s) removed)`);
                    }}
                  >
                    Confirm reset
                  </TapButton>
                  <TapButton type="button" variant="ghost" onClick={() => setConfirmReset(false)}>
                    Cancel
                  </TapButton>
                </motion.div>
              )}
            </div>
          </div>
        </section>
      </ObservatoryReveal>
    </div>
  );
}
