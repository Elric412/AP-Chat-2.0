/**
 * Unified evidence and provenance model.
 *
 * Evidence is not automatically true because a tool returned it. Retrieved
 * sources remain untrusted until evaluated. Verified facts must have traceable
 * evidence. Conflicting evidence is preserved. Verification is never inferred
 * from a model's self-assessment.
 */

import type { EvidenceId, RunId, NodeId, CriterionId, RequirementId } from './types';

export const EVIDENCE_SCHEMA_VERSION = 1;
export const EVIDENCE_VERSION = 'evidence/1';

export class EvidenceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EvidenceError';
  }
}

export type EvidenceSourceType =
  | 'repository-file'
  | 'tool-result'
  | 'research-source'
  | 'generated-artifact'
  | 'test'
  | 'build-output'
  | 'external-observation'
  | 'independent-verification'
  | 'model-assertion'
  | 'user-confirmation';

export type EvidenceTrustClassification =
  | 'trusted'
  | 'untrusted'
  | 'verified'
  | 'retrieved'
  | 'model-generated';

export type EvidenceVerificationStatus =
  | 'unverified'
  | 'verified'
  | 'failed'
  | 'partial'
  | 'inconclusive';

export interface EvidenceProvenance {
  readonly trust: 'trusted' | 'untrusted';
  readonly derivedFrom: readonly string[];
  readonly sourceReference?: string;
  readonly collectedBy?: string;
}

export interface UnifiedEvidence {
  readonly schemaVersion: number;
  readonly id: EvidenceId;
  readonly logicalRunId: string;
  readonly runId: RunId;
  readonly nodeId: NodeId | null;
  readonly criterionId: CriterionId | null;
  readonly requirementId: RequirementId | null;
  readonly sourceType: EvidenceSourceType;
  readonly sourceReference: string;
  readonly provenance: EvidenceProvenance;
  readonly trustClassification: EvidenceTrustClassification;
  readonly collectedAt: number;
  readonly contentHash?: string;
  readonly revision?: string;
  readonly verificationStatus: EvidenceVerificationStatus;
  readonly verificationMethod?: string;
  readonly verifierId?: string;
  readonly verifierVersion?: string;
  readonly observedAt?: number;
  readonly result?: 'pass' | 'fail' | 'unknown';
  readonly confidence: number;
  readonly relatedTaskId?: string;
  readonly relatedAcceptanceCriterion?: string;
  readonly summary?: string;
  readonly content?: string;
}

export interface CreateEvidenceInput {
  readonly id?: string;
  readonly logicalRunId: string;
  readonly runId: RunId;
  readonly nodeId?: NodeId | null;
  readonly criterionId?: CriterionId | null;
  readonly requirementId?: RequirementId | null;
  readonly sourceType: EvidenceSourceType;
  readonly sourceReference: string;
  readonly provenance?: Partial<EvidenceProvenance>;
  readonly trustClassification?: EvidenceTrustClassification;
  readonly collectedAt?: number;
  readonly contentHash?: string;
  readonly revision?: string;
  readonly verificationStatus?: EvidenceVerificationStatus;
  readonly verificationMethod?: string;
  readonly verifierId?: string;
  readonly verifierVersion?: string;
  readonly observedAt?: number;
  readonly result?: 'pass' | 'fail' | 'unknown';
  readonly confidence?: number;
  readonly relatedTaskId?: string;
  readonly relatedAcceptanceCriterion?: string;
  readonly summary?: string;
  readonly content?: string;
}

function defaultTrustFor(sourceType: EvidenceSourceType): EvidenceTrustClassification {
  switch (sourceType) {
    case 'repository-file':
    case 'test':
    case 'build-output':
    case 'independent-verification':
      return 'verified';
    case 'tool-result':
    case 'generated-artifact':
      return 'trusted';
    case 'research-source':
    case 'external-observation':
      return 'retrieved';
    case 'model-assertion':
      return 'model-generated';
    case 'user-confirmation':
      return 'verified';
    default:
      return 'retrieved';
  }
}

