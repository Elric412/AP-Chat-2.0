import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { discoverSkills, loadSkillLibrary, selectSkills, renderSkillBlock, toAppSkill } from '../server/skills/loader';
import { SKILL_COMPOSITION_METADATA } from '../constants/skill-composition';
import { BUILTIN_SKILLS } from '../constants/built-in-skills';
import { IMPORTED_SKILLS } from '../constants/imported-skills';

const IMPORTED_IDS = [
  'skill-transition-craft',
  'skill-make-interfaces-feel-better',
  'skill-principle-foundational-thinking',
  'skill-security-best-practices',
  'skill-systematic-debugging',
] as const;

const EXCLUDED = [
  'brainstorming',
  'create-sound',
  'frontend-skill',
  'thermo-nuclear-code-quality-review',
  'thermo-nuclear-review',
  'thermos',
];

function library() {
  return discoverSkills({ dirs: ['.agents/skills'] });
}

describe('imported skill integration', () => {
  it('discovers all five requested skills from the native skill root', () => {
    const found = library();
    const ids = found.skills.map((skill) => skill.id);
    for (const id of IMPORTED_IDS) expect(ids).toContain(id);
    // Nothing failed to parse.
    expect(found.errors).toEqual([]);
  });

  it('keeps the source instructions verbatim (frontmatter stripped, body intact)', () => {
    const found = library();
    for (const id of IMPORTED_IDS) {
      const skill = found.skills.find((entry) => entry.id === id);
      expect(skill, id).toBeTruthy();
      expect(skill?.instructions.startsWith('---')).toBe(false);
      expect(skill?.instructions.length).toBeGreaterThan(500);
    }
    const markers: Record<string, string> = {
      'skill-transition-craft': 'motion brief',
      'skill-make-interfaces-feel-better': 'Details that make interfaces feel better',
      'skill-principle-foundational-thinking': 'Data structures first',
      'skill-security-best-practices': 'Workflow Decision Tree',
      'skill-systematic-debugging': 'The Iron Law',
    };
    for (const [id, marker] of Object.entries(markers)) {
      const skill = found.skills.find((entry) => entry.id === id);
      expect(skill?.instructions).toContain(marker);
    }
  });

  it('includes supporting references, scripts and examples rather than SKILL.md alone', () => {
    const found = library();
    const byId = new Map(found.skills.map((skill) => [skill.id, skill]));

    const interfaces = byId.get('skill-make-interfaces-feel-better');
    const interfaceFiles = interfaces?.files.map((file) => file.path) ?? [];
    for (const file of [
      'animations.md',
      'di-components.md',
      'di-foundations.md',
      'di-motion.md',
      'performance.md',
      'refined-ui.md',
      'surfaces.md',
      'typography.md',
    ]) {
      expect(interfaceFiles, file).toContain(file);
    }

    const security = byId.get('skill-security-best-practices');
    expect(security?.resources.map((resource) => resource.path).sort()).toEqual([
      'references/javascript-express-web-server-security.md',
      'references/javascript-jquery-web-frontend-security.md',
    ]);

    const debugging = byId.get('skill-systematic-debugging');
    const debuggingFiles = debugging?.files.map((file) => file.path) ?? [];
    for (const file of ['root-cause-tracing.md', 'defense-in-depth.md', 'find-polluter.sh', 'condition-based-waiting.md']) {
      expect(debuggingFiles, file).toContain(file);
    }
    expect(debugging?.files.find((file) => file.path === 'find-polluter.sh')?.isExecutable).toBe(true);
  });

  it('resolves every internal reference and never reports a missing resource', () => {
    const found = library();
    for (const id of IMPORTED_IDS) {
      const skill = found.skills.find((entry) => entry.id === id);
      expect(skill?.missingResources, id).toEqual([]);
    }
  });

  it('uses stable, unique ids across the whole library', () => {
    const ids = loadSkillLibrary().skills.map((skill) => skill.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of IMPORTED_IDS) expect(ids).toContain(id);
  });

  it('carries composition metadata written from the skill contents', () => {
    const found = library();
    for (const id of IMPORTED_IDS) {
      const skill = found.skills.find((entry) => entry.id === id);
      const app = toAppSkill(skill!);
      expect(app.composition, id).toBeTruthy();
      expect(app.composition?.phase, id).toBeTruthy();
      expect(SKILL_COMPOSITION_METADATA[id].activation?.length, id).toBeGreaterThan(0);
    }
    // Phase reflects the real workflow: investigation before verification.
    expect(SKILL_COMPOSITION_METADATA['skill-systematic-debugging'].phase).toBe('analysis');
    expect(SKILL_COMPOSITION_METADATA['skill-security-best-practices'].phase).toBe('verification');
    // The one skill that opts out of model invocation is agent/planning only.
    expect(SKILL_COMPOSITION_METADATA['skill-principle-foundational-thinking'].autoSelect).toBe('agent');
  });

  it('does not register the excluded skills as imported standalone skills', () => {
    // Excluded names stay out of the imported standalone catalog. A package
    // may legitimately own a skill with the same name at runtime; ownership
    // keeps it out of IMPORTED_SKILLS and BUILTIN_SKILLS.
    const importedIds = new Set(IMPORTED_SKILLS.map((skill) => skill.id));
    const standaloneBuiltinIds = new Set(BUILTIN_SKILLS.map((skill) => skill.id));
    for (const name of EXCLUDED) {
      expect(importedIds.has(`skill-${name}`)).toBe(false);
      expect(standaloneBuiltinIds.has(`skill-${name}`)).toBe(false);
    }
  });
});

