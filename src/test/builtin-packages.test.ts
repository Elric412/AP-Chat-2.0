import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  BUILTIN_PACKAGE_REGISTRATIONS,
  normalizeBuiltinRegistrations,
  normalizeRelativeBuiltinPath,
} from '../builtins/registry';
import { readBuiltinSourcesFromDisk, resolveBuiltinDirectoryInBases } from '../builtins/node-reader';
import { buildBuiltinCatalog } from '../builtins/catalog';
import { resolveBuiltinSkillId } from '../builtins/ids';
import {
  createEmptyBuiltinEnablementState,
  setBuiltinPackageEnabledInState,
  setBuiltinSkillEnabledInState,
} from '../builtins/enablement';
import {
  builtinCatalogToSkills,
  builtinDescriptorToSkill,
} from '../builtins/catalog-bridge';
import type {
  BuiltinCatalogSnapshot,
  BuiltinPackageRegistration,
  BuiltinStandaloneSkillRootRegistration,
  RawBuiltinSources,
} from '../builtins/types';
import {
  builtinDescriptorToLoadedSkill,
  clearSkillCache,
  discoverSkills,
  getSkillFileContent,
  resolveSkillScript,
  renderSkillBlock,
  selectSkills,
  toAppSkill,
  type SkillLibrary,
} from '../server/skills/loader';
import { composeSkills } from '../engine/skill-composer';
import { ServerToolExecutor } from '../server/tools/server-tool-executor';
import { BUILTIN_SKILLS } from '../constants/built-in-skills';
import { parseSkillFrontmatter } from '../builtins/frontmatter';

const FIXTURES = path.resolve(process.cwd(), 'src/test/fixtures/builtins');
const GDM: BuiltinPackageRegistration = { kind: 'package', id: 'gdm-science-skills' };
const OTHER: BuiltinPackageRegistration = { kind: 'package', id: 'other-science-pack' };
const STANDALONE: BuiltinStandaloneSkillRootRegistration = {
  kind: 'standalone-skills',
  id: 'builtins',
  root: 'skills',
};

const tempDirs: string[] = [];

