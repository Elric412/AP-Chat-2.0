import { describe, it, expect, beforeEach } from 'vitest';
import {
  normalizeSkillName,
  normalizeSkillDescription,
  normalizeSkillInstructions,
  MAX_CUSTOM_SKILLS_PER_USER,
  MAX_SKILL_NAME_LENGTH,
  MAX_SKILL_DESCRIPTION_LENGTH,
  MAX_SKILL_INSTRUCTIONS_LENGTH,
  type CustomSkill,
} from '../types/skills';
import { DurableStore } from '../server/storage/durable-store';
import { buildSkillCatalogOnlyBlock, buildMentionedSkillsBlock } from '../engine/skill-injector';
import type { Skill } from '../types/skills';

describe('Custom Skills Data & Validation', () => {
  it('normalizes valid skill names correctly', () => {
    expect(normalizeSkillName('  Code Reviewer  ')).toBe('Code Reviewer');
    expect(normalizeSkillName('A'.repeat(100))).toBe('A'.repeat(MAX_SKILL_NAME_LENGTH));
  });

  it('rejects empty skill names', () => {
    expect(() => normalizeSkillName('   ')).toThrow('Give the skill a name.');
  });

  it('normalizes skill descriptions correctly', () => {
    expect(normalizeSkillDescription('  Useful for code reviews  ')).toBe('Useful for code reviews');
    expect(normalizeSkillDescription('')).toBeUndefined();
    expect(normalizeSkillDescription(undefined)).toBeUndefined();
    expect(normalizeSkillDescription('B'.repeat(300))).toBe('B'.repeat(MAX_SKILL_DESCRIPTION_LENGTH));
  });

  it('normalizes instructions and enforces limits', () => {
    expect(normalizeSkillInstructions('  Follow clean code principles. ')).toBe('Follow clean code principles.');
    expect(() => normalizeSkillInstructions('   ')).toThrow("Write the skill's instructions first.");
    expect(() => normalizeSkillInstructions('X'.repeat(MAX_SKILL_INSTRUCTIONS_LENGTH + 1))).toThrow('too long');
  });
});

describe('DurableStore Custom Skills Persistence', () => {
  let store: DurableStore;

  beforeEach(() => {
    store = new DurableStore('/tmp/test-skills-store-' + Date.now());
  });

  it('supports full custom skill CRUD and toggle', () => {
    const skill: CustomSkill = {
      id: 'custom-skill-1',
      userId: 'test-user',
      name: 'Test Skill',
      description: 'A test skill description',
      instructions: 'Always respond concisely with bullets.',
      enabled: true,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    store.putCustomSkill(skill);
    expect(store.getCustomSkill('custom-skill-1')).toEqual(skill);

    const list = store.listCustomSkills('test-user');
    expect(list.length).toBe(1);
    expect(list[0].name).toBe('Test Skill');

    // Toggle enabled
    store.setCustomSkillEnabled('custom-skill-1', false);
    expect(store.getCustomSkill('custom-skill-1')?.enabled).toBe(false);

    // Delete
    const deleted = store.deleteCustomSkill('custom-skill-1');
    expect(deleted).toBe(true);
    expect(store.getCustomSkill('custom-skill-1')).toBeNull();
  });
});

describe('Skill Injector & Mention Blocks', () => {
  const sampleSkills: Skill[] = [
    {
      id: 'skill-react-expert',
      name: 'React Expert',
      description: 'Helps with React hooks and patterns',
      instructions: 'Use React 19 patterns and standard hooks.',
      category: 'frontend',
      tags: ['react', 'frontend'],
      icon: '⚛️',
      isBuiltin: true,
      enabled: true,
      createdAt: 1000,
      updatedAt: 1000,
    },
    {
      id: 'custom-weekly-format',
      name: 'Weekly Report',
      description: 'Format weekly status updates',
      instructions: 'Format as: 1. Wins, 2. Blockers, 3. Next week.',
      category: 'general',
      tags: ['custom'],
      icon: '📝',
      isBuiltin: false,
      enabled: true,
      createdAt: 2000,
      updatedAt: 2000,
    },
  ];

  it('builds compact catalog with load_skill tool references', () => {
    const catalog = buildSkillCatalogOnlyBlock(sampleSkills);
    expect(catalog).toContain('## Available Expert Skills');
    expect(catalog).toContain('load_skill');
    expect(catalog).toContain('React Expert');
    expect(catalog).toContain('Weekly Report');
  });

  it('inlines instructions when user mentions skill with @', () => {
    const userPrompt = 'Please prepare the summary using @WeeklyReport style.';
    const block = buildMentionedSkillsBlock(sampleSkills, userPrompt);
    expect(block).toContain('Mentioned Skills (Preloaded Instructions)');
    expect(block).toContain('<skill name="Weekly Report"');
    expect(block).toContain('Format as: 1. Wins, 2. Blockers, 3. Next week.');
    expect(block).not.toContain('React Expert');
  });

  it('returns empty block if no mentioned skills match', () => {
    const userPrompt = 'Hello, can you help me with a generic question?';
    const block = buildMentionedSkillsBlock(sampleSkills, userPrompt);
    expect(block).toBe('');
  });
});
