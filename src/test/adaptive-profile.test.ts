import { describe, expect, it } from 'vitest';
import { classifyAdaptiveTask, selectAdaptiveProfile } from '../profiles/adaptive';
import { builtinProfile } from '../profiles/builtin';

describe('adaptive profile strategy', () => {
  it('classifies prompts deterministically without external model calls', () => {
    expect(
      classifyAdaptiveTask({ prompt: 'Find where handleSend is defined in src/components/chat/ChatView.tsx' }).category,
    ).toBe('explore');

    expect(
      classifyAdaptiveTask({ prompt: 'Create a step-by-step migration plan for the profile store' }).category,
    ).toBe('plan');

    expect(
      classifyAdaptiveTask({ prompt: 'Implement the dark toolbar drawer and wire it into Header.tsx', sandboxEnabled: true }).category,
    ).toBe('implement');

    expect(
      classifyAdaptiveTask({ prompt: 'Audit authentication and token storage for XSS or CSRF vulnerabilities' }).category,
    ).toBe('security');

    expect(
      classifyAdaptiveTask({ prompt: 'Code review this diff and report any regressions' }).category,
    ).toBe('review');

    expect(
      classifyAdaptiveTask({ prompt: 'What is the capital of Japan?' }).category,
    ).toBe('qa');
  });

  it('degrades workspace-write profiles cleanly when sandbox is disabled', () => {
    const result = selectAdaptiveProfile({
      signals: {
        prompt: 'Implement a new Workspace panel component and edit ChatView.tsx',
        mode: 'agent',
        sandboxEnabled: false,
      },
    });

    expect(result.effective.authority).toBe('read_only');
    expect(result.profile.id).toBe('plan');
    expect(result.decision.degradedCapabilities.length).toBeGreaterThan(0);
    expect(result.decision.constrainedBy.some((line) => /sandbox|read-only/i.test(line))).toBe(true);
  });

  it('uses hysteresis to avoid profile thrashing on low-confidence follow-ups while allowing stage progressions', () => {
    const first = selectAdaptiveProfile({
      signals: {
        prompt: 'Find where session events are saved in src/session/log.ts',
        sandboxEnabled: true,
      },
      now: 1000,
    });
    expect(first.profile.id).toBe('explore');

    const vagueFollowUp = selectAdaptiveProfile({
      signals: {
        prompt:
          'Okay thanks for the previous summary. Could you elaborate a little bit more on how these pieces relate to each other and what else might matter here overall for understanding the whole picture?',
        sandboxEnabled: true,
      },
      previousDecision: first.decision,
      now: 2000,
    });
    expect(vagueFollowUp.decision.confidence).toBeLessThan(0.65);
    expect(vagueFollowUp.profile.id).toBe('explore');
    expect(vagueFollowUp.decision.switchedFromPrevious).toBe(false);

    const buildProgression = selectAdaptiveProfile({
      signals: {
        prompt: 'Implement the fix in src/session/log.ts now',
        sandboxEnabled: true,
      },
      previousDecision: first.decision,
      now: 3000,
    });
    expect(buildProgression.profile.id).toBe('build');
    expect(buildProgression.decision.switchedFromPrevious).toBe(true);
  });

  it('respects manual overrides while still clamping authority to session policy', () => {
    const build = builtinProfile('build')!;
    const result = selectAdaptiveProfile({
      signals: {
        prompt: 'Just explain how routing works',
        sandboxEnabled: true,
      },
      manualOverrideProfile: build,
      policy: { maxAuthority: 'read_only' },
    });

    expect(result.decision.mode).toBe('manual');
    expect(result.decision.overrideActive).toBe(true);
    expect(result.profile.id).toBe('build');
    expect(result.effective.authority).toBe('read_only');
  });
});
