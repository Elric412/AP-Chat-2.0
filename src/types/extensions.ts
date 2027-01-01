/**
 * Unified Extension Intelligence types.
 *
 * Skills and design systems stay separate domains: a skill says how to do
 * work, a design system says what the result must look and feel like. The
 * coordinator combines their independent decisions into one ExtensionPlan and
 * one routing trace without merging their responsibilities.
 */

import type { SkillCompositionPlan } from '../engine/skill-composer';
import type {
  DesignApplicationMode,
  DesignSystemContext,
  DesignSurface,
} from './design-systems';

export type { DesignApplicationMode } from './design-systems';

export type SkillInvocationPolicy =
  | 'automatic'
  | 'manual'
  | 'explicit'
  | 'disabled'
  | 'permission-required';

export type ExplicitRefStatus = 'resolved' | 'not-found';

export interface ExplicitSkillReference {
  readonly raw: string;
  readonly normalized: string;
  readonly source: 'message' | 'command-argument' | 'ui-selection';
  readonly status: ExplicitRefStatus;
  readonly resolvedId?: string;
  readonly matchedBy?: 'id' | 'name' | 'alias' | 'namespace';
}

export interface SkillCandidateTrace {
  readonly id: string;
  readonly name: string;
  readonly bm25: number;
  readonly semantic: number;
  readonly metadata: number;
  readonly hybridBoost: number;
  readonly lexical: number;
  readonly negativeMatches: readonly string[];
  readonly policy: SkillInvocationPolicy;
  readonly outcome: 'selected' | 'rejected' | 'abstained';
  readonly reason?: string;
}

export interface SkillRoutingDecision {
  readonly taskIntent: string;
  readonly explicitReferences: readonly ExplicitSkillReference[];
  readonly selected: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly invocation: 'explicit' | 'automatic';
    readonly policy: SkillInvocationPolicy;
    readonly score: number;
    readonly reasons: readonly string[];
    readonly resources: readonly string[];
    readonly requiredCapabilities: readonly string[];
    readonly ownerPluginId?: string;
    readonly packageId?: string;
    readonly version?: string;
    readonly source?: string;
  }>;
  readonly rejected: ReadonlyArray<{ readonly id: string; readonly reason: string; readonly score?: number }>;
  readonly candidates: readonly SkillCandidateTrace[];
  readonly abstained: boolean;
  readonly abstainReason?: string;
  readonly commandExecution: {
    readonly detected: boolean;
    readonly command?: string;
    readonly repository?: string;
    readonly skills: readonly string[];
    readonly externalWorkflow: boolean;
    readonly note?: string;
  };
  readonly policy: {
    readonly authority: 'explicit' | 'automatic' | 'none';
    readonly autoSelectAllowed: boolean;
  };
  /** Ordered workflow phases of the selected skills. */
  readonly workflow: readonly string[];
}

export type DesignCapabilityKind =
  | 'visual-language'
  | 'tokens'
  | 'typography-color'
  | 'layout'
  | 'component-specs'
  | 'code-components'
  | 'motion'
  | 'assets-fonts-icons'
  | 'accessibility'
  | 'implementation-examples';

export interface DesignRegistryEntry {
  readonly id: string;
  readonly name: string;
  readonly aliases: readonly string[];
  readonly filenames: readonly string[];
  readonly sourcePath: string;
  readonly description: string;
  readonly philosophy: string;
  readonly category?: string;
  readonly tags: readonly string[];
  readonly version?: string;
  readonly provenance: {
    readonly source: string;
    readonly contentHash: string;
    readonly metadataQuality: string;
  };
  readonly capabilities: readonly DesignCapabilityKind[];
  readonly providesCodeComponents: boolean;
  readonly intendedProducts: readonly string[];
  readonly frameworks: readonly string[];
}

export interface DesignExplicitReference {
  readonly raw: string;
  readonly normalized: string;
  readonly status: ExplicitRefStatus;
  readonly designSystemId?: string;
  readonly matchedAlias?: string;
  readonly matchedBy?: 'id' | 'alias' | 'filename' | 'named-document';
}

