/**
 * In-loop context management.
 *
 * `compactHistory` trims prior conversation before the loop starts. Inside the
 * loop the transcript grows every turn with tool calls and observations, so
 * this applies the same authoritative policy at safe boundaries: archive and
 * elide bulky old tool output first, then drop the oldest turns while keeping
 * the system prompt, first user turn, structured execution state and recent
 * exchange intact.
 *
 * A cut never separates an assistant tool call from its tool result, and the
 * canonical in-loop transcript object is never mutated.
 */

import type { StreamMessage } from '../adapters/types';
import type { CompactionSummary } from '../context/compaction';
import {
  checkSummaryIntegrity,
  parseCompactionSummary,
  pinnedInstructionsFromText,
  renderCompactionNote,
} from '../context/compaction';
import { truncateHeadTail } from '../lib/text-truncation';
import { buildPreparedSummary } from '../context/prepare';
import {
  archiveCompactedMessages,
  archiveToolOutput,
  type ArchivedContextEntry,
  type ArchiveMessagesResult,
  type ContextArchiveStore,
} from '../context/archive';
import {
  buildCompactionReport,
  resolveCompactionPolicy,
  type CompactionPolicyOverrides,
  type CompactionReport,
  type CompactionTrigger,
} from '../context/policy';

/**
 * Execution facts that must survive compaction.
 *
 * Tier-2 compaction drops middle turns, which used to take the
 * `update_plan` calls, the file paths that were written and the failed calls
 * with them. The model then forgot what it had already done and repeated it.
 * These are re-stated in the compaction note instead.
 */
export interface CompactionFacts {
  /** Rendered task plan, when the host has one. */
  taskPlan?: string | null;
  changedFiles?: readonly string[];
  failedCalls?: readonly string[];
  /** Tools that ran at least once; names only, never arguments. */
  toolsUsed?: readonly string[];
  /** Background shell task ids started in this run. Ids only, never command text or output. */
  shellTasks?: readonly string[];
  /** Files read, as `path@nextOffset#revision` of the last read. Paths/numbers only. */
  readState?: readonly string[];
  /** Spill ids handed to the model, for read_spill paging. Ids only. */
  spillRefs?: readonly string[];
  /** Calls started but not yet observed at compaction time. Tool names only. */
  pendingOps?: readonly string[];
  /** Verified facts with evidence; never populated from tool success alone. */
  verifiedFacts?: CompactionSummary['verifiedFacts'];
  /** Claims that remain unverified. */
  unverifiedClaims?: CompactionSummary['unverified'];
  /** Verification checks already performed. */
  verification?: CompactionSummary['verification'];
  /** Decisions with observable rationale. */
  decisions?: CompactionSummary['decisions'];
  /** Failed approaches that must not be retried. */
  failedApproaches?: readonly string[];
  /** Next actions if the host knows them. */
  nextActions?: readonly string[];
  /** Archive/resource references for retrieval. */
  retrievalHints?: CompactionSummary['retrievalHints'];
  /** Active plugin provenance. */
  pluginRefs?: CompactionSummary['pluginRefs'];
  skillRefs?: CompactionSummary['skillRefs'];
  /** Artifact references. */
  artifactRefs?: CompactionSummary['artifactRefs'];
  /** Research evidence with source status. */
  researchEvidence?: CompactionSummary['researchEvidence'];
  /** Pending approval labels or ids. */
  pendingApprovals?: readonly string[];
  /** Completed non-idempotent operations that must not be repeated after compaction. */
  completedOperations?: readonly {
    id: string;
    toolName: string;
    outcome: 'completed' | 'failed';
    sideEffect?: string;
  }[];
}

export interface ContextPolicy {
  /** Model context window in tokens. */
  contextWindow: number;
  /** Execution state the compacted transcript must not lose. */
  facts?: CompactionFacts;
  /** Reply + tool schemas; never handed to history. */
  reserveTokens: number;
  /** Fraction of the usable window that triggers compaction. */
  highWater?: number;
  /** Messages at the tail that are never elided or dropped. */
  keepRecentMessages?: number;
  /** Approximate tokens per character when the provider gives no count. */
  charsPerToken?: number;
  /** Structured compaction binding and archive options. */
  sessionId?: string;
  branchId?: string;
  modelKey?: string;
  providerId?: string;
  pluginGeneration?: string;
  trigger?: CompactionTrigger;
  focusInstructions?: readonly string[];
  archiveStore?: ContextArchiveStore;
  policyOverrides?: CompactionPolicyOverrides;
  toolOutputArchiveThresholdChars?: number;
}

