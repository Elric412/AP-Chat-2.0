/**
 * Structural code intelligence.
 *
 * Built-in adapters are syntax-aware extractors with explicit provenance
 * (`syntax_adapter`). They are not compilers and do not pretend Tree-sitter or
 * an LSP resolved a symbol. A host can register a Tree-sitter adapter through
 * `registerLanguageAdapter`; when no grammar exists for a language, parsing
 * returns an explicit empty result with `supported: false` instead of claiming
 * the file was parsed.
 */

import { createHash } from 'node:crypto';
import type {
  FileKind,
  LanguageId,
  RelationshipProvenance,
  SearchChunk,
  SymbolKind,
  SymbolRecord,
} from './types';
import { tokenizeCode, type TokenizedText } from './language';

export interface ParsedSymbol {
  name: string;
  qualifiedName: string;
  kind: SymbolKind;
  signature: string | null;
  doc: string | null;
  startLine: number;
  endLine: number;
  exported: boolean;
  containerName: string | null;
  provenance: RelationshipProvenance;
}

export interface ParsedImport {
  specifier: string;
  named: string[];
  line: number;
}

export interface ParsedCall {
  name: string;
  line: number;
}

export interface ParsedHeritage {
  target: string;
  kind: 'extends' | 'implements';
  line: number;
}

export interface ParsedFile {
  symbols: ParsedSymbol[];
  imports: ParsedImport[];
  exports: string[];
  calls: ParsedCall[];
  heritage: ParsedHeritage[];
  docLinks: string[];
}

export interface StructuralParseResult extends ParsedFile {
  supported: boolean;
  adapterId: string;
  adapterVersion: string;
  provenance: RelationshipProvenance;
}

export interface LanguageAdapter {
  id: string;
  version: string;
  languages: readonly LanguageId[];
  provenance: RelationshipProvenance;
  parse(input: { path: string; language: LanguageId; content: string }): ParsedFile;
}

export interface StructuralFileData {
  fileId: string;
  path: string;
  language: LanguageId;
  fileKind: FileKind;
  symbols: SymbolRecord[];
  chunks: SearchChunk[];
  imports: ParsedImport[];
  exports: string[];
  calls: ParsedCall[];
  heritage: ParsedHeritage[];
  docLinks: string[];
  identifiers: string[];
  supported: boolean;
  provenance: RelationshipProvenance;
}

const registry: LanguageAdapter[] = [];

export function registerLanguageAdapter(adapter: LanguageAdapter): () => void {
  registry.push(adapter);
  return () => {
    const index = registry.indexOf(adapter);
    if (index >= 0) registry.splice(index, 1);
  };
}

export function adapterFor(language: LanguageId): LanguageAdapter | null {
  const candidates = registry.filter((adapter) => adapter.languages.includes(language));
  // An explicitly registered tree-sitter adapter takes precedence over the
  // built-in syntax fallback for the same language.
  return candidates.find((adapter) => adapter.provenance === 'tree_sitter') ?? candidates[0] ?? null;
}

export function listAdapters(): Array<{ id: string; version: string; languages: readonly LanguageId[]; provenance: RelationshipProvenance }> {
  return registry.map((adapter) => ({ id: adapter.id, version: adapter.version, languages: adapter.languages, provenance: adapter.provenance }));
}

export function parseFile(path: string, language: LanguageId, content: string): StructuralParseResult {
  const adapter = adapterFor(language);
  if (!adapter) {
    return {
      symbols: [], imports: [], exports: [], calls: [], heritage: [], docLinks: [],
      supported: false,
      adapterId: 'none',
      adapterVersion: '0',
      provenance: 'heuristic',
    };
  }
  try {
    const parsed = adapter.parse({ path, language, content });
    return { ...parsed, supported: true, adapterId: adapter.id, adapterVersion: adapter.version, provenance: adapter.provenance };
  } catch {
    // A parser failure never replaces valid state: the file stays indexed
    // lexically and is explicitly reported as structurally unsupported.
    return {
      symbols: [], imports: [], exports: [], calls: [], heritage: [], docLinks: [],
      supported: false,
      adapterId: adapter.id,
      adapterVersion: adapter.version,
      provenance: 'heuristic',
    };
  }
}

