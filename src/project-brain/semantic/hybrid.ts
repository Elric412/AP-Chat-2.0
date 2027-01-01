/**
 * Retrieval routing and evidence fusion.
 *
 * Structural retrieval is deterministic and cheap, so an exact lookup must not
 * spend embedding resources. Semantic retrieval is for the case where the
 * wording or the location is unknown. A mixed request runs both and fuses the
 * ranked lists with reciprocal-rank fusion: the two scoring systems are not
 * comparable, so only their ranks are combined.
 *
 * Fusion never deletes a deterministic finding. A structural hit and a
 * semantic hit that describe the same line collapse into one evidence item
 * that keeps both routes.
 */

import { tokenizeQuery, type RetrievalHit } from '../retrieval';
import type { RetrievalMode, SemanticEvidence } from './types';

const RRF_K = 60;

const SEMANTIC_TERMS = [
  'concept', 'conceptually', 'behaviour', 'behavior', 'flow', 'trace', 'lifecycle', 'architecture',
  'similar', 'related', 'rationale', 'design', 'why', 'how', 'where', 'which', 'inheritance',
  'inherit', 'permission', 'permissions', 'policy', 'compare', 'across', 'implemented', 'implementation',
  'responsible', 'handles', 'affects', 'depends', 'dependencies', 'bug', 'error', 'reasoning',
];

const EXACT_PATTERNS: readonly RegExp[] = [
  /`[^`]+`/,
  /"[^"]+"/,
  /'[^']+'/,
  /\b[A-Za-z_$][A-Za-z0-9_$]*\(/,
  /\b[A-Za-z_$][A-Za-z0-9_$]*\.[A-Za-z_$][A-Za-z0-9_$]*\b/,
  /\b[A-Za-z_$][A-Za-z0-9_$]*\.[a-z]{2,4}\b/,
  /\//,
  /[*+?[\]{}\\^$|]/,
];

export interface QueryPlan {
  mode: RetrievalMode;
  /** Exact anchors that are safe to use as supplemental lexical routes. */
  anchors: string[];
  semanticQuery: string;
  reasons: string[];
}

export function planQuery(query: string): QueryPlan {
  const raw = query.trim();
  const reasons: string[] = [];
  const anchors = exactAnchors(raw);
  const tokens = tokenizeQuery(raw);
  const lower = raw.toLowerCase();
  const exactSignal =
    anchors.length > 0 ||
    (/^(grep|rg|find|search)\b/i.test(raw) && /\b(exact|literal|occurrence|occurrences)\b/i.test(lower)) ||
    /\bexact(ly)?\b/i.test(lower);
  const tokenSet = new Set(tokens);
  const semanticSignal =
    tokens.length >= 4 ||
    raw.split(/\s+/).length >= 6 ||
    SEMANTIC_TERMS.some((term) => tokenSet.has(term));
  if (exactSignal && semanticSignal) {
    reasons.push('the request names exact anchors and also describes a concept');
    return { mode: 'mixed', anchors, semanticQuery: stripAnchors(raw, anchors), reasons };
  }
  if (exactSignal) {
    reasons.push('the request names an exact identifier, path, quotation or pattern');
    return { mode: 'exact', anchors, semanticQuery: raw, reasons };
  }
  reasons.push('the wording or the location is unknown; semantic discovery is the better first route');
  return { mode: 'semantic', anchors, semanticQuery: raw, reasons };
}

/** Anchors are identifiers, quoted strings and paths, never guessed keywords. */
export function exactAnchors(query: string): string[] {
  const found = new Set<string>();
  const quoted = /[`"']([^`"']{2,120})[`"']/g;
  let match: RegExpExecArray | null;
  while ((match = quoted.exec(query)) !== null) found.add(match[1].trim());
  for (const token of query.split(/[^A-Za-z0-9_$./-]+/)) {
    if (token.length < 3) continue;
    if (/^[A-Za-z_$][A-Za-z0-9_$]*(\.[A-Za-z_$][A-Za-z0-9_$]*)+$/.test(token) && !EXACT_PATTERNS[5].test(token)) {
      found.add(token);
      continue;
    }
    if (/[a-z][A-Z]|[A-Z]{2,}[a-z]|_/.test(token)) found.add(token);
  }
  return [...found].slice(0, 8);
}

function stripAnchors(query: string, anchors: readonly string[]): string {
  let rest = query;
  for (const anchor of anchors) {
    rest = rest.split(anchor).join(' ');
  }
  const cleaned = rest.replace(/\s+/g, ' ').trim();
  return cleaned.length >= 4 ? cleaned : query;
}

