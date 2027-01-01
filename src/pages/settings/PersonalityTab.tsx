import { useMemo } from 'react';
import {
  Sparkles,
  Briefcase,
  Lightbulb,
  Code2,
  GraduationCap,
  Smile,
  Check,
  RotateCcw,
} from 'lucide-react';
import { useAppStore } from '../../store';
import {
  generatePersonalityDirective,
} from '../../store/system-prompts-slice';
import type {
  FormalityTrait,
  CreativityTrait,
  VerbosityTrait,
  ToneTrait,
  PersonalityPreset,
  AgentPersonalityConfig,
} from '../../types/system-prompts';
import styles from './PersonalityTab.module.css';
import cc from './ControlCenter.module.css';

interface PresetItem {
  id: PersonalityPreset;
  name: string;
  desc: string;
  icon: typeof Sparkles;
  config: Omit<AgentPersonalityConfig, 'preset'>;
}

const PRESETS: PresetItem[] = [
  {
    id: 'default',
    name: 'Balanced Assistant',
    desc: 'Helpful, balanced tone, adaptable depth',
    icon: Sparkles,
    config: {
      formality: 'balanced',
      creativity: 'balanced',
      verbosity: 'balanced',
      tone: 'friendly',
    },
  },
  {
    id: 'executive',
    name: 'Executive Briefing',
    desc: 'Formal, concise, high-signal & direct',
    icon: Briefcase,
    config: {
      formality: 'formal',
      creativity: 'analytical',
      verbosity: 'concise',
      tone: 'direct',
    },
  },
  {
    id: 'creative',
    name: 'Creative Brainstormer',
    desc: 'Innovative angles, rich analogies, warm',
    icon: Lightbulb,
    config: {
      formality: 'casual',
      creativity: 'creative',
      verbosity: 'detailed',
      tone: 'friendly',
    },
  },
  {
    id: 'architect',
    name: 'Software Architect',
    desc: 'Rigorous engineering logic, concise & clear',
    icon: Code2,
    config: {
      formality: 'formal',
      creativity: 'analytical',
      verbosity: 'concise',
      tone: 'direct',
    },
  },
  {
    id: 'academic',
    name: 'Academic Scholar',
    desc: 'Scholarly rigor, comprehensive depth',
    icon: GraduationCap,
    config: {
      formality: 'formal',
      creativity: 'analytical',
      verbosity: 'detailed',
      tone: 'academic',
    },
  },
  {
    id: 'witty',
    name: 'Witty Sidekick',
    desc: 'Playful wit, engaging energy, punchy answers',
    icon: Smile,
    config: {
      formality: 'casual',
      creativity: 'creative',
      verbosity: 'concise',
      tone: 'humorous',
    },
  },
];

const TEMPLATES = [
  {
    name: 'Software Engineer',
    content: 'You are a Principal Software Engineer. Write clean, idiomatic, type-safe code with minimal boilerplate. Prefer direct, maintainable solutions over speculative abstractions.',
  },
  {
    name: 'Research Analyst',
    content: 'You are a senior technical analyst. Provide rigorous, structured breakdowns with empirical evidence, trade-offs, and nuanced technical evaluations.',
  },
  {
    name: 'Executive Advisor',
    content: 'Provide high-signal executive briefings. Lead with bottom-line conclusions, followed by key strategic drivers, risk factors, and recommended next steps.',
  },
  {
    name: 'Plain English Explainer',
    content: 'Explain complex concepts in simple, accessible language. Use intuitive real-world analogies and avoid unnecessary technical jargon.',
  },
];

const FORMALITY_SCORE: Record<FormalityTrait, number> = { casual: 0.35, balanced: 0.65, formal: 0.95 };
const CREATIVITY_SCORE: Record<CreativityTrait, number> = { analytical: 0.35, balanced: 0.65, creative: 0.95 };
const VERBOSITY_SCORE: Record<VerbosityTrait, number> = { concise: 0.35, balanced: 0.65, detailed: 0.95 };
const TONE_SCORE: Record<ToneTrait, number> = { direct: 0.4, academic: 0.6, friendly: 0.8, humorous: 0.95 };

