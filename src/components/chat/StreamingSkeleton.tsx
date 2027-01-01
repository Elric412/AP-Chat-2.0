/**
 * StreamingSkeleton — Premium first-token loading state.
 *
 * Leads with a live ThinkingOrb (the model's "presence") in whatever phase
 * best describes what it is doing while we wait for the first token, backed
 * by shimmering content lines that hint at the incoming response.
 */

import { motion } from 'framer-motion';
import { ThinkingOrb } from '../orb';
import type { OrbPhase } from '../orb';
import { orbStateForPhase } from '../orb';
import styles from './StreamingSkeleton.module.css';

type Ease4 = [number, number, number, number];
const EASE_OUT: Ease4 = [0.16, 1, 0.3, 1];

interface StreamingSkeletonProps {
  modelName?: string;
  /** Semantic phase — drives which orb animation shows. @default 'waiting' */
  phase?: OrbPhase;
}

const PHASE_VERB: Record<OrbPhase, string> = {
  waiting: 'is thinking',
  reasoning: 'is reasoning',
  searching: 'is searching the web',
  tool: 'is running a tool',
  connecting: 'is connecting agents',
  weaving: 'is synthesizing data',
  composing: 'is composing',
  listening: 'is listening',
  breathing: 'is ready',
  shaping: 'is formatting',
};

export function StreamingSkeleton({ modelName, phase = 'waiting' }: StreamingSkeletonProps): JSX.Element {
  const verb = PHASE_VERB[phase] || 'is thinking';

  return (
    <motion.div
      className={styles.skeleton}
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: -4 }}
      transition={{ duration: 0.28, ease: EASE_OUT }}
      aria-label={`${modelName ?? 'AI'} ${verb}`}
      role="status"
    >
      <div className={styles.header}>
        <span className={styles.orbWrap} aria-hidden="true">
          <ThinkingOrb state={orbStateForPhase(phase)} size={32} theme="auto" />
        </span>
        <div className={styles.typingIndicator}>
          <span className={styles.modelName}>{modelName ?? 'AI'}</span>
          <span className={styles.typingLabel}>{verb}</span>
        </div>
      </div>
      <div className={styles.lines}>
        <div className={styles.line} />
        <div className={styles.line} />
        <div className={styles.line} />
      </div>
    </motion.div>
  );
}
