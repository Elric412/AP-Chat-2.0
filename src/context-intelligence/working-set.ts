/**
 * The Working Set: durable, structured task state.
 *
 * Conversation history is a record of what was said. The Working Set is the
 * current operational representation of the task — goal, plan, execution,
 * knowledge, decisions and next action. Long-running runs project it into the
 * prompt instead of replaying the whole transcript.
 *
 * Updates are event-driven and idempotent: an event id applied twice changes
 * nothing. A stage view is a projection over the same state, not a second
 * memory system.
 */

import { z } from 'zod';
import type { TaskStage } from './types';

export const WORKING_SET_VERSION = 1;

const identifier = z.string().min(1);

export const workingSetSchema = z.object({
  version: z.literal(WORKING_SET_VERSION),
  revision: z.number().int().nonnegative(),
  appliedEventIds: z.array(identifier).max(500),
  goal: z.object({
    objective: z.string(),
    acceptanceCriteria: z.array(z.string()).max(50),
    constraints: z.array(z.string()).max(50),
  }).strict(),
  plan: z.object({
    activeStage: z.enum(['understand', 'explore', 'plan', 'build', 'debug', 'verify', 'deliver']),
    stages: z.array(z.object({
      id: identifier,
      title: z.string(),
      status: z.enum(['pending', 'active', 'done', 'blocked', 'skipped']),
    }).strict()).max(100),
    blockers: z.array(z.string()).max(50),
  }).strict(),
  execution: z.object({
    filesRead: z.array(z.string()).max(200),
    filesModified: z.array(z.string()).max(200),
    revisions: z.record(z.string()).default({}),
    toolCalls: z.array(z.object({
      toolName: z.string(),
      status: z.enum(['succeeded', 'failed', 'pending', 'unknown']),
      detail: z.string().optional(),
    }).strict()).max(500),
    pendingOperations: z.array(z.object({
      id: identifier,
      description: z.string(),
      state: z.enum(['pending', 'awaiting-approval', 'unknown-outcome']),
    }).strict()).max(100),
    failedAttempts: z.array(z.string()).max(100),
    artifacts: z.array(z.string()).max(100),
    workspaceRevision: z.string(),
  }).strict(),
  knowledge: z.object({
    verifiedFacts: z.array(z.object({ fact: z.string(), evidence: z.array(z.string()) }).strict()).max(200),
    hypotheses: z.array(z.string()).max(100),
    contradictions: z.array(z.string()).max(50),
    assumptions: z.array(z.string()).max(50),
  }).strict(),
  decisions: z.array(z.object({
    id: identifier,
    decision: z.string(),
    rationale: z.string(),
    status: z.enum(['accepted', 'rejected', 'superseded']),
    revision: z.number().int().nonnegative(),
  }).strict()).max(100),
  next: z.object({
    action: z.string(),
    requiredInformation: z.array(z.string()).max(30),
    requiredCapabilities: z.array(z.string()).max(30),
    verificationRequired: z.array(z.string()).max(30),
  }).strict(),
}).strict();

export type WorkingSet = z.infer<typeof workingSetSchema>;

export function createWorkingSet(init: {
  objective: string;
  acceptanceCriteria?: readonly string[];
  constraints?: readonly string[];
}): WorkingSet {
  return {
    version: WORKING_SET_VERSION,
    revision: 0,
    appliedEventIds: [],
    goal: {
      objective: init.objective,
      acceptanceCriteria: [...(init.acceptanceCriteria ?? [])],
      constraints: [...(init.constraints ?? [])],
    },
    plan: { activeStage: 'understand', stages: [], blockers: [] },
    execution: {
      filesRead: [],
      filesModified: [],
      revisions: {},
      toolCalls: [],
      pendingOperations: [],
      failedAttempts: [],
      artifacts: [],
      workspaceRevision: 'unknown',
    },
    knowledge: { verifiedFacts: [], hypotheses: [], contradictions: [], assumptions: [] },
    decisions: [],
    next: { action: '', requiredInformation: [], requiredCapabilities: [], verificationRequired: [] },
  };
}