export interface CompactionResult {
  messages: StreamMessage[];
  tier: 0 | 1 | 2;
  /** Tokens saved, as estimated before/after. */
  savedTokens: number;
  structuredSummary?: CompactionSummary;
  archive?: ArchiveMessagesResult;
  archivedEntries?: ArchivedContextEntry[];
  report?: CompactionReport;
}

const ELIDED = '[elided: earlier tool output removed to stay within the context window]';

function textOf(message: StreamMessage): string {
  return message.content.map((part) => (part.type === 'text' ? part.text : '')).join('\n');
}

function otherContentMarker(message: StreamMessage): string {
  const other = message.content.filter((part) => part.type !== 'text');
  if (other.length === 0) return '';
  return `\n[${other.length} non-text content part(s) omitted; source message ${message.toolCallId ?? 'attachment'}]`;
}

/**
 * Render the execution facts a compacted transcript must keep.
 * Bounded and name-only where possible: a path, tool name or id is enough to
 * stop the model repeating work; secrets and raw output are never included.
 */
export function renderFacts(facts: CompactionFacts | undefined, limit = 8): string {
  if (!facts) return '';
  const lines: string[] = [];
  const plan = facts.taskPlan?.trim();
  if (plan) lines.push(`plan:\n${plan.slice(0, 900)}`);
  if (facts.changedFiles && facts.changedFiles.length > 0) {
    lines.push(`files already written: ${facts.changedFiles.slice(0, limit).join(', ')}`);
  }
  if (facts.toolsUsed && facts.toolsUsed.length > 0) {
    lines.push(`tools already used: ${facts.toolsUsed.slice(0, limit).join(', ')}`);
  }
  if (facts.failedCalls && facts.failedCalls.length > 0) {
    const seen = [...new Set(facts.failedCalls)];
    lines.push(`calls that already failed (do not repeat): ${seen.slice(0, limit).join('; ')}`);
  }
  if (facts.shellTasks && facts.shellTasks.length > 0) {
    lines.push(`background shell tasks (use shell_status to wait or read output; do not restart): ${facts.shellTasks.slice(0, limit).join(', ')}`);
  }
  if (facts.readState && facts.readState.length > 0) {
    lines.push(`reads already done (path@nextOffset#revision; a write since then makes the revision stale): ${facts.readState.slice(0, limit).join(', ')}`);
  }
  if (facts.spillRefs && facts.spillRefs.length > 0) {
    lines.push(`spilled outputs kept (page with read_spill): ${facts.spillRefs.slice(0, limit).join(', ')}`);
  }
  if (facts.pendingOps && facts.pendingOps.length > 0) {
    lines.push(`operations in flight when compaction ran (check status before repeating): ${facts.pendingOps.slice(0, limit).join(', ')}`);
  }
  if (facts.completedOperations && facts.completedOperations.length > 0) {
    lines.push(`completed operations already executed (do not repeat): ${facts.completedOperations.slice(0, limit).map((entry) => `${entry.toolName}${entry.sideEffect ? ` [${entry.sideEffect}]` : ''} (${entry.outcome}, call ${entry.id})`).join('; ')}`);
  }
  if (facts.verifiedFacts && facts.verifiedFacts.length > 0) {
    lines.push(`verified facts: ${facts.verifiedFacts.slice(0, limit).map((entry) => `${entry.fact} [${entry.evidence.slice(0, 3).join(', ')}]`).join('; ')}`);
  }
  if (facts.unverifiedClaims && facts.unverifiedClaims.length > 0) {
    lines.push(`unverified claims: ${facts.unverifiedClaims.slice(0, limit).map((entry) => `${entry.claim} (${entry.confidence})`).join('; ')}`);
  }
  if (facts.verification && facts.verification.length > 0) {
    lines.push(`verification state: ${facts.verification.slice(0, limit).map((entry) => `${entry.check}: ${entry.status}`).join('; ')}`);
  }
  if (facts.decisions && facts.decisions.length > 0) {
    lines.push(`decisions: ${facts.decisions.slice(0, limit).map((entry) => `${entry.decision} (${entry.rationale})`).join('; ')}`);
  }
  if (facts.failedApproaches && facts.failedApproaches.length > 0) {
    lines.push(`failed approaches: ${[...new Set(facts.failedApproaches)].slice(0, limit).join('; ')}`);
  }
  if (facts.pendingApprovals && facts.pendingApprovals.length > 0) {
    lines.push(`pending approvals: ${facts.pendingApprovals.slice(0, limit).join(', ')}`);
  }
  if (facts.artifactRefs && facts.artifactRefs.length > 0) {
    lines.push(`artifacts: ${facts.artifactRefs.slice(0, limit).map((entry) => `${entry.id}${entry.kind ? ` [${entry.kind}]` : ''}`).join(', ')}`);
  }
  if (facts.pluginRefs && facts.pluginRefs.length > 0) {
    lines.push(`plugins active: ${facts.pluginRefs.slice(0, limit).map((entry) => `${entry.pluginId}${entry.version ? `@${entry.version}` : ''}${entry.generation !== undefined ? `#${entry.generation}` : ''}`).join(', ')} (permissions are re-resolved by the host)`);
  }
  if (facts.skillRefs && facts.skillRefs.length > 0) {
    lines.push(`skills in use: ${facts.skillRefs.slice(0, limit).map((entry) => entry.id).join(', ')}`);
  }
  if (facts.researchEvidence && facts.researchEvidence.length > 0) {
    lines.push(`research evidence: ${facts.researchEvidence.slice(0, limit).map((entry) => `${entry.id}${entry.status ? ` [${entry.status}]` : ''}${entry.url ? ` ${entry.url}` : ''}`).join('; ')}`);
  }
  if (facts.retrievalHints && facts.retrievalHints.length > 0) {
    lines.push(`retrieval hints: ${facts.retrievalHints.slice(0, limit).map((entry) => `${entry.kind}:${entry.ref}`).join(', ')}`);
  }
  if (lines.length === 0) return '';
  return `\n\n[execution facts kept across compaction]\n${lines.join('\n')}`;
}

