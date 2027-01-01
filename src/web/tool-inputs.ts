/**
 * Normalization for model-supplied web-search arguments.
 *
 * The router matches domains by hostname suffix and charges the budget per
 * query, so raw model input has to be cleaned before either happens:
 * `https://docs.python.org/3/` must become `docs.python.org`, and the same
 * query twice must not spend two searches. Kept separate from the tool
 * executor so this is testable without a browser engine.
 */

function asStringArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((item) => String(item).trim()).filter(Boolean);
  if (typeof value === 'string' && value.trim()) return [value.trim()];
  return [];
}

/**
 * Bare hostnames from a domain filter. Invalid entries are returned separately
 * so the caller can refuse the call instead of silently dropping half a filter.
 */
export function normalizeDomainList(value: unknown): { domains: string[]; invalid: string[] } {
  const domains: string[] = [];
  const invalid: string[] = [];
  for (const entry of asStringArray(value)) {
    const candidate = entry
      .trim()
      .toLowerCase()
      .replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
      .replace(/^\*?\./, '')
      .split(/[/?#]/, 1)[0]
      ?.replace(/:\d+$/, '') ?? '';
    if (!candidate || candidate.includes(' ') || !candidate.includes('.')) {
      invalid.push(entry);
      continue;
    }
    if (!domains.includes(candidate)) domains.push(candidate);
  }
  return { domains, invalid };
}

/**
 * The queries a call will actually run, in order: trimmed, case-insensitively
 * deduplicated, capped at four (the engine's fan-out limit).
 */
export function normalizeSearchQueries(value: { queries?: unknown; query?: unknown }): string[] {
  const queries = [...asStringArray(value.queries), ...asStringArray(value.query)]
    .map((query) => query.replace(/\s+/g, ' ').trim())
    .filter((query) => query.length > 0);
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const query of queries) {
    const key = query.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(query);
  }
  return unique.slice(0, 4);
}
