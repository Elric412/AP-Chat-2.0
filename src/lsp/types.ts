import { z } from 'zod';

export const PositionSchema = z.object({ line: z.number().int().min(0), character: z.number().int().min(0) });
export type LspPosition = z.infer<typeof PositionSchema>;

export const RangeSchema = z.object({ start: PositionSchema, end: PositionSchema });
export type LspRange = z.infer<typeof RangeSchema>;

export const DiagnosticSeveritySchema = z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]);
export type DiagnosticSeverity = z.infer<typeof DiagnosticSeveritySchema>;

export const DiagnosticSchema = z.object({
  range: RangeSchema,
  severity: DiagnosticSeveritySchema.optional(),
  code: z.union([z.string(), z.number()]).optional(),
  codeDescription: z.object({ href: z.string() }).optional(),
  source: z.string().optional(),
  message: z.string(),
  relatedInformation: z
    .array(z.object({ location: z.object({ uri: z.string(), range: RangeSchema }), message: z.string() }))
    .optional(),
  tags: z.array(z.number()).optional(),
  data: z.unknown().optional(),
});
export type LspDiagnostic = z.infer<typeof DiagnosticSchema>;

export const LocationSchema = z.object({ uri: z.string(), range: RangeSchema });
export type LspLocation = z.infer<typeof LocationSchema>;

export const SymbolKindValue = {
  file: 1,
  module: 2,
  namespace: 3,
  package: 4,
  class: 5,
  method: 6,
  property: 7,
  field: 8,
  constructor: 9,
  enum: 10,
  interface: 11,
  function: 12,
  variable: 13,
  constant: 14,
  string: 15,
  number: 16,
  boolean: 17,
  array: 18,
  object: 19,
  key: 20,
  null: 21,
  enumMember: 22,
  struct: 23,
  event: 24,
  operator: 25,
  typeParameter: 26,
} as const;
export type SymbolKindValueType = (typeof SymbolKindValue)[keyof typeof SymbolKindValue];

export interface LspDocumentSymbol {
  name: string;
  kind: number;
  range: LspRange;
  selectionRange: LspRange;
  children?: LspDocumentSymbol[];
  deprecated?: boolean;
}

export const DocumentSymbolSchema: z.ZodType<LspDocumentSymbol> = z.object({
  name: z.string(),
  kind: z.number(),
  range: RangeSchema,
  selectionRange: RangeSchema,
  children: z.lazy(() => z.array(DocumentSymbolSchema)).optional(),
  deprecated: z.boolean().optional(),
});

export const SymbolInformationSchema = z.object({
  name: z.string(),
  kind: z.number(),
  location: LocationSchema,
  containerName: z.string().optional(),
});
export type LspSymbolInformation = z.infer<typeof SymbolInformationSchema>;

export type DocumentSyncKind = 0 | 1 | 2;

export interface ServerCapabilitiesView {
  hoverProvider: boolean;
  definitionProvider: boolean;
  declarationProvider: boolean;
  referencesProvider: boolean;
  implementationProvider: boolean;
  typeDefinitionProvider: boolean;
  documentSymbolProvider: boolean;
  workspaceSymbolProvider: boolean;
  callHierarchyProvider: boolean;
  typeHierarchyProvider: boolean;
  diagnosticProvider: boolean;
  textDocumentSyncKind: DocumentSyncKind;
  positionEncodings: readonly string[];
  renameProvider: boolean;
  codeActionProvider: boolean;
  formattingProvider: boolean;
  semanticTokensProvider: boolean;
  inlayHintProvider: boolean;
  signatureHelpProvider: boolean;
  foldingRangeProvider: boolean;
  selectionRangeProvider: boolean;
}

export type LspClientState =
  | 'disabled'
  | 'unavailable'
  | 'stopped'
  | 'starting'
  | 'initializing'
  | 'ready'
  | 'backoff'
  | 'crashed'
  | 'stopping'
  | 'failed';

