/**
 * Mode-level rendering of the canonical core prompt for runtimes that do not
 * use the chat composer directly (research model advisors, swarm sub-agents).
 *
 * These helpers render a compact projection of the same canonical source: the
 * identity, hierarchy, conversation, formatting, memory, planning, specialized
 * knowledge and accuracy sections plus the mode overlay. Tool mechanics stay
 * with each runtime's own tool policy.
 */

import {
  activeCorePrompt,
  overlayForMode,
  sectionLines,
  type CorePromptVersion,
  type ModeOverlayName,
} from './core';

const MODE_PROJECTION_SECTIONS = [
  'identity',
  'hierarchy',
  'intent',
  'conversation',
  'formatting',
  'memory',
  'planning',
  'specialized_knowledge',
  'accuracy',
] as const;

export interface ModeCoreRenderOptions {
  readonly compact?: boolean;
  readonly core?: CorePromptVersion;
  readonly includeOperatingPrinciple?: boolean;
}

/** Compact canonical core block for a mode-specific runtime. */
export function renderCanonicalCoreForMode(
  mode: ModeOverlayName,
  options: ModeCoreRenderOptions = {},
): string {
  const core = options.core ?? activeCorePrompt();
  const compact = options.compact !== false;
  const blocks: string[] = [];
  for (const id of MODE_PROJECTION_SECTIONS) {
    const section = core.sections.find((entry) => entry.id === id);
    if (!section) continue;
    const lines = sectionLines(section, { compact });
    if (lines.length === 0) continue;
    blocks.push(`<${section.tag}>\n${lines.join('\n')}\n</${section.tag}>`);
  }
  if (options.includeOperatingPrinciple) {
    const principle = core.sections.find((entry) => entry.id === 'operating_principle');
    if (principle) {
      const lines = sectionLines(principle, { compact: false });
      if (lines.length > 0) blocks.push(`<${principle.tag}>\n${lines.join('\n')}\n</${principle.tag}>`);
    }
  }
  const overlay = overlayForMode(mode);
  if (overlay.rules.length > 0) {
    blocks.push(`<${overlay.tag}>\n${overlay.rules.join('\n')}\n</${overlay.tag}>`);
  }
  return blocks.join('\n\n');
}

/** Canonical core + research overlay for the Research advisor model. */
export function researchModeSystemPrompt(): string {
  return renderCanonicalCoreForMode('research', { compact: true });
}

/** Canonical core + swarm overlay for Swarm sub-agents. */
export function swarmModeSystemPrompt(): string {
  return renderCanonicalCoreForMode('swarm', { compact: true });
}
