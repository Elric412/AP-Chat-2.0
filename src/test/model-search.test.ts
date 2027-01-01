import { describe, expect, it } from "vitest";

import { foldText, scoreText, searchModels } from "../lib/model-search";
import type { ComposerModel } from "../lib/models";

function model(overrides: Partial<ComposerModel> & Pick<ComposerModel, "key" | "name">): ComposerModel {
  return { aliases: [], thinkingLevels: ["none"], ...overrides };
}

describe("foldText", () => {
  it("flattens punctuation that nobody retypes faithfully", () => {
    expect(foldText("GPT-4o/mini (Preview)")).toBe("gpt 4o mini preview");
    expect(foldText("claude-sonnet-4.5")).toBe("claude sonnet 4 5");
  });

  it("drops diacritics and collapses whitespace", () => {
    expect(foldText("  Mistral   Large  ")).toBe("mistral large");
    expect(foldText("Gémini")).toBe("gemini");
  });
});

describe("scoreText", () => {
  it("ranks an exact name above a prefix above a substring", () => {
    const exact = scoreText("Gemini 3.8 Flash", "gemini 3.8 flash");
    const prefix = scoreText("Gemini 3.8 Flash", "gemini 3.8");
    const substring = scoreText("Gemini 3.8 Flash", "flash");
    expect(exact).toBeGreaterThan(prefix);
    expect(prefix).toBeGreaterThan(substring);
    expect(substring).toBeGreaterThan(0);
  });

  it("matches a run-together query against a punctuated name", () => {
    expect(scoreText("GPT 6.1 Sol", "gpt6.1")).toBeGreaterThan(0);
    expect(scoreText("Claude 4.5", "claude45")).toBeGreaterThan(0);
  });

  it("finds a distinctive word before the maker's name", () => {
    expect(scoreText("Claude Sonnet 4.5", "sonnet")).toBeGreaterThan(0);
  });

  it("finds every typed word in any order", () => {
    expect(scoreText("Claude Sonnet 4.5", "sonnet claude")).toBeGreaterThan(0);
  });

  it("does not guess at typos", () => {
    expect(scoreText("GPT 6 Astra", "gtp6")).toBe(0);
    expect(scoreText("Gemini 3.8 Flash", "zzz")).toBe(0);
  });

  it("returns zero for an empty query rather than matching everything", () => {
    expect(scoreText("GPT 6 Astra", "   ")).toBe(0);
  });
});

describe("searchModels", () => {
  const flash = model({ key: "gemini-3.8-flash", name: "3.8 Flash", fullName: "Gemini 3.8 Flash" });
  const astra = model({ key: "gpt-6-astra", name: "6 Astra", fullName: "GPT 6 Astra" });
  const lite = model({ key: "gemini-3.1-flash-lite", name: "3.1 Flash Lite", fullName: "Gemini 3.1 Flash Lite" });

  it("returns the catalog untouched for an empty query", () => {
    const models = [flash, astra, lite];
    expect(searchModels(models, "")).toBe(models);
  });

  it("searches full names, not only the row label", () => {
    const hits = searchModels([flash, astra, lite], "gemini");
    expect(hits.map((m) => m.key)).toEqual(["gemini-3.8-flash", "gemini-3.1-flash-lite"]);
  });

  it("keeps catalog order when two models score the same", () => {
    const hits = searchModels([flash, lite], "flash");
    expect(hits.map((m) => m.key)).toEqual(["gemini-3.8-flash", "gemini-3.1-flash-lite"]);
  });

  it("demotes a retired model but still returns it", () => {
    const retired = model({ key: "gpt-old", name: "GPT 6 Old", legacy: true });
    const current = model({ key: "gpt-new", name: "GPT 6 New" });
    const hits = searchModels([retired, current], "gpt");
    expect(hits.map((m) => m.key)).toEqual(["gpt-new", "gpt-old"]);
  });

  it("lets an exact hit on a retired model outrank a loose hit on a current one", () => {
    const retired = model({ key: "sol", name: "Sol", legacy: true });
    const current = model({ key: "sol-ultra", name: "Sol Ultra" });
    const hits = searchModels([current, retired], "sol");
    expect(hits.map((m) => m.key)).toEqual(["sol", "sol-ultra"]);
  });

  it("matches provider names through the company field", () => {
    const claude = model({
      key: "claude-opus",
      name: "Opus",
      fullName: "Claude Opus 4.8",
      company: "Anthropic",
    });
    expect(searchModels([flash, claude], "anthropic").map((m) => m.key)).toEqual(["claude-opus"]);
  });

  it("matches aliases", () => {
    const aliased = model({ key: "kimi-k2", name: "K2", aliases: ["moonshot"] });
    expect(searchModels([aliased, flash], "moonshot").map((m) => m.key)).toEqual(["kimi-k2"]);
  });
});
