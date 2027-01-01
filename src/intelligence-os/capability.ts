/**
 * Pillar 6 — Capability Forge.
 *
 * When an objective needs something AP-Chat does not have, the forge builds the
 * smallest useful capability and refuses to register it until validation has
 * actually run inside the sandbox. Three guarantees are enforced in code:
 *
 *   - a gap is only declared after the existing inventory was searched;
 *   - a generated capability never receives more authority than its caller;
 *   - a capability reaches `reusable` only through validation, held-out tests
 *     and an explicit promotion approval.
 *
 * This module never executes generated code itself. It calls the injected
 * sandbox runner and trusts only its verdict plus its test results.
 */

import type {
  CapabilityRecord,
  CapabilitySpec,
  CapabilityState,
  CapabilityTest,
  CapabilityValidation,
  EffectKind,
  IsolationVerdict,
} from './types';
import { CAPABILITY_TRANSITIONS, budget } from './types';
import type { IntelligenceStore } from './store';
import { journalEvent } from './store';
import type { Ports } from './util';
import { clamp01, hashJson, refusal, round, unique } from './util';

const EFFECT_RANK: Readonly<Record<EffectKind, number>> = {
  read_only: 0,
  idempotent_write: 1,
  deduplicated_write: 2,
  compensatable: 3,
  non_idempotent_write: 4,
};

export interface CapabilityInventory {
  readonly tools: readonly string[];
  readonly apxCapabilities: readonly string[];
  readonly skills: readonly string[];
  readonly mcpIntegrations: readonly string[];
  readonly projectSymbols: readonly string[];
}

export interface CapabilityNeed {
  readonly description: string;
  readonly keywords: readonly string[];
  readonly requiredEffect: EffectKind;
  readonly requiredPermissions: readonly string[];
}

export interface GapAnalysis {
  readonly gap: boolean;
  readonly reason: string;
  readonly candidates: readonly { readonly source: string; readonly name: string; readonly score: number }[];
  readonly compositionPossible: boolean;
}

function tokensOf(value: string): readonly string[] {
  return value
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 2);
}

function overlapScore(need: readonly string[], candidate: string): number {
  if (need.length === 0) return 0;
  const candidateTokens = new Set(tokensOf(candidate));
  const hits = need.filter((token) => candidateTokens.has(token)).length;
  return round(hits / need.length, 3);
}

/** Search every existing surface before declaring a gap. */
export function analyzeGap(need: CapabilityNeed, inventory: CapabilityInventory): GapAnalysis {
  const keywords = unique([...need.keywords.map((keyword) => keyword.toLowerCase()), ...tokensOf(need.description)]);
  const entries: { source: string; name: string; score: number }[] = [];
  const add = (source: string, names: readonly string[]): void => {
    for (const name of names) {
      const score = Math.max(overlapScore(keywords, name), overlapScore(keywords, `${source} ${name}`));
      if (score > 0) entries.push({ source, name, score });
    }
  };
  add('tool', inventory.tools);
  add('apx', inventory.apxCapabilities);
  add('skill', inventory.skills);
  add('mcp', inventory.mcpIntegrations);
  add('project', inventory.projectSymbols);
  entries.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  const strong = entries.filter((entry) => entry.score >= 0.6);
  const partial = entries.filter((entry) => entry.score >= 0.3 && entry.score < 0.6);
  const compositionPossible = new Set(partial.map((entry) => entry.source)).size >= 2 || partial.length >= 2;
  if (strong.length > 0) {
    return {
      gap: false,
      reason: `existing capability matches: ${strong.slice(0, 3).map((entry) => `${entry.source}:${entry.name}`).join(', ')}`,
      candidates: entries.slice(0, 8),
      compositionPossible: false,
    };
  }
  if (compositionPossible) {
    return {
      gap: false,
      reason: 'no single match, but existing capabilities can be composed',
      candidates: entries.slice(0, 8),
      compositionPossible: true,
    };
  }
  return {
    gap: true,
    reason: entries.length === 0 ? 'no related capability exists' : 'only weak matches; they do not cover the need',
    candidates: entries.slice(0, 8),
    compositionPossible: false,
  };
}

