/**
 * Deterministic structured summary (schema v2) for background compaction.
 *
 * This is not a model-written narrative. It restates only facts the runner
 * already holds: the objective, tools that ran, files and revisions touched,
 * pending operations, verification state and relevant plugin/research
 * provenance. Model-authored summaries never establish ground truth.
 *
 * A completed turn means the model stopped and the host produced a response.
 * It does not mean the task succeeded. Only an independent verification
 * promotes an outcome to `passed`; everything else stays `unverified`, and
 * nothing becomes a verified fact.
 */

import {
  PINNED_INSTRUCTION_MAX_CHARS,
  PINNED_INSTRUCTION_MAX_TOTAL,
  SUMMARY_SCHEMA_VERSION,
  type CompactionSummary,
} from './compaction';

export interface PreparedSummaryInput {
  readonly objective: string;
  readonly assistantText: string;
  readonly toolNames: readonly string[];
  readonly files: readonly string[];
  /** The turn reached its end without aborting. Not task success. */
  readonly completed: boolean;
  /** Independent verification passed. Defaults to false. */
  readonly verified?: boolean;
  /** Evidence that supports `verified`, e.g. a passing test command. */
  readonly verificationEvidence?: readonly string[];
  readonly pendingOperationIds?: readonly string[];
  readonly acceptanceCriteria?: readonly string[];
  readonly constraints?: readonly string[];
  readonly decisions?: CompactionSummary['decisions'];
  readonly verifiedFacts?: CompactionSummary['verifiedFacts'];
  readonly unverified?: CompactionSummary['unverified'];
  readonly verification?: CompactionSummary['verification'];
  readonly completedWork?: readonly string[];
  readonly activeWork?: readonly string[];
  readonly pendingOperations?: CompactionSummary['pendingOperations'];
  readonly failedApproaches?: readonly string[];
  readonly nextActions?: readonly string[];
  readonly artifacts?: readonly string[];
  readonly fileRevisions?: CompactionSummary['fileRevisions'];
  readonly artifactRefs?: CompactionSummary['artifactRefs'];
  readonly toolOperations?: CompactionSummary['toolOperations'];
  readonly pendingApprovals?: readonly string[];
  readonly openQuestions?: readonly string[];
  readonly contradictions?: readonly string[];
  readonly pluginRefs?: CompactionSummary['pluginRefs'];
  readonly skillRefs?: CompactionSummary['skillRefs'];
  readonly researchEvidence?: CompactionSummary['researchEvidence'];
  readonly archiveRefs?: CompactionSummary['archiveRefs'];
  readonly retrievalHints?: CompactionSummary['retrievalHints'];
  readonly sourceEntryRange?: CompactionSummary['sourceEntryRange'];
  /** Manual focus instructions from the user. Preserved as constraints. */
  readonly focusInstructions?: readonly string[];
  /** Verbatim task instructions from the first user turn, when bounded. */
  readonly pinnedInstructions?: readonly string[];
  readonly branchSummary?: CompactionSummary['branchSummary'];
}

function uniqueBounded(values: readonly string[] | undefined, max = 200): string[] {
  return [...new Set((values ?? []).map((value) => value.trim()).filter(Boolean))].slice(0, max);
}

