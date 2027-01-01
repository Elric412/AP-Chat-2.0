import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProviderAdapter, StreamRequest } from '../adapters/types';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';
import { parseAndRepairJson } from '../agent/json-repair';
import { parseFallbackToolCall } from '../agent/fallback';
import { positiveEnvInt } from '../agent/limits';
import { runAgent } from '../agent/runner';
import { AgentTaskRuntime } from '../agent/task-runtime';
import type { AgentTool } from '../agent/types';
import { normalizeAndValidateToolCall, resolveToolName } from '../agent/validate';
import { observationFromToolResult } from '../agent/gym/actions';
import { WorkerPtcRuntime } from '../intelligence/ptc/kernel';
import { createPtcTools } from '../intelligence/ptc/tools';
import { createVmPtcRuntime } from './support/ptc-vm-runtime';
import { executeShellStages, parseShellScript, type ShellStageHost } from '../sandbox/shell-command';
import { getToolDefinition } from '../tools/registry';
import { normalizePlanStatus } from '../types/plan';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Agent mode plan completion and closing turn synthesis', () => {
  it('reconciles pending plan steps via single nudge and accepts single-artifact multi-step evidence', async () => {
    const task = await AgentTaskRuntime.create({
      id: 'task-html-1',
      agentMode: true,
      goal: 'Build interactive index.html showcase',
      conversationId: 'conv-html-1',
      canWebSearch: false,
      canExecuteCode: false,
      canUseFiles: true,
    });
    await task.start();

    const files = new Map<string, string>();
    const updatePlanTool: AgentTool = {
      definition: getToolDefinition('update_plan')!,
      execute: async (call) => {
        const adopted = await task.adoptPlan(call.arguments.steps);
        if (!adopted.ok) return { toolCallId: call.id, output: adopted.error ?? 'Plan update failed', isError: true };
        return { toolCallId: call.id, output: `Plan updated (rev ${adopted.revision}).`, isError: false };
      },
    };
    const writeFileTool: AgentTool = {
      definition: getToolDefinition('write_file')!,
      execute: async (call) => {
        const filePath = String(call.arguments.path);
        const content = String(call.arguments.content ?? '');
        files.set(filePath, content);
        await task.recordToolEvidence();
        return { toolCallId: call.id, output: { changedFiles: [filePath] }, isError: false };
      },
    };

    let turn = 0;
    const adapter: ProviderAdapter = {
      providerId: 'google',
      validateKey: async () => true,
      async *stream(_apiKey: string, req: StreamRequest) {
        turn += 1;
        if (turn === 1) {
          yield {
            type: 'tool_call',
            toolCall: {
              id: 'call-plan-1',
              toolName: 'update_plan',
              arguments: {
                steps: [
                  { id: 'css', title: 'Implement distinctive CSS', status: 'active' },
                  { id: 'js', title: 'Add interactive JavaScript', status: 'pending' },
                  { id: 'verify', title: 'Verify HTML file works', status: 'pending' },
                ],
              },
            },
          };
          yield { type: 'message_end', finishReason: 'tool_calls' };
          return;
        }
        if (turn === 2) {
          yield {
            type: 'tool_call',
            toolCall: {
              id: 'call-write-1',
              toolName: 'write_file',
              arguments: {
                path: 'index.html',
                content: '<!doctype html><html><style>:root{}</style><script>console.log(1)</script></html>',
              },
            },
          };
          yield { type: 'message_end', finishReason: 'tool_calls' };
          return;
        }
        if (turn === 3) {
          // Model tries to stop without updating plan statuses yet.
          yield { type: 'delta_thinking', content: 'The HTML file is written and complete.' };
          yield { type: 'message_end', finishReason: 'stop' };
          return;
        }
        if (turn === 4) {
          const lastUser = [...req.messages].reverse().find((m) => m.role === 'user');
          const promptText = lastUser?.content.map((c) => (c.type === 'text' ? c.text : '')).join('') ?? '';
          expect(promptText).toContain('[plan incomplete]');
          yield {
            type: 'tool_call',
            toolCall: {
              id: 'call-plan-2',
              toolName: 'update_plan',
              arguments: {
                steps: [
                  { id: 'css', title: 'Implement distinctive CSS', status: 'completed' },
                  { id: 'js', title: 'Add interactive JavaScript', status: 'completed' },
                  { id: 'verify', title: 'Verify HTML file works', status: 'done' },
                ],
              },
            },
          };
          yield { type: 'message_end', finishReason: 'tool_calls' };
          return;
        }
        // Final closing turn also emits thinking-only empty prose.
        yield { type: 'delta_thinking', content: 'Everything is reconciled.' };
        yield { type: 'message_end', finishReason: 'stop' };
      },
    };

    const controller = new AbortController();
    const res = await runAgent({
      provider: 'google',
      model: 'gemini-3.1-flash-lite',
      parameters: { ...DEFAULT_PARAMETERS, thinkingEnabled: true, thinkingLevel: 'high' },
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Create index.html' }] }],
      tools: [updatePlanTool, writeFileTool],
      adapter,
      resolveApiKey: async () => 'test-key',
      context: { conversationId: 'conv-html-1', signal: controller.signal, emit: () => undefined },
      taskId: task.id,
      maxIterations: 8,
      nativeTools: true,
      signal: controller.signal,
    });

    const verified = await task.verify(res.text);
    expect(verified.passed).toBe(true);
    expect(task.snapshot.steps.every((s) => s.status === 'completed')).toBe(true);
    expect(res.text).toContain('index.html');
    expect(files.get('index.html')).toContain('<!doctype html>');
  });

  it('does not fail a run whose plan the model published but never started', async () => {
    // The reported incident: the model published a multi-step plan with every
    // step left pending, wrote the artifact, and ignored the [plan incomplete]
    // prompt. No step ever owned the work, so the gate used to report every
    // step as "never completed" and fail a run that had delivered.
    const task = await AgentTaskRuntime.create({
      id: 'task-abandoned-plan',
      agentMode: true,
      goal: 'Build a premium single-file landing page',
      conversationId: 'conv-abandoned-plan',
      canWebSearch: false,
      canExecuteCode: false,
      canUseFiles: true,
    });
    await task.start();

    const writes: string[] = [];
    const updatePlanTool: AgentTool = {
      definition: getToolDefinition('update_plan')!,
      execute: async (call) => {
        const adopted = await task.adoptPlan(call.arguments.steps);
        if (!adopted.ok) return { toolCallId: call.id, output: adopted.error ?? 'Plan update failed', isError: true };
        return { toolCallId: call.id, output: `Plan updated (rev ${adopted.revision}).`, isError: false };
      },
    };
    const writeFileTool: AgentTool = {
      definition: getToolDefinition('write_file')!,
      execute: async (call) => {
        writes.push(String(call.arguments.path));
        await task.recordToolEvidence();
        return { toolCallId: call.id, output: { changedFiles: [String(call.arguments.path)] }, isError: false };
      },
    };

    let nudged = false;
    let turn = 0;
    const adapter: ProviderAdapter = {
      providerId: 'google',
      validateKey: async () => true,
      async *stream(_apiKey, req) {
        turn += 1;
        if (turn === 1) {
          yield {
            type: 'tool_call',
            toolCall: {
              id: 'plan-1',
              toolName: 'update_plan',
              arguments: {
                steps: [
                  { id: 'hero', title: 'Build premium hero', status: 'pending' },
                  { id: 'sections', title: 'Build sections 2-4', status: 'pending' },
                  { id: 'demo', title: 'Build sections 5-7', status: 'pending' },
                  { id: 'footer', title: 'Build section 8', status: 'pending' },
                ],
              },
            },
          };
          yield { type: 'message_end', finishReason: 'tool_calls' };
          return;
        }
        if (turn === 2) {
          yield {
            type: 'tool_call',
            toolCall: { id: 'write-1', toolName: 'write_file', arguments: { path: 'index.html', content: '<html></html>' } },
          };
          yield { type: 'message_end', finishReason: 'tool_calls' };
          return;
        }
        const lastUser = [...req.messages].reverse().find((m) => m.role === 'user');
        const promptText = lastUser?.content.map((c) => (c.type === 'text' ? c.text : '')).join('') ?? '';
        if (promptText.includes('[plan incomplete]')) nudged = true;
        // The model ignores the reconciliation prompt and answers again.
        yield { type: 'delta_text', content: 'Here is the finished page.' };
        yield { type: 'message_end', finishReason: 'stop' };
      },
    };

    const controller = new AbortController();
    const res = await runAgent({
      provider: 'google',
      model: 'gemini-3.1-flash-lite',
      parameters: { ...DEFAULT_PARAMETERS },
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Build a premium single-file landing page' }] }],
      tools: [updatePlanTool, writeFileTool],
      adapter,
      resolveApiKey: async () => 'test-key',
      context: { conversationId: 'conv-abandoned-plan', signal: controller.signal, emit: () => undefined },
      taskId: task.id,
      maxIterations: 60,
      nativeTools: true,
      signal: controller.signal,
    });

    expect(nudged).toBe(true);
    expect(writes).toEqual(['index.html']);
    const verified = await task.verify(res.text);
    expect(verified.issues).toEqual([]);
    expect(verified.passed).toBe(true);
    expect(verified.warnings?.join(' ')).toMatch(/Build premium hero.*without starting this step/);
  });

  it('states the consequence in the second plan reminder', async () => {
    const task = await AgentTaskRuntime.create({
      id: 'task-second-nudge',
      agentMode: true,
      goal: 'Build a premium single-file landing page',
      conversationId: 'conv-second-nudge',
      canWebSearch: false,
      canExecuteCode: false,
      canUseFiles: true,
    });
    await task.start();

    const updatePlanTool: AgentTool = {
      definition: getToolDefinition('update_plan')!,
      execute: async (call) => {
        const adopted = await task.adoptPlan(call.arguments.steps);
        if (!adopted.ok) return { toolCallId: call.id, output: adopted.error ?? 'Plan update failed', isError: true };
        return { toolCallId: call.id, output: `Plan updated (rev ${adopted.revision}).`, isError: false };
      },
    };
    const writeFileTool: AgentTool = {
      definition: getToolDefinition('write_file')!,
      execute: async (call) => {
        await task.recordToolEvidence();
        return { toolCallId: call.id, output: { changedFiles: [String(call.arguments.path)] }, isError: false };
      },
    };

    const reminders: string[] = [];
    let turn = 0;
    const adapter: ProviderAdapter = {
      providerId: 'google',
      validateKey: async () => true,
      async *stream(_apiKey, req) {
        turn += 1;
        if (turn === 1) {
          yield { type: 'tool_call', toolCall: { id: 'plan-1', toolName: 'update_plan', arguments: { steps: [{ id: 'hero', title: 'Build premium hero', status: 'pending' }] } } };
          yield { type: 'message_end', finishReason: 'tool_calls' };
          return;
        }
        if (turn === 2) {
          yield { type: 'tool_call', toolCall: { id: 'write-1', toolName: 'write_file', arguments: { path: 'index.html', content: '<html></html>' } } };
          yield { type: 'message_end', finishReason: 'tool_calls' };
          return;
        }
        const lastUser = [...req.messages].reverse().find((m) => m.role === 'user');
        const promptText = lastUser?.content.map((c) => (c.type === 'text' ? c.text : '')).join('') ?? '';
        if (promptText.includes('[plan incomplete]')) reminders.push(promptText);
        yield { type: 'delta_text', content: 'Here is the finished page.' };
        yield { type: 'message_end', finishReason: 'stop' };
      },
    };

    const controller = new AbortController();
    const res = await runAgent({
      provider: 'google',
      model: 'gemini-3.1-flash-lite',
      parameters: { ...DEFAULT_PARAMETERS },
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Build a premium single-file landing page' }] }],
      tools: [updatePlanTool, writeFileTool],
      adapter,
      resolveApiKey: async () => 'test-key',
      context: { conversationId: 'conv-second-nudge', signal: controller.signal, emit: () => undefined },
      taskId: task.id,
      maxIterations: 10,
      nativeTools: true,
      signal: controller.signal,
    });

    expect(reminders).toHaveLength(2);
    expect(reminders[0]).not.toContain('final reminder');
    expect(reminders[1]).toContain('This is the final reminder');
    const verified = await task.verify(res.text);
    expect(verified.passed).toBe(true);
  });

  it('still rejects marking plan steps done when zero real tool work occurred', async () => {
    const task = await AgentTaskRuntime.create({
      id: 'task-no-evidence',
      agentMode: true,
      goal: 'Test unevidenced guard',
      conversationId: 'conv-guard',
      canWebSearch: false,
      canExecuteCode: false,
      canUseFiles: true,
    });
    await task.start();
    const adopted = await task.adoptPlan([
      { id: 's1', title: 'Write file', status: 'done' },
    ]);
    expect(adopted.ok).toBe(true);
    const verified = await task.verify('Done.');
    expect(verified.passed).toBe(false);
    expect(verified.issues.join(' ')).toContain('claimed done with no evidence');
    expect(normalizePlanStatus('completed')).toBe('done');
    expect(normalizePlanStatus('in-progress')).toBe('active');
    expect(normalizePlanStatus('finished')).toBe('pending');
  });
});

