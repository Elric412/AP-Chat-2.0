import type { ApniEngine } from '../../apni/engine';
import type {
  ApniControlState,
  ApniMode,
  LearningPolicy,
  PolicyHistoryEntry,
  PreferenceDimension,
} from '../../apni/types';

export type ObservatoryLens =
  | 'observatory'
  | 'field'
  | 'competence'
  | 'evolution'
  | 'controls';

export type ControlsSectionAnchor =
  | 'mode'
  | 'preferences'
  | 'next-reply-rules'
  | 'privacy'
  | 'topics'
  | 'guardrails'
  | 'data';

export interface LensDef {
  readonly id: ObservatoryLens;
  readonly label: string;
  readonly shortLabel: string;
  readonly summary: string;
}

export const OBSERVATORY_LENSES: readonly LensDef[] = [
  {
    id: 'observatory',
    label: 'Overview',
    shortLabel: 'Overview',
    summary: 'What APNI-X is doing right now, how it learns from each chat, and what rules guide your next reply',
  },
  {
    id: 'field',
    label: 'Connections',
    shortLabel: 'Connections',
    summary: 'Which models, tools, and approaches have proven to work best together for your tasks',
  },
  {
    id: 'competence',
    label: 'Track Record',
    shortLabel: 'Track Record',
    summary: 'How reliably each model, tool, and strategy performs across different kinds of work',
  },
  {
    id: 'evolution',
    label: 'Activity',
    shortLabel: 'Activity',
    summary: 'Recent learning updates, recurring issues, suggested improvements, and saved workflows',
  },
  {
    id: 'controls',
    label: 'Rules & Controls',
    shortLabel: 'Controls',
    summary: 'Learning mode, preferences, active reply rules, privacy switches, safety guardrails, and data controls',
  },
];

const LEGACY_TAB_MAP: Readonly<Record<string, ObservatoryLens>> = {
  overview: 'observatory',
  observatory: 'observatory',
  network: 'field',
  field: 'field',
  connections: 'field',
  self: 'competence',
  competence: 'competence',
  'track-record': 'competence',
  timeline: 'evolution',
  proactive: 'evolution',
  recipes: 'evolution',
  evolution: 'evolution',
  activity: 'evolution',
  user: 'controls',
  intelligence: 'controls',
  preferences: 'controls',
  behaviour: 'controls',
  behavior: 'controls',
  controls: 'controls',
  governance: 'controls',
};

const LEGACY_SECTION_ANCHORS: Readonly<Record<string, ControlsSectionAnchor>> = {
  user: 'preferences',
  intelligence: 'preferences',
  preferences: 'preferences',
  behaviour: 'next-reply-rules',
  behavior: 'next-reply-rules',
  controls: 'mode',
  governance: 'privacy',
};

export function resolveLensFromParam(raw?: string): ObservatoryLens {
  if (!raw) return 'observatory';
  return LEGACY_TAB_MAP[raw.toLowerCase()] ?? 'observatory';
}

export function resolveSectionAnchorFromParam(raw?: string): ControlsSectionAnchor | null {
  if (!raw) return null;
  return LEGACY_SECTION_ANCHORS[raw.toLowerCase()] ?? null;
}

export interface ApniObservatoryView {
  readonly overview: ReturnType<ApniEngine['overview']>;
  readonly intelligence: ReturnType<ApniEngine['userIntelligence']>;
  readonly competence: ReturnType<ApniEngine['competence']>;
  readonly relationships: ReturnType<ApniEngine['relationships']>;
  readonly timeline: ReturnType<ApniEngine['timeline']>;
  readonly episodes: ReturnType<ApniEngine['episodes']>;
  readonly episodesSinceConsolidation: number;
  readonly policies: ReturnType<ApniEngine['policies']>;
  readonly latest: ReturnType<ApniEngine['latestPolicy']>;
  readonly friction: ReturnType<ApniEngine['friction']>;
  readonly recipes: ReturnType<ApniEngine['recipes']>;
  readonly proposals: ReturnType<ApniEngine['proposals']>;
  readonly suggestions: ReturnType<ApniEngine['proactiveFor']>;
  readonly controls: ApniControlState;
  readonly learningPolicy: LearningPolicy;
  readonly meta: ReturnType<ApniEngine['metaPreview']>;
}

export type LearningLoopStageId =
  | 'observe'
  | 'interpret'
  | 'adapt'
  | 'evaluate'
  | 'consolidate';

