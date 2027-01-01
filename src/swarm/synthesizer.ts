/**
 * Final synthesis with an evidence-aware gate.
 *
 * The synthesizer reads every required task result with its execution and
 * verification status, separates verified findings from provisional ones, and
 * refuses to hide incomplete work behind fluent prose.
 */
import type { ProviderId } from '../types/models';
import type { Result } from '../types/swarm/ids';
import { Ok, Err } from '../types/swarm/ids';
import type { SwarmError } from '../types/swarm/errors';
import type { ITaskGraph, TaskNode } from '../types/swarm/task-graph';
import type { IBlackboard } from '../types/swarm/blackboard';
import type { TokenUsage } from '../types/adapters';
import type { IArtifactStore } from '../types/swarm/artifacts';
import type { FinalizationSummary, SubtaskAggregate, SubtaskResult } from '../types/swarm/reliability';
import { runAgentLLM, buildSimpleMessages, type AgentLLMModelTarget } from './agent-llm';
import { stripAnyToolBlocks } from './sub-agent';
import { canonicalUrl, validateAnswerCitations } from '../web/answer-citations';
import { aggregateSubtaskResults, buildSubtaskResult } from './contracts/subtask-result';
import { validateTechnicalOutput, buildClaimCorrectionNotice } from './technical/artifact-validator';
import { buildFinalizationFooter, enforceCompletionHonesty } from './finalization';
import {
  classifyTaskIntent,
  contractForClassification,
  scrubInternalMetadata,
  shouldSurfaceDiagnostics,
} from '../context-integrity';
import type { OutputContract } from '../context-integrity';

const SYNTHESIZER_SYSTEM = `You are the synthesizer for an autonomous swarm. You receive the original user task, each sub-task result with its execution and verification status, and an evidence summary. Produce ONE coherent final answer for the user.

Rules:
- Address the user directly (no meta-commentary about agents, plans, or DAGs).
- Integrate every relevant sub-result; cite them implicitly by content, not by id.
- Cite a source only with a URL from the retrieved-sources list, copied exactly. Never write a URL from memory.
- Distinguish evidence levels explicitly when you use a finding:
  * VERIFIED results may be stated as findings.
  * PROVISIONAL / UNVERIFIED results must be labelled provisional; never state them as established fact.
  * FAILED / SKIPPED tasks provided no evidence. Never claim they supplied findings.
- Do not claim that all tasks were completed or verified unless the evidence summary says every required sub-task was verified.
- Separate the answer into: (1) requirements directly stated by the user, (2) assumptions or proposed defaults introduced by the agents, (3) recommended design/pseudocode, (4) measured or externally sourced claims. Never attribute an assumption to the user.
- Performance numbers (throughput, latency, p95/p99, memory) are only stated as measured if the evidence summary includes a measurement or source. Otherwise label them as illustrative assumptions, not benchmarks.
- If code is provided, do not claim it was executed unless a tool result proves execution. Distinguish working code from illustrative pseudocode.
- If some sub-tasks failed or returned no useful output, work around them and say plainly what is missing.
- Match the level of formality of the original task.
- Deduplicate: if two sub-results say the same thing, keep one statement. Do not count agreement between sub-agents as independent evidence; they may share the same source or bias. State evidence once, with its source.
- Contradictions: if sub-results disagree, name the disagreement plainly, say which claim has stronger evidence (a retrieved source, a tool result, a file), and do not manufacture consensus. If evidence is equal, present both sides.
- Confidence follows evidence, not agent count. Five agents asserting the same unsourced claim is still one unsourced claim.`;

/**
 * Creative synthesis keeps the synthesizer identity but replaces the universal
 * reporting rules (requirements / assumptions / design / measurements) that
 * forced creative work into a technical report.
 */
const CREATIVE_SYNTHESIZER_SYSTEM = `You are the synthesizer for an autonomous swarm. You receive the original user task and one or more drafts produced by the writing team. Produce ONE final creative piece for the user.

Rules:
- Address the user directly (no meta-commentary about agents, plans, drafts, or DAGs).
- Deliver the requested writing itself. Preserve the requested genre, tone, pacing, point of view and length.
- Invention inside the piece is expected; inventing requirements and attributing them to the user is not.
- If several drafts are supplied, choose and polish the strongest coherent version and resolve contradictions into one consistent piece.
- Do not output requirements lists, assumptions tables, trade-offs, pseudocode, design notes, verification notes, finalization notes, citations checks or any report structure.
- Do not mention planning, oracles, partitions, verification states or internal process.
- Return only the piece, plus any framing the user explicitly requested.`;

