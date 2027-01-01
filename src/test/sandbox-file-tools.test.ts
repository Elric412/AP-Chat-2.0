// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import { dispatchSandboxTool } from '../sandbox/tools';
import { sandboxManager } from '../sandbox/manager';

const conversation = 'conv-file-tools';

function call(toolName: string, args: Record<string, unknown>, id = 'call-1') {
  return { id, toolName, arguments: args, status: 'executing' as const };
}

beforeEach(() => {
  sandboxManager.reset(conversation);
});

describe('sandbox file tools', () => {
  it('writes, reads and reports metadata through one path rule', async () => {
    const written = await dispatchSandboxTool(
      call('write_file', { path: 'src/app.ts', content: 'export const a = 1;\nexport const b = 2;\n' }),
      conversation,
    );
    expect(written.isError).toBe(false);
    expect(written.output).toMatchObject({ path: 'src/app.ts', created: true, lines: 3 });

    const read = await dispatchSandboxTool(call('read_file', { path: '/src/app.ts' }), conversation);
    expect(read.isError).toBe(false);
    const payload = read.output as Record<string, unknown>;
    expect(payload.path).toBe('src/app.ts');
    expect(payload.content).toContain('export const a = 1;');
    expect(payload.totalLines).toBe(3);
    expect(payload.truncated).toBe(false);
  });

  it('reads a line window with offset and limit', async () => {
    await dispatchSandboxTool(
      call('write_file', { path: 'notes.txt', content: 'one\ntwo\nthree\nfour\n' }),
      conversation,
    );
    const read = await dispatchSandboxTool(call('read_file', { path: 'notes.txt', offset: 2, limit: 2 }), conversation);
    const payload = read.output as Record<string, unknown>;
    expect(payload.content).toBe('two\nthree');
    expect(payload.startLine).toBe(2);
    expect(payload.endLine).toBe(3);
    expect(payload.truncated).toBe(true);
    expect(payload.nextOffset).toBe(4);
  });

  it('treats an identical rewrite as a no-op and keeps the file type', async () => {
    await dispatchSandboxTool(call('write_file', { path: 'doc.md', content: '# Title\n', mimeType: 'text/markdown' }), conversation);
    const again = await dispatchSandboxTool(call('write_file', { path: 'doc.md', content: '# Title\n' }), conversation);
    expect(again.isError).toBe(false);
    expect(again.output).toMatchObject({ unchanged: true });
    expect(sandboxManager.listFiles(conversation).find((file) => file.path === 'doc.md')?.mimeType).toBe('text/markdown');
  });

  it('applies a batch atomically and reports where each edit landed', async () => {
    await dispatchSandboxTool(
      call('write_file', { path: 'calc.py', content: 'a = 1\nb = 2\nprint(a + b)\n' }),
      conversation,
    );
    const edited = await dispatchSandboxTool(call('edit_file', {
      path: 'calc.py',
      edits: [
        { target: 'a = 1', replacement: 'a = 10' },
        { target: 'b = 2', replacement: 'b = 20' },
      ],
    }), conversation);

    expect(edited.isError).toBe(false);
    expect(sandboxManager.readFile(conversation, 'calc.py')).toBe('a = 10\nb = 20\nprint(a + b)\n');

    const rejected = await dispatchSandboxTool(call('edit_file', {
      path: 'calc.py',
      edits: [
        { target: 'a = 10', replacement: 'a = 100' },
        { target: 'missing', replacement: 'x' },
      ],
    }), conversation);
    expect(rejected.isError).toBe(true);
    // The first edit of the rejected batch must not have been written.
    expect(sandboxManager.readFile(conversation, 'calc.py')).toBe('a = 10\nb = 20\nprint(a + b)\n');
  });

  it('refuses a traversal path and a binary file by name', async () => {
    const traversal = await dispatchSandboxTool(call('read_file', { path: '../secret' }), conversation);
    expect(traversal.isError).toBe(true);
    expect(String((traversal.output as Record<string, unknown>).error)).toMatch(/escapes the sandbox/i);

    await dispatchSandboxTool(call('write_file', { path: 'blob.bin', content: 'A\0B' }), conversation);
    const binary = await dispatchSandboxTool(call('read_file', { path: 'blob.bin' }), conversation);
    expect(binary.isError).toBe(true);
    expect(String((binary.output as Record<string, unknown>).error)).toMatch(/not a text file/i);
  });

  it('reports an actionable error for a missing file', async () => {
    const missing = await dispatchSandboxTool(call('read_file', { path: 'nope.txt' }), conversation);
    expect(missing.isError).toBe(true);
    expect(String((missing.output as Record<string, unknown>).error)).toContain('nope.txt');
  });
});