function messageChars(message: StreamMessage): number {
  const parts = message.content;
  if (parts.length === 0) return 0;
  let total = parts.length - 1;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (part.type === 'text') total += part.text.length;
  }
  return total;
}

export function estimateTokens(messages: readonly StreamMessage[], charsPerToken = 4): number {
  let chars = 0;
  for (const message of messages) {
    chars += messageChars(message);
    for (const call of message.toolCalls ?? []) chars += call.arguments.length + call.name.length;
  }
  return Math.ceil(chars / Math.max(1, charsPerToken));
}

/** First index that may start the kept tail without orphaning a tool result. */
export function findSafeCut(messages: readonly StreamMessage[], keepRecent: number): number {
  let cut = Math.max(0, messages.length - Math.max(1, keepRecent));
  // Never begin the tail with a tool result: its assistant call would be gone.
  while (cut < messages.length && messages[cut].role === 'tool') cut += 1;
  return Math.min(cut, messages.length);
}

function informativeElision(message: StreamMessage, archiveEntryId?: string): string {
  const raw = textOf(message);
  const text = raw.replace(/\s+/g, ' ').trim();
  const preview = truncateHeadTail(text, {
    headChars: 180,
    tailChars: 80,
    alignTailToLine: false,
  });
  const label = message.toolName ?? 'tool';
  const callId = message.toolCallId ? `, call ${message.toolCallId}` : '';
  const archive = archiveEntryId
    ? ` Archive entry ${archiveEntryId}; retrieve it by id or tool call.`
    : ' Full output was archived by the host; retrieve it by tool call if needed.';
  return `[elided output from ${label}${callId} (${raw.length} chars)${archive}]\n${preview}`;
}

