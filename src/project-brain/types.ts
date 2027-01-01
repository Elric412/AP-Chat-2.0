/**
 * Project Brain — project and index contracts.
 *
 * The index is *derived data*. It can always be rebuilt from the workspace, so
 * it is never the source of truth for what a file contains: every answer that
 * matters carries the file, the line range and the revision it came from.
 *
 * Three kinds of claim live here, and they are kept apart on purpose:
 *   - parsed facts   (a function is defined at lines 10-20) — deterministic
 *   - resolved links (file A imports file B) — deterministic, path-resolved
 *   - heuristic links (file A probably references symbol S) — confidence < 1
 * An LLM summary is not represented here at all; it belongs to Palimpsest or a
 * separately evidenced architecture note.
 */

export const PROJECT_BRAIN_SCHEMA_VERSION = 1;

export type WorkspaceSourceKind = 'memory' | 'sandbox' | 'server' | 'github';

export interface WorkspaceSourceRef {
  kind: WorkspaceSourceKind;
  /** Stable identity of the underlying workspace (conversation, repo slug, root). */
  id: string;
  /** GitHub `owner/repo`, a sandbox conversation id, or an absolute server root. */
  locator: string;
  branch?: string | null;
  revision?: string | null;
}

export interface ProjectRecord {
  id: string;
  name: string;
  description: string;
  ownerId: string;
  source: WorkspaceSourceRef;
  languages: string[];
  frameworks: string[];
  createdAt: number;
  updatedAt: number;
}

export type IndexStatus = 'empty' | 'indexing' | 'ready' | 'stale' | 'failed';

export interface IndexSummary {
  status: IndexStatus;
  revisionId: string | null;
  /** The workspace revision the index was built from. */
  sourceRevision: string | null;
  indexedAt: number | null;
  fileCount: number;
  symbolCount: number;
  edgeCount: number;
  testFileCount: number;
  languages: string[];
  /** True when the workspace moved since the last build. */
  stale: boolean;
  staleReason: string | null;
  error: string | null;
  durationMs: number | null;
}

export type FileKind = 'source' | 'test' | 'documentation' | 'config' | 'manifest' | 'other';

export interface FileRecord {
  path: string;
  language: string;
  kind: FileKind;
  bytes: number;
  /** Content hash at index time; the change detector. */
  hash: string;
  lines: number;
  /** Bounded lexical index (identifiers and words), not the source itself. */
  terms: string[];
  excludedReason?: never;
}

export type SymbolKind = 'function' | 'class' | 'interface' | 'type' | 'method' | 'variable' | 'enum' | 'module' | 'unknown';

export interface SymbolRecord {
  /** `${file}#${kind}:${name}` — deterministic and stable across rebuilds. */
  id: string;
  file: string;
  name: string;
  kind: SymbolKind;
  container: string | null;
  exported: boolean;
  startLine: number;
  endLine: number;
  signature: string | null;
  doc: string | null;
  language: string;
}

export type EdgeKind = 'imports' | 'defines' | 'references' | 'tested_by' | 'documents' | 'belongs_to';

export interface EdgeRecord {
  from: string;
  to: string;
  kind: EdgeKind;
  /** File the evidence came from. */
  file: string;
  line: number | null;
  /** 1 = exact/deterministic, < 1 = heuristic. */
  confidence: number;
  provenance: 'parser' | 'path-resolution' | 'identifier-scan' | 'test-convention' | 'link-scan';
}

export interface FileImportRecord {
  path: string;
  specifier: string;
  line: number;
  named: string[];
}

export interface IndexSnapshot {
  schemaVersion: number;
  projectId: string;
  revisionId: string;
  sourceRevision: string;
  builtAt: number;
  durationMs: number;
  files: FileRecord[];
  symbols: SymbolRecord[];
  edges: EdgeRecord[];
  /** Parsed imports are retained so an unchanged file need not be re-parsed. */
  imports: FileImportRecord[];
  packages: string[];
  summary: IndexSummary;
}

export interface ProjectStatus {
  project: ProjectRecord;
  index: IndexSummary;
  freshness: { stale: boolean; reason: string | null };
}

export interface ContextExcerpt {
  path: string;
  startLine: number;
  endLine: number;
  text: string;
  /** Why this excerpt is in the package. */
  reason: string;
}

export interface ContextPackage {
  project: { id: string; name: string };
  revision: { indexRevisionId: string | null; sourceRevision: string | null; stale: boolean; indexedAt: number | null };
  files: Array<{ path: string; kind: FileKind; language: string; score: number; reason: string }>;
  symbols: Array<{ id: string; file: string; name: string; kind: SymbolKind; lines: [number, number]; reason: string }>;
  relationships: Array<{ from: string; to: string; kind: EdgeKind; confidence: number; provenance: string }>;
  tests: Array<{ path: string; covers: string; confidence: number }>;
  excerpts: ContextExcerpt[];
  truncated: boolean;
  confidence: 'high' | 'medium' | 'low';
  notes: string[];
  /** Optional semantic evidence merged in when a provider is available. */
  semantic?: {
    mode: 'exact' | 'semantic' | 'mixed';
    evidence: import('./semantic/types').SemanticEvidence[];
    notes: string[];
  };
}

export interface ImpactReport {
  target: { kind: 'file' | 'symbol'; ref: string };
  directDependents: Array<{ path: string; via: EdgeKind; confidence: number }>;
  referencingSymbols: Array<{ id: string; file: string; name: string; confidence: number }>;
  relatedTests: Array<{ path: string; confidence: number; reason: string }>;
  publicInterfaces: Array<{ id: string; name: string; kind: SymbolKind; file: string }>;
  transitivelyAffected: Array<{ path: string; depth: number }>;
  coverage: { semanticIndex: boolean; note: string };
  confidence: 'high' | 'medium' | 'low';
}

export interface IndexEvent {
  at: number;
  projectId: string;
  revisionId: string;
  kind: 'full' | 'incremental';
  changed: number;
  added: number;
  removed: number;
  durationMs: number;
}
