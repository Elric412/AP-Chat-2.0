import { z } from 'zod';
import type { DiagnosticCollectionResult, SourcedDiagnostic } from './types';
import type { DiagnosticWire } from './wire';
import { fromFileUri, relativePosix } from './paths';
import { fromServerPosition, type PositionEncoding } from './positions';

export function normalizeDiagnostic(diag: DiagnosticWire, serverId: string, serverVersion: string | null, uri: string, root: string, text: string, encoding: PositionEncoding, version: number | null): SourcedDiagnostic | null {
  const fromPos = (pos: { line: number; character: number }) => fromServerPosition(text, pos, encoding);
  const absolute = fromFileUri(uri);
  const pathValue = absolute ? relativePosix(root, absolute) ?? absolute : uri;
  return {
    range: { start: fromPos(diag.range.start), end: fromPos(diag.range.end) },
    severity: diag.severity,
    code: diag.code,
    codeDescription: diag.codeDescription,
    source: diag.source,
    message: diag.message.slice(0, 2000),
    relatedInformation: diag.relatedInformation,
    tags: diag.tags,
    data: diag.data,
    serverId,
    serverVersion,
    uri,
    path: pathValue,
    documentVersion: version,
  };
}

export function dedupeKey(diag: SourcedDiagnostic): string {
  return [diag.path, diag.range.start.line, diag.range.start.character, diag.range.end.line, diag.range.end.character, diag.severity ?? 0, String(diag.code ?? ''), diag.message].join('|');
}

export function dedupeDiagnostics(diagnostics: SourcedDiagnostic[]): SourcedDiagnostic[] {
  const seen = new Set<string>();
  const out: SourcedDiagnostic[] = [];
  for (const diag of diagnostics) {
    const key = dedupeKey(diag);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(diag);
  }
  return out;
}

export function sortDiagnostics(diagnostics: SourcedDiagnostic[]): SourcedDiagnostic[] {
  const severityRank = (d: SourcedDiagnostic) => (d.severity === 1 ? 0 : d.severity === 2 ? 1 : d.severity === 3 ? 2 : 3);
  return [...diagnostics].sort((a, b) => {
    const bySeverity = severityRank(a) - severityRank(b);
    if (bySeverity !== 0) return bySeverity;
    if (a.path !== b.path) return a.path.localeCompare(b.path);
    if (a.range.start.line !== b.range.start.line) return a.range.start.line - b.range.start.line;
    return a.range.start.character - b.range.start.character;
  });
}

export interface TruncatedDiagnostics {
  items: SourcedDiagnostic[];
  omitted: number;
}

export function truncateDiagnostics(diagnostics: SourcedDiagnostic[], limit: number): TruncatedDiagnostics {
  if (diagnostics.length <= limit) return { items: diagnostics, omitted: 0 };
  return { items: diagnostics.slice(0, limit), omitted: diagnostics.length - limit };
}

export function makeCollectionResult(
  state: DiagnosticCollectionResult['state'],
  diagnostics: SourcedDiagnostic[],
  serversAttempted: string[],
  serversResponded: string[],
  timedOutServers: string[],
  documentVersion: number | null,
  startedAt: number,
  completedAt: number,
  errors: Array<{ serverId: string; message: string }>,
  truncated: boolean,
  omittedCount: number,
): DiagnosticCollectionResult {
  return {
    state,
    diagnostics: sortDiagnostics(dedupeDiagnostics(diagnostics)),
    serversAttempted,
    serversResponded,
    timedOutServers,
    documentVersion,
    startedAt,
    completedAt,
    durationMs: Math.max(0, completedAt - startedAt),
    errors: errors.slice(0, 20),
    truncated,
    omittedCount,
    clean: state === 'complete' && diagnostics.length === 0,
  };
}

export const PublishDiagnosticsSchema = z.object({
  uri: z.string(),
  diagnostics: z.array(z.unknown()),
  version: z.number().optional(),
});
export type PublishDiagnosticsParams = z.infer<typeof PublishDiagnosticsSchema>;


