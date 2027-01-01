/**
 * Client-facing shapes for the Operational Intelligence API.
 * Kept structural on purpose: the browser bundle does not import server or
 * execution modules for these payloads.
 */

export type DiagnosticConfidence = 'confirmed' | 'strongly_supported' | 'likely' | 'hypothesis' | 'unknown';

export interface OperationalEvidenceRef {
  readonly kind: string;
  readonly id: string;
  readonly runId?: string;
  readonly detail?: string;
}

export interface OperationalRemediation {
  readonly id: string;
  readonly class: 'safe_diagnostic' | 'existing_recovery' | 'requires_approval' | 'manual';
  readonly action: string;
  readonly rationale: string;
  readonly target?: string;
}

export interface OperationalHypothesis {
  readonly id: string;
  readonly categoryId: string;
  readonly label: string;
  readonly statement: string;
  readonly confidence: DiagnosticConfidence;
  readonly affectedComponent: string;
  readonly impact: string;
  readonly evidence: readonly { readonly ref: OperationalEvidenceRef; readonly observation: string }[];
  readonly contributingFactors: readonly string[];
  readonly remediation: readonly OperationalRemediation[];
}

export interface OperationalTrajectoryStep {
  readonly index: number;
  readonly at: number;
  readonly kind: string;
  readonly summary: string;
  readonly refs: readonly OperationalEvidenceRef[];
  readonly expected: string | null;
  readonly observed: string | null;
}

export interface OperationalDiagnosis {
  readonly schemaVersion: number;
  readonly id: string;
  readonly runId: string;
  readonly taxonomyVersion: string;
  readonly generatedAt: number;
  readonly outcomeKind: 'failure' | 'verified_success' | 'uncertain';
  readonly outcome: {
    readonly status: string;
    readonly verdict: string | null;
    readonly executionComplete: boolean;
    readonly error: string | null;
  };
  readonly observedFailure: string;
  readonly primaryCause: OperationalHypothesis | null;
  readonly hypotheses: readonly OperationalHypothesis[];
  readonly contributingFactors: readonly OperationalHypothesis[];
  readonly affectedComponents: readonly string[];
  readonly impact: string;
  readonly confidence: DiagnosticConfidence;
  readonly evidenceCoverage: { readonly level: string; readonly missing: readonly string[] };
  readonly recommendedActions: readonly OperationalRemediation[];
  readonly trajectory: {
    readonly runId: string;
    readonly complete: boolean;
    readonly coverage: { readonly level: string; readonly missing: readonly string[] };
    readonly steps: readonly OperationalTrajectoryStep[];
    readonly likelyFailureBoundary: string | null;
  };
  readonly boundaryLinks: {
    readonly providerRequestIds: readonly string[];
    readonly contextSnapshotIds: readonly string[];
    readonly changeSetIds: readonly string[];
    readonly workspaceRevisionIds: readonly string[];
  };
  readonly insufficientEvidence: boolean;
  readonly missingTelemetry: readonly string[];
}

export interface OperationalDiagnosisConfirmation {
  readonly confirmed: boolean;
  readonly correctedPrimaryCategory: string | null;
  readonly note: string | null;
  readonly confirmedBy: string | null;
  readonly confirmedAt: number;
}

export interface StoredOperationalDiagnosis {
  readonly id: string;
  readonly runId: string;
  readonly schemaVersion: number;
  readonly primaryCategory: string | null;
  readonly confidence: string;
  readonly createdAt: number;
  readonly payload: OperationalDiagnosis;
  readonly confirmation: OperationalDiagnosisConfirmation | null;
}

export interface ManifestCandidateView {
  readonly id: string;
  readonly sourceType: string;
  readonly contentHash: string;
  readonly revision: string;
  readonly reference: string | null;
  readonly provenance: string;
  readonly trust: string;
  readonly freshness: string;
  readonly mandatory: boolean;
  readonly tokens: number;
  readonly estimatedTokens: number;
  readonly actualTokens: number | null;
  readonly relevance: number | null;
  readonly selectionReason: string | null;
  readonly dependencies: readonly string[];
  readonly decision: 'included' | 'omitted';
  readonly omissionReason: string | null;
  readonly omissionDetail: string | null;
}

