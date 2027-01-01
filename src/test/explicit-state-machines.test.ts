// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import {
  canTransitionStreamPhase,
  deriveStreamExecutionPhase,
  isStreamActive,
  isStreamTerminal,
  VALID_STREAM_PHASE_TRANSITIONS,
  type StreamExecutionPhase,
} from '../engine/stream-state-machine';
import {
  canTransitionTask,
  transitionTaskNode,
  VALID_TASK_TRANSITIONS,
} from '../swarm/task-state-machine';
import type { RunId, TaskId } from '../types/swarm/ids';
import type { TaskNode } from '../types/swarm/task-graph';
import {
  canTransitionVault,
  deriveVaultLifecycleState,
  VALID_VAULT_TRANSITIONS,
} from '../vault/vault-state-machine';
import { canTransitionVoice, VALID_VOICE_TRANSITIONS } from '../lib/use-voice-input';
import { canTransitionCircuit, VALID_CIRCUIT_TRANSITIONS } from '../engine/resilience';
import {
  AgentTaskRuntime,
  InMemoryTaskStateStore,
  canTransitionAgentTask,
  canTransitionAgentStep,
  VALID_AGENT_TASK_TRANSITIONS,
  VALID_AGENT_STEP_TRANSITIONS,
} from '../agent/task-runtime';
import { deriveComposerLifecycleState } from '../components/whirl/composer-state-machine';
import {
  canTransitionSwarmRun,
  transitionSwarmRun,
  TERMINAL_SWARM_RUN_STATUSES,
  canTransitionAgent,
  transitionAgentRuntime,
  TERMINAL_AGENT_STATUSES,
} from '../swarm/run-state-machine';
import {
  canTransitionComparisonPane,
  transitionComparisonPane,
  deriveComparisonSessionPhase,
} from '../engine/comparison-state-machine';
import {
  canTransitionDurableRun,
  canTransitionDurableRunRecord,
  TERMINAL_DURABLE_RUN_STATUSES,
} from '../server/runtime/run-state-machine';
import { canTransitionPyRuntime } from '../sandbox/manager';
import { canTransitionSandboxExecution } from '../store/sandbox-slice';
import { canTransitionAttachment } from '../lib/use-attachments';
import { canTransitionAutoSave } from '../hooks/use-auto-save';
import {
  canTransitionNetwork,
  deriveNetworkLifecycleState,
} from '../hooks/use-network-status';
import {
  canTransitionResearchStatus,
  transitionResearchStatus,
  type ResearchStatus,
} from '../web/deep-research';
import {
  canTransitionDreamJobStatus,
  transitionDreamJobStatus,
  type DreamJobStatus,
} from '../memory/palimpsest/types';
import {
  canTransitionPluginState,
  transitionPluginState,
  type HostedPluginState,
} from '../plugin/host';
import {
  canTransitionRunStatus,
  isRunTerminal,
  transitionRunStatus,
  type RunStatus,
} from '../execution/types';
import { canTransitionResearchStage as canTransitionResearchRunStage } from '../research/types';
import { canTransitionToolCall } from '../lib/message-lifecycle';
import type { MessageNode } from '../types/messages';

