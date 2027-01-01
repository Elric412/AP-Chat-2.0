import { useId, type ReactNode } from 'react';
import type { SkillCategory } from '../../types/skills';
import { cn } from '../../lib/utils';
import {
  getBaseSkillLogoSvgString,
  parseBaseSkillLogo,
  scopeSvgMarkupIds,
  type BaseSkillLogoKey,
} from './base-skill-logos';
import styles from './SkillIcon.module.css';

export type SkillIconKey =
  | 'frontend-design'
  | 'backend-developer'
  | 'typescript-pro'
  | 'technical-writer'
  | 'data-analyst'
  | 'security-auditor'
  | 'devops-engineer'
  | 'ux-designer'
  | 'docx'
  | 'multi-source-research'
  | 'custom-core'
  | 'terminal-ops'
  | 'architecture-grid'
  | 'web-synthesis'
  | 'mobile-craft'
  | 'api-bridge'
  | 'transition-craft'
  | 'interface-polish'
  | 'foundational-thinking'
  | 'security-baseline'
  | 'debugging-trace'
  | 'anatomy'
  | 'book-to-skill'
  | 'j-space';

type SkillIconTone =
  | 'violet'
  | 'blue'
  | 'cyan'
  | 'emerald'
  | 'teal'
  | 'amber'
  | 'coral'
  | 'rose'
  | 'indigo'
  | 'cobalt'
  | 'neutral';

interface SkillIconDefinition {
  id: SkillIconKey;
  label: string;
  tone: SkillIconTone;
  glyph: () => ReactNode;
  markup: string;
}

export const DEFAULT_CUSTOM_SKILL_ICON: SkillIconKey = 'custom-core';