export type WorkingSetEvent =
  | { readonly id: string; readonly type: 'stage-changed'; readonly stage: TaskStage }
  | { readonly id: string; readonly type: 'file-read'; readonly path: string; readonly revision?: string }
  | { readonly id: string; readonly type: 'file-modified'; readonly path: string; readonly revision: string }
  | { readonly id: string; readonly type: 'tool-call'; readonly toolName: string; readonly status: 'succeeded' | 'failed' | 'pending' | 'unknown'; readonly detail?: string }
  | { readonly id: string; readonly type: 'operation-pending'; readonly operationId: string; readonly description: string; readonly state: 'pending' | 'awaiting-approval' | 'unknown-outcome' }
  | { readonly id: string; readonly type: 'operation-settled'; readonly operationId: string; readonly outcome: 'succeeded' | 'failed' | 'unknown' }
  | { readonly id: string; readonly type: 'attempt-failed'; readonly approach: string }
  | { readonly id: string; readonly type: 'fact-verified'; readonly fact: string; readonly evidence: readonly string[] }
  | { readonly id: string; readonly type: 'hypothesis'; readonly claim: string }
  | { readonly id: string; readonly type: 'contradiction'; readonly description: string }
  | { readonly id: string; readonly type: 'decision'; readonly decisionId: string; readonly decision: string; readonly rationale: string; readonly status?: 'accepted' | 'rejected' | 'superseded' }
  | { readonly id: string; readonly type: 'stage-added'; readonly stageId: string; readonly title: string }
  | { readonly id: string; readonly type: 'stage-status'; readonly stageId: string; readonly status: 'pending' | 'active' | 'done' | 'blocked' | 'skipped' }
  | { readonly id: string; readonly type: 'blocker'; readonly description: string }
  | { readonly id: string; readonly type: 'blocker-cleared'; readonly description: string }
  | { readonly id: string; readonly type: 'artifact'; readonly path: string }
  | { readonly id: string; readonly type: 'workspace-revision'; readonly revision: string }
  | { readonly id: string; readonly type: 'next-action'; readonly action: string; readonly requiredInformation?: readonly string[]; readonly requiredCapabilities?: readonly string[]; readonly verificationRequired?: readonly string[] }
  | { readonly id: string; readonly type: 'goal-updated'; readonly objective: string };

function uniquePush(list: readonly string[], value: string, limit = 200): string[] {
  if (!value || list.includes(value)) return [...list];
  return [...list, value].slice(-limit);
}

/**
 * Apply one event. Returns the same object when the event was already applied,
 * so a retry is a no-op and callers can cheaply compare identity.
 */
