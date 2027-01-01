import { describe, expect, it } from 'vitest';
import {
  DECISION_THRESHOLDS,
  decideMissionIntent,
  extractSignals,
  fingerprintIntent,
  intentEligibilityGate,
  intentSignalsSchema,
  matchMission,
  routeMissionIntent,
  type IntentContext,
  type MissionSummary,
} from '../intelligence-os/intent';
import { createStepClock } from '../intelligence-os/util';

function context(text: string, missions: MissionSummary[] = []): IntentContext {
  return {
    tenantId: 'tenant-a',
    userId: 'tenant-a',
    conversationId: 'conv-1',
    messageId: 'msg-1',
    text,
    recentTurns: [],
    missions,
    hasDurableHost: true,
  };
}

const mission: MissionSummary = {
  missionId: 'msn_1',
  title: 'Launch the analytics product',
  desiredOutcome: 'A launched analytics product with docs and a verified release',
  status: 'running',
  lastInteractionAt: 1,
};

describe('mission intent router', () => {
  it('keeps ordinary questions and explanations in conversation', () => {
    for (const text of [
      'Explain how Redis works.',
      'What is the difference between React and Vue?',
      'Show me how to solve this equation.',
      'Give me a quick code example.',
      'Review this single small function.',
    ]) {
      const decision = decideMissionIntent(context(text));
      expect(decision.decision, text).toBe('respond');
      expect(decision.persistence).toBe('none');
    }
  });

  it('keeps brainstorming and one-off edits bounded', () => {
    expect(decideMissionIntent(context('Brainstorm some ideas for my project.')).decision).toBe('respond');
    expect(decideMissionIntent(context('Rename this variable in this function and fix the typo.')).decision).toBe('execute_inline');
  });

  it('creates a mission for a persistent multi-objective outcome', () => {
    const decision = decideMissionIntent(
      context(
        'Build a complete application with authentication, a database and deployment. Then test every flow, verify it works, and produce a release.',
      ),
    );
    expect(decision.decision).toBe('create_mission');
    expect(decision.signals.objectiveComplexity).toBeGreaterThan(0.4);
    expect(decision.confidence).toBeGreaterThanOrEqual(DECISION_THRESHOLDS.mission);
    expect(decision.authorization.requiredApprovals).toContain('production_deploy');
    expect(decision.nextAction).toContain('compile a mission draft');
  });

  it('creates a mission for continuous monitoring', () => {
    const decision = decideMissionIntent(context('Continuously monitor this project and address regressions in the background.'));
    expect(decision.decision).toBe('create_mission');
    expect(decision.signals.persistenceNeed).toBe(1);
  });

  it('continues an existing mission on a follow-up, not on an unrelated request', () => {
    const followUp = decideMissionIntent(
      context('Continue that and do the next step for the analytics release.', [mission]),
    );
    expect(followUp.decision).toBe('continue_mission');
    expect(followUp.missionId).toBe('msn_1');

    const unrelated = decideMissionIntent(context('Explain how Postgres indexes work.', [mission]));
    expect(unrelated.decision).toBe('respond');
    expect(unrelated.missionId).toBeNull();
  });

  it('routes mission control verbs to mission control', () => {
    const paused = decideMissionIntent(context('Pause the mission, I need to stop the agents.', [mission]));
    expect(paused.decision).toBe('mission_control');
    expect(paused.missionControl).toBe('pause');
    const status = decideMissionIntent(context('What is the status of the mission?', [mission]));
    expect(status.decision).toBe('mission_control');
    expect(status.missionControl).toBe('inspect');
  });

  it('asks for a deliverable instead of inventing one', () => {
    const decision = decideMissionIntent(context('Build me something for the project whatever fits.'));
    expect(decision.decision).toBe('clarify');
    expect(decision.clarification?.missing.length).toBeGreaterThan(0);
  });

  it('asks for scope before an irreversible effect', () => {
    const decision = decideMissionIntent(context('Delete the production database permanently, whatever is in it.'));
    expect(decision.decision).toBe('clarify');
    expect(decision.authorization.maxEffect).toBe('non_idempotent_write');
    expect(decision.authorization.requiredApprovals).toContain('destructive_change');
  });

  it('produces the same fingerprint for a retried message', () => {
    const first = fingerprintIntent(context('Build the launch plan and release it.'));
    const second = fingerprintIntent(context('  Build the launch plan and release it.  '));
    expect(first).toBe(second);
  });

  it('validates its own decision schema and signal ranges', () => {
    const decision = decideMissionIntent(context('Build a complete application with authentication and a database.'));
    expect(intentSignalsSchema.safeParse(decision.signals).success).toBe(true);
    for (const value of Object.values(decision.signals)) {
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThanOrEqual(1);
    }
    expect(Object.values(DECISION_THRESHOLDS)).toContain(DECISION_THRESHOLDS.mission);
  });

  it('uses a cheap gate and does not treat multi-technology talk as a mission', () => {
    expect(intentEligibilityGate('What is the difference between React and Vue, and which is faster?')).toBe(false);
    expect(extractSignals('Explain how Redis works.').objectiveComplexity).toBeLessThan(0.3);
    const decision = decideMissionIntent(context('Tell me about React, Vue and Svelte and their trade-offs.'));
    expect(decision.decision).not.toBe('create_mission');
  });

  it('matches only a sufficiently similar mission', () => {
    expect(matchMission('continue the analytics release next step', [mission])?.mission.missionId).toBe('msn_1');
    expect(matchMission('write a poem about the sea', [mission])).toBeNull();
  });

  it('falls back to the deterministic decision when the classifier fails', async () => {
    const ports = createStepClock();
    const buildText = 'Build a complete application with authentication, a database and deployment. Then test every flow and verify it works. Finally produce a release.';
    const failing = await routeMissionIntent(context(buildText), {
      ports,
      classifier: { classify: async () => { throw new Error('provider down'); } },
    });
    expect(failing.decision).toBe('create_mission');
    expect(failing.source).toBe('deterministic');

    const invalid = await routeMissionIntent(context(buildText), {
      ports,
      classifier: { classify: async () => ({ decision: 'create_mission', confidence: 'high' }) },
    });
    expect(invalid.source).toBe('deterministic');
  });

  it('accepts a valid, more confident model decision as hybrid', async () => {
    const ports = createStepClock();
    const buildText = 'Build a complete application with authentication, a database and deployment. Then test every flow and verify it works. Finally produce a release.';
    const deterministic = decideMissionIntent(context(buildText));
    const routed = await routeMissionIntent(context(buildText), {
      ports,
      classifier: {
        classify: async () => ({
          ...deterministic,
          confidence: 0.99,
          reasons: ['model confirmed a multi-objective deliverable'],
          source: 'model',
        }),
      },
    });
    expect(routed.source).toBe('hybrid');
    expect(routed.confidence).toBe(0.99);
    expect(routed.fingerprint).toBe(deterministic.fingerprint);
  });
});
