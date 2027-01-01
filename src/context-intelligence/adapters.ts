/**
 * Retrieval adapters for the sources AP-Chat already owns.
 *
 * Each adapter is a thin, injected read port. It never authorizes access: the
 * memory service, Project Brain service, skill library and design resolver run
 * their own consent and ownership checks before returning anything.
 *
 * Adapters return evidence plus provenance. They do not return instructions:
 * a retrieved skill body or document stays reference data.
 */

import type { ContextCandidate, ContextSourceType, Freshness, TrustLevel } from './types';
import type { RetrievedItem as RetrievedItemType, RetrievalNeed, RetrievalSource, RetrievalStrategy } from './retrieval';
import { makeCandidate } from './registry';
import { progressiveRetrieve, selectDiverse, type RankedEvidence } from './retrieval';

function proseTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export interface MemoryRecallPort {
  recall(input: { text: string; budgetChars: number }): Promise<{ block: string; tokens: number } | null>;
}

/**
 * Palimpsest memory as one bounded block. The block is already curated and
 * budgeted by the memory service; re-parsing it into claims would duplicate
 * that policy and could surface items the service filtered out.
 */
export function palimpsestRetrievalSource(
  port: MemoryRecallPort,
  options: { budgetChars?: number; owner?: string; scope?: string } = {},
): RetrievalSource {
  const budgetChars = options.budgetChars ?? 1_600;
  return {
    id: 'palimpsest',
    strategy: 'memory',
    depth: 2,
    search: async (need: RetrievalNeed): Promise<readonly RetrievedItemType[]> => {
      const recalled = await port.recall({ text: need.text, budgetChars }).catch(() => null);
      if (!recalled || !recalled.block.trim()) return [];
      return [{
        id: `memory:${options.scope ?? 'personal'}`,
        sourceType: 'memory',
        content: recalled.block,
        provenance: `palimpsest:${options.scope ?? 'personal'}`,
        trust: 'retrieved-source',
        revision: String(recalled.block.length),
        tokens: recalled.tokens > 0 ? recalled.tokens : proseTokens(recalled.block),
        relevance: 0.8,
        evidenceQuality: 0.65,
        freshness: 0.8,
        strategy: 'memory',
        query: need.text,
        dependencies: [`memory:${options.scope ?? 'personal'}`],
      }];
    },
  };
}

export interface ProjectBrainHit {
  readonly path: string;
  readonly line: number | null;
  readonly name: string;
  readonly score: number;
  readonly reason: string;
  readonly symbolId?: string;
}

/** A read port over one indexed project; the service checks ownership. */
export interface ProjectBrainPort {
  search(query: string, limit: number): Promise<readonly ProjectBrainHit[]>;
}

/**
 * Project Brain hits are references, not file bodies. The model can open the
 * exact path and line instead of carrying a paraphrase of the source.
 */
export function projectBrainRetrievalSource(
  port: ProjectBrainPort,
  options: { projectId: string; revision?: string } = { projectId: 'default' },
): RetrievalSource {
  return {
    id: 'project-brain',
    strategy: 'graph',
    depth: 3,
    search: async (need: RetrievalNeed): Promise<readonly RetrievedItemType[]> => {
      const hits = await port.search(need.text, need.limit ?? 8).catch(() => []);
      return hits.slice(0, need.limit ?? 8).map((hit, index) => {
        const location = hit.line === null ? hit.path : `${hit.path}:${hit.line}`;
        const body = [
          `- ${location} — ${hit.name}`,
          `  match: ${hit.reason}; score ${hit.score.toFixed(1)}`,
          ...(hit.symbolId ? [`  symbol: ${hit.symbolId}`] : []),
        ].join('\n');
        return {
          id: `project-brain:${options.projectId}:${location}:${hit.symbolId ?? index}`,
          sourceType: 'project-brain' as ContextSourceType,
          content: body,
          provenance: `project-brain:${options.projectId}`,
          trust: 'verified-evidence' as TrustLevel,
          revision: options.revision ?? 'index',
          tokens: proseTokens(body),
          relevance: Math.min(1, 0.5 + hit.score / 12),
          evidenceQuality: 0.85,
          freshness: 1,
          strategy: 'graph' as RetrievalStrategy,
          query: need.text,
          dependencies: [`project-brain:${options.projectId}:${options.revision ?? 'index'}`, `file:${hit.path}`],
        };
      });
    },
  };
}

export interface SkillCandidateItem {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly instructions: string;
  readonly hash?: string;
  readonly category?: string;
}

function scoreSkill(skill: SkillCandidateItem, need: RetrievalNeed): number {
  const haystack = `${skill.name} ${skill.description} ${skill.category ?? ''}`.toLowerCase();
  const tokens = need.text.toLowerCase().split(/[^a-z0-9_]+/).filter((token) => token.length > 2);
  if (tokens.length === 0) return 0;
  let hits = 0;
  for (const token of tokens) if (haystack.includes(token)) hits += 1;
  return hits / tokens.length;
}

/**
 * Skill metadata is cheap; the body is loaded only when the skill actually
 * matches. An explicitly requested skill is selected by the caller before this
 * source runs, so this source never decides authorization.
 */
