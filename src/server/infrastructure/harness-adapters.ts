/**
 * Harness adapter implementations: the built-in runtime port and external
 * coding CLIs (codex, claude, pi).
 *
 * External CLIs are discovered on PATH and spawned directly with an argument
 * array (`shell: false`). Output is streamed as JSON lines and normalized into
 * the shared harness event model. Missing commands are reported as unavailable
 * instead of failing mid-turn. Process output is bounded, cancellation and
 * timeouts terminate the child, and raw stderr or environment values are not
 * copied into events.
 */

import { spawn, type ChildProcessWithoutNullStreams, type SpawnOptionsWithoutStdio } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  HarnessRegistry,
  type HarnessAdapter,
  type HarnessCapabilities,
  type HarnessDescriptor,
  type HarnessProvider,
  type HarnessRunRequest,
  type HarnessUsage,
  type NativeHarnessPort,
  type NormalizedHarnessEvent,
} from '../../infrastructure/harness-adapter';

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const MAX_LINE_BYTES = 512 * 1024;
const MAX_EVENT_TEXT = 100_000;
const STDERR_LIMIT = 4 * 1024;

const ENV_ALLOWLIST = ['PATH', 'HOME', 'USERPROFILE', 'LANG', 'LC_ALL', 'TMPDIR', 'TEMP', 'TMP', 'SystemRoot', 'ComSpec', 'PATHEXT'] as const;

const CLI_CAPABILITIES: HarnessCapabilities = {
  streaming: true,
  toolEvents: true,
  approvals: false,
  resume: false,
  images: false,
  structuredOutput: false,
  usageReporting: 'partial',
  cancellation: true,
};

const NATIVE_CAPABILITIES: HarnessCapabilities = {
  streaming: true,
  toolEvents: true,
  approvals: true,
  resume: true,
  images: false,
  structuredOutput: false,
  usageReporting: 'full',
  cancellation: true,
};

interface EventQueue<T> {
  push(value: T): void;
  close(): void;
  iterator(): AsyncIterable<T>;
}

function createQueue<T>(): EventQueue<T> {
  const items: T[] = [];
  const waiters: Array<() => void> = [];
  let closed = false;
  return {
    push(value) {
      if (closed) return;
      items.push(value);
      const waiter = waiters.shift();
      if (waiter) waiter();
    },
    close() {
      closed = true;
      while (waiters.length > 0) waiters.shift()!();
    },
    iterator() {
      return {
        async *[Symbol.asyncIterator]() {
          for (;;) {
            while (items.length === 0 && !closed) {
              await new Promise<void>((resolve) => waiters.push(resolve));
            }
            if (items.length === 0 && closed) return;
            yield items.shift()!;
          }
        },
      };
    },
  };
}

function findExecutable(command: string, envPath: string | undefined): string | null {
  if (!command) return null;
  const isExplicit = command.includes('/') || command.includes('\\');
  const candidates: string[] = [];
  if (isExplicit) {
    candidates.push(path.resolve(command));
  } else {
    const exts = process.platform === 'win32' ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';') : [''];
    for (const dir of (envPath ?? '').split(path.delimiter)) {
      if (!dir) continue;
      for (const ext of exts) candidates.push(path.join(dir, command + ext));
    }
  }
  for (const candidate of candidates) {
    try {
      const stat = fs.statSync(candidate);
      if (!stat.isFile()) continue;
      if (process.platform !== 'win32') fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // Keep scanning.
    }
  }
  return null;
}

function childEnvironment(request: HarnessRunRequest, envPath: string | undefined): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of ENV_ALLOWLIST) {
    const value = key === 'PATH' ? envPath ?? process.env.PATH : process.env[key];
    if (typeof value === 'string') env[key] = value;
  }
  if (request.env) {
    for (const [key, value] of Object.entries(request.env)) env[key] = value;
  }
  return env;
}

