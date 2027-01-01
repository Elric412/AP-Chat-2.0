/**
 * History compaction.
 *
 * `fitMessagesToContext` drops the oldest turns once the window is full. That
 * loses them permanently. This wraps the same windowing with the `summarize`
 * strategy, so dropped turns become a bounded projection that is (a) prepended
 * to the system prompt, (b) archived for exact retrieval, and (c) optionally
 * recorded as a session summary. The canonical messages are never mutated or
 * deleted.
 *
 * Legacy callers keep the original `[Earlier conversation summary]` string.
 * Callers that pass a session/state get the structured schema-v2 summary,
 * archive references, integrity validation and a compaction report.
 */

import type { MessageNode } from '../types/messages';
import {
  DEFAULT_CONTEXT_CONFIG,
  DEFAULT_CONTEXT_LIMITS,
  buildContextWindow,
  estimateConversationTokens,
  estimateMessageTokens,
  type ContextWindowLimits,
} from './context-engine';
import {
  checkSummaryIntegrity,
  parseCompactionSummary,
  pinnedInstructionsFromText,
  renderCompactionNote,
  validateCandidate,
  type CompactionCandidate,
  type CompactionContextState,
  type CompactionSummary,
  type IntegrityExpectations,
  type IntegrityReport,
  type ProviderNativeCompactionState,
} from '../context/compaction';
import { truncateHeadTail } from '../lib/text-truncation';
import {
  archiveCompactedMessages,
  type ArchiveMessagesResult,
  type ContextArchiveStore,
} from '../context/archive';
import { buildPreparedSummary } from '../context/prepare';
import { estimateTokens } from '../lib/token-accounting';
import {
  buildCompactionReport,
  type CompactionPolicyOverrides,
  type CompactionReport,
  type CompactionTrigger,
} from '../context/policy';

/**
 * Minimal write surface compaction needs. The unified memory service, the
 * legacy engine and test doubles all satisfy it without sharing a concrete
 * class.
 */
export interface CompactionMemorySink {
  remember(input: {
    content: string;
    kind?: 'fact' | 'result' | 'preference' | 'summary' | 'tool_output';
    scope?: 'working' | 'episodic' | 'semantic';
    tags?: string[];
    salience?: number;
  }): Promise<unknown>;
}

export interface CompactionOptions {
  model?: ContextWindowLimits;
  /**
   * Tokens already claimed by everything outside history: system prompt,
   * memory, skills, tool schemas and the pending user turn.
   */
  systemPromptTokens?: number;
  /** When provided, the summary is stored as a `summary` memory record. */
  memory?: CompactionMemorySink;
  /** Set false to keep the summary out of long-lived memory (automatic compaction). */
  persistMemory?: boolean;
  /** Text the summary is filed against, so recall can find it later. */
  query?: string;
  /** Tags to file the summary under (e.g. `user:<id>` on the run server). */
  tag?: string;
  maxSummaryTokens?: number;
  /** Enables structured v2 output, archive references and integrity checking. */
  sessionId?: string;
  branchId?: string;
  leafId?: string;
  epoch?: number;
  promptFingerprint?: string;
  toolsetFingerprint?: string;
  workspaceRevision?: string;
  pluginGeneration?: string;
  providerId?: string;
  modelKey?: string;
  candidateState?: CompactionContextState;
  candidateId?: string;
  trigger?: CompactionTrigger;
  focusInstructions?: readonly string[];
  acceptanceCriteria?: readonly string[];
  constraints?: readonly string[];
  facts?: {
    goal?: string;
    changedFiles?: readonly string[];
    failedCalls?: readonly string[];
    pendingOperationIds?: readonly string[];
    verified?: boolean;
    verificationEvidence?: readonly string[];
    decisions?: CompactionSummary['decisions'];
    verifiedFacts?: CompactionSummary['verifiedFacts'];
    unverifiedClaims?: CompactionSummary['unverified'];
    verification?: CompactionSummary['verification'];
    failedApproaches?: readonly string[];
    nextActions?: readonly string[];
    artifacts?: readonly string[];
    fileRevisions?: CompactionSummary['fileRevisions'];
    artifactRefs?: CompactionSummary['artifactRefs'];
    toolOperations?: CompactionSummary['toolOperations'];
    pendingApprovals?: readonly string[];
    openQuestions?: readonly string[];
    contradictions?: readonly string[];
    pluginRefs?: CompactionSummary['pluginRefs'];
    skillRefs?: CompactionSummary['skillRefs'];
    researchEvidence?: CompactionSummary['researchEvidence'];
    retrievalHints?: CompactionSummary['retrievalHints'];
    branchSummary?: CompactionSummary['branchSummary'];
  };
  integrityExpectations?: IntegrityExpectations;
  archiveStore?: ContextArchiveStore;
  archive?: boolean;
  policyOverrides?: CompactionPolicyOverrides;
  nativeState?: ProviderNativeCompactionState | null;
  /** Manual compaction: summarize older turns even when the window still fits. */
  force?: boolean;
  keepRecentMessages?: number;
}

