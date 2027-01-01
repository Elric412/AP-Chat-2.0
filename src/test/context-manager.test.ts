import { describe, expect, it } from 'vitest';
import type { StreamMessage } from '../adapters/types';
import { compactTranscript, estimateTokens, findSafeCut } from '../agent/context-manager';

const text = (value: string): StreamMessage['content'] => [{ type: 'text', text: value }];

function bigToolTurn(index: number, chars = 4_000): StreamMessage[] {
  return [
    {
      role: 'assistant',
      content: text(''),
      toolCalls: [{ id: `c${index}`, name: 'read_file', arguments: '{}' }],
    },
    { role: 'tool', toolCallId: `c${index}`, toolName: 'read_file', content: text('x'.repeat(chars)) },
  ];
}

describe('in-loop compaction', () => {
  it('leaves a transcript within budget untouched', () => {
    const messages: StreamMessage[] = [
      { role: 'system', content: text('be helpful') },
      { role: 'user', content: text('hello') },
    ];
    const result = compactTranscript(messages, { contextWindow: 32_000, reserveTokens: 4_000 });
    expect(result.tier).toBe(0);
    expect(result.messages).toHaveLength(2);
  });

  it('elides old tool output without dropping turns', () => {
    const messages: StreamMessage[] = [
      { role: 'system', content: text('system') },
      { role: 'user', content: text('task') },
      ...Array.from({ length: 12 }, (_, index) => bigToolTurn(index)).flat(),
      { role: 'user', content: text('finish') },
    ];
    const result = compactTranscript(messages, {
      contextWindow: 8_000,
      reserveTokens: 2_000,
      keepRecentMessages: 4,
    });
    expect(result.tier).toBeGreaterThanOrEqual(1);
    expect(estimateTokens(result.messages)).toBeLessThan(estimateTokens(messages));
    expect(result.messages.at(-1)).toEqual({ role: 'user', content: text('finish') });
  });

  it('never starts the kept tail with an orphaned tool result', () => {
    const messages: StreamMessage[] = [
      { role: 'system', content: text('s') },
      { role: 'user', content: text('go') },
      ...Array.from({ length: 6 }, (_, index) => bigToolTurn(index)).flat(),
    ];
    for (let keep = 1; keep < messages.length; keep++) {
      const cut = findSafeCut(messages, keep);
      if (cut < messages.length) expect(messages[cut].role).not.toBe('tool');
    }
  });

  it('carries the execution facts across a tier-2 compaction', () => {
    const bulkyTurn = (index: number): StreamMessage[] => [
      { role: 'assistant', content: text(`analysis ${index} ${'y'.repeat(6_000)}`) },
      ...bigToolTurn(index, 100),
    ];
    const messages: StreamMessage[] = [
      { role: 'system', content: text('SYSTEM') },
      { role: 'user', content: text('FIRST USER') },
      ...Array.from({ length: 20 }, (_, index) => bulkyTurn(index)).flat(),
      { role: 'user', content: text('LATEST') },
    ];

    const result = compactTranscript(messages, {
      contextWindow: 4_000,
      reserveTokens: 1_000,
      keepRecentMessages: 2,
      facts: {
        taskPlan: 'Plan (1/2 done):\n[x] inspect\n[~] write',
        changedFiles: ['report.md'],
        toolsUsed: ['read_file', 'write_file'],
        failedCalls: ['run_shell'],
      },
    });

    expect(result.tier).toBe(2);
    const joined = result.messages
      .map((message) => message.content.map((part) => (part.type === 'text' ? part.text : '')).join(''))
      .join('\n');
    // The model must not lose what it already did just because a turn was cut.
    expect(joined).toContain('report.md');
    expect(joined).toContain('write_file');
    expect(joined).toContain('run_shell');
    expect(joined).toContain('Plan (1/2 done)');
  });

  it('keeps the system prompt and first user turn when it drops turns', () => {
    // Each turn carries bulky prose as well as a tool result, so eliding the
    // tool output alone cannot bring the transcript within budget.
    const bulkyTurn = (index: number): StreamMessage[] => [
      { role: 'assistant', content: text(`analysis ${index} ${'y'.repeat(6_000)}`) },
      ...bigToolTurn(index, 100),
    ];
    const messages: StreamMessage[] = [
      { role: 'system', content: text('SYSTEM') },
      { role: 'user', content: text('FIRST USER') },
      ...Array.from({ length: 20 }, (_, index) => bulkyTurn(index)).flat(),
      { role: 'user', content: text('LATEST') },
    ];
    const result = compactTranscript(messages, {
      contextWindow: 4_000,
      reserveTokens: 1_000,
      keepRecentMessages: 2,
    });
    expect(result.tier).toBe(2);
    const joined = result.messages.map((message) => message.content.map((part) => (part.type === 'text' ? part.text : '')).join('')).join('\n');
    expect(joined).toContain('SYSTEM');
    expect(joined).toContain('FIRST USER');
    expect(joined).toContain('LATEST');
    expect(joined).toContain('working notes');
  });
});
