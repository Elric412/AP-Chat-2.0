/**
 * Sleep cycle: consolidate claims into beliefs and a profile view.
 *
 * This is a blue-green build. Candidates are generated into arrays that are not
 * visible to recall; audits run against those candidates; only then does one
 * pointer flip make them active. A rejected build leaves the previous beliefs
 * and views serving traffic, and a rollback is another pointer flip.
 *
 * Nothing here calls a model. Beliefs are deterministic groupings of claims, so
 * the same claims always produce the same statement, confidence and ids.
 */

import type { AuditCheck } from './audit';
import { classifyApplicability, type Applicability } from './activation';
import { sha256Hex, stableStringify } from './hash';
import type { PolicyConfig } from './policy';
import { isLiveAt } from './recall';
import type { PalimpsestState } from './store';
import {
  deriveTrust,
  type Belief,
  type BuildIdentity,
  type BuildLayer,
  type Claim,
  type View,
} from './types';

export interface SleepDeps {
  now: () => string;
  newId: () => string;
  policy: PolicyConfig;
}

export interface MemoryDiff {
  added: string[];
  removed: string[];
  changed: { id: string; from: string; to: string }[];
}

export interface SleepReport {
  status: 'promoted' | 'rejected' | 'no-op';
  beliefsBuildId: string | null;
  viewsBuildId: string | null;
  beliefs: number;
  views: number;
  diff: MemoryDiff;
  checks: AuditCheck[];
  reason?: string;
}

const MAX_RETAINED_BUILDS = 3;

export function sleepCycle(
  state: PalimpsestState,
  userId: string,
  deps: SleepDeps,
): SleepReport {
  const now = deps.now();
  const previousBuildId = state.activeBuilds.beliefs;
  const previous = previousBuildId
    ? state.beliefs.filter((belief) => belief.buildId === previousBuildId)
    : [];

  const nextBeliefs = buildBeliefs(state, userId, now);

  const viewsBuildId = `build_${sha256Hex(`${deps.newId()}:views`).slice(0, 20)}`;
  const nextViews = buildViews(state, userId, nextBeliefs, viewsBuildId, now);

  if (nextBeliefs.length === 0 && nextViews.length === 0) {
    return {
      status: 'no-op',
      beliefsBuildId: null,
      viewsBuildId: null,
      beliefs: 0,
      views: 0,
      diff: { added: [], removed: [], changed: [] },
      checks: [],
      reason: 'No live first-party evidence to consolidate',
    };
  }

  const checks = auditCandidates(state, userId, nextBeliefs, nextViews);
  if (checks.some((check) => !check.ok)) {
    return {
      status: 'rejected',
      beliefsBuildId: null,
      viewsBuildId: null,
      beliefs: 0,
      views: 0,
      diff: { added: [], removed: [], changed: [] },
      checks,
      reason: 'Candidate build failed audit; the previous build remains active',
    };
  }

  const claimsBuildId = state.activeBuilds.claims;
  const beliefsBuildId = `build_${sha256Hex(`${deps.newId()}:beliefs`).slice(0, 20)}`;
  const inputDigest = sha256Hex(
    stableStringify({
      claims: state.claims
        .filter((claim) => claim.userId === userId)
        .map((claim) => `${claim.id}:${claim.objectText}:${claim.status}`)
        .sort(),
    }),
  );

  const beliefsBuild = makeBuild(
    beliefsBuildId,
    userId,
    'beliefs',
    deps,
    inputDigest,
    'beliefs-compiler-1',
    now,
  );
  state.builds.push(beliefsBuild);
  for (const belief of nextBeliefs) belief.buildId = beliefsBuild.id;
  state.beliefs.push(...nextBeliefs);
  promote(state, userId, 'beliefs', beliefsBuild, now);

  let activeViewsBuildId: string | null = null;
  if (nextViews.length > 0) {
    const viewsBuild = makeBuild(
      viewsBuildId,
      userId,
      'views',
      deps,
      sha256Hex(stableStringify(nextViews.map((view) => view.bodyMarkdown))),
      'views-compiler-1',
      now,
    );
    state.builds.push(viewsBuild);
    for (const view of nextViews) view.buildId = viewsBuild.id;
    state.views.push(...nextViews);
    promote(state, userId, 'views', viewsBuild, now);
    activeViewsBuildId = viewsBuild.id;
  }

  prune(state, userId, 'beliefs');
  prune(state, userId, 'views');

  return {
    status: 'promoted',
    beliefsBuildId: beliefsBuild.id,
    viewsBuildId: activeViewsBuildId,
    beliefs: nextBeliefs.length,
    views: nextViews.length,
    diff: diffMemory(previous, nextBeliefs),
    checks,
    ...(claimsBuildId ? {} : { reason: 'Promoted without a claims build' }),
  };
}