function pinnedInstructionsFromMessages(messages: readonly StreamMessage[]): string[] {
  const firstUser = messages.find((message) => message.role === 'user' && textOf(message).trim());
  return firstUser ? pinnedInstructionsFromText(textOf(firstUser)) : [];
}

function buildLoopSummary(
  facts: CompactionFacts | undefined,
  policy: ContextPolicy,
  cut: number,
  archivedCount: number,
  archivedEntries: readonly ArchivedContextEntry[] = [],
  pinnedInstructions: readonly string[] = [],
): CompactionSummary {
  const taskPlan = facts?.taskPlan?.trim();
  const failedChecks = (facts?.failedCalls ?? []).map((call) => `previous call failed: ${call.slice(0, 100)}`);
  const summary = buildPreparedSummary({
    objective: policy.focusInstructions?.[0] ?? (taskPlan ? `Continue the current task: ${taskPlan.split('\n')[0].replace(/^Plan[^:]*:\s*/, '').slice(0, 160)}` : 'Continue the current task.'),
    assistantText: '',
    toolNames: facts?.toolsUsed ?? [],
    files: facts?.changedFiles ?? [],
    completed: false,
    pendingOperationIds: facts?.pendingOps ?? [],
    constraints: facts?.failedApproaches,
    decisions: facts?.decisions,
    verifiedFacts: facts?.verifiedFacts,
    unverified: facts?.unverifiedClaims,
    verification: [
      ...(facts?.verification ?? []),
      ...failedChecks.map((check) => ({ check, status: 'failed' as const })),
    ],
    completedWork: [
      `${cut} earlier message(s) were compacted to fit the context window.`,
      ...(archivedCount > 0 ? [`${archivedCount} raw entry(s) are archived and retrievable by id.`] : []),
      ...(facts?.completedOperations ?? []).map((operation) => `already executed: ${operation.toolName} (${operation.outcome}, call ${operation.id}); do not repeat without checking state`),
    ],
    activeWork: taskPlan ? [`Current plan:\n${taskPlan.slice(0, 900)}`] : ['Continue the in-progress execution.'],
    failedApproaches: [
      ...(facts?.failedApproaches ?? []),
      ...(facts?.failedCalls ?? []).map((call) => `failed call: ${call}`),
      ...(facts?.completedOperations ?? []).filter((operation) => operation.outcome === 'failed').map((operation) => `failed operation: ${operation.toolName} (${operation.id})`),
    ],
    nextActions: facts?.nextActions,
    artifactRefs: facts?.artifactRefs,
    toolOperations: [
      ...(facts?.completedOperations ?? []).map((operation) => ({
        id: operation.id,
        toolName: operation.toolName,
        status: operation.outcome,
      })),
      ...(facts?.pendingOps ?? []).map((id) => ({
        id,
        toolName: id,
        status: 'pending' as const,
      })),
    ],
    pendingApprovals: facts?.pendingApprovals,
    pluginRefs: facts?.pluginRefs,
    skillRefs: facts?.skillRefs,
    researchEvidence: facts?.researchEvidence,
    retrievalHints: [
      ...(facts?.retrievalHints ?? []),
      ...archivedEntries.slice(0, 30).map((entry) => ({ kind: 'tool' as const, ref: `archive:${entry.id}` })),
      ...(facts?.spillRefs ?? []).map((ref) => ({ kind: 'tool' as const, ref: `spill:${ref}` })),
      ...(facts?.readState ?? []).map((ref) => ({ kind: 'file' as const, ref })),
    ],
    focusInstructions: policy.focusInstructions,
    pinnedInstructions,
  });
  return parseCompactionSummary(summary);
}

function buildNote(
  cut: number,
  facts: CompactionFacts | undefined,
  policy: ContextPolicy,
  options: { structured?: CompactionSummary; archivedCount?: number } = {},
): string {
  const archivedNote = options.archivedCount && options.archivedCount > 0
    ? ` ${options.archivedCount} raw message(s) were archived and remain retrievable without injecting them back into the prompt.`
    : ' Re-run a read if you need an earlier result.';
  const factsBlock = renderFacts(policy.facts);
  const structuredBlock = options.structured ? `\n\n${renderCompactionNote(options.structured)}` : '';
  return `[working notes] ${cut} earlier message(s) were compacted to fit the context window.`
    + ' Continue from the observations below; do not repeat completed or non-idempotent operations.'
    + archivedNote
    + factsBlock
    + structuredBlock;
}