const ICON_DEFINITIONS: Record<SkillIconKey, SkillIconDefinition> = {
  'frontend-design': {
    id: 'frontend-design',
    label: 'Interface Canvas',
    tone: 'violet',
    glyph: () => (
      <>
        <rect x="3" y="4" width="18" height="16" rx="3" fill="currentColor" fillOpacity="0.14" stroke="currentColor" strokeWidth="1.65" />
        <path d="M3 8.5h18" stroke="currentColor" strokeWidth="1.45" strokeOpacity="0.65" />
        <path d="M6.75 16.25c1.8-4.5 5.8-.5 10.5-4.75" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" />
        <rect x="5.25" y="14.75" width="3" height="3" rx="0.75" fill="var(--color-surface-1)" stroke="currentColor" strokeWidth="1.45" />
        <rect x="15.75" y="10" width="3" height="3" rx="0.75" fill="var(--color-surface-1)" stroke="currentColor" strokeWidth="1.45" />
        <circle cx="6.25" cy="6.25" r="0.8" fill="currentColor" />
        <circle cx="8.75" cy="6.25" r="0.8" fill="currentColor" fillOpacity="0.55" />
      </>
    ),
    markup:
      '<rect x="3" y="4" width="18" height="16" rx="3" fill="currentColor" fill-opacity="0.14" stroke="currentColor" stroke-width="1.65"/><path d="M3 8.5h18" stroke="currentColor" stroke-width="1.45" stroke-opacity="0.65"/><path d="M6.75 16.25c1.8-4.5 5.8-.5 10.5-4.75" stroke="currentColor" stroke-width="1.65" stroke-linecap="round"/><rect x="5.25" y="14.75" width="3" height="3" rx="0.75" fill="currentColor"/><rect x="15.75" y="10" width="3" height="3" rx="0.75" fill="currentColor"/>',
  },
  'backend-developer': {
    id: 'backend-developer',
    label: 'Server Architecture',
    tone: 'teal',
    glyph: () => (
      <>
        <rect x="3.5" y="3.75" width="17" height="5.5" rx="2" fill="currentColor" fillOpacity="0.15" stroke="currentColor" strokeWidth="1.65" />
        <rect x="3.5" y="14.75" width="17" height="5.5" rx="2" fill="currentColor" fillOpacity="0.15" stroke="currentColor" strokeWidth="1.65" />
        <circle cx="6.5" cy="6.5" r="0.95" fill="currentColor" />
        <path d="M9.5 6.5h7.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeOpacity="0.7" />
        <circle cx="6.5" cy="17.5" r="0.95" fill="currentColor" />
        <path d="M9.5 17.5h7.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeOpacity="0.7" />
        <path d="M12 9.25v5.5M8.25 12h7.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeOpacity="0.8" />
        <circle cx="12" cy="12" r="1.45" fill="var(--color-surface-1)" stroke="currentColor" strokeWidth="1.45" />
      </>
    ),
    markup:
      '<rect x="3.5" y="3.75" width="17" height="5.5" rx="2" fill="currentColor" fill-opacity="0.15" stroke="currentColor" stroke-width="1.65"/><rect x="3.5" y="14.75" width="17" height="5.5" rx="2" fill="currentColor" fill-opacity="0.15" stroke="currentColor" stroke-width="1.65"/><circle cx="6.5" cy="6.5" r="0.95" fill="currentColor"/><path d="M9.5 6.5h7.5M9.5 17.5h7.5M12 9.25v5.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/><circle cx="6.5" cy="17.5" r="0.95" fill="currentColor"/>',
  },
  'typescript-pro': {
    id: 'typescript-pro',
    label: 'TypeScript',
    tone: 'blue',
    glyph: () => (
      <>
        <rect x="3" y="3" width="18" height="18" rx="4" fill="currentColor" fillOpacity="0.17" stroke="currentColor" strokeWidth="1.65" />
        <path d="M6.75 9.75h5.2M9.35 9.75v7.1" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" />
        <path
          d="M17.25 10.65c-.48-.58-1.15-.9-1.95-.9-1.15 0-1.95.62-1.95 1.52 0 .96.88 1.32 2.02 1.66 1.12.34 1.98.76 1.98 1.85 0 1.12-.95 1.87-2.22 1.87-.95 0-1.74-.34-2.23-.96"
          stroke="currentColor"
          strokeWidth="1.68"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </>
    ),
    markup:
      '<rect x="3" y="3" width="18" height="18" rx="4" fill="currentColor" fill-opacity="0.17" stroke="currentColor" stroke-width="1.65"/><path d="M6.75 9.75h5.2M9.35 9.75v7.1" stroke="currentColor" stroke-width="1.75" stroke-linecap="round"/><path d="M17.25 10.65c-.48-.58-1.15-.9-1.95-.9-1.15 0-1.95.62-1.95 1.52 0 .96.88 1.32 2.02 1.66 1.12.34 1.98.76 1.98 1.85 0 1.12-.95 1.87-2.22 1.87-.95 0-1.74-.34-2.23-.96" stroke="currentColor" stroke-width="1.68" stroke-linecap="round"/>',
  },
  'technical-writer': {
    id: 'technical-writer',
    label: 'Editorial Nib',
    tone: 'amber',
    glyph: () => (
      <>
        <path
          d="M12 3.2L16.6 9.3L14.2 14.4H9.8L7.4 9.3L12 3.2Z"
          fill="currentColor"
          fillOpacity="0.16"
          stroke="currentColor"
          strokeWidth="1.65"
          strokeLinejoin="round"
        />
        <path d="M12 3.5v5.6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        <circle cx="12" cy="10.4" r="1.1" fill="currentColor" />
        <path d="M5.5 17.6h13M7.5 20.6h9" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" />
      </>
    ),
    markup:
      '<path d="M12 3.2L16.6 9.3L14.2 14.4H9.8L7.4 9.3L12 3.2Z" fill="currentColor" fill-opacity="0.16" stroke="currentColor" stroke-width="1.65" stroke-linejoin="round"/><path d="M12 3.5v5.6M5.5 17.6h13M7.5 20.6h9" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/><circle cx="12" cy="10.4" r="1.1" fill="currentColor"/>',
  },
  'data-analyst': {
    id: 'data-analyst',
    label: 'Analytics Series',
    tone: 'cyan',
    glyph: () => (
      <>
        <rect x="4" y="13.5" width="3.5" height="6.5" rx="1" fill="currentColor" fillOpacity="0.2" stroke="currentColor" strokeWidth="1.55" />
        <rect x="10.25" y="10.25" width="3.5" height="9.75" rx="1" fill="currentColor" fillOpacity="0.2" stroke="currentColor" strokeWidth="1.55" />
        <rect x="16.5" y="7" width="3.5" height="13" rx="1" fill="currentColor" fillOpacity="0.2" stroke="currentColor" strokeWidth="1.55" />
        <path d="M5.75 10L12 6.6L18.25 3.6" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" />
        <circle cx="5.75" cy="10" r="1.3" fill="var(--color-surface-1)" stroke="currentColor" strokeWidth="1.45" />
        <circle cx="12" cy="6.6" r="1.3" fill="var(--color-surface-1)" stroke="currentColor" strokeWidth="1.45" />
        <circle cx="18.25" cy="3.6" r="1.3" fill="currentColor" />
      </>
    ),
    markup:
      '<rect x="4" y="13.5" width="3.5" height="6.5" rx="1" fill="currentColor" fill-opacity="0.2" stroke="currentColor" stroke-width="1.55"/><rect x="10.25" y="10.25" width="3.5" height="9.75" rx="1" fill="currentColor" fill-opacity="0.2" stroke="currentColor" stroke-width="1.55"/><rect x="16.5" y="7" width="3.5" height="13" rx="1" fill="currentColor" fill-opacity="0.2" stroke="currentColor" stroke-width="1.55"/><path d="M5.75 10L12 6.6L18.25 3.6" stroke="currentColor" stroke-width="1.65" stroke-linecap="round"/>',
  },
  'security-auditor': {
    id: 'security-auditor',
    label: 'Security Shield',
    tone: 'emerald',
    glyph: () => (
      <>
        <path
          d="M12 2.9L19 5.6V11.3C19 15.9 15.95 19.45 12 21.1C8.05 19.45 5 15.9 5 11.3V5.6L12 2.9Z"
          fill="currentColor"
          fillOpacity="0.15"
          stroke="currentColor"
          strokeWidth="1.65"
          strokeLinejoin="round"
        />
        <path
          d="M12 5.75L16.35 7.45V11.25C16.35 14.15 14.45 16.55 12 17.85"
          stroke="currentColor"
          strokeWidth="1.2"
          strokeOpacity="0.45"
          strokeLinecap="round"
        />
        <path d="M9.15 12.1L11.1 14.05L15 9.85" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" />
      </>
    ),
    markup:
      '<path d="M12 2.9L19 5.6V11.3C19 15.9 15.95 19.45 12 21.1C8.05 19.45 5 15.9 5 11.3V5.6L12 2.9Z" fill="currentColor" fill-opacity="0.15" stroke="currentColor" stroke-width="1.65" stroke-linejoin="round"/><path d="M9.15 12.1L11.1 14.05L15 9.85" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"/>',
  },
  'devops-engineer': {
    id: 'devops-engineer',
    label: 'Deployment Loop',
    tone: 'coral',
    glyph: () => (
      <>
        <path d="M6.2 7.25A7.6 7.6 0 0 1 17.9 7.35" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
        <path d="M15.8 7.55H18.35V5" stroke="currentColor" strokeWidth="1.55" strokeLinecap="round" strokeLinejoin="round" />
        <path d="M17.8 16.75A7.6 7.6 0 0 1 6.1 16.65" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
        <path d="M8.2 16.45H5.65V19" stroke="currentColor" strokeWidth="1.55" strokeLinecap="round" strokeLinejoin="round" />
        <polygon
          points="12,8.1 15.5,10.1 15.5,13.9 12,15.9 8.5,13.9 8.5,10.1"
          fill="currentColor"
          fillOpacity="0.18"
          stroke="currentColor"
          strokeWidth="1.55"
          strokeLinejoin="round"
        />
        <path d="M12 12v3.9M12 12l3.5-1.9M12 12l-3.5-1.9" stroke="currentColor" strokeWidth="1.3" strokeOpacity="0.8" />
      </>
    ),
    markup:
      '<path d="M6.2 7.25A7.6 7.6 0 0 1 17.9 7.35M17.8 16.75A7.6 7.6 0 0 1 6.1 16.65" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/><polygon points="12,8.1 15.5,10.1 15.5,13.9 12,15.9 8.5,13.9 8.5,10.1" fill="currentColor" fill-opacity="0.18" stroke="currentColor" stroke-width="1.55" stroke-linejoin="round"/>',
  },
  'ux-designer': {
    id: 'ux-designer',
    label: 'Interaction Pointer',
    tone: 'rose',
    glyph: () => (
      <>
        <circle cx="9.25" cy="9.25" r="5.5" stroke="currentColor" strokeWidth="1.45" strokeOpacity="0.45" strokeDasharray="2.4 2.2" />
        <circle cx="9.25" cy="9.25" r="2.2" fill="currentColor" fillOpacity="0.22" stroke="currentColor" strokeWidth="1.55" />
        <path
          d="M11.6 11.6L20.1 14.95L16.25 16.25L14.95 20.1L11.6 11.6Z"
          fill="currentColor"
          fillOpacity="0.2"
          stroke="currentColor"
          strokeWidth="1.65"
          strokeLinejoin="round"
        />
      </>
    ),
    markup:
      '<circle cx="9.25" cy="9.25" r="5.5" stroke="currentColor" stroke-width="1.45" stroke-opacity="0.45"/><circle cx="9.25" cy="9.25" r="2.2" fill="currentColor" fill-opacity="0.22" stroke="currentColor" stroke-width="1.55"/><path d="M11.6 11.6L20.1 14.95L16.25 16.25L14.95 20.1L11.6 11.6Z" fill="currentColor" fill-opacity="0.2" stroke="currentColor" stroke-width="1.65" stroke-linejoin="round"/>',
  },
  docx: {
    id: 'docx',
    label: 'Structured Document',
    tone: 'cobalt',
    glyph: () => (
      <>
        <path
          d="M6.5 3.25H14.25L18.75 7.75V19.25A1.5 1.5 0 0 1 17.25 20.75H6.75A1.5 1.5 0 0 1 5.25 19.25V4.75A1.5 1.5 0 0 1 6.5 3.25Z"
          fill="currentColor"
          fillOpacity="0.14"
          stroke="currentColor"
          strokeWidth="1.65"
          strokeLinejoin="round"
        />
        <path d="M14 3.4V8H18.6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        <rect x="8.25" y="9.75" width="4.5" height="2.75" rx="0.7" fill="currentColor" fillOpacity="0.32" stroke="currentColor" strokeWidth="1.25" />
        <path d="M8.25 15.25h7.5M8.25 17.9h5.2" stroke="currentColor" strokeWidth="1.55" strokeLinecap="round" />
      </>
    ),
    markup:
      '<path d="M6.5 3.25H14.25L18.75 7.75V19.25A1.5 1.5 0 0 1 17.25 20.75H6.75A1.5 1.5 0 0 1 5.25 19.25V4.75A1.5 1.5 0 0 1 6.5 3.25Z" fill="currentColor" fill-opacity="0.14" stroke="currentColor" stroke-width="1.65" stroke-linejoin="round"/><path d="M14 3.4V8H18.6M8.25 15.25h7.5M8.25 17.9h5.2" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>',
  },
  'multi-source-research': {
    id: 'multi-source-research',
    label: 'Source Synthesis Lens',
    tone: 'indigo',
    glyph: () => (
      <>
        <circle cx="10.75" cy="10.75" r="6.25" fill="currentColor" fillOpacity="0.14" stroke="currentColor" strokeWidth="1.65" />
        <path d="M15.4 15.4L19.75 19.75" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" />
        <path d="M10.75 8.6L8.75 12.1H12.75L10.75 8.6Z" stroke="currentColor" strokeWidth="1.25" strokeLinejoin="round" strokeOpacity="0.65" />
        <circle cx="10.75" cy="8.4" r="1.05" fill="currentColor" />
        <circle cx="8.65" cy="12.2" r="1.05" fill="currentColor" />
        <circle cx="12.85" cy="12.2" r="1.05" fill="currentColor" />
        <circle cx="18.5" cy="5.5" r="1.35" fill="currentColor" fillOpacity="0.65" />
      </>
    ),
    markup:
      '<circle cx="10.75" cy="10.75" r="6.25" fill="currentColor" fill-opacity="0.14" stroke="currentColor" stroke-width="1.65"/><path d="M15.4 15.4L19.75 19.75" stroke="currentColor" stroke-width="1.85" stroke-linecap="round"/><circle cx="10.75" cy="8.4" r="1.05" fill="currentColor"/><circle cx="8.65" cy="12.2" r="1.05" fill="currentColor"/><circle cx="12.85" cy="12.2" r="1.05" fill="currentColor"/>',
  },
  'custom-core': {
    id: 'custom-core',
    label: 'Neural Prism',
    tone: 'neutral',
    glyph: () => (
      <>
        <path
          d="M12 3.1L19.5 7.4V16.6L12 20.9L4.5 16.6V7.4L12 3.1Z"
          fill="currentColor"
          fillOpacity="0.1"
          stroke="currentColor"
          strokeWidth="1.65"
          strokeLinejoin="round"
        />
        <circle cx="12" cy="12" r="2.15" fill="currentColor" fillOpacity="0.25" stroke="currentColor" strokeWidth="1.55" />
        <path d="M12 9.85V6.25M13.85 13.05L17 14.85M10.15 13.05L7 14.85" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      </>
    ),
    markup:
      '<path d="M12 3.1L19.5 7.4V16.6L12 20.9L4.5 16.6V7.4L12 3.1Z" fill="currentColor" fill-opacity="0.1" stroke="currentColor" stroke-width="1.65" stroke-linejoin="round"/><circle cx="12" cy="12" r="2.15" stroke="currentColor" stroke-width="1.55"/><path d="M12 9.85V6.25M13.85 13.05L17 14.85M10.15 13.05L7 14.85" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>',
  },
  'terminal-ops': {
    id: 'terminal-ops',
    label: 'Command Shell',
    tone: 'teal',
    glyph: () => (
      <>
        <rect x="3" y="4.5" width="18" height="15" rx="3" fill="currentColor" fillOpacity="0.13" stroke="currentColor" strokeWidth="1.65" />
        <path d="M7.25 9.5L10.5 12L7.25 14.5" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
        <path d="M12.25 14.75H16.5" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
      </>
    ),
    markup:
      '<rect x="3" y="4.5" width="18" height="15" rx="3" fill="currentColor" fill-opacity="0.13" stroke="currentColor" stroke-width="1.65"/><path d="M7.25 9.5L10.5 12L7.25 14.5M12.25 14.75H16.5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>',
  },
  'architecture-grid': {
    id: 'architecture-grid',
    label: 'Modular Grid',
    tone: 'amber',
    glyph: () => (
      <>
        <rect x="3.75" y="3.75" width="7" height="7" rx="1.6" fill="currentColor" fillOpacity="0.18" stroke="currentColor" strokeWidth="1.6" />
        <rect x="13.25" y="3.75" width="7" height="7" rx="1.6" stroke="currentColor" strokeWidth="1.6" />
        <rect x="3.75" y="13.25" width="7" height="7" rx="1.6" stroke="currentColor" strokeWidth="1.6" />
        <rect x="13.25" y="13.25" width="7" height="7" rx="1.6" fill="currentColor" fillOpacity="0.18" stroke="currentColor" strokeWidth="1.6" />
      </>
    ),
    markup:
      '<rect x="3.75" y="3.75" width="7" height="7" rx="1.6" fill="currentColor" fill-opacity="0.18" stroke="currentColor" stroke-width="1.6"/><rect x="13.25" y="3.75" width="7" height="7" rx="1.6" stroke="currentColor" stroke-width="1.6"/><rect x="3.75" y="13.25" width="7" height="7" rx="1.6" stroke="currentColor" stroke-width="1.6"/><rect x="13.25" y="13.25" width="7" height="7" rx="1.6" fill="currentColor" fill-opacity="0.18" stroke="currentColor" stroke-width="1.6"/>',
  },
  'web-synthesis': {
    id: 'web-synthesis',
    label: 'Web Meridian',
    tone: 'cyan',
    glyph: () => (
      <>
        <circle cx="12" cy="12" r="8.25" fill="currentColor" fillOpacity="0.12" stroke="currentColor" strokeWidth="1.65" />
        <ellipse cx="12" cy="12" rx="3.75" ry="8.25" stroke="currentColor" strokeWidth="1.45" />
        <path d="M4.2 9.5h15.6M4.2 14.5h15.6" stroke="currentColor" strokeWidth="1.4" strokeOpacity="0.75" />
      </>
    ),
    markup:
      '<circle cx="12" cy="12" r="8.25" fill="currentColor" fill-opacity="0.12" stroke="currentColor" stroke-width="1.65"/><ellipse cx="12" cy="12" rx="3.75" ry="8.25" stroke="currentColor" stroke-width="1.45"/><path d="M4.2 9.5h15.6M4.2 14.5h15.6" stroke="currentColor" stroke-width="1.4"/>',
  },
  'mobile-craft': {
    id: 'mobile-craft',
    label: 'Mobile Device',
    tone: 'violet',
    glyph: () => (
      <>
        <rect x="6.5" y="3" width="11" height="18" rx="2.6" fill="currentColor" fillOpacity="0.14" stroke="currentColor" strokeWidth="1.65" />
        <path d="M10.25 5.8h3.5" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeOpacity="0.7" />
        <path d="M10 18h4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
      </>
    ),
    markup:
      '<rect x="6.5" y="3" width="11" height="18" rx="2.6" fill="currentColor" fill-opacity="0.14" stroke="currentColor" stroke-width="1.65"/><path d="M10.25 5.8h3.5M10 18h4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>',
  },
  'api-bridge': {
    id: 'api-bridge',
    label: 'API Circuit',
    tone: 'blue',
    glyph: () => (
      <>
        <circle cx="6.5" cy="7.5" r="2.5" fill="currentColor" fillOpacity="0.2" stroke="currentColor" strokeWidth="1.6" />
        <circle cx="17.5" cy="16.5" r="2.5" fill="currentColor" fillOpacity="0.2" stroke="currentColor" strokeWidth="1.6" />
        <circle cx="17.5" cy="7.5" r="2" stroke="currentColor" strokeWidth="1.5" strokeOpacity="0.7" />
        <path d="M9 7.5h6.5M9 9.1l6.1 5.7M6.5 10v4.5a2 2 0 0 0 2 2H15" stroke="currentColor" strokeWidth="1.55" strokeLinecap="round" strokeLinejoin="round" />
      </>
    ),
    markup:
      '<circle cx="6.5" cy="7.5" r="2.5" fill="currentColor" fill-opacity="0.2" stroke="currentColor" stroke-width="1.6"/><circle cx="17.5" cy="16.5" r="2.5" fill="currentColor" fill-opacity="0.2" stroke="currentColor" stroke-width="1.6"/><path d="M9 7.5h6.5M9 9.1l6.1 5.7M6.5 10v4.5a2 2 0 0 0 2 2H15" stroke="currentColor" stroke-width="1.55" stroke-linecap="round"/>',
  },
  'transition-craft': {
    id: 'transition-craft',
    label: 'Motion Spring',
    tone: 'coral',
    glyph: () => (
      <>
        <path d="M3.5 17.5c3.2 0 4.4-10.5 8-10.5 3.1 0 3.5 8.3 6.2 8.3 1.6 0 2.4-2.3 2.8-4.1" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" />
        <circle cx="3.5" cy="17.5" r="1.9" fill="currentColor" fillOpacity="0.2" stroke="currentColor" strokeWidth="1.5" />
        <path d="M17.4 8.6l3.1 2.5-3.7.7" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
      </>
    ),
    markup:
      '<path d="M3.5 17.5c3.2 0 4.4-10.5 8-10.5 3.1 0 3.5 8.3 6.2 8.3 1.6 0 2.4-2.3 2.8-4.1" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round"/><circle cx="3.5" cy="17.5" r="1.9" fill="currentColor" fill-opacity="0.2" stroke="currentColor" stroke-width="1.5"/><path d="M17.4 8.6l3.1 2.5-3.7.7" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>',
  },
  'interface-polish': {
    id: 'interface-polish',
    label: 'Pixel Loupe',
    tone: 'indigo',
    glyph: () => (
      <>
        <rect x="3.5" y="4" width="17" height="16" rx="3" stroke="currentColor" strokeWidth="1.65" />
        <path d="M3.5 9.25h17M8.75 9.25V20" stroke="currentColor" strokeWidth="1.45" strokeOpacity="0.7" />
        <circle cx="14" cy="14.25" r="2.9" fill="currentColor" fillOpacity="0.16" stroke="currentColor" strokeWidth="1.5" />
        <path d="M16.1 16.4l2.15 2.15" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
      </>
    ),
    markup:
      '<rect x="3.5" y="4" width="17" height="16" rx="3" stroke="currentColor" stroke-width="1.65"/><path d="M3.5 9.25h17M8.75 9.25V20" stroke="currentColor" stroke-width="1.45" stroke-opacity="0.7"/><circle cx="14" cy="14.25" r="2.9" fill="currentColor" fill-opacity="0.16" stroke="currentColor" stroke-width="1.5"/><path d="M16.1 16.4l2.15 2.15" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>',
  },
  'foundational-thinking': {
    id: 'foundational-thinking',
    label: 'Foundation Blocks',
    tone: 'emerald',
    glyph: () => (
      <>
        <rect x="3.75" y="13" width="7.5" height="7.25" rx="1.5" fill="currentColor" fillOpacity="0.18" stroke="currentColor" strokeWidth="1.6" />
        <rect x="12.75" y="13" width="7.5" height="7.25" rx="1.5" stroke="currentColor" strokeWidth="1.6" />
        <rect x="8.25" y="4" width="7.5" height="7.25" rx="1.5" fill="currentColor" fillOpacity="0.12" stroke="currentColor" strokeWidth="1.6" />
      </>
    ),
    markup:
      '<rect x="3.75" y="13" width="7.5" height="7.25" rx="1.5" fill="currentColor" fill-opacity="0.18" stroke="currentColor" stroke-width="1.6"/><rect x="12.75" y="13" width="7.5" height="7.25" rx="1.5" stroke="currentColor" stroke-width="1.6"/><rect x="8.25" y="4" width="7.5" height="7.25" rx="1.5" fill="currentColor" fill-opacity="0.12" stroke="currentColor" stroke-width="1.6"/>',
  },
  'security-baseline': {
    id: 'security-baseline',
    label: 'Shield Rule',
    tone: 'rose',
    glyph: () => (
      <>
        <path d="M12 3.2l7.25 2.6v6.1c0 4.3-3.1 7.5-7.25 9-4.15-1.5-7.25-4.7-7.25-9V5.8L12 3.2Z" fill="currentColor" fillOpacity="0.12" stroke="currentColor" strokeWidth="1.65" strokeLinejoin="round" />
        <path d="M8.9 12.1l2.15 2.15 4-4.3" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
      </>
    ),
    markup:
      '<path d="M12 3.2l7.25 2.6v6.1c0 4.3-3.1 7.5-7.25 9-4.15-1.5-7.25-4.7-7.25-9V5.8L12 3.2Z" fill="currentColor" fill-opacity="0.12" stroke="currentColor" stroke-width="1.65" stroke-linejoin="round"/><path d="M8.9 12.1l2.15 2.15 4-4.3" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>',
  },
  'debugging-trace': {
    id: 'debugging-trace',
    label: 'Trace Ladder',
    tone: 'amber',
    glyph: () => (
      <>
        <path d="M4.5 19.5h4.75V14.5h5V9.5h5V4.5" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
        <circle cx="4.5" cy="19.5" r="1.7" fill="currentColor" />
        <circle cx="14.25" cy="9.5" r="1.7" fill="currentColor" fillOpacity="0.7" />
        <circle cx="19.25" cy="4.5" r="2" fill="currentColor" fillOpacity="0.2" stroke="currentColor" strokeWidth="1.5" />
      </>
    ),
    markup:
      '<path d="M4.5 19.5h4.75V14.5h5V9.5h5V4.5" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/><circle cx="4.5" cy="19.5" r="1.7" fill="currentColor"/><circle cx="14.25" cy="9.5" r="1.7" fill="currentColor" fill-opacity="0.7"/><circle cx="19.25" cy="4.5" r="2" fill="currentColor" fill-opacity="0.2" stroke="currentColor" stroke-width="1.5"/>',
  },
  anatomy: {
    id: 'anatomy',
    label: 'Isometric Rig',
    tone: 'cyan',
    glyph: () => (
      <>
        <path d="M12 3l8 4.5-8 4.5-8-4.5z" fill="currentColor" fillOpacity="0.18" stroke="currentColor" strokeWidth="1.55" strokeLinejoin="round" />
        <path d="M4 12.5l8 4.5 8-4.5" stroke="currentColor" strokeWidth="1.55" strokeLinecap="round" strokeLinejoin="round" />
        <path d="M4 16.5l8 4.5 8-4.5" stroke="currentColor" strokeWidth="1.55" strokeLinecap="round" strokeLinejoin="round" />
      </>
    ),
    markup:
      '<path d="M12 3l8 4.5-8 4.5-8-4.5z" fill="currentColor" fill-opacity="0.18" stroke="currentColor" stroke-width="1.55" stroke-linejoin="round"/><path d="M4 12.5l8 4.5 8-4.5M4 16.5l8 4.5 8-4.5" stroke="currentColor" stroke-width="1.55" stroke-linecap="round" stroke-linejoin="round"/>',
  },
  'book-to-skill': {
    id: 'book-to-skill',
    label: 'Codex Extract',
    tone: 'violet',
    glyph: () => (
      <>
        <path d="M4 5.5C6.5 4.5 9.5 4.8 11.5 6v13c-2-1.2-5-1.5-7.5-.5z" fill="currentColor" fillOpacity="0.16" stroke="currentColor" strokeWidth="1.55" strokeLinejoin="round" />
        <rect x="14.5" y="4.5" width="5.5" height="4" rx="1" stroke="currentColor" strokeWidth="1.45" />
        <rect x="14.5" y="10.25" width="5.5" height="4" rx="1" stroke="currentColor" strokeWidth="1.45" />
        <rect x="14.5" y="16" width="5.5" height="4" rx="1" stroke="currentColor" strokeWidth="1.45" />
      </>
    ),
    markup:
      '<path d="M4 5.5C6.5 4.5 9.5 4.8 11.5 6v13c-2-1.2-5-1.5-7.5-.5z" fill="currentColor" fill-opacity="0.16" stroke="currentColor" stroke-width="1.55" stroke-linejoin="round"/><rect x="14.5" y="4.5" width="5.5" height="4" rx="1" stroke="currentColor" stroke-width="1.45"/><rect x="14.5" y="10.25" width="5.5" height="4" rx="1" stroke="currentColor" stroke-width="1.45"/><rect x="14.5" y="16" width="5.5" height="4" rx="1" stroke="currentColor" stroke-width="1.45"/>',
  },
  'j-space': {
    id: 'j-space',
    label: 'Workspace Chamber',
    tone: 'indigo',
    glyph: () => (
      <>
        <path d="M12 2.8L20 7.4v9.2L12 21.2 4 16.6V7.4z" fill="currentColor" fillOpacity="0.12" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" />
        <path d="M12 7.5L16.5 12 12 16.5 7.5 12z" stroke="currentColor" strokeWidth="1.45" strokeLinejoin="round" />
        <circle cx="12" cy="12" r="1.8" fill="currentColor" />
      </>
    ),
    markup:
      '<path d="M12 2.8L20 7.4v9.2L12 21.2 4 16.6V7.4z" fill="currentColor" fill-opacity="0.12" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><path d="M12 7.5L16.5 12 12 16.5 7.5 12z" stroke="currentColor" stroke-width="1.45" stroke-linejoin="round"/><circle cx="12" cy="12" r="1.8" fill="currentColor"/>',
  },
};

