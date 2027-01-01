/**
 * Pillar 8 — Persistent Project Stewards.
 *
 * A steward is not a model in a loop. It is a bounded, event-driven observer:
 * deterministic checks run first, cheaply, and a finding is emitted only when
 * the evidence supports one. Duplicate findings are suppressed by fingerprint
 * and cooldown, and a steward stays read-only unless the user granted the
 * specific capability. When remediation is warranted it proposes a mission; the
 * Mission Engine owns the work.
 */

import type {
  EnvironmentGraph,
  FindingSeverity,
  StewardConfig,
  StewardEvent,
  StewardFinding,
  StewardResponsibility,
} from './types';
import { budget } from './types';
import type { IntelligenceStore } from './store';
import { journalEvent } from './store';
import type { Ports } from './util';
import { hashText, refusal, round } from './util';
import type { MissionEngine } from './mission';
import type { Mission } from './types';

const SEVERITY_RANK: Readonly<Record<FindingSeverity, number>> = { info: 0, warning: 1, high: 2, critical: 3 };

export interface StewardContext {
  readonly graph: EnvironmentGraph | null;
  readonly previous: EnvironmentGraph | null;
  readonly changedPaths: readonly string[];
  readonly failures: readonly string[];
  readonly dependencyUpdates: readonly { readonly name: string; readonly current: string; readonly latest: string; readonly major: boolean; readonly vulnerable: boolean }[];
  readonly boundaries: readonly { readonly name: string; readonly fromPrefix: string; readonly toPrefix: string }[];
  readonly documentationPaths: readonly string[];
  readonly readinessChecks: readonly { readonly name: string; readonly passed: boolean; readonly detail: string }[];
  readonly now: number;
}

export interface StewardFindings {
  readonly findings: readonly StewardFinding[];
  readonly suppressed: number;
  readonly checksRun: number;
}

export interface StewardDraft {
  readonly projectId: string;
  readonly ownerId: string;
  readonly tenantId: string;
  readonly responsibilities: readonly StewardResponsibility[];
  readonly triggers: readonly StewardEvent['type'][];
  readonly allowedCapabilities?: readonly string[];
  readonly budgets?: Partial<StewardConfig['budgets']>;
  readonly alertPolicy?: Partial<StewardConfig['alertPolicy']>;
  readonly approval?: readonly StewardResponsibility[];
  readonly memoryScope?: 'user' | 'tenant';
  readonly readOnly?: true;
}

export function createSteward(draft: StewardDraft, id: string): StewardConfig {
  return {
    id,
    projectId: draft.projectId,
    ownerId: draft.ownerId,
    tenantId: draft.tenantId,
    responsibilities: [...draft.responsibilities],
    permittedObservations: ['repository_graph', 'build_results', 'dependency_metadata', 'documentation_index'],
    triggers: [...draft.triggers],
    allowedCapabilities: [...draft.allowedCapabilities ?? []],
    budgets: budget({ tokens: 20_000, provider_requests: 10, tool_calls: 20, agent_slots: 1, wall_ms: 600_000, ...draft.budgets }),
    alertPolicy: {
      minimumSeverity: 'warning',
      cooldownMs: 6 * 60 * 60 * 1000,
      maxPerHour: 4,
      ...draft.alertPolicy,
    },
    approval: { required: [...draft.approval ?? []] },
    memoryScope: draft.memoryScope ?? 'user',
    enabled: true,
    readOnly: true,
    lastRunAt: null,
  };
}

