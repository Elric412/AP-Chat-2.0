/**
 * Managed native retrieval provider.
 *
 * One long-lived native process serves every eligible workspace: the process
 * is started once, its model and workspace resources are reused, and a search
 * never spawns a daemon of its own. The MCP client and the stdio transport are
 * the host's existing implementations; this module contributes only discovery,
 * version gating, argument construction and result parsing.
 *
 * The executable is never downloaded, installed or upgraded here. A missing or
 * incompatible binary is reported as availability, not thrown at chat time.
 */

import { execFile, spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable } from 'node:stream';
import fs from 'node:fs';
import path from 'node:path';
import { McpClient } from '../../mcp/client';
import { consentAnswer } from '../../mcp/elicitation';
import { DEFAULT_ENV_ALLOWLIST, planStdioLaunch } from '../../mcp/security';
import { StdioTransport } from '../../mcp/transport';
import { parseSemanticToolResult } from './normalize';
import {
  canTransitionSemanticJobState,
  SEMANTIC_PINNED_VERSION,
  SEMANTIC_PROVIDER_ID,
  SEMANTIC_SUPPORTED_RANGE,
  type SemanticEvidence,
  type SemanticIndexJob,
  type SemanticIndexRequest,
  type SemanticJobState,
  type SemanticProvider,
  type SemanticQueryRequest,
  type SemanticRuntimeInfo,
  type SemanticSearchOutput,
} from './types';

const BIN_ENV_NAMES = ['APCHAT_SEMANTIC_BIN', 'ZVEC_GREP_BIN'] as const;
const DEFAULT_COMMAND = 'zg';
const BOOTSTRAP_ARGS = ['server', '--stdio', '--mcp-toolset', 'agent'] as const;
const SEARCH_TOOL_NAMES = ['zvec_grep_search'] as const;
const SERVERLESS_ENV = ['VERCEL', 'AWS_LAMBDA_FUNCTION_NAME', 'NETLIFY', 'CF_PAGES'] as const;

export class SemanticUnavailableError extends Error {
  constructor(message: string, public readonly availability: SemanticRuntimeInfo['availability']) {
    super(message);
    this.name = 'SemanticUnavailableError';
  }
}

export function parseVersion(output: string): string | null {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(output);
  return match ? `${match[1]}.${match[2]}.${match[3]}` : null;
}

/** The host supports 0.3.x from 0.3.1 up to, but not including, 0.4.0. */
export function isSupportedVersion(version: string | null): boolean {
  if (!version) return false;
  const parts = version.split('.').map((value) => Number.parseInt(value, 10));
  if (parts.length < 3 || parts.some((value) => !Number.isFinite(value))) return false;
  const [major, minor, patch] = parts;
  return major === 0 && minor === 3 && patch >= 1;
}

function isServerless(): boolean {
  return SERVERLESS_ENV.some((name) => Boolean(process.env[name]));
}

function lookupOnPath(command: string, searchPath: string | undefined): string | null {
  if (!searchPath) return null;
  const extensions = process.platform === 'win32' ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';') : [''];
  for (const directory of searchPath.split(path.delimiter)) {
    if (!directory) continue;
    for (const extension of extensions) {
      const candidate = path.join(directory, `${command}${extension}`);
      try {
        const stats = fs.statSync(candidate);
        if (!stats.isFile()) continue;
        if (process.platform !== 'win32') fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      } catch {
        // Not this directory.
      }
    }
  }
  return null;
}

export function discoverExecutable(hostEnv: NodeJS.ProcessEnv = process.env): string | null {
  for (const name of BIN_ENV_NAMES) {
    const value = hostEnv[name]?.trim();
    if (!value) continue;
    if (value.includes('/') || value.includes('\\')) {
      const resolved = path.resolve(value);
      try {
        if (fs.statSync(resolved).isFile()) return resolved;
      } catch {
        continue;
      }
      continue;
    }
    const found = lookupOnPath(value, hostEnv.PATH);
    if (found) return found;
  }
  return lookupOnPath(DEFAULT_COMMAND, hostEnv.PATH);
}

