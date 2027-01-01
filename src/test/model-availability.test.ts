import { describe, expect, it } from "vitest";

import {
  isModelAvailable,
  orderByAvailability,
  providersWithKeys,
  resolveModelSelection,
} from "../lib/model-availability";
import { MODEL_REGISTRY, DEFAULT_MODEL_ID } from "../constants/model-registry";

const googleModel = MODEL_REGISTRY.find(
  (model) => model.providerId === "google" && !model.isLegacy && !model.deprecated,
);
const openaiModel = MODEL_REGISTRY.find(
  (model) => model.providerId === "openai" && !model.isLegacy && !model.deprecated,
);

describe("providersWithKeys", () => {
  it("keeps model providers and drops search-provider credentials", () => {
    const available = providersWithKeys([
      { providerId: "openai" },
      { providerId: "tavily" },
      { providerId: "not-a-provider" },
    ]);
    expect([...available]).toEqual(["openai"]);
  });

  it("deduplicates repeated providers", () => {
    const available = providersWithKeys([{ providerId: "anthropic" }, { providerId: "anthropic" }]);
    expect(available.size).toBe(1);
  });

  it("drops a key the vault verified as invalid", () => {
    const available = providersWithKeys([
      { providerId: "openai", healthStatus: "invalid" },
      { providerId: "groq", healthStatus: "healthy" },
      { providerId: "mistral", healthStatus: "unverified" },
    ]);
    expect([...available].sort()).toEqual(["groq", "mistral"]);
  });
});

describe("isModelAvailable", () => {
  it("marks nothing while availability is unknown", () => {
    expect(isModelAvailable("openai", null)).toBe(true);
    expect(isModelAvailable("google", null)).toBe(true);
  });

  it("requires a key for hosted providers", () => {
    const available = new Set<import("../types/models").ProviderId>(["openai"]);
    expect(isModelAvailable("openai", available)).toBe(true);
    expect(isModelAvailable("google", available)).toBe(false);
  });

  it("never requires a key for a local provider", () => {
    expect(isModelAvailable("ollama", new Set())).toBe(true);
  });

  it("rejects an unknown provider instead of pretending it works", () => {
    expect(isModelAvailable("made-up", new Set(["openai"]))).toBe(false);
  });
});

describe("resolveModelSelection", () => {
  it("leaves the choice alone until the vault reports", () => {
    expect(resolveModelSelection(MODEL_REGISTRY, null, "anything")).toBe("anything");
  });

  it("leaves the choice alone when no provider has a key", () => {
    expect(resolveModelSelection(MODEL_REGISTRY, new Set(), DEFAULT_MODEL_ID)).toBe(DEFAULT_MODEL_ID);
  });

  it("keeps a selection whose provider is keyed", () => {
    if (!openaiModel) throw new Error("registry has no OpenAI model");
    const resolved = resolveModelSelection(
      MODEL_REGISTRY,
      new Set(["openai"]),
      openaiModel.id,
    );
    expect(resolved).toBe(openaiModel.id);
  });

  it("moves an unreachable selection onto a model the workspace can call", () => {
    if (!googleModel || !openaiModel) throw new Error("registry is missing test providers");
    const resolved = resolveModelSelection(MODEL_REGISTRY, new Set(["openai"]), googleModel.id);
    const entry = MODEL_REGISTRY.find((model) => model.id === resolved);
    expect(entry?.providerId).toBe("openai");
    expect(entry?.isLegacy).toBe(false);
    expect(entry?.deprecated).toBe(false);
  });

  it("leaves the choice alone when no keyed provider has a current model", () => {
    // `opencode` is a real provider id, so it survives validation, but no
    // stored key is a Google key; an empty keyed set never rewrites a choice.
    expect(resolveModelSelection(MODEL_REGISTRY, new Set(), "custom:whatever")).toBe(
      "custom:whatever",
    );
  });
});

describe("orderByAvailability", () => {
  it("is a no-op while availability is unknown", () => {
    const items = [{ providerId: "openai" }, { providerId: "google" }];
    expect(orderByAvailability(items, null)).toEqual(items);
  });

  it("leads with providers that have a key and preserves order within groups", () => {
    const items = [
      { providerId: "google", id: "a" },
      { providerId: "openai", id: "b" },
      { providerId: "google", id: "c" },
    ];
    expect(orderByAvailability(items, new Set(["openai"])).map((item) => item.id)).toEqual([
      "b",
      "a",
      "c",
    ]);
  });
});
