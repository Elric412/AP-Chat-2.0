import fs from 'fs';
import type { FileHandle } from 'node:fs/promises';
import path from 'path';
import { resolveDataDir } from './paths';
import type {
  DurableRun,
  DurableTask,
  RunEvent,
  DurableArtifact,
  RunStatus,
} from '../types';
import type { MessageNode } from '../../types/messages';
import type { Conversation } from '../../types/conversations';
import type { BlackboardEntry } from '../../types/swarm/blackboard';
import type { AgentMessage } from '../../types/swarm/messages';
import type { MemoryRecord } from '../../types/swarm/memory';
import type { AgentTaskState, RunCheckpoint } from '../../agent/task-runtime';
import type { SwarmCheckpoint } from '../../swarm/checkpoint';

import type { CustomSkill } from '../../types/skills';
import type { BuiltinEnablementState } from '../../builtins/types';
import {
  createEmptyBuiltinEnablementState,
  parseBuiltinEnablementState,
  setBuiltinPackageEnabledInState,
  setBuiltinSkillEnabledInState,
} from '../../builtins/enablement';
import type { ResearchProject, ResearchRunState } from '../../research/types';
import type { PalimpsestState } from '../../memory/palimpsest/store';
import type { SerializedContract } from '../../execution/contract';
import type { SerializedEnvelope } from '../../execution/envelope';
import type { CompactionCandidate } from '../../context/compaction';
import type { ArchivedContextEntry } from '../../context/archive';
import { canTransitionTask } from '../../swarm/task-state-machine';

/** Bounded resume points kept across runs; the task state is the durable record. */
const MAX_RUN_CHECKPOINTS = 200;
const MAX_COMPACTION_CANDIDATES = 400;
const MAX_ARCHIVE_ENTRIES_PER_SESSION = 1_500;
const MAX_ARCHIVE_BYTES_PER_SESSION = 12 * 1024 * 1024;

export interface UserNewsPreferences {
  topics: string[];
  customInterests: string[];
  updatedAt: number;
}

export interface UserMemoryCapability {
  enabled: boolean;
  updatedAt: number;
}

interface StoreData {
  version: number;
  runs: Record<string, DurableRun>;
  tasks: Record<string, DurableTask>;
  agentTasks: Record<string, AgentTaskState>;
  /** Latest resume point per run. One bounded entry, never a second transcript. */
  runCheckpoints: Record<string, RunCheckpoint>;
  /** Swarm checkpoints are per server run and deliberately separate from Agent Mode resume points. */
  swarmCheckpoints: Record<string, SwarmCheckpoint>;
  events: Record<string, RunEvent[]>;
  conversations: Record<string, Conversation>;
  /** conversationId -> owning userId, for conversation-scoped server resources */
  conversationOwners: Record<string, string>;
  messages: Record<string, MessageNode>;
  artifacts: Record<string, DurableArtifact>;
  blackboard: Record<string, BlackboardEntry>; // key: `${runId}:${key}`
  agentMessages: Record<string, AgentMessage>;
  memoryRecords: Record<string, MemoryRecord>;
  /** Per-user Palimpsest snapshot: the durable memory brain. */
  palimpsestStates: Record<string, { userId: string; state: PalimpsestState; updatedAt: number }>;
  credentials: Record<string, Record<string, string>>; // userId -> provider -> encryptedKey
  customSkills: Record<string, CustomSkill>;
  /** Per-user built-in package and child skill enablement overlays. */
  builtinPluginStates?: Record<string, BuiltinEnablementState>;
  researchRuns: Record<string, ResearchRunState>;
  researchProjects: Record<string, ResearchProject>;
  newsPreferences?: Record<string, UserNewsPreferences>;
  /** Per-user global Memory & Learning switch. Absent means enabled. */
  memoryCapabilities?: Record<string, UserMemoryCapability>;
  /** Intelligence OS records, grouped by collection name. */
  intelligence: Record<string, Record<string, unknown>>;
  /** Working set projections, keyed by scope id (durable). */
  workingSets?: Record<string, string>;
  /** Prepared compaction candidates, keyed by candidate id. */
  compactionCandidates?: Record<string, CompactionCandidate>;
  /** Bounded raw context archive, keyed by archive entry id. */
  contextArchive?: Record<string, ArchivedContextEntry>;
}

const SAVE_DEBOUNCE_MS = 250;
const MAX_RETRY_DELAY_MS = 30_000;

/**
 * Journal line for one event. Undecodable lines (a torn tail after a crash) are
 * skipped on read; a lost tail is no worse than the old debounced snapshot,
 * which could lose up to a full debounce window of events.
 */
function parseJournalLine(line: string, runId: string): RunEvent | null {
  if (!line.trim()) return null;
  try {
    const parsed = JSON.parse(line) as RunEvent;
    if (!parsed || typeof parsed !== 'object') return null;
    if (parsed.runId !== runId) return null;
    if (typeof parsed.sequence !== 'number' || !Number.isFinite(parsed.sequence)) return null;
    return parsed;
  } catch {
    return null;
  }
}

/** Journal wins on a sequence collision: it is the newer write path. */
function mergeRunEvents(fromSnapshot: readonly RunEvent[], fromJournal: readonly RunEvent[]): RunEvent[] {
  const bySequence = new Map<number, RunEvent>();
  for (const event of fromSnapshot) bySequence.set(event.sequence, event);
  for (const event of fromJournal) bySequence.set(event.sequence, event);
  return [...bySequence.values()].sort((a, b) => a.sequence - b.sequence);
}

function freshStoreData(): StoreData {
  return {
    version: 1,
    runs: {},
    tasks: {},
    agentTasks: {},
    runCheckpoints: {},
    swarmCheckpoints: {},
    events: {},
    conversations: {},
    conversationOwners: {},
    messages: {},
    artifacts: {},
    blackboard: {},
    agentMessages: {},
    memoryRecords: {},
    palimpsestStates: {},
    credentials: {},
    customSkills: {},
    builtinPluginStates: {},
    researchRuns: {},
    researchProjects: {},
    newsPreferences: {},
    memoryCapabilities: {},
    intelligence: {},
    workingSets: {},
    compactionCandidates: {},
    contextArchive: {},
  };
}

/** A parsed collection must be an object; anything else is treated as absent. */
function asRecord<T>(value: unknown): Record<string, T> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, T>)
    : {};
}

/** One set of exit hooks for every store instance, not one per instance. */
const liveStores = new Set<DurableStore>();
let exitHooksInstalled = false;
function installExitHooks(): void {
  if (exitHooksInstalled) return;
  exitHooksInstalled = true;
  const flushAll = () => {
    for (const store of liveStores) store.flushSync();
  };
  process.once('beforeExit', flushAll);
  process.once('SIGINT', flushAll);
  process.once('SIGTERM', flushAll);
}