export interface CompactionResult {
  messages: MessageNode[];
  /** Summary of the turns that did not fit, or null when nothing was dropped. */
  summary: string | null;
  droppedIds: string[];
  structuredSummary?: CompactionSummary;
  archive?: ArchiveMessagesResult;
  integrity?: IntegrityReport;
  candidate?: CompactionCandidate;
  report?: CompactionReport;
}

function contentText(message: MessageNode): string {
  return (message.content ?? [])
    .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
    .map((part) => part.text)
    .join('\n')
    .trim();
}

function extractFilePaths(message: MessageNode): string[] {
  const paths: string[] = [];
  for (const call of message.toolCalls ?? []) {
    const args = (call.arguments ?? {}) as Record<string, unknown>;
    for (const key of ['path', 'file_path', 'filePath', 'filename', 'file']) {
      const value = args[key];
      if (typeof value === 'string' && value.trim() && value.length <= 400) {
        paths.push(value.trim());
        break;
      }
    }
  }
  for (const ref of message.artifactRefs ?? []) {
    if (typeof ref === 'string' && ref.trim()) paths.push(ref.trim());
    else if (ref && typeof ref === 'object') {
      const record = ref as unknown as Record<string, unknown>;
      if (typeof record.path === 'string') paths.push(record.path);
    }
  }
  return paths;
}

function pinnedInstructions(messages: readonly MessageNode[]): string[] {
  const firstUser = messages.find((message) => message.role === 'user' && contentText(message));
  return firstUser ? pinnedInstructionsFromText(contentText(firstUser)) : [];
}

/**
 * First index that can start a kept tail without orphaning a tool result.
 * If the recent window would land entirely inside a tool-result run, move the
 * cut back to the assistant turn that requested those tools.
 */
function findSafeMessageCut(messages: readonly MessageNode[], keepRecent: number): number {
  const desired = Math.max(0, messages.length - Math.max(1, keepRecent));
  let cut = desired;
  while (cut < messages.length && messages[cut].role === 'tool') cut += 1;
  if (cut < messages.length) return cut;
  let back = desired;
  while (back > 0 && messages[back].role === 'tool') back -= 1;
  if (messages[back]?.role !== 'tool') return back;
  return messages.length;
}

function toolOutputExcerpts(messages: readonly MessageNode[]): string[] {
  const excerpts: string[] = [];
  for (const message of messages) {
    for (const result of message.toolResults ?? []) {
      const output = typeof result.output === 'string'
        ? result.output
        : (() => { try { return JSON.stringify(result.output); } catch { return ''; } })();
      if (!output) continue;
      const call = (message.toolCalls ?? []).find((entry) => entry.id === result.toolCallId);
      const bounded = truncateHeadTail(output, { headChars: 400, tailChars: 160 });
      excerpts.push(`${call?.toolName ?? 'tool'} output (${result.isError ? 'error' : 'ok'}): ${bounded}`);
    }
  }
  return excerpts.slice(-8);
}

function toolFailureLabels(message: MessageNode): string[] {
  return (message.toolResults ?? [])
    .filter((result) => result.isError)
    .map((result) => {
      const call = (message.toolCalls ?? []).find((entry) => entry.id === result.toolCallId);
      const output = typeof result.output === 'string' ? result.output : JSON.stringify(result.output);
      return `${call?.toolName ?? result.toolCallId}: ${output.slice(0, 120)}`;
    });
}

