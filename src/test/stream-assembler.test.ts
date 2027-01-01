import { describe, expect, it } from 'vitest';
import { ProviderStreamAssembler } from '../agent/stream-assembler';

describe('ProviderStreamAssembler', () => {
  it('assembles fragmented arguments by call id and preserves order', () => {
    const assembler = new ProviderStreamAssembler('run-1', 'message-1');
    const first = assembler.toolDelta({ id: 'call-a', toolName: 'search', argumentsDelta: '{"q":' }, 1);
    assembler.toolDelta({ id: 'call-b', toolName: 'lookup', argumentsDelta: '{"id":2}' }, 2);
    assembler.toolDelta({ id: 'call-a', argumentsDelta: '"hello"}' }, 3);
    expect(first.eventId).toBe('run-1:1');
    expect(assembler.completeToolCalls()).toEqual([
      expect.objectContaining({ id: 'call-a', toolName: 'search', arguments: { q: 'hello' }, rawArguments: '{"q":"hello"}' }),
      expect.objectContaining({ id: 'call-b', toolName: 'lookup', arguments: { id: 2 } }),
    ]);
  });

  it('keeps malformed raw arguments without inventing executable values', () => {
    const assembler = new ProviderStreamAssembler('run-2', 'message-2');
    assembler.toolDelta({ id: 'call-x', toolName: 'write', argumentsDelta: '{"path":' }, 1);
    const [call] = assembler.completeToolCalls();
    expect(call.arguments).toEqual({});
    expect(call.rawArguments).toBe('{"path":');
  });
});