/** Directed cycle detection over import/dependency edges. Deterministic. */
export function findDependencyCycles(graph: EnvironmentGraph): readonly string[][] {
  const nodes = new Set(graph.nodes.map((node) => node.id));
  const adjacency = new Map<string, string[]>();
  for (const edge of graph.edges) {
    if (edge.kind !== 'imports' && edge.kind !== 'depends_on') continue;
    if (!nodes.has(edge.from) || !nodes.has(edge.to)) continue;
    const list = adjacency.get(edge.from) ?? [];
    list.push(edge.to);
    adjacency.set(edge.from, list);
  }
  const cycles: string[][] = [];
  const state = new Map<string, 'visiting' | 'done'>();
  const stack: string[] = [];
  const walk = (node: string): void => {
    if (state.get(node) === 'done') return;
    if (state.get(node) === 'visiting') {
      const start = stack.indexOf(node);
      if (start >= 0) cycles.push([...stack.slice(start), node]);
      return;
    }
    state.set(node, 'visiting');
    stack.push(node);
    for (const next of adjacency.get(node) ?? []) walk(next);
    stack.pop();
    state.set(node, 'done');
  };
  for (const node of nodes) walk(node);
  return cycles;
}

function finding(
  config: StewardConfig,
  responsibility: StewardResponsibility,
  severity: FindingSeverity,
  summary: string,
  detail: string,
  impact: readonly string[],
  at: number,
  nextId: (prefix: string) => string,
): StewardFinding {
  return {
    id: nextId('fnd'),
    stewardId: config.id,
    projectId: config.projectId,
    responsibility,
    severity,
    confidence: 0.9,
    summary,
    detail,
    evidenceIds: [],
    fingerprint: hashText(`${config.id}\u0000${responsibility}\u0000${summary.toLowerCase()}`),
    at,
    status: 'open',
    missionId: null,
    impact: [...impact],
  };
}