export function applyWorkingSetEvent(state: WorkingSet, event: WorkingSetEvent): WorkingSet {
  if (state.appliedEventIds.includes(event.id)) return state;
  const next: WorkingSet = {
    ...state,
    revision: state.revision + 1,
    appliedEventIds: [...state.appliedEventIds, event.id].slice(-500),
  };
  switch (event.type) {
    case 'stage-changed':
      return { ...next, plan: { ...next.plan, activeStage: event.stage } };
    case 'file-read':
      return {
        ...next,
        execution: {
          ...next.execution,
          filesRead: uniquePush(next.execution.filesRead, event.path),
          revisions: event.revision
            ? { ...next.execution.revisions, [event.path]: event.revision }
            : next.execution.revisions,
        },
      };
    case 'file-modified':
      return {
        ...next,
        execution: {
          ...next.execution,
          filesModified: uniquePush(next.execution.filesModified, event.path),
          revisions: { ...next.execution.revisions, [event.path]: event.revision },
        },
      };
    case 'tool-call':
      return {
        ...next,
        execution: {
          ...next.execution,
          toolCalls: [...next.execution.toolCalls, { toolName: event.toolName, status: event.status, ...(event.detail ? { detail: event.detail } : {}) }].slice(-500),
        },
      };
    case 'operation-pending': {
      const without = next.execution.pendingOperations.filter((operation) => operation.id !== event.operationId);
      return {
        ...next,
        execution: {
          ...next.execution,
          pendingOperations: [...without, { id: event.operationId, description: event.description, state: event.state }],
        },
      };
    }
    case 'operation-settled':
      return {
        ...next,
        execution: {
          ...next.execution,
          pendingOperations: next.execution.pendingOperations.filter((operation) => operation.id !== event.operationId),
          failedAttempts: event.outcome === 'failed'
            ? uniquePush(next.execution.failedAttempts, `operation ${event.operationId} failed`)
            : next.execution.failedAttempts,
        },
      };
    case 'attempt-failed':
      return { ...next, execution: { ...next.execution, failedAttempts: uniquePush(next.execution.failedAttempts, event.approach) } };
    case 'fact-verified': {
      const exists = next.knowledge.verifiedFacts.some((entry) => entry.fact === event.fact);
      return exists
        ? { ...next, knowledge: { ...next.knowledge, hypotheses: next.knowledge.hypotheses.filter((claim) => claim !== event.fact) } }
        : {
          ...next,
          knowledge: {
            ...next.knowledge,
            verifiedFacts: [...next.knowledge.verifiedFacts, { fact: event.fact, evidence: [...event.evidence] }].slice(-200),
            hypotheses: next.knowledge.hypotheses.filter((claim) => claim !== event.fact),
          },
        };
    }
    case 'hypothesis':
      return { ...next, knowledge: { ...next.knowledge, hypotheses: uniquePush(next.knowledge.hypotheses, event.claim, 100) } };
    case 'contradiction':
      return { ...next, knowledge: { ...next.knowledge, contradictions: uniquePush(next.knowledge.contradictions, event.description, 50) } };
    case 'decision': {
      const existing = next.decisions.find((entry) => entry.id === event.decisionId);
      const entry = {
        id: event.decisionId,
        decision: event.decision,
        rationale: event.rationale,
        status: event.status ?? 'accepted',
        revision: existing ? existing.revision + 1 : 1,
      };
      return {
        ...next,
        decisions: [...next.decisions.filter((item) => item.id !== event.decisionId), entry].slice(-100),
      };
    }
    case 'stage-added': {
      if (next.plan.stages.some((stage) => stage.id === event.stageId)) return next;
      return {
        ...next,
        plan: { ...next.plan, stages: [...next.plan.stages, { id: event.stageId, title: event.title, status: 'pending' as const }].slice(-100) },
      };
    }
    case 'stage-status':
      return {
        ...next,
        plan: {
          ...next.plan,
          stages: next.plan.stages.map((stage) => stage.id === event.stageId ? { ...stage, status: event.status } : stage),
        },
      };
    case 'blocker':
      return { ...next, plan: { ...next.plan, blockers: uniquePush(next.plan.blockers, event.description, 50) } };
    case 'blocker-cleared':
      return { ...next, plan: { ...next.plan, blockers: next.plan.blockers.filter((item) => item !== event.description) } };
    case 'artifact':
      return { ...next, execution: { ...next.execution, artifacts: uniquePush(next.execution.artifacts, event.path, 100) } };
    case 'workspace-revision':
      return { ...next, execution: { ...next.execution, workspaceRevision: event.revision } };
    case 'next-action':
      return {
        ...next,
        next: {
          action: event.action,
          requiredInformation: [...(event.requiredInformation ?? [])],
          requiredCapabilities: [...(event.requiredCapabilities ?? [])],
          verificationRequired: [...(event.verificationRequired ?? [])],
        },
      };
    case 'goal-updated':
      return { ...next, goal: { ...next.goal, objective: event.objective } };
    default:
      return next;
  }
}

export function applyWorkingSetEvents(state: WorkingSet, events: readonly WorkingSetEvent[]): WorkingSet {
  return events.reduce(applyWorkingSetEvent, state);
}

export interface WorkingSetProjection {
  readonly stage: TaskStage;
  readonly text: string;
  readonly tokensHint: number;
  readonly includedSections: readonly string[];
}

const STAGE_SECTIONS: Record<TaskStage, readonly string[]> = {
  understand: ['goal', 'constraints', 'plan', 'decisions', 'assumptions'],
  explore: ['goal', 'filesRead', 'verifiedFacts', 'failedAttempts', 'decisions'],
  plan: ['goal', 'acceptance', 'constraints', 'plan', 'blockers', 'hypotheses', 'next'],
  build: ['goal', 'filesModified', 'decisions', 'toolCalls', 'pending', 'next'],
  debug: ['failedAttempts', 'contradictions', 'toolCalls', 'filesModified', 'next'],
  verify: ['acceptance', 'filesModified', 'verifiedFacts', 'hypotheses', 'next'],
  deliver: ['goal', 'acceptance', 'verifiedFacts', 'artifacts', 'blockers', 'next'],
};

