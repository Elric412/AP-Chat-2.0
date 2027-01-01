import { useCallback, useEffect, useId, useMemo, useRef } from 'react';
import { motion } from 'framer-motion';
import { RotateCcw } from 'lucide-react';
import { useAppStore } from '../../store';
import { findModel } from '../../constants/model-registry';
import { thinkingLevelToInference, useThinkingPref } from '../../lib/composer-gates';
import { getWorkspaceMotion } from '../../lib/motion';
import type { ThinkingLevel } from '../../lib/models';
import type { InferenceParameters } from '../../types/parameters';
import styles from './ParameterDrawer.module.css';

interface ParametersPanelContentProps {
  className?: string;
}

export function ParametersPanelContent({ className }: ParametersPanelContentProps): JSX.Element {
  const layoutScopeId = useId();
  const animSpeed = useAppStore((s) => s.animSpeed);
  const wsMotion = useMemo(() => getWorkspaceMotion(animSpeed), [animSpeed]);
  const params = useAppStore((s) => s.inferenceParams);
  const setParams = useAppStore((s) => s.setInferenceParams);
  const selectedModelId = useAppStore((s) => s.selectedModelId);

  const [thinking, setThinking] = useThinkingPref();
  const lastLevelRef = useRef<Exclude<ThinkingLevel, 'none'>>(
    thinking === 'none' ? 'medium' : thinking,
  );
  useEffect(() => {
    if (thinking !== 'none') lastLevelRef.current = thinking;
  }, [thinking]);
  const thinkingOn = thinking !== 'none';

  const model = useMemo(() => findModel(selectedModelId), [selectedModelId]);
  const caps = model?.capabilities;

  const update = useCallback(
    (partial: Partial<InferenceParameters>) => setParams({ ...params, ...partial }),
    [params, setParams],
  );

  const reset = useCallback(() => {
    setThinking('low');
    setParams({ ...thinkingLevelToInference('low') });
  }, [setParams, setThinking]);

  return (
    <div className={className ?? styles.drawerBody}>
      <div className={styles.paramGroup}>
        <label className={styles.paramLabel}>
          Temperature
          <span className={styles.paramValue}>{params.temperature ?? 'auto'}</span>
        </label>
        <input
          className={styles.slider}
          type="range"
          min={0}
          max={2}
          step={0.05}
          value={params.temperature ?? 1}
          onChange={(e) => update({ temperature: parseFloat(e.target.value) })}
          aria-label="Temperature"
        />
      </div>

      <div className={styles.paramGroup}>
        <label className={styles.paramLabel}>
          Top P
          <span className={styles.paramValue}>{params.topP ?? 'auto'}</span>
        </label>
        <input
          className={styles.slider}
          type="range"
          min={0}
          max={1}
          step={0.05}
          value={params.topP ?? 1}
          onChange={(e) => update({ topP: parseFloat(e.target.value) })}
          aria-label="Top P"
        />
      </div>

      {caps?.supportsTopK && (
        <div className={styles.paramGroup}>
          <label className={styles.paramLabel}>
            Top K
            <span className={styles.paramValue}>{params.topK ?? 'off'}</span>
          </label>
          <input
            className={styles.slider}
            type="range"
            min={1}
            max={100}
            step={1}
            value={params.topK ?? 40}
            onChange={(e) => update({ topK: parseInt(e.target.value, 10) })}
            aria-label="Top K"
          />
        </div>
      )}

      <div className={styles.paramGroup}>
        <label className={styles.paramLabel}>
          Max Tokens
          <span className={styles.paramValue}>
            {params.maxOutputTokens == null ? 'Dynamic (auto)' : params.maxOutputTokens.toLocaleString()}
          </span>
        </label>
        <div className={styles.dynamicTokenRow}>
          <button
            className={styles.tokenModeBtn}
            data-active={params.maxOutputTokens == null}
            onClick={() => update({ maxOutputTokens: null })}
            type="button"
          >
            {params.maxOutputTokens == null && (
              <motion.span
                layoutId={`params-token-mode-${layoutScopeId}`}
                className={styles.pillBg}
                transition={wsMotion.spring}
                aria-hidden="true"
              />
            )}
            <span className={styles.pillLabel}>Dynamic</span>
          </button>
          <button
            className={styles.tokenModeBtn}
            data-active={params.maxOutputTokens != null}
            onClick={() => update({ maxOutputTokens: model?.maxOutputTokens ?? 8192 })}
            type="button"
          >
            {params.maxOutputTokens != null && (
              <motion.span
                layoutId={`params-token-mode-${layoutScopeId}`}
                className={styles.pillBg}
                transition={wsMotion.spring}
                aria-hidden="true"
              />
            )}
            <span className={styles.pillLabel}>Custom</span>
          </button>
        </div>
        <div
          className="t-disclosure"
          data-open={params.maxOutputTokens != null}
          {...(params.maxOutputTokens == null ? { inert: '' } : {})}
        >
          <div className="t-disclosure-inner">
            <input
              className={styles.tokenInput}
              type="number"
              min={1}
              step={256}
              value={params.maxOutputTokens ?? model?.maxOutputTokens ?? 8192}
              onChange={(e) => {
                const val = parseInt(e.target.value, 10);
                if (!isNaN(val) && val > 0) update({ maxOutputTokens: val });
              }}
              aria-label="Custom max output tokens"
            />
          </div>
        </div>
        <span className={styles.paramHint}>
          Dynamic lets the model decide. No artificial cap applied.
        </span>
      </div>

      {caps?.supportsFrequencyPenalty && (
        <div className={styles.paramGroup}>
          <label className={styles.paramLabel}>
            Frequency Penalty
            <span className={styles.paramValue}>{params.frequencyPenalty ?? 0}</span>
          </label>
          <input
            className={styles.slider}
            type="range"
            min={-2}
            max={2}
            step={0.1}
            value={params.frequencyPenalty ?? 0}
            onChange={(e) => update({ frequencyPenalty: parseFloat(e.target.value) })}
            aria-label="Frequency penalty"
          />
        </div>
      )}

      {caps?.supportsPresencePenalty && (
        <div className={styles.paramGroup}>
          <label className={styles.paramLabel}>
            Presence Penalty
            <span className={styles.paramValue}>{params.presencePenalty ?? 0}</span>
          </label>
          <input
            className={styles.slider}
            type="range"
            min={-2}
            max={2}
            step={0.1}
            value={params.presencePenalty ?? 0}
            onChange={(e) => update({ presencePenalty: parseFloat(e.target.value) })}
            aria-label="Presence penalty"
          />
        </div>
      )}

      {caps?.supportsRepetitionPenalty && (
        <div className={styles.paramGroup}>
          <label className={styles.paramLabel}>
            Repetition Penalty
            <span className={styles.paramValue}>{params.repetitionPenalty ?? 1}</span>
          </label>
          <input
            className={styles.slider}
            type="range"
            min={1}
            max={2}
            step={0.05}
            value={params.repetitionPenalty ?? 1}
            onChange={(e) => update({ repetitionPenalty: parseFloat(e.target.value) })}
            aria-label="Repetition penalty"
          />
        </div>
      )}

      {caps?.supportsThinking && (
        <>
          <div className={styles.toggleRow}>
            <span className={styles.toggleLabel}>Extended Thinking</span>
            <button
              className={styles.toggle}
              data-on={thinkingOn}
              onClick={() => {
                const next = thinkingOn ? 'none' : lastLevelRef.current;
                setThinking(next);
                update({
                  thinkingEnabled: next !== 'none',
                  thinkingLevel: next !== 'none' ? next : 'medium',
                });
              }}
              type="button"
              role="switch"
              aria-checked={thinkingOn}
              aria-label="Toggle thinking"
            >
              <span className={styles.toggleThumb} />
            </button>
          </div>
          <div
            className="t-disclosure"
            data-open={thinkingOn}
            {...(!thinkingOn ? { inert: '' } : {})}
          >
            <div className="t-disclosure-inner">
              <div className={styles.paramGroup}>
                <span className={styles.paramLabel}>Thinking Level</span>
                <div className={styles.thinkingLevels}>
                  {(['low', 'medium', 'high', 'x-high'] as const).map((level) => {
                    const active = thinking === level;
                    return (
                      <button
                        key={level}
                        className={`${styles.levelButton} t-tap`}
                        data-active={active}
                        onClick={() => {
                          setThinking(level);
                          update({ thinkingEnabled: true, thinkingLevel: level });
                        }}
                        type="button"
                      >
                        {active && (
                          <motion.span
                            layoutId={`params-thinking-${layoutScopeId}`}
                            className={styles.pillBg}
                            transition={wsMotion.spring}
                            aria-hidden="true"
                          />
                        )}
                        <span className={styles.pillLabel}>{level}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          </div>
        </>
      )}

      <div className={styles.toggleRow}>
        <span className={styles.toggleLabel}>Stream Response</span>
        <button
          className={styles.toggle}
          data-on={params.streamEnabled}
          onClick={() => update({ streamEnabled: !params.streamEnabled })}
          type="button"
          role="switch"
          aria-checked={params.streamEnabled}
          aria-label="Toggle streaming"
        >
          <span className={styles.toggleThumb} />
        </button>
      </div>

      <button className={styles.resetButton} onClick={reset} type="button">
        <RotateCcw size={14} aria-hidden="true" />
        Reset to Defaults
      </button>
    </div>
  );
}
