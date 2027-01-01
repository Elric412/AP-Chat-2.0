import { builtinProfile, DEFAULT_PROFILE_ID } from '../builtin';
import { minAuthority, resolveProfile, type SessionProfilePolicy } from '../resolve';
import type { AgentProfile, AuthorityLevel, EffectiveProfile } from '../types';
import { classifyAdaptiveTask } from './classifier';
import type { AdaptiveCategory, AdaptiveDecision, AdaptiveSignals, AdaptiveStage } from './types';

const CATEGORY_TO_PROFILE: Readonly<Record<AdaptiveCategory, string>> = {
  qa: 'general',
  explore: 'explore',
  research: 'researcher',
  plan: 'plan',
  architect: 'architect',
  implement: 'build',
  debug: 'debugger',
  review: 'code-reviewer',
  security: 'security-auditor',
  verify: 'verify',
  test: 'test-engineer',
  performance: 'performance-engineer',
  docs: 'documentation-specialist',
  ui: 'ui-engineer',
  orchestrate: 'delegation-lead',
};

const STAGE_PROGRESSIONS: Readonly<Record<AdaptiveStage, readonly AdaptiveStage[]>> = {
  direct: ['explore', 'plan', 'build', 'verify', 'report'],
  explore: ['plan', 'build', 'verify', 'report'],
  plan: ['build', 'verify', 'report'],
  build: ['verify', 'report'],
  verify: ['build', 'report'],
  report: ['explore', 'build'],
};

const SWITCH_CONFIDENCE_THRESHOLD = 0.65;

export interface SelectAdaptiveProfileInput {
  readonly signals: AdaptiveSignals;
  readonly policy?: SessionProfilePolicy | null;
  readonly previousDecision?: AdaptiveDecision | null;
  readonly manualOverrideProfile?: AgentProfile | null;
  readonly now?: number;
}

export interface AdaptiveSelectionResult {
  readonly decision: AdaptiveDecision;
  readonly profile: AgentProfile;
  readonly effective: EffectiveProfile;
}

function buildEffectivePolicy(
  signals: AdaptiveSignals,
  basePolicy?: SessionProfilePolicy | null,
): { policy: SessionProfilePolicy; sandboxRestricted: boolean } {
  const sandboxRestricted = signals.sandboxEnabled === false;
  const maxAuthority: AuthorityLevel = sandboxRestricted
    ? minAuthority(basePolicy?.maxAuthority ?? 'elevated', 'read_only')
    : (basePolicy?.maxAuthority ?? 'elevated');

  return {
    sandboxRestricted,
    policy: {
      ...basePolicy,
      maxAuthority,
    },
  };
}

function shouldKeepPreviousProfile(
  previous: AdaptiveDecision | null | undefined,
  candidateId: string,
  candidateStage: AdaptiveStage,
  confidence: number,
): boolean {
  if (!previous || previous.mode !== 'adaptive') return false;
  if (previous.selectedProfileId === candidateId) return false;
  if (STAGE_PROGRESSIONS[previous.stage]?.includes(candidateStage)) return false;
  return confidence < SWITCH_CONFIDENCE_THRESHOLD;
}

function resolveCandidateProfile(candidateId: string, sandboxRestricted: boolean): AgentProfile {
  const found = builtinProfile(candidateId) ?? builtinProfile(DEFAULT_PROFILE_ID)!;
  if (sandboxRestricted && found.permissions.maxAuthority !== 'read_only' && found.role === 'build') {
    return builtinProfile('plan') ?? found;
  }
  return found;
}

