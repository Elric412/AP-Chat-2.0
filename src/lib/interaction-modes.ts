/**
 * Interaction modes — the composer's primary selection.
 *
 * A mode is *what the turn is*, not how strong the model is. The model and its
 * capabilities are chosen separately (the composer's model control). A mode
 * only decides which runtime behaviour the turn gets, and never asks a model to
 * do something it cannot do: a research turn on a model without web grounding
 * degrades to a normal answer and says so.
 */

export type InteractionMode = 'chat' | 'research' | 'agent' | 'swarm';

export interface InteractionModeMeta {
  id: InteractionMode;
  label: string;
  description: string;
  /** Global shortcut, matching the Alt+1…4 bindings in use-keyboard. */
  shortcut: string;
  /** Short verb used by the streaming indicator. */
  activeLabel: string;
}

export const INTERACTION_MODES: readonly InteractionModeMeta[] = [
  {
    id: 'chat',
    label: 'Chat',
    description: 'Direct conversation with streaming replies.',
    shortcut: 'Alt+1',
    activeLabel: 'Chatting',
  },
  {
    id: 'research',
    label: 'Research',
    description: 'Live web research with cited sources.',
    shortcut: 'Alt+2',
    activeLabel: 'Researching',
  },
  {
    id: 'agent',
    label: 'Agent',
    description: 'Multi-turn: enable models to run iterative tool loops, self-correct errors, and execute multi-step problem solving.',
    shortcut: 'Alt+3',
    activeLabel: 'Working',
  },
  {
    id: 'swarm',
    label: 'Swarm',
    description: 'Agents swarm on what we have: coordinate parallel specialist agents into one answer.',
    shortcut: 'Alt+4',
    activeLabel: 'Coordinating',
  },
] as const;

export const DEFAULT_INTERACTION_MODE: InteractionMode = 'chat';
export const INTERACTION_MODE_STORAGE_KEY = 'byok:interaction-mode';

/** How much investigation a Research turn is allowed to buy. */
export type ResearchDepth = 'normal' | 'deep';

export interface ResearchDepthMeta {
  id: ResearchDepth;
  label: string;
  hint: string;
}

export const RESEARCH_DEPTHS: readonly ResearchDepthMeta[] = [
  { id: 'normal', label: 'Normal', hint: 'Focused, fast' },
  { id: 'deep', label: 'Deep', hint: 'Adaptive, multi-stage' },
] as const;

export const DEFAULT_RESEARCH_DEPTH: ResearchDepth = 'normal';
export const RESEARCH_DEPTH_STORAGE_KEY = 'byok:research-depth';

export function isResearchDepth(value: unknown): value is ResearchDepth {
  return value === 'normal' || value === 'deep';
}

export function readResearchDepth(): ResearchDepth {
  try {
    const stored = localStorage.getItem(RESEARCH_DEPTH_STORAGE_KEY);
    return isResearchDepth(stored) ? stored : DEFAULT_RESEARCH_DEPTH;
  } catch {
    return DEFAULT_RESEARCH_DEPTH;
  }
}

export function writeResearchDepth(depth: ResearchDepth): void {
  try {
    localStorage.setItem(RESEARCH_DEPTH_STORAGE_KEY, depth);
  } catch {
    /* a depth preference is not worth failing a turn over */
  }
}
export const MODE_BASE_HEIGHT = 28;

const MODE_IDS = new Set<string>(INTERACTION_MODES.map((mode) => mode.id));

export function isInteractionMode(value: unknown): value is InteractionMode {
  return typeof value === 'string' && MODE_IDS.has(value);
}

/** Read the last mode. Storage failures (private mode, quota) fall back to Chat. */
export function readInteractionMode(): InteractionMode {
  try {
    const stored = localStorage.getItem(INTERACTION_MODE_STORAGE_KEY);
    return isInteractionMode(stored) ? stored : DEFAULT_INTERACTION_MODE;
  } catch {
    return DEFAULT_INTERACTION_MODE;
  }
}

