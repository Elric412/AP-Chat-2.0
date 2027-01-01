/**
 * Small TOML subset parser for Cargo.toml and pyproject.toml metadata.
 *
 * Supports tables, dotted keys, inline tables, arrays (including multiline),
 * basic/literal strings, booleans, and numbers. It is intentionally not a
 * full TOML 1.0 implementation and reports parse errors instead of guessing.
 */

export type TomlValue = string | number | boolean | TomlValue[] | { [key: string]: TomlValue };

export interface TomlParseResult {
  readonly ok: boolean;
  readonly value?: Record<string, TomlValue>;
  readonly error?: string;
}

interface Cursor {
  text: string;
  pos: number;
  line: number;
}

function fail(cursor: Cursor, message: string): never {
  throw new Error(`${message} at line ${cursor.line}`);
}

function skipWhitespace(cursor: Cursor, allowNewline = false): void {
  while (cursor.pos < cursor.text.length) {
    const ch = cursor.text[cursor.pos];
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      cursor.pos++;
    } else if (ch === '\n') {
      if (!allowNewline) return;
      cursor.line++;
      cursor.pos++;
    } else if (ch === '#') {
      while (cursor.pos < cursor.text.length && cursor.text[cursor.pos] !== '\n') cursor.pos++;
    } else return;
  }
}

function atLineEnd(cursor: Cursor): boolean {
  while (cursor.pos < cursor.text.length) {
    const ch = cursor.text[cursor.pos];
    if (ch === ' ' || ch === '\t' || ch === '\r') cursor.pos++;
    else if (ch === '#') {
      while (cursor.pos < cursor.text.length && cursor.text[cursor.pos] !== '\n') cursor.pos++;
      return true;
    } else return ch === '\n' || cursor.pos >= cursor.text.length;
  }
  return true;
}

function parseBasicString(cursor: Cursor): string {
  const quote = cursor.text[cursor.pos];
  cursor.pos++;
  let out = '';
  while (cursor.pos < cursor.text.length) {
    const ch = cursor.text[cursor.pos++];
    if (ch === quote) {
      // TOML literal strings cannot contain the quote.
      if (quote === "'") return out;
      // Triple quotes are not needed for package metadata; reject ambiguity.
      return out;
    }
    if (ch === '\n') fail(cursor, 'unterminated string');
    if (quote === '"' && ch === '\\') {
      const esc = cursor.text[cursor.pos++];
      const simple: Record<string, string> = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', '"': '"', '\\': '\\' };
      if (esc && esc in simple) {
        out += simple[esc];
      } else if (esc === 'u' || esc === 'U') {
        const length = esc === 'u' ? 4 : 8;
        const hex = cursor.text.slice(cursor.pos, cursor.pos + length);
        if (!/^[0-9a-fA-F]+$/.test(hex) || hex.length !== length) fail(cursor, 'invalid unicode escape');
        out += String.fromCodePoint(Number.parseInt(hex, 16));
        cursor.pos += length;
      } else {
        fail(cursor, 'invalid escape sequence');
      }
    } else {
      out += ch;
    }
  }
  fail(cursor, 'unterminated string');
}

function parseKeySegment(cursor: Cursor): string {
  skipWhitespace(cursor);
  const ch = cursor.text[cursor.pos];
  if (ch === '"' || ch === "'") return parseBasicString(cursor);
  const start = cursor.pos;
  while (cursor.pos < cursor.text.length && /[A-Za-z0-9_-]/.test(cursor.text[cursor.pos])) cursor.pos++;
  if (cursor.pos === start) fail(cursor, 'expected key');
  return cursor.text.slice(start, cursor.pos);
}

function parseDottedKey(cursor: Cursor): string[] {
  const parts = [parseKeySegment(cursor)];
  for (;;) {
    skipWhitespace(cursor);
    if (cursor.text[cursor.pos] !== '.') break;
    cursor.pos++;
    parts.push(parseKeySegment(cursor));
  }
  return parts;
}

