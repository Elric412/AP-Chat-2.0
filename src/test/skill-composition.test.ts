import { describe, it, expect } from 'vitest';
import {
  DEFAULT_MAX_COMPOSED_SKILLS,
  SKILL_PRECEDENCE_MODEL,
  composeSkills,
  describeSkillComposition,
  renderSkillCompositionDirectives,
  selectSkillResourcesForLoad,
  type ComposableSkill,
} from '../engine/skill-composer';
import { SkillRouter } from '../swarm/routing/skill-router';
import { buildSystemPrompt } from '../swarm/orchestrator';
import type { Skill } from '../types/skills';
import type { TaskId } from '../types/swarm/ids';

const INSTRUCTIONS = 'Follow this skill exactly. '.repeat(20);

function skill(overrides: Partial<ComposableSkill> & Pick<ComposableSkill, 'id' | 'name'>): ComposableSkill {
  return {
    description: `${overrides.name} guidance`,
    instructions: INSTRUCTIONS,
    tags: [],
    enabled: true,
    ...overrides,
  };
}

// Real ids, so the curated composition overlay applies exactly as it does in
// the running app.
const motion = skill({
  id: 'skill-transition-craft',
  name: 'Transition Craft',
  description: 'Premium spring physics motion, gestures and interruptible transitions.',
  tags: ['animation', 'motion', 'transition', 'spring', 'gesture'],
  resources: [{ path: 'references/motion.md', bytes: 100, content: 'motion values' }],
});

const polish = skill({
  id: 'skill-make-interfaces-feel-better',
  name: 'Make Interfaces Feel Better',
  description: 'Interface polish: design tokens, type scale, spacing, borders and shadows.',
  tags: ['ui-polish', 'design-system', 'typography'],
  resources: [
    { path: 'references/motion.md', bytes: 100, content: 'shared motion values' },
    { path: 'di-foundations.md', bytes: 100, content: 'exact values' },
  ],
});

const foundational = skill({
  id: 'skill-principle-foundational-thinking',
  name: 'Foundational Thinking',
  description: 'Choose core types and data structures before writing logic.',
  tags: ['architecture', 'data-structures'],
});

const debugging = skill({
  id: 'skill-systematic-debugging',
  name: 'Systematic Debugging',
  description: 'Find root cause before proposing fixes for bugs and failing tests.',
  tags: ['debugging', 'root-cause'],
});

const security = skill({
  id: 'skill-security-best-practices',
  name: 'Security Best Practices',
  description: 'Language specific security review and secure-by-default coding guidance.',
  tags: ['security-review', 'secure-coding'],
});

const library = [motion, polish, foundational, debugging, security];