export function writeInteractionMode(mode: InteractionMode): void {
  try {
    localStorage.setItem(INTERACTION_MODE_STORAGE_KEY, mode);
  } catch {
    /* a mode preference is not worth failing a turn over */
  }
}

export function interactionModeMeta(mode: InteractionMode): InteractionModeMeta {
  return INTERACTION_MODES.find((entry) => entry.id === mode) ?? INTERACTION_MODES[0];
}

/** Why a mode could not use its full runtime, when it could not. */
export type ModeDegradation = 'no-web-search' | 'no-tool-use' | 'image-output';

export interface ModePolicyInput {
  mode: InteractionMode;
  /** Provider-native grounding (e.g. Anthropic's server search), not our tools. */
  supportsWebSearch: boolean;
  supportsToolUse: boolean;
  /** Image models answer with pixels; they cannot run a tool loop. */
  imageOutput?: boolean;
  /** The pre-existing Settings toggles, preserved for Chat turns. */
  legacyAgentMode?: boolean;
  legacyWebSearch?: boolean;
  /** The sandbox switch. Agent mode implies it; Chat and Swarm honour it. */
  legacySandbox?: boolean;
  /** Research only: how deep the engine is allowed to investigate. */
  researchDepth?: ResearchDepth;
}

export interface ModePolicy {
  mode: InteractionMode;
  /** The server run type this turn asks for. Research is its own runtime. */
  runType: 'chat' | 'agent' | 'research';
  /** Whether the runtime should offer tools and iterate. */
  agentMode: boolean;
  webSearchEnabled: boolean;
  /** Extra system-prompt section describing the mode's job. */
  directive: string;
  /** Set when the selected model cannot fully honour the mode. */
  degraded: ModeDegradation | null;
  /** Research only: the deterministic engine profile to execute. */
  researchProfile?: ResearchDepth;
}

/**
 * Whether a turn may offer search at all.
 *
 * `supportsWebSearch` only describes provider-native grounding. The harness
 * owns its own provider-agnostic web tools, which need nothing but tool use —
 * so a model without grounding can still search. Gating both on the native
 * flag made the search toggle do nothing on most models.
 */
export function supportsSearchCapability(capabilities: {
  supportsWebSearch?: boolean;
  supportsToolUse?: boolean;
}): boolean {
  return Boolean(capabilities.supportsWebSearch || capabilities.supportsToolUse);
}

function searchAvailable(input: ModePolicyInput): boolean {
  return supportsSearchCapability(input);
}

/** Research must never depend on the user's ordinary search preference. */
export function requiresWebSearch(mode: InteractionMode): boolean {
  return mode === 'research';
}

/** Effective search for a turn, including the non-negotiable research rule. */
export function effectiveWebSearch(mode: InteractionMode, preference: boolean): boolean {
  return requiresWebSearch(mode) || preference;
}

/**
 * Resolve the runtime shape of one turn. Swarm does not go through this path
 * (it is orchestrated by the swarm slice), so it maps to chat here defensively.
 */
