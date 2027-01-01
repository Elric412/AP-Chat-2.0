import { useState, useMemo, useEffect } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import {
  Sparkles,
  Copy,
  Check,
  Play,
  Pause,
  Sun,
  Moon,
  Monitor,
  Sliders,
  X,
  Code2,
  Layers,
} from 'lucide-react';
import { backdropTransition, modalMotion, canHover, tapSubtle } from '../../lib/motion';
import { ThinkingOrb } from './ThinkingOrb';
import type { OrbState, OrbSize, OrbTheme } from './orb-types';

export interface OrbStateDef {
  id: OrbState;
  name: string;
  verb: string;
  description: string;
  agentRole: string;
}

export const ORB_STATES: OrbStateDef[] = [
  {
    id: 'working',
    name: 'Working',
    verb: 'Operating',
    description: 'Particles on tilted orbits',
    agentRole: 'Background processing, tools execution, calculation',
  },
  {
    id: 'searching',
    name: 'Searching',
    verb: 'Sweeping',
    description: 'A scan meridian sweeps a dotted globe',
    agentRole: 'Web grounding, document retrieval, vector database query',
  },
  {
    id: 'solving',
    name: 'Solving',
    verb: 'Deducing',
    description: 'Bands scramble, then click back solved',
    agentRole: 'Extended thinking, chain-of-thought deduction, logic validation',
  },
  {
    id: 'listening',
    name: 'Listening',
    verb: 'Sampling',
    description: 'A waveform rolls through the rings',
    agentRole: 'Speech-to-text, audio processing, microphone stream',
  },
  {
    id: 'connecting',
    name: 'Connecting',
    verb: 'Wiring',
    description: 'A constellation wires itself, packets running the edges',
    agentRole: 'Multi-agent swarm coordination, API handshakes, peer sync',
  },
  {
    id: 'weaving',
    name: 'Weaving',
    verb: 'Plaiting',
    description: 'Three strands plait around the sphere',
    agentRole: 'Data synthesis, cross-source summarization, branch reconciliation',
  },
  {
    id: 'composing',
    name: 'Composing',
    verb: 'Drafting',
    description: 'An undulating multi-band sash',
    agentRole: 'Response generation, code writing, creative composition',
  },
  {
    id: 'breathing',
    name: 'Breathing',
    verb: 'Standby',
    description: 'A ring slowly morphing in gentle rhythm',
    agentRole: 'Idle state, heartbeat monitor, readiness prompt',
  },
  {
    id: 'shaping',
    name: 'Shaping',
    verb: 'Transforming',
    description: 'Dotted outline: circle → triangle → square',
    agentRole: 'Schema transformation, code refactoring, artifact building',
  },
];

interface ThinkingOrbsPlaygroundProps {
  isOpen: boolean;
  onClose: () => void;
}

