import { useRef, useState } from 'react';
import { motion, AnimatePresence, useReducedMotion } from 'framer-motion';
import {
  Bot,
  Check,
  ChevronDown,
  Globe,
  MessageCircleMore,
  Network,
  Search,
} from 'lucide-react';

import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/popover';
import { ReasoningEffort } from '@/components/ui/reasoning-effort';
import { ToggleSwitch } from '@/components/whirl/toggle-switch';
import {
  INTERACTION_MODES,
  RESEARCH_DEPTHS,
  interactionModeMeta,
  type InteractionMode,
  type ResearchDepth,
} from '../../lib/interaction-modes';
import {
  THINKING_HINTS,
  THINKING_LABELS,
  type ThinkingLevel,
} from '../../lib/models';
import { EASE_OUT } from '../../lib/motion';
import { soundManager } from '../../lib/sound';
import { cn } from '../../lib/utils';
import styles from './ModeSelector.module.css';

/** Compact height of the mode trigger button in pixels */
export const MODE_BASE_HEIGHT = 28;

const MODE_ICONS: Record<InteractionMode, typeof MessageCircleMore> = {
  chat: MessageCircleMore,
  research: Search,
  agent: Bot,
  swarm: Network,
};

interface ModeSelectorProps {
  value: InteractionMode;
  onChange: (mode: InteractionMode) => void;
  disabled?: boolean;
  /** The current turn is running — the trigger shows a quiet activity dot. */
  busy?: boolean;
  className?: string;
  /** Search is only offered when this deployment has it configured. */
  searchAvailable?: boolean;
  searchOn?: boolean;
  onSearchOnChange?: (on: boolean) => void;
  /** Research makes search mandatory; the control stays visibly on but locked. */
  searchLocked?: boolean;
  /** Reasoning control, driven by the active model's real capabilities. */
  thinking?: ThinkingLevel;
  thinkingLevels?: readonly ThinkingLevel[];
  onThinkingChange?: (level: ThinkingLevel) => void;
  /** The model chooses its own gates; the menu shows them as fixed. */
  gatesLocked?: boolean;
  /** Research depth, shown only while Research is the selected mode. */
  researchDepth?: ResearchDepth;
  onResearchDepthChange?: (depth: ResearchDepth) => void;
}

/**
 * The composer's primary control: one compact trigger (the current mode) that
 * opens the four modes plus the search and thinking gates. Keeping all three
 * in one popover means the composer's control row stays short enough for a
 * phone, while the menu itself remains a full-size touch target.
 *
 * The mode list is a radiogroup. Arrow keys move the selection immediately;
 * Enter or a tap commits and closes. Alt+1…4 still works globally.
 */
