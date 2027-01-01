import { describe, expect, it } from 'vitest';
import { getToolSpec, selectTools } from '../tools/registry';
import {
  TOOL_CONTRACT_VERSION,
  contractHashFor,
  getToolContract,
  listToolContracts,
  toolContractFor,
  validateToolContract,
} from '../tools/tool-contract';

describe('canonical tool contracts', () => {
  it('projects every mounted tool and passes integrity validation', () => {
    const contracts = listToolContracts();
    expect(contracts.length).toBeGreaterThan(10);
    for (const contract of contracts) {
      const validation = validateToolContract(contract);
      expect(validation.errors, `${contract.name}: ${validation.errors.join(', ')}`).toEqual([]);
      expect(contract.version).toBe(TOOL_CONTRACT_VERSION);
      expect(contract.id).toBe(`tool:${contract.name}`);
      expect(contract.inputSchema).toMatchObject({ type: 'object' });
    }
  });

  it('is derived from the registry spec, not a parallel list', () => {
    const names = listToolContracts().map((contract: { name: string }) => contract.name).sort();
    const specNames = selectTools({ webSearchEnabled: true, sandboxEnabled: true, memoryEnabled: true, agentMode: true, surface: 'server' })
      .availability.map((entry) => entry.name)
      .sort();
    expect(names).toEqual(specNames);
  });

  it('hashes content deterministically and detects drift', () => {
    const spec = getToolSpec('write_file');
    expect(spec).toBeTruthy();
    const first = toolContractFor(spec!);
    const second = toolContractFor(spec!);
    expect(first.contractHash).toBe(second.contractHash);

    const tampered = { ...first, description: `${first.description} (reworded)` };
    expect(validateToolContract(tampered).errors).toContain(`tool ${first.name} content does not match its contract hash`);

    const recomputed = { ...tampered, contractHash: contractHashFor(tampered) };
    expect(validateToolContract(recomputed).ok).toBe(true);
  });

  it('classifies effects from the existing side-effect declaration', () => {
    const write = getToolContract('write_file');
    expect(write?.effects.kind).toBe('non_idempotent_write');
    expect(write?.effects.safeToRetry).toBe(false);
    expect(write?.verification.required).toBe(true);
    expect(write?.verification.verifierIds).toEqual(['execution.result_ok']);

    const view = getToolContract('view_file');
    expect(view?.effects.kind).toBe('read_only');
    expect(view?.effects.safeToRetry).toBe(true);
    expect(view?.verification.required).toBe(false);
  });

  it('names the sensitive arguments a write could redirect', () => {
    expect(getToolContract('write_file')?.security.sensitiveArguments).toContain('path');
    expect(getToolContract('edit_file')?.security.sensitiveArguments).toEqual(
      expect.arrayContaining(['path', 'target']),
    );
  });

  it('refuses a contract whose input schema is not an object schema', () => {
    const run = getToolContract('run_code');
    expect(run).toBeTruthy();
    const broken = { ...run!, inputSchema: { type: 'string' } };
    expect(validateToolContract(broken).errors.some((error) => error.includes('not an object schema'))).toBe(true);
  });

  it('returns null for a tool that is not registered', () => {
    expect(getToolContract('definitely_not_a_tool')).toBeNull();
  });

  it('marks an undeclared output contract honestly instead of assuming one', () => {
    const write = getToolContract('write_file');
    expect(write?.output.status).toBe('unvalidated');
    expect(write?.output.schema).toBeNull();
  });
});
