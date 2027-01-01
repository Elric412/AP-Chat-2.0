import { describe, expect, it } from 'vitest';
import {
  compileRecipe,
  compileRecipes,
  diagnoseRecipes,
  repairRecipe,
  validateRecipe,
  type ToolRecipe,
} from '../agent/toolsmith';
import type { AgentTool } from '../agent/types';
import type { ToolDefinition } from '../types/tools';
import { ServerToolExecutor } from '../server/tools/server-tool-executor';
import { serverRecipeStore } from '../server/agent/recipe-store';

function makeTool(name: string, sideEffect: ToolDefinition['sideEffect'] = 'none'): AgentTool {
  return {
    definition: {
      name,
      description: name,
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' } },
        required: ['path'],
      },
      requiresApproval: false,
      sideEffect,
    },
    execute: async (call) => ({ toolCallId: call.id, output: `${name}:${String(call.arguments.path ?? '')}`, isError: false }),
  };
}

const baseRecipe: ToolRecipe = {
  id: 'recipe-test',
  scope: 'test',
  name: 'read_note_recipe',
  description: 'Read a note through a composite tool.',
  inputSchema: {
    type: 'object',
    properties: { path: { type: 'string' } },
    required: ['path'],
  },
  steps: [{ tool: 'read_file', arguments: { path: '{{input.path}}' } }],
  output: '{{steps.0.output}}',
  createdAt: 1000,
};

describe('tool recipe versioning and repair', () => {
  it('rejects a recipe with an invalid version', () => {
    const available = [makeTool('read_file').definition];
    expect(validateRecipe({ ...baseRecipe, version: 0 }, available).errors.join(' ')).toMatch(/version/i);
    expect(validateRecipe({ ...baseRecipe, version: 2, updatedAt: 2000 }, available).ok).toBe(true);
  });

  it('repairs deterministic alias drift and refuses to guess unknown tools', () => {
    const available = [makeTool('read_file').definition];

    const aliased: ToolRecipe = {
      ...baseRecipe,
      steps: [{ tool: 'cat', arguments: { path: '{{input.path}}' } }],
    };
    const repaired = repairRecipe(aliased, available);
    expect(repaired.errors).toEqual([]);
    expect(repaired.repairs).toEqual(['step 1: "cat" -> "read_file"']);
    expect(repaired.recipe.steps[0]!.tool).toBe('read_file');
    expect(repaired.recipe.version).toBe(1);

    const unknown: ToolRecipe = {
      ...baseRecipe,
      steps: [{ tool: 'totally_missing_tool', arguments: { path: 'x' } }],
    };
    const unfixable = repairRecipe(unknown, available);
    expect(unfixable.repairs).toEqual([]);
    expect(unfixable.errors.join(' ')).toMatch(/unknown tool "totally_missing_tool"/i);
    expect(unfixable.recipe.steps[0]!.tool).toBe('totally_missing_tool');
  });

  it('separates repaired, valid and invalid recipes and keeps the authored version', () => {
    const available = [makeTool('read_file').definition];
    const valid: ToolRecipe = { ...baseRecipe, id: 'valid', name: 'valid_recipe', version: 2, updatedAt: 2000 };
    const drifted: ToolRecipe = {
      ...baseRecipe,
      id: 'drifted',
      name: 'drifted_recipe',
      steps: [{ tool: 'read', arguments: { path: '{{input.path}}' } }],
    };
    const broken: ToolRecipe = {
      ...baseRecipe,
      id: 'broken',
      name: 'broken_recipe',
      steps: [{ tool: 'missing_tool', arguments: {} }],
    };

    const plan = diagnoseRecipes([valid, drifted, broken], available);
    expect(plan.recipes.map((recipe) => recipe.name).sort()).toEqual(['drifted_recipe', 'valid_recipe']);
    expect(plan.repaired).toHaveLength(1);
    expect(plan.repaired[0]!.recipe.name).toBe('drifted_recipe');
    expect(plan.repaired[0]!.repairs).toEqual(['step 1: "read" -> "read_file"']);
    expect(plan.repaired[0]!.recipe.version).toBe(1);
    expect(plan.invalid).toHaveLength(1);
    expect(plan.invalid[0]!.recipe.name).toBe('broken_recipe');
    expect(plan.invalid[0]!.errors.join(' ')).toMatch(/missing_tool/);
  });

  it('compiles a recipe after its step tool was repaired', async () => {
    const readFile = makeTool('read_file');
    const drifted: ToolRecipe = {
      ...baseRecipe,
      steps: [{ tool: 'cat', arguments: { path: '{{input.path}}' } }],
    };
    const compiled = compileRecipes([drifted], [readFile]);
    expect(compiled).toHaveLength(1);
    const result = await compiled[0]!.execute(
      { id: 'call-1', toolName: drifted.name, arguments: { path: 'notes.md' }, status: 'executing' },
      { conversationId: 'conv-1', signal: new AbortController().signal, emit: () => undefined },
    );
    expect(result.isError).toBe(false);
    expect(result.output).toBe('read_file:notes.md');
    expect(compileRecipe(drifted, [readFile])).toBeNull();
  });
});

describe('create_tool versioning', () => {
  it('bumps version and keeps identity when a recipe is replaced', async () => {
    const name = `test_versioned_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const executor = new ServerToolExecutor();
    const call = (id: string, extra: Record<string, unknown> = {}) => executor.executeTool(
      {
        id,
        toolName: 'create_tool',
        status: 'executing',
        arguments: {
          name,
          description: 'Read a file through a validated composite.',
          inputSchema: {
            type: 'object',
            properties: { path: { type: 'string' } },
            required: ['path'],
          },
          steps: [{ tool: 'read_file', arguments: { path: '{{input.path}}' } }],
          output: '{{steps.0.output}}',
          ...extra,
        },
      },
      'conv-1',
      'run-1',
      { webSearchEnabled: false, sandboxEnabled: true },
      true,
      undefined,
      'test-user',
    );

    try {
      const created = await call('create-1');
      expect(created.isError).toBe(false);
      expect(String(created.output)).toContain('version 1');
      const first = (await serverRecipeStore.list('user:test-user')).find((recipe) => recipe.name === name);
      expect(first?.version).toBe(1);

      const duplicate = await call('create-2', { description: 'Changed.' });
      expect(duplicate.isError).toBe(true);
      expect(String(duplicate.output)).toMatch(/already exists \(version 1\)/i);
      expect(String(duplicate.output)).toMatch(/replace: true/i);

      const replaced = await call('create-3', { description: 'Changed.', replace: true });
      expect(replaced.isError).toBe(false);
      expect(String(replaced.output)).toContain('version 2');
      const second = (await serverRecipeStore.list('user:test-user')).find((recipe) => recipe.name === name);
      expect(second?.id).toBe(first?.id);
      expect(second?.createdAt).toBe(first?.createdAt);
      expect(second?.version).toBe(2);
      expect(second?.description).toBe('Changed.');
    } finally {
      const stored = await serverRecipeStore.list('user:test-user');
      for (const recipe of stored.filter((item) => item.name === name)) {
        await serverRecipeStore.remove(recipe.id);
      }
    }
  });
});
