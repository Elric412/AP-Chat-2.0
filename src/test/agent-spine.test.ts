/**
 * One plan, one gate.
 *
 * These tests are the guard against the failure mode this design exists to fix:
 * a plan the user watches that is never verified, and a verified plan the user
 * never sees. They also pin the rule that made adoption safe: a model step may
 * not claim completion without evidence.
 */

import { describe, expect, it } from 'vitest';
import {
  AgentTaskRuntime,
  InMemoryTaskStateStore,
  RUN_STUCK_MS,
  STEP_CONTRACT_RULES,
  VERIFY_STEP_TITLE,
  evaluateStepContract,
  evidenceKindFor,
  type AgentTaskState,
  type AgentTaskStep,
} from '../agent/task-runtime';

function makeTask(overrides: {
  goal?: string;
  canUseFiles?: boolean;
  now?: () => number;
  emit?: (event: { status: string; title: string }) => void;
} = {}) {
  return AgentTaskRuntime.create({
    goal: overrides.goal ?? 'Write the report file.',
    canWebSearch: false,
    canExecuteCode: false,
    canUseFiles: overrides.canUseFiles ?? true,
    agentMode: true,
    store: new InMemoryTaskStateStore(),
    now: overrides.now,
    emit: overrides.emit,
  });
}

const plan = (...steps: Array<{
  id: string;
  title: string;
  status: 'pending' | 'active' | 'done' | 'blocked';
  dependsOn?: string[];
}>) => steps.map((step) => ({ ...step }));

describe('adopting a model plan', () => {
  it('makes the model plan the plan of record and keeps the gate step', async () => {
    const task = await makeTask();
    const result = await task.adoptPlan(plan(
      { id: 'inspect', title: 'Inspect the data', status: 'active' },
      { id: 'write', title: 'Write the report', status: 'pending' },
    ));

    expect(result.ok).toBe(true);
    expect(result.revision).toBe(1);
    const state = task.snapshot;
    expect(state.planSource).toBe('model');
    expect(state.steps.map((step) => [step.id, step.origin, step.status])).toEqual([
      ['inspect', 'model', 'running'],
      ['write', 'model', 'pending'],
      [state.steps[2]!.id, 'runtime', 'pending'],
    ]);
    expect(state.steps[2]!.title).toBe(VERIFY_STEP_TITLE);
  });

  it('rejects an invalid plan and leaves the previous one untouched', async () => {
    const task = await makeTask();
    await task.adoptPlan(plan({ id: 'a', title: 'Keep me', status: 'active' }));
    const before = task.snapshot;

    const result = await task.adoptPlan([]);

    expect(result.ok).toBe(false);
    expect(task.snapshot.steps.map((step) => step.id)).toEqual(before.steps.map((step) => step.id));
    expect(task.snapshot.planRevision).toBe(before.planRevision);
  });

  it('keeps a step row and its completion when the title is re-worded under the same id', async () => {
    const task = await makeTask();
    await task.adoptPlan(plan({ id: 'a', title: 'Inspect', status: 'active' }));
    await task.recordToolEvidence();
    await task.adoptPlan(plan({ id: 'a', title: 'Inspect (revised)', status: 'done' }));

    const step = task.snapshot.steps.find((entry) => entry.id === 'a')!;
    expect(step.title).toBe('Inspect (revised)');
    expect(step.status).toBe('completed');
    expect(step.evidenceCount).toBe(1);
  });
});

