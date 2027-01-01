/**
 * Server-side singleton for the super-agent.
 *
 * The ledger is file-backed so a restart does not erase commitments. It is
 * still one process: replace `Ledger` with the Postgres implementation before
 * running this across replicas.
 */

import fs from 'node:fs';
import path from 'node:path';
import { Ledger } from '../../superagent/ledger';
import { EffectProxy, type ToolManifest } from '../../superagent/effects';
import { Verifier } from '../../superagent/verify';
import { SuperAgent } from '../../superagent/index';
import { resolveDataDir, resolveSuperAgentWorkspaceDir } from '../storage/paths';
import { readSnapshotSync, writeSnapshotSync } from './snapshot-file';

function ensureDir(dir: string): void {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function safeWorkspacePath(workspaceDir: string, relative: string): string {
  if (!relative || path.isAbsolute(relative)) {
    throw new Error('path must be relative to the super-agent workspace');
  }
  const resolved = path.resolve(workspaceDir, relative);
  const base = path.resolve(workspaceDir);
  if (resolved !== base && !resolved.startsWith(`${base}${path.sep}`)) {
    throw new Error('path escapes the super-agent workspace');
  }
  return resolved;
}

function registerTools(proxy: EffectProxy, workspaceDir: string): void {
  const readFile: ToolManifest = {
    name: 'read_file',
    class: 'read',
    idempotent: true,
    egress: [],
    secrets: [],
    description: 'Read a file from the super-agent workspace.',
    execute: async (payload) => {
      const filePath = safeWorkspacePath(workspaceDir, String(payload.path ?? ''));
      if (!fs.existsSync(filePath)) return { output: `not found: ${String(payload.path ?? '')}` };
      return { output: fs.readFileSync(filePath, 'utf8').slice(0, 20_000) };
    },
  };

  const writeFile: ToolManifest = {
    name: 'write_file',
    class: 'sandbox',
    idempotent: true,
    egress: [],
    secrets: [],
    resourceParam: 'resource',
    description: 'Stage a file write; it commits after verification.',
    stage: async (payload) => {
      const filePath = safeWorkspacePath(workspaceDir, String(payload.path ?? ''));
      const content = String(payload.content ?? '');
      return { diff: { path: filePath, content: content.slice(0, 8_000) }, output: 'staged' };
    },
    commit: async (effect) => {
      const filePath = safeWorkspacePath(workspaceDir, String(effect.payload.path ?? ''));
      ensureDir(path.dirname(filePath));
      fs.writeFileSync(filePath, String(effect.payload.content ?? ''), 'utf8');
      return { output: `wrote ${String(effect.payload.path ?? '')}` };
    },
  };

  const checkExists: ToolManifest = {
    name: 'check_exists',
    class: 'read',
    idempotent: true,
    egress: [],
    secrets: [],
    description: 'Check whether a workspace file exists.',
    execute: async (payload) => {
      const filePath = safeWorkspacePath(workspaceDir, String(payload.path ?? ''));
      return { output: fs.existsSync(filePath) ? 'exists' : 'missing' };
    },
  };

  const bookMeeting: ToolManifest = {
    name: 'book_meeting',
    class: 'compensable',
    idempotent: false,
    egress: [],
    secrets: [],
    resourceParam: 'resource',
    description: 'Stage a calendar booking (simulated in this build).',
    stage: async (payload) => ({ diff: payload, output: 'meeting staged' }),
    commit: async (effect) => ({ output: `booked ${String(effect.payload.title ?? 'meeting')}` }),
    rollback: async () => undefined,
  };

  const sendEmail: ToolManifest = {
    name: 'send_email',
    class: 'irreversible',
    idempotent: false,
    egress: [],
    secrets: [],
    resourceParam: 'resource',
    description: 'Send an email (simulated; still requires approval).',
    execute: async (payload) => ({ output: `simulated email to ${String(payload.to ?? 'unknown')}` }),
  };

  const httpPost: ToolManifest = {
    name: 'http_post',
    class: 'irreversible',
    idempotent: false,
    egress: ['api.allowed.example'],
    secrets: [],
    resourceParam: 'resource',
    description: 'POST to an allowlisted API (simulated).',
    execute: async (payload) => ({ output: `simulated POST ${String(payload.url ?? '')}` }),
  };

  for (const manifest of [readFile, writeFile, checkExists, bookMeeting, sendEmail, httpPost]) {
    proxy.register(manifest);
  }
}

class SuperAgentRuntime {
  public readonly ledger: Ledger;
  public readonly effects: EffectProxy;
  public readonly agent: SuperAgent;
  private readonly dataDir: string;
  private readonly snapshotPath: string;
  private readonly workspaceDir: string;
  private saveTimer: NodeJS.Timeout | null = null;

  constructor() {
    this.dataDir = resolveDataDir();
    this.snapshotPath = path.join(this.dataDir, 'superagent.json');
    this.workspaceDir = resolveSuperAgentWorkspaceDir();
    ensureDir(this.dataDir);
    ensureDir(this.workspaceDir);
    this.ledger = new Ledger({
      onChange: () => this.scheduleSave(),
    });
    this.load();
    this.effects = new EffectProxy({ ledger: this.ledger });
    registerTools(this.effects, this.workspaceDir);
    const verifier = new Verifier({ ledger: this.ledger });
    this.agent = new SuperAgent({
      ledger: this.ledger,
      effects: this.effects,
      verifier,
      ownerUser: 'default-user',
      stepBudget: 20,
    });
  }

  private load(): void {
    const snapshot = readSnapshotSync<ReturnType<Ledger['toJSON']>>(this.snapshotPath);
    if (snapshot.kind === 'loaded') {
      this.ledger.loadSnapshot(snapshot.value);
      return;
    }
    if (snapshot.kind === 'corrupt') {
      // The unreadable file is preserved; starting fresh is the only option,
      // but the failure is not allowed to disappear on the next save.
      console.error(
        '[SuperAgent] Snapshot unreadable%s; starting fresh:',
        snapshot.quarantinedTo ? ` (preserved at ${snapshot.quarantinedTo})` : '',
        snapshot.error,
      );
    }
  }

  private scheduleSave(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.save();
    }, 200);
    this.saveTimer.unref?.();
  }

  public save(): void {
    try {
      ensureDir(this.dataDir);
      writeSnapshotSync(this.snapshotPath, this.ledger.toJSON());
    } catch (error) {
      console.error('[SuperAgent] Failed to persist snapshot:', error);
    }
  }
}

let runtime: SuperAgentRuntime | null = null;

export function getSuperAgentRuntime(): SuperAgentRuntime {
  if (!runtime) runtime = new SuperAgentRuntime();
  return runtime;
}