afterEach(() => {
  clearSkillCache();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apchat-builtins-'));
  tempDirs.push(dir);
  return dir;
}

function writeTree(root: string, files: Record<string, string>): void {
  for (const [relPath, content] of Object.entries(files)) {
    const target = path.join(root, ...relPath.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, 'utf-8');
  }
}

interface CatalogFixtureOptions {
  registrations?: readonly BuiltinPackageRegistration[];
  standaloneRoots?: readonly BuiltinStandaloneSkillRootRegistration[];
  baseDir?: string;
  logicalBase?: string;
  repoRoot?: string;
}

function fixtureSources(options: CatalogFixtureOptions = {}): RawBuiltinSources {
  return readBuiltinSourcesFromDisk({
    baseDir: options.baseDir ?? FIXTURES,
    ...(options.logicalBase ? { logicalBase: options.logicalBase } : {}),
    ...(options.repoRoot ? { repoRoot: options.repoRoot } : {}),
    registrations: options.registrations ?? [GDM],
    standaloneRoots: options.standaloneRoots ?? [],
  });
}

function fixtureCatalog(options: CatalogFixtureOptions = {}): {
  sources: RawBuiltinSources;
  catalog: BuiltinCatalogSnapshot;
} {
  const sources = fixtureSources(options);
  return { sources, catalog: buildBuiltinCatalog(sources) };
}

function fixtureLibrary(options: CatalogFixtureOptions = {}): SkillLibrary {
  const { sources } = fixtureCatalog(options);
  return discoverSkills({ dirs: [], builtinSources: sources, cwd: process.cwd() });
}

describe('built-in registration', () => {
  it('registers a valid package and parses nested upstream plugin.json metadata', () => {
    const { catalog } = fixtureCatalog();
    expect(catalog.diagnostics).toEqual([]);
    expect(catalog.packages).toHaveLength(1);
    const pkg = catalog.packages[0];
    expect(pkg.id).toBe('gdm-science-skills');
    expect(pkg.root).toBe('src/test/fixtures/builtins/plugins/gdm-science-skills');
    expect(pkg.metadata).toEqual({
      id: 'gdm-science-skills',
      name: 'Google DeepMind Science Skills',
      description: 'Representative science skill pack fixture for AP-Chat built-in package discovery.',
      version: '1.2.0',
      author: {
        name: 'Google DeepMind',
        email: 'science-skills@example.org',
        url: 'https://deepmind.google',
      },
      license: 'Apache-2.0',
      homepage: 'https://github.com/google-deepmind/science-skills',
      repository: 'https://github.com/google-deepmind/science-skills',
      keywords: ['science', 'genomics', 'bioinformatics'],
    });
    expect(pkg.enabled).toBe(true);
    expect(pkg.provenance).toEqual({
      kind: 'first-party',
      origin: 'upstream',
      source: 'https://github.com/google-deepmind/science-skills',
    });
    expect(pkg.skillIds).toEqual([
      'skill-gdm-science-skills-alphagenome-analysis',
      'skill-gdm-science-skills-variant-effect-predictor',
    ]);
  });

  it('applies AP-Chat metadata overrides without rewriting upstream files', () => {
    const upstreamManifest = fs.readFileSync(
      path.join(FIXTURES, 'plugins/gdm-science-skills/plugin.json'),
      'utf-8',
    );
    const { catalog } = fixtureCatalog({
      registrations: [
        {
          kind: 'package',
          id: 'gdm-science-skills',
          upstream: { source: 'https://example.org/upstream-science' },
          overrides: {
            name: 'GDM Science (AP-Chat)',
            version: '9.9.9-apchat',
            author: 'AP-Chat Packaging',
            license: 'MIT',
            category: 'data',
            tags: ['pack-tag'],
            icon: 'foundational-thinking',
          },
        },
      ],
    });
    expect(catalog.diagnostics).toEqual([]);
    const pkg = catalog.packages[0];
    expect(pkg.metadata).toMatchObject({
      name: 'GDM Science (AP-Chat)',
      version: '9.9.9-apchat',
      author: { name: 'AP-Chat Packaging' },
      license: 'MIT',
    });
    expect(pkg.provenance).toEqual({
      kind: 'first-party',
      origin: 'upstream',
      source: 'https://example.org/upstream-science',
    });
    const descriptor = catalog.skills.find((s) => s.id === 'skill-gdm-science-skills-variant-effect-predictor');
    expect(descriptor?.category).toBe('data');
    expect(descriptor?.tags).toEqual(['pack-tag']);
    expect(descriptor?.icon).toBe('foundational-thinking');
    expect(descriptor?.version).toBe('9.9.9-apchat');
    expect(
      fs.readFileSync(path.join(FIXTURES, 'plugins/gdm-science-skills/plugin.json'), 'utf-8'),
    ).toBe(upstreamManifest);
  });

  it('rejects package paths that escape or leave the permitted built-in directories', () => {
    const badRoots = ['../outside', '/abs/path', 'plugins/../escape', 'skills/inner', 'plugins'];
    for (const root of badRoots) {
      const { catalog } = fixtureCatalog({
        registrations: [{ kind: 'package', id: 'bad-root', root }],
      });
      expect(catalog.packages, root).toEqual([]);
      expect(catalog.skills, root).toEqual([]);
      expect(
        catalog.diagnostics.some((d) => d.severity === 'error' && d.code === 'invalid-package-root'),
        root,
      ).toBe(true);
    }
    expect(normalizeRelativeBuiltinPath('../escape')).toBeNull();
    expect(normalizeRelativeBuiltinPath('/etc/passwd')).toBeNull();
    expect(normalizeRelativeBuiltinPath('plugins\\gdm')).toBeNull();
    expect(normalizeRelativeBuiltinPath('plugins/gdm-science-skills')).toBe('plugins/gdm-science-skills');
  });

  it('reports invalid ids and duplicate ids deterministically', () => {
    const invalid = normalizeBuiltinRegistrations({
      registrations: [{ kind: 'package', id: 'Invalid_ID' }],
      standaloneRoots: [],
    });
    expect(invalid.packages).toEqual([]);
    expect(invalid.diagnostics.some((d) => d.code === 'invalid-package-id')).toBe(true);

    const { catalog } = fixtureCatalog({ registrations: [GDM, GDM] });
    expect(catalog.packages).toHaveLength(1);
    expect(catalog.skills).toHaveLength(2);
    const duplicate = catalog.diagnostics.find((d) => d.code === 'duplicate-package-id');
    expect(duplicate).toBeDefined();
    expect(duplicate?.message).toContain('gdm-science-skills');
    expect(duplicate?.message).toContain('already registered');
    expect(duplicate?.message).toContain('package directory');
  });

  it('reports missing package roots and isolates malformed manifests', () => {
    const missing = fixtureCatalog({ registrations: [{ kind: 'package', id: 'missing-pack' }] });
    expect(missing.catalog.packages).toEqual([]);
    expect(missing.catalog.diagnostics.some((d) => d.code === 'package-root-missing')).toBe(true);

    const mixed = fixtureCatalog({
      registrations: [
        { kind: 'package', id: 'broken-manifest' },
        GDM,
      ],
    });
    const manifestError = mixed.catalog.diagnostics.find((d) => d.code === 'invalid-manifest');
    expect(manifestError).toBeDefined();
    expect(manifestError?.path).toContain('broken-manifest/plugin.json');
    expect(mixed.catalog.packages.map((p) => p.id)).toEqual(['gdm-science-skills']);
    expect(mixed.catalog.skills.map((s) => s.id)).toEqual([
      'skill-gdm-science-skills-alphagenome-analysis',
      'skill-gdm-science-skills-variant-effect-predictor',
    ]);
  });

  it('does not activate unregistered directories, including the template', () => {
    const { catalog } = fixtureCatalog({ registrations: [GDM] });
    expect(catalog.packages.map((p) => p.id)).toEqual(['gdm-science-skills']);
    expect(catalog.skills.some((s) => s.dir.includes('other-science-pack'))).toBe(false);

    const production = buildBuiltinCatalog(readBuiltinSourcesFromDisk());
    expect(production.packages.some((p) => p.id === '_template')).toBe(false);
    expect(production.skills.some((s) => s.dir.includes('_template'))).toBe(false);
    expect(
      production.diagnostics.filter((d) => d.severity === 'error'),
    ).toEqual([]);
    expect(BUILTIN_PACKAGE_REGISTRATIONS.some((r) => r.id === '_template')).toBe(false);
  });

  it('reports a declared missing skill root while keeping valid roots', () => {
    const { catalog } = fixtureCatalog({
      registrations: [
        { kind: 'package', id: 'gdm-science-skills', skillRoots: ['skills', 'missing-root'] },
      ],
    });
    expect(catalog.skills).toHaveLength(2);
    const diagnostic = catalog.diagnostics.find((d) => d.code === 'skill-root-missing');
    expect(diagnostic).toBeDefined();
    expect(diagnostic?.path).toContain('missing-root');
  });

  it('validates declared WorkspacePlugin and APX integration paths without executing them', () => {
    const invalid = fixtureCatalog({
      registrations: [
        { kind: 'package', id: 'gdm-science-skills', workspacePlugins: ['../escape.json'] },
      ],
    });
    expect(invalid.catalog.diagnostics.some((d) => d.code === 'integration-path-invalid')).toBe(true);
    expect(invalid.catalog.skills).toHaveLength(2);

    const missing = fixtureCatalog({
      registrations: [
        {
          kind: 'package',
          id: 'gdm-science-skills',
          workspacePlugins: ['plugin.workspace.json'],
          apxManifests: ['apx/capability.json'],
        },
      ],
    });
    expect(missing.catalog.diagnostics.filter((d) => d.code === 'integration-path-missing')).toHaveLength(2);
    expect(missing.catalog.skills).toHaveLength(2);

    const tempBase = makeTempDir();
    writeTree(tempBase, {
      'plugins/integrated-pack/plugin.json': JSON.stringify({ name: 'Integrated Pack', version: '1.0.0' }),
      'plugins/integrated-pack/plugin.workspace.json': JSON.stringify({ id: 'integrated-pack' }),
      'plugins/integrated-pack/apx/capability.json': JSON.stringify({ id: 'integrated-capability' }),
      'plugins/integrated-pack/skills/integrated-skill/SKILL.md':
        '---\nname: Integrated Skill\ndescription: A skill in a package with declarative integrations.\n---\n\n# Integrated Skill\n\nBody.\n',
    });
    const sources = fixtureSources({
      baseDir: tempBase,
      logicalBase: 'src/builtins',
      registrations: [
        {
          kind: 'package',
          id: 'integrated-pack',
          workspacePlugins: ['plugin.workspace.json'],
          apxManifests: ['apx/capability.json'],
        },
      ],
    });
    const catalog = buildBuiltinCatalog(sources);
    expect(catalog.diagnostics).toEqual([]);
    expect(catalog.packages[0].contributions).toEqual({
      workspacePlugins: ['plugin.workspace.json'],
      apxManifests: ['apx/capability.json'],
    });
    expect(sources.watchedFiles.some((file) => file.endsWith('plugin.workspace.json'))).toBe(true);
  });

  it('uses sensible metadata defaults when plugin.json and optional frontmatter fields are absent', () => {
    const tempBase = makeTempDir();
    writeTree(tempBase, {
      'plugins/plain-pack/skills/plain-skill/SKILL.md':
        '---\nname: Plain Skill\ndescription: Minimal skill with only required frontmatter.\n---\n\n# Plain Skill\n\nDo the thing.\n',
    });
    const { catalog } = fixtureCatalog({
      baseDir: tempBase,
      logicalBase: 'src/builtins',
      registrations: [{ kind: 'package', id: 'plain-pack' }],
    });
    expect(catalog.diagnostics).toEqual([]);
    const pkg = catalog.packages[0];
    expect(pkg.metadata).toEqual({
      id: 'plain-pack',
      name: 'plain-pack',
      description: '',
      version: '0.0.0',
      keywords: [],
    });
    expect(pkg.provenance).toEqual({ kind: 'first-party', origin: 'ap-chat' });
    const skill = catalog.skills[0];
    expect(skill).toMatchObject({
      id: 'skill-plain-pack-plain-skill',
      name: 'Plain Skill',
      description: 'Minimal skill with only required frontmatter.',
      version: '0.0.0',
      category: 'general',
      icon: 'custom-core',
      enabled: true,
    });
    expect(skill.tags.length).toBeGreaterThan(0);
    expect(skill.license).toBeUndefined();
    expect(Object.keys(skill.frontmatter).sort()).toEqual(['description', 'name']);
  });

  it('omits skills of a disabled package and a disabled standalone root', () => {
    const disabled = fixtureCatalog({
      registrations: [{ kind: 'package', id: 'gdm-science-skills', enabled: false }],
    });
    expect(disabled.catalog.skills).toEqual([]);
    expect(disabled.catalog.packages).toHaveLength(1);
    expect(disabled.catalog.packages[0].enabled).toBe(false);
    expect(disabled.catalog.packages[0].skillIds).toEqual([]);

    const disabledStandalone = fixtureCatalog({
      registrations: [],
      standaloneRoots: [{ ...STANDALONE, enabled: false }],
    });
    expect(disabledStandalone.catalog.skills).toEqual([]);
    expect(disabledStandalone.catalog.diagnostics).toEqual([]);
  });
});

describe('built-in skill discovery', () => {
  it('exposes every SKILL.md skill in one package with stable namespaced ids', () => {
    const first = fixtureCatalog();
    const second = fixtureCatalog();
    expect(first.catalog.skills.map((s) => s.id)).toEqual([
      'skill-gdm-science-skills-alphagenome-analysis',
      'skill-gdm-science-skills-variant-effect-predictor',
    ]);
    expect(second.catalog.skills.map((s) => s.id)).toEqual(first.catalog.skills.map((s) => s.id));
    expect(first.catalog.skills.map((s) => s.name)).toEqual([
      'AlphaGenome Variant Analysis',
      'Variant Effect Predictor',
    ]);
    expect(first.catalog.skills[0].instructions.startsWith('---')).toBe(false);
    expect(first.catalog.skills[0].instructions).toContain('# AlphaGenome Variant Analysis');
    expect(first.catalog.skills[0].dir).toBe(
      'src/test/fixtures/builtins/plugins/gdm-science-skills/skills/alphagenome-analysis',
    );
    expect(first.catalog.skills[0].provenance).toEqual({
      kind: 'builtin-package',
      packageId: 'gdm-science-skills',
      packageName: 'Google DeepMind Science Skills',
      packageRoot: 'src/test/fixtures/builtins/plugins/gdm-science-skills',
      source: 'https://github.com/google-deepmind/science-skills',
    });
  });

  it('keeps the single deterministic id rule for packages, standalone skills and legacy slugs', () => {
    expect(
      resolveBuiltinSkillId({ packageId: 'gdm-science-skills', dirName: 'alphagenome-analysis' }),
    ).toBe('skill-gdm-science-skills-alphagenome-analysis');
    expect(resolveBuiltinSkillId({ dirName: 'standalone-data-check' })).toBe(
      'skill-standalone-data-check',
    );
    expect(resolveBuiltinSkillId({ dirName: 'Data Pipeline Expert' })).toBe(
      'skill-data-pipeline-expert',
    );
  });

  it('discovers standalone skills without an enclosing package', () => {
    const { catalog } = fixtureCatalog({
      registrations: [],
      standaloneRoots: [STANDALONE],
    });
    expect(catalog.diagnostics).toEqual([]);
    expect(catalog.packages).toEqual([]);
    expect(catalog.skills).toHaveLength(1);
    const skill = catalog.skills[0];
    expect(skill.id).toBe('skill-standalone-data-check');
    expect(skill.name).toBe('Standalone Data Check');
    expect(skill.files.map((f) => f.path)).toEqual(['references/checklist.md']);
    expect(skill.resources.map((r) => r.path)).toEqual(['references/checklist.md']);
    expect(skill.provenance).toEqual({
      kind: 'builtin-standalone',
      packageRoot: 'src/test/fixtures/builtins/skills',
    });
  });

  it('namespaces same-named skills from different packages without collisions', () => {
    const { catalog } = fixtureCatalog({ registrations: [GDM, OTHER] });
    expect(catalog.diagnostics).toEqual([]);
    const ids = catalog.skills.map((s) => s.id);
    expect(ids).toContain('skill-gdm-science-skills-alphagenome-analysis');
    expect(ids).toContain('skill-other-science-pack-alphagenome-analysis');
    const names = catalog.skills
      .filter((s) => s.name === 'AlphaGenome Variant Analysis')
      .map((s) => s.id);
    expect(names).toHaveLength(2);
    expect(catalog.skills.find((s) => s.id === 'skill-other-science-pack-alphagenome-analysis')?.instructions)
      .toContain('Different package, independent skill identity.');
  });

  it('isolates malformed skills and reports missing referenced resources', () => {
    const { catalog } = fixtureCatalog({
      registrations: [{ kind: 'package', id: 'broken-skill' }, GDM],
    });
    expect(catalog.skills.some((s) => s.dir.includes('/bad-skill'))).toBe(false);
    expect(catalog.skills.map((s) => s.id)).toContain('skill-broken-skill-missing-ref');
    expect(catalog.skills.map((s) => s.id)).toContain('skill-gdm-science-skills-alphagenome-analysis');

    const malformed = catalog.diagnostics.find((d) => d.code === 'invalid-skill-manifest');
    expect(malformed?.message).toContain('bad-skill');
    expect(malformed?.message).toMatch(/missing required name/);

    const missingRefSkill = catalog.skills.find((s) => s.id === 'skill-broken-skill-missing-ref');
    expect(missingRefSkill?.missingResources).toEqual(['references/absent.md']);
    const missingDiagnostic = catalog.diagnostics.find(
      (d) => d.code === 'missing-skill-resource' && d.subject === 'skill-broken-skill-missing-ref',
    );
    expect(missingDiagnostic).toBeDefined();
    expect(missingDiagnostic?.severity).toBe('warning');
  });

  it('reports duplicate skill identities with both conflicting directories', () => {
    const { catalog } = fixtureCatalog({
      registrations: [
        {
          kind: 'package',
          id: 'duplicate-skill-roots',
          skillRoots: ['skills', 'extra/skills'],
        },
      ],
    });
    const matching = catalog.skills.filter(
      (s) => s.id === 'skill-duplicate-skill-roots-shared-skill',
    );
    expect(matching).toHaveLength(1);
    expect(matching[0].name).toBe('Shared Skill First');
    const duplicate = catalog.diagnostics.find((d) => d.code === 'duplicate-skill-id');
    expect(duplicate).toBeDefined();
    expect(duplicate?.message).toContain('duplicate-skill-roots');
    expect(duplicate?.message).toContain('skills/shared-skill');
    expect(duplicate?.message).toContain('extra/skills/shared-skill');
  });

  it('parses multiline frontmatter scalars and list metadata', () => {
    const raw = [
      '---',
      'name: Multiline Skill',
      'description: >-',
      '  First line of the description',
      '  continues on the next line.',
      'tags:',
      '  - genomics',
      '  - methods',
      '---',
      '# Multiline Skill',
      '',
      'Body text.',
    ].join('\n');
    const parsed = parseSkillFrontmatter(raw);
    expect(parsed.meta.name).toBe('Multiline Skill');
    expect(parsed.meta.description).toBe('First line of the description continues on the next line.');
    expect(parsed.meta.tags).toBe('genomics, methods');
    expect(parsed.body.trim()).toBe('# Multiline Skill\n\nBody text.');
  });

  it('retains nested companion resource directories', () => {
    const tempBase = makeTempDir();
    writeTree(tempBase, {
      'plugins/nested-pack/plugin.json': JSON.stringify({ name: 'Nested Pack', version: '1.0.0' }),
      'plugins/nested-pack/skills/nested-skill/SKILL.md':
        '---\nname: Nested Skill\ndescription: Skill whose references live several directories deep.\n---\n\nRead [the deep notes](references/deep/nested/notes.md).\n',
      'plugins/nested-pack/skills/nested-skill/references/deep/nested/notes.md': '# Deep notes\n\nKept intact.\n',
    });
    const { catalog } = fixtureCatalog({
      baseDir: tempBase,
      logicalBase: 'src/builtins',
      registrations: [{ kind: 'package', id: 'nested-pack' }],
    });
    expect(catalog.diagnostics).toEqual([]);
    const skill = catalog.skills[0];
    expect(skill.files.map((f) => f.path)).toEqual(['references/deep/nested/notes.md']);
    expect(skill.resources.map((r) => r.path)).toEqual(['references/deep/nested/notes.md']);
    expect(skill.resources[0].content).toContain('Kept intact.');
    expect(skill.missingResources).toEqual([]);
  });
});

describe('built-in package resources and security', () => {
  it('loads SKILL.md instructions and companion references, scripts and assets', () => {
    const { catalog } = fixtureCatalog();
    const skill = catalog.skills.find((s) => s.id === 'skill-gdm-science-skills-alphagenome-analysis')!;
    expect(skill.instructions).toContain('Read [the method notes](references/methods.md)');
    expect(skill.files.map((f) => f.path)).toEqual([
      'assets/model_card.txt',
      'assets/structure.png',
      'references/methods.md',
      'scripts/analyze_variant.py',
    ]);
    const script = skill.files.find((f) => f.path === 'scripts/analyze_variant.py');
    expect(script?.isExecutable).toBe(true);
    expect(script?.isText).toBe(true);
    const binary = skill.files.find((f) => f.path === 'assets/structure.png');
    expect(binary?.isText).toBe(false);
    expect(binary?.isExecutable).toBe(false);
    expect(skill.resources.map((r) => r.path)).toEqual([
      'references/methods.md',
      'scripts/analyze_variant.py',
      'assets/model_card.txt',
    ]);
    expect(skill.resources.find((r) => r.path === 'references/methods.md')?.content).toContain(
      'Scores are relative predictions.',
    );
  });

  it('never injects binary resources into load_skill context', async () => {
    const library = fixtureLibrary();
    const executor = new ServerToolExecutor({
      loadLibrary: () => library,
      resolveScript: (ref, scriptPath) => resolveSkillScript(ref, scriptPath, { library }),
      readSkillFile: (ref, filePath) => getSkillFileContent(ref, filePath, { library }),
    });
    const result = await executor.executeTool(
      {
        id: 'call-load',
        toolName: 'load_skill',
        arguments: { name: 'skill-gdm-science-skills-alphagenome-analysis' },
        status: 'pending_approval',
      },
      'conv-1',
      'run-1',
      true,
      true,
      undefined,
      'user-1',
    );
    expect(result.isError).toBe(false);
    const output = String(result.output);
    expect(output).toContain('<skill name="AlphaGenome Variant Analysis" id="skill-gdm-science-skills-alphagenome-analysis">');
    expect(output).toContain('assets/structure.png');
    expect(output).not.toContain('<resource path="assets/structure.png">');
    expect(output).toContain('<resource path="references/methods.md">');
    expect(output).toContain('fixture-score');
  });

  it('resolves read_skill_file and run_skill_script for package skills and rejects traversal', async () => {
    const library = fixtureLibrary();
    const skillId = 'skill-gdm-science-skills-alphagenome-analysis';
    const reference = getSkillFileContent(skillId, 'references/methods.md', { library });
    expect(reference.ok).toBe(true);
    if (reference.ok) {
      expect(reference.path).toBe('references/methods.md');
      expect(reference.content).toContain('Scores are relative predictions.');
      expect(reference.isText).toBe(true);
    }

    const legacyAlias = getSkillFileContent('AlphaGenome Variant Analysis', 'references/methods.md', { library });
    expect(legacyAlias.ok).toBe(true);

    const binary = getSkillFileContent(skillId, 'assets/structure.png', { library });
    expect(binary.ok).toBe(true);
    if (binary.ok) {
      expect(binary.isText).toBe(false);
      expect(binary.content.length).toBeGreaterThan(0);
    }

    const traversal = getSkillFileContent(skillId, '../../plugins/other-science-pack/plugin.json', { library });
    expect(traversal.ok).toBe(false);
    if (!traversal.ok) expect(traversal.error).toMatch(/escapes the skill directory/i);

    const script = resolveSkillScript(skillId, 'scripts/analyze_variant.py', { library });
    expect(script.ok).toBe(true);
    if (script.ok) {
      expect(script.language).toBe('python');
      expect(script.path).toBe('scripts/analyze_variant.py');
      expect(script.content).toContain('fixture-score');
      expect(script.absolutePath).toContain('src/test/fixtures/builtins/plugins/gdm-science-skills/skills/alphagenome-analysis');
    }

    const escapingScript = resolveSkillScript(skillId, '../../../other-science-pack/plugin.json', { library });
    expect(escapingScript.ok).toBe(false);

    const executor = new ServerToolExecutor({
      loadLibrary: () => library,
      resolveScript: (ref, scriptPath) => resolveSkillScript(ref, scriptPath, { library }),
      readSkillFile: (ref, filePath) => getSkillFileContent(ref, filePath, { library }),
    });
    const toolResult = await executor.executeTool(
      {
        id: 'call-read',
        toolName: 'read_skill_file',
        arguments: { skill: skillId, path: 'references/methods.md' },
        status: 'pending_approval',
      },
      'conv-1',
      'run-1',
      true,
      true,
      undefined,
      'user-1',
    );
    expect(toolResult.isError).toBe(false);
    expect(String(toolResult.output)).toContain('<skill_file skill="AlphaGenome Variant Analysis" path="references/methods.md"');
    expect(String(toolResult.output)).toContain('Scores are relative predictions.');

    const blockedTraversal = await executor.executeTool(
      {
        id: 'call-read-escape',
        toolName: 'read_skill_file',
        arguments: { skill: skillId, path: '../../etc/passwd' },
        status: 'pending_approval',
      },
      'conv-1',
      'run-1',
      true,
      true,
      undefined,
      'user-1',
    );
    expect(blockedTraversal.isError).toBe(true);
    expect(String(blockedTraversal.output)).toMatch(/escapes the skill directory/i);
  });

  it('refuses to resolve scripts for skills disabled by the enablement overlay', () => {
    const library = fixtureLibrary();
    const skillId = 'skill-gdm-science-skills-alphagenome-analysis';
    const empty = createEmptyBuiltinEnablementState();

    const skillDisabled = setBuiltinSkillEnabledInState(empty, skillId, false);
    const rejectedSkill = resolveSkillScript(skillId, 'scripts/analyze_variant.py', {
      library,
      pluginState: skillDisabled,
    });
    expect(rejectedSkill.ok).toBe(false);
    if (!rejectedSkill.ok) expect(rejectedSkill.error).toMatch(/disabled by plugin enablement settings/);

    const packageDisabled = setBuiltinPackageEnabledInState(empty, 'gdm-science-skills', false);
    const rejectedPackage = resolveSkillScript(skillId, 'scripts/analyze_variant.py', {
      library,
      pluginState: packageDisabled,
    });
    expect(rejectedPackage.ok).toBe(false);

    const sibling = resolveSkillScript(skillId, 'scripts/analyze_variant.py', {
      library,
      pluginState: setBuiltinSkillEnabledInState(empty, 'skill-gdm-science-skills-variant-effect-predictor', false),
    });
    expect(sibling.ok).toBe(true);
  });

  it('reports markdown references that escape the skill directory', () => {
    const tempBase = makeTempDir();
    writeTree(tempBase, {
      'plugins/escape-ref/plugin.json': JSON.stringify({ name: 'Escape Ref', version: '1.0.0' }),
      'plugins/escape-ref/skills/escape-skill/SKILL.md':
        '---\nname: Escape Skill\ndescription: Skill that links outside its own directory.\n---\n\nRead [the secret](../../../secret.txt).\n',
    });
    const { catalog } = fixtureCatalog({
      baseDir: tempBase,
      logicalBase: 'src/builtins',
      registrations: [{ kind: 'package', id: 'escape-ref' }],
    });
    const skill = catalog.skills[0];
    expect(skill.missingResources).toEqual(['../../../secret.txt (escapes the skill directory)']);
    expect(catalog.diagnostics.some((d) => d.code === 'missing-skill-resource')).toBe(true);
  });

  it('rejects symlinks that escape a package or skill directory', () => {
    const outside = makeTempDir();
    fs.writeFileSync(path.join(outside, 'secret.md'), 'TOP SECRET', 'utf-8');

    const tempBase = makeTempDir();
    writeTree(tempBase, {
      'plugins/symlink-pack/plugin.json': JSON.stringify({ name: 'Symlink Pack', version: '1.0.0' }),
      'plugins/symlink-pack/skills/link-skill/SKILL.md':
        '---\nname: Link Skill\ndescription: Skill with a symlinked reference directory.\n---\n\nRead [secret](references/secret.md).\n',
    });
    fs.symlinkSync(outside, path.join(tempBase, 'plugins/symlink-pack/skills/link-skill/references'), 'dir');

    const skillSources = fixtureSources({
      baseDir: tempBase,
      logicalBase: 'src/builtins',
      registrations: [{ kind: 'package', id: 'symlink-pack' }],
    });
    const skillCatalog = buildBuiltinCatalog(skillSources);
    const escapeDiagnostic = skillCatalog.diagnostics.find((d) => d.code === 'symlink-escape');
    expect(escapeDiagnostic).toBeDefined();
    expect(escapeDiagnostic?.message).toContain('points outside the skill directory');
    const skill = skillCatalog.skills[0];
    expect(skill.files.some((f) => f.path.includes('secret.md'))).toBe(false);
    expect(skill.resources.some((r) => r.content.includes('TOP SECRET'))).toBe(false);

    const packageBase = makeTempDir();
    writeTree(packageBase, { 'plugins/.keep': '' });
    const outsidePackage = path.join(outside, 'package-root');
    writeTree(outsidePackage, {
      'plugin.json': JSON.stringify({ name: 'Escaped Package', version: '1.0.0' }),
      'skills/escaped-skill/SKILL.md':
        '---\nname: Escaped Skill\ndescription: Should never be discovered.\n---\n\n# Escaped\n',
    });
    fs.symlinkSync(outsidePackage, path.join(packageBase, 'plugins/escaped-pack'), 'dir');
    const packageSources = fixtureSources({
      baseDir: packageBase,
      logicalBase: 'src/builtins',
      registrations: [{ kind: 'package', id: 'escaped-pack' }],
    });
    const packageCatalog = buildBuiltinCatalog(packageSources);
    expect(packageCatalog.packages).toEqual([]);
    expect(packageCatalog.skills).toEqual([]);
    expect(packageCatalog.diagnostics.some((d) => d.code === 'symlink-escape')).toBe(true);
  });

  it('resolves logical built-in directories against packaged production bases', () => {
    const tempBase = makeTempDir();
    const packagedRoot = path.join(tempBase, 'dist', 'builtins');
    const skillDir = path.join(packagedRoot, 'plugins', 'packaged-skill', 'skills', 'demo');
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '# Demo', 'utf-8');
    const resolved = resolveBuiltinDirectoryInBases(
      'src/builtins/plugins/packaged-skill/skills/demo',
      [packagedRoot],
    );
    expect(resolved).toBe(fs.realpathSync(skillDir));
    expect(
      resolveBuiltinDirectoryInBases('src/builtins/../secret', [packagedRoot]),
    ).toBeNull();
    expect(
      resolveBuiltinDirectoryInBases('/etc/passwd', [packagedRoot]),
    ).toBeNull();
  });

  it('enforces per-file and per-skill resource budgets', () => {
    const tempBase = makeTempDir();
    const middle = 'x'.repeat(200 * 1024);
    const huge = 'h'.repeat(300 * 1024);
    writeTree(tempBase, {
      'plugins/budget-pack/plugin.json': JSON.stringify({ name: 'Budget Pack', version: '1.0.0' }),
      'plugins/budget-pack/skills/budget-skill/SKILL.md':
        '---\nname: Budget Skill\ndescription: Skill with large companion files to test resource budgets.\n---\n\nRead [a](references/a.md), [b](references/b.md), [c](references/c.md) and `references/huge.md`.\n',
      'plugins/budget-pack/skills/budget-skill/references/a.md': middle,
      'plugins/budget-pack/skills/budget-skill/references/b.md': middle,
      'plugins/budget-pack/skills/budget-skill/references/c.md': middle,
      'plugins/budget-pack/skills/budget-skill/references/huge.md': huge,
    });
    const { catalog } = fixtureCatalog({
      baseDir: tempBase,
      logicalBase: 'src/builtins',
      registrations: [{ kind: 'package', id: 'budget-pack' }],
    });
    const skill = catalog.skills[0];
    expect(skill.files.map((f) => f.path)).toEqual([
      'references/a.md',
      'references/b.md',
      'references/c.md',
      'references/huge.md',
    ]);
    expect(skill.files.find((f) => f.path === 'references/huge.md')?.bytes).toBe(huge.length);
    expect(skill.resources.map((r) => r.path)).toEqual(['references/a.md', 'references/b.md']);
    const total = skill.resources.reduce((sum, resource) => sum + resource.bytes, 0);
    expect(total).toBeLessThanOrEqual(512 * 1024);
    expect(skill.resources.some((r) => r.path === 'references/huge.md')).toBe(false);
    expect(skill.missingResources).toEqual([
      'references/c.md (skill resources exceed 524288 bytes; split the skill)',
    ]);
  });

  it('does not execute package scripts or evaluate metadata during discovery', () => {
    const tempBase = makeTempDir();
    const marker = path.join(tempBase, 'script-ran.marker');
    writeTree(tempBase, {
      'plugins/quiet-pack/plugin.json': JSON.stringify({
        name: 'Quiet Pack',
        version: '1.0.0',
        description: 'No code should run.',
        exec: 'process.exit(1)',
      }),
      'plugins/quiet-pack/skills/quiet-skill/SKILL.md':
        '---\nname: Quiet Skill\ndescription: Discovery must not run this script.\n---\n\nUse `scripts/write_marker.py`.\n',
      'plugins/quiet-pack/skills/quiet-skill/scripts/write_marker.py':
        `from pathlib import Path\nPath(${JSON.stringify(marker)}).write_text("ran")\n`,
    });
    const { catalog } = fixtureCatalog({
      baseDir: tempBase,
      logicalBase: 'src/builtins',
      registrations: [{ kind: 'package', id: 'quiet-pack' }],
    });
    expect(catalog.diagnostics).toEqual([]);
    expect(catalog.skills).toHaveLength(1);
    expect(fs.existsSync(marker)).toBe(false);
  });
});

