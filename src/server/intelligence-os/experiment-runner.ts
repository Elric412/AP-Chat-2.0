/**
 * Server-side ExperimentRunner.
 *
 * Evaluates baseline and candidate on the same cases. It fails closed when the
 * host cannot prove OS-level isolation: a JavaScript VM is not a security
 * boundary, so evaluation never runs in the trusted process without one.
 *
 * The actual evaluation logic is supplied by the host (it owns the dataset and
 * the baseline/candidate implementation). When no evaluator is configured the
 * runner refuses clearly rather than fabricating a result.
 */

import { ServerSandboxRunner } from './sandbox';
import type { ExperimentRunner } from '../../intelligence-os/evolution';

export type ExperimentCaseEvaluator = (input: {
  readonly caseId: string;
  readonly input: string;
  readonly variant: 'baseline' | 'candidate';
  readonly candidateId: string | null;
  readonly trial: number;
}) => Promise<{ readonly passed: boolean; readonly costMicros: number; readonly verified: boolean; readonly latencyMs: number; readonly failureCategory: string | null }>;

export class ServerExperimentRunner implements ExperimentRunner {
  private readonly sandbox = new ServerSandboxRunner();
  private evaluator: ExperimentCaseEvaluator | null;

  constructor(evaluator: ExperimentCaseEvaluator | null = null) {
    this.evaluator = evaluator;
  }

  /** Host-provided evaluator registration; keeps the runner instance stable. */
  setEvaluator(evaluator: ExperimentCaseEvaluator | null): void {
    this.evaluator = evaluator;
  }

  getEvaluator(): ExperimentCaseEvaluator | null {
    return this.evaluator;
  }

  async run(input: {
    readonly caseId: string;
    readonly input: string;
    readonly variant: 'baseline' | 'candidate';
    readonly candidateId: string | null;
    readonly trial: number;
  }): Promise<{ readonly passed: boolean; readonly costMicros: number; readonly verified: boolean; readonly latencyMs: number; readonly failureCategory: string | null }> {
    const isolation = this.sandbox.isolation();
    if (!isolation.isolated) {
      throw new Error(`protected experiment evaluation unavailable: ${isolation.detail}`);
    }
    if (!this.evaluator) {
      throw new Error('protected experiment evaluation unavailable: no evaluator configured for this host');
    }
    return this.evaluator(input);
  }
}