describe('Runner deduplication and linear dependency barriers', () => {
  it('deduplicates identical parallel-safe reads in the same turn and skips dependent execution after a failed write', async () => {
    let readCount = 0;
    let runCodeCount = 0;
    let turn = 0;

    const readTool: AgentTool = {
      definition: {
        name: 'read_file',
        description: 'Read a file',
        parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
        requiresApproval: false,
        parallelSafe: true,
        sideEffect: 'none',
      },
      execute: async (call) => {
        readCount += 1;
        return { toolCallId: call.id, output: `content:${call.arguments.path}`, isError: false };
      },
    };
    const writeTool: AgentTool = {
      definition: getToolDefinition('write_file')!,
      execute: async (call) => ({ toolCallId: call.id, output: 'disk full', isError: true }),
    };
    const editTool: AgentTool = {
      definition: getToolDefinition('edit_file')!,
      execute: async (call) => ({ toolCallId: call.id, output: 'should be skipped', isError: false }),
    };
    const runCodeTool: AgentTool = {
      definition: getToolDefinition('run_code')!,
      execute: async (call) => {
        runCodeCount += 1;
        return { toolCallId: call.id, output: 'ran', isError: false };
      },
    };

    const adapter: ProviderAdapter = {
      providerId: 'google',
      validateKey: async () => true,
      async *stream() {
        turn += 1;
        if (turn === 1) {
          yield { type: 'tool_call', toolCall: { id: 'r1', toolName: 'read_file', arguments: { path: 'app.ts' } } };
          yield { type: 'tool_call', toolCall: { id: 'r2', toolName: 'read_file', arguments: { path: 'app.ts' } } };
          yield { type: 'tool_call', toolCall: { id: 'w1', toolName: 'write_file', arguments: { path: 'out.ts', content: 'x' } } };
          yield { type: 'tool_call', toolCall: { id: 'e1', toolName: 'edit_file', arguments: { path: 'out.ts', target: 'x', replacement: 'y' } } };
          yield { type: 'tool_call', toolCall: { id: 'c1', toolName: 'run_code', arguments: { language: 'python', code: 'print(1)' } } };
          yield { type: 'message_end', finishReason: 'tool_calls' };
          return;
        }
        yield { type: 'delta_text', content: 'Done checking.' };
        yield { type: 'message_end', finishReason: 'stop' };
      },
    };

    const controller = new AbortController();
    const res = await runAgent({
      provider: 'google',
      model: 'gemini-3.1-flash-lite',
      parameters: DEFAULT_PARAMETERS,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Run turn' }] }],
      tools: [readTool, writeTool, editTool, runCodeTool],
      adapter,
      resolveApiKey: async () => 'test-key',
      context: { conversationId: 'conv-dedup', signal: controller.signal, emit: () => undefined },
      maxIterations: 4,
      nativeTools: true,
      signal: controller.signal,
    });

    expect(readCount).toBe(1);
    expect(runCodeCount).toBe(0);
    const editInv = res.toolInvocations.find((i) => i.call.id === 'e1');
    const codeInv = res.toolInvocations.find((i) => i.call.id === 'c1');
    expect(editInv?.result.isError).toBe(true);
    expect(String(editInv?.result.output)).toContain('Skipped "edit_file"');
    expect(codeInv?.result.isError).toBe(true);
    expect(String(codeInv?.result.output)).toContain('Skipped "run_code"');
  });
});

