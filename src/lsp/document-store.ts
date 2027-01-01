import { createHash } from 'node:crypto';
import type { LspRange } from './types';
import { toServerPosition, type PositionEncoding } from './positions';

export interface OpenDocument {
  uri: string;
  path: string;
  languageId: string;
  version: number;
  text: string;
  hash: string;
  updatedAt: number;
}

export function contentHash(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16);
}

export function languageIdForPath(filePath: string): string {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.ts')) return 'typescript';
  if (lower.endsWith('.tsx')) return 'typescriptreact';
  if (lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs')) return 'javascript';
  if (lower.endsWith('.jsx')) return 'javascriptreact';
  if (lower.endsWith('.py') || lower.endsWith('.pyi')) return 'python';
  if (lower.endsWith('.go')) return 'go';
  if (lower.endsWith('.rs')) return 'rust';
  if (lower.endsWith('.java')) return 'java';
  if (lower.endsWith('.cs')) return 'csharp';
  if (lower.endsWith('.vue')) return 'vue';
  if (lower.endsWith('.svelte')) return 'svelte';
  if (lower.endsWith('.astro')) return 'astro';
  if (lower.endsWith('.json') || lower.endsWith('.jsonc')) return 'json';
  if (lower.endsWith('.yaml') || lower.endsWith('.yml')) return 'yaml';
  if (lower.endsWith('.toml')) return 'toml';
  if (lower.endsWith('.md')) return 'markdown';
  if (lower.endsWith('.html')) return 'html';
  if (lower.endsWith('.css')) return 'css';
  if (lower.endsWith('.rb')) return 'ruby';
  if (lower.endsWith('.php')) return 'php';
  if (lower.endsWith('.lua')) return 'lua';
  if (lower.endsWith('.sh') || lower.endsWith('.bash') || lower.endsWith('.zsh')) return 'shellscript';
  if (lower.endsWith('.c') || lower.endsWith('.h')) return 'c';
  if (lower.endsWith('.cpp') || lower.endsWith('.cc') || lower.endsWith('.cxx') || lower.endsWith('.hpp')) return 'cpp';
  if (lower.endsWith('.tf')) return 'terraform';
  if (lower.endsWith('.prisma')) return 'prisma';
  if (lower.endsWith('.dart')) return 'dart';
  if (lower.endsWith('.kt') || lower.endsWith('.kts')) return 'kotlin';
  if (lower.endsWith('.swift')) return 'swift';
  if (lower.endsWith('.ml')) return 'ocaml';
  if (lower.endsWith('.hs')) return 'haskell';
  if (lower.endsWith('.ex') || lower.endsWith('.exs')) return 'elixir';
  if (lower.endsWith('.clj') || lower.endsWith('.cljs') || lower.endsWith('.cljc')) return 'clojure';
  if (lower.endsWith('.gleam')) return 'gleam';
  if (lower.endsWith('.zig')) return 'zig';
  if (lower.endsWith('.nix')) return 'nix';
  if (lower.endsWith('.jl')) return 'julia';
  return 'plaintext';
}

function commonPrefixLength(a: string, b: string): number {
  const limit = Math.min(a.length, b.length);
  let i = 0;
  while (i < limit && a.charCodeAt(i) === b.charCodeAt(i)) i += 1;
  return i;
}

function commonSuffixLength(a: string, b: string, prefix: number): number {
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a.charCodeAt(a.length - 1 - suffix) === b.charCodeAt(b.length - 1 - suffix)
  ) {
    suffix += 1;
  }
  return suffix;
}

export class DocumentStore {
  private readonly docs = new Map<string, OpenDocument>();

  constructor(private readonly maxDocuments: number) {}

  get(uri: string): OpenDocument | undefined {
    return this.docs.get(uri);
  }

  has(uri: string): boolean {
    return this.docs.has(uri);
  }

  get size(): number {
    return this.docs.size;
  }

  uris(): string[] {
    return [...this.docs.keys()];
  }

  open(uri: string, filePath: string, text: string): OpenDocument {
    const existing = this.docs.get(uri);
    const doc: OpenDocument = {
      uri,
      path: filePath,
      languageId: languageIdForPath(filePath),
      version: existing ? existing.version + 1 : 1,
      text,
      hash: contentHash(text),
      updatedAt: Date.now(),
    };
    this.docs.set(uri, doc);
    this.evictIfNeeded();
    return doc;
  }

  update(uri: string, filePath: string, text: string): OpenDocument {
    const existing = this.docs.get(uri);
    if (!existing) return this.open(uri, filePath, text);
    const doc: OpenDocument = {
      ...existing,
      version: existing.version + 1,
      text,
      hash: contentHash(text),
      updatedAt: Date.now(),
    };
    this.docs.set(uri, doc);
    return doc;
  }

  close(uri: string): boolean {
    return this.docs.delete(uri);
  }

  clear(): void {
    this.docs.clear();
  }

  private evictIfNeeded(): void {
    while (this.docs.size > this.maxDocuments) {
      let oldestUri: string | null = null;
      let oldestAt = Number.POSITIVE_INFINITY;
      for (const doc of this.docs.values()) {
        if (doc.updatedAt < oldestAt) {
          oldestAt = doc.updatedAt;
          oldestUri = doc.uri;
        }
      }
      if (oldestUri === null) return;
      this.docs.delete(oldestUri);
    }
  }

  incrementalChange(previous: string, next: string, encoding: PositionEncoding): { range: LspRange; text: string } | null {
    if (previous === next) return null;
    const prefix = commonPrefixLength(previous, next);
    const suffix = commonSuffixLength(previous, next, prefix);
    const removedEnd = previous.length - suffix;
    const inserted = next.slice(prefix, next.length - suffix);
    const toPos = (offset: number): { line: number; character: number } => {
      const before = previous.slice(0, offset);
      const parts = before.split('\n');
      const line = parts.length - 1;
      const last = parts[line] ?? '';
      return toServerPosition(previous, { line, character: last.length }, encoding);
    };
    return { range: { start: toPos(prefix), end: toPos(removedEnd) }, text: inserted };
  }
}