function clampLimit(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(value)));
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function normalizeUsage(raw: unknown): HarnessUsage | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  const input = numberOrNull(record.input_tokens ?? record.inputTokens ?? record.prompt_tokens ?? record.promptTokens);
  const output = numberOrNull(record.output_tokens ?? record.outputTokens ?? record.completion_tokens ?? record.completionTokens);
  const cached = numberOrNull(record.cached_tokens ?? record.cachedTokens ?? record.cache_read_input_tokens ?? record.cacheReadInputTokens);
  const reasoning = numberOrNull(record.reasoning_tokens ?? record.reasoningTokens);
  const cost = numberOrNull(record.cost_usd ?? record.costUsd ?? record.total_cost_usd ?? record.totalCostUsd);
  const usage: HarnessUsage = {
    ...(input !== null ? { inputTokens: input } : {}),
    ...(output !== null ? { outputTokens: output } : {}),
    ...(cached !== null ? { cachedTokens: cached } : {}),
    ...(reasoning !== null ? { reasoningTokens: reasoning } : {}),
    ...(cost !== null ? { costUsd: cost } : {}),
  };
  return Object.keys(usage).length > 0 ? usage : null;
}

interface NormalizeContext {
  readonly runId: string;
  readonly now: () => number;
  emit(event: NormalizedHarnessEvent): void;
  terminal(): void;
  markTerminal(): void;
  hasEmittedText(): boolean;
  markTextEmitted(): void;
}

interface LineNormalizer {
  (line: Record<string, unknown>, ctx: NormalizeContext): void;
}

function normalizeCodexLine(record: Record<string, unknown>, ctx: NormalizeContext): void {
  const type = typeof record.type === 'string' ? record.type : '';
  const at = ctx.now();
  if (type === 'item.started' || type === 'item.completed') {
    const item = record.item;
    if (!item || typeof item !== 'object') return;
    const entry = item as Record<string, unknown>;
    const itemType = typeof entry.type === 'string' ? entry.type : '';
    const callId = typeof entry.id === 'string' ? truncate(entry.id, 120) : null;
    if (itemType === 'agent_message') {
      if (type === 'item.completed' && typeof entry.text === 'string') {
        ctx.markTextEmitted();
        ctx.emit({ type: 'text.completed', runId: ctx.runId, at, text: truncate(entry.text, MAX_EVENT_TEXT) });
      }
      return;
    }
    if (itemType === 'command_execution' || itemType === 'mcp_tool_call' || itemType === 'file_change' || itemType === 'tool_call') {
      const name = itemType === 'mcp_tool_call' && typeof entry.tool === 'string'
        ? truncate(entry.tool, 120)
        : itemType === 'file_change'
          ? 'file_change'
          : itemType === 'command_execution'
            ? 'command_execution'
            : typeof entry.name === 'string'
              ? truncate(entry.name, 120)
              : 'tool';
      if (type === 'item.started') {
        // Only a short summary is kept; arbitrary command text may contain secrets.
        const summary = itemType === 'file_change' && Array.isArray(entry.changes) ? `${entry.changes.length} file change(s)` : null;
        ctx.emit({ type: 'tool.started', runId: ctx.runId, at, toolName: name, callId, inputSummary: summary });
      } else {
        const ok = itemType === 'command_execution' ? entry.exit_code === 0 : entry.status !== 'failed' && entry.error == null;
        ctx.emit({ type: 'tool.completed', runId: ctx.runId, at, toolName: name, callId, ok, durationMs: numberOrNull(entry.duration_ms) });
      }
      return;
    }
    return;
  }
  if (type === 'turn.completed') {
    const usage = normalizeUsage(record.usage);
    if (usage) ctx.emit({ type: 'usage', runId: ctx.runId, at, usage, costSource: 'provider_reported' });
    ctx.markTerminal();
    ctx.emit({ type: 'turn.completed', runId: ctx.runId, at, outcome: 'completed', finishReason: null });
    return;
  }
  if (type === 'turn.failed' || type === 'error') {
    ctx.emit({ type: 'error', runId: ctx.runId, at, code: type === 'turn.failed' ? 'turn_failed' : 'cli_error', message: 'The CLI reported an error.', retryable: type === 'error' });
    ctx.markTerminal();
    ctx.emit({ type: 'turn.completed', runId: ctx.runId, at, outcome: 'failed', finishReason: type });
  }
}