// ─── Shared line helpers ─────────────────────────────────────────────────

function lineOffsets(content: string): number[] {
  const offsets: number[] = [0];
  for (let index = 0; index < content.length; index += 1) {
    if (content.charCodeAt(index) === 10) offsets.push(index + 1);
  }
  return offsets;
}

function lineStartBytes(buffer: Buffer): number[] {
  const starts: number[] = [0];
  for (let index = 0; index < buffer.length; index += 1) {
    if (buffer[index] === 10) starts.push(index + 1);
  }
  return starts;
}

function stripBlockComments(content: string): string {
  return content.replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, ' '));
}

function stripLineComments(content: string): string {
  return content.replace(/(^|[^:])\/\/[^\n]*/g, (match, prefix: string) => `${prefix}${' '.repeat(Math.max(0, match.length - prefix.length))}`);
}

function docBefore(lines: readonly string[], index: number): string | null {
  const collected: string[] = [];
  let cursor = index - 1;
  while (cursor >= 0 && collected.length < 16) {
    const line = (lines[cursor] ?? '').trim();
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
        const current = lines[cursor] ?? '';
        block.unshift(current);
        if (current.includes('/*')) break;
        cursor -= 1;
      }
      collected.unshift(...block);
      break;
    }
    if (line.startsWith('//') || line.startsWith('#') || line.startsWith('*')) {
      collected.unshift(line);
      cursor -= 1;
      continue;
    }
    break;
  }
  if (collected.length === 0) return null;
  const text = collected
    .join('\n')
    .replace(/^\s*\/\*\*?|^\s*\*\/\s*$/gm, '')
    .replace(/^\s*\*\s?/gm, '')
    .replace(/^\s*\/\/\s?/gm, '')
    .replace(/^\s*#\s?/gm, '')
    .trim();
  return text ? text.slice(0, 1_000) : null;
}

