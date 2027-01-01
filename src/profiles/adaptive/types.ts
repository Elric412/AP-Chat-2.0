import type { EffectiveProfile } from '../types';

export type ProfileMode = 'adaptive' | 'manual';

export type AdaptiveCategory =
  | 'qa'
  | 'explore'
  | 'research'
  | 'plan'
  | 'architect'
  | 'implement'
  | 'debug'
  | 'review'
  | 'security'
  | 'verify'
  | 'test'
  | 'performance'
  | 'docs'
  | 'ui'
  | 'orchestrate';

export type AdaptiveStage = 'direct' | 'explore' | 'plan' | 'build' | 'verify' | 'report';

export type AdaptiveComplexity = 'low' | 'medium' | 'high';

export interface AdaptiveSignals {
  readonly prompt: string;
  readonly mode?: 'chat' | 'agent' | 'research';
  readonly sandboxEnabled?: boolean;
  readonly webSearchEnabled?: boolean;
  readonly hasAttachments?: boolean;
  readonly attachmentTypes?: readonly string[];
  readonly turnCount?: number;
  readonly previousToolCount?: number;
  readonly previousToolFailures?: number;
  readonly mutatedWorkspace?: boolean;
  readonly requestedVerification?: boolean;
}

export interface AdaptiveClassification {
  readonly category: AdaptiveCategory;
  readonly complexity: AdaptiveComplexity;
  readonly stage: AdaptiveStage;
  readonly confidence: number;
  readonly factors: readonly string[];
}

export interface AdaptiveDecision {
  readonly mode: ProfileMode;
  readonly selectedProfileId: string;
  readonly selectedDisplayName: string;
  readonly effectiveAuthority: EffectiveProfile['authority'];
  readonly category: AdaptiveCategory;
  readonly complexity: AdaptiveComplexity;
  readonly stage: AdaptiveStage;
  readonly confidence: number;
  readonly factors: readonly string[];
  readonly constrainedBy: readonly string[];
  readonly degradedCapabilities: readonly string[];
  readonly previousProfileId: string | null;
  readonly switchedFromPrevious: boolean;
  readonly overrideActive: boolean;
  readonly decidedAt: number;
}
