// @vitest-environment jsdom
/**
 * Provider-pattern and end-to-end coverage for the tool repair system.
 *
 * No API keys and no network: each provider pattern is a local string fed to
 * the real parsers and the real validate-first engine
 * (parseFallbackToolCall, StreamingToolCallParser.finish(),
 * normalizeAndValidateToolCall, runAgent with a fake adapter edge).
 * A repaired call is a success only when it validates AND executes; a
 * validation failure is fed back to the model and nothing runs.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StreamMessage } from '../adapters/types';
import type { ToolDefinition } from '../types/tools';
import type { ToolCall, ToolResult } from '../types/messages';
import type { AgentTool } from '../agent/types';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';
import { parseFallbackToolCall } from '../agent/fallback';
import { StreamingToolCallParser } from '../agent/streaming-tool-parser';
import {
  normalizeAndValidateToolCall,
  recordRepairExecutionOutcome,
  repairStatsSnapshot,
  resetRepairStatsForTests,
} from '../agent/validate';
import { getToolDefinition } from '../tools/registry';
import { collectCompactionFacts } from '../agent/runner';
import { compactTranscript, renderFacts } from '../agent/context-manager';

const readDef = getToolDefinition('read_file')!;
const pkgsDef = getToolDefinition('install_package')!;
const codeDef = getToolDefinition('run_code')!;
const TOOLS: ToolDefinition[] = [readDef, pkgsDef, codeDef];

function validate(call: ToolCall) {
  return normalizeAndValidateToolCall(
    { id: call.id, toolName: call.toolName, arguments: call.arguments, rawArguments: call.rawArguments },
    TOOLS,
  );
}

describe('simulated provider malformed patterns -> validate-first repair', () => {
  it('OpenAI-style stringified arguments argument + bare-string package', () => {
    // Some compat templates serialize arguments as a JSON string inside the envelope.
    const raw = '{"name":"install_package","arguments":"{\\"packages\\":\\"numpy\\"}"}';
    const call = parseFallbackToolCall(raw);
    expect(call).not.toBeNull();
    const r = validate(call!);
    expect(r.ok).toBe(true);
    expect(r.canonicalCall.arguments).toMatchObject({ packages: ['numpy'] });
  });

  it('trailing-comma JSON from a text template is parsed, then repaired once', () => {
    const call = parseFallbackToolCall('<tool_call>{"name":"read_file","arguments":{"path":"a.ts",}}</tool_call>');
    expect(call).not.toBeNull();
    const r = validate(call!);
    expect(r.ok).toBe(true);
    expect(r.canonicalCall.arguments).toMatchObject({ path: 'a.ts' });
  });

  it('streaming delta split mid-string: unfinished call never executes', () => {
    const parser = new StreamingToolCallParser();
    const out: ReturnType<typeof parser.push> = [];
    for (const d of ['<tool_call>\n{"name":"read_', 'file","arguments":{"path":"a.ts"', '}}']) out.push(...parser.push(d));
    out.push(...parser.finish());
    // The second delta closes arguments but not the outer object; finish()
    // may repair the JSON. Whatever it yields must validate as a whole call.
    for (const c of out) {
      const r = validate({ id: 'x', toolName: c.toolName, arguments: c.arguments, rawArguments: c.rawArguments, status: 'executing' });
      expect(r.ok).toBe(true);
    }
  });

  it('interrupted streaming: JSON repair closes braces but a cut-off value is flagged repaired', () => {
    // Existing parser contract (streaming-tool-parser.test.ts): finish()
    // repairs JSON left open by an interrupted stream and marks it repaired.
    // A value cut mid-string cannot be invented: if a call is yielded it is
    // flagged, and the validator still decides whether it may run.
    const parser = new StreamingToolCallParser();
    parser.push('<tool_call>{"name":"read_file","arguments":{"path":"a.ts');
    for (const c of parser.finish()) {
      expect(c.repaired).toBe(true);
      const r = validate({ id: 'x', toolName: c.toolName, arguments: c.arguments, rawArguments: c.rawArguments, status: 'executing' });
      // Either rejected, or ok only with the exact parsed value - never a guessed one.
      if (r.ok) expect(r.canonicalCall.arguments).toMatchObject({ path: 'a.ts' });
    }
  });

  it('number for a string-array field is rejected with a readable issue, not coerced', () => {
    const call = parseFallbackToolCall('{"name":"install_package","arguments":{"packages":42}}');
    expect(call).not.toBeNull();
    const r = validate(call!);
    expect(r.ok).toBe(false);
    expect(r.issues?.[0]?.category).toBe('invalid_type');
    expect(r.issues?.[0]?.path).toEqual(['packages']);
    expect(r.errors.join(' ')).not.toMatch(/ZodError|zod/i);
  });

  it('missing required code is rejected; missing optional language defaults with a note', () => {
    const missing = normalizeAndValidateToolCall({ toolName: 'run_code', arguments: { language: 'python' } }, TOOLS);
    expect(missing.ok).toBe(false);
    expect(missing.issues?.[0]?.category).toBe('missing_required');

    const defaulted = normalizeAndValidateToolCall({ toolName: 'run_code', arguments: { code: 'print(1)' } }, TOOLS);
    expect(defaulted.ok).toBe(true);
    expect(defaultedcanonical(defaulted)).toBe('python');
    expect(defaulted.notes?.join(' ')).toMatch(/language/);
  });

  function defaultedcanonical(r: ReturnType<typeof normalizeAndValidateToolCall>): string {
    return String((r.canonicalCall.arguments as Record<string, unknown>).language);
  }
});

describe('repair telemetry dimensions', () => {
  it('counts by provider/model and issue category; execution counted only after a run', () => {
    resetRepairStatsForTests();
    const ctx = { provider: 'openai', model: 'gpt-test' };
    normalizeAndValidateToolCall({ toolName: 'install_package', arguments: { packages: 'numpy' }, context: ctx }, TOOLS);
    normalizeAndValidateToolCall({ toolName: 'install_package', arguments: { packages: 42 }, context: ctx }, TOOLS);
    normalizeAndValidateToolCall({ toolName: 'read_file', arguments: { path: 'a.txt' } }, TOOLS);
    const snap = repairStatsSnapshot();
    expect(snap.byProviderModel['openai/gpt-test']?.repaired).toBe(1);
    expect(snap.byProviderModel['openai/gpt-test']?.rejected).toBe(1);
    expect(snap.byProviderModel['unknown/unknown']?.valid).toBe(1);
    expect(snap.byCategory.invalid_type).toBeGreaterThan(0);
    // No execution recorded yet: validation success must not pose as execution success.
    expect(snap.byProviderModel['openai/gpt-test']?.executionSucceeded).toBe(0);
    recordRepairExecutionOutcome('install_package', ctx, true);
    recordRepairExecutionOutcome('install_package', ctx, false);
    const after = repairStatsSnapshot();
    expect(after.byProviderModel['openai/gpt-test']?.executionSucceeded).toBe(1);
    expect(after.byProviderModel['openai/gpt-test']?.executionFailed).toBe(1);
    // Telemetry carries dimensions only — never argument values.
    expect(JSON.stringify(after)).not.toContain('numpy');
    expect(after.catalogueVersion).toBe('tool-repair/2');
  });
});

describe('compaction facts carry task ids, read state, spills', () => {
  it('collects ids/offsets from structured results only, renders bounded lines', () => {
    const shell = new Set<string>(); const reads = new Map<string, string>(); const spills = new Set<string>();
    collectCompactionFacts(
      { id: '1', toolName: 'run_shell_background', arguments: { command: 'sleep 9' }, status: 'executing' },
      { toolCallId: '1', output: { taskId: 'task-7', pid: 42, status: 'running' }, isError: false },
      '{"taskId":"task-7"}',
      { shellTaskIds: shell, readStateByPath: reads, spillRefs: spills },
    );
    collectCompactionFacts(
      { id: '2', toolName: 'read_file', arguments: { path: 'src/a.ts' }, status: 'executing' },
      { toolCallId: '2', output: { path: 'src/a.ts', content: 'x', nextOffset: 41, revision: 'rev-7f3' }, isError: false },
      '{}',
      { shellTaskIds: shell, readStateByPath: reads, spillRefs: spills },
    );
    collectCompactionFacts(
      { id: '3', toolName: 'run_shell', arguments: { command: 'cat big.log' }, status: 'executing' },
      { toolCallId: '3', output: 'head\n[spilled: spill-9, 9000 chars — continue with read_spill {"id":"spill-9","offset":10}]', isError: false },
      'head [spilled: spill-9, 9000 chars]',
      { shellTaskIds: shell, readStateByPath: reads, spillRefs: spills },
    );
    expect([...shell]).toEqual(['task-7']);
    expect([...reads.values()]).toEqual(['src/a.ts@41#rev-7f3']);
    expect([...spills]).toEqual(['spill-9']);

    const text = renderFacts({
      shellTasks: [...shell], readState: [...reads.values()], spillRefs: [...spills], pendingOps: ['run_shell_background'],
    });
    expect(text).toContain('task-7');
    expect(text).toContain('src/a.ts@41#rev-7f3');
    expect(text).toContain('spill-9');
    expect(text).not.toContain('sleep 9');
  });

  it('tier-2 compaction note keeps the facts', () => {
    const text = (v: string) => [{ type: 'text' as const, text: v }];
    const bulkyTurn = (index: number): StreamMessage[] => [
      { role: 'assistant', content: text(`analysis ${index} ${'y'.repeat(6000)}`) },
      { role: 'tool', toolCallId: `c${index}`, toolName: 'read_file', content: text('x'.repeat(100)) },
    ];
    const msgs: StreamMessage[] = [
      { role: 'system', content: text('s') },
      { role: 'user', content: text('go') },
      ...Array.from({ length: 20 }, (_, i) => bulkyTurn(i)).flat(),
      { role: 'user', content: text('finish') },
    ];
    const r = compactTranscript(msgs, {
      contextWindow: 4000, reserveTokens: 1000, keepRecentMessages: 2,
      facts: { shellTasks: ['task-7'], readState: ['src/a.ts@41#rev-7f3'] },
    });
    expect(r.tier).toBe(2);
    const joined = r.messages.map((m) => m.content.map((c) => (c.type === 'text' ? c.text : '')).join('')).join('\n');
    expect(joined).toContain('task-7');
    expect(joined).toContain('src/a.ts@41#rev-7f3');
  });
});

// -- E2E: fake provider edge only; real runner, parsers and validator run. --
const harness = vi.hoisted(() => ({
  turns: [] as Array<{ text?: string; calls?: Array<{ toolName: string; arguments: unknown }> }>,
  messages: [] as StreamMessage[][],
}));

vi.mock('../adapters/registry', () => ({
  getAdapter: () => ({
    providerId: 'openai',
    validateKey: async () => true,
    async *stream(_key: string, request: { messages: StreamMessage[] }) {
      harness.messages.push(request.messages.map((m) => ({ ...m })));
      const turn = harness.turns.shift();
      if (!turn) { yield { type: 'delta_text', content: 'No more scripted turns.' }; return; }
      for (const c of turn.calls ?? []) {
        yield {
          type: 'tool_call',
          toolCall: { id: `call-${Math.random()}`, toolName: c.toolName, arguments: c.arguments, rawArguments: JSON.stringify(c.arguments) },
        };
      }
      if (turn.text) yield { type: 'delta_text', content: turn.text };
      yield { type: 'message_end', finishReason: 'stop' };
    },
  }),
}));
vi.mock('../vault/vault-manager', () => ({ getDecryptedKey: async () => 'test-key' }));
vi.mock('../engine/resilience', () => ({
  getProviderCircuit: () => ({ execute: (fn: () => Promise<unknown>) => fn() }),
}));

import { runAgent } from '../agent/runner';

function e2eTools(onExecute: (call: ToolCall) => void): AgentTool[] {
  return [{
    definition: pkgsDef,
    execute: async (call: ToolCall): Promise<ToolResult> => {
      onExecute(call);
      return { toolCallId: call.id, output: 'installed', isError: false };
    },
  }];
}

function e2eRun(tools: AgentTool[]) {
  const controller = new AbortController();
  return runAgent({
    provider: 'openai',
    model: 'gpt-test',
    parameters: DEFAULT_PARAMETERS,
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'test' }] },
      { role: 'user', content: [{ type: 'text', text: 'install numpy' }] },
    ],
    tools,
    context: { conversationId: 'conv-e2e', signal: controller.signal, emit: () => undefined },
    maxIterations: 4,
    nativeTools: true,
    signal: controller.signal,
  });
}

afterEach(() => { harness.turns = []; harness.messages = []; });

describe('end-to-end: malformed native call repaired once, then executed', () => {
  it('bare-string packages executes as a one-item array and the model proceeds', async () => {
    resetRepairStatsForTests();
    const executed: ToolCall[] = [];
    harness.turns = [
      { calls: [{ toolName: 'install_package', arguments: { packages: 'numpy' } }] },
      { text: 'numpy is installed.' },
    ];
    const result = await e2eRun(e2eTools((c) => executed.push(c)));
    expect(executed).toHaveLength(1);
    expect(executed[0]!.arguments).toMatchObject({ packages: ['numpy'] });
    expect(result.text).toContain('numpy is installed');
    const snap = repairStatsSnapshot();
    expect(snap.repaired).toBe(1);
    expect(snap.byProviderModel['openai/gpt-test']?.executionSucceeded).toBe(1);
  });

  it('unrecoverable call is refused with a readable error and never executes', async () => {
    const executed: ToolCall[] = [];
    harness.turns = [
      { calls: [{ toolName: 'install_package', arguments: { packages: 42 } }] },
      { text: 'I cannot install that.' },
    ];
    const result = await e2eRun(e2eTools((c) => executed.push(c)));
    expect(executed).toHaveLength(0);
    expect(result.text).toContain('cannot install');
    const lastMsgs = harness.messages[harness.messages.length - 1]!;
    const joined = lastMsgs.map((m) => m.content.map((c) => (c.type === 'text' ? c.text : '')).join('')).join('\n');
    expect(joined).toMatch(/tool_validation_error|packages/);
  });
});
