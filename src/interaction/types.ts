/**
 * Interaction Intelligence types.
 *
 * One typed decision describes what a user turn is, what it pragmatically
 * means, whether memory helps, and what effect it asks for, before any tool
 * is exposed, memory is recalled, plan is created, skill is selected, or
 * execution runtime is initialized. The mode is a capability ceiling, never
 * intent: these types state the requested interaction, not permission.
 */

import type { InteractionMode } from '../lib/interaction-modes';

export type CommunicationIntent =
  | 'conversation'
  | 'inquiry'
  | 'explanation'
  | 'context_sharing'
  | 'profile_import'
  | 'brainstorming'
  | 'recommendation'
  | 'comparison'
  | 'critique'
  | 'read_only_investigation'
  | 'planning'
  | 'action'
  | 'mission_control'
  | 'follow_up';

export type SpeechAct =
  | 'question'
  | 'assertion'
  | 'information_sharing'
  | 'explanation_request'
  | 'opinion_request'
  | 'instruction'
  | 'uncertainty'
  | 'suggestion'
  | 'criticism'
  | 'joke'
  | 'hypothetical'
  | 'reflection'
  | 'advice_seeking'
  | 'brainstorming'
  | 'continuation';

export type ConversationalPurpose =
  | 'informational_answer'
  | 'casual_conversation'
  | 'playful_exchange'
  | 'explanation'
  | 'thoughtful_reflection'
  | 'collaborative_exploration'
  | 'recommendation'
  | 'emotional_acknowledgement'
  | 'technical_analysis'
  | 'read_only_investigation'
  | 'execution';

export type ConversationalFrame =
  | 'literal'
  | 'hypothetical'
  | 'metaphorical'
  | 'fictional'
  | 'analogy'
  | 'sarcasm'
  | 'humor'
  | 'rhetorical'
  | 'roleplay'
  | 'quoted';

export type ExpectedResponseBehavior =
  | 'direct_answer'
  | 'conversational_contribution'
  | 'imaginative_answer'
  | 'concise_opinion'
  | 'detailed_analysis'
  | 'follow_up_question'
  | 'recommendation'
  | 'practical_action';

export type EmotionalTone =
  | 'neutral'
  | 'playful'
  | 'curious'
  | 'frustrated'
  | 'uncertain'
  | 'excited'
  | 'reflective'
  | 'disagreeing'
  | 'casual';

export type SocialPromptKind =
  | 'none'
  | 'icebreaker'
  | 'playful'
  | 'casual_personal'
  | 'opinion_seeking'
  | 'humorous_observation'
  | 'philosophical'
  | 'reflective'
  | 'light_teasing'
  | 'conversational_invitation'
  | 'indirect_frustration';

export type PerspectiveReferent = 'user' | 'assistant' | 'shared' | 'third_party' | 'abstract' | 'none';

export interface PronounReference {
  readonly token: string;
  readonly referent: PerspectiveReferent;
  readonly role: 'subject' | 'possessive' | 'object' | 'demonstrative';
}

export interface PerspectiveResolution {
  readonly primarySubject: PerspectiveReferent;
  readonly pronouns: readonly PronounReference[];
  readonly directedAtAssistant: boolean;
  readonly referencesUser: boolean;
  readonly asksAboutUserMemory: boolean;
  readonly asksAboutAssistantNature: boolean;
  readonly asksForSharedSynthesis: boolean;
  readonly reason: string;
}

export interface PragmaticUnderstanding {
  readonly speechActs: readonly SpeechAct[];
  readonly conversationalPurpose: ConversationalPurpose;
  readonly frame: ConversationalFrame;
  readonly secondaryFrames: readonly ConversationalFrame[];
  readonly expectedResponse: ExpectedResponseBehavior;
  readonly tone: EmotionalTone;
  readonly socialPrompt: SocialPromptKind;
  readonly perspective: PerspectiveResolution;
  readonly isNonLiteral: boolean;
  readonly isHypothetical: boolean;
  readonly confidence: number;
  readonly reason: string;
}

export type MemoryRelevanceCategory =
  | 'required'
  | 'clearly_useful'
  | 'potentially_useful'
  | 'unnecessary'
  | 'irrelevant'
  | 'sensitive_restricted'
  | 'unavailable';

export interface MemoryRelevanceDecision {
  readonly category: MemoryRelevanceCategory;
  readonly shouldRecall: boolean;
  readonly allowProfile: boolean;
  readonly allowMemoryTool: boolean;
  readonly allowStandingConstraints: boolean;
  readonly exposeDisclosure: boolean;
  readonly temporalScope: 'current' | 'historical' | 'both' | 'none';
  readonly reason: string;
}

