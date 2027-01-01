/**
 * Routing policy — the user's rule for how a model is chosen.
 *
 * Lives in `src/models` (not with the job domain) because it describes routing.
 * The job domain snapshots it; the router consumes it; neither owns the other.
 * A background job keeps its own copy so an unattended run cannot drift onto a
 * different model because someone edited a setting in another tab.
 */

import type { ProviderId } from '../types/models';

export type RoutingMode = 'manual' | 'auto' | 'quality_first' | 'balanced' | 'cost_first' | 'latency_first';

export const ROUTING_MODES: readonly RoutingMode[] = [
  'manual',
  'auto',
  'quality_first',
  'balanced',
  'cost_first',
  'latency_first',
];

export function isRoutingMode(value: unknown): value is RoutingMode {
  return typeof value === 'string' && (ROUTING_MODES as readonly string[]).includes(value);
}

export interface RoutingPolicy {
  mode: RoutingMode;
  policyVersion: number;
  allowedProviders: ProviderId[];
  excludedProviders: ProviderId[];
  allowedModels: string[];
  excludedModels: string[];
  maxEstimatedCostUsd: number | null;
  targetLatencyMs: number | null;
  /** Minimum trustworthy samples before observed evidence may outrank a prior. */
  minEvidenceSamples: number;
  /** Explicit capability requirements, e.g. `tool_use`. */
  requiredCapabilities: string[];
  allowFallback: boolean;
  allowEscalation: boolean;
  /** A legacy alias this policy was migrated from, for disclosure in the UI. */
  legacyAlias: string | null;
}

/** Alias kept for the job domain, where the policy is snapshotted. */
export type JobRoutingPolicy = RoutingPolicy;

export const ROUTING_POLICY_VERSION = 1;

export const DEFAULT_ROUTING_POLICY: RoutingPolicy = {
  mode: 'manual',
  policyVersion: ROUTING_POLICY_VERSION,
  allowedProviders: [],
  excludedProviders: [],
  allowedModels: [],
  excludedModels: [],
  maxEstimatedCostUsd: null,
  targetLatencyMs: null,
  minEvidenceSamples: 5,
  requiredCapabilities: [],
  allowFallback: true,
  allowEscalation: false,
  legacyAlias: null,
};

/** Human labels, so the UI never invents its own wording per screen. */
export const ROUTING_MODE_LABELS: Record<RoutingMode, { name: string; description: string }> = {
  manual: {
    name: 'Manual',
    description: 'Use exactly the model you selected. Nothing is re-routed.',
  },
  auto: {
    name: 'Auto',
    description: 'Balance quality, reliability, latency and cost within your constraints.',
  },
  quality_first: {
    name: 'Quality first',
    description: 'Prefer the model with the strongest verified results for this kind of task.',
  },
  balanced: {
    name: 'Balanced',
    description: 'Weigh quality, reliability, latency and cost evenly.',
  },
  cost_first: {
    name: 'Cost first',
    description: 'Cheapest eligible model that still meets the task requirements.',
  },
  latency_first: {
    name: 'Latency first',
    description: 'Fastest eligible model that still clears the quality bar.',
  },
};
