/**
 * P1 run context.
 *
 * One call composes the six P1 contracts for a run: resolve the profile,
 * project the provider manifest, negotiate the request, account the context,
 * and produce the persisted run snapshot. This is the seam a runner uses so the
 * pieces cannot drift into six separate interpretations of the same turn.
 *
 * It does not execute anything and does not grant authority: the caller still
 * authorizes each invocation at the tool boundary.
 */

import type { ModelEntry } from '../types/models';
import { manifestFor, negotiateRequest, type ModelCapabilityManifest, type NegotiationResult, type NegotiationOptions, type RequestRequirements } from '../models/capabilities';
import { accountContext, type ContextAccounting, type ContextLimits, type ContextSource, type UsageReport } from '../context/accounting';
import { resolveProfile, describeEffectiveProfile, type ResolveProfileInput } from './resolve';
import type { AgentProfile, EffectiveProfile } from './types';
import { profileHash } from './resolve';

export interface P1RunSnapshot {
  readonly profileId: string;
  readonly profileVersion: number;
  readonly profileFingerprint: string;
  readonly modelManifestKey: string;
  readonly route: {
    readonly requested: string;
    readonly physical: string;
    readonly providerId: string;
    readonly modelId: string;
    readonly reason: string;
  };
  readonly negotiation: NegotiationResult;
  readonly context: ContextAccounting;
  readonly createdAt: number;
}

export interface PrepareP1RunInput {
  readonly profile: AgentProfile;
  readonly parent?: EffectiveProfile | null;
  readonly policy?: ResolveProfileInput['policy'];
  readonly session: {
    readonly sessionId: string;
    readonly branchId: string;
    readonly leafId: string;
    readonly epoch: number;
    readonly promptFingerprint: string;
    readonly toolsetFingerprint: string;
  };
  readonly model: ModelEntry;
  readonly requirements: RequestRequirements;
  readonly negotiation?: NegotiationOptions;
  readonly context: {
    readonly limits: ContextLimits;
    readonly sources: readonly ContextSource[];
    readonly reserveTokens: number;
    readonly reportedUsage?: UsageReport | null;
  };
  readonly requestedRoute?: string;
  readonly now?: number;
}

export interface PreparedP1Run {
  readonly effective: EffectiveProfile;
  readonly manifest: ModelCapabilityManifest;
  readonly negotiation: NegotiationResult;
  readonly accounting: ContextAccounting;
  readonly snapshot: P1RunSnapshot;
  readonly summary: string;
  /** Blocked requests must not be sent; the caller shows `negotiation.blocking`. */
  readonly ready: boolean;
}

export function prepareP1Run(input: PrepareP1RunInput): PreparedP1Run {
  const effective = resolveProfile({
    profile: input.profile,
    parent: input.parent ?? null,
    policy: input.policy ?? null,
  });
  const manifest = manifestFor(input.model);
  const negotiation = negotiateRequest(manifest, input.requirements, input.negotiation ?? {});
  const accounting = accountContext({
    sessionId: input.session.sessionId,
    branchId: input.session.branchId,
    leafId: input.session.leafId,
    epoch: input.session.epoch,
    modelKey: manifest.modelKey,
    limits: input.context.limits,
    sources: input.context.sources,
    reserveTokens: input.context.reserveTokens,
    reportedUsage: input.context.reportedUsage ?? null,
    promptFingerprint: input.session.promptFingerprint,
    toolsetFingerprint: input.session.toolsetFingerprint,
  });

  const route = {
    requested: input.requestedRoute ?? (effective.model.modelId ?? 'auto'),
    physical: manifest.modelKey,
    providerId: input.model.providerId,
    modelId: input.model.id,
    reason: effective.model.policy === 'pinned'
      ? 'profile pins this model'
      : effective.model.modelId
        ? 'profile inherits the parent route'
        : 'router selected this model for the request',
  };

  const snapshot: P1RunSnapshot = Object.freeze({
    profileId: effective.profileId,
    profileVersion: effective.profileVersion,
    profileFingerprint: profileHash(input.profile),
    modelManifestKey: manifest.modelKey,
    route,
    negotiation,
    context: accounting,
    createdAt: input.now ?? Date.now(),
  });

  return {
    effective,
    manifest,
    negotiation,
    accounting,
    snapshot,
    summary: `${describeEffectiveProfile(effective)} · context ${Math.round(accounting.pressure * 100)}%`,
    ready: negotiation.ok && accounting.pressure <= 1,
  };
}
