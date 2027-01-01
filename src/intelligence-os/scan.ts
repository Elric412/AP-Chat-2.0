/**
 * Browser-side workspace snapshot.
 *
 * This is an intentionally small scanner: it records file fingerprints and the
 * import edges it can see from source text. Its provenance says `import_regex`,
 * which is weaker than Project Brain's parser-backed index, and the graph keeps
 * that fact rather than presenting the result as a full parse.
 */

import type { EnvironmentGraph, EnvironmentScanInput, FileFingerprint } from './types';
import { derived, observed } from './types';
import { environmentEdge, environmentNode, fingerprint } from './environment';

export interface ScannedFile {
  readonly path: string;
  readonly content: string;
  readonly mtimeMs: number;
}

const IMPORT_PATTERNS: readonly RegExp[] = [
  /(?:^|\n)\s*import\s[^'"]*['"]([^'"]+)['"]/g,
  /(?:^|\n)\s*export\s[^'"]*['"]([^'"]+)['"]/g,
  /require\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
];

const RESOLVE_SUFFIXES = ['', '.ts', '.tsx', '.js', '.jsx', '/index.ts', '/index.tsx', '/index.js'];

function resolveImport(from: string, specifier: string, paths: ReadonlySet<string>): string | null {
  if (!specifier.startsWith('.')) return null;
  const base = from.split('/').slice(0, -1);
  const parts = [...base];
  for (const segment of specifier.split('/')) {
    if (segment === '.' || segment === '') continue;
    if (segment === '..') parts.pop();
    else parts.push(segment);
  }
  const stem = parts.join('/');
  for (const suffix of RESOLVE_SUFFIXES) {
    if (paths.has(stem + suffix)) return stem + suffix;
  }
  return null;
}

export function scanFiles(projectId: string, tenantId: string, revision: string, files: readonly ScannedFile[], now: number): EnvironmentScanInput {
  const paths = new Set(files.map((file) => file.path));
  const fingerprints: FileFingerprint[] = files.map((file) => fingerprint(file.path, file.content, file.mtimeMs));
  const nodes = files.map((file) => {
    const isTest = /(\.test\.|\.spec\.|__tests__|\/test\/)/.test(file.path);
    return environmentNode(
      isTest ? 'test' : 'file',
      file.path,
      file.path.split('/').pop() ?? file.path,
      file.path,
      observed('browser_scan', now, { sourceRevision: revision, contentHash: fingerprint(file.path, file.content, file.mtimeMs).sha256 }),
      revision,
      { bytes: file.content.length, lines: file.content.split('\n').length },
    );
  });
  const byPath = new Map(nodes.map((node) => [node.key, node]));
  const edges = [];
  for (const file of files) {
    const source = byPath.get(file.path);
    if (!source) continue;
    const seen = new Set<string>();
    for (const pattern of IMPORT_PATTERNS) {
      pattern.lastIndex = 0;
      let match = pattern.exec(file.content);
      while (match) {
        const specifier = match[1];
        if (specifier && !seen.has(specifier)) {
          seen.add(specifier);
          const target = resolveImport(file.path, specifier, paths);
          const targetNode = target ? byPath.get(target) : undefined;
          if (targetNode && targetNode.id !== source.id) {
            edges.push(environmentEdge('imports', source.id, targetNode.id, derived('import_regex', now)));
          }
        }
        match = pattern.exec(file.content);
      }
    }
  }
  return { projectId, tenantId, revision, files: fingerprints, nodes, edges, now };
}

export function scanInputToGraph(input: EnvironmentScanInput, id: string): EnvironmentGraph {
  return {
    id,
    projectId: input.projectId,
    tenantId: input.tenantId,
    revision: input.revision,
    createdAt: input.now,
    files: [...input.files],
    nodes: [...input.nodes],
    edges: [...input.edges],
  };
}
