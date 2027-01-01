import { describe, expect, it } from 'vitest';
import { AntiLoopDetector, outputSignature } from '../agent/anti-loop';
import { ExecutionBudget } from '../agent/execution-budget';

const sameOutput = outputSignature('the same result');

describe('anti-loop detection', () => {
  it('reuses an unchanged repeated read instead of running it again', () => {
    const detector = new AntiLoopDetector();
    const args = { path: 'src/a.ts' };
    detector.record({ toolName: 'read_file', args, success: true, outputSignature: sameOutput });
    // A second identical observation proves the answer is stable; only then is
    // reusing it safe (the file may legitimately have changed after one read).
    expect(detector.check({
      toolName: 'read_file', args, effect: 'read_only', repeatable: true,
    }).intervention).toBe('allow');
    detector.record({ toolName: 'read_file', args, success: true, outputSignature: sameOutput });

    const decision = detector.check({
      toolName: 'read_file', args, effect: 'read_only', repeatable: true,
    });

    expect(decision.intervention).toBe('reuse');
    expect(decision.kind).toBe('exact_repetition');
  });

  it('does not treat legitimate iterative reads as a loop', () => {
    const detector = new AntiLoopDetector();
    for (let index = 0; index < 8; index += 1) {
      const args = { path: `src/file-${index}.ts` };
      detector.record({
        toolName: 'read_file',
        args,
        success: true,
        outputSignature: outputSignature(`distinct content ${index}`),
      });
      const decision = detector.check({
        toolName: 'read_file', args, effect: 'read_only', repeatable: true,
      });
      expect(decision.intervention).toBe('allow');
    }
  });

  it('warns on the second identical write and blocks before it becomes a loop', () => {
    const detector = new AntiLoopDetector();
    const args = { path: 'out.txt', content: 'hello' };
    const check = () => detector.check({ toolName: 'write_file', args, effect: 'write' });

    detector.record({ toolName: 'write_file', args, success: true, outputSignature: sameOutput });
    expect(check().intervention).toBe('warn');

    detector.record({ toolName: 'write_file', args, success: true, outputSignature: sameOutput });
    detector.record({ toolName: 'write_file', args, success: true, outputSignature: sameOutput });
    expect(check().intervention).toBe('block');
    expect(check().kind).toBe('exact_repetition');
  });

  it('detects reworded attempts as semantic repetition only without progress', () => {
    const detector = new AntiLoopDetector();
    const variants = [
      { query: 'weather paris today' },
      { query: 'today weather paris' },
      { query: 'paris today weather' },
    ];
    for (const args of variants) {
      detector.record({
        toolName: 'web_search',
        args,
        success: true,
        outputSignature: sameOutput,
      });
    }

    const decision = detector.check({
      toolName: 'web_search',
      args: { query: 'paris weather today' },
      effect: 'read_only',
      repeatable: true,
    });

    expect(decision.intervention).toBe('warn');
    expect(decision.kind).toBe('semantic_repetition');
  });

  it('escalates a failure loop to termination after five identical errors', () => {
    const detector = new AntiLoopDetector();
    const args = { path: 'missing-3.txt' };
    for (let attempt = 0; attempt < 3; attempt += 1) {
      detector.record({
        toolName: 'edit_file',
        args: { path: `missing-${attempt}.txt` },
        success: false,
        errorSignature: 'ENOENT: no such file "missing.txt"',
      });
    }
    const warned = detector.check({ toolName: 'edit_file', args, effect: 'write' });
    expect(warned.intervention).toBe('warn');
    expect(warned.kind).toBe('failure_loop');

    detector.record({ toolName: 'edit_file', args: { path: 'missing-4.txt' }, success: false, errorSignature: 'ENOENT: no such file "missing.txt"' });
    detector.record({ toolName: 'edit_file', args: { path: 'missing-5.txt' }, success: false, errorSignature: 'ENOENT: no such file "missing.txt"' });
    const terminated = detector.check({ toolName: 'edit_file', args, effect: 'write' });
    expect(terminated.intervention).toBe('terminate');
  });

  it('detects a plan oscillating between two revisions', () => {
    const detector = new AntiLoopDetector();
    expect(detector.observePlan('plan-a')).toBeNull();
    expect(detector.observePlan('plan-b')).toBeNull();
    expect(detector.observePlan('plan-a')).toBeNull();
    const decision = detector.observePlan('plan-b');
    expect(decision?.kind).toBe('planning_loop');
    expect(decision?.intervention).toBe('request_replan');
  });

  it('detects repeated tool discovery', () => {
    const detector = new AntiLoopDetector();
    const args = { query: 'pdf extraction' };
    detector.record({ toolName: 'discover_tools', args, success: true });
    expect(detector.check({ toolName: 'discover_tools', args, effect: 'read_only', repeatable: true }).intervention).toBe('warn');

    detector.record({ toolName: 'discover_tools', args, success: true });
    expect(detector.check({ toolName: 'discover_tools', args, effect: 'read_only', repeatable: true }).intervention).toBe('block');
  });

  it('stops re-validating the same malformed payload', () => {
    const detector = new AntiLoopDetector();
    const args = { path: 42 };
    expect(detector.checkInvalid('write_file', args).blocked).toBe(false);
    detector.recordInvalid('write_file', args, 'path must be a string');
    expect(detector.checkInvalid('write_file', args).blocked).toBe(false);
    detector.recordInvalid('write_file', args, 'path must be a string');
    const blocked = detector.checkInvalid('write_file', args);
    expect(blocked.blocked).toBe(true);
    expect(blocked.lastError).toContain('string');
  });

  it('reports what it detected for observability', () => {
    const detector = new AntiLoopDetector();
    const args = { path: 'a.ts' };
    detector.record({ toolName: 'read_file', args, success: true, outputSignature: sameOutput });
    detector.record({ toolName: 'read_file', args, success: true, outputSignature: sameOutput });
    detector.check({ toolName: 'read_file', args, effect: 'read_only', repeatable: true });

    const telemetry = detector.telemetry();
    expect(telemetry.repetitionsDetected).toBeGreaterThan(0);
    expect(telemetry.suppressedCalls).toBe(1);
    expect(telemetry.byKind.exact_repetition).toBeGreaterThan(0);
  });
});

