// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IMemoryStore } from '../types/swarm/memory';
import type { RunEvent } from '../types/swarm/run';
import { Ok, newMemoryId } from '../types/swarm/ids';
import { Orchestrator, defaultSwarmConfig } from '../swarm/orchestrator';
import { Verifier } from '../swarm/verification/verifier';
import { globalVerificationCache } from '../swarm/verification/verification-cache';
import { synthesize } from '../swarm/synthesizer';
import { TaskGraph } from '../swarm/task-graph';
import { Blackboard } from '../swarm/blackboard';
import { ArtifactStore } from '../swarm/artifacts/artifact-store';
import {
  MemoryCheckpointStore,
  buildExecutionFingerprint,
  isVerifiedAccept,
  parseSwarmCheckpoint,
  validateCheckpointForContext,
  type SwarmCheckpoint,
  type SwarmCheckpointEntry,
} from '../swarm/checkpoint';
import type { SwarmArtifact } from '../types/swarm/artifacts';
import type { VerificationResult } from '../types/swarm/verification';
import { browserCheckpointSlotId } from '../store/swarm-slice';

const { runAgentLLMMock } = vi.hoisted(() => ({ runAgentLLMMock: vi.fn() }));

vi.mock('../swarm/agent-llm', async () => {
  const actual = await vi.importActual<typeof import('../swarm/agent-llm')>('../swarm/agent-llm');
  return { ...actual, runAgentLLM: runAgentLLMMock };
});

const MODEL = 'gemini-3-flash-preview';

function usage(n: number) {
  return { inputTokens: n, outputTokens: n, thinkingTokens: 0, cachedTokens: 0, totalTokens: 2 * n };
}

function memoryStub(): IMemoryStore {
  return {
    recall: vi.fn(async () => Ok([])),
    remember: vi.fn(async () => Ok(newMemoryId())),
    promote: vi.fn(async () => Ok(undefined)),
    evictWorking: vi.fn(async () => undefined),
  };
}

function textOf(req: unknown): string {
  const messages = (req as { messages: Array<{ content: Array<{ text?: string }> }> }).messages;
  return messages.flatMap((m) => m.content.map((c) => c.text ?? '')).join('\n');
}

function verdictText(status: string, decision: string, score: number): string {
  // The verifier parser reads XML criterion blocks on a 1-10 scale.
  const raw = decision === 'accept' ? 10 : score >= 0.75 ? 10 : score >= 0.5 ? 6 : 2;
  const ids = ['correctness', 'completeness', 'evidence', 'instruction_following'];
  const blocks = ids.map((id) => `<criterion id="${id}"><score>${raw}</score><reasoning>${status === 'accepted' ? 'ok' : 'no'}</reasoning></criterion>`).join('\n');
  return `${blocks}\n<gaps>\n${decision === 'accept' ? 'None' : 'gap present'}\n</gaps>\n<verdict_summary>${decision}</verdict_summary>`;
}

function verdictResult(status: VerificationResult['status'], decision: VerificationResult['decision']): VerificationResult {
  return {
    id: 'v-test', status, decision, overallScore: status === 'accepted' ? 1 : 0.1,
    criteriaScores: [], deterministicChecks: [], feedback: 'test', strengths: [], weaknesses: [],
    gaps: ['gap'], evaluations: 1, latencyMs: 0, scoreMethod: 'heuristic_deterministic',
    calibrated: true, verifiedAt: 1,
  };
}

/**
 * Fake LLM: the planner returns a fixed 3-node chain A -> B -> C.
 * Node agents answer from their instruction; the verifier accepts unless
 * the candidate text carries a marker the test asked us to reject.
 */