export class DurableStore {
  private data: StoreData = freshStoreData();
  private readonly filePath: string;
  private readonly backupPath: string;
  /** Append-only per-run event journal; events no longer ride in the snapshot. */
  private readonly eventsDir: string;
  /**
   * Runs whose journal may be incomplete (a failed migration or append). Their
   * events stay in the snapshot as well, so a crash cannot lose them; a later
   * load merges both and retries the journal write.
   */
  private readonly eventsInSnapshot = new Set<string>();
  /**
   * Events appended since the last flush, grouped by run. Streaming deltas are
   * frequent (one per token chunk), so opening and fsyncing the journal per
   * delta is wasteful: they are appended in one write on the save cadence.
   * Until then they live in `data.events`, exactly like any other mutation
   * waiting for the debounce, and a failed flush moves the run into
   * `eventsInSnapshot` so the snapshot still carries them.
   */
  private readonly pendingJournalEvents = new Map<string, RunEvent[]>();
  private saveTimeout: NodeJS.Timeout | null = null;
  private dirty = false;
  private journalDirty = false;
  private snapshotExists = false;
  /** Serialises async snapshot writers so an older snapshot cannot land last. */
  private writeInFlight: Promise<void> | null = null;
  private retryDelayMs = SAVE_DEBOUNCE_MS;
  private closed = false;

  // Maintained secondary indexes rebuilt on load() and updated on writes.
  private readonly runsByUser = new Map<string, Set<string>>();
  private readonly runsByConversation = new Map<string, Set<string>>();
  private readonly tasksByRun = new Map<string, Set<string>>();
  private readonly messagesByConversation = new Map<string, Set<string>>();
  private readonly artifactsByRun = new Map<string, Set<string>>();
  private readonly artifactsByConversation = new Map<string, Set<string>>();
  private readonly blackboardByRun = new Map<string, Set<string>>();
  private readonly agentMessagesByRun = new Map<string, Set<string>>();

  constructor(storageDir = resolveDataDir()) {
    if (!fs.existsSync(storageDir)) {
      try {
        fs.mkdirSync(storageDir, { recursive: true });
      } catch (err) {
        console.error('[DurableStore] Failed to create data dir:', err);
      }
    }
    this.filePath = path.join(storageDir, 'durable-store.json');
    this.backupPath = `${this.filePath}.bak`;
    this.eventsDir = path.join(storageDir, 'events');
    this.load();
    this.hydrateEventJournal();
    this.rebuildIndexes();
    // A recovered snapshot is not durable until it is published; do it now so a
    // second crash cannot lose the recovery.
    if (this.dirty) this.flushSync();
    liveStores.add(this);
    installExitHooks();
  }

  private indexAdd(index: Map<string, Set<string>>, key: string, id: string): void {
    let set = index.get(key);
    if (!set) {
      set = new Set<string>();
      index.set(key, set);
    }
    set.add(id);
  }

  private rebuildIndexes(): void {
    this.runsByUser.clear();
    this.runsByConversation.clear();
    this.tasksByRun.clear();
    this.messagesByConversation.clear();
    this.artifactsByRun.clear();
    this.artifactsByConversation.clear();
    this.blackboardByRun.clear();
    this.agentMessagesByRun.clear();

    for (const run of Object.values(this.data.runs)) {
      this.indexRun(run);
    }
    for (const task of Object.values(this.data.tasks)) {
      this.indexAdd(this.tasksByRun, task.runId, task.id);
    }
    for (const msg of Object.values(this.data.messages)) {
      if (!msg._deleted) this.indexAdd(this.messagesByConversation, msg.conversationId, msg.id);
    }
    for (const art of Object.values(this.data.artifacts)) {
      if (art.runId) this.indexAdd(this.artifactsByRun, art.runId, art.id);
      if (art.conversationId) this.indexAdd(this.artifactsByConversation, art.conversationId, art.id);
    }
    for (const key of Object.keys(this.data.blackboard)) {
      const sep = key.indexOf(':');
      if (sep > 0) this.indexAdd(this.blackboardByRun, key.slice(0, sep), key);
    }
    for (const msg of Object.values(this.data.agentMessages)) {
      this.indexAdd(this.agentMessagesByRun, msg.runId, msg.id);
    }
  }

  private indexRun(run: DurableRun): void {
    if (run.userId) this.indexAdd(this.runsByUser, run.userId, run.id);
    if (run.conversationId) this.indexAdd(this.runsByConversation, run.conversationId, run.id);
  }

  private parseSnapshot(filePath: string): StoreData | null {
    try {
      if (!fs.existsSync(filePath)) return null;
      const raw = fs.readFileSync(filePath, 'utf-8');
      if (!raw.trim()) return null;
      const parsed = JSON.parse(raw) as Partial<StoreData>;
      return {
        version: typeof parsed.version === 'number' ? parsed.version : 1,
        runs: asRecord(parsed.runs),
        tasks: asRecord(parsed.tasks),
        agentTasks: asRecord(parsed.agentTasks),
        runCheckpoints: asRecord(parsed.runCheckpoints),
        swarmCheckpoints: asRecord(parsed.swarmCheckpoints),
        events: asRecord(parsed.events),
        conversations: asRecord(parsed.conversations),
        conversationOwners: asRecord(parsed.conversationOwners),
        messages: asRecord(parsed.messages),
        artifacts: asRecord(parsed.artifacts),
        blackboard: asRecord(parsed.blackboard),
        agentMessages: asRecord(parsed.agentMessages),
        memoryRecords: asRecord(parsed.memoryRecords),
        palimpsestStates: asRecord(parsed.palimpsestStates),
        credentials: asRecord(parsed.credentials),
        customSkills: asRecord(parsed.customSkills),
        builtinPluginStates: asRecord(parsed.builtinPluginStates) as Record<string, BuiltinEnablementState>,
        researchRuns: asRecord(parsed.researchRuns),
        researchProjects: asRecord(parsed.researchProjects),
        newsPreferences: parsed.newsPreferences ? asRecord(parsed.newsPreferences) : undefined,
        memoryCapabilities: parsed.memoryCapabilities ? asRecord(parsed.memoryCapabilities) : undefined,
        intelligence: asRecord(parsed.intelligence) as Record<string, Record<string, unknown>>,
        workingSets: parsed.workingSets ? asRecord(parsed.workingSets) as Record<string, string> : {},
        compactionCandidates: parsed.compactionCandidates
          ? asRecord(parsed.compactionCandidates) as Record<string, CompactionCandidate>
          : {},
        contextArchive: parsed.contextArchive
          ? asRecord(parsed.contextArchive) as Record<string, ArchivedContextEntry>
          : {},
      };
    } catch (err) {
      console.error(`[DurableStore] Cannot read ${path.basename(filePath)}:`, err);
      return null;
    }
  }

  /**
   * An unreadable snapshot is evidence, not garbage: preserve it under a
   * timestamped name so an operator can inspect it and the next write cannot
   * destroy it.
   */
  private quarantine(filePath: string): void {
    const target = `${filePath}.corrupt-${Date.now()}`;
    try {
      fs.renameSync(filePath, target);
      console.error(`[DurableStore] Preserved unreadable store at ${target}`);
    } catch (err) {
      console.error('[DurableStore] Could not preserve unreadable store:', err);
    }
  }

