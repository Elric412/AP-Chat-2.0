/**
 * Attention policy: every outbound message gets a tier, a channel, a reason
 * and a logged propensity. Exploration is deliberate so an off-policy
 * evaluation of a future policy remains possible.
 */

import { Ledger } from './ledger';
import {
  SUPERPAGENT_POLICY_VERSION,
  type Notification,
  type NotificationTier,
  type TrustMode,
} from './types';

export type OutboundKind =
  | 'completed'
  | 'update'
  | 'digest'
  | 'plan'
  | 'clarify'
  | 'deadline'
  | 'incident'
  | 'irreversible_deadline';

export interface OutboundMessage {
  userId: string;
  kind: OutboundKind;
  commitmentId?: string | null;
  title: string;
  reason: string;
  deadline?: number | null;
  hasDefault?: boolean;
}

export interface UserAttentionState {
  userId: string;
  quietHours?: { start: number; end: number } | null;
  doNotDisturb?: boolean;
  timezoneOffsetMinutes?: number;
}

export interface AttentionDecision {
  tier: NotificationTier;
  channel: string;
  propensity: number;
  reason: string;
  explored: boolean;
}

const CHANNELS: Record<NotificationTier, string> = {
  0: 'log',
  1: 'digest',
  2: 'inbox',
  3: 'push',
  4: 'interrupt',
};

function startOfDay(now: number, offsetMinutes = 0): number {
  const shifted = now + offsetMinutes * 60_000;
  const day = 24 * 60 * 60 * 1000;
  return Math.floor(shifted / day) * day - offsetMinutes * 60_000;
}

function localHour(now: number, offsetMinutes = 0): number {
  const shifted = new Date(now + offsetMinutes * 60_000);
  return shifted.getUTCHours();
}

export class AttentionPolicy {
  private readonly ledger: Ledger;
  private readonly nowFn: () => number;
  private readonly rng: () => number;
  private readonly policyVersion: string;
  private readonly tier3Budget: number;
  private readonly tier4Budget: number;
  private readonly explorationRate: number;

  constructor(options: {
    ledger: Ledger;
    now?: () => number;
    rng?: () => number;
    policyVersion?: string;
    tier3Budget?: number;
    tier4Budget?: number;
    explorationRate?: number;
  }) {
    this.ledger = options.ledger;
    this.nowFn = options.now ?? (() => options.ledger.now());
    this.rng = options.rng ?? Math.random;
    this.policyVersion = options.policyVersion ?? SUPERPAGENT_POLICY_VERSION;
    this.tier3Budget = options.tier3Budget ?? 3;
    this.tier4Budget = options.tier4Budget ?? 1;
    this.explorationRate = options.explorationRate ?? 0.05;
  }

  public decide(message: OutboundMessage, user: UserAttentionState): AttentionDecision {
    const now = this.nowFn();
    const incident = message.kind === 'incident' || message.kind === 'irreversible_deadline';
    let tier = this.baseTier(message, now);
    let reason = `base tier for ${message.kind}`;

    // Exploration: shift a borderline tier by one, and log the propensity.
    let explored = false;
    if (!incident && (tier === 2 || tier === 3) && this.rng() < this.explorationRate) {
      tier = (tier === 3 ? 2 : 3) as NotificationTier;
      explored = true;
      reason = `exploration shift from base tier for ${message.kind}`;
    }

    if (user.doNotDisturb && !(incident && tier === 4)) {
      tier = Math.min(tier, 2) as NotificationTier;
      reason += '; do-not-disturb caps at inbox';
    }

    const quiet = user.quietHours;
    if (quiet) {
      const hour = localHour(now, user.timezoneOffsetMinutes ?? 0);
      const inQuiet = quiet.start <= quiet.end
        ? hour >= quiet.start && hour < quiet.end
        : hour >= quiet.start || hour < quiet.end;
      if (inQuiet && !(incident && tier === 4)) {
        tier = Math.min(tier, 2) as NotificationTier;
        reason += '; quiet hours cap at inbox';
      }
    }

    const today = this.ledger
      .listNotifications({ userId: message.userId, since: startOfDay(now, user.timezoneOffsetMinutes ?? 0) })
      .filter((notification) => notification.tier >= 3);
    const tier3Count = today.filter((notification) => notification.tier === 3).length;
    const tier4Count = today.filter((notification) => notification.tier === 4 && notification.reason.indexOf('incident') >= 0).length;

    if (tier === 3 && tier3Count >= this.tier3Budget) {
      tier = 2;
      reason += '; tier-3 daily budget exhausted';
    }
    if (tier === 4 && !incident && tier4Count >= this.tier4Budget) {
      tier = 3;
      if (tier3Count >= this.tier3Budget) tier = 2;
      reason += '; tier-4 daily budget exhausted';
    }

    return {
      tier,
      channel: CHANNELS[tier],
      propensity: explored ? this.explorationRate : 1 - this.explorationRate,
      reason,
      explored,
    };
  }

