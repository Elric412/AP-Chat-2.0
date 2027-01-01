/**
 * Hybrid project retrieval.
 *
 * Six deterministic retrievers are combined; embeddings are not required for
 * any of them:
 *
 *   symbol-exact    a declaration with that name
 *   symbol-prefix   a declaration whose name starts with the term
 *   path            a path that contains the term
 *   lexical         the bounded term index (identifiers per file)
 *   dependency      files reachable from a seed through imports
 *   tests / docs    the tested_by and documents edges
 *
 * Every result carries why it matched. That is what lets the context package
 * cite a file and a line range instead of asserting a fact with no evidence.
 */

import { architectureOf, findDefinitions, indexGraph, importersOf, testsFor, type ArchitectureReport, type GraphIndex } from './graph';
import type { ContextPackage, ImpactReport, IndexSnapshot, SymbolRecord } from './types';

export interface RetrievalHit {
  kind: 'symbol' | 'file' | 'path';
  path: string;
  line: number | null;
  name: string;
  score: number;
  reason: string;
  symbolId?: string;
}

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'where', 'which', 'what', 'how',
  'does', 'implement', 'implemented', 'find', 'show', 'code', 'file', 'files', 'project', 'add',
  'change', 'update', 'fix', 'make', 'need', 'want', 'use', 'using', 'about', 'should', 'would',
]);

export function tokenizeQuery(query: string): string[] {
  return [...new Set(
    query
      .toLowerCase()
      .split(/[^a-z0-9_$]+/)
      .filter((token) => token.length >= 3 && !STOPWORDS.has(token)),
  )];
}

export function search(snapshot: IndexSnapshot, query: string, limit = 20): RetrievalHit[] {
  const graph = indexGraph(snapshot);
  const tokens = tokenizeQuery(query);
  const hits = new Map<string, RetrievalHit>();
  const add = (hit: RetrievalHit): void => {
    const key = `${hit.kind}|${hit.path}|${hit.symbolId ?? ''}`;
    const existing = hits.get(key);
    if (!existing || existing.score < hit.score) hits.set(key, hit);
  };

  const raw = query.trim();
  if (!raw) return [];

  for (const token of tokens.length > 0 ? tokens : [raw.toLowerCase()]) {
    for (const symbol of findDefinitions(graph, token, 10)) {
      add({
        kind: 'symbol',
        path: symbol.file,
        line: symbol.startLine,
        name: symbol.container ? `${symbol.container}.${symbol.name}` : symbol.name,
        score: symbol.name.toLowerCase() === token ? 10 : 6,
        reason: symbol.name.toLowerCase() === token ? 'exact symbol name' : 'symbol name prefix',
        symbolId: symbol.id,
      });
    }
    for (const file of snapshot.files) {
      if (file.path.toLowerCase().includes(token)) {
        add({
          kind: 'path',
          path: file.path,
          line: null,
          name: file.path.split('/').pop() ?? file.path,
          score: 5,
          reason: 'path contains the term',
        });
      }
      if (file.terms.includes(token)) {
        add({
          kind: 'file',
          path: file.path,
          line: null,
          name: file.path,
          score: file.kind === 'test' ? 1.5 : 2,
          reason: 'identifier appears in the file',
        });
      }
    }
  }

  return [...hits.values()]
    .sort((a, b) => b.score - a.score || a.path.localeCompare(b.path) || (a.line ?? 0) - (b.line ?? 0))
    .slice(0, limit);
}

export interface ContextOptions {
  maxFiles?: number;
  maxSymbols?: number;
  maxExcerptChars?: number;
  /** Optional reader so excerpts contain real source, not assumptions. */
  readFile?: (path: string) => Promise<string | null>;
}

/**
 * Build a compact, evidence-bearing context package.
 *
 * The package never dumps a repository: it selects a handful of files, expands
 * one hop of imports from the strongest hit, adds the symbols that matched and
 * the tests that cover them, and reads only the line ranges it cites.
 */