export interface FusedEvidence {
  path: string;
  line: number | null;
  /** Start of the cited item, before the matched line is narrowed. */
  startLine: number | null;
  endLine: number | null;
  name: string;
  kind: 'symbol' | 'file' | 'path' | 'entity';
  rrf: number;
  structuralScore: number | null;
  semanticScore: number | null;
  routes: Array<'structural' | 'semantic'>;
  reason: string;
  symbolId?: string;
  excerpt: string | null;
  matchedBy: string | null;
  freshness: 'fresh' | 'possibly_stale';
}

function structuralSort(hits: readonly RetrievalHit[]): RetrievalHit[] {
  return [...hits].sort((a, b) => b.score - a.score || a.path.localeCompare(b.path) || (a.line ?? 0) - (b.line ?? 0));
}

export function fuseEvidence(input: {
  structural?: readonly RetrievalHit[];
  semantic?: readonly SemanticEvidence[];
  limit?: number;
}): FusedEvidence[] {
  const limit = input.limit ?? 20;
  const items = new Map<string, FusedEvidence>();
  const touch = (key: string, base: FusedEvidence): FusedEvidence => {
    const existing = items.get(key);
    if (!existing) {
      items.set(key, base);
      return base;
    }
    existing.rrf += base.rrf;
    if (base.structuralScore !== null) existing.structuralScore = Math.max(existing.structuralScore ?? 0, base.structuralScore);
    if (base.semanticScore !== null) existing.semanticScore = Math.max(existing.semanticScore ?? 0, base.semanticScore);
    for (const route of base.routes) if (!existing.routes.includes(route)) existing.routes.push(route);
    if (!existing.excerpt && base.excerpt) existing.excerpt = base.excerpt;
    if (base.startLine !== null) existing.startLine = Math.min(existing.startLine ?? base.startLine, base.startLine);
    if (base.endLine !== null) existing.endLine = Math.max(existing.endLine ?? base.endLine, base.endLine);
    if (base.freshness === 'possibly_stale') existing.freshness = 'possibly_stale';
    if (existing.reason !== base.reason) existing.reason = `${existing.reason}; ${base.reason}`;
    return existing;
  };

  structuralSort(input.structural ?? []).forEach((hit, index) => {
    const key = `${hit.path}|${hit.line ?? 0}`;
    touch(key, {
      path: hit.path,
      line: hit.line,
      startLine: hit.line,
      endLine: hit.line,
      name: hit.name,
      kind: hit.kind,
      rrf: 1 / (RRF_K + index + 1),
      structuralScore: hit.score,
      semanticScore: null,
      routes: ['structural'],
      reason: hit.reason,
      ...(hit.symbolId ? { symbolId: hit.symbolId } : {}),
      excerpt: null,
      matchedBy: null,
      freshness: 'fresh',
    });
  });

  for (const hit of input.semantic ?? []) {
    const key = `${hit.path}|${hit.matchedStartLine ?? hit.startLine}`;
    const name = hit.symbol ?? hit.path.split('/').pop() ?? hit.path;
    touch(key, {
      path: hit.path,
      line: hit.matchedStartLine ?? hit.startLine,
      startLine: hit.startLine,
      endLine: hit.endLine,
      name,
      kind: 'entity',
      rrf: 1 / (RRF_K + hit.rank),
      structuralScore: null,
      semanticScore: hit.score,
      routes: ['semantic'],
      reason: `semantic ${hit.matchedBy}`,
      excerpt: hit.excerpt,
      matchedBy: hit.matchedBy,
      freshness: hit.freshness,
    });
  }

  // A file-level structural hit and a line-level semantic hit for the same
  // file describe one item. Fold the file-level record into the strongest
  // line-level record so the evidence carries a range and an excerpt.
  for (const fileEntry of [...items.values()].filter((entry) => entry.line === null)) {
    const lineEntries = [...items.values()]
      .filter((entry) => entry.line !== null && entry.path === fileEntry.path)
      .sort((a, b) => b.rrf - a.rrf);
    if (lineEntries.length === 0) continue;
    const target = lineEntries[0];
    target.rrf += fileEntry.rrf;
    if (fileEntry.structuralScore !== null) target.structuralScore = Math.max(target.structuralScore ?? 0, fileEntry.structuralScore);
    for (const route of fileEntry.routes) if (!target.routes.includes(route)) target.routes.push(route);
    if (target.reason !== fileEntry.reason) target.reason = `${fileEntry.reason}; ${target.reason}`;
    items.delete(`${fileEntry.path}|0`);
  }

  return [...items.values()]
    .sort((a, b) => b.rrf - a.rrf || Number(b.structuralScore ?? 0) - Number(a.structuralScore ?? 0) || a.path.localeCompare(b.path))
    .slice(0, limit);
}