export interface ProjectDesignContext {
  readonly framework?: string;
  readonly hasDesignMd: boolean;
  readonly designMdPath?: string;
  readonly cssVariables: readonly string[];
  readonly tailwind: boolean;
  readonly componentLibraries: readonly string[];
  readonly existingDesignSystemId?: string;
  readonly notes: readonly string[];
}

export interface DesignRoutingDecision {
  readonly intent: string;
  readonly surface: DesignSurface | null;
  readonly explicitReferences: readonly DesignExplicitReference[];
  readonly primary: {
    readonly id: string;
    readonly name: string;
    readonly mode: DesignApplicationMode;
    readonly confidence: number;
    readonly reasonCodes: readonly string[];
    readonly loadScope: string;
    readonly sections: readonly string[];
    readonly hash: string;
  } | null;
  readonly supplementary: readonly {
    readonly id: string;
    readonly name: string;
    readonly mode: DesignApplicationMode;
    readonly reasonCodes: readonly string[];
  }[];
  readonly applicationMode: DesignApplicationMode | null;
  readonly selectionReason: string;
  readonly candidates: readonly { readonly id: string; readonly name: string; readonly score: number; readonly reason: string }[];
  readonly excluded: readonly { readonly designSystemId: string; readonly reason: string }[];
  readonly needsClarification: boolean;
  readonly projectContext: ProjectDesignContext | null;
  readonly projectOverride: { readonly overriddenId: string; readonly requestedId: string } | null;
  readonly conformanceRequired: boolean;
}

export interface ExtensionPlanExecution {
  readonly requiredTools: readonly string[];
  readonly workspaceCapabilities: readonly string[];
  readonly runtimeRequirements: readonly string[];
  readonly approvalRequired: boolean;
  readonly resourceDependencies: readonly string[];
}

export interface ExtensionRoutingTrace {
  readonly at: number;
  readonly task: string;
  readonly mode: string;
  readonly provider: string;
  readonly taskIntent: {
    readonly kind: string;
    readonly ui: boolean;
    readonly reasons: readonly string[];
  };
  readonly explicitSkillReferences: readonly ExplicitSkillReference[];
  readonly explicitDesignReferences: readonly DesignExplicitReference[];
  readonly skills: SkillRoutingDecision;
  readonly design: DesignRoutingDecision;
  readonly selected: { readonly skills: readonly string[]; readonly designSystems: readonly string[] };
  readonly rejected: readonly { readonly kind: 'skill' | 'design'; readonly id: string; readonly reason: string }[];
  readonly loadedResources: readonly { readonly kind: 'skill' | 'design'; readonly id: string; readonly path: string; readonly hash?: string }[];
  readonly compatibility: readonly string[];
  readonly applicationStatus: 'planned' | 'abstained';
  readonly conformance?: unknown;
}

export interface ExtensionPlan {
  readonly version: 1;
  readonly task: string;
  readonly mode: string;
  readonly provider: string;
  readonly skillPlan: SkillCompositionPlan;
  readonly skills: SkillRoutingDecision;
  readonly design: DesignRoutingDecision;
  readonly designContext: DesignSystemContext | null;
  readonly execution: ExtensionPlanExecution;
  readonly trace: ExtensionRoutingTrace;
}

export interface SkillRerankCandidate {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly activation: readonly string[];
  readonly negativeCriteria: readonly string[];
  readonly score: number;
  readonly ownerPluginId?: string;
}

export interface SkillRerankDecision {
  readonly selected: ReadonlyArray<{ readonly id: string; readonly evidence: string }>;
  readonly abstain: boolean;
  readonly reasoning: string;
}

export type SkillReranker = (input: {
  readonly task: string;
  readonly candidates: readonly SkillRerankCandidate[];
}) => Promise<SkillRerankDecision> | SkillRerankDecision;
