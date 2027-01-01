/**
 * Executable tools for the execution kernel.
 *
 * Each tool declares its effect semantics up front. The kernel refuses to
 * register a tool whose contract is incomplete, because "unknown semantics"
 * would have to be treated as non-idempotent and never retried — better to make
 * that explicit at registration than discover it during recovery.
 *
 * Artifacts are written crash-safely: temp file, fsync, atomic rename, fsync of
 * the directory, content-addressed copy, then the database commit. A crash
 * between the filesystem write and the metadata commit leaves an orphan that
 * recovery reports rather than losing silently.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  ExecutableTool,
  ToolDescriptor,
  ToolInvocationContext,
  ToolOutcome,
} from './types';

export class ToolError extends Error {
  constructor(
    message: string,
    public readonly failureClass: 'permanent' | 'transient' | 'timeout' | 'policy_denied' = 'permanent',
  ) {
    super(message);
    this.name = 'ToolError';
  }
}

/** Resolve a workspace-relative path and refuse anything that escapes it. */
export function safeResolve(root: string, relative: string): string {
  if (!relative || typeof relative !== 'string') throw new ToolError('a path is required');
  if (path.isAbsolute(relative) || relative.includes('..') || /^[a-z]:\\/i.test(relative)) {
    throw new ToolError(`path ${relative} escapes the workspace`);
  }
  const base = path.resolve(root);
  const resolved = path.resolve(base, relative);
  if (resolved !== base && !resolved.startsWith(`${base}${path.sep}`)) {
    throw new ToolError(`path ${relative} escapes the workspace`);
  }
  return resolved;
}

function fsyncDirectory(directory: string): void {
  try {
    const handle = fs.openSync(directory, 'r');
    try {
      fs.fsyncSync(handle);
    } finally {
      fs.closeSync(handle);
    }
  } catch {
    // Directory fsync is unsupported on some platforms; the rename is still atomic.
  }
}

