import { describe, expect, it } from 'vitest';
import { canTransitionVault, VALID_VAULT_TRANSITIONS } from '../vault/vault-state-machine';
import { assertInstanceTransition, canTransitionInstance } from '../apx/lifecycle';
import { canTransitionStage, VALID_STAGE_TRANSITIONS } from '../agent/task-control/types';
import { canTransitionToolCall, transitionToolCallBlock } from '../lib/message-lifecycle';
import { canTransitionLspClient, VALID_LSP_CLIENT_TRANSITIONS } from '../lsp/types';
import { canTransitionMcpConnection, VALID_MCP_CONNECTION_TRANSITIONS } from '../mcp/types';
import { McpClient } from '../mcp/client';
import type { McpTransport } from '../mcp/transport';
import {
  canTransitionSemanticIndexPhase,
  canTransitionSemanticJobState,
  VALID_SEMANTIC_INDEX_PHASE_TRANSITIONS,
  VALID_SEMANTIC_JOB_STATE_TRANSITIONS,
} from '../project-brain/semantic/types';
import { canTransitionShellTask, VALID_SHELL_TASK_TRANSITIONS } from '../server/shell/server-shell-tasks';
import { canTransitionQueueStatus, SteeringQueue } from '../session/steering';
import { canTransitionPersistentAgent, PersistentAgent } from '../swarm/persistent-agent';
import { canTransitionAttemptStatus, canTransitionNodeStatus } from '../execution/types';
import { canTransitionGoal, GoalStore, type ThreadGoal } from '../intelligence/longrun/goal';
import type { IntelligenceStore } from '../intelligence/types';
import { canTransitionExperimentQueue } from '../intelligence/rsi/triggers';
import { canTransitionDispatchIntent } from '../server/intelligence-os/sqlite-store';
import {
  canTransitionChallengeStatus,
  canTransitionClaimStatus as canTransitionResearchClaimStatus,
} from '../research/graph';
import {
  canTransitionClaimStatus as canTransitionMemoryClaimStatus,
  canTransitionMemoryLifecycle,
} from '../memory/palimpsest/types';
import { cancelDreamJob } from '../memory/palimpsest/dream';
import type { PalimpsestState } from '../memory/palimpsest/store';

function createInMemoryGoalStore(initial: ThreadGoal | null): IntelligenceStore {
  const goals = new Map<string, ThreadGoal>();
  if (initial) goals.set(initial.id, initial);
  return {
    list: async <T,>(collection: string) => (collection === 'goals' ? [...goals.values()] : []) as T[],
    upsert: async <T,>(collection: string, record: T) => {
      if (collection === 'goals') {
        const goal = record as ThreadGoal;
        goals.set(goal.id, goal);
      }
    },
    delete: async () => undefined,
    get: async () => null,
    clear: async () => undefined,
  } as unknown as IntelligenceStore;
}