describe('a plan edit cannot hide unfinished work', () => {
  it('fails verification when a started step is removed by a re-plan', async () => {
    const task = await makeTask();
    await task.adoptPlan(plan({ id: 'a', title: 'Started but abandoned', status: 'active' }));
    await task.recordToolEvidence();

    // The re-plan drops the step that was in flight. Removing it must not erase
    // the fact that it never finished.
    await task.adoptPlan(plan({ id: 'b', title: 'A narrower plan', status: 'active' }));
    await task.recordToolEvidence();
    await task.adoptPlan(plan({ id: 'b', title: 'A narrower plan', status: 'done' }));

    const verification = await task.verify('Here is the answer.');
    expect(verification.passed).toBe(false);
    expect(verification.issues.join(' ')).toMatch(/dropped from the plan while unfinished/);
  });

  it('fails verification when an unevidenced claim is removed by a re-plan', async () => {
    const task = await makeTask();
    await task.adoptPlan(plan({ id: 'a', title: 'Claimed done', status: 'done' }));

    await task.adoptPlan(plan({ id: 'b', title: 'Clean plan', status: 'active' }));
    await task.recordToolEvidence();
    await task.adoptPlan(plan({ id: 'b', title: 'Clean plan', status: 'done' }));

    const verification = await task.verify('All done.');
    expect(verification.passed).toBe(false);
    expect(verification.issues.join(' ')).toMatch(/dropped from the plan while unfinished/);
  });

  it('does not penalise dropping a step that had already completed with evidence', async () => {
    const task = await makeTask();
    await task.adoptPlan(plan({ id: 'a', title: 'Finished properly', status: 'active' }));
    await task.recordToolEvidence();
    await task.adoptPlan(plan(
      { id: 'a', title: 'Finished properly', status: 'done' },
      { id: 'b', title: 'Next', status: 'active' },
    ));
    await task.recordToolEvidence();
    await task.adoptPlan(plan({ id: 'b', title: 'Next', status: 'done' }));

    const verification = await task.verify('Here is the answer.');
    expect(verification.issues).toEqual([]);
    expect(verification.passed).toBe(true);
  });

  it('does not penalise superseding the unused bootstrap plan on first adoption', async () => {
    const task = await makeTask({ goal: 'Build the report file.' });
    expect(task.snapshot.steps.some((step) => (step.requires?.length ?? 0) > 0)).toBe(true);

    await task.adoptPlan(plan({ id: 'a', title: 'Own plan', status: 'active' }));
    await task.recordToolEvidence();
    await task.adoptPlan(plan({ id: 'a', title: 'Own plan', status: 'done' }));

    const verification = await task.verify('Here is the answer.');
    expect(verification.issues).toEqual([]);
  });
});

describe('the gate judges a model step on evidence', () => {
  it('rejects a step claimed done with no tool call behind it', async () => {
    const task = await makeTask();
    await task.adoptPlan(plan({ id: 'a', title: 'Do the thing', status: 'done' }));

    const verification = await task.verify('All done.');

    expect(verification.passed).toBe(false);
    expect(verification.issues.join(' ')).toMatch(/claimed done with no evidence/);
  });

  it('accepts a completed step with a tool call behind it', async () => {
    const task = await makeTask();
    await task.adoptPlan(plan({ id: 'a', title: 'Do the thing', status: 'active' }));
    await task.recordToolEvidence();
    await task.adoptPlan(plan({ id: 'a', title: 'Do the thing', status: 'done' }));

    const verification = await task.verify('All done.');

    expect(verification.issues).toEqual([]);
    expect(verification.passed).toBe(true);
  });

  it('rejects a step the plan never finished', async () => {
    const task = await makeTask();
    await task.adoptPlan(plan(
      { id: 'a', title: 'Started', status: 'active' },
      { id: 'b', title: 'Never reached', status: 'pending' },
    ));

    const verification = await task.verify('Partial answer.');

    expect(verification.passed).toBe(false);
    expect(verification.issues.join(' ')).toMatch(/never completed/);
  });

  it('reports a skipped step as a warning, not a silent drop', async () => {
    const task = await makeTask();
    await task.adoptPlan(plan({ id: 'a', title: 'Not needed', status: 'active' }));
    await task.skipStep('a', 'The input was already in the answer.');

    const verification = await task.verify('Here it is.');

    expect(verification.passed).toBe(true);
    expect(verification.warnings?.join(' ')).toMatch(/was skipped: The input was already/);
  });
});

describe('a plan the model never started', () => {
  it('is reported as skipped, not failed, when the run produced evidenced work', async () => {
    const task = await makeTask();
    await task.adoptPlan(plan(
      { id: 'hero', title: 'Build the hero', status: 'pending' },
      { id: 'footer', title: 'Build the footer', status: 'pending' },
    ));

    // The model wrote the artifact without ever activating a step, so the
    // evidence is real but no step owned it.
    await task.recordToolEvidence();

    const verification = await task.verify('Here is the page.');

    expect(verification.issues).toEqual([]);
    expect(verification.passed).toBe(true);
    expect(verification.warnings?.join(' ')).toMatch(/Build the hero.*without starting this step/);
  });

  it('still fails when no work happened behind it', async () => {
    const task = await makeTask();
    await task.adoptPlan(plan(
      { id: 'hero', title: 'Build the hero', status: 'pending' },
    ));

    const verification = await task.verify('Here you go.');

    expect(verification.passed).toBe(false);
    expect(verification.issues.join(' ')).toMatch(/Build the hero.*was never completed/);
  });

  it('does not cover a plan whose step had already started', async () => {
    const task = await makeTask();
    await task.adoptPlan(plan(
      { id: 'hero', title: 'Build the hero', status: 'active' },
      { id: 'footer', title: 'Build the footer', status: 'pending' },
    ));
    await task.recordToolEvidence();

    const verification = await task.verify('Here is the page.');

    expect(verification.passed).toBe(false);
    expect(verification.issues.join(' ')).toMatch(/Build the footer.*was never completed/);
  });
});