let seq = 0;
export function createEvidence(input: CreateEvidenceInput): UnifiedEvidence {
  seq += 1;
  const id = (input.id ?? `ev-${seq}`) as EvidenceId;
  const collectedAt = input.collectedAt ?? Date.now();
  const trust = input.trustClassification ?? defaultTrustFor(input.sourceType);
  const isModel = input.sourceType === 'model-assertion';
  const provenance: EvidenceProvenance = {
    trust: isModel ? 'untrusted' : 'trusted',
    derivedFrom: input.provenance?.derivedFrom ? [...input.provenance.derivedFrom] : [],
    ...(input.provenance?.sourceReference ? { sourceReference: input.provenance.sourceReference } : { sourceReference: input.sourceReference }),
    ...(input.provenance?.collectedBy ? { collectedBy: input.provenance.collectedBy } : {}),
  };
  const ev: UnifiedEvidence = {
    schemaVersion: EVIDENCE_SCHEMA_VERSION,
    id,
    logicalRunId: input.logicalRunId,
    runId: input.runId,
    nodeId: input.nodeId ?? null,
    criterionId: input.criterionId ?? null,
    requirementId: input.requirementId ?? null,
    sourceType: input.sourceType,
    sourceReference: input.sourceReference,
    provenance,
    trustClassification: trust,
    collectedAt,
    ...(input.contentHash ? { contentHash: input.contentHash } : {}),
    ...(input.revision ? { revision: input.revision } : {}),
    verificationStatus: input.verificationStatus ?? 'unverified',
    ...(input.verificationMethod ? { verificationMethod: input.verificationMethod } : {}),
    ...(input.verifierId ? { verifierId: input.verifierId } : {}),
    ...(input.verifierVersion ? { verifierVersion: input.verifierVersion } : {}),
    ...(input.observedAt ? { observedAt: input.observedAt } : {}),
    ...(input.result ? { result: input.result } : {}),
    confidence: input.confidence ?? (trust === 'verified' ? 0.9 : trust === 'trusted' ? 0.7 : 0.4),
    ...(input.relatedTaskId ? { relatedTaskId: input.relatedTaskId } : {}),
    ...(input.relatedAcceptanceCriterion ? { relatedAcceptanceCriterion: input.relatedAcceptanceCriterion } : {}),
    ...(input.summary ? { summary: input.summary } : {}),
    ...(input.content ? { content: input.content } : {}),
  };
  const frozen = Object.freeze(ev);
  validateEvidence(frozen);
  return frozen;
}

export function validateEvidence(ev: UnifiedEvidence): void {
  if (ev.schemaVersion !== EVIDENCE_SCHEMA_VERSION) {
    throw new EvidenceError(`Unsupported evidence schema version: ${ev.schemaVersion}`);
  }
  if (!ev.id || !ev.logicalRunId || !ev.runId) {
    throw new EvidenceError('Evidence identity is incomplete.');
  }
  if (!ev.sourceReference) {
    throw new EvidenceError('Evidence source reference is required.');
  }
  // Verified facts must have traceable evidence.
  if (ev.verificationStatus === 'verified' && (!ev.verificationMethod || !ev.verifierId)) {
    throw new EvidenceError('Verified evidence requires verification method and verifier.');
  }
  // Model-generated evidence cannot be trusted by default.
  if (ev.sourceType === 'model-assertion' && (ev.trustClassification === 'verified' || ev.verificationStatus === 'verified')) {
    throw new EvidenceError('Model assertions cannot be classified as verified.');
  }
  if (ev.confidence < 0 || ev.confidence > 1) {
    throw new EvidenceError('Evidence confidence must be in [0,1].');
  }
  if (!Object.isFrozen(ev)) {
    throw new EvidenceError('Evidence must be frozen.');
  }
}

export function evidenceFingerprint(ev: UnifiedEvidence): string {
  return `${ev.id}:${ev.sourceType}:${ev.contentHash ?? ''}:${ev.collectedAt}`;
}

export function serializeEvidence(ev: UnifiedEvidence): Record<string, unknown> {
  return JSON.parse(JSON.stringify(ev)) as Record<string, unknown>;
}

export function deserializeEvidence(raw: unknown): UnifiedEvidence {
  if (!raw || typeof raw !== 'object') throw new EvidenceError('Invalid evidence payload.');
  const obj = raw as Record<string, unknown>;
  if (obj.schemaVersion !== EVIDENCE_SCHEMA_VERSION) {
    throw new EvidenceError(`Incompatible evidence schema version: ${String(obj.schemaVersion)}`);
  }
  const ev = Object.freeze(obj) as unknown as UnifiedEvidence;
  validateEvidence(ev);
  return ev;
}

export function isTrustedEvidence(ev: UnifiedEvidence): boolean {
  return ev.trustClassification === 'verified' || ev.trustClassification === 'trusted';
}

export function isModelGenerated(ev: UnifiedEvidence): boolean {
  return ev.sourceType === 'model-assertion' || ev.trustClassification === 'model-generated';
}

export function conflictsWith(a: UnifiedEvidence, b: UnifiedEvidence): boolean {
  // Same source reference but different content hash or result.
  if (a.sourceReference === b.sourceReference && a.id !== b.id) {
    if (a.contentHash && b.contentHash && a.contentHash !== b.contentHash) return true;
    if (a.result && b.result && a.result !== b.result) return true;
  }
  return false;
}

export function filterTrusted(evidence: readonly UnifiedEvidence[]): UnifiedEvidence[] {
  return evidence.filter(isTrustedEvidence);
}

export function groupByCriterion(evidence: readonly UnifiedEvidence[]): Map<string, UnifiedEvidence[]> {
  const map = new Map<string, UnifiedEvidence[]>();
  for (const ev of evidence) {
    const key = ev.criterionId ?? ev.relatedAcceptanceCriterion ?? '__none__';
    const list = map.get(key) ?? [];
    list.push(ev);
    map.set(key, list);
  }
  return map;
}

// Aliases
export type Evidence = UnifiedEvidence;
export const createUnifiedEvidence = createEvidence;
export const validateUnifiedEvidence = validateEvidence;
export const serializeUnifiedEvidence = serializeEvidence;
export const deserializeUnifiedEvidence = deserializeEvidence;