function braceEnd(lines: readonly string[], start: number, maxLines = 2_000): number {
  let depth = 0;
  let sawBrace = false;
  const limit = Math.min(lines.length, start + maxLines);
  for (let index = start; index < limit; index += 1) {
    const line = lines[index] ?? '';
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

function collectCalls(codeLines: readonly string[], keywords: ReadonlySet<string>): ParsedCall[] {
  const calls: ParsedCall[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < codeLines.length; index += 1) {
    const line = codeLines[index] ?? '';
    for (const match of line.matchAll(/\b([A-Za-z_$][\w$]*)\s*\(/g)) {
      const name = match[1];
      if (!name || keywords.has(name)) continue;
      const key = `${index + 1}:${name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      calls.push({ name, line: index + 1 });
    }
  }
  return calls.slice(0, 5_000);
}

const COMMON_CALL_KEYWORDS = new Set([
  'if', 'for', 'while', 'switch', 'catch', 'return', 'function', 'else', 'typeof', 'sizeof', 'new',
  'await', 'yield', 'throw', 'try', 'with', 'assert', 'print', 'import', 'require', 'super', 'this',
  'elif', 'def', 'class', 'match', 'case', 'do', 'delete', 'void', 'lambda',
]);

// ─── TypeScript / JavaScript ─────────────────────────────────────────────

const TS_KEYWORDS = new Set([...COMMON_CALL_KEYWORDS, 'constructor', 'get', 'set', 'readonly', 'public', 'private', 'protected']);

const tsAdapter: LanguageAdapter = {
  id: 'ts-syntax',
  version: '1.0.0',
  languages: ['typescript', 'javascript'],
  provenance: 'syntax_adapter',
  parse: ({ path: _path, content }) => {
    const lines = content.split(/\r?\n/);
    const code = stripLineComments(stripBlockComments(content));
    const codeLines = code.split(/\r?\n/);
    const symbols: ParsedSymbol[] = [];
    const imports: ParsedImport[] = [];
    const exportsSet = new Set<string>();
    const heritage: ParsedHeritage[] = [];
    const classRanges: Array<{ name: string; start: number; end: number }> = [];
    const seen = new Set<string>();

    const push = (symbol: ParsedSymbol): void => {
      const key = `${symbol.qualifiedName}:${symbol.startLine}`;
      if (seen.has(key)) return;
      seen.add(key);
      symbols.push(symbol);
      if (symbol.exported && !symbol.containerName) exportsSet.add(symbol.name);
    };

    const declarators: Array<{ pattern: RegExp; kind: SymbolKind }> = [
      { pattern: /^\s*(export\s+)?(?:default\s+)?(?:declare\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/, kind: 'function' },
      { pattern: /^\s*(export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/, kind: 'class' },
      { pattern: /^\s*(export\s+)?(?:declare\s+)?interface\s+([A-Za-z_$][\w$]*)/, kind: 'interface' },
      { pattern: /^\s*(export\s+)?(?:declare\s+)?type\s+([A-Za-z_$][\w$]*)\s*[=<]/, kind: 'type' },
      { pattern: /^\s*(export\s+)?(?:declare\s+)?(?:const\s+)?enum\s+([A-Za-z_$][\w$]*)/, kind: 'enum' },
      { pattern: /^\s*(export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*(?::[^=]+)?=>/, kind: 'function' },
      { pattern: /^\s*(export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*[:=]/, kind: 'variable' },
    ];

    for (let index = 0; index < codeLines.length; index += 1) {
      const line = codeLines[index] ?? '';
      for (const { pattern, kind } of declarators) {
        const match = pattern.exec(line);
        if (!match) continue;
        const exported = Boolean(match[1]) || /^\s*export\b/.test(line);
        const name = match[2];
        if (!name) continue;
        const end = kind === 'function' || kind === 'class' || kind === 'interface' || kind === 'enum'
          ? braceEnd(codeLines, index)
          : index + 1;
        push({
          name,
          qualifiedName: name,
          kind,
          signature: line.trim().slice(0, 300),
          doc: docBefore(lines, index),
          startLine: index + 1,
          endLine: end,
          exported,
          containerName: null,
          provenance: 'syntax_adapter',
        });
        if (kind === 'class') {
          classRanges.push({ name, start: index, end });
          for (const inherit of line.matchAll(/\b(extends|implements)\s+([A-Za-z_$][\w$.]*)/g)) {
            const target = inherit[2];
            if (target) heritage.push({ target, kind: inherit[1] === 'extends' ? 'extends' : 'implements', line: index + 1 });
          }
        }
        break;
      }
    }

    const methodPattern = /^\s{2,}(?:(?:public|private|protected|static|async|readonly|override|abstract|get|set)\s+)*\*?\s*([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\(([^)]*)\)\s*(?::\s*[^{;]+)?\{/;
    for (const scope of classRanges) {
      for (let index = scope.start + 1; index < Math.min(scope.end, codeLines.length); index += 1) {
        const match = methodPattern.exec(codeLines[index] ?? '');
        if (!match) continue;
        const name = match[1];
        if (!name || (TS_KEYWORDS.has(name) && name !== 'constructor')) continue;
        if ((codeLines[index] ?? '').trim().startsWith('constructor')) continue;
        const end = braceEnd(codeLines, index);
        const qualifiedName = `${scope.name}.${name}`;
        const propertyBefore = (codeLines[index - 1] ?? '').trim();
        const decorators = propertyBefore.startsWith('@') ? propertyBefore : null;
        push({
          name,
          qualifiedName,
          kind: 'method',
          signature: decorators ? `${decorators} ${(codeLines[index] ?? '').trim()}`.slice(0, 300) : (codeLines[index] ?? '').trim().slice(0, 300),
          doc: docBefore(lines, index),
          startLine: index + 1,
          endLine: end,
          exported: true,
          containerName: scope.name,
          provenance: 'syntax_adapter',
        });
      }
    }

    // Decorated declarations are surfaced as property/decorator evidence.
    for (let index = 0; index < codeLines.length; index += 1) {
      const match = /^\s*(@[A-Za-z_$][\w$]*(?:\([^)]*\))?)\s*$/.exec(codeLines[index] ?? '');
      if (!match) continue;
      const decorator = match[1];
      if (!decorator) continue;
      push({
        name: decorator,
        qualifiedName: decorator,
        kind: 'decorator',
        signature: decorator.slice(0, 300),
        doc: null,
        startLine: index + 1,
        endLine: index + 1,
        exported: false,
        containerName: null,
        provenance: 'syntax_adapter',
      });
    }

    const importPatterns = [
      /import\s+(?:type\s+)?(?:[^'";]*?\s+from\s+)?['"]([^'"]+)['"]/g,
      /(?:require|import)\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
      /export\s+[^'";]*?\s+from\s+['"]([^'"]+)['"]/g,
    ];
    const importSeen = new Set<string>();
    for (const pattern of importPatterns) {
      pattern.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = pattern.exec(code)) !== null) {
        const specifier = match[1];
        if (!specifier) continue;
        const line = code.slice(0, match.index).split('\n').length;
        const key = `${line}:${specifier}`;
        if (importSeen.has(key)) continue;
        importSeen.add(key);
        const statement = code.slice(match.index, match.index + 400).split(';')[0] ?? '';
        const named = [...statement.matchAll(/[{,]\s*(?:type\s+)?([A-Za-z_$][\w$]*)/g)].map((entry) => entry[1]).filter((value): value is string => Boolean(value));
        imports.push({ specifier, named, line });
      }
    }
    for (const match of code.matchAll(/export\s+(?:default\s+)?(?:async\s+)?(?:function|class|const|let|var|interface|type|enum)\s+([A-Za-z_$][\w$]*)/g)) {
      if (match[1]) exportsSet.add(match[1]);
    }

    return {
      symbols,
      imports,
      exports: [...exportsSet],
      calls: collectCalls(codeLines, TS_KEYWORDS),
      heritage,
      docLinks: [],
    };
  },
};

// ─── Python ──────────────────────────────────────────────────────────────

const PY_KEYWORDS = new Set([...COMMON_CALL_KEYWORDS, 'self', 'cls', 'except', 'raise', 'is', 'in', 'not', 'and', 'or', 'del']);

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

function pythonBlockEnd(lines: readonly string[], start: number, indent: number): number {
  let lastContent = start;
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    if (!line.trim()) continue;
    if (indentOf(line) <= indent) break;
    lastContent = index;
  }
  return lastContent + 1;
}

const pythonAdapter: LanguageAdapter = {
  id: 'py-syntax',
  version: '1.0.0',
  languages: ['python'],
  provenance: 'syntax_adapter',
  parse: ({ content }) => {
    const lines = content.split(/\r?\n/);
    const symbols: ParsedSymbol[] = [];
    const imports: ParsedImport[] = [];
    const exportsSet = new Set<string>();
    const heritage: ParsedHeritage[] = [];
    const classScopes: Array<{ name: string; indent: number; end: number }> = [];

    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index] ?? '';
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const classMatch = /^(\s*)class\s+([A-Za-z_]\w*)\s*(?:\(([^)]*)\))?\s*:/.exec(line);
      if (classMatch) {
        const name = classMatch[2];
        if (!name) continue;
        const indent = (classMatch[1] ?? '').length;
        const end = pythonBlockEnd(lines, index, indent);
        const exported = !name.startsWith('_');
        symbols.push({
          name,
          qualifiedName: name,
          kind: 'class',
          signature: trimmed.slice(0, 300),
          doc: docBefore(lines, index),
          startLine: index + 1,
          endLine: end,
          exported,
          containerName: null,
          provenance: 'syntax_adapter',
        });
        if (exported) exportsSet.add(name);
        classScopes.push({ name, indent, end });
        for (const base of (classMatch[3] ?? '').split(',')) {
          const target = base.trim().split(/[.\s]/).pop();
          if (target) heritage.push({ target, kind: 'extends', line: index + 1 });
        }
        continue;
      }
      const defMatch = /^(\s*)(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/.exec(line);
      if (defMatch) {
        const name = defMatch[2];
        if (!name) continue;
        const indent = (defMatch[1] ?? '').length;
        const container = [...classScopes].reverse().find((scope) => indent > scope.indent && index < scope.end)?.name ?? null;
        const end = pythonBlockEnd(lines, index, indent);
        const exported = !name.startsWith('_');
        symbols.push({
          name,
          qualifiedName: container ? `${container}.${name}` : name,
          kind: container ? 'method' : 'function',
          signature: trimmed.slice(0, 300),
          doc: docBefore(lines, index),
          startLine: index + 1,
          endLine: end,
          exported,
          containerName: container,
          provenance: 'syntax_adapter',
        });
        if (exported && !container) exportsSet.add(name);
        continue;
      }
      const fromImport = /^from\s+([\w.]+)\s+import\s+(.+)$/.exec(trimmed);
      if (fromImport) {
        const specifier = fromImport[1] ?? '';
        const named = (fromImport[2] ?? '').split(',').map((entry) => entry.trim().split(/\s+as\s+/)[0] ?? '').filter(Boolean);
        imports.push({ specifier, named, line: index + 1 });
        continue;
      }
      const plainImport = /^import\s+([\w.]+(?:\s*,\s*[\w.]+)*)/.exec(trimmed);
      if (plainImport) {
        for (const specifier of (plainImport[1] ?? '').split(',')) {
          const trimmedSpecifier = specifier.trim();
          if (!trimmedSpecifier) continue;
          imports.push({ specifier: trimmedSpecifier, named: [trimmedSpecifier.split('.').pop() ?? trimmedSpecifier], line: index + 1 });
        }
      }
    }
    const codeLines = content.split(/\r?\n/).map((line) => line.replace(/#.*$/, ''));
    return {
      symbols,
      imports,
      exports: [...exportsSet],
      calls: collectCalls(codeLines, PY_KEYWORDS),
      heritage,
      docLinks: [],
    };
  },
};

// ─── Brace languages: Rust, Go, Java, C, C++ ─────────────────────────────

interface BraceSpec {
  languages: LanguageId[];
  id: string;
  declarators: Array<{ pattern: RegExp; kind: SymbolKind; container?: boolean }>;
  heritagePattern?: RegExp;
}

function makeBraceAdapter(spec: BraceSpec): LanguageAdapter {
  return {
    id: spec.id,
    version: '1.0.0',
    languages: spec.languages,
    provenance: 'syntax_adapter',
    parse: ({ content }) => {
      const lines = content.split(/\r?\n/);
      const code = stripLineComments(stripBlockComments(content));
      const codeLines = code.split(/\r?\n/);
      const symbols: ParsedSymbol[] = [];
      const imports: ParsedImport[] = [];
      const exportsSet = new Set<string>();
      const heritage: ParsedHeritage[] = [];
      const scopes: Array<{ name: string; start: number; end: number }> = [];
      const seen = new Set<string>();

      for (let index = 0; index < codeLines.length; index += 1) {
        const line = codeLines[index] ?? '';
        for (const { pattern, kind, container } of spec.declarators) {
          const match = pattern.exec(line);
          if (!match) continue;
          const name = match[1];
          if (!name) continue;
          const key = `${name}:${index}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const end = braceEnd(codeLines, index);
          const containerName = container
            ? [...scopes].reverse().find((scope) => index > scope.start && index < scope.end)?.name ?? null
            : null;
          const exported = !name.startsWith('_');
          symbols.push({
            name,
            qualifiedName: containerName ? `${containerName}.${name}` : name,
            kind: containerName && kind === 'function' ? 'method' : kind,
            signature: line.trim().slice(0, 300),
            doc: docBefore(lines, index),
            startLine: index + 1,
            endLine: end,
            exported,
            containerName,
            provenance: 'syntax_adapter',
          });
          if (exported && !containerName) exportsSet.add(name);
          if (kind === 'class' || kind === 'interface') scopes.push({ name, start: index, end });
          if (spec.heritagePattern) {
            for (const inherit of line.matchAll(spec.heritagePattern)) {
              const target = inherit[1]?.split(/[.<]/)[0];
              if (target) heritage.push({ target, kind: /implements|->|:/.test(inherit[0]) ? 'implements' : 'extends', line: index + 1 });
            }
          }
          break;
        }
        const useMatch = /^\s*use\s+([^;]+);/.exec(line);
        if (useMatch?.[1]) imports.push({ specifier: useMatch[1].trim(), named: [], line: index + 1 });
        const importMatch = /^\s*(?:import\s+(?:static\s+)?|#include\s+[<"])([^;"'>]+)/.exec(line);
        if (importMatch?.[1]) imports.push({ specifier: importMatch[1].trim(), named: [], line: index + 1 });
      }
      return {
        symbols,
        imports,
        exports: [...exportsSet],
        calls: collectCalls(codeLines, COMMON_CALL_KEYWORDS),
        heritage,
        docLinks: [],
      };
    },
  };
}

const rustAdapter = makeBraceAdapter({
  id: 'rust-syntax',
  languages: ['rust'],
  declarators: [
    { pattern: /^\s*(pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+([A-Za-z_]\w*)/, kind: 'function' },
    { pattern: /^\s*(pub(?:\([^)]*\))?\s+)?struct\s+([A-Za-z_]\w*)/, kind: 'class' },
    { pattern: /^\s*(pub(?:\([^)]*\))?\s+)?enum\s+([A-Za-z_]\w*)/, kind: 'enum' },
    { pattern: /^\s*(pub(?:\([^)]*\))?\s+)?trait\s+([A-Za-z_]\w*)/, kind: 'interface' },
    { pattern: /^\s*(pub(?:\([^)]*\))?\s+)?type\s+([A-Za-z_]\w*)/, kind: 'type' },
  ],
  heritagePattern: /\bimpl\b[^{]*\bfor\s+([A-Za-z_]\w*)/g,
});

