/**
 * Context integrity contracts.
 *
 * AP-Chat treats every piece of context as a typed record with an explicit
 * origin, authority and usage rule instead of concatenating untyped strings
 * into prompts. The six categories below are the load-bearing distinction:
 * current instructions, active project context, conversation continuity,
 * long-term memory, internal execution metadata and generated information.
 *
 * Only `current_user_instruction` records may define what the user asked for.
 * Internal execution metadata and generated information are never allowed to
 * become user requirements or domain facts.
 */

/** The six provenance categories the integrity model distinguishes. */
export type ContextCategory =
  | 'current_user_instruction'
  | 'active_project'
  | 'conversation_continuity'
  | 'long_term_memory'
  | 'internal_execution'
  | 'generated_information';

/**
 * Authority answers "what may this record do?".
 *
 * - `instruction`: defines requirements/constraints for this turn.
 * - `project`: established project specification; applies only to that project.
 * - `continuity`: prior conversation material; context, never new requirements.
 * - `historical`: long-term memory; evidence about the user, never instructions.
 * - `control`: orchestration/planning/verification state; never user-facing facts.
 * - `generated`: model or agent output; may be used as draft/analysis, never
 *   attributed to the user and never treated as verified without evidence.
 */
export type ContextAuthority =
  | 'instruction'
  | 'project'
  | 'continuity'
  | 'historical'
  | 'control'
  | 'generated';

/** One typed context record. Small enough to render, rich enough to audit. */
export interface ContextRecord {
  readonly id: string;
  readonly category: ContextCategory;
  readonly authority: ContextAuthority;
  /** Who produced it: `user`, `planner`, `memory`, `agent:writer`, `verifier`, … */
  readonly source: string;
  /** Human-readable origin chain, e.g. `palimpsest:claim/123` or `oqr:explorer`. */
  readonly provenance: string;
  /** Where it applies: `turn`, `project:<id>`, `run:<id>`, `conversation:<id>`. */
  readonly scope: string;
  readonly content: string;
  /** Relevance to the current task in [0, 1]. */
  readonly relevance: number;
  /** Confidence in the record's accuracy in [0, 1]. */
  readonly confidence: number;
  /** True when the record may inform the current task. */
  readonly taskRelevant: boolean;
  /** True when it may appear in the user-facing answer. */
  readonly userFacing: boolean;
  /** True when it may be quoted as a requirement/constraint from the user. */
  readonly userAttributed: boolean;
  readonly tags?: readonly string[];
  readonly createdAt?: number;
}

export interface ContextBundle {
  readonly records: readonly ContextRecord[];
  readonly excluded: ReadonlyArray<{ id: string; reason: string }>;
  readonly conflicts: readonly ContextConflict[];
}

export interface ContextConflict {
  readonly winnerId: string;
  readonly loserId: string;
  readonly reason: string;
}

export type TaskIntent =
  | 'creative_writing'
  | 'conversation'
  | 'simple_factual_explanation'
  | 'explanation_tutoring'
  | 'math_problem'
  | 'coding_implementation'
  | 'project_implementation'
  | 'debugging'
  | 'research_investigation'
  | 'planning_brainstorming'
  | 'data_analysis'
  | 'document_creation'
  | 'explicit_command_execution'
  | 'explicit_skill_invocation'
  | 'complex_mission';

export type RoutingToolRequirement = 'run_shell' | 'read_file' | 'write_file' | 'list_files' | 'web_search' | 'load_skill' | 'read_skill_file' | string;

export interface RejectedSkillDecision {
  readonly id: string;
  readonly name?: string;
  readonly reason: string;
  readonly score?: number;
}

/**
 * Inspectable record of how a request was classified and routed. Written to
 * diagnostics for every invocation so a decision can be reconstructed later
 * without reading the model's mind.
 */
export interface RoutingTrace {
  readonly detectedIntent: TaskIntent;
  readonly intentConfidence: number;
  readonly executionStrategy: ExecutionStrategy;
  readonly strategyExplicit: boolean;
  readonly reason: string;
  readonly explicitSkillsRequested: readonly string[];
  readonly automaticallyConsideredSkills: readonly string[];
  readonly selectedSkills: readonly string[];
  readonly rejectedSkills: readonly RejectedSkillDecision[];
  readonly toolsRequired: readonly RoutingToolRequirement[];
  readonly externalExecutionRequired: boolean;
  readonly capabilitiesAvailable: readonly string[];
  readonly explicitCommand?: string;
}

export interface IntentSignal {
  readonly id: string;
  readonly weight: number;
  readonly evidence?: string;
}

export type TaskComplexity = 'simple' | 'moderate' | 'complex';
export type TaskContinuity = 'new' | 'continuation';