export interface EngineDescriptor {
  readonly id: string;
  readonly index: number;
  readonly name: string;
  readonly modulePath: string;
  readonly stage: LearningLoopStageId;
  readonly responsibility: string;
  readonly invariant: string;
  readonly targetLens: ObservatoryLens;
  readonly targetAnchor?: ControlsSectionAnchor;
}

export const APNI_ENGINES: readonly EngineDescriptor[] = [
  {
    id: 'preferences',
    index: 1,
    name: 'Preference Memory',
    modulePath: 'src/apni/preferences.ts',
    stage: 'observe',
    responsibility: 'Remembers how you like answers written and adjusts confidence as you confirm or correct them.',
    invariant: 'Never stores sensitive personal traits; your direct instructions always override guesses.',
    targetLens: 'controls',
    targetAnchor: 'preferences',
  },
  {
    id: 'self-model',
    index: 2,
    name: 'Performance Tracker',
    modulePath: 'src/apni/self-model.ts',
    stage: 'evaluate',
    responsibility: 'Measures how reliably each model, tool, or skill succeeds per task type, along with cost and speed.',
    invariant: 'Small sample sizes (< 3 runs) stay marked unknown instead of pretending certainty.',
    targetLens: 'competence',
  },
  {
    id: 'context',
    index: 3,
    name: 'Context Scoping',
    modulePath: 'src/apni/types.ts',
    stage: 'observe',
    responsibility: 'Keeps lessons tied to the right task and project so coding habits do not leak into unrelated chats.',
    invariant: 'Uses project and task context without ever storing raw chat transcripts.',
    targetLens: 'controls',
    targetAnchor: 'topics',
  },
  {
    id: 'relationships',
    index: 4,
    name: 'Pattern Connections',
    modulePath: 'src/apni/relationships.ts',
    stage: 'interpret',
    responsibility: 'Finds which combinations of tasks, models, and tools actually lead to better results.',
    invariant: 'Early coincidences cap at 50% confidence; at most 10 relevant links activate per turn.',
    targetLens: 'field',
  },
  {
    id: 'plasticity',
    index: 5,
    name: 'Improvement Consolidation',
    modulePath: 'src/apni/plasticity.ts',
    stage: 'consolidate',
    responsibility: 'Applies quick fixes immediately when you correct something, and reviews broader patterns in batches.',
    invariant: 'Background suggestions never change behaviour silently — they wait for proof or your approval.',
    targetLens: 'evolution',
  },
  {
    id: 'meta-controller',
    index: 6,
    name: 'Strategy Selector',
    modulePath: 'src/apni/meta-controller.ts',
    stage: 'interpret',
    responsibility: 'Decides before each reply whether to answer directly, ask a clarifying question, recall context, or adapt.',
    invariant: 'Checks privacy consent and safety rules before choosing any action.',
    targetLens: 'observatory',
  },
  {
    id: 'compiler',
    index: 7,
    name: 'Rule Compiler',
    modulePath: 'src/apni/compile.ts',
    stage: 'adapt',
    responsibility: 'Packages active preferences, tool warnings, and context limits into one locked snapshot for each reply.',
    invariant: 'Can never expand permissions or override safety limits; shadow and advisory modes hold learned changes back.',
    targetLens: 'controls',
    targetAnchor: 'next-reply-rules',
  },
  {
    id: 'experience',
    index: 8,
    name: 'Outcomes, Friction & Workflows',
    modulePath: 'src/apni/friction.ts + recipes.ts',
    stage: 'consolidate',
    responsibility: 'Records whether a task succeeded, spots recurring pain points, and saves repeatable workflows.',
    invariant: 'Stays quiet unless a suggestion is genuinely helpful; dismissed tips stay hidden.',
    targetLens: 'evolution',
  },
];

export const MODE_DESCRIPTIONS: Readonly<Record<ApniMode, {
  readonly label: string;
  readonly shortStatus: string;
  readonly summary: string;
  readonly learns: boolean;
  readonly appliesExplicit: boolean;
  readonly appliesLearned: boolean;
}>> = {
  off: {
    label: 'Off',
    shortStatus: 'paused',
    summary: 'Paused. Every chat uses standard defaults.',
    learns: false,
    appliesExplicit: false,
    appliesLearned: false,
  },
  shadow: {
    label: 'Shadow',
    shortStatus: 'your direct rules only',
    summary: 'Learns quietly in the background, but only follows rules you set directly.',
    learns: true,
    appliesExplicit: true,
    appliesLearned: false,
  },
  advisory: {
    label: 'Advisory',
    shortStatus: 'drafting ideas only',
    summary: 'Learns and prepares suggestions for you to review without changing replies yet.',
    learns: true,
    appliesExplicit: true,
    appliesLearned: false,
  },
  adaptive: {
    label: 'Adaptive',
    shortStatus: 'adapting replies',
    summary: 'Actively applies your confirmed preferences and proven patterns to future replies.',
    learns: true,
    appliesExplicit: true,
    appliesLearned: true,
  },
};

