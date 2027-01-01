import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { useComposerQueue } from "../hooks/use-composer-queue";
import { ComposerQueue } from "../components/whirl/composer-queue";

function turn(content: string) {
  return { content, model: "Auto", attachments: [] };
}

describe("useComposerQueue editing", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("edits a queued turn in place without changing its position", () => {
    const { result } = renderHook(() => useComposerQueue());
    act(() => {
      result.current.enqueue(turn("first"));
      result.current.enqueue(turn("second"));
    });
    const id = result.current.items[1].id;

    act(() => {
      result.current.update(id, { content: "second, edited" });
    });

    expect(result.current.items.map((item) => item.content)).toEqual(["first", "second, edited"]);
    expect(result.current.items[1].id).toBe(id);
  });

  it("refuses an edit that would leave nothing sendable", () => {
    const { result } = renderHook(() => useComposerQueue());
    act(() => {
      result.current.enqueue(turn("keep me"));
    });
    const id = result.current.items[0].id;

    let accepted = true;
    act(() => {
      accepted = result.current.update(id, { content: "   " });
    });

    expect(accepted).toBe(false);
    expect(result.current.items[0].content).toBe("keep me");
  });

  it("reorders a queued turn and stops at the boundaries", () => {
    const { result } = renderHook(() => useComposerQueue());
    act(() => {
      result.current.enqueue(turn("one"));
      result.current.enqueue(turn("two"));
      result.current.enqueue(turn("three"));
    });

    const second = result.current.items[1].id;
    act(() => {
      result.current.move(second, -1);
    });
    expect(result.current.items.map((item) => item.content)).toEqual(["two", "one", "three"]);

    act(() => {
      result.current.move(second, -1);
    });
    expect(result.current.items.map((item) => item.content)).toEqual(["two", "one", "three"]);

    act(() => {
      result.current.move(second, 1);
    });
    expect(result.current.items.map((item) => item.content)).toEqual(["one", "two", "three"]);
  });
});

describe("ComposerQueue controls", () => {
  it("edits a row through the inline field", () => {
    const onEdit = vi.fn();
    const items = [{ id: "q1", content: "draft message" }];

    render(<ComposerQueue items={items} onEdit={onEdit} onRemove={() => {}} />);

    fireEvent.click(screen.getByRole("button", { name: "Edit queued message" }));
    const input = screen.getByLabelText("Edit queued message");
    fireEvent.change(input, { target: { value: "edited message" } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(onEdit).toHaveBeenCalledWith(items[0], "edited message");
  });

  it("moves rows and disables the impossible directions", () => {
    const onMove = vi.fn();
    const items = [
      { id: "q1", content: "first" },
      { id: "q2", content: "second" },
    ];

    render(<ComposerQueue items={items} onMove={onMove} />);

    const upButtons = screen.getAllByRole("button", { name: "Move queued message up" });
    const downButtons = screen.getAllByRole("button", { name: "Move queued message down" });
    expect(upButtons[0]).toBeDisabled();
    expect(downButtons[1]).toBeDisabled();
    fireEvent.click(downButtons[0]);

    expect(onMove).toHaveBeenCalledWith(items[0], 1);
  });
});