export interface NativeSemanticProviderOptions {
  allowedRoots: readonly string[];
  /** Working directory for the managed process; must be an allowed root. */
  launchCwd: string;
  hostEnv?: NodeJS.ProcessEnv;
  now?: () => number;
  requestTimeoutMs?: number;
  connectTimeoutMs?: number;
  versionTimeoutMs?: number;
  maxLifetimeMs?: number;
  binPath?: string | null;
}

type IndexChild = ChildProcessByStdio<null, Readable, Readable>;

interface IndexJobRecord extends SemanticIndexJob {
  child: IndexChild | null;
  root: string;
}

export class NativeSemanticProvider implements SemanticProvider {
  private readonly now: () => number;
  private readonly hostEnv: NodeJS.ProcessEnv;
  private client: McpClient | null = null;
  private connecting: Promise<{ client: McpClient; searchTool: string }> | null = null;
  private searchTool: string | null = null;
  private lastError: string | null = null;
  private protocolEra: 'modern' | 'legacy' | null = null;
  private protocolVersion: string | null = null;
  private tools: string[] = [];
  private cachedExecutable: { path: string; version: string | null; checkedAt: number } | null = null;
  private closed = false;
  private readonly jobs = new Map<string, IndexJobRecord>();
  private jobCounter = 0;

  constructor(private readonly options: NativeSemanticProviderOptions) {
    this.now = options.now ?? Date.now;
    this.hostEnv = options.hostEnv ?? process.env;
  }

  private enabled(): { ok: boolean; reason: string | null } {
    if (this.hostEnv.APCHAT_SEMANTIC_ENABLED === 'false') {
      return { ok: false, reason: 'semantic retrieval is disabled on this host' };
    }
    if (isServerless()) {
      return { ok: false, reason: 'this deployment has no persistent host process for a local workspace index' };
    }
    if (!(this.hostEnv.APCHAT_SEMANTIC_ALLOW_STDIO === 'true' || this.hostEnv.MCP_ALLOW_STDIO === 'true')) {
      return {
        ok: false,
        reason: 'local process execution is not enabled; set APCHAT_SEMANTIC_ALLOW_STDIO=true on a self-hosted Node server',
      };
    }
    return { ok: true, reason: null };
  }

  private executable(): { path: string; version: string | null } | null {
    if (this.options.binPath) {
      try {
        if (!fs.statSync(this.options.binPath).isFile()) return null;
      } catch {
        return null;
      }
      if (!this.cachedExecutable || this.cachedExecutable.path !== this.options.binPath) {
        this.cachedExecutable = { path: this.options.binPath, version: null, checkedAt: 0 };
      }
    }
    const discovered = this.options.binPath ? this.cachedExecutable : null;
    const executablePath = discovered?.path ?? discoverExecutable(this.hostEnv);
    if (!executablePath) return null;
    return { path: executablePath, version: this.cachedExecutable?.path === executablePath ? this.cachedExecutable.version : null };
  }

  private readVersion(executablePath: string, timeoutMs: number): Promise<string | null> {
    const cached = this.cachedExecutable;
    if (cached && cached.path === executablePath && this.now() - cached.checkedAt < 60_000) {
      return Promise.resolve(cached.version);
    }
    return new Promise((resolve) => {
      execFile(executablePath, ['--version'], { timeout: timeoutMs, windowsHide: true, env: this.childEnv() }, (error, stdout) => {
        const version = error ? null : parseVersion(stdout);
        this.cachedExecutable = { path: executablePath, version, checkedAt: this.now() };
        resolve(version);
      });
    });
  }

  private childEnv(): Record<string, string> {
    const env: Record<string, string> = {};
    for (const name of DEFAULT_ENV_ALLOWLIST) {
      const value = this.hostEnv[name];
      if (typeof value === 'string') env[name] = value;
    }
    env.NO_COLOR = '1';
    return env;
  }

