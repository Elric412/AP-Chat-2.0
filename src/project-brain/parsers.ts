/**
 * Syntax parsers.
 *
 * These are **syntactic** extractors, not compilers and not language servers.
 * They recognise declarations and imports with anchored patterns, count braces
 * to bound a declaration and stop there. That has three consequences, all made
 * explicit in the data rather than papered over:
 *
 *   - a declaration is a fact with a line range and confidence 1.0 *as a
 *     declaration match*; nothing is claimed about its type or meaning;
 *   - a reference is a heuristic, never a semantic resolution;
 *   - an invalid or partial file still parses, because a declaration we can see
 *     is still evidence.
 *
 * A SCIP-backed semantic provider can be layered behind `SyntaxParser` later
 * without changing any consumer: the registry records the parser id and
 * version on every symbol it produces.
 */

import type { SymbolKind, SymbolRecord } from './types';

export interface ParsedImport {
  specifier: string;
  line: number;
  named: string[];
}

export interface ParseResult {
  symbols: Array<Omit<SymbolRecord, 'id'>>;
  imports: ParsedImport[];
  exports: string[];
  parserId: string;
  parserVersion: string;
}

export interface SyntaxParser {
  id: string;
  version: string;
  languages: readonly string[];
  parse(input: { path: string; content: string; language: string }): ParseResult;
}

const registry: SyntaxParser[] = [];
/** Read-only view for diagnostics and provenance. */
export const PARSER_REGISTRY: readonly SyntaxParser[] = registry;

export function parserFor(language: string): SyntaxParser | null {
  return PARSER_REGISTRY.find((parser) => parser.languages.includes(language)) ?? null;
}

export function symbolId(file: string, kind: SymbolKind, name: string, container: string | null): string {
  return `${file}#${kind}:${container ? `${container}.` : ''}${name}`;
}

// ─── TypeScript / JavaScript ────────────────────────────────────────────

const TS_PARSER_ID = 'ts-regex';
const TS_PARSER_VERSION = '1.0.0';

function stripBlockComments(content: string): string {
  return content.replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, ' '));
}

