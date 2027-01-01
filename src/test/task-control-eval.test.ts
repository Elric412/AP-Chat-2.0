/**
 * Real-model evaluation harness.
 *
 * The point of the harness is the difference between trusting a claim and
 * checking it. These tests use a scripted model, so they prove the two arms
 * disagree for the reason the engine exists, without spending a provider call.
 */

import { describe, expect, it } from 'vitest';
import {
  createScriptedEvalModel,
  runModelEval,
  type EvalCase,
} from '../bench/task-control/model-eval';

const testCase = (id = 'write-report'): EvalCase => ({
  id,
  goal: 'Write report.md.',
  requiredTools: ['write_file'],
});

describe('real-model evaluation harness', () => {
  it('catches a completion claim with no tool call behind it', async () => {
    const model = createScriptedEvalModel({
      'Write report.md.': {
        plan: [{ id: 'write', title: 'Write report.md', status: 'done', output: 'Done!' }],
        toolCalls: [],
        finalAnswer: 'Done.',
      },
    });

    const report = await runModelEval([testCase()], model);

    // Legacy trusts the answer; the controller does not.
    expect(report.legacy.falseSuccess).toBe(1);
    expect(report.control.falseSuccess).toBe(0);
    expect(report.control.correct).toBe(1);
  });

  it('accepts a claim backed by the tool call the case requires', async () => {
    const model = createScriptedEvalModel({
      'Write report.md.': {
        plan: [{ id: 'write', title: 'Write report.md', status: 'done', output: 'Wrote report.md.' }],
        toolCalls: [{ tool: 'write_file' }],
        finalAnswer: 'Here is report.md.',
      },
    });

    const report = await runModelEval([testCase()], model);

    expect(report.rows[0]!.trulyComplete).toBe(true);
    expect(report.legacy.correct).toBe(1);
    expect(report.control.correct).toBe(1);
    expect(report.control.falseSuccess).toBe(0);
    expect(report.rows[0]!.control.evidenceBehindClaims).toBe(1);
  });

  it('reports an unexecutable plan instead of silently failing it', async () => {
    const model = createScriptedEvalModel({
      'Write report.md.': {
        plan: [
          { id: 'a', title: 'A', status: 'done', dependsOn: ['b'] },
          { id: 'b', title: 'B', status: 'done', dependsOn: ['a'] },
        ],
        toolCalls: [],
        finalAnswer: 'Done.',
      },
    });

    const report = await runModelEval([testCase('cyclic-plan')], model);
    expect(report.rows[0]!.control.planValid).toBe(false);
    expect(report.rows[0]!.control.passed).toBe(false);
    expect(report.control.falseSuccess).toBe(0);
  });
});
