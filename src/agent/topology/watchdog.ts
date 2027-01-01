/**
 * Watchdog ring.
 *
 * When a provider stalls or rate-limits a turn, tearing down the whole run
 * throws away every completed tool call and the partial plan. The watchdog
 * keeps the transcript, hands the next turn to an alternate model, and records
 * which files the run had already changed so the handoff is auditable.
 */

import { supportsNativeToolsFor } from '../catalog';
import { findModel } from '../../constants/model-registry';
import type { WatchdogConfig, WatchdogHandoff, RoleModel } from './types';

export function sameRole(a: RoleModel, b: RoleModel): boolean {
  return a.provider === b.provider && a.model === b.model;
}

/**
 * Only transient provider faults should move a run to another model. A bad
 * key, a malformed request or a user cancellation must surface as themselves:
 * retrying them elsewhere hides the real problem or spends money twice.
 */
function isCircuitOpenError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  return (error as { name?: unknown }).name === 'CircuitOpenError';
}

export function isFailoverWorthy(error: unknown): boolean {
  if (isCircuitOpenError(error)) return true;
  const errObj = (error && typeof error === 'object')
    ? (error as { status?: unknown; httpStatus?: unknown; errorType?: unknown; retryable?: unknown })
    : null;
  const status = typeof errObj?.status === 'number'
    ? errObj.status
    : typeof errObj?.httpStatus === 'number'
      ? errObj.httpStatus
      : undefined;
  const errorType = typeof errObj?.errorType === 'string' ? errObj.errorType : undefined;
  if (errorType === 'auth' || errorType === 'quota' || errorType === 'context_overflow' || errorType === 'content_policy' || errorType === 'malformed_request' || errorType === 'unsupported_capability') {
    return false;
  }
  if (status !== undefined) {
    if (status === 400 || status === 401 || status === 402 || status === 403 || status === 404 || status === 422) {
      return false;
    }
    if (status === 408 || status === 409 || status === 425 || status === 429 || status >= 500) {
      return true;
    }
  }
  if (errorType === 'rate_limit' && errObj?.retryable === false) return false;
  if (errorType === 'rate_limit' || errorType === 'server' || errorType === 'network' || errorType === 'provider_outage') {
    return true;
  }
  const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  if (/abort|cancel/i.test(message)) return false;
  if (/\b(400|401|402|403|404|422)\b|invalid api key|unauthorized|forbidden|authentication|model not found|invalid request|validation/i.test(message)) {
    return false;
  }
  return /\b(408|409|425|429|500|502|503|504)\b|rate.?limit|too many requests|overloaded|timeout|timed out|network|fetch failed|econnreset|econnrefused|etimedout|socket hang up|stream (ended|closed|error)|streaming connection failed|upstream.*stream(?:ing)?.*fail|temporarily unavailable/i.test(message);
}

export interface WatchdogPickOptions {
  /** The run uses native tool calling, so the target must support it too. */
  requireNativeTools: boolean;
  /**
   * The host resolves keys per provider (server runs). A cross-provider
   * alternate would be called with the wrong credential, so it is skipped.
   */
  sameProviderOnly: boolean;
}

export class WatchdogRing {
  private readonly alternates: RoleModel[];
  private readonly maxHandoffs: number;
  private readonly used = new Set<string>();
  private readonly handoffs: WatchdogHandoff[] = [];

  constructor(private readonly config: WatchdogConfig) {
    this.alternates = config.alternates ?? [];
    this.maxHandoffs = Math.max(0, config.maxHandoffs ?? 2);
  }

  /** A ring with no alternates cannot rescue anything; keep it inert. */
  get enabled(): boolean {
    return (this.config.enabled ?? true) && this.alternates.length > 0;
  }

  get stallMs(): number {
    return Math.max(1_000, this.config.stallMs ?? 180_000);
  }

  get all(): readonly WatchdogHandoff[] {
    return this.handoffs;
  }

  /** Choose the next untried target, or `null` when the ring is spent. */
  pick(active: RoleModel, options: WatchdogPickOptions): RoleModel | null {
    if (!this.enabled || this.handoffs.length >= this.maxHandoffs) return null;
    this.used.add(`${active.provider}/${active.model}`);
    for (const alternate of this.alternates) {
      if (sameRole(alternate, active)) continue;
      if (this.used.has(`${alternate.provider}/${alternate.model}`)) continue;
      if (
        options.requireNativeTools
        && !supportsNativeToolsFor({
          providerId: alternate.provider,
          capabilities: findModel(alternate.model)?.capabilities ?? null,
        })
      ) continue;
      if (options.sameProviderOnly && alternate.provider !== active.provider) continue;
      this.used.add(`${alternate.provider}/${alternate.model}`);
      return alternate;
    }
    return null;
  }

  record(handoff: WatchdogHandoff): void {
    this.handoffs.push(handoff);
  }
}