export const VALID_LSP_CLIENT_TRANSITIONS = {
  disabled: ['starting', 'stopped', 'unavailable'],
  unavailable: ['starting', 'stopped', 'disabled'],
  stopped: ['starting', 'unavailable', 'disabled'],
  starting: ['initializing', 'ready', 'backoff', 'crashed', 'failed', 'stopping', 'stopped', 'unavailable'],
  initializing: ['ready', 'backoff', 'crashed', 'failed', 'stopping', 'stopped'],
  ready: ['backoff', 'crashed', 'failed', 'stopping', 'stopped'],
  backoff: ['starting', 'failed', 'stopping', 'stopped'],
  crashed: ['starting', 'backoff', 'failed', 'stopping', 'stopped'],
  stopping: ['stopped', 'failed', 'crashed'],
  failed: ['starting', 'backoff', 'stopping', 'stopped', 'unavailable'],
} as const satisfies Readonly<Record<LspClientState, readonly LspClientState[]>>;

export function canTransitionLspClient(from: LspClientState, to: LspClientState): boolean {
  if (from === to) return true;
  return VALID_LSP_CLIENT_TRANSITIONS[from].some((next) => next === to);
}

export interface LspServerStatus {
  serverId: string;
  displayName: string;
  state: LspClientState;
  root: string | null;
  pid: number | null;
  serverVersion: string | null;
  startedAt: number | null;
  lastError: string | null;
  restartCount: number;
  openDocuments: number;
  configFingerprint: string;
  capabilities: ServerCapabilitiesView | null;
  stderrTail: string[];
  rssBytes: number | null;
}

export type DiagnosticCollectionState =
  | 'complete'
  | 'partial'
  | 'pending'
  | 'timed_out'
  | 'unavailable'
  | 'unsupported'
  | 'stale'
  | 'failed';

export interface SourcedDiagnostic extends LspDiagnostic {
  serverId: string;
  serverVersion: string | null;
  uri: string;
  path: string;
  documentVersion: number | null;
}

export interface DiagnosticCollectionResult {
  state: DiagnosticCollectionState;
  diagnostics: SourcedDiagnostic[];
  serversAttempted: string[];
  serversResponded: string[];
  timedOutServers: string[];
  documentVersion: number | null;
  startedAt: number;
  completedAt: number;
  durationMs: number;
  errors: Array<{ serverId: string; message: string }>;
  truncated: boolean;
  omittedCount: number;
  clean: boolean;
}

export interface LspLocationResult {
  serverId: string;
  serverVersion: string | null;
  locations: Array<{ path: string; uri: string; range: LspRange }>;
  truncated: boolean;
  omittedCount: number;
  state: 'complete' | 'partial' | 'unsupported' | 'failed' | 'unavailable';
}

export interface HoverResultView {
  serverId: string;
  serverVersion: string | null;
  text: string;
  range: LspRange | null;
  truncated: boolean;
}

export interface DocumentSymbolEntry {
  name: string;
  kind: number;
  kindName: string;
  range: LspRange;
  selectionRange: LspRange;
  children: DocumentSymbolEntry[];
}

export interface DocumentSymbolsResult {
  serverId: string;
  serverVersion: string | null;
  symbols: DocumentSymbolEntry[];
  truncated: boolean;
  omittedCount: number;
  state: 'complete' | 'partial' | 'unsupported' | 'failed' | 'unavailable';
}

export interface WorkspaceSymbolEntry {
  name: string;
  kind: number;
  kindName: string;
  path: string | null;
  uri: string | null;
  range: LspRange | null;
}

export interface WorkspaceSymbolsResult {
  serverId: string;
  serverVersion: string | null;
  symbols: WorkspaceSymbolEntry[];
  truncated: boolean;
  omittedCount: number;
  state: 'complete' | 'partial' | 'unsupported' | 'failed' | 'unavailable';
}

export interface CallHierarchyItemView {
  item: { name: string; kind: number; uri: string; path: string; range: LspRange; selectionRange: LspRange };
  ranges: LspRange[];
}

export interface CallHierarchyResult {
  state: 'complete' | 'partial' | 'unsupported' | 'failed' | 'unavailable';
  serverId: string | null;
  serverVersion: string | null;
  items: CallHierarchyItemView[];
}

export interface LspQueryProvenance {
  projectId: string;
  serverId: string;
  serverVersion: string | null;
  root: string;
  documentVersion: number | null;
  capturedAt: number;
  complete: boolean;
}

export class LspError extends Error {
  readonly code: 'unavailable' | 'unsupported' | 'timeout' | 'failed' | 'disabled' | 'forbidden' | 'invalid';
  constructor(message: string, code: LspError['code']) {
    super(message);
    this.name = 'LspError';
    this.code = code;
  }
}
