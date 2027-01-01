import type { RunId } from './ids';
import type { CostRollup } from './run';

export interface SwarmRunTelemetry {
  runId: RunId;
  task: string;
  strategy: 'single' | 'swarm';
  initialNodesCount: number;
  totalNodesCount: number;
  spawnedNodesCount: number;
  replanCount: number;
  succeededNodesCount: number;
  failedNodesCount: number;
  artifactsCount: number;
  verificationPassCount: number;
  verificationFailCount: number;
  retriesCount: number;
  toolCallsCount: number;
  llmCallsCount: number;
  cost: CostRollup;
  durationMs: number;
  outcome: 'success' | 'partial' | 'failed' | 'aborted';
  timestamp: number;
}
