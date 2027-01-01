/**
 * Projections — fold the append-only log into whatever a reader needs.
 *
 * The log is the record; a projection is a view. Registering one is a single
 * function call, so a new consumer (cost, timeline, replay) derives from the
 * same events instead of keeping bespoke state.
 *
 * `deriveMessages` is the important one: it produces the transcript the model
 * saw, with tool calls attached to the assistant turn that issued them and
 * results only for calls that were actually logged.
 */

import type { StreamMessage } from '../adapters/types';
import type { SessionEvent } from './types';

export interface ProjectedMessage {
  role: 'user' | 'assistant' | 'tool';
  text: string;
  toolCalls?: Array<{ id: string; name: string; arguments: string }>;
  toolCallId?: string;
  toolName?: string;
}

export interface Projection<S> {
  initial: () => S;
  fold: (state: S, event: SessionEvent) => S;
}

const projections = new Map<string, Projection<unknown>>();

export function registerProjection<S>(name: string, projection: Projection<S>): void {
  projections.set(name, projection as unknown as Projection<unknown>);
}

export function hasProjection(name: string): boolean {
  return projections.has(name);
}

export function project<S>(name: string, events: readonly SessionEvent[]): S {
  const projection = projections.get(name);
  if (!projection) throw new Error(`Unknown projection "${name}"`);
  return events.reduce<unknown>(projection.fold, projection.initial()) as S;
}

export const MESSAGES_PROJECTION = 'messages';

interface MessagesState {
  messages: ProjectedMessage[];
  /** Assistant text accumulated since the last committed message. */
  openText: string;
}

function commitAssistant(state: MessagesState): MessagesState {
  if (!state.openText.trim()) return state.openText ? { ...state, openText: '' } : state;
  return {
    messages: [...state.messages, { role: 'assistant', text: state.openText }],
    openText: '',
  };
}

function foldMessages(state: MessagesState, event: SessionEvent): MessagesState {
  switch (event.type) {
    case 'user/message':
      return {
        messages: [...commitAssistant(state).messages, { role: 'user', text: event.text }],
        openText: '',
      };
    case 'assistant/delta':
      if (!event.text) return state;
      return { ...state, openText: state.openText + event.text };
    case 'tool/call': {
      // The requesting assistant turn must carry the call, so a provider that
      // requires tool_use/tool_result pairing still sees a valid transcript.
      const flushed = commitAssistant(state);
      const call = {
        id: event.callId,
        name: event.toolName,
        arguments: JSON.stringify(event.args ?? {}),
      };
      const last = flushed.messages[flushed.messages.length - 1];
      if (last && last.role === 'assistant') {
        const messages = [...flushed.messages];
        messages[messages.length - 1] = { ...last, toolCalls: [...(last.toolCalls ?? []), call] };
        return { messages, openText: '' };
      }
      return {
        messages: [...flushed.messages, { role: 'assistant', text: '', toolCalls: [call] }],
        openText: '',
      };
    }
    case 'tool/result': {
      // Streamed assistant text must be committed before the result, or a
      // result that arrives while text is still open (an interrupted turn, or a
      // result logged without its call) silently discarded it.
      const flushed = commitAssistant(state);
      return {
        messages: [
          ...flushed.messages,
          { role: 'tool', text: event.output, toolCallId: event.callId, toolName: event.toolName },
        ],
        openText: '',
      };
    }
    case 'turn/end':
      return commitAssistant(state);
    default:
      return state;
  }
}

registerProjection<MessagesState>(MESSAGES_PROJECTION, {
  initial: () => ({ messages: [], openText: '' }),
  fold: foldMessages,
});

/** The transcript the model saw, derived only from logged events. */
export function deriveMessages(events: readonly SessionEvent[]): ProjectedMessage[] {
  const state = project<MessagesState>(MESSAGES_PROJECTION, events);
  if (!state.openText.trim()) return state.messages;
  // A turn that never closed (aborted mid-stream) still shows its text.
  return [...state.messages, { role: 'assistant', text: state.openText }];
}

/** Convert a projection to the provider wire shape. */
export function toStreamMessages(messages: readonly ProjectedMessage[]): StreamMessage[] {
  return messages.map((message) => {
    if (message.role === 'tool') {
      return {
        role: 'tool',
        toolCallId: message.toolCallId ?? '',
        toolName: message.toolName ?? '',
        content: [{ type: 'text', text: message.text }],
      };
    }
    return {
      role: message.role,
      content: [{ type: 'text', text: message.text }],
      ...(message.toolCalls && message.toolCalls.length > 0 ? { toolCalls: message.toolCalls } : {}),
    };
  });
}
