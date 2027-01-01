// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import {
  CapabilityRegistry,
  buildCapability,
  canTransitionCapability,
  runCapabilityContractTests,
  validateCapability,
  type CapabilityDraft,
  type CapabilityValidationContext,
} from '../execution/capabilities';
import { ToolRegistry } from '../execution/tools';
import { VerifierRegistry } from '../execution/verification';

const tools = new ToolRegistry();

function context(registry = new CapabilityRegistry()): CapabilityValidationContext {
  return {
    tools: tools.descriptorMap(),
    verifierIds: new Set(new VerifierRegistry().list().map((verifier) => verifier.id)),
    capabilities: new Map(registry.list().map((definition) => [definition.id, definition])),
    limits: { maxSteps: 16 },
  };
}

function draft(version = '1.0.0'): CapabilityDraft {
  return {
    id: 'reports.publish',
    version,
    description: 'Write a report and render a summary from it.',
    createdBy: 'tester',
    reason: 'compose two existing tools instead of generating code',
    discoveredFrom: ['tool:fs.write', 'tool:text.render'],
    steps: [
      {
        id: 'write_report',
        kind: 'tool',
        title: 'Write the report',
        dependsOn: [],
        tool: 'fs.write',
        input: { path: 'reports/report.md', content: '# Report\n' },
        acceptance: ['crit_report'],
      },
      {
        id: 'render_summary',
        kind: 'render',
        title: 'Render the summary',
        dependsOn: ['write_report'],
        tool: 'text.render',
        input: { path: 'reports/summary.md', template: '{{source:reports/report.md}}', sources: ['reports/report.md'] },
        acceptance: ['crit_summary'],
      },
    ],
    requires: { tools: ['fs.write', 'text.render'], maxEffect: 'idempotent_write' },
    effect: tools.require('fs.write').descriptor.effect,
    risk: 'moderate',
    verifierIds: ['artifact.file_exists'],
    inputs: ['request'],
    outputs: ['artifacts'],
    tests: [
      { name: 'composition validates', input: {}, expect: 'succeeds' },
      { name: 'same composition validates again', input: {}, expect: 'succeeds' },
    ],
  };
}

describe('capability factory', () => {
  it('validates and contract-tests a declarative composition', () => {
    const registry = new CapabilityRegistry();
    const capability = buildCapability(draft(), 'GENERATED');
    const validation = validateCapability(capability, context(registry));
    expect(validation.ok).toBe(true);
    expect(validation.errors).toEqual([]);

    registry.register(capability);
    const tested = runCapabilityContractTests(capability, context(registry));
    expect(tested.ok).toBe(true);
    expect(tested.results).toHaveLength(2);
    expect(tested.results.every((result) => result.observed === 'succeeds')).toBe(true);
  });

  it('rejects an invalid composition before it can be activated', () => {
    const registry = new CapabilityRegistry();
    const invalid = buildCapability(
      {
        ...draft(),
        steps: [
          {
            id: 'write_report',
            kind: 'tool',
            title: 'Write the report',
            dependsOn: [],
            tool: 'does.not.exist',
            input: { path: 'reports/report.md', content: 'x' },
            acceptance: ['crit_report'],
          },
        ],
        requires: { tools: ['does.not.exist'], maxEffect: 'read_only' },
      },
      'GENERATED',
    );
    const validation = validateCapability(invalid, context(registry));
    expect(validation.ok).toBe(false);
    expect(validation.errors.some((error) => error.includes('unknown tool'))).toBe(true);
    expect(canTransitionCapability('GENERATED', 'ACTIVE')).toBe(false);
  });

  it('enforces the activation lifecycle and immutable versions', () => {
    const registry = new CapabilityRegistry();
    const v1 = buildCapability(draft('1.0.0'), 'GENERATED');
    registry.register(v1);
    expect(registry.get('reports.publish')!.status).toBe('GENERATED');
    expect(() => registry.transition('reports.publish', '1.0.0', 'ACTIVE')).toThrow();
    registry.transition('reports.publish', '1.0.0', 'VALIDATED');
    registry.transition('reports.publish', '1.0.0', 'CONTRACT_TESTED');
    registry.transition('reports.publish', '1.0.0', 'STAGED');
    registry.transition('reports.publish', '1.0.0', 'APPROVED');
    const active = registry.transition('reports.publish', '1.0.0', 'ACTIVE');
    expect(active.status).toBe('ACTIVE');
    expect(registry.activeVersion('reports.publish')!.version).toBe('1.0.0');

    expect(() => registry.register(v1)).toThrow(/immutable/);

    // A changed definition cannot reuse an activated version.
    const tampered = { ...registry.get('reports.publish', '1.0.0')!, description: 'rewritten after activation' };
    const validation = validateCapability(tampered, context(registry));
    expect(validation.ok).toBe(false);
    expect(validation.errors.some((error) => error.includes('hash'))).toBe(true);

    const v2 = buildCapability(draft('2.0.0'), 'GENERATED');
    registry.register(v2);
    for (const status of ['VALIDATED', 'CONTRACT_TESTED', 'STAGED', 'APPROVED'] as const) {
      registry.transition('reports.publish', '2.0.0', status);
    }
    registry.transition('reports.publish', '2.0.0', 'ACTIVE');
    expect(registry.activeVersion('reports.publish')!.version).toBe('2.0.0');
    expect(registry.get('reports.publish', '1.0.0')!.status).toBe('DEPRECATED');

    const rolledBack = registry.rollback('reports.publish', '1.0.0');
    expect(rolledBack.version).toBe('1.0.0');
    expect(rolledBack.status).toBe('ACTIVE');
    expect(registry.get('reports.publish', '2.0.0')!.status).toBe('ROLLED_BACK');
  });

  it('quarantines an unstable capability and removes it from active use', () => {
    const registry = new CapabilityRegistry();
    const capability = buildCapability(draft(), 'GENERATED');
    registry.register(capability);
    for (const status of ['VALIDATED', 'CONTRACT_TESTED', 'STAGED', 'APPROVED', 'ACTIVE'] as const) {
      registry.transition('reports.publish', '1.0.0', status);
    }
    registry.recordUse('reports.publish', '1.0.0', true);
    registry.recordUse('reports.publish', '1.0.0', false);
    const stats = registry.get('reports.publish', '1.0.0')!.stats;
    expect(stats.successes).toBe(1);
    expect(stats.failures).toBe(1);

    const quarantined = registry.quarantine('reports.publish', 'provider errors doubled');
    expect(quarantined.status).toBe('QUARANTINED');
    expect(registry.activeVersion('reports.publish')).toBeNull();
    expect(canTransitionCapability('QUARANTINED', 'STAGED')).toBe(true);
  });

  it('discovers existing capabilities and tools before proposing a new one', () => {
    const registry = new CapabilityRegistry();
    const capability = buildCapability(draft(), 'GENERATED');
    registry.register(capability);
    for (const status of ['VALIDATED', 'CONTRACT_TESTED', 'STAGED', 'APPROVED', 'ACTIVE'] as const) {
      registry.transition('reports.publish', '1.0.0', status);
    }
    const matches = registry.discover('write a report and render a summary', tools.descriptors());
    expect(matches.some((match) => match.kind === 'capability' && match.id === 'reports.publish')).toBe(true);
    expect(matches.some((match) => match.kind === 'tool' && match.id === 'fs.write')).toBe(true);
    expect(matches.every((match) => match.reason.length > 0)).toBe(true);
  });
});