export function ModeSelector({
  value,
  onChange,
  disabled = false,
  busy = false,
  className,
  searchAvailable = false,
  searchOn = false,
  onSearchOnChange,
  searchLocked = false,
  thinking = 'low',
  thinkingLevels = [],
  onThinkingChange,
  gatesLocked = false,
  researchDepth = 'normal',
  onResearchDepthChange,
}: ModeSelectorProps): JSX.Element {
  const [open, setOpen] = useState(false);
  const reduced = Boolean(useReducedMotion());
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const activeMode = interactionModeMeta(value);
  const activeIndex = Math.max(
    0,
    INTERACTION_MODES.findIndex((mode) => mode.id === value),
  );
  const ActiveIcon = (activeMode && MODE_ICONS[activeMode.id]) ? MODE_ICONS[activeMode.id] : MessageCircleMore;

  const showSearch = searchAvailable && onSearchOnChange !== undefined;
  const searchChecked = searchLocked || searchOn;
  const showThinking =
    thinkingLevels.length > 1 && onThinkingChange !== undefined;
  const level: ThinkingLevel = thinkingLevels.includes(thinking)
    ? thinking
    : (thinkingLevels[0] ?? 'none');
  const reasoningOptions = thinkingLevels.map((id) => ({
    id,
    label: THINKING_LABELS[id],
    hint: THINKING_HINTS[id],
  }));

  const select = (index: number, focus: boolean) => {
    const wrapped = (index + INTERACTION_MODES.length) % INTERACTION_MODES.length;
    const mode = INTERACTION_MODES[wrapped];
    if (mode.id !== value) {
      soundManager.play('ui.select');
    }
    onChange(mode.id);
    if (focus) {
      requestAnimationFrame(() => buttonRefs.current[wrapped]?.focus());
    }
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    switch (event.key) {
      case 'ArrowRight':
      case 'ArrowDown':
        event.preventDefault();
        select(activeIndex + 1, true);
        break;
      case 'ArrowLeft':
      case 'ArrowUp':
        event.preventDefault();
        select(activeIndex - 1, true);
        break;
      case 'Home':
        event.preventDefault();
        select(0, true);
        break;
      case 'End':
        event.preventDefault();
        select(INTERACTION_MODES.length - 1, true);
        break;
      default:
        break;
    }
  };

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next && !open) {
          soundManager.play('ui.click');
        }
        setOpen(next);
      }}
    >
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={`Interaction mode: ${activeMode.label}`}
          title={`${activeMode.label} · ${activeMode.shortcut} — ${activeMode.description}`}
          disabled={disabled}
          data-busy={busy || undefined}
          className={cn(styles.trigger, className)}
        >
          <span className={styles.triggerIcon} aria-hidden="true">
            <AnimatePresence mode="popLayout" initial={false}>
              <motion.span
                key={activeMode.id}
                initial={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.85, filter: 'blur(2px)' }}
                animate={{ opacity: 1, scale: 1, filter: 'blur(0px)' }}
                exit={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.85, filter: 'blur(2px)' }}
                transition={{ duration: reduced ? 0.1 : 0.18, ease: EASE_OUT }}
                style={{ display: 'inline-flex', alignItems: 'center' }}
              >
                <ActiveIcon size={13} strokeWidth={2.1} />
              </motion.span>
            </AnimatePresence>
          </span>
          <span className={styles.triggerLabel}>
            <AnimatePresence mode="popLayout" initial={false}>
              <motion.span
                key={activeMode.id}
                initial={reduced ? { opacity: 0 } : { opacity: 0, y: 4, filter: 'blur(2px)' }}
                animate={{ opacity: 1, y: 0, filter: 'blur(0px)' }}
                exit={reduced ? { opacity: 0 } : { opacity: 0, y: -4, filter: 'blur(2px)' }}
                transition={{ duration: reduced ? 0.1 : 0.18, ease: EASE_OUT }}
                style={{ display: 'inline-block' }}
              >
                {activeMode.label}
              </motion.span>
            </AnimatePresence>
          </span>
          {busy ? (
            <span className={styles.busyDot} aria-hidden="true" />
          ) : (
            <ChevronDown
              size={12}
              strokeWidth={2.1}
              className={cn(styles.chevron, open && styles.chevronOpen)}
              aria-hidden="true"
            />
          )}
        </button>
      </PopoverTrigger>
      <PopoverContent
        side="top"
        align="end"
        sideOffset={10}
        collisionPadding={10}
        unstyled
        className={styles.menu}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          requestAnimationFrame(() =>
            buttonRefs.current[activeIndex]?.focus(),
          );
        }}
      >
        <div
          className={styles.modeList}
          role="radiogroup"
          aria-label="Interaction mode"
        >
          {INTERACTION_MODES.map((mode, index) => {
            const active = mode.id === value;
            const Icon = MODE_ICONS[mode.id];
            return (
              <button
                key={mode.id}
                ref={(element) => {
                  buttonRefs.current[index] = element;
                }}
                type="button"
                role="radio"
                aria-checked={active}
                aria-label={`${mode.label} mode. ${mode.description}`}
                title={`${mode.label} · ${mode.shortcut}`}
                tabIndex={active ? 0 : -1}
                data-active={active}
                className={styles.modeOption}
                onClick={() => {
                  if (mode.id !== value) {
                    soundManager.play('ui.select');
                  }
                  onChange(mode.id);
                  setOpen(false);
                }}
                onKeyDown={handleKeyDown}
              >
                <Icon
                  size={14}
                  strokeWidth={2}
                  className={styles.modeIcon}
                  aria-hidden="true"
                />
                <span className={styles.modeLabel}>{mode.label}</span>
                {active && (
                  <Check
                    size={13}
                    strokeWidth={2.3}
                    className={styles.check}
                    aria-hidden="true"
                  />
                )}
              </button>
            );
          })}
        </div>

        {value === 'research' && onResearchDepthChange && (
          <div className={styles.depth}>
            <div className={styles.thinkingHeader}>
              <span>Depth</span>
              <span className={styles.thinkingHint}>
                {RESEARCH_DEPTHS.find((depth) => depth.id === researchDepth)?.hint}
              </span>
            </div>
            <div className={styles.depthOptions} role="radiogroup" aria-label="Research depth">
              {RESEARCH_DEPTHS.map((depth) => (
                <button
                  key={depth.id}
                  type="button"
                  role="radio"
                  aria-checked={researchDepth === depth.id}
                  data-active={researchDepth === depth.id}
                  className={styles.depthOption}
                  onClick={() => {
                    if (researchDepth !== depth.id) {
                      soundManager.play('ui.select');
                    }
                    onResearchDepthChange(depth.id);
                  }}
                >
                  {depth.label}
                </button>
              ))}
            </div>
          </div>
        )}

        {(showSearch || showThinking) && <div className={styles.divider} />}

        {showSearch && (
          <button
            type="button"
            role="switch"
            aria-checked={searchChecked}
            aria-disabled={searchLocked || undefined}
            data-locked={searchLocked || undefined}
            title={searchLocked ? 'Web search is required for Research mode.' : undefined}
            className={styles.gateRow}
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              if (!searchLocked) {
                soundManager.play('ui.select');
                onSearchOnChange?.(!searchOn);
              }
            }}
          >
            <Globe
              size={14}
              strokeWidth={2}
              className={styles.modeIcon}
              aria-hidden="true"
            />
            <span className={styles.modeLabel}>Search</span>
            {searchLocked && <span className={styles.required}>Required</span>}
            <ToggleSwitch checked={searchChecked} />
          </button>
        )}

        {showThinking && (
          <div className={styles.thinking}>
            <div className={styles.thinkingHeader}>
              <span>Thinking</span>
              <span className={styles.thinkingHint}>{THINKING_LABELS[level]}</span>
            </div>
            <ReasoningEffort
              className={styles.reasoning}
              options={reasoningOptions}
              value={level}
              onValueChange={(id) => {
                if (id !== level) {
                  soundManager.play('ui.select');
                }
                onThinkingChange?.(id as ThinkingLevel);
              }}
              disabled={false}
              aria-label="Thinking level"
            />
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}
