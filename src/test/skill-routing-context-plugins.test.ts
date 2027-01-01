// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { composeSkills, isFollowUpTask, type ComposableSkill } from '../engine/skill-composer';
import { isSkillMentioned, tokenizeSkillText } from '../engine/skill-injector';
import { routeSkills } from '../engine/skill-router';
import { installPlugin, pluginSkills, setPluginEnabled, uninstallPlugin } from '../plugin/runtime';
import type { WorkspacePlugin } from '../plugin/types';
import type { Skill } from '../types/skills';

const PLUGIN_ID = 'pdf-toolkit';

const manifest: WorkspacePlugin = {
  id: PLUGIN_ID,
  name: 'PDF Toolkit',
  version: '1.0.0',
  description: 'Extract structured data from PDF documents.',
  category: 'data',
  tags: ['documents'],
  contributions: {
    tools: [],
    skills: [
      {
        name: 'Extract Tables',
        description: 'Pull tabular rows out of scanned PDF invoices.',
        instructions: 'Use the table extraction workflow.',
        tags: ['pdf', 'tables', 'ocr'],
      },
    ],
    commands: [],
    panels: [],
    prompt: [],
  },
};

function skill(overrides: Partial<Skill> & Pick<Skill, 'id' | 'name'>): Skill {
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

function composable(overrides: Partial<ComposableSkill> & Pick<ComposableSkill, 'id' | 'name'>): ComposableSkill {
  return {
    description: `${overrides.name} guidance`,
    instructions: `Follow ${overrides.name}.`,
    ...overrides,
  };
}

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  uninstallPlugin(PLUGIN_ID);
});

describe('plugin skills as routing participants', () => {
  it('carries the declared category, ownership and activation cues onto plugin skills', () => {
    const result = installPlugin(manifest, 'authoring');
    expect(result.ok).toBe(true);
    const owned = pluginSkills().find((entry) => entry.id === `plugin:${PLUGIN_ID}:extract-tables`);
    expect(owned).toBeDefined();
    expect(owned?.category).toBe('data');
    expect(owned?.ownerPluginId).toBe(PLUGIN_ID);
    expect(owned?.tags).toEqual(expect.arrayContaining(['pdf', 'tables', 'ocr']));
    expect(owned?.composition?.activation).toEqual(expect.arrayContaining(['pdf', 'tables', 'ocr', 'PDF Toolkit']));
  });

  it('uses a skill-level category when provided and removes disabled plugin skills', () => {
    installPlugin(
      {
        ...manifest,
        contributions: {
          ...manifest.contributions,
          skills: [{ ...manifest.contributions.skills[0], category: 'writing' }],
        },
      },
      'authoring',
    );
    expect(pluginSkills().find((entry) => entry.ownerPluginId === PLUGIN_ID)?.category).toBe('writing');
    setPluginEnabled(PLUGIN_ID, false);
    expect(pluginSkills().some((entry) => entry.ownerPluginId === PLUGIN_ID)).toBe(false);
  });

  it('routes a plugin skill by its own cues and by the plugin name', () => {
    installPlugin(manifest, 'authoring');
    const library = pluginSkills();

    const bySkill = composeSkills(library, 'pull tables out of this scanned pdf');
    expect(bySkill.selections.map((entry) => entry.skill.id)).toContain(`plugin:${PLUGIN_ID}:extract-tables`);

    const byPluginName = composeSkills(library, 'Use the PDF Toolkit to pull rows from these invoices');
    expect(byPluginName.selections.map((entry) => entry.skill.id)).toContain(`plugin:${PLUGIN_ID}:extract-tables`);
  });

  it('supports namespaced explicit mentions for plugin skills', () => {
    installPlugin(manifest, 'authoring');
    const owned = pluginSkills().find((entry) => entry.ownerPluginId === PLUGIN_ID)!;

    expect(isSkillMentioned('Run @pdf-toolkit:extract-tables on the upload', owned)).toBe(true);
    expect(isSkillMentioned('Run /pdf-toolkit/extract-tables on the upload', owned)).toBe(true);
    expect(isSkillMentioned('Run @extract-tables on the upload', owned)).toBe(true);
    expect(isSkillMentioned('Run @pdf-toolkit on the upload', owned)).toBe(false);

    const plan = composeSkills(pluginSkills(), 'Run @pdf-toolkit:extract-tables on the upload');
    const selected = plan.selections.find((entry) => entry.skill.id === owned.id);
    expect(selected?.explicit).toBe(true);
    expect(selected?.matchKind).toBe('explicit');
  });

  it('routes plugin skills through the lightweight Skill router too', () => {
    installPlugin(manifest, 'authoring');
    const routed = routeSkills(pluginSkills(), 'extract tables from a scan');
    expect(routed.selected.map((entry) => entry.id)).toContain(`plugin:${PLUGIN_ID}:extract-tables`);
  });

  it('supports ownerPluginId namespaced mentions, negation, and routeSkills follow-up context', async () => {
    const { isSkillNegated } = await import('../engine/skill-injector');
    const customOwned = skill({
      id: 'custom-table-extractor',
      name: 'Table Extractor',
      ownerPluginId: 'acme-docs',
      description: 'Pull tables out of spreadsheets and invoices.',
      tags: ['tables', 'csv'],
    });

    expect(isSkillMentioned('Use @acme-docs:table-extractor here', customOwned)).toBe(true);
    expect(isSkillMentioned('Use /acme-docs/table-extractor here', customOwned)).toBe(true);
    expect(isSkillMentioned('Use @acme-docs here', customOwned)).toBe(false);
    expect(isSkillNegated('Do this without @acme-docs', customOwned)).toBe(true);

    const negated = routeSkills([customOwned], 'extract tables without @acme-docs');
    expect(negated.selected).toEqual([]);

    const followUp = routeSkills([customOwned], 'fix it', {
      contextText: 'the csv table extractor dropped two rows',
    });
    expect(followUp.selected.map((entry) => entry.id)).toEqual(['custom-table-extractor']);
  });
});

