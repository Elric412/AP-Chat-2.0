/**
 * Context Source Registry.
 *
 * One typed constructor for every source that can enter a request. It does not
 * authorize anything: trust is a label for the compiler, and the executing
 * boundary still checks permissions.
 *
 * Dependencies are recorded so invalidation is precise. A Project Brain excerpt
 * depends on a file revision; a skill body depends on its content hash. A
 * changed dependency invalidates that component, not the whole cache.
 */

import type {
  CacheStability,
  CompressionSupport,
  ContextCandidate,
  ContextSourceType,
  Freshness,
  TaskStage,
  TrustLevel,
} from './types';
import { stableHash } from './hash';

export interface CandidateInput {
  readonly id: string;
  readonly sourceType: ContextSourceType;
  readonly content?: string | null;
  readonly reference?: string;
  readonly revision?: string;
  readonly owner?: string;
  readonly scope?: string;
  readonly provenance: string;
  readonly trust: TrustLevel;
  readonly freshness?: Freshness;
  readonly mandatory?: boolean;
  readonly tokens: number;
  readonly actualTokens?: number;
  readonly compression?: CompressionSupport;
  readonly cacheStability?: CacheStability;
  readonly dependencies?: readonly string[];
  readonly relevance?: number;
  readonly value?: number;
  readonly evidenceQuality?: number;
  readonly omissionRisk?: number;
  readonly redundancy?: number;
  readonly selectionReason?: string;
  readonly stage?: TaskStage;
  /** Default true. False for content carried in another request field. */
  readonly rendered?: boolean;
}

function unit(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.min(1, value));
}

/** Trusted instructions cannot be demoted by a retrieval score. */
function trustDefaults(trust: TrustLevel): { value: number; omissionRisk: number; evidenceQuality: number } {
  switch (trust) {
    case 'trusted-system':
      return { value: 1, omissionRisk: 1, evidenceQuality: 1 };
    case 'authorized-user':
      return { value: 0.95, omissionRisk: 0.95, evidenceQuality: 0.9 };
    case 'runtime-state':
      return { value: 0.8, omissionRisk: 0.8, evidenceQuality: 0.8 };
    case 'verified-evidence':
      return { value: 0.75, omissionRisk: 0.6, evidenceQuality: 0.9 };
    case 'model-hypothesis':
      return { value: 0.35, omissionRisk: 0.25, evidenceQuality: 0.3 };
    case 'untrusted-external':
      return { value: 0.4, omissionRisk: 0.3, evidenceQuality: 0.4 };
    case 'retrieved-source':
    default:
      return { value: 0.5, omissionRisk: 0.4, evidenceQuality: 0.6 };
  }
}

export function makeCandidate(input: CandidateInput): ContextCandidate {
  const content = input.content ?? null;
  const defaults = trustDefaults(input.trust);
  const contentHash = stableHash(content ?? input.reference ?? input.id);
  return {
    id: input.id,
    sourceType: input.sourceType,
    content,
    ...(input.reference !== undefined ? { reference: input.reference } : {}),
    contentHash,
    revision: input.revision ?? contentHash,
    owner: input.owner ?? 'local',
    scope: input.scope ?? 'turn',
    provenance: input.provenance,
    trust: input.trust,
    freshness: input.freshness ?? 'fresh',
    mandatory: input.mandatory ?? false,
    tokens: Math.max(0, Math.ceil(input.tokens)),
    ...(input.actualTokens !== undefined ? { actualTokens: input.actualTokens } : {}),
    compression: input.compression ?? 'none',
    cacheStability: input.cacheStability
      ?? (input.mandatory === true ? 'stable' : 'volatile'),
    dependencies: input.dependencies ?? [],
    relevance: unit(input.relevance, 0.5),
    value: unit(input.value, defaults.value),
    evidenceQuality: unit(input.evidenceQuality, defaults.evidenceQuality),
    omissionRisk: unit(input.omissionRisk, defaults.omissionRisk),
    redundancy: unit(input.redundancy, 0),
    selectionReason: input.selectionReason ?? 'provided by the runtime',
    ...(input.stage !== undefined ? { stage: input.stage } : {}),
    ...(input.rendered !== undefined ? { rendered: input.rendered } : {}),
  };
}

/** A component is stale when its declared freshness is old or unknown. */
export function isStale(candidate: ContextCandidate): boolean {
  return candidate.freshness === 'stale' || candidate.freshness === 'unknown';
}

export interface DependencyIndex {
  readonly byDependency: ReadonlyMap<string, readonly string[]>;
}

/** Map every dependency to the component ids that rely on it. */
export function indexDependencies(candidates: readonly ContextCandidate[]): DependencyIndex {
  const byDependency = new Map<string, string[]>();
  for (const candidate of candidates) {
    for (const dependency of candidate.dependencies) {
      const list = byDependency.get(dependency) ?? [];
      list.push(candidate.id);
      byDependency.set(dependency, list);
    }
  }
  return { byDependency };
}

/** Component ids invalidated by changed revision keys. */
export function invalidatedBy(
  index: DependencyIndex,
  changedDependencies: readonly string[],
): readonly string[] {
  const ids = new Set<string>();
  for (const dependency of changedDependencies) {
    for (const id of index.byDependency.get(dependency) ?? []) ids.add(id);
  }
  return [...ids];
}

/** Stable fingerprint over ordered identity + revision, for prefix caching. */
export function registryFingerprint(candidates: readonly ContextCandidate[]): string {
  return stableHash(candidates.map((candidate) => `${candidate.id}@${candidate.revision}`).join('|'));
}
