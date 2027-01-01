import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Volume2,
  VolumeX,
  MousePointerClick,
  MessageSquare,
  CheckCircle2,
  Bot,
  EyeOff,
  Play,
  Info,
} from 'lucide-react';
import { soundManager, type SoundCategory, type UISound } from '../../lib/sound';
import { useSoundPreferences } from '../../hooks/use-sound-preferences';
import { OptionRow, SliderOption, Toggle } from './ui';
import settingsStyles from '../SettingsPage.module.css';
import soundStyles from './SoundTab.module.css';
import cc from './ControlCenter.module.css';

const CATEGORY_CONTROLS: Array<{
  id: SoundCategory;
  label: string;
  description: string;
  icon: typeof Volume2;
}> = [
  {
    id: 'interaction',
    label: 'Interface & controls',
    description: 'Subtle tactile taps on buttons, switches, mode picks, and navigation.',
    icon: MousePointerClick,
  },
  {
    id: 'messaging',
    label: 'Messaging lifecycle',
    description: 'Send gesture, delayed incoming reply cue, and response completion.',
    icon: MessageSquare,
  },
  {
    id: 'feedback',
    label: 'Action confirmations & errors',
    description: 'Clipboard copy, export confirmations, and soft error feedback.',
    icon: CheckCircle2,
  },
  {
    id: 'agent',
    label: 'Agent & Swarm alerts',
    description: 'Approval prompts, completed tasks, and blocked or failed runs.',
    icon: Bot,
  },
];

export function SoundTab(): JSX.Element {
  const {
    prefs,
    setEnabled,
    setVolume,
    setCategoryEnabled,
    setQuietWhileFocused,
  } = useSoundPreferences();

  const descriptors = useMemo(() => soundManager.getDescriptors(), []);
  const maxDurationMs = useMemo(
    () => Math.max(1, ...descriptors.map((d) => d.durationMs)),
    [descriptors],
  );
  const [activePreview, setActivePreview] = useState<UISound | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
      }
    };
  }, []);

  const canAudition = prefs.enabled && prefs.volume > 0;
  const volumePercent = Math.round(prefs.volume * 100);
  const activeCategoriesCount = CATEGORY_CONTROLS.filter((c) => prefs.categories[c.id]).length;

  const handleToggleMaster = useCallback(() => {
    const next = !prefs.enabled;
    setEnabled(next);
    if (next) {
      soundManager.play('ui.select');
    }
  }, [prefs.enabled, setEnabled]);

  const handleToggleCategory = useCallback(
    (category: SoundCategory) => {
      const next = !prefs.categories[category];
      setCategoryEnabled(category, next);
      if (next && canAudition) {
        soundManager.play('ui.select');
      }
    },
    [canAudition, prefs.categories, setCategoryEnabled],
  );

  const handleToggleQuiet = useCallback(() => {
    setQuietWhileFocused(!prefs.quietWhileFocused);
    soundManager.play('ui.select');
  }, [prefs.quietWhileFocused, setQuietWhileFocused]);

  const handlePreview = useCallback((id: UISound, durationMs: number) => {
    const played = soundManager.preview(id);
    if (!played) return;
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
    }
    setActivePreview(id);
    timerRef.current = setTimeout(() => {
      setActivePreview((curr) => (curr === id ? null : curr));
      timerRef.current = null;
    }, Math.max(160, durationMs));
  }, []);

  return (
    <div className={settingsStyles.section}>
      <div className={settingsStyles.sectionBlock}>
        <span className={settingsStyles.sectionLabel}>Output</span>

        <OptionRow
          icon={prefs.enabled ? Volume2 : VolumeX}
          label="Sound effects"
          description="Play subtle audio cues for interface actions, messages, and agent status."
        >
          <Toggle on={prefs.enabled} onToggle={handleToggleMaster} sound={false} />
        </OptionRow>

        <SliderOption
          icon={Volume2}
          label="Master volume"
          description="Balanced across the entire sound palette to avoid sudden loudness jumps."
          value={volumePercent}
          displayValue={`${volumePercent}%`}
          min={0}
          max={100}
          step={5}
          disabled={!prefs.enabled}
          onChange={(val) => setVolume(val / 100)}
        />

        <OptionRow
          icon={EyeOff}
          label="Only notify when tab is inactive"
          description="Suppress incoming and completion chimes while you are actively looking at this tab."
        >
          <Toggle
            on={prefs.quietWhileFocused}
            onToggle={handleToggleQuiet}
            disabled={!prefs.enabled}
            sound={false}
          />
        </OptionRow>
      </div>

      <div className={settingsStyles.sectionBlock}>
        <div className={cc.sectionHeadingRow}>
          <span className={settingsStyles.sectionLabel}>Categories</span>
          <span className={cc.monoMetric}>{activeCategoriesCount}/{CATEGORY_CONTROLS.length} enabled</span>
        </div>
        {CATEGORY_CONTROLS.map((cat) => (
          <OptionRow
            key={cat.id}
            icon={cat.icon}
            label={cat.label}
            description={cat.description}
          >
            <Toggle
              on={prefs.categories[cat.id]}
              onToggle={() => handleToggleCategory(cat.id)}
              disabled={!prefs.enabled}
              sound={false}
            />
          </OptionRow>
        ))}
      </div>

      <div className={settingsStyles.sectionBlock}>
        <div className={cc.sectionHeadingRow}>
          <span className={settingsStyles.sectionLabel}>Sound palette preview</span>
          <span className={cc.monoMetric}>{descriptors.length} synthesized cues</span>
        </div>

        {!canAudition && (
          <div className={settingsStyles.infoNote} role="status">
            <Info size={15} aria-hidden="true" />
            <span>
              {!prefs.enabled
                ? 'Sound effects are muted. Enable Sound effects above to audition the palette.'
                : 'Master volume is at 0%. Raise volume above 0% to audition the palette.'}
            </span>
          </div>
        )}

        <div className={soundStyles.previewList}>
          {descriptors.map((item) => {
            const isPlaying = activePreview === item.id;
            const durRatio = Math.max(8, Math.round((item.durationMs / maxDurationMs) * 100));
            return (
              <div
                key={item.id}
                className={soundStyles.previewRow}
                data-playing={isPlaying}
              >
                <div className={soundStyles.previewMeta}>
                  <div className={soundStyles.previewTitleLine}>
                    <span className={soundStyles.previewTitle}>{item.label}</span>
                    <code className={soundStyles.previewCode}>{item.id}</code>
                  </div>
                  <span className={soundStyles.previewWhen}>{item.whenItPlays}</span>
                  <div className={`${cc.meterTrack} ${cc.meterTrackCompact}`}>
                    <div
                      className={cc.meterFill}
                      data-tone={isPlaying ? 'success' : 'info'}
                      style={{ width: `${durRatio}%` }}
                    />
                  </div>
                </div>

                <div className={soundStyles.previewRight}>
                  <span className={soundStyles.previewDuration}>{item.durationMs} ms</span>
                  <button
                    type="button"
                    className={soundStyles.previewBtn}
                    data-playing={isPlaying}
                    disabled={!canAudition}
                    onClick={() => handlePreview(item.id, item.durationMs)}
                    aria-label={`Preview ${item.label}`}
                  >
                    <Play size={12} aria-hidden="true" />
                    <span>{isPlaying ? 'Playing' : 'Preview'}</span>
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
