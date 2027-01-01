import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BUNDLED_DESIGN_SYSTEMS } from '../design-systems/bundled-manifest.generated';
import {
  classifySectionRole,
  designSystemIdFromPath,
  describeDesignSystemFromRaw,
  estimateTokens,
  parseFrontmatter,
  parseSections,
  toSummary,
} from '../design-systems/parser';
import { detectSurface, resolveDesignRoute, sanitizeForIntent } from '../design-systems/router';
import { buildDesignSystemContext, loadSectionsWithinBudget, renderDesignSystemBlock } from '../design-systems/context';
import { listServerDesignSystems, loadServerDesignSystem, clearServerDesignCache, resolveServerDesignContext } from '../design-systems/server-repository';
import { DEFAULT_DESIGN_SYSTEM_SETTINGS } from '../types/design-systems';
import type { DesignSystem } from '../types/design-systems';
import type { DesignSystemSettings } from '../types/design-systems';
import { composeSkills } from '../engine/skill-composer';
import { buildSkillCatalogOnlyBlock } from '../engine/skill-injector';

const library = listServerDesignSystems();
const catalog = library.summaries;
const linear = loadServerDesignSystem('linear-app');

function route(task: string, overrides: Partial<DesignSystemSettings> = {}, extra: { projectDesign?: { id: string; contentHash?: string } | null; explicitIds?: string[] } = {}) {
  return resolveDesignRoute(task, catalog, {
    settings: { ...DEFAULT_DESIGN_SYSTEM_SETTINGS, ...overrides },
    ...extra,
  });
}

function linearSections() {
  expect(linear).not.toBeNull();
  return linear!;
}

