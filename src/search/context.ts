/**
 * Evidence and context assembly.
 *
 * Excerpts are read from current source files and verified against the indexed
 * content hash. When verification is unavailable or the file changed, the
 * excerpt is marked stale instead of being presented as current evidence.
 */

import type { ContextExcerpt, ContextPackage, RankedResult, SymbolRecord } from './types';
import { WorkspaceRoot } from './workspace';
import { readContainedFileCached } from './traversal';
import { contentHashOfBuffer } from './file-cache';
import type { LoadedGeneration } from './index-lifecycle';
import type { GraphIndex } from './graph';

export interface AssembleContextInput {
  root: WorkspaceRoot;
  loaded: LoadedGeneration;
  query: string;
  results: readonly RankedResult[];
  terms: readonly string[];
  maxFiles?: number;
  maxChars?: number;
}

function overlapRatio(aStart: number, aEnd: number, bStart: number, bEnd: number): number {
  const start = Math.max(aStart, bStart);
    const end = Math.min(aEnd, bEnd);
  if (end < start) return 0;
  const overlap = end - start + 1;
  const smaller = Math.min(aEnd - aStart + 1, bEnd - bStart + 1);
  return smaller > 0 ? overlap / smaller : 0;
}

function findTermWindow(lines: readonly string[], terms: readonly string[]): { start: number; end: number } {
  for (let index = 0; index < lines.length; index += 1) {
    const line = (lines[index] ?? '').toLowerCase();
    if (terms.some((term) => term.length >= 2 && line.includes(term))) {
      return { start: Math.max(1, index + 1 - 12), end: Math.min(lines.length, index + 1 + 30) };
    }
  }
  return { start: 1, end: Math.min(lines.length, 40) };
}

export async function assembleContext(input: AssembleContextInput): Promise<ContextPackage> {
  const maxFiles = Math.max(1, Math.min(20, input.maxFiles ?? 6));
  const maxChars = Math.max(400, Math.min(60_000, input.maxChars ?? 12_000));
  const excerpts: ContextExcerpt[] = [];
  const notes: string[] = [];
  const selectedPaths = new Set<string>();
  const selectedSymbolIds = new Set<string>();
  let usedChars = 0;
  let truncated = false;
  let anyStale = false;

  for (const result of input.results) {
    if (selectedPaths.size >= maxFiles) {
      truncated = true;
      break;
    }
    if (result.symbolId) selectedSymbolIds.add(result.symbolId);
    if (selectedPaths.size >= maxFiles && !selectedPaths.has(result.path)) {
      truncated = true;
      continue;
    }
    selectedPaths.add(result.path);

    const read = await readContainedFileCached(input.root, result.path);
    if ('error' in read) {
      notes.push(`${result.path}: ${read.error.message}`);
      continue;
    }
    const content = read.buffer.toString('utf8');
    const actualHash = contentHashOfBuffer(read.buffer);
    const indexed = input.loaded.fileByPath.get(result.path);
    const verified = indexed !== undefined && indexed.contentHash === actualHash;
    if (!verified) anyStale = true;

    const lines = content.split(/\r?\n/);
    const totalLines = lines.length;
    let start = 1;
    let end = Math.min(totalLines, 40);
    if (result.lineStart >= 1 && result.lineEnd >= result.lineStart && result.lineEnd - result.lineStart < 160) {
      start = Math.max(1, result.lineStart - 2);
      end = Math.min(totalLines, result.lineEnd + 2);
    } else {
      const window = findTermWindow(lines, input.terms);
      start = window.start;
      end = window.end;
    }
    const already = excerpts.some((excerpt) => excerpt.path === result.path && overlapRatio(excerpt.startLine, excerpt.endLine, start, end) > 0.5);
    if (already) continue;

    let text = lines.slice(start - 1, end).join('\n');
    if (usedChars + text.length > maxChars) {
      const remaining = maxChars - usedChars;
      if (remaining < 120) {
        truncated = true;
        break;
      }
      text = `${text.slice(0, remaining)}…`;
      truncated = true;
    }
    usedChars += text.length;
    excerpts.push({
      path: result.path,
      startLine: start,
      endLine: end,
      text,
      contentHash: actualHash,
      verified,
      stale: !verified,
      revision: indexed ? input.loaded.snapshot.manifest.sourceRevision : null,
      reason: verified ? result.reason : `${result.reason} (source changed since indexing)`,
      symbolId: result.symbolId,
    });
    if (truncated) break;
  }

  if (anyStale) {
    notes.push('some excerpts differ from the indexed revision; they are marked stale and must not be treated as indexed evidence');
  }

  const graph: GraphIndex = input.loaded.graph;
  const relatedSymbols: SymbolRecord[] = [];
  const seenSymbols = new Set<string>();
  for (const path of selectedPaths) {
    const file = input.loaded.fileByPath.get(path);
    if (!file) continue;
    for (const symbol of graph.symbolsByFile.get(file.fileId) ?? []) {
      if (seenSymbols.has(symbol.symbolId)) continue;
      if (relatedSymbols.length >= 12) break;
      seenSymbols.add(symbol.symbolId);
      relatedSymbols.push(symbol);
    }
  }

  const relationships = input.loaded.snapshot.relationships
    .filter((edge) => {
      if (edge.relationshipType === 'defines') return false;
      if (selectedSymbolIds.has(edge.sourceId) || selectedSymbolIds.has(edge.targetId)) return true;
      for (const path of selectedPaths) {
        const file = input.loaded.fileByPath.get(path);
        if (file && (edge.sourceFileId === file.fileId || edge.sourceId === file.fileId || edge.targetId === file.fileId)) return true;
      }
      return false;
    })
    .slice(0, 40);

  const relatedTests = new Set<string>();
  for (const path of selectedPaths) {
    const file = input.loaded.fileByPath.get(path);
    if (!file) continue;
    for (const edge of graph.incoming.get(file.fileId) ?? []) {
      if (edge.relationshipType !== 'tested_by') continue;
      const testPath = graph.filePaths.get(edge.targetId);
      if (testPath) relatedTests.add(testPath);
    }
  }

  return {
    query: input.query,
    results: [...input.results],
    excerpts,
    relatedSymbols,
    relationships,
    relatedTests: [...relatedTests],
    truncated,
    tokenEstimate: Math.ceil(usedChars / 4),
    notes,
    abstained: input.results.length === 0,
    abstentionReason: input.results.length === 0 ? 'no matching evidence was found' : null,
  };
}
