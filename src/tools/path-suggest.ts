/**
 * "Did you mean?" for sandbox paths.
 *
 * A missing file is often a look-alike: NFD instead of NFC, a non-breaking
 * space, a curly apostrophe, or a case difference. Suggesting the real file is
 * useful; substituting it silently is not. Every function here returns
 * candidates only — the caller still has to read the path the model names.
 */

const NARROW_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;
const CURLY = /[\u2018\u2019\u02BC\u0060\u00B4]/g;
const DASHES = /[\u2010-\u2015\u2212]/g;

/** Fold the differences a model cannot see in decoded text. */
export function foldPath(input: string): string {
  return input
    .normalize('NFC')
    .replace(NARROW_SPACES, ' ')
    .replace(CURLY, "'")
    .replace(DASHES, '-')
    .replace(/\\/g, '/')
    .replace(/\/{2,}/g, '/')
    .replace(/^\.\//, '')
    .trim()
    .toLowerCase();
}

/**
 * Rank existing paths against a requested one. Bounded, deterministic, and
 * conservative: a folded equality or containment only.
 */
export function suggestPaths(requested: string, existing: readonly string[], limit = 3): string[] {
  const wanted = foldPath(requested);
  if (!wanted) return [];
  const scored: Array<{ path: string; score: number }> = [];
  for (const path of existing) {
    if (path === requested) continue;
    const candidate = foldPath(path);
    if (!candidate) continue;
    let score = 0;
    if (candidate === wanted) score = 3;
    else if (candidate.endsWith(`/${wanted}`)) score = 2;
    else if (wanted.endsWith(`/${candidate}`)) score = 2;
    else if (candidate.includes(wanted) || wanted.includes(candidate)) score = 1;
    if (score > 0) scored.push({ path, score });
  }
  scored.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
  return scored.slice(0, limit).map((entry) => entry.path);
}

/** A ready-to-append hint, or an empty string when nothing is close. */
export function pathSuggestionHint(requested: string, existing: readonly string[]): string {
  const suggestions = suggestPaths(requested, existing);
  if (suggestions.length === 0) return '';
  return ` Did you mean: ${suggestions.map((path) => `"${path}"`).join(', ')}? Use the exact path.`;
}
