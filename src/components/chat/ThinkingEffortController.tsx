/**
 * ThinkingEffortController
 * 
 * Smart reasoning depth and thinking budget controller embedded right in the chat bar.
 * Uses a viewport-clamped React Portal to guarantee the popover is never clipped by
 * overflow:hidden containers or screen boundaries.
 */

import React, { useState, useRef, useEffect, useLayoutEffect, useCallback, useMemo } from 'react';
import { createPortal } from 'react-dom';
import { motion, AnimatePresence } from 'framer-motion';
import { Sparkles, Check, Zap } from 'lucide-react';
import { useAppStore } from '../../store';
import { BrainIcon } from '../icons/brain-icon';
import { MODEL_REGISTRY, findModel } from '../../constants/model-registry';
import { useThinkingPref } from '../../lib/composer-gates';
import { backdropTransition, popoverMotion, tapSubtle } from '../../lib/motion';
import styles from './ThinkingEffortController.module.css';

export interface ThinkingEffortControllerProps {
  disabled?: boolean;
  className?: string;
}

export type EffortLevel = 'low' | 'medium' | 'high' | 'x-high';

export const THINKING_LEVELS: Array<{
  id: EffortLevel;
  label: string;
  tokens: string;
  bars: number;
  description: string;
}> = [
  { id: 'low', label: 'Low Effort', tokens: '~1,024 tokens', bars: 1, description: 'Fast reasoning for simple checks & concise answers' },
  { id: 'medium', label: 'Medium Effort', tokens: '~4,096 tokens', bars: 2, description: 'Balanced chain-of-thought (Recommended)' },
  { id: 'high', label: 'High Effort', tokens: '~16,384 tokens', bars: 3, description: 'Deep analysis for complex problems & code' },
  { id: 'x-high', label: 'Max (Exhaustive)', tokens: '~64,000 tokens', bars: 4, description: 'Maximum exploration and rigorous verification' },
];

interface PopoverPosition {
  left: number;
  bottom: number;
  width: number;
}

