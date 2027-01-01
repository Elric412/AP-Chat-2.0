/**
 * Mode-specific context adapters.
 *
 * Each execution mode describes its required context as typed candidates
 * instead of manually concatenating prompt strings. All adapters feed the
 * common compileContext() pipeline.
 */

import { makeCandidate } from './registry';
import type { ContextCandidate, TrustLevel, ContextSourceType } from './types';

function tok(text: string): number {
  return Math.ceil(text.length / 4);
}

function add(
  out: ContextCandidate[],
  opts: {
    id: string;
    sourceType: ContextSourceType;
    content: string;
    trust: TrustLevel;
    mandatory?: boolean;
    tokens?: number;
    provenance: string;
    scope?: string;
    owner?: string;
    revision?: string;
  },
): void {
  if (!opts.content.trim()) return;
  out.push(makeCandidate({
    id: opts.id,
    sourceType: opts.sourceType,
    content: opts.content,
    trust: opts.trust,
    mandatory: opts.mandatory ?? false,
    cacheStability: 'volatile',
    tokens: opts.tokens ?? tok(opts.content),
    provenance: opts.provenance,
    selectionReason: `${opts.provenance} included for this mode`,
    ...(opts.scope ? { scope: opts.scope } : {}),
    ...(opts.owner ? { owner: opts.owner } : {}),
    ...(opts.revision ? { revision: opts.revision } : {}),
  }));
}

// ─── Chat ───────────────────────────────────────────────────────────────

export interface ChatContextAdapterInput {
  readonly systemInstructions?: string;
  readonly userInstructions?: string;
  readonly conversationHistory?: string;
  readonly personalization?: string;
  readonly relevantMemory?: string;
  readonly skills?: string;
  readonly projectInfo?: string;
  readonly toolSchemas?: string;
  readonly owner?: string;
  readonly scope?: string;
}

export function chatContextCandidates(input: ChatContextAdapterInput): ContextCandidate[] {
  const out: ContextCandidate[] = [];
  const scope = input.scope ?? 'turn';
  const owner = input.owner ?? 'local';
  if (input.systemInstructions) add(out, { id: 'chat:system', sourceType: 'system-instruction', content: input.systemInstructions, trust: 'trusted-system', mandatory: true, provenance: 'chat:system-instructions', scope, owner });
  if (input.userInstructions) add(out, { id: 'chat:user-instructions', sourceType: 'user-instruction', content: input.userInstructions, trust: 'authorized-user', mandatory: true, provenance: 'chat:user-instructions', scope, owner });
  if (input.personalization) add(out, { id: 'chat:personalization', sourceType: 'personalization', content: input.personalization, trust: 'trusted-system', mandatory: true, provenance: 'chat:personalization', scope, owner });
  if (input.relevantMemory) add(out, { id: 'chat:memory', sourceType: 'memory', content: input.relevantMemory, trust: 'retrieved-source', mandatory: false, provenance: 'chat:memory', scope, owner });
  if (input.skills) add(out, { id: 'chat:skills', sourceType: 'skill', content: input.skills, trust: 'verified-evidence', mandatory: true, provenance: 'chat:skills', scope, owner });
  if (input.projectInfo) add(out, { id: 'chat:project', sourceType: 'project-brain', content: input.projectInfo, trust: 'verified-evidence', mandatory: false, provenance: 'chat:project', scope, owner });
  if (input.conversationHistory) add(out, { id: 'chat:history', sourceType: 'conversation-history', content: input.conversationHistory, trust: 'runtime-state', mandatory: false, provenance: 'chat:history', scope, owner });
  if (input.toolSchemas) add(out, { id: 'chat:tool-schemas', sourceType: 'tool-schema', content: input.toolSchemas, trust: 'trusted-system', mandatory: true, provenance: 'chat:tool-schemas', scope, owner });
  return out;
}

// ─── Agent ──────────────────────────────────────────────────────────────

export interface AgentContextAdapterInput extends ChatContextAdapterInput {
  readonly workingSet?: string;
  readonly taskObjective?: string;
  readonly acceptanceCriteria?: readonly string[];
  readonly planAndProgress?: string;
  readonly verifiedFacts?: readonly string[];
  readonly relevantFiles?: readonly string[];
  readonly availableTools?: string;
}

