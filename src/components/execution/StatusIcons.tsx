import type { CSSProperties, SVGAttributes } from 'react';

export interface StatusIconProps extends Omit<SVGAttributes<SVGSVGElement>, 'children'> {
  size?: number;
  className?: string;
  active?: boolean;
  style?: CSSProperties;
}

const BASE = {
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.65,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
};

/**
 * Load skill — document page with a crisp corner plus/sparkle mark.
 */
export function SkillLoadIcon({ size = 15, className, style }: StatusIconProps): JSX.Element {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      aria-hidden="true"
      className={className}
      style={style}
      {...BASE}
    >
      <path d="M14 3.5H7.5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h9a2 2 0 0 0 2-2V11" />
      <path d="M9.5 9.5h4.5" />
      <path d="M9.5 13.5h5" />
      <path d="M9.5 17.5h3" />
      <path d="M18.5 3.5v4" />
      <path d="M16.5 5.5h4" />
    </svg>
  );
}

/**
 * Read / View / List files — clean document page with ruled lines.
 */
export function FileReadIcon({ size = 15, className, style }: StatusIconProps): JSX.Element {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      aria-hidden="true"
      className={className}
      style={style}
      {...BASE}
    >
      <rect x="5" y="3.5" width="14" height="17" rx="2.5" />
      <path d="M9 8.5h6" />
      <path d="M9 12.5h6" />
      <path d="M9 16.5h3.5" />
    </svg>
  );
}

/**
 * Thinking — three orbital ellipses around a subtle nucleus.
 */
export function ThinkingAtomIcon({ size = 15, className, style }: StatusIconProps): JSX.Element {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      aria-hidden="true"
      className={className}
      style={style}
      {...BASE}
    >
      <ellipse cx="12" cy="12" rx="9" ry="3.8" transform="rotate(35 12 12)" />
      <ellipse cx="12" cy="12" rx="9" ry="3.8" transform="rotate(-35 12 12)" />
      <ellipse cx="12" cy="12" rx="9" ry="3.8" transform="rotate(90 12 12)" strokeOpacity="0.45" />
      <circle cx="12" cy="12" r="1.4" fill="currentColor" stroke="none" />
    </svg>
  );
}

/**
 * Inspect / Query / Memory / Runtime — horizontal bracket glyph with center node.
 */
export function InspectBracketsIcon({ size = 15, className, style }: StatusIconProps): JSX.Element {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      aria-hidden="true"
      className={className}
      style={style}
      {...BASE}
    >
      <path d="M7.5 8.5 3.5 12l4 3.5" />
      <path d="M16.5 8.5 20.5 12l-4 3.5" />
      <path d="M10.2 5.2 12 3.4l1.8 1.8" />
      <path d="M10.2 18.8 12 20.6l1.8-1.8" />
      <circle cx="12" cy="12" r="1.35" fill="currentColor" stroke="none" />
    </svg>
  );
}

/**
 * Write / Edit file — rounded square frame with diagonal pen stroke.
 */
export function FileEditIcon({ size = 15, className, style }: StatusIconProps): JSX.Element {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      aria-hidden="true"
      className={className}
      style={style}
      {...BASE}
    >
      <path d="M11.5 4.5H6.5a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-5" />
      <path d="M18.2 3.8a1.9 1.9 0 0 1 2.7 2.7L12 15.4l-3.4.8.8-3.4 8.8-9Z" />
    </svg>
  );
}

/**
 * Tool call — primary four-point sparkle with crisp secondary twinkle star.
 */
export function ToolSparkleIcon({ size = 15, className, style }: StatusIconProps): JSX.Element {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      aria-hidden="true"
      className={className}
      style={style}
      {...BASE}
    >
      <path d="M10.5 3.5c.6 4.2 2.4 6 6.5 6.5-4.1.5-5.9 2.3-6.5 6.5-.6-4.2-2.4-6-6.5-6.5 4.1-.5 5.9-2.3 6.5-6.5Z" />
      <path d="M18.5 14.5c.3 1.9 1.1 2.7 3 3-1.9.3-2.7 1.1-3 3-.3-1.9-1.1-2.7-3-3 1.9-.3 2.7-1.1 3-3Z" />
    </svg>
  );
}