describe('adaptive execution budget', () => {
  it('keeps the caller-configured caps as the starting allowance', () => {
    const budget = new ExecutionBudget({ mode: 'agent', configured: { maxIterations: 60, maxToolCalls: 200 } });
    expect(budget.limits()).toEqual({ maxIterations: 60, maxToolCalls: 200 });
    expect(budget.hardLimits().maxIterations).toBeGreaterThanOrEqual(60);
  });

  it('widens a complex task default without exceeding the hard ceiling', () => {
    const graph = new ExecutionBudget({ mode: 'agent', strategy: 'graph' });
    const direct = new ExecutionBudget({ mode: 'agent', strategy: 'direct' });
    expect(graph.limits().maxIterations).toBeGreaterThan(direct.limits().maxIterations);
    expect(graph.limits().maxIterations).toBeLessThanOrEqual(graph.hardLimits().maxIterations);
  });

  it('never expands a failing run', () => {
    const budget = new ExecutionBudget({ mode: 'agent', configured: { maxIterations: 4, maxToolCalls: 8 } });
    budget.spendIteration();
    budget.spendToolCall();
    expect(budget.observeTurn({ successes: 0, failures: 2, newInformation: false })).toBeNull();
    expect(budget.observeTurn({ successes: 0, failures: 2, newInformation: false })).toBeNull();
    expect(budget.limits().maxIterations).toBe(4);
  });

  it('does not expand before the allowance is actually tight', () => {
    const budget = new ExecutionBudget({ mode: 'agent', configured: { maxIterations: 10, maxToolCalls: 40 } });
    budget.spendIteration();
    budget.spendToolCall();
    expect(budget.observeTurn({ successes: 1, failures: 0, newInformation: true })).toBeNull();
  });

  it('expands a productive run inside the hard ceiling and records why', () => {
    const budget = new ExecutionBudget({ mode: 'agent', configured: { maxIterations: 4, maxToolCalls: 8 } });
    for (let turn = 0; turn < 3; turn += 1) {
      budget.spendIteration();
      budget.spendToolCall();
      budget.observeTurn({ successes: 1, failures: 0, newInformation: true });
    }
    const afterThree = budget.limits();
    expect(afterThree.maxIterations).toBeGreaterThan(4);
    expect(afterThree.maxIterations).toBeLessThanOrEqual(budget.hardLimits().maxIterations);
    expect(budget.telemetry().expansions).toHaveLength(1);
    expect(budget.telemetry().expansions[0]?.reason).toContain('progress');
  });

  it('stops expanding after the configured number of rounds', () => {
    const budget = new ExecutionBudget({ mode: 'agent', configured: { maxIterations: 2, maxToolCalls: 4 }, maxExpansions: 1 });
    for (let turn = 0; turn < 9; turn += 1) {
      budget.spendIteration();
      budget.spendToolCall();
      budget.observeTurn({ successes: 1, failures: 0, newInformation: true });
    }
    expect(budget.telemetry().expansions).toHaveLength(1);
    expect(budget.limits().maxIterations).toBeLessThanOrEqual(budget.hardLimits().maxIterations);
  });

  it('respects a provider tool limit', () => {
    const budget = new ExecutionBudget({
      mode: 'agent',
      configured: { maxIterations: 10, maxToolCalls: 20 },
      providerToolLimit: 30,
    });
    expect(budget.hardLimits().maxToolCalls).toBeLessThanOrEqual(30);
  });

  it('does not adapt chat, so a conversation cannot silently grow into a run', () => {
    const budget = new ExecutionBudget({ mode: 'chat', configured: { maxIterations: 3, maxToolCalls: 6 } });
    for (let turn = 0; turn < 6; turn += 1) {
      budget.spendIteration();
      budget.spendToolCall();
      budget.observeTurn({ successes: 1, failures: 0, newInformation: true });
    }
    expect(budget.limits()).toEqual({ maxIterations: 3, maxToolCalls: 6 });
  });
});
