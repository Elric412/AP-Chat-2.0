// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { CHAT_HANDOFF_RETENTION_MS, ExecutionStore } from '../execution/store';
import { handoffToKernel, planChatHandoff } from '../execution/chat-handoff';
import {
  CHAT_HANDOFF_RESULT_CHARS,
  chatToolEffect,
  createExecutionHandoffPort,
  decideChatToolHandoff,
  recordChatToolOutcome,
} from '../server/execution/chat-handoff-port';
import type { ToolCall } from '../types/messages';

const identity = { tenantId: 'user-1', conversationId: 'conv-1', turnId: 'run-1', slot: 'call-1' };

function call(
  toolName: string,
  id = 'call-1',
  args: Record<string, unknown> = { path: 'notes.txt', content: 'hi' },
): ToolCall {
  return { id, toolName, arguments: args, status: 'pending_approval' };
}

describe('durable chat handoff port', () => {
  it('records an operation once and links a replay to it', async () => {
    const store = ExecutionStore.openMemory();
    const port = createExecutionHandoffPort(store);
    const plan = planChatHandoff({
      identity,
      toolName: 'write_file',
      args: { path: 'notes.txt' },
      effect: 'non_idempotent_write',
    });

    const first = await handoffToKernel(plan, port);
    expect(first.status).toBe('linked');
    expect(first.status === 'linked' && first.created).toBe(true);

    const replay = await handoffToKernel(plan, port);
    expect(replay.status).toBe('linked');
    expect(replay.status === 'linked' && replay.created).toBe(false);
    expect(replay.status === 'linked' && replay.existingStatus).toBe('READY');
    expect(store.getChatHandoff(plan.key)?.runId).toBe('run-1');
    store.close();
  });

  it('keeps the recorded outcome so a replay reports it instead of repeating the write', async () => {
    const store = ExecutionStore.openMemory();
    const port = createExecutionHandoffPort(store);
    const plan = planChatHandoff({
      identity,
      toolName: 'write_file',
      args: { path: 'notes.txt' },
      effect: 'non_idempotent_write',
    });
    await handoffToKernel(plan, port);
    await port.recordOutcome?.(plan.key, { status: 'SUCCEEDED', result: 'wrote notes.txt' });

    const replay = await handoffToKernel(plan, port);
    expect(replay.status === 'linked' && replay.created).toBe(false);
    expect(replay.status === 'linked' && replay.existingStatus).toBe('SUCCEEDED');
    expect(replay.status === 'linked' && replay.result).toBe('wrote notes.txt');
    store.close();
  });

  it('bounds the stored result so a huge tool output cannot bloat the ledger', async () => {
    const store = ExecutionStore.openMemory();
    const port = createExecutionHandoffPort(store);
    const plan = planChatHandoff({
      identity,
      toolName: 'write_file',
      args: { path: 'notes.txt' },
      effect: 'non_idempotent_write',
    });
    await handoffToKernel(plan, port);
    await port.recordOutcome?.(plan.key, { status: 'SUCCEEDED', result: 'x'.repeat(50_000) });

    const stored = store.getChatHandoff(plan.key)?.result ?? '';
    expect(stored.length).toBeLessThanOrEqual(CHAT_HANDOFF_RESULT_CHARS + 200);
    expect(stored).toContain('characters omitted');
    store.close();
  });

  it('prunes handoffs past the retention window and keeps recent ones', () => {
    const store = ExecutionStore.openMemory();
    const stale = Date.now() - CHAT_HANDOFF_RETENTION_MS - 60_000;
    const row = (key: string, createdAt: number) => ({
      key,
      runId: 'run-1',
      operationId: `op_${key}`,
      requestHash: 'request',
      idempotencyKey: `chat:${key}`,
      toolName: 'write_file',
      argsHash: 'args',
      effect: 'non_idempotent_write',
      status: 'SUCCEEDED',
      result: 'ok',
      createdAt,
      updatedAt: createdAt,
    });

    store.insertChatHandoff(row('stale', stale));
    // Writing prunes what is already out of the window.
    expect(store.getChatHandoff('stale')).toBeNull();

    store.insertChatHandoff(row('fresh', Date.now()));
    expect(store.getChatHandoff('fresh')).not.toBeNull();
    store.close();
  });
});

