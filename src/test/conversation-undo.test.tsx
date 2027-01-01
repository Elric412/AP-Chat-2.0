import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Conversation } from "../types/conversations";
import type { MessageNode } from "../types/messages";

const repos = vi.hoisted(() => ({
  putConversation: vi.fn(async () => {}),
  putMessages: vi.fn(async () => {}),
  putArtifacts: vi.fn(async () => {}),
  deleteConversation: vi.fn(async () => {}),
  deleteMessages: vi.fn(async () => {}),
  deleteArtifacts: vi.fn(async () => {}),
  getMessages: vi.fn(async () => [] as unknown[]),
  getArtifacts: vi.fn(async () => [] as unknown[]),
}));

vi.mock("../db/conversations-repo", () => ({
  putConversation: repos.putConversation,
  getAllConversations: vi.fn(async () => []),
  getConversation: vi.fn(async () => undefined),
  deleteConversation: repos.deleteConversation,
}));

vi.mock("../db/messages-repo", () => ({
  putMessage: vi.fn(async () => {}),
  putMessages: repos.putMessages,
  getMessagesByConversation: repos.getMessages,
  deleteMessagesByConversation: repos.deleteMessages,
}));

vi.mock("../db/artifacts-repo", () => ({
  putArtifacts: repos.putArtifacts,
  getArtifactsByConversation: repos.getArtifacts,
  deleteArtifactsByConversation: repos.deleteArtifacts,
}));

import { useAppStore } from "../store";

const conversation: Conversation = {
  id: "conv-1",
  title: "Keep me",
  rootNodeId: "root-1",
  activeLeafId: "root-1",
  createdAt: 1,
  updatedAt: 1,
  tags: [],
  totalCost: 0,
  totalTokens: { input: 0, output: 0, thinking: 0 },
  isArchived: false,
  _clock: 0,
  _deleted: false,
};

const storedMessage = {
  id: "m1",
  conversationId: "conv-1",
  parentId: null,
  role: "user",
  content: [{ type: "text", text: "keep this" }],
  timestamp: 1,
} as unknown as MessageNode;

describe("conversation delete and undo", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    repos.getMessages.mockResolvedValue([storedMessage]);
    useAppStore.setState({ conversations: [], activeConversationId: null });
  });

  it("returns a snapshot and restores it exactly", async () => {
    useAppStore.setState({ conversations: [conversation], activeConversationId: conversation.id });

    const snapshot = await useAppStore.getState().deleteConversation(conversation.id);

    expect(repos.deleteConversation).toHaveBeenCalledWith(conversation.id);
    expect(repos.deleteMessages).toHaveBeenCalledWith(conversation.id);
    expect(snapshot?.conversation.title).toBe("Keep me");
    expect(snapshot?.messages).toHaveLength(1);
    expect(useAppStore.getState().conversations).toHaveLength(0);
    expect(useAppStore.getState().activeConversationId).toBeNull();

    await useAppStore.getState().restoreConversation(snapshot!);

    const restored = useAppStore.getState().conversations;
    expect(restored.map((entry) => entry.id)).toEqual(["conv-1"]);
    expect(restored[0]._deleted).toBe(false);
    expect(restored[0]._clock).toBe(conversation._clock + 1);
    expect(useAppStore.getState().activeConversationId).toBe("conv-1");
    expect(repos.putConversation).toHaveBeenCalledTimes(1);
    expect(repos.putMessages).toHaveBeenCalledWith([storedMessage]);
  });

  it("returns null for a conversation that is not there", async () => {
    const snapshot = await useAppStore.getState().deleteConversation("missing");
    expect(snapshot).toBeNull();
    expect(repos.deleteConversation).not.toHaveBeenCalled();
  });
});