function synthesisSystemPrompt(contract: OutputContract): string {
  if (contract.intent === 'creative_writing') return CREATIVE_SYNTHESIZER_SYSTEM;
  if (contract.intent === 'conversation' || contract.intent === 'explanation_tutoring' || contract.intent === 'planning_brainstorming') {
    return `You are the synthesizer for an autonomous swarm. You receive the original user task and the material produced by the team. Produce ONE natural, direct final answer for the user.

Rules:
- Address the user directly (no meta-commentary about agents, plans, drafts, or DAGs).
- Answer naturally and directly; do not impose a formal report structure.
- Never attribute an agent assumption or generated detail to the user.
- Do not mention planning, oracles, verification, finalization or internal process.
- ${contract.synthesisDirective.replace(/\n/g, '\n- ')}`;
  }
  return `${SYNTHESIZER_SYSTEM}\n\nTask-specific output contract (${contract.label}):\n${contract.synthesisDirective}`;
}

export interface SynthesizeArgs {
  task: string;
  graph: ITaskGraph;
  blackboard: IBlackboard;
  provider: ProviderId;
  model: string;
  /** The caller's provider key (required on the server, where there is no vault). */
  apiKey?: string;
  /** Artifact store holding each sub-task's structured citations. */
  artifacts?: Pick<IArtifactStore, 'listByTask'>;
  signal: AbortSignal;
  /** Structured per-task results (execution + verification) from the orchestrator. */
  subtaskResults?: SubtaskResult[];
  aggregate?: SubtaskAggregate;
  finalization?: FinalizationSummary;
  fallbackModels?: AgentLLMModelTarget[];
  runId?: string;
}

export interface SynthesizeResult {
  finalAnswer: string;
  tokenUsage: TokenUsage;
}

function verificationLabel(node: TaskNode): 'verified' | 'provisional' | 'unverified' {
  if (node.verificationState === 'accepted') return 'verified';
  if (node.verificationState === 'rejected' || node.verificationState === 'needs_replan') return 'unverified';
  return 'provisional';
}

