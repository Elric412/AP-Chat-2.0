import { openDB, type IDBPDatabase } from 'idb';
import { DB_NAME, DB_VERSION, type ByokChatDB } from './schema';

let dbInstance: IDBPDatabase<ByokChatDB> | null = null;
let dbCorrupted = false;
let isInMemoryFallback = false;

// ─── In-Memory Fallback Implementation for environments without IndexedDB ───
const inMemoryStores = new Map<string, Map<string, unknown>>();

function getStoreMap(name: string): Map<string, unknown> {
  if (!inMemoryStores.has(name)) {
    inMemoryStores.set(name, new Map<string, unknown>());
  }
  return inMemoryStores.get(name)!;
}

/** One mock object store: the subset of the IDB API this app uses. */
function createInMemoryStore(storeName: string) {
  const store = getStoreMap(storeName);
  return {
    async put(value: unknown, key?: unknown) {
      const valObj = (value && typeof value === 'object') ? (value as Record<string, unknown>) : null;
      const itemKey = key ?? valObj?.id ?? valObj?.spanId ?? valObj?.fingerprint ?? valObj?.key ?? String(Math.random());
      const strKey = typeof itemKey === 'object' ? JSON.stringify(itemKey) : String(itemKey);
      store.set(strKey, value);
      return itemKey;
    },
    async get(key: unknown) {
      const strKey = typeof key === 'object' ? JSON.stringify(key) : String(key);
      return store.get(strKey);
    },
    async getAll() {
      return Array.from(store.values());
    },
    async delete(key: unknown) {
      const strKey = typeof key === 'object' ? JSON.stringify(key) : String(key);
      store.delete(strKey);
    },
    async clear() {
      store.clear();
    },
  };
}

function createInMemoryDB(): IDBPDatabase<ByokChatDB> {
  const mockDB = {
    async get(storeName: string, key: unknown) {
      const store = getStoreMap(storeName);
      const strKey = typeof key === 'object' ? JSON.stringify(key) : String(key);
      return store.get(strKey);
    },
    async getAll(storeName: string) {
      const store = getStoreMap(storeName);
      return Array.from(store.values());
    },
    async getAllFromIndex(storeName: string, indexName: string, query?: unknown) {
      const store = getStoreMap(storeName);
      const all = Array.from(store.values());
      if (query === undefined) return all;

      // Extract target property from index name if standard
      const field = indexName.replace(/^by-/, '');
      return all.filter((item: unknown) => {
        if (!item || typeof item !== 'object') return false;
        const obj = item as Record<string, unknown>;
        // A real index omits records whose key path is missing; returning them
        // here made `by-*` lookups leak every unrelated record.
        return field in obj && obj[field] === query;
      });
    },
    async put(storeName: string, value: unknown, key?: unknown) {
      const store = getStoreMap(storeName);
      const valObj = (value && typeof value === 'object') ? (value as Record<string, unknown>) : null;
      const itemKey = key ?? valObj?.id ?? valObj?.spanId ?? valObj?.fingerprint ?? valObj?.key ?? (Array.isArray(value) ? JSON.stringify(value) : String(Math.random()));
      const strKey = typeof itemKey === 'object' ? JSON.stringify(itemKey) : String(itemKey);
      store.set(strKey, value);
      return itemKey;
    },
    async delete(storeName: string, key: unknown) {
      const store = getStoreMap(storeName);
      const strKey = typeof key === 'object' ? JSON.stringify(key) : String(key);
      store.delete(strKey);
    },
    async clear(storeName: string) {
      const store = getStoreMap(storeName);
      store.clear();
    },
    async count(storeName: string) {
      const store = getStoreMap(storeName);
      return store.size;
    },
    transaction(storeName: string | string[], _mode?: unknown) {
      const names = Array.isArray(storeName) ? storeName : [storeName];
      return {
        store: createInMemoryStore(names[0]),
        // Rekey/purge paths address stores through objectStore(name), exactly
        // as the real idb transaction does.
        objectStore: (name: string) => createInMemoryStore(name),
        done: Promise.resolve(),
      };
    },
    close() {
      // noop
    },
  } as unknown as IDBPDatabase<ByokChatDB>;

  return mockDB;
}