  private baseTier(message: OutboundMessage, now: number): NotificationTier {
    if (message.kind === 'incident' || message.kind === 'irreversible_deadline') return 4;
    if (message.kind === 'deadline') {
      const soon = message.deadline !== null && message.deadline !== undefined && message.deadline - now <= 2 * 60 * 60 * 1000;
      return soon && message.hasDefault === false ? 3 : 2;
    }
    if (message.kind === 'plan' || message.kind === 'clarify') return 2;
    return 1;
  }

  public deliver(message: OutboundMessage, user: UserAttentionState): { decision: AttentionDecision; notification: Notification } {
    const decision = this.decide(message, user);
    const notification = this.ledger.recordNotification({
      userId: message.userId,
      channel: decision.channel,
      tier: decision.tier,
      reason: `${message.reason} (${decision.reason})`,
      commitmentId: message.commitmentId ?? null,
      propensity: decision.propensity,
      policyVersion: this.policyVersion,
    });
    return { decision, notification };
  }

  public react(notificationId: number, reaction: Notification['reaction']): Notification {
    if (!reaction) throw new Error('A reaction is required.');
    return this.ledger.recordReaction(notificationId, reaction);
  }

  /** Share of tier-3/4 messages the user did not dismiss or mark not useful. */
  public interruptPrecision(userId: string, since = 0): { precision: number; total: number; good: number } {
    const rows = this.ledger
      .listNotifications({ userId, since })
      .filter((notification) => notification.tier >= 3);
    const good = rows.filter(
      (notification) => notification.reaction !== 'dismissed' && notification.reaction !== 'not_useful',
    ).length;
    return { precision: rows.length === 0 ? 1 : good / rows.length, total: rows.length, good };
  }
}

export class TrustPolicy {
  private readonly ledger: Ledger;
  private readonly modelVersion: string;

  constructor(options: { ledger: Ledger; modelVersion: string }) {
    this.ledger = options.ledger;
    this.modelVersion = options.modelVersion;
  }

  public modeFor(userId: string, actionClass: string): TrustMode {
    return this.ledger.getTrust(userId, actionClass, this.modelVersion).mode;
  }

  public recordVerifiedSuccess(userId: string, actionClass: string, lowRisk: boolean): TrustMode {
    return this.ledger.recordVerifiedSuccess(userId, actionClass, {
      modelVersion: this.modelVersion,
      lowRisk,
    }).mode;
  }

  public recordIncident(userId: string, actionClass: string): TrustMode {
    return this.ledger.recordIncident(userId, actionClass, this.modelVersion).mode;
  }

  public canAuto(userId: string, actionClass: string): boolean {
    if (!['read', 'sandbox', 'compensable'].includes(actionClass)) return false;
    return this.modeFor(userId, actionClass) === 'auto';
  }

  /**
   * If fewer than 5% of the last 50 plans were rejected or edited, stop sending
   * that class of plan cards and move one step toward guard.
   */
  public planApprovalHealth(
    decisions: Array<{ status: string; optionId: string | null }>,
  ): { shouldStopCards: boolean; rejectionRate: number } {
    const recent = decisions.slice(-50);
    if (recent.length < 50) return { shouldStopCards: false, rejectionRate: 0 };
    const rejected = recent.filter((decision) => decision.status === 'rejected' || decision.optionId === 'edit').length;
    const rejectionRate = rejected / recent.length;
    return { shouldStopCards: rejectionRate < 0.05, rejectionRate };
  }

  /** Five percent of guard/auto actions, at least one per week. */
  public selectAudit(notifications: Notification[], rng: () => number = Math.random): Notification[] {
    const eligible = notifications.filter((notification) => notification.tier >= 2);
    if (eligible.length === 0) return [];
    const sample = eligible.filter(() => rng() < 0.05);
    if (sample.length > 0) return sample;
    return [eligible[eligible.length - 1]];
  }
}