export function selectAdaptiveProfile(input: SelectAdaptiveProfileInput): AdaptiveSelectionResult {
  const now = input.now ?? Date.now();
  const classification = classifyAdaptiveTask(input.signals);
  const { policy, sandboxRestricted } = buildEffectivePolicy(input.signals, input.policy);
  const constrainedBy: string[] = [];
  const degradedCapabilities: string[] = [];

  if (input.manualOverrideProfile) {
    const effective = resolveProfile({ profile: input.manualOverrideProfile, policy });
    if (effective.authority !== input.manualOverrideProfile.permissions.maxAuthority) {
      constrainedBy.push(`Authority capped at ${effective.authority} by session/sandbox policy`);
      degradedCapabilities.push('workspace mutation');
    }
    const decision: AdaptiveDecision = {
      mode: 'manual',
      selectedProfileId: input.manualOverrideProfile.id,
      selectedDisplayName: input.manualOverrideProfile.displayName,
      effectiveAuthority: effective.authority,
      category: classification.category,
      complexity: classification.complexity,
      stage: classification.stage,
      confidence: classification.confidence,
      factors: ['Manual profile override active for this run'],
      constrainedBy,
      degradedCapabilities,
      previousProfileId: input.previousDecision?.selectedProfileId ?? null,
      switchedFromPrevious:
        Boolean(input.previousDecision)
        && input.previousDecision?.selectedProfileId !== input.manualOverrideProfile.id,
      overrideActive: true,
      decidedAt: now,
    };
    return { decision, profile: input.manualOverrideProfile, effective };
  }

  let candidateId = CATEGORY_TO_PROFILE[classification.category] ?? DEFAULT_PROFILE_ID;
  const factors = [...classification.factors];

  if (
    candidateId === 'build'
    && classification.complexity === 'high'
    && (input.signals.turnCount ?? 0) >= 2
  ) {
    candidateId = 'senior-engineer';
    factors.push('Elevated task complexity selects Senior Engineer discipline');
  }

  if (sandboxRestricted && candidateId !== 'general') {
    const rawCandidate = builtinProfile(candidateId);
    if (rawCandidate && rawCandidate.permissions.maxAuthority !== 'read_only') {
      constrainedBy.push('Sandbox is disabled; execution restricted to read-only analysis');
      degradedCapabilities.push('file writes and shell execution');
    }
  }

  const keptPrevious = shouldKeepPreviousProfile(
    input.previousDecision,
    candidateId,
    classification.stage,
    classification.confidence,
  );
  if (keptPrevious && input.previousDecision) {
    candidateId = input.previousDecision.selectedProfileId;
    factors.push(`Hysteresis retained ${input.previousDecision.selectedDisplayName} below switch threshold`);
  }

  const chosenProfile = resolveCandidateProfile(candidateId, sandboxRestricted);
  if (chosenProfile.id !== candidateId) {
    factors.push(`Degraded cleanly to ${chosenProfile.displayName} while sandbox is read-only`);
  }

  const effective = resolveProfile({ profile: chosenProfile, policy });
  if (effective.authority !== chosenProfile.permissions.maxAuthority) {
    constrainedBy.push(`Authority narrowed from ${chosenProfile.permissions.maxAuthority} to ${effective.authority}`);
    degradedCapabilities.push('elevated or workspace writes');
  }
  if (!effective.delegation.allowed && chosenProfile.delegation.allowed) {
    constrainedBy.push('Delegation disabled by session policy');
    degradedCapabilities.push('sub-agent delegation');
  }

  const decision: AdaptiveDecision = {
    mode: 'adaptive',
    selectedProfileId: chosenProfile.id,
    selectedDisplayName: chosenProfile.displayName,
    effectiveAuthority: effective.authority,
    category: classification.category,
    complexity: classification.complexity,
    stage: classification.stage,
    confidence: classification.confidence,
    factors,
    constrainedBy,
    degradedCapabilities,
    previousProfileId: input.previousDecision?.selectedProfileId ?? null,
    switchedFromPrevious:
      Boolean(input.previousDecision)
      && input.previousDecision?.selectedProfileId !== chosenProfile.id,
    overrideActive: false,
    decidedAt: now,
  };

  return { decision, profile: chosenProfile, effective };
}
