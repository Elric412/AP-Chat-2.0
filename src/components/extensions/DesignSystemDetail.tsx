import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { motion, useReducedMotion } from 'framer-motion';
import {
  AlertCircle,
  Bookmark,
  Check,
  ChevronDown,
  Copy,
  FileCode2,
  Layers,
  Pin,
  ShieldCheck,
  Sparkles,
  Type,
  X,
} from 'lucide-react';
import { SegmentedTabs } from '../workspace/SegmentedTabs';
import { useAppStore } from '../../store';
import {
  EASE_OUT,
  SPRINGS,
  Spring,
  createVelocityTracker,
  project,
  rubber,
} from '../../lib/motion';
import {
  extractDesignSpecimen,
  formatTokenCount,
  getSourceStem,
  getTotalEstimatedTokens,
} from '../../design-systems/specimen';
import type {
  DesignSystem,
  DesignSystemSectionRole,
  DesignSystemSettings,
  DesignSystemSummary,
} from '../../types/design-systems';
import styles from './DesignSystemDetail.module.css';

const ROLE_LABEL: Record<DesignSystemSectionRole, string> = {
  overview: 'Overview',
  visual_language: 'Visual language',
  color: 'Color',
  typography: 'Typography',
  components: 'Components',
  layout: 'Layout',
  surface_depth: 'Surface & depth',
  motion: 'Motion',
  responsive: 'Responsive',
  accessibility: 'Accessibility',
  interaction: 'Interaction',
  anti_patterns: 'Anti-patterns',
  examples: 'Examples',
  other: 'Other',
};

const QUALITY_LABEL: Record<DesignSystemSummary['metadataQuality'], string> = {
  declared: 'Declared token spec',
  inferred: 'Inferred metadata',
  minimal: 'Markdown specification',
};

export interface DesignSystemDetailProps {
  summary: DesignSystemSummary;
  detail: DesignSystem | null;
  raw: string | null;
  loading: boolean;
  error: string | null;
  settings: DesignSystemSettings;
  isSheet: boolean;
  onClose: () => void;
  onToggleEnabled: (id: string, enabled: boolean) => void;
  onTogglePinned: (id: string) => void;
  onToggleProjectDefault: (id: string) => void;
}

function clampPreviewFontSize(raw?: string): string | undefined {
  if (!raw) return undefined;
  const px = Number.parseFloat(raw);
  if (!Number.isFinite(px)) return undefined;
  const clamped = Math.max(12, Math.min(26, px));
  return `${clamped}px`;
}

