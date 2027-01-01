import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import type { MessageNode } from "../types/messages";
import { ChatSearch } from "../components/chat/ChatSearch";

function message(overrides: Partial<MessageNode>): MessageNode {
  return {
    id: "m1",
    conversationId: "c1",
    parentId: null,
    branchId: "m1",
    childIds: [],
    activeChildIndex: 0,
    role: "assistant",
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

const messages: MessageNode[] = [
  message({ id: "u1", role: "user", content: [{ type: "text", text: "Can you deploy the site?" }] }),
  message({ id: "a1", timestamp: 2, content: [{ type: "text", text: "The deploy finished in 42s." }] }),
];

describe("ChatSearch", () => {
  it("finds a message and jumps to it", () => {
    const onJump = vi.fn();
    render(<ChatSearch open messages={messages} onJump={onJump} onClose={() => {}} />);

    fireEvent.change(screen.getByLabelText("Find in conversation"), {
      target: { value: "deploy" },
    });

    expect(screen.getByText(/1 \/ 2 · 2 messages/)).toBeInTheDocument();

    const firstResult = screen.getAllByRole("button").find((button) =>
      button.textContent?.includes("Can you deploy"),
    );
    expect(firstResult).toBeDefined();
    fireEvent.click(firstResult!);

    expect(onJump).toHaveBeenCalledWith("u1");
  });

  it("shows a useful empty state", () => {
    render(<ChatSearch open messages={messages} onJump={() => {}} onClose={() => {}} />);
    fireEvent.change(screen.getByLabelText("Find in conversation"), {
      target: { value: "not-in-this-chat" },
    });
    expect(screen.getByText(/No message, reasoning, tool call or result matches/)).toBeInTheDocument();
  });

  it("closes on Escape", () => {
    const onClose = vi.fn();
    render(<ChatSearch open messages={messages} onJump={() => {}} onClose={onClose} />);
    fireEvent.keyDown(screen.getByLabelText("Find in conversation"), { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