describe('multi-skill composition: selection', () => {
  it('1. selects no skill when nothing is genuinely relevant', () => {
    const plan = composeSkills(library, 'hello there, how are you today');
    expect(plan.selections).toEqual([]);
    expect(plan.reasoning).toBe('no-skill-applies');
    expect(renderSkillCompositionDirectives(plan)).toBe('');
    expect(describeSkillComposition(plan)).toBe('No skill selected for this task.');
  });

  it('2. selects exactly one skill for a focused task', () => {
    const plan = composeSkills(library, 'the modal animation feels janky, use spring transitions');
    expect(plan.selections.map((entry) => entry.skill.id)).toEqual(['skill-transition-craft']);
  });

  it('3. composes two complementary skills in one task', () => {
    const plan = composeSkills(
      library,
      'polish the UI design tokens and animate the modal with spring transitions',
    );
    expect(plan.selections.map((entry) => entry.skill.id).sort()).toEqual([
      'skill-make-interfaces-feel-better',
      'skill-transition-craft',
    ]);
    expect(plan.overlaps.length).toBeGreaterThan(0);
    const directives = renderSkillCompositionDirectives(plan);
    expect(directives).toContain('Make Interfaces Feel Better');
    expect(directives).toContain('Transition Craft');
    expect(directives).toContain('Apply them in this order');
  });

  it('4. composes three skills with analysis before verification', () => {
    const plan = composeSkills(
      library,
      'debug the failing checkout test, the data model is unclear, and follow security best practices for the API',
      { mode: 'agent' },
    );
    expect(plan.selections.map((entry) => entry.skill.id)).toEqual([
      'skill-principle-foundational-thinking',
      'skill-systematic-debugging',
      'skill-security-best-practices',
    ]);
    expect(plan.selections.map((entry) => entry.phase)).toEqual([
      'analysis',
      'analysis',
      'verification',
    ]);
  });

  it('does not pick a skill on description overlap alone', () => {
    const plan = composeSkills(
      [security],
      'review this pull request for style and naming',
    );
    expect(plan.selections).toEqual([]);
    expect(plan.omitted[0].reason).toBe('below-relevance-threshold');
  });

  it('does not activate a skill from a generic action word in its name', () => {
    const reviewSkill = skill({
      id: 'skill-receiving-code-review',
      name: 'receiving-code-review',
      description: 'Use when receiving code review feedback.',
      tags: [],
    });
    const plan = composeSkills([reviewSkill], 'review this pull request for layout issues', { mode: 'agent' });
    expect(plan.selections).toEqual([]);
    expect(plan.omitted.some((entry) => entry.id === reviewSkill.id)).toBe(true);
  });

  it('lets curated activation cues outrank generic name and tag overlap', () => {
    const frontend = skill({
      id: 'skill-frontend-design',
      name: 'Frontend Design',
      description: 'Visual direction for interfaces.',
      tags: ['design', 'ui'],
    });
    const schema = composeSkills([frontend], 'design the database schema for billing', { mode: 'agent' });
    expect(schema.selections).toEqual([]);

    const dashboard = composeSkills([frontend], 'redesign the analytics dashboard layout', { mode: 'agent' });
    expect(dashboard.selections.map((entry) => entry.skill.id)).toEqual(['skill-frontend-design']);
  });

  it('matches plural and inflected activation cues', () => {
    const securitySkill = skill({
      id: 'skill-security-best-practices',
      name: 'Security Best Practices',
      description: 'Language and framework specific security guidance.',
    });
    const plan = composeSkills(
      [securitySkill],
      'find vulnerabilities in the login form',
      { mode: 'agent' },
    );
    expect(plan.selections.map((entry) => entry.skill.id)).toEqual(['skill-security-best-practices']);
  });

  it('reports overlaps declared through the overlaps field', () => {
    const a = skill({
      id: 'skill-a',
      name: 'Alpha Motion',
      description: 'Animation guidance.',
      tags: ['animation'],
      composition: { overlaps: ['skill-b'] },
    });
    const b = skill({
      id: 'skill-b',
      name: 'Beta Motion',
      description: 'Animation restraint.',
      tags: ['animation'],
    });
    const plan = composeSkills([a, b], 'improve the animation on the settings page');
    expect(plan.overlaps.some((overlap) => overlap.skillIds.includes('skill-a') && overlap.skillIds.includes('skill-b'))).toBe(true);
  });
});

describe('multi-skill composition: overlap, conflict and order', () => {
  it('5. reports overlapping instructions and deduplicates shared resources', () => {
    const plan = composeSkills(
      library,
      'polish the UI design tokens and animate the modal with spring transitions',
    );
    expect(plan.sharedResources).toContain('references/motion.md');
    const lossless = plan.conflicts.filter((entry) => entry.keptBoth);
    expect(lossless.length).toBeGreaterThan(0);
    // Both skills stay selected; the conflict is a precedence note, not a drop.
    expect(plan.selections).toHaveLength(2);
  });

  it('6a. keeps both skills when instructions conflict on one topic, with a resolution', () => {
    const a = skill({
      id: 'skill-a',
      name: 'Alpha Motion',
      description: 'Animate everything.',
      tags: ['animation'],
      composition: {
        phase: 'implementation',
        resolutions: [
          { withSkillId: 'skill-b', topic: 'motion policy', resolution: 'restrained motion wins' },
        ],
      },
    });
    const b = skill({
      id: 'skill-b',
      name: 'Beta Restraint',
      description: 'Motion only where it earns its place, animation restraint.',
      tags: ['animation'],
    });
    const plan = composeSkills([a, b], 'add animation to the settings page');
    expect(plan.selections).toHaveLength(2);
    const note = plan.conflicts.find((entry) => entry.topic === 'motion policy');
    expect(note?.keptBoth).toBe(true);
    expect(note?.resolution).toContain('restrained motion wins');
    expect(renderSkillCompositionDirectives(plan)).toContain('Conflict (motion policy)');
  });

  it('6b. leaves out an incompatible skill instead of silently discarding both', () => {
    const a = skill({
      id: 'skill-a',
      name: 'Alpha',
      description: 'Legacy browser animation guidance.',
      tags: ['animation'],
      composition: { conflictsWith: ['skill-b'] },
    });
    const b = skill({
      id: 'skill-b',
      name: 'Beta',
      description: 'Modern browser animation guidance.',
      tags: ['animation'],
    });
    const plan = composeSkills([a, b], 'update the animation in the settings page');
    expect(plan.selections.map((entry) => entry.skill.name)).toEqual(['Alpha']);
    const conflict = plan.conflicts.find((entry) => !entry.keptBoth);
    expect(conflict?.skillIds).toEqual(['skill-a', 'skill-b']);
    expect(plan.omitted.some((entry) => entry.reason === 'conflicts-with:skill-a')).toBe(true);
  });

  it('7. orders a dependent skill after the skill it follows', () => {
    const downstream = skill({
      id: 'skill-downstream',
      name: 'Downstream Implementation',
      description: 'Implements the model designed upstream.',
      tags: ['implementation'],
      composition: { phase: 'implementation', follows: ['skill-upstream'] },
    });
    const upstream = skill({
      id: 'skill-upstream',
      name: 'Upstream Design',
      description: 'Designs the model before implementation.',
      tags: ['implementation'],
      composition: { phase: 'implementation' },
    });
    const plan = composeSkills([downstream, upstream], 'implementation design');
    expect(plan.order).toEqual(['skill-upstream', 'skill-downstream']);
    expect(plan.dependencyCycle).toBe(false);
  });

  it('reports a dependency cycle instead of silently mis-ordering', () => {
    const a = skill({
      id: 'skill-a',
      name: 'Cycle A',
      description: 'decide cycle rules',
      tags: ['cycle'],
      composition: { follows: ['skill-b'] },
    });
    const b = skill({
      id: 'skill-b',
      name: 'Cycle B',
      description: 'decide cycle rules',
      tags: ['cycle'],
      composition: { follows: ['skill-a'] },
    });
    const plan = composeSkills([a, b], 'cycle rules');
    expect(plan.dependencyCycle).toBe(true);
    expect(plan.selections).toHaveLength(2);
    expect(describeSkillComposition(plan)).toContain('cycle');
  });
});