async function persistSummaryMemory(
  options: CompactionOptions,
  summary: string,
): Promise<void> {
  if (!options.memory || options.persistMemory === false) return;
  try {
    await options.memory.remember({
      content: summary,
      kind: 'summary',
      scope: 'episodic',
      tags: options.tag ? [options.tag] : [],
      salience: 0.5,
    });
  } catch (error) {
    console.warn('[compaction] could not persist summary; continuing', error);
  }
}

/**
 * Shrink low-priority detail until the rendered note fits the summary budget.
 * Truth-critical fields (objective, verification, pending operations, files,
 * decisions, focus constraints) are never dropped.
 */
function boundSummaryTokens(summary: CompactionSummary, maxTokens: number): CompactionSummary {
  const limit = Math.max(200, Math.trunc(maxTokens));
  const over = (candidate: CompactionSummary) => estimateTokens(renderCompactionNote(candidate)) > limit;
  if (!over(summary)) return summary;
  const bounded: CompactionSummary = {
    ...summary,
    completedWork: [...(summary.completedWork ?? [])],
    toolOperations: summary.toolOperations ? [...summary.toolOperations] : undefined,
    failedApproaches: [...(summary.failedApproaches ?? [])],
    retrievalHints: summary.retrievalHints ? [...summary.retrievalHints] : undefined,
    unverified: (summary.unverified ?? []).map((claim) => ({ ...claim, claim: claim.claim.slice(0, 280) })),
    archiveRefs: summary.archiveRefs?.map((ref) => ({ ...ref, ...(ref.messageIds ? { messageIds: [...ref.messageIds] } : {}) })),
  };
  const halve = <T>(list: T[] | undefined): T[] => {
    if (!list || list.length === 0) return [];
    const next = Math.max(1, Math.floor(list.length / 2));
    return list.length > 1 ? list.slice(0, next) : [];
  };
  const steps: Array<() => void> = [
    () => { bounded.completedWork = halve(bounded.completedWork); },
    () => { bounded.toolOperations = halve(bounded.toolOperations); },
    () => { bounded.failedApproaches = halve(bounded.failedApproaches); },
    () => { bounded.retrievalHints = halve(bounded.retrievalHints); },
    () => {
      bounded.archiveRefs = bounded.archiveRefs?.map((ref) => ({
        ...ref,
        ...(ref.messageIds && ref.messageIds.length > 1 ? { messageIds: ref.messageIds.slice(0, Math.max(1, Math.floor(ref.messageIds.length / 2))) } : {}),
      }));
    },
  ];
  for (let pass = 0; pass < 10 && over(bounded); pass += 1) {
    for (const step of steps) {
      if (!over(bounded)) break;
      step();
    }
  }
  if (over(bounded)) {
    bounded.archiveRefs = bounded.archiveRefs?.slice(0, 1).map((ref) => {
      const { messageIds: _messageIds, ...rest } = ref;
      return rest;
    });
    bounded.toolOperations = bounded.toolOperations?.slice(0, 20);
  }
  return bounded;
}