  public async runtime(): Promise<SemanticRuntimeInfo> {
    const base: SemanticRuntimeInfo = {
      availability: 'not_configured',
      reason: null,
      executable: null,
      version: null,
      pinnedVersion: SEMANTIC_PINNED_VERSION,
      supportedRange: SEMANTIC_SUPPORTED_RANGE,
      protocolEra: this.protocolEra,
      protocolVersion: this.protocolVersion,
      connection: this.client ? 'connected' : this.lastError ? 'degraded' : 'idle',
      tools: [...this.tools],
      searchTool: this.searchTool,
      hostManaged: true,
      platform: `${process.platform}-${process.arch}`,
      checkedAt: this.now(),
    };
    const gate = this.enabled();
    if (!gate.ok) return { ...base, availability: 'not_configured', reason: gate.reason };
    if (this.closed) return { ...base, availability: 'failed', reason: 'the managed connection was closed' };
    const executable = this.executable();
    if (!executable) {
      return {
        ...base,
        availability: 'not_installed',
        reason: `no retrieval executable was found; set APCHAT_SEMANTIC_BIN or install ${DEFAULT_COMMAND} ${SEMANTIC_PINNED_VERSION}`,
      };
    }
    const version = executable.version ?? (await this.readVersion(executable.path, this.options.versionTimeoutMs ?? 5_000));
    if (!version) {
      return { ...base, availability: 'incompatible', executable: executable.path, reason: 'the executable did not report a version' };
    }
    if (!isSupportedVersion(version)) {
      return {
        ...base,
        availability: 'incompatible',
        executable: executable.path,
        version,
        reason: `version ${version} is outside the tested range ${SEMANTIC_SUPPORTED_RANGE}; AP-Chat does not replace an installed version`,
      };
    }
    return {
      ...base,
      availability: 'available',
      executable: executable.path,
      version,
      reason: this.lastError,
    };
  }

  private pathTools() {
    return {
      resolveOnPath: (command: string) => lookupOnPath(command, this.hostEnv.PATH),
      resolvePath: (value: string) => path.resolve(value),
      isDirectory: (value: string) => {
        try {
          return fs.statSync(value).isDirectory();
        } catch {
          return false;
        }
      },
      contains: (root: string, child: string) => {
        const normalizedRoot = path.resolve(root);
        const normalizedChild = path.resolve(child);
        return normalizedChild === normalizedRoot || normalizedChild.startsWith(`${normalizedRoot}${path.sep}`);
      },
    };
  }

  private async ensureClient(): Promise<{ client: McpClient; searchTool: string }> {
    if (this.closed) throw new SemanticUnavailableError('the managed connection is closed', 'failed');
    if (this.client && this.searchTool) return { client: this.client, searchTool: this.searchTool };
    if (this.connecting) return this.connecting;
    const attempt = this.connectOnce().finally(() => {
      this.connecting = null;
    });
    this.connecting = attempt;
    return attempt;
  }