export function compactTranscript(
  messages: readonly StreamMessage[],
  policy: ContextPolicy,
): CompactionResult {
  const before = estimateTokens(messages, policy.charsPerToken);
  const effectivePolicy = resolveCompactionPolicy(
    { usableWindow: Math.max(1, policy.contextWindow - policy.reserveTokens) },
    { ...(policy.policyOverrides ?? {}), keepRecentMessages: policy.keepRecentMessages },
  );
  const highWater = policy.highWater ?? 0.7;
  const budget = Math.floor(
    (policy.contextWindow - policy.reserveTokens) * Math.min(highWater, effectivePolicy.compactAt),
  );
  if (before <= budget) return { messages: [...messages], tier: 0, savedTokens: 0 };

  const keepRecent = effectivePolicy.keepRecentMessages;
  const cut = findSafeCut(messages, keepRecent);
  const head = messages.slice(0, cut);
  const tail = messages.slice(cut);

  // Tier 1: keep every turn, replace bulky old tool observations with a
  // bounded, informative marker (there is no async archive in the sync path).
  const elidedHead = head.map((message): StreamMessage => {
    if (message.role !== 'tool') return message;
    const text = textOf(message);
    if (text.length <= ELIDED.length) return message;
    return {
      ...message,
      content: [{ type: 'text', text: informativeElision(message) + otherContentMarker(message) }],
    };
  });
  const tier1 = [...elidedHead, ...tail];
  const afterElide = estimateTokens(tier1, policy.charsPerToken);
  if (afterElide <= budget) {
    return { messages: tier1, tier: 1, savedTokens: before - afterElide };
  }

  // Tier 2: keep the system prompt, the first user turn, structured state and
  // the recent tail.
  const system = messages.filter((message) => message.role === 'system');
  const firstUser = messages.find((message) => message.role === 'user');
  const kept = [
    ...system,
    ...(firstUser && !system.includes(firstUser) ? [firstUser] : []),
    ...tail.filter((message) => !system.includes(message)),
  ];
  const structured = buildLoopSummary(
    policy.facts,
    policy,
    cut,
    0,
    [],
    pinnedInstructionsFromMessages(messages),
  );
  const note: StreamMessage = {
    role: 'user',
    content: [{
      type: 'text',
      text: buildNote(cut, policy.facts, policy, { structured }),
    }],
  };
  const anchor = Math.min(kept.length, system.length + (firstUser ? 1 : 0));
  const compacted = [...kept.slice(0, anchor), note, ...kept.slice(anchor)];
  const after = estimateTokens(compacted, policy.charsPerToken);
  return {
    messages: compacted,
    tier: 2,
    savedTokens: before - after,
    structuredSummary: structured,
    report: buildCompactionReport({
      summary: structured,
      sessionId: policy.sessionId ?? 'agent',
      branchId: policy.branchId ?? 'main',
      leafId: tail.at(-1)?.toolCallId ?? 'leaf',
      epoch: 0,
      trigger: policy.trigger ?? 'automatic',
      status: 'applied',
      modelKey: policy.modelKey ?? 'unknown',
      providerId: policy.providerId,
      tokensBefore: before,
      tokensAfter: after,
      preservedMessageCount: kept.length + 1,
      archivedMessageCount: cut,
      headroomAfter: Math.floor(policy.contextWindow - policy.reserveTokens) - after,
      validationOk: true,
      focusInstructions: policy.focusInstructions,
      pluginGeneration: policy.pluginGeneration,
    }),
  };
}

/**
 * Async in-loop compaction with archive retrieval. Used by the agent loop so
 * elided tool output is saved as bounded archive entries and referenced by id.
 */