export const SKILL_ICON_PRESETS: readonly SkillIconDefinition[] = Object.values(ICON_DEFINITIONS);

/**
 * Exact 18 Base Skill studio SVG logos loaded from `src/assets/skill-logos/`.
 * Plugin-provided skills are intentionally excluded.
 */
const ICON_KEY_TO_LOGO: Partial<Record<SkillIconKey, BaseSkillLogoKey>> = {
  'frontend-design': 'frontend-design',
  'backend-developer': 'backend-developer',
  'typescript-pro': 'typescript-pro',
  'technical-writer': 'technical-writer',
  'data-analyst': 'data-analyst',
  'security-auditor': 'security-auditor',
  'devops-engineer': 'devops-engineer',
  'ux-designer': 'ux-designer',
  docx: 'docx',
  'multi-source-research': 'multi-source-research',
  'transition-craft': 'transition-craft',
  'interface-polish': 'make-interfaces-feel-better',
  'foundational-thinking': 'principle-foundational-thinking',
  'security-baseline': 'security-best-practices',
  'debugging-trace': 'systematic-debugging',
  anatomy: 'anatomy',
  'book-to-skill': 'book-to-skill',
  'j-space': 'j-space',
};

const SKILL_ID_TO_KEY: Record<string, SkillIconKey> = {
  'skill-frontend-design': 'frontend-design',
  'skill-backend-developer': 'backend-developer',
  'skill-typescript-pro': 'typescript-pro',
  'skill-technical-writer': 'technical-writer',
  'skill-data-analyst': 'data-analyst',
  'skill-security-auditor': 'security-auditor',
  'skill-devops-engineer': 'devops-engineer',
  'skill-ux-designer': 'ux-designer',
  'skill-docx': 'docx',
  'skill-research-sources': 'multi-source-research',
  'skill-transition-craft': 'transition-craft',
  'skill-make-interfaces-feel-better': 'interface-polish',
  'skill-principle-foundational-thinking': 'foundational-thinking',
  'skill-security-best-practices': 'security-baseline',
  'skill-systematic-debugging': 'debugging-trace',
  'skill-anatomy': 'anatomy',
  'skill-book-to-skill': 'book-to-skill',
  'skill-j-space': 'j-space',
};

