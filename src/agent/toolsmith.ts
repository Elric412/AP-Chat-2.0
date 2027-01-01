/**
 * Agent Tool Workshop.
 *
 * The fixed tool catalog is a floor, not a ceiling. A recipe is a validated,
 * declarative composite of existing tools with typed inputs and an output
 * template. Recipes are data: they cannot execute arbitrary code, cannot call
 * approval-gated tools, and cannot reference another recipe. That makes it
 * possible for the agent to extend its own toolset without widening the
 * security boundary.
 */

import type { ToolCall, ToolResult } from '../types/messages';
import type { ToolDefinition } from '../types/tools';
import type { AgentTool } from './types';
import { toolResultText } from './types';
import { resolveToolName } from './validate';

export interface RecipeStep {
  /** Name of a directly available base tool. */
  tool: string;
  /** Arguments; strings may contain `{{input.x}}` or `{{steps.0.output}}`. */
  arguments: Record<string, unknown>;
}

export interface ToolRecipe {
  id: string;
  scope: string;
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  steps: RecipeStep[];
  output: string;
  createdAt: number;
  /** Monotonic revision, bumped whenever the same tool is replaced. */
  version?: number;
  updatedAt?: number;
}

export interface RecipeStore {
  list(scope?: string): Promise<ToolRecipe[]>;
  put(recipe: ToolRecipe): Promise<void>;
  remove(id: string): Promise<void>;
}

const RESERVED_NAMES = new Set(['create_tool']);
const NAME_RE = /^[a-z][a-z0-9_]{2,40}$/;
const MAX_STEPS = 8;
const MAX_SCHEMA_PROPERTIES = 20;

export class InMemoryRecipeStore implements RecipeStore {
  private recipes: ToolRecipe[] = [];

  async list(scope?: string): Promise<ToolRecipe[]> {
    return this.recipes
      .filter((recipe) => !scope || recipe.scope === scope)
      .map((recipe) => structuredClone(recipe));
  }

  async put(recipe: ToolRecipe): Promise<void> {
    this.recipes = [...this.recipes.filter((item) => item.id !== recipe.id), structuredClone(recipe)];
  }

  async remove(id: string): Promise<void> {
    this.recipes = this.recipes.filter((recipe) => recipe.id !== id);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export interface RecipeValidation {
  ok: boolean;
  errors: string[];
}

export function validateRecipe(
  recipe: ToolRecipe,
  available: readonly ToolDefinition[],
): RecipeValidation {
  const errors: string[] = [];
  const tools = new Map(available.map((tool) => [tool.name, tool]));

  if (!NAME_RE.test(recipe.name)) {
    errors.push('name must match ^[a-z][a-z0-9_]{2,40}$');
  }
  if (RESERVED_NAMES.has(recipe.name) || tools.has(recipe.name)) {
    errors.push(`name "${recipe.name}" is already reserved or registered`);
  }
  if (!recipe.description.trim() || recipe.description.length > 500) {
    errors.push('description must be 1-500 characters');
  }
  if (!isRecord(recipe.inputSchema) || recipe.inputSchema.type !== 'object') {
    errors.push('inputSchema must be a JSON schema object with type "object"');
  } else {
    const properties = recipe.inputSchema.properties;
    if (properties !== undefined && !isRecord(properties)) {
      errors.push('inputSchema.properties must be an object');
    } else if (isRecord(properties) && Object.keys(properties).length > MAX_SCHEMA_PROPERTIES) {
      errors.push(`inputSchema may define at most ${MAX_SCHEMA_PROPERTIES} properties`);
    }
    const required = recipe.inputSchema.required;
    if (required !== undefined && (!Array.isArray(required) || !required.every((name) => typeof name === 'string'))) {
      errors.push('inputSchema.required must be an array of strings');
    }
  }
  if (!Array.isArray(recipe.steps) || recipe.steps.length === 0 || recipe.steps.length > MAX_STEPS) {
    errors.push(`steps must contain 1-${MAX_STEPS} entries`);
  } else {
    for (const [index, step] of recipe.steps.entries()) {
      if (!isRecord(step) || typeof step.tool !== 'string' || !isRecord(step.arguments)) {
        errors.push(`step ${index + 1} must have a tool name and object arguments`);
        continue;
      }
      const tool = tools.get(step.tool);
      if (!tool) {
        errors.push(`step ${index + 1} uses unknown tool "${step.tool}"`);
      } else if (tool.requiresApproval) {
        errors.push(`step ${index + 1} uses approval-gated tool "${step.tool}", which a recipe may not wrap`);
      } else if (tool.name === 'create_tool') {
        errors.push('a recipe may not call create_tool');
      }
    }
  }
  if (!recipe.output.trim() || recipe.output.length > 4000) {
    errors.push('output must be 1-4000 characters');
  }
  if (recipe.version !== undefined && (!Number.isInteger(recipe.version) || recipe.version < 1)) {
    errors.push('version must be a positive integer');
  }
  if (recipe.updatedAt !== undefined && (typeof recipe.updatedAt !== 'number' || !Number.isFinite(recipe.updatedAt))) {
    errors.push('updatedAt must be a timestamp');
  }

  return { ok: errors.length === 0, errors };
}

function stringify(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function resolveTemplate(
  value: unknown,
  input: Record<string, unknown>,
  outputs: string[],
): unknown {
  if (typeof value === 'string') {
    const exact = value.match(/^\{\{\s*(input|steps)\.([\w.-]+)\s*\}\}$/);
    if (exact) {
      const [, source, path] = exact;
      if (source === 'input') {
        const key = path.split('.')[0];
        return input[key];
      }
      const index = Number(path.split('.')[0]);
      return Number.isInteger(index) ? outputs[index] : undefined;
    }
    return value.replace(/\{\{\s*(input|steps)\.([\w.-]+)\s*\}\}/g, (_match, source: string, path: string) => {
      if (source === 'input') {
        const key = path.split('.')[0];
        return stringify(input[key] ?? '');
      }
      const index = Number(path.split('.')[0]);
      return stringify(outputs[index] ?? '');
    });
  }
  if (Array.isArray(value)) return value.map((item) => resolveTemplate(item, input, outputs));
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, resolveTemplate(item, input, outputs)]),
    );
  }
  return value;
}

