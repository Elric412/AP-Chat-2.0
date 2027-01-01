/** Small, dependency-free version comparison and range matching. */

export interface ParsedVersion {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: string | null;
}

export function parseVersion(raw: string): ParsedVersion | null {
  const cleaned = raw.trim().replace(/^v/i, '').replace(/^go/i, '').split('+')[0] ?? '';
  const match = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?/.exec(cleaned);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2] ?? 0),
    patch: Number(match[3] ?? 0),
    prerelease: match[4] ?? null,
  };
}

export function normalizeVersion(raw: string): string | null {
  const parsed = parseVersion(raw);
  if (!parsed) return null;
  const base = `${parsed.major}.${parsed.minor}.${parsed.patch}`;
  return parsed.prerelease ? `${base}-${parsed.prerelease}` : base;
}

export function compareVersions(a: string, b: string): number {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left || !right) return a.localeCompare(b);
  if (left.major !== right.major) return left.major - right.major;
  if (left.minor !== right.minor) return left.minor - right.minor;
  if (left.patch !== right.patch) return left.patch - right.patch;
  if (left.prerelease === right.prerelease) return 0;
  if (left.prerelease === null) return 1;
  if (right.prerelease === null) return -1;
  return left.prerelease.localeCompare(right.prerelease);
}

function partial(raw: string): { parts: number[]; count: number } | null {
  const cleaned = raw.trim().replace(/^v/i, '').split(/[+-]/)[0] ?? '';
  if (!/^\d+(?:\.\d+){0,2}$/.test(cleaned)) return null;
  const parts = cleaned.split('.').map(Number);
  return { parts, count: parts.length };
}

function comparePartial(version: ParsedVersion, target: { parts: number[]; count: number }): number {
  const pairs: Array<[number, number]> = [
    [version.major, target.parts[0] ?? 0],
    [version.minor, target.parts[1] ?? 0],
    [version.patch, target.parts[2] ?? 0],
  ];
  for (let i = 0; i < target.count; i += 1) {
    const [left, right] = pairs[i]!;
    if (left !== right) return left - right;
  }
  return 0;
}

function matchesComparator(version: ParsedVersion, raw: string): boolean {
  const token = raw.trim();
  if (!token || token === '*' || token === 'x' || token === 'latest' || token === 'lts/*' || token === 'stable' || token === 'node') return true;
  const match = /^(>=|<=|>|<|=|\^|~)?\s*(.+)$/.exec(token);
  if (!match) return false;
  const operator = match[1] ?? '';
  const value = match[2]!.trim();
  const target = partial(value);
  if (!target) return false;
  const comparator = comparePartial(version, target);
  switch (operator) {
    case '>=': return comparator >= 0;
    case '<=': return comparator <= 0;
    case '>': return comparator > 0;
    case '<': return comparator < 0;
    case '=': return comparator === 0;
    case '^': {
      if (comparator < 0) return false;
      if (version.major > 0 || target.count === 1) return version.major === (target.parts[0] ?? 0);
      if (version.major === 0 && target.count >= 2 && (target.parts[1] ?? 0) > 0) {
        return version.major === 0 && version.minor === target.parts[1];
      }
      return version.major === 0 && version.minor === 0 && (target.count < 3 || version.patch === target.parts[2]);
    }
    case '~': {
      if (comparator < 0) return false;
      if (target.count === 1) return version.major === target.parts[0];
      return version.major === target.parts[0] && version.minor === target.parts[1];
    }
    default:
      return comparator === 0;
  }
}

/** Match npm-style ranges, exact versions and common engine declarations. */
export function satisfiesVersion(version: string, range: string | null | undefined): boolean {
  const parsed = parseVersion(version);
  if (!parsed) return false;
  const raw = (range ?? '').trim();
  if (!raw || raw === '*') return true;
  const alternatives = raw.split('||').map((part) => part.trim()).filter(Boolean);
  if (alternatives.length === 0) return true;
  return alternatives.some((alternative) => {
    if (/^[0-9A-Za-z.+^~=<> -]+$/.test(alternative) && !/\s+(?:-|>=|<=|>|<|=|\^|~)/.test(alternative)) {
      const tokens = alternative.split(/\s+/).filter(Boolean);
      return tokens.every((token) => matchesComparator(parsed, token));
    }
    if (alternative.includes(' - ')) {
      const [low, high] = alternative.split(' - ');
      return Boolean(low && high && matchesComparator(parsed, `>=${low}`) && matchesComparator(parsed, `<=${high}`));
    }
    // Tokens such as ">=20 <23" are ANDed; a single token is checked directly.
    const hyphenless = alternative.replace(/(>=|<=|>|<|=|\^|~)\s+/g, '$1');
    const tokens = hyphenless.split(/\s+/).filter(Boolean);
    return tokens.every((token) => matchesComparator(parsed, token));
  });
}

export function selectHighestVersion(versions: readonly string[], range: string | null | undefined): string | null {
  const candidates = versions
    .map((raw) => ({ raw, normalized: normalizeVersion(raw) }))
    .filter((item): item is { raw: string; normalized: string } => item.normalized !== null && satisfiesVersion(item.normalized, range));
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => compareVersions(b.normalized, a.normalized));
  return candidates[0]!.normalized;
}

export function majorOf(version: string): number | null {
  return parseVersion(version)?.major ?? null;
}

export function rangeNeedsNetwork(range: string | null | undefined, installed: string | null): boolean {
  if (!installed) return true;
  return !satisfiesVersion(installed, range);
}
