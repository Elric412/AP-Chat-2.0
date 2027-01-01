/**
 * Predicate hierarchy: exec > evidence > rubric > human.
 *
 * A rubric score never closes a commitment on its own; it routes to a human.
 * The verifier is a separate code path from the advancer.
 */

import { Ledger } from './ledger';
import { stableStringify } from './context';
import type { Commitment, PredicateResult } from './types';

export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface ExecRunner {
  run(command: string, options: { cwd?: string; timeoutMs?: number }): Promise<ExecResult>;
}

export interface Grader {
  name: string;
  family: string;
  grade(input: {
    rubric: string;
    evidence: string;
    commitment: Commitment;
  }): Promise<{ score: number; unknown?: boolean; detail?: string }>;
}

export interface VerifierOptions {
  ledger: Ledger;
  exec?: ExecRunner;
  grader?: Grader;
  advancerFamily?: string;
}

function subsetMatch(object: unknown, expected: unknown): boolean {
  if (expected === null || typeof expected !== 'object') return Object.is(object, expected);
  if (Array.isArray(expected)) {
    return Array.isArray(object) && expected.every((item, index) => subsetMatch(object[index], item));
  }
  if (typeof object !== 'object' || object === null) return false;
  return Object.entries(expected as Record<string, unknown>).every(([key, value]) =>
    subsetMatch((object as Record<string, unknown>)[key], value),
  );
}

export class Verifier {
  private readonly ledger: Ledger;
  private readonly exec?: ExecRunner;
  private readonly grader?: Grader;
  private readonly advancerFamily?: string;

  constructor(options: VerifierOptions) {
    this.ledger = options.ledger;
    this.exec = options.exec;
    this.grader = options.grader;
    this.advancerFamily = options.advancerFamily;
  }

  public async verify(commitment: Commitment): Promise<PredicateResult> {
    switch (commitment.predicate.type) {
      case 'exec':
        return this.verifyExec(commitment);
      case 'evidence':
        return this.verifyEvidence(commitment);
      case 'rubric':
        return this.verifyRubric(commitment);
      case 'human':
        return this.verifyHuman(commitment);
      default:
        return { ok: false, evidence: [], detail: 'unknown predicate type' };
    }
  }

  private async verifyExec(commitment: Commitment): Promise<PredicateResult> {
    const command = String(commitment.predicate.spec.command ?? '').trim();
    if (!command) return { ok: false, evidence: [], detail: 'no command configured' };
    if (!this.exec) {
      return { ok: false, evidence: [], detail: 'no exec runner configured for this deployment' };
    }
    const expectExitCode = Number(commitment.predicate.spec.expectExitCode ?? 0);
    const cwd = typeof commitment.predicate.spec.cwd === 'string' ? commitment.predicate.spec.cwd : undefined;
    const timeoutMs = Number(commitment.predicate.spec.timeoutMs ?? 120_000);
    try {
      const result = await this.exec.run(command, { cwd, timeoutMs });
      const output = `${result.stdout}\n${result.stderr}`.trim();
      return {
        ok: result.exitCode === expectExitCode,
        evidence: [
          {
            kind: 'test_result',
            uri: `exec:${command}`,
            sha256: null,
            summary: `exit ${result.exitCode}\n${output.slice(-2_000)}`,
          },
        ],
        detail: result.exitCode === expectExitCode ? 'command passed' : `command exited ${result.exitCode}`,
      };
    } catch (error) {
      return {
        ok: false,
        evidence: [],
        detail: error instanceof Error ? error.message : String(error),
      };
    }
  }

