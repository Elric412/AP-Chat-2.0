// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { compileWithSynthesis, sanitizeSynthesizedDeliverables } from '../execution/synthesis';
import { ToolRegistry } from '../execution/tools';
import type { CompileInput } from '../execution/compiler';

const tools = new ToolRegistry();

function input(request: string, deliverables: CompileInput['request']['deliverables'] = []): CompileInput {
  return {
    userId: 'user_synthesis',
    request: { request, deliverables },
    tools: tools.descriptors(),
    now: 1,
  };
}

describe('model-assisted compiler synthesis', () => {
  it('fills a requested artifact, then recompiles it deterministically', async () => {
    let promptedPaths: readonly string[] = [];
    const compiled = await compileWithSynthesis(
      input('Write reports/status.md with the current release status.'),
      async (prompt) => {
        promptedPaths = prompt.paths;
        return {
          deliverables: [
            {
              path: 'reports/status.md',
              content: '# Status\n\nrelease: ready\n',
              // A model does not get to define its own acceptance criteria.
              criterion: 'contains: ready',
            },
          ],
        };
      },
    );

    expect(promptedPaths).toEqual(['reports/status.md']);
    expect(compiled.status).toBe('compiled');
    expect(compiled.synthesis).toMatchObject({
      source: 'model',
      deliverables: 1,
      paths: ['reports/status.md'],
      omitted: [],
    });
    expect(compiled.warnings.join(' ')).toMatch(/model proposed content/i);
    const writeNode = compiled.graph!.nodes.find((node) => node.input?.path === 'reports/status.md')!;
    expect(writeNode.input.content).toContain('release: ready');
    const criteria = compiled.intent.acceptanceCriteria.map((criterion) => criterion.check?.type);
    expect(criteria).not.toContain('file_contains');
    expect(criteria).toContain('file_exists');
  });

  it('keeps the clarification when synthesis fails', async () => {
    const compiled = await compileWithSynthesis(
      input('Write reports/status.md with the current release status.'),
      async () => {
        throw new Error('no provider credential');
      },
    );

    expect(compiled.status).toBe('needs_clarification');
    expect(compiled.graph).toBeNull();
    expect(compiled.synthesis).toBeUndefined();
    expect(compiled.warnings.join(' ')).toMatch(/Model synthesis failed: no provider credential/);
  });

  it('refuses paths the request did not ask for and unsafe content shapes', () => {
    const sanitized = sanitizeSynthesizedDeliverables(
      {
        deliverables: [
          { path: '../../etc/passwd', content: 'nope' },
          { path: 'reports/other.md', content: 'nope' },
          { path: 'reports/status.md', content: '' },
          { path: 'reports/status.md', content: '# Status\n' },
          { path: 'reports/status.md', content: '# Duplicate\n' },
        ],
      },
      ['reports/status.md'],
    );

    expect(sanitized.deliverables).toEqual([{ path: 'reports/status.md', content: '# Status\n' }]);
    expect(sanitized.rejected.length).toBeGreaterThan(0);
  });

  it('leaves already-deterministic compilations untouched', async () => {
    let called = false;
    const compiled = await compileWithSynthesis(
      input('Write reports/status.md.', [{ path: 'reports/status.md', content: '# Supplied\n' }]),
      async () => {
        called = true;
        return { deliverables: [] };
      },
    );

    expect(called).toBe(false);
    expect(compiled.status).toBe('compiled');
    expect(compiled.synthesis).toBeUndefined();
  });
});
