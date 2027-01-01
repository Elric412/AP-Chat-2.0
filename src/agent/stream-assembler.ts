import type { ToolCall } from '../types/messages';

export interface StreamEnvelope {
  schemaVersion: 1;
  runId: string;
  messageId: string;
  sequence: number;
  eventId: string;
  type: 'text_delta' | 'thinking_delta' | 'tool_call_delta' | 'tool_call' | 'usage' | 'message_complete';
  content?: string;
  toolCall?: Partial<ToolCall> & { argumentsDelta?: string; index?: number };
}

interface PendingCall {
  id: string;
  toolName: string;
  rawArguments: string;
  index: number;
  thoughtSignature?: string;
}

export interface AssembledToolCall extends ToolCall {
  rawArguments: string;
}

export class ProviderStreamAssembler {
  private readonly calls = new Map<string, PendingCall>();
  private nextIndex = 0;
  private lastKey: string | null = null;

  constructor(private readonly runId: string, private readonly messageId: string) {}

  text(content: string, sequence: number): StreamEnvelope {
    return this.envelope('text_delta', sequence, { content });
  }

  thinking(content: string, sequence: number): StreamEnvelope {
    return this.envelope('thinking_delta', sequence, { content });
  }

  toolDelta(input: { id?: string; toolName?: string; argumentsDelta?: string; index?: number; thoughtSignature?: string }, sequence: number): StreamEnvelope {
    const id = typeof input.id === 'string' && input.id.trim() ? input.id : undefined;
    // No id and no index: a named fragment starts a new call, an argument-only
    // fragment continues the previous one. Keying both on one index fused two
    // parallel calls into a single corrupt call.
    const key = id
      ?? (typeof input.index === 'number' ? `index:${input.index}` : input.toolName ? `anon:${this.nextIndex}` : this.lastKey ?? `anon:${this.nextIndex}`);
    const existing = this.calls.get(key);
    const call: PendingCall = existing ?? {
      id: id ?? `call_${input.index ?? this.nextIndex}`,
      toolName: input.toolName ?? 'unknown',
      rawArguments: '',
      index: input.index ?? this.nextIndex,
    };
    if (!existing) this.nextIndex += 1;
    this.lastKey = key;
    if (input.toolName) call.toolName = input.toolName;
    if (input.argumentsDelta) call.rawArguments += input.argumentsDelta;
    if (input.thoughtSignature) call.thoughtSignature = input.thoughtSignature;
    this.calls.set(key, call);
    return this.envelope('tool_call_delta', sequence, {
      toolCall: { id: call.id, toolName: call.toolName, argumentsDelta: input.argumentsDelta ?? '', index: call.index },
    });
  }

  completeToolCalls(): AssembledToolCall[] {
    return [...this.calls.values()].sort((a, b) => a.index - b.index).map((call) => {
      let argumentsValue: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(call.rawArguments || '{}');
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('arguments must be an object');
        argumentsValue = parsed as Record<string, unknown>;
      } catch {
        // Preserve the exact payload so the validation/repair boundary can reject it safely.
        argumentsValue = {};
      }
      return { id: call.id, toolName: call.toolName, arguments: argumentsValue, rawArguments: call.rawArguments, thoughtSignature: call.thoughtSignature, status: 'pending_approval' };
    });
  }

  private envelope(type: StreamEnvelope['type'], sequence: number, payload: Partial<StreamEnvelope>): StreamEnvelope {
    return { schemaVersion: 1, runId: this.runId, messageId: this.messageId, sequence, eventId: `${this.runId}:${sequence}`, type, ...payload };
  }
}
