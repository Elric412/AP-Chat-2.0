import { describe, expect, it } from 'vitest';
import { composeSkills, type ComposableSkill } from '../engine/skill-composer';
import { SKILL_COMPOSITION_METADATA } from '../constants/skill-composition';
import { detectSurface, resolveDesignRoute } from '../design-systems/router';
import { listServerDesignSystems } from '../design-systems/server-repository';

function makeLibrary(): ComposableSkill[] {
  return Object.entries(SKILL_COMPOSITION_METADATA).map(([id, meta]) => ({
    id,
    name: id.replace(/^skill-/, ''),
    description: (meta.taskCategories ?? []).join(', '),
    instructions: `Follow ${id}`,
    tags: [],
    enabled: true,
    composition: meta,
  }));
}

describe('skill intelligence v2 metadata coverage', () => {
  const library = makeLibrary();

  it('auto-selects relevant domain skills across engineering tasks', () => {
    const ts = composeSkills(library, 'Fix TypeScript type errors and add Zod validation for API routes', { mode: 'agent' });
    expect(ts.selections.map((s) => s.skill.id)).toContain('skill-typescript-pro');

    const rust = composeSkills(library, 'Refactor this Rust tokio axum handler for ownership safety', { mode: 'agent' });
    expect(rust.selections.map((s) => s.skill.id)).toContain('skill-rust-best-practices');

    const backend = composeSkills(library, 'Design Express middleware for authentication and rate limit caching layer', { mode: 'agent' });
    expect(backend.selections.map((s) => s.skill.id)).toContain('skill-backend-patterns');

    const ui = composeSkills(library, 'Redesign the SaaS dashboard layout and typography', { mode: 'agent' });
    expect(ui.selections.map((s) => s.skill.id)).toContain('skill-frontend-design');

    const icons = composeSkills(library, 'Create Lucide hover animation for SVG icons', { mode: 'agent' });
    expect(icons.selections.map((s) => s.skill.id)).toContain('skill-animating-icons');
  });

  it('respects agent-only mode gating for discipline/review skills', () => {
    const chat = composeSkills(library, 'Run a maintainability review for spaghetti and giant file architecture', { mode: 'chat' });
    expect(chat.selections.map((s) => s.skill.id)).not.toContain('skill-thermo-nuclear-code-quality-review');

    const agent = composeSkills(library, 'Run a maintainability review for spaghetti and giant file architecture', { mode: 'agent' });
    expect(agent.selections.map((s) => s.skill.id)).toContain('skill-thermo-nuclear-code-quality-review');
  });
});

describe('design-system intelligence v2 routing', () => {
  const catalog = listServerDesignSystems().summaries;

  it('routes full-stack UI builds as generic design tasks without cloning a brand', () => {
    const result = resolveDesignRoute('Build a SaaS dashboard with authentication and SQL queries', catalog);
    expect(result.intent).toBe('generic_design_task');
    expect(result.surface).toBe('dashboard');
    expect(result.selected).toEqual([]);
  });

  it('applies a project default to full-stack UI requests while skipping pure backend work', () => {
    const settings = { mode: 'auto' as const, disabledIds: [], pinnedId: null, projectDefaultId: 'linear-app' };
    const fullStack = resolveDesignRoute('Build a web app with login, API routes, and analytics dashboard', catalog, { settings });
    expect(fullStack.intent).toBe('generic_design_task');
    expect(fullStack.selected[0]?.designSystemId).toBe('linear-app');

    const backendOnly = resolveDesignRoute('Apply a new approach to refactor the Postgres migration worker', catalog, { settings });
    expect(backendOnly.intent).toBe('none');
    expect(backendOnly.selected).toEqual([]);
  });

  it('detects expanded UI surfaces accurately', () => {
    expect(detectSurface('redesign the billing page')).toBe('settings');
    expect(detectSurface('build a collapsible sidebar component')).toBe('component');
    expect(detectSurface('create a pricing page')).toBe('landing');
    expect(detectSurface('redesign the web app')).toBe('general_ui');
  });
});
