import type { StateCreator } from 'zustand';
import type { MessageNode } from '../types/messages';
import type { PlanStep } from '../types/plan';
import type { InferenceParameters } from '../types/parameters';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';
import { uuidv7 } from '../lib/uuid';
import { putMessage, getMessagesByConversation } from '../db/messages-repo';
import { buildNodeMap, getActiveBranch, getActiveLeaf } from '../engine/branch-utils';

const EMPTY_BRANCH: MessageNode[] = [];
const EMPTY_PLAN: PlanStep[] = [];
let branchCache: {
  mapRef: Map<string, MessageNode>;
  focus: string | null;
  branch: MessageNode[];
} | null = null;

/**
 * Identifies the most recent `loadMessages` call. Switching conversations
 * while a read is in flight used to let the slower read land last and show the
 * previous conversation's transcript under the new one; only the newest read
 * may apply its result.
 */
let latestLoadRequest = 0;

export interface MessagesSlice {
  /** All messages for the active conversation, keyed by id */
  messageMap: Map<string, MessageNode>;
  /** Messages loading state */
  messagesLoading: boolean;
  /**
   * When set, the active branch ends at this node (a breadcrumb jump). Sending
   * a message or switching siblings clears it so the transcript tracks the
   * live tree again.
   */
  activeBranchFocus: string | null;
  /** The model's current plan, written by `update_plan` and read by the task bar. */
  plan: PlanStep[];
  /** Conversation the plan belongs to, so switching chats never shows another's plan. */
  planConversationId: string | null;
  /** Every conversation's plan, so returning to a chat restores its own. */
  plansByConversation: Record<string, PlanStep[]>;
  setPlan: (steps: PlanStep[], conversationId?: string | null, meta?: { planId?: string; revision?: number }) => void;
  /** Last applied revision per conversation, so a late older plan cannot overwrite a newer one. */
  planRevisions?: Record<string, { planId: string; revision: number }>;
  /** The plan for one conversation; empty when that chat has none. */
  getPlanFor: (conversationId: string | null) => PlanStep[];

  loadMessages: (conversationId: string) => Promise<void>;
  clearMessages: () => void;
  switchBranch: (parentId: string, newIndex: number) => void;
  /** Move the active branch back to an ancestor node so a new turn forks there. */
  setActiveLeaf: (nodeId: string) => void;
  getActiveBranchMessages: () => MessageNode[];
}

function createMessageNode(
  overrides: Partial<MessageNode> & Pick<MessageNode, 'id' | 'conversationId' | 'parentId' | 'role' | 'content'>
): MessageNode {
  return {
    branchId: overrides.id,
    childIds: [],
    activeChildIndex: 0,
    model: null,
    provider: null,
    parameters: DEFAULT_PARAMETERS,
    tokenCounts: { input: 0, output: 0, thinking: 0, cached: 0 },
    costEstimate: { inputCost: 0, outputCost: 0, thinkingCost: 0, cachedDiscount: 0, totalCost: 0 },
    timestamp: Date.now(),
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
    metadata: { pinned: false, bookmarked: false, feedback: undefined },
    _clock: 0,
    _deleted: false,
    ...overrides,
  };
}

export const createMessagesSlice: StateCreator<
  MessagesSlice,
  [['zustand/immer', never]],
  [],
  MessagesSlice
