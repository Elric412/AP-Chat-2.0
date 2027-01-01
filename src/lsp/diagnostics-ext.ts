import type { SourcedDiagnostic } from './types';
import type { DiagnosticWire } from './wire';
import { fromFileUri, relativePosix } from './paths';
import { fromServerPosition, type PositionEncoding } from './positions';

export function normalizeDiagnostic(
  diag: DiagnosticWire,
  serverId: string,
  serverVersion: string | null,
  uri: string,
  root: string,
  text: string,
  encoding: PositionEncoding,
  version: number | null,
): SourcedDiagnostic | null {

  const absolute = fromFileUri(uri);
  const pathValue = (absolute && relativePosix(root, absolute)) || absolute || uri;
  return {
    range: {
      start: fromServerPosition(text, diag.range.start, encoding),
      end: fromServerPosition(text, diag.range.end, encoding),
    },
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

export class TruncatedCollector {
  private readonly items: SourcedDiagnostic[] = [];
  omitted = 0;
  constructor(private readonly limit: number) {}
  push(item: SourcedDiagnostic): void {
    if (this.items.length >= this.limit) {
      this.omitted += 1;
      return;
    }
    this.items.push(item);
  }
  pushMany(items: readonly SourcedDiagnostic[]): void {
    for (const item of items) this.push(item);
  }
  values(): SourcedDiagnostic[] {
    return [...this.items];
  }
}
