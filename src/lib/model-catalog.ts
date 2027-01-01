import { useMemo } from "react";
import type { ComposerModel, ThinkingLevel } from "./models";
import { MODEL_REGISTRY } from "../constants/model-registry";
import { PROVIDER_META } from "../constants/provider-meta";
import { isModelAvailable } from "./model-availability";
import { useAvailableProviders } from "../hooks/use-available-providers";

/**
 * The composer's naming tiers. They are routing presets resolved by
 * `resolveModelId` onto concrete registry models, not separate products.
 */
export const DEFAULT_COMPOSER_MODELS: ComposerModel[] = [
  {
    key: "Auto",
    name: "Auto",
    fullName: "Gemini Auto Router",
    aliases: ["auto", "smart", "default"],
    thinkingLevels: ["none", "low", "medium", "high", "x-high"],
    autoGates: true,
    vision: true,
    files: true,
    provider: "google",
    company: "Google",
  },
  {
    key: "Fast",
    name: "Fast",
    fullName: "Gemini 3.1 Flash Lite",
    aliases: ["fast", "flash", "quick", "3.8-flash", "flash-lite"],
    thinkingLevels: ["none", "low", "medium", "high", "x-high"],
    vision: true,
    files: true,
    provider: "google",
    company: "Google",
  },
  {
    key: "Heavy",
    name: "Heavy",
    fullName: "Gemini 3.1 Pro",
    aliases: ["heavy", "pro", "deep"],
    thinkingLevels: ["none", "low", "medium", "high", "x-high"],
    vision: true,
    files: true,
    provider: "google",
    company: "Google",
  },
  {
    key: "Max",
    name: "Max",
    fullName: "Gemini 4 Argon",
    aliases: ["max", "argon", "gemini-4", "flagship"],
    thinkingLevels: ["none", "low", "medium", "high", "x-high"],
    vision: true,
    files: true,
    provider: "google",
    company: "Google",
  },
  {
    key: "Image",
    name: "Image",
    fullName: "Nano Banana 2.1",
    aliases: ["image", "banana", "nano-banana", "draw", "photo"],
    thinkingLevels: ["none"],
    imageOutput: true,
    provider: "google",
    company: "Google",
  },
  {
    key: "gemini-4-argon",
    name: "4 Argon",
    fullName: "Gemini 4 Argon",
    aliases: ["argon", "gemini-4", "max"],
    thinkingLevels: ["none", "low", "medium", "high", "x-high"],
    vision: true,
    files: true,
    provider: "google",
    company: "Google",
  },
  {
    key: "gemini-3.1-flash-lite",
    name: "3.1 Flash Lite",
    fullName: "Gemini 3.1 Flash Lite",
    aliases: ["3.1", "lite", "flash-lite", "fast"],
    thinkingLevels: ["none", "low", "medium", "high", "x-high"],
    vision: true,
    files: true,
    provider: "google",
    company: "Google",
  },
  {
    key: "gemini-3.8-flash",
    name: "3.8 Flash",
    fullName: "Gemini 3.8 Flash",
    aliases: ["3.8", "latest"],
    thinkingLevels: ["none", "low", "medium", "high", "x-high"],
    vision: true,
    files: true,
    provider: "google",
    company: "Google",
  },
  {
    key: "gemini-3.7-flash",
    name: "3.7 Flash",
    fullName: "Gemini 3.7 Flash",
    aliases: ["3.7", "flash-preview", "thinking"],
    thinkingLevels: ["none", "low", "medium", "high", "x-high"],
    vision: true,
    files: true,
    legacy: true,
    provider: "google",
    company: "Google",
  },
];

/** Plan-routing presets that used to be presented as models. Stored
 *  preferences still resolve, but the picker no longer offers them. */
const LEGACY_COMPOSER_TIERS = new Set(["auto", "fast", "heavy", "max", "image"]);

export function isLegacyComposerTier(key: string): boolean {
  return LEGACY_COMPOSER_TIERS.has(key.trim().toLowerCase());
}

export function useComposerModels(): ComposerModel[] {
  const available = useAvailableProviders();

  return useMemo(() => {
    const defaultKeys = new Set(DEFAULT_COMPOSER_MODELS.map((m) => m.key));
    const registryModels: ComposerModel[] = MODEL_REGISTRY.filter(
      (m) => !defaultKeys.has(m.id)
    ).map((m) => {
      const thinkingLevels: ThinkingLevel[] = m.capabilities.supportsThinking
        ? ["none", "low", "medium", "high", "x-high"]
        : ["none"];
      return {
        key: m.id,
        name: m.displayName.replace(/^(Gemini|Claude|GPT|DeepSeek|Mistral|Kimi|Cohere|Groq|Together|GLM|Minimax)\s+/i, ""),
        fullName: m.displayName,
        aliases: [m.id, m.displayName.toLowerCase()],
        thinkingLevels,
        autoGates: false,
        vision: m.capabilities.supportsVision,
        files: true,
        imageOutput: m.modalities.output.includes("image"),
        legacy: m.isLegacy || m.deprecated,
        provider: m.providerId,
        company: PROVIDER_META[m.providerId]?.displayName ?? m.providerId,
        available: isModelAvailable(m.providerId, available),
      };
    });

    const tiers = DEFAULT_COMPOSER_MODELS.map((model) => ({
      ...model,
      available: model.provider ? isModelAvailable(model.provider, available) : true,
    }));

    return [...tiers, ...registryModels];
  }, [available]);
}
