export type CodeTokenType =
  | 'plain'
  | 'keyword'
  | 'string'
  | 'number'
  | 'function'
  | 'type'
  | 'comment'
  | 'operator'
  | 'property'
  | 'tag';

export interface CodeToken {
  type: CodeTokenType;
  text: string;
}

const MAX_HIGHLIGHT_LINES = 600;
const MAX_HIGHLIGHT_CHARS = 60_000;

const C_LIKE_KEYWORDS = new Set([
  'abstract', 'as', 'async', 'await', 'break', 'case', 'catch', 'class', 'const',
  'continue', 'debugger', 'default', 'defer', 'delete', 'do', 'else', 'enum',
  'export', 'extends', 'false', 'finally', 'fn', 'for', 'from', 'func', 'function',
  'go', 'goto', 'if', 'impl', 'implements', 'import', 'in', 'instanceof', 'interface',
  'let', 'match', 'mod', 'mut', 'namespace', 'new', 'null', 'of', 'package',
  'private', 'protected', 'pub', 'public', 'readonly', 'return', 'select', 'self',
  'static', 'struct', 'super', 'switch', 'this', 'throw', 'trait', 'true', 'try',
  'type', 'typeof', 'undefined', 'use', 'var', 'void', 'where', 'while', 'with', 'yield',
]);

const PY_KEYWORDS = new Set([
  'False', 'None', 'True', 'and', 'as', 'assert', 'async', 'await', 'break',
  'class', 'continue', 'def', 'del', 'elif', 'else', 'except', 'finally', 'for',
  'from', 'global', 'if', 'import', 'in', 'is', 'lambda', 'nonlocal', 'not',
  'or', 'pass', 'raise', 'return', 'self', 'try', 'while', 'with', 'yield',
]);

const SQL_KEYWORDS = new Set([
  'add', 'all', 'alter', 'and', 'as', 'asc', 'between', 'by', 'case', 'check',
  'column', 'constraint', 'create', 'default', 'delete', 'desc', 'distinct',
  'drop', 'else', 'end', 'exists', 'false', 'foreign', 'from', 'full', 'group',
  'having', 'in', 'index', 'inner', 'insert', 'into', 'is', 'join', 'key', 'left',
  'like', 'limit', 'not', 'null', 'offset', 'on', 'or', 'order', 'outer', 'primary',
  'references', 'right', 'select', 'set', 'table', 'then', 'true', 'union',
  'unique', 'update', 'values', 'when', 'where', 'with',
]);

const BASH_KEYWORDS = new Set([
  'case', 'do', 'done', 'elif', 'else', 'esac', 'export', 'fi', 'for', 'function',
  'if', 'in', 'local', 'readonly', 'return', 'select', 'then', 'until', 'while',
]);

type LangFamily = 'c_like' | 'python' | 'json' | 'sql' | 'bash' | 'markup' | 'css' | 'yaml' | 'plain';

function resolveFamily(language?: string): LangFamily {
  const norm = (language ?? '').trim().toLowerCase();
  if (!norm || norm === 'text' || norm === 'txt' || norm === 'plain' || norm === 'plaintext') {
    return 'plain';
  }
  if (['ts', 'tsx', 'js', 'jsx', 'typescript', 'javascript', 'mjs', 'cjs', 'rust', 'rs', 'go', 'golang', 'java', 'c', 'cpp', 'cs', 'csharp', 'swift', 'kotlin', 'php'].includes(norm)) {
    return 'c_like';
  }
  if (['py', 'python'].includes(norm)) return 'python';
  if (['json', 'jsonc', 'json5'].includes(norm)) return 'json';
  if (['sql', 'postgres', 'postgresql', 'mysql', 'sqlite'].includes(norm)) return 'sql';
  if (['sh', 'bash', 'zsh', 'shell', 'fish'].includes(norm)) return 'bash';
  if (['html', 'xml', 'svg', 'vue', 'svelte'].includes(norm)) return 'markup';
  if (['css', 'scss', 'less'].includes(norm)) return 'css';
  if (['yaml', 'yml', 'toml', 'ini', 'env'].includes(norm)) return 'yaml';
  return 'c_like';
}

