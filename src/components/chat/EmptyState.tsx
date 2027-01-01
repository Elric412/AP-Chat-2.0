import { useMemo, useState } from 'react';
import {
  Key,
  ArrowRight,
  Sparkles,
  Code2,
  Lightbulb,
  PenTool,
  Terminal,
  Shuffle,
  Cpu,
  Bot,
  Search,
  Network,
  Compass,
} from 'lucide-react';
import { motion, AnimatePresence, LayoutGroup, useReducedMotion } from 'framer-motion';
import { useNavigate } from 'react-router-dom';
import { useAppStore } from '../../store';
import { Kbd } from '../shared/Kbd';
import { useMediaQuery } from '../../hooks/use-media-query';
import { useHourlyGreeting } from '../../hooks/use-hourly-greeting';
import { useServerGeminiConfigured } from '../../hooks/use-available-providers';
import { getAnimSpeedProfile, prefersReducedMotion } from '../../lib/motion';
import { preloadSettingsPage } from '../../lib/route-preload';
import type { InteractionMode } from '../../lib/interaction-modes';
import styles from './EmptyState.module.css';

type Category = 'all' | 'code' | 'write' | 'ideas' | 'tech';

interface StarterPrompt {
  id: string;
  category: Exclude<Category, 'all'>;
  icon: typeof Sparkles;
  label: string;
  prompt: string;
  color: 'primary' | 'secondary' | 'warning' | 'info';
  /** Modes that make this prompt more relevant. Chat is the neutral default. */
  modes?: InteractionMode[];
}

const ALL_PROMPTS: StarterPrompt[] = [
  {
    id: 'code-1',
    category: 'code',
    icon: Code2,
    label: 'Refactor code',
    prompt: 'Write a TypeScript debounce utility with immediate execution and a cancel option',
    color: 'secondary',
    modes: ['agent'],
  },
  {
    id: 'code-2',
    category: 'code',
    icon: Terminal,
    label: 'Debug and fix',
    prompt: 'How do I resolve a React useEffect infinite re-render cycle with state dependencies?',
    color: 'primary',
    modes: ['agent'],
  },
  {
    id: 'write-1',
    category: 'write',
    icon: PenTool,
    label: 'Draft an email',
    prompt: 'Draft an executive summary email that proposes a new engineering roadmap to leadership',
    color: 'info',
  },
  {
    id: 'write-2',
    category: 'write',
    icon: Sparkles,
    label: 'Explain a topic',
    prompt: 'Explain how Transformers and multi-head attention work, using simple analogies',
    color: 'primary',
  },
  {
    id: 'ideas-1',
    category: 'ideas',
    icon: Lightbulb,
    label: 'Brainstorm ideas',
    prompt: 'Brainstorm five developer productivity tools built on local-first AI agents',
    color: 'warning',
  },
  {
    id: 'ideas-2',
    category: 'ideas',
    icon: Sparkles,
    label: 'Write a story',
    prompt: 'Write a compelling opening hook for a sci-fi mystery set on an orbital colony',
    color: 'info',
  },
  {
    id: 'tech-1',
    category: 'tech',
    icon: Cpu,
    label: 'Design architecture',
    prompt: 'Design a high-throughput, low-latency rate limiter with Redis and a token bucket',
    color: 'secondary',
    modes: ['agent', 'swarm'],
  },
  {
    id: 'tech-2',
    category: 'tech',
    icon: Network,
    label: 'Plan an agent swarm',
    prompt: 'Plan a multi-agent workflow for automated code review and unit test generation',
    color: 'warning',
    modes: ['swarm'],
  },
  {
    id: 'research-1',
    category: 'tech',
    icon: Search,
    label: 'Research a topic',
    prompt: 'Research the current state of solid-state batteries, with sources and key players',
    color: 'info',
    modes: ['research'],
  },
  {
    id: 'research-2',
    category: 'ideas',
    icon: Compass,
    label: 'Compare viewpoints',
    prompt: 'Compare the main arguments for and against four-day work weeks, with sources',
    color: 'secondary',
    modes: ['research'],
  },
  {
    id: 'agent-1',
    category: 'tech',
    icon: Bot,
    label: 'Automate a workflow',
    prompt: 'Automate a weekly report: collect metrics, summarise changes, and draft the update',
    color: 'primary',
    modes: ['agent', 'swarm'],
  },
];

const CATEGORIES = [
  { id: 'all', label: 'All' },
  { id: 'code', label: 'Coding' },
  { id: 'write', label: 'Writing' },
  { id: 'ideas', label: 'Ideas' },
  { id: 'tech', label: 'Tech' },
] as const;

const MODE_HINT: Record<Exclude<InteractionMode, 'chat'>, string> = {
  research: 'Research prompts that start with sources',
  agent: 'Agent tasks the assistant can run step by step',
  swarm: 'Work split across several agents',
};