function DetailInner({
  summary,
  detail,
  raw,
  loading,
  error,
  settings,
  onClose,
  onToggleEnabled,
  onTogglePinned,
  onToggleProjectDefault,
}: Omit<DesignSystemDetailProps, 'isSheet'>): JSX.Element {
  const [viewMode, setViewMode] = useState<'parsed' | 'raw'>('parsed');
  const [roleFilter, setRoleFilter] = useState<'all' | DesignSystemSectionRole>('all');
  const [openSections, setOpenSections] = useState<Set<string>>(() => new Set(['overview']));
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const checkPathRef = useRef<SVGPathElement | null>(null);
  const copyBtnRef = useRef<HTMLButtonElement | null>(null);

  const enabled = !settings.disabledIds.includes(summary.id);
  const pinned = settings.pinnedId === summary.id;
  const isProjectDefault = settings.projectDefaultId === summary.id;

  useEffect(() => {
    setRoleFilter('all');
    setViewMode('parsed');
    setCopiedKey(null);
    const firstOverview = detail?.sections.find((s) => s.role === 'overview') ?? detail?.sections[0];
    setOpenSections(firstOverview ? new Set([firstOverview.id]) : new Set());
  }, [summary.id, detail]);

  useEffect(() => {
    if (checkPathRef.current && copyBtnRef.current) {
      const len =
        typeof checkPathRef.current.getTotalLength === 'function'
          ? Math.ceil(checkPathRef.current.getTotalLength()) + 1
          : 24;
      copyBtnRef.current.style.setProperty('--len', String(len));
    }
    return () => {
      if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  const handleCopy = useCallback(async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopiedKey(null), 1600);
    } catch {
      // Clipboard may be blocked in unprivileged contexts
    }
  }, []);

  const specimen = useMemo(() => extractDesignSpecimen(detail, raw), [detail, raw]);
  const totalTokens = useMemo(
    () => (detail ? detail.sections.reduce((sum, s) => sum + s.estimatedTokens, 0) : getTotalEstimatedTokens(summary)),
    [detail, summary],
  );
  const stem = useMemo(() => getSourceStem(summary.sourcePath), [summary.sourcePath]);

  const availableRoles = useMemo(() => {
    if (!detail) return [];
    const seen = new Set<DesignSystemSectionRole>();
    for (const s of detail.sections) seen.add(s.role);
    return [...seen];
  }, [detail]);

  const visibleSections = useMemo(() => {
    if (!detail) return [];
    if (roleFilter === 'all') return detail.sections;
    return detail.sections.filter((s) => s.role === roleFilter);
  }, [detail, roleFilter]);

  const toggleSection = useCallback((id: string) => {
    setOpenSections((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const copyPromptValue = `Use the ${summary.name} design system`;

  return (
    <>
      <div className={styles.header}>
        <div className={styles.headerIdentity}>
          <div className={styles.eyebrowRow}>
            <span>{summary.source}</span>
            <span className={styles.sep} aria-hidden="true">·</span>
            <span>{QUALITY_LABEL[summary.metadataQuality]}</span>
            {summary.version && (
              <>
                <span className={styles.sep} aria-hidden="true">·</span>
                <span>{summary.version}</span>
              </>
            )}
          </div>
          <div className={styles.titleRow}>
            <h2 className={styles.title}>{summary.name}</h2>
            {stem.toLowerCase() !== summary.name.toLowerCase() && (
              <span className={styles.stem}>{stem}</span>
            )}
          </div>
        </div>

        <div className={styles.headerActions}>
          <button
            ref={copyBtnRef}
            type="button"
            className={styles.actionBtn}
            onClick={() => void handleCopy('ref', copyPromptValue)}
            aria-label={`Copy prompt reference for ${summary.name}`}
          >
            <span className="t-swap" aria-hidden="true">
              <span data-on={copiedKey !== 'ref'}>
                <Copy size={13} />
              </span>
              <span data-on={copiedKey === 'ref'}>
                <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
                  <path ref={checkPathRef} className="t-draw" d="M5 12.5l4.5 4.5L19 7" />
                </svg>
              </span>
            </span>
            <span className="t-swap t-swap-label">
              <span data-on={copiedKey !== 'ref'}>Copy ref</span>
              <span data-on={copiedKey === 'ref'}>Copied</span>
            </span>
          </button>

          <button
            type="button"
            className={styles.closeBtn}
            onClick={onClose}
            aria-label="Close design system details"
          >
            <X size={15} aria-hidden="true" />
          </button>
        </div>
      </div>

      <div className={styles.scrollBody}>
        <p className={styles.leadDesc}>{detail?.description ?? summary.description}</p>

        <div className={styles.actionBar}>
          <div className={styles.enableControl}>
            <button
              type="button"
              role="switch"
              aria-checked={enabled}
              className={styles.switch}
              onClick={() => onToggleEnabled(summary.id, !enabled)}
              aria-label={enabled ? `Disable ${summary.name}` : `Enable ${summary.name}`}
            >
              <span className={styles.switchThumb} aria-hidden="true" />
            </button>
            <span>{enabled ? 'Enabled in library' : 'Disabled'}</span>
          </div>

          <div className={styles.actionGroup}>
            <button
              type="button"
              className={styles.actionBtn}
              data-on={pinned}
              onClick={() => onTogglePinned(summary.id)}
              aria-pressed={pinned}
            >
              <Pin size={13} aria-hidden="true" />
              <span>{pinned ? 'Preferred' : 'Pin preferred'}</span>
            </button>

            <button
              type="button"
              className={styles.actionBtn}
              data-variant="primary"
              data-on={isProjectDefault}
              onClick={() => onToggleProjectDefault(summary.id)}
              aria-pressed={isProjectDefault}
            >
              <Bookmark size={13} aria-hidden="true" />
              <span>{isProjectDefault ? 'Project default' : 'Set default'}</span>
            </button>
          </div>
        </div>

        <div className={styles.statusHint}>
          <ShieldCheck size={14} style={{ flexShrink: 0, marginTop: 2 }} aria-hidden="true" />
          <span>
            {settings.mode === 'off'
              ? 'Routing is currently Off. Enable Automatic mode in the library header to apply this system.'
              : !enabled
                ? 'This system is disabled and will not be loaded automatically or by brand mention.'
                : pinned
                  ? 'Pinned as your preferred fallback for general UI tasks, and matched when referenced by name.'
                  : isProjectDefault
                    ? 'Set as the project default for general UI tasks when no other system is pinned.'
                    : 'Loaded automatically when you mention this brand or ask for its style in Automatic mode.'}
          </span>
        </div>

        {loading && !detail && (
          <div className={styles.loadingSkeleton} aria-busy="true" aria-label="Loading design specification">
            <div className={styles.skelSection}>
              <div className={`${styles.skelLine} t-loop`} style={{ width: '38%' }} />
              <div className={`${styles.skelMetaBlock} t-loop`} />
            </div>
            <div className={styles.skelSection}>
              <div className={styles.skelHeaderRow}>
                <div className={`${styles.skelLine} t-loop`} style={{ width: '42%' }} />
                <div className={`${styles.skelPill} t-loop`} />
              </div>
              <div className={`${styles.skelBlock} t-loop`} />
            </div>
          </div>
        )}

        {error && (
          <div className={styles.errorBox} role="alert">
            <AlertCircle size={15} style={{ flexShrink: 0, marginTop: 1 }} aria-hidden="true" />
            <span>{error}</span>
          </div>
        )}

        {specimen.sourceKind !== 'none' && (
          <section className={styles.block} aria-label="Visual specimen">
            <div className={styles.blockHeader}>
              <h3 className={styles.blockTitle}>
                <Sparkles size={13} aria-hidden="true" />
                <span>
                  {specimen.sourceKind === 'structured-yaml' ? 'Token specimen' : 'Extracted palette & type'}
                </span>
              </h3>
              <span className={styles.blockSub}>
                {specimen.sourceKind === 'structured-yaml' ? 'From DESIGN.md frontmatter' : 'Parsed from Markdown'}
              </span>
            </div>

            {specimen.colors.length > 0 && (
              <div className={styles.swatchGrid}>
                {specimen.colors.map((color, idx) => {
                  const swatchKey = `color:${color.name}:${idx}`;
                  const isCopied = copiedKey === swatchKey;
                  return (
                    <button
                      key={swatchKey}
                      type="button"
                      className={styles.swatchBtn}
                      onClick={() => void handleCopy(swatchKey, color.value)}
                      title={`Copy ${color.value}`}
                      aria-label={`Copy ${color.name} (${color.value})`}
                    >
                      <span
                        className={styles.swatchChip}
                        style={{ backgroundColor: color.value }}
                        aria-hidden="true"
                      />
                      <span className={styles.swatchInfo}>
                        <span className={styles.swatchName}>
                          {isCopied ? 'Copied hex' : color.name}
                        </span>
                        <span className={styles.swatchHex}>{color.value}</span>
                      </span>
                    </button>
                  );
                })}
              </div>
            )}

            {specimen.typography.length > 0 && (
              <div className={styles.typeList}>
                {specimen.typography.slice(0, 6).map((t) => (
                  <div key={t.role} className={styles.typeRow}>
                    <span
                      className={styles.typeSample}
                      style={{
                        fontSize: clampPreviewFontSize(t.fontSize),
                        fontWeight: t.fontWeight ? Number(t.fontWeight) || 500 : undefined,
                      }}
                    >
                      {t.role}
                    </span>
                    <span className={styles.typeMeta}>
                      {[t.fontFamily.split(',')[0]?.trim(), t.fontSize, t.fontWeight ? `w${t.fontWeight}` : null]
                        .filter(Boolean)
                        .join(' · ')}
                    </span>
                  </div>
                ))}
              </div>
            )}

            {specimen.typography.length === 0 && specimen.fonts.length > 0 && (
              <div className={styles.fontChips}>
                <Type size={13} style={{ marginTop: 3, flexShrink: 0 }} aria-hidden="true" />
                <span>Fonts referenced: {specimen.fonts.join(' · ')}</span>
              </div>
            )}

            {specimen.radii.length > 0 && (
              <div className={styles.radiiRow}>
                {specimen.radii.map((r) => (
                  <span key={r.name} className={styles.radiusToken}>
                    <span
                      className={styles.radiusBox}
                      style={{ borderRadius: r.value }}
                      aria-hidden="true"
                    />
                    <span>{r.name}: {r.value}</span>
                  </span>
                ))}
              </div>
            )}
          </section>
        )}

        <section className={styles.block} aria-label="Specification metadata">
          <div className={styles.blockHeader}>
            <h3 className={styles.blockTitle}>
              <Layers size={13} aria-hidden="true" />
              <span>Reference metadata</span>
            </h3>
            <span className={styles.blockSub}>
              {summary.sectionOutline.length} sections · ~{formatTokenCount(totalTokens)} tokens
            </span>
          </div>

          <dl className={styles.metaGrid}>
            <div>
              <dt>Source file</dt>
              <dd className={styles.mono}>{summary.sourcePath}</dd>
            </div>
            <div>
              <dt>Content hash</dt>
              <dd className={styles.mono}>{summary.contentHash}</dd>
            </div>
            <div>
              <dt>Aliases</dt>
              <dd>{summary.aliases.join(', ') || summary.id}</dd>
            </div>
            <div>
              <dt>Tags</dt>
              <dd>{summary.tags.slice(0, 6).join(' · ') || 'None'}</dd>
            </div>
            {summary.license && (
              <div>
                <dt>License</dt>
                <dd>{summary.license}</dd>
              </div>
            )}
            {summary.attribution && (
              <div>
                <dt>Attribution</dt>
                <dd>{summary.attribution}</dd>
              </div>
            )}
          </dl>
        </section>

        {detail && (
          <section className={styles.block} aria-label="Document sections">
            <div className={styles.blockHeader}>
              <h3 className={styles.blockTitle}>
                <FileCode2 size={13} aria-hidden="true" />
                <span>Specification sections</span>
              </h3>
              <SegmentedTabs
                tabs={[
                  { id: 'parsed', label: 'Sections' },
                  { id: 'raw', label: 'Markdown' },
                ]}
                value={viewMode}
                onChange={setViewMode}
                layoutId={`design-detail-view-${summary.id}`}
                size="compact"
                ariaLabel="Document view format"
              />
            </div>

            {viewMode === 'raw' ? (
              <div className={styles.rawWrap}>
                <pre className={styles.rawPre}>{raw ?? 'Source Markdown unavailable.'}</pre>
              </div>
            ) : (
              <>
                {availableRoles.length > 2 && (
                  <div className={styles.roleFilterBar} role="group" aria-label="Filter sections by role">
                    <button
                      type="button"
                      className={styles.roleBtn}
                      data-active={roleFilter === 'all'}
                      onClick={() => setRoleFilter('all')}
                    >
                      All ({detail.sections.length})
                    </button>
                    {availableRoles.map((role) => (
                      <button
                        key={role}
                        type="button"
                        className={styles.roleBtn}
                        data-active={roleFilter === role}
                        onClick={() => setRoleFilter(role)}
                      >
                        {ROLE_LABEL[role]}
                      </button>
                    ))}
                  </div>
                )}

                <div className={styles.sectionList}>
                  {visibleSections.map((section) => {
                    const isOpen = openSections.has(section.id);
                    return (
                      <div key={section.id} className={styles.sectionItem} data-open={isOpen}>
                        <button
                          type="button"
                          className={styles.sectionTrigger}
                          aria-expanded={isOpen}
                          onClick={() => toggleSection(section.id)}
                        >
                          <span className={styles.sectionTitle}>{section.title}</span>
                          <span className={styles.sectionMeta}>
                            {ROLE_LABEL[section.role]} · ~{section.estimatedTokens.toLocaleString()}
                          </span>
                          <ChevronDown size={14} className={styles.chevron} aria-hidden="true" />
                        </button>
                        <div className="t-disclosure" data-open={isOpen}>
                          <div className="t-disclosure-inner">
                            <div className={styles.sectionContentWrap}>
                              <pre className={styles.sectionContent}>{section.content}</pre>
                            </div>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </>
            )}
          </section>
        )}

        <div className={styles.notice}>
          <Check size={13} style={{ flexShrink: 0, marginTop: 2 }} aria-hidden="true" />
          <span>
            Bundled reference specification, not an official brand endorsement.
            {summary.sourceUrl && (
              <>
                {' '}
                <a href={summary.sourceUrl} target="_blank" rel="noreferrer noopener">
                  View source
                </a>
              </>
            )}
          </span>
        </div>
      </div>
    </>
  );
}

// Draggable sheet with catchable spring physics and velocity projection.
function MobileDetailSheet(props: DesignSystemDetailProps & { isInstant: boolean }): JSX.Element {
  const sheetRef = useRef<HTMLDivElement | null>(null);
  const handleRef = useRef<HTMLDivElement | null>(null);
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const springRef = useRef<Spring | null>(null);
  const dragRef = useRef({ active: false, startY: 0, grabY: 0 });
  const closingRef = useRef(false);
  const vtRef = useRef(createVelocityTracker());
  const onCloseRef = useRef(props.onClose);
  onCloseRef.current = props.onClose;
  const isInstantRef = useRef(props.isInstant);
  isInstantRef.current = props.isInstant;

  const finishClose = useCallback(() => {
    if (closingRef.current) return;
    closingRef.current = true;
    onCloseRef.current();
  }, []);

  const getClosedY = () => {
    const h = sheetRef.current?.offsetHeight ?? 0;
    return h > 0 ? h : typeof window !== 'undefined' ? Math.round(window.innerHeight * 0.88) : 640;
  };

  useLayoutEffect(() => {
    const spring = new Spring(900, {
      ...SPRINGS.smooth,
      precision: 0.5,
      onUpdate: (v) => {
        const el = sheetRef.current;
        if (!el) return;
        const closed = getClosedY();
        el.style.transform = `translate3d(0, ${v}px, 0)`;
        const settledClosed = spring.target >= closed - 0.5 && v >= closed - 0.5 && !spring.active;
        el.style.visibility = settledClosed ? 'hidden' : 'visible';
        if (backdropRef.current) {
          const progress = Math.max(0, Math.min(1, 1 - v / Math.max(closed, 1)));
          backdropRef.current.style.opacity = String(progress);
        }
      },
    });
    springRef.current = spring;

    const closed = getClosedY();
    if (isInstantRef.current) {
      spring.set(0);
    } else {
      spring.set(closed);
      if (sheetRef.current) sheetRef.current.style.visibility = 'visible';
      spring.to(0, { config: SPRINGS.smooth });
    }

    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        finishClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      spring.dispose();
      springRef.current = null;
    };
  }, [finishClose]);

  const requestClose = useCallback(() => {
    const spring = springRef.current;
    if (!spring || isInstantRef.current || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      finishClose();
      return;
    }
    if (backdropRef.current) {
      backdropRef.current.style.pointerEvents = 'none';
    }
    const closed = getClosedY();
    const prevUpdate = spring.onUpdate;
    spring.onUpdate = (v, vel) => {
      prevUpdate?.(v, vel);
      if (v >= closed - 2 && !spring.active) {
        finishClose();
      }
    };
    spring.to(closed, { config: { response: 0.3, damping: 1 } });
  }, [finishClose]);

  const onHandlePointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (!e.isPrimary) return;
    const spring = springRef.current;
    if (!spring) return;
    dragRef.current = { active: true, startY: e.clientY, grabY: spring.value };
    handleRef.current?.setPointerCapture(e.pointerId);
    spring.stop();
    vtRef.current.reset();
    vtRef.current.add(e.clientX, e.clientY);
  }, []);

  const onHandlePointerMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current.active) return;
    vtRef.current.add(e.clientX, e.clientY);
    const raw = dragRef.current.grabY + (e.clientY - dragRef.current.startY);
    const vh = typeof window !== 'undefined' ? window.innerHeight : 800;
    springRef.current?.set(raw < 0 ? rubber(raw, vh * 0.45) : raw);
  }, []);

  const onHandlePointerRelease = useCallback(() => {
    if (!dragRef.current.active) return;
    dragRef.current.active = false;
    const spring = springRef.current;
    if (!spring) return;
    const v = vtRef.current.get().y;
    const flick = Math.abs(v) > 480;
    const closed = getClosedY();
    const lands = spring.value + project(v);
    if (lands > closed * 0.42) {
      if (isInstantRef.current || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        finishClose();
        return;
      }
      if (backdropRef.current) {
        backdropRef.current.style.pointerEvents = 'none';
      }
      const prevUpdate = spring.onUpdate;
      spring.onUpdate = (val, vel) => {
        prevUpdate?.(val, vel);
        if (val >= closed - 2 && !spring.active) {
          finishClose();
        }
      };
      spring.to(closed, { velocity: v, config: flick ? SPRINGS.snappy : SPRINGS.smooth });
    } else {
      spring.to(0, { velocity: v, config: flick ? SPRINGS.snappy : SPRINGS.smooth });
    }
  }, [finishClose]);

  const content = (
    <>
      <div
        ref={backdropRef}
        className={styles.sheetBackdrop}
        data-open="true"
        onClick={requestClose}
        aria-hidden="true"
      />
      <div
        ref={sheetRef}
        className={styles.sheet}
        role="dialog"
        aria-modal="true"
        aria-label={`${props.summary.name} design system details`}
      >
        <div
          ref={handleRef}
          className={styles.sheetHandleArea}
          onPointerDown={onHandlePointerDown}
          onPointerMove={onHandlePointerMove}
          onPointerUp={onHandlePointerRelease}
          onPointerCancel={onHandlePointerRelease}
          aria-label="Drag handle to dismiss"
        >
          <span className={styles.sheetHandle} aria-hidden="true" />
        </div>
        <DetailInner {...props} onClose={requestClose} />
      </div>
    </>
  );

  return typeof document !== 'undefined' ? createPortal(content, document.body) : content;
}

export function DesignSystemDetail(props: DesignSystemDetailProps): JSX.Element {
  const reduced = useReducedMotion();
  const animSpeed = useAppStore((s) => s.animSpeed);
  const isInstant = Boolean(reduced) || animSpeed === 'instant';

  if (props.isSheet) {
    return <MobileDetailSheet {...props} isInstant={isInstant} />;
  }

  return (
    <motion.aside
      key={props.summary.id}
      className={styles.inspector}
      initial={isInstant ? false : { opacity: 0, x: 10 }}
      animate={{ opacity: 1, x: 0 }}
      exit={isInstant ? { opacity: 0 } : { opacity: 0, x: 6 }}
      transition={isInstant ? { duration: 0.001 } : { duration: 0.2, ease: EASE_OUT }}
      aria-label={`${props.summary.name} design system details`}
    >
      <DetailInner {...props} />
    </motion.aside>
  );
}
