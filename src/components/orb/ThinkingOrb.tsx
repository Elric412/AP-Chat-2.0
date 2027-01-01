import React, { Component, useEffect, useState } from 'react';
import { ThinkingOrb as BaseThinkingOrb } from 'thinking-orbs';
import type { ThinkingOrbProps, OrbState, OrbSize, OrbTheme } from './orb-types';
import { presetForSize } from './presets';

export type { ThinkingOrbProps, OrbState, OrbSize, OrbTheme } from './orb-types';

interface SafeThinkingOrbProps extends Omit<ThinkingOrbProps, 'size'> {
  size?: number;
}

class OrbErrorBoundary extends Component<{ fallbackSize: number; children: React.ReactNode }, { hasError: boolean }> {
  state = { hasError: false };
  static getDerivedStateFromError() {
    return { hasError: true };
  }
  componentDidCatch(error: unknown) {
    console.warn('[ThinkingOrb] Fallback triggered due to error:', error);
  }
  render() {
    if (this.state.hasError) {
      return (
        <span
          aria-hidden="true"
          style={{
            display: 'inline-block',
            width: this.props.fallbackSize,
            height: this.props.fallbackSize,
            borderRadius: '50%',
            background: 'var(--color-ai-thinking, #6366f1)',
            opacity: 0.35,
          }}
        />
      );
    }
    return this.props.children;
  }
}

/** Honour the OS reduced-motion preference without freezing the state change. */
function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(false);
  useEffect(() => {
    if (typeof matchMedia === 'undefined') return;
    const query = matchMedia('(prefers-reduced-motion: reduce)');
    const update = () => setReduced(query.matches);
    update();
    query.addEventListener?.('change', update);
    return () => query.removeEventListener?.('change', update);
  }, []);
  return reduced;
}

/** An unseen canvas should not keep painting frames. */
function useDocumentHidden(): boolean {
  const [hidden, setHidden] = useState(false);
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const update = () => setHidden(document.visibilityState === 'hidden');
    update();
    document.addEventListener('visibilitychange', update);
    return () => document.removeEventListener('visibilitychange', update);
  }, []);
  return hidden;
}

export const ThinkingOrb: React.FC<SafeThinkingOrbProps> = ({
  state = 'working',
  size = 64,
  theme = 'auto',
  className,
  paused,
  ...rest
}) => {
  const numericSize = typeof size === 'number' ? size : 64;
  const targetPreset: OrbSize = presetForSize(numericSize);
  const isCustomScaled = numericSize !== targetPreset;
  const reducedMotion = usePrefersReducedMotion();
  const documentHidden = useDocumentHidden();
  const effectivePaused = Boolean(paused) || reducedMotion || documentHidden;

  const validStates: OrbState[] = [
    'working',
    'searching',
    'solving',
    'listening',
    'connecting',
    'weaving',
    'composing',
    'breathing',
    'shaping',
  ];
  const safeState: OrbState = validStates.includes(state as OrbState) ? (state as OrbState) : 'working';

  const orbElement = (
    <BaseThinkingOrb
      state={safeState}
      size={targetPreset}
      theme={theme}
      className={className}
      paused={effectivePaused}
      {...(rest as Omit<ThinkingOrbProps, 'size' | 'state' | 'theme' | 'className' | 'paused'>)}
    />
  );

  if (isCustomScaled) {
    const scale = numericSize / targetPreset;
    return (
      <OrbErrorBoundary fallbackSize={numericSize}>
        <div
          style={{
            width: numericSize,
            height: numericSize,
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            overflow: 'hidden',
          }}
        >
          <div
            style={{
              transform: `scale(${scale})`,
              transformOrigin: 'center center',
              width: targetPreset,
              height: targetPreset,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            {orbElement}
          </div>
        </div>
      </OrbErrorBoundary>
    );
  }

  return (
    <OrbErrorBoundary fallbackSize={targetPreset}>
      {orbElement}
    </OrbErrorBoundary>
  );
};
