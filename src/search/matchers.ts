/**
 * Bounded pattern matchers for exact search.
 *
 * - Single literal: native Buffer.indexOf (SIMD-backed in Node).
 * - Multiple literals: a compact byte-level Aho-Corasick automaton.
 * - Regex: the platform RegExp engine with validation, bounded pattern size
 *   and line-scoped matching by default.
 *
 * Case-insensitive byte scans fold ASCII only, which preserves byte offsets
 * exactly. Unicode-aware case and word semantics take the explicit text path
 * instead of guessing with a lossy byte transform.
 */

export const MAX_PATTERN_LENGTH = 4_096;
export const MAX_PATTERN_COUNT = 1_024;
export const MAX_TOTAL_PATTERN_BYTES = 128_000;

export class SearchValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SearchValidationError';
  }
}

export interface RawMatch {
  start: number;
  end: number;
  patternIndex: number;
}

export interface MatcherResult {
  matches: RawMatch[];
  hitLimit: boolean;
}

export interface CompiledMatcher {
  readonly kind: 'literal' | 'multi_literal' | 'regex';
  readonly patternCount: number;
  find(buffer: Buffer, limit?: number): MatcherResult;
}

export interface MatcherOptions {
  patterns: readonly string[];
  mode?: 'literal' | 'regex' | 'fixed' | 'word' | 'multi';
  caseSensitive?: boolean;
  wholeWord?: boolean;
  unicodeWord?: boolean;
  multiline?: boolean;
  regexFlags?: string;
}

function asciiLower(buffer: Uint8Array): Buffer {
  const out = Buffer.allocUnsafe(buffer.length);
  for (let index = 0; index < buffer.length; index += 1) {
    const byte = buffer[index] ?? 0;
    out[index] = byte >= 65 && byte <= 90 ? byte + 32 : byte;
  }
  return out;
}

function isWordByte(byte: number): boolean {
  return (
    (byte >= 48 && byte <= 57) ||
    (byte >= 65 && byte <= 90) ||
    (byte >= 97 && byte <= 122) ||
    byte === 95 ||
    byte === 36 ||
    byte >= 0x80
  );
}

function boundaryOk(buffer: Buffer, start: number, end: number): boolean {
  const before = start > 0 ? (buffer[start - 1] ?? 0) : 0;
  const after = end < buffer.length ? (buffer[end] ?? 0) : 0;
  return !isWordByte(before) && !isWordByte(after);
}

function validatePatterns(patterns: readonly string[]): string[] {
  if (patterns.length === 0) throw new SearchValidationError('at least one pattern is required');
  if (patterns.length > MAX_PATTERN_COUNT) {
    throw new SearchValidationError(`too many patterns (${patterns.length}); the maximum is ${MAX_PATTERN_COUNT}`);
  }
  let total = 0;
  const cleaned: string[] = [];
  for (let index = 0; index < patterns.length; index += 1) {
    const pattern = patterns[index];
    if (typeof pattern !== 'string') throw new SearchValidationError(`pattern ${index} is not a string`);
    if (pattern.length === 0) throw new SearchValidationError(`pattern ${index} is empty`);
    if (pattern.length > MAX_PATTERN_LENGTH) {
      throw new SearchValidationError(`pattern ${index} is longer than ${MAX_PATTERN_LENGTH} characters`);
    }
    total += pattern.length;
    if (total > MAX_TOTAL_PATTERN_BYTES) {
      throw new SearchValidationError(`total pattern size is above ${MAX_TOTAL_PATTERN_BYTES} characters`);
    }
    cleaned.push(pattern);
  }
  return cleaned;
}

// ─── Literal matcher ─────────────────────────────────────────────────────

class LiteralMatcher implements CompiledMatcher {
  public readonly kind = 'literal' as const;
  public readonly patternCount = 1;

  constructor(
    private readonly needle: Buffer,
    private readonly caseSensitive: boolean,
    private readonly wholeWord: boolean,
  ) {}

  public find(buffer: Buffer, limit = Number.MAX_SAFE_INTEGER): MatcherResult {
    const haystack = this.caseSensitive ? buffer : asciiLower(buffer);
    const matches: RawMatch[] = [];
    let hitLimit = false;
    let from = 0;
    while (from <= haystack.length - this.needle.length) {
      const found = haystack.indexOf(this.needle, from);
      if (found < 0) break;
      const end = found + this.needle.length;
      if (this.wholeWord && !boundaryOk(buffer, found, end)) {
        from = found + 1;
        continue;
      }
      if (matches.length >= limit) {
        hitLimit = true;
        break;
      }
      matches.push({ start: found, end, patternIndex: 0 });
      from = end;
    }
    return { matches, hitLimit };
  }
}