export function runStewardChecks(config: StewardConfig, event: StewardEvent, context: StewardContext, nextId: (prefix: string) => string): { readonly findings: readonly StewardFinding[]; readonly checksRun: number } {
  if (!config.enabled || !config.triggers.includes(event.type)) return { findings: [], checksRun: 0 };
  const findings: StewardFinding[] = [];
  let checksRun = 0;
  const enabled = new Set(config.responsibilities);
  const at = context.now;

  if (enabled.has('architecture_health') && config.triggers.includes(event.type)) {
    checksRun += 1;
    if (context.previous) {
      for (const cycle of findDependencyCycles(context.previous)) {
        const graph = context.graph;
        const stillPresent = graph ? findDependencyCycles(graph).some((candidate) => candidate.join('>') === cycle.join('>')) : false;
        if (stillPresent) {
          findings.push(finding(config, 'architecture_health', 'high', `Dependency cycle: ${cycle.map((id) => id.slice(-8)).join(' -> ')}`, 'The graph contains a cycle among import/dependency edges.', ['Build order is ambiguous', 'Module ownership is unclear'], at, nextId));
        }
      }
    }
    const graph = context.graph;
    if (graph) {
      for (const boundary of context.boundaries) {
        const violations = graph.edges.filter((edge) => {
          if (edge.kind !== 'imports') return false;
          const from = graph.nodes.find((node) => node.id === edge.from);
          const to = graph.nodes.find((node) => node.id === edge.to);
          if (!from?.path || !to?.path) return false;
          return from.path.startsWith(boundary.fromPrefix) && to.path.startsWith(boundary.toPrefix);
        });
        if (violations.length > 0) {
          findings.push(finding(config, 'architecture_health', 'high', `${violations.length} ${boundary.name} boundary violation(s)`, `${boundary.fromPrefix} imports ${boundary.toPrefix} in ${violations.length} place(s).`, violations.map((edge) => `${edge.from} -> ${edge.to}`), at, nextId));
        }
      }
    }
  }

  if (enabled.has('regression_awareness') && event.failures.length > 0) {
    checksRun += 1;
    const graph = context.graph;
    const affected = graph
      ? context.changedPaths.flatMap((path) => graph.nodes.filter((node) => node.path === path).map((node) => node.key))
      : [];
    const severity: FindingSeverity = event.failures.length > 2 ? 'critical' : 'high';
    findings.push(finding(config, 'regression_awareness', severity, `${event.failures.length} failing check(s) after a change`, `Changed: ${context.changedPaths.join(', ') || 'unknown'}. Affected: ${affected.join(', ') || 'not mapped'}.`, event.failures, at, nextId));
  }

  if (enabled.has('dependency_health') && context.dependencyUpdates.length > 0) {
    checksRun += 1;
    const vulnerable = context.dependencyUpdates.filter((update) => update.vulnerable);
    if (vulnerable.length > 0) {
      findings.push(finding(config, 'dependency_health', 'critical', `${vulnerable.length} vulnerable dependency(ies)`, vulnerable.map((update) => `${update.name} ${update.current} -> ${update.latest}`).join('; '), vulnerable.map((update) => update.name), at, nextId));
    }
    const majors = context.dependencyUpdates.filter((update) => update.major && !update.vulnerable);
    if (majors.length > 0) {
      findings.push(finding(config, 'dependency_health', 'warning', `${majors.length} major upgrade(s) available`, majors.map((update) => `${update.name} ${update.current} -> ${update.latest}`).join('; '), majors.map((update) => update.name), at, nextId));
    }
  }

  if (enabled.has('technical_debt') && event.failures.length > 0) {
    checksRun += 1;
    findings.push(finding(config, 'technical_debt', 'warning', 'Recurring failure area', `The same check failed ${event.failures.length} time(s) in this event; a debt entry is warranted if it repeats.`, event.failures, at, nextId));
  }

  if (enabled.has('documentation_health') && context.changedPaths.length > 0) {
    checksRun += 1;
    const undocumented = context.changedPaths.filter((path) => path.endsWith('.ts') && !path.includes('/test/') && !context.documentationPaths.some((doc) => doc.startsWith(path.replace(/\.ts$/, ''))));
    if (undocumented.length >= 5) {
      findings.push(finding(config, 'documentation_health', 'info', `${undocumented.length} changed source files without adjacent docs`, undocumented.join(', '), undocumented, at, nextId));
    }
  }

  if (enabled.has('project_readiness') && context.readinessChecks.length > 0) {
    checksRun += 1;
    const failed = context.readinessChecks.filter((check) => !check.passed);
    if (failed.length > 0) {
      findings.push(finding(config, 'project_readiness', failed.some((check) => check.name.includes('security')) ? 'critical' : 'warning', `${failed.length} readiness check(s) failing`, failed.map((check) => `${check.name}: ${check.detail}`).join('; '), failed.map((check) => check.name), at, nextId));
    }
  }

  return { findings, checksRun };
}

export function shouldSurface(config: StewardConfig, finding: StewardFinding, existing: readonly StewardFinding[], recentCount: number, now: number): { readonly show: boolean; readonly why: string } {
  if (SEVERITY_RANK[finding.severity] < SEVERITY_RANK[config.alertPolicy.minimumSeverity]) {
    return { show: false, why: `below minimum severity ${config.alertPolicy.minimumSeverity}` };
  }
  const duplicate = existing.find((item) => item.fingerprint === finding.fingerprint && item.status !== 'dismissed' && item.status !== 'resolved');
  if (duplicate) return { show: false, why: 'duplicate of a known finding' };
  const recentSame = existing.filter((item) => item.fingerprint === finding.fingerprint && now - item.at < config.alertPolicy.cooldownMs);
  if (recentSame.length > 0) return { show: false, why: 'suppressed by cooldown' };
  if (recentCount >= config.alertPolicy.maxPerHour) return { show: false, why: 'hourly alert limit reached' };
  return { show: true, why: 'new actionable finding' };
}

export interface StewardOutcome {
  readonly findings: readonly StewardFinding[];
  readonly suppressed: number;
  readonly mission: Mission | null;
  readonly refusal: string | null;
}

export class StewardEngine {
  constructor(
    private readonly store: IntelligenceStore,
    private readonly ports: Ports,
    private readonly missions: MissionEngine,
  ) {}