const SECTION_HEADERS: Record<string, string> = {
  goal: 'Objective',
  acceptance: 'Acceptance criteria',
  constraints: 'Constraints',
  plan: 'Plan',
  blockers: 'Blockers',
  decisions: 'Decisions',
  assumptions: 'Assumptions',
  filesRead: 'Files inspected',
  filesModified: 'Files modified',
  verifiedFacts: 'Verified facts',
  failedAttempts: 'Failed attempts',
  contradictions: 'Contradictions',
  hypotheses: 'Unverified',
  toolCalls: 'Recent tool outcomes',
  pending: 'Pending operations',
  artifacts: 'Artifacts',
  next: 'Next action',
};

function bullets(lines: readonly string[]): string[] {
  return lines.filter((line) => line.trim().length > 0).map((line) => `- ${line}`);
}

/**
 * Produce the model-visible view for a stage. It is a projection over the same
 * state: nothing is stored twice and no stage owns its own copy.
 */
export function projectWorkingSet(state: WorkingSet, stage: TaskStage = state.plan.activeStage): WorkingSetProjection {
  const sections = new Set(STAGE_SECTIONS[stage]);
  const lines: string[] = [`[working set v${state.version} r${state.revision} — stage: ${stage}]`];
  const push = (section: string, body: readonly string[]): void => {
    if (!sections.has(section) || body.length === 0) return;
    lines.push(`${SECTION_HEADERS[section]}:`);
    lines.push(...body);
  };
  push('goal', [state.goal.objective]);
  push('acceptance', bullets(state.goal.acceptanceCriteria));
  push('constraints', bullets(state.goal.constraints));
  push('plan', state.plan.stages.map((entry) => `${entry.status === 'done' ? '[x]' : entry.status === 'active' ? '[>]' : '[ ]'} ${entry.title}`));
  push('blockers', bullets(state.plan.blockers));
  push('decisions', state.decisions.map((entry) => `${entry.status}: ${entry.decision} (${entry.rationale})`));
  push('assumptions', bullets(state.knowledge.assumptions));
  push('filesRead', state.execution.filesRead.map((path) => `${path}${state.execution.revisions[path] ? `@${state.execution.revisions[path]}` : ''}`));
  push('filesModified', state.execution.filesModified.map((path) => `${path}${state.execution.revisions[path] ? `@${state.execution.revisions[path]}` : ''}`));
  push('verifiedFacts', state.knowledge.verifiedFacts.map((entry) => `${entry.fact} [${entry.evidence.join(', ')}]`));
  push('failedAttempts', bullets(state.execution.failedAttempts));
  push('contradictions', bullets(state.knowledge.contradictions));
  push('hypotheses', state.knowledge.hypotheses.map((claim) => `${claim} (unverified)`));
  push('toolCalls', state.execution.toolCalls.slice(-8).map((call) => `${call.toolName}: ${call.status}`));
  push('pending', state.execution.pendingOperations.map((operation) => `${operation.id}: ${operation.description} [${operation.state}]`));
  push('artifacts', bullets(state.execution.artifacts));
  push('next', state.next.action
    ? [
      state.next.action,
      ...state.next.requiredInformation.map((item) => `needs information: ${item}`),
      ...state.next.requiredCapabilities.map((item) => `needs capability: ${item}`),
      ...state.next.verificationRequired.map((item) => `verify: ${item}`),
    ]
    : []);
  const text = lines.join('\n');
  return {
    stage,
    text,
    tokensHint: Math.ceil(text.length / 4),
    includedSections: [...sections].filter((section) => lines.some((line) => line.startsWith(SECTION_HEADERS[section] ?? '\u0000'))),
  };
}

export function serializeWorkingSet(state: WorkingSet): string {
  return JSON.stringify(state);
}

/** Parse persisted state; a malformed record is rejected, never guessed. */
export function parseWorkingSet(raw: string): WorkingSet {
  return workingSetSchema.parse(JSON.parse(raw));
}
