/**
 * Surgical code patching.
 *
 * A replacement is only allowed when its target is UNIQUE. Silently replacing
 * the first of several identical fragments is how an agent corrupts a file it
 * never fully read; refusing with line numbers and near-match hints makes the
 * model re-read and add distinguishing context instead.
 *
 * The join is done by slicing, not `String.replace`, so `$&`/`$1` inside a
 * replacement are literal text rather than substitution patterns.
 */

export interface SurgicalEditResult {
  ok: boolean;
  content?: string;
  error?: string;
}

const MAX_REPORTED_MATCHES = 20;

function lineNumberAt(content: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < content.length; i += 1) {
    if (content.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function bigrams(value: string): string[] {
  if (value.length < 2) return [value];
  const grams: string[] = [];
  for (let i = 0; i < value.length - 1; i += 1) grams.push(value.slice(i, i + 2));
  return grams;
}

function similarity(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.includes(b) || b.includes(a)) return 0.8;
  const left = bigrams(a);
  const right = new Set(bigrams(b));
  let shared = 0;
  for (const gram of left) if (right.has(gram)) shared += 1;
  return (2 * shared) / (left.length + right.size);
}

/** Best-effort "did you mean this line?" hints for a zero-match edit. */
function nearMatchHints(content: string, target: string): string[] {
  const probe = target
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .find((line) => line.length > 0);
  if (!probe) return [];

  const scored = content.split('\n').map((line, index) => ({
    line: line.replace(/\s+/g, ' ').trim(),
    number: index + 1,
    score: similarity(line.replace(/\s+/g, ' ').trim(), probe),
  }));

  return scored
    .filter((entry) => entry.line.length > 0 && entry.score >= 0.5)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3)
    .map((entry) => `  line ${entry.number}: ${entry.line.slice(0, 160)}`);
}

/**
 * Apply a unique replacement. Returns an actionable diagnostic instead of
 * guessing when the target is missing or ambiguous.
 */
export function applySurgicalEdit(
  content: string,
  target: string,
  replacement: string,
): SurgicalEditResult {
  if (target.length === 0) {
    return {
      ok: false,
      error: 'The edit target is empty. Provide the exact existing text to replace (including indentation).',
    };
  }

  const positions: number[] = [];
  let from = 0;
  while (positions.length < MAX_REPORTED_MATCHES) {
    const at = content.indexOf(target, from);
    if (at === -1) break;
    positions.push(at);
    from = at + target.length;
  }

  if (positions.length === 0) {
    const hints = nearMatchHints(content, target);
    const hintBlock = hints.length > 0
      ? `\nClosest lines (whitespace-insensitive):\n${hints.join('\n')}`
      : '';
    return {
      ok: false,
      error: [
        'The edit target was not found. No replacement was made.',
        'Read the file again and copy the exact current text, including indentation.',
      ].join('\n') + hintBlock,
    };
  }

  if (positions.length > 1) {
    const lines = positions.map((position) => lineNumberAt(content, position));
    const more = positions.length === MAX_REPORTED_MATCHES ? '+' : '';
    return {
      ok: false,
      error: [
        `The edit target matches ${positions.length}${more} times (lines ${lines.join(', ')}).`,
        'A surgical edit must match exactly once. Include the surrounding lines that distinguish this occurrence and retry.',
      ].join('\n'),
    };
  }

  const position = positions[0];
  return {
    ok: true,
    content: content.slice(0, position) + replacement + content.slice(position + target.length),
  };
}