/** Shown for the one frame before the client clock is read, and on the server. */
const FALLBACK_HEADLINE = 'What can I help with?';

interface EmptyStateProps {
  onSend?: (text: string) => void;
}

export function EmptyState({ onSend }: EmptyStateProps): JSX.Element {
  const navigate = useNavigate();
  const keyRecords = useAppStore((s) => s.keyRecords);
  const serverGeminiConfigured = useServerGeminiConfigured();
  const interactionMode = useAppStore((s) => s.interactionMode);

  const animSpeed = useAppStore((s) => s.animSpeed);
  const profile = useMemo(() => getAnimSpeedProfile(animSpeed), [animSpeed]);
  const [activeCategory, setActiveCategory] = useState<Category>('all');
  const [showAllMobile, setShowAllMobile] = useState(false);
  const isMobile = useMediaQuery('(max-width: 768px)');
  /* framer-motion can cache the media query at first use; read the live
     preference too so the landing honors reduced motion on every render. */
  const framerReduced = useReducedMotion();
  const reduced = prefersReducedMotion() || framerReduced;
  const isInstant = Boolean(reduced) || animSpeed === 'instant';
  const enterSec = isInstant ? 0.001 : Math.max(0.14, Number((profile.enterMs / 1000).toFixed(3)));
  const exitSec = isInstant ? 0.001 : Math.max(0.08, Number((profile.exitMs / 1000).toFixed(3)));
  const travel = isInstant ? 0 : Math.max(4, Math.round(profile.travelPx * 0.85));
  const leadSec = isInstant ? 0 : Math.min(0.055, Number((profile.waveLeadMs / 1000).toFixed(3)));
  const { headline } = useHourlyGreeting();
  const title = headline ?? FALLBACK_HEADLINE;

  /* Match the user's current mode first, then keep the rest in their normal
     order. This is a rule over real state, not a recommendation model. */
  const filteredPrompts = useMemo(() => {
    const base = ALL_PROMPTS.filter(
      (p) => activeCategory === 'all' || p.category === activeCategory,
    );
    if (interactionMode === 'chat') return base;
    const preferred = base.filter((p) => p.modes?.includes(interactionMode));
    const rest = base.filter((p) => !p.modes?.includes(interactionMode));
    return [...preferred, ...rest];
  }, [activeCategory, interactionMode]);

  const displayedPrompts =
    isMobile && !showAllMobile ? filteredPrompts.slice(0, 4) : filteredPrompts;

  const modeHint = interactionMode === 'chat' ? null : MODE_HINT[interactionMode];

  const handlePromptClick = (prompt: string) => {
    onSend?.(prompt);
  };

  const handleSurpriseMe = () => {
    const randomPrompt = ALL_PROMPTS[Math.floor(Math.random() * ALL_PROMPTS.length)];
    onSend?.(randomPrompt.prompt);
  };

  return (
    <div className={styles.emptyState} data-mode={interactionMode}>
      {/* Hero — greeting is the single headline. No model readout here: the
          header already shows the active model. */}
      <motion.div
        className={styles.hero}
        initial={isInstant ? false : { opacity: 0, y: travel }}
        animate={{ opacity: 1, y: 0 }}
        transition={isInstant ? { duration: 0.001 } : { duration: enterSec, ease: profile.easeOut }}
      >
        <div className={styles.heroContent}>
          <div className={styles.headline}>
            <h1 className={styles.title}>{title}</h1>
          </div>
          <p className={styles.subtitle}>
            Ask, build, or research with the model you choose. Prompts go to the
            provider you pick; API keys stay in this browser.
          </p>

          {keyRecords.length === 0 && !serverGeminiConfigured && (
            <div className={styles.setupActions}>
              <button
                className={styles.setupCta}
                onPointerEnter={preloadSettingsPage}
                onFocus={preloadSettingsPage}
                onClick={() => navigate('/settings/api-keys?provider=google')}
                type="button"
              >
                <Sparkles size={14} aria-hidden="true" />
                Try Gemini Free (AI Studio)
                <ArrowRight size={14} aria-hidden="true" />
              </button>
              <button
                className={`${styles.setupSecondaryCta} t-tap`}
                onPointerEnter={preloadSettingsPage}
                onFocus={preloadSettingsPage}
                onClick={() => navigate('/settings/api-keys')}
                type="button"
              >
                <Key size={13} aria-hidden="true" />
                Configure API keys
              </button>
            </div>
          )}

          {keyRecords.length === 0 && serverGeminiConfigured && (
            <div className={styles.freeTierNotice}>
              <Sparkles size={14} className={styles.freeTierIcon} aria-hidden="true" />
              <p className={styles.freeTierText}>
                AI Studio free tier active — try Gemini now, or{' '}
                <button
                  type="button"
                  className={styles.freeTierLink}
                  onPointerEnter={preloadSettingsPage}
                  onFocus={preloadSettingsPage}
                  onClick={() => navigate('/settings/api-keys')}
                >
                  manage API keys
                </button>
                .
              </p>
            </div>
          )}
        </div>
      </motion.div>

      {/* Suggestions: a compact label row, a scrollable category strip, then
          the grid. The strip fades at its trailing edge on phones. */}
      <motion.section
        className={styles.suggestions}
        aria-label="Suggested prompts"
        initial={isInstant ? false : { opacity: 0, y: travel }}
        animate={{ opacity: 1, y: 0 }}
        transition={
          isInstant
            ? { duration: 0.001 }
            : { delay: leadSec, duration: enterSec, ease: profile.easeOut }
        }
      >
        <div className={styles.suggestionsHead}>
          <span className={styles.suggestionsLabelSlot}>
            <AnimatePresence mode="popLayout" initial={false}>
              <motion.span
                key={interactionMode}
                className={styles.suggestionsLabel}
                initial={isInstant ? false : { opacity: 0, y: 3 }}
                animate={{ opacity: 1, y: 0, transition: { duration: isInstant ? 0.001 : Math.min(0.14, enterSec * 0.85), ease: profile.easeOut } }}
                exit={isInstant ? { opacity: 0, transition: { duration: 0.001 } } : { opacity: 0, y: -3, transition: { duration: Math.min(0.08, exitSec * 0.75), ease: profile.easeOut } }}
              >
                {modeHint ?? 'Start here'}
              </motion.span>
            </AnimatePresence>
          </span>
          <div className={styles.categoryRow}>
            <div className={styles.categoryScroll}>
              <LayoutGroup id="empty-categories">
                <div className={styles.categoryTabs} role="tablist" aria-label="Prompt categories">
                  {CATEGORIES.map((cat) => {
                    const selected = activeCategory === cat.id;
                    return (
                      <button
                        key={cat.id}
                        role="tab"
                        aria-selected={selected}
                        className={`${styles.categoryTab} ${selected ? styles.activeCategoryTab : ''}`}
                        onClick={() => setActiveCategory(cat.id)}
                        type="button"
                      >
                        {selected && (
                          <motion.span
                            layoutId="empty-category-pill"
                            className={styles.categoryPill}
                            aria-hidden="true"
                            transition={isInstant ? { duration: 0.001 } : profile.spring}
                          />
                        )}
                        <span className={styles.categoryLabel}>{cat.label}</span>
                      </button>
                    );
                  })}
                </div>
              </LayoutGroup>
            </div>
            <button
              type="button"
              className={`${styles.surpriseBtn} t-tap`}
              onClick={handleSurpriseMe}
              title="Pick a random prompt"
              aria-label="Pick a random prompt"
            >
              <Shuffle size={12} aria-hidden="true" />
              <span>Surprise me</span>
            </button>
          </div>
        </div>

        <AnimatePresence mode="wait" initial={false}>
          <motion.div
            key={`${activeCategory}:${showAllMobile ? 'all' : 'compact'}`}
            className={styles.promptGrid}
            initial={isInstant ? false : { opacity: 0, y: 4 }}
            animate={{
              opacity: 1,
              y: 0,
              transition: { duration: isInstant ? 0.001 : Math.min(0.13, enterSec * 0.75), ease: profile.easeOut },
            }}
            exit={
              isInstant
                ? { opacity: 0, transition: { duration: 0.001 } }
                : { opacity: 0, y: -3, transition: { duration: Math.min(0.065, exitSec * 0.65), ease: profile.easeOut } }
            }
          >
            {displayedPrompts.map((sp) => (
              <button
                key={sp.id}
                className={styles.promptCard}
                data-color={sp.color}
                onClick={() => handlePromptClick(sp.prompt)}
                type="button"
              >
                <div className={styles.promptIconWrap}>
                  <sp.icon size={15} className={styles.promptIcon} aria-hidden="true" />
                </div>
                <div className={styles.promptBody}>
                  <span className={styles.promptLabel}>{sp.label}</span>
                  <span className={styles.promptText}>{sp.prompt}</span>
                </div>
              </button>
            ))}
          </motion.div>
        </AnimatePresence>

        {isMobile && filteredPrompts.length > 4 && (
          <button
            type="button"
            className={`${styles.expandMobileBtn} t-tap`}
            onClick={() => setShowAllMobile((prev) => !prev)}
          >
            {showAllMobile
              ? 'Show fewer suggestions'
              : `Show all suggestions (${filteredPrompts.length})`}
          </button>
        )}
      </motion.section>

      <div className={styles.shortcuts}>
        <span className={styles.shortcutHint}>
          <Kbd>⌘</Kbd><Kbd>K</Kbd> Command palette
        </span>
        <span className={styles.shortcutHint}>
          <Kbd>⌘</Kbd><Kbd>N</Kbd> New chat
        </span>
        <span className={styles.shortcutHint}>
          <Kbd>/</Kbd> Slash commands
        </span>
      </div>
    </div>
  );
}