function pushToken(out: CodeToken[], type: CodeTokenType, text: string): void {
  if (!text) return;
  const last = out[out.length - 1];
  if (last && last.type === type) {
    last.text += text;
  } else {
    out.push({ type, text });
  }
}

function scanQuoted(line: string, start: number, quote: string): number {
  let i = start + 1;
  while (i < line.length) {
    if (line[i] === '\\') {
      i += 2;
      continue;
    }
    if (line[i] === quote) return i + 1;
    i += 1;
  }
  return line.length;
}

function isIdentStart(ch: string): boolean {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_' || ch === '$';
}

function isIdentChar(ch: string): boolean {
  return isIdentStart(ch) || (ch >= '0' && ch <= '9');
}

function isDigit(ch: string): boolean {
  return ch >= '0' && ch <= '9';
}

function tokenizeMarkupLine(line: string): CodeToken[] {
  const tokens: CodeToken[] = [];
  let i = 0;
  while (i < line.length) {
    if (line.startsWith('<!--', i)) {
      const end = line.indexOf('-->', i + 4);
      const next = end === -1 ? line.length : end + 3;
      pushToken(tokens, 'comment', line.slice(i, next));
      i = next;
      continue;
    }
    if (line[i] === '<') {
      const close = line.indexOf('>', i + 1);
      const segment = close === -1 ? line.slice(i) : line.slice(i, close + 1);
      const match = /^<\/?([A-Za-z][\w:-]*)/.exec(segment);
      if (match) {
        const prefixLen = segment.startsWith('</') ? 2 : 1;
        pushToken(tokens, 'operator', segment.slice(0, prefixLen));
        pushToken(tokens, 'tag', match[1]);
        let j = prefixLen + match[1].length;
        while (j < segment.length) {
          if (segment[j] === '"' || segment[j] === "'") {
            const end = scanQuoted(segment, j, segment[j]);
            pushToken(tokens, 'string', segment.slice(j, end));
            j = end;
          } else if (isIdentStart(segment[j])) {
            let k = j + 1;
            while (k < segment.length && (isIdentChar(segment[k]) || segment[k] === '-')) k += 1;
            pushToken(tokens, 'property', segment.slice(j, k));
            j = k;
          } else {
            pushToken(tokens, 'operator', segment[j]);
            j += 1;
          }
        }
        i += segment.length;
        continue;
      }
    }
    let nextTag = line.indexOf('<', i + 1);
    if (nextTag === -1) nextTag = line.length;
    pushToken(tokens, 'plain', line.slice(i, nextTag));
    i = nextTag;
  }
  return tokens;
}