  create(draft: StewardDraft): StewardConfig {
    const config = createSteward(draft, this.ports.nextId('stw'));
    this.store.put('stewards', config.id, config);
    return config;
  }

  handle(configId: string, event: StewardEvent, context: StewardContext): StewardOutcome {
    const config = this.store.get('stewards', configId);
    if (!config) return { findings: [], suppressed: 0, mission: null, refusal: 'unknown steward' };
    if (!config.enabled) return { findings: [], suppressed: 0, mission: null, refusal: 'steward is disabled' };
    if (!config.triggers.includes(event.type)) return { findings: [], suppressed: 0, mission: null, refusal: `trigger ${event.type} is not enabled` };
    if (event.stewardId !== config.id) return { findings: [], suppressed: 0, mission: null, refusal: 'event belongs to another steward' };

    const run = runStewardChecks(config, event, context, this.ports.nextId);
    const existing = this.store.list('findings').filter((item) => item.stewardId === config.id);
    const recentCount = existing.filter((item) => context.now - item.at < 3_600_000).length;
    const accepted: StewardFinding[] = [];
    let suppressed = 0;
    let recent = recentCount;
    for (const item of run.findings) {
      const decision = shouldSurface(config, item, [...existing, ...accepted], recent, context.now);
      if (!decision.show) {
        suppressed += 1;
        continue;
      }
      accepted.push(item);
      recent += 1;
    }

    let mission: Mission | null = null;
    for (const item of accepted) {
      this.store.put('findings', item.id, item);
      journalEvent(this.store, item.at, 'finding_created', `${config.projectId}: ${item.summary}`, {
        payload: { severity: item.severity, responsibility: item.responsibility },
      });
    }

    // A steward may only propose work it was granted, and never for itself.
    if (config.allowedCapabilities.includes('propose_mission')) {
      const candidate = accepted.find((item) => item.severity === 'high' || item.severity === 'critical');
      if (candidate) {
        const draft = {
          title: `Remediate: ${candidate.summary}`,
          desiredOutcome: candidate.detail,
          successConditions: [
            { description: `Resolve ${candidate.responsibility} finding`, kind: 'check' as const, minimumEvidence: 'deterministic' as const, mandatory: true },
          ],
          objectives: [
            {
              key: 'remediate',
              title: `Fix ${candidate.responsibility}`,
              acceptance: [candidate.summary],
              acceptanceConditionIds: [] as string[],
              minimumEvidence: 'deterministic' as const,
            },
          ],
          maxEffect: 'idempotent_write' as const,
          minimumEvidence: 'deterministic' as const,
          limits: { tokens: 60_000, tool_calls: 60 },
        };
        const created = this.missions.create(draft, { ownerId: config.ownerId, tenantId: config.tenantId });
        if (created.ok) {
          mission = created.value;
          this.store.put('findings', candidate.id, { ...candidate, status: 'mission_proposed', missionId: mission.id });
        }
      }
    }

    const next: StewardConfig = { ...config, lastRunAt: context.now };
    this.store.put('stewards', config.id, next);
    return { findings: accepted, suppressed, mission, refusal: null };
  }

  list(tenantId: string): StewardConfig[] {
    return this.store.list('stewards').filter((steward) => steward.tenantId === tenantId);
  }

  findings(stewardId: string): StewardFinding[] {
    return this.store.list('findings').filter((finding) => finding.stewardId === stewardId).sort((a, b) => b.at - a.at);
  }

  setEnabled(id: string, enabled: boolean): { readonly ok: true; readonly value: StewardConfig } | { readonly ok: false; readonly code: string; readonly detail: string } {
    const config = this.store.get('stewards', id);
    if (!config) return refusal('unknown_steward', id);
    const next = { ...config, enabled };
    this.store.put('stewards', id, next);
    return { ok: true, value: next };
  }
}

export function severityOf(findingItem: StewardFinding): number {
  return round(SEVERITY_RANK[findingItem.severity] / 3, 2);
}