function normalizeClaudeLine(record: Record<string, unknown>, ctx: NormalizeContext): void {
  const type = typeof record.type === 'string' ? record.type : '';
  const at = ctx.now();
  if (type === 'assistant') {
    const message = record.message;
    const content = message && typeof message === 'object' ? (message as Record<string, unknown>).content : null;
    if (!Array.isArray(content)) return;
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      const entry = block as Record<string, unknown>;
      if (entry.type === 'text' && typeof entry.text === 'string') {
        ctx.markTextEmitted();
        ctx.emit({ type: 'text.delta', runId: ctx.runId, at, text: truncate(entry.text, MAX_EVENT_TEXT) });
      } else if (entry.type === 'tool_use') {
        const name = typeof entry.name === 'string' ? truncate(entry.name, 120) : 'tool';
        const callId = typeof entry.id === 'string' ? truncate(entry.id, 120) : null;
        ctx.emit({ type: 'tool.started', runId: ctx.runId, at, toolName: name, callId, inputSummary: null });
      }
      if (entry.type === 'tool_result') {
        const callId = typeof entry.tool_use_id === 'string' ? truncate(entry.tool_use_id, 120) : null;
        ctx.emit({ type: 'tool.completed', runId: ctx.runId, at, toolName: null, callId, ok: entry.is_error !== true, durationMs: null });
      }
    }
    return;
  }
  if (type === 'user') {
    const message = record.message;
    const content = message && typeof message === 'object' ? (message as Record<string, unknown>).content : null;
    if (!Array.isArray(content)) return;
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      const entry = block as Record<string, unknown>;
      if (entry.type === 'tool_result') {
        const callId = typeof entry.tool_use_id === 'string' ? truncate(entry.tool_use_id, 120) : null;
        ctx.emit({ type: 'tool.completed', runId: ctx.runId, at, toolName: null, callId, ok: entry.is_error !== true, durationMs: null });
      }
    }
    return;
  }
  if (type === 'result') {
    if (typeof record.result === 'string' && record.result.length > 0 && !ctx.hasEmittedText()) {
      ctx.markTextEmitted();
      ctx.emit({ type: 'text.completed', runId: ctx.runId, at, text: truncate(record.result, MAX_EVENT_TEXT) });
    }
    const usage = normalizeUsage(record.usage);
    const cost = numberOrNull(record.total_cost_usd);
    if (usage || cost !== null) {
      ctx.emit({
        type: 'usage',
        runId: ctx.runId,
        at,
        usage: { ...(usage ?? {}), ...(cost !== null ? { costUsd: cost } : {}) },
        costSource: 'provider_reported',
      });
    }
    const failed = typeof record.is_error === 'boolean' ? record.is_error : record.subtype !== 'success';
    if (failed) {
      ctx.emit({ type: 'error', runId: ctx.runId, at, code: 'turn_failed', message: 'The CLI reported a failed turn.', retryable: false });
    }
    ctx.markTerminal();
    ctx.emit({ type: 'turn.completed', runId: ctx.runId, at, outcome: failed ? 'failed' : 'completed', finishReason: typeof record.subtype === 'string' ? truncate(record.subtype, 80) : null });
  }
}

function normalizePiLine(record: Record<string, unknown>, ctx: NormalizeContext): void {
  const type = typeof record.type === 'string' ? record.type : '';
  const at = ctx.now();
  if (type === 'text' || type === 'text_delta' || type === 'content.delta') {
    const text = typeof record.delta === 'string' ? record.delta : typeof record.text === 'string' ? record.text : '';
    if (text) {
      ctx.markTextEmitted();
      ctx.emit({ type: 'text.delta', runId: ctx.runId, at, text: truncate(text, MAX_EVENT_TEXT) });
    }
    return;
  }
  if (type === 'tool_start' || type === 'tool.started') {
    ctx.emit({
      type: 'tool.started',
      runId: ctx.runId,
      at,
      toolName: typeof record.name === 'string' ? truncate(record.name, 120) : 'tool',
      callId: typeof record.id === 'string' ? truncate(record.id, 120) : null,
      inputSummary: null,
    });
    return;
  }
  if (type === 'tool_end' || type === 'tool.completed') {
    ctx.emit({
      type: 'tool.completed',
      runId: ctx.runId,
      at,
      toolName: typeof record.name === 'string' ? truncate(record.name, 120) : null,
      callId: typeof record.id === 'string' ? truncate(record.id, 120) : null,
      ok: record.ok !== false && record.isError !== true,
      durationMs: numberOrNull(record.durationMs),
    });
    return;
  }
  if (type === 'usage') {
    const usage = normalizeUsage(record.usage ?? record);
    if (usage) ctx.emit({ type: 'usage', runId: ctx.runId, at, usage, costSource: 'provider_reported' });
    return;
  }
  if (type === 'result' || type === 'done') {
    if (typeof record.text === 'string' && !ctx.hasEmittedText()) {
      ctx.markTextEmitted();
      ctx.emit({ type: 'text.completed', runId: ctx.runId, at, text: truncate(record.text, MAX_EVENT_TEXT) });
    }
    const usage = normalizeUsage(record.usage);
    if (usage) ctx.emit({ type: 'usage', runId: ctx.runId, at, usage, costSource: 'provider_reported' });
    const failed = record.ok === false || typeof record.error === 'string';
    if (failed) ctx.emit({ type: 'error', runId: ctx.runId, at, code: 'turn_failed', message: 'The CLI reported a failed turn.', retryable: false });
    ctx.markTerminal();
    ctx.emit({ type: 'turn.completed', runId: ctx.runId, at, outcome: failed ? 'failed' : 'completed', finishReason: null });
    return;
  }
  if (type === 'error') {
    ctx.emit({ type: 'error', runId: ctx.runId, at, code: 'cli_error', message: 'The CLI reported an error.', retryable: true });
    ctx.markTerminal();
    ctx.emit({ type: 'turn.completed', runId: ctx.runId, at, outcome: 'failed', finishReason: 'error' });
  }
}