describe('JSON repair, tool alias resolution, and fallback parser', () => {
  it('repairs structural JSON errors outside strings without corrupting comments or literals inside string content', () => {
    const malformed = `{
      // leading JSON comment
      path: 'index.html',
      content: "<!doctype html>
<script>
// keep this JS comment intact: None True 'ok'
const flag = True;
</script>",
      overwrite: True,
    }`;
    const repaired = parseAndRepairJson(malformed);
    expect(repaired.success).toBe(true);
    const obj = repaired.parsed as Record<string, unknown>;
    expect(obj.path).toBe('index.html');
    expect(obj.overwrite).toBe(true);
    expect(String(obj.content)).toContain("// keep this JS comment intact: None True 'ok'");
    expect(String(obj.content)).toContain('const flag = True;');
  });

  it('resolves edit_file to edit_file instead of write_file and parses wrapped args payloads', () => {
    const tools = [getToolDefinition('write_file')!, getToolDefinition('edit_file')!];
    const resolved = resolveToolName('edit_file', tools);
    expect(resolved.resolvedDef?.name).toBe('edit_file');

    const fallback = parseFallbackToolCall(
      '<<CALL_TOOL>>{"tool":"run_shell","args":{"cmd":"ls -la"}}<<END_CALL>>',
    );
    expect(fallback?.toolName).toBe('run_shell');
    expect(fallback?.arguments).toEqual({ cmd: 'ls -la' });

    const validated = normalizeAndValidateToolCall(fallback!, [getToolDefinition('run_shell')!]);
    expect(validated.ok).toBe(true);
    expect(validated.canonicalCall.arguments).toEqual({ command: 'ls -la' });
  });
});