export type RequestedEffect =
  | 'none'
  | 'read_only'
  | 'workspace_mutation'
  | 'external_side_effect'
  | 'persistent_mission';

export type ExecutionIntent =
  | 'none'
  | 'direct_response'
  | 'read_only_investigation'
  | 'bounded_action'
  | 'multi_step_agent'
  | 'research'
  | 'swarm'
  | 'mission_orchestration';

export type Explicitness = 'explicit' | 'delegated' | 'implied' | 'ambiguous' | 'not_requested';

export type RiskLevel = 'low' | 'medium' | 'high';

export type InteractionCapability =
  | 'web'
  | 'files'
  | 'code'
  | 'design'
  | 'skills'
  | 'memory'
  | 'planning'
  | 'mission';

export type SegmentType =
  | 'current_instruction'
  | 'profile_export'
  | 'historical_note'
  | 'quoted_text'
  | 'embedded_prompt'
  | 'document'
  | 'code'
  | 'error_message'
  | 'example'
  | 'delegated_requirement'
  | 'reference_material';

export type SegmentOrigin = 'user' | 'pasted' | 'quoted' | 'external' | 'system';

export type SegmentTrust = 'trusted_user' | 'authorized_delegated' | 'untrusted_reference';

export interface MessageSegment {
  readonly id: string;
  readonly type: SegmentType;
  readonly origin: SegmentOrigin;
  readonly trust: SegmentTrust;
  readonly isCurrentInstruction: boolean;
  readonly isReferenceData: boolean;
  readonly delegatedForExecution: boolean;
  readonly temporal: 'current' | 'historical' | 'timeless' | 'unknown';
  readonly text: string;
  readonly start: number;
  readonly end: number;
  readonly provenance: string;
}

export type ProfileImportCategory =
  | 'communication_preference'
  | 'interest'
  | 'current_project'
  | 'historical_project'
  | 'long_term_goal'
  | 'temporary_objective'
  | 'project_constraint'
  | 'learning_preference'
  | 'correction'
  | 'time_sensitive';

export type ProfileImportPredicate =
  | 'prefers'
  | 'dislikes'
  | 'works_on'
  | 'goal'
  | 'note'
  | 'constraint:never'
  | 'project_constraint'
  | 'uses_tool';

export interface ProfileImportItem {
  readonly statement: string;
  readonly category: ProfileImportCategory;
  readonly predicate: ProfileImportPredicate;
  readonly temporal: 'current' | 'historical' | 'time_sensitive';
  readonly volatility: 'permanent' | 'durable' | 'slow' | 'transient';
  readonly confidence: number;
}

export interface ProfileImportPlan {
  readonly detected: true;
  readonly sourceLabel: string;
  readonly items: readonly ProfileImportItem[];
  readonly skipped: number;
}

export interface InteractionGoal {
  readonly communicationIntent: CommunicationIntent;
  readonly requestedEffect: RequestedEffect;
  readonly executionIntent: ExecutionIntent;
  readonly explicitness: Explicitness;
  readonly summary: string;
}

export interface InteractionPlanHint {
  /** A plan belongs to this interaction (plan-only request or multi-step work). */
  readonly required: boolean;
  /** The user asked for a plan only; no step should be carried out. */
  readonly planOnly: boolean;
}

export interface InteractionDecision extends InteractionGoal {
  readonly mode: InteractionMode;
  readonly agentMode: boolean;
  readonly confidence: number;
  readonly reason: string;
  readonly risk: RiskLevel;
  readonly segments: readonly MessageSegment[];
  readonly currentInstructionText: string;
  readonly secondaryGoals: readonly InteractionGoal[];
  readonly requiredCapabilities: readonly InteractionCapability[];
  readonly deliverables: readonly string[];
  readonly constraints: readonly string[];
  readonly referencedProject?: string;
  readonly plan: InteractionPlanHint;
  readonly profileImport?: ProfileImportPlan;
  readonly ambiguities: readonly string[];
  /** True when the turn needs no side effects and no execution runtime. */
  readonly isConversation: boolean;
  readonly pragmatics: PragmaticUnderstanding;
  readonly memoryRelevance: MemoryRelevanceDecision;
}

export interface InteractionInput {
  readonly text: string;
  /** The user-selected mode, or the effective mode for this turn. */
  readonly mode?: InteractionMode;
  readonly agentMode?: boolean;
  readonly hasAttachments?: boolean;
  /** Recent conversation turns, oldest first, for follow-up resolution. */
  readonly recentUserTexts?: readonly string[];
  /** Explicit caller switch; false makes memory relevance return `unavailable`. */
  readonly memoryEnabled?: boolean;
  /** True when the turn is incognito and must not touch personal memory. */
  readonly incognito?: boolean;
}