export async function getDB(): Promise<IDBPDatabase<ByokChatDB>> {
  if (dbInstance) return dbInstance;

  // If indexedDB is not available in environment, use in-memory store
  if (typeof window === 'undefined' || typeof indexedDB === 'undefined') {
    isInMemoryFallback = true;
    dbInstance = createInMemoryDB();
    return dbInstance;
  }

  try {
    dbInstance = await openDB<ByokChatDB>(DB_NAME, DB_VERSION, {
      upgrade(db) {
        // Conversations
        if (!db.objectStoreNames.contains('conversations')) {
          const convStore = db.createObjectStore('conversations', { keyPath: 'id' });
          convStore.createIndex('by-updatedAt', 'updatedAt');
          convStore.createIndex('by-isArchived', 'isArchived');
        }

        // Messages
        if (!db.objectStoreNames.contains('messages')) {
          const msgStore = db.createObjectStore('messages', { keyPath: 'id' });
          msgStore.createIndex('by-conversationId', 'conversationId');
          msgStore.createIndex('by-parentId', 'parentId');
          msgStore.createIndex('by-timestamp', 'timestamp');
        }

        // Attachments
        if (!db.objectStoreNames.contains('attachments')) {
          const attStore = db.createObjectStore('attachments', { keyPath: 'id' });
          attStore.createIndex('by-conversationId', 'conversationId');
        }

        // Encrypted Keys
        if (!db.objectStoreNames.contains('encrypted_keys')) {
          db.createObjectStore('encrypted_keys', { keyPath: 'providerId' });
        }

        // Vault Envelope
        if (!db.objectStoreNames.contains('vault_envelope')) {
          db.createObjectStore('vault_envelope');
        }

        // Presets
        if (!db.objectStoreNames.contains('presets')) {
          db.createObjectStore('presets', { keyPath: 'id' });
        }

        // Prompt Templates
        if (!db.objectStoreNames.contains('prompt_templates')) {
          const promptStore = db.createObjectStore('prompt_templates', { keyPath: 'id' });
          promptStore.createIndex('by-lastUsedAt', 'lastUsedAt');
        }

        // Artifacts
        if (!db.objectStoreNames.contains('artifacts')) {
          const artStore = db.createObjectStore('artifacts', { keyPath: 'id' });
          artStore.createIndex('by-conversationId', 'conversationId');
          artStore.createIndex('by-messageNodeId', 'messageNodeId');
        }

        // ─── Swarm (v2) — additive, idempotent ───────────────
        if (!db.objectStoreNames.contains('swarm_runs')) {
          const s = db.createObjectStore('swarm_runs', { keyPath: 'id' });
          s.createIndex('by-status', 'status');
          s.createIndex('by-createdAt', 'createdAt');
        }
        if (!db.objectStoreNames.contains('swarm_graphs')) {
          const s = db.createObjectStore('swarm_graphs', { keyPath: 'id' });
          s.createIndex('by-runId', 'runId');
        }
        if (!db.objectStoreNames.contains('blackboard_entries')) {
          const s = db.createObjectStore('blackboard_entries', { keyPath: ['runId', 'key'] });
          s.createIndex('by-runId', 'runId');
        }
        if (!db.objectStoreNames.contains('agent_messages')) {
          const s = db.createObjectStore('agent_messages', { keyPath: 'id' });
          s.createIndex('by-runId', 'runId');
          s.createIndex('by-timestamp', 'timestamp');
        }
        if (!db.objectStoreNames.contains('memory_records')) {
          const s = db.createObjectStore('memory_records', { keyPath: 'id' });
          s.createIndex('by-scope', 'scope');
          s.createIndex('by-runId', 'runId');
          s.createIndex('by-tags', 'tags', { multiEntry: true });
        }

        // ─── Session log (v3) — append-only ─────────────────
        if (!db.objectStoreNames.contains('session_events')) {
          const s = db.createObjectStore('session_events', { keyPath: 'id' });
          s.createIndex('by-sessionId', 'sessionId');
        }

        // ─── Tool output spill (v4) ────────────────────────
        if (!db.objectStoreNames.contains('tool_spills')) {
          db.createObjectStore('tool_spills', { keyPath: 'id' });
        }

        // ─── Deep research checkpoints (v5) ────────────────
        if (!db.objectStoreNames.contains('research_runs')) {
          const s = db.createObjectStore('research_runs', { keyPath: 'runId' });
          s.createIndex('by-updatedAt', 'updatedAt');
        }

        // ─── Unified research engine (v6) ─────────────────
        if (!db.objectStoreNames.contains('research_state')) {
          const s = db.createObjectStore('research_state', { keyPath: 'runId' });
          s.createIndex('by-updatedAt', 'updatedAt');
          s.createIndex('by-projectId', 'projectId');
          s.createIndex('by-conversationId', 'conversationId');
        }
        if (!db.objectStoreNames.contains('research_projects')) {
          const s = db.createObjectStore('research_projects', { keyPath: 'projectId' });
          s.createIndex('by-updatedAt', 'updatedAt');
        }

        // ─── Palimpsest memory engine (v7) ──────────────────
        if (!db.objectStoreNames.contains('palimpsest_state')) {
          db.createObjectStore('palimpsest_state', { keyPath: 'userId' });
        }

        // ─── Intelligent diagnostics (v8) ───────────────────
        if (!db.objectStoreNames.contains('diagnostic_records')) {
          const s = db.createObjectStore('diagnostic_records', { keyPath: 'id' });
          s.createIndex('by-traceId', 'traceId');
          s.createIndex('by-runId', 'runId');
          s.createIndex('by-level', 'level');
          s.createIndex('by-category', 'category');
          s.createIndex('by-fingerprint', 'fingerprint');
          s.createIndex('by-timestamp', 'timestamp');
        }
        if (!db.objectStoreNames.contains('diagnostic_spans')) {
          const s = db.createObjectStore('diagnostic_spans', { keyPath: 'spanId' });
          s.createIndex('by-traceId', 'traceId');
          s.createIndex('by-runId', 'runId');
          s.createIndex('by-parentSpanId', 'parentSpanId');
          s.createIndex('by-startTime', 'startTime');
        }
        if (!db.objectStoreNames.contains('diagnostic_incidents')) {
          const s = db.createObjectStore('diagnostic_incidents', { keyPath: 'fingerprint' });
          s.createIndex('by-status', 'status');
          s.createIndex('by-category', 'category');
          s.createIndex('by-lastSeenAt', 'lastSeenAt');
        }

        // ─── Task control plane (v9) ─────────────────────
        if (!db.objectStoreNames.contains('agent_task_states')) {
          const s = db.createObjectStore('agent_task_states', { keyPath: 'id' });
          s.createIndex('by-conversationId', 'conversationId');
        }
        if (!db.objectStoreNames.contains('task_control_snapshots')) {
          const s = db.createObjectStore('task_control_snapshots', { keyPath: 'taskId' });
          s.createIndex('by-conversationId', 'conversationId');
        }

        // ─── P1 profiles, steering and compaction (v10) ──
        if (!db.objectStoreNames.contains('agent_profiles')) {
          const s = db.createObjectStore('agent_profiles', { keyPath: 'id' });
          s.createIndex('by-origin', 'origin');
        }
        if (!db.objectStoreNames.contains('steering_queues')) {
          db.createObjectStore('steering_queues', { keyPath: 'sessionId' });
        }
        if (!db.objectStoreNames.contains('compaction_candidates')) {
          const s = db.createObjectStore('compaction_candidates', { keyPath: 'id' });
          s.createIndex('by-sessionId', 'state.sessionId');
          s.createIndex('by-branchId', 'state.branchId');
        }

        // ─── Context archive (v11) ────────────────────────
        if (!db.objectStoreNames.contains('compaction_archive')) {
          const s = db.createObjectStore('compaction_archive', { keyPath: 'id' });
          s.createIndex('by-sessionId', 'sessionId');
          s.createIndex('by-branchId', 'branchId');
          s.createIndex('by-toolCallId', 'toolCallId');
          s.createIndex('by-artifactId', 'artifactId');
        }
      },
      blocked() {
        console.warn('[IDB] Database upgrade blocked by another tab');
      },
      blocking() {
        // Close our connection so the other tab can upgrade
        dbInstance?.close();
        dbInstance = null;
        console.warn('[IDB] Closing connection to allow upgrade in another tab');
      },
      terminated() {
        // Browser killed the connection unexpectedly
        dbInstance = null;
        dbCorrupted = true;
        console.error('[IDB] Connection terminated unexpectedly');
      },
    });

    dbCorrupted = false;
    return dbInstance;
  } catch (err) {
    // The persistent database could not be opened: everything written from
    // here on lives in memory only. Clearing the flag here (as this used to)
    // meant `isDBCorrupted()` could never report the failure.
    dbCorrupted = true;
    isInMemoryFallback = true;
    console.warn('[IDB] Failed to open IndexedDB, falling back to in-memory store:', err);
    dbInstance = createInMemoryDB();
    return dbInstance;
  }
}

/** Force-close and reopen the database (recovery) */
export async function resetDBConnection(): Promise<void> {
  if (dbInstance) {
    dbInstance.close();
    dbInstance = null;
  }
  dbCorrupted = false;
  await getDB();
}

/** Check if the database is in a corrupted state */
export function isDBCorrupted(): boolean {
  return dbCorrupted;
}

/** Check if currently using in-memory fallback */
export function isUsingInMemoryStore(): boolean {
  return isInMemoryFallback;
}