describe('chat executor handoff gate', () => {
  it('classifies reads as inline and writes as consequential', () => {
    expect(chatToolEffect('read_file')).toBe('read_only');
    expect(chatToolEffect('write_file')).not.toBe('read_only');
    // An unregistered tool may write, so it is never treated as a read.
    expect(chatToolEffect('some_plugin_tool')).toBe('non_idempotent_write');
  });

  it('lets a read through without a kernel', async () => {
    const decision = await decideChatToolHandoff(
      { userId: 'u', conversationId: 'c', runId: 'r', submissionId: 'msg-1', port: null },
      call('read_file'),
    );
    expect(decision.action).toBe('inline');
  });

  it('fails closed when the kernel is unavailable', async () => {
    const onBlocked = vi.fn();
    const decision = await decideChatToolHandoff(
      { userId: 'u', conversationId: 'c', runId: 'r', submissionId: 'msg-1', port: null, onBlocked },
      call('write_file'),
    );
    expect(decision.action).toBe('blocked');
    expect(decision.action === 'blocked' && decision.result.isError).toBe(true);
    expect(onBlocked).toHaveBeenCalledWith('write_file', expect.stringContaining('unavailable'));
  });

  it('executes a new write, then reuses its recorded result on replay', async () => {
    const store = ExecutionStore.openMemory();
    const port = createExecutionHandoffPort(store);
    const ctx = { userId: 'u', conversationId: 'c', runId: 'r', submissionId: 'msg-1', port };

    const first = await decideChatToolHandoff(ctx, call('write_file'));
    expect(first.action).toBe('execute');
    if (first.action !== 'execute') return;
    await recordChatToolOutcome(first, call('write_file'), {
      toolCallId: 'call-1',
      output: 'wrote notes.txt',
      isError: false,
    });

    const replay = await decideChatToolHandoff(ctx, call('write_file'));
    expect(replay.action).toBe('reuse');
    expect(replay.action === 'reuse' && replay.result.output).toBe('wrote notes.txt');
    expect(replay.action === 'reuse' && replay.result.isError).toBe(false);
    store.close();
  });

  it('does not repeat a write whose outcome is unknown', async () => {
    const store = ExecutionStore.openMemory();
    const port = createExecutionHandoffPort(store);
    const ctx = { userId: 'u', conversationId: 'c', runId: 'r', submissionId: 'msg-1', port };

    const first = await decideChatToolHandoff(ctx, call('write_file'));
    if (first.action !== 'execute') throw new Error('expected a linked operation');
    await recordChatToolOutcome(first, call('write_file'), {
      toolCallId: 'call-1',
      output: 'socket closed',
      isError: true,
    });

    // A possibly-landed write is neither repeated nor reported as failed.
    const replay = await decideChatToolHandoff(ctx, call('write_file'));
    expect(replay.action).toBe('blocked');
    expect(replay.action === 'blocked' && replay.result.output).toContain('unknown outcome');
    expect(store.getChatHandoff(first.plan.key)?.status).toBe('OUTCOME_UNKNOWN');
    store.close();
  });

  it('reuses the recorded write when the same submission is retried as a new run', async () => {
    const store = ExecutionStore.openMemory();
    const port = createExecutionHandoffPort(store);
    const base = { userId: 'u', conversationId: 'c', submissionId: 'msg-1', port };

    const first = await decideChatToolHandoff(
      { ...base, runId: 'run-1', slots: new Map(), slotOrdinals: new Map() },
      call('write_file', 'call-a'),
    );
    if (first.action !== 'execute') throw new Error('expected a linked operation');
    await recordChatToolOutcome(first, call('write_file', 'call-a'), {
      toolCallId: 'call-a',
      output: 'wrote notes.txt',
      isError: false,
    });

    // The retry is a new run with a new call id, but the same user submission.
    const retry = await decideChatToolHandoff(
      { ...base, runId: 'run-2', slots: new Map(), slotOrdinals: new Map() },
      call('write_file', 'call-b'),
    );
    expect(retry.action).toBe('reuse');
    expect(retry.action === 'reuse' && retry.result.output).toBe('wrote notes.txt');

    // A new submission is a new operation, even with identical arguments.
    const nextSubmission = await decideChatToolHandoff(
      { ...base, submissionId: 'msg-2', runId: 'run-3', slots: new Map(), slotOrdinals: new Map() },
      call('write_file', 'call-c'),
    );
    expect(nextSubmission.action).toBe('execute');
    store.close();
  });

  it('does not collapse two different writes in the same submission', async () => {
    const store = ExecutionStore.openMemory();
    const port = createExecutionHandoffPort(store);
    const ctx = {
      userId: 'u',
      conversationId: 'c',
      runId: 'r',
      submissionId: 'msg-1',
      port,
      slots: new Map<string, string>(),
      slotOrdinals: new Map<string, number>(),
    };

    const first = await decideChatToolHandoff(ctx, call('write_file', 'call-a'));
    const second = await decideChatToolHandoff(
      ctx,
      call('write_file', 'call-b', { path: 'notes.txt', content: 'different body' }),
    );
    expect(first.action).toBe('execute');
    expect(second.action).toBe('execute');
    store.close();
  });
});
