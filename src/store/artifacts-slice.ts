/**
 * Artifacts Slice
 *
 * Manages artifact state: files promoted from a sandbox, artifacts detected in
 * assistant text, active selection, and version tracking.
 *
 * Every write is mirrored to IndexedDB so a delivered file is still there when
 * the conversation is reopened — the card is a view of stored state, not of a
 * live sandbox.
 */

import type { StateCreator } from 'zustand';
import type { Artifact, ArtifactVersion } from '../types/artifacts';
import { uuidv7 } from '../lib/uuid';
import { putArtifacts, getArtifactsByConversation, getAllArtifacts, deleteArtifact } from '../db/artifacts-repo';

export interface SandboxArtifactParams {
  conversationId: string;
  messageNodeId: string;
  path: string;
  content: string;
  type: Artifact['type'];
  language?: string;
  activate?: boolean;
  /** Durable server artifact id this mirrors; makes server refs resolve. */
  externalId?: string;
  fileName?: string;
  mimeType?: string;
  size?: number;
  encoding?: 'utf8' | 'base64';
  incomplete?: boolean;
}

export interface ArtifactsSlice {
  artifacts: Map<string, Artifact>;
  activeArtifactId: string | null;

  addArtifact: (artifact: Omit<Artifact, 'id' | 'createdAt' | 'updatedAt' | 'versions' | 'activeVersionIndex'> & { content: string }) => string;
  /**
   * Create or version a sandbox-sourced artifact, deduped by VFS path within
   * a conversation. Re-writing the same file appends a new version instead of
   * spawning a duplicate. Returns the artifact id (or null if not promotable).
   */
  upsertSandboxArtifact: (params: SandboxArtifactParams) => string | null;
  updateArtifactContent: (artifactId: string, content: string, messageNodeId: string) => void;
  setActiveArtifact: (id: string | null) => void;
  removeArtifact: (id: string) => void;
  getArtifactsByConversation: (conversationId: string) => Artifact[];
  getActiveArtifactContent: () => string | null;

  /** Load this conversation's stored artifacts (called when a chat opens). */
  loadArtifacts: (conversationId: string) => Promise<void>;
  /** Load all stored artifacts across conversations for Studio Artifacts view. */
  loadAllArtifacts: () => Promise<void>;
  /** Merge already-read records into state; idempotent and testable. */
  hydrateArtifactsFromRecords: (records: Artifact[]) => void;
  /** Resolve a message ref: a local id, or the durable id it mirrors. */
  resolveArtifactRef: (ref: string) => Artifact | null;
  /** Mark files produced by a task that then failed. */
  markArtifactsIncomplete: (messageNodeId: string) => void;
}

export const createArtifactsSlice: StateCreator<
  ArtifactsSlice,
  [['zustand/immer', never]],
  [],
  ArtifactsSlice
