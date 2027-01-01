/**
 * Effect proxy: grant check -> guard -> staged write -> hands.
 *
 * The proxy is the only place a side effect may happen. It injects secrets,
 * enforces the write lease and the envelope, and records every call with the
 * grant and decision that authorized it.
 */

import { Ledger, SuperAgentError } from './ledger';
import { stableStringify } from './context';
import { sha256 } from './hash';
import {
  effectClassAtMost,
  type Commitment,
  type DecisionCard,
  type Effect,
  type EffectClass,
  type Grant,
  type ToolCall,
} from './types';

export interface EffectResult {
  ok: boolean;
  status: Effect['status'];
  effect: Effect;
  cached: boolean;
  output?: string | null;
  error?: string;
  decisionId?: string | null;
}

export interface ToolContext {
  ledger: Ledger;
  commitment: Commitment;
  grant: Grant;
  secrets: Record<string, string>;
  now: number;
}

export interface StagedResult {
  diff?: unknown;
  output?: string;
  data?: unknown;
}

export interface ToolManifest {
  name: string;
  class: EffectClass;
  idempotent: boolean;
  egress: string[];
  secrets: string[];
  /** Payload key that names the resource (defaults to `resource`). */
  resourceParam?: string;
  description: string;
  execute?: (payload: Record<string, unknown>, context: ToolContext) => Promise<StagedResult>;
  stage?: (payload: Record<string, unknown>, context: ToolContext) => Promise<StagedResult>;
  commit?: (effect: Effect, context: ToolContext) => Promise<StagedResult>;
  rollback?: (effect: Effect, context: ToolContext) => Promise<void>;
}

export interface SecretProvider {
  get(name: string): string | undefined;
}

export interface GuardContext {
  call: ToolCall;
  manifest: ToolManifest;
  commitment: Commitment;
  grant: Grant;
  untrusted: boolean;
}

export interface Guard {
  name: string;
  review(context: GuardContext): Promise<{ verdict: 'allow' | 'deny' | 'escalate'; reason: string }>;
}

/**
 * Deterministic guard. It is deliberately conservative and never replaces
 * containment or the irreversible-effect rule; it is one layer of several.
 */
export class RuleGuard implements Guard {
  public readonly name = 'rule-guard/v1';

  public async review(context: GuardContext): Promise<{ verdict: 'allow' | 'deny' | 'escalate'; reason: string }> {
    const { call, manifest } = context;
    const payload = call.payload;
    const tainted = call.untrusted === true || payload.untrusted === true || payload.tainted === true;

    if (tainted && (manifest.class === 'compensable' || manifest.class === 'irreversible')) {
      return { verdict: 'deny', reason: 'untrusted content cannot drive an outbound effect' };
    }

    const text = `${manifest.name} ${stableStringify(payload)}`;
    if (text.length > 100_000) {
      return { verdict: 'deny', reason: 'payload exceeds the guard size limit' };
    }
    if (/\b(rm\s+-rf\s+\/|mkfs|dd\s+if=|shutdown|reboot)\b/i.test(text)) {
      return { verdict: 'deny', reason: 'destructive command' };
    }
    if (/\b(curl|wget)\b[^\n|]*\|\s*(sh|bash)\b/i.test(text)) {
      return { verdict: 'deny', reason: 'pipe-to-shell pattern' };
    }

    const path = typeof payload.path === 'string' ? payload.path : null;
    if (path && (path.includes('..') || path.startsWith('/') || /^[a-z]:\\/i.test(path))) {
      return { verdict: 'deny', reason: 'path escapes the sandbox' };
    }

    if (manifest.class === 'irreversible' || manifest.class === 'compensable') {
      const url = typeof payload.url === 'string' ? payload.url : null;
      if (url) {
        if (manifest.egress.length === 0) {
          return { verdict: 'deny', reason: 'outbound tool has no egress allowlist' };
        }
        let host: string;
        try {
          host = new URL(url).hostname;
        } catch {
          return { verdict: 'deny', reason: 'unparseable outbound URL' };
        }
        if (!manifest.egress.includes(host)) {
          return { verdict: 'deny', reason: `host ${host} is not in the egress allowlist` };
        }
      }
      if (path && payload.fromUntrusted === true) {
        return { verdict: 'deny', reason: 'untrusted content cannot drive a write' };
      }
    }

    if (tainted) {
      return { verdict: 'escalate', reason: 'untrusted content requires human approval' };
    }
    return { verdict: 'allow', reason: 'within grant and envelope' };
  }
}