describe('skill library catalog', () => {
  it('surfaces the five skills in the built-in library with the disk content', () => {
    const found = library();
    for (const id of IMPORTED_IDS) {
      const entries = BUILTIN_SKILLS.filter((skill) => skill.id === id);
      expect(entries, id).toHaveLength(1);
      const disk = found.skills.find((skill) => skill.id === id);
      expect(entries[0].instructions).toBe(disk?.instructions);
      expect(entries[0].isBuiltin).toBe(true);
      expect(entries[0].enabled).toBe(true);
      expect(entries[0].composition).toBeTruthy();
    }
  });

  it('keeps skill ids unique in the built-in catalog', () => {
    const ids = BUILTIN_SKILLS.map((skill) => skill.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('leaves the existing Frontend Design skill untouched', () => {
    const designs = BUILTIN_SKILLS.filter((skill) => skill.id === 'skill-frontend-design');
    expect(designs).toHaveLength(1);
    expect(designs[0].name).toBe('Frontend Design');
    expect(designs[0].category).toBe('frontend');
    expect(designs[0].instructions).toContain('Design Thinking');
    expect(designs[0].instructions).toContain('Frontend Aesthetics Guidelines');
  });

  it('keeps existing skills working without composition metadata', () => {
    const existing = BUILTIN_SKILLS.find((skill) => skill.id === 'skill-technical-writer');
    expect(existing).toBeTruthy();
    expect(existing?.composition).toBeUndefined();
    expect(existing?.instructions.length).toBeGreaterThan(100);
  });

  it('keeps every imported companion path inside its skill directory', () => {
    const found = library();
    for (const id of IMPORTED_IDS) {
      const skill = found.skills.find((entry) => entry.id === id);
      const root = path.resolve(skill!.dir);
      for (const file of skill!.files) {
        expect(file.path.includes('..')).toBe(false);
        expect(fs.existsSync(path.join(root, file.path))).toBe(true);
      }
    }
  });
});

describe('multi-skill selection over the real library', () => {
  it('selects complementary skills for a debugging plus security task', () => {
    const found = library();
    const selection = selectSkills(
      found.skills,
      'debug the failing authentication test and apply security best practices to the fix',
      undefined,
      { mode: 'agent' },
    );
    // The library also carries debug-like-expert, a second debugging skill
    // that legitimately matches this task. The contract is that the security
    // and systematic-debugging skills are selected and ordered, not that no
    // other debugging skill ever matches.
    const selectedIds = selection.selected.map((skill) => skill.id);
    expect(selectedIds).toContain('skill-security-best-practices');
    expect(selectedIds).toContain('skill-systematic-debugging');
    const order = selection.composition?.order ?? [];
    expect(order.indexOf('skill-systematic-debugging'))
      .toBeLessThan(order.indexOf('skill-security-best-practices'));
    expect(selection.composition?.conflicts.some((entry) => entry.topic === 'Fixing a security defect')).toBe(true);
  });

  it('selects no skill for small talk and one for a focused UI motion task', () => {
    const found = library();
    const smallTalk = selectSkills(found.skills, 'good morning, thanks for the help');
    expect(smallTalk.selected).toEqual([]);

    const motion = selectSkills(found.skills, 'the bottom sheet animation feels janky, make it spring');
    const motionIds = motion.selected.map((skill) => skill.id);
    expect(motionIds).toContain('skill-transition-craft');
    // Plugin-owned motion skills may join the same selection; they remain
    // owned by their package and are never standalone imports.
    for (const skill of motion.selected) {
      if (skill.id === 'skill-transition-craft') continue;
      expect(skill.ownership).toBe('plugin');
    }
  });

  it('renders the composition into the prompt without duplicating instruction bodies', () => {
    const found = library();
    const selection = selectSkills(
      found.skills,
      'polish the UI design tokens and animate the modal with spring transitions',
    );
    expect(selection.selected.length).toBeGreaterThanOrEqual(2);

    const progressive = renderSkillBlock({
      mode: 'progressive',
      selected: selection.selected,
      catalog: found.skills,
      userText: 'polish the UI design tokens and animate the modal with spring transitions',
      composition: selection.composition,
    });
    expect(progressive).toContain('## Skill composition for this task');
    // Progressive disclosure: names and order only, bodies stay on demand.
    expect(progressive).not.toContain('the motion brief');

    const inline = renderSkillBlock({
      mode: 'inline',
      selected: selection.selected,
      catalog: found.skills,
      userText: '',
      composition: selection.composition,
    });
    expect(inline).toContain('<instructions>');
    expect(inline).toContain('## Skill composition for this task');
  });

  it('loads imported skills and companion assets cleanly in Node tsx without Vite transforms', async () => {
    const { execFileSync } = await import('node:child_process');
    const output = execFileSync(
      process.execPath,
      [
        '--import',
        'tsx',
        '--input-type=module',
        '-e',
        'import { IMPORTED_SKILLS } from "./src/constants/imported-skills.ts"; console.log(JSON.stringify(IMPORTED_SKILLS.map((s) => ({ id: s.id, instructionsLen: s.instructions.length, files: s.files?.length ?? 0 }))));',
      ],
      { cwd: process.cwd(), encoding: 'utf-8' },
    );
    const parsed = JSON.parse(output.trim()) as Array<{ id: string; instructionsLen: number; files: number }>;
    expect(parsed).toEqual(
      IMPORTED_SKILLS.map((skill) => ({
        id: skill.id,
        instructionsLen: skill.instructions.length,
        files: skill.files?.length ?? 0,
      })),
    );
  });
});