/** Temp write → flush → atomic rename → directory fsync. */
export function writeFileDurably(target: string, content: string): { sha256: string; bytes: number } {
  const directory = path.dirname(target);
  fs.mkdirSync(directory, { recursive: true });
  const temp = path.join(directory, `.${path.basename(target)}.tmp.${process.pid}.${crypto.randomUUID()}`);
  const bytes = Buffer.byteLength(content, 'utf8');
  const fd = fs.openSync(temp, 'w');
  try {
    fs.writeFileSync(fd, content, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(temp, target);
  fsyncDirectory(directory);
  const sha256 = crypto.createHash('sha256').update(content).digest('hex');
  return { sha256, bytes };
}

/** Copy the bytes into an immutable, content-addressed object. */
function storeObject(artifactDir: string, sha256: string, content: string): string {
  const directory = path.join(artifactDir, 'objects');
  fs.mkdirSync(directory, { recursive: true });
  const target = path.join(directory, sha256);
  if (!fs.existsSync(target)) {
    const temp = `${target}.tmp.${process.pid}.${crypto.randomUUID()}`;
    const fd = fs.openSync(temp, 'w');
    try {
      fs.writeFileSync(fd, content, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temp, target);
    fsyncDirectory(directory);
  }
  return target;
}

function artifactFor(
  ctx: ToolInvocationContext,
  relativePath: string,
  content: string,
  mime: string,
): NonNullable<ToolOutcome['artifacts']>[number] {
  const target = safeResolve(ctx.workspaceDir, relativePath);
  const { sha256, bytes } = writeFileDurably(target, content);
  const storedPath = storeObject(ctx.artifactDir, sha256, content);
  return { path: relativePath, sha256, bytes, mime, storedPath };
}

function requireString(input: Record<string, unknown>, key: string): string {
  const value = input[key];
  if (typeof value !== 'string') throw new ToolError(`input.${key} must be a string`);
  return value;
}

// ─── Tool descriptors ──────────────────────────────────────────────────

export const FS_WRITE: ExecutableTool = {
  descriptor: {
    id: 'fs.write',
    version: '1.0.0',
    description: 'Write a text artifact into the run workspace using an atomic replace.',
    effect: {
      kind: 'idempotent_write',
      nativeIdempotencyKey: true,
      canQueryStatus: true,
      canPartiallySucceed: false,
      compensationAvailable: false,
      safeToRetry: 'with_same_key',
      timeoutMeaning: 'no_effect',
    },
    risk: 'moderate',
    resources: ['.'],
    inputSchema: { requiredKeys: ['path', 'content'], optionalKeys: ['mime'] },
    limits: { timeoutMs: 15_000, maxArtifactBytes: 4 * 1024 * 1024, maxOutputChars: 4_000 },
    alwaysRequiresApproval: false,
  },
  async execute(input, ctx): Promise<ToolOutcome> {
    const relative = requireString(input, 'path');
    const content = requireString(input, 'content');
    if (Buffer.byteLength(content, 'utf8') > this.descriptor.limits.maxArtifactBytes) {
      throw new ToolError('artifact exceeds the tool size limit');
    }
    const mime = typeof input.mime === 'string' ? input.mime : 'text/plain';
    const artifact = artifactFor(ctx, relative, content, mime);
    return {
      ok: true,
      output: { ok: true, path: relative, sha256: artifact.sha256, bytes: artifact.bytes, mime },
      artifacts: [artifact],
    };
  },
  async reconcile(logicalActionId, input, ctx) {
    const relative = typeof input.path === 'string' ? input.path : null;
    if (!relative) return { state: 'unknown' };
    try {
      const target = safeResolve(ctx.workspaceDir, relative);
      if (!fs.existsSync(target)) return { state: 'failed' };
      return { state: 'succeeded', output: { ok: true, path: relative, reconciled: true } };
    } catch {
      return { state: 'unknown' };
    }
  },
};

export const FS_READ: ExecutableTool = {
  descriptor: {
    id: 'fs.read',
    version: '1.0.0',
    description: 'Read a text file from the run workspace.',
    effect: {
      kind: 'read_only',
      nativeIdempotencyKey: true,
      canQueryStatus: true,
      canPartiallySucceed: false,
      compensationAvailable: false,
      safeToRetry: 'always',
      timeoutMeaning: 'no_effect',
    },
    risk: 'low',
    resources: ['.'],
    inputSchema: { requiredKeys: ['path'] },
    limits: { timeoutMs: 10_000, maxArtifactBytes: 1024 * 1024, maxOutputChars: 20_000 },
    alwaysRequiresApproval: false,
  },
  async execute(input, ctx): Promise<ToolOutcome> {
    const relative = requireString(input, 'path');
    const target = safeResolve(ctx.workspaceDir, relative);
    if (!fs.existsSync(target)) {
      throw new ToolError(`${relative} does not exist`);
    }
    const content = fs.readFileSync(target, 'utf8').slice(0, this.descriptor.limits.maxOutputChars);
    return { ok: true, output: { ok: true, path: relative, content } };
  },
};

export const FS_LIST: ExecutableTool = {
  descriptor: {
    id: 'fs.list',
    version: '1.0.0',
    description: 'List files in the run workspace.',
    effect: {
      kind: 'read_only',
      nativeIdempotencyKey: true,
      canQueryStatus: true,
      canPartiallySucceed: false,
      compensationAvailable: false,
      safeToRetry: 'always',
      timeoutMeaning: 'no_effect',
    },
    risk: 'low',
    resources: ['.'],
    inputSchema: { requiredKeys: [], optionalKeys: ['directory'] },
    limits: { timeoutMs: 10_000, maxArtifactBytes: 1024, maxOutputChars: 8_000 },
    alwaysRequiresApproval: false,
  },
  async execute(input, ctx): Promise<ToolOutcome> {
    const directory = typeof input.directory === 'string' ? input.directory : '.';
    const target = safeResolve(ctx.workspaceDir, directory);
    if (!fs.existsSync(target)) return { ok: true, output: { ok: true, files: [] } };
    const files = fs
      .readdirSync(target, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => path.relative(ctx.workspaceDir, path.join(target, entry.name)))
      .slice(0, 200);
    return { ok: true, output: { ok: true, files } };
  },
};

/**
 * Deterministic rendering: `{{source:path}}` is replaced with the file's text.
 * Rendering is a pure function of the workspace, so it is safely repeatable.
 */
export const TEXT_RENDER: ExecutableTool = {
  descriptor: {
    id: 'text.render',
    version: '1.0.0',
    description: 'Render a text artifact from a template and workspace source files.',
    effect: {
      kind: 'idempotent_write',
      nativeIdempotencyKey: true,
      canQueryStatus: true,
      canPartiallySucceed: false,
      compensationAvailable: false,
      safeToRetry: 'with_same_key',
      timeoutMeaning: 'no_effect',
    },
    risk: 'low',
    resources: ['.'],
    inputSchema: { requiredKeys: ['path', 'template'], optionalKeys: ['sources'] },
    limits: { timeoutMs: 15_000, maxArtifactBytes: 4 * 1024 * 1024, maxOutputChars: 4_000 },
    alwaysRequiresApproval: false,
  },
  async execute(input, ctx): Promise<ToolOutcome> {
    const outputPath = requireString(input, 'path');
    let rendered = requireString(input, 'template');
    const sources = Array.isArray(input.sources) ? input.sources.map(String) : [];
    for (const source of sources) {
      const target = safeResolve(ctx.workspaceDir, source);
      if (!fs.existsSync(target)) throw new ToolError(`render source ${source} does not exist`);
      rendered = rendered.split(`{{source:${source}}}`).join(fs.readFileSync(target, 'utf8'));
    }
    if (rendered.includes('{{source:')) {
      throw new ToolError('render template has an unresolved source reference');
    }
    if (Buffer.byteLength(rendered, 'utf8') > this.descriptor.limits.maxArtifactBytes) {
      throw new ToolError('rendered artifact exceeds the tool size limit');
    }
    const artifact = artifactFor(ctx, outputPath, rendered, 'text/markdown');
    return {
      ok: true,
      output: {
        ok: true,
        path: outputPath,
        sha256: artifact.sha256,
        bytes: artifact.bytes,
        mime: 'text/markdown',
      },
      artifacts: [artifact],
    };
  },
  async reconcile(_logicalActionId, input, ctx) {
    const outputPath = typeof input.path === 'string' ? input.path : null;
    if (!outputPath) return { state: 'unknown' };
    try {
      const exists = fs.existsSync(safeResolve(ctx.workspaceDir, outputPath));
      return exists ? { state: 'succeeded', output: { ok: true, path: outputPath, reconciled: true } } : { state: 'failed' };
    } catch {
      return { state: 'unknown' };
    }
  },
};

/**
 * A file-backed external ticketing service used to exercise non-idempotent
 * effects end to end. It is a simulated external system, not a mock of the
 * kernel: it owns durable state in the workspace and supports status queries, so
 * a crash after the ticket is created can be reconciled instead of blindly
 * retried. In production this tool is replaced by a real provider client with
 * the same contract.
 */
export const EXTERNAL_TICKET: ExecutableTool = {
  descriptor: {
    id: 'external.ticket',
    version: '1.0.0',
    description: 'Create a ticket in a simulated external ticketing service.',
    effect: {
      kind: 'non_idempotent_write',
      nativeIdempotencyKey: false,
      canQueryStatus: true,
      canPartiallySucceed: false,
      compensationAvailable: true,
      safeToRetry: 'after_reconcile',
      timeoutMeaning: 'unknown',
    },
    risk: 'high',
    resources: ['.external'],
    inputSchema: { requiredKeys: ['title'], optionalKeys: ['body'] },
    limits: { timeoutMs: 10_000, maxArtifactBytes: 1024, maxOutputChars: 4_000 },
    alwaysRequiresApproval: true,
  },
  async execute(input, ctx): Promise<ToolOutcome> {
    const title = requireString(input, 'title');
    const serviceDir = path.join(ctx.workspaceDir, '.external');
    const ledgerPath = path.join(serviceDir, 'tickets.jsonl');
    fs.mkdirSync(serviceDir, { recursive: true });
    const opId = ctx.logicalActionId;
    const exists = fs.existsSync(ledgerPath)
      ? fs
          .readFileSync(ledgerPath, 'utf8')
          .split('\n')
          .filter(Boolean)
          .some((line) => {
            try {
              return (JSON.parse(line) as { opId?: string }).opId === opId;
            } catch {
              return false;
            }
          })
      : false;
    if (!exists) {
      const fd = fs.openSync(ledgerPath, 'a');
      try {
        fs.writeFileSync(fd, `${JSON.stringify({ opId, title, createdAt: ctx.now() })}\n`, 'utf8');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    }
    return { ok: true, output: { ok: true, externalRef: `ticket:${opId}`, title }, externalRef: `ticket:${opId}` };
  },
  async reconcile(logicalActionId, _input, ctx) {
    const ledgerPath = path.join(ctx.workspaceDir, '.external', 'tickets.jsonl');
    if (!fs.existsSync(ledgerPath)) return { state: 'failed' };
    const found = fs
      .readFileSync(ledgerPath, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line) as { opId?: string; title?: string };
        } catch {
          return {};
        }
      })
      .find((record) => record.opId === logicalActionId);
    return found
      ? { state: 'succeeded', output: { ok: true, externalRef: `ticket:${logicalActionId}` }, externalRef: `ticket:${logicalActionId}` }
      : { state: 'failed' };
  },
  async compensate(_input, ctx) {
    const ledgerPath = path.join(ctx.workspaceDir, '.external', 'tickets.jsonl');
    if (!fs.existsSync(ledgerPath)) return;
    const closed = path.join(ctx.workspaceDir, '.external', 'closed.jsonl');
    const fd = fs.openSync(closed, 'a');
    try {
      fs.writeFileSync(fd, `${JSON.stringify({ compensatedAt: ctx.now() })}\n`, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  },
};

export const BUILTIN_TOOLS: readonly ExecutableTool[] = [
  FS_WRITE,
  FS_READ,
  FS_LIST,
  TEXT_RENDER,
  EXTERNAL_TICKET,
];

// ─── Registry ──────────────────────────────────────────────────────────

export class ToolRegistry {
  private readonly tools = new Map<string, ExecutableTool>();

  constructor(initial: readonly ExecutableTool[] = BUILTIN_TOOLS) {
    for (const tool of initial) this.register(tool);
  }

  public register(tool: ExecutableTool): void {
    const descriptor = tool.descriptor;
    if (!descriptor.id.trim()) throw new Error('tool id is required');
    if (this.tools.has(descriptor.id)) throw new Error(`duplicate tool ${descriptor.id}`);
    this.assertContract(descriptor);
    this.tools.set(descriptor.id, tool);
  }

  private assertContract(descriptor: ToolDescriptor): void {
    const effect = descriptor.effect;
    if (!effect) throw new Error(`tool ${descriptor.id} has no effect semantics`);
    if (!['read_only', 'idempotent_write', 'deduplicated_write', 'non_idempotent_write', 'compensatable'].includes(effect.kind)) {
      throw new Error(`tool ${descriptor.id} has an unknown effect kind`);
    }
    if (!['always', 'with_same_key', 'after_reconcile', 'never'].includes(effect.safeToRetry)) {
      throw new Error(`tool ${descriptor.id} has an unknown retry policy`);
    }
    if (effect.kind === 'non_idempotent_write' && effect.safeToRetry === 'always') {
      throw new Error(`tool ${descriptor.id} cannot claim an unsafe effect is always retryable`);
    }
    if (effect.kind === 'non_idempotent_write' && effect.canQueryStatus === false && effect.compensationAvailable === false) {
      // Registering this is allowed, but it is permanently non-retryable; make
      // the author state it rather than discovering it in recovery.
      if (effect.safeToRetry !== 'never') {
        throw new Error(`tool ${descriptor.id} cannot reconcile or compensate, so safeToRetry must be "never"`);
      }
    }
    if (descriptor.limits.timeoutMs <= 0) throw new Error(`tool ${descriptor.id} needs a positive timeout`);
    if (descriptor.inputSchema.requiredKeys.length === 0 && descriptor.effect.kind !== 'read_only') {
      // A write with no declared input is almost certainly a mistake.
      throw new Error(`tool ${descriptor.id} performs a write without required inputs`);
    }
  }

  /**
   * Withdraw a tool. APX plugin instances are reversible effects, so their
   * registrations must be removable without rebuilding the registry. A live run
   * that pins a withdrawn tool is paused by the kernel, never rerouted.
   */
  public unregister(id: string): boolean {
    return this.tools.delete(id);
  }

  public get(id: string): ExecutableTool | null {
    return this.tools.get(id) ?? null;
  }

  public require(id: string): ExecutableTool {
    const tool = this.tools.get(id);
    if (!tool) throw new Error(`tool ${id} is not registered`);
    return tool;
  }

  public list(): ExecutableTool[] {
    return [...this.tools.values()].sort((a, b) => a.descriptor.id.localeCompare(b.descriptor.id));
  }

  public descriptors(): ToolDescriptor[] {
    return this.list().map((tool) => tool.descriptor);
  }

  public descriptorMap(): Map<string, ToolDescriptor> {
    return new Map(this.list().map((tool) => [tool.descriptor.id, tool.descriptor]));
  }
}
