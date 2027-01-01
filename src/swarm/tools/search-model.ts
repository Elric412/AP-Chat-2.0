/**
 * Resolve which provider/model the swarm should use for a web_search probe.
 *
 * Web search in this app is provider-native grounding, so it only works on a
 * model whose capabilities declare `supportsWebSearch`. We prefer the model the
 * swarm is already running on; otherwise we fall back to the first grounded
 * model the user holds a key for. Returns null when none is available.
 *
 * Lazily reads the store so the pure swarm core stays store-free until a search
 * is actually requested.
 */
import type { ProviderId } from '../../types/models';

export interface SwarmSearchModel {
  provider: ProviderId;
  model: string;
}

let override: SwarmSearchModel | null = null;

/** The orchestrator sets the current run's model so search prefers it. */
export function setSwarmSearchModel(model: SwarmSearchModel | null): void {
  override = model;
}

export async function getActiveSwarmSearchModel(): Promise<SwarmSearchModel | null> {
  try {
    const { useAppStore } = await import('../../store');
    const { MODEL_REGISTRY } = await import('../../constants/model-registry');
    const state = useAppStore.getState() as unknown as {
      keyRecords?: Array<{ providerId: ProviderId }>;
    };
    const keyed = new Set((state.keyRecords ?? []).map((r) => r.providerId));

    // Prefer the run's own model if it supports grounding + is keyed.
    if (override) {
      const m = MODEL_REGISTRY.find((x) => x.id === override!.model || (x.providerId === override!.provider && x.id === override!.model));
      if (m?.capabilities.supportsWebSearch && (m.providerId === 'ollama' || keyed.has(m.providerId as ProviderId))) {
        return { provider: m.providerId as ProviderId, model: m.id };
      }
    }

    // Otherwise: first grounded model the user can actually call.
    const grounded = MODEL_REGISTRY.find(
      (m) => m.capabilities.supportsWebSearch && (m.providerId === 'ollama' || keyed.has(m.providerId as ProviderId)),
    );
    if (grounded) return { provider: grounded.providerId as ProviderId, model: grounded.id };
    return null;
  } catch {
    return override;
  }
}
