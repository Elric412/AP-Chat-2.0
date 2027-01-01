import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router-dom";
import { useKeyboard } from "../hooks/use-keyboard";
import { useAppStore } from "../store";

function wrapper({ children }: { children: ReactNode }) {
  return <MemoryRouter>{children}</MemoryRouter>;
}

describe("global keyboard shortcuts", () => {
  beforeEach(() => {
    useAppStore.setState({ theme: "system", resolvedTheme: "dark" });
    document.body.innerHTML = "";
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("opens the shortcut reference with ?", () => {
    const { result } = renderHook(() => useKeyboard(), { wrapper });
    expect(result.current.shortcutsOpen).toBe(false);

    fireEvent.keyDown(window, { key: "?" });

    expect(result.current.shortcutsOpen).toBe(true);
  });

  it("does not treat ? as a shortcut while typing", () => {
    const { result } = renderHook(() => useKeyboard(), { wrapper });
    const input = document.createElement("textarea");
    document.body.appendChild(input);

    fireEvent.keyDown(input, { key: "?" });

    expect(result.current.shortcutsOpen).toBe(false);
  });

  it("toggles the theme with the declared shortcut", () => {
    renderHook(() => useKeyboard(), { wrapper });

    fireEvent.keyDown(window, { key: "t", metaKey: true, shiftKey: true });

    expect(useAppStore.getState().theme).toBe("light");
  });

  it("focuses the composer with Ctrl/Cmd+L", () => {
    renderHook(() => useKeyboard(), { wrapper });
    const textarea = document.createElement("textarea");
    textarea.setAttribute("data-composer-textarea", "true");
    textarea.value = "hello";
    document.body.appendChild(textarea);

    fireEvent.keyDown(window, { key: "l", metaKey: true });

    expect(document.activeElement).toBe(textarea);
  });

  it("asks the open conversation to search with Ctrl/Cmd+Shift+F", () => {
    renderHook(() => useKeyboard(), { wrapper });
    const listener = vi.fn();
    window.addEventListener("byok:search-conversation", listener);

    fireEvent.keyDown(window, { key: "f", metaKey: true, shiftKey: true });

    expect(listener).toHaveBeenCalledTimes(1);
    window.removeEventListener("byok:search-conversation", listener);
  });
});
