/**
 * Runner-facing integration for the context-intelligence modules.
 *
 * The runners already own durable task state, memory recall, skills and design
 * selection. This module turns those facts into typed candidates and applies
 * typed compression, so the Working Set and the compression registry are part
 * of the real request path rather than unused libraries.
 *
 * It does not authorize anything and does not write memory.
 */

import type { MessageNode } from '../types/messages';
import type { ContextCandidate, TaskStage } from './types';
import {
  applyWorkingSetEvents,
  createWorkingSet,
  projectWorkingSet,
  type WorkingSet,
  type WorkingSetEvent,
} from './working-set';
import { makeCandidate } from './registry';
import { compress, type CompressionArchive } from './compression';
import { prepareCandidates, type CandidatePreparation } from './compiler';

export interface RunWorkingSetInput {
  readonly objective: string;
  readonly stage?: TaskStage;
  readonly acceptanceCriteria?: readonly string[];
  readonly constraints?: readonly string[];
  readonly plan?: readonly { readonly id: string; readonly title: string; readonly status: 'pending' | 'active' | 'done' | 'blocked' | 'skipped' }[];
  readonly filesRead?: readonly string[];
  readonly filesModified?: readonly string[];
  readonly revisions?: Readonly<Record<string, string>>;
  readonly failedAttempts?: readonly string[];
  readonly verifiedFacts?: readonly { readonly fact: string; readonly evidence: readonly string[] }[];
  readonly nextAction?: string;
  readonly workspaceRevision?: string;
  readonly pendingOperations?: readonly { readonly id: string; readonly description: string }[];
  readonly existing?: WorkingSet | null;
}

function tokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/**
 * Build or extend a Working Set from facts a runner already holds. Every event
 * carries a deterministic id, so replaying the same run facts is idempotent.
 */
export function workingSetForRun(input: RunWorkingSetInput): WorkingSet {
  const base = input.existing ?? createWorkingSet({
    objective: input.objective,
    acceptanceCriteria: input.acceptanceCriteria ?? [],
    constraints: input.constraints ?? [],
  });
  const events: WorkingSetEvent[] = [];
  const revision = input.workspaceRevision ?? 'unknown';
  events.push({ id: `ws:workspace:${revision}`, type: 'workspace-revision', revision });
  if (input.stage) events.push({ id: `ws:stage:${input.stage}`, type: 'stage-changed', stage: input.stage });
  for (const step of input.plan ?? []) {
    events.push({ id: `ws:plan:${step.id}`, type: 'stage-added', stageId: step.id, title: step.title });
    events.push({ id: `ws:plan:${step.id}:${step.status}`, type: 'stage-status', stageId: step.id, status: step.status });
  }
  for (const [index, path] of (input.filesRead ?? []).entries()) {
    events.push({ id: `ws:read:${index}:${path}`, type: 'file-read', path });
  }
  for (const [index, path] of (input.filesModified ?? []).entries()) {
    const fileRevision = input.revisions?.[path] ?? 'unknown';
    events.push({ id: `ws:write:${index}:${path}:${fileRevision}`, type: 'file-modified', path, revision: fileRevision });
  }
  for (const [index, approach] of (input.failedAttempts ?? []).entries()) {
    events.push({ id: `ws:failed:${index}:${approach.slice(0, 60)}`, type: 'attempt-failed', approach });
  }
  for (const [index, fact] of (input.verifiedFacts ?? []).entries()) {
    events.push({ id: `ws:fact:${index}:${fact.fact.slice(0, 60)}`, type: 'fact-verified', fact: fact.fact, evidence: fact.evidence });
  }
  for (const [index, operation] of (input.pendingOperations ?? []).entries()) {
    events.push({ id: `ws:pending:${index}:${operation.id}`, type: 'operation-pending', operationId: operation.id, description: operation.description, state: 'pending' });
  }
  if (input.nextAction) {
    events.push({ id: `ws:next:${input.nextAction.slice(0, 60)}`, type: 'next-action', action: input.nextAction });
  }
  return applyWorkingSetEvents(base, events);
}

