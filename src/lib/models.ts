import type { ProviderId } from "../types/models";

export type ThinkingLevel = "none" | "low" | "medium" | "high" | "x-high";

export const THINKING_LABELS: Record<ThinkingLevel, string> = {
  none: "Off",
  low: "Low",
  medium: "Medium",
  high: "High",
  "x-high": "Extra High",
};

/** One line per level, read out under the reasoning slider. */
export const THINKING_HINTS: Record<ThinkingLevel, string> = {
  none: "Answers straight away",
  low: "A quick pass for simple asks",
  medium: "Balanced depth and speed",
  high: "Deeper, slower reasoning",
  "x-high": "Maximum depth, slowest",
};

export type ComposerModel = {
  key: string;
  name: string;
  fullName?: string;
  aliases: string[];
  thinkingLevels: ThinkingLevel[];
  autoGates?: boolean;
  vision?: boolean;
  files?: boolean;
  imageOutput?: boolean;
  whiteLabel?: boolean;
  legacy?: boolean;
  provider?: ProviderId;
  /** The maker's display name, used by search and the provider filter. */
  company?: string;
  /**
   * Whether this workspace can reach the model. `undefined` means the vault
   * has not reported availability yet, and nothing should be dimmed.
   */
  available?: boolean;
};

export const DEFAULT_MODEL_KEY = "Auto";
export const FREE_MODEL_KEY = "Fast";

export function isCustomModelKey(key: string): boolean {
  return key.startsWith("custom:") || key.includes("/");
}

export { resolveModelId, findModel } from "../constants/model-registry";