function sideEffectRank(effect: ToolDefinition['sideEffect']): number {
  switch (effect) {
    case 'process': return 4;
    case 'filesystem': return 3;
    case 'external': return 2;
    default: return 1;
  }
}

function strongestSideEffect(tools: readonly ToolDefinition[]): ToolDefinition['sideEffect'] {
  return tools
    .map((tool) => tool.sideEffect ?? 'none')
    .sort((a, b) => sideEffectRank(b) - sideEffectRank(a))[0] ?? 'none';
}

export function compileRecipe(
  recipe: ToolRecipe,
  baseTools: readonly AgentTool[],
): AgentTool | null {
  const byName = new Map(baseTools.map((tool) => [tool.definition.name, tool]));
  const validation = validateRecipe(recipe, baseTools.map((tool) => tool.definition));
  if (!validation.ok) return null;

  const steps = recipe.steps.map((step) => ({ ...step, executor: byName.get(step.tool)! }));
  const definitions = steps.map((step) => step.executor.definition);
  const timeoutMs = Math.min(180_000, definitions.reduce((total, definition) => total + (definition.timeoutMs ?? 30_000), 0));

  const definition: ToolDefinition = {
    name: recipe.name,
    description: recipe.description,
    parameters: recipe.inputSchema,
    requiresApproval: false,
    sideEffect: strongestSideEffect(definitions),
    parallelSafe: definitions.every((item) => item.parallelSafe === true),
    timeoutMs,
    // A composite must not be replayed automatically: a later step can have
    // side effects even when the first one was read-only.
    retryPolicy: { maxAttempts: 1, retryable: false, idempotent: false },
  };

  return {
    definition,
    execute: async (call: ToolCall, ctx): Promise<ToolResult> => {
      const input = call.arguments ?? {};
      const outputs: string[] = [];
      for (const [index, step] of steps.entries()) {
        const args = resolveTemplate(step.arguments, input, outputs) as Record<string, unknown>;
        const result = await step.executor.execute({
          id: `${call.id}:${index + 1}`,
          toolName: step.tool,
          arguments: args,
          status: 'executing',
        }, ctx);
        const output = toolResultText(result);
        if (result.isError) {
          return {
            toolCallId: call.id,
            output: `Recipe "${recipe.name}" failed at step ${index + 1} (${step.tool}):\n${output}`,
            isError: true,
          };
        }
        outputs.push(output);
      }
      const rendered = recipe.output.replace(
        /\{\{\s*(input|steps)\.([\w.-]+)\s*\}\}/g,
        (_match, source: string, path: string) => {
          if (source === 'input') return stringify(input[path.split('.')[0]] ?? '');
          const index = Number(path.split('.')[0]);
          return stringify(outputs[index] ?? '');
        },
      );
      return { toolCallId: call.id, output: rendered, isError: false };
    },
  };
}