describe('built-in runtime integration', () => {
  it('selects package skills by relevance across chat, agent, research and swarm modes', () => {
    const library = fixtureLibrary();
    const task = 'interpret a non-coding genomic variant score with AlphaGenome and cite the method notes';
    for (const mode of ['chat', 'agent', 'research', 'swarm'] as const) {
      const selection = selectSkills(library.skills, task, undefined, { mode });
      const ids = selection.selected.map((s) => s.id);
      expect(ids, mode).toContain('skill-gdm-science-skills-alphagenome-analysis');
    }

    const selection = selectSkills(library.skills, task, undefined, { mode: 'agent' });
    const block = renderSkillBlock({
      mode: 'inline',
      selected: selection.selected,
      catalog: library.skills,
      userText: task,
      composition: selection.composition,
    });
    expect(block).toContain('skill-gdm-science-skills-alphagenome-analysis');
    expect(block).toContain('Use this skill when the user asks to score or interpret a non-coding variant.');
    expect(block).not.toContain('Same display name and directory as the GDM fixture');

    const catalogBlock = renderSkillBlock({
      mode: 'progressive',
      selected: selection.selected,
      catalog: library.skills,
      userText: task,
      composition: selection.composition,
    });
    expect(catalogBlock).toContain('AlphaGenome Variant Analysis');
    expect(catalogBlock).not.toContain('<instructions>');
  });

  it('keeps disabled skills out of composition and selection', () => {
    const { catalog } = fixtureCatalog();
    const descriptor = catalog.skills[0];
    const disabledSkill = { ...builtinDescriptorToSkill(descriptor), enabled: false };
    const plan = composeSkills([disabledSkill], 'interpret a non-coding genomic variant with AlphaGenome', {
      mode: 'agent',
    });
    expect(plan.selections).toEqual([]);
    expect(plan.omitted.some((entry) => entry.reason === 'disabled')).toBe(true);

    const library = fixtureLibrary({ registrations: [{ kind: 'package', id: 'gdm-science-skills', enabled: false }] });
    expect(library.skills).toEqual([]);
  });

  it('keeps browser and server catalogs in agreement for the same package', () => {
    const { sources, catalog } = fixtureCatalog();
    const browserSkills = builtinCatalogToSkills(catalog);
    const serverLibrary = discoverSkills({ dirs: [], builtinSources: sources, cwd: process.cwd() });
    expect(serverLibrary.errors).toEqual([]);
    const serverSkills = serverLibrary.skills.map(toAppSkill);

    const summarize = (skill: ReturnType<typeof toAppSkill>) => ({
      id: skill.id,
      name: skill.name,
      description: skill.description,
      instructions: skill.instructions,
      dir: skill.dir,
      enabled: skill.enabled,
      isBuiltin: skill.isBuiltin,
      packageId: skill.packageId,
      provenance: skill.provenance,
      files: (skill.files ?? []).map((file) => ({ path: file.path, bytes: file.bytes, isText: file.isText, isExecutable: Boolean(file.isExecutable) })),
      resources: (skill.resources ?? []).map((resource) => ({ path: resource.path, bytes: resource.bytes, content: resource.content })),
      missingResources: skill.missingResources ?? [],
    });

    expect(browserSkills.map(summarize)).toEqual(serverSkills.map(summarize));

    const loaded = builtinDescriptorToLoadedSkill(catalog.skills[0]);
    expect(loaded.id).toBe(catalog.skills[0].id);
    expect(loaded.instructions).toBe(catalog.skills[0].instructions);
    expect(loaded.provenance).toEqual(catalog.skills[0].provenance);
  });

  it('keeps existing built-in, imported and packaged skills in one catalog', () => {
    const { catalog } = fixtureCatalog();
    const packageSkills = builtinCatalogToSkills(catalog);
    const ids = new Set([...BUILTIN_SKILLS.map((s) => s.id), ...packageSkills.map((s) => s.id)]);
    expect(ids.has('skill-frontend-design')).toBe(true);
    expect(ids.has('skill-transition-craft')).toBe(true);
    expect(ids.has('skill-make-interfaces-feel-better')).toBe(true);
    expect(ids.has('skill-gdm-science-skills-alphagenome-analysis')).toBe(true);
    expect(BUILTIN_SKILLS.filter((s) => s.id === 'skill-frontend-design')).toHaveLength(1);
  });

  it('preserves existing .agents/skills discovery alongside built-ins', () => {
    const library = discoverSkills({ dirs: ['.agents/skills'] });
    expect(library.errors).toEqual([]);
    const ids = library.skills.map((s) => s.id);
    expect(ids).toContain('skill-transition-craft');
    expect(ids).toContain('skill-make-interfaces-feel-better');
    expect(new Set(ids).size).toBe(ids.length);
  });
});
