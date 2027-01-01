import { useMemo, useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { Check, Copy, Maximize2, Pause, Play } from 'lucide-react';
import { useAppStore } from '../../../store';
import { getWorkspaceMotion } from '../../../lib/motion';
import { ORB_STATES, ThinkingOrb, type OrbSize, type OrbState, type OrbTheme } from '../../orb';
import styles from './OrbsPanelView.module.css';

interface OrbsPanelViewProps {
  onExpandPlayground?: () => void;
}

export function OrbsPanelView({ onExpandPlayground }: OrbsPanelViewProps): JSX.Element {
  const animSpeed = useAppStore((s) => s.animSpeed);
  const wsMotion = useMemo(() => getWorkspaceMotion(animSpeed), [animSpeed]);
  const [selectedState, setSelectedState] = useState<OrbState>('working');
  const [activeSize, setActiveSize] = useState<OrbSize>(64);
  const [activeTheme, setActiveTheme] = useState<OrbTheme>('auto');
  const [speed, setSpeed] = useState(1);
  const [paused, setPaused] = useState(false);
  const [copied, setCopied] = useState(false);

  const selectedDef = useMemo(
    () => ORB_STATES.find((s) => s.id === selectedState) ?? ORB_STATES[0],
    [selectedState],
  );

  const codeSnippet = useMemo(() => {
    const props: string[] = [];
    if (selectedState !== 'working') props.push(`state="${selectedState}"`);
    if (activeSize !== 64) props.push(`size={${activeSize}}`);
    if (activeTheme !== 'auto') props.push(`theme="${activeTheme}"`);
    if (speed !== 1) props.push(`speed={${speed}}`);
    if (paused) props.push('paused={true}');
    const propsStr = props.length > 0 ? ` ${props.join(' ')} ` : ' ';
    return `<ThinkingOrb${propsStr}/>`;
  }, [selectedState, activeSize, activeTheme, speed, paused]);

  const handleCopy = () => {
    void navigator.clipboard?.writeText(codeSnippet).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  const displayOrbSize: OrbSize = activeSize === 64 ? 64 : 20;

  return (
    <div className={styles.root}>
      <div className={styles.toolbar}>
        <div className={styles.toolbarRow}>
          <div className={styles.segmented} role="group" aria-label="Orb size">
            {([64, 20] as const).map((sz) => {
              const active = activeSize === sz;
              return (
                <button
                  key={sz}
                  type="button"
                  className={styles.segBtn}
                  data-active={active}
                  onClick={() => setActiveSize(sz)}
                >
                  {active && (
                    <motion.span
                      layoutId="orbs-seg-size"
                      className={styles.segBg}
                      transition={wsMotion.spring}
                      aria-hidden="true"
                    />
                  )}
                  <span className={styles.segLabel}>{sz}px</span>
                </button>
              );
            })}
          </div>

          <div className={styles.segmented} role="group" aria-label="Orb theme">
            {(['auto', 'dark', 'light'] as const).map((t) => {
              const active = activeTheme === t;
              return (
                <button
                  key={t}
                  type="button"
                  className={styles.segBtn}
                  data-active={active}
                  onClick={() => setActiveTheme(t)}
                >
                  {active && (
                    <motion.span
                      layoutId="orbs-seg-theme"
                      className={styles.segBg}
                      transition={wsMotion.spring}
                      aria-hidden="true"
                    />
                  )}
                  <span className={styles.segLabel}>{t[0].toUpperCase() + t.slice(1)}</span>
                </button>
              );
            })}
          </div>
        </div>

        <div className={styles.toolbarRow}>
          <label className={styles.speedControl}>
            <span className={styles.speedLabel}>Speed {speed.toFixed(2).replace(/\.00$/, '')}x</span>
            <input
              type="range"
              min={0.25}
              max={2.5}
              step={0.25}
              value={speed}
              onChange={(e) => setSpeed(Number(e.target.value))}
              className={styles.speedSlider}
              aria-label="Orb animation speed"
            />
          </label>

          <button
            type="button"
            className={styles.iconActionBtn}
            onClick={() => setPaused((p) => !p)}
            aria-label={paused ? 'Play orb animations' : 'Pause orb animations'}
            title={paused ? 'Play' : 'Pause'}
          >
            {paused ? <Play size={14} aria-hidden="true" /> : <Pause size={14} aria-hidden="true" />}
          </button>

          {onExpandPlayground && (
            <button
              type="button"
              className={styles.iconActionBtn}
              onClick={onExpandPlayground}
              aria-label="Open full orbs playground"
              title="Open full playground"
            >
              <Maximize2 size={14} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>

      <div className={styles.grid} role="group" aria-label="Orb states">
        {ORB_STATES.map((orb) => {
          const isSelected = orb.id === selectedState;
          return (
            <button
              key={orb.id}
              type="button"
              className={styles.orbTile}
              data-selected={isSelected}
              aria-pressed={isSelected}
              onClick={() => setSelectedState(orb.id)}
            >
              {isSelected && (
                <motion.span
                  layoutId="orbs-tile-ring"
                  className={styles.orbSelectedRing}
                  transition={wsMotion.spring}
                  aria-hidden="true"
                />
              )}
              <div className={styles.orbStage} data-theme={activeTheme}>
                <ThinkingOrb
                  state={orb.id}
                  size={displayOrbSize}
                  theme={activeTheme}
                  speed={speed}
                  paused={paused}
                />
              </div>
              <span className={styles.orbName}>{orb.name}</span>
              <span className={styles.orbVerb}>{orb.verb}</span>
            </button>
          );
        })}
      </div>

      <div className={styles.inspector}>
        <AnimatePresence initial={false} mode="popLayout">
          <motion.div
            key={selectedDef.id}
            className={styles.inspectorBody}
            variants={wsMotion.item}
            initial="initial"
            animate="animate"
            exit="exit"
          >
            <div className={styles.inspectorHead}>
              <span className={styles.inspectorTitle}>
                {selectedDef.name} · {selectedDef.verb}
              </span>
              <button
                type="button"
                className={styles.copyBtn}
                onClick={handleCopy}
                aria-label="Copy orb JSX snippet"
              >
                {copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
                <span>{copied ? 'Copied' : 'Copy JSX'}</span>
              </button>
            </div>
            <p className={styles.inspectorDesc}>{selectedDef.description}</p>
            <p className={styles.inspectorRole}>Best for: {selectedDef.agentRole}</p>
            <pre className={styles.codeBox}>{codeSnippet}</pre>
          </motion.div>
        </AnimatePresence>
      </div>
    </div>
  );
}