// ─── Aho-Corasick multi-pattern matcher ───────────────────────────────────

interface AcNode {
  next: Map<number, number>;
  fail: number;
  output: number[];
}

class AhoCorasickMatcher implements CompiledMatcher {
  public readonly kind = 'multi_literal' as const;
  public readonly patternCount: number;
  private readonly nodes: AcNode[];
  private readonly caseSensitive: boolean;
  private readonly wholeWord: boolean;

  constructor(patterns: readonly Buffer[], caseSensitive: boolean, wholeWord: boolean) {
    this.patternCount = patterns.length;
    this.caseSensitive = caseSensitive;
    this.wholeWord = wholeWord;
    this.nodes = [{ next: new Map(), fail: 0, output: [] }];
    for (let patternIndex = 0; patternIndex < patterns.length; patternIndex += 1) {
      const pattern = patterns[patternIndex] ?? Buffer.alloc(0);
      let nodeIndex = 0;
      for (let index = 0; index < pattern.length; index += 1) {
        const byte = pattern[index] ?? 0;
        const current = this.nodes[nodeIndex];
        if (!current) break;
        const existing = current.next.get(byte);
        if (existing !== undefined) {
          nodeIndex = existing;
          continue;
        }
        const created = this.nodes.length;
        this.nodes.push({ next: new Map(), fail: 0, output: [] });
        current.next.set(byte, created);
        nodeIndex = created;
      }
      const terminal = this.nodes[nodeIndex];
      if (terminal) terminal.output.push(patternIndex);
    }
    this.buildFailureLinks();
  }

  private buildFailureLinks(): void {
    const queue: number[] = [];
    const root = this.nodes[0];
    if (!root) return;
    for (const child of root.next.values()) {
      const node = this.nodes[child];
      if (node) {
        node.fail = 0;
        queue.push(child);
      }
    }
    let head = 0;
    while (head < queue.length) {
      const currentIndex = queue[head];
      head += 1;
      const current = currentIndex === undefined ? undefined : this.nodes[currentIndex];
      if (!current) continue;
      for (const [byte, childIndex] of current.next) {
        const child = this.nodes[childIndex];
        if (!child) continue;
        let fallback = current.fail;
        for (;;) {
          const fallbackNode = this.nodes[fallback];
          const nextState = fallbackNode?.next.get(byte);
          if (nextState !== undefined) {
            child.fail = nextState;
            break;
          }
          if (fallback === 0) {
            child.fail = 0;
            break;
          }
          fallback = this.nodes[fallback]?.fail ?? 0;
        }
        const failNode = this.nodes[child.fail];
        if (failNode && failNode.output.length > 0) child.output.push(...failNode.output);
        queue.push(childIndex);
      }
    }
  }

  private nextState(state: number, byte: number): number {
    let current = state;
    for (;;) {
      const node = this.nodes[current];
      const next = node?.next.get(byte);
      if (next !== undefined) return next;
      if (current === 0) return 0;
      current = node?.fail ?? 0;
    }
  }

  public find(buffer: Buffer, limit = Number.MAX_SAFE_INTEGER): MatcherResult {
    const haystack = this.caseSensitive ? buffer : asciiLower(buffer);
    const matches: RawMatch[] = [];
    let state = 0;
    let hitLimit = false;
    for (let index = 0; index < haystack.length; index += 1) {
      const byte = haystack[index] ?? 0;
      state = this.nextState(state, byte);
      const node = this.nodes[state];
      if (!node || node.output.length === 0) continue;
      for (const patternIndex of node.output) {
        const patternLength = this.patternLengths?.[patternIndex];
        if (patternLength === undefined) continue;
        const start = index - patternLength + 1;
        if (start < 0) continue;
        const end = index + 1;
        if (this.wholeWord && !boundaryOk(buffer, start, end)) continue;
        if (matches.length >= limit) {
          hitLimit = true;
          return { matches, hitLimit };
        }
        matches.push({ start, end, patternIndex });
      }
    }
    return { matches, hitLimit };
  }

  private patternLengths: number[] | undefined;

