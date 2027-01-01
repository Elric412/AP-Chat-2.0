import { describe, expect, it } from 'vitest';
import { deriveMessages, hasProjection, project, registerProjection, toStreamMessages } from '../session/projections';
import { SessionRecorder } from '../session/recorder';
import type { SessionEvent, SessionEventInput } from '../session/types';

let counter = 0;

function events(...inputs: SessionEventInput[]): SessionEvent[] {
  return inputs.map((input) => ({
    ...input,
    id: `evt-${counter++}`,
    sessionId: 'session-1',
    seq: counter,
    at: 1_700_000_000_000,
  }) as SessionEvent);
}

function userTurn(text: string, reply: string): SessionEventInput[] {
  return [
    { type: 'turn/start', turnIndex: 0 },
    { type: 'user/message', text },
    { type: 'assistant/delta', text: reply.slice(0, 3) },
    { type: 'assistant/delta', text: reply.slice(3) },
    { type: 'turn/end', turnIndex: 0, status: 'complete' },
  ];
}

describe('messages projection', () => {
  it('reconstructs a turn from deltas', () => {
    const messages = deriveMessages(events(...userTurn('hello', 'hello back')));
    expect(messages).toEqual([
      { role: 'user', text: 'hello' },
      { role: 'assistant', text: 'hello back' },
    ]);
  });

  it('attaches a tool call to the assistant turn that issued it', () => {
    const messages = deriveMessages(
      events(
        { type: 'turn/start', turnIndex: 0 },
        { type: 'user/message', text: 'search please' },
        { type: 'assistant/delta', text: 'Looking.' },
        { type: 'tool/call', callId: 'c1', toolName: 'web_search', args: { query: 'x' } },
        { type: 'tool/result', callId: 'c1', toolName: 'web_search', output: 'found', isError: false },
        { type: 'turn/end', turnIndex: 0, status: 'complete' },
      ),
    );

    expect(messages[1]).toEqual({
      role: 'assistant',
      text: 'Looking.',
      toolCalls: [{ id: 'c1', name: 'web_search', arguments: JSON.stringify({ query: 'x' }) }],
    });
    expect(messages[2]).toEqual({
      role: 'tool',
      text: 'found',
      toolCallId: 'c1',
      toolName: 'web_search',
    });
  });

  it('keeps an aborted turn that never emitted turn/end', () => {
    const messages = deriveMessages(
      events(
        { type: 'user/message', text: 'go' },
        { type: 'assistant/delta', text: 'partial' },
      ),
    );
    expect(messages[1]).toEqual({ role: 'assistant', text: 'partial' });
  });

  it('does not invent a tool result for a call that never completed', () => {
    const messages = deriveMessages(
      events(
        { type: 'user/message', text: 'go' },
        { type: 'tool/call', callId: 'c1', toolName: 'run_code', args: {} },
        { type: 'turn/end', turnIndex: 0, status: 'error' },
      ),
    );
    expect(messages.filter((message) => message.role === 'tool')).toHaveLength(0);
    expect(messages[1].toolCalls).toHaveLength(1);
  });

  it('converts to the provider wire shape', () => {
    const wire = toStreamMessages(
      deriveMessages(
        events(
          { type: 'user/message', text: 'go' },
          { type: 'tool/call', callId: 'c1', toolName: 'web_search', args: {} },
          { type: 'tool/result', callId: 'c1', toolName: 'web_search', output: 'ok', isError: false },
        ),
      ),
    );
    expect(wire[0]).toEqual({ role: 'user', content: [{ type: 'text', text: 'go' }] });
    expect(wire[1].toolCalls?.[0]).toEqual({ id: 'c1', name: 'web_search', arguments: '{}' });
    expect(wire[2]).toMatchObject({ role: 'tool', toolCallId: 'c1', toolName: 'web_search' });
  });

  it('exposes registered projections and fails loud on unknown ones', () => {
    expect(hasProjection('messages')).toBe(true);
    expect(() => project('nope', [])).toThrow(/Unknown projection/);

    registerProjection<number>('event-count', { initial: () => 0, fold: (count) => count + 1 });
    expect(project<number>('event-count', events(...userTurn('a', 'b')))).toBe(5);
  });
});

describe('session recorder', () => {
  function recorderSink() {
    const written: SessionEventInput[][] = [];
    const recorder = new SessionRecorder('session-1', async (_sessionId, inputs) => {
      written.push([...inputs]);
    });
    return { recorder, written };
  }

  it('stores deltas as deltas, never a growing snapshot', async () => {
    const { recorder, written } = recorderSink();
    recorder.start('hello');
    recorder.handle({ type: 'text_delta', text: 'a' });
    recorder.handle({ type: 'text_delta', text: 'b' });
    recorder.handle({ type: 'text_delta', text: 'c' });
    await recorder.flush();

    const deltas = written.flat().filter((event) => event.type === 'assistant/delta');
    expect(deltas.map((event) => (event as { text: string }).text)).toEqual(['a', 'b', 'c']);
  });

  it('closes an unfinished turn exactly once', async () => {
    const { recorder, written } = recorderSink();
    recorder.start('hello');
    recorder.handle({ type: 'text_delta', text: 'partial' });
    recorder.finish('aborted');
    recorder.finish('error');
    await recorder.flush();

    const ends = written.flat().filter((event) => event.type === 'turn/end');
    expect(ends).toHaveLength(1);
    expect((ends[0] as { status: string }).status).toBe('aborted');
  });

  it('does not append a duplicate turn end after a completed turn', async () => {
    const { recorder, written } = recorderSink();
    recorder.start('hello');
    recorder.handle({ type: 'turn_end', turnIndex: 0 });
    recorder.finish('complete');
    await recorder.flush();

    expect(written.flat().filter((event) => event.type === 'turn/end')).toHaveLength(1);
  });
});