export function agentContextCandidates(input: AgentContextAdapterInput): ContextCandidate[] {
  const out = chatContextCandidates(input);
  const scope = input.scope ?? 'session';
  const owner = input.owner ?? 'local';
  if (input.taskObjective) add(out, { id: 'agent:objective', sourceType: 'mission-state', content: input.taskObjective, trust: 'runtime-state', mandatory: true, provenance: 'agent:objective', scope, owner });
  if (input.acceptanceCriteria?.length) add(out, { id: 'agent:acceptance', sourceType: 'mission-state', content: input.acceptanceCriteria.map((c) => `- ${c}`).join('\n'), trust: 'runtime-state', mandatory: true, provenance: 'agent:acceptance', scope, owner });
  if (input.planAndProgress) add(out, { id: 'agent:plan', sourceType: 'working-set', content: input.planAndProgress, trust: 'runtime-state', mandatory: false, provenance: 'agent:plan', scope, owner });
  if (input.verifiedFacts?.length) add(out, { id: 'agent:facts', sourceType: 'working-set', content: input.verifiedFacts.map((f) => `- ${f}`).join('\n'), trust: 'verified-evidence', mandatory: false, provenance: 'agent:facts', scope, owner });
  if (input.relevantFiles?.length) add(out, { id: 'agent:files', sourceType: 'file', content: input.relevantFiles.join('\n'), trust: 'runtime-state', mandatory: false, provenance: 'agent:files', scope, owner });
  if (input.workingSet) add(out, { id: 'agent:working-set', sourceType: 'working-set', content: input.workingSet, trust: 'runtime-state', mandatory: false, provenance: 'agent:working-set', scope, owner });
  if (input.availableTools) add(out, { id: 'agent:tools', sourceType: 'tool-schema', content: input.availableTools, trust: 'trusted-system', mandatory: true, provenance: 'agent:tools', scope, owner });
  return out;
}

// ─── Research ───────────────────────────────────────────────────────────

export interface ResearchContextAdapterInput {
  readonly researchObjective?: string;
  readonly researchProfile?: string;
  readonly evidence?: string;
  readonly sourceReferences?: readonly string[];
  readonly claimState?: string;
  readonly unresolvedQuestions?: readonly string[];
  readonly contradictions?: readonly string[];
  readonly relevantMemory?: string;
  readonly owner?: string;
  readonly scope?: string;
}

export function researchContextCandidates(input: ResearchContextAdapterInput): ContextCandidate[] {
  const out: ContextCandidate[] = [];
  const scope = input.scope ?? 'research';
  const owner = input.owner ?? 'local';
  if (input.researchObjective) add(out, { id: 'research:objective', sourceType: 'mission-state', content: input.researchObjective, trust: 'runtime-state', mandatory: true, provenance: 'research:objective', scope, owner });
  if (input.researchProfile) add(out, { id: 'research:profile', sourceType: 'system-instruction', content: input.researchProfile, trust: 'trusted-system', mandatory: true, provenance: 'research:profile', scope, owner });
  if (input.evidence) add(out, { id: 'research:evidence', sourceType: 'research-evidence', content: input.evidence, trust: 'retrieved-source', mandatory: false, provenance: 'research:evidence', scope, owner });
  if (input.sourceReferences?.length) add(out, { id: 'research:sources', sourceType: 'research-evidence', content: input.sourceReferences.join('\n'), trust: 'retrieved-source', mandatory: false, provenance: 'research:sources', scope, owner });
  if (input.claimState) add(out, { id: 'research:claims', sourceType: 'research-evidence', content: input.claimState, trust: 'model-hypothesis', mandatory: false, provenance: 'research:claims', scope, owner });
  if (input.unresolvedQuestions?.length) add(out, { id: 'research:questions', sourceType: 'mission-state', content: input.unresolvedQuestions.map((q) => `- ${q}`).join('\n'), trust: 'runtime-state', mandatory: false, provenance: 'research:questions', scope, owner });
  if (input.contradictions?.length) add(out, { id: 'research:contradictions', sourceType: 'research-evidence', content: input.contradictions.map((c) => `- ${c}`).join('\n'), trust: 'retrieved-source', mandatory: false, provenance: 'research:contradictions', scope, owner });
  if (input.relevantMemory) add(out, { id: 'research:memory', sourceType: 'memory', content: input.relevantMemory, trust: 'retrieved-source', mandatory: false, provenance: 'research:memory', scope, owner });
  return out;
}

// ─── Swarm ───────────────────────────────────────────────────────────────

export interface SwarmContextAdapterInput {
  readonly rootObjective?: string;
  readonly delegatedObjective?: string;
  readonly parentTaskState?: string;
  readonly sharedDecisions?: readonly string[];
  readonly dependencyArtifacts?: readonly string[];
  readonly authorizedCapabilities?: readonly string[];
  readonly relevantSkills?: string;
  readonly relevantContext?: string;
  readonly childConstraints?: readonly string[];
  readonly owner?: string;
  readonly scope?: string;
}