export function buildPreparedSummary(input: PreparedSummaryInput): CompactionSummary {
  const excerpt = input.assistantText.trim().slice(0, 600);
  const verified = input.verified === true;
  const evidence = uniqueBounded(input.verificationEvidence, 8);
  const constraints = uniqueBounded(
    [
      ...(input.constraints ?? []),
      ...(input.focusInstructions ?? []).map((instruction) => `User focus: ${instruction}`),
    ],
    60,
  );
  const pinnedInstructions = uniqueBounded(
    (input.pinnedInstructions ?? []).filter(
      (instruction) => instruction.trim().length > 0 && instruction.length <= PINNED_INSTRUCTION_MAX_CHARS,
    ),
    PINNED_INSTRUCTION_MAX_TOTAL,
  );

  const unverified: NonNullable<CompactionSummary['unverified']> = [
    ...(excerpt ? [{ claim: excerpt, confidence: 'medium' as const }] : []),
    ...(input.completed && !verified
      ? [{
          claim: 'The turn ended, but the task outcome was not independently verified.',
          confidence: 'low' as const,
        }]
      : []),
    ...(input.unverified ?? []),
  ];

  const verification: NonNullable<CompactionSummary['verification']> = [
    {
      check: 'the turn reached its end',
      status: input.completed ? 'passed' : 'unverified',
    },
    {
      check: 'the requested task was independently verified',
      status: verified ? 'passed' : 'unverified',
    },
    ...(input.verification ?? []),
  ];

  const pendingOperations: NonNullable<CompactionSummary['pendingOperations']> = [
    ...(input.pendingOperationIds ?? []).map((id) => ({
      id,
      description: `Operation ${id} was still pending when the summary was prepared.`,
      state: 'pending' as const,
    })),
    ...(input.pendingOperations ?? []),
  ];
  const seenOperations = new Set<string>();
  const dedupedOperations = pendingOperations.filter((operation) => {
    if (seenOperations.has(operation.id)) return false;
    seenOperations.add(operation.id);
    return true;
  });

  const nextActions = uniqueBounded([
    ...(verified ? [] : ['Confirm the outcome with an independent check before treating it as complete.']),
    ...(input.nextActions ?? []),
  ]);

  return {
    schemaVersion: SUMMARY_SCHEMA_VERSION,
    objective: input.objective.trim() || 'Continue the current task.',
    acceptanceCriteria:
      uniqueBounded(input.acceptanceCriteria).length > 0
        ? uniqueBounded(input.acceptanceCriteria)
        : ['Satisfy the request and report the actual outcome.'],
    ...(pinnedInstructions.length > 0 ? { pinnedInstructions } : {}),
    constraints,
    decisions: [...(input.decisions ?? [])],
    verifiedFacts: [
      ...(verified && evidence.length > 0
        ? [{
            fact: 'The verification evidence listed here was observed in this run.',
            evidence,
          }]
        : []),
      ...(input.verifiedFacts ?? []),
    ],
    unverified,
    completedWork: uniqueBounded([
      ...(input.completed ? ['A response was produced for this turn.'] : []),
      ...(input.toolNames.length > 0
        ? [`Ran ${input.toolNames.length} tool call(s): ${[...new Set(input.toolNames)].join(', ')}.`]
        : []),
      ...(input.completedWork ?? []),
    ]),
    verification,
    activeWork: uniqueBounded([
      ...(input.completed && verified ? [] : ['The previous turn did not finish with a verified result.']),
      ...(input.activeWork ?? []),
    ]),
    pendingOperations: dedupedOperations,
    files: uniqueBounded(input.files),
    artifacts: uniqueBounded(input.artifacts),
    failedApproaches: uniqueBounded(input.failedApproaches),
    nextActions,
    ...(input.openQuestions && input.openQuestions.length > 0
      ? { openQuestions: uniqueBounded(input.openQuestions) }
      : {}),
    ...(input.contradictions && input.contradictions.length > 0
      ? { contradictions: uniqueBounded(input.contradictions) }
      : {}),
    ...(input.pendingApprovals && input.pendingApprovals.length > 0
      ? { pendingApprovals: uniqueBounded(input.pendingApprovals) }
      : {}),
    ...(input.toolOperations && input.toolOperations.length > 0
      ? { toolOperations: [...input.toolOperations].slice(0, 200) }
      : {}),
    ...(input.fileRevisions && input.fileRevisions.length > 0
      ? { fileRevisions: [...input.fileRevisions].slice(0, 200) }
      : {}),
    ...(input.artifactRefs && input.artifactRefs.length > 0
      ? { artifactRefs: [...input.artifactRefs].slice(0, 100) }
      : {}),
    ...(input.pluginRefs && input.pluginRefs.length > 0
      ? { pluginRefs: [...input.pluginRefs].slice(0, 50) }
      : {}),
    ...(input.skillRefs && input.skillRefs.length > 0
      ? { skillRefs: [...input.skillRefs].slice(0, 100) }
      : {}),
    ...(input.researchEvidence && input.researchEvidence.length > 0
      ? { researchEvidence: [...input.researchEvidence].slice(0, 200) }
      : {}),
    ...(input.archiveRefs && input.archiveRefs.length > 0
      ? { archiveRefs: [...input.archiveRefs].slice(0, 200) }
      : {}),
    ...(input.retrievalHints && input.retrievalHints.length > 0
      ? { retrievalHints: [...input.retrievalHints].slice(0, 200) }
      : {}),
    ...(input.sourceEntryRange ? { sourceEntryRange: input.sourceEntryRange } : {}),
    ...(input.branchSummary ? { branchSummary: input.branchSummary } : {}),
  };
}
