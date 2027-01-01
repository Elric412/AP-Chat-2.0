/**
 * Dual-graph research store.
 *
 * InvestigationGraph: what the engine still needs to learn.
 * EvidenceGraph: what it has actually established, with provenance.
 *
 * Both are plain data with validated transitions, so they can be checkpointed
 * in the existing relational/IndexedDB store without a graph database. Graph
 * semantics (dependencies, support/refute edges, lineage) live in the data and
 * in the small operations below.
 */

import { uuidv7 } from '../lib/uuid';
import type {
  AdversarialChallenge,
  ClaimStatus,
  ContradictionKind,
  ContradictionRecord,
  EvidenceEdge,
  EvidenceEdgeKind,
  EvidenceGraphState,
  Independence,
  InvestigationEdge,
  InvestigationEdgeKind,
  InvestigationGraphState,
  InvestigationNode,
  InvestigationNodeKind,
  InvestigationStatus,
  ResearchClaim,
  ResearchContract,
  ResearchPassage,
  ResearchSource,
  ResearchTrustTier,
  ResearchWorkerRole,
  SourceCategory,
} from './types';

function nowIso(at: number): string {
  return new Date(at).toISOString();
}

export function newResearchId(prefix: string): string {
  return `${prefix}_${uuidv7()}`;
}