export function rollbackBuild(
  state: PalimpsestState,
  userId: string,
  layer: Extract<BuildLayer, 'beliefs' | 'views'>,
): { ok: boolean; activeBuildId?: string; reason?: string } {
  const currentId = state.activeBuilds[layer];
  const previous = state.builds
    .filter(
      (build) =>
        build.userId === userId &&
        build.layer === layer &&
        build.id !== currentId &&
        (build.status === 'retired' || build.status === 'active'),
    )
    .sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt))[0];

  if (!previous) return { ok: false, reason: 'No previous build to roll back to' };

  const current = state.builds.find((build) => build.id === currentId);
  if (current) current.status = 'retired';
  previous.status = 'active';
  state.activeBuilds[layer] = previous.id;
  return { ok: true, activeBuildId: previous.id };
}

export function activeBeliefs(state: PalimpsestState, userId: string): Belief[] {
  const buildId = state.activeBuilds.beliefs;
  return state.beliefs.filter(
    (belief) =>
      belief.userId === userId &&
      !belief.invalidated &&
      belief.stage !== 'retired' &&
      (buildId === undefined || belief.buildId === buildId),
  );
}

export function activeViews(state: PalimpsestState, userId: string): View[] {
  const buildId = state.activeBuilds.views;
  return state.views.filter(
    (view) => view.userId === userId && (buildId === undefined || view.buildId === buildId || view.userEdited),
  );
}

// ─── Belief construction ────────────────────────────────────────

function buildBeliefs(state: PalimpsestState, userId: string, asOf: string): Belief[] {
  const claims = state.claims.filter(
    (claim) =>
      claim.userId === userId &&
      !claim.flags.sensitive &&
      ['asserted', 'third_party_claim', 'disputed'].includes(claim.status) &&
      isLiveAt(claim, asOf),
  );

  const groups = new Map<string, Claim[]>();
  for (const claim of claims) {
    const applicability = classifyApplicability(claim, state, userId);
    const scopeKey =
      applicability.scope === 'project'
        ? `project:${(applicability.projects ?? []).slice().sort().join('|') || 'unknown'}`
        : applicability.scope;
    const key = `${claim.subjectId}:${beliefKindFor(claim.predicate)}:${claim.predicate}:${scopeKey}`;
    const group = groups.get(key);
    if (group) group.push(claim);
    else groups.set(key, [claim]);
  }

  const beliefs: Belief[] = [];
  const entities = new Map(state.entities.map((entity) => [entity.id, entity]));

  for (const [key, group] of [...groups.entries()].sort(([left], [right]) => left.localeCompare(right))) {
    const ordered = [...group].sort(compareClaims);
    const lead = ordered[0];
    const support = ordered.filter(
      (claim) => claim.objectText === lead.objectText && claim.polarity === lead.polarity,
    );
    const counter = ordered.filter((claim) => !support.includes(claim));
    const supportRatio = support.length / (support.length + counter.length);
    const confidence = clamp01(
      support.reduce((sum, claim) => sum + claim.confidence, 0) / support.length * supportRatio,
    );
    // Repeated assertions arrive as evidence on one claim, so support is
    // counted in observations rather than rows.
    const supportObservations = new Set(
      support.flatMap((claim) => claim.evidence.map((ref) => ref.eventId)),
    ).size;
    const subject = entities.get(lead.subjectId)?.canonicalName ?? 'User';
    const statement = `${subject}: ${lead.predicate.replace(/[:_]/g, ' ')} = ${lead.objectText}`;

    beliefs.push({
      id: `belief_${sha256Hex(`${userId}:${key}`).slice(0, 20)}`,
      userId,
      scopeId: lead.scopeId,
      kind: beliefKindFor(lead.predicate),
      statement,
      supportClaimIds: support.map((claim) => claim.id),
      counterClaimIds: counter.map((claim) => claim.id),
      confidence,
      supportCount: supportObservations,
      firstSeen: earliest(support.map((claim) => claim.observedAt)),
      lastConfirmed: latest(support.map((claim) => claim.observedAt)),
      stage: supportObservations >= 2 && confidence >= 0.7 ? 'established' : 'hypothesis',
      minority: counter.length > 0 && support.length <= counter.length,
      // Repeated model/tool assertion is not independent observation. Mark it
      // so a recalled belief can say how it knows what it knows.
      assumed: support.every((claim) => claim.claimant.kind !== 'user'),
      trust: deriveTrust(support.map((claim) => claim.trust)),
      buildId: '',
    });
  }

  return beliefs;
}

