/**
 * Resilient JSON Parser & Extractor
 *
 * Handles common model formatting slips without changing intended semantics:
 *  - Stripping markdown code fences (```json ... ``` or ``` ... ```)
 *  - Extracting JSON object/array substrings embedded in chat/prose
 *  - Unquoted or single-quoted keys and string values
 *  - Trailing commas in objects and arrays
 *  - Python literal values: True -> true, False -> false, None -> null
 *  - JavaScript/C-style single-line and multi-line comments
 *  - Unescaped newlines in raw multi-line strings
 *  - Balances unclosed trailing brackets/braces from cleanly truncated JSON
 */

export interface JsonRepairResult {
  parsed: unknown;
  repaired: string;
  repairs: string[];
  isRepaired: boolean;
  success: boolean;
  error?: string;
}

/**
 * Remove reasoning tags emitted by thinking models (<think>...</think>, etc.)
 * so braces inside thoughts do not corrupt JSON extraction.
 */
export function stripReasoningBlocks(text: string): string {
  if (!/<(?:think|thinking|reasoning|thought)\b/i.test(text)) return text;
  return text
    .replace(/<(think|thinking|reasoning|thought)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<(think|thinking|reasoning|thought)\b[^>]*>[\s\S]*$/gi, '')
    .trim();
}

/**
 * Remove markdown code blocks if the entire or partial string is wrapped in them.
 */
export function stripMarkdownFences(text: string): string {
  const trimmed = stripReasoningBlocks(text).trim();
  const match = trimmed.match(/^```(?:json|jsonc|tool|javascript|python)?\s*([\s\S]*?)\s*```$/i);
  if (match) {
    return match[1].trim();
  }
  return trimmed;
}

/**
 * Extract a candidate JSON object or array substring from prose.
 */
export function extractJsonSubstring(text: string): string {
  const stripped = stripMarkdownFences(text);
  const firstBrace = stripped.indexOf('{');
  const firstBracket = stripped.indexOf('[');

  let start = -1;
  let isObject = true;

  if (firstBrace !== -1 && (firstBracket === -1 || firstBrace < firstBracket)) {
    start = firstBrace;
    isObject = true;
  } else if (firstBracket !== -1) {
    start = firstBracket;
    isObject = false;
  }

  if (start === -1) return stripped;

  const targetClose = isObject ? '}' : ']';
  const lastClose = stripped.lastIndexOf(targetClose);

  if (lastClose > start) {
    return stripped.slice(start, lastClose + 1);
  }

  return stripped.slice(start);
}

const VALID_SINGLE_JSON_ESCAPES = new Set(['"', '\\', '/', 'b', 'f', 'n', 'r', 't']);

/**
 * Normalize backslashes inside double-quoted JSON strings.
 *
 * Only the JSON escape set plus `\uXXXX` (exactly four hex digits) is valid.
 * Invalid sequences such as `\usepackage` or a short `\u00` are escaped as
 * literal text instead of leaving the whole value unparsable. A lone trailing
 * backslash is left for the unclosed-string cleanup.
 */
function normalizeInvalidJsonEscapes(input: string): { value: string; changed: boolean } {
  let out = '';
  let inString = false;
  let changed = false;

  for (let i = 0; i < input.length; i += 1) {
    const char = input[i]!;
    if (!inString) {
      out += char;
      if (char === '"') inString = true;
      continue;
    }
    if (char === '"') {
      out += char;
      inString = false;
      continue;
    }
    if (char !== '\\') {
      out += char;
      continue;
    }
    const next = input[i + 1];
    if (next === undefined) {
      out += '\\';
      continue;
    }
    if (next === 'u') {
      const digits = input.slice(i + 2, i + 6);
      if (/^[0-9a-fA-F]{4}$/.test(digits)) {
        out += `\\u${digits}`;
        i += 5;
        continue;
      }
      out += '\\\\';
      changed = true;
      continue;
    }
    if (VALID_SINGLE_JSON_ESCAPES.has(next)) {
      out += `\\${next}`;
      i += 1;
      continue;
    }
    out += '\\\\';
    changed = true;
  }

  return { value: out, changed };
}

