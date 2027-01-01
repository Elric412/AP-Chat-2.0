/**
 * Local latency measurement for a chat turn.
 *
 * Provider time-to-first-token is not ours to fix; the overhead before the
 * request leaves the browser is. This records named marks for one turn and
 * reports the local total against a budget, in development only.
 *
 * No content is recorded — only durations.
 */

export interface LatencyBudget {
  p50Ms: number;
  p95Ms: number;
}

/** Local overhead before the adapter is called. */
export const CHAT_LOCAL_BUDGET: LatencyBudget = { p50Ms: 150, p95Ms: 400 };

export interface LatencyMark {
  name: string;
  at: number;
  sinceStartMs: number;
}

export class LatencyTrace {
  private readonly startedAt: number;
  private readonly marks: LatencyMark[] = [];
  private readonly budget: LatencyBudget;
  private readonly now: () => number;

  constructor(budget: LatencyBudget = CHAT_LOCAL_BUDGET, now: () => number = () => performance.now()) {
    this.budget = budget;
    this.now = now;
    this.startedAt = now();
  }

  mark(name: string): number {
    const at = this.now();
    const sinceStartMs = Math.round(at - this.startedAt);
    this.marks.push({ name, at, sinceStartMs });
    return sinceStartMs;
  }

  /** Milliseconds between two marks; null when either is missing. */
  span(from: string, to: string): number | null {
    const start = this.marks.find((mark) => mark.name === from);
    const end = this.marks.find((mark) => mark.name === to);
    if (!start || !end) return null;
    return Math.round(end.at - start.at);
  }

  /** Local total up to `mark`, or the last mark. */
  total(upTo?: string): number {
    const relevant = upTo ? this.marks.find((mark) => mark.name === upTo) : this.marks[this.marks.length - 1];
    return relevant ? relevant.sinceStartMs : 0;
  }

  overBudget(upTo?: string): boolean {
    return this.total(upTo) > this.budget.p95Ms;
  }

  /** Dev-only summary; a no-op in production. */
  report(label = 'turn'): void {
    if (!import.meta.env?.DEV) return;
    const total = this.total();
    const line = `[latency] ${label} local overhead ${total}ms (budget p95 ${this.budget.p95Ms}ms)`;
    if (this.overBudget()) console.warn(line, this.marks.map((mark) => `${mark.name}=${mark.sinceStartMs}`).join(' '));
    else console.debug(line);
  }
}
