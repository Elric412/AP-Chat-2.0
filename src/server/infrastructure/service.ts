/**
 * Process-wide infrastructure runtime.
 *
 * Every store in this layer shares the execution kernel's SQLite database and
 * its transaction wrapper. Events emitted by artifacts, turns, automations,
 * improvement experiments and maintenance operations go through the same
 * canonical event store, so the trace an agent inspects is the real one.
 */

import { getExecutionRuntime, type ExecutionRuntime } from '../execution/runtime';
import type { ContentObjectStore } from '../execution/object-store';
import type { SqliteAccess } from '../../execution/sqlite';
import type { EventEnvelopeInput } from '../../infrastructure/events';
import { detectObservationSignals, type ObservationSignal } from '../../infrastructure/evolution';
import { ConversationEventStore } from './event-store';
import { ArtifactRevisionStore } from './artifact-revisions';
import { TurnCoordinator } from './turn-coordinator';
import { AutomationStore } from './automations';
import { checkCandidateActivatable, EvolutionLedger } from './evolution-ledger';
import { MaintenanceLedger } from './maintenance-ledger';
import { UsageLedger } from './usage-ledger';
import { CheckpointStore } from './checkpoints';
import { TransportService } from './transport-service';
import { createDefaultHarnessRegistry } from './harness-adapters';
import type { HarnessRegistry } from '../../infrastructure/harness-adapter';

export interface TraceObservation {
  readonly conversationId: string | null;
  readonly eventCounts: Record<string, number>;
  readonly signals: readonly ObservationSignal[];
  readonly sampledEvents: number;
}

export class InfrastructureRuntime {
  public readonly events: ConversationEventStore;
  public readonly artifacts: ArtifactRevisionStore;
  public readonly turns: TurnCoordinator;
  public readonly automations: AutomationStore;
  public readonly evolution: EvolutionLedger;
  public readonly maintenance: MaintenanceLedger;
  public readonly usage: UsageLedger;
  public readonly checkpoints: CheckpointStore;
  public readonly harnesses: HarnessRegistry;
  public readonly transport: TransportService;

  constructor(execution: ExecutionRuntime) {
    const handle: SqliteAccess = execution.store.durableHandle();
    const eventStore = new ConversationEventStore({ db: handle.db, tx: handle.tx });
    this.events = eventStore;
    const onEvent = (input: EventEnvelopeInput): void => {
      const result = eventStore.append(input);
      if (!result.ok) {
        console.warn('[Infrastructure] event rejected:', result.issues.join('; '));
      }
    };
    this.artifacts = new ArtifactRevisionStore({
      db: handle.db,
      tx: handle.tx,
      blobs: execution.blobs as ContentObjectStore,
      onEvent,
    });
    this.turns = new TurnCoordinator({ db: handle.db, tx: handle.tx, onEvent });
    this.automations = new AutomationStore({ db: handle.db, tx: handle.tx, onEvent });
    this.evolution = new EvolutionLedger({ db: handle.db, tx: handle.tx, onEvent });
    this.maintenance = new MaintenanceLedger({
      db: handle.db,
      tx: handle.tx,
      onEvent,
      verifyCandidate: (tenantId, candidateId) => checkCandidateActivatable(this.evolution, tenantId, candidateId),
    });
    this.usage = new UsageLedger({ db: handle.db, tx: handle.tx });
    this.checkpoints = new CheckpointStore({
      db: handle.db,
      tx: handle.tx,
      artifacts: this.artifacts,
      onEvent,
      workspace: {
        restoreWorkspace: async (actor, workspaceId, snapshotId) => {
          const { workspaceService } = await import('../workspace/workspace-service');
          await workspaceService.restore(actor, workspaceId, snapshotId);
        },
        forkWorkspace: async (actor, workspaceId, name) => {
          const { workspaceService } = await import('../workspace/workspace-service');
          const record = await workspaceService.fork(actor, workspaceId, name);
          return { workspaceId: record.workspaceId };
        },
        snapshotWorkspace: async (actor, workspaceId, label) => {
          const { workspaceService } = await import('../workspace/workspace-service');
          const snapshot = await workspaceService.snapshot(actor, workspaceId, label);
          return { snapshotId: snapshot.snapshotId };
        },
      },
    });
    this.harnesses = createDefaultHarnessRegistry();
    this.transport = new TransportService({
      db: handle.db,
      tx: handle.tx,
      turns: this.turns,
      onEvent,
      resolveSecret: (tenantId, credentialRef) => {
        void tenantId;
        const key = `AP_CHAT_CREDENTIAL_${credentialRef.replace(/[^A-Za-z0-9]+/g, '_').toUpperCase()}`;
        const value = process.env[key];
        return value && value.length > 0 ? value : null;
      },
    });
  }

  /**
   * Derive improvement signals from stored trace events. The evidence ids are
   * real event ids from the canonical stream, never a model summary.
   */
  observeTrace(tenantId: string, conversationId?: string): TraceObservation {
    const counts = this.events.countByType(tenantId, { conversationId });
    const page = this.events.list({
      tenantId,
      ...(conversationId ? { conversationId } : {}),
      limit: 200,
      direction: 'desc',
    });
    const failedToolEventIds = page.events
      .filter((row) => row.event.type === 'tool.failed' || row.event.type === 'turn.failed')
      .map((row) => row.event.id);
    const retryEventIds = page.events.filter((row) => row.event.type === 'model.retry').map((row) => row.event.id);
    const traceEventIds = page.events.map((row) => row.event.id);
    let totalCostUsd = 0;
    for (const row of page.events) {
      if (row.event.type !== 'model.usage.recorded') continue;
      const cost = row.event.payload.costUsd;
      if (typeof cost === 'number' && Number.isFinite(cost)) totalCostUsd += cost;
    }
    const modelCallCount = (counts['model.request'] ?? 0) + (counts['model.response'] ?? 0);
    const signals = detectObservationSignals({
      eventCounts: counts,
      failedToolEventIds,
      retryEventIds,
      traceEventIds,
      totalCostUsd,
      modelCallCount,
    });
    return {
      conversationId: conversationId ?? null,
      eventCounts: counts,
      signals,
      sampledEvents: page.events.length,
    };
  }
}

let runtime: InfrastructureRuntime | null = null;

export function getInfrastructureRuntime(): InfrastructureRuntime {
  if (!runtime) runtime = new InfrastructureRuntime(getExecutionRuntime());
  return runtime;
}

/** Test hook: drop the singleton after closing the execution runtime. */
export function resetInfrastructureRuntime(): void {
  runtime = null;
}