const LEGACY_EMOJI_TO_KEY: Record<string, SkillIconKey> = {
  '🎨': 'frontend-design',
  '⚙️': 'backend-developer',
  '⚙': 'backend-developer',
  '🔷': 'typescript-pro',
  '📝': 'technical-writer',
  '✍️': 'technical-writer',
  '✍': 'technical-writer',
  '📊': 'data-analyst',
  '🧮': 'data-analyst',
  '🛡️': 'security-auditor',
  '🛡': 'security-auditor',
  '🚀': 'devops-engineer',
  '✨': 'ux-designer',
  '📐': 'ux-designer',
  '📄': 'docx',
  '🔎': 'multi-source-research',
  '🧭': 'multi-source-research',
  '🔬': 'multi-source-research',
  '🧠': 'custom-core',
  '🧩': 'architecture-grid',
  '🌐': 'web-synthesis',
  '🔗': 'api-bridge',
};

const CATEGORY_TO_KEY: Record<SkillCategory, SkillIconKey> = {
  frontend: 'frontend-design',
  backend: 'backend-developer',
  data: 'data-analyst',
  devops: 'devops-engineer',
  design: 'ux-designer',
  writing: 'technical-writer',
  analysis: 'multi-source-research',
  security: 'security-auditor',
  mobile: 'mobile-craft',
  general: 'custom-core',
};