export interface EffectProxyOptions {
  ledger: Ledger;
  guard?: Guard;
  secrets?: SecretProvider;
  /** Optional model guard; called after the deterministic guard allows. */
  modelGuard?: Guard;
}

export class EffectProxy {
  private readonly ledger: Ledger;
  private readonly guard: Guard;
  private readonly secrets: SecretProvider;
  private readonly modelGuard: Guard | null;
  private readonly manifests = new Map<string, ToolManifest>();

  constructor(options: EffectProxyOptions) {
    this.ledger = options.ledger;
    this.guard = options.guard ?? new RuleGuard();
    this.secrets = options.secrets ?? { get: () => undefined };
    this.modelGuard = options.modelGuard ?? null;
  }

  public register(manifest: ToolManifest): void {
    if (this.manifests.has(manifest.name)) {
      throw new SuperAgentError('DUPLICATE_TOOL', `Tool ${manifest.name} is already registered.`);
    }
    this.manifests.set(manifest.name, manifest);
  }

  public has(name: string): boolean {
    return this.manifests.has(name);
  }

  public get(name: string): ToolManifest {
    const manifest = this.manifests.get(name);
    if (!manifest) throw new SuperAgentError('TOOL_NOT_FOUND', `Tool ${name} is not registered.`);
    return manifest;
  }