export function PersonalityTab(): JSX.Element {
  const personalityConfig = useAppStore((s) => s.personalityConfig);
  const setPersonalityConfig = useAppStore((s) => s.setPersonalityConfig);
  const resetPersonalityConfig = useAppStore((s) => s.resetPersonalityConfig);

  const globalPrompt = useAppStore((s) => s.systemPromptConfig.globalPrompt);
  const setGlobalSystemPrompt = useAppStore((s) => s.setGlobalSystemPrompt);
  const addToast = useAppStore((s) => s.addToast);

  const activePreset = personalityConfig.preset;

  const handleSelectPreset = (preset: PresetItem) => {
    setPersonalityConfig({
      ...preset.config,
      preset: preset.id,
    });
    addToast({
      type: 'info',
      title: `${preset.name} persona applied`,
      duration: 2500,
      dismissible: true,
    });
  };

  const handleUpdateTrait = <K extends keyof AgentPersonalityConfig>(
    key: K,
    value: AgentPersonalityConfig[K]
  ) => {
    setPersonalityConfig({
      [key]: value,
      preset: 'custom',
    });
  };

  const activeDirective = useMemo(() => {
    return generatePersonalityDirective(personalityConfig);
  }, [personalityConfig]);

  const handleReset = () => {
    resetPersonalityConfig();
    addToast({
      type: 'info',
      title: 'Personality reset to default',
      duration: 2000,
      dismissible: true,
    });
  };

  const radarPoints = useMemo(() => {
    const cx = 86;
    const cy = 78;
    const r = 52;
    const axes = [
      { label: 'Formality', score: FORMALITY_SCORE[personalityConfig.formality], dx: 0, dy: -1, anchor: 'middle' as const, lx: cx, ly: 14 },
      { label: 'Creativity', score: CREATIVITY_SCORE[personalityConfig.creativity], dx: 1, dy: 0, anchor: 'start' as const, lx: cx + r + 10, ly: cy + 3 },
      { label: 'Verbosity', score: VERBOSITY_SCORE[personalityConfig.verbosity], dx: 0, dy: 1, anchor: 'middle' as const, lx: cx, ly: cy + r + 16 },
      { label: 'Warmth', score: TONE_SCORE[personalityConfig.tone], dx: -1, dy: 0, anchor: 'end' as const, lx: cx - r - 10, ly: cy + 3 },
    ];
    const polygon = axes
      .map((a) => `${(cx + a.dx * r * a.score).toFixed(1)},${(cy + a.dy * r * a.score).toFixed(1)}`)
      .join(' ');
    return { cx, cy, r, axes, polygon };
  }, [personalityConfig]);

  return (
    <div className={styles.container}>
      <div className={styles.block}>
        <span className={styles.sectionLabel}>Persona Presets</span>
        <div className={styles.presetsGrid} role="radiogroup" aria-label="Persona Presets">
          {PRESETS.map((p) => {
            const Icon = p.icon;
            const isSelected = activePreset === p.id;
            return (
              <button
                key={p.id}
                type="button"
                className={styles.presetCard}
                data-active={isSelected}
                onClick={() => handleSelectPreset(p)}
                role="radio"
                aria-checked={isSelected}
              >
                <div className={styles.presetHeader}>
                  <div className={styles.presetIcon}>
                    <Icon size={16} />
                  </div>
                  {isSelected && (
                    <div className={styles.presetCheck}>
                      <Check size={14} />
                    </div>
                  )}
                </div>
                <span className={styles.presetName}>{p.name}</span>
                <span className={styles.presetDesc}>{p.desc}</span>
              </button>
            );
          })}
        </div>
      </div>

      <div className={styles.block}>
        <span className={styles.sectionLabel}>Personality Traits</span>

        <div className={cc.twoCol}>
          <div className={styles.block}>
            <div className={styles.traitCard}>
              <div className={styles.traitHeader}>
                <div className={styles.traitTitleGroup}>
                  <span className={styles.traitLabel}>Formality</span>
                </div>
                <span className={styles.traitValueBadge}>{personalityConfig.formality}</span>
              </div>
              <div className={styles.segmentedControl} role="group" aria-label="Formality trait">
                {(['casual', 'balanced', 'formal'] as FormalityTrait[]).map((val) => (
                  <button
                    key={val}
                    type="button"
                    className={styles.segmentBtn}
                    data-active={personalityConfig.formality === val}
                    onClick={() => handleUpdateTrait('formality', val)}
                  >
                    {val.charAt(0).toUpperCase() + val.slice(1)}
                  </button>
                ))}
              </div>
            </div>

            <div className={styles.traitCard}>
              <div className={styles.traitHeader}>
                <div className={styles.traitTitleGroup}>
                  <span className={styles.traitLabel}>Creativity & Reasoning</span>
                </div>
                <span className={styles.traitValueBadge}>{personalityConfig.creativity}</span>
              </div>
              <div className={styles.segmentedControl} role="group" aria-label="Creativity trait">
                {(['analytical', 'balanced', 'creative'] as CreativityTrait[]).map((val) => (
                  <button
                    key={val}
                    type="button"
                    className={styles.segmentBtn}
                    data-active={personalityConfig.creativity === val}
                    onClick={() => handleUpdateTrait('creativity', val)}
                  >
                    {val.charAt(0).toUpperCase() + val.slice(1)}
                  </button>
                ))}
              </div>
            </div>

            <div className={styles.traitCard}>
              <div className={styles.traitHeader}>
                <div className={styles.traitTitleGroup}>
                  <span className={styles.traitLabel}>Verbosity & Length</span>
                </div>
                <span className={styles.traitValueBadge}>{personalityConfig.verbosity}</span>
              </div>
              <div className={styles.segmentedControl} role="group" aria-label="Verbosity trait">
                {(['concise', 'balanced', 'detailed'] as VerbosityTrait[]).map((val) => (
                  <button
                    key={val}
                    type="button"
                    className={styles.segmentBtn}
                    data-active={personalityConfig.verbosity === val}
                    onClick={() => handleUpdateTrait('verbosity', val)}
                  >
                    {val.charAt(0).toUpperCase() + val.slice(1)}
                  </button>
                ))}
              </div>
            </div>

            <div className={styles.traitCard}>
              <div className={styles.traitHeader}>
                <div className={styles.traitTitleGroup}>
                  <span className={styles.traitLabel}>Demeanor & Tone</span>
                </div>
                <span className={styles.traitValueBadge}>{personalityConfig.tone}</span>
              </div>
              <div className={styles.segmentedControl} role="group" aria-label="Tone trait">
                {(['direct', 'friendly', 'academic', 'humorous'] as ToneTrait[]).map((val) => (
                  <button
                    key={val}
                    type="button"
                    className={styles.segmentBtn}
                    data-active={personalityConfig.tone === val}
                    onClick={() => handleUpdateTrait('tone', val)}
                  >
                    {val.charAt(0).toUpperCase() + val.slice(1)}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div className={cc.panel}>
            <div className={cc.panelTitleBlock}>
              <span className={cc.panelTitle}>Persona footprint</span>
              <span className={cc.panelSub}>
                Live balance across formality, creativity, verbosity, and warmth.
              </span>
            </div>
            <svg
              className={cc.svgCanvas}
              viewBox="0 0 212 160"
              height={160}
              role="img"
              aria-label="Persona trait balance chart"
            >
              <g transform="translate(20, 0)">
                {[0.35, 0.65, 1].map((scale) => {
                  const pts = radarPoints.axes
                    .map((a) => `${(radarPoints.cx + a.dx * radarPoints.r * scale).toFixed(1)},${(radarPoints.cy + a.dy * radarPoints.r * scale).toFixed(1)}`)
                    .join(' ');
                  return (
                    <polygon
                      key={scale}
                      points={pts}
                      fill="none"
                      stroke="var(--color-border-1)"
                      strokeWidth={1}
                    />
                  );
                })}
                <line
                  x1={radarPoints.cx}
                  y1={radarPoints.cy - radarPoints.r}
                  x2={radarPoints.cx}
                  y2={radarPoints.cy + radarPoints.r}
                  stroke="var(--color-border-1)"
                />
                <line
                  x1={radarPoints.cx - radarPoints.r}
                  y1={radarPoints.cy}
                  x2={radarPoints.cx + radarPoints.r}
                  y2={radarPoints.cy}
                  stroke="var(--color-border-1)"
                />
                <polygon
                  points={radarPoints.polygon}
                  fill="color-mix(in srgb, var(--color-info) 24%, transparent)"
                  stroke="var(--color-info)"
                  strokeWidth={1.75}
                />
                {radarPoints.axes.map((a) => (
                  <text key={a.label} x={a.lx} y={a.ly} textAnchor={a.anchor} className={cc.svgAxisText}>
                    {a.label}
                  </text>
                ))}
              </g>
            </svg>
          </div>
        </div>
      </div>

      <div className={styles.block}>
        <span className={styles.sectionLabel}>Active Trait Directives (Injected to LLM)</span>
        <div className={styles.previewBox}>
          <div className={styles.previewHeader}>
            <span>Generated Prompt Directive</span>
            <button
              type="button"
              className={styles.resetBtn}
              onClick={handleReset}
              title="Reset traits to default"
            >
              <RotateCcw size={11} style={{ display: 'inline', marginRight: 4 }} />
              Reset traits
            </button>
          </div>
          <div className={styles.previewText}>{activeDirective}</div>
        </div>
      </div>

      <div className={styles.block}>
        <span className={styles.sectionLabel}>System Instructions</span>
        <div className={styles.instructionsCard}>
          <div className={styles.instructionsHeader}>
            <span className={styles.instructionsTitle}>Global System Prompt</span>
            <div className={styles.instructionsMeta}>
              <span>{globalPrompt.length} characters</span>
            </div>
          </div>

          <textarea
            className={styles.textarea}
            value={globalPrompt}
            onChange={(e) => setGlobalSystemPrompt(e.target.value)}
            placeholder="Enter overarching instructions that govern how the assistant reasons, formats code, and responds across all conversations..."
            aria-label="Global system instructions"
          />

          <div className={styles.quickTemplatesRow}>
            <span className={styles.quickLabel}>Templates:</span>
            {TEMPLATES.map((tmpl) => (
              <button
                key={tmpl.name}
                type="button"
                className={styles.quickBtn}
                onClick={() => {
                  setGlobalSystemPrompt(tmpl.content);
                  addToast({
                    type: 'info',
                    title: `Applied "${tmpl.name}" template`,
                    duration: 2000,
                    dismissible: true,
                  });
                }}
              >
                {tmpl.name}
              </button>
            ))}
            {globalPrompt && (
              <button
                type="button"
                className={styles.resetBtn}
                onClick={() => {
                  setGlobalSystemPrompt('');
                  addToast({
                    type: 'info',
                    title: 'System instructions cleared',
                    duration: 2000,
                    dismissible: true,
                  });
                }}
              >
                Clear
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