function docBefore(lines: string[], index: number): string | null {
  const collected: string[] = [];
  let cursor = index - 1;
  // A single-line trailing comment on the same declaration line is not a doc.
  while (cursor >= 0 && collected.length < 12) {
    const line = lines[cursor].trim();
    if (!line) {
      if (collected.length === 0) {
        cursor -= 1;
        continue;
      }
      break;
    }
    if (line.endsWith('*/')) {
      const block: string[] = [];
      while (cursor >= 0) {
        block.unshift(lines[cursor]);
        if (lines[cursor].includes('/*')) break;
        cursor -= 1;
      }
      collected.unshift(...block);
      break;
    }
    if (line.startsWith('//') || line.startsWith('#')) {
      collected.unshift(line);
      cursor -= 1;
      continue;
    }
    break;
  }
  if (collected.length === 0) return null;
  const text = collected
    .join('\n')
    .replace(/^\s*\/\*\*?|\*\/\s*$/gm, '')
    .replace(/^\s*\*\s?/gm, '')
    .replace(/^\s*\/\/\s?/gm, '')
    .replace(/^\s*#\s?/gm, '')
    .trim();
  return text ? text.slice(0, 1_000) : null;
}

const TS_DECLARATORS: ReadonlyArray<{ pattern: RegExp; kind: SymbolKind }> = [
  { pattern: /^\s*(export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/, kind: 'function' },
  { pattern: /^\s*(export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/, kind: 'class' },
  { pattern: /^\s*(export\s+)?interface\s+([A-Za-z_$][\w$]*)/, kind: 'interface' },
  { pattern: /^\s*(export\s+)?type\s+([A-Za-z_$][\w$]*)\s*=/, kind: 'type' },
  { pattern: /^\s*(export\s+)?(?:const\s+)?enum\s+([A-Za-z_$][\w$]*)/, kind: 'enum' },
  { pattern: /^\s*(export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*(?::[^=]+)?=>/, kind: 'function' },
  { pattern: /^\s*(export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*[:=]/, kind: 'variable' },
];
const TS_METHOD_PATTERN = /^\s{2,}(?:(?:public|private|protected|static|async|readonly|override|get|set)\s+)*([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\([^)]*\)\s*(?::\s*[^{]+)?\{/;
const TS_CONTROL_KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'constructor', 'return', 'function', 'else']);
const TS_IMPORT_SOURCES = [
  /import\s+(?:type\s+)?(?:[\w$*{}\s,]+?\s+from\s+)?['"]([^'"]+)['"]/g,
  /(?:require|import)\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
];

/** Scan from `start` to the matching closing brace; tolerate unbalanced input. */
function braceEnd(lines: string[], start: number): number {
  let depth = 0;
  let sawBrace = false;
  const limit = Math.min(lines.length, start + 500);
  for (let index = start; index < limit; index += 1) {
    const line = lines[index];
    for (let i = 0; i < line.length; i += 1) {
      const ch = line.charCodeAt(i);
      if (ch === 123) {
        sawBrace = true;
        depth += 1;
      } else if (ch === 125) {
        depth -= 1;
      }
    }
    if (sawBrace && depth <= 0) return index + 1;
  }
  return start + 1;
}

function parseTsLike(path: string, content: string, language: string): ParseResult {
  const stripped = stripBlockComments(content);
  const lines = content.split(/\r?\n/);
  const codeLines = stripped.split(/\r?\n/);
  const symbols: ParseResult['symbols'] = [];
  const exports = new Set<string>();
  const imports: ParsedImport[] = [];
  const seenTopLevel = new Set<string>();
  const seenMethods = new Set<string>();
  const seenImports = new Set<string>();

  const classRanges: Array<{ name: string; start: number; end: number }> = [];

  for (let index = 0; index < codeLines.length; index += 1) {
    const line = codeLines[index];
    if (!line.trim()) continue;
    for (const { pattern, kind } of TS_DECLARATORS) {
      const match = pattern.exec(line);
      if (!match) continue;
      const exported = Boolean(match[1]) || /^\s*export\b/.test(line);
      const name = match[2];
      if (!name) continue;
      const topKey = `${name}:${index + 1}`;
      if (seenTopLevel.has(topKey)) continue;
      seenTopLevel.add(topKey);
      const end = kind === 'function' || kind === 'class' || kind === 'interface' || kind === 'enum' ? braceEnd(codeLines, index) : index + 1;
      symbols.push({
        file: path,
        name,
        kind,
        container: null,
        exported,
        startLine: index + 1,
        endLine: end,
        signature: line.trim().slice(0, 300),
        doc: docBefore(lines, index),
        language,
      });
      if (exported) exports.add(name);
      if (kind === 'class') classRanges.push({ name, start: index, end });
      if (kind === 'variable') {
        // A variable holding a function is a function for navigation purposes.
        const value = line.slice(line.indexOf('=') + 1).trim();
        if (/^(async\s*)?(function|\([^)]*\)\s*=>)/.test(value)) {
          const last = symbols[symbols.length - 1];
          last.kind = 'function';
        }
      }
      break;
    }
  }

  // Class methods: a member declaration inside a class body range.
  for (const scope of classRanges) {
    for (let index = scope.start + 1; index < scope.end && index < codeLines.length; index += 1) {
      const match = TS_METHOD_PATTERN.exec(codeLines[index]);
      if (!match) continue;
      const name = match[1];
      if (TS_CONTROL_KEYWORDS.has(name) && name !== 'constructor') continue;
      const methodKey = `${scope.name}.${name}`;
      if (seenMethods.has(methodKey)) continue;
      seenMethods.add(methodKey);
      const end = braceEnd(codeLines, index);
      symbols.push({
        file: path,
        name,
        kind: 'method',
        container: scope.name,
        exported: true,
        startLine: index + 1,
        endLine: end,
        signature: codeLines[index].trim().slice(0, 300),
        doc: docBefore(lines, index),
        language,
      });
    }
  }

  for (const pattern of TS_IMPORT_SOURCES) {
    pattern.lastIndex = 0;
    let lineCursor = 0;
    let lineNumber = 1;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(stripped)) !== null) {
      const specifier = match[1];
      if (!specifier) continue;
      while (lineCursor < match.index) {
        if (stripped.charCodeAt(lineCursor) === 10) lineNumber += 1;
        lineCursor += 1;
      }
      const importKey = `${specifier}:${lineNumber}`;
      if (seenImports.has(importKey)) continue;
      seenImports.add(importKey);
      const statement = stripped.slice(match.index, match.index + 400);
      const named = [...statement.matchAll(/[{,]\s*(?:type\s+)?([A-Za-z_$][\w$]*)/g)].map((entry) => entry[1]);
      imports.push({ specifier, line: lineNumber, named });
    }
  }

  return {
    symbols,
    imports,
    exports: [...exports],
    parserId: TS_PARSER_ID,
    parserVersion: TS_PARSER_VERSION,
  };
}

// ─── Python ─────────────────────────────────────────────────────────────

const PY_PARSER_ID = 'py-regex';
const PY_PARSER_VERSION = '1.0.0';

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

function parsePython(path: string, content: string): ParseResult {
  const lines = content.split(/\r?\n/);
  const symbols: ParseResult['symbols'] = [];
  const exports = new Set<string>();
  const imports: ParsedImport[] = [];
  const classRanges: Array<{ name: string; indent: number; start: number; end: number }> = [];

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const classMatch = /^class\s+([A-Za-z_]\w*)\s*(?:\([^)]*\))?\s*:/.exec(line);
    if (classMatch) {
      const end = pythonBlockEnd(lines, index, indentOf(line));
      symbols.push({
        file: path,
        name: classMatch[1],
        kind: 'class',
        container: null,
        exported: !classMatch[1].startsWith('_'),
        startLine: index + 1,
        endLine: end,
        signature: trimmed.slice(0, 300),
        doc: docBefore(lines, index),
        language: 'python',
      });
      if (!classMatch[1].startsWith('_')) exports.add(classMatch[1]);
      classRanges.push({ name: classMatch[1], indent: indentOf(line), start: index, end });
      continue;
    }
    const defMatch = /^(\s*)(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/.exec(line);
    if (defMatch) {
      const indent = defMatch[1].length;
      const name = defMatch[2];
      const container = [...classRanges].reverse().find((scope) => indent > scope.indent && index <= scope.end)?.name ?? null;
      const end = pythonBlockEnd(lines, index, indent);
      symbols.push({
        file: path,
        name,
        kind: container ? 'method' : 'function',
        container,
        exported: !name.startsWith('_'),
        startLine: index + 1,
        endLine: end,
        signature: trimmed.slice(0, 300),
        doc: docBefore(lines, index),
        language: 'python',
      });
      if (!name.startsWith('_') && !container) exports.add(name);
      continue;
    }
    const importMatch = /^(?:from\s+([\w.]+)\s+import\s+(.+)|import\s+([\w.]+))/.exec(trimmed);
    if (importMatch) {
      const specifier = (importMatch[1] ?? importMatch[3] ?? '').trim();
      const named = (importMatch[2] ?? '')
        .split(',')
        .map((entry) => entry.trim().split(/\s+as\s+/)[0])
        .filter(Boolean);
      imports.push({ specifier, line: index + 1, named });
    }
  }
  return { symbols, imports, exports: [...exports], parserId: PY_PARSER_ID, parserVersion: PY_PARSER_VERSION };
}

function pythonBlockEnd(lines: string[], start: number, indent: number): number {
  let lastContent = start;
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line.trim()) continue;
    if (indentOf(line) <= indent) break;
    lastContent = index;
  }
  return lastContent + 1;
}

registry.push(
  { id: TS_PARSER_ID, version: TS_PARSER_VERSION, languages: ['typescript', 'javascript'], parse: (input) => parseTsLike(input.path, input.content, input.language) },
  { id: PY_PARSER_ID, version: PY_PARSER_VERSION, languages: ['python'], parse: (input) => parsePython(input.path, input.content) },
);
