/**
 * Search traces.
 *
 * Traces explain a search without retaining source excerpts or full sensitive
 * query text. Queries are stored as a hash plus a short redacted preview.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { SearchTrace } from './types';

const MAX_TRACES_PER_WORKSPACE = 200;

export function queryHashOf(query: string): string {
  return createHash('sha256').update(query, 'utf8').digest('hex').slice(0, 16);
}

export function redactQueryPreview(query: string, maxLength = 96): string {
  const collapsed = query.replace(/\s+/g, ' ').trim();
  const clipped = collapsed.length > maxLength ? `${collapsed.slice(0, maxLength)}…` : collapsed;
  return clipped
    .replace(/(api[_-]?key|token|secret|password|authorization)\s*[:=]\s*\S+/gi, '$1=[redacted]')
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, '[redacted]');
}

export class TraceStore {
  private readonly traces = new Map<string, SearchTrace>();
  private readonly order: string[] = [];
  private readonly file: string;

  constructor(workspaceDir: string) {
    this.file = path.join(workspaceDir, 'traces.json');
  }

  public record(trace: SearchTrace): void {
    this.traces.set(trace.searchId, trace);
    this.order.push(trace.searchId);
    while (this.order.length > MAX_TRACES_PER_WORKSPACE) {
      const oldest = this.order.shift();
      if (oldest) this.traces.delete(oldest);
    }
    this.flush();
  }

  public get(searchId: string): SearchTrace | null {
    return this.traces.get(searchId) ?? null;
  }

  public list(limit = 20): SearchTrace[] {
    const results: SearchTrace[] = [];
    for (let index = this.order.length - 1; index >= 0 && results.length < limit; index -= 1) {
      const id = this.order[index];
      const trace = id ? this.traces.get(id) : undefined;
      if (trace) results.push(trace);
    }
    return results;
  }

  private flush(): void {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const payload = this.list(100);
      const temporary = `${this.file}.${process.pid}.tmp`;
      fs.writeFileSync(temporary, JSON.stringify(payload), 'utf8');
      fs.renameSync(temporary, this.file);
    } catch {
      // Trace persistence is diagnostic; an unwritable log never fails a search.
    }
  }
}