describe('Shell pipeline planning and execution', () => {
  it('supports piped stages when allowPipes is enabled while keeping legacy 1-arg rejection intact', async () => {
    expect(parseShellScript('ls | head -n 5').ok).toBe(false);

    const plan = parseShellScript('cat data.txt | grep ok | wc -l > count.txt', { allowPipes: true });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;

    const files = new Map<string, string>([['data.txt', 'ok:1\nno\nok:2']]);
    const host: ShellStageHost = {
      async run(command, stdin = '') {
        if (command === 'cat data.txt') {
          return { status: 'success', stdout: files.get('data.txt') ?? '', stderr: '' };
        }
        if (command === 'grep ok') {
          const lines = stdin.split('\n').filter((l) => l.includes('ok'));
          return { status: 'success', stdout: lines.join('\n'), stderr: '' };
        }
        if (command === 'wc -l') {
          const count = stdin ? stdin.split('\n').length : 0;
          return { status: 'success', stdout: String(count), stderr: '' };
        }
        return { status: 'error', stdout: '', stderr: 'unknown', error: 'unknown' };
      },
      read: (p) => files.get(p) ?? null,
      write: (p, content) => { files.set(p, content); },
    };

    const res = await executeShellStages(plan.stages, host);
    expect(res.status).toBe('success');
    expect(files.get('count.txt')).toBe('2');
    expect(res.changedFiles).toContain('count.txt');
  });

  it('keeps escaped quotes intact inside double-quoted tokens', () => {
    const plan = parseShellScript('echo "hello \\"world\\"" && ls', { allowPipes: true });
    expect(plan.ok).toBe(true);
    if (plan.ok) {
      expect(plan.stages.map((s) => s.command)).toEqual(['echo "hello \\"world\\""', 'ls']);
    }
  });
});

