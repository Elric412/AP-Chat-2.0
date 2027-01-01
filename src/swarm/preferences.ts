import { findModel } from '../constants/model-registry';
import type { ProviderId } from '../types/models';
import type { SwarmExecutionMode } from '../types/swarm/oqr';
import type { OrchestratorConfig } from '../types/swarm/run';

export type SwarmAgentCountMode = 'auto' | 'custom';

export interface SwarmPreferences {
  agentCountMode: SwarmAgentCountMode;
  customAgentCount: number;
  plannerModelId: string | null;
  workerModelId: string | null;
  executionMode: SwarmExecutionMode;
  routingStrategy: OrchestratorConfig['routingStrategy'];
  forceSwarm: boolean;
  enableVerification: boolean;
  enableAdaptiveReplanning: boolean;
  maxRetriesPerTask: number;
}

/** Hard boundaries matching the planner schema and roster constraints. */
export const MIN_SWARM_AGENTS = 2;
export const MAX_SWARM_AGENTS = 8;
export const MAX_SWARM_RETRIES = 3;

export const DEFAULT_SWARM_PREFERENCES: SwarmPreferences = {
  agentCountMode: 'auto',
  customAgentCount: 4,
  plannerModelId: null,
  workerModelId: null,
  executionMode: 'oqr',
  routingStrategy: 'hybrid',
  forceSwarm: true,
  enableVerification: true,
  enableAdaptiveReplanning: false,
  maxRetriesPerTask: 2,
};

const STORAGE_KEY = 'byok-swarm-preferences';

export function clampSwarmAgentCount(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_SWARM_PREFERENCES.customAgentCount;
  return Math.min(MAX_SWARM_AGENTS, Math.max(MIN_SWARM_AGENTS, Math.round(value)));
}

export function clampSwarmRetries(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_SWARM_PREFERENCES.maxRetriesPerTask;
  return Math.min(MAX_SWARM_RETRIES, Math.max(0, Math.round(value)));
}

export function normalizeSwarmPreferences(raw: Partial<SwarmPreferences> | null | undefined): SwarmPreferences {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_SWARM_PREFERENCES };

  const agentCountMode: SwarmAgentCountMode = raw.agentCountMode === 'custom' ? 'custom' : 'auto';
  const executionMode: SwarmExecutionMode = raw.executionMode === 'legacy' ? 'legacy' : 'oqr';
  const routingStrategy: OrchestratorConfig['routingStrategy'] =
    raw.routingStrategy === 'heuristic' || raw.routingStrategy === 'llm' || raw.routingStrategy === 'hybrid'
      ? raw.routingStrategy
      : DEFAULT_SWARM_PREFERENCES.routingStrategy;

  const plannerModelId = typeof raw.plannerModelId === 'string' && findModel(raw.plannerModelId)
    ? raw.plannerModelId
    : null;
  const workerModelId = typeof raw.workerModelId === 'string' && findModel(raw.workerModelId)
    ? raw.workerModelId
    : null;

  return {
    agentCountMode,
    customAgentCount: clampSwarmAgentCount(raw.customAgentCount ?? DEFAULT_SWARM_PREFERENCES.customAgentCount),
    plannerModelId,
    workerModelId,
    executionMode,
    routingStrategy,
    forceSwarm: typeof raw.forceSwarm === 'boolean' ? raw.forceSwarm : DEFAULT_SWARM_PREFERENCES.forceSwarm,
    enableVerification: typeof raw.enableVerification === 'boolean'
      ? raw.enableVerification
      : DEFAULT_SWARM_PREFERENCES.enableVerification,
    enableAdaptiveReplanning: typeof raw.enableAdaptiveReplanning === 'boolean'
      ? raw.enableAdaptiveReplanning
      : DEFAULT_SWARM_PREFERENCES.enableAdaptiveReplanning,
    maxRetriesPerTask: clampSwarmRetries(raw.maxRetriesPerTask ?? DEFAULT_SWARM_PREFERENCES.maxRetriesPerTask),
  };
}

export function readSwarmPreferences(): SwarmPreferences {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_SWARM_PREFERENCES };
    return normalizeSwarmPreferences(JSON.parse(raw) as Partial<SwarmPreferences>);
  } catch {
    return { ...DEFAULT_SWARM_PREFERENCES };
  }
}

export function writeSwarmPreferences(prefs: SwarmPreferences): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    /* ignore storage quota failures */
  }
}

export function resolveSwarmRoleModel(
  modelId: string | null,
  fallbackProvider: ProviderId,
  fallbackModelId: string,
): { provider: ProviderId; model: string } {
  if (modelId) {
    const entry = findModel(modelId);
    if (entry && entry.modalities.output.includes('text')) {
      return { provider: entry.providerId, model: entry.id };
    }
  }
  return { provider: fallbackProvider, model: fallbackModelId };
}

export function buildSwarmConfigOverrides(
  prefs: SwarmPreferences,
  fallbackProvider: ProviderId,
  fallbackModelId: string,
): Partial<OrchestratorConfig> {
  const decomposeModel = resolveSwarmRoleModel(prefs.plannerModelId, fallbackProvider, fallbackModelId);
  const synthesizeModel = resolveSwarmRoleModel(prefs.workerModelId, fallbackProvider, fallbackModelId);

  if (prefs.agentCountMode === 'custom') {
    const count = clampSwarmAgentCount(prefs.customAgentCount);
    return {
      decomposeModel,
      synthesizeModel,
      executionMode: prefs.executionMode,
      routingStrategy: prefs.routingStrategy,
      forceSwarm: prefs.forceSwarm,
      enableVerification: prefs.enableVerification,
      enableAdaptiveReplanning: prefs.enableAdaptiveReplanning,
      maxRetriesPerTask: clampSwarmRetries(prefs.maxRetriesPerTask),
      targetAgentCount: count,
      maxConcurrency: Math.min(Math.max(2, count), 6),
      nodeBudget: Math.max(count * 2 + 4, 12),
      oqr: {
        partition: {
          maxBranches: count,
        },
      },
    };
  }

  return {
    decomposeModel,
    synthesizeModel,
    executionMode: prefs.executionMode,
    routingStrategy: prefs.routingStrategy,
    forceSwarm: prefs.forceSwarm,
    enableVerification: prefs.enableVerification,
    enableAdaptiveReplanning: prefs.enableAdaptiveReplanning,
    maxRetriesPerTask: clampSwarmRetries(prefs.maxRetriesPerTask),
  };
}
