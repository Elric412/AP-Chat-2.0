/**
 * Isolated extension runtime for pure WebAssembly extensions.
 *
 * Extensions are WebAssembly modules with no imports, a bounded memory section
 * and an exported `run(i32) -> i32` function. The host validates the binary
 * before execution (magic/version, empty import section, bounded memory,
 * exported run function), then runs it in a separate Node process with the
 * permission model restricted to reading the runner and module file, a V8 heap
 * cap, a wall-clock timeout and bounded output. With no imports, extension code
 * has no host functions to call; this is not a general JavaScript sandbox.
 */

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const WASM_PAGE_BYTES = 65_536;
export const DEFAULT_EXTENSION_LIMITS = {
  maxModuleBytes: 256 * 1024,
  maxMemoryBytes: 16 * 1024 * 1024,
  timeoutMs: 2_000,
  maxOutputBytes: 64 * 1024,
  heapMb: 64,
} as const;

export interface ExtensionLimits {
  readonly maxModuleBytes: number;
  readonly maxMemoryBytes: number;
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
  readonly heapMb: number;
}

export interface ExtensionModuleInfo {
  readonly bytes: number;
  readonly memoryPages: number | null;
  readonly sha256: string;
}

export interface ExtensionRunResult {
  readonly ok: boolean;
  readonly value: number | null;
  readonly code: 'ok' | 'invalid_module' | 'imports_forbidden' | 'memory_limit' | 'missing_entry' | 'timeout' | 'memory_exhausted' | 'trapped' | 'output_limit' | 'protocol_error' | 'spawn_failed';
  readonly detail: string;
  readonly durationMs: number;
}

export class ExtensionRuntimeError extends Error {
  constructor(
    readonly code: 'invalid_module' | 'imports_forbidden' | 'memory_limit' | 'missing_entry',
    message: string,
  ) {
    super(message);
    this.name = 'ExtensionRuntimeError';
  }
}

class Reader {
  offset = 0;
  constructor(private readonly bytes: Buffer) {}
  get remaining(): number {
    return this.bytes.length - this.offset;
  }
  byte(): number {
    if (this.remaining < 1) throw new ExtensionRuntimeError('invalid_module', 'Unexpected end of WebAssembly module.');
    return this.bytes[this.offset++]!;
  }
  u32(): number {
    let result = 0;
    let shift = 0;
    for (let index = 0; index < 5; index += 1) {
      const byte = this.byte();
      result |= (byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) return result >>> 0;
      shift += 7;
    }
    throw new ExtensionRuntimeError('invalid_module', 'Malformed LEB128 integer.');
  }
  skip(length: number): void {
    if (length < 0 || this.remaining < length) throw new ExtensionRuntimeError('invalid_module', 'Truncated WebAssembly section.');
    this.offset += length;
  }
  string(): string {
    const length = this.u32();
    if (this.remaining < length) throw new ExtensionRuntimeError('invalid_module', 'Truncated WebAssembly name.');
    const value = this.bytes.subarray(this.offset, this.offset + length).toString('utf8');
    this.offset += length;
    return value;
  }
}

function readLimits(reader: Reader): { min: number; max: number | null } {
  const flags = reader.byte();
  const hasMax = (flags & 0x01) !== 0;
  const isMemory64 = (flags & 0x04) !== 0;
  if ((flags & ~0x07) !== 0) throw new ExtensionRuntimeError('invalid_module', 'Unsupported memory limits flags.');
  const min = isMemory64 ? reader.u32() : reader.u32();
  const max = hasMax ? (isMemory64 ? reader.u32() : reader.u32()) : null;
  return { min, max };
}

/**
 * Validate a WASM module against the extension contract. Throws
 * `ExtensionRuntimeError` on violations before any code runs.
 */