> = (set, get) => {
  /** Persist one artifact after it changed. Never blocks the caller. */
  const persist = (id: string) => {
    const artifact = get().artifacts.get(id);
    if (artifact) void putArtifacts([artifact]);
  };

  return {
    artifacts: new Map(),
    activeArtifactId: null,

    addArtifact: (params) => {
      const id = uuidv7();
      const now = Date.now();
      const version: ArtifactVersion = {
        id: uuidv7(),
        content: params.content,
        createdAt: now,
        messageNodeId: params.messageNodeId,
      };
      const artifact: Artifact = {
        id,
        conversationId: params.conversationId,
        messageNodeId: params.messageNodeId,
        type: params.type,
        title: params.title,
        language: params.language,
        versions: [version],
        activeVersionIndex: 0,
        createdAt: now,
        updatedAt: now,
        source: 'message',
      };
      set((state) => {
        state.artifacts.set(id, artifact);
        state.activeArtifactId = id;
      });
      persist(id);
      return id;
    },

    upsertSandboxArtifact: (params) => {
      const {
        conversationId, messageNodeId, path, content, type, language,
        activate = false, externalId, fileName, mimeType, size, encoding, incomplete,
      } = params;

      // A file is one artifact per conversation, however many times it is
      // rewritten — and a server ref must find it even if the id differs.
      let existingId: string | null = null;
      for (const candidate of get().artifacts.values()) {
        if (candidate.conversationId !== conversationId) continue;
        if (candidate.sandboxPath === path || (externalId && candidate.externalId === externalId)) {
          existingId = candidate.id;
          break;
        }
      }

      if (existingId) {
        const existing = get().artifacts.get(existingId)!;
        const current = existing.versions[existing.versions.length - 1]?.content;
        const metadataChanged =
          (externalId && existing.externalId !== externalId) ||
          (fileName && existing.fileName !== fileName) ||
          (mimeType && existing.mimeType !== mimeType) ||
          (typeof size === 'number' && existing.size !== size) ||
          (encoding && existing.encoding !== encoding) ||
          (incomplete !== undefined && existing.incomplete !== incomplete);

        if (current === content && !metadataChanged) {
          if (activate) set((state) => { state.activeArtifactId = existingId; });
          return existingId;
        }

        set((state) => {
          const artifact = state.artifacts.get(existingId!);
          if (!artifact) return;
          if (current !== content) {
            artifact.versions.push({ id: uuidv7(), content, createdAt: Date.now(), messageNodeId });
            artifact.activeVersionIndex = artifact.versions.length - 1;
          }
          if (externalId) artifact.externalId = externalId;
          if (fileName) artifact.fileName = fileName;
          if (mimeType) artifact.mimeType = mimeType;
          if (typeof size === 'number') artifact.size = size;
          if (encoding) artifact.encoding = encoding;
          if (incomplete !== undefined) artifact.incomplete = incomplete;
          artifact.updatedAt = Date.now();
          if (activate) state.activeArtifactId = existingId;
        });
        persist(existingId);
        return existingId;
      }

      const id = uuidv7();
      const now = Date.now();
      const artifact: Artifact = {
        id,
        conversationId,
        messageNodeId,
        type,
        title: path,
        language,
        versions: [{ id: uuidv7(), content, createdAt: now, messageNodeId }],
        activeVersionIndex: 0,
        createdAt: now,
        updatedAt: now,
        source: 'sandbox',
        sandboxPath: path,
        fileName,
        mimeType,
        size,
        encoding,
        externalId,
        incomplete,
      };
      set((state) => {
        state.artifacts.set(id, artifact);
        if (activate) state.activeArtifactId = id;
      });
      persist(id);
      return id;
    },

    updateArtifactContent: (artifactId, content, messageNodeId) => {
      set((state) => {
        const artifact = state.artifacts.get(artifactId);
        if (!artifact) return;
        const newVersion: ArtifactVersion = {
          id: uuidv7(),
          content,
          createdAt: Date.now(),
          messageNodeId,
        };
        artifact.versions.push(newVersion);
        artifact.activeVersionIndex = artifact.versions.length - 1;
        artifact.updatedAt = Date.now();
      });
      persist(artifactId);
    },

    setActiveArtifact: (id) => set((state) => { state.activeArtifactId = id; }),

    removeArtifact: (id) => {
      set((state) => {
        state.artifacts.delete(id);
        if (state.activeArtifactId === id) state.activeArtifactId = null;
      });
      void deleteArtifact(id);
    },

    getArtifactsByConversation: (conversationId) => {
      const arts: Artifact[] = [];
      for (const a of get().artifacts.values()) {
        if (a.conversationId === conversationId) arts.push(a);
      }
      return arts.sort((a, b) => a.createdAt - b.createdAt);
    },

    getActiveArtifactContent: () => {
      const id = get().activeArtifactId;
      if (!id) return null;
      const artifact = get().artifacts.get(id);
      if (!artifact) return null;
      return artifact.versions[artifact.activeVersionIndex]?.content ?? null;
    },

    loadArtifacts: async (conversationId) => {
      const records = await getArtifactsByConversation(conversationId);
      if (records.length > 0) get().hydrateArtifactsFromRecords(records);
    },

    loadAllArtifacts: async () => {
      const records = await getAllArtifacts();
      if (records.length > 0) get().hydrateArtifactsFromRecords(records);
    },

    hydrateArtifactsFromRecords: (records) => {
      if (records.length === 0) return;
      set((state) => {
        for (const record of records) {
          if (!record || !record.id) continue;
          // Live state wins: a record read from disk must not roll back a
          // version the current turn already wrote.
          if (!state.artifacts.has(record.id)) state.artifacts.set(record.id, record);
        }
      });
    },

    resolveArtifactRef: (ref) => {
      if (!ref) return null;
      const direct = get().artifacts.get(ref);
      if (direct) return direct;
      for (const artifact of get().artifacts.values()) {
        if (artifact.externalId === ref) return artifact;
      }
      return null;
    },

    markArtifactsIncomplete: (messageNodeId) => {
      const touched: string[] = [];
      set((state) => {
        for (const artifact of state.artifacts.values()) {
          if (artifact.messageNodeId !== messageNodeId || artifact.incomplete) continue;
          artifact.incomplete = true;
          artifact.updatedAt = Date.now();
          touched.push(artifact.id);
        }
      });
      if (touched.length > 0) {
        const changed = touched
          .map((id) => get().artifacts.get(id))
          .filter((artifact): artifact is Artifact => Boolean(artifact));
        void putArtifacts(changed);
      }
    },
  };
};