export interface TaskIntentClassification {
  readonly intent: TaskIntent;
  /** Confidence in [0, 1]. */
  readonly confidence: number;
  readonly signals: readonly IntentSignal[];
  readonly complexity: TaskComplexity;
  readonly continuity: TaskContinuity;
  readonly creative: boolean;
  readonly requiresTools: boolean;
  readonly requiresVerification: boolean;
  readonly outputMode: 'prose' | 'conversational' | 'structured' | 'code' | 'artifact';
  /** Set when the request is a simple single-deliverable task. */
  readonly singleDeliverable: boolean;
  /** Exact command the user asked to run, when one was named explicitly. */
  readonly explicitCommand?: string;
  /** Skills the user named explicitly (already normalised). */
  readonly explicitSkills?: readonly string[];
  /** Tools this request needs to be honest. */
  readonly toolsRequired?: readonly RoutingToolRequirement[];
  /** True when the request cannot be satisfied without executing something. */
  readonly externalExecutionRequired?: boolean;
}

export type ExecutionStrategy = 'direct' | 'agent' | 'research' | 'swarm';

export interface ExecutionRoutingDecision {
  readonly strategy: ExecutionStrategy;
  /** True when the user explicitly selected the mode; never overridden silently. */
  readonly explicit: boolean;
  readonly reason: string;
  /**
   * Roster shape for swarm execution. `creative` builds a writer/editor pair;
   * `technical` builds the scout/builder/reviewer roster; `single` keeps one
   * worker. Internal only.
   */
  readonly swarmProfile: 'creative' | 'technical' | 'single';
  readonly intent: TaskIntentClassification;
  /** Inspectable routing decision trace. */
  readonly trace?: RoutingTrace;
}

export type VerificationMode = 'none' | 'artifact' | 'evidence' | 'creative_quality';

export interface OutputContract {
  readonly intent: TaskIntent;
  readonly label: string;
  /** What the user is actually owed. */
  readonly deliverable: string;
  /** Preferred shape, in plain language (not a template to fill mechanically). */
  readonly structure: readonly string[];
  /** Things that must not appear in the deliverable. */
  readonly prohibited: readonly string[];
  readonly lengthGuidance: string;
  readonly allowRequirementsMatrix: boolean;
  readonly allowAssumptionsTable: boolean;
  /** Whether execution/verification diagnostics may be appended to the answer. */
  readonly allowDiagnosticsFooter: boolean;
  readonly verificationMode: VerificationMode;
  /** Contract-specific instruction appended to the synthesizer system prompt. */
  readonly synthesisDirective: string;
  /** True when invention inside the artifact is expected (fiction, brainstorming). */
  readonly expectsInvention: boolean;
}

export type AxisVerdict = 'yes' | 'no' | 'unknown' | 'not_applicable';

export interface VerificationAxes {
  /** Did the execution finish without crashing or aborting? */
  readonly executionCompleted: boolean;
  /** Did the output satisfy the stated requirements? */
  readonly requirementsSatisfied: AxisVerdict;
  /** Is factual content verified, unverified, or irrelevant (creative)? */
  readonly factualCorrectness: 'verified' | 'unverified' | 'not_applicable';
  /** Is the requested artifact structurally valid? */
  readonly artifactValid: 'valid' | 'invalid' | 'not_applicable' | 'unknown';
  /** Does creative output satisfy the request? */
  readonly creativeQuality: 'satisfies_request' | 'needs_revision' | 'not_applicable' | 'unknown';
  /** Was the result checked by an independent verifier with evidence? */
  readonly independentlyVerified: boolean;
  /** Can the final response be shown to the user as-is? */
  readonly finalResponseReady: boolean;
}

export interface ResponseQualityReport {
  readonly intent: TaskIntent;
  /** Internal control-plane terms found in the user-facing text. */
  readonly internalLeakage: readonly string[];
  /** Phrases that attribute agent assumptions to the user. */
  readonly falseUserAttribution: readonly string[];
  /** Diagnostics/footer markers that leaked into the answer. */
  readonly leakedDiagnostics: readonly string[];
  readonly hasDeliverable: boolean;
  readonly lengthChars: number;
  readonly lengthInBounds: boolean;
  readonly contractViolations: readonly string[];
  readonly score: number;
}

export interface FrozenScenario {
  readonly id: string;
  readonly category: string;
  readonly task: string;
  readonly expectedIntent: TaskIntent;
  readonly expectedStrategy?: ExecutionStrategy;
  readonly selectedMode?: 'chat' | 'agent' | 'research' | 'swarm';
  readonly forceSwarm?: boolean;
  readonly continuity?: TaskContinuity;
  readonly memoryBlock?: string;
  readonly recentTurns?: readonly string[];
  readonly draft?: string;
  readonly forbiddenInOutput?: readonly string[];
  readonly requiredInOutput?: readonly string[];
}