export function validateExtensionModule(bytes: Uint8Array, limits: ExtensionLimits = DEFAULT_EXTENSION_LIMITS): ExtensionModuleInfo {
  const buffer = Buffer.from(bytes);
  if (buffer.length < 8 || buffer.length > limits.maxModuleBytes) {
    throw new ExtensionRuntimeError('invalid_module', 'Extension module is empty, too small or over the size limit.');
  }
  if (buffer.readUInt32LE(0) !== 0x6d736100 || buffer.readUInt32LE(4) !== 1) {
    throw new ExtensionRuntimeError('invalid_module', 'Extension is not a WebAssembly v1 module.');
  }
  const reader = new Reader(buffer);
  reader.offset = 8;
  let memoryPages: number | null = null;
  let hasRun = false;
  let hasMemory = false;
  while (reader.remaining > 0) {
    const sectionId = reader.byte();
    const sectionSize = reader.u32();
    const end = reader.offset + sectionSize;
    if (end > buffer.length) throw new ExtensionRuntimeError('invalid_module', 'WebAssembly section extends past the module end.');
    if (sectionId === 2) {
      const count = reader.u32();
      if (count > 0) throw new ExtensionRuntimeError('imports_forbidden', 'Extension module imports are forbidden.');
      if (reader.offset !== end) throw new ExtensionRuntimeError('invalid_module', 'Malformed import section.');
      continue;
    }
    if (sectionId === 5) {
      const count = reader.u32();
      if (count !== 1) throw new ExtensionRuntimeError('memory_limit', 'Extension module must declare at most one memory.');
      const memory = readLimits(reader);
      if (memory.max === null) throw new ExtensionRuntimeError('memory_limit', 'Extension memory must declare a maximum.');
      const maxBytes = memory.max * WASM_PAGE_BYTES;
      if (memory.min > memory.max || maxBytes > limits.maxMemoryBytes) {
        throw new ExtensionRuntimeError('memory_limit', 'Extension memory maximum exceeds the configured limit.');
      }
      memoryPages = memory.max;
      hasMemory = true;
      if (reader.offset !== end) throw new ExtensionRuntimeError('invalid_module', 'Malformed memory section.');
      continue;
    }
    if (sectionId === 7) {
      const count = reader.u32();
      for (let index = 0; index < count; index += 1) {
        const name = reader.string();
        const kind = reader.byte();
        if (kind === 0x00) reader.u32();
        else if (kind === 0x01) {
          reader.byte();
          readLimits(reader);
        } else if (kind === 0x02) readLimits(reader);
        else if (kind === 0x03) {
          reader.byte();
          reader.byte();
        } else if (kind === 0x04) reader.u32();
        else throw new ExtensionRuntimeError('invalid_module', 'Unknown WebAssembly export kind.');
        if (name === 'run' && kind === 0x00) hasRun = true;
      }
      if (reader.offset !== end) throw new ExtensionRuntimeError('invalid_module', 'Malformed export section.');
      continue;
    }
    reader.offset = end;
  }
  if (!hasRun) throw new ExtensionRuntimeError('missing_entry', 'Extension must export a function named "run".');
  void hasMemory;
  return {
    bytes: buffer.length,
    memoryPages,
    sha256: crypto.createHash('sha256').update(buffer).digest('hex'),
  };
}

const RUNNER_SOURCE = `
'use strict';
const fs = require('node:fs');
const wasmPath = process.argv[2];
const inputText = fs.readFileSync(0, 'utf8');
let input = 0;
try {
  const parsed = JSON.parse(inputText || '{}');
  input = Number.isInteger(parsed && parsed.input) ? parsed.input : 0;
} catch {
  process.stdout.write(JSON.stringify({ ok: false, code: 'protocol_error', detail: 'Invalid runner input.' }));
  process.exit(0);
}
WebAssembly.compile(fs.readFileSync(wasmPath)).then((module) => {
  const instance = new WebAssembly.Instance(module, {});
  const run = instance.exports.run;
  const value = run(input);
  if (typeof value !== 'number') throw new Error('run must return a number');
  process.stdout.write(JSON.stringify({ ok: true, code: 'ok', value: value | 0 }));
}).catch((error) => {
  const message = String((error && error.message) || error);
  const code = /memory|allocat/i.test(message) ? 'memory_exhausted' : 'trapped';
  process.stdout.write(JSON.stringify({ ok: false, code, detail: message.slice(0, 500) }));
});
`;

function buildRunnerScript(workDir: string): string {
  const target = path.join(workDir, 'wasm-runner.cjs');
  if (!fs.existsSync(target)) fs.writeFileSync(target, RUNNER_SOURCE, { mode: 0o600 });
  return target;
}

export interface ExtensionRunOptions {
  readonly limits?: Partial<ExtensionLimits>;
  readonly input?: number;
  readonly spawnFn?: typeof spawn;
}

