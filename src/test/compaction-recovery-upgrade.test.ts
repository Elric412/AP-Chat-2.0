// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { compactHistory } from '../engine/compaction';
import {
  clampReserveTokensToWindow,
  decideCompaction,
  deriveReserveTokens,
  outputRoomBelowFloor,
  resolveReserveTokens,
} from '../context/policy';
import { accountContext, type ContextSource } from '../context/accounting';
import { buildPreparedSummary } from '../context/prepare';
import { parseCompactionSummary, renderCompactionNote } from '../context/compaction';
import { compactTranscript } from '../agent/context-manager';
import { repairJsonString, parseAndRepairJson } from '../agent/json-repair';
import { formatTruncationMarker, truncateHeadTail } from '../lib/text-truncation';
import type { StreamMessage } from '../adapters/types';
import type { MessageNode, ToolResult } from '../types/messages';

function node(
  id: string,
  role: 'user' | 'assistant' | 'tool',
  text: string,
  timestamp: number,
  overrides: Partial<MessageNode> = {},
): MessageNode {
  return {
    id,
    conversationId: 'c1',
    parentId: null,
    branchId: id,
    childIds: [],
    activeChildIndex: 0,
    role,
    content: [{ type: 'text', text }],
    model: null,
    provider: null,
    parameters: {} as MessageNode['parameters'],
    tokenCounts: { input: 0, output: 0, thinking: 0, cached: 0 },
    costEstimate: { inputCost: 0, outputCost: 0, thinkingCost: 0, cachedDiscount: 0, totalCost: 0 },
    timestamp,
    latency: null,
    status: 'complete',
    toolCalls: [],
    toolResults: [],
    thinkingContent: null,
    attachmentIds: [],
    webSearchResults: [],
    artifactRefs: [],
    comparisonId: null,
    summaryRefs: [],
    metadata: { pinned: false, bookmarked: false },
    _clock: timestamp,
    _deleted: false,
    ...overrides,
  };
}

describe('compaction reserve and output-room policy', () => {
  it('derives reserve from model output budget, capped at a quarter of the window', () => {
    expect(deriveReserveTokens({ contextWindow: 200_000, maxTokens: 32_000 })).toBe(34_048);
    expect(deriveReserveTokens({ contextWindow: 10_000, maxTokens: 8_000 })).toBe(2_500);
    expect(deriveReserveTokens({ contextWindow: 0, maxTokens: 8_000 })).toBeUndefined();
  });

  it('caps configured reserves at half the window and resolves unset reserves', () => {
    expect(clampReserveTokensToWindow(90_000, 100_000)).toBe(50_000);
    expect(resolveReserveTokens({ contextWindow: 100_000, configuredReserveTokens: 60_000 })).toBe(50_000);
    expect(resolveReserveTokens({ contextWindow: 100_000, maxTokens: 8_000 })).toBe(10_048);
  });

  it('detects an answer-room floor and suppresses it when compaction cannot restore it', () => {
    expect(outputRoomBelowFloor({ contextTokens: 126_000, contextWindow: 128_000 })).toBe(true);
    expect(outputRoomBelowFloor({ contextTokens: 120_000, contextWindow: 128_000 })).toBe(false);
    expect(outputRoomBelowFloor({
      contextTokens: 126_000,
      contextWindow: 128_000,
      minCompactedTokens: 126_500,
    })).toBe(false);
  });

  it('triggers compaction for low answer room even when pressure is below compactAt', () => {
    const sources: ContextSource[] = [
      { id: 'sys', kind: 'system', tokens: 500, method: 'estimated' },
      { id: 'hist', kind: 'history', tokens: 6_500, method: 'estimated' },
    ];
    const accounting = accountContext({
      sessionId: 's1',
      branchId: 'main',
      leafId: 'leaf',
      epoch: 0,
      modelKey: 'm',
      limits: { inputTokens: 10_000, outputTokens: 2_000, contextTokens: 10_000 },
      sources,
      reserveTokens: 0,
      safetyFraction: 0,
      promptFingerprint: 'p',
      toolsetFingerprint: 't',
    });
    // 3,000 tokens of answer room remain, below the 4,096 floor, while pressure is 0.70.
    const decision = decideCompaction({
      accounting,
      policyOverrides: { prepareAt: 0.95, compactAt: 0.99, hardAt: 0.995 },
    });
    expect(decision.action).toBe('compact');
    expect(decision.reason).toContain('below the 4096-token floor');
  });

  it('does not fire the floor when history cannot free enough room', () => {
    const sources: ContextSource[] = [
      { id: 'sys', kind: 'system', tokens: 7_200, method: 'estimated' },
      { id: 'hist', kind: 'history', tokens: 300, method: 'estimated' },
    ];
    const accounting = accountContext({
      sessionId: 's1',
      branchId: 'main',
      leafId: 'leaf',
      epoch: 0,
      modelKey: 'm',
      limits: { inputTokens: 10_000, outputTokens: 2_000, contextTokens: 10_000 },
      sources,
      reserveTokens: 0,
      safetyFraction: 0,
      promptFingerprint: 'p',
      toolsetFingerprint: 't',
    });
    const decision = decideCompaction({
      accounting,
      policyOverrides: { prepareAt: 0.95, compactAt: 0.99, hardAt: 0.995 },
    });
    // Answer room is 2,500 tokens but only 300 history tokens can be compressed.
    expect(decision.action).toBe('none');
  });
});