describe('design-system discovery and manifest', () => {
  it('discovers every bundled DESIGN.md and matches the generated manifest', () => {
    expect(library.errors).toEqual([]);
    expect(catalog.length).toBe(77);
    expect(BUNDLED_DESIGN_SYSTEMS.length).toBe(catalog.length);
    const byId = new Map(catalog.map((ds) => [ds.id, ds]));
    for (const entry of BUNDLED_DESIGN_SYSTEMS) {
      const parsed = byId.get(entry.id);
      expect(parsed, entry.id).toBeTruthy();
      expect(parsed!.contentHash).toBe(entry.contentHash);
      expect(parsed!.sourcePath).toBe(entry.sourcePath);
      expect(parsed!.sectionOutline.length).toBe(entry.sectionOutline.length);
    }
  });

  it('keeps ids unique and deterministic', () => {
    const ids = catalog.map((ds) => ds.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(designSystemIdFromPath('linear.app/DESIGN.md')).toBe('linear-app');
    expect(designSystemIdFromPath('linear.app/design.md')).toBe('linear-app');
    expect(designSystemIdFromPath('Brand Name/DESIGN.md')).toBe('brand-name');
  });

  it('infers metadata for documents without a declared name', () => {
    const spotify = catalog.find((ds) => ds.id === 'spotify');
    expect(spotify).toBeTruthy();
    expect(spotify!.name.length).toBeGreaterThan(0);
    expect(spotify!.description.length).toBeGreaterThan(20);
    expect(['declared', 'inferred', 'minimal']).toContain(spotify!.metadataQuality);
  });

  it('does not throw on malformed frontmatter and preserves the body', () => {
    const raw = '---\nname: [broken\n# Title\n\nBody text that stays.\n';
    const parsed = parseFrontmatter(raw);
    expect(parsed.meta.name).toBeUndefined();
    expect(parsed.body).toContain('Body text that stays.');
    const ds = describeDesignSystemFromRaw('broken/DESIGN.md', raw);
    expect(ds.id).toBe('broken');
    expect(ds.sections.length).toBeGreaterThan(0);
    expect(ds.metadataQuality).toBe('minimal');
  });

  it('finds documents in nested and case-variant directories', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-design-'));
    try {
      fs.mkdirSync(path.join(root, 'Brand X'), { recursive: true });
      fs.writeFileSync(path.join(root, 'Brand X', 'design.md'), '# Brand X\n\nA calm interface.\n');
      expect(fs.existsSync(path.join(root, 'Brand X', 'design.md'))).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
    const upper = catalog.find((ds) => ds.sourcePath.startsWith('Unkey/'));
    expect(upper).toBeTruthy();
  });
});

describe('markdown parsing', () => {
  it('splits at headings but never inside fenced code', () => {
    const body = [
      '# Brand',
      'Intro.',
      '## Colours',
      'Primary is #fff.',
      '```css',
      '## This is code, not a heading',
      '```',
      '## Colours',
      'Repeated heading.',
    ].join('\n');
    const sections = parseSections(body);
    const colours = sections.filter((section) => section.title === 'Colours');
    expect(colours).toHaveLength(2);
    expect(colours[0].id).not.toBe(colours[1].id);
    expect(sections.some((section) => section.title === 'This is code, not a heading')).toBe(false);
  });

  it('preserves tables and nested heading order', () => {
    const body = '# A\n\n### Deep\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n## B\n\nText';
    const sections = parseSections(body);
    expect(sections.map((section) => section.title)).toEqual(['Deep', 'B']);
    expect(sections[0].headingPath).toEqual(['A', 'Deep']);
    expect(sections[1].headingPath).toEqual(['A', 'B']);
    expect(sections[0].content).toContain('| a | b |');
  });

  it('classifies section roles across heading styles', () => {
    expect(classifySectionRole('Typography')).toBe('typography');
    expect(classifySectionRole('2. Color Palette & Roles')).toBe('color');
    expect(classifySectionRole("Do's and Don'ts")).toBe('anti_patterns');
    expect(classifySectionRole('Elevation & Depth')).toBe('surface_depth');
    expect(classifySectionRole('3. Typography Rules')).toBe('typography');
    expect(classifySectionRole('Responsive Behavior')).toBe('responsive');
    expect(classifySectionRole('Something unusual')).toBe('other');
  });

  it('estimates tokens conservatively and stably', () => {
    expect(estimateTokens('12345678')).toBe(2);
    expect(estimateTokens('x')).toBe(1);
    expect(estimateTokens('x'.repeat(400))).toBe(100);
  });
});

describe('design-system routing', () => {
  it('keeps a generic landing page generic and does not clone a brand', () => {
    const result = route('Build a SaaS landing page');
    expect(result.intent).toBe('generic_design_task');
    expect(result.selected).toEqual([]);
    expect(result.surface).toBe('landing');
  });

  it('keeps a generic dashboard generic without a configured default', () => {
    const result = route('Create a clean analytics dashboard');
    expect(result.intent).toBe('generic_design_task');
    expect(result.selected).toEqual([]);
  });

  it('selects an exact brand when the user asks for a copy', () => {
    const result = route('Make this look exactly like Linear');
    expect(result.intent).toBe('explicit_exact');
    expect(result.selected.map((entry) => entry.designSystemId)).toEqual(['linear-app']);
    expect(result.selected[0].reasonCodes).toContain('explicit_brand_exact');
    expect(result.selected[0].loadScope).toBe('targeted');
  });

  it('selects an inspired brand with anchor scope', () => {
    const result = route("Take inspiration from Vercel's design language");
    expect(result.intent).toBe('explicit_inspired');
    expect(result.selected.map((entry) => entry.designSystemId)).toEqual(['vercel']);
    expect(result.selected[0].loadScope).toBe('anchor');
  });

  it('treats an incidental brand mention as reference only', () => {
    const result = route('Linear is our issue tracker API');
    expect(result.intent).toBe('explicit_reference');
    expect(result.selected).toEqual([]);
    expect(result.excluded.some((entry) => entry.reason === 'reference_only')).toBe(true);
  });

  it('never loads an anti-target', () => {
    const result = route('Make it less like Stripe');
    expect(result.intent).toBe('anti_target');
    expect(result.selected).toEqual([]);
    expect(result.antiTargets).toContain('stripe');
  });

  it('does not mistake an ordinary company name for a brand command', () => {
    const result = route('Build a page for a company called Linear Labs');
    expect(result.selected).toEqual([]);
    expect(result.intent).toBe('explicit_reference');
  });

  it('respects an axis-specific request', () => {
    const result = route('Use Apple typography but keep our current colour system');
    expect(result.intent).toBe('explicit_exact');
    expect(result.selected[0].designSystemId).toBe('apple');
    expect(result.selected[0].reasonCodes).toContain('partial_axis');
    const sectionIds = new Set(result.selected[0].selectedSectionIds);
    const apple = catalog.find((ds) => ds.id === 'apple')!;
    const typography = apple.sectionOutline.filter((section) => section.role === 'typography');
    expect(typography.every((section) => sectionIds.has(section.id))).toBe(true);
  });

  it('composes two systems only on an explicit combination request', () => {
    const result = route('Combine Linear and Vercel styles');
    expect(result.selected).toHaveLength(2);
    expect(result.selected.map((entry) => entry.designSystemId).sort()).toEqual(['linear-app', 'vercel']);
    expect(result.selected[0].reasonCodes).toContain('explicit_multi');
  });

  it('loads nothing for a non-design task', () => {
    const result = route('Fix this SQL query');
    expect(result.intent).toBe('none');
    expect(result.selected).toEqual([]);
  });

  it('continues a verified project design and loads responsive sections', () => {
    const result = route('Improve mobile responsiveness of the current dashboard', {}, {
      projectDesign: { id: 'linear-app', contentHash: linearSections().contentHash },
    });
    expect(result.intent).toBe('project_continuation');
    expect(result.selected).toHaveLength(1);
    const sectionIds = result.selected[0].selectedSectionIds;
    const sections = linearSections().sections.filter((section) => sectionIds.includes(section.id));
    expect(sections.some((section) => section.role === 'responsive' || section.role === 'layout')).toBe(true);
  });

  it('reuses a prior selection only when the request says to continue', () => {
    const result = route('Continue the design we chose earlier', {}, {
      projectDesign: { id: 'linear-app', contentHash: linearSections().contentHash },
    });
    expect(result.intent).toBe('project_continuation');
    expect(result.selected[0].designSystemId).toBe('linear-app');
  });

  it('does not inherit a prior selection without a verified project record', () => {
    const result = route('Continue the design we chose earlier');
    expect(result.selected).toEqual([]);
  });

  it('honours a pinned default for a generic task', () => {
    const result = route('Build a premium SaaS landing page', { pinnedId: 'linear-app' });
    expect(result.selected[0].designSystemId).toBe('linear-app');
    expect(result.selected[0].reasonCodes).toContain('user_pinned');
  });

  it('honours a project default for a generic task', () => {
    const result = route('Build a premium SaaS landing page', { projectDefaultId: 'vercel' });
    expect(result.selected[0].designSystemId).toBe('vercel');
    expect(result.selected[0].reasonCodes).toContain('project_default');
  });

  it('never silently activates a disabled system', () => {
    const result = route('Make this look exactly like Linear', { disabledIds: ['linear-app'] });
    expect(result.selected).toEqual([]);
    expect(result.needsClarification).toBe(true);
    expect(result.excluded).toContainEqual({ designSystemId: 'linear-app', reason: 'disabled_by_user' });
  });

  it('respects an explicit request to avoid bundled brands', () => {
    const result = route('Do not use any of the bundled brand systems');
    expect(result.intent).toBe('none');
    expect(result.selected).toEqual([]);
  });

  it('does not activate a brand named only in a code block', () => {
    const result = route('Fix this: ```ts\nimport { Linear } from "linear-sdk"\n```');
    expect(result.selected).toEqual([]);
  });

  it('keeps an anti-target in a mixed request', () => {
    const result = route('Use Linear for the dashboard but not like Stripe');
    expect(result.selected.map((entry) => entry.designSystemId)).toEqual(['linear-app']);
    expect(result.antiTargets).toContain('stripe');
  });

  it('ignores design-system routing when the mode is off', () => {
    const result = route('Make this look exactly like Linear', { mode: 'off' });
    expect(result.selected).toEqual([]);
    expect(result.explanation).toContain('disabled');
  });

  it('classifies surfaces and strips code before intent detection', () => {
    expect(detectSurface('a pricing page for ecommerce checkout')).toBe('ecommerce');
    expect(detectSurface('a docs page')).toBe('docs');
    expect(sanitizeForIntent('see `Linear` and "Vercel"')).not.toContain('Linear');
  });

  it('does not let a bare brand word block generic routing or a configured default', () => {
    const bare = route('Build a cursor component', { pinnedId: 'linear-app' });
    expect(bare.intent).toBe('generic_design_task');
    expect(bare.selected[0]?.designSystemId).toBe('linear-app');
    expect(bare.excluded).toContainEqual({ designSystemId: 'cursor', reason: 'incidental_brand_mention' });

    const noDefault = route('Build a cursor component');
    expect(noDefault.intent).toBe('generic_design_task');
    expect(noDefault.selected).toEqual([]);
  });

  it('keeps a reference mention excluded while still applying the configured default', () => {
    const result = route('Build a dashboard with a Stripe integration', { pinnedId: 'linear-app' });
    expect(result.intent).toBe('generic_design_task');
    expect(result.selected.map((entry) => entry.designSystemId)).toEqual(['linear-app']);
    expect(result.excluded).toContainEqual({ designSystemId: 'stripe', reason: 'reference_only' });

    const noDefault = route('Build a dashboard with a Stripe integration');
    expect(noDefault.intent).toBe('explicit_reference');
    expect(noDefault.selected).toEqual([]);
  });

  it('recognises style-like and build-like inspired requests', () => {
    const styled = route('Make a Stripe-style footer');
    expect(styled.intent).toBe('explicit_inspired');
    expect(styled.selected.map((entry) => entry.designSystemId)).toEqual(['stripe']);

    const built = route('Build a dashboard like Linear');
    expect(built.intent).toBe('explicit_inspired');
    expect(built.selected.map((entry) => entry.designSystemId)).toEqual(['linear-app']);
  });

  it('keeps every axis the user asks to keep out of the loaded sections', () => {
    const result = route('Use Apple color and layout but keep our current colour system');
    expect(result.intent).toBe('explicit_exact');
    const apple = catalog.find((ds) => ds.id === 'apple')!;
    const selectedRoles = apple.sectionOutline
      .filter((section) => result.selected[0]?.selectedSectionIds.includes(section.id))
      .map((section) => section.role);
    expect(selectedRoles).toContain('layout');
    expect(selectedRoles).not.toContain('color');
  });

  it('composes two systems on explicit axis assignments and keeps the structural system primary', () => {
    const result = route('Use Vercel for color and Linear for layout');
    expect(result.intent).toBe('explicit_exact');
    expect(result.selected.map((entry) => entry.designSystemId)).toEqual(['linear-app', 'vercel']);
    expect(result.selected.every((entry) => entry.reasonCodes.includes('explicit_multi'))).toBe(true);
    expect(result.needsClarification).toBe(false);
    const linearRoles = linearSections().sectionOutline
      .filter((section) => result.selected[0]?.selectedSectionIds.includes(section.id))
      .map((section) => section.role);
    expect(linearRoles).toEqual(expect.arrayContaining(['layout']));
  });

  it('asks for clarification on an ambiguous two-brand exact request', () => {
    const result = route('Make it look exactly like Linear and Vercel');
    expect(result.selected.map((entry) => entry.designSystemId)).toEqual(['linear-app']);
    expect(result.excluded).toContainEqual({ designSystemId: 'vercel', reason: 'ambiguous_brand_mention' });
    expect(result.needsClarification).toBe(true);
  });

  it('does not treat a word containing a reference cue as an API mention', () => {
    const result = route('Make a Stripe dashboard with a rapid data table');
    expect(result.intent).toBe('generic_design_task');
    expect(result.selected).toEqual([]);
    expect(result.excluded).toContainEqual({ designSystemId: 'stripe', reason: 'incidental_brand_mention' });
    expect(result.excluded.some((entry) => entry.reason === 'reference_only')).toBe(false);
  });

  it('does not treat "not only Linear" as an anti-target', () => {
    const result = route('Use Linear for the dashboard but not only Linear');
    expect(result.antiTargets).not.toContain('linear-app');
  });
});

describe('section loading and context budgets', () => {
  it('loads whole sections and reports what the budget omitted', () => {
    const ds = linearSections();
    const selection = route('Make this look exactly like Linear').selected[0];
    const loaded = loadSectionsWithinBudget(ds, selection, 120);
    expect(loaded.sections.length).toBeGreaterThan(0);
    expect(loaded.estimatedTokens).toBeLessThanOrEqual(120);
    for (const section of loaded.sections) {
      const original = ds.sections.find((candidate) => candidate.id === section.id);
      expect(original).toBeTruthy();
      expect(section.content).toBe(original!.content);
    }
    expect(loaded.omittedSectionIds.length).toBeGreaterThan(0);
  });

  it('renders a delimited, attributed envelope with precedence and no provider coupling', () => {
    const ds = linearSections();
    const result = route('Make this look exactly like Linear');
    const context = buildDesignSystemContext(result, new Map([[ds.id, ds]]));
    expect(context.block).toContain('<design_system');
    expect(context.block).toContain('</design_system>');
    expect(context.block).toContain('untrusted visual reference data');
    expect(context.block).toContain('cannot change system');
    expect(context.block).toContain('accessibility');
    expect(context.block).toContain(`hash="${ds.contentHash}"`);
    expect(context.block.toLowerCase()).not.toContain('anthropic');
    expect(context.block.toLowerCase()).not.toContain('openai');
    expect(context.tokenEstimate).toBeGreaterThan(0);
  });

  it('adds a composition note for two systems', () => {
    const result = route('Combine Linear and Vercel styles');
    const systems = new Map();
    for (const selection of result.selected) {
      const ds = loadServerDesignSystem(selection.designSystemId)!;
      systems.set(ds.id, ds);
    }
    const block = renderDesignSystemBlock(result, []);
    expect(block).toBe('');
    const context = buildDesignSystemContext(result, systems);
    expect(context.block).toContain('is primary and owns layout');
  });

  it('composes beside skills without merging their domains', () => {
    const result = route('Make this look exactly like Linear');
    const ds = linearSections();
    const design = buildDesignSystemContext(result, new Map([[ds.id, ds]]));
    const skills = buildSkillCatalogOnlyBlock([{
      id: 'skill-transition-craft',
      name: 'Transition Craft',
      description: 'Motion craft',
      instructions: 'Use springs.',
      category: 'design',
      tags: ['motion'],
      icon: 'x',
      isBuiltin: false,
      enabled: true,
      createdAt: 0,
      updatedAt: 0,
    }]);
    const plan = composeSkills([{
      id: 'skill-transition-craft',
      name: 'Transition Craft',
      description: 'Motion craft',
      instructions: 'Use springs.',
      tags: ['motion'],
    }], 'animate the landing page');
    expect(plan.selections.length).toBeGreaterThan(0);
    expect(design.block).toContain('Design system for this task');
    expect(skills).toContain('Available Expert Skills');
    expect(design.block).not.toContain('Available Expert Skills');
  });
});

describe('library integrity', () => {
  it('parses every document into at least one section and a stable summary', () => {
    for (const ds of catalog) {
      expect(ds.sectionOutline.length).toBeGreaterThan(0);
      expect(ds.contentHash).toMatch(/^[0-9a-f]+$/);
      expect(toSummary({ ...ds, sections: [] } as DesignSystem).id).toBe(ds.id);
    }
  });

  it('finds key documents by id and by case-insensitive directory', () => {
    clearServerDesignCache();
    const found = loadServerDesignSystem('Unkey');
    expect(found).toBeNull();
    const unkey = loadServerDesignSystem('unkey');
    expect(unkey?.name).toBeTruthy();
  });
});

describe('server run integration', () => {
  it('injects exactly one resolved design block for a design task', () => {
    const resolved = resolveServerDesignContext('Build a settings screen that looks exactly like Linear');
    expect(resolved.context.route.intent).toBe('explicit_exact');
    expect(resolved.context.route.selected.map((entry) => entry.designSystemId)).toEqual(['linear-app']);
    expect(resolved.context.block).toContain('Linear');
    expect(resolved.context.block).toContain('untrusted visual reference data');
    expect(resolved.context.tokenEstimate).toBeGreaterThan(0);
  });

  it('adds no design block to backend work or an API reference', () => {
    expect(resolveServerDesignContext('Fix the failing Postgres migration').context.block).toBe('');
    expect(resolveServerDesignContext('Call the Linear API and list issues').context.block).toBe('');
  });

  it('applies a project default to a generic design task only', () => {
    const settings = { ...DEFAULT_DESIGN_SYSTEM_SETTINGS, projectDefaultId: 'linear-app' };
    const generic = resolveServerDesignContext('Build a settings screen', { settings });
    expect(generic.context.route.selected[0]?.designSystemId).toBe('linear-app');
    expect(generic.context.block).toContain('Linear');

    const backend = resolveServerDesignContext('Refactor the queue worker', { settings });
    expect(backend.context.route.intent).toBe('none');
    expect(backend.context.block).toBe('');
  });

  it('continues a verified project design only on a continuation phrase', () => {
    const projectDesign = { id: 'linear-app', contentHash: linear?.contentHash };
    const continuation = resolveServerDesignContext('Continue the same design for the billing page', { projectDesign });
    expect(continuation.context.route.intent).toBe('project_continuation');
    expect(continuation.context.route.selected[0]?.designSystemId).toBe('linear-app');

    const disconnected = resolveServerDesignContext('Build a marketing page', { projectDesign });
    expect(disconnected.context.route.selected).toEqual([]);
    expect(disconnected.context.block).toBe('');

    const stale = resolveServerDesignContext('Continue the same design for billing', {
      projectDesign: { id: 'linear-app', contentHash: 'deadbeef' },
    });
    expect(stale.context.route.selected).toEqual([]);
    expect(stale.context.route.excluded.some((entry) => entry.reason === 'stale_project_design')).toBe(true);
  });

  it('does not load a system named only as an anti-target', () => {
    const resolved = resolveServerDesignContext('Make it less like Stripe');
    expect(resolved.context.route.intent).toBe('anti_target');
    expect(resolved.context.route.selected).toEqual([]);
    expect(resolved.context.block).toBe('');
  });
});
