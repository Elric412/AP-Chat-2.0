/**
 * ThinkingOrbStatus — the smart, context-aware wrapper around <ThinkingOrb>.
 *
 * Maps semantic execution phases to the corresponding hand-tuned animation:
 *
 *   reasoning   → `solving`    (bands scramble, then click back — deduction)
 *   searching   → `searching`  (a scan meridian sweeps a dotted globe)
 *   tool        → `working`    (particles running orbits — machinery at work)
 *   connecting  → `connecting` (a constellation wires itself — swarm/agents)
 *   weaving     → `weaving`    (three strands plait around the sphere)
 *   composing   → `composing`  (an undulating sash — text being written)
 *   listening   → `listening`  (a waveform through the rings — voice/audio)
 *   breathing   → `breathing`  (a ring slowly morphing — idle / standby)
 *   shaping     → `shaping`    (circle → triangle → square — structuring)
 *   waiting     → `working`    (first-token latency)
 */

import { useEffect, useState } from 'react';
import { motion, useReducedMotion } from 'framer-motion';
import { ThinkingOrb } from './ThinkingOrb';
import type { OrbState, OrbTheme } from './orb-types';

export type OrbPhase =
  | 'waiting'
  | 'reasoning'
  | 'searching'
  | 'tool'
  | 'connecting'
  | 'weaving'
  | 'composing'
  | 'listening'
  | 'breathing'
  | 'shaping';

const PHASE_TO_STATE: Record<OrbPhase, OrbState> = {
  waiting: 'working',
  reasoning: 'solving',
  searching: 'searching',
  tool: 'working',
  connecting: 'connecting',
  weaving: 'weaving',
  composing: 'composing',
  listening: 'listening',
  breathing: 'breathing',
  shaping: 'shaping',
};

const PHASE_LABEL: Record<OrbPhase, string> = {
  waiting: 'Thinking',
  reasoning: 'Reasoning',
  searching: 'Searching the web',
  tool: 'Running tool',
  connecting: 'Connecting agents',
  weaving: 'Synthesizing',
  composing: 'Composing response',
  listening: 'Listening',
  breathing: 'Ready',
  shaping: 'Formatting',
};

/** Resolve a semantic phase to its tuned orb animation. */
export function orbStateForPhase(phase: OrbPhase): OrbState {
  return PHASE_TO_STATE[phase] || 'working';
}

interface ThinkingOrbStatusProps {
  phase: OrbPhase;
  /** Rendered size in CSS pixels; any value is downscaled crisply. */
  size?: number;
  theme?: OrbTheme;
  /** When true, cycle the label through an ellipsis for a live feel. */
  animatedLabel?: boolean;
  /** Show the text label next to the orb. @default true */
  showLabel?: boolean;
  /** Epoch ms when this phase started — renders a live elapsed timer. */
  startedAt?: number;
  /** Optional secondary line (tool name, query, source count). */
  detail?: string;
  className?: string;
  speed?: number;
  paused?: boolean;
}

export function ThinkingOrbStatus({
  phase,
  size = 20,
  theme = 'auto',
  animatedLabel = false,
  showLabel = true,
  startedAt,
  detail,
  className,
  speed = 1,
  paused = false,
}: ThinkingOrbStatusProps): JSX.Element {
  const label = PHASE_LABEL[phase] || 'Thinking';
  const reducedMotion = useReducedMotion();
  const [elapsed, setElapsed] = useState(0);

  useEffect(() => {
    if (startedAt === undefined) {
      setElapsed(0);
      return;
    }
    const tick = () => setElapsed(Math.max(0, Math.floor((Date.now() - startedAt) / 1000)));
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [startedAt]);

  const ariaLabel = startedAt !== undefined && elapsed > 0
    ? `${label}, ${elapsed} seconds`
    : `${label}…`;

  return (
    <span
      className={className}
      role="status"
      aria-label={ariaLabel}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: size >= 40 ? 10 : 7,
        minWidth: 0,
      }}
    >
      <ThinkingOrb
        state={orbStateForPhase(phase)}
        size={size}
        theme={theme}
        speed={speed}
        paused={paused}
        aria-hidden="true"
      />
      {showLabel && (
        <span
          style={{
            display: 'inline-flex',
            alignItems: 'baseline',
            gap: 4,
            minWidth: 0,
            fontSize: size >= 40 ? 'var(--text-label, 0.875rem)' : 'var(--text-caption, 0.8125rem)',
            fontWeight: 500,
            letterSpacing: '-0.01em',
            color: 'var(--color-text-2, #6b7280)',
            fontVariantNumeric: 'tabular-nums',
          }}
        >
          <motion.span
            key={phase}
            initial={reducedMotion ? false : { opacity: 0, y: 3, filter: 'blur(2px)' }}
            animate={{ opacity: 1, y: 0, filter: 'blur(0px)' }}
            transition={{ duration: reducedMotion ? 0 : 0.18, ease: [0.16, 1, 0.3, 1] }}
            style={{ whiteSpace: 'nowrap' }}
          >
            {label}
          </motion.span>
          {animatedLabel ? <AnimatedEllipsis /> : <span aria-hidden="true">…</span>}
          {startedAt !== undefined && elapsed > 0 && (
            <span
              style={{
                marginLeft: 2,
                color: 'var(--color-text-3, #9ca3af)',
                fontWeight: 400,
                fontVariantNumeric: 'tabular-nums',
              }}
            >
              {elapsed}s
            </span>
          )}
          {detail && (
            <span
              style={{
                color: 'var(--color-text-3, #9ca3af)',
                fontWeight: 400,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              · {detail}
            </span>
          )}
        </span>
      )}
    </span>
  );
}

/**
 * A three-state ellipsis that steps once per ~450ms. Kept deliberately
 * cheap (a single interval, no layout thrash) and honours reduced motion by
 * settling on a static "…".
 */
function AnimatedEllipsis(): JSX.Element {
  const [dots, setDots] = useState(3);

  useEffect(() => {
    if (typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches) {
      setDots(3);
      return;
    }
    const id = setInterval(() => setDots((d) => (d % 3) + 1), 450);
    return () => clearInterval(id);
  }, []);

  // Reserve the width of three dots so the label never shifts (tabular feel).
  return (
    <span aria-hidden="true" style={{ display: 'inline-block', width: '1.1ch', textAlign: 'left' }}>
      {'.'.repeat(dots)}
    </span>
  );
}