  private async connectOnce(): Promise<{ client: McpClient; searchTool: string }> {
    const info = await this.runtime();
    if (info.availability !== 'available' || !info.executable) {
      throw new SemanticUnavailableError(info.reason ?? 'semantic retrieval is unavailable', info.availability);
    }
    const launch = planStdioLaunch(
      {
        command: info.executable,
        args: [...BOOTSTRAP_ARGS],
        cwd: this.options.launchCwd,
        envAllowlist: [...DEFAULT_ENV_ALLOWLIST],
        env: { NO_COLOR: '1' },
      },
      { allowedRoots: this.options.allowedRoots },
      this.hostEnv,
      this.pathTools(),
    );
    const transport = new StdioTransport({
      command: launch.command,
      args: launch.args,
      cwd: launch.cwd,
      env: launch.env,
      maxLifetimeMs: this.options.maxLifetimeMs ?? 12 * 60 * 60_000,
    });
    const client = new McpClient({
      serverId: SEMANTIC_PROVIDER_ID,
      transport,
      negotiation: 'auto',
      probeTimeoutMs: this.options.connectTimeoutMs ?? 8_000,
      timeoutMs: this.options.requestTimeoutMs ?? 30_000,
      onLog: (level, message) => {
        if (level === 'warn' || level === 'error') this.lastError = message.slice(0, 500);
      },
    });
    try {
      const negotiated = await client.connect();
      const snapshot = await client.discover();
      const tool = selectSearchTool(snapshot.tools.map((entry) => entry.remoteName));
      if (!tool) {
        throw new SemanticUnavailableError('the retrieval service exposes no search capability in its agent toolset', 'failed');
      }
      this.client = client;
      this.searchTool = tool;
      this.tools = snapshot.tools.map((entry) => entry.remoteName);
      this.protocolEra = negotiated.protocolVersion === '2026-07-28' ? 'modern' : 'legacy';
      this.protocolVersion = negotiated.protocolVersion;
      this.lastError = null;
      return { client, searchTool: tool };
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
      await client.close('connection failed').catch(() => undefined);
      throw error instanceof SemanticUnavailableError
        ? error
        : new SemanticUnavailableError(this.lastError, 'failed');
    }
  }

  private canonicalRoot(root: string): string {
    const resolved = path.resolve(root);
    let canonical = resolved;
    try {
      canonical = fs.realpathSync(resolved);
    } catch {
      throw new SemanticUnavailableError(`workspace ${resolved} is not available`, 'failed');
    }
    const allowed = this.options.allowedRoots.some((candidate) => {
      let candidateCanonical = path.resolve(candidate);
      try {
        candidateCanonical = fs.realpathSync(candidateCanonical);
      } catch {
        // Keep the resolved form.
      }
      return canonical === candidateCanonical || canonical.startsWith(`${candidateCanonical}${path.sep}`);
    });
    if (!allowed) throw new SemanticUnavailableError('workspace root is outside the configured roots', 'failed');
    return canonical;
  }

