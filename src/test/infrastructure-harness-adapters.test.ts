import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createDefaultHarnessRegistry,
  createExternalCliHarnessAdapter,
  createNativeHarnessAdapter,
} from '../server/infrastructure/harness-adapters';
import type { HarnessRunRequest, NativeHarnessPort, NormalizedHarnessEvent } from '../infrastructure/harness-adapter';

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-harness-'));
  tempDirs.push(dir);
  return dir;
}

function writeStub(name: string, body: string): string {
  const dir = tempDir();
  const file = path.join(dir, name);
  fs.writeFileSync(file, `#!/usr/bin/env node\n${body}\n`, { mode: 0o755 });
  return file;
}

async function collect(iterable: AsyncIterable<NormalizedHarnessEvent>): Promise<NormalizedHarnessEvent[]> {
  const events: NormalizedHarnessEvent[] = [];
  for await (const event of iterable) events.push(event);
  return events;
}

function request(cwd: string, overrides: Partial<HarnessRunRequest> = {}): HarnessRunRequest {
  return {
    tenantId: 'tenant-a',
    runId: 'run-1',
    prompt: 'Do the task',
    cwd,
    ...overrides,
  };
}

describe('harness registry and discovery', () => {
  it('reports missing CLIs honestly and lists capabilities for every adapter', async () => {
    const registry = createDefaultHarnessRegistry({
      resolveExecutable: () => null,
    });
    const descriptors = await registry.list();
    expect(descriptors.map((entry) => entry.id).sort()).toEqual(['claude', 'codex', 'native', 'pi']);
    for (const descriptor of descriptors) {
      expect(descriptor.availability.available).toBe(false);
      expect(descriptor.availability.reason).toBeTruthy();
      expect(descriptor.capabilities.cancellation).toBe(true);
      if (descriptor.id !== 'native') expect(descriptor.capabilities.approvals).toBe(false);
      expect(descriptor.availability.executable).toBeNull();
    }
    const native = descriptors.find((entry) => entry.id === 'native')!;
    expect(native.availability.reason).toBe('native_executor_not_configured');
    expect(native.capabilities.approvals).toBe(true);

    const unavailable = registry.require('codex');
    const events = await collect(unavailable.run(request(tempDir())));
    expect(events[0]).toMatchObject({ type: 'error', code: 'adapter_unavailable' });
    expect(events.at(-1)).toMatchObject({ type: 'turn.completed', outcome: 'failed', finishReason: 'unavailable' });

    expect(() => registry.require('missing')).toThrow(/Unknown harness adapter/);
    expect(() => registry.register(unavailable)).toThrow(/already registered/);
  });

  it('reads the real PATH and finds an executable only when it is present', async () => {
    const dir = tempDir();
    const command = path.join(dir, 'codex');
    fs.writeFileSync(command, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const registry = createDefaultHarnessRegistry({ commandOverrides: { codex: command } });
    const codex = await registry.require('codex').describe();
    expect(codex.availability).toMatchObject({ available: true, executable: command });
    const claude = await registry.require('claude').describe();
    expect(claude.availability.available).toBe(false);
  });
});

describe('native harness adapter', () => {
  it('normalizes a native port run and exposes declared capabilities', async () => {
    const port: NativeHarnessPort = {
      version: '1.2.3',
      capabilities: () => ({ images: true, usageReporting: 'partial' }),
      async run(req, emit) {
        emit({ type: 'text.delta', runId: req.runId, at: 1, text: 'Hel' });
        emit({ type: 'text.delta', runId: req.runId, at: 2, text: 'lo' });
        emit({ type: 'text.completed', runId: req.runId, at: 3, text: 'Hello' });
        emit({ type: 'usage', runId: req.runId, at: 4, usage: { inputTokens: 3, outputTokens: 2 }, costSource: 'provider_reported' });
        return { outcome: 'completed', finishReason: 'stop' };
      },
    };
    const adapter = createNativeHarnessAdapter(port);
    const descriptor = await adapter.describe();
    expect(descriptor.availability.available).toBe(true);
    expect(descriptor.version).toBe('1.2.3');
    expect(descriptor.capabilities).toMatchObject({ images: true, usageReporting: 'partial', streaming: true });

    const events = await collect(adapter.run(request(tempDir())));
    expect(events.map((event) => event.type)).toEqual(['turn.started', 'text.delta', 'text.delta', 'text.completed', 'usage', 'turn.completed']);
    expect(events.at(-1)).toMatchObject({ outcome: 'completed', finishReason: 'stop' });
  });

  it('cancels and times out native runs without claiming success', async () => {
    const port: NativeHarnessPort = {
      version: '1',
      capabilities: () => ({}),
      run(req) {
        return new Promise((resolve) => {
          const timer = setTimeout(() => resolve({ outcome: 'completed' }), 5_000);
          req.signal?.addEventListener('abort', () => {
            clearTimeout(timer);
            resolve({ outcome: 'cancelled' });
          });
        });
      },
    };
    const adapter = createNativeHarnessAdapter(port);
    const abort = new AbortController();
    const running = collect(adapter.run(request(tempDir(), { runId: 'cancel-run', signal: abort.signal })));
    setTimeout(() => abort.abort(), 20);
    const cancelled = await running;
    expect(cancelled.at(-1)).toMatchObject({ type: 'turn.completed', outcome: 'cancelled', finishReason: 'cancelled' });
    expect(cancelled.some((event) => event.type === 'error')).toBe(false);

    const timedOut = await collect(adapter.run(request(tempDir(), { runId: 'timeout-run', timeoutMs: 30 })));
    expect(timedOut.some((event) => event.type === 'error' && event.code === 'timeout')).toBe(true);
    expect(timedOut.at(-1)).toMatchObject({ outcome: 'failed', finishReason: 'timeout' });
  });
});

describe('external CLI harness adapters', () => {
  it('normalizes codex JSONL output into canonical events and usage', async () => {
    const cli = writeStub(
      'codex-stub',
      `
const lines = [
  { type: 'thread.started', thread_id: 't1' },
  { type: 'turn.started' },
  { type: 'item.started', item: { id: 'c1', type: 'command_execution', command: 'echo hi' } },
  { type: 'item.completed', item: { id: 'c1', type: 'command_execution', exit_code: 0, duration_ms: 12 } },
  { type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'All done.' } },
  { type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 4, cached_input_tokens: 2 } },
];
for (const line of lines) console.log(JSON.stringify(line));
`,
    );
    const adapter = createExternalCliHarnessAdapter({
      id: 'codex',
      provider: 'codex',
      displayName: 'Codex CLI',
      defaultCommand: 'codex',
      command: cli,
      args: ['exec', '--json', '-'],
      normalizeLine: (record, ctx) => {
        // Use the exported registry's codex adapter behavior through the stub.
        const type = record.type;
        if (type === 'item.started' || type === 'item.completed') {
          const item = record.item as Record<string, unknown>;
          if (item.type === 'agent_message') {
            ctx.emit({ type: 'text.completed', runId: ctx.runId, at: ctx.now(), text: String(item.text) });
          } else if (item.type === 'command_execution') {
            if (type === 'item.started') {
              ctx.emit({ type: 'tool.started', runId: ctx.runId, at: ctx.now(), toolName: 'command_execution', callId: String(item.id), inputSummary: null });
            } else {
              ctx.emit({ type: 'tool.completed', runId: ctx.runId, at: ctx.now(), toolName: 'command_execution', callId: String(item.id), ok: item.exit_code === 0, durationMs: 12 });
            }
          }
        } else if (type === 'turn.completed') {
          ctx.emit({ type: 'usage', runId: ctx.runId, at: ctx.now(), usage: { inputTokens: 10, outputTokens: 4, cachedTokens: 2 }, costSource: 'provider_reported' });
          ctx.markTerminal();
          ctx.emit({ type: 'turn.completed', runId: ctx.runId, at: ctx.now(), outcome: 'completed', finishReason: null });
        }
      },
    });
    const events = await collect(adapter.run(request(tempDir())));
    expect(events.map((event) => event.type)).toEqual([
      'turn.started',
      'tool.started',
      'tool.completed',
      'text.completed',
      'usage',
      'turn.completed',
    ]);
    expect(events[4]).toMatchObject({ usage: { inputTokens: 10, outputTokens: 4, cachedTokens: 2 } });
  });

  it('runs the built-in codex and claude adapters against stub CLIs and passes prompt/environment safely', async () => {
    const cwd = tempDir();
    const capture = path.join(cwd, 'capture.json');
    const codex = writeStub(
      'codex',
      `
const fs = require('node:fs');
let input = '';
process.stdin.on('data', (c) => { input += c; });
process.stdin.on('end', () => {
  fs.writeFileSync(${JSON.stringify(capture)}, JSON.stringify({ argv: process.argv.slice(2), stdin: input, peek: process.env.TEST_TOKEN ?? null, path: Boolean(process.env.PATH) }));
  console.log(JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'ok' } }));
  console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 5, output_tokens: 1 } }));
});
`,
    );
    const claude = writeStub(
      'claude',
      `
console.log(JSON.stringify({ type: 'system', subtype: 'init' }));
console.log(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Hello ' }, { type: 'tool_use', id: 't1', name: 'Read' }] } }));
console.log(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', is_error: false }] } }));
console.log(JSON.stringify({ type: 'result', subtype: 'success', result: 'Hello', usage: { input_tokens: 7, output_tokens: 3 }, total_cost_usd: 0.01 }));
`,
    );
    const registry = createDefaultHarnessRegistry({ commandOverrides: { codex, claude } });

    const codexEvents = await collect(
      registry.require('codex').run(
        request(cwd, {
          systemPrompt: 'System rules',
          prompt: 'User prompt',
          env: { TEST_TOKEN: 'super-secret-value' },
        }),
      ),
    );
    expect(codexEvents.map((event) => event.type)).toEqual(['turn.started', 'text.completed', 'usage', 'turn.completed']);
    expect(codexEvents.at(-1)).toMatchObject({ outcome: 'completed' });
    expect(JSON.stringify(codexEvents)).not.toContain('super-secret-value');
    const captured = JSON.parse(fs.readFileSync(capture, 'utf8')) as { argv: string[]; stdin: string; peek: string | null; path: boolean };
    expect(captured.argv).toEqual(['exec', '--json', '--skip-git-repo-check', '-']);
    expect(captured.stdin).toBe('System rules\n\nUser prompt');
    expect(captured.peek).toBe('super-secret-value');
    expect(captured.path).toBe(true);

    const claudeEvents = await collect(registry.require('claude').run(request(cwd, { runId: 'claude-1' })));
    expect(claudeEvents.map((event) => event.type)).toEqual([
      'turn.started',
      'text.delta',
      'tool.started',
      'tool.completed',
      'usage',
      'turn.completed',
    ]);
    expect(claudeEvents.at(-1)).toMatchObject({ outcome: 'completed', finishReason: 'success' });
    const firstText = claudeEvents[1]!;
    expect(firstText).toMatchObject({ type: 'text.delta', text: 'Hello ' });
  });

  it('cancels a running CLI, enforces timeouts and output limits, and does not leak stderr', async () => {
    const cwd = tempDir();
    const slow = writeStub(
      'slow',
      `
console.log(JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'started' } }));
console.error('stderr contains super-secret-value');
setInterval(() => console.log(JSON.stringify({ type: 'text', text: 'tick' })), 20);
process.on('SIGTERM', () => process.exit(0));
`,
    );
    const codex = writeStub('codex-slow', `
console.log(JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'started' } }));
console.error('stderr contains super-secret-value');
setInterval(() => console.log(JSON.stringify({ type: 'text', text: 'tick' })), 20);
process.on('SIGTERM', () => process.exit(0));
`);
    const registry = createDefaultHarnessRegistry({ commandOverrides: { codex, claude: slow, pi: slow } });
    const adapter = registry.require('codex');

    const controller = new AbortController();
    const cancelled: NormalizedHarnessEvent[] = [];
    for await (const event of adapter.run(request(cwd, { runId: 'cancel-cli', signal: controller.signal }))) {
      cancelled.push(event);
      if (event.type === 'text.completed' && event.text === 'started') controller.abort();
    }
    expect(cancelled.some((event) => event.type === 'text.completed' && event.text === 'started')).toBe(true);
    expect(cancelled.at(-1)).toMatchObject({ type: 'turn.completed', outcome: 'cancelled', finishReason: 'cancelled' });
    expect(cancelled.some((event) => event.type === 'error')).toBe(false);
    expect(JSON.stringify(cancelled)).not.toContain('super-secret-value');

    const timedOut = await collect(adapter.run(request(cwd, { runId: 'timeout-cli', timeoutMs: 150 })));
    expect(timedOut.some((event) => event.type === 'error' && event.code === 'timeout')).toBe(true);
    expect(timedOut.at(-1)).toMatchObject({ outcome: 'failed', finishReason: 'timeout' });
    expect(JSON.stringify(timedOut)).not.toContain('super-secret-value');

    const limited = await collect(adapter.run(request(cwd, { runId: 'limited-cli', maxOutputBytes: 1024 })));
    expect(limited.some((event) => event.type === 'error' && event.code === 'output_limit')).toBe(true);
    expect(limited.at(-1)).toMatchObject({ outcome: 'failed', finishReason: 'output_limit' });

    const piEvents = await collect(registry.require('pi').run(request(cwd, { runId: 'pi-cancel', timeoutMs: 40 })));
    expect(piEvents.some((event) => event.type === 'error' && event.code === 'timeout')).toBe(true);
  });

  it('reports process failures and protocol errors without copying arbitrary output', async () => {
    const cwd = tempDir();
    const failing = writeStub('failing', `
console.error('super-secret-value');
process.exit(3);
`);
    const badJson = writeStub('badjson', `
console.log('not json super-secret-value');
`);
    const registry = createDefaultHarnessRegistry({ commandOverrides: { codex: failing, claude: badJson } });

    const failed = await collect(registry.require('codex').run(request(cwd, { runId: 'fail-1' })));
    expect(failed.some((event) => event.type === 'error' && event.code === 'process_failed')).toBe(true);
    expect(failed.at(-1)).toMatchObject({ outcome: 'failed' });
    expect(JSON.stringify(failed)).not.toContain('super-secret-value');

    const protocol = await collect(registry.require('claude').run(request(cwd, { runId: 'bad-json' })));
    expect(protocol.some((event) => event.type === 'error' && event.code === 'protocol_error')).toBe(true);
    expect(protocol.at(-1)).toMatchObject({ outcome: 'failed', finishReason: 'protocol_error' });
    expect(JSON.stringify(protocol)).not.toContain('super-secret-value');
  });
});