export async function buildContextPackage(
  snapshot: IndexSnapshot,
  query: string,
  options: ContextOptions = {},
): Promise<ContextPackage> {
  const maxFiles = options.maxFiles ?? 8;
  const maxSymbols = options.maxSymbols ?? 15;
  const maxChars = options.maxExcerptChars ?? 12_000;
  const graph = indexGraph(snapshot);
  const hits = search(snapshot, query, 30);
  const notes: string[] = [];

  const fileScores = new Map<string, { score: number; reason: string }>();
  const bump = (path: string, score: number, reason: string): void => {
    const existing = fileScores.get(path);
    if (!existing || existing.score < score) fileScores.set(path, { score, reason });
  };
  for (const hit of hits) bump(hit.path, hit.score, hit.reason);

  // One dependency hop from the best file hit: a caller usually needs the
  // imported contract as much as the file it named.
  const seeds = [...fileScores.entries()].sort((a, b) => b[1].score - a[1].score).slice(0, 3).map(([path]) => path);
  for (const seed of seeds) {
    for (const edge of graph.outgoing.get(seed) ?? []) {
      if (edge.kind !== 'imports') continue;
      bump(edge.to, 3, `imported by ${seed}`);
    }
    for (const importer of importersOf(graph, seed)) bump(importer, 2.5, `imports ${seed}`);
  }

  const selectedFiles = [...fileScores.entries()]
    .sort((a, b) => b[1].score - a[1].score || a[0].localeCompare(b[0]))
    .slice(0, maxFiles);

  const selectedFileSet = new Set(selectedFiles.map(([path]) => path));
  const symbols: ContextPackage['symbols'] = [];
  for (const hit of hits) {
    if (!hit.symbolId) continue;
    const symbol = graph.symbolsById.get(hit.symbolId);
    if (!symbol) continue;
    if (symbols.some((entry) => entry.id === symbol.id)) continue;
    symbols.push({
      id: symbol.id,
      file: symbol.file,
      name: symbol.container ? `${symbol.container}.${symbol.name}` : symbol.name,
      kind: symbol.kind,
      lines: [symbol.startLine, symbol.endLine],
      reason: hit.reason,
    });
    selectedFileSet.add(symbol.file);
  }
  // Declarations in the selected files are useful even without a name match.
  for (const path of selectedFileSet) {
    for (const symbol of (graph.symbolsByFile.get(path) ?? []).filter((entry) => entry.exported).slice(0, 4)) {
      if (symbols.some((entry) => entry.id === symbol.id)) continue;
      if (symbols.length >= maxSymbols) break;
      symbols.push({
        id: symbol.id,
        file: symbol.file,
        name: symbol.container ? `${symbol.container}.${symbol.name}` : symbol.name,
        kind: symbol.kind,
        lines: [symbol.startLine, symbol.endLine],
        reason: 'exported declaration in a selected file',
      });
    }
  }

  const relationships: ContextPackage['relationships'] = [];
  const relevant = new Set([...selectedFileSet, ...symbols.map((symbol) => symbol.id)]);
  for (const edge of snapshot.edges) {
    if (!relevant.has(edge.from) && !relevant.has(edge.to)) continue;
    if (edge.kind === 'defines') continue;
    if (relationships.length >= 40) break;
    relationships.push({ from: edge.from, to: edge.to, kind: edge.kind, confidence: edge.confidence, provenance: edge.provenance });
  }

  const tests: ContextPackage['tests'] = [];
  for (const path of selectedFileSet) {
    for (const test of testsFor(graph, path)) {
      if (tests.some((entry) => entry.path === test.path && entry.covers === path)) continue;
      tests.push({ path: test.path, covers: path, confidence: test.confidence });
    }
  }

  const excerpts: ContextPackage['excerpts'] = [];
  let usedChars = 0;
  let truncated = false;
  for (const path of selectedFileSet) {
    if (!options.readFile) {
      notes.push('excerpts were not read because no file reader was supplied');
      break;
    }
    const content = await options.readFile(path).catch(() => null);
    if (content === null) continue;
    const lines = content.split(/\r?\n/);
    const ranges = excerptRangesFor(path, symbols, lines.length);
    for (const range of ranges) {
      const text = lines.slice(range.start - 1, range.end).join('\n');
      if (usedChars + text.length > maxChars) {
        truncated = true;
        break;
      }
      usedChars += text.length;
      excerpts.push({ path, startLine: range.start, endLine: range.end, text, reason: range.reason });
    }
    if (truncated) break;
  }

  const confidence: ContextPackage['confidence'] =
    hits.some((hit) => hit.kind === 'symbol') && !snapshot.summary.stale
      ? 'high'
      : hits.length > 0
        ? 'medium'
        : 'low';
  if (snapshot.summary.stale) notes.push('the index is stale; read files again before relying on exact line numbers');
  if (symbols.length === 0) notes.push('no symbol matched the query; results are file-level only');

  return {
    project: { id: snapshot.projectId, name: snapshot.projectId },
    revision: {
      indexRevisionId: snapshot.revisionId,
      sourceRevision: snapshot.sourceRevision,
      stale: snapshot.summary.stale,
      indexedAt: snapshot.summary.indexedAt,
    },
    files: selectedFiles.map(([path, entry]) => ({
      path,
      kind: snapshot.files.find((file) => file.path === path)?.kind ?? 'other',
      language: snapshot.files.find((file) => file.path === path)?.language ?? 'unknown',
      score: Number(entry.score.toFixed(2)),
      reason: entry.reason,
    })),
    symbols,
    relationships,
    tests,
    excerpts,
    truncated,
    confidence,
    notes,
  };
}