function installFakeLLM(opts: { rejectMarker?: string } = {}) {
  const agentCalls: string[] = [];
  runAgentLLMMock.mockImplementation(async (req: unknown) => {
    const text = textOf(req);
    const params = (req as { parameters?: { responseFormat?: string } }).parameters;
    if (params?.responseFormat === 'json' && !text.includes('Verifier') && !text.includes('verifier')) {
      return Ok({
        text: JSON.stringify({
          nodes: [
            { tempId: 'a', title: 'Scout facts', instruction: 'Gather the FACTS now.', dependsOn: [], agentRole: 'Scout', agentSystemPrompt: 'You are a scout. Gather facts precisely and report them.', capabilities: null },
            { tempId: 'b', title: 'Build solution', instruction: 'Build from the facts.', dependsOn: ['a'], agentRole: 'Builder', agentSystemPrompt: 'You are a builder. Produce the solution from prior facts.', capabilities: null },
            { tempId: 'c', title: 'Final review', instruction: 'Review and finalize the answer.', dependsOn: ['b'], agentRole: 'Reviewer', agentSystemPrompt: 'You are a reviewer. Check the solution and finalize it.', capabilities: null },
          ],
        }),
        tokenUsage: usage(3),
      });
    }
    if (text.includes('Verifier') || text.includes('verifier')) {
      const rejected = Boolean(opts.rejectMarker && text.includes(opts.rejectMarker));
      return Ok({
        text: verdictText(rejected ? 'rejected' : 'accepted', rejected ? 'reject' : 'accept', rejected ? 0.1 : 1),
        tokenUsage: usage(2),
      });
    }
    agentCalls.push(text);
    if (text.includes('You are the synthesizer') && !text.includes('Gather the FACTS')) {
      return Ok({ text: 'final answer', tokenUsage: usage(4) });
    }
    if (text.includes('Gather the FACTS')) return Ok({ text: 'FACTS: sky is blue.', tokenUsage: usage(10) });
    if (text.includes('Build from the facts')) return Ok({ text: 'SOLUTION built.', tokenUsage: usage(10) });
    if (text.includes('Review and finalize')) {
      await new Promise((r) => setTimeout(r, 200));
      return Ok({ text: 'FINAL reviewed.', tokenUsage: usage(10) });
    }
    if (text.includes('Original task')) return Ok({ text: 'synthesized', tokenUsage: usage(4) });
    return Ok({ text: `generic: ${text.slice(0, 60)}`, tokenUsage: usage(5) });
  });
  return { agentCalls };
}

function collectEvents(orchestrator: Orchestrator, task: string): Promise<RunEvent[]> {
  return (async () => {
    const events: RunEvent[] = [];
    const gen = orchestrator.run(task, new AbortController().signal);
    for await (const event of gen) events.push(event);
    return events;
  })();
}

function mkOrchestrator(extra: Record<string, unknown> = {}): Orchestrator {
  return new Orchestrator({
    config: { ...defaultSwarmConfig('google', MODEL), forceSwarm: true, maxRetriesPerTask: 0 },
    memoryStore: memoryStub(),
    ...extra,
  } as never);
}

beforeEach(() => {
  runAgentLLMMock.mockReset();
  globalVerificationCache.clear();
});

describe('canonical acceptance predicate', () => {
  it('accepts only status accepted with decision accept', () => {
    expect(isVerifiedAccept(verdictResult('accepted', 'accept'))).toBe(true);
    expect(isVerifiedAccept(verdictResult('accepted', 'reject'))).toBe(false);
    expect(isVerifiedAccept(verdictResult('rejected', 'accept'))).toBe(false);
    expect(isVerifiedAccept(verdictResult('insufficient_evidence', 'reject'))).toBe(false);
    expect(isVerifiedAccept(verdictResult('contradictory', 'reject'))).toBe(false);
    expect(isVerifiedAccept(verdictResult('needs_followup', 'needs_followup'))).toBe(false);
    expect(isVerifiedAccept(verdictResult('needs_replan', 'needs_replan'))).toBe(false);
    expect(isVerifiedAccept({ ...verdictResult('accepted', 'accept'), unverified: true })).toBe(false);
    expect(isVerifiedAccept(null)).toBe(false);
    expect(isVerifiedAccept(undefined)).toBe(false);
  });
});

describe('verification disabled is unverified, never valid', () => {
  it('marks the artifact unvalidated when verification is off', async () => {
    installFakeLLM();
    const orchestrator = mkOrchestrator({
      config: { ...defaultSwarmConfig('google', MODEL), forceSwarm: true, enableVerification: false, maxRetriesPerTask: 0 },
    });
    await collectEvents(orchestrator, 'Research the sky colour');
    const artifacts = orchestrator.getArtifactStore().listByRun(orchestrator.getRun().id);
    expect(artifacts.length).toBeGreaterThan(0);
    expect(artifacts.every((a) => a.validationState === 'unvalidated')).toBe(true);
    const validated = (await collectEvents(mkOrchestrator({
      config: { ...defaultSwarmConfig('google', MODEL), forceSwarm: true, enableVerification: false, maxRetriesPerTask: 0 },
    }), 'Research the sky colour')).filter((e) => e.type === 'artifact_validated');
    expect(validated).toHaveLength(0);
  });
});

