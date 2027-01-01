/**
 * Prompt composition and inspection.
 *
 * The composer returns typed sections; this module turns them into a redacted
 * inspection record so development tooling can answer which core prompt
 * version, mode overlay, capability rules and context sources shaped one
 * request, and how many tokens each section costs.
 */

import { redactSecrets } from '../harness/prompt-compiler';
import type { CorePromptVersion } from './core';

export type PromptSectionSource =
  | 'core'
  | 'mode'
  | 'capability'
  | 'context'
  | 'personalization'
  | 'instructions'
  | 'reasoning';

export type PromptSectionTrust = 'trusted' | 'untrusted_project';
export type PromptSectionStability = 'stable' | 'volatile';

export interface ComposedPromptSection {
  readonly id: string;
  readonly tag: string;
  readonly source: PromptSectionSource;
  readonly trust: PromptSectionTrust;
  readonly stability: PromptSectionStability;
  readonly text: string;
  readonly tokens: number;
}

export interface PromptComposition {
  readonly corePrompt: {
    readonly id: string;
    readonly version: string;
    readonly status: CorePromptVersion['status'];
    readonly specVersion: string;
    readonly hash: string;
  };
  readonly mode: string;
  readonly compact: boolean;
  readonly sections: readonly ComposedPromptSection[];
  readonly text: string;
  readonly tokens: number;
}

export interface PromptInspectionSection {
  readonly id: string;
  readonly tag: string;
  readonly source: PromptSectionSource;
  readonly trust: PromptSectionTrust;
  readonly stability: PromptSectionStability;
  readonly tokens: number;
  readonly chars: number;
  readonly hash: string;
  readonly preview: string;
  readonly redacted: true;
}

export interface PromptInspection {
  readonly corePrompt: PromptComposition['corePrompt'];
  readonly mode: string;
  readonly compact: boolean;
  readonly totalTokens: number;
  readonly sections: readonly PromptInspectionSection[];
  readonly redacted: true;
}

export function estimatePromptTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export function shortHash(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

const EXTRA_SECRET_PATTERNS: readonly RegExp[] = [
  /Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b(?:api[_-]?key|secret|password|passwd|token|authorization)\s*[:=]\s*[^\s"']{4,}/gi,
];

/** Redact provider keys and common credential assignments before previewing. */
export function redactPromptText(text: string): string {
  let out = redactSecrets(text);
  for (const pattern of EXTRA_SECRET_PATTERNS) out = out.replace(pattern, '[redacted credential]');
  return out;
}

function boundedPreview(text: string, maxChars: number): string {
  const redacted = redactPromptText(text).replace(/\s+/g, ' ').trim();
  if (redacted.length <= maxChars) return redacted;
  return `${redacted.slice(0, Math.max(0, maxChars - 1))}…`;
}

export interface InspectOptions {
  readonly maxPreviewChars?: number;
  /** Include the user's saved instructions in the preview. Off by default. */
  readonly includeUserText?: boolean;
}

/**
 * Redacted, section-attributed view of an assembled prompt. This is what
 * developer tooling and tests inspect; it never carries secrets and omits user
 * instructions unless explicitly asked.
 */
export function inspectPromptComposition(
  composition: PromptComposition,
  options: InspectOptions = {},
): PromptInspection {
  const maxChars = Math.max(24, options.maxPreviewChars ?? 160);
  return {
    corePrompt: composition.corePrompt,
    mode: composition.mode,
    compact: composition.compact,
    totalTokens: composition.tokens,
    redacted: true,
    sections: composition.sections.map((section) => ({
      id: section.id,
      tag: section.tag,
      source: section.source,
      trust: section.trust,
      stability: section.stability,
      tokens: section.tokens,
      chars: section.text.length,
      hash: shortHash(section.text),
      redacted: true as const,
      preview:
        section.id === 'user_instructions' && options.includeUserText !== true
          ? '[user instructions omitted]'
          : boundedPreview(section.text, maxChars),
    })),
  };
}

/** One-line identity for diagnostics events: `ap-chat-core@1.0.0 mode=agent tokens=...`. */
export function summarizePromptComposition(composition: PromptComposition): string {
  return `${composition.corePrompt.id}@${composition.corePrompt.version} mode=${composition.mode} tokens=${composition.tokens} sections=${composition.sections.length}`;
}
