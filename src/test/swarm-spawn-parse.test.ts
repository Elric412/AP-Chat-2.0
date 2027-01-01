// @vitest-environment jsdom
/**
 * Tests for the tolerant spawn-directive parser used by sub-agents to request
 * one deeper specialist. Covers the preferred sentinel-tag contract and the
 * legacy bare-JSON form (backward compatibility).
 */
import { describe, it, expect } from 'vitest';
import {
  parseSpawnDirective,
  parseSpawnDirectives,
  stripSpawnDirective,
  SPAWN_TAG_OPEN,
  SPAWN_TAG_CLOSE,
  SPAWN_AGENTS_TAG_OPEN,
  SPAWN_AGENTS_TAG_CLOSE,
} from '../swarm/sub-agent';

describe('parseSpawnDirective', () => {
  it('parses the sentinel-tag form embedded in prose', () => {
    const text = `I should delegate this first.\n${SPAWN_TAG_OPEN}Research the DB schema${SPAWN_TAG_CLOSE}`;
    expect(parseSpawnDirective(text)).toEqual({ spawnInstruction: 'Research the DB schema' });
  });

  it('parses the legacy bare-JSON form', () => {
    expect(parseSpawnDirective('{"spawnInstruction":"Find the API contract"}')).toEqual({
      spawnInstruction: 'Find the API contract',
    });
  });

  it('parses legacy JSON inside a code fence', () => {
    const text = '```json\n{"spawnInstruction":"Gather data"}\n```';
    expect(parseSpawnDirective(text)).toEqual({ spawnInstruction: 'Gather data' });
  });

  it('returns null for a normal direct answer (no spawn)', () => {
    expect(parseSpawnDirective('The capital of France is Paris.')).toBeNull();
  });

  it('returns null for an empty sentinel block', () => {
    expect(parseSpawnDirective(`${SPAWN_TAG_OPEN}   ${SPAWN_TAG_CLOSE}`)).toBeNull();
  });

  it('returns null for unrelated JSON objects', () => {
    expect(parseSpawnDirective('{"answer":"42"}')).toBeNull();
  });
});

describe('parseSpawnDirectives (multi-agent spawning)', () => {
  it('parses multiple sequential SPAWN tags into separate directives', () => {
    const text = `Delegating to multiple specialist agents:
${SPAWN_TAG_OPEN}Analyze backend API requirements${SPAWN_TAG_CLOSE}
${SPAWN_TAG_OPEN}Analyze frontend UI states${SPAWN_TAG_CLOSE}
${SPAWN_TAG_OPEN}Draft security audit checklist${SPAWN_TAG_CLOSE}`;

    const directives = parseSpawnDirectives(text);
    expect(directives).toHaveLength(3);
    expect(directives[0].spawnInstruction).toBe('Analyze backend API requirements');
    expect(directives[1].spawnInstruction).toBe('Analyze frontend UI states');
    expect(directives[2].spawnInstruction).toBe('Draft security audit checklist');
  });

  it('parses structured multi-agent blocks with roles', () => {
    const text = `I will spawn 2 specialists:
${SPAWN_AGENTS_TAG_OPEN}
[
  { "role": "Data Analyst", "instruction": "Extract metrics from quarterly report" },
  { "role": "Visualizer", "instruction": "Generate chart specs for trends" }
]
${SPAWN_AGENTS_TAG_CLOSE}`;

    const directives = parseSpawnDirectives(text);
    expect(directives).toHaveLength(2);
    expect(directives[0]).toEqual({
      role: 'Data Analyst',
      spawnInstruction: 'Extract metrics from quarterly report',
    });
    expect(directives[1]).toEqual({
      role: 'Visualizer',
      spawnInstruction: 'Generate chart specs for trends',
    });
  });

  it('parses tags with role attributes: <<<SPAWN role="Architect">>>', () => {
    const text = `<<<SPAWN role="Architect">>>Design high-level schema<<<END_SPAWN>>>
<<<SPAWN role="Tester">>>Write end-to-end integration tests<<<END_SPAWN>>>`;

    const directives = parseSpawnDirectives(text);
    expect(directives).toHaveLength(2);
    expect(directives[0]).toEqual({
      role: 'Architect',
      spawnInstruction: 'Design high-level schema',
    });
    expect(directives[1]).toEqual({
      role: 'Tester',
      spawnInstruction: 'Write end-to-end integration tests',
    });
  });

  it('strips all spawn directives from final text cleanly', () => {
    const text = `Here is the comprehensive plan.
${SPAWN_TAG_OPEN}Child task 1${SPAWN_TAG_CLOSE}
${SPAWN_TAG_OPEN}Child task 2${SPAWN_TAG_CLOSE}
Everything has been verified.`;

    const cleaned = stripSpawnDirective(text);
    expect(cleaned).toContain('Here is the comprehensive plan.');
    expect(cleaned).toContain('Everything has been verified.');
    expect(cleaned).not.toContain(SPAWN_TAG_OPEN);
    expect(cleaned).not.toContain('Child task 1');
  });
});
