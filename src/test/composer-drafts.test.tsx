import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_DRAFT_KEY,
  clearComposerDraft,
  getComposerDraft,
  resetComposerDraftMemory,
  setComposerDraft,
} from "../lib/composer-draft";

const PREFIX = "byok:composer-draft:v1:";

describe("composer drafts", () => {
  beforeEach(() => {
    localStorage.clear();
    resetComposerDraftMemory();
    vi.resetModules();
  });

  it("keeps each conversation's draft separate", () => {
    setComposerDraft("first chat", "conv-a");
    setComposerDraft("second chat", "conv-b");

    expect(getComposerDraft("conv-a")).toBe("first chat");
    expect(getComposerDraft("conv-b")).toBe("second chat");
    expect(getComposerDraft("conv-c")).toBe("");
  });

  it("keeps the homepage draft separate from any conversation", () => {
    setComposerDraft("homepage idea");
    setComposerDraft("inside a chat", "conv-a");

    expect(getComposerDraft(DEFAULT_DRAFT_KEY)).toBe("homepage idea");
    expect(getComposerDraft("conv-a")).toBe("inside a chat");
  });

  it("survives a reload", async () => {
    setComposerDraft("unfinished sentence", "conv-reload");
    expect(localStorage.getItem(`${PREFIX}conv-reload`)).not.toBeNull();

    // A fresh module instance is what a page reload gives the app.
    const fresh = await import("../lib/composer-draft");
    expect(fresh.getComposerDraft("conv-reload")).toBe("unfinished sentence");
  });

  it("clears a draft only for the requested key", () => {
    setComposerDraft("keep", "conv-a");
    setComposerDraft("throw away", "conv-b");

    clearComposerDraft("conv-b");

    expect(getComposerDraft("conv-a")).toBe("keep");
    expect(getComposerDraft("conv-b")).toBe("");
  });

  it("applies a functional update to the stored text", () => {
    setComposerDraft("first", "conv-a");
    setComposerDraft((previous) => `${previous} second`, "conv-a");
    expect(getComposerDraft("conv-a")).toBe("first second");
  });

  it("ignores a delayed write from another tab", () => {
    setComposerDraft("newer local edit", "conv-a");

    window.dispatchEvent(
      new StorageEvent("storage", {
        key: `${PREFIX}conv-a`,
        newValue: JSON.stringify({ text: "older remote edit", at: 1 }),
      }),
    );

    expect(getComposerDraft("conv-a")).toBe("newer local edit");
  });

  it("adopts a newer write from another tab", () => {
    setComposerDraft("old", "conv-a");
    const later = Date.now() + 10_000;

    window.dispatchEvent(
      new StorageEvent("storage", {
        key: `${PREFIX}conv-a`,
        newValue: JSON.stringify({ text: "typed elsewhere", at: later }),
      }),
    );

    expect(getComposerDraft("conv-a")).toBe("typed elsewhere");
  });
});
