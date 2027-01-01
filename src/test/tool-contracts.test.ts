import { describe, expect, it } from 'vitest';
import { allToolDefinitions } from '../tools/registry';

const REWRITTEN = ['write_file', 'list_files', 'reset_sandbox', 'read_file', 'research_control', 'memory_search'];

describe('tool description contract', () => {
  for (const name of REWRITTEN) {
    it(`${name} states what it does, when not to use it, and how it fails`, () => {
      const definition = allToolDefinitions().find((tool) => tool.name === name);
      expect(definition, `${name} must exist in the registry`).toBeTruthy();
      const description = definition?.description ?? '';

      expect(description.split(/\s+/).length).toBeGreaterThanOrEqual(40);
      expect(description).toMatch(/\bNot for\b/);
      expect(description).toMatch(/\bFails\b/);
      // The output shape is what lets the model decide whether to call it again.
      expect(description).toMatch(/output/i);
    });
  }

  it('reports the catalog cost so a description rewrite cannot grow silently', () => {
    const catalog = allToolDefinitions();
    const chars = catalog.reduce((sum, tool) => sum + tool.description.length, 0);
    const approxTokens = Math.round(chars / 4);

    // Printed on every run; the assertion is a ceiling, not a target.
    console.log(`tool catalog: ${catalog.length} tools, ~${approxTokens} description tokens`);
    expect(approxTokens).toBeLessThan(9_000);
  });
});