export interface ContextRequestManifestView {
  readonly schemaVersion: number;
  readonly identity: {
    readonly requestId: string;
    readonly logicalRunId: string;
    readonly runId: string;
    readonly turnId: string;
    readonly providerRequestId: string | null;
    readonly snapshotId: string;
    readonly providerId: string;
    readonly modelId: string;
    readonly executionMode: string;
    readonly executionSurface: string;
    readonly conversationId: string | null;
    readonly parentExecutionId: string | null;
    readonly createdAt: number;
  };
  readonly status: string;
  readonly composition: {
    readonly bySource: Readonly<Record<string, number>>;
    readonly countsBySource: Readonly<Record<string, number>>;
    readonly includedCount: number;
    readonly omittedCount: number;
    readonly totalEstimatedTokens: number;
  };
  readonly included: readonly ManifestCandidateView[];
  readonly omitted: readonly ManifestCandidateView[];
  readonly transformations: {
    readonly retrieval: readonly {
      readonly candidateId: string;
      readonly strategy: string;
      readonly queryHash: string;
      readonly score: number;
      readonly signals: Readonly<Record<string, number>>;
    }[];
    readonly compression: readonly {
      readonly candidateId: string;
      readonly strategy: string;
      readonly originalTokens: number;
      readonly compressedTokens: number;
      readonly originalHash: string | null;
      readonly compressedHash: string | null;
      readonly preserved: readonly string[];
      readonly archiveRef: string | null;
      readonly integrityOk: boolean;
      readonly failureClass: string | null;
    }[];
    readonly notes: readonly string[];
  };
  readonly budget: {
    readonly modelContextLimit: number;
    readonly usableInputTokens: number;
    readonly outputReserve: number;
    readonly reasoningReserve: number;
    readonly safetyMargin: number;
    readonly multimodalAllowance: number;
    readonly allocatedTokens: number;
    readonly remainingTokens: number;
    readonly pressure: number;
  };
  readonly measurement: {
    readonly estimatedInputTokens: number;
    readonly accountingMethod: string;
    readonly providerInputTokens: number | null;
    readonly providerOutputTokens: number | null;
    readonly cacheReadTokens: number | null;
    readonly cacheWriteTokens: number | null;
    readonly reasoningTokens: number | null;
    readonly label: string;
  };
  readonly cache: {
    readonly provider: string;
    readonly modelId: string;
    readonly mode: string;
    readonly stablePrefixHash: string;
    readonly reusablePrefixTokens: number;
    readonly breakpoints: readonly number[];
  };
  readonly compiled: {
    readonly stablePrefixHash: string;
    readonly dynamicContextHash: string;
    readonly toolSchemaFingerprint: string;
    readonly manifestId: string;
  };
  readonly boundary: {
    readonly providerBoundHash: string;
    readonly serializedMessageCount: number | null;
    readonly serializedBytes: number | null;
    readonly toolSchemaFingerprint: string | null;
    readonly differsFromCompiled: boolean | null;
    readonly notes: readonly string[];
  } | null;
  readonly failure: {
    readonly phase: string;
    readonly kind: string | null;
    readonly message: string | null;
    readonly uncertain: boolean;
  } | null;
  readonly response: {
    readonly usage: {
      readonly inputTokens: number | null;
      readonly outputTokens: number | null;
      readonly cacheReadTokens: number | null;
      readonly cacheWriteTokens: number | null;
      readonly reasoningTokens: number | null;
    } | null;
    readonly finishReason: string | null;
  } | null;
  readonly diagnostics: readonly string[];
}

export interface StoredContextRequestView {
  readonly requestId: string;
  readonly runId: string;
  readonly logicalRunId: string;
  readonly conversationId: string | null;
  readonly providerId: string;
  readonly modelId: string;
  readonly snapshotId: string;
  readonly status: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly dispatchedAt: number | null;
  readonly completedAt: number | null;
  readonly manifest: ContextRequestManifestView;
}

export interface ManifestDifferenceView {
  readonly requestId: string;
  readonly previousRequestId: string;
  readonly addedSources: readonly string[];
  readonly removedSources: readonly string[];
  readonly changedSources: readonly string[];
  readonly addedOmitted: readonly string[];
  readonly removedOmitted: readonly string[];
  readonly tokenDelta: number;
  readonly compressionChanged: boolean;
  readonly toolSchemaChanged: boolean;
  readonly measurementLabelChanged: { readonly from: string; readonly to: string } | null;
}

export interface ChangeSetEntryView {
  readonly id: string;
  readonly path: string;
  readonly previousPath: string | null;
  readonly operation: string;
  readonly baseRevision: string | null;
  readonly beforeHash: string | null;
  readonly afterHash: string | null;
  readonly bytes: number;
  readonly mime: string;
  readonly binary: boolean;
  readonly createdAt: number;
  readonly provenance: { readonly tool: string | null; readonly process: string | null; readonly surface: string | null };
  readonly verification: string;
}

export interface WorkspaceChangeSetView {
  readonly schemaVersion: number;
  readonly id: string;
  readonly runId: string;
  readonly workspaceId: string;
  readonly objective: string;
  readonly state: string;
  readonly baseRevisionId: string | null;
  readonly resultRevisionId: string | null;
  readonly rollbackOfChangeSetId: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly verification: {
    readonly build: string;
    readonly tests: string;
    readonly mandatoryPassed: boolean;
  };
  readonly conflictDetail: string | null;
}

export interface ChangeSetDiffView {
  readonly path: string;
  readonly previousPath: string | null;
  readonly operation: string;
  readonly beforeHash: string | null;
  readonly afterHash: string | null;
  readonly beforeText: string | null;
  readonly afterText: string | null;
  readonly binary: boolean;
}

export interface ChangeSetView {
  readonly changeSet: WorkspaceChangeSetView;
  readonly entries: readonly ChangeSetEntryView[];
  readonly diff: readonly ChangeSetDiffView[];
  readonly readiness: { readonly ready: boolean; readonly label: string };
}

export interface PromotionOutcomeView {
  readonly ok: boolean;
  readonly code: string;
  readonly reason: string;
  readonly conflicts?: readonly string[];
  readonly view: ChangeSetView | null;
}

export interface RollbackOutcomeView {
  readonly ok: boolean;
  readonly code: string;
  readonly reason: string;
  readonly conflicts?: readonly { readonly path: string; readonly reason: string; readonly kind: string }[];
  readonly compensatingChangeSetId: string | null;
  readonly merged?: readonly string[];
  readonly mergedPaths?: readonly string[];
  readonly view: ChangeSetView | null;
}

export interface DiagnosisPatternsView {
  readonly taxonomyVersion: string;
  readonly sampleSize: number;
  readonly categories: readonly {
    readonly categoryId: string;
    readonly domain: string;
    readonly label: string;
    readonly runs: number;
    readonly confirmed: number;
    readonly stronglySupported: number;
    readonly likely: number;
    readonly hypothesis: number;
    readonly share: number;
  }[];
  readonly contextAssociations: readonly {
    readonly sourceType: string;
    readonly includedRuns: number;
    readonly verifiedRuns: number;
    readonly unverifiedRuns: number;
  }[];
  readonly note: string;
}
