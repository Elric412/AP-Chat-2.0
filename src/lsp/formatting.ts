import type { DiagnosticCollectionResult, SourcedDiagnostic } from './types';

function severityLabel(severity: number | undefined): string {
  if (severity === 1) return 'error';
  if (severity === 2) return 'warning';
  if (severity === 3) return 'info';
  return 'hint';
}

export function formatDiagnosticsForModel(result: DiagnosticCollectionResult, maxChars = 8000): string {
  const lines: string[] = [];
  if (result.state === 'complete' && result.diagnostics.length === 0) {
    lines.push(`LSP diagnostics: clean. The ${result.serversResponded.join(', ') || 'no server'} server(s) reported complete with no diagnostics (${result.durationMs}ms).`);
    return lines.join('\n');
  }
  if (result.state === 'timed_out' || result.state === 'partial') {
    lines.push(`LSP diagnostics: ${result.state.replace('_', ' ')} after ${result.durationMs}ms. This is NOT a clean result.`);
  } else if (result.state !== 'complete') {
    lines.push(`LSP diagnostics: ${result.state} after ${result.durationMs}ms.`);
  }
  const byFile = new Map<string, SourcedDiagnostic[]>();
  for (const diag of result.diagnostics) {
    const list = byFile.get(diag.path) ?? [];
    list.push(diag);
    byFile.set(diag.path, list);
  }
  for (const [file, list] of byFile.entries()) {
    lines.push(file);
    for (const diag of list) {
      const code = diag.code !== undefined ? ` (${diag.source ?? diag.serverId}:${diag.code})` : diag.source ? ` (${diag.source})` : '';
      const line = diag.range.start.line + 1;
      const col = diag.range.start.character + 1;
      lines.push(`  ${file}:${line}:${col} ${severityLabel(diag.severity)}${code} [${diag.serverId}] ${diag.message}`);
    }
  }
  if (result.truncated) lines.push(`... ${result.omittedCount} more diagnostic(s) omitted; query diagnostics again with a file filter to see the rest.`);
  for (const error of result.errors) lines.push(`Server ${error.serverId}: ${error.message}`);
  const joined = lines.join('\n');
  return joined.length <= maxChars ? joined : `${joined.slice(0, maxChars)}\n... truncated`;
}

export function formatLocationsForModel(title: string, items: Array<{ path: string; range: { start: { line: number; character: number } }; symbol?: string }>, maxChars = 8000, omitted = 0): string {
  const lines: string[] = [title];
  for (const item of items) {
    const line = item.range.start.line + 1;
    const col = item.range.start.character + 1;
    lines.push(`  ${item.path}:${line}:${col}${item.symbol ? ` ${item.symbol}` : ''}`);
  }
  if (omitted > 0) lines.push(`... ${omitted} more location(s) omitted.`);
  const joined = lines.join('\n');
  return joined.length <= maxChars ? joined : `${joined.slice(0, maxChars)}\n... truncated`;
}