  public setPatternLengths(lengths: number[]): void {
    this.patternLengths = lengths;
  }
}

// ─── Regex matcher ────────────────────────────────────────────────────────

const ALLOWED_REGEX_FLAGS = new Set(['i', 'm', 's', 'u']);

function validateRegexFlags(flags: string | undefined): string {
  const value = flags ?? '';
  const seen = new Set<string>();
  for (const flag of value) {
    if (!ALLOWED_REGEX_FLAGS.has(flag)) {
      throw new SearchValidationError(`unsupported regex flag "${flag}"; allowed flags are i, m, s, u`);
    }
    if (seen.has(flag)) throw new SearchValidationError(`duplicate regex flag "${flag}"`);
    seen.add(flag);
  }
  return value;
}

class RegexMatcher implements CompiledMatcher {
  public readonly kind = 'regex' as const;
  public readonly patternCount: number;
  private readonly regexes: RegExp[];
  private readonly multiline: boolean;

  constructor(patterns: readonly string[], flags: string, multiline: boolean) {
    this.patternCount = patterns.length;
    this.multiline = multiline;
    this.regexes = patterns.map((pattern, index) => {
      try {
        return new RegExp(pattern, `${flags}g`);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new SearchValidationError(`invalid regex in pattern ${index}: ${message}`);
      }
    });
  }

  public find(buffer: Buffer, limit = Number.MAX_SAFE_INTEGER): MatcherResult {
    const text = buffer.toString('utf8');
    if (this.multiline) return this.findWholeText(buffer, text, limit);
    return this.findPerLine(buffer, text, limit);
  }

  private findPerLine(buffer: Buffer, text: string, limit: number): MatcherResult {
    const lineStarts = computeLineStartBytes(buffer);
    const lines = text.split('\n');
    const matches: RawMatch[] = [];
    let hitLimit = false;
    for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
      let line = lines[lineIndex] ?? '';
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (line.length === 0) continue;
      const lineByteStart = lineStarts[lineIndex] ?? 0;
      for (let patternIndex = 0; patternIndex < this.regexes.length; patternIndex += 1) {
        const regex = this.regexes[patternIndex];
        if (!regex) continue;
        regex.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = regex.exec(line)) !== null) {
          const matchedText = match[0];
          const charIndex = match.index;
          if (matches.length >= limit) {
            hitLimit = true;
            return { matches, hitLimit };
          }
          const startByte = lineByteStart + Buffer.byteLength(line.slice(0, charIndex));
          const endByte = startByte + Buffer.byteLength(matchedText);
          matches.push({ start: startByte, end: endByte, patternIndex });
          if (matchedText.length === 0) {
            regex.lastIndex = Math.min(regex.lastIndex + 1, line.length + 1);
            if (regex.lastIndex > line.length) break;
          }
        }
      }
    }
    sortMatches(matches);
    return { matches, hitLimit };
  }

  private findWholeText(buffer: Buffer, text: string, limit: number): MatcherResult {
    const lineStarts = computeLineStartBytes(buffer);
    const charLineStarts = computeLineStartChars(text);
    const matches: RawMatch[] = [];
    let hitLimit = false;
    for (let patternIndex = 0; patternIndex < this.regexes.length; patternIndex += 1) {
      const regex = this.regexes[patternIndex];
      if (!regex) continue;
      regex.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = regex.exec(text)) !== null) {
        const matchedText = match[0];
        const startChar = match.index;
        if (matches.length >= limit) {
          hitLimit = true;
          return { matches, hitLimit };
        }
        const startByte = charToByte(text, startChar, charLineStarts, lineStarts);
        const endByte = charToByte(text, startChar + matchedText.length, charLineStarts, lineStarts);
        matches.push({ start: startByte, end: endByte, patternIndex });
        if (matchedText.length === 0) {
          regex.lastIndex = Math.min(regex.lastIndex + 1, text.length + 1);
          if (regex.lastIndex > text.length) break;
        }
      }
    }
    sortMatches(matches);
    return { matches, hitLimit };
  }
}

function sortMatches(matches: RawMatch[]): void {
  matches.sort((a, b) => a.start - b.start || a.patternIndex - b.patternIndex || a.end - b.end);
}

export function computeLineStartBytes(buffer: Buffer): number[] {
  const starts: number[] = [0];
  for (let index = 0; index < buffer.length; index += 1) {
    if (buffer[index] === 10) starts.push(index + 1);
  }
  return starts;
}

