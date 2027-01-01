/**
 * Canonical core prompt registry.
 *
 * Production requests resolve the active version through `activeCorePrompt()`.
 * Archived and experimental versions stay addressable by id or version for
 * evaluation and regression comparisons; no adapter or executor holds a copy
 * of prompt text.
 */

import { AP_CHAT_CORE_V1 } from './v1';
import type { CorePromptVersion, CorePromptSection, ModeOverlay, ModeOverlayName } from './types';
import { MODE_OVERLAYS, overlayForMode } from './mode-overlays';

export type {
  CorePromptSection,
  CorePromptStatus,
  CorePromptVersion,
  ModeOverlay,
  ModeOverlayName,
} from './types';
export { AP_CHAT_CORE_V1 } from './v1';
export { MODE_OVERLAYS, overlayForMode } from './mode-overlays';

export const CORE_PROMPT_ID = 'ap-chat-core';
export const CORE_PROMPT_VERSION = AP_CHAT_CORE_V1.version;

const REGISTRY: Readonly<Record<string, CorePromptVersion>> = {
  [`${AP_CHAT_CORE_V1.id}@${AP_CHAT_CORE_V1.version}`]: AP_CHAT_CORE_V1,
};

function fingerprint(text: string): string {
  // FNV-1a, 32-bit. Used for version identification in diagnostics, not security.
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `${(hash >>> 0).toString(16).padStart(8, '0')}-${text.length.toString(16)}`;
}

/** Deterministic hash of the complete canonical prompt text. */
export function corePromptHash(core: CorePromptVersion = activeCorePrompt()): string {
  const canonical = core.sections
    .map((section) => `${section.id}\n${section.rules.join('\n')}\n${(section.extra ?? []).join('\n')}`)
    .join('\n\n');
  return fingerprint(`${core.id}@${core.version}\n${canonical}`);
}

/** The one version every production request resolves. */
export function activeCorePrompt(): CorePromptVersion {
  const active = Object.values(REGISTRY).find((entry) => entry.status === 'active');
  if (!active) throw new Error('No active core prompt version is registered.');
  return active;
}

/**
 * Resolve a version by id ("ap-chat-core"), version ("1.0.0") or key
 * ("ap-chat-core@1.0.0"). Unknown references fail loudly rather than silently
 * falling back to the active prompt.
 */
export function resolveCorePromptVersion(reference?: string): CorePromptVersion {
  if (!reference) return activeCorePrompt();
  const direct = REGISTRY[reference];
  if (direct) return direct;
  const match = Object.values(REGISTRY).find(
    (entry) => entry.id === reference || entry.version === reference || `${entry.id}@${entry.version}` === reference,
  );
  if (match) return match;
  throw new Error(`Unknown core prompt version: ${reference}`);
}

export function corePromptMetadata(core: CorePromptVersion = activeCorePrompt()): {
  readonly id: string;
  readonly version: string;
  readonly status: CorePromptVersion['status'];
  readonly specVersion: string;
  readonly hash: string;
  readonly sections: readonly string[];
} {
  return {
    id: core.id,
    version: core.version,
    status: core.status,
    specVersion: core.specVersion,
    hash: corePromptHash(core),
    sections: core.sections.map((section) => section.id),
  };
}

export function coreSection(core: CorePromptVersion, id: string): CorePromptSection | undefined {
  return core.sections.find((section) => section.id === id);
}

/**
 * Lines for one section. In compact mode only `compactRules` render (or all
 * rules when no compact list is given); `extra` and examples are dropped.
 */
export function sectionLines(
  section: CorePromptSection,
  options: { readonly compact: boolean },
): readonly string[] {
  if (options.compact) return section.compactRules ?? section.rules;
  return [...section.rules, ...(section.extra ?? [])];
}

/** Render one canonical section as a tagged block. Empty when compact omits it. */
export function renderCoreSection(
  section: CorePromptSection,
  options: { readonly compact: boolean },
): { readonly id: string; readonly tag: string; readonly text: string } | null {
  const lines = sectionLines(section, options);
  if (lines.length === 0) return null;
  return {
    id: section.id,
    tag: section.tag,
    text: `<${section.tag}>\n${lines.join('\n')}\n</${section.tag}>`,
  };
}

export function modeOverlayFor(mode: ModeOverlayName): ModeOverlay {
  return overlayForMode(mode);
}