export function ThinkingOrbsPlayground({ isOpen, onClose }: ThinkingOrbsPlaygroundProps): JSX.Element | null {
  const [activeSize, setActiveSize] = useState<OrbSize>(64);
  const [activeTheme, setActiveTheme] = useState<OrbTheme>('auto');
  const [speed, setSpeed] = useState<number>(1);
  const [paused, setPaused] = useState<boolean>(false);
  const [selectedState, setSelectedState] = useState<OrbState>('working');
  const [copied, setCopied] = useState<boolean>(false);

  const selectedDef = useMemo(
    () => ORB_STATES.find((s) => s.id === selectedState) || ORB_STATES[0],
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
    return `import { ThinkingOrb } from 'thinking-orbs';\n\nexport function Status() {\n  return <ThinkingOrb${propsStr}/>;\n}`;
  }, [selectedState, activeSize, activeTheme, speed, paused]);

  const handleCopy = () => {
    navigator.clipboard.writeText(codeSnippet);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOpen, onClose]);

  const hoverCapable = canHover();

  return (
    <AnimatePresence>
      {isOpen && (
        <motion.div
          className="fixed inset-0 z-50 flex h-[100dvh] items-center justify-center p-4 bg-black/60 backdrop-blur-md"
          role="dialog"
          aria-modal="true"
          aria-label="Thinking orbs gallery"
          onClick={onClose}
          initial={backdropTransition.initial}
          animate={backdropTransition.animate}
          exit={backdropTransition.exit}
        >
          <motion.div
            onClick={(e) => e.stopPropagation()}
            initial={modalMotion.initial}
            animate={modalMotion.animate}
            exit={modalMotion.exit}
            className="relative w-full max-w-4xl max-h-[90dvh] flex flex-col rounded-2xl bg-neutral-900 border border-neutral-800 text-neutral-100 shadow-2xl overflow-hidden"
          >
          {/* Header */}
          <div className="flex items-center justify-between px-6 py-4 border-b border-neutral-800 bg-neutral-900/80 backdrop-blur-md">
            <div className="flex items-center gap-3">
              <div className="flex items-center justify-center w-8 h-8 rounded-lg bg-neutral-800 text-neutral-200">
                <Sparkles size={18} />
              </div>
              <div>
                <h2 className="text-base font-semibold tracking-tight text-white flex items-center gap-2">
                  thinking-orbs
                  <span className="text-xs px-2 py-0.5 rounded-full bg-neutral-800 text-neutral-400 font-mono">
                    9 states · 2 sizes
                  </span>
                </h2>
                <p className="text-xs text-neutral-400">
                  Dotted thought-orb loading indicators for AI & agent interfaces
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={onClose}
              className="p-1.5 rounded-lg text-neutral-400 hover:text-white hover:bg-neutral-800 transition-colors"
              aria-label="Close modal"
            >
              <X size={18} />
            </button>
          </div>

          {/* Controls toolbar */}
          <div className="flex flex-wrap items-center justify-between gap-4 px-6 py-3 border-b border-neutral-800 bg-neutral-950/50">
            {/* Size selector */}
            <div className="flex items-center gap-2">
              <span className="text-xs font-medium text-neutral-400 flex items-center gap-1.5">
                <Layers size={13} /> Size:
              </span>
              <div className="flex p-0.5 rounded-lg bg-neutral-800">
                <button
                  type="button"
                  onClick={() => setActiveSize(64)}
                  className={`px-3 py-1 text-xs font-medium rounded-md transition-colors ${
                    activeSize === 64
                      ? 'bg-neutral-700 text-white shadow-sm'
                      : 'text-neutral-400 hover:text-neutral-200'
                  }`}
                >
                  64px (Avatar)
                </button>
                <button
                  type="button"
                  onClick={() => setActiveSize(20)}
                  className={`px-3 py-1 text-xs font-medium rounded-md transition-colors ${
                    activeSize === 20
                      ? 'bg-neutral-700 text-white shadow-sm'
                      : 'text-neutral-400 hover:text-neutral-200'
                  }`}
                >
                  20px (Inline)
                </button>
              </div>
            </div>

            {/* Theme selector */}
            <div className="flex items-center gap-2">
              <span className="text-xs font-medium text-neutral-400">Theme:</span>
              <div className="flex p-0.5 rounded-lg bg-neutral-800">
                <button
                  type="button"
                  onClick={() => setActiveTheme('auto')}
                  className={`px-2.5 py-1 text-xs font-medium rounded-md flex items-center gap-1 transition-colors ${
                    activeTheme === 'auto'
                      ? 'bg-neutral-700 text-white shadow-sm'
                      : 'text-neutral-400 hover:text-neutral-200'
                  }`}
                  title="Detects parent theme"
                >
                  <Monitor size={12} /> Auto
                </button>
                <button
                  type="button"
                  onClick={() => setActiveTheme('dark')}
                  className={`px-2.5 py-1 text-xs font-medium rounded-md flex items-center gap-1 transition-colors ${
                    activeTheme === 'dark'
                      ? 'bg-neutral-700 text-white shadow-sm'
                      : 'text-neutral-400 hover:text-neutral-200'
                  }`}
                  title="Light ink on dark substrate"
                >
                  <Moon size={12} /> Dark
                </button>
                <button
                  type="button"
                  onClick={() => setActiveTheme('light')}
                  className={`px-2.5 py-1 text-xs font-medium rounded-md flex items-center gap-1 transition-colors ${
                    activeTheme === 'light'
                      ? 'bg-neutral-700 text-white shadow-sm'
                      : 'text-neutral-400 hover:text-neutral-200'
                  }`}
                  title="Dark ink on light substrate"
                >
                  <Sun size={12} /> Light
                </button>
              </div>
            </div>

            {/* Speed & Pause */}
            <div className="flex items-center gap-4">
              <div className="flex items-center gap-2">
                <Sliders size={13} className="text-neutral-400" />
                <span className="text-xs font-medium text-neutral-400">Speed:</span>
                <input
                  type="range"
                  min="0.25"
                  max="2.5"
                  step="0.25"
                  value={speed}
                  onChange={(e) => setSpeed(parseFloat(e.target.value))}
                  className="w-20 accent-neutral-200 cursor-pointer h-1.5 bg-neutral-800 rounded-lg"
                />
                <span className="text-xs font-mono text-neutral-300 w-8">{speed}x</span>
              </div>

              <button
                type="button"
                onClick={() => setPaused(!paused)}
                className={`p-1.5 rounded-lg border transition-colors ${
                  paused
                    ? 'bg-amber-950/40 border-amber-800/60 text-amber-300'
                    : 'bg-neutral-800 border-neutral-700 text-neutral-300 hover:text-white'
                }`}
                title={paused ? 'Resume animation' : 'Pause animation'}
              >
                {paused ? <Play size={13} /> : <Pause size={13} />}
              </button>
            </div>
          </div>

          {/* Body: 9 Grid Cards */}
          <div className="flex-1 overflow-y-auto p-6 space-y-6">
            <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-3.5">
              {ORB_STATES.map((st) => {
                const isSelected = selectedState === st.id;
                return (
                  <motion.div
                    key={st.id}
                    onClick={() => setSelectedState(st.id)}
                    whileHover={hoverCapable ? { y: -2 } : undefined}
                    whileTap={tapSubtle}
                    className={`cursor-pointer relative p-4 rounded-xl border transition-colors flex flex-col items-center text-center group ${
                      isSelected
                        ? 'bg-neutral-800/90 border-neutral-600 shadow-md ring-1 ring-neutral-500'
                        : 'bg-neutral-900/60 border-neutral-800/80 hover:bg-neutral-800/40 hover:border-neutral-700'
                    }`}
                  >
                    {/* Orb container */}
                    <div
                      className={`w-20 h-20 flex items-center justify-center rounded-xl mb-3 transition-colors ${
                        activeTheme === 'light' ? 'bg-neutral-100' : 'bg-neutral-950'
                      }`}
                    >
                      <ThinkingOrb
                        state={st.id}
                        size={activeSize}
                        theme={activeTheme}
                        speed={speed}
                        paused={paused}
                      />
                    </div>

                    <div className="w-full">
                      <div className="flex items-center justify-center gap-1.5 mb-1">
                        <span className="text-sm font-semibold text-white tracking-tight">
                          {st.name}
                        </span>
                        <span className="text-[10px] px-1.5 py-0.5 rounded bg-neutral-800 text-neutral-400 font-mono">
                          {st.id}
                        </span>
                      </div>
                      <p className="text-xs text-neutral-400 line-clamp-2 leading-relaxed">
                        {st.description}
                      </p>
                    </div>
                  </motion.div>
                );
              })}
            </div>

            {/* Selected state details & Code snippet */}
            <div className="p-4 rounded-xl bg-neutral-950 border border-neutral-800 space-y-3">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-2 border-b border-neutral-800/80">
                <div>
                  <h3 className="text-sm font-semibold text-white flex items-center gap-2">
                    <Code2 size={15} className="text-neutral-400" />
                    Selected: <span className="text-neutral-200">{selectedDef.name}</span>
                  </h3>
                  <p className="text-xs text-neutral-400 mt-0.5">
                    Recommended for: {selectedDef.agentRole}
                  </p>
                </div>

                <button
                  type="button"
                  onClick={handleCopy}
                  className="t-tap inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg bg-neutral-800 hover:bg-neutral-700 text-neutral-200 transition-colors self-start sm:self-auto"
                >
                  <span className="t-swap" aria-hidden="true">
                    <span data-on={!copied}><Copy size={13} /></span>
                    <span data-on={copied}><Check size={13} className="t-draw text-emerald-400" /></span>
                  </span>
                  <span className="t-swap t-swap-label">
                    <span data-on={!copied}>Copy JSX</span>
                    <span data-on={copied}>Copied</span>
                  </span>
                </button>
              </div>

              <pre className="text-xs font-mono text-neutral-300 bg-neutral-900 p-3 rounded-lg overflow-x-auto border border-neutral-800/60 leading-relaxed">
                {codeSnippet}
              </pre>
            </div>
          </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