export function computeLineStartChars(text: string): number[] {
  const starts: number[] = [0];
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 10) starts.push(index + 1);
  }
  return starts;
}

export function lineIndexForOffset(lineStarts: readonly number[], byteOffset: number): number {
  let low = 0;
  let high = lineStarts.length - 1;
  while (low < high) {
    const mid = Math.floor((low + high + 1) / 2);
    if ((lineStarts[mid] ?? 0) <= byteOffset) low = mid;
    else high = mid - 1;
  }
  return low;
}

function charToByte(text: string, charIndex: number, charLineStarts: readonly number[], lineByteStarts: readonly number[]): number {
  const lineIndex = lineIndexForOffset(charLineStarts, charIndex);
  const lineCharStart = charLineStarts[lineIndex] ?? 0;
  const lineByteStart = lineByteStarts[lineIndex] ?? 0;
  return lineByteStart + Buffer.byteLength(text.slice(lineCharStart, charIndex));
}

// ─── Unicode word path and compilation ────────────────────────────────────

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

class UnicodeWordMatcher implements CompiledMatcher {
  public readonly kind = 'literal' as const;
  public readonly patternCount: number;
  private readonly regexes: RegExp[];

  constructor(patterns: readonly string[], caseSensitive: boolean) {
    this.patternCount = patterns.length;
    const flags = caseSensitive ? 'gu' : 'giu';
    this.regexes = patterns.map((pattern) => {
      try {
        return new RegExp(`(?<![\\p{L}\\p{N}_$])${escapeRegExp(pattern)}(?![\\p{L}\\p{N}_$])`, flags);
      } catch (error) {
        throw new SearchValidationError(error instanceof Error ? error.message : String(error));
      }
    });
  }

  public find(buffer: Buffer, limit = Number.MAX_SAFE_INTEGER): MatcherResult {
    const text = buffer.toString('utf8');
    const lineStarts = computeLineStartBytes(buffer);
    const charLineStarts = computeLineStartChars(text);
    const matches: RawMatch[] = [];
    let hitLimit = false;
    for (let patternIndex = 0; patternIndex < this.regexes.length; patternIndex += 1) {
      const regex = this.regexes[patternIndex];
      if (!regex) continue;
      regex.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = regex.exec(text)) !== null) {
        if (matches.length >= limit) {
          hitLimit = true;
          return { matches, hitLimit };
        }
        const start = charToByte(text, match.index, charLineStarts, lineStarts);
        const end = charToByte(text, match.index + match[0].length, charLineStarts, lineStarts);
        matches.push({ start, end, patternIndex });
        if (match[0].length === 0) regex.lastIndex += 1;
      }
    }
    sortMatches(matches);
    return { matches, hitLimit };
  }
}

export function compileMatcher(options: MatcherOptions): CompiledMatcher {
  const patterns = validatePatterns(options.patterns);
  const mode = options.mode ?? (patterns.length > 1 ? 'multi' : 'literal');
  const caseSensitive = options.caseSensitive !== false;
  const wholeWord = options.wholeWord === true || mode === 'word';

  if (mode === 'regex') {
    const flags = validateRegexFlags(options.regexFlags);
    return new RegexMatcher(patterns, flags, options.multiline === true);
  }

  if (options.unicodeWord === true) {
    return new UnicodeWordMatcher(patterns, caseSensitive);
  }

  if (patterns.length === 1) {
    const pattern = patterns[0] ?? '';
    const needle = caseSensitive ? Buffer.from(pattern, 'utf8') : asciiLower(Buffer.from(pattern, 'utf8'));
    return new LiteralMatcher(needle, caseSensitive, wholeWord);
  }

  const buffers = patterns.map((pattern) => {
    const raw = Buffer.from(pattern, 'utf8');
    return caseSensitive ? raw : asciiLower(raw);
  });
  const matcher = new AhoCorasickMatcher(buffers, caseSensitive, wholeWord);
  matcher.setPatternLengths(buffers.map((buffer) => buffer.length));
  return matcher;
}

/**
 * Run a compiled matcher and return only the matches, capped by `limit`.
 * The safe default keeps memory bounded even for dense matches.
 */
export function findMatches(matcher: CompiledMatcher, buffer: Buffer, limit = 10_000): MatcherResult {
  return matcher.find(buffer, limit);
}