export function ThinkingEffortController({
  disabled = false,
  className,
}: ThinkingEffortControllerProps): JSX.Element {
  const [isOpen, setIsOpen] = useState(false);
  const [position, setPosition] = useState<PopoverPosition>({ left: 0, bottom: 0, width: 300 });
  const triggerRef = useRef<HTMLButtonElement>(null);

  const selectedModelId = useAppStore((s) => s.selectedModelId);
  const setSelectedModelId = useAppStore((s) => s.setSelectedModelId);
  const inferenceParams = useAppStore((s) => s.inferenceParams);
  const setInferenceParams = useAppStore((s) => s.setInferenceParams);
  const [thinking, setThinking] = useThinkingPref();

  const model = useMemo(
    () => findModel(selectedModelId),
    [selectedModelId]
  );

  const supportsThinking = model?.capabilities.supportsThinking ?? false;
  const effectiveEnabled =
    inferenceParams.thinkingEnabled !== undefined
      ? inferenceParams.thinkingEnabled
      : thinking !== 'none';
  const isEnabled = supportsThinking && effectiveEnabled;
  const currentLevel: EffortLevel =
    inferenceParams.thinkingLevel && inferenceParams.thinkingLevel !== 'auto'
      ? inferenceParams.thinkingLevel
      : (thinking !== 'none' ? thinking : 'medium');

  const currentLevelData = useMemo(() => {
    return THINKING_LEVELS.find((l) => l.id === currentLevel) || THINKING_LEVELS[1];
  }, [currentLevel]);

  // Compute safe viewport-clamped position
  const computePosition = useCallback((): PopoverPosition | null => {
    if (!triggerRef.current) return null;
    const rect = triggerRef.current.getBoundingClientRect();
    const popoverWidth = Math.min(308, window.innerWidth - 24);
    
    // Position 8px above the button
    const bottom = window.innerHeight - rect.top + 8;
    
    // Center-align horizontally with the trigger button, then clamp strictly inside viewport
    const triggerCenter = rect.left + rect.width / 2;
    let left = triggerCenter - popoverWidth / 2;
    
    // Clamp to at least 12px from screen edges
    const minLeft = 12;
    const maxLeft = window.innerWidth - popoverWidth - 12;
    left = Math.max(minLeft, Math.min(left, maxLeft));

    return { left, bottom, width: popoverWidth };
  }, []);

  const handleToggleOpen = useCallback(() => {
    if (!isOpen) {
      const pos = computePosition();
      if (pos) setPosition(pos);
      setIsOpen(true);
    } else {
      setIsOpen(false);
    }
  }, [isOpen, computePosition]);

  useLayoutEffect(() => {
    if (isOpen) {
      const pos = computePosition();
      if (pos) setPosition(pos);

      const handleUpdate = () => {
        const nextPos = computePosition();
        if (nextPos) setPosition(nextPos);
      };

      window.addEventListener('resize', handleUpdate, { passive: true });
      window.addEventListener('scroll', handleUpdate, { passive: true, capture: true });
      return () => {
        window.removeEventListener('resize', handleUpdate);
        window.removeEventListener('scroll', handleUpdate, { capture: true });
      };
    }
  }, [isOpen, computePosition]);

  // Escape key handler
  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setIsOpen(false);
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [isOpen]);

  const handleToggleEnabled = useCallback(() => {
    if (!supportsThinking) return;
    const nextEnabled = !effectiveEnabled;
    setThinking(nextEnabled ? currentLevel : 'none');
    setInferenceParams({
      ...inferenceParams,
      thinkingEnabled: nextEnabled,
      thinkingLevel: currentLevel,
    });
  }, [supportsThinking, effectiveEnabled, inferenceParams, currentLevel, setInferenceParams, setThinking]);

  const handleSelectLevel = useCallback(
    (level: EffortLevel) => {
      setThinking(level);
      setInferenceParams({
        ...inferenceParams,
        thinkingEnabled: true,
        thinkingLevel: level,
      });
      setIsOpen(false);
    },
    [inferenceParams, setInferenceParams, setThinking]
  );

  const handleSwitchToThinkingModel = useCallback(() => {
    const thinkingModel =
      MODEL_REGISTRY.find((m) => m.id === 'gemini-3.1-flash-lite') ??
      MODEL_REGISTRY.find((m) => m.capabilities.supportsThinking && !m.deprecated && !m.isLegacy);
    if (thinkingModel) {
      setSelectedModelId(thinkingModel.id);
      setThinking('medium');
      setInferenceParams({
        ...inferenceParams,
        thinkingEnabled: true,
        thinkingLevel: 'medium',
      });
      setIsOpen(false);
    }
  }, [inferenceParams, setInferenceParams, setSelectedModelId, setThinking]);

  return (
    <div className={`${styles.container}${className ? ` ${className}` : ''}`}>
      {/* Action Bar Trigger Button */}
      <motion.button
        ref={triggerRef}
        type="button"
        className={`${styles.triggerBtn} t-tap`}
        data-active={isEnabled}
        onClick={handleToggleOpen}
        disabled={disabled}
        aria-expanded={isOpen}
        aria-controls="thinking-effort-popover"
        whileTap={tapSubtle}
        title={
          supportsThinking
            ? isEnabled
              ? `Extended Thinking ON (${currentLevelData.label})`
              : 'Configure Extended Thinking'
            : 'Extended Thinking not supported by this model'
        }
      >
        <span className={styles.iconWrapper}>
          {isEnabled ? (
            <Sparkles size={13} className={styles.sparkleIcon} />
          ) : (
            <BrainIcon size={15} className={styles.brainIcon} aria-hidden="true" />
          )}
        </span>

        <span className={styles.label}>
          {isEnabled ? (
            currentLevel === 'low' ? 'Think: Low' :
            currentLevel === 'medium' ? 'Think: Med' :
            currentLevel === 'high' ? 'Think: High' :
            'Think: Max'
          ) : (
            'Think'
          )}
        </span>

        {/* 4-Bar Mini Meter */}
        {isEnabled && (
          <span className={styles.miniMeter} aria-hidden="true">
            {[1, 2, 3, 4].map((bar) => (
              <span
                key={bar}
                className={styles.meterBar}
                style={{ height: `${bar * 2 + 1}px` }}
                data-active={bar <= currentLevelData.bars}
              />
            ))}
          </span>
        )}
      </motion.button>

      {/* Viewport-Clamped Floating Popover via Portal */}
      {typeof document !== 'undefined' &&
        createPortal(
          <AnimatePresence>
            {isOpen && (
              <motion.div
                key="thinking-backdrop"
                className={styles.backdrop}
                onClick={() => setIsOpen(false)}
                aria-hidden="true"
                {...backdropTransition}
              />
            )}
            {isOpen && (
              <motion.div
                key="thinking-popover"
                className={styles.popover}
                style={{
                  position: 'fixed',
                  left: `${position.left}px`,
                  bottom: `${position.bottom}px`,
                  width: `${position.width}px`,
                  transformOrigin: 'bottom center',
                }}
                {...popoverMotion(6)}
                role="region"
                id="thinking-effort-popover"
                aria-label="Extended Thinking Controls"
              >
                  <div className={styles.popoverHeader}>
                    <div className={styles.popoverTitleRow}>
                      <BrainIcon size={16} className={styles.headerBrainIcon} aria-hidden="true" />
                      <div>
                        <div className={styles.popoverTitle}>Thinking Effort</div>
                        <div className={styles.popoverSub}>
                          {model?.displayName || 'Active Model'}
                        </div>
                      </div>
                    </div>

                    {supportsThinking && (
                      <button
                        type="button"
                        role="switch"
                        aria-checked={isEnabled}
                        className={styles.switch}
                        data-checked={isEnabled}
                        onClick={handleToggleEnabled}
                        title="Toggle Thinking"
                      >
                        <span className={styles.switchThumb} />
                      </button>
                    )}
                  </div>

                  {supportsThinking ? (
                    <div className={styles.levelGrid}>
                      {THINKING_LEVELS.map((lvl) => {
                        const isSelected = isEnabled && currentLevel === lvl.id;
                        return (
                          <button
                            key={lvl.id}
                            type="button"
                            className={styles.levelOption}
                            data-selected={isSelected}
                            onClick={() => handleSelectLevel(lvl.id)}
                          >
                            <div className={styles.levelOptionInfo}>
                              <div className={styles.levelOptionTitle}>
                                <span>{lvl.label}</span>
                                <span className={styles.levelBarsMeter}>
                                  {[1, 2, 3, 4].map((b) => (
                                    <span
                                      key={b}
                                      className={styles.levelBar}
                                      data-active={b <= lvl.bars}
                                      style={{ height: `${b * 2.5 + 2}px` }}
                                    />
                                  ))}
                                </span>
                              </div>
                              <div className={styles.levelOptionTokens}>
                                {lvl.tokens} · {lvl.description}
                              </div>
                            </div>

                            <div className={styles.levelOptionMeta}>
                              {isSelected && <Check size={13} className={styles.checkIcon} />}
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  ) : (
                    <div className={styles.unsupportedCard}>
                      <div>
                        <strong>{model?.displayName || 'Current model'}</strong> does not have native chain-of-thought or reasoning budget controls.
                      </div>
                      <button
                        type="button"
                        className={styles.switchModelBtn}
                        onClick={handleSwitchToThinkingModel}
                      >
                        <Zap size={13} />
                        Switch to Reasoning Model
                      </button>
                    </div>
                  )}
                </motion.div>
            )}
          </AnimatePresence>,
          document.body
        )}
    </div>
  );
}

export default ThinkingEffortController;