describe('multi-skill composition: constraints and budget', () => {
  it('8. respects user constraints and explicit requests', () => {
    const excluded = composeSkills(library, 'animate the modal with spring transitions', {
      excludeIds: ['skill-transition-craft'],
    });
    expect(excluded.selections).toEqual([]);
    expect(excluded.omitted.some((entry) => entry.reason === 'excluded-by-user')).toBe(true);

    const pinned = composeSkills(library, 'hi', { explicitIds: ['skill-security-best-practices'] });
    expect(pinned.selections.map((entry) => entry.skill.id)).toEqual(['skill-security-best-practices']);
    expect(pinned.selections[0].explicit).toBe(true);
  });

  it('honours an @mention as an explicit request', () => {
    const plan = composeSkills(library, '@TransitionCraft check the modal');
    expect(plan.selections.map((entry) => entry.skill.id)).toEqual(['skill-transition-craft']);
    expect(plan.selections[0].reasons).toContain('explicitly requested');
  });

  it('9. drops the lowest-value candidates when the instruction budget is exceeded', () => {
    const plan = composeSkills(
      library,
      'polish the UI design tokens and animate the modal with spring transitions',
      { tokenBudget: Math.ceil(INSTRUCTIONS.length / 4) + 10 },
    );
    expect(plan.selections).toHaveLength(1);
    expect(plan.omitted.some((entry) => entry.reason === 'token-budget')).toBe(true);
    expect(plan.tokenEstimate).toBeLessThanOrEqual(plan.tokenBudget);
  });

  it('never silently drops an explicit skill for budget reasons; it flags the overflow', () => {
    const plan = composeSkills([motion], 'hi', {
      explicitIds: ['skill-transition-craft'],
      tokenBudget: 10,
    });
    expect(plan.selections).toHaveLength(1);
    expect(plan.budgetOverflow).toBe(true);
  });

  it('10. reports a skill whose required capability is unavailable', () => {
    const needsSandbox = skill({
      id: 'skill-sandbox-check',
      name: 'Sandbox Check',
      description: 'Runs sandbox verification suites.',
      tags: ['sandbox', 'verification'],
      composition: { requiresCapabilities: ['sandbox'], phase: 'verification' },
    });
    const blocked = composeSkills([needsSandbox], 'run the sandbox verification suite', {
      capabilities: [],
    });
    expect(blocked.selections).toEqual([]);
    expect(blocked.omitted[0].reason).toBe('capability-unavailable: sandbox');

    const allowed = composeSkills([needsSandbox], 'run the sandbox verification suite', {
      capabilities: ['sandbox'],
    });
    expect(allowed.selections).toHaveLength(1);
  });

  it('keeps planning-only skills out of casual chat but available in agent mode', () => {
    const chat = composeSkills([foundational], 'the data model for orders is unclear', { mode: 'chat' });
    expect(chat.selections).toEqual([]);
    expect(chat.omitted[0].reason).toBe('planning-only-skill');

    const agent = composeSkills([foundational], 'the data model for orders is unclear', { mode: 'agent' });
    expect(agent.selections).toHaveLength(1);
  });
});

