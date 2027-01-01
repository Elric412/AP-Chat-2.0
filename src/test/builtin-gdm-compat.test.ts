import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { readBuiltinSourcesFromDisk } from '../builtins/node-reader';
import { buildBuiltinCatalog } from '../builtins/catalog';
import { builtinCatalogToSkills } from '../builtins/catalog-bridge';
import type { BuiltinPackageRegistration } from '../builtins/types';
import { normalizeBuiltinRegistrations } from '../builtins/registry';
import { discoverSkills, toAppSkill } from '../server/skills/loader';

const FIXTURES = path.resolve(process.cwd(), 'src/test/fixtures/builtins');
const GDM_ROOT = path.join(FIXTURES, 'plugins/gdm-science-skills');

describe('GDM Science Skills compatibility fixture', () => {
  it('registers one upstream-shaped package and discovers multiple independent skills and resources', () => {
    const registration: BuiltinPackageRegistration = { kind: 'package', id: 'gdm-science-skills' };
    const sources = readBuiltinSourcesFromDisk({
      baseDir: FIXTURES,
      registrations: [registration],
      standaloneRoots: [],
    });
    const catalog = buildBuiltinCatalog(sources);

    expect(catalog.diagnostics).toEqual([]);
    expect(catalog.packages).toHaveLength(1);
    expect(catalog.packages[0].metadata.author).toEqual({
      name: 'Google DeepMind',
      email: 'science-skills@example.org',
      url: 'https://deepmind.google',
    });
    expect(catalog.packages[0].metadata.license).toBe('Apache-2.0');
    expect(catalog.skills.map((skill) => skill.id)).toEqual([
      'skill-gdm-science-skills-alphagenome-analysis',
      'skill-gdm-science-skills-variant-effect-predictor',
    ]);

    const alpha = catalog.skills.find((skill) => skill.id === 'skill-gdm-science-skills-alphagenome-analysis');
    expect(alpha?.name).toBe('AlphaGenome Variant Analysis');
    expect(alpha?.description).toContain('AlphaGenome-style scores');
    expect(alpha?.instructions).toContain('Run `scripts/analyze_variant.py` only after sandbox execution is authorized.');
    expect(alpha?.files.map((file) => file.path)).toEqual([
      'assets/model_card.txt',
      'assets/structure.png',
      'references/methods.md',
      'scripts/analyze_variant.py',
    ]);
    expect(alpha?.resources.map((resource) => resource.path)).toEqual([
      'references/methods.md',
      'scripts/analyze_variant.py',
      'assets/model_card.txt',
    ]);
    expect(alpha?.missingResources).toEqual([]);

    const predictor = catalog.skills.find((skill) => skill.id === 'skill-gdm-science-skills-variant-effect-predictor');
    expect(predictor?.files.map((file) => file.path)).toEqual(['references/output.md']);
    expect(predictor?.resources.map((resource) => resource.path)).toEqual(['references/output.md']);
    expect(predictor?.version).toBe('1.2.0');
  });

  it('discovers skills without changing upstream SKILL.md files, plugin.json or attribution files', () => {
    const pluginJson = fs.readFileSync(path.join(GDM_ROOT, 'plugin.json'), 'utf-8');
    expect(JSON.parse(pluginJson).name).toBe('Google DeepMind Science Skills');
    expect(fs.existsSync(path.join(GDM_ROOT, 'README.md'))).toBe(true);
    expect(fs.existsSync(path.join(GDM_ROOT, 'LICENSE'))).toBe(true);
    expect(fs.existsSync(path.join(GDM_ROOT, 'SKILL_LICENSES.md'))).toBe(true);

    const first = buildBuiltinCatalog(
      readBuiltinSourcesFromDisk({
        baseDir: FIXTURES,
        registrations: [{ kind: 'package', id: 'gdm-science-skills' }],
        standaloneRoots: [],
      }),
    );
    const second = buildBuiltinCatalog(
      readBuiltinSourcesFromDisk({
        baseDir: FIXTURES,
        registrations: [{ kind: 'package', id: 'gdm-science-skills' }],
        standaloneRoots: [],
      }),
    );
    expect(second.skills.map((skill) => skill.id)).toEqual(first.skills.map((skill) => skill.id));
    expect(second.skills.map((skill) => skill.hash)).toEqual(first.skills.map((skill) => skill.hash));
  });

  it('agrees between browser catalog mapping and server library loading', () => {
    const sources = readBuiltinSourcesFromDisk({
      baseDir: FIXTURES,
      registrations: [{ kind: 'package', id: 'gdm-science-skills' }],
      standaloneRoots: [],
    });
    const catalog = buildBuiltinCatalog(sources);
    const browser = builtinCatalogToSkills(catalog);
    const server = discoverSkills({ dirs: [], builtinSources: sources }).skills.map(toAppSkill);

    expect(browser.map((skill) => skill.id)).toEqual(server.map((skill) => skill.id));
    for (const browserSkill of browser) {
      const serverSkill = server.find((candidate) => candidate.id === browserSkill.id);
      expect(serverSkill).toBeDefined();
      expect(serverSkill?.name).toBe(browserSkill.name);
      expect(serverSkill?.description).toBe(browserSkill.description);
      expect(serverSkill?.instructions).toBe(browserSkill.instructions);
      expect(serverSkill?.dir).toBe(browserSkill.dir);
      expect(serverSkill?.packageId).toBe(browserSkill.packageId);
      expect(serverSkill?.provenance).toEqual(browserSkill.provenance);
      expect(serverSkill?.missingResources ?? []).toEqual(browserSkill.missingResources ?? []);
      expect((serverSkill?.files ?? []).map((file) => file.path)).toEqual(
        (browserSkill.files ?? []).map((file) => file.path),
      );
      expect((serverSkill?.resources ?? []).map((resource) => resource.path)).toEqual(
        (browserSkill.resources ?? []).map((resource) => resource.path),
      );
    }
  });

  it('validates the production registration list and keeps template directories unregistered', () => {
    const defaults = normalizeBuiltinRegistrations();
    expect(defaults.diagnostics.filter((diagnostic) => diagnostic.severity === 'error')).toEqual([]);
    expect(defaults.packages.some((pkg) => pkg.id === '_template')).toBe(false);
    expect(defaults.standalone.map((root) => root.root)).toContain('skills');
    const templateDir = path.resolve(process.cwd(), 'src/builtins/plugins/_template');
    expect(fs.existsSync(path.join(templateDir, 'README.md'))).toBe(true);
    expect(fs.existsSync(path.join(templateDir, 'plugin.json'))).toBe(true);
    const templateSkillDirs = fs
      .readdirSync(path.join(templateDir, 'skills'), { withFileTypes: true })
      .filter((entry) => entry.isDirectory());
    expect(templateSkillDirs).toEqual([]);
  });
});
