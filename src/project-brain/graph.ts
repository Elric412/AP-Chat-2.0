/**
 * Project knowledge graph.
 *
 * A graph of files, symbols and the relationships the indexer could actually
 * evidence. Everything is plain maps over arrays in one snapshot: no graph
 * database, no secondary service, and traversal is a reverse adjacency map that
 * a few hundred files traverse in microseconds.
 *
 * Edges carry their provenance and confidence. A parser-found import is 0.95+
 * (the specifier is exact; the *target* resolution is the uncertain part), an
 * identifier scan is 0.6, and nothing here is ever 1.0 except a definition in
 * the file it was read from.
 */

import type { EdgeRecord, IndexSnapshot, SymbolRecord } from './types';

export interface ParsedFileInput {
  path: string;
  /**
   * Bounded identifier terms, not the source. Reused files contribute their
   * stored terms, which is what keeps incremental indexing correct without
   * re-reading content.
   */
  terms: Set<string>;
  exports: string[];
  imports: Array<{ specifier: string; line: number; named: string[] }>;
  parserId: string;
}

const RESOLUTION_SUFFIXES = ['', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '/index.ts', '/index.tsx', '/index.js', '/__init__.py'];

export function resolveSpecifier(fromPath: string, specifier: string, allPaths: ReadonlySet<string>): string | null {
  const fromDirectory = fromPath.includes('/') ? fromPath.slice(0, fromPath.lastIndexOf('/')) : '';
  const candidates: string[] = [];
  if (specifier.startsWith('.')) {
    candidates.push(joinPath(fromDirectory, specifier));
  } else if (specifier.startsWith('@/')) {
    candidates.push(joinPath('src', specifier.slice(2)), joinPath('', specifier.slice(2)));
  } else if (!specifier.includes('/') && !specifier.includes('.')) {
    // Python module: `import helpers` next to the importer.
    candidates.push(joinPath(fromDirectory, specifier));
  } else if (fromPath.endsWith('.py') && !specifier.startsWith('.') && !specifier.includes(':')) {
    candidates.push(joinPath('', specifier.replace(/\./g, '/')));
  }
  for (const candidate of candidates) {
    for (const suffix of RESOLUTION_SUFFIXES) {
      // A `.js` specifier often names a `.ts` source in ESM TypeScript.
      const normalised = candidate.replace(/\.(js|jsx|mjs|cjs)$/, '');
      for (const derived of suffix === '' ? [candidate, normalised] : [`${candidate}${suffix}`, `${normalised}${suffix}`]) {
        const cleaned = trimLeadingSlash(derived);
        if (allPaths.has(cleaned)) return cleaned;
      }
    }
  }
  return null;
}

function joinPath(directory: string, relative: string): string {
  const segments = `${directory}/${relative}`.split('/');
  const stack: string[] = [];
  for (const segment of segments) {
    if (!segment || segment === '.') continue;
    if (segment === '..') stack.pop();
    else stack.push(segment);
  }
  return stack.join('/');
}

function trimLeadingSlash(value: string): string {
  return value.replace(/^\/+/, '');
}

export interface BuildGraphInput {
  files: ParsedFileInput[];
  /** path → parse result's declarations, already prefix-stripped. */
  fileSymbols: Map<string, SymbolRecord[]>;
  allPaths: ReadonlySet<string>;
  isTestFile: (path: string) => boolean;
  isDocumentation: (path: string) => boolean;
  /** Only files whose content was read this build, used for path mentions. */
  freshContent?: ReadonlyMap<string, string>;
}