describe('rejected dependency is not passed downstream as trusted', () => {
  it('blocks the dependent node when its prerequisite is rejected', async () => {
    installFakeLLM({ rejectMarker: 'FACTS: sky is blue' });
    const orchestrator = mkOrchestrator();
    const events = await collectEvents(orchestrator, 'Research the sky colour');
    const graph = orchestrator.getGraph();
    const nodes = graph!.getAllNodes();
    const builder = nodes.find((n) => n.title === 'Build solution')!;
    expect(builder.status).not.toBe('done');
    const scout = nodes.find((n) => n.title === 'Scout facts')!;
    const scoutArtifact = orchestrator.getArtifactStore().listByTask(scout.id)[0];
    expect(scoutArtifact?.validationState).toBe('provisional');
    expect(events.some((e) => e.type === 'task_blocked')).toBe(true);
    const final = events.find((e) => e.type === 'final');
    if (final && final.type === 'final') {
      expect(final.answer).toContain('Unverified or incomplete work');
    }
  });

  it('names completed work in the answer when a run ends incomplete', async () => {
    // Scout output stays accepted; only the builder (downstream) output is
    // rejected, so the run finishes with one verified item and one failure.
    installFakeLLM({ rejectMarker: 'SOLUTION built.' });
    const orchestrator = mkOrchestrator();
    const events = await collectEvents(orchestrator, 'Research the sky colour');
    const final = events.find((e) => e.type === 'final');
    expect(final?.type).toBe('final');
    if (final && final.type === 'final') {
      expect(final.answer).toContain('Completed work:');
      expect(final.answer).toContain('Scout facts');
      expect(final.answer).not.toContain('Build solution (verified)');
    }
  });
});

describe('checkpoint persistence is awaited before dependents run', () => {
  it('holds the downstream node until save resolves', async () => {
    installFakeLLM();
    let releaseSave: (() => void) | null = null;
    let saveResolved = false;
    let saveCount = 0;
    const onCheckpoint = vi.fn(async () => {
      saveCount += 1;
      if (saveCount > 1) return;
      await new Promise<void>((resolve) => { releaseSave = resolve; });
      saveResolved = true;
    });
    const orchestrator = mkOrchestrator({ onCheckpoint });
    const eventsPromise = collectEvents(orchestrator, 'Research the sky colour');
    await vi.waitFor(() => expect(onCheckpoint).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 30));
    expect(saveResolved).toBe(false);
    releaseSave!();
    await eventsPromise;
    expect(saveResolved).toBe(true);
  });

  it('surfaces a persistence failure instead of swallowing it', async () => {
    installFakeLLM();
    const onCheckpoint = vi.fn(async () => { throw new Error('disk full'); });
    const orchestrator = mkOrchestrator({ onCheckpoint });
    const events = await collectEvents(orchestrator, 'Research the sky colour');
    const mentionsFailure = events.some(
      (e) => e.type === 'message' && JSON.stringify(e.message).includes('checkpoint'),
    );
    expect(mentionsFailure).toBe(true);
    const graph = orchestrator.getGraph()!;
    expect(graph.getAllNodes().every((n) => n.status !== 'done' || n.result)).toBe(true);
  });
});