interface CliAdapterOptions {
  readonly id: string;
  readonly provider: Exclude<HarnessProvider, 'native'>;
  readonly displayName: string;
  readonly defaultCommand: string;
  readonly args: readonly string[];
  readonly normalizeLine: LineNormalizer;
  readonly command?: string;
  readonly resolveExecutable?: (command: string) => string | null;
  readonly envPath?: string;
  readonly now?: () => number;
  readonly spawn?: (command: string, args: readonly string[], options: SpawnOptionsWithoutStdio) => ChildProcessWithoutNullStreams;
}

class ExternalCliHarnessAdapter implements HarnessAdapter {
  public readonly id: string;
  public readonly provider: Exclude<HarnessProvider, 'native'>;
  private readonly options: CliAdapterOptions;
  private readonly now: () => number;
  private readonly active = new Map<string, () => void>();

  constructor(options: CliAdapterOptions) {
    this.options = options;
    this.id = options.id;
    this.provider = options.provider;
    this.now = options.now ?? (() => Date.now());
  }

  private resolve(): string | null {
    const command = this.options.command ?? this.options.defaultCommand;
    const resolver =
      this.options.resolveExecutable ??
      ((name: string) => findExecutable(name, this.options.envPath ?? process.env.PATH));
    return resolver(command);
  }

  async describe(): Promise<HarnessDescriptor> {
    const executable = this.resolve();
    return {
      id: this.id,
      provider: this.provider,
      displayName: this.options.displayName,
      transport: 'cli',
      version: null,
      capabilities: CLI_CAPABILITIES,
      availability: executable
        ? { available: true, reason: null, executable }
        : { available: false, reason: 'command_not_found', executable: null },
    };
  }

  cancel(runId: string): void {
    const stop = this.active.get(runId);
    if (stop) stop();
  }

  run(request: HarnessRunRequest): AsyncIterable<NormalizedHarnessEvent> {
    const queue = createQueue<NormalizedHarnessEvent>();
    if (request.signal?.aborted) {
      queue.push({ type: 'turn.completed', runId: request.runId, at: this.now(), outcome: 'cancelled', finishReason: 'cancelled' });
      queue.close();
      return queue.iterator();
    }
    const executable = this.resolve();
    if (!executable) {
      queue.push({
        type: 'error',
        runId: request.runId,
        at: this.now(),
        code: 'adapter_unavailable',
        message: `Harness CLI "${this.options.defaultCommand}" is not available on PATH.`,
        retryable: false,
      });
      queue.push({ type: 'turn.completed', runId: request.runId, at: this.now(), outcome: 'failed', finishReason: 'unavailable' });
      queue.close();
      return queue.iterator();
    }
    void this.execute(request, executable, queue);
    return queue.iterator();
  }