function buildViews(
  state: PalimpsestState,
  userId: string,
  beliefs: readonly Belief[],
  buildId: string,
  asOf: string,
): View[] {
  // Project knowledge stays in project views; the global profile view must not
  // preload project histories into unrelated tasks.
  const views: View[] = [];
  const claimIds = new Set<string>();
  for (const belief of beliefs) for (const id of belief.supportClaimIds) claimIds.add(id);
  const claimsById = new Map(state.claims.filter((claim) => claim.userId === userId).map((claim) => [claim.id, claim]));
  const projectOfBelief = (belief: Belief): string | undefined => {
    const projects = new Set<string>();
    for (const id of belief.supportClaimIds) {
      const claim = claimsById.get(id);
      if (!claim) continue;
      const applicability = classifyApplicability(claim, state, userId);
      if (applicability.scope !== 'project') return undefined;
      for (const project of applicability.projects ?? []) projects.add(project);
    }
    const list = [...projects];
    return list.length === 1 ? list[0] : undefined;
  };
  const visible = beliefs.filter((belief) => !belief.minority && belief.stage === 'established');
  const projectBeliefs = new Map<string, Belief[]>();
  const globalVisible: Belief[] = [];
  // Structured project knowledge (identity, tools, constraints) belongs in a
  // project view even before it has repeated observations; it is direct
  // project metadata, not a generalized preference.
  for (const belief of beliefs) {
    const project = projectOfBelief(belief);
    if (project) {
      const group = projectBeliefs.get(project);
      if (group) group.push(belief);
      else projectBeliefs.set(project, [belief]);
    } else if (visible.includes(belief)) {
      globalVisible.push(belief);
    }
  }

  const profilePath = 'profile.md';
  const existingProfile = state.views.find(
    (view) => view.userId === userId && view.path === profilePath && view.userEdited,
  );
  if (!existingProfile && globalVisible.length > 0) {
    const lines = globalVisible.map(
      (belief) =>
        `- ${belief.statement} (confidence ${belief.confidence.toFixed(2)}${belief.assumed ? ', assumed' : ''})`,
    );
    const body = [
      '# Profile',
      '',
      '<!-- Generated by Palimpsest consolidation. Edit this file to override it. -->',
      '',
      ...lines,
      '',
    ].join('\n');
    views.push({
      id: `view_${sha256Hex(`${userId}:${profilePath}`).slice(0, 20)}`,
      userId,
      scopeId: globalVisible[0]!.scopeId,
      path: profilePath,
      bodyMarkdown: body,
      citations: globalVisible.map((belief) => belief.id),
      tokenCount: Math.ceil(body.length / 4),
      trust: deriveTrust(globalVisible.map((belief) => belief.trust)),
      buildId,
      userEdited: false,
      updatedAt: asOf,
      applicability: { scope: 'personal' },
    });
  }

  for (const [project, group] of [...projectBeliefs.entries()].sort(([left], [right]) => left.localeCompare(right))) {
    const slug = project.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'project';
    const path = `projects/${slug}.md`;
    const existing = state.views.find(
      (view) => view.userId === userId && view.path === path && view.userEdited,
    );
    if (existing) continue;
    const lines = group.map(
      (belief) => `- ${belief.statement} (confidence ${belief.confidence.toFixed(2)}${belief.assumed ? ', assumed' : ''})`,
    );
    const body = [
      `# Project knowledge: ${project}`,
      '',
      '<!-- Generated by Palimpsest consolidation. Scoped to this project only. -->',
      '',
      ...lines,
      '',
    ].join('\n');
    const applicability: Applicability = { scope: 'project', projects: [project] };
    views.push({
      id: `view_${sha256Hex(`${userId}:${path}`).slice(0, 20)}`,
      userId,
      scopeId: group[0]!.scopeId,
      path,
      bodyMarkdown: body,
      citations: group.map((belief) => belief.id),
      tokenCount: Math.ceil(body.length / 4),
      trust: deriveTrust(group.map((belief) => belief.trust)),
      buildId,
      userEdited: false,
      updatedAt: asOf,
      applicability,
    });
  }

  return views;
}