describe('short curated tags and follow-up context', () => {
  const terminalSkill = composable({
    id: 'skill-terminal-craft',
    name: 'Terminal Craft',
    category: 'frontend',
    tags: ['terminal'],
    composition: {
      activation: ['terminal', 'pty', 'ansi', 'shell', 'scrollback', 'prompt'],
      phase: 'implementation',
    },
  });
  const dataSkill = composable({
    id: 'skill-data-insight',
    name: 'Data Insight',
    category: 'data',
    tags: ['sql', 'chart'],
    composition: {
      activation: ['sql', 'chart', 'dataset', 'csv', 'pipeline'],
      phase: 'implementation',
    },
  });

  it('matches short curated tags such as sql without needing a six-letter word', () => {
    const shortTagSkill = composable({
      id: 'skill-query-helper',
      name: 'Query Helper',
      description: 'Writes queries.',
      tags: ['sql'],
    });
    const plan = composeSkills([shortTagSkill], 'write a sql query for pending orders');
    expect(plan.selections.map((entry) => entry.skill.id)).toEqual(['skill-query-helper']);
  });

  it('identifies elliptical follow-ups only when no fresh domain request exists', () => {
    expect(isFollowUpTask('fix it', tokenizeSkillText('fix it'))).toBe(true);
    expect(isFollowUpTask('continue', tokenizeSkillText('continue'))).toBe(true);
    expect(isFollowUpTask('do the same for the settings page', tokenizeSkillText('do the same for the settings page'))).toBe(true);
    expect(isFollowUpTask('improve the terminal significantly', tokenizeSkillText('improve the terminal significantly'))).toBe(false);
    expect(isFollowUpTask('redesign the landing page hero', tokenizeSkillText('redesign the landing page hero'))).toBe(false);
  });

  it('uses recent context to route an elliptical follow-up', () => {
    const withoutContext = composeSkills([terminalSkill, dataSkill], 'fix it');
    expect(withoutContext.selections).toEqual([]);

    const plan = composeSkills([terminalSkill, dataSkill], 'fix it', {
      contextText: 'the terminal pty rendering is broken and ansi colors are missing',
    });
    expect(plan.selections.map((entry) => entry.skill.id)).toEqual(['skill-terminal-craft']);
    expect(plan.selections[0].reasons.join(' ')).toContain('follow-up context');
  });

  it('never treats an earlier @mention as an explicit request', () => {
    const plan = composeSkills([terminalSkill, dataSkill], 'fix it', {
      contextText: 'please use @TerminalCraft to inspect the broken pty output',
    });
    expect(plan.selections.map((entry) => entry.skill.id)).toEqual(['skill-terminal-craft']);
    expect(plan.selections.some((entry) => entry.explicit)).toBe(false);
  });

  it('drops context-only skills when the current message already qualifies one', () => {
    const plan = composeSkills([terminalSkill, dataSkill], 'update the sql chart query', {
      contextText: 'the terminal pty rendering is broken',
    });
    expect(plan.selections.map((entry) => entry.skill.id)).toEqual(['skill-data-insight']);
    expect(plan.omitted.some((entry) => entry.id === 'skill-terminal-craft')).toBe(true);
  });

  it('does not use stale context for a fresh domain request', () => {
    const plan = composeSkills([terminalSkill, dataSkill], 'redesign the landing page hero', {
      contextText: 'the terminal pty rendering is broken',
    });
    expect(plan.selections).toEqual([]);
  });
});