  private load(): void {
    const primary = this.parseSnapshot(this.filePath);
    if (primary) {
      this.data = primary;
      this.snapshotExists = true;
      return;
    }

    const hadPrimary = fs.existsSync(this.filePath);
    if (hadPrimary) this.quarantine(this.filePath);

    // The writer renames the old snapshot to `.bak` before publishing a new
    // one, so a crash can leave either a valid backup or a complete temp file
    // and no primary. Recover the newest readable snapshot instead of starting
    // empty; a partially written temp simply fails to parse and is skipped.
    const candidates: Array<{ path: string; mtime: number; data: StoreData }> = [];
    const consider = (candidatePath: string): void => {
      const data = this.parseSnapshot(candidatePath);
      if (!data) return;
      try {
        candidates.push({ path: candidatePath, mtime: fs.statSync(candidatePath).mtimeMs, data });
      } catch {
        // Vanished between listing and reading; nothing to recover.
      }
    };

    if (fs.existsSync(this.backupPath)) consider(this.backupPath);
    try {
      const dir = path.dirname(this.filePath);
      const prefix = `${path.basename(this.filePath)}.tmp.`;
      for (const name of fs.readdirSync(dir)) {
        if (name.startsWith(prefix)) consider(path.join(dir, name));
      }
    } catch {
      // Unreadable directory: there is nothing to scan.
    }

    if (candidates.length > 0) {
      candidates.sort((a, b) => b.mtime - a.mtime);
      this.data = candidates[0].data;
      this.dirty = true;
      console.warn(`[DurableStore] Recovered store from ${path.basename(candidates[0].path)}.`);
      return;
    }

    if (hadPrimary) {
      console.error('[DurableStore] Store was unreadable and no valid snapshot exists; starting with an empty store.');
    }
    this.data = freshStoreData();
  }

  private journalPath(runId: string): string {
    // Run ids are normally UUIDs, but the path is derived defensively so an
    // unexpected id cannot escape the events directory.
    return path.join(this.eventsDir, `${encodeURIComponent(runId)}.ndjson`);
  }

  private readEventJournal(runId: string): RunEvent[] {
    try {
      const journalPath = this.journalPath(runId);
      if (!fs.existsSync(journalPath)) return [];
      const raw = fs.readFileSync(journalPath, 'utf-8');
      const bySequence = new Map<number, RunEvent>();
      for (const line of raw.split('\n')) {
        const event = parseJournalLine(line, runId);
        if (event) bySequence.set(event.sequence, event);
      }
      return [...bySequence.values()].sort((a, b) => a.sequence - b.sequence);
    } catch (err) {
      console.warn(`[DurableStore] Could not read the event journal for ${runId}:`, err);
      return [];
    }
  }