  private async execute(request: HarnessRunRequest, executable: string, queue: EventQueue<NormalizedHarnessEvent>): Promise<void> {
    const now = this.now;
    const timeoutMs = clampLimit(request.timeoutMs, DEFAULT_TIMEOUT_MS, 1, 3_600_000);
    const maxOutputBytes = clampLimit(request.maxOutputBytes, DEFAULT_MAX_OUTPUT_BYTES, 1_024, 64 * 1024 * 1024);
    queue.push({ type: 'turn.started', runId: request.runId, provider: this.provider, at: now() });

    const spawnFn =
      this.options.spawn ??
      ((command: string, args: readonly string[], options: SpawnOptionsWithoutStdio) =>
        spawn(command, args, options) as unknown as ChildProcessWithoutNullStreams);
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawnFn(executable, [...this.options.args], {
        cwd: request.cwd,
        env: childEnvironment(request, this.options.envPath ?? process.env.PATH),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch {
      queue.push({ type: 'error', runId: request.runId, at: now(), code: 'spawn_failed', message: 'Could not start the harness CLI process.', retryable: false });
      queue.push({ type: 'turn.completed', runId: request.runId, at: now(), outcome: 'failed', finishReason: 'spawn_failed' });
      queue.close();
      return;
    }

    let terminal = false;
    let textEmitted = false;
    let stopped = false;
    let outputBytes = 0;
    let stderrBytes = 0;
    let lineBuffer = '';
    let killTimer: NodeJS.Timeout | null = null;
    const ctx: NormalizeContext = {
      runId: request.runId,
      now,
      emit: (event) => {
        // A normalizer may mark the run terminal just before emitting the
        // terminal event; later non-terminal events are ignored.
        if (!terminal || event.type === 'turn.completed') queue.push(event);
      },
      terminal: () => terminal,
      markTerminal: () => {
        terminal = true;
      },
      hasEmittedText: () => textEmitted,
      markTextEmitted: () => {
        textEmitted = true;
      },
    };

    const killChild = (): void => {
      try {
        child.kill('SIGTERM');
      } catch {
        // already gone
      }
      killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // already gone
        }
      }, 1_000);
      killTimer.unref?.();
    };

    const stopWith = (code: string, message: string, retryable: boolean, outcome: 'cancelled' | 'failed', finishReason: string): void => {
      if (stopped) return;
      stopped = true;
      if (!terminal) {
        if (outcome !== 'cancelled') {
          queue.push({ type: 'error', runId: request.runId, at: now(), code, message, retryable });
        }
        terminal = true;
      }
      queue.push({ type: 'turn.completed', runId: request.runId, at: now(), outcome, finishReason });
      killChild();
    };

    const cancel = (): void => {
      stopWith('cancelled', 'Harness run was cancelled.', false, 'cancelled', 'cancelled');
    };
    this.active.set(request.runId, cancel);
    const onAbort = (): void => cancel();
    request.signal?.addEventListener('abort', onAbort, { once: true });

    const timeout = setTimeout(() => {
      stopWith('timeout', `Harness run exceeded ${timeoutMs} ms.`, true, 'failed', 'timeout');
    }, timeoutMs);
    timeout.unref?.();

    let cleaned = false;
    const cleanup = (): void => {
      if (cleaned) return;
      cleaned = true;
      clearTimeout(timeout);
      if (killTimer) clearTimeout(killTimer);
      request.signal?.removeEventListener('abort', onAbort);
      this.active.delete(request.runId);
      queue.close();
    };