export interface RecipeRepair {
  recipe: ToolRecipe;
  repairs: string[];
}

export interface RecipeIssue {
  recipe: ToolRecipe;
  errors: string[];
}

export interface RecipeDiagnostics {
  /** Recipes safe to compile: valid as authored, or repaired deterministically. */
  recipes: ToolRecipe[];
  repaired: RecipeRepair[];
  invalid: RecipeIssue[];
}

/**
 * Resolve recipe step tool names against the current catalog. Only deterministic
 * name repairs the tool-call validator already trusts (known alias or casing)
 * are applied; a removed or ambiguous tool is reported instead of guessed, so
 * an updated recipe has to be authored explicitly.
 */
export function repairRecipe(
  recipe: ToolRecipe,
  available: readonly ToolDefinition[],
): RecipeRepair & { errors: string[] } {
  const repairs: string[] = [];
  const errors: string[] = [];
  const steps = Array.isArray(recipe.steps)
    ? recipe.steps.map((step, index) => {
        if (!isRecord(step) || typeof step.tool !== 'string' || !isRecord(step.arguments)) return step;
        if (available.some((tool) => tool.name === step.tool)) return step;
        const resolved = resolveToolName(step.tool, [...available]);
        const deterministic = resolved.repairs.length > 0 && resolved.repairs.every((repair) => (
          repair.startsWith('resolved_tool_alias:') || repair.startsWith('resolved_tool_name_casing:')
        ));
        if (resolved.resolvedDef && deterministic) {
          repairs.push(`step ${index + 1}: "${step.tool}" -> "${resolved.resolvedDef.name}"`);
          return { ...step, tool: resolved.resolvedDef.name };
        }
        errors.push(
          `step ${index + 1} uses unknown tool "${step.tool}"` +
          (resolved.resolvedDef
            ? ` (it is close to "${resolved.resolvedDef.name}", which is not a known alias)`
            : resolved.error ? ` (${resolved.error})` : ''),
        );
        return step;
      })
    : recipe.steps;
  return {
    recipe: {
      ...recipe,
      steps,
      version: recipe.version ?? 1,
      updatedAt: recipe.updatedAt ?? recipe.createdAt,
    },
    repairs,
    errors,
  };
}

/**
 * The recipe load/repair/compile pipeline. Repaired recipes keep their authored
 * version so the bump history stays truthful; the caller persists them so the
 * fix sticks for later runs. Invalid recipes are returned with their errors
 * instead of silently disappearing.
 */
export function diagnoseRecipes(
  recipes: readonly ToolRecipe[],
  available: readonly ToolDefinition[],
): RecipeDiagnostics {
  const usable: ToolRecipe[] = [];
  const repaired: RecipeRepair[] = [];
  const invalid: RecipeIssue[] = [];
  for (const stored of recipes) {
    const repair = repairRecipe(stored, available);
    const validation = validateRecipe(repair.recipe, available);
    if (!validation.ok) {
      invalid.push({ recipe: stored, errors: validation.errors });
      continue;
    }
    usable.push(repair.recipe);
    if (repair.repairs.length > 0) repaired.push({ recipe: repair.recipe, repairs: repair.repairs });
  }
  return { recipes: usable, repaired, invalid };
}

export function compileRecipes(
  recipes: readonly ToolRecipe[],
  baseTools: readonly AgentTool[],
): AgentTool[] {
  const available = baseTools.map((tool) => tool.definition);
  return diagnoseRecipes(recipes, available).recipes
    .map((recipe) => compileRecipe(recipe, baseTools))
    .filter((tool): tool is AgentTool => tool !== null);
}
