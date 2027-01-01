import { describe, expect, it } from 'vitest';
import {
  assertWorkspaceRevision,
  commonAncestor,
  deriveBranchInfo,
  describeAbandonedPath,
  forkAt,
  pathToLeaf,
  type BranchEntry,
  type BranchEvent,
} from '../session/branching';
import { SteeringQueue } from '../session/steering';

const entries: BranchEntry[] = [
  { id: 'r', parentId: null, at: 1, kind: 'root' },
  { id: 'm1', parentId: 'r', at: 2, kind: 'message' },
  { id: 'm2', parentId: 'm1', at: 3, kind: 'message' },
];

describe('session branching', () => {
  it('forks without mutating or deleting the original path', () => {
    const fork = forkAt(entries, 'm1', { newLeafId: 'b1', branchId: 'branch-b', at: 4 });
    expect(fork.entries.some((entry) => entry.id === 'm2')).toBe(true);
    expect(pathToLeaf(fork.entries, 'm2').map((entry) => entry.id)).toEqual(['r', 'm1', 'm2']);
    expect(pathToLeaf(fork.entries, 'b1').map((entry) => entry.id)).toEqual(['r', 'm1', 'b1']);
    expect(fork.lineage).toEqual(['r', 'm1', 'b1']);
    expect(fork.replayedSideEffects).toBe(false);
  });

  it('finds the shared ancestor and summarises only the abandoned path', () => {
    const fork = forkAt(entries, 'm1', { newLeafId: 'b1', branchId: 'branch-b', at: 4 });
    expect(commonAncestor(fork.entries, 'm2', 'b1')).toBe('m1');
    const summary = describeAbandonedPath({ entries: fork.entries, fromLeafId: 'm2', toLeafId: 'b1' });
    expect(summary.sinceEntryId).toBe('m1');
    expect(summary.entryIds).toEqual(['m2']);
    expect(summary.note).toContain('generated summary');
  });

  it('resolves model and profile per branch and never leaks a sibling value', () => {
    const events: BranchEvent[] = [
      { type: 'branch/created', branchId: 'a', name: 'Main', at: 1 },
      { type: 'branch/created', branchId: 'b', name: 'Alternative', at: 2 },
      { type: 'branch/model', branchId: 'a', modelId: 'openai/gpt-6-astra' },
      { type: 'branch/model', branchId: 'b', modelId: 'anthropic/claude-opus-4.8' },
      { type: 'branch/profile', branchId: 'b', profileId: 'plan' },
      { type: 'branch/bookmark', branchId: 'b', label: 'cheaper route' },
    ];
    const workspace = { mode: 'shared' as const, revision: 'rev-1' };
    expect(deriveBranchInfo(events, 'a', workspace).modelId).toBe('openai/gpt-6-astra');
    const b = deriveBranchInfo(events, 'b', workspace);
    expect(b.modelId).toBe('anthropic/claude-opus-4.8');
    expect(b.profileId).toBe('plan');
    expect(b.labels).toEqual(['cheaper route']);
  });

  it('guards a shared workspace with the revision and allows an isolated branch', () => {
    expect(() => assertWorkspaceRevision({ mode: 'shared', revision: 'r1' }, 'r1', 'r2')).toThrow(/revision/);
    expect(() => assertWorkspaceRevision({ mode: 'shared', revision: 'r1' }, 'r1', 'r1')).not.toThrow();
    expect(() => assertWorkspaceRevision({ mode: 'isolated', revision: 'r1', worktreeId: 'w' }, 'r1', 'r9')).not.toThrow();
  });

  it('rejects a fork from an unknown entry', () => {
    expect(() => forkAt(entries, 'missing', { newLeafId: 'x', branchId: 'b' })).toThrow(/unknown entry/);
  });
});

describe('steering queues', () => {
  it('delivers a steer at a safe boundary and holds a follow-up until settle', () => {
    const queue = new SteeringQueue();
    queue.enqueue({ id: 'f1', kind: 'follow-up', text: 'then add tests', now: 1 });
    queue.enqueue({ id: 's1', kind: 'steer', text: 'use the existing helper', now: 2 });

    const busy = queue.drain({ atSafeBoundary: false, sideEffectInFlight: false, settled: false, canAnswerAside: false });
    expect(busy).toHaveLength(0);

    const boundary = queue.drain({ atSafeBoundary: true, sideEffectInFlight: false, settled: false, canAnswerAside: false });
    expect(boundary.map((delivery) => delivery.item.id)).toEqual(['s1']);
    expect(boundary[0].mode).toBe('interrupt-next-turn');

    const later = queue.drain({ atSafeBoundary: true, sideEffectInFlight: false, settled: true, canAnswerAside: true });
    expect(later.map((delivery) => delivery.item.id)).toEqual(['f1']);
  });

  it('defers a steer while a non-cancellable side effect is in flight', () => {
    const queue = new SteeringQueue();
    queue.enqueue({ id: 's1', kind: 'steer', text: 'change course' });
    const delivered = queue.drain({ atSafeBoundary: true, sideEffectInFlight: true, settled: false, canAnswerAside: false });
    expect(delivered).toHaveLength(0);
    expect(queue.all()[0].status).toBe('deferred');
    expect(queue.drain({ atSafeBoundary: true, sideEffectInFlight: false, settled: false, canAnswerAside: false })).toHaveLength(1);
  });

  it('answers an aside read-only without changing the objective', () => {
    const queue = new SteeringQueue();
    queue.enqueue({ id: 'a1', kind: 'aside', text: 'what are you doing?' });
    const out = queue.drain({ atSafeBoundary: false, sideEffectInFlight: true, settled: false, canAnswerAside: true });
    expect(out[0].mode).toBe('read-only-answer');
    expect(queue.pending()).toHaveLength(0);
  });

  it('cancels a queued item and keeps its text', () => {
    const queue = new SteeringQueue();
    queue.enqueue({ id: 'f1', kind: 'follow-up', text: 'keep this text' });
    const cancelled = queue.cancel('f1');
    expect(cancelled?.status).toBe('cancelled');
    expect(cancelled?.text).toBe('keep this text');
    expect(queue.drain({ atSafeBoundary: true, sideEffectInFlight: false, settled: true, canAnswerAside: true })).toHaveLength(0);
  });

  it('restores persisted state without re-delivering or losing order', () => {
    const original = new SteeringQueue();
    original.enqueue({ id: 's1', kind: 'steer', text: 'one', now: 1 });
    original.enqueue({ id: 'f1', kind: 'follow-up', text: 'two', now: 2 });
    original.drain({ atSafeBoundary: true, sideEffectInFlight: false, settled: false, canAnswerAside: false });

    const restored = new SteeringQueue();
    restored.restore(original.snapshot());
    expect(restored.pending().map((item) => item.id)).toEqual(['f1']);
    const again = restored.drain({ atSafeBoundary: true, sideEffectInFlight: false, settled: false, canAnswerAside: false });
    expect(again).toHaveLength(0);
    expect(restored.all().filter((item) => item.id === 's1')).toHaveLength(1);
  });
});