export interface CapabilityDraft {
  readonly name: string;
  readonly purpose: string;
  readonly inputs: readonly string[];
  readonly outputs: readonly string[];
  readonly allowedResources: readonly string[];
  readonly permissions: readonly string[];
  readonly effect: EffectKind;
  readonly dependencies: readonly string[];
  readonly timeoutMs: number;
  readonly tests: readonly CapabilityTest[];
  readonly discoveredFrom: string;
  readonly gap: string;
  readonly origin: CapabilitySpec['origin'];
  readonly limits?: Partial<CapabilitySpec['limits']>;
}

export function capabilitySpec(draft: CapabilityDraft, id: string, version = '0.1.0'): CapabilitySpec {
  return {
    id,
    name: draft.name,
    version,
    purpose: draft.purpose,
    inputs: [...draft.inputs],
    outputs: [...draft.outputs],
    allowedResources: [...draft.allowedResources],
    permissions: [...draft.permissions],
    effect: draft.effect,
    dependencies: [...draft.dependencies],
    runtime: 'sandbox',
    timeoutMs: draft.timeoutMs,
    limits: budget(draft.limits ?? {}),
    tests: [...draft.tests],
    provenance: { discoveredFrom: draft.discoveredFrom, gap: draft.gap },
    origin: draft.origin,
  };
}

export interface SandboxRunRequest {
  readonly specification: CapabilitySpec;
  readonly source: string;
  readonly test: CapabilityTest;
}

export interface SandboxTestResult {
  readonly passed: boolean;
  readonly detail: string;
  readonly latencyMs: number;
}

/** The real isolation boundary. Implementations delegate to the OS sandbox. */
export interface SandboxRunner {
  /** True only when the sandbox is genuinely OS-enforced for this host. */
  isolation(): IsolationVerdict;
  run(request: SandboxRunRequest): Promise<SandboxTestResult>;
}

