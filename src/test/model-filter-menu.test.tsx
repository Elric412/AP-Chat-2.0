import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";

import { CAPABILITY_FILTERS, ModelFilterMenu, filterModels, providerNames } from "../components/whirl/model-filter-menu";
import type { ComposerModel } from "../lib/models";

function model(overrides: Partial<ComposerModel> & Pick<ComposerModel, "key" | "name">): ComposerModel {
  return { aliases: [], thinkingLevels: ["none"], ...overrides };
}

const flash = model({
  key: "gemini-3.8-flash",
  name: "3.8 Flash",
  provider: "google",
  company: "Google",
  vision: true,
  files: true,
  thinkingLevels: ["none", "low"],
});
const lite = model({
  key: "gemini-3.1-flash-lite",
  name: "3.1 Flash Lite",
  provider: "google",
  company: "Google",
  files: true,
});
const opus = model({
  key: "claude-opus",
  name: "Opus",
  provider: "anthropic",
  company: "Anthropic",
  vision: true,
  thinkingLevels: ["none", "high"],
});
const imagen = model({
  key: "imagen-3",
  name: "Image",
  provider: "google",
  company: "Google",
  imageOutput: true,
});

describe("filterModels", () => {
  it("returns every model when nothing is engaged", () => {
    expect(filterModels([flash, lite, opus, imagen], null, new Set())).toHaveLength(4);
  });

  it("filters by provider display name, not the provider id", () => {
    expect(filterModels([flash, opus], "Google", new Set()).map((m) => m.key)).toEqual([
      "gemini-3.8-flash",
    ]);
  });

  it("stacks capability filters with AND", () => {
    expect(
      filterModels([flash, lite], "Google", new Set(["vision", "thinking"])).map((m) => m.key),
    ).toEqual(["gemini-3.8-flash"]);
  });

  it("keeps image generators only under the image filter", () => {
    expect(filterModels([flash, imagen], null, new Set(["image"])).map((m) => m.key)).toEqual([
      "imagen-3",
    ]);
  });

  it("exposes the four capability filters the picker offers", () => {
    expect(CAPABILITY_FILTERS.map((filter) => filter.key)).toEqual([
      "vision",
      "files",
      "thinking",
      "image",
    ]);
  });
});

describe("providerNames", () => {
  it("lists each maker once, in first-seen order", () => {
    expect(providerNames([flash, opus, lite])).toEqual(["Google", "Anthropic"]);
  });

  it("falls back to the provider id when no company is set", () => {
    const bare = model({ key: "bare", name: "Bare", provider: "mistral" });
    expect(providerNames([bare])).toEqual(["mistral"]);
  });
});

describe("ModelFilterMenu", () => {
  it("renders a labelled trigger that is not marked active at rest", () => {
    render(
      <ModelFilterMenu
        models={[flash, opus]}
        provider={null}
        onProviderChange={() => {}}
        capabilities={new Set()}
        onCapabilitiesChange={() => {}}
      />,
    );
    expect(screen.getByRole("button", { name: "Filter models" })).toBeInTheDocument();
  });

  it("marks the trigger when a filter is engaged", () => {
    render(
      <ModelFilterMenu
        models={[flash, opus]}
        provider="Google"
        onProviderChange={() => {}}
        capabilities={new Set()}
        onCapabilitiesChange={() => {}}
      />,
    );
    expect(screen.getByRole("button", { name: "Filter models (active)" })).toBeInTheDocument();
  });
});