describe('state machine invariants', () => {
  it('enforces vault transitions including setup loading and lock paths', () => {
    expect(VALID_VAULT_TRANSITIONS.setup_required).toContain('initializing');
    expect(VALID_VAULT_TRANSITIONS.setup_required).toContain('locked');
    expect(VALID_VAULT_TRANSITIONS.uninitialized).toContain('locked');
    expect(canTransitionVault('setup_required', 'initializing')).toBe(true);
    expect(canTransitionVault('initializing', 'unlocked')).toBe(true);
    expect(canTransitionVault('unlocked', 'setup_required')).toBe(false);
    expect(canTransitionVault('locked', 'unlocked')).toBe(false);
    expect(canTransitionVault('locked', 'unlocking')).toBe(true);
  });

  it('rejects direct ACTIVE -> STARTING in APX instance lifecycle while allowing drain/dispose restart', () => {
    expect(() => assertInstanceTransition('ACTIVE', 'STARTING')).toThrow();
    expect(canTransitionInstance('ACTIVE', 'DRAINING')).toBe(true);
    expect(canTransitionInstance('DRAINING', 'DISPOSED')).toBe(true);
    expect(canTransitionInstance('DISPOSED', 'STARTING')).toBe(true);
  });

  it('allows cancelling a verifying task-control stage', () => {
    expect(VALID_STAGE_TRANSITIONS.verifying).toContain('cancelled');
    expect(canTransitionStage('verifying', 'cancelled')).toBe(true);
    expect(canTransitionStage('succeeded', 'running')).toBe(false);
  });

  it('guards tool call block status mutations', () => {
    const block: { status: Parameters<typeof canTransitionToolCall>[0] } = { status: 'pending_approval' };
    expect(transitionToolCallBlock(block, 'executing')).toBe(false);
    expect(block.status).toBe('pending_approval');

    expect(transitionToolCallBlock(block, 'approved')).toBe(true);
    expect(transitionToolCallBlock(block, 'executing')).toBe(true);
    expect(transitionToolCallBlock(block, 'completed')).toBe(true);
    expect(transitionToolCallBlock(block, 'failed')).toBe(false);
    expect(block.status).toBe('completed');
  });

  it('validates LSP client and MCP connection transition tables', () => {
    expect(Object.keys(VALID_LSP_CLIENT_TRANSITIONS)).toContain('starting');
    expect(canTransitionLspClient('starting', 'ready')).toBe(true);
    expect(canTransitionLspClient('stopping', 'ready')).toBe(false);
    expect(canTransitionLspClient('disabled', 'ready')).toBe(false);

    expect(Object.keys(VALID_MCP_CONNECTION_TRANSITIONS)).toContain('connecting');
    expect(canTransitionMcpConnection('connecting', 'connected')).toBe(true);
    expect(canTransitionMcpConnection('disabled', 'connected')).toBe(false);
    expect(canTransitionMcpConnection('failed', 'connected')).toBe(false);
  });

  it('prevents McpClient from connecting after close or discovering before connect', async () => {
    const transport: McpTransport = {
      kind: 'stdio',
      sessionId: null,
      hasPerRequestStream: false,
      start: async () => undefined,
      send: async () => undefined,
      request: async () => { throw new Error('unexpected request'); },
      onMessage: () => undefined,
      close: async () => undefined,
    };
    const client = new McpClient({ serverId: 'test', transport });
    await expect(client.discover()).rejects.toThrow(/not initialized/i);
    await client.close();
    await expect(client.connect()).rejects.toThrow(/closed/i);
  });

  it('validates semantic index phase and job state transitions', () => {
    expect(Object.keys(VALID_SEMANTIC_INDEX_PHASE_TRANSITIONS)).toContain('queued');
    expect(canTransitionSemanticIndexPhase('absent', 'awaiting_consent')).toBe(true);
    expect(canTransitionSemanticIndexPhase('absent', 'ready')).toBe(false);

    expect(Object.keys(VALID_SEMANTIC_JOB_STATE_TRANSITIONS)).toContain('running');
    expect(canTransitionSemanticJobState('queued', 'running')).toBe(true);
    expect(canTransitionSemanticJobState('running', 'succeeded')).toBe(true);
    expect(canTransitionSemanticJobState('succeeded', 'failed')).toBe(false);
    expect(canTransitionSemanticJobState('cancelled', 'running')).toBe(false);
  });

  it('treats finished shell tasks as terminal', () => {
    expect(VALID_SHELL_TASK_TRANSITIONS.running).toContain('exited');
    expect(canTransitionShellTask('running', 'cancelled')).toBe(true);
    expect(canTransitionShellTask('exited', 'cancelled')).toBe(false);
    expect(canTransitionShellTask('timed_out', 'exited')).toBe(false);
    expect(canTransitionShellTask('failed_to_start', 'running')).toBe(false);
  });

  it('keeps steering queue terminal states immutable and cancel idempotent', () => {
    expect(canTransitionQueueStatus('queued', 'delivered')).toBe(true);
    expect(canTransitionQueueStatus('delivered', 'cancelled')).toBe(false);
    expect(canTransitionQueueStatus('cancelled', 'delivered')).toBe(false);

    const queue = new SteeringQueue();
    queue.enqueue({ id: 'q1', kind: 'steer', text: 'Check logs' });
    expect(queue.cancel('q1')?.status).toBe('cancelled');
    expect(queue.cancel('q1')).toBeNull();
  });

  it('prevents PersistentAgent from leaving cancelled status', () => {
    expect(canTransitionPersistentAgent('idle', 'running')).toBe(true);
    expect(canTransitionPersistentAgent('cancelled', 'running')).toBe(false);

    const agent = new PersistentAgent({ id: 'a1' });
    expect(agent.mark('running')).toBe(true);
    expect(agent.mark('cancelled')).toBe(true);
    expect(agent.mark('running')).toBe(false);
    expect(agent.status).toBe('cancelled');
  });

  it('validates execution node and attempt transition tables', () => {
    expect(canTransitionNodeStatus('BLOCKED', 'READY')).toBe(true);
    expect(canTransitionNodeStatus('BLOCKED', 'SUCCEEDED')).toBe(false);
    expect(canTransitionNodeStatus('SUCCEEDED', 'RUNNING')).toBe(false);

    expect(canTransitionAttemptStatus('PREPARED', 'DISPATCHED')).toBe(true);
    expect(canTransitionAttemptStatus('PREPARED', 'RESULT_PERSISTED')).toBe(false);
    expect(canTransitionAttemptStatus('CLOSED', 'DISPATCHED')).toBe(false);
  });

  it('blocks goal completion and pause changes from errored state', async () => {
    expect(canTransitionGoal('active', 'paused')).toBe(true);
    expect(canTransitionGoal('errored', 'completed')).toBe(false);
    expect(canTransitionGoal('completed', 'paused')).toBe(false);

    const erroredGoal: ThreadGoal = {
      id: 'goal:t1',
      scope: 't1',
      objective: 'Ship feature',
      status: 'errored',
      tokenBudget: null,
      tokensUsed: 100,
      timeUsedMs: 1000,
      createdAt: 1,
      updatedAt: 2,
      completedAt: null,
    };
    const store = new GoalStore(createInMemoryGoalStore(erroredGoal), 't1', () => 3);
    expect((await store.complete()).error).toMatch(/cannot complete/i);
    expect((await store.setPaused(true))?.status).toBe('errored');
  });

  it('validates experiment queue and dispatch intent transitions', () => {
    expect(canTransitionExperimentQueue('interrupted', 'paused')).toBe(true);
    expect(canTransitionExperimentQueue('running', 'queued')).toBe(true);
    expect(canTransitionExperimentQueue('completed', 'running')).toBe(false);
    expect(canTransitionExperimentQueue('cancelled', 'queued')).toBe(false);
    expect(canTransitionExperimentQueue('budget_exhausted', 'queued')).toBe(false);

    expect(canTransitionDispatchIntent('pending', 'reconciliation')).toBe(true);
    expect(canTransitionDispatchIntent('reconciliation', 'linked')).toBe(true);
    expect(canTransitionDispatchIntent('linked', 'failed')).toBe(false);
  });

  it('validates research and palimpsest claim/lifecycle transitions and dream cancellation', () => {
    expect(canTransitionResearchClaimStatus('proposed', 'verified')).toBe(true);
    expect(canTransitionResearchClaimStatus('superseded', 'verified')).toBe(false);
    expect(canTransitionChallengeStatus('open', 'resolved')).toBe(true);
    expect(canTransitionChallengeStatus('resolved', 'open')).toBe(false);

    expect(canTransitionMemoryLifecycle('active', 'dormant')).toBe(true);
    expect(canTransitionMemoryLifecycle('retracted', 'active')).toBe(false);
    expect(canTransitionMemoryClaimStatus('candidate', 'asserted')).toBe(true);
    expect(canTransitionMemoryClaimStatus('invalidated', 'asserted')).toBe(false);

    const state = {
      dreamJobs: [{
        id: 'job-1',
        userId: 'u1',
        status: 'completed',
        createdAt: '2026-01-01T00:00:00.000Z',
        scheduledFor: '2026-01-01T00:00:00.000Z',
        attempts: 1,
        maxAttempts: 3,
      }],
    } as unknown as PalimpsestState;
    expect(cancelDreamJob(state, 'job-1', '2026-01-01T00:01:00.000Z')).toBe(false);
    expect(state.dreamJobs[0].status).toBe('completed');
  });
});
