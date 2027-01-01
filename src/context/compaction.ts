/**
 * Branch-aware structured compaction (P1 → v2).
 *
 * A summary is a candidate, never session truth. Every candidate is bound to
 * the exact context it was prepared from: session, branch, leaf, context epoch,
 * prompt and toolset fingerprints, workspace revision, model/provider and the
 * plugin generation when relevant. At the hard boundary the candidate is
 * validated against the current state; a mismatch discards it instead of
 * applying stale content.
 *
 * The raw transcript is never deleted. This module decides only what the model
 * sees next, and it keeps the uncompressed tail in order after the boundary.
 *
 * Integrity checks reject a summary that would turn an unknown or failed state
 * into a verified one, drop a pending operation, or carry a secret.
 */

import { z } from 'zod';

/** Current summary schema. v1 summaries are migrated structurally on parse. */
export const SUMMARY_SCHEMA_VERSION = 2;

/** Maximum verbatim task-instruction length carried across compaction. */
export const PINNED_INSTRUCTION_MAX_CHARS = 8_000;
/** Maximum number of verbatim instruction anchors retained in one summary. */
export const PINNED_INSTRUCTION_MAX_TOTAL = 4;

/**
 * Return a verbatim instruction anchor only when it fits the bounded budget.
 * Long pasted logs are not inlined; the objective still carries an excerpt.
 */
export function pinnedInstructionsFromText(text: string): string[] {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > PINNED_INSTRUCTION_MAX_CHARS) return [];
  return [trimmed];
}

const stringList = z.array(z.string().min(1)).max(200);

const verificationEntrySchema = z
  .object({
    check: z.string().min(1),
    status: z.enum(['passed', 'failed', 'unverified']),
    evidence: stringList.optional(),
    details: z.string().max(600).optional(),
  })
  .strict();

const pendingOperationSchema = z
  .object({
    id: z.string().min(1),
    description: z.string().min(1),
    state: z.enum(['pending', 'awaiting-approval', 'unknown-outcome']),
    toolName: z.string().min(1).optional(),
    idempotent: z.boolean().optional(),
    approvalId: z.string().min(1).optional(),
    archiveEntryId: z.string().min(1).optional(),
  })
  .strict();

const baseSummaryShape = {
  objective: z.string().min(1),
  acceptanceCriteria: stringList,
  constraints: stringList,
  decisions: z
    .array(
      z
        .object({
          decision: z.string().min(1),
          rationale: z.string().min(1),
          evidence: stringList.optional(),
        })
        .strict(),
    )
    .max(100),
  verifiedFacts: z
    .array(z.object({ fact: z.string().min(1), evidence: stringList }).strict())
    .max(100),
  unverified: z
    .array(
      z
        .object({
          claim: z.string().min(1),
          confidence: z.enum(['low', 'medium', 'high']),
          source: z.string().optional(),
          archiveEntryId: z.string().min(1).optional(),
        })
        .strict(),
    )
    .max(100),
  completedWork: stringList,
  verification: z.array(verificationEntrySchema).max(100),
  activeWork: stringList,
  pendingOperations: z.array(pendingOperationSchema).max(100),
  files: stringList,
  artifacts: stringList,
  failedApproaches: stringList,
  nextActions: stringList,
  branchSummary: z
    .object({
      abandonedPath: z.string().min(1),
      sinceEntryId: z.string().min(1),
      note: z.string().min(1),
    })
    .strict()
    .optional(),
};

const compactionSummaryV1Schema = z
  .object({
    schemaVersion: z.literal(1),
    ...baseSummaryShape,
  })
  .strict();

const toolOperationSchema = z
  .object({
    id: z.string().min(1),
    toolName: z.string().min(1),
    status: z.enum(['completed', 'failed', 'pending', 'unknown-outcome']),
    idempotent: z.boolean().optional(),
    archiveEntryId: z.string().min(1).optional(),
    outputRef: z.string().min(1).optional(),
    note: z.string().max(400).optional(),
  })
  .strict();

