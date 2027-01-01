import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  discoverSkills,
  loadSkillDirectory,
  loadSkillFile,
  SkillLoadError,
} from '../server/skills/loader';

const tempRoots: string[] = [];

function makeRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'apchat-skill-hardening-'));
  tempRoots.push(root);
  return root;
}

function write(root: string, relative: string, content: string): string {
  const target = path.join(root, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, 'utf-8');
  return target;
}

function skillDoc(name: string, description: string, body = '# Instructions\n\nDo the thing.'): string {
  return `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`;
}

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe('skill loading errors', () => {
  it('loads a directory skill with typed normalized fields', () => {
    const root = makeRoot();
    const skillDir = path.join(root, 'documented');
    write(
      root,
      'documented/SKILL.md',
      '---\nname: documented\ndescription: A documented skill\ndisable-model-invocation: true\n---\n# Instructions\n\nDo the thing.\n',
    );

    const skill = loadSkillDirectory(skillDir);
    expect(skill).not.toBeNull();
    expect(skill?.name).toBe('documented');
    expect(skill?.id).toBe('skill-documented');
    expect(skill?.disableModelInvocation).toBe(true);
  });

  it('returns null when a directory has no manifest', () => {
    const root = makeRoot();
    fs.mkdirSync(path.join(root, 'empty'), { recursive: true });
    expect(loadSkillDirectory(path.join(root, 'empty'))).toBeNull();
  });

  it('throws SkillLoadError with stable codes for invalid manifests', () => {
    const root = makeRoot();

    const missingName = write(root, 'missing-name/SKILL.md', '---\ndescription: No name here\n---\nbody\n');
    try {
      loadSkillDirectory(path.dirname(missingName));
      throw new Error('expected missing-name to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(SkillLoadError);
      expect((error as SkillLoadError).code).toBe('missing-name');
      expect((error as SkillLoadError).manifestPath).toBe(missingName);
    }

    const missingDescription = write(root, 'missing-desc/SKILL.md', '---\nname: missing-desc\n---\nbody\n');
    try {
      loadSkillDirectory(path.dirname(missingDescription));
      throw new Error('expected missing-description to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(SkillLoadError);
      expect((error as SkillLoadError).code).toBe('missing-description');
    }

    const emptyBody = write(root, 'empty-body/SKILL.md', '---\nname: empty-body\ndescription: Has no body\n---\n\n');
    try {
      loadSkillDirectory(path.dirname(emptyBody));
      throw new Error('expected empty-body to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(SkillLoadError);
      expect((error as SkillLoadError).code).toBe('empty-body');
    }

    const malformed = write(root, 'malformed/SKILL.md', '---\nname: [unterminated\n---\nbody\n');
    try {
      loadSkillDirectory(path.dirname(malformed));
      throw new Error('expected malformed frontmatter to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(SkillLoadError);
      expect((error as SkillLoadError).code).toBe('invalid-frontmatter');
      expect((error as SkillLoadError).diagnostics.length).toBeGreaterThan(0);
    }
  });

  it('loads a flat markdown skill file and rejects invalid ones with typed errors', () => {
    const root = makeRoot();
    const valid = write(root, 'flat.md', skillDoc('flat-skill-file', 'Flat skill on disk'));
    const skill = loadSkillFile(valid);
    expect(skill).toMatchObject({
      id: 'skill-flat-skill-file',
      name: 'flat-skill-file',
      description: 'Flat skill on disk',
      ownership: 'standalone',
      sourcePath: valid,
      resources: [],
    });

    const invalid = write(root, 'bad.md', '---\nname: bad-flat\n---\nbody\n');
    try {
      loadSkillFile(invalid);
      throw new Error('expected invalid flat skill to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(SkillLoadError);
      expect((error as SkillLoadError).code).toBe('missing-description');
      expect((error as SkillLoadError).manifestPath).toBe(invalid);
    }
  });
});

describe('skill discovery', () => {
  it('discovers directory bundles and flat markdown skills, isolating invalid siblings', () => {
    const root = makeRoot();
    write(root, 'bundle/SKILL.md', skillDoc('bundle-skill', 'Directory bundle skill'));
    write(root, 'flat.md', skillDoc('flat-skill', 'Flat markdown skill'));
    write(root, 'broken/SKILL.md', '---\nname: broken-skill\n---\nbody\n');
    write(root, 'README.md', '# Not a skill\n');
    write(root, 'notes.txt', 'ignored');

    const library = discoverSkills({ dirs: [root], cwd: root, includeBuiltins: false });
    expect(library.skills.map((skill) => skill.name).sort()).toEqual(['bundle-skill', 'flat-skill']);
    expect(library.errors).toHaveLength(1);
    expect(library.errors[0]).toMatchObject({ code: 'invalid-skill' });
    expect(library.errors[0]?.error).toContain('missing required frontmatter field "description"');
  });

  it('keeps the first root on duplicate skill ids and reports a typed duplicate error', () => {
    const root = makeRoot();
    const first = path.join(root, 'first');
    const second = path.join(root, 'second');
    write(first, 'shared/SKILL.md', skillDoc('shared-skill', 'First definition wins'));
    write(second, 'shared.md', skillDoc('shared-skill', 'Second definition loses'));

    const library = discoverSkills({ dirs: [first, second], cwd: root, includeBuiltins: false });
    expect(library.skills).toHaveLength(1);
    expect(library.skills[0]?.description).toBe('First definition wins');
    expect(library.errors).toHaveLength(1);
    expect(library.errors[0]).toMatchObject({ code: 'duplicate-skill' });
    expect(library.errors[0]?.error).toContain('skill-shared-skill');
  });
});