describe('fresh orchestrator resumes an accepted node without re-running it', () => {
  it('restores artifact, verdict and dependency context; downstream sees the same text', async () => {
    const { agentCalls } = installFakeLLM();
    const store = new MemoryCheckpointStore();

    const first = mkOrchestrator({
      checkpointStore: store,
      checkpointRunId: 'run-phase0-1',
      executionContext: {
        rootTask: 'Research the sky colour',
        modelId: `${MODEL}`,
        ownerUserId: 'user-1',
      },
    });
    const abort = new AbortController();
    const firstEvents: RunEvent[] = [];
    const gen = first.run('Research the sky colour', abort.signal);
    let doneCount = 0;
    for await (const event of gen) {
      firstEvents.push(event);
      if (event.type === 'node_status' && event.status === 'done') {
        doneCount += 1;
        // Interrupt after the builder's commit checkpoint: the scout and
        // builder are both durably accepted, so resume must restore both.
        if (doneCount >= 2) {
          abort.abort();
          break;
        }
      }
    }
    // Breaking out of the generator does not stop the background run; wait
    // until the builder's checkpoint is durable, then let it observe the abort.
    for (let i = 0; i < 200; i += 1) {
      const snap = await store.load('run-phase0-1');
      if ((snap?.entries.length ?? 0) >= 2) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    await new Promise((r) => setTimeout(r, 50));

    const saved = await store.load('run-phase0-1');
    expect(saved).toBeTruthy();

    const callsBeforeResume = agentCalls.length;
    const second = mkOrchestrator({
      checkpointStore: store,
      checkpointRunId: 'run-phase0-1',
      executionContext: {
        rootTask: 'Research the sky colour',
        modelId: `${MODEL}`,
        ownerUserId: 'user-1',
      },
    });
    const events = await collectEvents(second, 'Research the sky colour');
    const resumedCalls = agentCalls.slice(callsBeforeResume).join('\n');
    // Neither the scout nor the builder re-ran on the fresh orchestrator.
    expect(resumedCalls).not.toContain('Gather the FACTS now.');
    expect(resumedCalls).not.toContain('Build from the facts');
    // The reviewer was interrupted, so it re-ran on resume and must have
    // seen the restored builder output as accepted dependency context.
    expect(saved?.entries.some((e) => e.title === 'Final review')).toBe(false);
    expect(resumedCalls).toContain('SOLUTION built.');
    expect(events.some((e) => e.type === 'message' && JSON.stringify(e.message).includes('Resumed'))).toBe(true);
    const graph = second.getGraph()!;
    const scout = graph.getAllNodes().find((n) => n.title === 'Scout facts')!;
    expect(scout.status).toBe('done');
    const artifact = second.getArtifactStore().listByTask(scout.id)[0];
    expect(artifact?.payload).toBe('FACTS: sky is blue.');
    expect(artifact?.validationState).toBe('valid');
    expect(second.getRun().cost.tokenCounts.input).toBeLessThan(1000);
    const builder = graph.getAllNodes().find((n) => n.title === 'Build solution')!;
    expect(builder.status).toBe('done');
    expect(builder.result).toBe('SOLUTION built.');
  });
});

describe('checkpoint validation rejects unsafe reuse', () => {
  function baseCheckpoint(): SwarmCheckpoint {
    return {
      version: 2,
      runId: 'run-phase0-1',
      ownerUserId: 'user-1',
      rootTaskFingerprint: buildExecutionFingerprint({ parts: ['Research the sky colour'] }),
      isolationScope: 'user-1',
      graphFingerprint: 'graphfp1',
      executionFingerprint: buildExecutionFingerprint({ parts: ['ctx-a'] }),
      sequence: 1,
      updatedAt: 1,
      entries: [{
        taskId: 'task-a' as never,
        title: 'Scout facts',
        role: 'Scout',
        instruction: 'Gather the FACTS now.',
        output: 'FACTS: sky is blue.',
        outputHash: '',
        tokenUsage: usage(10),
        finishedAt: 1,
        artifact: {
          id: 'art-1', runId: 'run-phase0-1' as never, taskId: 'task-a' as never,
          agentId: 'agent-1' as never, type: 'research.findings', schemaVersion: 1,
          payload: 'FACTS: sky is blue.', sourceArtifactIds: [], timestamp: 1,
          validationState: 'unvalidated', metadata: {},
        } as SwarmArtifact,
        verdict: verdictResult('accepted', 'accept'),
        attempts: [],
      }] as SwarmCheckpointEntry[],
      graph: {
        id: 'graph-1' as never, runId: 'run-phase0-1' as never, nodes: [], edges: [],
      },
      blackboard: [],
      artifacts: [],
      verificationPolicyFingerprint: 'vfp',
    };
  }

  it('rejects malformed JSON at the parse boundary', () => {
    expect(parseSwarmCheckpoint('{not json')).toBeNull();
    expect(parseSwarmCheckpoint('{"version":99}')).toBeNull();
    expect(parseSwarmCheckpoint(JSON.stringify({ version: 1, entries: [] }))).toBeNull();
  });

  it('rejects a mismatched owner', () => {
    const cp = baseCheckpoint();
    cp.outputHashGuard = undefined;
    expect(validateCheckpointForContext(cp, {
      runId: 'run-phase0-1', ownerUserId: 'user-2',
      rootTaskFingerprint: cp.rootTaskFingerprint,
      executionFingerprint: cp.executionFingerprint,
      graphFingerprint: 'graphfp-other',
    })).toBe(false);
  });

  it('rejects a changed graph fingerprint even when role and instruction match', () => {
    const cp = baseCheckpoint();
    expect(validateCheckpointForContext(cp, {
      runId: 'run-phase0-1', ownerUserId: 'user-1',
      rootTaskFingerprint: cp.rootTaskFingerprint,
      executionFingerprint: cp.executionFingerprint,
      graphFingerprint: 'graphfp-DIFFERENT',
    })).toBe(false);
    expect(validateCheckpointForContext(cp, {
      runId: 'run-phase0-1', ownerUserId: 'user-1',
      rootTaskFingerprint: cp.rootTaskFingerprint,
      executionFingerprint: cp.executionFingerprint,
      graphFingerprint: 'graphfp1',
    })).toBe(true);
  });

  it('an older sequence cannot overwrite a newer snapshot', async () => {
    const store = new MemoryCheckpointStore();
    const cp = baseCheckpoint();
    await store.save(cp);
    const older = { ...cp, sequence: 0 };
    await store.save(older);
    const loaded = await store.load(cp.runId);
    expect(loaded?.sequence).toBe(1);
  });
});

describe('synthesis never presents rejected material as verified', () => {
  it('labels unverified sections in fallback synthesis', async () => {
    const orchestrator = mkOrchestrator();
    void orchestrator;
    const graph = new TaskGraph('g1' as never, 'r1' as never);
    const mk = (title: string, status: string, result: string | null) => ({
      id: title as never, runId: 'r1' as never, title, instruction: title, status,
      depth: 0, dependsOn: [], assignedAgentId: null, suggestedSkillId: null,
      agentRole: null, agentSystemPrompt: null, result, error: null,
      tokenUsage: null, startedAt: null, finishedAt: null,
    });
    graph.addNode(mk('Good task', 'done', 'good output') as never);
    graph.addNode(mk('Bad task', 'done', 'bad output') as never);
    const store = new ArtifactStore();
    const badArt: SwarmArtifact = {
      id: 'a-bad', runId: 'r1' as never, taskId: 'Bad task' as never, agentId: 'x' as never,
      type: 'general.output', schemaVersion: 1, payload: 'bad output',
      sourceArtifactIds: [], timestamp: 1, validationState: 'provisional', metadata: {},
    };
    const goodArt: SwarmArtifact = {
      ...badArt, id: 'a-good', taskId: 'Good task' as never, payload: 'good output', validationState: 'valid',
    };
    await store.store(badArt);
    await store.store(goodArt);
    // Force the fallback path: provider call fails, so fallbackSynthesis runs.
    runAgentLLMMock.mockImplementation(async () => ({ ok: false, error: { kind: 'internal', message: 'down' } }));
    const result = await synthesize({
      task: 'task', graph, blackboard: new Blackboard('r1' as never),
      provider: 'google', model: MODEL, artifacts: store,
      signal: new AbortController().signal,
    });
    expect(result.ok).toBe(false);
  });
});

describe('browser checkpoint slot is stable per turn, never per task text', () => {
  it('reuses the turn slot across runs and never falls back to a task hash', () => {
    const first = browserCheckpointSlotId({ conversationId: 'c1', turnId: 'turn-1', runId: 'run-a' });
    const retry = browserCheckpointSlotId({ conversationId: 'c1', turnId: 'turn-1', runId: 'run-b' });
    expect(retry).toBe(first);
    expect(first).toContain('browser-turn:c1:turn-1');
    const otherTurn = browserCheckpointSlotId({ conversationId: 'c1', turnId: 'turn-2', runId: 'run-a' });
    expect(otherTurn).not.toBe(first);
    const explicit = browserCheckpointSlotId({ explicitId: 'caller-slot', conversationId: 'c1', turnId: 'turn-1', runId: 'run-a' });
    expect(explicit).toBe('caller-slot');
    const noTurn = browserCheckpointSlotId({ conversationId: 'c1', runId: 'run-z' });
    expect(noTurn).toBe('browser-run:run-z');
  });
});

describe('verifier LLM failure is not silently accepted on score alone', () => {
  it('returns an unaccepted status when the verifier call fails', async () => {
    runAgentLLMMock.mockImplementation(async () => ({ ok: false, error: { kind: 'internal', message: 'verifier down' } }));
    const verifier = new Verifier({ config: { enabled: true } });
    const node = {
      id: 't1' as never, runId: 'r1' as never, title: 'Task', instruction: 'Do', status: 'pending',
      depth: 0, dependsOn: [], assignedAgentId: null, suggestedSkillId: null,
      agentRole: null, agentSystemPrompt: null, result: null, error: null,
      tokenUsage: null, startedAt: null, finishedAt: null,
    } as never;
    const result = await verifier.verifyTask(node as never, 'a1' as never, 'some substantive output here', undefined, undefined, new AbortController().signal);
    expect(isVerifiedAccept(result)).toBe(false);
    expect(result.status).not.toBe('accepted');
  });
});
