// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { dispatchSandboxTool } from '../sandbox/tools';
import { sandboxManager } from '../sandbox/manager';
import { normalizeAndValidateToolCall } from '../agent/validate';
import { getToolDefinition } from '../tools/registry';

function call(toolName: string, args: Record<string, unknown>, id = 'call-1') {
  return { id, toolName, arguments: args, status: 'executing' as const };
}

describe('read-before-write protection on the sandbox surface', () => {
  it('refuses a blind full overwrite, then allows it after a read', async () => {
    const conversation = 'conv-rbw-1';
    sandboxManager.reset(conversation);
    // Seeded outside the tool: a file the model did not author. Writing a file
    // the model itself created counts as having observed it.
    sandboxManager.writeFile(conversation, 'notes.md', 'keep me\n');

    const blind = await dispatchSandboxTool(call('write_file', { path: 'notes.md', content: 'replaced\n' }), conversation, undefined);
    expect(blind.isError).toBe(true);
    const blindPayload = blind.output as Record<string, unknown>;
    expect(blindPayload.code).toBe('unobserved_file');
    expect(String(blindPayload.error)).toContain('read_file');

    const read = await dispatchSandboxTool(call('read_file', { path: 'notes.md' }), conversation);
    expect(read.isError).toBe(false);
    const revision = (read.output as Record<string, unknown>).revision as string;

    const write = await dispatchSandboxTool(call('write_file', { path: 'notes.md', content: 'replaced\n', expected_revision: revision }), conversation);
    expect(write.isError).toBe(false);
    expect(write.output).toMatchObject({ updated: true });
    // The first sandbox dispatch in a file pays the dynamic-import cost.
  }, 20_000);

  it('refuses a stale revision and names the current one', async () => {
    const conversation = 'conv-rbw-2';
    sandboxManager.reset(conversation);
    sandboxManager.writeFile(conversation, 'a.txt', 'one\n');
    const read = await dispatchSandboxTool(call('read_file', { path: 'a.txt' }), conversation);
    const revision = (read.output as Record<string, unknown>).revision as string;

    // Another writer changes the file after the read.
    await dispatchSandboxTool(call('write_file', { path: 'a.txt', content: 'changed elsewhere\n', overwrite: true }), conversation);

    const stale = await dispatchSandboxTool(call('edit_file', { path: 'a.txt', target: 'one', replacement: 'two', expected_revision: revision }), conversation);
    expect(stale.isError).toBe(true);
    expect((stale.output as Record<string, unknown>).code).toBe('stale_revision');
  });

  it('refuses overwriting after only a partial read', async () => {
    const conversation = 'conv-rbw-3';
    sandboxManager.reset(conversation);
    const body = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join('\n');
    sandboxManager.writeFile(conversation, 'big.txt', body);
    await dispatchSandboxTool(call('read_file', { path: 'big.txt', offset: 1, limit: 3 }), conversation);
    const blind = await dispatchSandboxTool(call('write_file', { path: 'big.txt', content: 'short\n' }), conversation);
    expect(blind.isError).toBe(true);
    expect((blind.output as Record<string, unknown>).code).toBe('partial_observation');

    // The explicit escape hatch is honest and works.
    const forced = await dispatchSandboxTool(call('write_file', { path: 'big.txt', content: 'short\n', overwrite: true }), conversation);
    expect(forced.isError).toBe(false);
  });

  it('marks an identical repeated read once, then returns content again', async () => {
    const conversation = 'conv-rbw-4';
    sandboxManager.reset(conversation);
    sandboxManager.writeFile(conversation, 'd.txt', 'alpha\n');
    const first = await dispatchSandboxTool(call('read_file', { path: 'd.txt' }), conversation);
    expect((first.output as Record<string, unknown>).content).toBe('alpha\n');
    const second = await dispatchSandboxTool(call('read_file', { path: 'd.txt' }), conversation);
    expect((second.output as Record<string, unknown>).deduplicated).toBe(true);
    const third = await dispatchSandboxTool(call('read_file', { path: 'd.txt' }), conversation);
    expect((third.output as Record<string, unknown>).content).toBe('alpha\n');
  });

  it('keeps a view_file window usable for a full overwrite of a small file', async () => {
    const conversation = 'conv-rbw-5';
    sandboxManager.reset(conversation);
    sandboxManager.writeFile(conversation, 'v.txt', 'x\ny\n');
    await dispatchSandboxTool(call('view_file', { path: 'v.txt' }), conversation);
    const write = await dispatchSandboxTool(call('write_file', { path: 'v.txt', content: 'new\n' }), conversation);
    expect(write.isError).toBe(false);
  });

  it('creates a new file with expected_revision="0", returns revisions on write/edit, and refuses numeric expected_revision in validation', async () => {
    const conversation = 'conv-rbw-6';
    sandboxManager.reset(conversation);

    const created = await dispatchSandboxTool(
      call('write_file', { path: 'index.html', content: '<h1>v1</h1>\n', expected_revision: '0' }),
      conversation,
    );
    expect(created.isError).toBe(false);
    const rev1 = (created.output as Record<string, unknown>).revision as string;
    expect(typeof rev1).toBe('string');
    expect(rev1).toMatch(/^\d+:[a-z0-9]+$/);

    const edited = await dispatchSandboxTool(
      call('edit_file', { path: 'index.html', target: 'v1', replacement: 'v2', expected_revision: rev1 }),
      conversation,
    );
    expect(edited.isError).toBe(false);
    const rev2 = (edited.output as Record<string, unknown>).revision as string;
    expect(rev2).toMatch(/^\d+:[a-z0-9]+$/);
    expect(rev2).not.toBe(rev1);

    const writeDef = getToolDefinition('write_file')!;
    const numeric = normalizeAndValidateToolCall(
      { toolName: 'write_file', arguments: { path: 'index.html', content: 'x', expected_revision: 0 } },
      [writeDef],
    );
    expect(numeric.ok).toBe(false);
  });
});