export function buildEdges(input: BuildGraphInput): EdgeRecord[] {
  const edges: EdgeRecord[] = [];
  const seen = new Set<string>();
  const push = (edge: EdgeRecord): void => {
    const key = `${edge.kind}|${edge.from}|${edge.to}`;
    if (seen.has(key)) return;
    seen.add(key);
    edges.push(edge);
  };

  for (const file of input.files) {
    for (const symbol of input.fileSymbols.get(file.path) ?? []) {
      push({ from: file.path, to: symbol.id, kind: 'defines', file: file.path, line: symbol.startLine, confidence: 1, provenance: 'parser' });
    }
    for (const entry of file.imports) {
      const target = resolveSpecifier(file.path, entry.specifier, input.allPaths);
      if (!target || target === file.path) continue;
      push({
        from: file.path,
        to: target,
        kind: 'imports',
        file: file.path,
        line: entry.line,
        // The specifier is exact; resolving it to a project file is a
        // deterministic path rule with an extension search, hence slightly < 1.
        confidence: 0.95,
        provenance: 'path-resolution',
      });
      if (input.isTestFile(file.path) && !input.isTestFile(target)) {
        push({
          from: target,
          to: file.path,
          kind: 'tested_by',
          file: file.path,
          line: entry.line,
          confidence: 0.9,
          provenance: 'test-convention',
        });
      }
    }
  }

  // Heuristic references: an identifier that appears in a file importing the
  // defining file. Prefix-free word match, bounded to identifiers >= 3 chars.
  const importersByTarget = new Map<string, string[]>();
  for (const edge of edges) {
    if (edge.kind !== 'imports') continue;
    const list = importersByTarget.get(edge.to) ?? [];
    list.push(edge.from);
    importersByTarget.set(edge.to, list);
  }
  const termsByPath = new Map(input.files.map((file) => [file.path, file.terms]));
  for (const [target, importers] of importersByTarget) {
    const exported = (input.fileSymbols.get(target) ?? []).filter((symbol) => symbol.exported && symbol.name.length >= 3);
    if (exported.length === 0) continue;
    for (const importer of importers) {
      const terms = termsByPath.get(importer);
      if (!terms) continue;
      for (const symbol of exported) {
        if (!terms.has(symbol.name.toLowerCase())) continue;
        push({
          from: importer,
          to: symbol.id,
          kind: 'references',
          file: importer,
          line: null,
          confidence: 0.6,
          provenance: 'identifier-scan',
        });
      }
    }
  }

  // Documentation mentions: a path is strong evidence, a bare symbol name is
  // weak. Both are recorded with different confidences.
  for (const file of input.files) {
    if (!input.isDocumentation(file.path)) continue;
    const fresh = input.freshContent?.get(file.path);
    if (fresh) {
      for (const target of input.allPaths) {
        if (target === file.path) continue;
        if (!fresh.includes(target)) continue;
        push({
          from: file.path,
          to: target,
          kind: 'documents',
          file: file.path,
          line: null,
          confidence: 0.9,
          provenance: 'link-scan',
        });
      }
    }
    for (const target of input.allPaths) {
      for (const symbol of input.fileSymbols.get(target) ?? []) {
        if (!symbol.exported || symbol.name.length < 5) continue;
        if (!file.terms.has(symbol.name.toLowerCase())) continue;
        push({
          from: file.path,
          to: symbol.id,
          kind: 'documents',
          file: file.path,
          line: null,
          confidence: 0.5,
          provenance: 'identifier-scan',
        });
      }
    }
  }

  return edges;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// ─── Queries ───────────────────────────────────────────────────────────

export interface GraphIndex {
  symbolsById: Map<string, SymbolRecord>;
  symbolsByName: Map<string, SymbolRecord[]>;
  symbolsByFile: Map<string, SymbolRecord[]>;
  outgoing: Map<string, EdgeRecord[]>;
  incoming: Map<string, EdgeRecord[]>;
  files: Set<string>;
}

export function indexGraph(snapshot: Pick<IndexSnapshot, 'symbols' | 'edges' | 'files'>): GraphIndex {
  const symbolsById = new Map<string, SymbolRecord>();
  const symbolsByName = new Map<string, SymbolRecord[]>();
  const symbolsByFile = new Map<string, SymbolRecord[]>();
  for (const symbol of snapshot.symbols) {
    symbolsById.set(symbol.id, symbol);
    const byName = symbolsByName.get(symbol.name) ?? [];
    byName.push(symbol);
    symbolsByName.set(symbol.name, byName);
    const byFile = symbolsByFile.get(symbol.file) ?? [];
    byFile.push(symbol);
    symbolsByFile.set(symbol.file, byFile);
  }
  const outgoing = new Map<string, EdgeRecord[]>();
  const incoming = new Map<string, EdgeRecord[]>();
  for (const edge of snapshot.edges) {
    const out = outgoing.get(edge.from) ?? [];
    out.push(edge);
    outgoing.set(edge.from, out);
    const into = incoming.get(edge.to) ?? [];
    into.push(edge);
    incoming.set(edge.to, into);
  }
  return {
    symbolsById,
    symbolsByName,
    symbolsByFile,
    outgoing,
    incoming,
    files: new Set(snapshot.files.map((file) => file.path)),
  };
}

export function findDefinitions(graph: GraphIndex, name: string, limit = 20): SymbolRecord[] {
  const exact = graph.symbolsByName.get(name) ?? [];
  if (exact.length > 0) return exact.slice(0, limit);
  const lower = name.toLowerCase();
  const prefix: SymbolRecord[] = [];
  for (const [candidate, symbols] of graph.symbolsByName) {
    if (candidate.toLowerCase() === lower) prefix.push(...symbols);
    else if (candidate.toLowerCase().startsWith(lower)) prefix.push(...symbols);
    if (prefix.length >= limit * 2) break;
  }
  return prefix.slice(0, limit);
}

export function importersOf(graph: GraphIndex, file: string): string[] {
  return (graph.incoming.get(file) ?? [])
    .filter((edge) => edge.kind === 'imports')
    .sort((a, b) => b.confidence - a.confidence)
    .map((edge) => edge.from);
}

export function referencesTo(graph: GraphIndex, symbolId: string): EdgeRecord[] {
  return (graph.incoming.get(symbolId) ?? []).filter((edge) => edge.kind === 'references');
}

export function testsFor(graph: GraphIndex, file: string): Array<{ path: string; confidence: number }> {
  return (graph.outgoing.get(file) ?? [])
    .filter((edge) => edge.kind === 'tested_by')
    .map((edge) => ({ path: edge.to, confidence: edge.confidence }));
}

export function dependencyPath(graph: GraphIndex, from: string, to: string, maxDepth = 6): string[] | null {
  if (from === to) return [from];
  const queue: Array<{ path: string; trail: string[] }> = [{ path: from, trail: [from] }];
  const visited = new Set([from]);
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (current.trail.length > maxDepth) continue;
    for (const edge of graph.outgoing.get(current.path) ?? []) {
      if (edge.kind !== 'imports') continue;
      if (edge.to === to) return [...current.trail, to];
      if (visited.has(edge.to)) continue;
      visited.add(edge.to);
      queue.push({ path: edge.to, trail: [...current.trail, edge.to] });
    }
  }
  return null;
}

