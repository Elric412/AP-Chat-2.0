import { useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import { Link, useInRouterContext } from 'react-router-dom';
import { ArrowUpRight, BookOpen, ChevronDown, Package, Wrench, X } from 'lucide-react';
import { useAppStore } from '../../store';
import { getSkillSelection, type StoredSkillSelection } from '../../engine/skill-session-repo';
import {
  ATTRIBUTION_STATE_LABEL,
  buildCapabilityAttribution,
  type AttributedSkillEntry,
  type AttributionState,
} from '../../lib/capability-attribution';
import type { MessageNode } from '../../types/messages';
import styles from '../extensions/RoutingStatus.module.css';

const PHASE_LABEL: Record<string, string> = {
  analysis: 'Analysis',
  implementation: 'Implementation',
  verification: 'Verification',
};

const MATCH_KIND_LABEL: Record<string, string> = {
  explicit: 'Explicit',
  activation: 'Cue match',
  name: 'Name match',
  tag: 'Tag match',
  synergy: 'Synergy',
};

function formatOmissionReason(reason: string): string {
  if (reason === 'below-relevance-threshold') return 'Below threshold';
  if (reason === 'weak-signal-only') return 'Weak overlap only';
  if (reason === 'planning-only-skill') return 'Agent mode only';
  if (reason === 'explicit-invocation-only') return 'Explicit @mention only';
  if (reason === 'excluded-by-user') return 'Excluded by prompt';
  if (reason === 'token-budget') return 'Token budget';
  if (reason === 'max-skills') return 'Skill cap reached';
  if (reason === 'disabled') return 'Disabled';
  if (reason.startsWith('conflicts-with:')) return 'Conflicts with higher match';
  if (reason.startsWith('capability-unavailable:')) return `Needs ${reason.split(':')[1]?.trim()}`;
  if (reason.startsWith('missing-required-resource')) return 'Missing resource';
  return reason.replace(/-/g, ' ');
}

function formatTokens(value: number | undefined): string {
  if (!value || !Number.isFinite(value)) return '0 tok';
  return value >= 1000 ? `${(value / 1000).toFixed(1)}k tok` : `${value} tok`;
}

function stateBadgeClass(state: AttributionState): string {
  if (state === 'completed' || state === 'used') return styles.statePass;
  if (state === 'failed') return styles.stateWarn;
  if (state === 'invoked') return styles.stateApplying;
  return styles.stateNeutral;
}

/** Safe navigation link that uses React Router when available, plain anchor otherwise (e.g. isolated unit tests). */
function SafePluginLink({
  pluginId,
  className,
  onClick,
  children,
}: {
  pluginId?: string;
  className: string;
  onClick?: () => void;
  children: React.ReactNode;
}): JSX.Element {
  const inRouter = useInRouterContext();
  const href = pluginId ? `/plugins?highlight=${encodeURIComponent(pluginId)}` : '/plugins';
  if (inRouter) {
    return (
      <Link to={href} className={className} onClick={onClick}>
        {children}
      </Link>
    );
  }
  return (
    <a href={href} className={className} onClick={onClick}>
      {children}
    </a>
  );
}

function SkillDetailRow({
  entry,
  orderIndex,
}: {
  entry: AttributedSkillEntry;
  orderIndex?: number;
}): JSX.Element {
  return (
    <div className={styles.rowInner}>
      <div className={styles.rowTop}>
        <span className={styles.rowTitle}>
          {typeof orderIndex === 'number' ? `${orderIndex + 1}. ` : ''}
          {entry.name}
        </span>
        <span className={styles.rowMetric}>
          <span className={stateBadgeClass(entry.state)}>
            {ATTRIBUTION_STATE_LABEL[entry.state]}
          </span>
          {typeof entry.confidence === 'number' ? ` · ${Math.round(entry.confidence * 100)}%` : ''}
          {entry.tokens ? ` · ${formatTokens(entry.tokens)}` : ''}
        </span>
      </div>
      {(entry.phase || entry.matchKind) && (
        <div className={styles.rowMeta}>
          {[
            entry.phase ? (PHASE_LABEL[entry.phase] ?? entry.phase) : '',
            entry.matchKind ? (MATCH_KIND_LABEL[entry.matchKind] ?? entry.matchKind) : '',
          ].filter(Boolean).join(' · ')}
        </div>
      )}
      {entry.matchedCues && entry.matchedCues.length > 0 && (
        <div className={styles.rowNote}>
          Matched: {entry.matchedCues.slice(0, 5).join(', ')}
        </div>
      )}
      {entry.toolsInvoked.length > 0 && (
        <div className={styles.rowNote}>
          Invoked: {entry.toolsInvoked.join(', ')}
        </div>
      )}
      {entry.resourcesAccessed.length > 0 && (
        <div className={styles.rowNote}>
          Accessed: {entry.resourcesAccessed.slice(0, 4).join(', ')}
        </div>
      )}
    </div>
  );
}

export function SkillRoutingIndicator({
  conversationId,
  activeMessage = null,
}: {
  conversationId: string | null;
  isStreaming?: boolean;
  activeMessage?: MessageNode | null;
}): JSX.Element | null {
  const [selection, setSelection] = useState<StoredSkillSelection | null>(() =>
    conversationId ? getSkillSelection(conversationId) : null,
  );
  const [open, setOpen] = useState(false);
  const [showOmitted, setShowOmitted] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const setSkillPanelOpen = useAppStore((s) => s.setSkillPanelOpen);
  const catalogSkills = useAppStore((s) => s.skills);
  const reduced = useReducedMotion();

  useEffect(() => {
    setSelection(conversationId ? getSkillSelection(conversationId) : null);
    setOpen(false);
    setShowOmitted(false);
    if (typeof window === 'undefined') return;
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<{ conversationId: string; selection: StoredSkillSelection | null }>).detail;
      if (!conversationId || !detail || detail.conversationId === conversationId) {
        setSelection(detail?.selection ?? null);
      }
    };
    window.addEventListener('ap-chat:skills-resolved', handler);
    return () => window.removeEventListener('ap-chat:skills-resolved', handler);
  }, [conversationId]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  const attribution = useMemo(
    () =>
      selection && selection.selected.length > 0
        ? buildCapabilityAttribution({
            message: activeMessage,
            selection,
            catalogSkills,
          })
        : null,
    [activeMessage, selection, catalogSkills],
  );

  if (!selection || selection.selected.length === 0) return null;

  const selected = selection.selected;
  const label = selected.length === 1
    ? selected[0].name
    : `${selected[0].name} +${selected.length - 1}`;
  const topConfidence = selected[0].confidence;
  const conflicts = selection.conflicts ?? [];
  const omitted = (selection.omitted ?? []).filter((entry) => entry.score > 0 || entry.reason === 'excluded-by-user');
  const rejected = selection.rejected ?? [];
  const uniquePhases = [...new Set(selected.map((s) => PHASE_LABEL[s.phase] ?? s.phase))];

  const popoverMotion = reduced
    ? { initial: { opacity: 0 }, animate: { opacity: 1 }, exit: { opacity: 0 }, transition: { duration: 0 } }
    : {
        initial: { opacity: 0, y: 6, scale: 0.98 },
        animate: { opacity: 1, y: 0, scale: 1 },
        exit: { opacity: 0, y: 4, scale: 0.98 },
        transition: { duration: 0.16, ease: [0.16, 1, 0.3, 1] as const },
      };

  // Strict live state derived strictly from recorded execution events / mode.
  const events = activeMessage?.executionEvents ?? [];
  const skillEvents = events.filter((event) => {
    const tool = typeof event.metadata?.toolName === 'string' ? event.metadata.toolName : '';
    return tool === 'skill_load' || tool === 'load_skill';
  });
  const isSkillLoading = skillEvents.some((event) => event.status === 'running');
  const derivedState: AttributionState | 'loading' = isSkillLoading
    ? 'loading'
    : (attribution?.skillAggregateState ?? (selection.mode === 'inline' ? 'loaded' : 'selected'));

  const skillStateLabel =
    derivedState === 'loading' ? 'Loading' : ATTRIBUTION_STATE_LABEL[derivedState];
  const isActiveLive = derivedState === 'loading' || derivedState === 'invoked';
  const pluginGroups = attribution?.pluginGroups ?? [];
  const standaloneSkills = attribution?.standaloneSkills ?? [];
  const tools = attribution?.tools ?? [];

  return (
    <div ref={containerRef} className={styles.anchor}>
      <button
        type="button"
        className={styles.trigger}
        data-active={isActiveLive ? 'true' : undefined}
        data-open={open ? 'true' : undefined}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={`${selected.length} skill${selected.length === 1 ? '' : 's'} ${skillStateLabel.toLowerCase()}: ${selected.map((s) => s.name).join(', ')}. View details.`}
        onClick={() => setOpen((prev) => !prev)}
      >
        <BookOpen size={12} aria-hidden="true" className={styles.iconSkill} />
        <span className={styles.categoryPrefix}>Skills</span>
        <span className={styles.label}>{label}</span>
        {typeof topConfidence === 'number' && (
          <>
            <span className={styles.sep} aria-hidden="true">·</span>
            <span className={styles.meta}>{Math.round(topConfidence * 100)}%</span>
          </>
        )}
        <span className={styles.sep} aria-hidden="true">·</span>
        {isActiveLive ? (
          <span className={styles.stateApplying}>
            <span className={styles.liveDot} aria-hidden="true" />
            {skillStateLabel}
          </span>
        ) : (
          <span className={stateBadgeClass(derivedState)}>
            {skillStateLabel}
          </span>
        )}
        <ChevronDown size={12} aria-hidden="true" className={styles.chevron} />
      </button>

      <AnimatePresence>
        {open && (
          <motion.div
            role="dialog"
            aria-label="Skill routing details"
            className={styles.popover}
            {...popoverMotion}
          >
            <div className={styles.popoverHeader}>
              <div className={styles.popoverTitleGroup}>
                <span className={styles.popoverTitle}>
                  Capabilities ({selected.length} skill{selected.length === 1 ? '' : 's'}
                  {tools.length > 0 ? ` · ${tools.length} tool${tools.length === 1 ? '' : 's'}` : ''})
                </span>
                <span className={styles.popoverSubtitle}>
                  {[
                    selection.mode === 'inline' ? 'Inline' : 'Progressive',
                    uniquePhases.join(' → '),
                    selection.tokenEstimate
                      ? `${formatTokens(selection.tokenEstimate)}${selection.tokenBudget ? ` / ${formatTokens(selection.tokenBudget)}` : ''}`
                      : '',
                  ].filter(Boolean).join(' · ')}
                </span>
              </div>
              <button
                type="button"
                className={styles.closeBtn}
                onClick={() => setOpen(false)}
                aria-label="Close skill routing details"
              >
                <X size={14} aria-hidden="true" />
              </button>
            </div>

            <div className={styles.popoverBody}>
              {pluginGroups.length > 0 && (
                <div className={styles.section}>
                  <span className={styles.sectionHeading}>Plugin skills</span>
                  <div className={styles.pluginGroupList}>
                    {pluginGroups.map((group) => (
                      <div key={group.pluginId} className={styles.pluginGroup}>
                        <div className={styles.pluginGroupHeader}>
                          <Package size={12} aria-hidden="true" className={styles.pluginIcon} />
                          <SafePluginLink
                            pluginId={group.pluginId}
                            className={styles.pluginLink}
                            onClick={() => setOpen(false)}
                          >
                            {group.pluginName}
                          </SafePluginLink>
                          <span className={`${styles.pluginState} ${stateBadgeClass(group.state)}`}>
                            {ATTRIBUTION_STATE_LABEL[group.state]}
                          </span>
                        </div>
                        <ul className={styles.pluginTree}>
                          {group.skills.map((skill) => (
                            <li key={skill.id} className={styles.pluginChild}>
                              <SkillDetailRow entry={skill} />
                            </li>
                          ))}
                        </ul>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {standaloneSkills.length > 0 && (
                <div className={styles.section}>
                  <span className={styles.sectionHeading}>Execution order</span>
                  <ul className={styles.list}>
                    {standaloneSkills.map((entry, idx) => (
                      <li key={entry.id} className={styles.row}>
                        <SkillDetailRow entry={entry} orderIndex={idx} />
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {tools.length > 0 && (
                <div className={styles.section}>
                  <span className={styles.sectionHeading}>Tools invoked</span>
                  <ul className={styles.list}>
                    {tools.map((tool) => (
                      <li key={tool.name} className={styles.row}>
                        <div className={styles.rowTop}>
                          <span className={styles.toolRowLabel}>
                            <Wrench size={11} aria-hidden="true" />
                            {tool.label}
                          </span>
                          <span className={styles.rowMetric}>
                            <span className={stateBadgeClass(tool.state)}>
                              {ATTRIBUTION_STATE_LABEL[tool.state]}
                            </span>
                            {tool.count > 1 ? ` · ×${tool.count}` : ''}
                          </span>
                        </div>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {conflicts.length > 0 && (
                <div className={styles.section}>
                  <span className={styles.sectionHeading}>Precedence notes</span>
                  <ul className={styles.list}>
                    {conflicts.map((conflict, idx) => (
                      <li key={`${conflict.topic}-${idx}`} className={styles.row}>
                        <div className={styles.rowTop}>
                          <span className={styles.rowTitle}>{conflict.topic}</span>
                          <span className={styles.rowMetric}>
                            {conflict.keptBoth ? 'Kept both' : 'Filtered'}
                          </span>
                        </div>
                        <span className={styles.rowNote}>{conflict.resolution}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {selection.sharedResources && selection.sharedResources.length > 0 && (
                <div className={styles.section}>
                  <span className={styles.sectionHeading}>Shared companion files</span>
                  <span className={styles.rowNote}>
                    {selection.sharedResources.slice(0, 5).join(', ')}
                  </span>
                </div>
              )}

              {(omitted.length > 0 || rejected.length > 0) && (
                <div className={styles.section}>
                  <button
                    type="button"
                    className={styles.toggleDetails}
                    onClick={() => setShowOmitted((prev) => !prev)}
                  >
                    <ChevronDown
                      size={12}
                      aria-hidden="true"
                      className={styles.omittedChevron}
                      data-open={showOmitted ? 'true' : undefined}
                    />
                    {showOmitted ? 'Hide' : 'Show'} {omitted.length + rejected.length} not selected
                  </button>
                  {showOmitted && (
                    <ul className={styles.list}>
                      {omitted.slice(0, 8).map((entry) => (
                        <li key={entry.id} className={styles.row}>
                          <div className={styles.rowTop}>
                            <span className={styles.rowTitle}>{entry.name}</span>
                            <span className={styles.rowMetric}>{formatOmissionReason(entry.reason)}</span>
                          </div>
                        </li>
                      ))}
                      {rejected.slice(0, 5).map((entry) => (
                        <li key={entry.id} className={styles.row}>
                          <div className={styles.rowTop}>
                            <span className={styles.rowTitle}>{entry.id}</span>
                            <span className={styles.rowMetric}>Invalid</span>
                          </div>
                          <span className={styles.rowNote}>{entry.reason}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
            </div>

            <div className={styles.popoverFooter}>
              <span className={styles.rowNote}>
                {selection.mode === 'inline' ? 'Injected in prompt' : 'Loaded on demand'}
              </span>
              <div className={styles.footerActions}>
                {pluginGroups.length > 0 && (
                  <SafePluginLink
                    className={styles.inlineAction}
                    onClick={() => setOpen(false)}
                  >
                    Plugins
                    <ArrowUpRight size={11} aria-hidden="true" />
                  </SafePluginLink>
                )}
                <button
                  type="button"
                  className={styles.inlineAction}
                  onClick={() => {
                    setOpen(false);
                    setSkillPanelOpen(true);
                  }}
                >
                  Skill Library
                  <ArrowUpRight size={11} aria-hidden="true" />
                </button>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

/**
 * Compact per-message capability attribution rendered under completed assistant
 * messages that have genuine recorded skill or tool execution evidence.
 */
export function MessageCapabilityAttribution({
  message,
}: {
  message: MessageNode;
}): JSX.Element | null {
  const [expanded, setExpanded] = useState(false);
  const catalogSkills = useAppStore((s) => s.skills);

  const summary = useMemo(
    () => buildCapabilityAttribution({ message, catalogSkills }),
    [message, catalogSkills],
  );

  if (!summary) return null;

  return (
    <div className={styles.msgAttributionRoot}>
      <button
        type="button"
        className={styles.msgAttributionTrigger}
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
      >
        {summary.prefix === 'Skills' ? (
          <BookOpen size={11} aria-hidden="true" className={styles.iconSkill} />
        ) : (
          <Wrench size={11} aria-hidden="true" className={styles.icon} />
        )}
        <span className={styles.categoryPrefix}>{summary.prefix}</span>
        <span className={styles.msgAttributionLabel}>{summary.compactLabel}</span>
        {summary.overallState && (
          <>
            <span className={styles.sep} aria-hidden="true">·</span>
            <span className={stateBadgeClass(summary.overallState)}>
              {ATTRIBUTION_STATE_LABEL[summary.overallState]}
            </span>
          </>
        )}
        {summary.artifactCount > 0 && (
          <>
            <span className={styles.sep} aria-hidden="true">·</span>
            <span className={styles.metaMuted}>
              {summary.artifactCount} artifact{summary.artifactCount === 1 ? '' : 's'}
            </span>
          </>
        )}
        <ChevronDown
          size={11}
          aria-hidden="true"
          className={styles.msgAttributionChevron}
          data-open={expanded ? 'true' : undefined}
        />
      </button>

      <div className={styles.msgAttributionDisclosure} data-open={expanded ? 'true' : undefined}>
        <div className={styles.msgAttributionDisclosureInner}>
          {expanded && (
            <div className={styles.msgAttributionPanel}>
              {summary.pluginGroups.map((group) => (
                <div key={group.pluginId} className={styles.pluginGroup}>
                  <div className={styles.pluginGroupHeader}>
                    <Package size={11} aria-hidden="true" className={styles.pluginIcon} />
                    <SafePluginLink pluginId={group.pluginId} className={styles.pluginLink}>
                      {group.pluginName}
                    </SafePluginLink>
                    <span className={`${styles.pluginState} ${stateBadgeClass(group.state)}`}>
                      {ATTRIBUTION_STATE_LABEL[group.state]}
                    </span>
                  </div>
                  <ul className={styles.pluginTree}>
                    {group.skills.map((skill) => (
                      <li key={skill.id} className={styles.pluginChild}>
                        <SkillDetailRow entry={skill} />
                      </li>
                    ))}
                  </ul>
                </div>
              ))}

              {summary.standaloneSkills.length > 0 && (
                <ul className={styles.list}>
                  {summary.standaloneSkills.map((skill) => (
                    <li key={skill.id} className={styles.row}>
                      <SkillDetailRow entry={skill} />
                    </li>
                  ))}
                </ul>
              )}

              {summary.tools.length > 0 && (
                <ul className={styles.list}>
                  {summary.tools.map((tool) => (
                    <li key={tool.name} className={styles.row}>
                      <div className={styles.rowTop}>
                        <span className={styles.toolRowLabel}>
                          <Wrench size={11} aria-hidden="true" />
                          {tool.label}
                        </span>
                        <span className={styles.rowMetric}>
                          <span className={stateBadgeClass(tool.state)}>
                            {ATTRIBUTION_STATE_LABEL[tool.state]}
                          </span>
                          {tool.count > 1 ? ` · ×${tool.count}` : ''}
                        </span>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
