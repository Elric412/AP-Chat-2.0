/**
 * Workspace code relationship graph.
 *
 * Plain adjacency maps over relationship arrays from one immutable generation.
 * Traversal is bounded by depth and visited sets; there is no graph database
 * and no unbounded recursion. Every edge keeps provenance, confidence and
 * resolution state so heuristic links are never presented as resolved facts.
 */

import type {
  FileRecord,
  RelationshipRecord,
  SymbolRecord,
} from './types';
import type { StructuralFileData } from './structural';

const RESOLUTION_SUFFIXES = [
  '', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.rs', '.go', '.java',
  '.c', '.cpp', '.h', '.hpp', '/index.ts', '/index.tsx', '/index.js', '/__init__.py', '/mod.rs',
];

function joinRelative(directory: string, relative: string): string {
  const stack: string[] = [];
  for (const segment of `${directory}/${relative}`.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') stack.pop();
    else stack.push(segment);
  }
  return stack.join('/');
}

export function resolveImportSpecifier(fromPath: string, specifier: string, allPaths: ReadonlySet<string>): string | null {
  if (!specifier || specifier.startsWith('http://') || specifier.startsWith('https://')) return null;
  const fromDirectory = fromPath.includes('/') ? fromPath.slice(0, fromPath.lastIndexOf('/')) : '';
  const candidates: string[] = [];
  const cleaned = specifier.replace(/^['"<]|['">]$/g, '');
  if (cleaned.startsWith('.')) {
    candidates.push(joinRelative(fromDirectory, cleaned));
  } else if (cleaned.startsWith('@/')) {
    candidates.push(joinRelative('src', cleaned.slice(2)), joinRelative('', cleaned.slice(2)));
  } else if (cleaned.startsWith('src/') || cleaned.startsWith('lib/')) {
    candidates.push(joinRelative('', cleaned));
  } else if (fromPath.endsWith('.py')) {
    candidates.push(joinRelative(fromDirectory, cleaned.replace(/\./g, '/')));
    candidates.push(joinRelative('', cleaned.replace(/\./g, '/')));
  } else if (fromPath.endsWith('.rs')) {
    if (cleaned.startsWith('crate::')) candidates.push(joinRelative('src', cleaned.slice('crate::'.length).replace(/::/g, '/')));
    else if (cleaned.startsWith('super::')) candidates.push(joinRelative(fromDirectory, cleaned.slice('super::'.length).replace(/::/g, '/')));
  }
  for (const candidate of candidates) {
    for (const suffix of RESOLUTION_SUFFIXES) {
      const derived = suffix === '' ? [candidate] : [`${candidate}${suffix}`];
      const normalised = candidate.replace(/\.(js|jsx|mjs|cjs)$/, '');
      if (suffix !== '') derived.push(`${normalised}${suffix}`);
      for (const value of derived) {
        const trimmed = value.replace(/^\/+/, '');
        if (allPaths.has(trimmed)) return trimmed;
      }
    }
  }
  return null;
}

export interface BuildGraphInput {
  workspaceRevision: string | null;
  files: readonly FileRecord[];
  structural: readonly StructuralFileData[];
}

export function buildRelationships(input: BuildGraphInput): RelationshipRecord[] {
  const relationships: RelationshipRecord[] = [];
  const seen = new Set<string>();
  const push = (edge: RelationshipRecord): void => {
    const key = `${edge.relationshipType}|${edge.sourceId}|${edge.targetId}|${edge.sourceLine ?? ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    relationships.push(edge);
  };

  const allPaths = new Set(input.files.map((file) => file.relativePath));
  const fileIdByPath = new Map(input.files.map((file) => [file.relativePath, file.fileId]));
  const fileById = new Map(input.files.map((file) => [file.fileId, file]));
  const symbolsByName = new Map<string, SymbolRecord[]>();
  const symbolsByFile = new Map<string, SymbolRecord[]>();
  const symbolById = new Map<string, SymbolRecord>();
  const structuralByFile = new Map<string, StructuralFileData>();
  for (const structural of input.structural) structuralByFile.set(structural.fileId, structural);
  for (const structural of input.structural) {
    for (const symbol of structural.symbols) {
      symbolById.set(symbol.symbolId, symbol);
      let byName = symbolsByName.get(symbol.name);
      if (!byName) {
        byName = [];
        symbolsByName.set(symbol.name, byName);
      }
      byName.push(symbol);
      let byFile = symbolsByFile.get(structural.fileId);
      if (!byFile) {
        byFile = [];
        symbolsByFile.set(structural.fileId, byFile);
      }
      byFile.push(symbol);
      push({
        sourceId: structural.fileId,
        targetId: symbol.symbolId,
        relationshipType: 'defines',
        provenance: symbol.provenance,
        confidence: 1,
        resolutionState: 'resolved',
        sourceRevision: input.workspaceRevision,
        sourceFileId: structural.fileId,
        sourceLine: symbol.startLine,
      });
      if (symbol.containerSymbolId) {
        push({
          sourceId: symbol.containerSymbolId,
          targetId: symbol.symbolId,
          relationshipType: 'contains',
          provenance: symbol.provenance,
          confidence: 1,
          resolutionState: 'resolved',
          sourceRevision: input.workspaceRevision,
          sourceFileId: structural.fileId,
          sourceLine: symbol.startLine,
        });
      }
    }
    for (const symbol of structural.symbols) {
      if (symbol.exported) {
        push({
          sourceId: structural.fileId,
          targetId: symbol.symbolId,
          relationshipType: 'exports',
          provenance: symbol.provenance,
          confidence: 1,
          resolutionState: 'resolved',
          sourceRevision: input.workspaceRevision,
          sourceFileId: structural.fileId,
          sourceLine: symbol.startLine,
        });
      }
    }
  }

  // Import resolution and test relationships.
  for (const structural of input.structural) {
    const fileRecord = fileById.get(structural.fileId);
    const isTest = fileRecord?.fileKind === 'test';
    for (const entry of structural.imports) {
      const targetPath = resolveImportSpecifier(structural.path, entry.specifier, allPaths);
      const targetId = targetPath ? fileIdByPath.get(targetPath) ?? `module:${entry.specifier}` : `module:${entry.specifier}`;
      const resolved = targetPath !== null && targetPath !== structural.path;
      if (resolved) {
        push({
          sourceId: structural.fileId,
          targetId,
          relationshipType: 'imports',
          provenance: 'import_resolution',
          confidence: 0.95,
          resolutionState: 'resolved',
          sourceRevision: input.workspaceRevision,
          sourceFileId: structural.fileId,
          sourceLine: entry.line,
        });
        const targetRecord = fileById.get(targetId);
        if (isTest && targetRecord && targetRecord.fileKind !== 'test') {
          push({
            sourceId: targetId,
            targetId: structural.fileId,
            relationshipType: 'tested_by',
            provenance: 'heuristic',
            confidence: 0.9,
            resolutionState: 'resolved',
            sourceRevision: input.workspaceRevision,
            sourceFileId: structural.fileId,
            sourceLine: entry.line,
          });
        }
      } else if (!targetPath) {
        push({
          sourceId: structural.fileId,
          targetId,
          relationshipType: 'imports',
          provenance: 'import_resolution',
          confidence: 0.9,
          resolutionState: 'unresolved',
          sourceRevision: input.workspaceRevision,
          sourceFileId: structural.fileId,
          sourceLine: entry.line,
        });
      }
      // Named imports used in the importing file become heuristic references.
      if (targetPath) {
        const targetStructural = structuralByFile.get(targetId);
        const targetIdentifiers = new Set(structural.identifiers);
        for (const name of entry.named) {
          if (!name || name.length < 3) continue;
          if (!targetIdentifiers.has(name)) continue;
          const candidates = symbolsByName.get(name) ?? [];
          const targetSymbol = candidates.find((symbol) => symbol.fileId === targetId) ?? candidates[0];
          if (targetSymbol) {
            push({
              sourceId: structural.fileId,
              targetId: targetSymbol.symbolId,
              relationshipType: 'references',
              provenance: 'heuristic',
              confidence: 0.6,
              resolutionState: targetSymbol.fileId === targetId ? 'resolved' : 'ambiguous',
              sourceRevision: input.workspaceRevision,
              sourceFileId: structural.fileId,
              sourceLine: entry.line,
            });
          } else if (targetStructural) {
            // The imported file exists but the symbol was not parsed.
          }
        }
      }
    }

    // Heritage resolution.
    for (const entry of structural.heritage) {
      const candidates = symbolsByName.get(entry.target) ?? [];
      const target = candidates[0];
      if (target) {
        const sourceSymbol = structural.symbols.find((symbol) => entry.line >= symbol.startLine && entry.line <= symbol.endLine) ?? structural.symbols.find((symbol) => symbol.kind === 'class' || symbol.kind === 'interface');
        if (sourceSymbol) {
          push({
            sourceId: sourceSymbol.symbolId,
            targetId: target.symbolId,
            relationshipType: entry.kind,
            provenance: sourceSymbol.provenance,
            confidence: 0.8,
            resolutionState: candidates.length > 1 ? 'ambiguous' : 'resolved',
            sourceRevision: input.workspaceRevision,
            sourceFileId: structural.fileId,
            sourceLine: entry.line,
          });
        }
      } else {
        const sourceSymbol = structural.symbols.find((symbol) => entry.line >= symbol.startLine && entry.line <= symbol.endLine);
        if (sourceSymbol) {
          push({
            sourceId: sourceSymbol.symbolId,
            targetId: `unresolved:${entry.target}`,
            relationshipType: entry.kind,
            provenance: 'heuristic',
            confidence: 0.4,
            resolutionState: 'unresolved',
            sourceRevision: input.workspaceRevision,
            sourceFileId: structural.fileId,
            sourceLine: entry.line,
          });
        }
      }
    }

    // Call edges: resolve within the file first, then among imported symbols.
    const localSymbols = structural.symbols;
    const importedNames = new Set(structural.imports.flatMap((entry) => entry.named));
    for (const call of structural.calls) {
      const sourceSymbol = innermostSymbolAt(localSymbols, call.line);
      if (!sourceSymbol) continue;
      const localTarget = localSymbols.find((symbol) => symbol.name === call.name && symbol.symbolId !== sourceSymbol.symbolId);
      let target: SymbolRecord | undefined = localTarget;
      if (!target) {
        const candidates = symbolsByName.get(call.name) ?? [];
        target = candidates.find((symbol) => symbol.fileId === sourceSymbol.fileId)
          ?? (importedNames.has(call.name) ? candidates[0] : undefined);
      }
      if (target) {
        push({
          sourceId: sourceSymbol.symbolId,
          targetId: target.symbolId,
          relationshipType: 'calls',
          provenance: 'heuristic',
          confidence: target.fileId === sourceSymbol.fileId ? 0.75 : 0.55,
          resolutionState: 'unresolved',
          sourceRevision: input.workspaceRevision,
          sourceFileId: structural.fileId,
          sourceLine: call.line,
        });
      } else {
        push({
          sourceId: sourceSymbol.symbolId,
          targetId: `unresolved:call:${call.name}`,
          relationshipType: 'calls',
          provenance: 'heuristic',
          confidence: 0.35,
          resolutionState: 'unresolved',
          sourceRevision: input.workspaceRevision,
          sourceFileId: structural.fileId,
          sourceLine: call.line,
        });
      }
    }

    // Markdown links become documentation relationships.
    for (const link of structural.docLinks) {
      const targetPath = resolveImportSpecifier(structural.path, link, allPaths) ?? (allPaths.has(link) ? link : null);
      if (!targetPath) continue;
      const targetId = fileIdByPath.get(targetPath);
      if (targetId) {
        push({
          sourceId: structural.fileId,
          targetId,
          relationshipType: 'documents',
          provenance: 'heuristic',
          confidence: 0.85,
          resolutionState: 'resolved',
          sourceRevision: input.workspaceRevision,
          sourceFileId: structural.fileId,
          sourceLine: null,
        });
      }
    }
  }

  // Suppress unused-variable style noise: symbolById is retained for callers
  // that construct a GraphIndex directly from these arrays.
  void symbolById;

  return relationships;
}

function innermostSymbolAt(symbols: readonly SymbolRecord[], line: number): SymbolRecord | null {
  let best: SymbolRecord | null = null;
  for (const symbol of symbols) {
    if (line < symbol.startLine || line > symbol.endLine) continue;
    if (!best || symbol.endLine - symbol.startLine < best.endLine - best.startLine) best = symbol;
  }
  return best;
}

export interface GraphIndex {
  symbolsById: Map<string, SymbolRecord>;
  symbolsByName: Map<string, SymbolRecord[]>;
  symbolsByFile: Map<string, SymbolRecord[]>;
  outgoing: Map<string, RelationshipRecord[]>;
  incoming: Map<string, RelationshipRecord[]>;
  files: Set<string>;
  filePaths: Map<string, string>;
}

export function indexGraph(
  files: ReadonlyArray<Pick<FileRecord, 'fileId' | 'relativePath'>>,
  symbols: readonly SymbolRecord[],
  relationships: readonly RelationshipRecord[],
): GraphIndex {
  const symbolsById = new Map<string, SymbolRecord>();
  const symbolsByName = new Map<string, SymbolRecord[]>();
  const symbolsByFile = new Map<string, SymbolRecord[]>();
  for (const symbol of symbols) {
    symbolsById.set(symbol.symbolId, symbol);
    const byName = symbolsByName.get(symbol.name);
    if (byName) byName.push(symbol);
    else symbolsByName.set(symbol.name, [symbol]);
    const byFile = symbolsByFile.get(symbol.fileId);
    if (byFile) byFile.push(symbol);
    else symbolsByFile.set(symbol.fileId, [symbol]);
  }
  const outgoing = new Map<string, RelationshipRecord[]>();
  const incoming = new Map<string, RelationshipRecord[]>();
  for (const edge of relationships) {
    const out = outgoing.get(edge.sourceId);
    if (out) out.push(edge);
    else outgoing.set(edge.sourceId, [edge]);
    const into = incoming.get(edge.targetId);
    if (into) into.push(edge);
    else incoming.set(edge.targetId, [edge]);
  }
  return {
    symbolsById,
    symbolsByName,
    symbolsByFile,
    outgoing,
    incoming,
    files: new Set(files.map((file) => file.fileId)),
    filePaths: new Map(files.map((file) => [file.fileId, file.relativePath])),
  };
}

export function findSymbols(graph: GraphIndex, name: string, limit = 30): SymbolRecord[] {
  const exact = graph.symbolsByName.get(name) ?? [];
  if (exact.length > 0) return exact.slice(0, limit);
  const lower = name.toLowerCase();
  const matches: SymbolRecord[] = [];
  for (const [candidate, symbols] of graph.symbolsByName) {
    if (candidate.toLowerCase().includes(lower)) matches.push(...symbols);
    if (matches.length >= limit) break;
  }
  return matches.slice(0, limit);
}

export function findSymbolAtLine(graph: GraphIndex, fileId: string, line: number): SymbolRecord | null {
  const symbols = graph.symbolsByFile.get(fileId) ?? [];
  return innermostSymbolAt(symbols, line);
}

export function outgoingOf(graph: GraphIndex, id: string, type?: RelationshipRecord['relationshipType']): RelationshipRecord[] {
  const edges = graph.outgoing.get(id) ?? [];
  return type ? edges.filter((edge) => edge.relationshipType === type) : edges;
}

export function incomingOf(graph: GraphIndex, id: string, type?: RelationshipRecord['relationshipType']): RelationshipRecord[] {
  const edges = graph.incoming.get(id) ?? [];
  return type ? edges.filter((edge) => edge.relationshipType === type) : edges;
}

export interface TraversalNode {
  id: string;
  depth: number;
  via: RelationshipRecord;
}

/** Bounded BFS over relationship edges, guarded against cycles. */
export function traverseGraph(
  graph: GraphIndex,
  startId: string,
  direction: 'outgoing' | 'incoming' | 'both',
  options: { types?: readonly RelationshipRecord['relationshipType'][]; maxDepth?: number; limit?: number } = {},
): TraversalNode[] {
  const maxDepth = Math.max(1, Math.min(6, options.maxDepth ?? 2));
  const limit = Math.max(1, Math.min(500, options.limit ?? 100));
  const types = options.types ? new Set(options.types) : null;
  const visited = new Set<string>([startId]);
  const results: TraversalNode[] = [];
  let frontier: string[] = [startId];
  for (let depth = 1; depth <= maxDepth && frontier.length > 0 && results.length < limit; depth += 1) {
    const next: string[] = [];
    for (const node of frontier) {
      const edges: Array<{ edge: RelationshipRecord; nextId: string }> = [];
      if (direction !== 'incoming') {
        for (const edge of graph.outgoing.get(node) ?? []) {
          if (!types || types.has(edge.relationshipType)) edges.push({ edge, nextId: edge.targetId });
        }
      }
      if (direction !== 'outgoing') {
        for (const edge of graph.incoming.get(node) ?? []) {
          if (!types || types.has(edge.relationshipType)) edges.push({ edge, nextId: edge.sourceId });
        }
      }
      for (const { edge, nextId } of edges) {
        if (visited.has(nextId)) continue;
        visited.add(nextId);
        next.push(nextId);
        results.push({ id: nextId, depth, via: edge });
        if (results.length >= limit) break;
      }
      if (results.length >= limit) break;
    }
    frontier = next;
  }
  return results;
}

export function symbolsResolvedFromEdges(graph: GraphIndex, edges: readonly RelationshipRecord[]): SymbolRecord[] {
  const symbols: SymbolRecord[] = [];
  const seen = new Set<string>();
  for (const edge of edges) {
    const symbol = graph.symbolsById.get(edge.sourceId) ?? graph.symbolsById.get(edge.targetId);
    if (!symbol || seen.has(symbol.symbolId)) continue;
    seen.add(symbol.symbolId);
    symbols.push(symbol);
  }
  return symbols;
}