export async function compactTranscriptWithArchive(
  messages: readonly StreamMessage[],
  policy: ContextPolicy,
): Promise<CompactionResult> {
  const before = estimateTokens(messages, policy.charsPerToken);
  const effectivePolicy = resolveCompactionPolicy(
    { usableWindow: Math.max(1, policy.contextWindow - policy.reserveTokens) },
    { ...(policy.policyOverrides ?? {}), keepRecentMessages: policy.keepRecentMessages },
  );
  const highWater = policy.highWater ?? 0.7;
  const budget = Math.floor(
    (policy.contextWindow - policy.reserveTokens) * Math.min(highWater, effectivePolicy.compactAt),
  );
  if (before <= budget) {
    return {
      messages: [...messages],
      tier: 0,
      savedTokens: 0,
      report: buildCompactionReport({
        sessionId: policy.sessionId ?? 'agent',
        branchId: policy.branchId ?? 'main',
        leafId: 'leaf',
        epoch: 0,
        trigger: policy.trigger ?? 'automatic',
        status: 'skipped',
        modelKey: policy.modelKey ?? 'unknown',
        providerId: policy.providerId,
        tokensBefore: before,
        tokensAfter: before,
        preservedMessageCount: messages.length,
        archivedMessageCount: 0,
        headroomAfter: Math.floor(policy.contextWindow - policy.reserveTokens) - before,
        validationOk: true,
      }),
    };
  }

  const sessionId = policy.sessionId ?? 'agent';
  const branchId = policy.branchId ?? 'main';
  const cut = findSafeCut(messages, effectivePolicy.keepRecentMessages);
  const head = messages.slice(0, cut);
  const tail = messages.slice(cut);
  const archivedEntries: ArchivedContextEntry[] = [];
  const threshold = policy.toolOutputArchiveThresholdChars ?? effectivePolicy.archiveToolThresholdChars;

  const elidedHead: StreamMessage[] = [];
  for (let index = 0; index < head.length; index += 1) {
    const message = head[index];
    if (message.role !== 'tool') {
      elidedHead.push(message);
      continue;
    }
    const text = textOf(message);
    if (text.length <= Math.min(ELIDED.length, threshold)) {
      elidedHead.push(message);
      continue;
    }
    let archiveEntryId: string | undefined;
    if (text.length > threshold) {
      try {
        const entry = await archiveToolOutput(
          {
            sessionId,
            branchId,
            toolCallId: message.toolCallId,
            toolName: message.toolName,
            messageId: `agent_${index}_${message.toolCallId ?? 'tool'}`,
            content: text,
            ...(message.toolName ? { sourceRef: `tool:${message.toolName}` } : {}),
          },
          policy.archiveStore,
        );
        archiveEntryId = entry.id;
        archivedEntries.push(entry);
      } catch {
        // Archival is best-effort; the marker still tells the model the output was elided.
      }
    }
    elidedHead.push({
      ...message,
      content: [{ type: 'text', text: informativeElision(message, archiveEntryId) + otherContentMarker(message) }],
    });
  }
  const tier1 = [...elidedHead, ...tail];
  const afterElide = estimateTokens(tier1, policy.charsPerToken);
  if (afterElide <= budget) {
    const report = buildCompactionReport({
      sessionId,
      branchId,
      leafId: tail.at(-1)?.toolCallId ?? 'leaf',
      epoch: 0,
      trigger: policy.trigger ?? 'automatic',
      status: 'applied',
      modelKey: policy.modelKey ?? 'unknown',
      providerId: policy.providerId,
      tokensBefore: before,
      tokensAfter: afterElide,
      preservedMessageCount: tier1.length,
      archivedMessageCount: archivedEntries.length,
      archivedEntryIds: archivedEntries.map((entry) => entry.id),
      headroomAfter: Math.floor(policy.contextWindow - policy.reserveTokens) - afterElide,
      validationOk: true,
      focusInstructions: policy.focusInstructions,
      pluginGeneration: policy.pluginGeneration,
    });
    return {
      messages: tier1,
      tier: 1,
      savedTokens: before - afterElide,
      archivedEntries,
      report,
    };
  }

  const system = messages.filter((message) => message.role === 'system');
  const firstUser = messages.find((message) => message.role === 'user');
  const kept = [
    ...system,
    ...(firstUser && !system.includes(firstUser) ? [firstUser] : []),
    ...tail.filter((message) => !system.includes(message)),
  ];
  let archive: ArchiveMessagesResult | undefined;
  if (policy.sessionId) {
    // Archive raw text of dropped turns before the projection is validated so
    // every dropped message has a retrievable source reference.
    const entries: ArchivedContextEntry[] = [];
    for (let index = 0; index < head.length; index += 1) {
      const message = head[index];
      if (message.role !== 'user' && message.role !== 'assistant') continue;
      const text = `${message.role}: ${textOf(message)}${otherContentMarker(message)}`.trim();
      if (!text || text.length < 20) continue;
      try {
        const entry = await archiveToolOutput(
          {
            sessionId,
            branchId,
            toolName: `message:${message.role}`,
            messageId: `agent_${index}_${message.toolCallId ?? message.role}`,
            content: text,
          },
          policy.archiveStore,
        );
        entries.push(entry);
      } catch {
        // Best-effort archival.
      }
    }
    if (entries.length > 0) archivedEntries.push(...entries);
  }

  const structured = buildLoopSummary(
    policy.facts,
    policy,
    cut,
    archivedEntries.length,
    archivedEntries,
    pinnedInstructionsFromMessages(messages),
  );
  const failedChecks = [...new Set((policy.facts?.failedCalls ?? []).map((call) => `previous call failed: ${call.slice(0, 100)}`))];
  const integrity = checkSummaryIntegrity(structured, {
    pendingOperationIds: policy.facts?.pendingOps ?? [],
    failedChecks,
    pendingApprovalIds: policy.facts?.pendingApprovals,
    knownReferences: policy.facts?.changedFiles,
  });
  if (!integrity.ok) {
    return {
      messages: [...messages],
      tier: 0,
      savedTokens: 0,
      structuredSummary: structured,
      archivedEntries,
      report: buildCompactionReport({
        summary: structured,
        sessionId,
        branchId,
        leafId: tail.at(-1)?.toolCallId ?? 'leaf',
        epoch: 0,
        trigger: policy.trigger ?? 'automatic',
        status: 'rejected',
        modelKey: policy.modelKey ?? 'unknown',
        providerId: policy.providerId,
        tokensBefore: before,
        tokensAfter: before,
        preservedMessageCount: messages.length,
        archivedMessageCount: archivedEntries.length,
        headroomAfter: Math.floor(policy.contextWindow - policy.reserveTokens) - before,
        validationOk: false,
        validationIssues: integrity.issues,
        pluginGeneration: policy.pluginGeneration,
      }),
    };
  }

  const note: StreamMessage = {
    role: 'user',
    content: [{
      type: 'text',
      text: buildNote(cut, policy.facts, policy, { structured, archivedCount: archivedEntries.length }),
    }],
  };
  const anchor = Math.min(kept.length, system.length + (firstUser ? 1 : 0));
  const compacted = [...kept.slice(0, anchor), note, ...kept.slice(anchor)];
  const after = estimateTokens(compacted, policy.charsPerToken);
  const report = buildCompactionReport({
    summary: structured,
    sessionId,
    branchId,
    leafId: tail.at(-1)?.toolCallId ?? 'leaf',
    epoch: 0,
    trigger: policy.trigger ?? 'automatic',
    status: 'applied',
    modelKey: policy.modelKey ?? 'unknown',
    providerId: policy.providerId,
    tokensBefore: before,
    tokensAfter: after,
    preservedMessageCount: kept.length + 1,
    archivedMessageCount: head.length,
    archivedEntryIds: archivedEntries.map((entry) => entry.id),
    headroomAfter: Math.floor(policy.contextWindow - policy.reserveTokens) - after,
    validationOk: true,
    focusInstructions: policy.focusInstructions,
    pluginGeneration: policy.pluginGeneration,
  });
  return {
    messages: compacted,
    tier: 2,
    savedTokens: before - after,
    structuredSummary: structured,
    archive,
    archivedEntries,
    report,
  };
}