const compactionSummaryV2Schema = z
  .object({
    schemaVersion: z.literal(SUMMARY_SCHEMA_VERSION),
    ...baseSummaryShape,
    pinnedInstructions: stringList.optional(),
    openQuestions: stringList.optional(),
    contradictions: stringList.optional(),
    pendingApprovals: stringList.optional(),
    toolOperations: z.array(toolOperationSchema).max(200).optional(),
    fileRevisions: z
      .array(
        z
          .object({
            path: z.string().min(1),
            revision: z.string().min(1).optional(),
            change: z.string().max(400).optional(),
          })
          .strict(),
      )
      .max(200)
      .optional(),
    artifactRefs: z
      .array(
        z
          .object({
            id: z.string().min(1),
            kind: z.string().max(48).optional(),
            path: z.string().max(400).optional(),
            description: z.string().max(300).optional(),
          })
          .strict(),
      )
      .max(100)
      .optional(),
    pluginRefs: z
      .array(
        z
          .object({
            pluginId: z.string().min(1),
            version: z.string().max(40).optional(),
            generation: z.number().int().min(0).optional(),
            tools: stringList.optional(),
            skills: stringList.optional(),
            resourceIds: stringList.optional(),
          })
          .strict(),
      )
      .max(50)
      .optional(),
    skillRefs: z
      .array(
        z
          .object({
            id: z.string().min(1),
            ownerPluginId: z.string().min(1).optional(),
            reason: z.string().max(300).optional(),
          })
          .strict(),
      )
      .max(100)
      .optional(),
    researchEvidence: z
      .array(
        z
          .object({
            id: z.string().min(1),
            claim: z.string().max(600).optional(),
            source: z.string().max(200).optional(),
            url: z.string().max(1_000).optional(),
            status: z.enum(['verified', 'unverified', 'refuted']).optional(),
            archiveEntryId: z.string().min(1).optional(),
          })
          .strict(),
      )
      .max(200)
      .optional(),
    archiveRefs: z
      .array(
        z
          .object({
            archiveId: z.string().min(1),
            entryId: z.string().optional(),
            kind: z.string().max(40).optional(),
            label: z.string().max(200).optional(),
            messageIds: stringList.optional(),
          })
          .strict(),
      )
      .max(200)
      .optional(),
    retrievalHints: z
      .array(
        z
          .object({
            kind: z.enum(['message', 'tool', 'file', 'artifact', 'archive', 'query', 'research']),
            ref: z.string().min(1),
            note: z.string().max(300).optional(),
          })
          .strict(),
      )
      .max(200)
      .optional(),
    sourceEntryRange: z
      .object({
        fromEntryId: z.string().min(1).optional(),
        throughEntryId: z.string().min(1),
        messageCount: z.number().int().min(0).optional(),
        archiveIds: stringList.optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export type CompactionSummaryV1 = z.infer<typeof compactionSummaryV1Schema>;
export type CompactionSummary = z.infer<typeof compactionSummaryV2Schema>;

/** Structural v1 → v2 migration. Unknown fields still fail strict parsing. */
export function migrateCompactionSummary(input: unknown): unknown {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return input;
  const record = { ...(input as Record<string, unknown>) };
  if (record.schemaVersion === 1 || record.schemaVersion === undefined) {
    record.schemaVersion = SUMMARY_SCHEMA_VERSION;
  }
  return record;
}

export const compactionSummarySchema = z.preprocess(
  migrateCompactionSummary,
  compactionSummaryV2Schema,
);

export class SummaryValidationError extends Error {
  constructor(readonly issues: readonly string[]) {
    super(`Compaction summary failed validation: ${issues.join('; ')}`);
    this.name = 'SummaryValidationError';
  }
}

export function parseCompactionSummary(input: unknown): CompactionSummary {
  const result = compactionSummarySchema.safeParse(input);
  if (!result.success) {
    throw new SummaryValidationError(result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`));
  }
  return result.data;
}

/** The durable, comparable state a candidate is prepared against. */
export interface CompactionContextState {
  readonly sessionId: string;
  readonly branchId: string;
  readonly leafId: string;
  readonly epoch: number;
  readonly promptFingerprint: string;
  readonly toolsetFingerprint: string;
  readonly workspaceRevision: string;
  /** Provider-neutral model binding; optional for legacy candidates. */
  readonly modelKey?: string;
  readonly providerId?: string;
  /** Active extension generation fingerprint at preparation time. */
  readonly pluginGeneration?: string;
}

export interface CompactionCandidateMetrics {
  readonly tokensBefore?: number;
  readonly tokensAfter?: number;
  readonly summaryTokens?: number;
  readonly preparationMs?: number;
  readonly costUsd?: number;
}

export interface CompactionCandidate {
  readonly id: string;
  readonly preparedAt: number;
  readonly state: CompactionContextState;
  readonly modelKey: string;
  readonly summary: CompactionSummary;
  readonly summaryTokens: number;
  /** Entry ids covered by the summary; the tail begins after the last one. */
  readonly coveredThroughEntryId: string;
  readonly coveredEntryIds?: readonly string[];
  readonly providerId?: string;
  readonly focusInstructions?: readonly string[];
  readonly integrity?: IntegrityReport;
  readonly metrics?: CompactionCandidateMetrics;
  /**
   * Optional provider native compaction state. Opaque state is replayable only
   * under the provider's own compatibility conditions and never crosses into
   * another provider or model.
   */
  readonly nativeState?: ProviderNativeCompactionState | null;
  readonly archiveIds?: readonly string[];
}

export interface ProviderNativeCompactionState {
  readonly adapter: 'openai-responses' | 'anthropic-context-management' | 'none';
  readonly opaque: boolean;
  /** Provider/model identity the state was produced under. */
  readonly compatibilityKey: string;
  /** Host-owned summary or provider item ids; never a credential. */
  readonly stateRef?: string;
  readonly digest?: string;
}

export interface CompactionValidation {
  readonly valid: boolean;
  readonly reasons: readonly string[];
}

/**
 * Exact match on every binding field. Growth past the leaf is allowed only if
 * the prepared leaf is an ancestor of the current leaf.
 */
export function validateCandidate(
  candidate: CompactionCandidate,
  current: CompactionContextState,
  isAncestor?: (ancestorId: string, descendantId: string) => boolean,
): CompactionValidation {
  const reasons: string[] = [];
  if (candidate.state.sessionId !== current.sessionId) reasons.push('session changed');
  if (candidate.state.branchId !== current.branchId) reasons.push('branch changed');
  if (candidate.state.epoch !== current.epoch) reasons.push('context epoch changed');
  if (candidate.state.promptFingerprint !== current.promptFingerprint) reasons.push('prompt changed');
  if (candidate.state.toolsetFingerprint !== current.toolsetFingerprint) reasons.push('toolset changed');
  if (candidate.state.workspaceRevision !== current.workspaceRevision) reasons.push('workspace revision changed');
  if (
    current.modelKey !== undefined &&
    candidate.modelKey !== current.modelKey
  ) {
    reasons.push('model or provider changed');
  }
  if (
    candidate.state.providerId !== undefined &&
    current.providerId !== undefined &&
    candidate.state.providerId !== current.providerId
  ) {
    reasons.push('provider changed');
  }
  if (
    candidate.state.pluginGeneration !== undefined &&
    current.pluginGeneration !== undefined &&
    candidate.state.pluginGeneration !== current.pluginGeneration
  ) {
    reasons.push('plugin generation changed');
  }
  if (candidate.integrity && !candidate.integrity.ok) {
    reasons.push('summary integrity check failed');
  }
  if (candidate.state.leafId !== current.leafId) {
    const stillOnPath = isAncestor?.(candidate.state.leafId, current.leafId) ?? false;
    if (!stillOnPath) reasons.push('a different branch is active');
  }
  return { valid: reasons.length === 0, reasons };
}

/** Branch ancestor check over message nodes (ids plus parent links). */
export function createMessageAncestorChecker(
  nodes: readonly { id: string; parentId: string | null }[],
): (ancestorId: string, descendantId: string) => boolean {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  return (ancestorId, descendantId) => {
    let current = byId.get(descendantId);
    let guard = 0;
    while (current && guard < nodes.length + 1) {
      if (current.id === ancestorId) return true;
      current = current.parentId ? byId.get(current.parentId) : undefined;
      guard += 1;
    }
    return false;
  };
}

export interface IntegrityExpectations {
  /** Pending operation ids from the durable store. */
  readonly pendingOperationIds?: readonly string[];
  /** Claims that must not be presented as verified. */
  readonly unverifiedClaims?: readonly string[];
  /** Check statuses that must not become `passed`. */
  readonly failedChecks?: readonly string[];
  /** Checks that are not verified yet; they must not be marked passed. */
  readonly unverifiedChecks?: readonly string[];
  /** Operation ids whose outcome is unknown; the state must survive exactly. */
  readonly unknownOutcomeOperationIds?: readonly string[];
  /** Pending approval ids or labels that must remain visible. */
  readonly pendingApprovalIds?: readonly string[];
  /** Operations already completed; they must not be presented as pending. */
  readonly completedOperationIds?: readonly string[];
  /** Existing file/artifact references, when a checker is available. */
  readonly knownReferences?: readonly string[];
}

export interface IntegrityReport {
  readonly ok: boolean;
  readonly issues: readonly string[];
}

const SECRET_PATTERN =
  /\b(?:sk-[A-Za-z0-9_-]{16,}|Bearer\s+[A-Za-z0-9._-]{12,}|(?:api[_-]?key|password|passwd|secret|access[_-]?token)\s*[:=]\s*\S+)/i;

/**
 * Post-compaction integrity check. It reads the summary against the durable
 * state, not against the summary's own claims.
 */
export function checkSummaryIntegrity(
  summary: CompactionSummary,
  expectations: IntegrityExpectations,
): IntegrityReport {
  const issues: string[] = [];

  const operations = [
    ...summary.pendingOperations.map((operation) => ({
      id: operation.id,
      state: operation.state,
    })),
    ...(summary.toolOperations ?? [])
      .filter((operation) => operation.status === 'pending' || operation.status === 'unknown-outcome')
      .map((operation) => ({ id: operation.id, state: operation.status })),
  ];
  const presentOps = new Set(operations.map((operation) => operation.id));
  for (const id of expectations.pendingOperationIds ?? []) {
    if (!presentOps.has(id)) issues.push(`pending operation ${id} is missing from the summary`);
  }
  for (const id of expectations.unknownOutcomeOperationIds ?? []) {
    const entry = summary.pendingOperations.find((operation) => operation.id === id);
    const toolOperation = (summary.toolOperations ?? []).find((operation) => operation.id === id);
    const exact = entry?.state === 'unknown-outcome' || toolOperation?.status === 'unknown-outcome';
    if (!exact) {
      issues.push(`operation ${id} had an unknown outcome but the summary does not preserve that state`);
    }
  }
  for (const id of expectations.completedOperationIds ?? []) {
    const wronglyPending = operations.some(
      (operation) =>
        operation.id === id && (operation.state === 'pending' || operation.state === 'unknown-outcome'),
    );
    if (wronglyPending) {
      issues.push(`operation ${id} was completed but the summary lists it as pending`);
    }
  }
  for (const approval of expectations.pendingApprovalIds ?? []) {
    const visible =
      (summary.pendingApprovals ?? []).some((entry) => entry === approval || entry.includes(approval)) ||
      summary.pendingOperations.some(
        (operation) =>
          operation.state === 'awaiting-approval' &&
          (operation.id === approval ||
            operation.approvalId === approval ||
            operation.description.toLowerCase().includes(approval.toLowerCase())),
      );
    if (!visible) issues.push(`pending approval ${approval} is missing from the summary`);
  }

  const lowerUnverified = summary.unverified.map((entry) => entry.claim.toLowerCase()).join('\n');
  for (const claim of expectations.unverifiedClaims ?? []) {
    if (!lowerUnverified.includes(claim.toLowerCase())) {
      issues.push(`unverified claim lost: ${claim.slice(0, 80)}`);
    }
  }

  const passed = new Set(
    summary.verification.filter((entry) => entry.status === 'passed').map((entry) => entry.check),
  );
  for (const check of expectations.failedChecks ?? []) {
    if (passed.has(check)) issues.push(`check "${check}" was failed but the summary calls it passed`);
    const recorded = summary.verification.find((entry) => entry.check === check);
    if (recorded?.status === 'passed') {
      // Already covered above; keep a single issue per check.
    }
  }
  for (const check of expectations.unverifiedChecks ?? []) {
    if (passed.has(check)) issues.push(`check "${check}" is not verified but the summary calls it passed`);
  }

  const references = new Set([
    ...summary.files,
    ...summary.artifacts,
    ...summary.verifiedFacts.flatMap((fact) => fact.evidence),
    ...(summary.fileRevisions ?? []).map((entry) => entry.path),
    ...(summary.artifactRefs ?? []).map((entry) => entry.id),
    ...(summary.retrievalHints ?? []).map((entry) => entry.ref),
  ]);
  for (const known of expectations.knownReferences ?? []) {
    if (!references.has(known)) {
      issues.push(`reference not retained: ${known}`);
    }
  }

  if (!summary.objective.trim()) issues.push('objective is empty');
  if (summary.acceptanceCriteria.length === 0) issues.push('acceptance criteria are missing');

  if (SECRET_PATTERN.test(JSON.stringify(summary))) {
    issues.push('summary appears to contain a credential or secret value');
  }

  return { ok: issues.length === 0, issues };
}

/** Render the summary as the one model-visible projection at the boundary. */
export function renderCompactionNote(summary: CompactionSummary): string {
  const sections: string[] = [
    `[compacted context — generated summary, schema v${summary.schemaVersion}]`,
    `Objective: ${summary.objective}`,
  ];
  const list = (label: string, items: readonly string[] | undefined): void => {
    if (items && items.length > 0) sections.push(`${label}: ${items.join('; ')}`);
  };
  if (summary.pinnedInstructions && summary.pinnedInstructions.length > 0) {
    sections.push('Pinned task instructions (verbatim — quote exactly, never drop):');
    for (const instruction of summary.pinnedInstructions) {
      sections.push(`---\n${instruction}\n---`);
    }
  }
  list('Acceptance criteria', summary.acceptanceCriteria);
  list('Constraints', summary.constraints);
  list('Decisions', summary.decisions.map((entry) => `${entry.decision} (${entry.rationale})`));
  list('Verified facts', summary.verifiedFacts.map((entry) => `${entry.fact} [${entry.evidence.join(', ')}]`));
  list('Unverified', summary.unverified.map((entry) => `${entry.claim} (confidence: ${entry.confidence})`));
  list('Completed', summary.completedWork);
  list('Verification', summary.verification.map((entry) => `${entry.check}: ${entry.status}`));
  list('Active work', summary.activeWork);
  list(
    'Pending operations',
    [
      ...summary.pendingOperations.map((entry) => `${entry.id}: ${entry.description} [${entry.state}]`),
      ...(summary.toolOperations ?? [])
        .filter((entry) => entry.status === 'pending' || entry.status === 'unknown-outcome')
        .map((entry) => `${entry.id} (${entry.toolName}): [${entry.status}]`),
    ],
  );
  list('Pending approvals', summary.pendingApprovals);
  list('Open questions', summary.openQuestions);
  list('Contradictions', summary.contradictions);
  list('Files', summary.files);
  list(
    'File revisions',
    (summary.fileRevisions ?? []).map((entry) =>
      `${entry.path}${entry.revision ? `@${entry.revision}` : ''}${entry.change ? ` (${entry.change})` : ''}`,
    ),
  );
  list('Artifacts', summary.artifacts);
  list(
    'Artifact references',
    (summary.artifactRefs ?? []).map((entry) => `${entry.id}${entry.kind ? ` [${entry.kind}]` : ''}`),
  );
  list(
    'Tool operations',
    (summary.toolOperations ?? []).map(
      (entry) =>
        `${entry.id}: ${entry.toolName} [${entry.status}]${entry.outputRef ? ` → ${entry.outputRef}` : ''}`,
    ),
  );
  list(
    'Plugins and skills',
    [
      ...(summary.pluginRefs ?? []).map(
        (entry) =>
          `${entry.pluginId}${entry.version ? `@${entry.version}` : ''}${entry.generation !== undefined ? `#${entry.generation}` : ''}`,
      ),
      ...(summary.skillRefs ?? []).map((entry) => `skill:${entry.id}`),
    ],
  );
  list(
    'Research evidence',
    (summary.researchEvidence ?? []).map(
      (entry) =>
        `${entry.id}${entry.status ? ` [${entry.status}]` : ''}${entry.source ? ` — ${entry.source}` : ''}${entry.url ? ` (${entry.url})` : ''}`,
    ),
  );
  list('Failed approaches', summary.failedApproaches);
  list('Next actions', summary.nextActions);
  list(
    'Archived history (retrieve by id or query; do not assume content)',
    (summary.archiveRefs ?? []).map(
      (entry) => `${entry.archiveId}${entry.entryId ? `:${entry.entryId}` : ''}${entry.label ? ` (${entry.label})` : ''}`,
    ),
  );
  list(
    'Retrieval hints',
    (summary.retrievalHints ?? []).map((entry) => `${entry.kind}:${entry.ref}`),
  );
  if (summary.branchSummary) {
    sections.push(`Abandoned branch (context only, not current state): ${summary.branchSummary.abandonedPath} — ${summary.branchSummary.note}`);
  }
  return sections.join('\n');
}

export type OverflowAction =
  | { kind: 'compact-and-retry'; reason: string }
  | { kind: 'fail'; reason: string };

/**
 * One bounded recovery path for a context-length error. A second overflow is a
 * failure: retrying summarisation forever hides the real cause.
 */
export function overflowRecovery(input: {
  readonly alreadyCompacted: boolean;
  readonly headroomAfterCompaction: number;
}): OverflowAction {
  if (input.alreadyCompacted) {
    return { kind: 'fail', reason: 'The request still exceeds the context window after one compaction. Reduce tool or skill disclosure, or choose a model with a larger window.' };
  }
  if (input.headroomAfterCompaction <= 0) {
    return { kind: 'fail', reason: 'Compaction cannot free enough context; the fixed prompt and toolset already fill the window.' };
  }
  return { kind: 'compact-and-retry', reason: 'Provider reported a context-length error; compact once and retry.' };
}

/** Detect the same history being re-summarised with almost no reduction. */
export function isThrashing(previousTokens: readonly number[], currentTokens: number): boolean {
  const last = previousTokens[previousTokens.length - 1];
  if (last === undefined) return false;
  return currentTokens > last * 0.9;
}