describe('pinned task instructions and tool output excerpts', () => {
  it('preserves the first user instruction verbatim in the summary and rendered note', () => {
    const instruction = 'CRITICAL: keep the public API stable and never drop field "x.y".';
    const summary = parseCompactionSummary(buildPreparedSummary({
      objective: instruction,
      assistantText: '',
      toolNames: [],
      files: [],
      completed: false,
      pinnedInstructions: [instruction],
    }));
    expect(summary.pinnedInstructions).toEqual([instruction]);
    expect(renderCompactionNote(summary)).toContain(instruction);
    expect(renderCompactionNote(summary)).toContain('Pinned task instructions (verbatim');
  });

  it('skips oversized pasted instructions instead of overflowing the summary', () => {
    const summary = parseCompactionSummary(buildPreparedSummary({
      objective: 'large task',
      assistantText: '',
      toolNames: [],
      files: [],
      completed: false,
      pinnedInstructions: ['x'.repeat(8_001)],
    }));
    expect(summary.pinnedInstructions).toBeUndefined();
  });

  it('keeps the genesis user instruction across compactHistory and keeps tool head+tail excerpts', async () => {
    const instruction = 'Do not touch production. Preserve the exact response schema.';
    const longOutput = `${'H'.repeat(1_200)}${'M'.repeat(1_200)}EXIT_CODE=7`;
    const call = { id: 'call_1', toolName: 'run_shell', arguments: {}, status: 'completed' as const };
    const result: ToolResult = { toolCallId: 'call_1', output: longOutput, isError: true };
    const history: MessageNode[] = [
      node('u0', 'user', instruction, 0),
      node('a0', 'assistant', 'running checks', 1),
      node('u1', 'user', 'continue '.repeat(80), 2),
      node('a1', 'assistant', 'checking again', 3),
      node('t1', 'tool', 'tool observation '.repeat(80), 4, {
        toolCalls: [call],
        toolResults: [result],
      }),
      node('a2', 'assistant', 'last step '.repeat(60), 5),
    ];

    const compacted = await compactHistory(history, {
      model: { contextWindow: 100_000, maxOutputTokens: 2_000 },
      sessionId: 's1',
      trigger: 'manual',
      force: true,
      keepRecentMessages: 2,
      maxSummaryTokens: 3_000,
      archive: false,
    });

    expect(compacted.structuredSummary?.pinnedInstructions).toEqual([instruction]);
    expect(compacted.summary).toContain(instruction);
    expect(compacted.summary).toContain('run_shell output (error)');
    expect(compacted.summary).toContain('EXIT_CODE=7');
    expect(compacted.messages.length).toBeLessThan(history.length);
  });

  it('moves a forced cut back to the assistant turn instead of orphaning a tool result', async () => {
    const call = { id: 'call_tail', toolName: 'read_file', arguments: {}, status: 'completed' as const };
    const history: MessageNode[] = [
      node('u0', 'user', 'do the task '.repeat(60), 0),
      node('a0', 'assistant', 'working', 1),
      node('a1', 'assistant', '', 2, { toolCalls: [call] }),
      node('t1', 'tool', 'result '.repeat(80), 3, {
        toolResults: [{ toolCallId: 'call_tail', output: 'ok', isError: false }],
      }),
    ];

    const compacted = await compactHistory(history, {
      model: { contextWindow: 100_000, maxOutputTokens: 1_000 },
      sessionId: 's1',
      trigger: 'manual',
      force: true,
      keepRecentMessages: 1,
      archive: false,
    });

    expect(compacted.messages[0]?.id).toBe('a1');
    expect(compacted.messages[1]?.id).toBe('t1');
  });
});