export function resolveModePolicy(input: ModePolicyInput): ModePolicy {
  const { mode } = input;
  const base: Pick<ModePolicy, 'mode' | 'degraded' | 'directive'> = {
    mode,
    degraded: null,
    directive: '',
  };

  if (mode === 'swarm') {
    return {
      ...base,
      runType: 'chat',
      agentMode: false,
      webSearchEnabled: false,
    };
  }

  if (mode === 'research') {
    // Research is a distinct runtime, never chat with a different prompt. The
    // engine owns search and evidence; the selected model is only an optional
    // planning/summary advisor. An image model therefore degrades the advisor,
    // not the investigation route.
    return {
      ...base,
      runType: 'research',
      agentMode: false,
      webSearchEnabled: true,
      researchProfile: input.researchDepth ?? DEFAULT_RESEARCH_DEPTH,
      directive: '',
      degraded: input.imageOutput ? 'image-output' : null,
    };
  }

  if (input.imageOutput) {
    // Image generation is a modality, not a mode. The request still goes out,
    // but it cannot search or run tools — say so rather than faking a loop.
    return {
      ...base,
      runType: 'chat',
      agentMode: false,
      webSearchEnabled: false,
      degraded: mode === 'chat' ? null : 'image-output',
    };
  }

  if (mode === 'agent') {
    if (!input.supportsToolUse) {
      return {
        ...base,
        runType: 'chat',
        agentMode: false,
        webSearchEnabled: Boolean(input.legacyWebSearch && searchAvailable(input)),
        degraded: 'no-tool-use',
      };
    }
    return {
      ...base,
      runType: 'agent',
      agentMode: true,
      webSearchEnabled: Boolean(input.legacyWebSearch && searchAvailable(input)),
      directive: AGENT_DIRECTIVE,
    };
  }

  // Chat: preserve the existing settings toggles exactly as they were.
  const agentMode = Boolean(input.legacyAgentMode && input.supportsToolUse);
  return {
    ...base,
    runType: agentMode ? 'agent' : 'chat',
    agentMode,
    webSearchEnabled: Boolean(input.legacyWebSearch && searchAvailable(input)),
  };
}

/**
 * Budgets per mode. One table so the loop limit cannot drift between the hook
 * that starts a turn and the runner that enforces it.
 */
export interface TurnBudgetCaps {
  maxIterations: number;
  maxToolCalls: number;
  /** Input + output tokens for the whole turn. A stop here is reported. */
  maxTotalTokens: number;
}

export const MODE_BUDGETS: Readonly<Record<InteractionMode, TurnBudgetCaps>> = {
  chat: { maxIterations: 4, maxToolCalls: 8, maxTotalTokens: 120_000 },
  agent: { maxIterations: 12, maxToolCalls: 24, maxTotalTokens: 400_000 },
  research: { maxIterations: 6, maxToolCalls: 24, maxTotalTokens: 600_000 },
  swarm: { maxIterations: 12, maxToolCalls: 24, maxTotalTokens: 1_200_000 },
};

export interface TurnNotice {
  kind: ModeDegradation;
  message: string;
}

/**
 * What one turn may actually do. Compiled once, from the mode, the selected
 * model's capabilities and the user's stored switches — then consumed by the
 * request builder, the tool catalog and the swarm slice.
 *
 * Before this existed, `resolveModePolicy`, the swarm slice and the tool
 * catalog each decided independently, so a swarm started with search on could
 * still be told search was off.
 */
export interface TurnCapabilities {
  mode: InteractionMode;
  policy: ModePolicy;
  grants: {
    /** Tools may run at all (a tool loop exists). */
    tools: boolean;
    /** Web search tools may be offered. */
    search: boolean;
    /** Sandbox tools may be offered. */
    sandbox: boolean;
    /** Local memory may be read and written. */
    memory: boolean;
  };
  budgets: TurnBudgetCaps;
  notices: TurnNotice[];
}

export interface TurnCapabilityInput extends ModePolicyInput {
  memoryEnabled?: boolean;
}

const NOTICE_MESSAGES: Record<ModeDegradation, string> = {
  'no-tool-use': 'This model does not support tools. Agent answers as a normal chat turn.',
  'no-web-search': 'This model cannot search the web. Answers without live sources.',
  'image-output': 'Image models do not run research or agent loops. Generating an image instead.',
};