/** The stage projection as a bounded, optional prompt candidate. */
export function workingSetCandidate(
  state: WorkingSet,
  options: { stage?: TaskStage; owner?: string; scope?: string; maxTokens?: number } = {},
): ContextCandidate {
  const projection = projectWorkingSet(state, options.stage ?? state.plan.activeStage);
  const maxTokens = options.maxTokens ?? 1_400;
  const body = projection.text.length > maxTokens * 4
    ? projection.text.slice(0, maxTokens * 4)
    : projection.text;
  return makeCandidate({
    id: `working-set:${options.stage ?? state.plan.activeStage}`,
    sourceType: 'working-set',
    content: body,
    revision: `r${state.revision}`,
    owner: options.owner ?? 'local',
    scope: options.scope ?? 'session',
    provenance: 'working-set',
    trust: 'runtime-state',
    freshness: 'fresh',
    mandatory: false,
    tokens: tokens(body),
    compression: 'none',
    cacheStability: 'volatile',
    dependencies: [`working-set:${state.revision}`],
    relevance: 0.9,
    value: 0.9,
    omissionRisk: 0.85,
    selectionReason: `task state projection for the ${options.stage ?? state.plan.activeStage} stage`,
  });
}

/**
 * A mission or job contract. Objective, acceptance criteria and constraints are
 * the task's authority; they are not optional retrieval.
 */
export function missionContractCandidate(input: {
  readonly id: string;
  readonly objective: string;
  readonly acceptanceCriteria?: readonly string[];
  readonly constraints?: readonly string[];
  readonly blockers?: readonly string[];
  readonly pending?: readonly string[];
  readonly revision?: string;
  readonly stage?: TaskStage;
  readonly owner?: string;
}): ContextCandidate {
  const lines = [
    `[mission ${input.id} — stage: ${input.stage ?? 'build'}]`,
    `Objective: ${input.objective}`,
    ...(input.acceptanceCriteria?.length ? [`Acceptance criteria:\n${input.acceptanceCriteria.map((item) => `- ${item}`).join('\n')}`] : []),
    ...(input.constraints?.length ? [`Constraints:\n${input.constraints.map((item) => `- ${item}`).join('\n')}`] : []),
    ...(input.blockers?.length ? [`Blockers: ${input.blockers.join('; ')}`] : []),
    ...(input.pending?.length ? [`Pending operations: ${input.pending.join('; ')}`] : []),
  ];
  const content = lines.join('\n');
  return makeCandidate({
    id: `mission-state:${input.id}`,
    sourceType: 'mission-state',
    content,
    revision: input.revision ?? 'current',
    owner: input.owner ?? 'local',
    scope: 'mission',
    provenance: `mission:${input.id}`,
    trust: 'runtime-state',
    freshness: 'fresh',
    mandatory: false,
    tokens: tokens(content),
    cacheStability: 'volatile',
    dependencies: [`mission:${input.id}:${input.revision ?? 'current'}`],
    relevance: 1,
    value: 1,
    omissionRisk: 0.95,
    selectionReason: 'the mission outcome contract',
  });
}

/** Apply typed compression before allocation; originals stay in the archive. */
export function compressRunCandidates(
  candidates: readonly ContextCandidate[],
  options: { archive?: CompressionArchive; query?: string; maxCandidateTokens?: number } = {},
): CandidatePreparation {
  return prepareCandidates({
    candidates,
    maxCandidateTokens: options.maxCandidateTokens ?? 1_200,
    ...(options.query ? { query: options.query } : {}),
    ...(options.archive ? { archive: options.archive } : {}),
  });
}

/** Compress one tool result before it re-enters the prompt; small text is untouched. */
export function compressToolText(
  text: string,
  options: { id: string; archive?: CompressionArchive; maxTokens?: number; thresholdTokens?: number } = { id: 'tool-output' },
): string {
  const maxTokens = options.maxTokens ?? 1_200;
  const threshold = options.thresholdTokens ?? 1_800;
  if (tokens(text) <= threshold) return text;
  const output = compress({
    id: options.id,
    kind: 'tool-output',
    content: text,
    maxTokens,
    ...(options.archive ? { archive: options.archive } : {}),
  });
  if (output.compressedTokens >= tokens(text)) return text;
  return `${output.text}${output.archiveRef ? `\n[full output archived: ${output.archiveRef}]` : ''}`;
}