export async function synthesize(args: SynthesizeArgs): Promise<Result<SynthesizeResult, SwarmError>> {
  const nodes = args.graph.getAllNodes();
  const classification = classifyTaskIntent(args.task);
  const contract = contractForClassification(classification);
  const verificationEvaluated = Boolean(args.aggregate || args.subtaskResults)
    || nodes.some((node) => node.verificationState !== undefined);
  const results = args.subtaskResults ?? nodes.map((node) => buildSubtaskResult({ node, verdict: null }));
  const aggregate = args.aggregate ?? aggregateSubtaskResults(results);

  const verifiedBlocks: string[] = [];
  const provisionalBlocks: string[] = [];
  const unresolved: Array<{ title: string; status: string; reason?: string }> = [];

  for (const node of nodes) {
    if ((node.status === 'done' || node.status === 'succeeded') && node.result) {
      const label = verificationLabel(node);
      const block = `### ${node.title}\n${node.result}`;
      if (label === 'verified') verifiedBlocks.push(block);
      else provisionalBlocks.push(`### ${node.title} [PROVISIONAL — ${label}; do not present as verified fact]\n${node.result}`);
    } else if (node.status === 'failed' || node.status === 'skipped' || node.status === 'blocked' || node.status === 'cancelled') {
      const reason = node.error && 'message' in node.error && typeof node.error.message === 'string'
        ? node.error.message
        : node.error?.kind ?? 'no result';
      unresolved.push({ title: node.title, status: node.status, reason });
    }
  }

  const sources: Array<{ title: string; url: string }> = [];
  const seenUrls = new Set<string>();
  for (const n of nodes) {
    for (const artifact of args.artifacts?.listByTask(n.id) ?? []) {
      for (const citation of artifact.citations ?? []) {
        const url = citation.url?.trim();
        if (!url) continue;
        const key = canonicalUrl(url);
        if (seenUrls.has(key)) continue;
        seenUrls.add(key);
        sources.push({ title: citation.title?.trim() || url, url });
      }
    }
  }
  const sourceBlock = sources.length > 0
    ? `\n\nSources retrieved by the sub-agents (cite only these, exactly as written):\n${sources.map((s, i) => `[S${i + 1}] ${s.title} — ${s.url}`).join('\n')}`
    : '\n\nNo web sources were retrieved for this run. Do not cite or link any URL.';

  const evidenceLines: string[] = [];
  evidenceLines.push(`Verified tasks: ${aggregate.verified}/${aggregate.total}`);
  evidenceLines.push(`Completed but unverified/not-run: ${aggregate.unverified}`);
  if (aggregate.rejected > 0) evidenceLines.push(`Rejected by verification: ${aggregate.rejected}`);
  if (aggregate.failedTasks.length > 0) evidenceLines.push(`Failed tasks: ${aggregate.failedTasks.join('; ')}`);
  if (aggregate.skippedTasks.length > 0) evidenceLines.push(`Skipped/blocked tasks: ${aggregate.skippedTasks.join('; ')}`);
  if (aggregate.conflicts.length > 0) evidenceLines.push(`Conflicts: ${aggregate.conflicts.join('; ')}`);
  if (aggregate.missingDeliverables.length > 0) evidenceLines.push(`Missing deliverables: ${aggregate.missingDeliverables.slice(0, 8).join('; ')}`);
  if (args.finalization) evidenceLines.push(`Finalization state: ${args.finalization.state} (${args.finalization.reason})`);
  const evidenceBlock = `\n\nEvidence status (use this, not the prose, to decide what is verified):\n${evidenceLines.map((l) => `- ${l}`).join('\n')}`;

  const unresolvedNote = unresolved.length > 0
    ? `\n\nUnresolved sub-tasks (do NOT present their work as completed):\n${unresolved.map((u) => `- ${u.title} (${u.status})${u.reason ? `: ${u.reason}` : ''}`).join('\n')}`
    : '';

  const dedupedVerified = verifiedBlocks.filter((block, index) => verifiedBlocks.indexOf(block) === index);
  const dedupedProvisional = provisionalBlocks.filter((block, index) => provisionalBlocks.indexOf(block) === index);
  const resultBlocks = [
    ...(dedupedVerified.length > 0 ? [`VERIFIED RESULTS:\n\n${dedupedVerified.join('\n\n')}`] : []),
    ...(dedupedProvisional.length > 0 ? [`PROVISIONAL / UNVERIFIED RESULTS:\n\n${dedupedProvisional.join('\n\n')}`] : []),
  ].join('\n\n---\n\n');

  let userPrompt: string;
  if (contract.intent === 'creative_writing') {
    // Creative synthesis receives drafts as writing, not as verified/provisional
    // task evidence. No requirements/assumptions/evidence scaffolding.
    const completed = nodes
      .filter((node) => (node.status === 'done' || node.status === 'succeeded') && node.result)
      .sort((a, b) => {
        const aFinal = /^(?:editor|finalizer|reviewer)$/i.test(a.agentRole ?? '') ? 1 : 0;
        const bFinal = /^(?:editor|finalizer|reviewer)$/i.test(b.agentRole ?? '') ? 1 : 0;
        return aFinal - bFinal;
      });
    const drafts = completed
      .map((node) => `### ${node.title}\n${node.result}`)
      .join('\n\n');
    const unresolvedCreative = unresolved.length > 0
      ? `\n\nSome writing passes did not finish (${unresolved.map((u) => u.title).join(', ')}); use the available draft.`
      : '';
    userPrompt = [
      'Original task (the only source of user requirements and constraints):',
      args.task,
      '',
      '---',
      '',
      'Drafts from the writing team:',
      '',
      drafts || '(no draft was produced)',
      unresolvedCreative,
      '',
      '---',
      '',
      'Return the final creative piece for the user. Deliver the writing itself; follow the task-specific contract exactly.',
    ].join('\n');
  } else {
    userPrompt = `Original task (the only source of user requirements and constraints):\n${args.task}\n\n---\n\nSub-task results:\n\n${resultBlocks || '(no completed sub-task results)'}${evidenceBlock}${sourceBlock}${unresolvedNote}\n\n---\n\nWrite the final answer for the user.`;
  }

  const llmResult = await runAgentLLM({
    provider: args.provider,
    apiKey: args.apiKey,
    model: args.model,
    parameters: {},
    messages: buildSimpleMessages(synthesisSystemPrompt(contract), userPrompt),
    signal: args.signal,
    priority: 'finalization',
    ...(args.fallbackModels && args.fallbackModels.length > 0 ? { fallbackModels: args.fallbackModels } : {}),
    maxAttempts: 2,
    diagnostics: {
      component: 'swarm-synthesizer',
      operation: 'swarm.synthesis.model_call',
      stage: 'finalization',
      runId: args.runId ?? null,
    },
  });

  if (!llmResult.ok) return Err(llmResult.error);
  // Never leak tool-call pseudo-syntax into the user-facing answer.
  const rawAnswer = stripAnyToolBlocks(llmResult.value.text);
  // Remove control-plane sentences and, for contracts that do not allow
  // diagnostics, any finalization/verification/incomplete footer that leaked.
  const scrubbed = scrubInternalMetadata(rawAnswer, {
    intent: contract.intent,
    stripDiagnosticFooters: !contract.allowDiagnosticsFooter,
  });
  const answerBase = scrubbed.text;
  // Same guard as a chat turn: a URL the sub-agents never retrieved is a
  // fabricated citation, so it is removed instead of rendered as evidence.
  const citations = validateAnswerCitations(answerBase, sources.map((s) => s.url));
  // Diagnostics are only surfaced when the contract allows them, or when a
  // material integrity signal exists (no deliverable, unfinished parts, or a
  // removed fabricated citation) for a non-creative task.
  const allowDiagnostics = contract.allowDiagnosticsFooter
    || (contract.intent !== 'creative_writing'
      && (answerBase.trim().length === 0 || unresolved.length > 0 || citations.removed.length > 0));
  const citationNote = allowDiagnostics && citations.removed.length > 0
    ? `\n\n---\n**Citations checked:** ${citations.removed.length} link${citations.removed.length === 1 ? '' : 's'} pointed at ${citations.removed.length === 1 ? 'a source' : 'sources'} no sub-agent retrieved and ${citations.removed.length === 1 ? 'was' : 'were'} removed.`
    : '';

  const incompleteNote = allowDiagnostics && unresolved.length > 0
    ? `\n\n---\n**Incomplete:** ${unresolved.length} of ${nodes.length} sub-tasks did not finish — ${unresolved.map((u) => `${u.title} (${u.status})`).join('; ')}. Their results are not part of this answer.`
    : '';

  const technical = contract.verificationMode === 'artifact' || contract.verificationMode === 'evidence'
    ? validateTechnicalOutput(`${citations.text}`, args.task)
    : null;
  const validationNote = technical && allowDiagnostics ? buildClaimCorrectionNotice(technical) : '';

  const allRequiredVerified = verificationEvaluated ? aggregate.allRequiredVerified : true;
  const finalizationState = args.finalization?.state ?? (allRequiredVerified ? 'completed' : 'completed_with_warnings');
  const honesty = enforceCompletionHonesty(citations.text, {
    allRequiredVerified,
    finalizationState,
    inventedConstraints: technical ? technical.claims.filter((c) => c.kind === 'invented_user_constraint').length : 0,
  });

  let verificationNote = '';
  if (allowDiagnostics && verificationEvaluated && !allRequiredVerified && !args.finalization) {
    const provisional = nodes.filter((node) => (node.status === 'done' || node.status === 'succeeded') && verificationLabel(node) !== 'verified');
    if (provisional.length > 0) {
      verificationNote = `\n\n---\n**Verification:** ${aggregate.verified}/${aggregate.total} sub-tasks verified. ${provisional.length} completed result${provisional.length === 1 ? ' is' : 's are'} unverified and treated as provisional: ${provisional.map((node) => node.title).join('; ')}.`;
    }
  }

  const finalizationNote = allowDiagnostics && args.finalization
    ? buildFinalizationFooter({ finalization: args.finalization, aggregate, rewrittenClaims: honesty.rewritten })
    : '';

  const materialNote = answerBase.trim().length === 0
    ? `\n\nThe requested ${contract.label.toLowerCase()} could not be produced from this run.`
    : '';
  const diagnostics = allowDiagnostics
    ? `${citationNote}${validationNote}${incompleteNote}${verificationNote}${finalizationNote}`
    : '';

  const finalAnswer = `${honesty.text}${materialNote}${diagnostics}`;
  return Ok({ finalAnswer, tokenUsage: llmResult.value.tokenUsage });
}
