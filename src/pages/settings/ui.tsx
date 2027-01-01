import React from 'react';
import type { LucideIcon } from 'lucide-react';
import { Slider } from '../../components/ui/slider';
import { soundManager, type UISound } from '../../lib/sound';
import styles from '../SettingsPage.module.css';

export function Toggle({
  on,
  onToggle,
  disabled,
  ariaLabel,
  sound = 'ui.select',
}: {
  on: boolean;
  onToggle: () => void;
  disabled?: boolean;
  ariaLabel?: string;
  sound?: UISound | false;
}) {
  return (
    <button
      className={styles.toggle}
      data-on={on}
      data-disabled={disabled}
      onClick={() => {
        if (disabled) return;
        if (sound !== false) {
          soundManager.play(sound);
        }
        onToggle();
      }}
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={ariaLabel}
      disabled={disabled}
    >
      <span className={styles.toggleDot} />
    </button>
  );
}

export function OptionRow({
  icon: Icon,
  label,
  description,
  badge,
  inline,
  stacked,
  disabled,
  footer,
  children,
}: {
  icon?: LucideIcon;
  label: string;
  description?: string;
  badge?: string;
  inline?: boolean;
  stacked?: boolean;
  disabled?: boolean;
  footer?: React.ReactNode;
  children: React.ReactNode;
}) {
  const isInline = inline !== undefined ? inline : (
    !stacked && React.isValidElement(children) && children.type === Toggle
  );

  return (
    <div
      className={styles.optionRow}
      data-inline={isInline}
      data-stacked={stacked ? 'true' : undefined}
      data-disabled={disabled ? 'true' : undefined}
    >
      <div className={styles.optionMain}>
        {Icon && (
          <div className={styles.optionIcon}>
            <Icon size={15} aria-hidden="true" />
          </div>
        )}
        <div className={styles.optionInfo}>
          <div className={styles.optionLabelRow}>
            <span className={styles.optionLabel}>{label}</span>
            {badge && <span className={styles.optionBadge}>{badge}</span>}
          </div>
          {description && <span className={styles.optionDescription}>{description}</span>}
        </div>
      </div>
      <div className={styles.optionControl}>
        {children}
      </div>
      {footer && (
        <div className={styles.optionFooter}>
          {footer}
        </div>
      )}
    </div>
  );
}

export function SliderOption({
  icon: Icon,
  label,
  description,
  value,
  displayValue,
  min,
  max,
  step,
  onChange,
  disabled,
  subtitle,
}: {
  icon?: LucideIcon;
  label: string;
  description?: string;
  value: number;
  displayValue: string | number;
  min: number;
  max: number;
  step: number;
  onChange: (val: number) => void;
  disabled?: boolean;
  subtitle?: string;
}) {
  return (
    <div className={styles.sliderRow} data-disabled={disabled}>
      <div className={styles.sliderHeader}>
        {Icon && (
          <div className={styles.optionIcon}>
            <Icon size={15} aria-hidden="true" />
          </div>
        )}
        <div className={styles.sliderMeta}>
          <div className={styles.sliderLabelRow}>
            <span className={styles.optionLabel}>{label}</span>
            <span className={styles.sliderValue}>{displayValue}</span>
          </div>
          {description && <span className={styles.optionDescription}>{description}</span>}
        </div>
      </div>
      <div className={styles.sliderControlWrap}>
        <Slider
          min={min}
          max={max}
          step={step}
          value={[value]}
          disabled={disabled}
          onValueChange={([v]) => onChange(v)}
        />
        <div className={styles.sliderRangeScale} aria-hidden="true">
          <span>{min.toLocaleString()}</span>
          <span>{max.toLocaleString()}</span>
        </div>
      </div>
      {subtitle && <span className={styles.sliderSubtitle}>{subtitle}</span>}
    </div>
  );
}