export function resolveSkillIconKey({
  icon,
  skillId,
  category,
}: {
  icon?: string | null;
  skillId?: string | null;
  category?: SkillCategory | null;
}): SkillIconKey {
  // Explicit non-default icon overrides take precedence.
  if (icon && icon !== DEFAULT_CUSTOM_SKILL_ICON && icon in ICON_DEFINITIONS) {
    return icon as SkillIconKey;
  }
  // Built-in skills (including standalone skills whose catalog default is `custom-core`)
  // resolve to their dedicated Base Skill identity key.
  if (skillId && skillId in SKILL_ID_TO_KEY) {
    return SKILL_ID_TO_KEY[skillId];
  }
  if (icon && icon in ICON_DEFINITIONS) {
    return icon as SkillIconKey;
  }
  if (icon && icon in LEGACY_EMOJI_TO_KEY) {
    return LEGACY_EMOJI_TO_KEY[icon];
  }
  if (category && category in CATEGORY_TO_KEY) {
    return CATEGORY_TO_KEY[category];
  }
  return DEFAULT_CUSTOM_SKILL_ICON;
}

export function getSkillIconSvgString(opts: {
  icon?: string | null;
  skillId?: string | null;
  category?: SkillCategory | null;
}): string {
  const key = resolveSkillIconKey(opts);
  const logoKey = ICON_KEY_TO_LOGO[key];
  if (logoKey) {
    return getBaseSkillLogoSvgString(logoKey);
  }
  const def = ICON_DEFINITIONS[key];
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24" fill="none" aria-hidden="true">${def.markup}</svg>`;
}

