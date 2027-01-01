// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { handoffConflict, handoffToKernel, planChatHandoff } from '../execution/chat-handoff';
import type { KernelHandoffPort } from '../execution/chat-handoff';

const identity = { tenantId: 't1', conversationId: 'c1', turnId: 'turn-7', slot: '0' };

function fakePort(overrides: Partial<KernelHandoffPort> = {}): KernelHandoffPort {
  return {
    findByKey: async () => null,
    createOrLink: async (input) => ({ runId: 'run-1', operationId: input.operationId, status: 'READY', created: true }),
    ...overrides,
  };
}

describe('chat to kernel handoff', () => {
  it('keeps reads inline and sends writes to the kernel', () => {
    const read = planChatHandoff({ identity, toolName: 'view_file', args: { path: 'a' }, effect: 'read_only' });
    const write = planChatHandoff({ identity, toolName: 'write_file', args: { path: 'a' }, effect: 'non_idempotent_write' });
    expect(read.surface).toBe('inline');
    expect(write.surface).toBe('kernel');
    expect(write.reason).toContain('durable attempt identity');
  });

  it('derives a stable key from tenant, conversation, turn and slot', () => {
    const a = planChatHandoff({ identity, toolName: 'write_file', args: { path: 'a' }, effect: 'non_idempotent_write' });
    const b = planChatHandoff({ identity, toolName: 'write_file', args: { path: 'a' }, effect: 'non_idempotent_write' });
    const otherTurn = planChatHandoff({
      identity: { ...identity, turnId: 'turn-8' },
      toolName: 'write_file',
      args: { path: 'a' },
      effect: 'non_idempotent_write',
    });
    expect(a.key).toBe(b.key);
    expect(otherTurn.key).not.toBe(a.key);
  });

  it('keys a retried submission to the same operation, not to the new run', () => {
    const first = planChatHandoff({
      identity: { ...identity, submissionId: 'user-msg-1', runId: 'run-1' },
      toolName: 'write_file',
      args: { path: 'a' },
      effect: 'non_idempotent_write',
    });
    // A retry creates a new run and a new turn identity, but the user's
    // submission, and therefore the operation, is the same.
    const retry = planChatHandoff({
      identity: { ...identity, submissionId: 'user-msg-1', runId: 'run-2', turnId: 'turn-9' },
      toolName: 'write_file',
      args: { path: 'a' },
      effect: 'non_idempotent_write',
    });
    const nextSubmission = planChatHandoff({
      identity: { ...identity, submissionId: 'user-msg-2', runId: 'run-3' },
      toolName: 'write_file',
      args: { path: 'a' },
      effect: 'non_idempotent_write',
    });

    expect(retry.key).toBe(first.key);
    expect(nextSubmission.key).not.toBe(first.key);
  });

  it('links a new operation, then reuses the existing one on resubmission', async () => {
    const plan = planChatHandoff({ identity, toolName: 'write_file', args: { path: 'a' }, effect: 'non_idempotent_write' });
    const created = await handoffToKernel(plan, fakePort());
    expect(created.status).toBe('linked');
    expect(created.status === 'linked' && created.created).toBe(true);

    const resumed = await handoffToKernel(
      plan,
      fakePort({
        findByKey: async () => ({ runId: 'run-1', operationId: plan.operationId, status: 'SUCCEEDED' }),
      }),
    );
    expect(resumed.status).toBe('linked');
    expect(resumed.status === 'linked' && resumed.created).toBe(false);
  });

  it('resumes an operation whose external outcome is unknown', async () => {
    const plan = planChatHandoff({ identity, toolName: 'write_file', args: { path: 'a' }, effect: 'non_idempotent_write' });
    const result = await handoffToKernel(
      plan,
      fakePort({
        findByKey: async () => ({ runId: 'run-9', operationId: plan.operationId, status: 'OUTCOME_UNKNOWN' }),
      }),
    );
    expect(result.status).toBe('resumed');
  });

  it('fails closed when the kernel cannot record the operation', async () => {
    const plan = planChatHandoff({ identity, toolName: 'write_file', args: { path: 'a' }, effect: 'non_idempotent_write' });
    const result = await handoffToKernel(
      plan,
      fakePort({ createOrLink: async () => { throw new Error('journal unavailable'); } }),
    );
    expect(result.status).toBe('blocked');
    expect(result.status === 'blocked' && result.reason).toContain('journal unavailable');
  });

  it('refuses the kernel route for an inline plan', async () => {
    const plan = planChatHandoff({ identity, toolName: 'view_file', args: {}, effect: 'read_only' });
    const result = await handoffToKernel(plan, fakePort());
    expect(result.status).toBe('blocked');
  });

  it('flags a changed payload as a different operation', () => {
    const plan = planChatHandoff({ identity, toolName: 'write_file', args: { path: 'a' }, effect: 'non_idempotent_write' });
    expect(handoffConflict(plan, plan.requestHash)).toBe(false);
    expect(handoffConflict(plan, 'a-different-hash')).toBe(true);
  });
});
