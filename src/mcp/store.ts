/**
 * MCP Hub persistence.
 *
 * Server configuration and observed capability snapshots live in one file;
 * credentials live in a separate file with restrictive permissions so a state
 * export can never leak a token. Both are written atomically.
 *
 * The state file is an *operational inventory*, not an execution journal: it
 * holds no run facts, and the kernel remains the single authority for what ran.
 */

import fs from 'node:fs';
import path from 'node:path';
import type { McpPersistedState, McpServerRecord } from './types';
import { MCP_HUB_SCHEMA_VERSION } from './types';

export function emptyMcpState(): McpPersistedState {
  return { schemaVersion: MCP_HUB_SCHEMA_VERSION, servers: [], diagnostics: [], approvals: [] };
}

export function migrateMcpState(raw: unknown): McpPersistedState {
  if (!raw || typeof raw !== 'object') throw new Error('MCP state is not an object');
  const candidate = raw as Partial<McpPersistedState> & Record<string, unknown>;
  const version = Number(candidate.schemaVersion ?? 0);
  if (!Number.isFinite(version) || version < 1) throw new Error('MCP state has no schema version');
  if (version > MCP_HUB_SCHEMA_VERSION) {
    throw new Error(
      `MCP state was written by a newer runtime (schema ${version} > ${MCP_HUB_SCHEMA_VERSION}); refusing to downgrade it`,
    );
  }
  return {
    schemaVersion: MCP_HUB_SCHEMA_VERSION,
    servers: Array.isArray(candidate.servers) ? (candidate.servers as McpServerRecord[]).map(sanitizeRecord) : [],
    diagnostics: Array.isArray(candidate.diagnostics) ? (candidate.diagnostics as McpPersistedState['diagnostics']) : [],
    approvals: Array.isArray(candidate.approvals) ? (candidate.approvals as McpPersistedState['approvals']) : [],
  };
}

/**
 * A record loaded from disk may have been written by an older build. Credential
 * references survive; anything that looks like a raw secret does not.
 */
function sanitizeRecord(record: McpServerRecord): McpServerRecord {
  const config = { ...record.config };
  if (config.http) {
    const http = { ...config.http };
    if (http.headers) {
      http.headers = Object.fromEntries(
        Object.entries(http.headers).filter(([key]) => !/authorization|api[-_]?key|token|secret|cookie/i.test(key)),
      );
    }
    config.http = http;
  }
  if (config.stdio?.env) {
    config.stdio = {
      ...config.stdio,
      env: Object.fromEntries(
        Object.entries(config.stdio.env).filter(([key]) => !/token|secret|key|password|credential/i.test(key)),
      ),
    };
  }
  return { config, state: record.state };
}

export interface McpHubStore {
  load(): McpPersistedState;
  save(state: McpPersistedState): void;
  readonly location: string;
}

export class MemoryMcpStore implements McpHubStore {
  public readonly location = 'memory://mcp';
  private state: McpPersistedState;
  constructor(initial?: McpPersistedState) {
    this.state = initial ? migrateMcpState(initial) : emptyMcpState();
  }
  load(): McpPersistedState {
    return structuredClone(this.state);
  }
  save(state: McpPersistedState): void {
    this.state = structuredClone(migrateMcpState(state));
  }
}

export class FileMcpStore implements McpHubStore {
  public readonly location: string;
  constructor(private readonly filePath: string) {
    this.location = filePath;
  }
  load(): McpPersistedState {
    if (!fs.existsSync(this.filePath)) return emptyMcpState();
    const raw = fs.readFileSync(this.filePath, 'utf8');
    try {
      return migrateMcpState(JSON.parse(raw));
    } catch (error) {
      const quarantine = `${this.filePath}.corrupt-${Date.now()}`;
      try {
        fs.renameSync(this.filePath, quarantine);
      } catch {
        throw new Error(`MCP state at ${this.filePath} is unreadable and could not be quarantined`);
      }
      const state = emptyMcpState();
      state.diagnostics.push({
        at: Date.now(),
        level: 'error',
        serverId: '*',
        message: `MCP state was unreadable and quarantined to ${quarantine}`,
        detail: { error: error instanceof Error ? error.message : String(error) },
      });
      return state;
    }
  }
  save(state: McpPersistedState): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const temporary = `${this.filePath}.${process.pid}.tmp`;
    const fd = fs.openSync(temporary, 'w');
    try {
      fs.writeFileSync(fd, JSON.stringify(migrateMcpState(state), null, 2), 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temporary, this.filePath);
  }
}

/**
 * Credentials are resolved by reference. They are never placed in a server
 * record, a capability snapshot, a log line or an API response.
 */
export interface McpCredentialStore {
  get(ref: string): string | null;
  set(ref: string, value: string): void;
  delete(ref: string): void;
  has(ref: string): boolean;
  refs(): string[];
}

export class EnvCredentialStore implements McpCredentialStore {
  constructor(private readonly env: Record<string, string | undefined> = process.env) {}
  get(ref: string): string | null {
    if (!/^[A-Z][A-Z0-9_]*$/.test(ref)) return null;
    return this.env[ref]?.trim() || null;
  }
  set(): void {
    throw new Error('environment credentials are read-only; set the variable in the host environment');
  }
  delete(): void {
    throw new Error('environment credentials are read-only');
  }
  has(ref: string): boolean {
    return Boolean(this.get(ref));
  }
  refs(): string[] {
    return [];
  }
}

export class FileCredentialStore implements McpCredentialStore {
  private cache: Record<string, string> | null = null;
  constructor(private readonly filePath: string) {}

  private read(): Record<string, string> {
    if (this.cache) return this.cache;
    if (!fs.existsSync(this.filePath)) {
      this.cache = {};
      return this.cache;
    }
    const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('MCP credential file is malformed');
    this.cache = Object.fromEntries(
      Object.entries(parsed as Record<string, unknown>).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
    );
    return this.cache;
  }

  private write(next: Record<string, string>): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const temporary = `${this.filePath}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(next, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.chmodSync(temporary, 0o600);
    fs.renameSync(temporary, this.filePath);
    this.cache = next;
  }

  get(ref: string): string | null {
    const value = this.read()[ref];
    return typeof value === 'string' && value.length > 0 ? value : null;
  }
  set(ref: string, value: string): void {
    if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(ref)) throw new Error('credential reference is not a valid identifier');
    this.write({ ...this.read(), [ref]: value });
  }
  delete(ref: string): void {
    const next = { ...this.read() };
    delete next[ref];
    this.write(next);
  }
  has(ref: string): boolean {
    return this.get(ref) !== null;
  }
  refs(): string[] {
    return Object.keys(this.read());
  }
}

/** Credentials may come from the host environment or the sealed local file. */
export class CompositeCredentialStore implements McpCredentialStore {
  constructor(private readonly primary: McpCredentialStore, private readonly fallback: McpCredentialStore) {}
  get(ref: string): string | null {
    return this.primary.get(ref) ?? this.fallback.get(ref);
  }
  set(ref: string, value: string): void {
    this.primary.set(ref, value);
  }
  delete(ref: string): void {
    this.primary.delete(ref);
  }
  has(ref: string): boolean {
    return this.get(ref) !== null;
  }
  refs(): string[] {
    return [...new Set([...this.primary.refs(), ...this.fallback.refs()])];
  }
}
