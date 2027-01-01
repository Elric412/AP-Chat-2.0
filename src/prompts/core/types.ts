/**
 * Canonical core prompt types.
 *
 * The canonical prompt is data, not prose scattered across executors. One
 * versioned registry owns the authoritative behavioural source; the composer
 * in `src/agent/system-prompt.ts` renders its sections into the provider
 * system instruction, and mode overlays specialise operations without
 * repeating the core identity.
 */

export type CorePromptStatus = 'active' | 'archived' | 'experimental';

export interface CorePromptSection {
  /** Stable identifier used by the composer and prompt inspection. */
  readonly id: string;
  /** Section number in AP-Chat Core Assistant Instructions v1.0. */
  readonly specSection: string;
  readonly title: string;
  /** Tag used by the composer when this section is rendered inline. */
  readonly tag: string;
  /** Behavioural rules rendered in the system prompt. */
  readonly rules: readonly string[];
  /** Optional elaboration or examples, dropped in compact mode. */
  readonly extra?: readonly string[];
  /**
   * Rules rendered when compact mode is on (small context windows). When
   * omitted, every rule renders. An empty list omits the section in compact
   * mode.
   */
  readonly compactRules?: readonly string[];
}

export interface CorePromptVersion {
  /** Prompt family identifier, for example "ap-chat-core". */
  readonly id: string;
  /** Semantic version of this prompt text. */
  readonly version: string;
  readonly status: CorePromptStatus;
  /** Version of the supplied specification this text derives from. */
  readonly specVersion: string;
  readonly purpose: string;
  readonly sections: readonly CorePromptSection[];
  /** Why this version differs from the supplied specification, if at all. */
  readonly notes: string;
}

export type ModeOverlayName = 'chat' | 'research' | 'agent' | 'swarm';

export interface ModeOverlay {
  readonly mode: ModeOverlayName;
  /** Tag used when the overlay is rendered as its own block. */
  readonly tag: string;
  /** Section number in AP-Chat Core Assistant Instructions v1.0. */
  readonly specSection: string;
  readonly rules: readonly string[];
  readonly extra?: readonly string[];
  /** Empty for chat: the core conversation contract already is the chat overlay. */
  readonly rationale: string;
}