const goAdapter = makeBraceAdapter({
  id: 'go-syntax',
  languages: ['go'],
  declarators: [
    { pattern: /^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)\s*\(/, kind: 'function' },
    { pattern: /^\s*type\s+([A-Za-z_]\w*)\s+struct\b/, kind: 'class' },
    { pattern: /^\s*type\s+([A-Za-z_]\w*)\s+interface\b/, kind: 'interface' },
    { pattern: /^\s*type\s+([A-Za-z_]\w*)\s+/, kind: 'type' },
  ],
});

const javaAdapter = makeBraceAdapter({
  id: 'java-syntax',
  languages: ['java'],
  declarators: [
    { pattern: /^\s*(?:(?:public|private|protected|static|final|abstract|synchronized)\s+)*class\s+([A-Za-z_]\w*)/, kind: 'class' },
    { pattern: /^\s*(?:(?:public|private|protected|static|final|abstract)\s+)*interface\s+([A-Za-z_]\w*)/, kind: 'interface' },
    { pattern: /^\s*(?:(?:public|private|protected|static|final|abstract)\s+)*enum\s+([A-Za-z_]\w*)/, kind: 'enum' },
    { pattern: /^\s*(?:(?:public|private|protected|static|final|abstract|synchronized)\s+)+(?:[\w<>.,?]+(?:\[\])?\s+)([A-Za-z_]\w*)\s*\([^;]*\)\s*(?:throws [^{]+)?\{/, kind: 'function', container: true },
  ],
  heritagePattern: /\b(?:extends|implements)\s+([A-Za-z_]\w*)/g,
});

const cAdapter = makeBraceAdapter({
  id: 'c-syntax',
  languages: ['c', 'cpp'],
  declarators: [
    { pattern: /^\s*(?:template\s*<[^>]*>\s*)?(?:static\s+|inline\s+|virtual\s+|explicit\s+|constexpr\s+)*(?:[\w:<>&*]+\s+)+([A-Za-z_]\w*)\s*\([^;]*\)\s*(?:const\s*)?(?:noexcept\s*)?\{/, kind: 'function' },
    { pattern: /^\s*(?:class|struct)\s+([A-Za-z_]\w*)/, kind: 'class' },
    { pattern: /^\s*(?:enum(?:\s+class)?)\s+([A-Za-z_]\w*)/, kind: 'enum' },
    { pattern: /^\s*using\s+([A-Za-z_]\w*)\s*=/, kind: 'type' },
  ],
  heritagePattern: /:\s*(?:public|private|protected)?\s*([A-Za-z_]\w*)/g,
});

// ─── Markdown / config ───────────────────────────────────────────────────

const markdownAdapter: LanguageAdapter = {
  id: 'markdown-syntax',
  version: '1.0.0',
  languages: ['markdown'],
  provenance: 'syntax_adapter',
  parse: ({ content }) => {
    const lines = content.split(/\r?\n/);
    const symbols: ParsedSymbol[] = [];
    const headings: Array<{ text: string; level: number; line: number }> = [];
    for (let index = 0; index < lines.length; index += 1) {
      const match = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(lines[index] ?? '');
      if (match?.[1] && match[2]) headings.push({ text: match[2].trim(), level: match[1].length, line: index + 1 });
    }
    for (let index = 0; index < headings.length; index += 1) {
      const heading = headings[index];
      if (!heading) continue;
      let end = lines.length;
      for (let next = index + 1; next < headings.length; next += 1) {
        const candidate = headings[next];
        if (candidate && candidate.level <= heading.level) {
          end = candidate.line - 1;
          break;
        }
      }
      symbols.push({
        name: heading.text,
        qualifiedName: heading.text,
        kind: 'heading',
        signature: `${'#'.repeat(heading.level)} ${heading.text}`.slice(0, 300),
        doc: docBefore(lines, heading.line - 1),
        startLine: heading.line,
        endLine: Math.max(heading.line, end),
        exported: true,
        containerName: null,
        provenance: 'syntax_adapter',
      });
    }
    const docLinks: string[] = [];
    for (const match of content.matchAll(/\]\(([^)\s]+)\)/g)) {
      const target = match[1]?.split('#')[0];
      if (target && !/^[a-z]+:/i.test(target)) docLinks.push(target.replace(/^\.\//, ''));
    }
    return { symbols, imports: [], exports: [], calls: [], heritage: [], docLinks: [...new Set(docLinks)] };
  },
};

const configAdapter: LanguageAdapter = {
  id: 'config-syntax',
  version: '1.0.0',
  languages: ['json', 'yaml', 'toml'],
  provenance: 'syntax_adapter',
  parse: ({ content, language }) => {
    const lines = content.split(/\r?\n/);
    const symbols: ParsedSymbol[] = [];
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index] ?? '';
      if (language === 'json') {
        const match = /^\s*"([^"]+)"\s*:/.exec(line);
        if (match?.[1] && symbols.length < 500) {
          symbols.push({
            name: match[1], qualifiedName: match[1], kind: 'key', signature: line.trim().slice(0, 200),
            doc: null, startLine: index + 1, endLine: index + 1, exported: true, containerName: null, provenance: 'syntax_adapter',
          });
        }
      } else {
        const match = language === 'yaml' ? /^(\s*)([A-Za-z_][\w.-]*)\s*:/.exec(line) : /^(\s*)([A-Za-z_][\w.-]*)\s*=/.exec(line);
        if (match?.[2] && symbols.length < 1_000) {
          symbols.push({
            name: match[2], qualifiedName: match[2], kind: 'key', signature: line.trim().slice(0, 200),
            doc: null, startLine: index + 1, endLine: index + 1, exported: true, containerName: null, provenance: 'syntax_adapter',
          });
        }
      }
    }
    return { symbols, imports: [], exports: [], calls: [], heritage: [], docLinks: [] };
  },
};

