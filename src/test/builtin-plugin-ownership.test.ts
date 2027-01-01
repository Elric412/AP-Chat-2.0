import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BUILTIN_CATALOG_SNAPSHOT } from '../builtins/assets';
import {
  BUILTIN_PACKAGES,
  BUILTIN_STANDALONE_SKILLS,
  runtimeBuiltinPluginSkills,
} from '../builtins/catalog-bridge';
import { buildBuiltinCatalog } from '../builtins/catalog';
import {
  createEmptyBuiltinEnablementState,
  mergeBuiltinEnablementStates,
  parseBuiltinEnablementState,
  resolveRuntimeSkillIndex,
  setBuiltinPackageEnabledInState,
  setBuiltinSkillEnabledInState,
} from '../builtins/enablement';
import { packageResourceAccess } from '../builtins/package-resources';
import {
  readBuiltinPackageResource,
  readBuiltinSourcesFromDisk,
} from '../builtins/node-reader';
import { selectSkills } from '../server/skills/loader';
import {
  clearSkillCache,
  discoverSkills,
  getSkillFileContent,
  toAppSkill,
} from '../server/skills/loader';
import { BUILTIN_SKILLS } from '../constants/built-in-skills';
import { DurableStore } from '../server/storage/durable-store';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-chat-ownership-'));
  tempDirs.push(dir);
  return dir;
}

function writeTree(root: string, files: Record<string, string>): void {
  for (const [relative, content] of Object.entries(files)) {
    const abs = path.join(root, ...relative.split('/'));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  clearSkillCache();
});

