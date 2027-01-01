import React, { useState } from 'react';
import { motion, useReducedMotion } from 'framer-motion';
import {
  Palette,
  Sun,
  Moon,
  Monitor,
  Type,
  Zap,
  Layers,
  Info,
  Play,
  Clock,
} from 'lucide-react';
import type { ThemeMode, DensityMode } from '../../types/ui';
import type { AnimSpeed, GlassLevel } from './types';
import { OptionRow } from './ui';
import { ANIM_SPEED_PROFILES, getAnimSpeedProfile } from '../../lib/motion';
import { soundManager } from '../../lib/sound';
import { AUTOMATIC_TIME_ZONE, browserTimeZone, listTimeZones } from '../../lib/time-zone';
import styles from '../SettingsPage.module.css';
import cc from './ControlCenter.module.css';

const DENSITY_SPEC_LABELS: Record<DensityMode, { bubblePad: string; lineHeight: string; rowHeight: string; desc: string }> = {
  compact: {
    bubblePad: '10px 14px',
    lineHeight: '1.50',
    rowHeight: '44px',
    desc: 'Tight information density across threads, sidebar, and controls.',
  },
  comfortable: {
    bubblePad: '16px 20px',
    lineHeight: '1.68',
    rowHeight: '54px',
    desc: 'Balanced workspace rhythm for sustained reading and drafting.',
  },
  spacious: {
    bubblePad: '24px 32px',
    lineHeight: '1.82',
    rowHeight: '66px',
    desc: 'Generous vertical breathing room, wider margins, and taller touch targets.',
  },
};