function auditCandidates(
  state: PalimpsestState,
  userId: string,
  beliefs: readonly Belief[],
  views: readonly View[],
): AuditCheck[] {
  const claims = new Map(
    state.claims.filter((claim) => claim.userId === userId).map((claim) => [claim.id, claim]),
  );
  const beliefIds = new Set(beliefs.map((belief) => belief.id));

  const evidenceFailures: string[] = [];
  const amplificationFailures: string[] = [];
  const citationFailures: string[] = [];
  const duplicationFailures: string[] = [];

  for (const belief of beliefs) {
    if (belief.supportClaimIds.length === 0) evidenceFailures.push(`belief:${belief.id} has no support`);
    for (const id of [...belief.supportClaimIds, ...belief.counterClaimIds]) {
      const claim = claims.get(id);
      if (!claim) {
        evidenceFailures.push(`belief:${belief.id} cites missing claim:${id}`);
        continue;
      }
      if (claim.trust < belief.trust) {
        amplificationFailures.push(`belief:${belief.id} trust ${belief.trust} exceeds claim ${id}`);
      }
    }
  }

  for (const view of views) {
    for (const citation of view.citations) {
      if (!beliefIds.has(citation)) citationFailures.push(`view:${view.path} cites inactive:${citation}`);
    }
  }

  const ids = new Set<string>();
  for (const belief of beliefs) {
    if (ids.has(belief.id)) duplicationFailures.push(`duplicate belief:${belief.id}`);
    ids.add(belief.id);
  }

  return [
    { name: 'candidate-evidence', ok: evidenceFailures.length === 0, failures: evidenceFailures },
    { name: 'candidate-non-amplification', ok: amplificationFailures.length === 0, failures: amplificationFailures },
    { name: 'candidate-citations', ok: citationFailures.length === 0, failures: citationFailures },
    { name: 'candidate-identity', ok: duplicationFailures.length === 0, failures: duplicationFailures },
  ];
}

// ─── Helpers ────────────────────────────────────────────────────

function makeBuild(
  id: string,
  userId: string,
  layer: BuildLayer,
  deps: SleepDeps,
  inputDigest: string,
  compilerVersion: string,
  now: string,
): BuildIdentity {
  return {
    id,
    userId,
    layer,
    compilerVersion,
    policyVersionId: deps.policy.version,
    promptIds: {},
    modelIds: {},
    inputDigest,
    status: 'candidate',
    createdAt: now,
  };
}

function promote(
  state: PalimpsestState,
  userId: string,
  layer: BuildLayer,
  build: BuildIdentity,
  now: string,
): void {
  const previousId = state.activeBuilds[layer];
  const previous = state.builds.find((candidate) => candidate.id === previousId);
  if (previous) previous.status = 'retired';
  build.status = 'active';
  build.promotedAt = now;
  state.activeBuilds[layer] = build.id;
}

function prune(state: PalimpsestState, userId: string, layer: BuildLayer): void {
  const retired = state.builds
    .filter((build) => build.userId === userId && build.layer === layer && build.status === 'retired')
    .sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt));
  const removable = retired.slice(MAX_RETAINED_BUILDS - 1);
  if (removable.length === 0) return;

  const removed = new Set(removable.map((build) => build.id));
  state.builds = state.builds.filter((build) => !removed.has(build.id));
  if (layer === 'beliefs') {
    state.beliefs = state.beliefs.filter((belief) => !removed.has(belief.buildId));
  } else if (layer === 'views') {
    state.views = state.views.filter((view) => !removed.has(view.buildId));
  }
}

function diffMemory(previous: readonly Belief[], next: readonly Belief[]): MemoryDiff {
  const before = new Map(previous.map((belief) => [belief.id, belief]));
  const after = new Map(next.map((belief) => [belief.id, belief]));
  const added = [...after.keys()].filter((id) => !before.has(id));
  const removed = [...before.keys()].filter((id) => !after.has(id));
  const changed: MemoryDiff['changed'] = [];

  for (const [id, belief] of after) {
    const prior = before.get(id);
    if (!prior) continue;
    const from = `${prior.statement} (${prior.confidence.toFixed(2)}, ${prior.stage})`;
    const to = `${belief.statement} (${belief.confidence.toFixed(2)}, ${belief.stage})`;
    if (from !== to) changed.push({ id, from, to });
  }

  return { added, removed, changed };
}

function beliefKindFor(predicate: string): Belief['kind'] {
  if (/^(live_in|home|residence|based_in|born_in|name|age|timezone|language)\b/.test(predicate)) {
    return 'profile';
  }
  if (/^(prefer|like|love|favourite|favorite|dislike)\b/.test(predicate)) return 'preference';
  if (/^(project|work|build|owns|uses)\b/.test(predicate)) return 'project_state';
  if (/(relationship|_of$|^friend|^partner|^family)/.test(predicate)) return 'relationship';
  return 'opinion';
}

function compareClaims(left: Claim, right: Claim): number {
  for (let index = 0; index < 3; index++) {
    if (left.observedOrder[index] !== right.observedOrder[index]) {
      return right.observedOrder[index] - left.observedOrder[index];
    }
  }
  return right.id.localeCompare(left.id);
}

function earliest(values: readonly string[]): string {
  return [...values].sort((left, right) => Date.parse(left) - Date.parse(right))[0] ?? new Date(0).toISOString();
}

function latest(values: readonly string[]): string {
  return [...values].sort((left, right) => Date.parse(right) - Date.parse(left))[0] ?? new Date(0).toISOString();
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, Number.isFinite(value) ? value : 0));
}