registry.push(tsAdapter, pythonAdapter, rustAdapter, goAdapter, javaAdapter, cAdapter, markdownAdapter, configAdapter);

// ─── Structural snapshot materialization ─────────────────────────────────

export function symbolIdFor(fileId: string, qualifiedName: string, startLine: number): string {
  return `s_${createHash('sha256').update(`${fileId}#${qualifiedName}:${startLine}`).digest('hex').slice(0, 20)}`;
}

export function buildStructuralFileData(input: {
  fileId: string;
  workspaceId: string;
  path: string;
  language: LanguageId;
  fileKind: FileKind;
  content: string;
  tokenized?: TokenizedText;
  lineCount?: number;
}): StructuralFileData {
  const parsed = parseFile(input.path, input.language, input.content);
  const lineCount = input.lineCount ?? (input.content.length === 0 ? 0 : input.content.split(/\r?\n/).length);
  const symbols: SymbolRecord[] = [];
  const byQualified = new Map<string, SymbolRecord>();
  const contentBuffer = Buffer.from(input.content, 'utf8');
  const lineByteStarts = lineStartBytes(contentBuffer);
  lineByteStarts.push(contentBuffer.length);

  const byteAtLine = (line: number): number => lineByteStarts[Math.max(0, Math.min(lineByteStarts.length - 1, line - 1))] ?? 0;

  for (const symbol of parsed.symbols) {
    if (!symbol.name || symbol.startLine < 1) continue;
    const startLine = Math.max(1, Math.min(lineCount || 1, symbol.startLine));
    const endLine = Math.max(startLine, Math.min(Math.max(1, lineCount), symbol.endLine));
    const symbolId = symbolIdFor(input.fileId, symbol.qualifiedName, startLine);
    const record: SymbolRecord = {
      symbolId,
      fileId: input.fileId,
      workspaceId: input.workspaceId,
      name: symbol.name,
      qualifiedName: symbol.qualifiedName,
      kind: symbol.kind,
      signature: symbol.signature,
      doc: symbol.doc,
      startLine,
      endLine,
      startByte: byteAtLine(startLine),
      endByte: byteAtLine(endLine + 1),
      exported: symbol.exported,
      containerSymbolId: null,
      parserLanguage: input.language,
      provenance: symbol.provenance,
    };
    if (symbol.containerName) {
      const container = byQualified.get(symbol.containerName);
      if (container) record.containerSymbolId = container.symbolId;
    }
    byQualified.set(symbol.qualifiedName, record);
    symbols.push(record);
  }

  // Second pass links containers declared after a nested member.
  for (const symbol of symbols) {
    if (symbol.containerSymbolId) continue;
    const parsedSymbol = parsed.symbols.find((entry) => entry.startLine === symbol.startLine && entry.qualifiedName === symbol.qualifiedName);
    if (parsedSymbol?.containerName) {
      const container = byQualified.get(parsedSymbol.containerName);
      if (container) symbol.containerSymbolId = container.symbolId;
    }
  }

  const chunks: SearchChunk[] = [];
  for (const symbol of symbols) {
    if (symbol.kind === 'variable' || symbol.kind === 'decorator' || symbol.kind === 'key') continue;
    const slice = contentBuffer.subarray(symbol.startByte, Math.min(contentBuffer.length, symbol.endByte));
    chunks.push({
      chunkId: `c_${symbol.symbolId.slice(2)}`,
      fileId: input.fileId,
      startLine: symbol.startLine,
      endLine: symbol.endLine,
      startByte: symbol.startByte,
      endByte: Math.min(contentBuffer.length, symbol.endByte),
      kind: input.language === 'markdown' ? 'markdown_section' : input.fileKind === 'config' || input.fileKind === 'manifest' ? 'config_block' : 'symbol',
      parentSymbolId: symbol.containerSymbolId,
      contentHash: createHash('sha256').update(slice).digest('hex'),
    });
  }
  if (chunks.length === 0) {
    chunks.push({
      chunkId: `c_file_${input.fileId.slice(2)}`,
      fileId: input.fileId,
      startLine: 1,
      endLine: Math.max(1, lineCount),
      startByte: 0,
      endByte: contentBuffer.length,
      kind: 'file',
      parentSymbolId: null,
      contentHash: createHash('sha256').update(contentBuffer).digest('hex'),
    });
  }

  if (!parsed.supported) {
    // Leave symbols/chunks empty? The file chunk is still useful for lexical
    // and snippet retrieval, but structural extraction is explicitly absent.
  }

  const identifiers = [...new Set((input.tokenized ?? tokenizeCode(input.content)).exactIdentifiers)].slice(0, 10_000);
  return {
    fileId: input.fileId,
    path: input.path,
    language: input.language,
    fileKind: input.fileKind,
    symbols: parsed.supported ? symbols : [],
    chunks,
    imports: parsed.imports,
    exports: parsed.exports,
    calls: parsed.calls,
    heritage: parsed.heritage,
    docLinks: parsed.docLinks,
    identifiers,
    supported: parsed.supported,
    provenance: parsed.provenance,
  };
}

export function lineCountOf(content: string): number {
  return content.length === 0 ? 0 : content.split(/\r?\n/).length;
}

export function lineOffsetsFor(content: string): number[] {
  return lineOffsets(content);
}
