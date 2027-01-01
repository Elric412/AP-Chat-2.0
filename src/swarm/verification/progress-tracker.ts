/**
 * Online Progress Tracker
 * 
 * Tracks step-by-step progress towards the goal, evaluating milestone delta,
 * detecting regressions / plateauing, and generating proactive remediation flags.
 */

import type {
  ProgressCheckpoint,
  ProgressTrackingResult,
} from '../../types/swarm/verification';
import { LLMVerifierEngine } from './llm-verifier';

export class ProgressTracker {
  private checkpoints: ProgressCheckpoint[] = [];
  private history: ProgressTrackingResult[] = [];
  private currentScore = 0.0;

  constructor(
    private readonly goal: string,
    private readonly verifier: LLMVerifierEngine = new LLMVerifierEngine(),
  ) {}

  public async recordCheckpoint(
    stepName: string,
    actionTaken: string,
    stateSnapshot: string,
    signal?: AbortSignal,
  ): Promise<ProgressTrackingResult> {
    const stepIndex = this.checkpoints.length + 1;
    const checkpoint: ProgressCheckpoint = {
      stepIndex,
      stepName,
      actionTaken,
      stateSnapshot,
      timestamp: Date.now(),
    };

    const previousCheckpoint = this.checkpoints.length > 0
      ? this.checkpoints[this.checkpoints.length - 1]
      : undefined;

    const trackingResult = await this.verifier.track(
      this.goal,
      checkpoint,
      previousCheckpoint,
      this.currentScore,
      signal,
    );

    this.checkpoints.push(checkpoint);
    this.history.push(trackingResult);
    this.currentScore = trackingResult.estimatedProgress;

    return trackingResult;
  }

  public getHistory(): readonly ProgressTrackingResult[] {
    return this.history;
  }

  public getCurrentProgress(): number {
    return this.currentScore;
  }

  public isPlateaued(): boolean {
    if (this.history.length < 3) return false;
    const recent = this.history.slice(-3);
    const maxDelta = Math.max(...recent.map((r) => Math.abs(r.progressDelta)));
    return maxDelta < 0.03 && this.currentScore < 0.8;
  }

  public isRegressing(): boolean {
    if (this.history.length === 0) return false;
    const latest = this.history[this.history.length - 1];
    return latest.trajectoryStatus === 'regressing' || latest.progressDelta < -0.05;
  }
}
