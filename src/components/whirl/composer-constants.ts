import type { QueuedTurn } from "./composer-queue";

export const MIN_TEXTAREA_HEIGHT_PX = 28;
export const MAX_TEXTAREA_HEIGHT_PX = 160;
/** Caps composer textarea height on short viewports (e.g. mobile soft keyboard open). */
export const MAX_TEXTAREA_VIEWPORT_RATIO = 0.28;

/** Default compact height of the mode and control elements */
export const MODE_BASE_HEIGHT = 28;

export const MODE_PLACEHOLDERS: Record<string, string> = {
  chat: "Ask anything…",
  research: "Search the web and cite live sources…",
  agent: "Multi-turn agent: execute tools, self-correct & solve…",
  swarm: "Agents swarm on what we have…",
};

export const NO_QUEUED: QueuedTurn[] = [];

export const CONTROL_GAP_PX = 6;
export const CONTROLS_ROW_PX = 38;

export const EXPAND_BUFFER_PX = 16;
export const COLLAPSE_BUFFER_PX = 40;

export const PASTE_AS_FILE_THRESHOLD = 300;

export const MORPH_SPRING = {
  type: "spring",
  stiffness: 1100,
  damping: 60,
  mass: 0.45,
} as const;

export const FACE_SWAP = {
  initial: { opacity: 0 },
  animate: {
    opacity: 1,
    transition: { duration: 0.14, ease: [0.23, 1, 0.32, 1], delay: 0.04 },
  },
  exit: { opacity: 0, transition: { duration: 0.075, ease: [0.23, 1, 0.32, 1] } },
} as const;
