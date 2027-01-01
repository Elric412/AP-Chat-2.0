import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SKILL_COMPOSITION_METADATA } from '../constants/skill-composition';
import { composeSkills, type ComposableSkill } from '../engine/skill-composer';
import {
  buildMentionedSkillsBlock,
  buildSkillCatalogBlock,
  isSkillMentioned,
  isSkillNegated,
  scoreSkillsForTask,
} from '../engine/skill-injector';
import { routeSkills } from '../engine/skill-router';
import { SkillRouter } from '../swarm/routing/skill-router';
import type { Skill } from '../types/skills';
import type { TaskId } from '../types/swarm/ids';

function makeSkill(overrides: Partial<Skill> & Pick<Skill, 'id' | 'name'>): Skill {
  return {
    description: `${overrides.name} guidance`,
    instructions: `Instructions for ${overrides.name}.`,
    category: 'general',
    tags: [],
    icon: 'custom-core',
    isBuiltin: true,
    enabled: true,
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  };
}

function makeMetadataLibrary(): ComposableSkill[] {
  return Object.entries(SKILL_COMPOSITION_METADATA).map(([id, meta]) => ({
    id,
    name: id.replace(/^skill-/, ''),
    description: (meta.taskCategories ?? []).join(', '),
    instructions: `Follow ${id}.`,
    tags: meta.taskCategories ?? [],
    enabled: true,
    composition: meta,
  }));
}

describe('skill mention and negation precision', () => {
  const reactSkill = makeSkill({ id: 'skill-react', name: 'React' });
  const reactNativeSkill = makeSkill({ id: 'skill-react-native', name: 'React Native' });
  const btwSkill = makeSkill({ id: 'skill-btw', name: 'btw' });
  const motionSkill = makeSkill({ id: 'skill-transition-craft', name: 'Transition Craft' });

  it('prevents substring collisions for @mentions', () => {
    expect(isSkillMentioned('Use @react-native for the iOS tab bar', reactSkill)).toBe(false);
    expect(isSkillMentioned('Use @react-native for the iOS tab bar', reactNativeSkill)).toBe(true);
    expect(isSkillMentioned('Use @react for the web component', reactSkill)).toBe(true);
  });

  it('matches whitespace-bounded /slash commands without matching URL path segments', () => {
    expect(isSkillMentioned('/btw what port is configured?', btwSkill)).toBe(true);
    expect(isSkillMentioned('Quick note /btw check the timeout', btwSkill)).toBe(true);
    expect(isSkillMentioned('See https://example.com/btw for details', btwSkill)).toBe(false);
    const scored = scoreSkillsForTask([btwSkill], '/btw');
    expect(scored[0].score).toBeGreaterThanOrEqual(10);
  });

  it('honors expanded negation phrasing and excludes negated skills from preloaded mentions', () => {
    expect(isSkillNegated('without @TransitionCraft animate the drawer', motionSkill)).toBe(true);
    expect(isSkillNegated('drop @transition-craft for this change', motionSkill)).toBe(true);
    expect(isSkillNegated('disable /transition-craft here', motionSkill)).toBe(true);
    expect(isSkillNegated('instead of Transition Craft keep it static', motionSkill)).toBe(true);
    expect(isSkillNegated('turn off Transition Craft', motionSkill)).toBe(true);
    expect(isSkillNegated("don't enable @TransitionCraft", motionSkill)).toBe(true);

    const block = buildMentionedSkillsBlock([motionSkill, reactSkill], 'without @TransitionCraft use @React');
    expect(block).not.toContain('Transition Craft');
    expect(block).toContain('React');
    expect(isSkillNegated('skip @TransitionCraft and use @React', motionSkill)).toBe(true);
    expect(isSkillNegated('skip @TransitionCraft and use @React', reactSkill)).toBe(false);
    expect(isSkillNegated('skip @TransitionCraft and @React', reactSkill)).toBe(true);
  });
});

