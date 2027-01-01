import { describe, expect, it } from "vitest";
import type { MessageNode } from "../types/messages";
import { buildSnippet, countMatchingMessages, searchConversation } from "../lib/chat-search";

function message(overrides: Partial<MessageNode>): MessageNode {
  return {
    id: "m1",
    conversationId: "c1",
    parentId: null,
    branchId: "m1",
    childIds: [],
    activeChildIndex: 0,
    role: "user",
    content: [],
    model: null,
    provider: null,
    parameters: {},
    tokenCounts: { input: 0, output: 0, thinking: 0, cached: 0 },
    costEstimate: { inputCost: 0, outputCost: 0, thinkingCost: 0, cachedDiscount: 0, totalCost: 0 },
    timestamp: 1,
    latency: null,
    status: "complete",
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
    ...overrides,
  } as unknown as MessageNode;
}

function textMessage(id: string, text: string, timestamp = 1): MessageNode {
  return message({
    id,
    timestamp,
    role: "assistant",
    content: [{ type: "text", text }],
  });
}

describe("searchConversation", () => {
  it("returns nothing for an empty query", () => {
    expect(searchConversation([textMessage("a", "hello")], "   ")).toEqual([]);
  });

  it("matches message text without regard to case", () => {
    const hits = searchConversation([textMessage("a", "The Deploy finished cleanly.")], "deploy");
    expect(hits).toHaveLength(1);
    expect(hits[0].messageId).toBe("a");
    expect(hits[0].field).toBe("message");
    expect(hits[0].snippet.slice(hits[0].matchStart, hits[0].matchStart + 6)).toBe("Deploy");
  });

  it("matches reasoning, tool arguments and tool results", () => {
    const node = message({
      id: "a",
      role: "assistant",
      thinkingContent: "I should check the vault first.",
      toolCalls: [
        { id: "t1", toolName: "shell", arguments: { command: "ls vault" }, status: "completed" },
      ],
      toolResults: [{ toolCallId: "t1", output: "vault/keys.json", isError: false }],
    });

    expect(searchConversation([node], "vault").map((hit) => hit.field)).toEqual([
      "thinking",
      "tool",
      "result",
    ]);
  });

  it("orders hits by message timestamp and one hit per field", () => {
    const older = textMessage("older", "beta first", 10);
    const newer = textMessage("newer", "beta second", 20);

    const hits = searchConversation([newer, older], "beta");
    expect(hits.map((hit) => hit.messageId)).toEqual(["older", "newer"]);
  });

  it("respects the limit", () => {
    const messages = Array.from({ length: 5 }, (_, index) =>
      textMessage(`m${index}`, "limit me", index + 1),
    );
    expect(searchConversation(messages, "limit", 3)).toHaveLength(3);
  });

  it("counts distinct matching messages", () => {
    const node = message({
      id: "a",
      thinkingContent: "token budget",
      content: [{ type: "text", text: "token budget again" }],
    });
    const hits = searchConversation([node], "token");
    expect(hits).toHaveLength(2);
    expect(countMatchingMessages(hits)).toBe(1);
  });
});

describe("buildSnippet", () => {
  it("keeps the match inside a short excerpt with ellipses", () => {
    const text = `${"a ".repeat(80)}needle${" b".repeat(80)}`;
    const index = text.indexOf("needle");
    const { snippet, matchStart, matchLength } = buildSnippet(text, index, 6, 20);

    expect(snippet.startsWith("…")).toBe(true);
    expect(snippet.endsWith("…")).toBe(true);
    expect(snippet.slice(matchStart, matchStart + matchLength)).toBe("needle");
  });
});