function excerptRangesFor(
  path: string,
  symbols: ContextPackage['symbols'],
  lineCount: number,
): Array<{ start: number; end: number; reason: string }> {
  const ranges: Array<{ start: number; end: number; reason: string }> = [];
  for (const symbol of symbols.filter((entry) => entry.file === path).slice(0, 3)) {
    const start = Math.max(1, symbol.lines[0] - 2);
    const end = Math.min(lineCount, Math.max(symbol.lines[1], symbol.lines[0]) + 1);
    ranges.push({ start, end, reason: `declaration ${symbol.name}` });
  }
  if (ranges.length === 0) {
    ranges.push({ start: 1, end: Math.min(lineCount, 40), reason: 'module header' });
  }
  return ranges;
}

/**
 * Evidence-backed impact analysis.
 *
 * The report says what the index can prove and names its blind spot: without a
 * semantic indexer, a reference that happens outside an importing file is not
 * visible, so "no dependents" never means "safe to change".
 */
export function impactAnalysis(snapshot: IndexSnapshot, target: { kind: 'file' | 'symbol'; ref: string }): ImpactReport {
  const graph = indexGraph(snapshot);
  let file = target.ref;
  let symbol: SymbolRecord | null = null;
  if (target.kind === 'symbol') {
    symbol = graph.symbolsById.get(target.ref) ?? findDefinitions(graph, target.ref, 1)[0] ?? null;
    if (symbol) file = symbol.file;
  }
  const directDependents: ImpactReport['directDependents'] = importersOf(graph, file).map((path) => {
    const edge = (graph.outgoing.get(path) ?? []).find((candidate) => candidate.kind === 'imports' && candidate.to === file);
    return { path, via: 'imports' as const, confidence: edge?.confidence ?? 0.9 };
  });

  const referencingSymbols: ImpactReport['referencingSymbols'] = [];
  if (symbol) {
    for (const edge of graph.incoming.get(symbol.id) ?? []) {
      if (edge.kind !== 'references') continue;
      const importerSymbols = graph.symbolsByFile.get(edge.from) ?? [];
      const best = importerSymbols.find((entry) => entry.startLine > 0) ?? null;
      referencingSymbols.push({
        id: best?.id ?? edge.from,
        file: edge.from,
        name: best?.name ?? edge.from,
        confidence: edge.confidence,
      });
    }
  }

  const relatedTests = testsFor(graph, file).map((test) => ({
    path: test.path,
    confidence: test.confidence,
    reason: `imports ${file}`,
  }));
  for (const dependent of directDependents) {
    for (const test of testsFor(graph, dependent.path)) {
      if (relatedTests.some((entry) => entry.path === test.path)) continue;
      relatedTests.push({ path: test.path, confidence: test.confidence * 0.8, reason: `imports ${dependent.path}, which imports ${file}` });
    }
  }

  const publicInterfaces = (graph.symbolsByFile.get(file) ?? [])
    .filter((entry) => entry.exported)
    .map((entry) => ({ id: entry.id, name: entry.name, kind: entry.kind, file: entry.file }));

  const transitivelyAffected: ImpactReport['transitivelyAffected'] = [];
  const visited = new Set([file]);
  let frontier = [file];
  for (let depth = 1; depth <= 3 && frontier.length > 0; depth += 1) {
    const next: string[] = [];
    for (const current of frontier) {
      for (const importer of importersOf(graph, current)) {
        if (visited.has(importer)) continue;
        visited.add(importer);
        next.push(importer);
        transitivelyAffected.push({ path: importer, depth });
      }
    }
    frontier = next;
  }

  const coverage = {
    semanticIndex: false,
    note: 'References are discovered by parsing imports and scanning identifiers inside importing files. Dynamic imports, reflection and cross-package callers are not visible; absence of a dependent is not proof of safety.',
  };
  const confidence: ImpactReport['confidence'] =
    directDependents.length > 0 && snapshot.edges.some((edge) => edge.kind === 'imports')
      ? 'medium'
      : 'low';
  return {
    target: { kind: target.kind, ref: symbol?.id ?? file },
    directDependents,
    referencingSymbols,
    relatedTests,
    publicInterfaces,
    transitivelyAffected,
    coverage,
    confidence,
  };
}

export function architectureSummary(snapshot: IndexSnapshot): ArchitectureReport {
  return architectureOf(snapshot);
}

export type { GraphIndex };