/**
 * Escape raw control characters (newlines, tabs) inside single- or double-quoted strings
 * without altering structural whitespace outside strings.
 */
function escapeRawControlsInStrings(input: string): { value: string; changed: boolean } {
  let out = '';
  let quoteChar: '"' | "'" | null = null;
  let escaped = false;
  let changed = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (quoteChar !== null) {
      if (escaped) {
        out += ch;
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        out += ch;
        escaped = true;
        continue;
      }
      if (ch === quoteChar) {
        quoteChar = null;
        out += ch;
        continue;
      }
      if (ch === '\n') {
        out += '\\n';
        changed = true;
        continue;
      }
      if (ch === '\r') {
        out += '\\r';
        changed = true;
        continue;
      }
      if (ch === '\t') {
        out += '\\t';
        changed = true;
        continue;
      }
      out += ch;
      continue;
    }

    if (ch === '"' || ch === "'") {
      quoteChar = ch;
    }
    out += ch;
  }

  return { value: out, changed };
}

/**
 * Transform only segments outside string literals (double- or optionally single-quoted).
 */
function mapOutsideStrings(
  input: string,
  transform: (outside: string) => string,
  includeSingleQuotes = false,
): string {
  const parts: string[] = [];
  let cursor = 0;
  let quoteChar: '"' | "'" | null = null;
  let escaped = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (quoteChar !== null) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === quoteChar) {
        quoteChar = null;
        parts.push(input.slice(cursor, i + 1));
        cursor = i + 1;
      }
      continue;
    }
    if (ch === '"' || (includeSingleQuotes && ch === "'")) {
      if (i > cursor) parts.push(transform(input.slice(cursor, i)));
      cursor = i;
      quoteChar = ch;
    }
  }

  if (cursor < input.length) {
    parts.push(quoteChar !== null ? input.slice(cursor) : transform(input.slice(cursor)));
  }
  return parts.join('');
}

/**
 * Convert single-quoted JSON keys/values outside double-quoted strings to double-quoted
 * strings, escaping unescaped double quotes inside them.
 */
function normalizeSingleQuotedStrings(input: string): string {
  let out = '';
  let inDouble = false;
  let escaped = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (inDouble) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }

    if (ch === '"') {
      inDouble = true;
      out += ch;
      continue;
    }

    if (ch === "'") {
      let inner = '';
      let closed = false;
      let sqEscaped = false;
      let j = i + 1;
      for (; j < input.length; j++) {
        const c = input[j]!;
        if (sqEscaped) {
          inner += c === "'" ? "'" : `\\${c}`;
          sqEscaped = false;
          continue;
        }
        if (c === '\\') {
          sqEscaped = true;
          continue;
        }
        if (c === "'") {
          closed = true;
          break;
        }
        if (c === '"') {
          inner += '\\"';
          continue;
        }
        inner += c;
      }
      if (closed) {
        out += `"${inner}"`;
        i = j;
        continue;
      }
    }

    out += ch;
  }

  return out;
}

/**
 * Replace string literals with quote-wrapped placeholders so a structural
 * repair cannot rewrite their contents. `restore` puts the originals back.
 */
function maskStringLiterals(input: string): { text: string; restore: (masked: string) => string } {
  const literals: string[] = [];
  let text = '';
  let index = 0;
  while (index < input.length) {
    const char = input[index];
    if (char !== '"') {
      text += char;
      index += 1;
      continue;
    }
    let cursor = index + 1;
    let escaped = false;
    while (cursor < input.length) {
      const next = input[cursor];
      if (escaped) {
        escaped = false;
        cursor += 1;
        continue;
      }
      if (next === '\\') {
        escaped = true;
        cursor += 1;
        continue;
      }
      if (next === '"') {
        cursor += 1;
        break;
      }
      cursor += 1;
    }
    literals.push(input.slice(index, cursor));
    text += `"__JSONSTR${literals.length - 1}__"`;
    index = cursor;
  }
  return {
    text,
    restore: (masked: string) => masked.replace(/"__JSONSTR(\d+)__"/g, (_match, id: string) => literals[Number(id)]),
  };
}