describe('resume points', () => {
  it('records the turn, the completed calls and the plan revision', async () => {
    const task = await makeTask();
    await task.adoptPlan(plan({ id: 'a', title: 'A', status: 'active' }));

    const checkpoint = task.checkpoint('run-1', 4, [
      { signature: 'read_file:{"path":"a"}', toolName: 'read_file', output: 'x', isError: false },
    ]);

    expect(checkpoint.turn).toBe(4);
    expect(checkpoint.planRevision).toBe(1);
    // Keyed by run id, not task id, so the resume path can find it.
    expect(checkpoint.runId).toBe('run-1');
    expect(checkpoint.runId).not.toBe(task.id);
    expect(checkpoint.invocations).toHaveLength(1);
  });

  it('bounds the ledger and the output it carries', async () => {
    const task = await makeTask();
    const many = Array.from({ length: 80 }, (_, index) => ({
      signature: `call-${index}`,
      toolName: 'read_file',
      output: 'x'.repeat(10_000),
      isError: false,
    }));

    const checkpoint = task.checkpoint('run-9', 9, many);

    expect(checkpoint.invocations).toHaveLength(50);
    expect(checkpoint.invocations[0]!.output.length).toBe(4000);
  });
});

describe('stuck detection', () => {
  it('reports a run that has not moved, once, and only after the ceiling', async () => {
    let now = 1_000;
    const events: Array<{ status: string; title: string }> = [];
    const task = await makeTask({ now: () => now, emit: (event) => events.push(event) });
    await task.start();

    expect(await task.markStalled('stalled', RUN_STUCK_MS)).toBe(false);

    now += RUN_STUCK_MS + 1;
    expect(await task.markStalled('stalled', RUN_STUCK_MS)).toBe(true);
    expect(await task.markStalled('stalled', RUN_STUCK_MS)).toBe(false);

    expect(events.filter((event) => event.status === 'stalled')).toHaveLength(1);
  });

  it('does not report a task that has already finished', async () => {
    let now = 1_000;
    const task = await makeTask({ now: () => now });
    await task.cancel('Stopped by user.');

    now += RUN_STUCK_MS * 2;
    expect(await task.markStalled('stalled', RUN_STUCK_MS)).toBe(false);
  });
});

describe('resumed runs report honest progress', () => {
  it('carries turns spent before the resume into the budget advice', async () => {
    const { runAgent } = await import('../agent/runner');
    const { DEFAULT_PARAMETERS } = await import('../constants/default-parameters');
    const turnPayloads: string[] = [];
    let turn = 0;
    const controller = new AbortController();

    const result = await runAgent({
      provider: 'openai',
      model: 'test-model',
      parameters: { ...DEFAULT_PARAMETERS },
      messages: [{ role: 'user', content: [{ type: 'text', text: 'continue the task' }] }],
      tools: [{
        definition: {
          name: 'echo',
          description: 'echo',
          parameters: { type: 'object', properties: {} },
          requiresApproval: false,
        },
        execute: async (call) => ({ toolCallId: call.id, output: 'ok', isError: false }),
      }],
      context: { conversationId: 'resume-budget', signal: controller.signal, emit: () => undefined },
      maxIterations: 4,
      nativeTools: true,
      // Two turns were already spent before this loop started.
      initialTurn: 2,
      adapter: {
        providerId: 'openai',
        async validateKey() { return true; },
        async *stream(_key, request) {
          turnPayloads.push(JSON.stringify(request.messages));
          turn += 1;
          if (turn === 1) {
            yield { type: 'tool_call' as const, toolCall: { id: 'c1', toolName: 'echo', arguments: {} } };
            yield { type: 'message_end' as const, finishReason: 'tool_calls' as const };
            return;
          }
          yield { type: 'delta_text' as const, content: 'done' };
          yield { type: 'message_end' as const, finishReason: 'stop' as const };
        },
      },
      signal: controller.signal,
      resolveApiKey: async () => 'test-key',
    });

    expect(result.text).toContain('done');
    expect(turnPayloads[1]).toContain('three quarters of the step budget is used');
  });
});

