import type { SwarmRunTelemetry } from '../../types/swarm/telemetry';
import type { TaskGraph } from '../task-graph';
import type { SwarmRun } from '../../types/swarm/run';
import type { ArtifactStore } from '../artifacts/artifact-store';

export class TelemetryRecorder {
  private readonly history: SwarmRunTelemetry[] = [];

  recordRun(
    run: SwarmRun,
    graph: TaskGraph,
    artifacts: ArtifactStore,
    strategy: 'single' | 'swarm',
    metrics: {
      initialNodesCount: number;
      spawnedNodesCount: number;
      replanCount: number;
      verificationPassCount: number;
      verificationFailCount: number;
      retriesCount: number;
      toolCallsCount: number;
      llmCallsCount: number;
    },
  ): SwarmRunTelemetry {
    const allNodes = graph.getAllNodes();
    const succeededNodes = allNodes.filter((n) => n.status === 'succeeded' || n.status === 'done');
    const failedNodes = allNodes.filter((n) => n.status === 'failed');

    let outcome: SwarmRunTelemetry['outcome'] = 'failed';
    if (run.status === 'done') {
      outcome = failedNodes.length === 0 ? 'success' : 'partial';
    } else if (run.status === 'aborted') {
      outcome = 'aborted';
    }

    const durationMs = run.finishedAt && run.createdAt ? run.finishedAt - run.createdAt : 0;

    const record: SwarmRunTelemetry = {
      runId: run.id,
      task: run.rootTask,
      strategy,
      initialNodesCount: metrics.initialNodesCount,
      totalNodesCount: allNodes.length,
      spawnedNodesCount: metrics.spawnedNodesCount,
      replanCount: metrics.replanCount,
      succeededNodesCount: succeededNodes.length,
      failedNodesCount: failedNodes.length,
      artifactsCount: artifacts.listByRun(run.id).length,
      verificationPassCount: metrics.verificationPassCount,
      verificationFailCount: metrics.verificationFailCount,
      retriesCount: metrics.retriesCount,
      toolCallsCount: metrics.toolCallsCount,
      llmCallsCount: metrics.llmCallsCount,
      cost: run.cost,
      durationMs,
      outcome,
      timestamp: Date.now(),
    };

    this.history.push(record);
    return record;
  }

  getHistory(): SwarmRunTelemetry[] {
    return [...this.history];
  }

  getReport(runId: string): SwarmRunTelemetry | undefined {
    return this.history.find((r) => r.runId === runId);
  }
}