/**
 * Apply deterministic syntax repairs to a malformed JSON string.
 */
export function repairJsonString(raw: string): { repaired: string; repairs: string[] } {
  const repairs: string[] = [];
  let s = stripMarkdownFences(raw).trim();

  // If text has outer prose, extract candidate JSON
  const extracted = extractJsonSubstring(s);
  if (extracted !== s && (extracted.startsWith('{') || extracted.startsWith('['))) {
    repairs.push('extracted_json_from_prose');
    s = extracted;
  }

  // Normalize raw control characters inside string literals before structural repairs.
  const ctrl = escapeRawControlsInStrings(s);
  if (ctrl.changed) {
    repairs.push('escaped_raw_string_controls');
    s = ctrl.value;
  }

  // 1. Strip comments (// ... and /* ... */) outside both single and double string literals
  const commentStripped = mapOutsideStrings(
    s,
    (chunk) =>
      chunk
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/(^|[^:])\/\/[^\r\n]*/g, '$1'),
    true,
  );
  if (commentStripped !== s) {
    repairs.push('stripped_comments');
    s = commentStripped;
  }

  // 2. Single-quoted strings to double-quoted strings before outside-string repairs
  if (s.includes("'")) {
    const singleQuoteFixed = normalizeSingleQuotedStrings(s);
    if (singleQuoteFixed !== s) {
      repairs.push('normalized_single_quotes');
      s = singleQuoteFixed;
    }
  }

  // 2b. Normalize invalid backslash escapes inside double-quoted strings, so
  //     text like "\usepackage" survives as a literal instead of failing JSON.parse.
  const escapeFixed = normalizeInvalidJsonEscapes(s);
  if (escapeFixed.changed) {
    repairs.push('escaped_invalid_json_escapes');
    s = escapeFixed.value;
  }

  // 3. Python boolean and None literals outside double-quoted string literals
  const pythonFixed = mapOutsideStrings(s, (chunk) =>
    chunk.replace(/\b(True|False|None)\b/g, (match) => {
      repairs.push(`fixed_python_literal:${match}`);
      if (match === 'True') return 'true';
      if (match === 'False') return 'false';
      return 'null';
    }),
  );
  s = pythonFixed;

  // 4. Fix trailing commas before closing braces/brackets outside string literals
  const trailingCommaFixed = mapOutsideStrings(s, (chunk) => chunk.replace(/,\s*([}\]])/g, '$1'));
  if (trailingCommaFixed !== s) {
    repairs.push('removed_trailing_commas');
    s = trailingCommaFixed;
  }

  // 5. Unquoted object keys outside double-quoted strings
  const unquotedKeyFixed = mapOutsideStrings(s, (chunk) =>
    chunk.replace(
      /([{,]\s*)([a-zA-Z_$][a-zA-Z0-9_$-]*)\s*:/g,
      (_match, prefix, key) => `${prefix}"${key}":`,
    ),
  );
  if (unquotedKeyFixed !== s) {
    repairs.push('quoted_unquoted_keys');
    s = unquotedKeyFixed;
  }

  // 6. Missing commas and bare word values. Both only appear in JSON that has
  //    already failed to parse, so a deterministic correction is safe. String
  //    literals are masked first so their contents are never rewritten.
  const masked = maskStringLiterals(s);
  let structural = masked.text.replace(/([}\]])(\s*)(?=["{[])/g, '$1,$2');
  structural = structural.replace(/([^\s{[,])(\s*\n\s*)(?="[^"]*"\s*:)/g, '$1,$2');
  if (structural !== masked.text) {
    repairs.push('inserted_missing_commas');
    s = masked.restore(structural);
  }
  const withBareValues = maskStringLiterals(s);
  const quotedBareValues = withBareValues.text.replace(
    /(:\s*)([A-Za-z_][A-Za-z0-9_.-]*)(\s*[,}\]])/g,
    (match, prefix: string, word: string, suffix: string) => {
      if (word === 'true' || word === 'false' || word === 'null') return match;
      repairs.push(`quoted_bare_value:${word}`);
      return `${prefix}"${word}"${suffix}`;
    },
  );
  if (quotedBareValues !== withBareValues.text) {
    s = withBareValues.restore(quotedBareValues);
  }

  // 7. Close unclosed strings and delimiters in LIFO nesting order
  const openStack: Array<'{' | '['> = [];
  let inString = false;
  let escape = false;

  for (let i = 0; i < s.length; i++) {
    const char = s[i];
    if (escape) {
      escape = false;
      continue;
    }
    if (char === '\\') {
      escape = true;
      continue;
    }
    if (char === '"') {
      inString = !inString;
      continue;
    }
    if (!inString) {
      if (char === '{' || char === '[') {
        openStack.push(char);
      } else if (char === '}' && openStack[openStack.length - 1] === '{') {
        openStack.pop();
      } else if (char === ']' && openStack[openStack.length - 1] === '[') {
        openStack.pop();
      }
    }
  }

  if (inString) {
    if (escape) s = s.slice(0, -1);
    s += '"';
    repairs.push('closed_unclosed_string');
  }

  if (openStack.length > 0) {
    s = s.replace(/,\s*$/, '');
    while (openStack.length > 0) {
      const opener = openStack.pop();
      if (opener === '[') {
        s += ']';
        repairs.push('closed_unclosed_bracket');
      } else {
        s += '}';
        repairs.push('closed_unclosed_brace');
      }
    }
  }

  return { repaired: s, repairs };
}

/**
 * Resilient parse helper: parses any value or string, attempting progressive repair.
 */
export function parseAndRepairJson(value: unknown): JsonRepairResult {
  // If already an object or array, return immediately
  if (value !== null && typeof value === 'object') {
    return {
      parsed: value,
      repaired: JSON.stringify(value),
      repairs: [],
      isRepaired: false,
      success: true,
    };
  }

  if (typeof value !== 'string') {
    return {
      parsed: value,
      repaired: String(value),
      repairs: [],
      isRepaired: false,
      success: false,
      error: `Expected string or object, received ${typeof value}`,
    };
  }

  const raw = value.trim();
  if (!raw) {
    return {
      parsed: {},
      repaired: '{}',
      repairs: ['defaulted_empty_string_to_object'],
      isRepaired: true,
      success: true,
    };
  }

  // Attempt standard JSON.parse first
  try {
    const parsed = JSON.parse(raw);
    return {
      parsed,
      repaired: raw,
      repairs: [],
      isRepaired: false,
      success: true,
    };
  } catch {
    // Proceed to repair
  }

  // Attempt repair pipeline
  const { repaired, repairs } = repairJsonString(raw);
  try {
    const parsed = JSON.parse(repaired);
    return {
      parsed,
      repaired,
      repairs,
      isRepaired: repairs.length > 0,
      success: true,
    };
  } catch (err) {
    // Second fallback: try extracting between first { and last }
    const firstBrace = raw.indexOf('{');
    const lastBrace = raw.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      const slice = raw.slice(firstBrace, lastBrace + 1);
      const subRepair = repairJsonString(slice);
      try {
        const parsed = JSON.parse(subRepair.repaired);
        return {
          parsed,
          repaired: subRepair.repaired,
          repairs: [...repairs, 'extracted_brace_slice', ...subRepair.repairs],
          isRepaired: true,
          success: true,
        };
      } catch {
        /* fall through */
      }
    }

    return {
      parsed: null,
      repaired,
      repairs,
      isRepaired: repairs.length > 0,
      success: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Convenient typed wrapper around parseAndRepairJson.
 */
export function safeParseJson<T = unknown>(value: unknown): { success: boolean; parsed: T | null; error?: string } {
  const result = parseAndRepairJson(value);
  if (result.success) {
    return { success: true, parsed: result.parsed as T };
  }
  return { success: false, parsed: null, error: result.error };
}