export function AppearanceTab({
  theme,
  resolvedTheme,
  setTheme,
  density,
  setDensity,
  animSpeed,
  setAnimSpeed,
  timeZone,
  setTimeZone,
  glassLevel,
  setGlassLevel,
}: {
  theme: ThemeMode;
  resolvedTheme: string;
  setTheme: (t: ThemeMode) => void;
  density: DensityMode;
  setDensity: (d: DensityMode) => void;
  animSpeed: AnimSpeed;
  setAnimSpeed: (s: AnimSpeed) => void;
  timeZone: string;
  setTimeZone: (zone: string) => void;
  glassLevel: GlassLevel;
  setGlassLevel: (l: GlassLevel) => void;
}) {
  const reduced = useReducedMotion();
  const [choreographyRunId, setChoreographyRunId] = useState(0);
  const deviceZone = browserTimeZone();
  const timeZones = listTimeZones();

  const profile = getAnimSpeedProfile(animSpeed);
  const densitySpec = DENSITY_SPEC_LABELS[density] ?? DENSITY_SPEC_LABELS.comfortable;
  const isInstant = Boolean(reduced) || animSpeed === 'instant';
  const enterSec = isInstant ? 0.001 : profile.enterMs / 1000;
  const leadDelaySec = isInstant ? 0 : profile.waveLeadMs / 1000;
  const tailBaseSec = isInstant ? 0 : profile.waveTailMs / 1000;
  const chipStepSec = isInstant ? 0 : (animSpeed === 'fast' ? 0.018 : animSpeed === 'relaxed' ? 0.056 : 0.032);

  const themeOptions: { value: ThemeMode; label: string; icon: typeof Sun }[] = [
    { value: 'light', label: 'Light', icon: Sun },
    { value: 'dark', label: 'Dark', icon: Moon },
    { value: 'system', label: 'System', icon: Monitor },
  ];

  const densityOptions: { value: DensityMode; label: string }[] = [
    { value: 'compact', label: 'Compact' },
    { value: 'comfortable', label: 'Default' },
    { value: 'spacious', label: 'Spacious' },
  ];

  const animOptions: { value: AnimSpeed; label: string }[] = [
    { value: 'instant', label: 'None' },
    { value: 'fast', label: 'Fast' },
    { value: 'normal', label: 'Normal' },
    { value: 'relaxed', label: 'Slow' },
  ];

  const glassOptions: { value: GlassLevel; label: string }[] = [
    { value: 'off', label: 'Off' },
    { value: 'standard', label: 'Soft' },
    { value: 'intense', label: 'Deep' },
    { value: 'liquid', label: 'Liquid' },
  ];

  const triggerMotionTest = () => {
    soundManager.play('ui.select');
    setChoreographyRunId((n) => n + 1);
  };

  const waveChips = [
    { label: 'Enter', value: `${profile.enterMs}ms` },
    { label: 'Exit', value: `${profile.exitMs}ms` },
    { label: 'Travel', value: `${profile.travelPx}px` },
  ];

  return (
    <div className={styles.section}>
      <div className={styles.sectionBlock}>
        <span className={styles.sectionLabel}>Live workspace preview</span>
        <div className={cc.panel}>
          <div className={cc.panelHeader}>
            <div className={cc.panelTitleBlock}>
              <span className={cc.panelTitle}>Surface & choreography simulator</span>
              <span className={cc.panelSub}>
                Theme: {resolvedTheme} · Density: {density} · Glass: {glassLevel} · Motion: {ANIM_SPEED_PROFILES[animSpeed].label}
              </span>
            </div>
            <button type="button" className={cc.btnInline} onClick={triggerMotionTest}>
              <Play size={11} aria-hidden="true" /> Test motion
            </button>
          </div>

          <div className={cc.motionMetaBar}>
            <span className={cc.motionCurveTag}>{profile.curveLabel}</span>
            <span className={cc.motionCharDesc}>{profile.character}</span>
          </div>

          <div className={cc.previewBackdrop}>
            <div
              key={`${choreographyRunId}-${animSpeed}`}
              className={cc.previewGlassSurface}
              data-glass={glassLevel}
              data-density={density}
            >
              <motion.div
                className={cc.previewBubbleUser}
                initial={isInstant ? false : { opacity: 0, y: profile.travelPx }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: enterSec, ease: profile.easeOut }}
              >
                Compare {density} spacing and {profile.label.toLowerCase()} arrival velocity.
              </motion.div>

              <motion.div
                className={cc.previewBubbleAssistant}
                initial={isInstant ? false : { opacity: 0, y: profile.travelPx }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: enterSec, delay: leadDelaySec, ease: profile.easeSilk }}
              >
                <span>{densitySpec.desc}</span>
                <div className={cc.motionWaveRow}>
                  {waveChips.map((chip, idx) => (
                    <motion.span
                      key={chip.label}
                      className={cc.motionWaveChip}
                      initial={isInstant ? false : { opacity: 0, y: Math.max(3, Math.round(profile.travelPx * 0.6)) }}
                      animate={{ opacity: 1, y: 0 }}
                      transition={
                        isInstant
                          ? { duration: 0.001 }
                          : {
                              ...profile.spring,
                              delay: tailBaseSec + idx * chipStepSec,
                            }
                      }
                    >
                      <span>{chip.label}</span>
                      <strong>{chip.value}</strong>
                    </motion.span>
                  ))}
                </div>
              </motion.div>
            </div>
          </div>

          <div className={cc.densityMeterGrid}>
            <div className={cc.densityMeterItem}>
              <span className={cc.densityMeterLabel}>Surface padding</span>
              <span className={cc.densityMeterValue}>{densitySpec.bubblePad}</span>
            </div>
            <div className={cc.densityMeterItem}>
              <span className={cc.densityMeterLabel}>Body line-height</span>
              <span className={cc.densityMeterValue}>{densitySpec.lineHeight}</span>
            </div>
            <div className={cc.densityMeterItem}>
              <span className={cc.densityMeterLabel}>Control height</span>
              <span className={cc.densityMeterValue}>{densitySpec.rowHeight}</span>
            </div>
          </div>
        </div>
      </div>

      <div className={styles.sectionBlock}>
        <span className={styles.sectionLabel}>Theme</span>
        <OptionRow icon={Palette} label="Color mode" description={`Currently showing the ${resolvedTheme} theme.`}>
          <div className={styles.pillGroup}>
            {themeOptions.map((opt) => (
              <button
                key={opt.value}
                className={styles.pill}
                data-active={theme === opt.value}
                onClick={() => {
                  if (theme !== opt.value) soundManager.play('ui.select');
                  setTheme(opt.value);
                }}
                type="button"
              >
                <opt.icon size={12} />
                <span>{opt.label}</span>
              </button>
            ))}
          </div>
        </OptionRow>

        <OptionRow
          icon={Clock}
          label="Time zone"
          description={
            timeZone === AUTOMATIC_TIME_ZONE
              ? `Automatic: this device reports ${deviceZone || 'no zone'}. Change it if the clock is wrong.`
              : `Fixed to ${timeZone}. The homepage greeting follows this zone.`
          }
        >
          <select
            className={styles.select}
            value={timeZone}
            onChange={(event) => {
              soundManager.play('ui.select');
              setTimeZone(event.target.value);
            }}
          >
            <option value={AUTOMATIC_TIME_ZONE}>Automatic ({deviceZone || 'device'})</option>
            {timeZones.map((zone) => (
              <option key={zone} value={zone}>{zone}</option>
            ))}
          </select>
        </OptionRow>

        <OptionRow icon={Type} label="Spacing" description="How much room messages, sidebar rows, and panels get.">
          <div className={styles.pillGroup}>
            {densityOptions.map((opt) => (
              <button
                key={opt.value}
                className={styles.pill}
                data-active={density === opt.value}
                onClick={() => {
                  if (density !== opt.value) soundManager.play('ui.select');
                  setDensity(opt.value);
                }}
                type="button"
              >
                <span>{opt.label}</span>
              </button>
            ))}
          </div>
        </OptionRow>
      </div>

      <div className={styles.sectionBlock}>
        <span className={styles.sectionLabel}>Motion & effects</span>
        <OptionRow icon={Zap} label="Animation speed" description="Crafted easing curves, travel distance, and wave stagger.">
          <div className={styles.pillGroup}>
            {animOptions.map((opt) => (
              <button
                key={opt.value}
                className={styles.pill}
                data-active={animSpeed === opt.value}
                onClick={() => {
                  if (animSpeed !== opt.value) soundManager.play('ui.select');
                  setAnimSpeed(opt.value);
                  setChoreographyRunId((n) => n + 1);
                }}
                type="button"
              >
                <span>{opt.label}</span>
              </button>
            ))}
          </div>
        </OptionRow>

        <OptionRow icon={Layers} label="Glass effect" description="Frosted blur behind panels. Higher levels use more GPU.">
          <div className={styles.pillGroup}>
            {glassOptions.map((opt) => (
              <button
                key={opt.value}
                className={styles.pill}
                data-active={glassLevel === opt.value}
                onClick={() => {
                  if (glassLevel !== opt.value) soundManager.play('ui.select');
                  setGlassLevel(opt.value);
                }}
                type="button"
              >
                <span>{opt.label}</span>
              </button>
            ))}
          </div>
        </OptionRow>
      </div>

      <div className={styles.infoNote}>
        <Info size={13} />
        <span>We follow your system&apos;s reduced-motion setting. Choosing <strong>None</strong> turns animations off entirely.</span>
      </div>
    </div>
  );
}