  public async search(request: SemanticQueryRequest): Promise<SemanticSearchOutput> {
    const root = this.canonicalRoot(request.root);
    const started = this.now();
    const { client, searchTool } = await this.ensureClient();
    const args: Record<string, unknown> = {
      root,
      query: request.query,
      limit: Math.max(1, Math.min(50, Math.trunc(request.limit))),
    };
    if (request.anchors && request.anchors.length > 0) {
      args.fts = request.anchors.slice(0, 8);
      args.fuse = true;
    }
    const result = await client.callTool(searchTool, args, {
      signal: request.signal,
      timeoutMs: this.options.requestTimeoutMs ?? 30_000,
      onElicitation: async (elicitation) => consentAnswer(elicitation, request.remoteEmbeddingAuthorized === true),
    });
    const parsed = parseSemanticToolResult(result, root);
    const seen = new Set<string>();
    const hits: SemanticEvidence[] = [];
    for (const hit of parsed.hits) {
      const key = `${hit.path}|${hit.startLine}|${hit.symbol ?? ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      hits.push(hit);
    }
    return {
      ...parsed,
      hits: hits.slice(0, request.limit),
      truncated: hits.length > request.limit || parsed.truncated,
      durationMs: Math.max(0, this.now() - started),
    };
  }

  public startIndex(request: SemanticIndexRequest): SemanticIndexJob {
    const gate = this.enabled();
    if (!gate.ok) throw new SemanticUnavailableError(gate.reason ?? 'semantic retrieval is not enabled', 'not_configured');
    const root = this.canonicalRoot(request.root);
    const executable = this.executable();
    if (!executable) throw new SemanticUnavailableError('no retrieval executable was found', 'not_installed');
    if (request.embeddingMode === 'remote' && !request.remoteEmbeddingConsent) {
      throw new SemanticUnavailableError(
        'a remote embedding model needs a separate user approval; local mode needs no data to leave the host',
        'not_configured',
      );
    }
    this.jobCounter += 1;
    const jobId = `sem-${this.now()}-${this.jobCounter}`;
    const args = ['index', root, '--embedding', request.model];
    if (request.rebuild) args.push('--rebuild');
    const child = spawn(executable.path, args, {
      cwd: this.options.launchCwd,
      env: this.childEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
    });
    const record: IndexJobRecord = {
      jobId,
      state: 'running',
      error: null,
      exitCode: null,
      lastLine: null,
      child,
      root,
    };
    this.jobs.set(jobId, record);
    const remember = (chunk: string): void => {
      const lines = chunk.split(/\r?\n/).filter((line) => line.trim().length > 0);
      if (lines.length > 0) record.lastLine = lines[lines.length - 1].slice(0, 400);
    };
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => remember(chunk));
    child.stderr.on('data', (chunk: string) => remember(chunk));
    child.on('error', (error) => {
      if (canTransitionSemanticJobState(record.state, 'failed')) {
        record.state = 'failed';
        record.error = error.message;
      }
      record.child = null;
    });
    child.on('exit', (code) => {
      record.child = null;
      record.exitCode = code;
      if (record.state === 'cancelled') return;
      if (code === 0) {
        if (canTransitionSemanticJobState(record.state, 'succeeded')) record.state = 'succeeded';
        return;
      }
      if (canTransitionSemanticJobState(record.state, 'failed')) {
        record.state = 'failed';
        record.error = record.lastLine ?? `indexing exited with code ${code ?? 'null'}`;
      }
    });
    this.trackJob(jobId);
    return { jobId, state: 'queued', error: null, exitCode: null, lastLine: null };
  }

  private trackJob(jobId: string): void {
    // The job's real state lives on the record; this tick only moves the
    // visible state from queued to running so the UI is not stuck.
    const record = this.jobs.get(jobId);
    if (!record || record.state !== 'queued') return;
    if (canTransitionSemanticJobState(record.state, 'running')) record.state = 'running';
  }

  public indexJob(jobId: string): SemanticIndexJob | null {
    const record = this.jobs.get(jobId);
    if (!record) return null;
    return {
      jobId: record.jobId,
      state: record.state,
      error: record.error,
      exitCode: record.exitCode,
      lastLine: record.lastLine,
    };
  }

  public cancelIndex(jobId: string): boolean {
    const record = this.jobs.get(jobId);
    if (!record || record.state !== 'running' && record.state !== 'queued') return false;
    if (!canTransitionSemanticJobState(record.state, 'cancelled')) return false;
    record.state = 'cancelled';
    const child = record.child;
    if (child) {
      try {
        child.kill('SIGTERM');
      } catch {
        // Already gone.
      }
      setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // Already gone.
        }
      }, 2_000).unref?.();
    }
    return true;
  }

  public async dropIndex(root: string): Promise<void> {
    const canonical = this.canonicalRoot(root);
    const executable = this.executable();
    if (!executable) throw new SemanticUnavailableError('no retrieval executable was found', 'not_installed');
    await new Promise<void>((resolve, reject) => {
      execFile(
        executable.path,
        ['index', canonical, '--drop', '--yes'],
        { timeout: this.options.requestTimeoutMs ?? 60_000, env: this.childEnv(), windowsHide: true },
        (error, _stdout, stderr) => {
          if (error) {
            reject(new SemanticUnavailableError((stderr || error.message).slice(0, 400), 'failed'));
            return;
          }
          resolve();
        },
      );
    });
  }

  public async close(): Promise<void> {
    this.closed = true;
    for (const record of this.jobs.values()) {
      if (record.state === 'running' || record.state === 'queued') this.cancelIndex(record.jobId);
    }
    const client = this.client;
    this.client = null;
    this.searchTool = null;
    if (client) await client.close('provider closed').catch(() => undefined);
  }
}

export function selectSearchTool(names: readonly string[]): string | null {
  for (const candidate of SEARCH_TOOL_NAMES) {
    if (names.includes(candidate)) return candidate;
  }
  return names.find((name) => /grep_search$|semantic_search$/.test(name)) ?? null;
}
