/**
 * Budget & Cost Accounting for Verification Subsystem
 * 
 * Enforces:
 * - Max verifier call limits
 * - Max verifier token usage
 * - Max verifier financial cost
 * - Configurable exhaustion policies: 'fail-open' | 'fail-closed' | 'mark-unverified'
 */

import type { TokenUsage } from '../../types/adapters';
import type { BudgetExhaustedPolicy, VerificationConfig } from '../../types/swarm/verification';
import { MODEL_REGISTRY } from '../../constants/model-registry';

export interface VerifierBudgetState {
  callCount: number;
  totalTokens: TokenUsage;
  estimatedCostUsd: number;
  totalLatencyMs: number;
}

export class VerifierBudgetTracker {
  private callCount = 0;
  private totalInputTokens = 0;
  private totalOutputTokens = 0;
  private totalThinkingTokens = 0;
  private totalCachedTokens = 0;
  private totalTokens = 0;
  private totalLatencyMs = 0;
  private estimatedCostUsd = 0;

  constructor(private readonly config?: Partial<VerificationConfig>) {}

  public recordUsage(
    usage: TokenUsage | undefined,
    latencyMs: number,
    modelId?: string,
  ): number {
    this.callCount++;
    this.totalLatencyMs += latencyMs;

    if (usage) {
      this.totalInputTokens += usage.inputTokens;
      this.totalOutputTokens += usage.outputTokens;
      this.totalThinkingTokens += usage.thinkingTokens;
      this.totalCachedTokens += usage.cachedTokens;
      this.totalTokens += usage.totalTokens;
    }

    const callCost = this.estimateCallCost(usage, modelId);
    this.estimatedCostUsd += callCost;
    return callCost;
  }

  public checkBudgetExceeded(): {
    exceeded: boolean;
    reason?: string;
    policy: BudgetExhaustedPolicy;
  } {
    const policy = this.config?.budgetExhaustedPolicy ?? 'mark-unverified';

    if (this.config?.maxVerifierCalls && this.callCount >= this.config.maxVerifierCalls) {
      return {
        exceeded: true,
        reason: `Exceeded max verifier calls limit (${this.callCount}/${this.config.maxVerifierCalls})`,
        policy,
      };
    }

    if (this.config?.maxVerifierTokens && this.totalTokens >= this.config.maxVerifierTokens) {
      return {
        exceeded: true,
        reason: `Exceeded max verifier tokens budget (${this.totalTokens}/${this.config.maxVerifierTokens})`,
        policy,
      };
    }

    if (this.config?.maxVerifierCost && this.estimatedCostUsd >= this.config.maxVerifierCost) {
      return {
        exceeded: true,
        reason: `Exceeded max verifier cost budget ($${this.estimatedCostUsd.toFixed(4)}/$${this.config.maxVerifierCost})`,
        policy,
      };
    }

    return { exceeded: false, policy };
  }

  public getState(): VerifierBudgetState {
    return {
      callCount: this.callCount,
      totalTokens: {
        inputTokens: this.totalInputTokens,
        outputTokens: this.totalOutputTokens,
        thinkingTokens: this.totalThinkingTokens,
        cachedTokens: this.totalCachedTokens,
        totalTokens: this.totalTokens,
      },
      estimatedCostUsd: this.estimatedCostUsd,
      totalLatencyMs: this.totalLatencyMs,
    };
  }

  private estimateCallCost(usage?: TokenUsage, modelId?: string): number {
    if (!usage || !modelId) return 0;
    const entry = MODEL_REGISTRY.find((m) => m.id === modelId);
    if (!entry?.pricing) return 0;

    const inputCost = (usage.inputTokens / 1_000_000) * entry.pricing.inputPerMillionTokens;
    const outputCost = (usage.outputTokens / 1_000_000) * entry.pricing.outputPerMillionTokens;
    const thinkingCost = entry.pricing.thinkingPerMillionTokens
      ? (usage.thinkingTokens / 1_000_000) * entry.pricing.thinkingPerMillionTokens
      : 0;

    return inputCost + outputCost + thinkingCost;
  }
}