    const processLine = (line: string): void => {
      if (line.trim().length === 0) return;
      if (Buffer.byteLength(line, 'utf8') > MAX_LINE_BYTES) {
        stopWith('output_limit', 'Harness output line exceeded the size limit.', false, 'failed', 'output_limit');
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        stopWith('protocol_error', 'Harness CLI emitted a non-JSON line.', false, 'failed', 'protocol_error');
        return;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        stopWith('protocol_error', 'Harness CLI emitted a non-object JSON event.', false, 'failed', 'protocol_error');
        return;
      }
      this.options.normalizeLine(parsed as Record<string, unknown>, ctx);
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (stopped) return;
      outputBytes += Buffer.byteLength(chunk, 'utf8');
      if (outputBytes > maxOutputBytes) {
        stopWith('output_limit', 'Harness output exceeded the size limit.', false, 'failed', 'output_limit');
        return;
      }
      lineBuffer += chunk;
      let newline = lineBuffer.indexOf('\n');
      while (newline >= 0 && !stopped) {
        const line = lineBuffer.slice(0, newline);
        lineBuffer = lineBuffer.slice(newline + 1);
        processLine(line);
        newline = lineBuffer.indexOf('\n');
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      // Stderr is counted but never copied into events: it can contain secrets.
      if (stderrBytes < STDERR_LIMIT) stderrBytes = Math.min(STDERR_LIMIT, stderrBytes + Buffer.byteLength(chunk, 'utf8'));
    });
    child.on('error', () => {
      if (stopped) return;
      if (!terminal) {
        queue.push({ type: 'error', runId: request.runId, at: now(), code: 'spawn_failed', message: 'Could not start the harness CLI process.', retryable: false });
        terminal = true;
      }
      queue.push({ type: 'turn.completed', runId: request.runId, at: now(), outcome: 'failed', finishReason: 'spawn_failed' });
      cleanup();
    });
    child.on('close', (code, signal) => {
      if (stopped) {
        cleanup();
        return;
      }
      if (lineBuffer.length > 0) {
        processLine(lineBuffer);
        lineBuffer = '';
      }
      if (!stopped && !terminal) {
        if (code === 0) {
          queue.push({ type: 'turn.completed', runId: request.runId, at: now(), outcome: 'completed', finishReason: null });
        } else {
          queue.push({
            type: 'error',
            runId: request.runId,
            at: now(),
            code: 'process_failed',
            message: signal ? `Harness CLI ended by signal ${signal}.` : `Harness CLI exited with code ${code ?? 'unknown'}.`,
            retryable: false,
          });
          queue.push({ type: 'turn.completed', runId: request.runId, at: now(), outcome: 'failed', finishReason: 'process_failed' });
        }
      }
      cleanup();
    });


    try {
      const stdin = request.systemPrompt
        ? `${request.systemPrompt}\n\n${request.prompt}`
        : request.prompt;
      child.stdin.on('error', () => {
        // The process may exit before reading stdin; that is reported by close/error.
      });
      child.stdin.end(stdin);
    } catch {
      stopWith('spawn_failed', 'Could not send input to the harness CLI process.', false, 'failed', 'spawn_failed');
    }
  }
}

class NativeHarnessAdapter implements HarnessAdapter {
  public readonly id: string;
  public readonly provider = 'native' as const;
  private readonly port: NativeHarnessPort | null;
  private readonly active = new Map<string, AbortController>();

  constructor(id: string, port: NativeHarnessPort | null) {
    this.id = id;
    this.port = port;
  }

  async describe(): Promise<HarnessDescriptor> {
    if (!this.port) {
      return {
        id: this.id,
        provider: 'native',
        displayName: 'AP-Chat native runtime',
        transport: 'in-process',
        version: null,
        capabilities: NATIVE_CAPABILITIES,
        availability: { available: false, reason: 'native_executor_not_configured', executable: null },
      };
    }
    return {
      id: this.id,
      provider: 'native',
      displayName: 'AP-Chat native runtime',
      transport: 'in-process',
      version: this.port.version,
      capabilities: { ...NATIVE_CAPABILITIES, ...this.port.capabilities() },
      availability: { available: true, reason: null, executable: null },
    };
  }

  cancel(runId: string): void {
    this.active.get(runId)?.abort();
  }