describe('Explicit State Machines', () => {
  describe('StreamExecutionStateMachine', () => {
    it('validates allowed and rejected transitions correctly', () => {
      expect(canTransitionStreamPhase('idle', 'preparing')).toBe(true);
      expect(canTransitionStreamPhase('preparing', 'connecting')).toBe(true);
      expect(canTransitionStreamPhase('connecting', 'thinking')).toBe(true);
      expect(canTransitionStreamPhase('thinking', 'awaiting_approval')).toBe(true);
      expect(canTransitionStreamPhase('awaiting_approval', 'executing_tools')).toBe(true);
      expect(canTransitionStreamPhase('executing_tools', 'streaming_text')).toBe(true);
      expect(canTransitionStreamPhase('streaming_text', 'completed')).toBe(true);

      // Identity transitions always allowed
      expect(canTransitionStreamPhase('thinking', 'thinking')).toBe(true);

      // Illegal transitions rejected
      expect(canTransitionStreamPhase('idle', 'streaming_text')).toBe(false);
      expect(canTransitionStreamPhase('idle', 'finalizing')).toBe(false);
    });

    it('identifies active and terminal phases', () => {
      expect(isStreamActive('thinking')).toBe(true);
      expect(isStreamActive('executing_tools')).toBe(true);
      expect(isStreamActive('awaiting_approval')).toBe(true);
      expect(isStreamActive('streaming_text')).toBe(true);
      expect(isStreamActive('idle')).toBe(false);
      expect(isStreamActive('completed')).toBe(false);

      expect(isStreamTerminal('completed')).toBe(true);
      expect(isStreamTerminal('error')).toBe(true);
      expect(isStreamTerminal('cancelled')).toBe(true);
      expect(isStreamTerminal('thinking')).toBe(false);
    });

    it('derives stream execution phase from evidence', () => {
      expect(deriveStreamExecutionPhase({ isCompacting: true })).toBe('compacting');
      expect(deriveStreamExecutionPhase({ isPreparing: true })).toBe('preparing');
      expect(deriveStreamExecutionPhase({ isStreaming: false })).toBe('idle');
      expect(deriveStreamExecutionPhase({ isStreaming: true, message: null })).toBe('connecting');

      const cancelledMsg: Partial<MessageNode> = { status: 'cancelled', content: [] };
      expect(deriveStreamExecutionPhase({ message: cancelledMsg as MessageNode })).toBe('cancelled');

      const approvalMsg: Partial<MessageNode> = {
        status: 'streaming',
        content: [],
        toolCalls: [
          {
            id: 'tc1',
            toolName: 'run_code',
            arguments: {},
            status: 'pending_approval',
          },
        ],
      };
      expect(
        deriveStreamExecutionPhase({
          message: approvalMsg as MessageNode,
          isStreaming: true,
        }),
      ).toBe('awaiting_approval');

      const executingMsg: Partial<MessageNode> = {
        status: 'streaming',
        content: [],
        toolCalls: [
          {
            id: 'tc1',
            toolName: 'web_search',
            arguments: {},
            status: 'executing',
          },
        ],
      };
      expect(
        deriveStreamExecutionPhase({
          message: executingMsg as MessageNode,
          isStreaming: true,
        }),
      ).toBe('executing_tools');

      const thinkingMsg: Partial<MessageNode> = {
        status: 'streaming',
        content: [{ type: 'text', text: '' }],
        thinkingContent: 'Let me think about this...',
        toolCalls: [],
      };
      expect(
        deriveStreamExecutionPhase({
          message: thinkingMsg as MessageNode,
          isStreaming: true,
        }),
      ).toBe('thinking');

      const textMsg: Partial<MessageNode> = {
        status: 'streaming',
        content: [{ type: 'text', text: 'Here is the response' }],
        toolCalls: [],
      };
      expect(
        deriveStreamExecutionPhase({
          message: textMsg as MessageNode,
          isStreaming: true,
        }),
      ).toBe('streaming_text');
    });
  });

  describe('SwarmTaskStateMachine', () => {
    it('validates task lifecycle transitions', () => {
      expect(canTransitionTask('pending', 'ready')).toBe(true);
      expect(canTransitionTask('pending', 'running')).toBe(true);
      expect(canTransitionTask('ready', 'running')).toBe(true);
      expect(canTransitionTask('running', 'succeeded')).toBe(true);
      expect(canTransitionTask('running', 'failed')).toBe(true);
      expect(canTransitionTask('failed', 'retrying')).toBe(true);
      expect(canTransitionTask('retrying', 'running')).toBe(true);

      // Terminal tasks cannot jump directly to running or blocked without retry/ready
      expect(canTransitionTask('succeeded', 'running')).toBe(false);
      expect(canTransitionTask('succeeded', 'blocked')).toBe(false);
      expect(canTransitionTask('done', 'cancelled')).toBe(false);
    });

    it('mutates task node monotonically with timestamps', () => {
      const node: TaskNode = {
        id: 'task-1' as TaskId,
        runId: 'run-1' as RunId,
        title: 'Compute metrics',
        instruction: 'Calculate stats',
        status: 'pending',
        depth: 0,
        dependsOn: [],
        assignedAgentId: null,
        suggestedSkillId: null,
        agentRole: null,
        agentSystemPrompt: null,
        result: null,
        error: null,
        tokenUsage: null,
        startedAt: null,
        finishedAt: null,
      };

      const now = 1000;
      expect(transitionTaskNode(node, 'ready', now)).toBe(true);
      expect(node.status).toBe('ready');

      expect(transitionTaskNode(node, 'running', now + 10)).toBe(true);
      expect(node.status).toBe('running');
      expect(node.startedAt).toBe(now + 10);

      expect(transitionTaskNode(node, 'succeeded', now + 50)).toBe(true);
      expect(node.status).toBe('succeeded');
      expect(node.finishedAt).toBe(now + 50);

      // Attempting illegal transition should fail and not alter node
      expect(transitionTaskNode(node, 'blocked', now + 60)).toBe(false);
      expect(node.status).toBe('succeeded');
    });
  });

  describe('VaultLifecycleStateMachine', () => {
    it('validates allowed vault transitions', () => {
      expect(canTransitionVault('uninitialized', 'initializing')).toBe(true);
      expect(canTransitionVault('initializing', 'unlocked')).toBe(true);
      expect(canTransitionVault('initializing', 'locked')).toBe(true);
      expect(canTransitionVault('locked', 'unlocking')).toBe(true);
      expect(canTransitionVault('unlocking', 'unlocked')).toBe(true);
      expect(canTransitionVault('unlocked', 'locked')).toBe(true);

      expect(canTransitionVault('uninitialized', 'unlocked')).toBe(false);
      expect(canTransitionVault('locked', 'unlocked')).toBe(false);
    });

    it('derives accurate lifecycle state', () => {
      expect(
        deriveVaultLifecycleState({
          vaultStatus: 'uninitialized',
          vaultLoading: false,
          vaultError: null,
          hasEnvelope: false,
        }),
      ).toBe('setup_required');

      expect(
        deriveVaultLifecycleState({
          vaultStatus: 'uninitialized',
          vaultLoading: true,
          vaultError: null,
        }),
      ).toBe('initializing');

      expect(
        deriveVaultLifecycleState({
          vaultStatus: 'locked',
          vaultLoading: false,
          vaultError: null,
        }),
      ).toBe('locked');

      expect(
        deriveVaultLifecycleState({
          vaultStatus: 'locked',
          vaultLoading: true,
          vaultError: null,
        }),
      ).toBe('unlocking');

      expect(
        deriveVaultLifecycleState({
          vaultStatus: 'unlocked',
          vaultLoading: false,
          vaultError: null,
        }),
      ).toBe('unlocked');

      expect(
        deriveVaultLifecycleState({
          vaultStatus: 'locked',
          vaultLoading: false,
          vaultError: 'Invalid password',
        }),
      ).toBe('error');
    });
  });

  describe('VoiceInputStateMachine', () => {
    it('validates voice recognition transitions', () => {
      expect(canTransitionVoice('idle', 'requesting')).toBe(true);
      expect(canTransitionVoice('requesting', 'listening')).toBe(true);
      expect(canTransitionVoice('listening', 'processing')).toBe(true);
      expect(canTransitionVoice('processing', 'idle')).toBe(true);
      expect(canTransitionVoice('listening', 'error')).toBe(true);
      expect(canTransitionVoice('error', 'idle')).toBe(true);

      expect(canTransitionVoice('unsupported', 'listening')).toBe(false);
    });
  });

  describe('CircuitBreakerStateMachine', () => {
    it('validates circuit transitions', () => {
      expect(canTransitionCircuit('closed', 'open')).toBe(true);
      expect(canTransitionCircuit('open', 'half-open')).toBe(true);
      expect(canTransitionCircuit('half-open', 'closed')).toBe(true);
      expect(canTransitionCircuit('half-open', 'open')).toBe(true);

      expect(canTransitionCircuit('closed', 'half-open')).toBe(false);
    });
  });

  describe('AgentTaskRuntimeStateMachine', () => {
    it('validates agent task transitions', () => {
      expect(canTransitionAgentTask('planning', 'running')).toBe(true);
      expect(canTransitionAgentTask('running', 'waiting_for_approval')).toBe(true);
      expect(canTransitionAgentTask('waiting_for_approval', 'running')).toBe(true);
      expect(canTransitionAgentTask('running', 'completed')).toBe(true);
      expect(canTransitionAgentTask('running', 'failed')).toBe(true);

      expect(canTransitionAgentTask('completed', 'running')).toBe(false);
    });

    it('validates agent step transitions', () => {
      expect(canTransitionAgentStep('pending', 'running')).toBe(true);
      expect(canTransitionAgentStep('running', 'completed')).toBe(true);
      expect(canTransitionAgentStep('running', 'failed')).toBe(true);
      expect(canTransitionAgentStep('running', 'skipped')).toBe(true);

      expect(canTransitionAgentStep('completed', 'running')).toBe(false);
    });
  });

  describe('ComposerLifecycleStateMachine', () => {
    it('derives accurate composer interaction state', () => {
      expect(
        deriveComposerLifecycleState({
          dragging: false,
          hasPendingPaste: false,
          voiceActive: false,
          activeQuestion: null,
          sending: false,
          isGenerating: false,
          compactionStatus: 'idle',
        }),
      ).toBe('ready');

      expect(
        deriveComposerLifecycleState({
          dragging: true,
          hasPendingPaste: false,
          voiceActive: false,
          activeQuestion: null,
          sending: false,
          isGenerating: false,
          compactionStatus: 'idle',
        }),
      ).toBe('dragging_files');

      expect(
        deriveComposerLifecycleState({
          dragging: false,
          hasPendingPaste: false,
          voiceActive: true,
          activeQuestion: null,
          sending: false,
          isGenerating: false,
          compactionStatus: 'idle',
        }),
      ).toBe('voice');
    });
  });

  describe('AgentTaskRuntime Behavioral Guards', () => {
    it('prevents terminal completed or cancelled tasks from reopening via setStep or verify', async () => {
      const store = new InMemoryTaskStateStore();
      const task = await AgentTaskRuntime.create({
        goal: 'Compute summary',
        canWebSearch: false,
        canExecuteCode: false,
        canUseFiles: false,
        agentMode: false,
        store,
      });

      await task.start();
      const stepId = task.snapshot.steps[0].id;
      await task.markWaitingForApproval();
      expect(task.snapshot.status).toBe('waiting_for_approval');

      await task.markRunning();
      expect(task.snapshot.status).toBe('running');

      await task.cancel('User stopped run');
      expect(task.snapshot.status).toBe('cancelled');

      // Late async calls after cancel must not resurrect task or run skipped steps
      await task.beginStep(stepId);
      expect(task.snapshot.status).toBe('cancelled');
      expect(task.snapshot.steps[0].status).toBe('skipped');

      const verification = await task.verify('Late answer');
      expect(verification.passed).toBe(false);
      expect(task.snapshot.status).toBe('cancelled');
    });
  });

  describe('SwarmRunAndAgentStateMachine', () => {
    it('enforces monotonic SwarmRun transitions and rejects post-terminal overwrites', () => {
      expect(TERMINAL_SWARM_RUN_STATUSES.has('done')).toBe(true);
      expect(TERMINAL_SWARM_RUN_STATUSES.has('aborted')).toBe(true);
      expect(canTransitionSwarmRun('queued', 'planning')).toBe(true);
      expect(canTransitionSwarmRun('planning', 'running')).toBe(true);
      expect(canTransitionSwarmRun('running', 'synthesizing')).toBe(true);
      expect(canTransitionSwarmRun('synthesizing', 'done')).toBe(true);
      expect(canTransitionSwarmRun('aborted', 'done')).toBe(false);
      expect(canTransitionSwarmRun('done', 'failed')).toBe(false);

      const run = { status: 'queued' as const, finishedAt: null as number | null };
      expect(transitionSwarmRun(run, 'running', 100)).toBe(true);
      expect(run.finishedAt).toBeNull();
      expect(transitionSwarmRun(run, 'aborted', 200)).toBe(true);
      expect(run.status).toBe('aborted');
      expect(run.finishedAt).toBe(200);
      expect(transitionSwarmRun(run, 'done', 300)).toBe(false);
      expect(run.status).toBe('aborted');
      expect(run.finishedAt).toBe(200);
    });

    it('enforces SubAgent runtime transitions and preserves terminal immutability', () => {
      expect(TERMINAL_AGENT_STATUSES.has('cancelled')).toBe(true);
      expect(canTransitionAgent('idle', 'thinking')).toBe(true);
      expect(canTransitionAgent('thinking', 'calling_tool')).toBe(true);
      expect(canTransitionAgent('calling_tool', 'thinking')).toBe(true);
      expect(canTransitionAgent('thinking', 'done')).toBe(true);
      expect(canTransitionAgent('cancelled', 'done')).toBe(false);
      expect(canTransitionAgent('done', 'failed')).toBe(false);

      const agent = {
        status: 'idle' as const,
        startedAt: null as number | null,
        finishedAt: null as number | null,
      };
      expect(transitionAgentRuntime(agent, 'thinking', 1000)).toBe(true);
      expect(agent.startedAt).toBe(1000);
      expect(transitionAgentRuntime(agent, 'cancelled', 1500)).toBe(true);
      expect(agent.finishedAt).toBe(1500);
      expect(transitionAgentRuntime(agent, 'done', 2000)).toBe(false);
      expect(agent.status).toBe('cancelled');
      expect(agent.finishedAt).toBe(1500);
    });
  });

  describe('ComparisonStateMachine', () => {
    it('enforces pane transitions and derives aggregate session phase', () => {
      expect(canTransitionComparisonPane('idle', 'streaming')).toBe(true);
      expect(canTransitionComparisonPane('streaming', 'complete')).toBe(true);
      expect(canTransitionComparisonPane('streaming', 'aborted')).toBe(true);
      expect(canTransitionComparisonPane('aborted', 'complete')).toBe(false);
      expect(canTransitionComparisonPane('complete', 'error')).toBe(false);

      const pane = { status: 'idle' as const, startedAt: null as number | null };
      expect(transitionComparisonPane(pane, 'streaming', 500)).toBe(true);
      expect(pane.startedAt).toBe(500);
      expect(transitionComparisonPane(pane, 'aborted', 700)).toBe(true);
      expect(transitionComparisonPane(pane, 'complete', 900)).toBe(false);
      expect(pane.status).toBe('aborted');

      expect(deriveComparisonSessionPhase([])).toBe('idle');
      expect(deriveComparisonSessionPhase([{ status: 'idle' }, { status: 'idle' }])).toBe('idle');
      expect(deriveComparisonSessionPhase([{ status: 'streaming' }, { status: 'complete' }])).toBe('streaming');
      expect(deriveComparisonSessionPhase([{ status: 'complete' }, { status: 'complete' }])).toBe('completed');
      expect(deriveComparisonSessionPhase([{ status: 'aborted' }, { status: 'aborted' }])).toBe('aborted');
      expect(deriveComparisonSessionPhase([{ status: 'error' }, { status: 'error' }])).toBe('failed');
      expect(deriveComparisonSessionPhase([{ status: 'complete' }, { status: 'error' }])).toBe('partial');
    });
  });

  describe('DurableRunStateMachine', () => {
    it('validates status graph and record-level cancellation/pause flags', () => {
      expect(TERMINAL_DURABLE_RUN_STATUSES.has('completed')).toBe(true);
      expect(TERMINAL_DURABLE_RUN_STATUSES.has('cancelled')).toBe(true);
      expect(canTransitionDurableRun('queued', 'running')).toBe(true);
      expect(canTransitionDurableRun('running', 'paused')).toBe(true);
      expect(canTransitionDurableRun('paused', 'queued')).toBe(true);
      expect(canTransitionDurableRun('cancelled', 'completed')).toBe(false);

      expect(
        canTransitionDurableRunRecord(
          { status: 'running', paused: false, cancellationRequested: true },
          'completed',
        ),
      ).toBe(false);
      expect(
        canTransitionDurableRunRecord(
          { status: 'running', paused: false, cancellationRequested: true },
          'cancelled',
        ),
      ).toBe(true);
      expect(
        canTransitionDurableRunRecord(
          { status: 'running', paused: true, cancellationRequested: false },
          'completed',
        ),
      ).toBe(false);
    });
  });

  describe('SandboxAttachmentAutoSaveNetworkStateMachines', () => {
    it('validates PyRuntime and SandboxExecution transitions', () => {
      expect(canTransitionPyRuntime('uninitialized', 'booting')).toBe(true);
      expect(canTransitionPyRuntime('booting', 'ready')).toBe(true);
      expect(canTransitionPyRuntime('error', 'booting')).toBe(true);
      expect(canTransitionPyRuntime('uninitialized', 'ready')).toBe(false);

      expect(canTransitionSandboxExecution('running', 'cancelled')).toBe(true);
      expect(canTransitionSandboxExecution('running', 'success')).toBe(true);
      expect(canTransitionSandboxExecution('cancelled', 'success')).toBe(false);
      expect(canTransitionSandboxExecution('timeout', 'success')).toBe(false);
    });

    it('validates Attachment, AutoSave, and Network lifecycle transitions', () => {
      expect(canTransitionAttachment('uploading', 'ready')).toBe(true);
      expect(canTransitionAttachment('uploading', 'error')).toBe(true);

      expect(canTransitionAutoSave('idle', 'saving')).toBe(true);
      expect(canTransitionAutoSave('saving', 'saved')).toBe(true);
      expect(canTransitionAutoSave('saving', 'error')).toBe(true);
      expect(canTransitionAutoSave('idle', 'saved')).toBe(false);

      expect(canTransitionNetwork('online', 'offline')).toBe(true);
      expect(canTransitionNetwork('offline', 'reconnecting')).toBe(true);
      expect(canTransitionNetwork('reconnecting', 'online')).toBe(true);
      expect(canTransitionNetwork('online', 'reconnecting')).toBe(false);
      expect(deriveNetworkLifecycleState(true, false)).toBe('online');
      expect(deriveNetworkLifecycleState(false, true)).toBe('reconnecting');
      expect(deriveNetworkLifecycleState(false, false)).toBe('offline');
    });
  });

  describe('Checkpoint, Dream, Plugin and Execution Run Lifecycles', () => {
    it('keeps the browser research checkpoint terminal states honest', () => {
      expect(canTransitionResearchStatus('running', 'done')).toBe(true);
      expect(canTransitionResearchStatus('paused', 'running')).toBe(true);
      // A finished run may only be reopened explicitly, never relabelled.
      expect(canTransitionResearchStatus('done', 'running')).toBe(true);
      expect(canTransitionResearchStatus('done', 'paused')).toBe(false);
      expect(canTransitionResearchStatus('failed', 'done')).toBe(false);

      const checkpoint: { status: ResearchStatus } = { status: 'done' };
      expect(transitionResearchStatus(checkpoint, 'paused')).toBe(false);
      expect(checkpoint.status).toBe('done');
      expect(transitionResearchStatus(checkpoint, 'running')).toBe(true);
      expect(checkpoint.status).toBe('running');
    });

    it('never completes a cancelled Dream job', () => {
      expect(canTransitionDreamJobStatus('scheduled', 'running')).toBe(true);
      expect(canTransitionDreamJobStatus('running', 'completed')).toBe(true);
      expect(canTransitionDreamJobStatus('failed', 'running')).toBe(true);
      expect(canTransitionDreamJobStatus('completed', 'running')).toBe(false);

      const cancelled: { status: DreamJobStatus } = { status: 'cancelled' };
      expect(transitionDreamJobStatus(cancelled, 'completed')).toBe(false);
      expect(cancelled.status).toBe('cancelled');

      const completed: { status: DreamJobStatus } = { status: 'completed' };
      expect(transitionDreamJobStatus(completed, 'failed')).toBe(false);
      expect(completed.status).toBe('completed');
    });

    it('parks a plugin before it can be active again', () => {
      expect(canTransitionPluginState('pending', 'active')).toBe(true);
      expect(canTransitionPluginState('active', 'pending')).toBe(true);
      expect(canTransitionPluginState('active', 'failed')).toBe(true);
      expect(canTransitionPluginState('failed', 'pending')).toBe(true);
      expect(canTransitionPluginState('failed', 'active')).toBe(false);

      const record: { state: HostedPluginState } = { state: 'failed' };
      expect(transitionPluginState(record, 'active')).toBe(false);
      expect(record.state).toBe('failed');
    });

    it('refuses illegal execution run transitions', () => {
      expect(isRunTerminal('SUCCEEDED')).toBe(true);
      expect(isRunTerminal('SUSPENDED')).toBe(false);
      expect(canTransitionRunStatus('WAITING', 'READY')).toBe(true);
      expect(canTransitionRunStatus('SUSPENDED', 'READY')).toBe(true);
      expect(canTransitionRunStatus('CANCELLED', 'RUNNING')).toBe(false);

      const run: { status: RunStatus } = { status: 'SUCCEEDED' };
      expect(transitionRunStatus(run, 'FAILED')).toBe(false);
      expect(run.status).toBe('SUCCEEDED');
    });

    it('only completes a research run from a reporting stage', () => {
      expect(canTransitionResearchRunStage('auditing', 'completed')).toBe(true);
      expect(canTransitionResearchRunStage('synthesizing', 'completed')).toBe(true);
      expect(canTransitionResearchRunStage('researching', 'completed')).toBe(false);
      expect(canTransitionResearchRunStage('completed', 'paused')).toBe(false);
      expect(canTransitionResearchRunStage('cancelled', 'cancelled')).toBe(true);
      // Resume is the one legal way out of a terminal stage.
      expect(canTransitionResearchRunStage('completed', 'recovering')).toBe(true);
    });

    it('re-parks a tool call without reviving a settled one', () => {
      expect(canTransitionToolCall('executing', 'pending_approval')).toBe(true);
      expect(canTransitionToolCall('approved', 'pending_approval')).toBe(true);
      expect(canTransitionToolCall('completed', 'pending_approval')).toBe(false);
      expect(canTransitionToolCall('failed', 'pending_approval')).toBe(false);
    });
  });
});