describe('multi-skill composition: runtime behaviour', () => {
  function asSkill(entry: ComposableSkill): Skill {
    return {
      id: entry.id,
      name: entry.name,
      description: entry.description,
      instructions: entry.instructions,
      category: 'general',
      tags: entry.tags ?? [],
      icon: 'custom-core',
      isBuiltin: true,
      enabled: entry.enabled !== false,
      createdAt: 0,
      updatedAt: 0,
      ...(entry.missingResources?.length ? { missingResources: entry.missingResources } : {}),
    };
  }

  it('11. different sub-agents receive different skill combinations', () => {
    const router = new SkillRouter({ provider: 'openai', model: 'test', strategy: 'heuristic' });
    const available = library.map(asSkill);

    const motionNode = router.routeHeuristic({
      taskId: 'task-motion' as TaskId,
      instruction: 'the modal animation feels janky, use spring transitions',
      suggestedSkillId: null,
      availableSkills: available,
    });
    const securityNode = router.routeHeuristic({
      taskId: 'task-security' as TaskId,
      instruction: 'follow security best practices for the payment endpoint',
      suggestedSkillId: null,
      availableSkills: available,
    });

    expect(motionNode.chosenSkillIds).toEqual(['skill-transition-craft']);
    expect(securityNode.chosenSkillIds).toEqual(['skill-security-best-practices']);

    const prompt = buildSystemPrompt(
      asSkill(security),
      'reviewer',
      null,
      '',
      '',
      [asSkill(debugging)],
    );
    expect(prompt).toContain('<skill name="Security Best Practices"');
    expect(prompt).toContain('<skill name="Systematic Debugging"');
    expect(prompt).toContain('apply together');
  });

  it('12. repeated execution is stable and never duplicates skills', () => {
    const task = 'debug the failing test and follow security best practices';
    const first = composeSkills(library, task, { mode: 'agent' });
    const second = composeSkills(library, task, { mode: 'agent' });

    expect(second).toEqual(first);
    expect(new Set(first.order).size).toBe(first.order.length);
    expect(renderSkillCompositionDirectives(second)).toBe(renderSkillCompositionDirectives(first));

    // Companion resources are budgeted deterministically, so a repeated load
    // inlines the same files rather than re-sending a growing set.
    const resources = completionResources();
    const l1 = selectSkillResourcesForLoad(resources, '');
    const l2 = selectSkillResourcesForLoad(resources, '');
    expect(l2.include.map((entry) => entry.path)).toEqual(l1.include.map((entry) => entry.path));
    expect(l2.omitted.map((entry) => entry.path)).toEqual(l1.omitted.map((entry) => entry.path));
  });

  it('exposes the precedence model to the model, not as an override', () => {
    const plan = composeSkills(library, 'fix this bug in the API authentication flow', { mode: 'agent' });
    const directives = renderSkillCompositionDirectives(plan);
    expect(directives).toContain(SKILL_PRECEDENCE_MODEL);
    expect(directives).toContain('never overrides');
    expect(plan.selections.length).toBeLessThanOrEqual(DEFAULT_MAX_COMPOSED_SKILLS);
  });

  it('keeps unusable skills out of Swarm route candidates', () => {
    const router = new SkillRouter({ provider: 'openai', model: 'test', strategy: 'heuristic' });
    const broken = asSkill(skill({
      id: 'skill-broken-motion',
      name: 'Broken Motion',
      description: 'Spring animation transitions for modals.',
      tags: ['animation', 'spring'],
      missingResources: ['references/missing.md'],
    }));
    const decision = router.routeHeuristic({
      taskId: 'task-broken' as TaskId,
      instruction: 'animate the modal with spring transitions',
      suggestedSkillId: null,
      availableSkills: [...library.map(asSkill), broken],
    });
    expect(decision.chosenSkillIds).toEqual(['skill-transition-craft']);
    expect(decision.candidates.map((candidate) => candidate.skillId)).not.toContain('skill-broken-motion');
  });

  it('returns a generalist decision without a model call when every skill is disabled', async () => {
    const router = new SkillRouter({ provider: 'openai', model: 'test', strategy: 'llm' });
    const disabled = { ...asSkill(motion), enabled: false };
    const result = await router.routeLLM({
      taskId: 'task-disabled' as TaskId,
      instruction: 'animate the modal',
      suggestedSkillId: null,
      availableSkills: [disabled],
    }, new AbortController().signal);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.chosenSkillId).toBeNull();
    expect(result.value.chosenRole).toBe('Generalist');
    expect(result.value.reasoning).toMatch(/no enabled skills/i);
  });
});

function completionResources() {
  return [
    { path: 'a.md', bytes: 20, content: 'a' },
    { path: 'b.md', bytes: 20, content: 'b' },
    { path: 'references/needed.md', bytes: 20, content: 'c' },
  ];
}