export function skillRetrievalSource(
  skills: readonly SkillCandidateItem[],
  options: { maxBodyChars?: number; explicitIds?: readonly string[] } = {},
): RetrievalSource {
  const maxBodyChars = options.maxBodyChars ?? 1_200;
  return {
    id: 'skills',
    strategy: 'skill',
    depth: 1,
    search: async (need: RetrievalNeed): Promise<readonly RetrievedItemType[]> => {
      const ranked = skills
        .map((skill) => ({
          skill,
          score: options.explicitIds?.includes(skill.id) ? 1 : Math.max(0.4, scoreSkill(skill, need)),
        }))
        .filter((entry) => entry.score > 0)
        .sort((a, b) => b.score - a.score || a.skill.name.localeCompare(b.skill.name))
        .slice(0, 3);
      return ranked.map(({ skill, score }) => {
        const body = skill.instructions.slice(0, maxBodyChars);
        const content = [
          `## Skill: ${skill.name}`,
          skill.description,
          body ? `\n${body}` : '\nBody not loaded; call load_skill when the task needs its procedure.',
        ].join('\n');
        return {
          id: `skill:${skill.id}`,
          sourceType: 'skill' as ContextSourceType,
          content,
          provenance: `skill:${skill.id}`,
          trust: 'retrieved-source' as TrustLevel,
          revision: skill.hash ?? String(skill.instructions.length),
          tokens: proseTokens(content),
          relevance: score,
          evidenceQuality: 0.7,
          freshness: 1,
          strategy: 'skill' as RetrievalStrategy,
          query: need.text,
          dependencies: [`skill:${skill.id}:${skill.hash ?? 'nohash'}`],
        };
      });
    },
  };
}

export interface DesignCandidateItem {
  readonly id: string;
  readonly name: string;
  readonly intent: string;
  readonly block: string;
  readonly contentHash: string;
  readonly tokenEstimate: number;
}

/** Design guidance selected once by the parent task; never re-branded per child. */
export function designRetrievalSource(designs: readonly DesignCandidateItem[]): RetrievalSource {
  return {
    id: 'design-systems',
    strategy: 'design',
    depth: 1,
    search: async (need: RetrievalNeed): Promise<readonly RetrievedItemType[]> => {
      return designs.slice(0, 2).map((design) => ({
        id: `design:${design.id}`,
        sourceType: 'design-system' as ContextSourceType,
        content: design.block,
        provenance: `design-system:${design.id}`,
        trust: 'retrieved-source' as TrustLevel,
        revision: design.contentHash,
        tokens: design.tokenEstimate > 0 ? design.tokenEstimate : proseTokens(design.block),
        relevance: 0.75,
        evidenceQuality: 0.8,
        freshness: 1,
        strategy: 'design' as RetrievalStrategy,
        query: need.text,
        dependencies: [`design:${design.id}:${design.contentHash}`],
      }));
    },
  };
}

export interface CollectedContext {
  readonly candidates: readonly ContextCandidate[];
  readonly provenance: readonly {
    readonly candidateId: string;
    readonly strategy: string;
    readonly query: string;
    readonly score: number;
    readonly signals: Readonly<Record<string, number>>;
  }[];
  readonly strategiesRun: readonly string[];
  readonly strategiesSkipped: readonly { readonly id: string; readonly reason: string }[];
}

function freshnessOf(value: number): Freshness {
  if (value >= 0.9) return 'fresh';
  if (value >= 0.6) return 'aging';
  return 'stale';
}

/** Convert ranked evidence into typed candidates the allocator can judge. */
export function evidenceToCandidates(
  ranked: readonly RankedEvidence[],
  options: { limit?: number; stage?: ContextCandidate['stage']; owner?: string; scope?: string } = {},
): ContextCandidate[] {
  return ranked.slice(0, options.limit ?? 8).map((entry) => makeCandidate({
    id: entry.item.id,
    sourceType: entry.item.sourceType,
    content: entry.item.content,
    reference: entry.item.provenance,
    revision: entry.item.revision,
    owner: options.owner ?? 'local',
    scope: options.scope ?? 'turn',
    provenance: entry.item.provenance,
    trust: entry.item.trust,
    freshness: freshnessOf(entry.item.freshness),
    mandatory: false,
    tokens: entry.item.tokens,
    compression: entry.item.sourceType === 'skill' ? 'skill-section'
      : entry.item.sourceType === 'research-evidence' || entry.item.sourceType === 'tool-result' ? 'document'
        : 'none',
    cacheStability: 'volatile',
    dependencies: entry.item.dependencies ?? [],
    relevance: entry.item.relevance,
    evidenceQuality: entry.item.evidenceQuality,
    omissionRisk: 0.5,
    redundancy: 0,
    selectionReason: `retrieved by ${entry.item.strategy}: ${entry.reasons.join(', ') || 'ranked evidence'}`,
    ...(options.stage ? { stage: options.stage } : {}),
  }));
}

/**
 * One progressive retrieval call across all supplied sources, with diversity
 * and a bounded package. Cheap sources run first; a deeper source is skipped
 * when the cheap ones already produced enough evidence.
 */
export async function collectContext(input: {
  readonly sources: readonly RetrievalSource[];
  readonly need: RetrievalNeed;
  readonly limit?: number;
  readonly stage?: ContextCandidate['stage'];
  readonly owner?: string;
  readonly scope?: string;
}): Promise<CollectedContext> {
  const result = await progressiveRetrieve({
    sources: input.sources,
    need: input.need,
    sufficientCount: Math.min(4, input.limit ?? 6),
  });
  const diverse = selectDiverse(result.ranked, input.limit ?? 6);
  return {
    candidates: evidenceToCandidates(diverse, {
      limit: input.limit ?? 6,
      ...(input.stage ? { stage: input.stage } : {}),
      ...(input.owner ? { owner: input.owner } : {}),
      ...(input.scope ? { scope: input.scope } : {}),
    }),
    provenance: diverse.map((entry) => ({
      candidateId: entry.item.id,
      strategy: entry.item.strategy,
      query: entry.item.query,
      score: entry.fusedScore,
      signals: entry.signals,
    })),
    strategiesRun: result.strategiesRun,
    strategiesSkipped: result.strategiesSkipped,
  };
}
