/**
 * Automatic mission intent service.
 *
 * Turns a routed intent into a durable mission. Creation is idempotent at the
 * database boundary: the same (tenant, intent fingerprint) always resolves to
 * the same mission, even when a message is retried, replayed or submitted twice.
 */

import { compileMission } from '../../intelligence-os/mission';
import { bindConditionsToFinalObjective, draftFromObjective } from '../../intelligence-os/mission-plan';
import type { Mission } from '../../intelligence-os/types';
import type { Ports } from '../../intelligence-os/util';
import { hashText } from '../../intelligence-os/util';
import { journalEvent } from '../../intelligence-os/store';
import type {
  IntentContext,
  MissionIntentDecision,
  MissionSummary,
} from '../../intelligence-os/intent';
import { decideMissionIntent } from '../../intelligence-os/intent';
import type { SqliteIntelligenceStore } from './sqlite-store';

export interface CreateAutomaticMissionResult {
  readonly ok: boolean;
  readonly mission: Mission | null;
  readonly created: boolean;
  readonly detail: string;
}

export interface AutomaticMissionIdentity {
  readonly ownerId: string;
  readonly tenantId: string;
}

/**
 * Create a mission from an automatic decision. The whole operation — dedupe
 * check, mission record, origin link and creation event — commits or rolls back
 * as one transaction.
 */
export function createAutomaticMission(input: {
  readonly store: SqliteIntelligenceStore;
  readonly ports: Ports;
  readonly decision: MissionIntentDecision;
  readonly context: IntentContext;
  readonly identity: AutomaticMissionIdentity;
}): CreateAutomaticMissionResult {
  const { store, ports, decision, context, identity } = input;
  if (decision.decision !== 'create_mission') {
    return { ok: false, mission: null, created: false, detail: `decision ${decision.decision} does not create a mission` };
  }
  const existing = store.findMissionByFingerprint(identity.tenantId, decision.fingerprint);
  if (existing) return { ok: true, mission: existing, created: false, detail: 'mission already exists for this intent' };

  const derived = draftFromObjective({
    objective: context.text,
    decision,
    conversationId: context.conversationId,
  });
  if (!derived.ok) return { ok: false, mission: null, created: false, detail: derived.detail };

  const compiled = compileMission(derived.draft, ports, identity);
  if (!compiled.ok) return { ok: false, mission: null, created: false, detail: `${compiled.code}: ${compiled.detail}` };
  const mission = bindConditionsToFinalObjective(compiled.value);

  return store.transaction(() => {
    const raced = store.findMissionByFingerprint(identity.tenantId, decision.fingerprint);
    if (raced) return { ok: true, mission: raced, created: false, detail: 'mission already exists for this intent' };
    store.putMission(mission, {
      origin: 'automatic',
      conversationId: context.conversationId,
      messageId: context.messageId,
      fingerprint: decision.fingerprint,
    });
    journalEvent(store, mission.createdAt, 'mission_created', `Mission ${mission.title}`, {
      missionId: mission.id,
      payload: {
        origin: 'automatic',
        objectives: mission.objectives.length,
        conversationId: context.conversationId ?? '',
      },
    });
    return { ok: true, mission, created: true, detail: 'mission created' };
  });
}

/** Summaries the router can match follow-ups against. */
export function missionSummaries(store: SqliteIntelligenceStore, tenantId: string): MissionSummary[] {
  return store
    .list('missions')
    .filter((mission) => mission.tenantId === tenantId)
    .map((mission) => {
      const meta = store.getMissionMeta(mission.id);
      return {
        missionId: mission.id,
        title: mission.title,
        desiredOutcome: mission.outcome.desiredOutcome,
        status: mission.status,
        lastInteractionAt: meta?.updatedAt ?? mission.updatedAt,
      };
    });
}

/**
 * Route and, when the decision is automatic mission creation, create it.
 * Ordinary chat is never blocked by a failure here: the caller gets a decision
 * and, at worst, a detail string.
 */
export function routeAndMaybeCreateMission(input: {
  readonly store: SqliteIntelligenceStore;
  readonly ports: Ports;
  readonly context: IntentContext;
  readonly identity: AutomaticMissionIdentity;
  readonly reuseDecision?: MissionIntentDecision;
}): { readonly decision: MissionIntentDecision; readonly mission: Mission | null; readonly created: boolean; readonly detail: string } {
  const decision = input.reuseDecision ?? decideMissionIntent(input.context);
  if (decision.decision === 'create_mission') {
    const created = createAutomaticMission({
      store: input.store,
      ports: input.ports,
      decision,
      context: input.context,
      identity: input.identity,
    });
    return { decision, mission: created.mission, created: created.created, detail: created.detail };
  }
  if (decision.decision === 'continue_mission' && decision.missionId) {
    const mission = input.store.get('missions', decision.missionId);
    return { decision, mission, created: false, detail: mission ? 'continuing existing mission' : 'mission no longer exists' };
  }
  return { decision, mission: null, created: false, detail: 'no mission' };
}

/** Stable idempotency key for one objective attempt. */
export function dispatchIdempotencyKey(missionId: string, objectiveId: string, attempt: number): string {
  return `mission:${missionId}:objective:${objectiveId}:attempt:${attempt}`;
}

/** Deterministic kernel run id derived from the dispatch key. */
export function deterministicRunId(dispatchKey: string): string {
  return `run_mission_${hashText(dispatchKey).slice(0, 24)}`;
}