interface SkillIconProps {
  icon?: string | null;
  skillId?: string | null;
  category?: SkillCategory | null;
  size?: number;
  framed?: boolean;
  className?: string;
}

export function SkillIcon({
  icon,
  skillId,
  category,
  size = 18,
  framed = false,
  className,
}: SkillIconProps): JSX.Element {
  const instanceId = useId();
  const key = resolveSkillIconKey({ icon, skillId, category });
  const def = ICON_DEFINITIONS[key];
  const logoKey = ICON_KEY_TO_LOGO[key];

  if (logoKey) {
    const parsed = parseBaseSkillLogo(logoKey);
    const scopedMarkup = scopeSvgMarkupIds(parsed.innerMarkup, instanceId);
    return (
      <span
        className={cn(framed ? styles.well : styles.inline, className)}
        data-tone={def.tone}
        data-logo="true"
        aria-hidden="true"
      >
        <svg
          viewBox={parsed.viewBox}
          width={size}
          height={size}
          fill="none"
          className={styles.svg}
          dangerouslySetInnerHTML={{ __html: scopedMarkup }}
        />
      </span>
    );
  }

  return (
    <span
      className={cn(framed ? styles.well : styles.inline, className)}
      data-tone={def.tone}
      aria-hidden="true"
    >
      <svg
        viewBox="0 0 24 24"
        width={size}
        height={size}
        fill="none"
        className={styles.svg}
      >
        {def.glyph()}
      </svg>
    </span>
  );
}