describe('unknown tool guidance', () => {
  it('names the closest available tools instead of only refusing', async () => {
    const { unknownToolMessage } = await import('../agent/runner');
    const message = unknownToolMessage('reed_file', [
      { definition: { name: 'read_file', description: '', parameters: { type: 'object', properties: {} }, requiresApproval: false }, execute: async () => ({ toolCallId: 'x', output: '', isError: false }) },
      { definition: { name: 'write_file', description: '', parameters: { type: 'object', properties: {} }, requiresApproval: false }, execute: async () => ({ toolCallId: 'x', output: '', isError: false }) },
    ]);

    expect(message).toContain('Nothing was executed');
    expect(message).toContain('Closest available tools: read_file');
    expect(message).toContain('Available tools: read_file, write_file');
  });
});

describe('legacy task state', () => {
  it('normalises a task persisted before plan revisions existed', async () => {
    const legacy = {
      id: 'task-legacy',
      conversationId: null,
      goal: 'Old goal',
      status: 'running',
      steps: [
        {
          id: 'understand',
          title: 'Understand the request',
          detail: '',
          status: 'running',
          startedAt: null,
          finishedAt: null,
          result: null,
          error: null,
        },
      ],
      createdAt: 1,
      updatedAt: 1,
      checkpoint: 3,
      error: null,
      verification: null,
      toolCalls: 0,
      failedToolCalls: 0,
      lastToolCallFailed: false,
      completedCalls: [],
    } as unknown as AgentTaskState;

    const store = new InMemoryTaskStateStore();
    await store.save(legacy);
    const task = await AgentTaskRuntime.resume('task-legacy', {
      goal: 'Old goal',
      store,
      agentMode: true,
    });

    const state = task!.snapshot;
    expect(state.planRevision).toBe(0);
    expect(state.planSource).toBe('bootstrap');
    expect(state.retiredSteps).toEqual([]);
    expect(state.steps[0]!.origin).toBe('bootstrap');
    expect(state.steps[0]!.evidenceCount).toBe(0);
    // Evidence was added after this shape was persisted.
    expect(state.evidence).toEqual([]);
  });
});