export function compileTurnCapabilities(input: TurnCapabilityInput): TurnCapabilities {
  const policy = resolveModePolicy(input);
  const budgets = MODE_BUDGETS[input.mode];

  // Swarm is orchestrated outside the policy path, so its grants come straight
  // from the same switches the slice used to read on its own — read here once.
  const search = input.mode === 'swarm'
    ? Boolean(input.legacyWebSearch && searchAvailable(input))
    : policy.webSearchEnabled;

  const sandbox = !input.supportsToolUse
    ? false
    : input.mode === 'agent'
      ? true
      : input.mode === 'swarm'
        ? Boolean(input.legacySandbox)
        : Boolean(input.legacySandbox);

  const tools = input.mode === 'research'
    ? searchAvailable(input)
    : input.mode === 'chat'
      ? policy.agentMode || search
      : input.supportsToolUse;

  const notices: TurnNotice[] = policy.degraded
    ? [{ kind: policy.degraded, message: NOTICE_MESSAGES[policy.degraded] }]
    : [];
  if (input.legacyWebSearch && !searchAvailable(input) && !notices.some((n) => n.kind === 'no-web-search')) {
    notices.push({ kind: 'no-web-search', message: NOTICE_MESSAGES['no-web-search'] });
  }

  return {
    mode: input.mode,
    policy,
    grants: { tools, search, sandbox, memory: input.memoryEnabled !== false },
    budgets,
    notices,
  };
}

export function researchDirective(depth: ResearchDepth): string {
  const shared = [
    '## Research mode',
    'Use the research engine for the investigation; do not substitute a plain',
    'web_search answer for it. Call `web_research` with the user\'s objective and',
    'the depth selected below. The engine returns a cited dossier whose findings',
    'are exact stored passages. Keep its citations attached to the claims they',
    'support, separate source statements from your synthesis, and report',
    'unresolved questions as unknown instead of filling gaps from memory. If the',
    'engine cannot access a source, say so rather than inventing one.',
  ];
  if (depth === 'deep') {
    return [
      ...shared,
      '',
      'Deep Research: first call `web_plan` with `profile: "deep"` and the',
      'objective. Show the compiled questions, scope and completion criteria to',
      'the user and invite edits. Only after they approve (or if they already told',
      'you to proceed without review) call `web_research` with `profile: "deep"`,',
      'the returned `run_id` and their edited `questions`. Do not spend the',
      'investigation budget before the plan is agreed. Use `research_inspect` to',
      'answer follow-ups from stored evidence, `research_continue` to revalidate a',
      'project later, and `research_control` only when the user asks to pause,',
      'resume or cancel.',
    ].join('\n');
  }
  return [
    ...shared,
    '',
    'Normal Research: call `web_research` once with `profile: "normal"` for a',
    'focused answer. Keep the final response concise: answer the question, cite',
    'the evidence, and name what remains uncertain.',
  ].join('\n');
}

const AGENT_DIRECTIVE = [
  '## Agent mode — plan, then execute',
  'You are the executor, not a narrator. Work the request to a verified finish.',
  '',
  'Plan first: only when you will execute multi-step tool work (files, code execution,',
  'or web research), call `update_plan` before your first action with 3–8 outcome-level',
  'steps (not a transcript of commands), each with a short stable id. Send the complete',
  'plan every time and keep unchanged step ids so the checklist updates in place.',
  'For direct design, architecture, analysis, or inline-code answers that require no',
  'tool calls, answer directly without calling `update_plan`.',
  '',
  'Mark progress as you go: `active` the moment you start a step, `done` the instant',
  'you have seen evidence it worked, `blocked` (with the reason you actually hit) when',
  'it cannot finish. One step is active at a time: a second active step is moved back',
  'to pending, so read the note and fix it rather than resending the same plan. A step',
  'is done because you checked, never because a call returned.',
  '',
  'Re-plan instead of pretending: when evidence changes the work, add, remove, relabel',
  'or reorder steps in the same call. The plan is a live contract with the user, so do',
  'not restate it in prose.',
  '',
  'Finish: verify the deliverable against the original request, then answer with what',
  'changed, how it was verified, and anything you could not verify.',
  'Before that answer, send one last `update_plan`: every step `done` or `blocked`,',
  'none left `active`. A step you leave active is shown to the user as unfinished.',
].join('\n');