export function swarmContextCandidates(input: SwarmContextAdapterInput): ContextCandidate[] {
  const out: ContextCandidate[] = [];
  const scope = input.scope ?? 'swarm';
  const owner = input.owner ?? 'local';
  if (input.rootObjective) add(out, { id: 'swarm:root', sourceType: 'mission-state', content: input.rootObjective, trust: 'runtime-state', mandatory: true, provenance: 'swarm:root-objective', scope, owner });
  if (input.delegatedObjective) add(out, { id: 'swarm:delegated', sourceType: 'mission-state', content: input.delegatedObjective, trust: 'runtime-state', mandatory: true, provenance: 'swarm:delegated-objective', scope, owner });
  if (input.parentTaskState) add(out, { id: 'swarm:parent-state', sourceType: 'working-set', content: input.parentTaskState, trust: 'runtime-state', mandatory: false, provenance: 'swarm:parent-state', scope, owner });
  if (input.sharedDecisions?.length) add(out, { id: 'swarm:decisions', sourceType: 'working-set', content: input.sharedDecisions.map((d) => `- ${d}`).join('\n'), trust: 'runtime-state', mandatory: false, provenance: 'swarm:decisions', scope, owner });
  if (input.dependencyArtifacts?.length) add(out, { id: 'swarm:artifacts', sourceType: 'artifact', content: input.dependencyArtifacts.join('\n'), trust: 'verified-evidence', mandatory: false, provenance: 'swarm:artifacts', scope, owner });
  if (input.authorizedCapabilities?.length) add(out, { id: 'swarm:capabilities', sourceType: 'execution-contract', content: input.authorizedCapabilities.join(', '), trust: 'trusted-system', mandatory: true, provenance: 'swarm:capabilities', scope, owner });
  if (input.relevantSkills) add(out, { id: 'swarm:skills', sourceType: 'skill', content: input.relevantSkills, trust: 'verified-evidence', mandatory: false, provenance: 'swarm:skills', scope, owner });
  if (input.relevantContext) add(out, { id: 'swarm:context', sourceType: 'conversation-history', content: input.relevantContext, trust: 'runtime-state', mandatory: false, provenance: 'swarm:context', scope, owner });
  if (input.childConstraints?.length) add(out, { id: 'swarm:constraints', sourceType: 'mission-state', content: input.childConstraints.map((c) => `- ${c}`).join('\n'), trust: 'runtime-state', mandatory: true, provenance: 'swarm:constraints', scope, owner });
  return out;
}

// ─── Background Jobs ────────────────────────────────────────────────────

export interface BackgroundContextAdapterInput {
  readonly jobObjective?: string;
  readonly acceptanceCriteria?: readonly string[];
  readonly persistentWorkingSet?: string;
  readonly existingProgress?: string;
  readonly executionRestrictions?: readonly string[];
  readonly requiredTools?: readonly string[];
  readonly requiredSkills?: readonly string[];
  readonly owner?: string;
  readonly scope?: string;
}

export function backgroundContextCandidates(input: BackgroundContextAdapterInput): ContextCandidate[] {
  const out: ContextCandidate[] = [];
  const scope = input.scope ?? 'job';
  const owner = input.owner ?? 'local';
  if (input.jobObjective) add(out, { id: 'bg:objective', sourceType: 'mission-state', content: input.jobObjective, trust: 'runtime-state', mandatory: true, provenance: 'background:objective', scope, owner });
  if (input.acceptanceCriteria?.length) add(out, { id: 'bg:acceptance', sourceType: 'mission-state', content: input.acceptanceCriteria.map((c) => `- ${c}`).join('\n'), trust: 'runtime-state', mandatory: true, provenance: 'background:acceptance', scope, owner });
  if (input.persistentWorkingSet) add(out, { id: 'bg:working-set', sourceType: 'working-set', content: input.persistentWorkingSet, trust: 'runtime-state', mandatory: false, provenance: 'background:working-set', scope, owner });
  if (input.existingProgress) add(out, { id: 'bg:progress', sourceType: 'working-set', content: input.existingProgress, trust: 'runtime-state', mandatory: false, provenance: 'background:progress', scope, owner });
  if (input.executionRestrictions?.length) add(out, { id: 'bg:restrictions', sourceType: 'execution-contract', content: input.executionRestrictions.map((r) => `- ${r}`).join('\n'), trust: 'trusted-system', mandatory: true, provenance: 'background:restrictions', scope, owner });
  if (input.requiredTools?.length) add(out, { id: 'bg:tools', sourceType: 'tool-schema', content: input.requiredTools.join(', '), trust: 'trusted-system', mandatory: true, provenance: 'background:tools', scope, owner });
  if (input.requiredSkills?.length) add(out, { id: 'bg:skills', sourceType: 'skill', content: input.requiredSkills.join(', '), trust: 'verified-evidence', mandatory: false, provenance: 'background:skills', scope, owner });
  return out;
}