describe('built-in plugin ownership', () => {
  it('A: discovers every immediate plugin folder and uses exact folder names', () => {
    const sources = readBuiltinSourcesFromDisk();
    const catalog = buildBuiltinCatalog(sources);
    const diskFolders = fs
      .readdirSync(path.join(process.cwd(), 'src/builtins/plugins'), { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('_') && !entry.name.startsWith('.'))
      .map((entry) => entry.name)
      .sort();
    expect(catalog.packages.map((pkg) => pkg.folderName).sort()).toEqual(diskFolders);
    for (const pkg of catalog.packages) {
      expect(pkg.displayName).toBe(pkg.folderName);
      expect(pkg.id).toMatch(/^[a-z0-9-]+$/);
      expect(pkg.folderName).not.toContain('_');
    }
    expect(catalog.packages.some((pkg) => pkg.displayName === 'K-Dense Scientific Agent Skills')).toBe(true);
    expect(catalog.packages.some((pkg) => pkg.displayName === 'Superpowers')).toBe(true);
    expect(catalog.packages.some((pkg) => pkg.displayName === 'Emil-Stack')).toBe(true);
    expect(catalog.packages.some((pkg) => pkg.id === 'template')).toBe(false);
  });

  it('A: preserves spaces, uppercase, apostrophes and punctuation in a folder name', () => {
    const tempBase = makeTempDir();
    writeTree(tempBase, {
      "plugins/Emil's Fine Stack!/skills/probe-skill/SKILL.md":
        '---\nname: Probe Skill\ndescription: Probe skill inside an apostrophe package.\n---\n\n# Probe Skill\n\nUse it.\n',
    });
    const sources = readBuiltinSourcesFromDisk({
      baseDir: tempBase,
      logicalBase: 'src/builtins',
      standaloneRoots: [],
    });
    const catalog = buildBuiltinCatalog(sources);
    expect(catalog.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    expect(catalog.packages).toHaveLength(1);
    expect(catalog.packages[0].folderName).toBe("Emil's Fine Stack!");
    expect(catalog.packages[0].displayName).toBe("Emil's Fine Stack!");
    expect(catalog.packages[0].id).toBe('emil-s-fine-stack');
    expect(catalog.packages[0].skillCount).toBe(1);
    expect(catalog.packages[0].owned.skills[0].ownerPluginId).toBe(catalog.packages[0].id);
    expect(catalog.packages[0].owned.skills[0].ownership).toBe('plugin');
  });

  it('B: every child skill belongs to its package and never becomes standalone', () => {
    const catalog = buildBuiltinCatalog(readBuiltinSourcesFromDisk());
    const standaloneIds = new Set(catalog.standaloneSkills.map((skill) => skill.id));
    const pluginIds = new Set<string>();
    for (const pkg of catalog.packages) {
      expect(pkg.owned.skills.length).toBe(pkg.skillCount);
      expect(new Set(pkg.skillIds).size).toBe(pkg.skillCount);
      for (const skill of pkg.owned.skills) {
        expect(skill.ownerPluginId).toBe(pkg.id);
        expect(skill.ownership).toBe('plugin');
        expect(skill.packageRelativePath.startsWith('skills/')).toBe(true);
        expect(skill.provenance.packageId).toBe(pkg.id);
        expect(skill.sourcePath.startsWith(pkg.root)).toBe(true);
        expect(standaloneIds.has(skill.id)).toBe(false);
        expect(pluginIds.has(skill.id)).toBe(false);
        pluginIds.add(skill.id);
      }
    }
    const kDense = catalog.packages.find((pkg) => pkg.id === 'k-dense-scientific-agent-skills');
    expect(kDense?.skillCount).toBeGreaterThan(100);
    expect(kDense?.owned.skills.every((skill) => skill.ownerPluginId === 'k-dense-scientific-agent-skills')).toBe(true);
    const superpowers = catalog.packages.find((pkg) => pkg.id === 'superpowers');
    expect(superpowers?.skillCount).toBeGreaterThan(0);
    expect(superpowers?.owned.skills.every((skill) => skill.ownerPluginId === 'superpowers')).toBe(true);
    const emil = catalog.packages.find((pkg) => pkg.id === 'emil-stack');
    expect(emil?.owned.skills.length).toBeGreaterThan(0);
    expect(emil?.owned.skills.every((skill) => skill.ownerPluginId === 'emil-stack')).toBe(true);
  });

  it('C: J-Space and other standalone skills stay independent and out of package skills', () => {
    const catalog = buildBuiltinCatalog(readBuiltinSourcesFromDisk());
    const standalone = catalog.standaloneSkills;
    expect(standalone.map((skill) => skill.id)).toContain('skill-j-space');
    expect(standalone.every((skill) => skill.ownership === 'standalone' && !skill.ownerPluginId)).toBe(true);
    const runtimePluginIds = new Set(
      catalog.skills.filter((skill) => skill.ownership === 'plugin').map((skill) => skill.id),
    );
    for (const skill of standalone) expect(runtimePluginIds.has(skill.id)).toBe(false);
    expect(BUILTIN_STANDALONE_SKILLS.map((skill) => skill.id)).toEqual(standalone.map((skill) => skill.id));
    expect(BUILTIN_SKILLS.some((skill) => skill.id === 'skill-j-space')).toBe(true);
    const packageSkillIds = new Set(catalog.packages.flatMap((pkg) => pkg.skillIds));
    expect(BUILTIN_SKILLS.some((skill) => packageSkillIds.has(skill.id))).toBe(false);
  });

  it('D: packages expose their own skills, scripts, references and requirements without cross-package leakage', () => {
    const catalog = buildBuiltinCatalog(readBuiltinSourcesFromDisk());
    const kDense = catalog.packages.find((pkg) => pkg.id === 'k-dense-scientific-agent-skills')!;
    expect(kDense.owned.skills.length).toBeGreaterThan(0);
    expect(kDense.owned.references.length + kDense.owned.scripts.length).toBeGreaterThan(0);
    expect(kDense.owned.requirements.length).toBeGreaterThan(0);
    for (const contribution of [
      ...kDense.owned.tools,
      ...kDense.owned.commands,
      ...kDense.owned.workflows,
      ...kDense.owned.scripts,
      ...kDense.owned.references,
      ...kDense.owned.assets,
      ...kDense.owned.resources,
    ]) {
      expect(contribution.ownerPluginId).toBe(kDense.id);
      expect(contribution.sourcePath.startsWith(kDense.root)).toBe(true);
    }

    const superpowers = catalog.packages.find((pkg) => pkg.id === 'superpowers')!;
    expect(superpowers.owned.skills.length).toBeGreaterThan(0);
    expect(superpowers.owned.workflows.length).toBeGreaterThan(0);
    expect(superpowers.owned.skills.every((skill) => skill.ownerPluginId === 'superpowers')).toBe(true);
    expect(superpowers.owned.resources.every((resource) => resource.ownerPluginId === 'superpowers')).toBe(true);

    const emil = catalog.packages.find((pkg) => pkg.id === 'emil-stack')!;
    expect(emil.owned.skills.every((skill) => skill.ownerPluginId === 'emil-stack')).toBe(true);
    expect(emil.owned.resources.every((resource) => resource.ownerPluginId === 'emil-stack')).toBe(true);

    const state = createEmptyBuiltinEnablementState();
    expect(packageResourceAccess(catalog, kDense.id, 'skills', state).ok).toBe(true);
    expect(packageResourceAccess(catalog, kDense.id, '../Superpowers/SKILL.md', state).ok).toBe(false);
    expect(packageResourceAccess(catalog, kDense.id, '..\\Superpowers\\SKILL.md', state).ok).toBe(false);
    expect(packageResourceAccess(catalog, 'unknown-package', 'SKILL.md', state).ok).toBe(false);
    const sampleFile = kDense.owned.skills.flatMap((skill) => skill.files).find((file) => file.isText);
    expect(sampleFile).toBeDefined();
    if (sampleFile) {
      const read = readBuiltinPackageResource(
        kDense.id,
        `${kDense.owned.skills.find((skill) => skill.files.includes(sampleFile))!.packageRelativePath}/${sampleFile.path}`,
      );
      expect(read.ok).toBe(true);
    }
  });

  it('E: disabling a package withdraws all its contributions and re-enabling restores them', () => {
    const catalog = buildBuiltinCatalog(readBuiltinSourcesFromDisk());
    const empty = createEmptyBuiltinEnablementState();
    const enabledIds = resolveRuntimeSkillIndex(catalog, empty).map((skill) => skill.id);
    const disabled = setBuiltinPackageEnabledInState(empty, 'k-dense-scientific-agent-skills', false);
    const afterDisable = resolveRuntimeSkillIndex(catalog, disabled);
    expect(afterDisable.some((skill) => skill.ownerPluginId === 'k-dense-scientific-agent-skills')).toBe(false);
    expect(afterDisable.some((skill) => skill.ownerPluginId === 'superpowers')).toBe(true);
    expect(afterDisable.some((skill) => skill.ownership === 'standalone')).toBe(true);
    expect(afterDisable.length).toBeLessThan(enabledIds.length);

    const library = discoverSkills({ builtinEnablement: disabled });
    expect(library.skills.some((skill) => skill.ownerPluginId === 'k-dense-scientific-agent-skills')).toBe(false);
    expect(library.skills.some((skill) => skill.ownerPluginId === 'superpowers')).toBe(true);

    const restored = setBuiltinPackageEnabledInState(disabled, 'k-dense-scientific-agent-skills', true);
    const afterRestore = resolveRuntimeSkillIndex(catalog, restored);
    expect(afterRestore.map((skill) => skill.id)).toEqual(enabledIds);

    const packageAccess = packageResourceAccess(catalog, 'k-dense-scientific-agent-skills', 'skills', disabled);
    expect(packageAccess.ok).toBe(false);
    if (!packageAccess.ok) expect(packageAccess.code).toBe('resource-disabled');

    const persisted = parseBuiltinEnablementState(JSON.stringify(disabled));
    expect(persisted.packages['k-dense-scientific-agent-skills']?.enabled).toBe(false);
    const merged = mergeBuiltinEnablementStates(
      disabled,
      setBuiltinPackageEnabledInState(empty, 'k-dense-scientific-agent-skills', true, Date.now() + 10_000),
    );
    expect(merged.packages['k-dense-scientific-agent-skills']?.enabled).toBe(true);
  });

  it('F: disabling one child skill leaves siblings and the parent package available', () => {
    const catalog = buildBuiltinCatalog(readBuiltinSourcesFromDisk());
    const pkg = catalog.packages.find((entry) => entry.id === 'k-dense-scientific-agent-skills')!;
    const [first, second] = pkg.owned.skills;
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    const empty = createEmptyBuiltinEnablementState();
    const state = setBuiltinSkillEnabledInState(empty, first.id, false);
    const runtime = resolveRuntimeSkillIndex(catalog, state);
    expect(runtime.some((skill) => skill.id === first.id)).toBe(false);
    expect(runtime.some((skill) => skill.id === second.id)).toBe(true);
    expect(runtime.some((skill) => skill.ownerPluginId === pkg.id)).toBe(true);
    expect(state.packages[pkg.id]).toBeUndefined();

    const library = discoverSkills({ builtinEnablement: state });
    expect(library.skills.some((skill) => skill.id === first.id)).toBe(false);
    expect(library.skills.some((skill) => skill.id === second.id)).toBe(true);
  });

  it('G: skill router selects an enabled plugin-owned skill and preserves owner provenance', () => {
    const catalog = buildBuiltinCatalog(readBuiltinSourcesFromDisk());
    const pkg = catalog.packages.find((entry) => entry.id === 'k-dense-scientific-agent-skills')!;
    const target = pkg.owned.skills.find((skill) =>
      skill.files.some((file) => file.isText && file.path.endsWith('.md')),
    )!;
    const empty = createEmptyBuiltinEnablementState();
    const library = discoverSkills({ builtinEnablement: empty });
    const selection = selectSkills(library.skills, `${target.name} ${target.description}`, undefined, {
      source: 'test-router',
    });
    expect(selection.selected.length).toBeGreaterThan(0);
    expect(selection.selected.some((skill) => skill.id === target.id)).toBe(true);
    const selected = selection.selected.find((skill) => skill.id === target.id)!;
    expect(selected.ownerPluginId).toBe(pkg.id);
    expect(selected.ownership).toBe('plugin');
    expect(selected.dir.startsWith(pkg.root)).toBe(true);
    const appSkill = toAppSkill(selected);
    expect(appSkill.ownerPluginId).toBe(pkg.id);
    expect(appSkill.ownership).toBe('plugin');

    const companion = target.files.find((file) => file.isText && file.path.endsWith('.md'))!;
    const fileResult = getSkillFileContent(target.id, companion.path, { library });
    expect(fileResult.ok).toBe(true);
    if (fileResult.ok) expect(fileResult.content.length).toBeGreaterThan(0);

    const resourcePath = `${target.packageRelativePath}/${companion.path}`;
    const resource = readBuiltinPackageResource(pkg.id, resourcePath);
    expect(resource.ok).toBe(true);
    if (resource.ok) {
      expect(resource.content.length).toBeGreaterThan(0);
      expect(resource.sourcePath.startsWith(pkg.root)).toBe(true);
    }

    const disabled = setBuiltinPackageEnabledInState(empty, pkg.id, false);
    const hidden = discoverSkills({ builtinEnablement: disabled });
    const hiddenSelection = selectSkills(hidden.skills, target.name, undefined, { source: 'test-router' });
    expect(hiddenSelection.selected.some((skill) => skill.id === target.id)).toBe(false);
  });

  it('persists per-user enablement in the durable store without cross-user leakage', () => {
    const dir = makeTempDir();
    const store = new DurableStore(dir);
    store.setBuiltinPackageEnabled('user-a', 'k-dense-scientific-agent-skills', false);
    store.setBuiltinSkillEnabled('user-a', 'skill-anti-slop-antislop', false);
    store.setBuiltinPackageEnabled('user-b', 'superpowers', false);
    store.flushSync();

    expect(store.getBuiltinPluginState('user-a').packages['k-dense-scientific-agent-skills']?.enabled).toBe(false);
    expect(store.getBuiltinPluginState('user-a').skills['skill-anti-slop-antislop']?.enabled).toBe(false);
    expect(store.getBuiltinPluginState('user-b').packages['superpowers']?.enabled).toBe(false);
    expect(store.getBuiltinPluginState('user-b').packages['k-dense-scientific-agent-skills']).toBeUndefined();

    const reloaded = new DurableStore(dir);
    expect(reloaded.getBuiltinPluginState('user-a').packages['k-dense-scientific-agent-skills']?.enabled).toBe(false);
    expect(reloaded.getBuiltinPluginState('user-b').packages['superpowers']?.enabled).toBe(false);
    expect(reloaded.getBuiltinPluginState('user-c')).toEqual(createEmptyBuiltinEnablementState());

    // The same overlay flows through the server skill library for that tenant.
    clearSkillCache();
    const libraryA = discoverSkills({ builtinEnablement: reloaded.getBuiltinPluginState('user-a') });
    const libraryB = discoverSkills({ builtinEnablement: reloaded.getBuiltinPluginState('user-b') });
    expect(libraryA.skills.some((skill) => skill.ownerPluginId === 'k-dense-scientific-agent-skills')).toBe(false);
    expect(libraryA.skills.some((skill) => skill.id === 'skill-anti-slop-antislop')).toBe(false);
    expect(libraryA.skills.some((skill) => skill.ownerPluginId === 'superpowers')).toBe(true);
    expect(libraryB.skills.some((skill) => skill.ownerPluginId === 'superpowers')).toBe(false);
    expect(libraryB.skills.some((skill) => skill.ownerPluginId === 'k-dense-scientific-agent-skills')).toBe(true);
  });

  it('H: browser and server catalogs agree and standalone/custom sources remain functional', () => {
    const server = buildBuiltinCatalog(readBuiltinSourcesFromDisk());
    expect(BUILTIN_PACKAGES.map((pkg) => ({ id: pkg.id, displayName: pkg.displayName, folderName: pkg.folderName })))
      .toEqual(server.packages.map((pkg) => ({ id: pkg.id, displayName: pkg.displayName, folderName: pkg.folderName })));
    expect(BUILTIN_STANDALONE_SKILLS.map((skill) => skill.id)).toEqual(server.standaloneSkills.map((skill) => skill.id));
    expect(runtimeBuiltinPluginSkills().map((skill) => skill.id)).toEqual(
      server.skills.filter((skill) => skill.ownership === 'plugin').map((skill) => skill.id),
    );
    expect(BUILTIN_CATALOG_SNAPSHOT.version).toBe(2);
    expect(BUILTIN_PACKAGES.every((pkg) => pkg.owned.skills.every((skill) => skill.ownership === 'plugin'))).toBe(true);
  });
});