/** Validate and execute a pure WASM extension in an isolated child process. */
export async function runWasmExtension(
  moduleBytes: Uint8Array,
  options: ExtensionRunOptions = {},
): Promise<ExtensionRunResult> {
  const limits: ExtensionLimits = { ...DEFAULT_EXTENSION_LIMITS, ...(options.limits ?? {}) };
  const start = Date.now();
  let info: ExtensionModuleInfo;
  try {
    info = validateExtensionModule(moduleBytes, limits);
  } catch (error) {
    if (error instanceof ExtensionRuntimeError) {
      return { ok: false, value: null, code: error.code, detail: error.message, durationMs: Date.now() - start };
    }
    return { ok: false, value: null, code: 'invalid_module', detail: 'Module validation failed.', durationMs: Date.now() - start };
  }
  const input = Number.isInteger(options.input) ? (options.input as number) | 0 : 0;
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-extension-'));
  try {
    const runner = buildRunnerScript(workDir);
    const wasmPath = path.join(workDir, 'extension.wasm');
    fs.writeFileSync(wasmPath, moduleBytes, { mode: 0o600 });
    return await new Promise<ExtensionRunResult>((resolve) => {
      let settled = false;
      let output = '';
      let timedOut = false;
      const finish = (result: ExtensionRunResult): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };
      const spawnFn = options.spawnFn ?? spawn;
      let child: ReturnType<typeof spawn>;
      try {
        child = spawnFn(
          process.execPath,
          [
            `--max-old-space-size=${Math.max(16, limits.heapMb)}`,
            '--permission',
            `--allow-fs-read=${runner}`,
            `--allow-fs-read=${wasmPath}`,
            runner,
            wasmPath,
          ],
          {
            cwd: workDir,
            env: { PATH: process.env.PATH ?? '' },
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
          },
        );
      } catch {
        finish({ ok: false, value: null, code: 'spawn_failed', detail: 'Could not start extension process.', durationMs: Date.now() - start });
        return;
      }
      const timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill('SIGKILL');
        } catch {
          // already exited
        }
        finish({ ok: false, value: null, code: 'timeout', detail: `Extension exceeded ${limits.timeoutMs} ms.`, durationMs: Date.now() - start });
      }, limits.timeoutMs);
      timer.unref?.();
      child.stdout?.on('data', (chunk: Buffer) => {
        if (output.length >= limits.maxOutputBytes) {
          try {
            child.kill('SIGKILL');
          } catch {
            // already exited
          }
          finish({ ok: false, value: null, code: 'output_limit', detail: 'Extension output exceeded the limit.', durationMs: Date.now() - start });
          return;
        }
        output += chunk.toString('utf8').slice(0, limits.maxOutputBytes - output.length);
      });
      child.stderr?.on('data', () => {
        // Stderr is never surfaced; errors are reported by the runner protocol.
      });
      child.on('error', () => {
        finish({ ok: false, value: null, code: 'spawn_failed', detail: 'Could not start extension process.', durationMs: Date.now() - start });
      });
      child.on('close', (code, signal) => {
        if (timedOut) return;
        if (code !== 0) {
          finish({
            ok: false,
            value: null,
            code: 'trapped',
            detail: signal ? `Extension process ended by signal ${signal}.` : `Extension process exited with code ${code ?? 'unknown'}.`,
            durationMs: Date.now() - start,
          });
          return;
        }
        try {
          const parsed = JSON.parse(output) as { ok?: unknown; code?: unknown; value?: unknown; detail?: unknown };
          if (parsed.ok === true && typeof parsed.value === 'number') {
            finish({ ok: true, value: parsed.value | 0, code: 'ok', detail: 'ok', durationMs: Date.now() - start });
          } else {
            const codeValue = typeof parsed.code === 'string' ? parsed.code : 'trapped';
            const allowed: ExtensionRunResult['code'][] = ['invalid_module', 'imports_forbidden', 'memory_limit', 'missing_entry', 'timeout', 'memory_exhausted', 'trapped', 'output_limit', 'protocol_error'];
            const resultCode = allowed.includes(codeValue as ExtensionRunResult['code']) ? (codeValue as ExtensionRunResult['code']) : 'trapped';
            finish({
              ok: false,
              value: null,
              code: resultCode,
              detail: typeof parsed.detail === 'string' ? parsed.detail.slice(0, 500) : 'Extension failed.',
              durationMs: Date.now() - start,
            });
          }
        } catch {
          finish({ ok: false, value: null, code: 'protocol_error', detail: 'Extension runner returned an invalid result.', durationMs: Date.now() - start });
        }
      });
      child.stdin?.on('error', () => {
        // Child may exit before reading input; close/error handlers report the outcome.
      });
      child.stdin?.end(JSON.stringify({ input }));
      void info;
    });
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}
