/**
 * PresetMenu — Bottom-sheet on mobile, centered modal on desktop
 * 
 * Agency-grade preset selector with grouped presets, parameter badges,
 * keyboard navigation (↑↓ Enter Esc, 1-9), and spring-physics motion.
 * Uses portal to avoid z-index issues.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { motion, AnimatePresence } from 'framer-motion';
import { Zap, Thermometer, Brain, Hash } from 'lucide-react';
import { getAllPresets, type Preset } from '../../constants/presets';
import type { InferenceParameters } from '../../types/parameters';
import { useMediaQuery } from '../../hooks/use-media-query';
import {
  EASE_OUT,
  EASE_SILK,
  SPRINGS,
  Spring,
  backdropTransition,
  createVelocityTracker,
  project,
  rubber,
} from '../../lib/motion';
import styles from './PresetMenu.module.css';

interface PresetMenuProps {
  open: boolean;
  onClose: () => void;
  onApply: (presetId: string) => void;
}

/* ── Category grouping ── */
const CATEGORY_ORDER = ['General Purpose', 'Coding', 'Writing', 'Analysis'] as const;

function categorize(presets: Preset[]): Map<string, Preset[]> {
  const map = new Map<string, Preset[]>();
  for (const p of presets) {
    const cat = inferCategory(p);
    if (!map.has(cat)) map.set(cat, []);
    map.get(cat)!.push(p);
  }
  return map;
}

function inferCategory(p: Preset): string {
  const id = p.id.toLowerCase();
  const name = p.name.toLowerCase();
  if (id.includes('code') || name.includes('code') || name.includes('review')) return 'Coding';
  if (id.includes('story') || id.includes('brainstorm') || name.includes('writing') || name.includes('creative') || name.includes('story') || name.includes('brainstorm') || name.includes('technical-writing')) return 'Writing';
  if (id.includes('analy') || id.includes('research') || name.includes('analy') || name.includes('research')) return 'Analysis';
  return 'General Purpose';
}

/* ── Parameter badge helpers ── */
function buildBadges(params: Partial<InferenceParameters>) {
  const badges: { label: string; type: string }[] = [];
  if (params.temperature != null) badges.push({ label: `T ${params.temperature}`, type: 'temp' });
  if (params.topP != null) badges.push({ label: `P ${params.topP}`, type: 'topp' });
  if (params.maxOutputTokens != null) badges.push({ label: `${(params.maxOutputTokens / 1024).toFixed(0)}K`, type: 'tokens' });
  if (params.thinkingEnabled) badges.push({ label: params.thinkingLevel ?? 'on', type: 'thinking' });
  if (params.seed != null) badges.push({ label: `#${params.seed}`, type: 'seed' });
  return badges;
}

