import type { StateCreator } from 'zustand';
import type { Conversation } from '../types/conversations';
import type { MessageNode } from '../types/messages';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';
import { uuidv7 } from '../lib/uuid';
import {
  putConversation,
  getAllConversations,
  getConversation,
  deleteConversation as deleteConvRepo,
} from '../db/conversations-repo';
import {
  putMessage,
  putMessages,
  getMessagesByConversation,
  deleteMessagesByConversation,
} from '../db/messages-repo';
import {
  putArtifacts,
  getArtifactsByConversation,
  deleteArtifactsByConversation,
} from '../db/artifacts-repo';
import type { Artifact } from '../types/artifacts';

/** Exactly what a delete removed, so an Undo can put it back. */
export interface DeletedConversationSnapshot {
  conversation: Conversation;
  messages: MessageNode[];
  artifacts: Artifact[];
}

export interface SessionsSlice {
  conversations: Conversation[];
  activeConversationId: string | null;
  conversationsLoaded: boolean;

  loadConversations: () => Promise<void>;
  createConversation: () => Conversation;
  setActiveConversation: (id: string | null) => void;
  updateConversation: (id: string, patch: Partial<Conversation>) => void;
  /** Delete one conversation and return a restorable snapshot of its data. */
  deleteConversation: (id: string) => Promise<DeletedConversationSnapshot | null>;
  /** Restore a snapshot produced by deleteConversation. */
  restoreConversation: (snapshot: DeletedConversationSnapshot) => Promise<void>;
}

export const createSessionsSlice: StateCreator<
  SessionsSlice,
  [['zustand/immer', never]],
  [],
  SessionsSlice
> = (set, get) => ({
  conversations: [],
  activeConversationId: null,
  conversationsLoaded: false,

  loadConversations: async () => {
    const convs = await getAllConversations();
    set((state) => {
      state.conversations = convs;
      state.conversationsLoaded = true;
    });
  },

  createConversation: () => {
    const now = Date.now();
    const rootId = uuidv7();
    const convId = uuidv7();

    const conversation: Conversation = {
      id: convId,
      title: 'New Conversation',
      rootNodeId: rootId,
      activeLeafId: rootId,
      createdAt: now,
      updatedAt: now,
      tags: [],
      totalCost: 0,
      totalTokens: { input: 0, output: 0, thinking: 0 },
      isArchived: false,
      _clock: 0,
      _deleted: false,
    };

    const rootNode: MessageNode = {
      id: rootId,
      conversationId: convId,
      parentId: null,
      branchId: rootId,
      childIds: [],
      activeChildIndex: 0,
      role: 'system',
      content: [],
      model: null,
      provider: null,
      parameters: DEFAULT_PARAMETERS,
      tokenCounts: { input: 0, output: 0, thinking: 0, cached: 0 },
      costEstimate: { inputCost: 0, outputCost: 0, thinkingCost: 0, cachedDiscount: 0, totalCost: 0 },
      timestamp: now,
      latency: null,
      status: 'complete',
      toolCalls: [],
      toolResults: [],
      thinkingContent: null,
      attachmentIds: [],
      webSearchResults: [],
      artifactRefs: [],
      comparisonId: null,
      summaryRefs: [],
      metadata: { pinned: false, bookmarked: false },
      _clock: 0,
      _deleted: false,
    };

    set((state) => {
      state.conversations.unshift(conversation);
      state.activeConversationId = convId;
      (state as unknown as { messageMap: Map<string, MessageNode> }).messageMap = new Map([[rootId, rootNode]]);
    });

    // Persist asynchronously
    void putConversation(conversation);
    void putMessage(rootNode);

    return conversation;
  },

  setActiveConversation: (id) => {
    set((state) => {
      state.activeConversationId = id;
    });
  },

  updateConversation: (id, patch) => {
    set((state) => {
      const conv = state.conversations.find((c) => c.id === id);
      if (!conv) return;
      Object.assign(conv, patch, { updatedAt: Date.now(), _clock: conv._clock + 1 });
    });
    // Persist
    const updated = get().conversations.find((c) => c.id === id);
    if (updated) void putConversation(updated);
  },

  deleteConversation: async (id) => {
    const stored = get().conversations.find((c) => c.id === id) ?? (await getConversation(id));
    if (!stored) return null;
    // Read everything before the delete, so Undo restores real data rather
    // than a title that points at messages which no longer exist.
    const snapshot: DeletedConversationSnapshot = {
      conversation: { ...stored },
      messages: await getMessagesByConversation(id),
      artifacts: await getArtifactsByConversation(id),
    };
    await deleteConvRepo(id);
    await deleteMessagesByConversation(id);
    await deleteArtifactsByConversation(id);
    // The artifact map belongs to another slice; read it through the composed
    // store rather than widening this slice's own state type.
    set((state) => {
      const artifacts = (state as unknown as {
        artifacts?: Map<string, { conversationId: string }>;
      }).artifacts;
      if (!artifacts) return;
      for (const [artifactId, artifact] of [...artifacts]) {
        if (artifact.conversationId === id) artifacts.delete(artifactId);
      }
    });
    set((state) => {
      state.conversations = state.conversations.filter((c) => c.id !== id);
      if (state.activeConversationId === id) {
        state.activeConversationId = state.conversations[0]?.id ?? null;
      }
    });

    return snapshot;
  },

  restoreConversation: async (snapshot) => {
    const conversation: Conversation = {
      ...snapshot.conversation,
      _deleted: false,
      _clock: snapshot.conversation._clock + 1,
      updatedAt: Date.now(),
    };
    await putConversation(conversation);
    await putMessages(snapshot.messages);
    await putArtifacts(snapshot.artifacts);
    set((state) => {
      if (!state.conversations.some((c) => c.id === conversation.id)) {
        state.conversations.push(conversation);
      }
      state.conversations.sort((a, b) => b.updatedAt - a.updatedAt);
      state.activeConversationId = state.activeConversationId ?? conversation.id;
    });
  },
});
