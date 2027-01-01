import { describe, expect, it, vi, beforeEach } from "vitest";
import { act, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { useState } from "react";

import { useComposerQueue } from "../hooks/use-composer-queue";
import { Composer } from "../components/whirl/composer";

function turn(content: string) {
  return { content, model: "Auto", attachments: [] };
}

describe("useComposerQueue", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("queues turns in order and pops them oldest first", () => {
    const { result } = renderHook(() => useComposerQueue());

    act(() => {
      result.current.enqueue(turn("first"));
      result.current.enqueue(turn("second"));
    });
    expect(result.current.items.map((item) => item.content)).toEqual(["first", "second"]);

    let poppedContent: string | null = null;
    act(() => {
      poppedContent = result.current.takeNext()?.content ?? null;
    });
    expect(poppedContent).toBe("first");
    expect(result.current.items.map((item) => item.content)).toEqual(["second"]);
  });

  it("pops each turn exactly once", () => {
    const { result } = renderHook(() => useComposerQueue());
    act(() => {
      result.current.enqueue(turn("only"));
    });

    act(() => {
      result.current.takeNext();
    });
    let second: unknown = "not-popped";
    act(() => {
      second = result.current.takeNext() as unknown;
    });
    expect(second).toBeNull();
    expect(result.current.items).toHaveLength(0);
  });

  it("removes a queued turn without sending it", () => {
    const { result } = renderHook(() => useComposerQueue());
    act(() => {
      result.current.enqueue(turn("keep"));
      result.current.enqueue(turn("drop"));
    });
    const id = result.current.items[1].id;

    act(() => {
      result.current.remove(id);
    });
    expect(result.current.items.map((item) => item.content)).toEqual(["keep"]);
  });

  it("refuses an empty turn", () => {
    const { result } = renderHook(() => useComposerQueue());
    let accepted = true;
    act(() => {
      accepted = result.current.enqueue(turn("   "));
    });
    expect(accepted).toBe(false);
    expect(result.current.items).toHaveLength(0);
  });
});

describe("Composer queue integration", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("queues instead of sending while a reply is streaming", () => {
    const onSubmit = vi.fn();
    const onQueue = vi.fn();

    function Harness() {
      const [value, setValue] = useState("follow-up question");
      const [model, setModel] = useState("Auto");
      return (
        <Composer
          value={value}
          onValueChange={setValue}
          model={model}
          onModelChange={setModel}
          onSubmit={onSubmit}
          isGenerating
          onStop={() => {}}
          onQueue={onQueue}
          queued={[]}
        />
      );
    }

    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: /queue message/i }));

    expect(onQueue).toHaveBeenCalledTimes(1);
    expect(onQueue.mock.calls[0][0]).toBe("follow-up question");
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("sends immediately when nothing is generating", () => {
    const onSubmit = vi.fn();
    const onQueue = vi.fn();

    function Harness() {
      const [value, setValue] = useState("straight to the model");
      const [model, setModel] = useState("Auto");
      return (
        <Composer
          value={value}
          onValueChange={setValue}
          model={model}
          onModelChange={setModel}
          onSubmit={onSubmit}
          onQueue={onQueue}
          queued={[]}
        />
      );
    }

    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: /send message/i }));

    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onQueue).not.toHaveBeenCalled();
  });
});