export interface TopicCategoryGroup {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly dimensions: readonly PreferenceDimension[];
}

export const PREFERENCE_TOPIC_GROUPS: readonly TopicCategoryGroup[] = [
  {
    id: 'writing-tone',
    label: 'Writing & Tone',
    description: 'How answers are structured, formatted, and pitched.',
    dimensions: [
      'detail_level',
      'conciseness',
      'explanation_style',
      'technical_depth',
      'tone',
      'output_structure',
      'delivery_style',
      'presentation_mode',
    ],
  },
  {
    id: 'communication',
    label: 'Questions & Updates',
    description: 'How often the assistant pauses to ask or share progress.',
    dimensions: [
      'clarification_frequency',
      'progress_updates',
      'explore_alternatives',
      'transparency',
      'proactive_assistance',
    ],
  },
  {
    id: 'autonomy',
    label: 'Planning & Independence',
    description: 'How much autonomy, planning, and checking you prefer.',
    dimensions: [
      'collaboration',
      'planning_preference',
      'independent_execution',
      'delegation',
      'verification_expectations',
      'checkpoints',
    ],
  },
  {
    id: 'workflows-tools',
    label: 'Workstyle & Tools',
    description: 'Coding, research, models, tools, and workspace conventions.',
    dimensions: [
      'coding_approach',
      'research_methodology',
      'debugging_preference',
      'design_preference',
      'tool_preference',
      'model_preference',
      'navigation_preference',
      'feature_usage',
      'project_convention',
      'task_instruction',
    ],
  },
];

export const META_ACTION_COPY: Readonly<Record<string, { readonly label: string; readonly hint: string }>> = {
  DIRECT: { label: 'Answer directly', hint: 'Respond right away using standard context' },
  RETRIEVE: { label: 'Check saved memory', hint: 'Pull matching project & preference context first' },
  CLARIFY: { label: 'Ask a quick question', hint: 'Resolve missing requirements before acting' },
  ADAPT: { label: 'Apply tailored style', hint: 'Shape tone and depth from confirmed rules' },
  REFLECT: { label: 'Double-check work', hint: 'Review reasoning against past pitfalls' },
  CONSOLIDATE: { label: 'Review recent batch', hint: 'Summarize recurring patterns from recent chats' },
  EVALUATE: { label: 'Verify outcomes', hint: 'Compare candidate strategies safely' },
  DEFER: { label: 'Wait for input', hint: 'Hold changes until you confirm direction' },
  PROPOSE: { label: 'Suggest an idea', hint: 'Offer a high-confidence workflow improvement' },
};

export function formatMetaActionLabel(action: string): string {
  return META_ACTION_COPY[action]?.label ?? humanizeToken(action.toLowerCase());
}

export function formatRelativeTime(epochMs: number, now = Date.now()): string {
  const diff = Math.max(0, now - epochMs);
  const seconds = Math.floor(diff / 1000);
  if (seconds < 45) return 'just now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 14) return `${days}d ago`;
  return new Date(epochMs).toLocaleDateString();
}

export function formatDateTime(epochMs: number): string {
  return new Date(epochMs).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function humanizeToken(raw: string): string {
  return raw.replace(/_/g, ' ');
}

export function formatDimensionLabel(dimension: PreferenceDimension | string): string {
  const text = dimension.replace(/_/g, ' ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export function timelineFamily(
  kind: PolicyHistoryEntry['kind'],
): 'belief' | 'policy' | 'episode' | 'proposal' | 'friction' | 'control' {
  switch (kind) {
    case 'belief_updated':
    case 'belief_retracted':
    case 'correction_learned':
      return 'belief';
    case 'compiled':
    case 'rolled_back':
      return 'policy';
    case 'episode_recorded':
    case 'relationship_updated':
      return 'episode';
    case 'proposal_created':
    case 'proposal_promoted':
    case 'proposal_rejected':
      return 'proposal';
    case 'friction_detected':
      return 'friction';
    case 'consent_changed':
      return 'control';
  }
}
