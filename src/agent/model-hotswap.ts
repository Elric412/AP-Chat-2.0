/**
 * Model hot-swap and self-mutation.
 *
 * A run may propose changing its own model or instructions. The proposal is
 * validated against a small allow-list, then applied atomically. Application
 * is serialized on a barrier key so two proposals cannot interleave.
 */

export interface ModelSwapProposal {
  modelId: string;
  reason: string;
  instructions?: string;
}

export interface ValidationResult {
  ok: boolean;
  errors: string[];
}

export class ModelHotSwap {
  private currentModelId: string;
  private currentInstructions: string;
  readonly serializeKey = "*";

  constructor(modelId: string, instructions = "") {
    this.currentModelId = modelId;
    this.currentInstructions = instructions;
  }

  get modelId(): string {
    return this.currentModelId;
  }

  get instructions(): string {
    return this.currentInstructions;
  }

  validate(proposal: ModelSwapProposal, allowedModels: readonly string[]): ValidationResult {
    const errors: string[] = [];
    if (!allowedModels.includes(proposal.modelId)) errors.push(`model not allowed: ${proposal.modelId}`);
    if (!proposal.reason || proposal.reason.trim().length === 0) errors.push("reason required");
    if (proposal.instructions !== undefined && proposal.instructions.length > 20000) errors.push("instructions too long");
    return { ok: errors.length === 0, errors };
  }

  apply(proposal: ModelSwapProposal, allowedModels: readonly string[]): ValidationResult {
    const v = this.validate(proposal, allowedModels);
    if (!v.ok) return v;
    this.currentModelId = proposal.modelId;
    if (proposal.instructions !== undefined) this.currentInstructions = proposal.instructions;
    return v;
  }
}