  private verifyEvidence(commitment: Commitment): PredicateResult {
    const check = String(commitment.predicate.spec.check ?? '');
    const expected = commitment.predicate.spec.payload;
    switch (check) {
      case 'effect_committed':
      case 'effect_staged': {
        const stagedOk = check === 'effect_staged';
        const tool = typeof commitment.predicate.spec.tool === 'string' ? commitment.predicate.spec.tool : null;
        const effects = this.ledger
          .listEffects(commitment.id)
          .filter((effect) => (stagedOk ? effect.status === 'staged' || effect.status === 'committed' : effect.status === 'committed'))
          .filter((effect) => !tool || effect.tool === tool)
          .filter((effect) => (expected === undefined ? true : subsetMatch(effect.payload, expected)));
        if (effects.length === 0) {
          return { ok: false, evidence: [], detail: 'no matching effect exists' };
        }
        return {
          ok: true,
          evidence: effects.map((effect) => ({
            kind: 'tool_output' as const,
            uri: `effect:${effect.id}`,
            sha256: effect.payloadHash,
            summary: `${effect.tool} ${effect.status}`,
          })),
          detail: `${effects.length} effect(s) matched`,
        };
      }
      case 'fact': {
        const facts = this.ledger.listFacts({
          subject: typeof commitment.predicate.spec.subject === 'string' ? commitment.predicate.spec.subject : undefined,
          predicate: typeof commitment.predicate.spec.predicate === 'string' ? commitment.predicate.spec.predicate : undefined,
        });
        const matches = facts.filter((fact) =>
          expected === undefined ? true : subsetMatch(fact.object, expected),
        );
        if (matches.length === 0) {
          return { ok: false, evidence: [], detail: 'no active fact matches the predicate' };
        }
        return {
          ok: true,
          evidence: matches.map((fact) => ({
            kind: 'tool_output' as const,
            uri: `fact:${fact.id}`,
            sha256: null,
            summary: `${fact.subject}.${fact.predicate}`,
          })),
          detail: `${matches.length} fact(s) matched`,
        };
      }
      case 'event': {
        const events = this.ledger.listEvents({
          source: typeof commitment.predicate.spec.source === 'string' ? commitment.predicate.spec.source : undefined,
          kind: typeof commitment.predicate.spec.kind === 'string' ? commitment.predicate.spec.kind : undefined,
          limit: 500,
        });
        const matches = events.filter((event) =>
          expected === undefined ? true : subsetMatch(event.payload, expected),
        );
        if (matches.length === 0) {
          return { ok: false, evidence: [], detail: 'no matching event exists' };
        }
        return {
          ok: true,
          evidence: matches.slice(-10).map((event) => ({
            kind: 'url' as const,
            uri: `event:${event.id}`,
            sha256: null,
            summary: `${event.source}/${event.kind}`,
          })),
          detail: `${matches.length} event(s) matched`,
        };
      }
      case 'evidence': {
        const rows = this.ledger.listEvidence(commitment.id);
        const kind = typeof commitment.predicate.spec.kind === 'string' ? commitment.predicate.spec.kind : null;
        const matches = rows.filter((row) => (kind ? row.kind === kind : true));
        if (matches.length === 0) {
          return { ok: false, evidence: [], detail: 'no evidence recorded' };
        }
        return {
          ok: true,
          evidence: matches.map((row) => ({
            kind: row.kind,
            uri: row.uri,
            sha256: row.sha256,
            summary: row.summary,
          })),
        };
      }
      default:
        return { ok: false, evidence: [], detail: `unknown evidence check: ${check}` };
    }
  }

  private async verifyRubric(commitment: Commitment): Promise<PredicateResult> {
    const rubric = String(commitment.predicate.spec.rubric ?? '').trim();
    if (!rubric) return { ok: false, evidence: [], needsHuman: true, detail: 'no rubric configured' };
    if (!this.grader) {
      return { ok: false, evidence: [], needsHuman: true, detail: 'no grader configured' };
    }
    if (this.advancerFamily && this.grader.family.toLowerCase() === this.advancerFamily.toLowerCase()) {
      return {
        ok: false,
        evidence: [],
        needsHuman: true,
        detail: 'the grader must be a different model family from the advancer',
      };
    }
    const evidence = this.ledger.listEvidence(commitment.id);
    const summary = evidence
      .map((row) => `${row.kind}: ${row.summary ?? row.uri}`)
      .join('\n')
      .slice(0, 12_000);
    try {
      const result = await this.grader.grade({ rubric, evidence: summary, commitment });
      const minScore = Number(commitment.predicate.spec.minScore ?? 0.7);
      if (result.unknown) {
        return {
          ok: false,
          evidence: [],
          needsHuman: true,
          detail: `grader answered unknown: ${result.detail ?? ''}`,
        };
      }
      const passed = result.score >= minScore;
      return {
        ok: passed,
        needsHuman: true,
        evidence: [
          {
            kind: 'rubric',
            uri: `rubric:${this.grader.name}`,
            sha256: null,
            summary: `score ${result.score.toFixed(2)} (min ${minScore}) ${result.detail ?? ''}`.trim(),
          },
        ],
        detail: passed ? 'rubric passed; human acknowledgement still required' : 'rubric scored below the minimum',
      };
    } catch (error) {
      return {
        ok: false,
        evidence: [],
        needsHuman: true,
        detail: error instanceof Error ? error.message : String(error),
      };
    }
  }

  private verifyHuman(commitment: Commitment): PredicateResult {
    const approval = this.ledger.findApprovedDecision(commitment.id, 'human');
    if (!approval) {
      return { ok: false, evidence: [], needsHuman: true, detail: 'waiting for human acceptance' };
    }
    return {
      ok: true,
      evidence: [
        {
          kind: 'human_ack',
          uri: `decision:${approval.id}`,
          sha256: null,
          summary: `accepted by ${approval.decidedBy ?? 'user'}`,
        },
      ],
      detail: 'human accepted',
    };
  }

  public digestForPrompt(commitment: Commitment): string {
    const evidence = this.ledger.listEvidence(commitment.id);
    return stableStringify({
      predicate: commitment.predicate,
      evidence: evidence.slice(-10).map((row) => ({ kind: row.kind, uri: row.uri, summary: row.summary })),
    });
  }
}