describe('skill-router word boundaries, gating, and catalog hints', () => {
  it('avoids substring false positives from short category keywords', () => {
    const devops = makeSkill({
      id: 'skill-devops-helper',
      name: 'Container Deploy',
      description: 'Docker cluster rollout checks.',
      category: 'devops',
      tags: ['docker'],
    });
    const frontend = makeSkill({
      id: 'skill-ui-helper',
      name: 'Visual Kit',
      description: 'Responsive grid helpers.',
      category: 'frontend',
      tags: ['figma'],
    });
    const result = routeSkills([devops, frontend], 'Write a specific blog article to build a restart checklist');
    expect(result.selected).toEqual([]);
  });

  it('skips disabled and explicit-only skills unless explicitly invoked', () => {
    const disabled = makeSkill({
      id: 'skill-disabled-motion',
      name: 'Transition Craft',
      description: 'Spring animations.',
      category: 'frontend',
      tags: ['animation'],
      enabled: false,
    });
    const btw = makeSkill({
      id: 'skill-btw',
      name: 'btw',
      description: 'Quick side question.',
      tags: ['btw'],
    });

    expect(routeSkills([disabled, btw], 'animate modal with btw quick side question').selected).toEqual([]);
    expect(routeSkills([disabled, btw], '/btw what did we change?').selected.map((s) => s.id)).toEqual(['skill-btw']);
  });

  it('includes category and tags metadata in buildSkillCatalogBlock', () => {
    const security = makeSkill({
      id: 'skill-security-best-practices',
      name: 'Security Best Practices',
      category: 'security',
      tags: ['owasp', 'xss', 'csrf', 'audit', 'hardening', 'sanitize', 'extra-tag'],
      description: 'Secure coding rules.',
    });
    const block = buildSkillCatalogBlock([security]);
    expect(block).toContain('Match intent rather than single keywords.');
    expect(block).toContain('category: "security"');
    expect(block).toContain('tags: [owasp, xss, csrf, audit, hardening, sanitize]');
    expect(block).not.toContain('extra-tag');
  });
});

describe('composition metadata coverage and intent routing', () => {
  it('has curated composition metadata for every skill directory in .agents/skills', () => {
    const skillsDir = path.resolve(process.cwd(), '.agents/skills');
    const dirs = fs.readdirSync(skillsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(skillsDir, entry.name, 'SKILL.md')))
      .map((entry) => entry.name)
      .sort();

    const missing = dirs.filter((dir) => !SKILL_COMPOSITION_METADATA[`skill-${dir}`]);
    expect(missing).toEqual([]);
  });

  it('routes newly added skills by natural intent without cross-contaminating XSS reviews', () => {
    const library = makeMetadataLibrary();

    expect(
      composeSkills(library, 'I have a raw idea — is this worth building? Poke holes in this.', { mode: 'agent' })
        .selections.map((s) => s.skill.id),
    ).toContain('skill-idea-refine');

    expect(
      composeSkills(library, 'Grill me and stress-test the plan before we start coding', { mode: 'agent' })
        .selections.map((s) => s.skill.id),
    ).toContain('skill-grill-me');

    expect(
      composeSkills(library, 'Address these PR reviewer comments and review feedback carefully', { mode: 'agent' })
        .selections.map((s) => s.skill.id),
    ).toContain('skill-receiving-code-review');

    expect(
      composeSkills(library, 'Design a UI sound effect using Web Audio with a WAV preview', { mode: 'agent' })
        .selections.map((s) => s.skill.id),
    ).toContain('skill-create-sound');

    expect(
      composeSkills(library, 'Create a skill and draft SKILL.md frontmatter for this workflow', { mode: 'agent' })
        .selections.map((s) => s.skill.id),
    ).toContain('skill-create-skill');

    const xssPlan = composeSkills(library, 'Run a security review for XSS vulnerabilities and sanitize HTML output', { mode: 'agent' });
    expect(xssPlan.selections.map((s) => s.skill.id)).toContain('skill-security-best-practices');
    expect(xssPlan.selections.map((s) => s.skill.id)).not.toContain('skill-backend-patterns');
  });
});

describe('swarm SkillRouter score saturation', () => {
  it('uses smooth score saturation so strong matches do not collapse to identical 1.0 scores', () => {
    const router = new SkillRouter({ provider: 'openai', model: 'test', strategy: 'heuristic' });
    const motion = makeSkill({
      id: 'skill-transition-craft',
      name: 'Transition Craft',
      description: 'Spring animation transitions, gestures, and modal motion.',
      tags: ['animation', 'motion', 'transition', 'spring', 'gesture'],
    });
    const ts = makeSkill({
      id: 'skill-typescript-pro',
      name: 'TypeScript Pro',
      description: 'Strict TypeScript types, generics, Zod schemas, and API routes.',
      tags: ['typescript', 'zod', 'generics'],
    });

    const decision = router.routeHeuristic({
      taskId: 'task-sat' as TaskId,
      instruction: 'Fix TypeScript type error with Zod and animate modal spring transition gesture',
      suggestedSkillId: null,
      availableSkills: [motion, ts],
    });
    expect(decision.candidates.length).toBeGreaterThanOrEqual(2);
    for (const c of decision.candidates) {
      expect(c.score).toBeGreaterThan(0);
      expect(c.score).toBeLessThan(1);
    }
  });
});
