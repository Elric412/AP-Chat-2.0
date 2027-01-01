import type {
  ExecutableContract,
  ExplorationResult,
  OQRConfig,
  PartitionDecision,
} from '../../types/swarm/oqr';
import { DEFAULT_OQR_CONFIG } from '../../types/swarm/oqr';

export class PartitionOptimizer {
  private readonly config: OQRConfig['partition'];

  constructor(config: Partial<OQRConfig['partition']> = {}) {
    this.config = { ...DEFAULT_OQR_CONFIG.partition, ...config };
  }

  decide(exploration: ExplorationResult): PartitionDecision {
    if (!this.config.enabled) return { kind: 'single', reason: 'Partitioning disabled by policy.' };
    if (exploration.regions.length < 2) return { kind: 'single', reason: 'Explorer found fewer than two regions.' };
    if (exploration.regions.length > this.config.maxBranches) {
      return { kind: 'single', reason: `Proposed ${exploration.regions.length} branches exceeds max ${this.config.maxBranches}.` };
    }
    if (exploration.regions.some((region) => region.workScore < this.config.minWorkScorePerBranch)) {
      return { kind: 'single', reason: 'At least one region is too small to amortize a branch.' };
    }
    if (exploration.boundaries.some((boundary) => !boundary.contractable)) {
      return { kind: 'single', reason: 'At least one cross-region boundary is not contractable.' };
    }

    const regionIds = new Set(exploration.regions.map((region) => region.id));
    if (exploration.boundaries.some((boundary) => !regionIds.has(boundary.fromRegionId) || !regionIds.has(boundary.toRegionId))) {
      return { kind: 'single', reason: 'Boundary references an unknown region.' };
    }

    const contracts: ExecutableContract[] = exploration.boundaries.map((boundary, index) => ({
      id: `contract-${index + 1}`,
      boundary: `${boundary.fromRegionId}->${boundary.toRegionId}`,
      description: boundary.description,
      providerChecks: [`Provider preserves boundary: ${boundary.description}`],
      consumerChecks: [`Consumer preserves boundary: ${boundary.description}`],
      version: 1,
    }));

    const reason = contracts.length === 0
      ? `Forking ${exploration.regions.length} independent regions with no cross-region boundaries.`
      : `Forking ${exploration.regions.length} substantial regions across ${contracts.length} explicit contract boundary/boundaries.`;

    return {
      kind: 'fork',
      regions: exploration.regions,
      contracts,
      reason,
    };
  }
}