export function tokenizeCodeLines(code: string, language?: string): CodeToken[][] {
  const lines = code.split('\n');
  const family = resolveFamily(language);

  if (family === 'plain' || lines.length > MAX_HIGHLIGHT_LINES || code.length > MAX_HIGHLIGHT_CHARS) {
    return lines.map((line) => (line ? [{ type: 'plain', text: line }] : []));
  }

  if (family === 'markup') {
    return lines.map(tokenizeMarkupLine);
  }

  let inBlockComment = false;
  const kwSet =
    family === 'python'
      ? PY_KEYWORDS
      : family === 'sql'
        ? SQL_KEYWORDS
        : family === 'bash'
          ? BASH_KEYWORDS
          : C_LIKE_KEYWORDS;

  return lines.map((line) => {
    if (!line) return [];
    const tokens: CodeToken[] = [];
    let i = 0;

    while (i < line.length) {
      if (inBlockComment) {
        const end = line.indexOf('*/', i);
        if (end === -1) {
          pushToken(tokens, 'comment', line.slice(i));
          return tokens;
        }
        pushToken(tokens, 'comment', line.slice(i, end + 2));
        inBlockComment = false;
        i = end + 2;
        continue;
      }

      const ch = line[i];

      if (ch === ' ' || ch === '\t') {
        let j = i + 1;
        while (j < line.length && (line[j] === ' ' || line[j] === '\t')) j += 1;
        pushToken(tokens, 'plain', line.slice(i, j));
        i = j;
        continue;
      }

      if ((family === 'c_like' || family === 'css' || family === 'json') && ch === '/' && line[i + 1] === '/') {
        pushToken(tokens, 'comment', line.slice(i));
        break;
      }

      if ((family === 'c_like' || family === 'css') && ch === '/' && line[i + 1] === '*') {
        const end = line.indexOf('*/', i + 2);
        if (end === -1) {
          pushToken(tokens, 'comment', line.slice(i));
          inBlockComment = true;
          break;
        }
        pushToken(tokens, 'comment', line.slice(i, end + 2));
        i = end + 2;
        continue;
      }

      if ((family === 'python' || family === 'bash' || family === 'yaml') && ch === '#') {
        pushToken(tokens, 'comment', line.slice(i));
        break;
      }

      if (family === 'sql' && ch === '-' && line[i + 1] === '-') {
        pushToken(tokens, 'comment', line.slice(i));
        break;
      }

      if (ch === '"' || ch === "'" || (family === 'c_like' && ch === '`')) {
        const end = scanQuoted(line, i, ch);
        const rawStr = line.slice(i, end);
        let look = end;
        while (look < line.length && line[look] === ' ') look += 1;
        const isJsonKey = family === 'json' && line[look] === ':';
        pushToken(tokens, isJsonKey ? 'property' : 'string', rawStr);
        i = end;
        continue;
      }

      if (family === 'bash' && ch === '-' && line[i + 1] && isIdentStart(line[i + 1])) {
        let j = i + 2;
        while (j < line.length && (isIdentChar(line[j]) || line[j] === '-')) j += 1;
        pushToken(tokens, 'property', line.slice(i, j));
        i = j;
        continue;
      }

      if (isDigit(ch) || (ch === '0' && (line[i + 1] === 'x' || line[i + 1] === 'b'))) {
        let j = i + 1;
        while (j < line.length && /[0-9a-fA-FxXbBoO_.]/.test(line[j])) j += 1;
        pushToken(tokens, 'number', line.slice(i, j));
        i = j;
        continue;
      }

      if (isIdentStart(ch)) {
        let j = i + 1;
        while (j < line.length && (isIdentChar(line[j]) || (family === 'css' && line[j] === '-'))) {
          j += 1;
        }
        const word = line.slice(i, j);
        const cmp = family === 'sql' ? word.toLowerCase() : word;

        let look = j;
        while (look < line.length && line[look] === ' ') look += 1;
        const nextChar = line[look];
        const prevChar = i > 0 ? line[i - 1] : '';

        if (kwSet.has(cmp)) {
          pushToken(tokens, 'keyword', word);
        } else if (nextChar === ':' && (family === 'c_like' || family === 'css' || family === 'yaml')) {
          pushToken(tokens, 'property', word);
        } else if (nextChar === '(') {
          pushToken(tokens, 'function', word);
        } else if (word[0] >= 'A' && word[0] <= 'Z' && /[a-z]/.test(word)) {
          pushToken(tokens, 'type', word);
        } else if (prevChar === '.') {
          pushToken(tokens, 'property', word);
        } else {
          pushToken(tokens, 'plain', word);
        }
        i = j;
        continue;
      }

      if ('+-*/%=<>!&|^~?:;.,()[]{}'.includes(ch)) {
        pushToken(tokens, 'operator', ch);
        i += 1;
        continue;
      }

      pushToken(tokens, 'plain', ch);
      i += 1;
    }

    return tokens;
  });
}