> = (set, get) => ({
  messageMap: new Map(),
  messagesLoading: false,
  activeBranchFocus: null,
  plan: [],
  planConversationId: null,
  plansByConversation: {},
  planRevisions: {},

  setPlan: (steps, conversationId = null, meta) => {
    set((state) => {
      const key = conversationId ?? '__global__';
      const revisions = state.planRevisions ?? (state.planRevisions = {});
      if (meta?.planId && typeof meta.revision === 'number') {
        const current = revisions[key];
        // Replay can deliver an older revision after a newer one; the newer
        // plan stands. A new planId (a new task) is always accepted.
        if (current && current.planId === meta.planId && meta.revision < current.revision) return;
        revisions[key] = { planId: meta.planId, revision: meta.revision };
      }
      state.plan = steps;
      state.planConversationId = conversationId;
      if (conversationId) state.plansByConversation[conversationId] = steps;
    });
  },

  getPlanFor: (conversationId) => {
    if (!conversationId) return get().planConversationId === null ? get().plan : EMPTY_PLAN;
    return get().plansByConversation[conversationId] ?? EMPTY_PLAN;
  },

  loadMessages: async (conversationId) => {
    const requestId = ++latestLoadRequest;
    const current = get().messageMap;
    const hasMessages = Array.from(current.values()).some((n) => n.conversationId === conversationId);
    if (!hasMessages) {
      set((state) => { state.messagesLoading = true; });
    }
    const messages = await getMessagesByConversation(conversationId);
    // A newer load started while this read was in flight: discard this result
    // rather than overwriting the conversation the user is now looking at.
    if (requestId !== latestLoadRequest) return;
    const map = buildNodeMap(messages);

    // If no messages or no root node found, check if we need to create an initial root
    const hasRoot = Array.from(map.values()).some((n) => n.parentId === null);
    if (!hasRoot) {
      const convs = (get() as unknown as { conversations?: Array<{ id: string; rootNodeId: string }> }).conversations;
      const conv = convs?.find((c) => c.id === conversationId);
      const rootId = conv?.rootNodeId || uuidv7();
      const rootNode = createMessageNode({
        id: rootId,
        conversationId,
        parentId: null,
        role: 'system',
        content: [],
      });
      map.set(rootId, rootNode);
      void putMessage(rootNode);
    }

    set((state) => {
      state.messageMap = map;
      state.messagesLoading = false;
      state.activeBranchFocus = null;
    });
  },

  clearMessages: () => {
    latestLoadRequest += 1;
    set((state) => {
      state.messageMap = new Map();
      state.messagesLoading = false;
      state.activeBranchFocus = null;
    });
  },

  switchBranch: (parentId, newIndex) => {
    set((state) => {
      const parent = state.messageMap.get(parentId);
      if (!parent) return;
      const clamped = Math.max(0, Math.min(newIndex, parent.childIds.length - 1));
      parent.activeChildIndex = clamped;
      parent._clock += 1;
      state.activeBranchFocus = null;
    });
    // Persist
    const updated = get().messageMap.get(parentId);
    if (updated) void putMessage(updated);
  },

  setActiveLeaf: (nodeId) => {
    if (!get().messageMap.has(nodeId)) return;
    set((state) => {
      state.activeBranchFocus = nodeId;
      // Align sibling selection along the path so the branch navigator agrees
      // with the breadcrumb's choice.
      let current = state.messageMap.get(nodeId);
      while (current?.parentId) {
        const parent = state.messageMap.get(current.parentId);
        if (!parent) break;
        const index = parent.childIds.indexOf(current.id);
        if (index >= 0 && parent.activeChildIndex !== index) {
          parent.activeChildIndex = index;
          parent._clock += 1;
        }
        current = parent;
      }
    });
    // Persist the ancestors touched above.
    const map = get().messageMap;
    let node = map.get(nodeId);
    while (node?.parentId) {
      const parent = map.get(node.parentId);
      if (!parent) break;
      void putMessage(parent);
      node = parent;
    }
  },

  /**
   * Returns the active conversation branch as a stable reference.
   * Memoized on the `messageMap` identity: every mutation of the map
   * goes through immer, which produces a new Map reference, so this
   * cache is invalidated exactly when message content changes.
   * A stable reference is required because components call this
   * directly inside Zustand selectors (unstable arrays would make
   * React's useSyncExternalStore loop forever → "Maximum update
   * depth exceeded").
   */
  getActiveBranchMessages: () => {
    const map = get().messageMap;
    const focus = get().activeBranchFocus;
    if (map.size === 0) return EMPTY_BRANCH;
    if (branchCache && branchCache.mapRef === map && branchCache.focus === focus) {
      return branchCache.branch;
    }

    const focused = focus ? map.get(focus) : undefined;
    if (focused) {
      const branch = getActiveBranch(map, focused.id)
        .filter((node) => node.role !== 'system' || node.content.length > 0);
      branchCache = { mapRef: map, focus, branch };
      return branch;
    }

    // Find root (node with parentId === null)
    let rootNode: MessageNode | undefined;
    for (const node of map.values()) {
      if (node.parentId === null) {
        rootNode = node;
        break;
      }
    }

    if (!rootNode) {
      // Fallback: find node whose parentId is not in the map
      for (const node of map.values()) {
        if (!node.parentId || !map.has(node.parentId)) {
          rootNode = node;
          break;
        }
      }
    }

    let branch: MessageNode[];
    if (!rootNode) {
      // Emergency fallback: return all messages in chronological order
      branch = Array.from(map.values())
        .filter((n) => n.role !== 'system' || n.content.length > 0)
        .sort((a, b) => a.timestamp - b.timestamp);
    } else {
      const leaf = getActiveLeaf(map, rootNode.id);
      if (!leaf) {
        branch = Array.from(map.values())
          .filter((n) => n.role !== 'system' || n.content.length > 0)
          .sort((a, b) => a.timestamp - b.timestamp);
      } else {
        const active = getActiveBranch(map, leaf.id).filter((n) => n.role !== 'system' || n.content.length > 0);
        branch = active.length > 0
          ? active
          : Array.from(map.values()).filter((n) => n.role !== 'system' || n.content.length > 0).sort((a, b) => a.timestamp - b.timestamp);
      }
    }

    branchCache = { mapRef: map, focus, branch };
    return branch;
  },
});