/**
 * Bash / Shell / Run command — minimalist >_ prompt.
 */
export function TerminalPromptIcon({ size = 15, className, style }: StatusIconProps): JSX.Element {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      aria-hidden="true"
      className={className}
      style={style}
      {...BASE}
      strokeWidth={1.85}
    >
      <path d="M4.5 7.5 10 12.5 4.5 17.5" />
      <path d="M12.5 17.5h7" />
    </svg>
  );
}

/**
 * Web Search / Open page — clean globe with latitude/meridian arcs.
 */
export function WebGlobeIcon({ size = 15, className, style }: StatusIconProps): JSX.Element {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      aria-hidden="true"
      className={className}
      style={style}
      {...BASE}
    >
      <circle cx="12" cy="12" r="8.5" />
      <path d="M3.8 12h16.4" />
      <path d="M12 3.5c2.4 2.4 3.6 5.2 3.6 8.5s-1.2 6.1-3.6 8.5c-2.4-2.4-3.6-5.2-3.6-8.5s1.2-6.1 3.6-8.5Z" />
    </svg>
  );
}

/**
 * Package / Install — crisp isometric cube.
 */
export function PackageCubeIcon({ size = 15, className, style }: StatusIconProps): JSX.Element {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      aria-hidden="true"
      className={className}
      style={style}
      {...BASE}
    >
      <path d="M12 3.2 19.5 7.5v9L12 20.8 4.5 16.5v-9L12 3.2Z" />
      <path d="M12 12 19.5 7.5" />
      <path d="M12 12v8.8" />
      <path d="M12 12 4.5 7.5" />
    </svg>
  );
}

/**
 * Verification / Check — clean shield with checkmark.
 */
export function VerificationShieldIcon({ size = 15, className, style }: StatusIconProps): JSX.Element {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      aria-hidden="true"
      className={className}
      style={style}
      {...BASE}
    >
      <path d="M12 3.5 19 6.5v5.3c0 4.4-2.9 7.8-7 9.2-4.1-1.4-7-4.8-7-9.2V6.5l7-3Z" />
      <path d="m9 12.2 2.1 2.1 4-4.2" />
    </svg>
  );
}

/**
 * Waiting / Approval gate — clean circle with hands.
 */
export function WaitingClockIcon({ size = 15, className, style }: StatusIconProps): JSX.Element {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      aria-hidden="true"
      className={className}
      style={style}
      {...BASE}
    >
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 7.5v4.8l3.2 1.8" />
    </svg>
  );
}

/**
 * Error / Failed — crisp triangle warning mark.
 */
export function AlertErrorIcon({ size = 15, className, style }: StatusIconProps): JSX.Element {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      aria-hidden="true"
      className={className}
      style={style}
      {...BASE}
    >
      <path d="M10.4 4.7 3.7 16.5a1.8 1.8 0 0 0 1.6 2.7h13.4a1.8 1.8 0 0 0 1.6-2.7L13.6 4.7a1.8 1.8 0 0 0-3.2 0Z" />
      <path d="M12 9.5v4" />
      <circle cx="12" cy="16" r="0.8" fill="currentColor" stroke="none" />
    </svg>
  );
}

/**
 * Completed status checkmark for header summary.
 */
export function StatusDoneCheckIcon({ size = 14, className, style }: StatusIconProps): JSX.Element {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      aria-hidden="true"
      className={className}
      style={style}
      {...BASE}
      strokeWidth={2}
    >
      <path d="M5 12.5 9.8 17.2 19 7" />
    </svg>
  );
}

/**
 * Expand/collapse chevron pointing up when open (^), rotating down when collapsed.
 */
export function StatusChevronIcon({
  size = 14,
  className,
  style,
  ...rest
}: StatusIconProps): JSX.Element {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      aria-hidden="true"
      className={className}
      style={style}
      {...BASE}
      strokeWidth={1.85}
      {...rest}
    >
      <path d="m6 14.5 6-6 6 6" />
    </svg>
  );
}