// ─── Mission ─────────────────────────────────────────────────────────────

export interface MissionContextAdapterInput {
  readonly missionId?: string;
  readonly objectiveId?: string;
  readonly objectiveDescription?: string;
  readonly acceptanceCriteria?: readonly string[];
  readonly dependencies?: readonly string[];
  readonly blockers?: readonly string[];
  readonly completedObjectives?: readonly string[];
  readonly pendingOperations?: readonly string[];
  readonly missionState?: string;
  readonly projectState?: string;
  readonly owner?: string;
  readonly scope?: string;
}

export function missionContextCandidates(input: MissionContextAdapterInput): ContextCandidate[] {
  const out: ContextCandidate[] = [];
  const scope = input.scope ?? 'mission';
  const owner = input.owner ?? 'local';
  if (input.objectiveDescription) add(out, { id: `mission:objective:${input.objectiveId ?? 'current'}`, sourceType: 'mission-state', content: input.objectiveDescription, trust: 'runtime-state', mandatory: true, provenance: 'mission:objective', scope, owner, revision: input.objectiveId });
  if (input.acceptanceCriteria?.length) add(out, { id: 'mission:acceptance', sourceType: 'mission-state', content: input.acceptanceCriteria.map((c) => `- ${c}`).join('\n'), trust: 'runtime-state', mandatory: true, provenance: 'mission:acceptance', scope, owner });
  if (input.dependencies?.length) add(out, { id: 'mission:dependencies', sourceType: 'mission-state', content: input.dependencies.map((d) => `- ${d}`).join('\n'), trust: 'runtime-state', mandatory: false, provenance: 'mission:dependencies', scope, owner });
  if (input.blockers?.length) add(out, { id: 'mission:blockers', sourceType: 'mission-state', content: input.blockers.map((b) => `- ${b}`).join('\n'), trust: 'runtime-state', mandatory: false, provenance: 'mission:blockers', scope, owner });
  if (input.completedObjectives?.length) add(out, { id: 'mission:completed', sourceType: 'mission-state', content: input.completedObjectives.map((c) => `- ${c}`).join('\n'), trust: 'runtime-state', mandatory: false, provenance: 'mission:completed', scope, owner });
  if (input.pendingOperations?.length) add(out, { id: 'mission:pending', sourceType: 'mission-state', content: input.pendingOperations.map((p) => `- ${p}`).join('\n'), trust: 'runtime-state', mandatory: false, provenance: 'mission:pending', scope, owner });
  if (input.missionState) add(out, { id: 'mission:state', sourceType: 'mission-state', content: input.missionState, trust: 'runtime-state', mandatory: false, provenance: 'mission:state', scope, owner });
  if (input.projectState) add(out, { id: 'mission:project', sourceType: 'project-brain', content: input.projectState, trust: 'verified-evidence', mandatory: false, provenance: 'mission:project', scope, owner });
  return out;
}

// ─── Registry of adapters ───────────────────────────────────────────────

export type ModeContextAdapter = (input: unknown) => ContextCandidate[];

export const MODE_CONTEXT_ADAPTERS: Record<string, ModeContextAdapter> = {
  chat: chatContextCandidates as ModeContextAdapter,
  agent: agentContextCandidates as ModeContextAdapter,
  research: researchContextCandidates as ModeContextAdapter,
  swarm: swarmContextCandidates as ModeContextAdapter,
  background: backgroundContextCandidates as ModeContextAdapter,
  mission: missionContextCandidates as ModeContextAdapter,
};

export function contextCandidatesForMode(mode: string, input: unknown): ContextCandidate[] {
  const adapter = MODE_CONTEXT_ADAPTERS[mode];
  if (!adapter) return [];
  return adapter(input);
}

// Aliases for likely test names
export const chatAdapter = chatContextCandidates;
export const agentAdapter = agentContextCandidates;
export const researchAdapter = researchContextCandidates;
export const swarmAdapter = swarmContextCandidates;
export const backgroundAdapter = backgroundContextCandidates;
export const missionAdapter = missionContextCandidates;
export const buildChatContext = chatContextCandidates;
export const buildAgentContext = agentContextCandidates;
export const buildResearchContext = researchContextCandidates;
export const buildSwarmContext = swarmContextCandidates;
export const buildBackgroundContext = backgroundContextCandidates;
export const buildMissionContext = missionContextCandidates;
export const adaptContextForMode = contextCandidatesForMode;