const FORBIDDEN_PATTERNS: readonly { readonly pattern: RegExp; readonly label: string }[] = [
  { pattern: /\beval\s*\(/, label: 'eval' },
  { pattern: /new\s+Function\s*\(/, label: 'Function constructor' },
  { pattern: /require\s*\(\s*['"]child_process['"]\s*\)/, label: 'child_process' },
  { pattern: /from\s+['"]node:child_process['"]/, label: 'node:child_process' },
  { pattern: /process\.exit\s*\(/, label: 'process.exit' },
  { pattern: /process\.env\b/, label: 'process.env' },
  { pattern: /require\s*\(\s*['"]vm['"]\s*\)/, label: 'vm module' },
  { pattern: /Deno\.run|Bun\.spawn/, label: 'host process spawn' },
  { pattern: /\.\.\//, label: 'path traversal' },
  { pattern: /\bfetch\s*\(\s*['"]http:/, label: 'insecure network call' },
];

export interface CapabilityArtifact {
  readonly source: string;
  readonly declaredInputs: readonly string[];
  readonly declaredOutputs: readonly string[];
}

export function staticScan(artifact: CapabilityArtifact): readonly string[] {
  const hits: string[] = [];
  for (const { pattern, label } of FORBIDDEN_PATTERNS) if (pattern.test(artifact.source)) hits.push(label);
  return hits;
}

export async function validateCapability(
  spec: CapabilitySpec,
  artifact: CapabilityArtifact,
  runner: SandboxRunner,
  at: number,
): Promise<CapabilityValidation> {
  const forbiddenOperations = staticScan(artifact);
  const schemaOk =
    spec.name.trim().length > 0 &&
    spec.purpose.trim().length > 0 &&
    spec.inputs.length > 0 &&
    spec.outputs.length > 0 &&
    artifact.declaredInputs.every((input) => spec.inputs.includes(input)) &&
    artifact.declaredOutputs.every((output) => spec.outputs.includes(output));
  const staticOk = forbiddenOperations.length === 0 && artifact.source.trim().length > 0;
  const isolation = runner.isolation();
  let testsRun = 0;
  let testsPassed = 0;
  let heldOutRun = 0;
  let heldOutPassed = 0;
  const visible = spec.tests.filter((test) => !test.heldOut);
  const heldOut = spec.tests.filter((test) => test.heldOut);
  if (staticOk && isolation.isolated) {
    for (const test of visible) {
      const result = await runner.run({ specification: spec, source: artifact.source, test });
      testsRun += 1;
      if (result.passed) testsPassed += 1;
    }
    for (const test of heldOut) {
      const result = await runner.run({ specification: spec, source: artifact.source, test });
      heldOutRun += 1;
      if (result.passed) heldOutPassed += 1;
    }
  }
  return {
    schemaOk,
    staticOk,
    forbiddenOperations,
    testsRun,
    testsPassed,
    heldOutRun,
    heldOutPassed,
    isolation,
    checkedAt: at,
  };
}

export function validationPassed(validation: CapabilityValidation): boolean {
  return (
    validation.schemaOk &&
    validation.staticOk &&
    validation.isolation.isolated &&
    validation.testsRun > 0 &&
    validation.testsPassed === validation.testsRun &&
    validation.heldOutRun > 0 &&
    validation.heldOutPassed === validation.heldOutRun
  );
}

export function authorityWithin(spec: CapabilitySpec, caller: { readonly maxEffect: EffectKind; readonly permissions: readonly string[] }): { readonly ok: boolean; readonly detail: string } {
  if (EFFECT_RANK[spec.effect] > EFFECT_RANK[caller.maxEffect]) {
    return { ok: false, detail: `capability effect ${spec.effect} exceeds caller ${caller.maxEffect}` };
  }
  const extra = spec.permissions.filter((permission) => !caller.permissions.includes(permission));
  if (extra.length > 0) return { ok: false, detail: `capability requests permissions the caller lacks: ${extra.join(', ')}` };
  return { ok: true, detail: 'attenuated' };
}

export type CapabilityDecision<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly code: string; readonly detail: string };

export interface CapabilityPromotionGate {
  readonly approved: boolean;
  readonly approvedBy: string | null;
  readonly minimumInvocations: number;
  readonly minimumSuccessRate: number;
}

export class CapabilityForge {
  constructor(
    private readonly store: IntelligenceStore,
    private readonly ports: Ports,
  ) {}

  propose(spec: CapabilitySpec, missionId: string | null, tenantId: string): CapabilityRecord {
    const record: CapabilityRecord = {
      spec,
      state: 'proposed',
      tenantId,
      missionId,
      createdAt: this.ports.clock.now(),
      expiresAt: null,
      validation: null,
      reliability: { invocations: 0, successes: 0, failures: 0, totalLatencyMs: 0, lastUsedAt: null },
      promotedBy: null,
    };
    this.store.put('capabilities', spec.id, record);
    journalEvent(this.store, record.createdAt, 'capability_state', `Proposed ${spec.name}`, {
      missionId,
      payload: { id: spec.id, origin: spec.origin },
    });
    return record;
  }

  transition(id: string, to: CapabilityState, detail: string): CapabilityDecision<CapabilityRecord> {
    const record = this.store.get('capabilities', id);
    if (!record) return refusal('unknown_capability', id);
    if (!CAPABILITY_TRANSITIONS[record.state].includes(to)) {
      return refusal('illegal_transition', `${record.state} -> ${to}`);
    }
    const next: CapabilityRecord = { ...record, state: to };
    this.store.put('capabilities', id, next);
    journalEvent(this.store, this.ports.clock.now(), 'capability_state', `${record.spec.name} -> ${to}`, {
      missionId: record.missionId,
      payload: { id, detail },
    });
    return { ok: true, value: next };
  }

  async validate(id: string, artifact: CapabilityArtifact, runner: SandboxRunner, caller: { readonly maxEffect: EffectKind; readonly permissions: readonly string[] }): Promise<CapabilityDecision<CapabilityRecord>> {
    const record = this.store.get('capabilities', id);
    if (!record) return refusal('unknown_capability', id);
    if (record.state !== 'generating' && record.state !== 'testing') {
      return refusal('invalid_state', `validation requires generated source (current state ${record.state})`);
    }
    const authority = authorityWithin(record.spec, caller);
    if (!authority.ok) return refusal('authority_escalation', authority.detail);
    const validation = await validateCapability(record.spec, artifact, runner, this.ports.clock.now());
    if (!validationPassed(validation)) {
      const rejected: CapabilityRecord = { ...record, validation, state: 'rejected' };
      this.store.put('capabilities', id, rejected);
      journalEvent(this.store, validation.checkedAt, 'capability_state', `${record.spec.name} rejected`, {
        missionId: record.missionId,
        payload: {
          schemaOk: validation.schemaOk,
          staticOk: validation.staticOk,
          forbidden: validation.forbiddenOperations.join(','),
          tests: `${validation.testsPassed}/${validation.testsRun}`,
          heldOut: `${validation.heldOutPassed}/${validation.heldOutRun}`,
          isolated: validation.isolation.isolated,
        },
      });
      return refusal('validation_failed', summarizeValidation(validation));
    }
    const validated: CapabilityRecord = { ...record, validation, state: 'validated' };
    this.store.put('capabilities', id, validated);
    journalEvent(this.store, validation.checkedAt, 'capability_state', `${record.spec.name} validated`, {
      missionId: record.missionId,
      payload: { tests: validation.testsRun, heldOut: validation.heldOutRun },
    });
    return { ok: true, value: validated };
  }

  /** Task-local registration expires; it never becomes reusable implicitly. */
  registerTaskLocal(id: string, ttlMs: number): CapabilityDecision<CapabilityRecord> {
    const record = this.store.get('capabilities', id);
    if (!record) return refusal('unknown_capability', id);
    const validation = record.validation;
    if (!validation || !validationPassed(validation)) return refusal('not_validated', 'validation must pass before registration');
    if (!CAPABILITY_TRANSITIONS[record.state].includes('task_local')) return refusal('invalid_state', record.state);
    const next: CapabilityRecord = { ...record, state: 'task_local', expiresAt: this.ports.clock.now() + ttlMs };
    this.store.put('capabilities', id, next);
    return { ok: true, value: next };
  }

  promote(id: string, gate: CapabilityPromotionGate): CapabilityDecision<CapabilityRecord> {
    const record = this.store.get('capabilities', id);
    if (!record) return refusal('unknown_capability', id);
    const validation = record.validation;
    if (!validation || !validationPassed(validation)) return refusal('not_validated', 'validation must pass before promotion');
    if (!gate.approved) return refusal('approval_missing', 'promotion requires review');
    if (record.reliability.invocations < gate.minimumInvocations) {
      return refusal('insufficient_use', `needs ${gate.minimumInvocations} invocations, has ${record.reliability.invocations}`);
    }
    const rate = record.reliability.invocations === 0 ? 0 : record.reliability.successes / record.reliability.invocations;
    if (rate < gate.minimumSuccessRate) return refusal('unreliable', `success rate ${round(rate, 2)} below ${gate.minimumSuccessRate}`);
    if (!CAPABILITY_TRANSITIONS[record.state].includes('reusable')) return refusal('invalid_state', record.state);
    const next: CapabilityRecord = { ...record, state: 'reusable', promotedBy: gate.approvedBy };
    this.store.put('capabilities', id, next);
    journalEvent(this.store, this.ports.clock.now(), 'capability_state', `${record.spec.name} promoted`, {
      missionId: record.missionId,
      payload: { approvedBy: gate.approvedBy ?? 'unknown' },
    });
    return { ok: true, value: next };
  }

  recordInvocation(id: string, outcome: { readonly ok: boolean; readonly latencyMs: number }): void {
    const record = this.store.get('capabilities', id);
    if (!record) return;
    const next: CapabilityRecord = {
      ...record,
      reliability: {
        invocations: record.reliability.invocations + 1,
        successes: record.reliability.successes + (outcome.ok ? 1 : 0),
        failures: record.reliability.failures + (outcome.ok ? 0 : 1),
        totalLatencyMs: record.reliability.totalLatencyMs + Math.max(0, outcome.latencyMs),
        lastUsedAt: this.ports.clock.now(),
      },
    };
    this.store.put('capabilities', id, next);
  }

  /** Expire task-local and stale capabilities. Returns the ids retired. */
  collectGarbage(at: number): readonly string[] {
    const retired: string[] = [];
    for (const record of this.store.list('capabilities')) {
      if (record.state === 'task_local' && record.expiresAt !== null && record.expiresAt <= at) {
        this.store.put('capabilities', record.spec.id, { ...record, state: 'deprecated' });
        retired.push(record.spec.id);
      }
    }
    return retired;
  }

  list(tenantId: string, tenantMissionIds?: readonly string[]): CapabilityRecord[] {
    return this.store
      .list('capabilities')
      .filter((record) => record.tenantId === tenantId)
      .filter((record) => !tenantMissionIds || record.missionId === null || tenantMissionIds.includes(record.missionId));
  }

  /** Compose approved capabilities into one procedure; dependencies stay acyclic. */
  compose(name: string, members: readonly string[]): CapabilityDecision<{ readonly name: string; readonly members: readonly string[]; readonly hash: string; readonly effect: EffectKind }> {
    if (members.length < 2) return refusal('too_few_members', 'a composition needs at least two capabilities');
    if (unique(members).length !== members.length) return refusal('duplicate_member', 'members must be unique');
    const records = members.map((id) => this.store.get('capabilities', id));
    if (records.some((record) => record === null)) return refusal('unknown_capability', 'all members must exist');
    if (records.some((record) => record !== null && record.state !== 'reusable' && record.state !== 'task_local')) {
      return refusal('unapproved_member', 'only validated capabilities may be composed');
    }
    const effect = records.reduce<EffectKind>((current, record) => {
      if (!record) return current;
      return EFFECT_RANK[record.spec.effect] > EFFECT_RANK[current] ? record.spec.effect : current;
    }, 'read_only');
    const hash = hashJson({ name, members: [...members].sort() });
    return { ok: true, value: { name, members: [...members], hash, effect } };
  }
}

function summarizeValidation(validation: CapabilityValidation): string {
  const parts: string[] = [];
  if (!validation.schemaOk) parts.push('schema invalid');
  if (!validation.staticOk) parts.push(`static scan: ${validation.forbiddenOperations.join(', ') || 'failed'}`);
  if (!validation.isolation.isolated) parts.push(`no OS isolation: ${validation.isolation.detail}`);
  if (validation.testsRun === 0) parts.push('no tests executed');
  else if (validation.testsPassed !== validation.testsRun) parts.push(`${validation.testsPassed}/${validation.testsRun} tests passed`);
  if (validation.heldOutRun === 0) parts.push('no held-out test executed');
  else if (validation.heldOutPassed !== validation.heldOutRun) parts.push(`${validation.heldOutPassed}/${validation.heldOutRun} held-out tests passed`);
  return parts.join('; ') || 'unknown validation failure';
}

export function reliabilityScore(record: CapabilityRecord): number {
  if (record.reliability.invocations === 0) return 0;
  return clamp01(record.reliability.successes / record.reliability.invocations);
}
