/**
 * Regression tests for the Vercel Sandbox workspace runtime used on hosts
 * without a local OS sandbox (serverless deployments).
 *
 * The provider SDK is replaced with a local double that implements the same
 * Sandbox/Command surface against a temp directory and real child processes,
 * so file confinement, command execution, line-mode terminals, previews and
 * snapshots are exercised end to end without network access.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import type { Command, CommandFinished, Sandbox } from '@vercel/sandbox';
import { VercelSandboxRuntime, type RemoteSandboxAcquireParams } from './vercel-sandbox-runtime';
import { probeRemoteSandboxConfig, resolveWorkspaceRuntimeKind, sandboxNameForWorkspace } from './remote-sandbox';
import {
  DEFAULT_WORKSPACE_LIMITS,
  DEFAULT_WORKSPACE_POLICY,
  type WorkspacePolicy,
} from '../../workspace/types';

const REMOTE_ROOT = '/vercel';

const tempDirs: string[] = [];
const runtimes: VercelSandboxRuntime[] = [];

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

interface LogChunk {
  stream: 'stdout' | 'stderr';
  data: string;
}

class CommandDouble {
  exitCode: number | null = null;
  durationMs: number | undefined;
  readonly startedAt = Date.now();
  private readonly chunks: LogChunk[] = [];
  private readonly exitPromise: Promise<number>;
  private resolveExit!: (code: number) => void;
  private exited = false;

  constructor(
    readonly cmdId: string,
    readonly cwd: string,
    private readonly child: ChildProcessWithoutNullStreams,
    timeoutMs: number | undefined,
    signal: AbortSignal | undefined,
  ) {
    this.exitPromise = new Promise<number>((resolve) => { this.resolveExit = resolve; });
    const finish = (code: number): void => {
      if (this.exited) return;
      this.exited = true;
      this.exitCode = code;
      this.durationMs = Date.now() - this.startedAt;
      this.resolveExit(code);
    };
    child.stdout.on('data', (chunk: Buffer) => { this.chunks.push({ stream: 'stdout', data: chunk.toString('utf8') }); });
    child.stderr.on('data', (chunk: Buffer) => { this.chunks.push({ stream: 'stderr', data: chunk.toString('utf8') }); });
    child.on('error', () => finish(1));
    child.on('close', (code: number | null, signalName: NodeJS.Signals | null) => {
      finish(code ?? (signalName ? 128 + (os.constants.signals[signalName] ?? 9) : 1));
    });
    if (timeoutMs !== undefined) {
      const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* already gone */ } }, timeoutMs);
      timer.unref?.();
    }
    signal?.addEventListener('abort', () => { try { child.kill('SIGTERM'); } catch { /* already gone */ } }, { once: true });
  }

  private appendChunk(stream: 'stdout' | 'stderr', data: string): void {
    this.chunks.push({ stream, data });
  }

  appendSynthetic(stream: 'stdout' | 'stderr', data: string): void {
    this.appendChunk(stream, data);
  }

  async *logs(opts?: { signal?: AbortSignal }): AsyncGenerator<{ stream: 'stdout' | 'stderr'; data: string }> {
    let index = 0;
    for (;;) {
      if (opts?.signal?.aborted) {
        const error = new Error('The operation was aborted.');
        error.name = 'AbortError';
        throw error;
      }
      while (index < this.chunks.length) {
        const chunk = this.chunks[index]!;
        index += 1;
        if (chunk.data) yield chunk;
      }
      if (this.exited) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  async wait(params?: { signal?: AbortSignal }): Promise<CommandFinished> {
    if (params?.signal?.aborted) {
      const error = new Error('The operation was aborted.');
      error.name = 'AbortError';
      throw error;
    }
    await this.exitPromise;
    return this as unknown as CommandFinished;
  }

  async stdout(): Promise<string> {
    await this.exitPromise;
    return this.chunks.filter((chunk) => chunk.stream === 'stdout').map((chunk) => chunk.data).join('');
  }

  async stderr(): Promise<string> {
    await this.exitPromise;
    return this.chunks.filter((chunk) => chunk.stream === 'stderr').map((chunk) => chunk.data).join('');
  }

  async output(stream: 'stdout' | 'stderr' | 'both' = 'both'): Promise<string> {
    await this.exitPromise;
    if (stream === 'both') return this.chunks.map((chunk) => chunk.data).join('');
    return this.chunks.filter((chunk) => chunk.stream === stream).map((chunk) => chunk.data).join('');
  }

  async kill(signal: NodeJS.Signals = 'SIGTERM'): Promise<void> {
    try { this.child.kill(signal); } catch { /* already gone */ }
  }

  async writeStdin(data: string | Uint8Array): Promise<void> {
    if (this.exited) throw new Error('Command has already finished.');
    await new Promise<void>((resolve, reject) => {
      this.child.stdin.write(data, (error) => (error ? reject(error) : resolve()));
    });
  }

  async closeStdin(): Promise<void> {
    this.child.stdin.end();
  }
}

interface SandboxState {
  name: string;
  root: string;
  networkPolicy: string;
  ports: number[];
  updates: Array<Record<string, unknown>>;
  deleted: boolean;
  sandbox: Sandbox;
}

class SandboxDouble {
  private readonly counters = { commands: 0 };

  constructor(private readonly state: SandboxState) {}

  private host(p: string): string {
    if (p === '/' || p === '') return this.state.root;
    if (p === REMOTE_ROOT) return this.state.root;
    if (p.startsWith(`${REMOTE_ROOT}/`)) return path.join(this.state.root, p.slice(REMOTE_ROOT.length + 1));
    if (p.startsWith('/')) return path.join(this.state.root, p);
    return path.join(this.state.root, p);
  }

  private mapArg(arg: string): string {
    if (arg.startsWith(`${REMOTE_ROOT}/`) || arg === REMOTE_ROOT) return this.host(arg);
    return arg;
  }

  build(): Sandbox {
    // Nested object-literal methods need the enclosing double instance.
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const self = this;
    const state = this.state;
    const fsApi = {
      async readFile(p: string, options?: string | { encoding?: string } | null): Promise<string | Buffer> {
        const encoding = typeof options === 'string' ? options : options?.encoding;
        return fs.promises.readFile(self.host(p), encoding ? { encoding: encoding as BufferEncoding } : undefined);
      },
      async writeFile(p: string, data: string | Uint8Array): Promise<void> {
        await fs.promises.writeFile(self.host(p), data);
      },
      async mkdir(p: string, options?: { recursive?: boolean }): Promise<void> {
        await fs.promises.mkdir(self.host(p), { recursive: options?.recursive === true });
      },
      async readdir(p: string, options?: { withFileTypes?: boolean }): Promise<unknown> {
        if (options?.withFileTypes === true) return fs.promises.readdir(self.host(p), { withFileTypes: true });
        return fs.promises.readdir(self.host(p));
      },
      async stat(p: string): Promise<fs.Stats> { return fs.promises.stat(self.host(p)); },
      async lstat(p: string): Promise<fs.Stats> { return fs.promises.lstat(self.host(p)); },
      async realpath(p: string): Promise<string> {
        const real = await fs.promises.realpath(self.host(p));
        return REMOTE_ROOT + real.slice(state.root.length);
      },
      async unlink(p: string): Promise<void> { await fs.promises.unlink(self.host(p)); },
      async rm(p: string, options?: { recursive?: boolean; force?: boolean }): Promise<void> {
        await fs.promises.rm(self.host(p), { recursive: options?.recursive === true, force: options?.force === true });
      },
      async rename(from: string, to: string): Promise<void> {
        await fs.promises.rename(self.host(from), self.host(to));
      },
      async exists(p: string): Promise<boolean> {
        try { await fs.promises.access(self.host(p)); return true; } catch { return false; }
      },
    };

    const makeCommand = (params: {
      cmd: string;
      args?: string[];
      cwd?: string;
      env?: Record<string, string>;
      stdin?: boolean | Readable;
      timeoutMs?: number;
      signal?: AbortSignal;
    }): CommandDouble => {
      const cwd = self.host(params.cwd ?? REMOTE_ROOT);
      const args = (params.args ?? []).map((arg) => self.mapArg(arg));
      const env: Record<string, string> = {
        ...params.env,
        PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
        HOME: params.env?.HOME ? self.host(params.env.HOME) : cwd,
        // The real sandbox runs at /workspace directly; this double remaps the
        // workspace to a temp directory, so mirror that for the shell's cwd hook.
        ...(params.env?.APCHAT_WORKSPACE_ROOT ? { APCHAT_WORKSPACE_ROOT: self.host(params.env.APCHAT_WORKSPACE_ROOT) } : {}),
      };
      const child = spawn(params.cmd, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
      if (params.stdin instanceof Readable) {
        params.stdin.pipe(child.stdin);
      }
      self.counters.commands += 1;
      return new CommandDouble(`cmd_${self.counters.commands}`, cwd, child, params.timeoutMs, params.signal);
    };

    const detached = new Map<string, CommandDouble>();
    const sandbox = {
      name: state.name,
      get networkPolicy() { return state.networkPolicy; },
      get cwd() { return REMOTE_ROOT; },
      fs: fsApi,
      async readFile(input: { path: string }): Promise<Readable | null> {
        try {
          const data = await fs.promises.readFile(self.host(input.path));
          return Readable.from([data]);
        } catch {
          return null;
        }
      },
      async readFileToBuffer(input: { path: string }): Promise<Buffer | null> {
        try { return await fs.promises.readFile(self.host(input.path)); } catch { return null; }
      },
      async writeFiles(files: Array<{ path: string; content: string | Uint8Array }>): Promise<void> {
        for (const file of files) {
          const full = self.host(file.path);
          await fs.promises.mkdir(path.dirname(full), { recursive: true });
          await fs.promises.writeFile(full, file.content);
        }
      },
      runCommand(commandOrParams: unknown, maybeArgs?: string[], maybeOpts?: Record<string, unknown>): Promise<unknown> {
        const params = typeof commandOrParams === 'string'
          ? { cmd: commandOrParams, args: maybeArgs, ...(maybeOpts ?? {}) }
          : (commandOrParams as Record<string, unknown>);
        const command = makeCommand({
          cmd: String(params.cmd),
          args: Array.isArray(params.args) ? params.args.map(String) : [],
          cwd: typeof params.cwd === 'string' ? params.cwd : undefined,
          env: params.env as Record<string, string> | undefined,
          stdin: params.stdin as boolean | Readable | undefined,
          timeoutMs: typeof params.timeoutMs === 'number' ? params.timeoutMs : undefined,
          signal: params.signal as AbortSignal | undefined,
        });
        detached.set(command.cmdId, command);
        if (params.detached === true) return Promise.resolve(command as unknown as Command);
        return command.wait().then(() => command as unknown as CommandFinished);
      },
      async getCommand(cmdId: string): Promise<Command> {
        const found = detached.get(cmdId);
        if (!found) throw new Error('Command not found in this session.');
        return found as unknown as Command;
      },
      async update(params: { networkPolicy?: string; ports?: number[] }): Promise<void> {
        const record: Record<string, unknown> = { ...params };
        state.updates.push(record);
        if (params.networkPolicy) state.networkPolicy = String(params.networkPolicy);
        if (Array.isArray(params.ports)) state.ports = [...params.ports];
      },
      async extendTimeout(): Promise<void> { /* recorded by update tests */ },
      domain(p: number): string {
        if (!state.ports.includes(p)) throw new Error(`Port ${p} is not registered.`);
        return `https://${p}-${state.name}.sandbox.test`;
      },
      async stop(): Promise<void> { /* processes stay for reuse in this double */ },
      async delete(): Promise<void> { state.deleted = true; },
    };
    return sandbox as unknown as Sandbox;
  }
}

interface TestHarness {
  runtime: VercelSandboxRuntime;
  workspaceDir: string;
  states: Map<string, SandboxState>;
  policy: WorkspacePolicy;
}

function makeHarness(overrides: Partial<WorkspacePolicy> = {}, config = probeRemoteSandboxConfig({
  VERCEL: '1',
  APCHAT_REMOTE_SANDBOX: 'on',
} as NodeJS.ProcessEnv)): TestHarness {
  const base = tempDir('apchat-remote-test-');
  const workspaceDir = path.join(base, 'ws');
  fs.mkdirSync(path.join(workspaceDir, 'root'), { recursive: true });
  const states = new Map<string, SandboxState>();
  const policy: WorkspacePolicy = { ...DEFAULT_WORKSPACE_POLICY, ...overrides };
  const acquire = async (params: RemoteSandboxAcquireParams): Promise<Sandbox> => {
    let state = states.get(params.name);
    if (!state) {
      const root = path.join(base, 'sandboxes', params.name);
      fs.mkdirSync(path.join(root, 'workspace'), { recursive: true });
      const created: SandboxState = {
        name: params.name,
        root,
        networkPolicy: params.networkPolicy,
        ports: [],
        updates: [],
        deleted: false,
        sandbox: null as unknown as Sandbox,
      };
      created.sandbox = new SandboxDouble(created).build();
      state = created;
      states.set(params.name, state);
      await params.onCreate(state.sandbox);
    } else {
      await params.onResume(state.sandbox);
    }
    return state.sandbox;
  };
  const runtime = new VercelSandboxRuntime({
    workspaceId: 'ws_remotetest01',
    workspaceDir,
    policy,
    limits: { ...DEFAULT_WORKSPACE_LIMITS, maxDiskBytes: 64 * 1024 * 1024 },
    acquireSandbox: acquire,
    config,
  });
  runtimes.push(runtime);
  return { runtime, workspaceDir, states, policy };
}

async function pollLog(
  read: () => Promise<{ text: string }>,
  expected: string,
  attempts = 80,
): Promise<string> {
  let text = '';
  for (let attempt = 0; attempt < attempts && !text.includes(expected); attempt += 1) {
    const log = await read();
    text = log.text;
    if (!text.includes(expected)) await new Promise((resolve) => setTimeout(resolve, 40));
  }
  return text;
}

afterEach(() => {
  for (const runtime of runtimes.splice(0)) {
    try { runtime.cleanup(); } catch { /* already gone */ }
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('remote sandbox configuration', () => {
  it('detects Vercel OIDC and explicit access-token configurations', () => {
    const serverless = probeRemoteSandboxConfig({ VERCEL: '1' } as NodeJS.ProcessEnv);
    expect(serverless.available).toBe(true);
    expect(serverless.auth).toBe('oidc');
    expect(serverless.host).toBe('vercel');

    const token = probeRemoteSandboxConfig({
      VERCEL_TOKEN: 'tok',
      VERCEL_TEAM_ID: 'team_1',
      VERCEL_PROJECT_ID: 'prj_1',
    } as NodeJS.ProcessEnv);
    expect(token.available).toBe(true);
    expect(token.auth).toBe('access-token');
    expect(token.credentials).toEqual({ token: 'tok', teamId: 'team_1', projectId: 'prj_1' });

    const local = probeRemoteSandboxConfig({} as NodeJS.ProcessEnv);
    expect(local.available).toBe(false);
    expect(local.detail).toMatch(/not configured/i);

    const disabled = probeRemoteSandboxConfig({ VERCEL: '1', APCHAT_REMOTE_SANDBOX: 'off' } as NodeJS.ProcessEnv);
    expect(disabled.available).toBe(false);
    expect(disabled.detail).toMatch(/disabled/i);
  });

  it('prefers the local runtime when the remote backend is disabled', () => {
    expect(resolveWorkspaceRuntimeKind('isolated', { APCHAT_REMOTE_SANDBOX: 'off' } as NodeJS.ProcessEnv)).toBe('local');
    expect(resolveWorkspaceRuntimeKind('trusted-local', { APCHAT_REMOTE_SANDBOX: 'off' } as NodeJS.ProcessEnv)).toBe('local');
  });

  it('builds deterministic, provider-safe sandbox names', () => {
    expect(sandboxNameForWorkspace('ws_AbC123xyz')).toBe('apchat-ws-ws-abc123xyz');
    expect(sandboxNameForWorkspace('ws_remotetest01')).toBe(sandboxNameForWorkspace('ws_remotetest01'));
    expect(sandboxNameForWorkspace('ws_remotetest01').length).toBeLessThanOrEqual(64);
  });
});

describe('VercelSandboxRuntime isolation report', () => {
  it('reports enforced microVM isolation and terminal availability', () => {
    const { runtime } = makeHarness();
    const report = runtime.isolation();
    expect(report.adapter).toBe('vercel-sandbox');
    expect(report.enforced).toBe(true);
    expect(report.filesystemIsolation).toBe(true);
    expect(report.networkIsolation).toBe(true);
    expect(report.processContainment).toBe(true);
    expect(report.ptyAvailable).toBe(true);
    expect(report.canExecute).toBe(true);
    expect(report.refusalReason).toBeNull();
  });

  it('fails closed with the provider error when credentials are rejected', async () => {
    const base = tempDir('apchat-remote-fail-');
    const runtime = new VercelSandboxRuntime({
      workspaceId: 'ws_remotefail01',
      workspaceDir: base,
      policy: DEFAULT_WORKSPACE_POLICY,
      acquireSandbox: async () => {
        const error = Object.assign(new Error('Status code 403 is not ok: Not authorized'), { status: 403 });
        throw error;
      },
      config: probeRemoteSandboxConfig({ VERCEL: '1' } as NodeJS.ProcessEnv),
    });
    runtimes.push(runtime);
    await expect(runtime.startProcess({ interactive: true })).rejects.toMatchObject({ kind: 'sandbox_unavailable' });
    const report = runtime.isolation();
    expect(report.enforced).toBe(false);
    expect(report.canExecute).toBe(false);
    expect(report.refusalReason).toMatch(/403|not authorized/i);
  });

  it('reports an actionable refusal when no remote backend is configured', async () => {
    const base = tempDir('apchat-remote-none-');
    const runtime = new VercelSandboxRuntime({
      workspaceId: 'ws_remotenone01',
      workspaceDir: base,
      policy: DEFAULT_WORKSPACE_POLICY,
      config: probeRemoteSandboxConfig({} as NodeJS.ProcessEnv),
    });
    runtimes.push(runtime);
    const report = runtime.isolation();
    expect(report.canExecute).toBe(false);
    expect(report.refusalReason).toMatch(/No local OS sandbox/i);
    await expect(runtime.startProcess({ interactive: true })).rejects.toMatchObject({ kind: 'sandbox_unavailable' });
  });
});

describe('VercelSandboxRuntime filesystem', () => {
  it('reads, writes, pages, searches, renames and removes inside the workspace root', async () => {
    const { runtime } = makeHarness();
    const write = await runtime.writeText('src/app.txt', 'one\ntwo\nthree\n');
    expect(write.created).toBe(true);

    const read = await runtime.readText('src/app.txt', { offset: 2, limit: 1 });
    expect(read.binary).toBe(false);
    if (!read.binary) {
      expect(read.content).toBe('two');
      expect(read.startLine).toBe(2);
      expect(read.totalLines).toBe(4);
      expect(read.revision).toBe(write.revision);
    }

    const stale = await runtime.writeText('src/app.txt', 'changed', { expectedRevision: 'deadbeefdeadbeef' }).catch((error: unknown) => error);
    expect(stale).toMatchObject({ kind: 'invalid_input' });

    await runtime.mkdir('docs', { recursive: true });
    await runtime.writeText('docs/notes.md', 'Needle in a haystack');
    const search = await runtime.search('needle');
    expect(search.matches.some((match) => match.path === 'docs/notes.md')).toBe(true);

    const listing = await runtime.list('src');
    expect(listing.map((entry) => entry.name)).toEqual(['app.txt']);

    await runtime.rename('docs/notes.md', 'docs/renamed.md');
    await expect(runtime.readText('docs/notes.md')).rejects.toMatchObject({ kind: 'not_found' });
    await runtime.remove('docs', { recursive: true });
    await expect(runtime.list('docs')).rejects.toMatchObject({ kind: 'not_found' });

    const stat = await runtime.stat('src/app.txt');
    expect(stat?.kind).toBe('file');
  });

  it('refuses path traversal and absolute paths', async () => {
    const { runtime } = makeHarness();
    await expect(runtime.readText('../etc/passwd')).rejects.toMatchObject({ kind: 'invalid_path' });
    await expect(runtime.writeText('/etc/passwd', 'x')).rejects.toMatchObject({ kind: 'invalid_path' });
    await expect(runtime.mkdir('../outside')).rejects.toMatchObject({ kind: 'invalid_path' });
  });

  it('migrates files from a pre-existing local workspace root into a fresh sandbox', async () => {
    const base = tempDir('apchat-remote-migrate-');
    const workspaceDir = path.join(base, 'ws');
    fs.mkdirSync(path.join(workspaceDir, 'root'), { recursive: true });
    fs.writeFileSync(path.join(workspaceDir, 'root', 'legacy.txt'), 'from local disk');
    const states = new Map<string, SandboxState>();
    const runtime = new VercelSandboxRuntime({
      workspaceId: 'ws_remotemig01',
      workspaceDir,
      policy: DEFAULT_WORKSPACE_POLICY,
      config: probeRemoteSandboxConfig({ VERCEL: '1' } as NodeJS.ProcessEnv),
      acquireSandbox: async (params) => {
        let state = states.get(params.name);
        if (!state) {
          const root = path.join(base, 'sandboxes', params.name);
          fs.mkdirSync(path.join(root, 'workspace'), { recursive: true });
          const created: SandboxState = {
            name: params.name,
            root,
            networkPolicy: params.networkPolicy,
            ports: [],
            updates: [],
            deleted: false,
            sandbox: null as unknown as Sandbox,
          };
          created.sandbox = new SandboxDouble(created).build();
          state = created;
          states.set(params.name, state);
          await params.onCreate(state.sandbox);
        }
        return state.sandbox;
      },
    });
    runtimes.push(runtime);
    const read = await runtime.readText('legacy.txt');
    expect(read.binary).toBe(false);
    if (!read.binary) expect(read.content).toBe('from local disk');
  });
});

describe('VercelSandboxRuntime execution', () => {
  it('executes shell commands in the sandbox and reports changed files', async () => {
    const { runtime } = makeHarness();
    const result = await runtime.execute({ command: 'echo hello | tr a-z A-Z && echo hi > created.txt' });
    expect(result.status).toBe('success');
    expect(result.stdout.trim()).toBe('HELLO');
    expect(result.isolation).toBe('os');
    expect(result.sandboxAdapter).toBe('vercel-sandbox');
    expect(result.sandboxEnforced).toBe(true);
    expect(result.changedFiles).toContain('created.txt');
  });

  it('starts a line-mode terminal, keeps shell state, and returns live output', async () => {
    const { runtime } = makeHarness();
    const started = await runtime.startProcess({ interactive: true, timeoutMs: 60_000 });
    expect(started.interactive).toBe(true);
    expect(started.status).toBe('running');
    const processId = started.processId;

    await runtime.writeProcessInput(processId, 'X=41\n');
    await runtime.writeProcessInput(processId, 'echo $((X+1))\n');
    const text = await pollLog(
      () => runtime.readProcessLog(processId, { offset: 0, limit: 40_000 }),
      '42',
    );
    expect(text).toContain('42');
    const output = await pollLog(
      () => runtime.readProcessLog(processId, { offset: 0, limit: 40_000 }),
      'echo $((X+1))',
    );
    expect(output).toContain('echo $((X+1))');

    const stopped = await runtime.stopProcess(processId);
    expect(stopped.status).toBe('cancelled');
  });

  it('tracks the line-mode shell cwd and strips its private marker from output', async () => {
    const { runtime } = makeHarness();
    const started = await runtime.startProcess({ interactive: true, timeoutMs: 60_000 });
    const processId = started.processId;
    try {
      await runtime.writeProcessInput(processId, 'mkdir -p nested/deeper\n');
      await runtime.writeProcessInput(processId, 'cd nested/deeper\n');
      let cwd = started.cwd;
      let text = '';
      for (let attempt = 0; attempt < 25 && cwd !== 'nested/deeper'; attempt += 1) {
        const log = await runtime.readProcessLog(processId, { offset: 0, limit: 40_000 });
        text = log.text;
        cwd = runtime.getProcess(processId)?.cwd ?? cwd;
        if (cwd !== 'nested/deeper') await new Promise((resolve) => setTimeout(resolve, 40));
      }
      expect(cwd).toBe('nested/deeper');
      expect(text).not.toContain('777;cwd;');
      expect(text).not.toContain('APCHAT_WORKSPACE_ROOT');

      await runtime.writeProcessInput(processId, 'cd "$APCHAT_WORKSPACE_ROOT"\n');
      for (let attempt = 0; attempt < 25 && cwd !== ''; attempt += 1) {
        await runtime.readProcessLog(processId, { offset: 0, limit: 40_000 });
        cwd = runtime.getProcess(processId)?.cwd ?? cwd;
        if (cwd !== '') await new Promise((resolve) => setTimeout(resolve, 40));
      }
      expect(cwd).toBe('');
    } finally {
      await runtime.stopProcess(processId);
    }
  });

  it('runs a background process and stops it', async () => {
    const { runtime } = makeHarness();
    const started = await runtime.startProcess({ command: 'echo booted; sleep 30', timeoutMs: 60_000 });
    expect(started.status).toBe('running');
    const text = await pollLog(
      () => runtime.readProcessLog(started.processId, { offset: 0, limit: 4000 }),
      'booted',
    );
    expect(text).toContain('booted');
    const stopped = await runtime.stopProcess(started.processId);
    expect(stopped.status).toBe('cancelled');
  });

  it('detects and exposes preview ports through the provider', async () => {
    const { runtime, states } = makeHarness();
    const started = await runtime.startProcess({ command: 'echo "listening on http://localhost:4321"; sleep 30', timeoutMs: 60_000 });
    await pollLog(() => runtime.readProcessLog(started.processId, { offset: 0, limit: 4000 }), '4321');
    const previews = await runtime.previews();
    expect(previews.some((preview) => preview.port === 4321)).toBe(true);
    const exposed = await runtime.exposePreview(4321, true);
    expect(exposed.exposed).toBe(true);
    const state = [...states.values()][0]!;
    expect(state.ports).toContain(4321);
    expect(await runtime.previewTarget(4321)).toBe(`https://4321-${state.name}.sandbox.test`);
    await runtime.stopProcess(started.processId);
  });

  it('creates, lists, restores and forks workspace snapshots', async () => {
    const { runtime } = makeHarness();
    await runtime.writeText('keep.txt', 'v1');
    const snapshot = await runtime.snapshot('before edits');
    expect(snapshot.files).toBeGreaterThanOrEqual(1);
    const listed = await runtime.listSnapshots();
    expect(listed.some((item) => item.snapshotId === snapshot.snapshotId)).toBe(true);

    await runtime.writeText('keep.txt', 'v2');
    await runtime.writeText('extra.txt', 'new');
    await runtime.restore(snapshot.snapshotId);
    const restored = await runtime.readText('keep.txt');
    expect(restored.binary).toBe(false);
    if (!restored.binary) expect(restored.content).toBe('v1');
    await expect(runtime.readText('extra.txt')).rejects.toMatchObject({ kind: 'not_found' });

    const forkDir = path.join(tempDir('apchat-remote-fork-'), 'fork');
    fs.mkdirSync(forkDir, { recursive: true });
    const child = await runtime.fork('ws_remotefork01', forkDir);
    const forked = await child.readText('keep.txt');
    expect(forked.binary).toBe(false);
    if (!forked.binary) expect(forked.content).toBe('v1');
  });
});
