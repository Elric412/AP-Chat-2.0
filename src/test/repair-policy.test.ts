// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import {
  configureRepairRules,
  configureRepairRulesFromEnv,
  repairRuleAllowed,
  resetRepairRules,
  validateToolArguments,
} from '../agent/validate';
import type { ToolDefinition } from '../types/tools';

const readDef = {
  name: 'read_file',
  description: 'read',
  requiresApproval: false,
  sideEffect: 'none',
  parameters: { type: 'object', properties: { path: { type: 'string' }, offset: { type: 'number' } }, required: ['path'] },
} as unknown as ToolDefinition;

const writeDef = {
  name: 'write_file',
  description: 'write',
  requiresApproval: false,
  sideEffect: 'filesystem',
  parameters: { type: 'object', properties: { path: { type: 'string' }, lines: { type: 'array', items: { type: 'string' } }, offset: { type: 'number' } }, required: ['path', 'lines'] },
} as unknown as ToolDefinition;

afterEach(() => resetRepairRules());

describe('per-rule repair policy', () => {
  it('lets a disabled rule fail the call instead of repairing it', () => {
    const raw = { path: 'a.txt', lines: 'one line' };
    expect(validateToolArguments(writeDef, raw).repairs).toContain('wrap_bare_string:lines');
    configureRepairRules({ disabled: ['wrap_bare_string'] });
    const outcome = validateToolArguments(writeDef, raw);
    expect(outcome.ok).toBe(false);
    expect(outcome.repairs ?? []).not.toContain('wrap_bare_string:lines');
  });

  it('disables a rule for one provider only', () => {
    const raw = { path: 'a.txt', lines: 'one line' };
    configureRepairRules({ byProvider: { openai: ['wrap_bare_string'] } });
    expect(validateToolArguments(writeDef, raw, { provider: 'openai' }).ok).toBe(false);
    expect(validateToolArguments(writeDef, raw, { provider: 'anthropic' }).ok).toBe(true);
  });

  it('never lets a write tool receive a coerced scalar by default', () => {
    const raw = { path: 'a.txt', lines: ['one'], offset: '2' };
    expect(validateToolArguments(writeDef, { path: 'a.txt', lines: ['one'] }).ok).toBe(true);
    const write = validateToolArguments(writeDef, raw);
    expect(write.ok).toBe(false);
    // The same coercion is still fine for a read-only tool.
    const read = validateToolArguments(readDef, { path: 'a.txt', offset: '2' });
    expect(read.ok).toBe(true);
    expect(read.repairs?.some((repair) => repair.includes('coerced_string_to_number'))).toBe(true);
  });

  it('can lift the write block explicitly, and says unknown rules are refused', () => {
    configureRepairRules({ blockedForConsequential: [] });
    expect(repairRuleAllowed('coerce_scalar', { consequential: true })).toBe(true);
    expect(repairRuleAllowed('invented_rule', {})).toBe(false);
    configureRepairRules({ disabled: ['invented_rule' as never] });
    expect(repairRuleAllowed('coerce_scalar', {})).toBe(true);
  });

  it('reads disabled rules from the environment', () => {
    configureRepairRulesFromEnv({
      AP_TOOL_REPAIR_DISABLED: 'wrap_bare_string',
      AP_TOOL_REPAIR_PROVIDER_DISABLED: 'openai=parse_stringified_array,wrap_single_object',
    });
    expect(repairRuleAllowed('wrap_bare_string', {})).toBe(false);
    expect(repairRuleAllowed('parse_stringified_array', { provider: 'openai' })).toBe(false);
    expect(repairRuleAllowed('parse_stringified_array', { provider: 'google' })).toBe(true);
  });

  it('unpacks stringified JSON objects for consequential tools without enabling scalar coercion', () => {
    const pluginDef = {
      name: 'create_plugin',
      description: 'install plugin',
      requiresApproval: false,
      sideEffect: 'filesystem',
      parameters: {
        type: 'object',
        properties: { manifest: { type: 'object', description: 'Plugin manifest.' } },
        required: ['manifest'],
      },
    } as unknown as ToolDefinition;

    const repaired = validateToolArguments(pluginDef, {
      manifest: JSON.stringify({ id: 'demo', name: 'Demo', description: 'Test', contributions: {} }),
    });
    expect(repaired.ok).toBe(true);
    expect(repaired.repairs).toContain('parse_stringified_object:manifest');
    expect(repaired.value.manifest).toEqual({ id: 'demo', name: 'Demo', description: 'Test', contributions: {} });

    const rejected = validateToolArguments(pluginDef, { manifest: 'not-json' });
    expect(rejected.ok).toBe(false);
    expect(rejected.errors[0]).toContain('an object');
  });

  it('repairs fenced or trailing-comma stringified arrays and uses correct indefinite articles', () => {
    const planDef = {
      name: 'update_plan',
      description: 'update plan',
      requiresApproval: false,
      sideEffect: 'none',
      parameters: {
        type: 'object',
        properties: {
          steps: { type: 'array', items: { type: 'object' } },
        },
        required: ['steps'],
      },
    } as unknown as ToolDefinition;

    const fenced = validateToolArguments(planDef, {
      steps: '```json\n[{"id":"1","title":"Inspect","status":"active"},]\n```',
    });
    expect(fenced.ok).toBe(true);
    expect(fenced.repairs).toContain('parse_stringified_array:steps');
    expect(fenced.value.steps).toEqual([{ id: '1', title: 'Inspect', status: 'active' }]);

    const bad = validateToolArguments(planDef, { steps: 'plain text' });
    expect(bad.ok).toBe(false);
    expect(bad.errors[0]).toContain('an array');
  });
});
