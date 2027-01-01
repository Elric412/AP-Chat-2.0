// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { runSwarmTool } from '../swarm/tools/tool-runner';
import type { SwarmToolCall, SwarmToolContext } from '../types/swarm/tools';
import type { ToolResult } from '../types/messages';

function call(tool: string, args: Record<string, unknown>): SwarmToolCall {
  return { id: `call-${tool}`, tool, args, raw: JSON.stringify({ tool, args }) };
}

function ctx(capabilities: SwarmToolContext['capabilities']): SwarmToolContext {
  return {
    conversationId: 'conv-swarm-ingress',
    capabilities,
    signal: new AbortController().signal,
  } as SwarmToolContext;
}

const ok = (): Promise<ToolResult> => Promise.resolve({ toolCallId: 'x', output: 'ok', isError: false });

describe('swarm ingress — same canonical validator as chat', () => {
  it('preserves significant whitespace in content, code and commands', async () => {
    const execute = vi.fn(async (c: { arguments: Record<string, unknown> }) => {
      void c;
      return { toolCallId: 'x', output: 'ok', isError: false };
    });
    const content = '  indented\n\n';
    await runSwarmTool(call('write_file', { path: 'a.txt', content }), ctx(['files']), { execute });
    expect(execute).toHaveBeenCalledTimes(1);
    expect((execute.mock.calls[0]![0] as { arguments: Record<string, unknown> }).arguments.content).toBe(content);

    execute.mockClear();
    const code = '\nvalue = 1\n';
    await runSwarmTool(call('run_code', { language: 'python', code }), ctx(['code']), { execute });
    const args = (execute.mock.calls[0]![0] as { arguments: Record<string, unknown> }).arguments;
    expect(args.code).toBe(code);
    expect(args.language).toBe('python');
  });

  it('maps a documented alias onto the canonical argument', async () => {
    const execute = vi.fn(async (c: { arguments: Record<string, unknown> }) => {
      void c;
      return { toolCallId: 'x', output: 'ok', isError: false };
    });
    await runSwarmTool(call('run_shell', { cmd: 'ls' }), ctx(['code']), { execute });
    const args = (execute.mock.calls[0]![0] as { arguments: Record<string, unknown> }).arguments;
    expect(args.command).toBe('ls');
  });

  it('refuses conflicting aliases instead of choosing a value', async () => {
    const execute = vi.fn(ok);
    const obs = await runSwarmTool(call('run_shell', { command: 'ls', cmd: 'rm -rf /' }), ctx(['code']), { execute });
    expect(obs.ok).toBe(false);
    expect(obs.summary).toMatch(/Conflicting values/i);
    expect(execute).not.toHaveBeenCalled();
  });

  it('reports a missing required argument instead of executing', async () => {
    const execute = vi.fn(ok);
    const obs = await runSwarmTool(call('write_file', { path: 'a.txt' }), ctx(['files']), { execute });
    expect(obs.ok).toBe(false);
    expect(obs.summary).toMatch(/content/);
    expect(execute).not.toHaveBeenCalled();
  });

  it('keeps capability authorization after a repaired call', async () => {
    const execute = vi.fn(ok);
    // `cmd` is repaired to `command`, but the capability gate still holds.
    const obs = await runSwarmTool(call('run_shell', { cmd: 'ls' }), ctx(['files']), { execute });
    expect(obs.ok).toBe(false);
    expect(obs.summary).toMatch(/not permitted/);
    expect(execute).not.toHaveBeenCalled();
  });

  it('cannot reach a tool outside the swarm surface through a repaired name', async () => {
    const execute = vi.fn(ok);
    const obs = await runSwarmTool(call('web_opn', { handle: 'h1' }), ctx(['web_search']), { execute });
    expect(obs.ok).toBe(false);
    expect(execute).not.toHaveBeenCalled();
  });
});
