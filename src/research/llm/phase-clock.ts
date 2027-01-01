/**
 * Phase clock for a research run.
 *
 * The deep ledger's wall budget used to equal the worker's hard abort, so the
 * engine could still be gathering when the process killed it, and it never
 * reached synthesis. A phase budget reserves the writing and verification
 * share up front; gathering stops when the reflect phase's deadline passes.
 */

export type Phase = 'plan' | 'gather' | 'reflect' | 'write' | 'verify';

export const PHASE_SHARE: Record<Phase, number> = {
  plan: 0.05,
  gather: 0.5,
  reflect: 0.1,
  write: 0.25,
  verify: 0.1,
};

const ORDER: Phase[] = ['plan', 'gather', 'reflect', 'write', 'verify'];

export function phaseDeadline(startedAt: number, softMs: number, upTo: Phase): number {
  const share = ORDER.slice(0, ORDER.indexOf(upTo) + 1)
    .reduce((total, phase) => total + PHASE_SHARE[phase], 0);
  return startedAt + softMs * share;
}

/** True when gathering/reflecting must stop so the article can still be written. */
export function mustStartWriting(now: number, startedAt: number, softMs: number): boolean {
  return now >= phaseDeadline(startedAt, softMs, 'reflect');
}