export interface ArchitectureReport {
  modules: Array<{ directory: string; files: number; symbols: number; inbound: number }>;
  entryPoints: Array<{ path: string; reason: string }>;
  mostImported: Array<{ path: string; importers: number }>;
  testCoverage: { testFiles: number; testedFiles: number; untestedSources: string[] };
  languages: Array<{ language: string; files: number }>;
  packages: string[];
}

/** A deterministic architectural map. No model call, no summary prose. */
export function architectureOf(snapshot: IndexSnapshot): ArchitectureReport {
  const graph = indexGraph(snapshot);
  const byDirectory = new Map<string, { files: number; symbols: number; inbound: number }>();
  for (const file of snapshot.files) {
    const segments = file.path.split('/');
    const directory = segments.length > 1 ? segments.slice(0, -1).join('/') : '.';
    const entry = byDirectory.get(directory) ?? { files: 0, symbols: 0, inbound: 0 };
    entry.files += 1;
    entry.symbols += (graph.symbolsByFile.get(file.path) ?? []).length;
    entry.inbound += importersOf(graph, file.path).length;
    byDirectory.set(directory, entry);
  }
  const importersCount = (file: string): number => importersOf(graph, file).length;
  const sourceFiles = snapshot.files.filter((file) => file.kind === 'source');
  const entryPoints = sourceFiles
    .filter((file) => importersCount(file.path) === 0)
    .map((file) => ({
      path: file.path,
      reason: /(^|\/)(main|index|app|server|cli|__main__)\./.test(file.path)
        ? 'conventional entry point with no importers'
        : 'no project file imports it',
    }))
    .slice(0, 25);
  const testedFiles = new Set(
    snapshot.edges.filter((edge) => edge.kind === 'tested_by').map((edge) => edge.from),
  );
  const languages = new Map<string, number>();
  for (const file of snapshot.files) languages.set(file.language, (languages.get(file.language) ?? 0) + 1);
  const packages = snapshot.packages;
  return {
    modules: [...byDirectory.entries()]
      .map(([directory, entry]) => ({ directory, ...entry }))
      .sort((a, b) => b.symbols - a.symbols || a.directory.localeCompare(b.directory))
      .slice(0, 60),
    entryPoints,
    mostImported: snapshot.files
      .map((file) => ({ path: file.path, importers: importersCount(file.path) }))
      .filter((entry) => entry.importers > 0)
      .sort((a, b) => b.importers - a.importers || a.path.localeCompare(b.path))
      .slice(0, 25),
    testCoverage: {
      testFiles: snapshot.files.filter((file) => file.kind === 'test').length,
      testedFiles: testedFiles.size,
      untestedSources: sourceFiles
        .filter((file) => !testedFiles.has(file.path))
        .map((file) => file.path)
        .slice(0, 50),
    },
    languages: [...languages.entries()]
      .map(([language, files]) => ({ language, files }))
      .sort((a, b) => b.files - a.files),
    packages,
  };
}

/** Dependency names from a `package.json` body, without keeping the file. */
export function packagesOfManifest(content: string | null): string[] {
  if (!content) return [];
  try {
    const parsed = JSON.parse(content) as Record<string, unknown>;
    const collected = new Set<string>();
    for (const field of ['dependencies', 'devDependencies', 'peerDependencies']) {
      const deps = parsed[field];
      if (deps && typeof deps === 'object') {
        for (const name of Object.keys(deps as Record<string, unknown>)) collected.add(name);
      }
    }
    return [...collected].sort();
  } catch {
    return [];
  }
}