describe('PTC batching, nested argument repair, worker error recovery, and safe env helper', () => {
  it('runs tools.batch in the worker source, repairs aliased nested args, and propagates changed_files', async () => {
    const written = new Map<string, string>();
    const writeTool: AgentTool = {
      definition: getToolDefinition('write_file')!,
      execute: async (call) => {
        const p = String(call.arguments.path);
        written.set(p, String(call.arguments.content ?? ''));
        return { toolCallId: call.id, output: { changedFiles: [p] }, isError: false };
      },
    };
    const readTool: AgentTool = {
      definition: getToolDefinition('read_file')!,
      execute: async (call) => ({
        toolCallId: call.id,
        output: written.get(String(call.arguments.path)) ?? '',
        isError: false,
      }),
    };

    const controller = new AbortController();
    const [ptcRun] = createPtcTools({
      tools: [writeTool, readTool],
      conversationId: 'conv-ptc-batch',
      signal: controller.signal,
      createRuntime: (bridge) => createVmPtcRuntime(bridge),
    });

    const result = await ptcRun!.execute(
      {
        id: 'ptc-batch-1',
        toolName: 'ptc_run',
        arguments: {
          code: `
            await tools.batch([
              ['write_file', { file_path: 'a.txt', text: 'alpha' }],
              { name: 'write_file', arguments: { file_path: 'b.txt', text: 'beta' } }
            ]);
            const parts = await tools.all([
              ['read_file', { file_path: 'a.txt' }],
              ['read_file', { file_path: 'b.txt' }]
            ]);
            return parts.join('+');
          `,
        },
        status: 'executing',
      },
      { conversationId: 'conv-ptc-batch', signal: controller.signal, emit: () => undefined },
    );

    expect(result.isError).toBe(false);
    expect(String(result.output)).toContain('<result>\nalpha+beta\n</result>');
    expect(String(result.output)).toContain('<changed_files>\na.txt\nb.txt\n</changed_files>');

    const gymObs = observationFromToolResult({ kind: 'control', tool: 'ptc_run' }, result);
    expect(gymObs.changedFiles).toEqual(['a.txt', 'b.txt']);
  });

  it('fails promptly when WorkerPtcRuntime emits a worker error event', async () => {
    const listeners = new Map<string, Set<(ev: Event) => void>>();
    let terminated = false;
    class FakeWorker {
      addEventListener(type: string, cb: (ev: Event) => void) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(cb);
      }
      removeEventListener(type: string, cb: (ev: Event) => void) {
        listeners.get(type)?.delete(cb);
      }
      postMessage() {
        setTimeout(() => {
          for (const cb of listeners.get('error') ?? []) {
            cb({ message: 'worker crashed immediately' } as unknown as Event);
          }
        }, 5);
      }
      terminate() {
        terminated = true;
      }
    }
    vi.stubGlobal('Worker', FakeWorker);
    vi.stubGlobal('Blob', class {});
    vi.stubGlobal('URL', { createObjectURL: () => 'blob:fake', revokeObjectURL: () => {} });

    const runtime = new WorkerPtcRuntime(async () => ({ output: 'ok' }), { toolTimeoutMs: 5_000 });
    await expect(runtime.run('return 1', new AbortController().signal)).rejects.toThrow('worker crashed immediately');
    expect(terminated).toBe(true);
  });

  it('safely falls back in positiveEnvInt when process is undefined', () => {
    vi.stubGlobal('process', undefined);
    expect(positiveEnvInt('AGENT_RUN_TIMEOUT_MS', 42_000)).toBe(42_000);
  });
});
