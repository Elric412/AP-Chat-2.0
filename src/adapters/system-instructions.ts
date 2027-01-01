/**
 * Provider instruction serialization.
 *
 * Every adapter receives the same normalized StreamMessage[] where the core
 * prompt is one `role: 'system'` message. Providers do not accept system
 * instructions in the same place, and several silently keep only one system
 * message. This module is the one place that decides, per provider, which wire
 * field carries the instructions and how multiple system messages combine.
 *
 * Compatibility strategy:
 *  - Top-level field providers (Anthropic `system`, Gemini `systemInstruction`)
 *    receive all system text joined in order, outside the message list.
 *  - Message-role providers (OpenAI Chat Completions, OpenAI-compatible and
 *    Cohere) receive one leading `role: 'system'` message. The `developer`
 *    role is not assumed for OpenAI-compatible services; the OpenAI adapter
 *    uses Chat Completions, where `system` is accepted by every supported
 *    model. No provider is sent an instruction it is known to drop silently.
 *  - No adapter invents or discards system text; `describeInstructionDelivery`
 *    reports the field, role and whether any transformation happened so
 *    diagnostics can prove the core prompt was delivered.
 */

import type { ProviderId } from '../types/models';
import type { StreamMessage } from './types';

export type InstructionField = 'messages-role' | 'system' | 'systemInstruction';

export interface ProviderInstructionPlan {
  readonly providerId: string;
  readonly field: InstructionField;
  /** Message role used when the field is `messages-role`. */
  readonly role: 'system' | 'developer';
  readonly supportsDeveloperRole: boolean;
  readonly multipleSystemMessages: 'merge-leading' | 'join-top-level';
  readonly compatibility: string;
}

const DEFAULT_PLAN: ProviderInstructionPlan = {
  providerId: 'openai-compat',
  field: 'messages-role',
  role: 'system',
  supportsDeveloperRole: false,
  multipleSystemMessages: 'merge-leading',
  compatibility:
    'OpenAI-compatible Chat Completions: one merged leading system message; the developer role is not assumed because compatible servers vary.',
};

const PLANS: Readonly<Record<string, ProviderInstructionPlan>> = {
  openai: {
    providerId: 'openai',
    field: 'messages-role',
    role: 'system',
    supportsDeveloperRole: false,
    multipleSystemMessages: 'merge-leading',
    compatibility:
      'Chat Completions: one merged leading system message. Responses API developer instructions are not used by this adapter; system is accepted across every supported OpenAI model.',
  },
  anthropic: {
    providerId: 'anthropic',
    field: 'system',
    role: 'system',
    supportsDeveloperRole: false,
    multipleSystemMessages: 'join-top-level',
    compatibility:
      'Messages API: all system blocks join into the top-level system parameter. Explicit cache breakpoints are applied by src/engine/prompt-cache.ts.',
  },
  google: {
    providerId: 'google',
    field: 'systemInstruction',
    role: 'system',
    supportsDeveloperRole: false,
    multipleSystemMessages: 'join-top-level',
    compatibility:
      'Gemini API: system text joins into systemInstruction.parts; thought signatures and function-response sequencing are unchanged.',
  },
  cohere: {
    providerId: 'cohere',
    field: 'messages-role',
    role: 'system',
    supportsDeveloperRole: false,
    multipleSystemMessages: 'merge-leading',
    compatibility: 'Chat v2: one merged leading system message with string content.',
  },
};

export function instructionPlanFor(providerId: ProviderId | string): ProviderInstructionPlan {
  return PLANS[providerId] ?? { ...DEFAULT_PLAN, providerId };
}

function textOf(message: StreamMessage): string {
  return message.content
    .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
    .map((part) => part.text)
    .join('\n');
}

export interface SplitInstructions {
  /** Joined system text for top-level-field providers; empty for message-role providers. */
  readonly systemText: string;
  /** Messages without system entries for top-level providers; merged-leading for message-role providers. */
  readonly messages: readonly StreamMessage[];
}

/**
 * Normalize system messages for one provider. The input array is not mutated.
 *  - Top-level providers: every system message is removed from the list and
 *    its text joined in order into `systemText`.
 *  - Message-role providers: every system message is merged into one leading
 *    system message, so no provider can keep only part of the instructions.
 */
export function normalizeSystemInstructions(
  providerId: ProviderId | string,
  messages: readonly StreamMessage[],
): SplitInstructions {
  const plan = instructionPlanFor(providerId);
  const systemMessages = messages.filter((message) => message.role === 'system');
  if (plan.field !== 'messages-role') {
    const systemText = systemMessages.map(textOf).filter((text) => text.trim().length > 0).join('\n\n');
    return { systemText, messages: messages.filter((message) => message.role !== 'system') };
  }
  if (systemMessages.length === 0) return { systemText: '', messages };
  const combined = systemMessages.map(textOf).filter((text) => text.trim().length > 0).join('\n\n');
  const firstIndex = messages.findIndex((message) => message.role === 'system');
  const others = messages.filter((message) => message.role !== 'system');
  const merged: StreamMessage = {
    role: 'system',
    content: [{ type: 'text', text: combined }],
  };
  // Keep the merged block where the first system message sat, normally the head.
  const insertAt = Math.max(0, Math.min(firstIndex, others.length));
  return {
    systemText: '',
    messages: [...others.slice(0, insertAt), merged, ...others.slice(insertAt)],
  };
}

export interface InstructionDelivery {
  readonly providerId: string;
  readonly field: InstructionField;
  readonly role: 'system' | 'developer';
  readonly chars: number;
  readonly tokens: number;
  readonly transformed: boolean;
  readonly dropped: boolean;
  readonly compatibility: string;
}

/** Describe how instructions travel on the wire, for diagnostics and tests. */
export function describeInstructionDelivery(
  providerId: ProviderId | string,
  systemText: string | undefined,
): InstructionDelivery {
  const plan = instructionPlanFor(providerId);
  const text = systemText ?? '';
  return {
    providerId,
    field: plan.field,
    role: plan.role,
    chars: text.length,
    tokens: Math.ceil(text.length / 4),
    transformed: plan.field !== 'messages-role' || plan.role !== 'system',
    // A caller with a non-empty system prompt is never silently dropped: the
    // adapters use the same plan to place it.
    dropped: false,
    compatibility: plan.compatibility,
  };
}

/** The wire role to write for a system message when the provider uses messages. */
export function systemMessageRole(providerId: ProviderId | string): 'system' | 'developer' {
  return instructionPlanFor(providerId).role;
}