function parseValue(cursor: Cursor): TomlValue {
  skipWhitespace(cursor, true);
  const ch = cursor.text[cursor.pos];
  if (ch === '"' || ch === "'") return parseBasicString(cursor);
  if (ch === '[') {
    cursor.pos++;
    const items: TomlValue[] = [];
    for (;;) {
      skipWhitespace(cursor, true);
      if (cursor.text[cursor.pos] === ']') {
        cursor.pos++;
        return items;
      }
      items.push(parseValue(cursor));
      skipWhitespace(cursor, true);
      if (cursor.text[cursor.pos] === ',') {
        cursor.pos++;
        continue;
      }
      if (cursor.text[cursor.pos] === ']') {
        cursor.pos++;
        return items;
      }
      fail(cursor, 'expected , or ] in array');
    }
  }
  if (ch === '{') {
    cursor.pos++;
    const obj: Record<string, TomlValue> = {};
    for (;;) {
      skipWhitespace(cursor, true);
      if (cursor.text[cursor.pos] === '}') {
        cursor.pos++;
        return obj;
      }
      const key = parseDottedKey(cursor);
      skipWhitespace(cursor, true);
      if (cursor.text[cursor.pos] !== '=') fail(cursor, 'expected = in inline table');
      cursor.pos++;
      const value = parseValue(cursor);
      assignPath(obj, key, value, cursor);
      skipWhitespace(cursor, true);
      if (cursor.text[cursor.pos] === ',') {
        cursor.pos++;
        continue;
      }
      if (cursor.text[cursor.pos] === '}') {
        cursor.pos++;
        return obj;
      }
      fail(cursor, 'expected , or } in inline table');
    }
  }
  if (ch === 't' || ch === 'f') {
    if (cursor.text.startsWith('true', cursor.pos)) {
      cursor.pos += 4;
      return true;
    }
    if (cursor.text.startsWith('false', cursor.pos)) {
      cursor.pos += 5;
      return false;
    }
  }
  const numberMatch = /^[+-]?(?:\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?)/.exec(cursor.text.slice(cursor.pos));
  if (numberMatch) {
    cursor.pos += numberMatch[0].length;
    const num = Number(numberMatch[0].replace(/_/g, ''));
    if (Number.isFinite(num)) return num;
  }
  fail(cursor, 'unsupported value');
}

function assignPath(root: Record<string, TomlValue>, parts: string[], value: TomlValue, cursor: Cursor): void {
  let target = root;
  for (let index = 0; index < parts.length - 1; index++) {
    const key = parts[index];
    const next = target[key];
    if (next === undefined) {
      target[key] = {};
      target = target[key] as Record<string, TomlValue>;
    } else if (typeof next === 'object' && next !== null && !Array.isArray(next)) {
      target = next as Record<string, TomlValue>;
    } else {
      fail(cursor, `key conflict for ${key}`);
    }
  }
  target[parts[parts.length - 1]] = value;
}

export function parseTomlSubset(text: string): TomlParseResult {
  const cursor: Cursor = { text, pos: 0, line: 1 };
  const root: Record<string, TomlValue> = {};
  let current = root;
  try {
    while (cursor.pos < text.length) {
      skipWhitespace(cursor, true);
      if (cursor.pos >= text.length) break;
      if (text[cursor.pos] === '\n') {
        cursor.pos++;
        cursor.line++;
        continue;
      }
      if (text[cursor.pos] === '[') {
        const arrayTable = text[cursor.pos + 1] === '[';
        cursor.pos += arrayTable ? 2 : 1;
        const parts = parseDottedKey(cursor);
        skipWhitespace(cursor);
        if (arrayTable) {
          if (text[cursor.pos] !== ']' || text[cursor.pos + 1] !== ']') fail(cursor, 'expected ]]');
          cursor.pos += 2;
          // Only the final table needs to be traversed; array tables are kept
          // as arrays of objects so dependency tables remain readable.
          let parent: Record<string, TomlValue> = root;
          for (let i = 0; i < parts.length - 1; i++) {
            const key = parts[i];
            const existing = parent[key];
            if (existing === undefined) {
              parent[key] = {};
              parent = parent[key] as Record<string, TomlValue>;
            } else if (Array.isArray(existing)) {
              parent = existing[existing.length - 1] as Record<string, TomlValue>;
            } else {
              parent = existing as Record<string, TomlValue>;
            }
          }
          const last = parts[parts.length - 1];
          let list = parent[last];
          if (list === undefined) {
            parent[last] = [];
            list = parent[last];
          }
          if (!Array.isArray(list)) fail(cursor, `table conflict for ${last}`);
          const entry: Record<string, TomlValue> = {};
          (list as TomlValue[]).push(entry);
          current = entry;
        } else {
          if (text[cursor.pos] !== ']') fail(cursor, 'expected ]');
          cursor.pos++;
          let target: Record<string, TomlValue> = root;
          for (const part of parts) {
            const next = target[part];
            if (next === undefined) {
              target[part] = {};
              target = target[part] as Record<string, TomlValue>;
            } else if (Array.isArray(next)) {
              target = next[next.length - 1] as Record<string, TomlValue>;
            } else if (typeof next === 'object' && next !== null) {
              target = next as Record<string, TomlValue>;
            } else {
              fail(cursor, `table conflict for ${part}`);
            }
          }
          current = target;
        }
        if (!atLineEnd(cursor)) fail(cursor, 'unexpected content after table header');
        continue;
      }
      const key = parseDottedKey(cursor);
      skipWhitespace(cursor);
      if (text[cursor.pos] !== '=') fail(cursor, 'expected =');
      cursor.pos++;
      const value = parseValue(cursor);
      assignPath(current, key, value, cursor);
      if (!atLineEnd(cursor)) fail(cursor, 'unexpected content after value');
    }
    return { ok: true, value: root };
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
}

export function tomlObject(value: unknown): Record<string, TomlValue> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, TomlValue>)
    : undefined;
}