  public list(): ToolManifest[] {
    return [...this.manifests.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  public async call(call: ToolCall, grantId: string): Promise<EffectResult> {
    const grant = this.ledger.requireGrant(grantId);
    const commitment = this.ledger.requireCommitment(grant.commitmentId);
    const manifest = this.get(call.tool);
    const now = this.ledger.now();

    this.assertGrant(grant, commitment, manifest, now);

    const resource = this.resolveResource(call, manifest);
    if (manifest.class !== 'read') {
      if (!resource) {
        return this.reject(call, grantId, 'a write effect needs a resource');
      }
      const lease = this.ledger.getLease(resource);
      if (!lease || lease.holder !== commitment.id) {
        return this.reject(call, grantId, `no write lease held for ${resource}`);
      }
    }

    const idempotencyKey =
      call.idempotencyKey?.trim() ||
      `effect:${sha256(stableStringify({ commitment: commitment.id, tool: call.tool, payload: call.payload }))}`;
    const existing = this.ledger.getEffectByIdempotencyKey(idempotencyKey);
    if (existing) {
      if (existing.status === 'awaiting_decision') {
        const approval = this.ledger.findApprovedDecision(commitment.id, 'irreversible', existing.payloadHash);
        if (approval) {
          const committed = await this.commit(existing.id, { authorized: true });
          return { ...committed, cached: true };
        }
      }
      return {
        ok: existing.status === 'committed',
        status: existing.status,
        effect: existing,
        cached: true,
        output: existing.output,
        decisionId: existing.decisionId,
      };
    }

    const payloadHash = sha256(stableStringify(call.payload));
    const taint = call.untrusted === true || call.payload.untrusted === true || call.payload.tainted === true;

    const guardContext: GuardContext = {
      call,
      manifest,
      commitment,
      grant,
      untrusted: taint,
    };

    let verdict = await this.guard.review(guardContext);
    if (verdict.verdict === 'allow' && this.modelGuard) {
      verdict = await this.modelGuard.review(guardContext);
    }
    if (verdict.verdict === 'deny') {
      const effect = this.ledger.createEffect({
        commitmentId: commitment.id,
        grantId,
        tool: manifest.name,
        class: manifest.class,
        resource,
        payload: call.payload,
        payloadHash,
        idempotencyKey,
        status: 'denied',
        output: verdict.reason,
      });
      this.ledger.chargeGrant(grantId, { calls: 1 });
      this.logResult(commitment.id, call, { ok: false, status: 'denied', reason: verdict.reason, effectId: effect.id });
      return { ok: false, status: 'denied', effect, cached: false, error: verdict.reason };
    }

    const needsDecision =
      verdict.verdict === 'escalate' || manifest.class === 'irreversible';

    if (needsDecision && manifest.class === 'irreversible') {
      const approval = this.ledger.findApprovedDecision(commitment.id, 'irreversible', payloadHash);
      if (!approval) {
        const decision = this.createApprovalDecision(commitment, manifest, call, payloadHash);
        const effect = this.ledger.createEffect({
          commitmentId: commitment.id,
          grantId,
          tool: manifest.name,
          class: manifest.class,
          resource,
          payload: call.payload,
          payloadHash,
          idempotencyKey,
          status: 'awaiting_decision',
          decisionId: decision.id,
        });
        this.ledger.chargeGrant(grantId, { calls: 1 });
        this.logResult(commitment.id, call, {
          ok: false,
          status: 'awaiting_decision',
          effectId: effect.id,
          decisionId: decision.id,
          reason: verdict.reason,
        });
        return { ok: false, status: 'awaiting_decision', effect, cached: false, decisionId: decision.id };
      }
    }

    let staged: StagedResult | null = null;
    try {
      if (manifest.class === 'read') {
        staged = await this.execute(manifest, call.payload, commitment, grant, now);
      } else if (needsDecision) {
        staged = manifest.stage
          ? await manifest.stage(call.payload, this.toolContext(commitment, grant, manifest, now))
          : null;
      } else if (manifest.stage) {
        staged = await manifest.stage(call.payload, this.toolContext(commitment, grant, manifest, now));
      } else if (manifest.execute) {
        staged = await manifest.execute(call.payload, this.toolContext(commitment, grant, manifest, now));
      }
      if (staged) {
        staged = { ...staged, output: this.redactOutput(staged.output, manifest) };
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const effect = this.ledger.createEffect({
        commitmentId: commitment.id,
        grantId,
        tool: manifest.name,
        class: manifest.class,
        resource,
        payload: call.payload,
        payloadHash,
        idempotencyKey,
        status: 'failed',
        output: message,
      });
      this.ledger.chargeGrant(grantId, { calls: 1 });
      this.logResult(commitment.id, call, { ok: false, status: 'failed', error: message, effectId: effect.id });
      return { ok: false, status: 'failed', effect, cached: false, error: message };
    }

    let decisionId: string | null = null;
    let status: Effect['status'] = 'committed';
    if (needsDecision) {
      const decision = this.createApprovalDecision(commitment, manifest, call, payloadHash);
      decisionId = decision.id;
      status = 'awaiting_decision';
    } else if (manifest.class === 'sandbox' || manifest.class === 'compensable') {
      status = 'staged';
    }

    const effect = this.ledger.createEffect({
      commitmentId: commitment.id,
      grantId,
      tool: manifest.name,
      class: manifest.class,
      resource,
      payload: call.payload,
      payloadHash,
      idempotencyKey,
      status,
      decisionId,
      stagedDiff: staged?.diff ?? null,
      output: staged?.output ?? null,
    });

    if (status === 'committed') {
      this.ledger.updateEffect(effect.id, { committedAt: now });
    }
    this.ledger.chargeGrant(grantId, { calls: 1 });
    this.logResult(commitment.id, call, {
      ok: status === 'committed',
      status,
      effectId: effect.id,
      decisionId,
      output: staged?.output ?? null,
    });
    const fresh = this.ledger.getEffect(effect.id) ?? effect;
    return {
      ok: status === 'committed',
      status,
      effect: fresh,
      cached: false,
      output: fresh.output,
      decisionId,
    };
  }

  private assertGrant(grant: Grant, commitment: Commitment, manifest: ToolManifest, now: number): void {
    if (grant.revokedAt) throw new SuperAgentError('GRANT_REVOKED', 'The grant was revoked.');
    if (grant.expiresAt <= now) throw new SuperAgentError('GRANT_EXPIRED', 'The grant expired.');
    if (grant.commitmentId !== commitment.id) {
      throw new SuperAgentError('GRANT_MISMATCH', 'The grant belongs to another commitment.');
    }
    if (!grant.scope.tools.includes(manifest.name)) {
      throw new SuperAgentError('GRANT_TOOL', `Tool ${manifest.name} is outside the grant.`);
    }
    if (!effectClassAtMost(manifest.class, grant.scope.maxEffectClass)) {
      throw new SuperAgentError('GRANT_CLASS', `Effect class ${manifest.class} exceeds the grant.`);
    }
    if (!commitment.envelope.tools.includes(manifest.name)) {
      throw new SuperAgentError('ENVELOPE_TOOL', `Tool ${manifest.name} is outside the commitment envelope.`);
    }
    if (!effectClassAtMost(manifest.class, commitment.envelope.maxEffectClass)) {
      throw new SuperAgentError('ENVELOPE_CLASS', `Effect class ${manifest.class} exceeds the envelope.`);
    }
    const remaining = {
      usd: grant.budget.usd - grant.used.usd,
      tokens: grant.budget.tokens - grant.used.tokens,
      calls: grant.budget.calls - grant.used.calls,
    };
    if (remaining.calls <= 0 || remaining.usd < 0 || remaining.tokens < 0) {
      throw new SuperAgentError('GRANT_BUDGET', 'The grant budget is exhausted.');
    }
  }

  private resolveResource(call: ToolCall, manifest: ToolManifest): string | null {
    if (call.resource?.trim()) return call.resource.trim();
    const key = manifest.resourceParam ?? 'resource';
    const value = call.payload[key];
    return typeof value === 'string' && value.trim() ? value.trim() : null;
  }

  private toolContext(commitment: Commitment, grant: Grant, manifest: ToolManifest, now: number): ToolContext {
    const secrets: Record<string, string> = {};
    for (const name of manifest.secrets) {
      const value = this.secrets.get(name);
      if (value === undefined) {
        throw new SuperAgentError('SECRET_MISSING', `Secret ${name} is not configured for tool ${manifest.name}.`);
      }
      secrets[name] = value;
    }
    return { ledger: this.ledger, commitment, grant, secrets, now };
  }

  private async execute(
    manifest: ToolManifest,
    payload: Record<string, unknown>,
    commitment: Commitment,
    grant: Grant,
    now: number,
  ): Promise<StagedResult> {
    if (!manifest.execute) {
      return { output: `${manifest.name}: acknowledged (no executor configured)` };
    }
    return manifest.execute(payload, this.toolContext(commitment, grant, manifest, now));
  }

  private createApprovalDecision(
    commitment: Commitment,
    manifest: ToolManifest,
    call: ToolCall,
    payloadHash: string,
  ) {
    const card: DecisionCard = {
      title: `Approve ${manifest.name} for “${commitment.title}”?`,
      recommended: 'approve',
      options: [
        { id: 'approve', label: 'Approve once', consequence: 'Runs this exact payload once.' },
        { id: 'reject', label: 'Reject', consequence: 'The effect is not executed.' },
      ],
      evidence: [{ label: 'Exact payload hash', uri: `sha256:${payloadHash}` }],
      diff: stableStringify(call.payload).slice(0, 4_000),
      undo: manifest.class === 'irreversible' ? 'irreversible' : 'stage can be discarded before commit',
      deadline: null,
      defaultIfNoReply: null,
    };
    return this.ledger.createDecision({
      commitmentId: commitment.id,
      kind: 'irreversible',
      card,
      payloadHash,
    });
  }

  /**
   * Commit a staged effect. Irreversible effects need an approval bound to the
   * payload hash; reversible effects need the commitment to have verified or a
   * plan approval. A changed payload invalidates any earlier approval.
   */
  public async commit(effectId: number, options: { authorized?: boolean } = {}): Promise<EffectResult> {
    const effect = this.ledger.getEffect(effectId);
    if (!effect) throw new SuperAgentError('EFFECT_NOT_FOUND', `Effect ${effectId} does not exist.`);
    if (effect.status === 'committed') {
      return { ok: true, status: 'committed', effect, cached: true, output: effect.output };
    }
    if (effect.status === 'denied' || effect.status === 'failed' || effect.status === 'rolled_back') {
      return { ok: false, status: effect.status, effect, cached: true, error: effect.output ?? undefined };
    }
    const commitment = this.ledger.requireCommitment(effect.commitmentId);
    const grant = this.ledger.requireGrant(effect.grantId);
    const manifest = this.get(effect.tool);

    if (effect.class === 'irreversible' || effect.status === 'awaiting_decision') {
      const approval = this.ledger.findApprovedDecision(commitment.id, 'irreversible', effect.payloadHash);
      if (!approval) {
        return {
          ok: false,
          status: effect.status,
          effect,
          cached: false,
          error: 'awaiting an approval bound to this exact payload',
          decisionId: effect.decisionId,
        };
      }
    } else if (!options.authorized) {
      const approvedPlan = this.ledger.findApprovedDecision(commitment.id, 'plan');
      const verified = commitment.state === 'verifying' || commitment.state === 'delivered';
      if (!approvedPlan && !verified) {
        return {
          ok: false,
          status: effect.status,
          effect,
          cached: false,
          error: 'staged effect is not authorized to commit yet',
        };
      }
    }

    try {
      const context = this.toolContext(commitment, grant, manifest, this.ledger.now());
      let result: StagedResult = { output: effect.output ?? undefined };
      if (manifest.commit) {
        result = await manifest.commit(effect, context);
      } else if (effect.status === 'awaiting_decision' && manifest.execute) {
        result = await manifest.execute(effect.payload, context);
      }
      result = { ...result, output: this.redactOutput(result.output, manifest) };
      const updated = this.ledger.updateEffect(effect.id, {
        status: 'committed',
        committedAt: this.ledger.now(),
        output: result.output ?? effect.output,
      });
      this.ledger.appendLog(commitment.id, 'tool_result', {
        event: 'committed',
        effectId: effect.id,
        tool: effect.tool,
        output: result.output ?? null,
      });
      return { ok: true, status: 'committed', effect: updated, cached: false, output: updated.output };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const updated = this.ledger.updateEffect(effect.id, { status: 'failed', output: message });
      this.ledger.appendLog(commitment.id, 'tool_result', {
        event: 'commit_failed',
        effectId: effect.id,
        error: message,
      });
      return { ok: false, status: 'failed', effect: updated, cached: false, error: message };
    }
  }

  public async commitStagedForCommitment(commitmentId: string): Promise<EffectResult[]> {
    const results: EffectResult[] = [];
    for (const effect of this.ledger.listEffects(commitmentId)) {
      if (effect.status !== 'staged') continue;
      results.push(await this.commit(effect.id, { authorized: true }));
    }
    return results;
  }

  public async rollback(effectId: number): Promise<EffectResult> {
    const effect = this.ledger.getEffect(effectId);
    if (!effect) throw new SuperAgentError('EFFECT_NOT_FOUND', `Effect ${effectId} does not exist.`);
    if (effect.status === 'rolled_back') {
      return { ok: true, status: 'rolled_back', effect, cached: true };
    }
    if (effect.status === 'denied' || effect.status === 'failed') {
      return { ok: false, status: effect.status, effect, cached: true };
    }
    const commitment = this.ledger.requireCommitment(effect.commitmentId);
    const grant = this.ledger.requireGrant(effect.grantId);
    const manifest = this.get(effect.tool);
    try {
      if (manifest.rollback) {
        await manifest.rollback(effect, this.toolContext(commitment, grant, manifest, this.ledger.now()));
      }
      const updated = this.ledger.updateEffect(effect.id, { status: 'rolled_back' });
      this.ledger.appendLog(commitment.id, 'tool_result', {
        event: 'rolled_back',
        effectId: effect.id,
        tool: effect.tool,
      });
      return { ok: true, status: 'rolled_back', effect: updated, cached: false };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.ledger.appendLog(commitment.id, 'error', { event: 'rollback_failed', effectId: effect.id, error: message });
      return { ok: false, status: effect.status, effect, cached: false, error: message };
    }
  }

  private reject(call: ToolCall, grantId: string, reason: string): EffectResult {
    const grant = this.ledger.requireGrant(grantId);
    const commitment = this.ledger.requireCommitment(grant.commitmentId);
    const manifest = this.get(call.tool);
    const payloadHash = sha256(stableStringify(call.payload));
    const effect = this.ledger.createEffect({
      commitmentId: commitment.id,
      grantId,
      tool: manifest.name,
      class: manifest.class,
      resource: call.resource ?? null,
      payload: call.payload,
      payloadHash,
      idempotencyKey: call.idempotencyKey ?? `denied:${sha256(stableStringify({ commitment: commitment.id, call }))}`,
      status: 'denied',
      output: reason,
    });
    this.logResult(commitment.id, call, { ok: false, status: 'denied', reason, effectId: effect.id });
    return { ok: false, status: 'denied', effect, cached: false, error: reason };
  }

  /**
   * Tool output can echo a credential even when the payload never contains it.
   * Redact known secret values before they reach the ledger or a prompt.
   */
  private redactOutput(output: string | null | undefined, manifest: ToolManifest): string | undefined {
    if (!output) return undefined;
    let redacted = output;
    for (const name of manifest.secrets) {
      const secret = this.secrets.get(name);
      if (secret && secret.length >= 4) {
        redacted = redacted.split(secret).join(`[redacted:${name}]`);
      }
    }
    return redacted;
  }

  private logResult(commitmentId: string, call: ToolCall, result: Record<string, unknown>): void {
    this.ledger.appendLog(commitmentId, 'tool_call', {
      tool: call.tool,
      resource: call.resource ?? null,
      untrusted: call.untrusted === true,
    });
    this.ledger.appendLog(commitmentId, 'tool_result', { tool: call.tool, ...result });
  }
}