describe('head+tail truncation for compaction projections', () => {
  it('returns short text unchanged and keeps both ends with one marker for long text', () => {
    expect(truncateHeadTail('short', { headChars: 10, tailChars: 10 })).toBe('short');
    const input = `${'a'.repeat(2_100)}\n${'b'.repeat(2_000)}\nTAIL_MARKER`;
    const out = truncateHeadTail(input);
    expect(out.startsWith('a'.repeat(2_000))).toBe(true);
    expect(out).toMatch(/\[\.\.\. \d+ more characters truncated\]/);
    expect(formatTruncationMarker(17)).toBe('[... 17 more characters truncated]');
    expect(out.endsWith('TAIL_MARKER')).toBe(true);
    expect(out).toContain('\n\n[...');
  });

  it('caps backward line alignment so a single long line cannot consume the tail budget', () => {
    const input = `${'x'.repeat(3_000)}END`;
    const out = truncateHeadTail(input, { headChars: 1_000, tailChars: 500, maxBackwardChars: 200 });
    expect(out.endsWith('END')).toBe(true);
    expect(out.slice(out.indexOf('more characters truncated]') + 'more characters truncated]'.length).length)
      .toBeLessThanOrEqual(510);
  });
});

describe('structured compaction preserves pinned instructions in tier-2 loop compaction', () => {
  it('renders the first user instruction verbatim in the loop compaction note', () => {
    const text = (value: string): StreamMessage['content'] => [{ type: 'text', text: value }];
    const instruction = 'Pinned loop instruction: keep the migration idempotent.';
    const messages: StreamMessage[] = [
      { role: 'system', content: text('system') },
      { role: 'user', content: text(instruction) },
      ...Array.from({ length: 10 }, (_, index) => [
        { role: 'assistant' as const, content: text(`analysis ${index} ${'y'.repeat(2_000)}`) },
        { role: 'user' as const, content: text(`follow up ${index}`) },
      ]).flat(),
      { role: 'user' as const, content: text('latest') },
    ];

    const result = compactTranscript(messages, {
      contextWindow: 3_000,
      reserveTokens: 500,
      keepRecentMessages: 2,
    });
    expect(result.tier).toBe(2);
    const joined = result.messages
      .map((message) => message.content.map((part) => (part.type === 'text' ? part.text : '')).join(''))
      .join('\n');
    expect(joined).toContain('Pinned task instructions (verbatim');
    expect(joined).toContain(instruction);
  });
});

describe('JSON repair edge cases', () => {
  it('escapes invalid backslash escapes while keeping valid strings and unicode escapes', () => {
    const latex = repairJsonString(String.raw`{"text":"\usepackage{x}"}`);
    expect(JSON.parse(latex.repaired)).toEqual({ text: '\\usepackage{x}' });
    expect(latex.repairs).toContain('escaped_invalid_json_escapes');

    const unicode = parseAndRepairJson(String.raw`{"text":"caf\u00e9 \url"}`);
    expect(unicode.success).toBe(true);
    expect(unicode.parsed).toEqual({ text: 'café \\url' });

    const truncatedEscape = parseAndRepairJson(String.raw`{"text":"ab\u00"}`);
    expect(truncatedEscape.success).toBe(true);
    expect(truncatedEscape.parsed).toEqual({ text: 'ab\\u00' });
  });

  it('repairs an invalid escape inside nested JSON without dropping later fields', () => {
    const raw = String.raw`{"outer":{"items":[{"path":"a.tex","content":"\usepackage{x}","mode":"w"}]},"ok":true}`;
    const parsed = parseAndRepairJson(raw);
    expect(parsed.success).toBe(true);
    expect(parsed.parsed).toEqual({
      outer: { items: [{ path: 'a.tex', content: '\\usepackage{x}', mode: 'w' }] },
      ok: true,
    });
  });

  it('fails cleanly on irrecoverable truncated nested JSON without looping', () => {
    const parsed = parseAndRepairJson('{"outer": {"items": [1, 2,');
    // Either a safely closed structure or a clean failure is acceptable, but it must terminate.
    expect(typeof parsed.success).toBe('boolean');
    if (parsed.success) expect(parsed.parsed).toBeTruthy();
    else expect(parsed.error).toBeTruthy();
  });
});