function messageText(node: MessageNode): string {
  return (node.content ?? []).map((part) => (part.type === 'text' ? part.text : '')).join('\n');
}

/**
 * Compress oversized tool output that is about to re-enter the prompt as
 * history. Small outputs are untouched; the original is archived and the
 * message names the archive handle.
 */
export function compressToolHistory(
  messages: readonly MessageNode[],
  options: { archive?: CompressionArchive; maxTokens?: number; thresholdTokens?: number } = {},
): MessageNode[] {
  const maxTokens = options.maxTokens ?? 1_200;
  const threshold = options.thresholdTokens ?? 1_800;
  return messages.map((message) => {
    if (message.role !== 'tool') return message;
    const text = messageText(message);
    if (tokens(text) <= threshold) return message;
    const output = compress({
      id: `tool-history:${message.id}`,
      kind: 'tool-output',
      content: text,
      maxTokens,
      ...(options.archive ? { archive: options.archive } : {}),
    });
    if (output.compressedTokens >= tokens(text)) return message;
    const handle = output.archiveRef ? `\n[full output archived: ${output.archiveRef}]` : '';
    return { ...message, content: [{ type: 'text', text: `${output.text}${handle}` }] };
  });
}

export interface ChildContextProjection {
  readonly text: string;
  readonly tokens: number;
}

/**
 * A child gets a bounded projection of the parent task, never the whole parent
 * context. The projection carries the objective, constraints, shared decisions
 * and the next action; it drops unrelated history.
 */
export function projectChildContext(
  state: WorkingSet,
  options: { objective?: string; maxTokens?: number } = {},
): ChildContextProjection {
  const maxTokens = options.maxTokens ?? 700;
  const lines = [
    `Parent objective: ${state.goal.objective}`,
    ...(options.objective ? [`Your delegated objective: ${options.objective}`] : []),
    ...(state.goal.constraints.length ? [`Shared constraints:\n${state.goal.constraints.map((item) => `- ${item}`).join('\n')}`] : []),
    ...(state.decisions.length ? [`Shared decisions:\n${state.decisions.slice(-6).map((item) => `- ${item.decision}`).join('\n')}`] : []),
    ...(state.execution.filesModified.length ? [`Files already modified by the parent: ${state.execution.filesModified.slice(0, 12).join(', ')}`] : []),
    ...(state.execution.pendingOperations.length ? [`Pending parent operations: ${state.execution.pendingOperations.map((item) => item.id).join(', ')}`] : []),
    ...(state.next.action ? [`Parent next action: ${state.next.action}`] : []),
  ];
  const text = lines.join('\n');
  const suffix = '\n[bounded child projection]';
  const bounded = text.length > maxTokens * 4
    ? `${text.slice(0, Math.max(0, maxTokens * 4 - suffix.length))}${suffix}`
    : text;
  return { text: bounded, tokens: tokens(bounded) };
}

/** Facts a run should persist after a tool outcome. */
export function workingSetAfterTool(state: WorkingSet, tool: {
  readonly callId: string;
  readonly toolName: string;
  readonly status: 'succeeded' | 'failed' | 'pending' | 'unknown';
  readonly path?: string;
  readonly revision?: string;
}): WorkingSet {
  const events: WorkingSetEvent[] = [{
    id: `ws:tool:${tool.callId}`,
    type: 'tool-call',
    toolName: tool.toolName,
    status: tool.status,
  }];
  if (tool.path && tool.status === 'succeeded') {
    events.push({
      id: `ws:tool-write:${tool.callId}`,
      type: 'file-modified',
      path: tool.path,
      revision: tool.revision ?? 'after-tool',
    });
  }
  return applyWorkingSetEvents(state, events);
}