export function PresetMenu({ open, onClose, onApply }: PresetMenuProps) {
  const [selectedIdx, setSelectedIdx] = useState(0);
  const menuRef = useRef<HTMLDivElement>(null);
  const headerRef = useRef<HTMLDivElement>(null);
  const backdropRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const dragClosingRef = useRef(false);
  const isMobile = useMediaQuery('(max-width: 768px)');

  const presets = useMemo(() => getAllPresets(), []);
  const grouped = useMemo(() => categorize(presets), [presets]);

  // Flat ordered list for keyboard nav
  const flatList = useMemo(() => {
    const result: Preset[] = [];
    for (const cat of CATEGORY_ORDER) {
      const items = grouped.get(cat);
      if (items) result.push(...items);
    }
    for (const [cat, items] of grouped) {
      if (!(CATEGORY_ORDER as readonly string[]).includes(cat)) result.push(...items);
    }
    return result;
  }, [grouped]);

  useEffect(() => {
    if (open) setSelectedIdx(0);
  }, [open]);

  useEffect(() => {
    if (!open || !bodyRef.current) return;
    const items = bodyRef.current.querySelectorAll('[data-preset-idx]');
    const target = items[selectedIdx] as HTMLElement | undefined;
    target?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [selectedIdx, open]);

  useEffect(() => {
    if (!open) return;
    const handler = (e: KeyboardEvent) => {
      switch (e.key) {
        case 'ArrowDown':
          e.preventDefault();
          setSelectedIdx((i) => Math.min(i + 1, flatList.length - 1));
          break;
        case 'ArrowUp':
          e.preventDefault();
          setSelectedIdx((i) => Math.max(i - 1, 0));
          break;
        case 'Enter':
          e.preventDefault();
          if (flatList[selectedIdx]) onApply(flatList[selectedIdx].id);
          break;
        case 'Escape':
          e.preventDefault();
          onClose();
          break;
        default:
          if (/^[1-9]$/.test(e.key)) {
            const idx = parseInt(e.key) - 1;
            if (idx < flatList.length) {
              e.preventDefault();
              onApply(flatList[idx].id);
            }
          }
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [open, selectedIdx, flatList, onApply, onClose]);

  useEffect(() => {
    if (!open) return;
    const handler = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [open, onClose]);

  // R12 mobile bottom-sheet swipe-to-dismiss
  useEffect(() => {
    if (!open || !isMobile) {
      dragClosingRef.current = false;
      return;
    }
    dragClosingRef.current = false;
    const headerEl = headerRef.current;
    const menuEl = menuRef.current;
    if (!headerEl || !menuEl) return;

    const ySpring = new Spring(0, {
      ...SPRINGS.smooth,
      precision: 0.05,
      onUpdate: (v) => {
        menuEl.style.transform = `translate3d(0, ${v}px, 0)`;
        const backdropEl = backdropRef.current;
        const h = menuEl.offsetHeight || 360;
        if (backdropEl) {
          backdropEl.style.opacity = String(Math.max(0, Math.min(1, 1 - Math.max(0, v) / h)));
        }
      },
    });
    const vt = createVelocityTracker();
    let dragging = false;
    let pointerId = -1;
    let startY = 0;
    let grabY = 0;
    let closeTimer: number | undefined;

    const onDown = (e: PointerEvent) => {
      if (!e.isPrimary) return;
      dragging = true;
      pointerId = e.pointerId;
      headerEl.setPointerCapture?.(e.pointerId);
      ySpring.stop();
      startY = e.clientY;
      grabY = ySpring.value;
      vt.reset();
      vt.add(e.clientX, e.clientY);
    };

    const onMove = (e: PointerEvent) => {
      if (!dragging || e.pointerId !== pointerId) return;
      vt.add(e.clientX, e.clientY);
      const raw = grabY + (e.clientY - startY);
      ySpring.set(raw < 0 ? rubber(raw, window.innerHeight || 800) : raw);
    };

    const onRelease = (e: PointerEvent) => {
      if (!dragging || e.pointerId !== pointerId) return;
      dragging = false;
      try {
        if (headerEl.hasPointerCapture?.(e.pointerId)) headerEl.releasePointerCapture(e.pointerId);
      } catch {
        /* ignore */
      }
      const vy = vt.get().y;
      const flick = Math.abs(vy) > 500;
      const h = menuEl.offsetHeight || 360;
      const lands = ySpring.value + project(vy);
      if (lands > h * 0.45) {
        dragClosingRef.current = true;
        ySpring.to(h + 32, { velocity: vy, config: flick ? SPRINGS.snappy : SPRINGS.smooth });
        closeTimer = window.setTimeout(onClose, 180);
      } else {
        ySpring.to(0, { velocity: vy, config: flick ? SPRINGS.snappy : SPRINGS.smooth });
      }
    };

    headerEl.addEventListener('pointerdown', onDown);
    headerEl.addEventListener('pointermove', onMove);
    headerEl.addEventListener('pointerup', onRelease);
    headerEl.addEventListener('pointercancel', onRelease);
    return () => {
      if (closeTimer) clearTimeout(closeTimer);
      ySpring.dispose();
      headerEl.removeEventListener('pointerdown', onDown);
      headerEl.removeEventListener('pointermove', onMove);
      headerEl.removeEventListener('pointerup', onRelease);
      headerEl.removeEventListener('pointercancel', onRelease);
    };
  }, [open, isMobile, onClose]);

  // Asymmetric curves: mobile uses sheet curve, desktop uses centered crisp modal
  const menuVariants = isMobile
    ? {
        initial: { y: '100%', opacity: 0.9 },
        animate: { y: 0, opacity: 1 },
        exit: { y: '100%', opacity: 0 },
      }
    : {
        initial: { opacity: 0, y: 8, scale: 0.96 },
        animate: { opacity: 1, y: 0, scale: 1 },
        exit: { opacity: 0, y: 4, scale: 0.97 },
      };

  const menuTransition = isMobile
    ? { duration: 0.36, ease: EASE_SILK }
    : { duration: 0.22, ease: EASE_OUT };

  const exitTransition = isMobile
    ? { duration: 0.22, ease: EASE_SILK }
    : { duration: 0.14, ease: EASE_OUT };

  let globalIdx = 0;

  return createPortal(
    <AnimatePresence>
      {open && (
        <>
          <motion.div
            ref={backdropRef}
            className={styles.backdrop}
            initial={backdropTransition.initial}
            animate={backdropTransition.animate}
            exit={dragClosingRef.current ? { opacity: 0, transition: { duration: 0.05 } } : backdropTransition.exit}
          />
          <motion.div
            ref={menuRef}
            className={styles.menu}
            {...menuVariants}
            transition={menuTransition}
            exit={
              dragClosingRef.current
                ? { opacity: 0, transition: { duration: 0.05 } }
                : { ...menuVariants.exit, transition: exitTransition }
            }
          >
            {/* Header */}
            <div ref={headerRef} className={styles.header}>
              {isMobile && <div className={styles.mobileDragHandle} aria-hidden="true" />}
              <div className={styles.headerRow}>
                <div className={styles.headerLeft}>
                  <div className={styles.headerIcon}>
                    <Zap size={16} />
                  </div>
                  <span className={styles.headerTitle}>Quick Presets</span>
                </div>
                <span className={styles.headerHint}>{flatList.length} presets</span>
              </div>
            </div>

            {/* Scrollable body */}
            <div className={styles.body} ref={bodyRef}>
              {CATEGORY_ORDER.map((cat) => {
                const items = grouped.get(cat);
                if (!items || items.length === 0) return null;
                return (
                  <div key={cat} className={styles.category}>
                    <div className={styles.categoryLabel}>
                      {cat}
                      <span className={styles.categoryLine} />
                    </div>
                    {items.map((preset) => {
                      const idx = globalIdx++;
                      const badges = buildBadges(preset.parameters);
                      return (
                        <button
                          key={preset.id}
                          className={styles.item}
                          data-selected={selectedIdx === idx}
                          data-preset-idx={idx}
                          onClick={() => onApply(preset.id)}
                          onMouseEnter={() => setSelectedIdx(idx)}
                          type="button"
                        >
                          <span className={styles.shortcutKey}>
                            {idx < 9 ? idx + 1 : '·'}
                          </span>
                          <div className={styles.itemContent}>
                            <span className={styles.itemName}>{preset.name}</span>
                            <span className={styles.itemDesc}>{preset.description}</span>
                            {badges.length > 0 && (
                              <div className={styles.badges}>
                                {badges.map((b, i) => (
                                  <span key={i} className={styles.badge} data-type={b.type}>
                                    {b.type === 'temp' && <Thermometer size={9} />}
                                    {b.type === 'thinking' && <Brain size={9} />}
                                    {b.type === 'seed' && <Hash size={9} />}
                                    {b.label}
                                  </span>
                                ))}
                              </div>
                            )}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                );
              })}
            </div>

            {/* Footer with keyboard hints */}
            <div className={styles.footer}>
              <div className={styles.footerHint}>
                <span className={styles.footerKbd}>
                  <span className={styles.kbdKey}>↑</span>
                  <span className={styles.kbdKey}>↓</span>
                  navigate
                </span>
                <span className={styles.footerKbd}>
                  <span className={styles.kbdKey}>↵</span>
                  apply
                </span>
                <span className={styles.footerKbd}>
                  <span className={styles.kbdKey}>1</span>–<span className={styles.kbdKey}>9</span>
                  quick
                </span>
                <span className={styles.footerKbd}>
                  <span className={styles.kbdKey}>esc</span>
                  close
                </span>
              </div>
            </div>
          </motion.div>
        </>
      )}
    </AnimatePresence>,
    document.body
  );
}