  /** Replace a run's journal atomically: a reader never sees a half journal. */
  private writeEventJournal(runId: string, events: readonly RunEvent[]): void {
    fs.mkdirSync(this.eventsDir, { recursive: true });
    const target = this.journalPath(runId);
    const temp = `${target}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
    let fd: number | null = null;
    try {
      fd = fs.openSync(temp, 'w');
      fs.writeFileSync(fd, events.map((event) => JSON.stringify(event)).join('\n') + '\n', 'utf-8');
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = null;
      fs.renameSync(temp, target);
    } catch (err) {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // already closed
        }
      }
      try {
        fs.rmSync(temp, { force: true });
      } catch {
        // A leaked temp file is harmless.
      }
      throw err;
    }
  }

  /**
   * Reconcile journals with the snapshot at startup.
   *
   * - A journal for a run the snapshot no longer lists is the only copy of
   *   those events: it is loaded so replay works.
   * - Events still carried by a legacy snapshot (or by a run whose journal
   *   write failed) are merged and written to the journal once.
   * - A run whose journal cannot be made complete stays in `eventsInSnapshot`,
   *   so the snapshot keeps carrying its events. Nothing is dropped.
   */
  private hydrateEventJournal(): void {
    let journalNames: string[] = [];
    try {
      journalNames = fs.readdirSync(this.eventsDir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.warn('[DurableStore] Could not list the event journals:', err);
      }
    }

    const journaledRuns = new Set<string>();
    for (const name of journalNames) {
      if (!name.endsWith('.ndjson')) continue;
      let runId: string;
      try {
        runId = decodeURIComponent(name.slice(0, -'.ndjson'.length));
      } catch {
        continue;
      }
      const journal = this.readEventJournal(runId);
      if (journal.length === 0) continue;
      journaledRuns.add(runId);
      this.data.events[runId] = mergeRunEvents(this.data.events[runId] ?? [], journal);
    }

    for (const [runId, events] of Object.entries(this.data.events)) {
      if (!events || events.length === 0) continue;
      const journalLength = journaledRuns.has(runId) ? this.readEventJournal(runId).length : 0;
      if (journalLength >= events.length) continue;
      try {
        this.writeEventJournal(runId, events);
        // The journal now has every event; the next snapshot can omit them.
        this.dirty = true;
      } catch (err) {
        this.eventsInSnapshot.add(runId);
        console.warn(`[DurableStore] Event journal migration failed for ${runId}; its events stay in the snapshot:`, err);
      }
    }
  }

  private appendEventJournal(event: RunEvent): void {
    const pending = this.pendingJournalEvents.get(event.runId) ?? [];
    pending.push(event);
    this.pendingJournalEvents.set(event.runId, pending);
  }

  /**
   * Write buffered events once per run. Called before every snapshot write, so
   * the journal and the snapshot share one durability point: whatever the
   * snapshot claims to contain has already been appended here.
   *
   * A failed append is not lossy: the run is added to `eventsInSnapshot`, so
   * the snapshot being written right after this call still carries its events,
   * and the next boot merges them back into the journal.
   */
  private flushPendingJournalSync(): void {
    if (this.pendingJournalEvents.size === 0) {
      this.journalDirty = false;
      return;
    }
    try {
      fs.mkdirSync(this.eventsDir, { recursive: true });
    } catch (err) {
      for (const runId of this.pendingJournalEvents.keys()) this.eventsInSnapshot.add(runId);
      this.dirty = true;
      console.error('[DurableStore] Event journal directory is unavailable; events stay in the snapshot:', err);
      this.pendingJournalEvents.clear();
      this.journalDirty = false;
      return;
    }

    for (const [runId, events] of this.pendingJournalEvents) {
      const buffer = events.map((event) => JSON.stringify(event)).join('\n') + '\n';
      let fd: number | null = null;
      try {
        fd = fs.openSync(this.journalPath(runId), 'a');
        fs.writeFileSync(fd, buffer, 'utf-8');
        // Match the snapshot's durability: a flush that survives the process
        // should also survive the machine.
        fs.fsyncSync(fd);
        fs.closeSync(fd);
        fd = null;
      } catch (err) {
        if (fd !== null) {
          try {
            fs.closeSync(fd);
          } catch {
            // already closed
          }
        }
        this.eventsInSnapshot.add(runId);
        this.dirty = true;
        console.error('[DurableStore] Event journal append failed; the events stay in the snapshot:', err);
      }
    }
    this.pendingJournalEvents.clear();
    this.journalDirty = false;
  }

  /**
   * The snapshot no longer carries the event log. That log is what made a save
   * cost grow with a run's whole history (RUN-8); it now lives in the journal,
   * and only a run whose journal is incomplete is still serialised here.
   */
  private serializeSnapshot(): string {
    const events: Record<string, RunEvent[]> = {};
    for (const runId of this.eventsInSnapshot) {
      const list = this.data.events[runId];
      if (list && list.length > 0) events[runId] = list;
    }
    return JSON.stringify({ ...this.data, events });
  }

  private tempPath(): string {
    return `${this.filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  }

  private removeTemp(tempPath: string): void {
    try {
      fs.rmSync(tempPath, { force: true });
    } catch {
      // A leaked temp file is harmless; failing to remove it must not fail the write.
    }
  }

  protected writeTempSync(serialized: string): string {
    const tempPath = this.tempPath();
    let fd: number | null = null;
    try {
      fd = fs.openSync(tempPath, 'w');
      fs.writeFileSync(fd, serialized, 'utf-8');
      // A rename is atomic, but without fsync the renamed file can be empty
      // after a crash even though it has a name.
      fs.fsyncSync(fd);
      return tempPath;
    } catch (err) {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore
        }
      }
      this.removeTemp(tempPath);
      throw err;
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // already closed
        }
      }
    }
  }

  protected async writeTemp(serialized: string): Promise<string> {
    const tempPath = this.tempPath();
    let handle: FileHandle | null = null;
    try {
      handle = await fs.promises.open(tempPath, 'w');
      await handle.writeFile(serialized, 'utf-8');
      await handle.sync();
      await handle.close();
      handle = null;
      return tempPath;
    } catch (err) {
      if (handle) {
        try {
          await handle.close();
        } catch {
          // ignore
        }
      }
      this.removeTemp(tempPath);
      throw err;
    }
  }

  /** Publish `tempPath` as the primary snapshot, keeping the old one as `.bak`. */
  private promote(tempPath: string): void {
    try {
      if (fs.existsSync(this.filePath)) fs.renameSync(this.filePath, this.backupPath);
    } catch (err) {
      console.warn('[DurableStore] Could not rotate the previous snapshot:', err);
    }
    fs.renameSync(tempPath, this.filePath);
    this.snapshotExists = true;
  }

  private async promoteAsync(tempPath: string): Promise<void> {
    try {
      await fs.promises.rename(this.filePath, this.backupPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.warn('[DurableStore] Could not rotate the previous snapshot:', err);
      }
    }
    await fs.promises.rename(tempPath, this.filePath);
    this.snapshotExists = true;
  }

  public flushSync(): void {
    // Journal first so any failed append flips `dirty` and falls back into this snapshot.
    this.flushPendingJournalSync();
    if (!this.dirty && !this.saveTimeout) return;

    // An async writer already owns publication. Writing the primary
    // concurrently would let that older snapshot land last and roll the store
    // back; mark dirty so the writer's next pass publishes the newer state.
    if (this.writeInFlight) {
      if (this.dirty) this.dirty = true;
      return;
    }

    if (this.saveTimeout) {
      clearTimeout(this.saveTimeout);
      this.saveTimeout = null;
    }
    if (!this.dirty) return;
    this.dirty = false;
    try {
      const tempPath = this.writeTempSync(this.serializeSnapshot());
      this.promote(tempPath);
      this.retryDelayMs = SAVE_DEBOUNCE_MS;
    } catch (err) {
      this.dirty = true;
      console.error('[DurableStore] Error flushing store synchronously:', err);
    }
  }

  /** Force a flush and wait for it. Used by tests, graceful shutdown, and Swarm commit boundaries. */
  public async flush(): Promise<void> {
    if (this.saveTimeout) {
      clearTimeout(this.saveTimeout);
      this.saveTimeout = null;
    }
    // One transient write failure must not lose the update: retry once
    // after a short pause, then fail loudly instead of claiming durability.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await this.flushAsync();
      if (!this.dirty && !this.journalDirty) return;
      if (attempt === 0) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }
    throw new Error('DurableStore flush did not persist: snapshot is still dirty');
  }

  private async flushAsync(): Promise<void> {
    if (this.writeInFlight) return this.writeInFlight;
    this.flushPendingJournalSync();
    if (!this.dirty && !this.journalDirty) return;
    this.writeInFlight = (async () => {
      try {
        while (this.dirty || this.journalDirty) {
          if (this.journalDirty) this.flushPendingJournalSync();
          if (!this.dirty) break;
          this.dirty = false;
          const serialized = this.serializeSnapshot();
          let tempPath: string | null = null;
          try {
            tempPath = await this.writeTemp(serialized);
            await this.promoteAsync(tempPath);
            tempPath = null;
            this.retryDelayMs = SAVE_DEBOUNCE_MS;
          } finally {
            if (tempPath) this.removeTemp(tempPath);
          }
        }
      } catch (err) {
        this.dirty = true;
        this.retryDelayMs = Math.min(this.retryDelayMs * 2, MAX_RETRY_DELAY_MS);
        console.error('[DurableStore] Error flushing store asynchronously:', err);
      } finally {
        this.writeInFlight = null;
        if ((this.dirty || this.journalDirty) && !this.saveTimeout && !this.closed) this.scheduleSave(this.dirty);
      }
    })();
    return this.writeInFlight;
  }

  private scheduleSave(snapshotDirty = true): void {
    if (snapshotDirty) {
      this.dirty = true;
    } else {
      this.journalDirty = true;
      // Ensure an initial empty snapshot exists before journal-only runs skip snapshot writes.
      if (!this.snapshotExists) this.dirty = true;
    }
    if (this.closed || this.saveTimeout) return;
    this.saveTimeout = setTimeout(() => {
      this.saveTimeout = null;
      void this.flushAsync();
    }, this.retryDelayMs);
    this.saveTimeout.unref?.();
  }

  /** Flush, then stop the process exit hooks from touching this store again. */
  public dispose(): void {
    this.flushSync();
    liveStores.delete(this);
    this.closed = true;
  }

  /** Stop accepting new writes, drain the in-flight snapshot and flush. */
  public async close(): Promise<void> {
    this.closed = true;
    if (this.saveTimeout) {
      clearTimeout(this.saveTimeout);
      this.saveTimeout = null;
    }
    if (this.writeInFlight) {
      try {
        await this.writeInFlight;
      } catch {
        // flushAsync handles and records its own errors.
      }
    }
    this.flushSync();
  }

  // ─── Runs ──────────────────────────────────────────────────────────

  private sanitizeConfig(config: DurableRun['config']): DurableRun['config'] {
    if (!config) return config;
    const sanitized = { ...config };
    delete (sanitized as Record<string, unknown>).credentials;
    delete (sanitized as Record<string, unknown>).apiKey;
    return sanitized;
  }

  public putRun(run: DurableRun): void {
    const sanitizedRun: DurableRun = {
      ...run,
      config: this.sanitizeConfig(run.config),
      updatedAt: Date.now(),
    };
    this.data.runs[run.id] = sanitizedRun;
    this.indexRun(sanitizedRun);
    this.scheduleSave();
  }

  public getRun(runId: string, userId?: string): DurableRun | null {
    const r = this.data.runs[runId];
    if (!r) return null;
    if (userId && r.userId !== userId) return null;
    return r;
  }

  public listRuns(filters?: {
    userId?: string;
    conversationId?: string;
    status?: RunStatus | RunStatus[];
    limit?: number;
  }): DurableRun[] {
    let list: DurableRun[];
    if (filters?.conversationId) {
      const ids = this.runsByConversation.get(filters.conversationId);
      list = ids ? Array.from(ids, (id) => this.data.runs[id]).filter((r): r is DurableRun => Boolean(r)) : [];
    } else if (filters?.userId) {
      const ids = this.runsByUser.get(filters.userId);
      list = ids ? Array.from(ids, (id) => this.data.runs[id]).filter((r): r is DurableRun => Boolean(r)) : [];
    } else {
      list = Object.values(this.data.runs);
    }
    if (filters?.userId && filters?.conversationId) {
      list = list.filter((r) => r.userId === filters.userId);
    }
    if (filters?.status) {
      const statusSet = new Set(Array.isArray(filters.status) ? filters.status : [filters.status]);
      list = list.filter((r) => statusSet.has(r.status));
    }
    list.sort((a, b) => b.createdAt - a.createdAt);
    if (typeof filters?.limit === 'number' && filters.limit >= 0) {
      list = list.slice(0, filters.limit);
    }
    return list;
  }

  public updateRun(
    runId: string,
    updates: Partial<DurableRun>,
    expectedVersion?: number,
  ): DurableRun | null {
    const r = this.data.runs[runId];
    if (!r) return null;
    if (expectedVersion !== undefined && r.version !== expectedVersion) {
      return null;
    }
    const nextVersion = r.version + 1;
    const updated: DurableRun = {
      ...r,
      ...updates,
      ...(updates.config !== undefined ? { config: this.sanitizeConfig(updates.config) } : {}),
      version: nextVersion,
      updatedAt: Date.now(),
    };
    this.data.runs[runId] = updated;
    if (updates.userId !== undefined || updates.conversationId !== undefined) {
      this.indexRun(updated);
    }
    this.scheduleSave();
    return updated;
  }

  // Events

  public appendEvent(event: RunEvent): number {
    const list = this.data.events[event.runId] || [];
    const last = list.length > 0 ? list[list.length - 1] : null;
    const nextSequence = last ? last.sequence + 1 : 1;

    // Sanitize event payload to ensure no API keys or credentials can ever be leaked
    let sanitizedPayload = event.payload;
    if (event.payload && typeof event.payload === 'object') {
      const p = { ...event.payload } as Record<string, unknown>;
      if (p.config && typeof p.config === 'object') {
        const c = { ...(p.config as Record<string, unknown>) };
        delete c.credentials;
        delete c.apiKey;
        p.config = c;
      }
      delete p.credentials;
      delete p.apiKey;
      sanitizedPayload = p as typeof event.payload;
    }

    const item: RunEvent = {
      ...event,
      payload: sanitizedPayload,
      sequence: nextSequence,
      createdAt: event.createdAt || Date.now(),
    };
    list.push(item);
    this.data.events[event.runId] = list;
    this.appendEventJournal(item);
    // Journal-only appends skip full snapshot rewrites once the primary snapshot file exists.
    this.scheduleSave(this.eventsInSnapshot.has(event.runId));
    return nextSequence;
  }

  public getEvents(runId: string, sinceSequence = 0): RunEvent[] {
    const list = this.data.events[runId];
    if (!list || list.length === 0) return [];
    if (sinceSequence <= 0) return list;
    // Sequences are appended monotonically, so the replay start is a binary
    // search instead of a full scan on every reconnect.
    let low = 0;
    let high = list.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (list[mid].sequence <= sinceSequence) low = mid + 1;
      else high = mid;
    }
    return low === 0 ? list : list.slice(low);
  }

  // ─── Agent task state (Agent Mode) ─────────────────────────────────

  public putAgentTaskState(state: AgentTaskState): void {
    this.data.agentTasks[state.id] = state;
    this.scheduleSave();
  }

  public getAgentTaskState(id: string): AgentTaskState | null {
    return this.data.agentTasks[id] ?? null;
  }

  /**
   * Persist the run's resume point.
   *
   * One entry per run: a checkpoint is a pointer to where work stopped, not an
   * event log, so per-turn entries would only churn the snapshot for no
   * benefit.
   */
  public putRunCheckpoint(checkpoint: RunCheckpoint): void {
    this.data.runCheckpoints[checkpoint.runId] = checkpoint;
    const ids = Object.keys(this.data.runCheckpoints);
    const overflow = ids.length - MAX_RUN_CHECKPOINTS;
    if (overflow > 0) {
      for (const id of ids.slice(0, overflow)) delete this.data.runCheckpoints[id];
    }
    this.scheduleSave();
  }

  public getRunCheckpoint(runId: string): RunCheckpoint | null {
    return this.data.runCheckpoints[runId] ?? null;
  }

  // ─── Execution contract snapshot (durable, secret-free) ────────────
  public putContractSnapshot(runId: string, snapshot: SerializedContract): void {
    const run = this.data.runs[runId];
    if (!run) return;
    run.contractSnapshot = snapshot;
    run.executionContract = snapshot;
    this.scheduleSave();
  }

  public getContractSnapshot(runId: string, userId?: string): SerializedContract | null {
    const run = this.data.runs[runId];
    if (!run) return null;
    if (userId && run.userId !== userId) return null;
    return run.contractSnapshot ?? run.executionContract ?? null;
  }

  public putExecutionContract(runId: string, snapshot: SerializedContract): void {
    this.putContractSnapshot(runId, snapshot);
  }

  public putEnvelopeSnapshot(runId: string, snapshot: SerializedEnvelope): void {
    const run = this.data.runs[runId];
    if (!run) return;
    run.executionEnvelopeSnapshot = snapshot;
    this.scheduleSave();
  }

  public getEnvelopeSnapshot(runId: string, userId?: string): SerializedEnvelope | null {
    const run = this.data.runs[runId];
    if (!run) return null;
    if (userId && run.userId !== userId) return null;
    return run.executionEnvelopeSnapshot ?? null;
  }

  // ─── Working set persistence (durable) ─────────────────────────────
  public getWorkingSet(scopeId: string): string | null {
    return this.data.workingSets?.[scopeId] ?? null;
  }

  public putWorkingSet(scopeId: string, value: string): void {
    if (!this.data.workingSets) this.data.workingSets = {};
    this.data.workingSets[scopeId] = value;
    this.scheduleSave();
  }

  public removeWorkingSet(scopeId: string): void {
    if (this.data.workingSets) delete this.data.workingSets[scopeId];
    this.scheduleSave();
  }

  public putCompactionCandidate(candidate: CompactionCandidate): void {
    if (!this.data.compactionCandidates) this.data.compactionCandidates = {};
    this.data.compactionCandidates[candidate.id] = structuredClone(candidate);
    const entries = Object.values(this.data.compactionCandidates);
    if (entries.length > MAX_COMPACTION_CANDIDATES) {
      entries
        .sort((a, b) => a.preparedAt - b.preparedAt)
        .slice(0, entries.length - MAX_COMPACTION_CANDIDATES)
        .forEach((entry) => delete this.data.compactionCandidates?.[entry.id]);
    }
    this.scheduleSave();
  }

  public listCompactionCandidates(sessionId: string): CompactionCandidate[] {
    return Object.values(this.data.compactionCandidates ?? {})
      .filter((candidate) => candidate.state.sessionId === sessionId)
      .sort((a, b) => a.preparedAt - b.preparedAt)
      .map((candidate) => structuredClone(candidate));
  }

  public deleteCompactionCandidate(candidateId: string): void {
    if (this.data.compactionCandidates && candidateId in this.data.compactionCandidates) {
      delete this.data.compactionCandidates[candidateId];
      this.scheduleSave();
    }
  }

  public putContextArchiveEntry(entry: ArchivedContextEntry): void {
    if (!this.data.contextArchive) this.data.contextArchive = {};
    this.data.contextArchive[entry.id] = structuredClone(entry);
    this.pruneContextArchiveSession(entry.sessionId);
    this.scheduleSave();
  }

  public getContextArchiveEntry(entryId: string): ArchivedContextEntry | null {
    const entry = this.data.contextArchive?.[entryId];
    return entry ? structuredClone(entry) : null;
  }

  public listContextArchiveBySession(sessionId: string, limit?: number): ArchivedContextEntry[] {
    const list = Object.values(this.data.contextArchive ?? {})
      .filter((entry) => entry.sessionId === sessionId)
      .sort((a, b) => a.createdAt - b.createdAt);
    return (limit !== undefined ? list.slice(-limit) : list).map((entry) => structuredClone(entry));
  }

  public deleteContextArchiveEntry(entryId: string): void {
    if (this.data.contextArchive && entryId in this.data.contextArchive) {
      delete this.data.contextArchive[entryId];
      this.scheduleSave();
    }
  }

  public clearContextArchiveSession(sessionId: string): void {
    if (!this.data.contextArchive) return;
    let changed = false;
    for (const [id, entry] of Object.entries(this.data.contextArchive)) {
      if (entry.sessionId === sessionId) {
        delete this.data.contextArchive[id];
        changed = true;
      }
    }
    if (changed) this.scheduleSave();
  }

  private pruneContextArchiveSession(sessionId: string): void {
    if (!this.data.contextArchive) return;
    const entries = Object.values(this.data.contextArchive)
      .filter((entry) => entry.sessionId === sessionId)
      .sort((a, b) => a.createdAt - b.createdAt);
    let bytes = entries.reduce((sum, entry) => sum + entry.bytes, 0);
    let index = 0;
    while ((entries.length - index > MAX_ARCHIVE_ENTRIES_PER_SESSION || bytes > MAX_ARCHIVE_BYTES_PER_SESSION) && index < entries.length) {
      const victim = entries[index];
      bytes -= victim.bytes;
      delete this.data.contextArchive[victim.id];
      index += 1;
    }
  }

  public getExecutionContract(runId: string, userId?: string): SerializedContract | null {
    return this.getContractSnapshot(runId, userId);
  }

  public putSwarmCheckpoint(checkpoint: SwarmCheckpoint): void {
    this.data.swarmCheckpoints[String(checkpoint.runId)] = checkpoint;
    const overflow = Object.keys(this.data.swarmCheckpoints).length - MAX_RUN_CHECKPOINTS;
    if (overflow > 0) {
      for (const id of Object.keys(this.data.swarmCheckpoints).slice(0, overflow)) {
        delete this.data.swarmCheckpoints[id];
      }
    }
    this.scheduleSave();
  }

  public getSwarmCheckpoint(runId: string, userId?: string): SwarmCheckpoint | null {
    const checkpoint = this.data.swarmCheckpoints[runId];
    if (!checkpoint) return null;
    if (userId && checkpoint.ownerUserId !== userId) return null;
    return checkpoint;
  }

  public clearSwarmCheckpoint(runId: string): void {
    if (!this.data.swarmCheckpoints[runId]) return;
    delete this.data.swarmCheckpoints[runId];
    this.scheduleSave();
  }

  // ─── Tasks ─────────────────────────────────────────────────────────

  public putTask(task: DurableTask): void {
    this.data.tasks[task.id] = { ...task };
    this.indexAdd(this.tasksByRun, task.runId, task.id);
    this.scheduleSave();
  }

  public getTask(taskId: string): DurableTask | null {
    return this.data.tasks[taskId] || null;
  }

  public listTasksByRun(runId: string): DurableTask[] {
    const ids = this.tasksByRun.get(runId);
    if (!ids) return [];
    const result: DurableTask[] = [];
    for (const id of ids) {
      const task = this.data.tasks[id];
      if (task && task.runId === runId) result.push(task);
    }
    return result;
  }

  public updateTask(taskId: string, updates: Partial<DurableTask>): DurableTask | null {
    const t = this.data.tasks[taskId];
    if (!t) return null;
    if (updates.status !== undefined && !canTransitionTask(t.status, updates.status)) {
      return t;
    }
    const updated: DurableTask = { ...t, ...updates };
    this.data.tasks[taskId] = updated;
    this.scheduleSave();
    return updated;
  }

  public claimNextTask(
    workerId: string,
    leaseDurationMs = 30_000,
  ): DurableTask | null {
    const now = Date.now();
    const eligible = Object.values(this.data.tasks).find((t) => {
      if (t.status === 'ready' || t.status === 'pending') return canTransitionTask(t.status, 'running');
      if (t.status === 'running' && t.leaseExpiresAt && t.leaseExpiresAt < now) {
        return true; // Lease expired, can reclaim
      }
      return false;
    });

    if (!eligible) return null;

    if (!canTransitionTask(eligible.status, 'running')) return null;
    eligible.status = 'running';
    eligible.workerId = workerId;
    eligible.leaseExpiresAt = now + leaseDurationMs;
    eligible.startedAt = eligible.startedAt || now;
    eligible.attempt += 1;

    this.data.tasks[eligible.id] = eligible;
    this.scheduleSave();
    return eligible;
  }

  // ─── Conversations & Messages ──────────────────────────────────────

  public putConversation(conv: Conversation): void {
    this.data.conversations[conv.id] = conv;
    this.scheduleSave();
  }

  public getConversation(id: string): Conversation | null {
    return this.data.conversations[id] || null;
  }

  /**
   * Bind a conversation's server-side data (messages, sandbox files) to a user.
   * Returns false when another user already owns it, so callers can fail closed.
   */
  public claimConversation(conversationId: string, userId: string): boolean {
    if (!this.data.conversationOwners) this.data.conversationOwners = {};
    const owner = this.data.conversationOwners[conversationId];
    if (owner) return owner === userId;
    this.data.conversationOwners[conversationId] = userId;
    this.scheduleSave();
    return true;
  }

  public isConversationOwner(conversationId: string, userId: string): boolean {
    return this.data.conversationOwners?.[conversationId] === userId;
  }

  public listConversations(userId?: string): Conversation[] {
    let list = Object.values(this.data.conversations);
    if (userId) {
      list = list.filter((c) => (c as { userId?: string }).userId === userId || (!(c as { userId?: string }).userId && userId === 'default-user'));
    }
    return list.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  public putMessage(msg: MessageNode): void {
    this.data.messages[msg.id] = msg;
    if (!msg._deleted) {
      this.indexAdd(this.messagesByConversation, msg.conversationId, msg.id);
    } else {
      this.messagesByConversation.get(msg.conversationId)?.delete(msg.id);
    }
    this.scheduleSave();
  }

  // ─── Research runs (durable server execution) ──────────────────────

  public putResearchRun(state: ResearchRunState): void {
    this.data.researchRuns[state.runId] = state;
    this.scheduleSave();
  }

  public getResearchRun(runId: string): ResearchRunState | null {
    return this.data.researchRuns[runId] ?? null;
  }

  public listResearchRuns(filter: { conversationId?: string } = {}): ResearchRunState[] {
    return Object.values(this.data.researchRuns)
      .filter((state) => !filter.conversationId || state.conversationId === filter.conversationId)
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  public putResearchProject(project: ResearchProject): void {
    this.data.researchProjects[project.projectId] = project;
    this.scheduleSave();
  }

  public getResearchProject(projectId: string): ResearchProject | null {
    return this.data.researchProjects[projectId] ?? null;
  }

  public listResearchProjects(userId?: string): ResearchProject[] {
    return Object.values(this.data.researchProjects)
      .filter((p) => !userId || p.userId === userId)
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  public putMessages(msgs: MessageNode[]): void {
    for (const m of msgs) {
      this.data.messages[m.id] = m;
      if (!m._deleted) {
        this.indexAdd(this.messagesByConversation, m.conversationId, m.id);
      } else {
        this.messagesByConversation.get(m.conversationId)?.delete(m.id);
      }
    }
    this.scheduleSave();
  }

  public getMessage(id: string): MessageNode | null {
    return this.data.messages[id] || null;
  }

  public getMessagesByConversation(conversationId: string): MessageNode[] {
    const ids = this.messagesByConversation.get(conversationId);
    if (!ids) return [];
    const result: MessageNode[] = [];
    for (const id of ids) {
      const m = this.data.messages[id];
      if (m && m.conversationId === conversationId && !m._deleted) result.push(m);
    }
    return result.sort((a, b) => a.timestamp - b.timestamp);
  }

  public putArtifact(art: DurableArtifact): void {
    this.data.artifacts[art.id] = art;
    if (art.runId) this.indexAdd(this.artifactsByRun, art.runId, art.id);
    if (art.conversationId) this.indexAdd(this.artifactsByConversation, art.conversationId, art.id);
    this.scheduleSave();
  }

  public getArtifact(id: string): DurableArtifact | null {
    return this.data.artifacts[id] || null;
  }

  public listArtifacts(runId?: string, conversationId?: string): DurableArtifact[] {
    if (runId) {
      const ids = this.artifactsByRun.get(runId);
      if (!ids) return [];
      const result: DurableArtifact[] = [];
      for (const id of ids) {
        const a = this.data.artifacts[id];
        if (a && a.runId === runId && (!conversationId || a.conversationId === conversationId)) {
          result.push(a);
        }
      }
      return result;
    }
    if (conversationId) {
      const ids = this.artifactsByConversation.get(conversationId);
      if (!ids) return [];
      const result: DurableArtifact[] = [];
      for (const id of ids) {
        const a = this.data.artifacts[id];
        if (a && a.conversationId === conversationId) result.push(a);
      }
      return result;
    }
    return Object.values(this.data.artifacts);
  }

  public putBlackboardEntry(runId: string, entry: BlackboardEntry): void {
    const key = `${runId}:${entry.key}`;
    this.data.blackboard[key] = entry;
    this.indexAdd(this.blackboardByRun, runId, key);
    this.scheduleSave();
  }

  public getBlackboardEntries(runId: string): BlackboardEntry[] {
    const keys = this.blackboardByRun.get(runId);
    if (!keys) return [];
    const result: BlackboardEntry[] = [];
    for (const key of keys) {
      const entry = this.data.blackboard[key];
      if (entry) result.push(entry);
    }
    return result;
  }

  public putAgentMessage(msg: AgentMessage): void {
    this.data.agentMessages[msg.id] = msg;
    this.indexAdd(this.agentMessagesByRun, msg.runId, msg.id);
    this.scheduleSave();
  }

  public getAgentMessages(runId: string): AgentMessage[] {
    const ids = this.agentMessagesByRun.get(runId);
    if (!ids) return [];
    const result: AgentMessage[] = [];
    for (const id of ids) {
      const m = this.data.agentMessages[id];
      if (m && m.runId === runId) result.push(m);
    }
    return result.sort((a, b) => a.timestamp - b.timestamp);
  }

  public putMemoryRecord(rec: MemoryRecord): void {
    this.data.memoryRecords[rec.id] = rec;
    this.scheduleSave();
  }

  public getMemoryRecords(runId?: string): MemoryRecord[] {
    let list = Object.values(this.data.memoryRecords);
    if (runId) list = list.filter((r) => r.runId === runId);
    return list;
  }

  public deleteMemoryRecord(id: string): void {
    if (!(id in this.data.memoryRecords)) return;
    delete this.data.memoryRecords[id];
    this.scheduleSave();
  }

  public getPalimpsestState(userId: string): PalimpsestState | undefined {
    // Clone on read: the snapshot repository mutates its draft in place, and a
    // failed transaction must not leave a half-applied state in the store.
    const state = this.data.palimpsestStates?.[userId]?.state;
    return state ? structuredClone(state) : undefined;
  }

  public peekPalimpsestState(userId: string): PalimpsestState | undefined {
    // Read-only reference for callers that do not mutate state.
    return this.data.palimpsestStates?.[userId]?.state;
  }

  public putPalimpsestState(userId: string, state: PalimpsestState): void {
    if (!this.data.palimpsestStates) this.data.palimpsestStates = {};
    this.data.palimpsestStates[userId] = { userId, state, updatedAt: Date.now() };
    this.scheduleSave();
  }

  // ─── Credentials (Per Tenant / User) ────────────────────────────────

  public putUserCredentials(userId: string, providerId: string, encryptedKey: string): void {
    if (!this.data.credentials[userId]) {
      this.data.credentials[userId] = {};
    }
    this.data.credentials[userId][providerId] = encryptedKey;
    this.scheduleSave();
  }

  public getUserCredentials(userId: string): Record<string, string> {
    return this.data.credentials[userId] || {};
  }

  public listUserCredentials(): Array<{ userId: string; providerId: string; ciphertext: string }> {
    const result: Array<{ userId: string; providerId: string; ciphertext: string }> = [];
    for (const [userId, providers] of Object.entries(this.data.credentials || {})) {
      for (const [providerId, ciphertext] of Object.entries(providers || {})) {
        if (typeof ciphertext === 'string') {
          result.push({ userId, providerId, ciphertext });
        }
      }
    }
    return result;
  }

  public deleteUserCredentials(userId: string, providerId: string): void {
    if (this.data.credentials[userId]) {
      delete this.data.credentials[userId][providerId];
      this.scheduleSave();
    }
  }

  // ─── Custom Skills ──────────────────────────────────────────────────

  public listCustomSkills(userId?: string): CustomSkill[] {
    const list = Object.values(this.data.customSkills || {});
    if (userId) {
      return list.filter((s) => !s.userId || s.userId === userId);
    }
    return list;
  }

  public getCustomSkill(id: string): CustomSkill | null {
    return this.data.customSkills?.[id] || null;
  }

  public putCustomSkill(skill: CustomSkill): void {
    if (!this.data.customSkills) this.data.customSkills = {};
    this.data.customSkills[skill.id] = skill;
    this.scheduleSave();
  }

  public deleteCustomSkill(id: string): boolean {
    if (!this.data.customSkills?.[id]) return false;
    delete this.data.customSkills[id];
    this.scheduleSave();
    return true;
  }

  public setCustomSkillEnabled(id: string, enabled: boolean): CustomSkill | null {
    const skill = this.data.customSkills?.[id];
    if (!skill) return null;
    skill.enabled = enabled;
    skill.updatedAt = Date.now();
    this.scheduleSave();
    return skill;
  }

  // ─── Built-in plugin enablement overlays ───────────────────────────

  public getBuiltinPluginState(userId?: string): BuiltinEnablementState {
    const key = userId?.trim() || 'default-user';
    if (!this.data.builtinPluginStates) this.data.builtinPluginStates = {};
    const stored = this.data.builtinPluginStates[key];
    return stored ? parseBuiltinEnablementState(stored) : createEmptyBuiltinEnablementState();
  }

  public setBuiltinPackageEnabled(
    userId: string,
    packageId: string,
    enabled: boolean,
  ): BuiltinEnablementState {
    const key = userId?.trim() || 'default-user';
    if (!this.data.builtinPluginStates) this.data.builtinPluginStates = {};
    const current = this.getBuiltinPluginState(key);
    const next = setBuiltinPackageEnabledInState(current, packageId, enabled);
    this.data.builtinPluginStates[key] = next;
    this.scheduleSave();
    return next;
  }

  public setBuiltinSkillEnabled(
    userId: string,
    skillId: string,
    enabled: boolean,
  ): BuiltinEnablementState {
    const key = userId?.trim() || 'default-user';
    if (!this.data.builtinPluginStates) this.data.builtinPluginStates = {};
    const current = this.getBuiltinPluginState(key);
    const next = setBuiltinSkillEnabledInState(current, skillId, enabled);
    this.data.builtinPluginStates[key] = next;
    this.scheduleSave();
    return next;
  }

  /** Replace a user's overlay with a merged state (used by browser/server sync). */
  public putBuiltinPluginState(userId: string, state: BuiltinEnablementState): BuiltinEnablementState {
    const key = userId?.trim() || 'default-user';
    if (!this.data.builtinPluginStates) this.data.builtinPluginStates = {};
    const parsed = parseBuiltinEnablementState(state);
    this.data.builtinPluginStates[key] = parsed;
    this.scheduleSave();
    return parsed;
  }

  // ─── Intelligence OS records ──────────────────────────────────────
  //
  // The domain package owns its records and its schema. This store only keeps
  // them durable with the rest of the server data, so one snapshot covers runs,
  // conversations and missions. Collection and record ids are validated because
  // both become object keys.

  private intelligenceBucket(collection: string): Record<string, unknown> {
    if (!/^[a-z][a-z0-9_]{0,40}$/.test(collection)) {
      throw new Error(`invalid intelligence collection: ${collection}`);
    }
    if (!this.data.intelligence) this.data.intelligence = {};
    let bucket = this.data.intelligence[collection];
    if (!bucket) {
      bucket = Object.create(null) as Record<string, unknown>;
      this.data.intelligence[collection] = bucket;
    }
    return bucket;
  }

  private assertRecordId(id: string): void {
    if (!id.trim() || id === '__proto__' || id === 'constructor' || id === 'prototype') {
      throw new Error(`invalid intelligence record id: ${id}`);
    }
  }

  public putIntelligenceRecord(collection: string, id: string, value: unknown): void {
    this.assertRecordId(id);
    this.intelligenceBucket(collection)[id] = value;
    this.scheduleSave();
  }

  public getIntelligenceRecord<T>(collection: string, id: string): T | null {
    const bucket = this.data.intelligence?.[collection];
    if (!bucket || !Object.prototype.hasOwnProperty.call(bucket, id)) return null;
    return bucket[id] as T;
  }

  public listIntelligenceRecords<T>(collection: string): T[] {
    return this.entriesIntelligenceRecords<T>(collection).map(([, value]) => value);
  }

  public entriesIntelligenceRecords<T>(collection: string): Array<[string, T]> {
    const bucket = this.data.intelligence?.[collection];
    return bucket ? (Object.entries(bucket) as Array<[string, T]>) : [];
  }

  public removeIntelligenceRecord(collection: string, id: string): void {
    const bucket = this.data.intelligence?.[collection];
    if (!bucket || !Object.prototype.hasOwnProperty.call(bucket, id)) return;
    delete bucket[id];
    this.scheduleSave();
  }

  /** Drop every record in one collection; used by an explicit snapshot restore. */
  public clearIntelligenceCollection(collection: string): void {
    if (!this.data.intelligence?.[collection]) return;
    delete this.data.intelligence[collection];
    this.scheduleSave();
  }

  // ─── Global Memory & Learning Capability ───────────────────────────

  public getMemoryCapability(userId: string): UserMemoryCapability {
    const entry = this.data.memoryCapabilities?.[userId];
    if (!entry || typeof entry.enabled !== 'boolean') {
      return { enabled: true, updatedAt: 0 };
    }
    return { enabled: entry.enabled, updatedAt: entry.updatedAt };
  }

  public putMemoryCapability(userId: string, enabled: boolean): UserMemoryCapability {
    if (!this.data.memoryCapabilities) this.data.memoryCapabilities = {};
    const next: UserMemoryCapability = { enabled: Boolean(enabled), updatedAt: Date.now() };
    this.data.memoryCapabilities[userId] = next;
    this.scheduleSave();
    return { ...next };
  }

  // ─── Personalized News Preferences ─────────────────────────────────

  public getNewsPreferences(userId: string): UserNewsPreferences {
    const entry = this.data.newsPreferences?.[userId];
    return entry
      ? {
          topics: [...entry.topics],
          customInterests: [...entry.customInterests],
          updatedAt: entry.updatedAt,
        }
      : { topics: [], customInterests: [], updatedAt: 0 };
  }

  public putNewsPreferences(
    userId: string,
    prefs: { topics?: string[]; customInterests?: string[] },
  ): UserNewsPreferences {
    if (!this.data.newsPreferences) this.data.newsPreferences = {};
    const existing = this.getNewsPreferences(userId);
    const normalizeList = (list: string[] | undefined, fallback: string[]) => {
      if (!list) return fallback;
      const seen = new Set<string>();
      const cleaned: string[] = [];
      for (const item of list) {
        const trimmed = String(item).trim().slice(0, 48);
        if (!trimmed) continue;
        const key = trimmed.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        cleaned.push(trimmed);
        if (cleaned.length >= 16) break;
      }
      return cleaned;
    };
    const next: UserNewsPreferences = {
      topics: normalizeList(prefs.topics, existing.topics),
      customInterests: normalizeList(prefs.customInterests, existing.customInterests),
      updatedAt: Date.now(),
    };
    this.data.newsPreferences[userId] = next;
    this.scheduleSave();
    return {
      topics: [...next.topics],
      customInterests: [...next.customInterests],
      updatedAt: next.updatedAt,
    };
  }
}


export const durableStore = new DurableStore();