describe('the completion contract', () => {
  const step = (patch: Partial<AgentTaskStep> = {}): AgentTaskStep => ({
    id: 's',
    title: 'A step',
    detail: '',
    status: 'pending',
    origin: 'model',
    startedAt: null,
    finishedAt: null,
    result: null,
    error: null,
    evidenceCount: 0,
    ...patch,
  });
  const ruleIds = (patch: Partial<AgentTaskStep>) =>
    evaluateStepContract(step(patch)).map((finding) => finding.rule);

  it('is a table, so a new failure shape is a rule rather than another branch', () => {
    expect(STEP_CONTRACT_RULES.map((rule) => rule.id)).toEqual([
      'required-failed',
      'required-not-run',
      'model-failed',
      'model-not-closed',
      'model-unsupported-claim',
      'model-closed-at-end',
      'model-dependency-unmet',
      'model-skipped',
    ]);
  });

  it('judges a step by its origin, its status and its evidence', () => {
    expect(ruleIds({ origin: 'bootstrap', status: 'failed', requires: ['files'] })).toEqual(['required-failed']);
    expect(ruleIds({ origin: 'bootstrap', status: 'pending', requires: ['files'] })).toEqual(['required-not-run']);
    // A skipped requirement was not required for this run.
    expect(ruleIds({ origin: 'bootstrap', status: 'skipped', requires: ['files'] })).toEqual([]);
    expect(ruleIds({ origin: 'bootstrap', status: 'completed' })).toEqual([]);

    expect(ruleIds({ status: 'failed' })).toEqual(['model-failed']);
    expect(ruleIds({ status: 'pending' })).toEqual(['model-not-closed']);
    expect(ruleIds({ status: 'running' })).toEqual(['model-not-closed']);
    expect(ruleIds({ status: 'completed' })).toEqual(['model-unsupported-claim']);
    // A result is a claim the model made about the step, which stands in for a
    // tool call it could not make (a step of pure analysis).
    expect(ruleIds({ status: 'completed', result: 'Checked by hand.' })).toEqual([]);
    expect(ruleIds({ status: 'completed', evidenceCount: 2 })).toEqual([]);
  });

  it('reports a skipped step as a warning, never as a passing step', () => {
    const findings = evaluateStepContract(step({ status: 'skipped', error: 'Already answered.' }));
    expect(findings).toEqual([{
      rule: 'model-skipped',
      severity: 'warning',
      message: 'Plan step "A step" was skipped: Already answered.',
    }]);
  });

  it('rejects a plan update as work evidence in the runtime, not at each call site', async () => {
    const task = await makeTask();
    await task.adoptPlan(plan({ id: 'a', title: 'A', status: 'active' }));

    expect(await task.recordToolEvidence({ toolName: 'update_plan' })).toBe(false);

    const verification = await task.verify('Done anyway.');
    expect(verification.passed).toBe(false);
    expect(verification.issues.join(' ')).toMatch(/A.*was never completed/);
  });

  it('attributes evidence to the step that was open, with what the call did', async () => {
    const task = await makeTask();
    await task.adoptPlan(plan({ id: 'inspect', title: 'Inspect', status: 'active' }));
    await task.recordToolEvidence({ toolName: 'read_file' });
    await task.adoptPlan(plan(
      { id: 'inspect', title: 'Inspect', status: 'done' },
      { id: 'write', title: 'Write', status: 'active' },
    ));
    await task.recordToolEvidence({ toolName: 'write_file' });
    await task.adoptPlan(plan(
      { id: 'inspect', title: 'Inspect', status: 'done' },
      { id: 'write', title: 'Write', status: 'done' },
    ));

    expect(task.evidenceLedger.map((entry) => [entry.stepId, entry.kind])).toEqual([
      ['inspect', 'read'],
      ['write', 'write'],
    ]);
    expect((await task.verify('Done.')).passed).toBe(true);
  });

  it('keeps the evidence ledger bounded on a long run', async () => {
    const task = await makeTask();
    for (let index = 0; index < 80; index += 1) {
      await task.recordToolEvidence({ toolName: 'read_file' });
    }
    expect(task.evidenceLedger).toHaveLength(64);
  });

  it('fails a step reported completed before its dependency completed', async () => {
    const task = await makeTask();
    await task.adoptPlan(plan(
      { id: 'research', title: 'Research', status: 'active' },
      { id: 'write', title: 'Write', status: 'pending', dependsOn: ['research'] },
    ));
    await task.recordToolEvidence({ toolName: 'web_search' });
    // The model claims the dependent step done while research is still open.
    await task.adoptPlan(plan(
      { id: 'research', title: 'Research', status: 'active' },
      { id: 'write', title: 'Write', status: 'done', dependsOn: ['research'] },
    ));

    const verification = await task.verify('Written.');
    expect(verification.passed).toBe(false);
    expect(verification.issues.join(' ')).toMatch(/depends on research, which had not completed/);
  });

  it('does not start a step before its dependency completed', async () => {
    const task = await makeTask();
    await task.adoptPlan(plan(
      { id: 'research', title: 'Research', status: 'pending' },
      { id: 'write', title: 'Write', status: 'pending', dependsOn: ['research'] },
    ));

    await task.beginStep('write');
    expect(task.snapshot.steps.find((step) => step.id === 'write')!.status).toBe('pending');

    // The ready step is the dependency, not the first row by position.
    await task.start();
    expect(task.snapshot.steps.find((step) => step.id === 'research')!.status).toBe('running');
  });

  it('classifies evidence by what the tool does', () => {
    expect(evidenceKindFor('write_file')).toBe('write');
    expect(evidenceKindFor('apply_patch')).toBe('write');
    expect(evidenceKindFor('run_terminal')).toBe('execute');
    expect(evidenceKindFor('read_url')).toBe('web');
    expect(evidenceKindFor('read_file')).toBe('read');
    expect(evidenceKindFor('some_plugin')).toBe('other');
  });

  it('reports a step the gate reconciled at run end from the ledger', async () => {
    const task = await makeTask();
    await task.adoptPlan(plan({ id: 'build', title: 'Build', status: 'active' }));
    await task.recordToolEvidence({ toolName: 'write_file' });
    await task.recordToolEvidence({ toolName: 'run_terminal' });
    // The model stops without marking the step done.
    const verification = await task.verify('Built.');
    expect(verification.passed).toBe(true);
    expect(verification.warnings?.join(' ')).toMatch(/Build.*closed at run end from 2 recorded tool call\(s\)/);
  });
});