/** Stable, dependency-free text hash for duplicate/lineage detection. */
export function hashText(text: string): string {
  const normalized = text.toLowerCase().replace(/\s+/g, ' ').trim();
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let index = 0; index < normalized.length; index++) {
    const code = normalized.charCodeAt(index);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= code + index;
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

/* ── Investigation graph ────────────────────────────────────────────────── */

const ALLOWED_TRANSITIONS: Record<InvestigationStatus, readonly InvestigationStatus[]> = {
  pending: ['ready', 'running', 'blocked', 'cancelled'],
  ready: ['running', 'blocked', 'cancelled'],
  running: ['completed', 'failed', 'blocked', 'cancelled', 'pending'],
  blocked: ['ready', 'pending', 'running', 'cancelled'],
  completed: ['pending'],
  failed: ['pending', 'cancelled'],
  cancelled: ['pending'],
};

export const VALID_CLAIM_TRANSITIONS: Readonly<Record<ClaimStatus, readonly ClaimStatus[]>> = {
  proposed: ['supported', 'verified', 'contested', 'refuted', 'unresolved', 'stale', 'superseded'],
  supported: ['verified', 'contested', 'refuted', 'unresolved', 'stale', 'superseded'],
  verified: ['contested', 'refuted', 'stale', 'superseded'],
  contested: ['supported', 'verified', 'refuted', 'unresolved', 'stale', 'superseded'],
  refuted: ['contested', 'superseded'],
  unresolved: ['supported', 'verified', 'contested', 'refuted', 'stale', 'superseded'],
  stale: ['supported', 'verified', 'contested', 'refuted', 'unresolved', 'superseded'],
  superseded: [],
};

export function canTransitionClaimStatus(from: ClaimStatus, to: ClaimStatus): boolean {
  if (from === to) return true;
  return VALID_CLAIM_TRANSITIONS[from]?.includes(to) ?? false;
}

export const VALID_CHALLENGE_TRANSITIONS: Readonly<Record<AdversarialChallenge['status'], readonly AdversarialChallenge['status'][]>> = {
  open: ['investigated', 'resolved'],
  investigated: ['resolved', 'open'],
  resolved: [],
};

export function canTransitionChallengeStatus(
  from: AdversarialChallenge['status'],
  to: AdversarialChallenge['status'],
): boolean {
  if (from === to) return true;
  return VALID_CHALLENGE_TRANSITIONS[from]?.includes(to) ?? false;
}

export interface InvestigationNodeInput {
  question: string;
  objective: string;
  kind: InvestigationNodeKind;
  questionId: string;
  importance: number;
  worker: ResearchWorkerRole;
  dependencies?: string[];
  evidenceRequirements?: string[];
  querySeeds?: string[];
  domainHints?: string[];
  targetClaimId?: string;
  priority?: number;
  status?: InvestigationStatus;
  at?: number;
}

export class InvestigationGraph {
  private nodes = new Map<string, InvestigationNode>();
  private edges: InvestigationEdge[] = [];

  constructor(state?: InvestigationGraphState) {
    if (state) {
      for (const node of state.nodes) this.nodes.set(node.id, { ...node });
      this.edges = state.edges.map((edge) => ({ ...edge }));
    }
  }

  get size(): number {
    return this.nodes.size;
  }

  addNode(input: InvestigationNodeInput): InvestigationNode {
    const at = input.at ?? Date.now();
    const node: InvestigationNode = {
      id: newResearchId('inv'),
      question: input.question.replace(/\s+/g, ' ').trim(),
      objective: input.objective,
      kind: input.kind,
      questionId: input.questionId,
      status: input.status ?? 'pending',
      priority: input.priority ?? input.importance,
      importance: input.importance,
      dependencies: input.dependencies ?? [],
      evidenceRequirements: input.evidenceRequirements ?? [],
      worker: input.worker,
      querySeeds: input.querySeeds ?? [],
      domainHints: input.domainHints ?? [],
      ...(input.targetClaimId ? { targetClaimId: input.targetClaimId } : {}),
      attempts: 0,
      createdAt: nowIso(at),
      updatedAt: nowIso(at),
    };
    this.nodes.set(node.id, node);
    for (const dependency of node.dependencies) {
      this.addEdge(dependency, node.id, 'depends_on');
    }
    return node;
  }

  addEdge(from: string, to: string, kind: InvestigationEdgeKind): InvestigationEdge | null {
    if (!this.nodes.has(from) || !this.nodes.has(to) || from === to) return null;
    const existing = this.edges.find((edge) => edge.from === from && edge.to === to && edge.kind === kind);
    if (existing) return existing;
    const edge: InvestigationEdge = { id: newResearchId('ie'), from, to, kind };
    this.edges.push(edge);
    return edge;
  }

  get(id: string): InvestigationNode | undefined {
    return this.nodes.get(id);
  }

  all(): InvestigationNode[] {
    return [...this.nodes.values()];
  }

  byQuestion(questionId: string): InvestigationNode[] {
    return this.all().filter((node) => node.questionId === questionId);
  }

  private setStatus(node: InvestigationNode, status: InvestigationStatus, at: number): void {
    if (node.status === status) return;
    if (!ALLOWED_TRANSITIONS[node.status].includes(status)) {
      throw new Error(`Invalid investigation transition ${node.status} → ${status} for ${node.id}`);
    }
    node.status = status;
    node.updatedAt = nowIso(at);
  }

  start(id: string, worker: string, at = Date.now()): InvestigationNode | undefined {
    const node = this.nodes.get(id);
    if (!node) return undefined;
    this.setStatus(node, 'running', at);
    node.assignedWorker = worker;
    node.attempts += 1;
    return node;
  }

  complete(id: string, outcome: string, at = Date.now()): void {
    const node = this.nodes.get(id);
    if (!node) return;
    this.setStatus(node, 'completed', at);
    node.lastOutcome = outcome;
  }

  fail(id: string, reason: string, at = Date.now()): void {
    const node = this.nodes.get(id);
    if (!node) return;
    this.setStatus(node, 'failed', at);
    node.lastOutcome = reason;
  }

  block(id: string, reason: string, at = Date.now()): void {
    const node = this.nodes.get(id);
    if (!node) return;
    this.setStatus(node, 'blocked', at);
    node.lastOutcome = reason;
  }

  reopen(id: string, at = Date.now()): void {
    const node = this.nodes.get(id);
    if (!node) return;
    this.setStatus(node, 'pending', at);
  }

  cancel(id: string, at = Date.now()): void {
    const node = this.nodes.get(id);
    if (!node) return;
    if (node.status === 'completed') return;
    this.setStatus(node, 'cancelled', at);
  }

  /** Nodes whose dependencies are satisfied and that have not been started. */
  ready(): InvestigationNode[] {
    return this.all().filter((node) => {
      if (node.status !== 'pending' && node.status !== 'ready' && node.status !== 'blocked') return false;
      return node.dependencies.every((dependency) => {
        const parent = this.nodes.get(dependency);
        return !parent || parent.status === 'completed' || parent.status === 'cancelled';
      });
    });
  }

  pending(): InvestigationNode[] {
    return this.all().filter((node) => node.status === 'pending' || node.status === 'ready' || node.status === 'blocked');
  }

  hasSimilarQuestion(question: string, kind?: InvestigationNodeKind): boolean {
    const target = normalizeQuestionKey(question);
    if (!target) return false;
    return this.all().some((node) => {
      if (kind && node.kind !== kind) return false;
      return normalizeQuestionKey(node.question) === target;
    });
  }

  /**
   * Drop branches that cannot change the answer: duplicates and nodes whose
   * question is answered by the same evidence as a more important sibling.
   */
  pruneRedundant(): InvestigationNode[] {
    const removed: InvestigationNode[] = [];
    const seen = new Map<string, InvestigationNode>();
    for (const node of this.all().sort((a, b) => b.importance - a.importance)) {
      if (node.status === 'running' || node.status === 'completed') continue;
      const key = normalizeQuestionKey(node.question);
      const keeper = seen.get(key);
      if (keeper) {
        this.setStatus(node, 'cancelled', Date.now());
        removed.push(node);
      } else {
        seen.set(key, node);
      }
    }
    return removed;
  }

  replaceFrom(state: InvestigationGraphState): void {
    this.nodes.clear();
    for (const node of state.nodes) this.nodes.set(node.id, { ...node });
    this.edges = state.edges.map((edge) => ({ ...edge }));
  }

  toJSON(): InvestigationGraphState {
    return {
      nodes: this.all().map((node) => ({ ...node })),
      edges: this.edges.map((edge) => ({ ...edge })),
    };
  }
}

export function normalizeQuestionKey(question: string): string {
  return question
    .toLowerCase()
    .replace(/[^a-z0-9\s]+/g, ' ')
    .replace(/\b(what|which|how|does|do|is|are|the|a|an|of|for|to|and|in|on|about|with|that|this)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/* ── Evidence graph ─────────────────────────────────────────────────────── */

export interface SourceInput {
  url: string;
  canonicalUrl: string;
  domain: string;
  title: string;
  category: SourceCategory;
  trust: ResearchTrustTier;
  publishedAt?: string;
  updatedAt?: string;
  submittedAt?: string;
  authors?: string[];
  venue?: string;
  doi?: string;
  peerReviewStatus?: ResearchSource['peerReviewStatus'];
  sourceType?: ResearchSource['sourceType'];
  aggregator?: boolean;
  fullTextRetrieved?: boolean;
  accessType?: ResearchSource['accessType'];
  familyKey?: string;
  runId?: string;
  projectId?: string;
  fetchedAt: number;
  accessible: boolean;
  text: string;
  extractionQuality: number;
  selfInterested?: boolean;
  assessment?: string[];
}

export interface ClaimInput {
  statement: string;
  questionId: string;
  sourceId: string;
  passageId: string;
  charRange: [number, number];
  critical: boolean;
  runId?: string;
  projectId?: string;
  at?: number;
}

const AGGREGATOR_DOMAINS = [
  'news.google.com',
  'news.yahoo.com',
  'flipboard.com',
  'msn.com',
  'feedly.com',
  'newsnow.co.uk',
];

function attributionDomain(text: string, knownDomains: readonly string[]): string | undefined {
  const pattern = /\b(?:according to|as reported by|first reported by|via|source:|credit:)\s*([a-z0-9.-]+\.[a-z]{2,})/gi;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const domain = match[1].toLowerCase().replace(/^www\./, '');
    if (knownDomains.some((known) => known === domain || known.endsWith(`.${domain}`) || domain.endsWith(`.${known}`))) {
      return domain;
    }
  }
  return undefined;
}

export class EvidenceGraph {
  private sources = new Map<string, ResearchSource>();
  private sourceByCanonicalUrl = new Map<string, string>();
  private sourceByContentHash = new Map<string, string>();
  private passages = new Map<string, ResearchPassage>();
  private claims = new Map<string, ResearchClaim>();
  private edges: EvidenceEdge[] = [];
  private contradictions: ContradictionRecord[] = [];
  private challenges: AdversarialChallenge[] = [];

  constructor(state?: EvidenceGraphState) {
    if (state) {
      for (const source of state.sources) {
        this.sources.set(source.id, { ...source });
        this.sourceByCanonicalUrl.set(source.canonicalUrl, source.id);
        if (!this.sourceByContentHash.has(source.contentHash)) {
          this.sourceByContentHash.set(source.contentHash, source.id);
        }
      }
      for (const passage of state.passages) this.passages.set(passage.id, { ...passage });
      for (const claim of state.claims) this.claims.set(claim.id, { ...claim });
      this.edges = state.edges.map((edge) => ({ ...edge }));
      this.contradictions = state.contradictions.map((record) => ({ ...record, claimIds: [...record.claimIds] as [string, string] }));
    }
  }

  replaceFrom(state: EvidenceGraphState): void {
    this.sources.clear();
    this.sourceByCanonicalUrl.clear();
    this.sourceByContentHash.clear();
    this.passages.clear();
    this.claims.clear();
    for (const source of state.sources) {
      this.sources.set(source.id, { ...source });
      this.sourceByCanonicalUrl.set(source.canonicalUrl, source.id);
      if (!this.sourceByContentHash.has(source.contentHash)) {
        this.sourceByContentHash.set(source.contentHash, source.id);
      }
    }
    for (const passage of state.passages) this.passages.set(passage.id, { ...passage });
    for (const claim of state.claims) this.claims.set(claim.id, { ...claim });
    this.edges = state.edges.map((edge) => ({ ...edge }));
    this.contradictions = state.contradictions.map((record) => ({ ...record, claimIds: [...record.claimIds] as [string, string] }));
  }

  get sourceCount(): number {
    return this.sources.size;
  }

  get claimCount(): number {
    return this.claims.size;
  }

  allSources(): ResearchSource[] {
    return [...this.sources.values()];
  }

  allClaims(): ResearchClaim[] {
    return [...this.claims.values()];
  }

  allContradictions(): ContradictionRecord[] {
    return this.contradictions;
  }

  allChallenges(): AdversarialChallenge[] {
    return this.challenges;
  }

  getSource(id: string): ResearchSource | undefined {
    return this.sources.get(id);
  }

  getClaim(id: string): ResearchClaim | undefined {
    return this.claims.get(id);
  }

  passageFor(claim: ResearchClaim): ResearchPassage | undefined {
    return this.passages.get(claim.passageId);
  }

  sourceFor(claim: ResearchClaim): ResearchSource | undefined {
    return this.sources.get(claim.sourceId);
  }

  byQuestion(questionId: string): ResearchClaim[] {
    return this.allClaims().filter((claim) => claim.questionId === questionId);
  }

  /**
   * Register a source, preserving lineage. A URL seen before is the same
   * source; syndicated or copied text is a *shared origin*, never independent
   * corroboration.
   */
  addSource(input: SourceInput): { source: ResearchSource; duplicate: boolean } {
    const existingId = this.sourceByCanonicalUrl.get(input.canonicalUrl);
    if (existingId) {
      const existing = this.sources.get(existingId)!;
      return { source: existing, duplicate: true };
    }

    const hash = hashText(input.text);
    const contentMatchId = this.sourceByContentHash.get(hash);
    const knownDomains = this.allSources().map((source) => source.domain);
    const attributed = attributionDomain(input.text, knownDomains);
    const aggregator = AGGREGATOR_DOMAINS.some((domain) => input.domain === domain || input.domain.endsWith(`.${domain}`));

    let independence: Independence = 'independent';
    let originKey = input.canonicalUrl;
    const assessment = [...(input.assessment ?? [])];

    if (contentMatchId) {
      const origin = this.sources.get(contentMatchId)!;
      independence = 'shared_origin';
      originKey = origin.originKey;
      assessment.push(`Text matches ${origin.domain}; treated as reproduction, not independent confirmation.`);
    } else if (attributed) {
      const origin = this.allSources().find((source) => source.domain === attributed);
      if (origin) {
        independence = 'shared_origin';
        originKey = origin.originKey;
        assessment.push(`Attributes its report to ${attributed}; shares that origin.`);
      }
    } else if (aggregator) {
      independence = 'unknown';
      assessment.push('Aggregator host: the original publisher could not be established.');
    }

    const source: ResearchSource = {
      id: newResearchId('src'),
      url: input.url,
      canonicalUrl: input.canonicalUrl,
      domain: input.domain,
      title: input.title,
      category: input.category,
      trust: input.trust,
      ...(input.publishedAt ? { publishedAt: input.publishedAt } : {}),
      ...(input.updatedAt ? { updatedAt: input.updatedAt } : {}),
      ...(input.submittedAt ? { submittedAt: input.submittedAt } : {}),
      ...(input.authors && input.authors.length > 0 ? { authors: [...input.authors] } : {}),
      ...(input.venue ? { venue: input.venue } : {}),
      ...(input.doi ? { doi: input.doi } : {}),
      ...(input.peerReviewStatus ? { peerReviewStatus: input.peerReviewStatus } : {}),
      ...(input.sourceType ? { sourceType: input.sourceType } : {}),
      ...(input.aggregator !== undefined ? { aggregator: input.aggregator } : {}),
      ...(input.fullTextRetrieved !== undefined ? { fullTextRetrieved: input.fullTextRetrieved } : {}),
      ...(input.accessType ? { accessType: input.accessType } : {}),
      ...(input.familyKey ? { familyKey: input.familyKey } : {}),
      ...(input.runId ? { runId: input.runId } : {}),
      ...(input.projectId ? { projectId: input.projectId } : {}),
      fetchedAt: input.fetchedAt,
      accessible: input.accessible,
      contentHash: hash,
      originKey,
      independence,
      assessment,
      extractionQuality: input.extractionQuality,
      selfInterested: input.selfInterested ?? false,
    };

    this.sources.set(source.id, source);
    this.sourceByCanonicalUrl.set(source.canonicalUrl, source.id);
    if (!this.sourceByContentHash.has(hash)) this.sourceByContentHash.set(hash, source.id);

    if (contentMatchId) {
      this.link(source.id, contentMatchId, 'DERIVED_FROM', 'Text is a reproduction of an earlier source.');
    }
    return { source, duplicate: false };
  }

  addPassage(passage: ResearchPassage): ResearchPassage {
    const existing = this.passages.get(passage.id);
    if (existing) return existing;
    this.passages.set(passage.id, passage);
    return passage;
  }

  addClaim(input: ClaimInput): ResearchClaim {
    const claim: ResearchClaim = {
      id: newResearchId('clm'),
      statement: input.statement,
      questionId: input.questionId,
      sourceId: input.sourceId,
      passageId: input.passageId,
      charRange: input.charRange,
      status: 'proposed',
      supportingEvidenceIds: [],
      contradictingEvidenceIds: [],
      qualifyingEvidenceIds: [],
      qualifications: [],
      corroboratedBySourceIds: [],
      confidence: 0,
      critical: input.critical,
      ...(input.runId ? { runId: input.runId } : {}),
      ...(input.projectId ? { projectId: input.projectId } : {}),
      createdAt: nowIso(input.at ?? Date.now()),
      updatedAt: nowIso(input.at ?? Date.now()),
    };
    this.claims.set(claim.id, claim);
    this.link(claim.id, input.sourceId, 'CITES');
    this.link(claim.id, input.passageId, 'DERIVED_FROM');
    return claim;
  }

  link(from: string, to: string, kind: EvidenceEdgeKind, note?: string): EvidenceEdge {
    const existing = this.edges.find((edge) => edge.from === from && edge.to === to && edge.kind === kind);
    if (existing) return existing;
    const edge: EvidenceEdge = { id: newResearchId('ee'), from, to, kind, ...(note ? { note } : {}) };
    this.edges.push(edge);
    return edge;
  }

  edgesFor(claimId: string): EvidenceEdge[] {
    return this.edges.filter((edge) => edge.from === claimId || edge.to === claimId);
  }

  /** Distinct original publications behind a claim's corroborating evidence. */
  independentOrigins(claim: ResearchClaim): string[] {
    const sourceIds = new Set<string>([claim.sourceId, ...claim.corroboratedBySourceIds]);
    for (const edge of this.edges) {
      if (edge.to !== claim.id && edge.from !== claim.id) continue;
      if (edge.kind !== 'SUPPORTS' && edge.kind !== 'CORROBORATES') continue;
      const otherId = edge.from === claim.id ? edge.to : edge.from;
      const other = this.claims.get(otherId) ?? this.sources.get(otherId);
      if (!other) continue;
      if ('sourceId' in other) sourceIds.add(other.sourceId);
      else sourceIds.add(other.id);
    }
    const origins = new Set<string>();
    for (const sourceId of sourceIds) {
      const source = this.sources.get(sourceId);
      if (source) origins.add(source.originKey);
    }
    return [...origins];
  }

  setClaimStatus(claimId: string, status: ClaimStatus, at = Date.now()): void {
    const claim = this.claims.get(claimId);
    if (!claim || !canTransitionClaimStatus(claim.status, status)) return;
    claim.status = status;
    claim.updatedAt = nowIso(at);
  }

  addContradiction(record: Omit<ContradictionRecord, 'id'>): ContradictionRecord {
    const [a, b] = record.claimIds;
    const key = [a, b].sort().join('|');
    const existing = this.contradictions.find(
      (item) => [item.claimIds[0], item.claimIds[1]].sort().join('|') === key && item.kind === record.kind,
    );
    if (existing) return existing;
    const created: ContradictionRecord = { ...record, id: newResearchId('ctr') };
    this.contradictions.push(created);
    this.link(a, b, record.kind === 'numeric' || record.kind === 'polarity' || record.kind === 'negation' ? 'CONTRADICTS' : 'QUALIFIES', record.description);
    this.claims.get(a)?.contradictingEvidenceIds.push(b);
    this.claims.get(b)?.contradictingEvidenceIds.push(a);
    return created;
  }

  resolveContradiction(id: string, resolution: string): void {
    const record = this.contradictions.find((item) => item.id === id);
    if (!record) return;
    record.resolved = true;
    record.resolution = resolution;
  }

  setContradictionInvestigation(id: string, investigationId: string): void {
    const record = this.contradictions.find((item) => item.id === id);
    if (record) record.investigationId = investigationId;
  }

  addChallenge(challenge: Omit<AdversarialChallenge, 'id'>): AdversarialChallenge {
    const existing = this.challenges.find(
      (item) => item.claimId === challenge.claimId && item.kind === challenge.kind && item.status === 'open',
    );
    if (existing) return existing;
    const created: AdversarialChallenge = { ...challenge, id: newResearchId('adv') };
    this.challenges.push(created);
    return created;
  }

  setChallengeStatus(id: string, status: AdversarialChallenge['status'], finding?: string): void {
    const challenge = this.challenges.find((item) => item.id === id);
    if (!challenge || !canTransitionChallengeStatus(challenge.status, status)) return;
    challenge.status = status;
    if (finding) challenge.finding = finding;
  }

  /** Categories of source actually established, used for requirement coverage. */
  categoriesPresent(): Set<SourceCategory> {
    return new Set(this.allSources().map((source) => source.category));
  }

  /** True when the source's own claim is being used as confirmation of itself. */
  isSelfConfirmation(claim: ResearchClaim): boolean {
    const source = this.sourceFor(claim);
    return Boolean(source?.selfInterested);
  }

  toJSON(): EvidenceGraphState {
    return {
      sources: this.allSources().map((source) => ({ ...source })),
      passages: [...this.passages.values()].map((passage) => ({ ...passage, charRange: [...passage.charRange] as [number, number] })),
      claims: this.allClaims().map((claim) => ({
        ...claim,
        charRange: [...claim.charRange] as [number, number],
        supportingEvidenceIds: [...claim.supportingEvidenceIds],
        contradictingEvidenceIds: [...claim.contradictingEvidenceIds],
        qualifyingEvidenceIds: [...claim.qualifyingEvidenceIds],
        qualifications: [...claim.qualifications],
        corroboratedBySourceIds: [...claim.corroboratedBySourceIds],
      })),
      edges: this.edges.map((edge) => ({ ...edge })),
      contradictions: this.contradictions.map((record) => ({ ...record, claimIds: [...record.claimIds] as [string, string] })),
    };
  }
}

export function createInvestigationNode(
  graph: InvestigationGraph,
  input: InvestigationNodeInput,
): InvestigationNode {
  return graph.addNode(input);
}

export type { ContradictionKind, InvestigationNode, ClaimStatus };
export { AGGREGATOR_DOMAINS };