  run(request: HarnessRunRequest): AsyncIterable<NormalizedHarnessEvent> {
    const queue = createQueue<NormalizedHarnessEvent>();
    const now = () => Date.now();
    const port = this.port;
    if (!port) {
      queue.push({
        type: 'error',
        runId: request.runId,
        at: now(),
        code: 'adapter_unavailable',
        message: 'The native harness executor is not configured.',
        retryable: false,
      });
      queue.push({ type: 'turn.completed', runId: request.runId, at: now(), outcome: 'failed', finishReason: 'unavailable' });
      queue.close();
      return queue.iterator();
    }
    if (request.signal?.aborted) {
      queue.push({ type: 'turn.completed', runId: request.runId, at: now(), outcome: 'cancelled', finishReason: 'cancelled' });
      queue.close();
      return queue.iterator();
    }
    const controller = new AbortController();
    const onAbort = (): void => controller.abort();
    request.signal?.addEventListener('abort', onAbort, { once: true });
    this.active.set(request.runId, controller);
    const timeoutMs = clampLimit(request.timeoutMs, DEFAULT_TIMEOUT_MS, 1, 3_600_000);
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    timeout.unref?.();
    let terminal = false;
    queue.push({ type: 'turn.started', runId: request.runId, provider: 'native', at: now() });
    void (async () => {
      try {
        const result = await port.run({ ...request, signal: controller.signal }, (event) => {
          if (terminal) return;
          if (event.type === 'turn.completed') terminal = true;
          queue.push(event);
        });
        if (!terminal) {
          const aborted = controller.signal.aborted;
          if (timedOut) {
            queue.push({
              type: 'error',
              runId: request.runId,
              at: now(),
              code: 'timeout',
              message: `Harness run exceeded ${timeoutMs} ms.`,
              retryable: true,
            });
          }
          queue.push({
            type: 'turn.completed',
            runId: request.runId,
            at: now(),
            outcome: timedOut ? 'failed' : aborted ? 'cancelled' : result.outcome ?? 'completed',
            finishReason: timedOut ? 'timeout' : aborted ? 'cancelled' : result.finishReason ?? null,
          });
        }
      } catch {
        if (!terminal) {
          const cancelled = controller.signal.aborted && !timedOut;
          if (!cancelled) {
            queue.push({
              type: 'error',
              runId: request.runId,
              at: now(),
              code: timedOut ? 'timeout' : controller.signal.aborted ? 'cancelled' : 'native_failed',
              message: timedOut
                ? `Harness run exceeded ${timeoutMs} ms.`
                : controller.signal.aborted
                  ? 'Harness run was cancelled.'
                  : 'The native harness failed.',
              retryable: timedOut,
            });
          }
          queue.push({
            type: 'turn.completed',
            runId: request.runId,
            at: now(),
            outcome: cancelled ? 'cancelled' : 'failed',
            finishReason: timedOut ? 'timeout' : cancelled ? 'cancelled' : 'native_failed',
          });
        }
      } finally {
        clearTimeout(timeout);
        request.signal?.removeEventListener('abort', onAbort);
        this.active.delete(request.runId);
        queue.close();
      }
    })();
    return queue.iterator();
  }
}

export function createNativeHarnessAdapter(port: NativeHarnessPort | null = null, id = 'native'): HarnessAdapter {
  return new NativeHarnessAdapter(id, port);
}

export function createExternalCliHarnessAdapter(options: CliAdapterOptions): HarnessAdapter {
  return new ExternalCliHarnessAdapter(options);
}

export interface DefaultHarnessOptions {
  readonly nativePort?: NativeHarnessPort | null;
  readonly commandOverrides?: Partial<Record<'codex' | 'claude' | 'pi', string>>;
  readonly resolveExecutable?: (command: string) => string | null;
}

export function createDefaultHarnessRegistry(options: DefaultHarnessOptions = {}): HarnessRegistry {
  const registry = new HarnessRegistry();
  const shared = {
    ...(options.resolveExecutable ? { resolveExecutable: options.resolveExecutable } : {}),
  };
  registry.register(createNativeHarnessAdapter(options.nativePort ?? null));
  registry.register(
    createExternalCliHarnessAdapter({
      id: 'codex',
      provider: 'codex',
      displayName: 'Codex CLI',
      defaultCommand: 'codex',
      args: ['exec', '--json', '--skip-git-repo-check', '-'],
      normalizeLine: normalizeCodexLine,
      ...(options.commandOverrides?.codex ? { command: options.commandOverrides.codex } : {}),
      ...shared,
    }),
  );
  registry.register(
    createExternalCliHarnessAdapter({
      id: 'claude',
      provider: 'claude',
      displayName: 'Claude Code CLI',
      defaultCommand: 'claude',
      args: ['-p', '--output-format', 'stream-json', '--verbose'],
      normalizeLine: normalizeClaudeLine,
      ...(options.commandOverrides?.claude ? { command: options.commandOverrides.claude } : {}),
      ...shared,
    }),
  );
  registry.register(
    createExternalCliHarnessAdapter({
      id: 'pi',
      provider: 'pi',
      displayName: 'Pi CLI',
      defaultCommand: 'pi',
      args: ['-p', '--mode', 'json'],
      normalizeLine: normalizePiLine,
      ...(options.commandOverrides?.pi ? { command: options.commandOverrides.pi } : {}),
      ...shared,
    }),
  );
  return registry;
}
