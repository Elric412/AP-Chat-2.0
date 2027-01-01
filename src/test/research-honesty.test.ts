import { describe, expect, it } from 'vitest';
import { researchOutcomeStatus } from '../web/tools';
import type { ResearchRunState } from '../research/types';

function run(overrides: {
  sources: number;
  claims: number;
  complete?: boolean;
}): ResearchRunState {
  return {
    dossier: {
      metrics: {
        sourcesOpened: overrides.sources,
        claims: overrides.claims,
      },
    },
    evidence: { sources: [], claims: [] },
    ...(overrides.complete === undefined
      ? {}
      : { completion: { complete: overrides.complete, gaps: ['coverage 0% is below the required 75%'] } }),
  } as unknown as ResearchRunState;
}

describe('research outcome status', () => {
  it('fails a run that opened no source', () => {
    expect(researchOutcomeStatus(run({ sources: 0, claims: 0 }))).toBe('failed');
  });

  it('fails a run that opened pages but extracted no claim', () => {
    expect(researchOutcomeStatus(run({ sources: 2, claims: 0 }))).toBe('failed');
  });

  it('marks a run with evidence but unmet criteria as partial', () => {
    expect(researchOutcomeStatus(run({ sources: 2, claims: 3, complete: false }))).toBe('partial');
  });

  it('passes a run that met its own completion criteria', () => {
    expect(researchOutcomeStatus(run({ sources: 3, claims: 5, complete: true }))).toBe('ok');
  });
});