export async function compactHistory(
  messages: MessageNode[],
  options: CompactionOptions = {},
): Promise<CompactionResult> {
  const window = buildContextWindow(
    messages,
    options.model ?? DEFAULT_CONTEXT_LIMITS,
    {
      ...DEFAULT_CONTEXT_CONFIG,
      strategy: 'summarize',
      enablePinning: false,
      maxSummaryTokens: options.maxSummaryTokens ?? 512,
    },
    options.systemPromptTokens ?? 0,
  );

  let keptMessages = window.messages;
  let excludedMessages = messages.filter((message) => window.excludedIds.includes(message.id));
  if (options.force && excludedMessages.length === 0 && messages.length > 2) {
    const cut = findSafeMessageCut(messages, options.keepRecentMessages ?? 4);
    if (cut > 0 && cut < messages.length) {
      excludedMessages = messages.slice(0, cut);
      keptMessages = messages.slice(cut);
    }
  }
  const structuredRequested = Boolean(
    options.sessionId || options.candidateState || options.facts || options.trigger || options.focusInstructions || options.force,
  );

  if (excludedMessages.length === 0) {
    return {
      messages: keptMessages,
      summary: null,
      droppedIds: [],
      ...(structuredRequested
        ? {
            report: buildCompactionReport({
              sessionId: options.sessionId ?? options.candidateState?.sessionId ?? 'unknown',
              branchId: options.branchId ?? options.candidateState?.branchId ?? 'main',
              leafId: options.leafId ?? options.candidateState?.leafId ?? messages.at(-1)?.id ?? 'empty',
              epoch: options.epoch ?? options.candidateState?.epoch ?? 0,
              trigger: options.trigger ?? 'automatic',
              status: 'skipped',
              modelKey: options.modelKey ?? 'unknown',
              providerId: options.providerId,
              tokensBefore: estimateConversationTokens(messages),
              tokensAfter: estimateConversationTokens(messages),
              preservedMessageCount: messages.length,
              archivedMessageCount: 0,
              headroomAfter: window.budget.remaining,
              validationOk: true,
              pluginGeneration: options.pluginGeneration,
            }),
          }
        : {}),
    };
  }

  let summaryText = window.summary;
  if (!structuredRequested) {
    await persistSummaryMemory(options, summaryText ?? '');
    return { messages: keptMessages, summary: summaryText, droppedIds: window.excludedIds };
  }

  const sessionId = options.sessionId ?? options.candidateState?.sessionId ?? 'session';
  const branchId = options.branchId ?? options.candidateState?.branchId ?? 'main';
  const leafId = options.leafId ?? options.candidateState?.leafId ?? messages.at(-1)?.id ?? 'leaf';
  const epoch = options.epoch ?? options.candidateState?.epoch ?? 0;
  const tokensBefore = estimateConversationTokens(messages);
  const trigger = options.trigger ?? 'automatic';

  let archive: ArchiveMessagesResult | undefined;
  if (options.archive !== false) {
    archive = await archiveCompactedMessages(excludedMessages, {
      sessionId,
      branchId,
      store: options.archiveStore,
    });
  }
  const toolEntryByCallId = new Map<string, string>();
  for (const entry of archive?.entries ?? []) {
    if (entry.kind === 'tool-output' && entry.toolCallId) toolEntryByCallId.set(entry.toolCallId, entry.id);
  }
  const messageEntryByMessageId = new Map<string, string>();
  for (const entry of archive?.entries ?? []) {
    if (entry.kind === 'message' && entry.messageId) messageEntryByMessageId.set(entry.messageId, entry.id);
  }

  const firstUser = excludedMessages.find((message) => message.role === 'user' && contentText(message));
  const lastAssistant = [...excludedMessages].reverse().find((message) => message.role === 'assistant' && contentText(message));
  const objective = options.facts?.goal ?? (firstUser ? contentText(firstUser).slice(0, 600) : options.query ?? 'Continue the current task.');
  const toolNames = excludedMessages.flatMap((message) => (message.toolCalls ?? []).map((call) => call.toolName));
  const files = [
    ...excludedMessages.flatMap(extractFilePaths),
    ...(options.facts?.changedFiles ?? []),
  ];
  const failedLabels = excludedMessages.flatMap(toolFailureLabels);
  const failedApproaches = [...(options.facts?.failedCalls ?? []), ...failedLabels, ...(options.facts?.failedApproaches ?? [])];

  const toolOperations: NonNullable<CompactionSummary['toolOperations']> = [];
  for (const message of excludedMessages) {
    for (const result of message.toolResults ?? []) {
      const call = (message.toolCalls ?? []).find((entry) => entry.id === result.toolCallId);
      const archiveEntryId = toolEntryByCallId.get(result.toolCallId);
      toolOperations.push({
        id: result.toolCallId,
        toolName: call?.toolName ?? 'tool',
        status: result.isError ? 'failed' : 'completed',
        ...(archiveEntryId ? { archiveEntryId } : {}),
      });
    }
  }
  const answeredCallIds = new Set(
    excludedMessages.flatMap((message) => (message.toolResults ?? []).map((result) => result.toolCallId)),
  );
  const unresolvedCalls = excludedMessages.flatMap((message) =>
    (message.toolCalls ?? []).filter((call) => !answeredCallIds.has(call.id)),
  );
  const pendingOperationIds = [
    ...new Set([
      ...(options.facts?.pendingOperationIds ?? []),
      ...unresolvedCalls.map((call) => call.id),
    ]),
  ];

  const verificationEntries: NonNullable<CompactionSummary['verification']> = [
    ...(options.facts?.verification ?? []),
    ...toolOperations
      .filter((operation) => operation.status === 'failed')
      .map((operation) => ({
        check: `tool ${operation.toolName} (${operation.id})`,
        status: 'failed' as const,
      })),
  ];

  const rawSummary = buildPreparedSummary({
    objective,
    assistantText: lastAssistant ? contentText(lastAssistant) : '',
    toolNames,
    files,
    completed: false,
    verified: options.facts?.verified,
    verificationEvidence: options.facts?.verificationEvidence,
    pendingOperationIds,
    acceptanceCriteria: options.acceptanceCriteria,
    constraints: options.constraints,
    decisions: options.facts?.decisions,
    verifiedFacts: options.facts?.verifiedFacts,
    unverified: options.facts?.unverifiedClaims,
    verification: verificationEntries,
    completedWork: [
      ...excludedMessages
        .filter((message) => message.role === 'assistant')
        .map((message) => {
          const text = contentText(message);
          return text ? `Earlier assistant response: ${text.slice(0, 160)}` : '';
        })
        .filter(Boolean),
      ...toolOutputExcerpts(excludedMessages),
    ],
    pinnedInstructions: pinnedInstructions(messages),
    pendingOperations: pendingOperationIds.map((id) => ({
      id,
      description: `Operation ${id} was still pending when the summary was prepared.`,
      state: 'pending' as const,
    })),
    failedApproaches,
    nextActions: options.facts?.nextActions,
    artifacts: options.facts?.artifacts,
    fileRevisions: options.facts?.fileRevisions,
    artifactRefs: options.facts?.artifactRefs,
    toolOperations,
    pendingApprovals: options.facts?.pendingApprovals,
    openQuestions: options.facts?.openQuestions,
    contradictions: options.facts?.contradictions,
    pluginRefs: options.facts?.pluginRefs,
    skillRefs: options.facts?.skillRefs,
    researchEvidence: options.facts?.researchEvidence,
    retrievalHints: options.facts?.retrievalHints,
    focusInstructions: options.focusInstructions,
    branchSummary: options.facts?.branchSummary,
    archiveRefs: archive
      ? [{
          archiveId: archive.archiveId,
          kind: 'messages',
          label: `${excludedMessages.length} archived message(s)`,
          messageIds: archive.messageIds.slice(0, 200),
        }]
      : undefined,
    sourceEntryRange: archive
      ? {
          throughEntryId: archive.coveredThroughEntryId ?? leafId,
          messageCount: excludedMessages.length,
          archiveIds: [archive.archiveId],
        }
      : undefined,
  });

  const summary = boundSummaryTokens(rawSummary, options.maxSummaryTokens ?? 1_200);
  const parsedSummary = parseCompactionSummary(summary);
  const expectations: IntegrityExpectations = {
    pendingOperationIds,
    failedChecks: verificationEntries.filter((entry) => entry.status === 'failed').map((entry) => entry.check),
    ...(options.integrityExpectations ?? {}),
  };
  const integrity = checkSummaryIntegrity(parsedSummary, expectations);
  const summaryTokens = estimateTokens(renderCompactionNote(parsedSummary));

  let candidate: CompactionCandidate | undefined;
  if (options.candidateState) {
    const coveredEntryIds = excludedMessages.map((message) => messageEntryByMessageId.get(message.id) ?? message.id);
    candidate = {
      id: options.candidateId ?? `candidate_${sessionId}_${Date.now()}`,
      preparedAt: Date.now(),
      state: options.candidateState,
      modelKey: options.modelKey ?? options.candidateState.modelKey ?? 'unknown',
      summary: parsedSummary,
      summaryTokens,
      coveredThroughEntryId: excludedMessages.at(-1)?.id ?? leafId,
      coveredEntryIds,
      ...(options.providerId ? { providerId: options.providerId } : {}),
      ...(options.focusInstructions ? { focusInstructions: options.focusInstructions } : {}),
      integrity,
      ...(options.nativeState !== undefined ? { nativeState: options.nativeState } : {}),
      ...(archive ? { archiveIds: [archive.archiveId] } : {}),
    };
    const currentState: CompactionContextState = {
      sessionId,
      branchId,
      leafId,
      epoch,
      promptFingerprint: options.promptFingerprint ?? options.candidateState.promptFingerprint,
      toolsetFingerprint: options.toolsetFingerprint ?? options.candidateState.toolsetFingerprint,
      workspaceRevision: options.workspaceRevision ?? options.candidateState.workspaceRevision,
      modelKey: options.modelKey ?? options.candidateState.modelKey ?? 'unknown',
      ...(options.pluginGeneration !== undefined || options.candidateState.pluginGeneration !== undefined
        ? { pluginGeneration: options.pluginGeneration ?? options.candidateState.pluginGeneration }
        : {}),
      ...(options.providerId !== undefined || options.candidateState.providerId !== undefined
        ? { providerId: options.providerId ?? options.candidateState.providerId }
        : {}),
    };
    const validation = validateCandidate(candidate, currentState);
    if (!validation.valid && integrity.ok) {
      // Caller asked for a candidate bound to a state; a mismatch is rejected,
      // never rewritten into the current context.
      const tokensAfter = tokensBefore;
      return {
        messages: [...messages],
        summary: null,
        droppedIds: [],
        structuredSummary: parsedSummary,
        ...(archive ? { archive } : {}),
        integrity,
        candidate,
        report: buildCompactionReport({
          candidate,
          summary: parsedSummary,
          sessionId,
          branchId,
          leafId,
          epoch,
          trigger,
          status: 'rejected',
          modelKey: candidate.modelKey,
          providerId: options.providerId,
          tokensBefore,
          tokensAfter,
          preservedMessageCount: messages.length,
          archivedMessageCount: excludedMessages.length,
          headroomAfter: window.budget.remaining,
          validationOk: false,
          validationIssues: validation.reasons,
          archiveId: archive?.archiveId,
          archivedEntryIds: archive?.messageIds,
          pluginGeneration: options.pluginGeneration,
        }),
      };
    }
  }

  const tokensAfter = keptMessages.reduce((sum, message) => sum + estimateMessageTokens(message), 0) + summaryTokens;
  if (!integrity.ok) {
    return {
      messages: [...messages],
      summary: null,
      droppedIds: [],
      structuredSummary: parsedSummary,
      ...(archive ? { archive } : {}),
      integrity,
      ...(candidate ? { candidate } : {}),
      report: buildCompactionReport({
        candidate,
        summary: parsedSummary,
        sessionId,
        branchId,
        leafId,
        epoch,
        trigger,
        status: 'rejected',
        modelKey: options.modelKey ?? options.candidateState?.modelKey ?? 'unknown',
        providerId: options.providerId,
        tokensBefore,
        tokensAfter: tokensBefore,
        preservedMessageCount: messages.length,
        archivedMessageCount: excludedMessages.length,
        headroomAfter: window.budget.remaining,
        validationOk: false,
        validationIssues: integrity.issues,
        archiveId: archive?.archiveId,
        archivedEntryIds: archive?.messageIds,
        pluginGeneration: options.pluginGeneration,
      }),
    };
  }

  summaryText = renderCompactionNote(parsedSummary);
  await persistSummaryMemory(options, summaryText);

  const preservedMessageCount = keptMessages.length;
  const report = buildCompactionReport({
    candidate,
    summary: parsedSummary,
    sessionId,
    branchId,
    leafId,
    epoch,
    trigger,
    status: 'applied',
    modelKey: options.modelKey ?? options.candidateState?.modelKey ?? 'unknown',
    providerId: options.providerId,
    tokensBefore,
    tokensAfter,
    preservedMessageCount,
    archivedMessageCount: excludedMessages.length,
    headroomAfter: window.budget.remaining - summaryTokens,
    validationOk: true,
    archiveId: archive?.archiveId,
    archivedEntryIds: archive?.messageIds,
    summaryCostTokens: summaryTokens,
    pluginGeneration: options.pluginGeneration,
  });

  return {
    messages: keptMessages,
    summary: summaryText,
    droppedIds: excludedMessages.map((message) => message.id),
    structuredSummary: parsedSummary,
    ...(archive ? { archive } : {}),
    integrity,
    ...(candidate ? { candidate } : {}),
    report,
  };
}
