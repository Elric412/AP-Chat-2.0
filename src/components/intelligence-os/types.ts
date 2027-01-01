import type {
  CapabilityState,
  ExperimentState,
  FindingSeverity,
  Mission,
  MissionDraft,
  MissionStatus,
  Objective,
  ObjectiveState,
  TopologyKind,
} from '../../intelligence-os/types';
import type { EvidenceStrength } from '../../intelligence-os/types';

export type IntelligencePerspectiveId =
  | 'overview'
  | 'missions'
  | 'environment'
  | 'capabilities'
  | 'evolution';

export interface PerspectiveMeta {
  readonly id: IntelligencePerspectiveId;
  readonly label: string;
  readonly shortLabel: string;
  readonly description: string;
  readonly path: string;
}

export const INTELLIGENCE_PERSPECTIVES: readonly PerspectiveMeta[] = [
  {
    id: 'overview',
    label: 'Overview',
    shortLabel: 'Overview',
    description:
      'See active work, items waiting for your approval, and start a new mission.',
    path: '/intelligence',
  },
  {
    id: 'missions',
    label: 'Missions',
    shortLabel: 'Missions',
    description:
      'Step-by-step plans, checks and proof, resource budgets, and a live activity log.',
    path: '/intelligence/missions',
  },
  {
    id: 'environment',
    label: 'Workspace',
    shortLabel: 'Workspace',
    description:
      'Scan project files, see what depends on what, and run automatic project watchers.',
    path: '/intelligence/environment',
  },
  {
    id: 'capabilities',
    label: 'Tools & Skills',
    shortLabel: 'Tools & Skills',
    description:
      'Browse available tools, check for missing skills, and safety-check custom tools.',
    path: '/intelligence/capabilities',
  },
  {
    id: 'evolution',
    label: 'Learning & Safety',
    shortLabel: 'Learning & Safety',
    description:
      'Tested workflow improvements and saved lessons protected by your privacy choices.',
    path: '/intelligence/evolution',
  },
];

const LEGACY_TAB_ALIASES: Readonly<Record<string, IntelligencePerspectiveId>> = {
  overview: 'overview',
  missions: 'missions',
  environment: 'environment',
  stewards: 'environment',
  capabilities: 'capabilities',
  registry: 'capabilities',
  evolution: 'evolution',
  server: 'overview',
};

export function resolvePerspectiveFromParam(segment?: string | null): IntelligencePerspectiveId {
  if (!segment) return 'overview';
  return LEGACY_TAB_ALIASES[segment.toLowerCase()] ?? 'overview';
}

export type SemanticTone = 'success' | 'brand' | 'warning' | 'error' | 'muted';

export function missionStatusMeta(status: MissionStatus): {
  readonly label: string;
  readonly tone: SemanticTone;
  readonly pulse: boolean;
} {
  switch (status) {
    case 'running':
      return { label: 'Running', tone: 'success', pulse: true };
    case 'completed':
      return { label: 'Done', tone: 'success', pulse: false };
    case 'ready':
      return { label: 'Ready', tone: 'brand', pulse: false };
    case 'awaiting_approval':
      return { label: 'Needs approval', tone: 'warning', pulse: false };
    case 'waiting_external':
      return { label: 'Waiting', tone: 'warning', pulse: false };
    case 'requires_reconciliation':
      return { label: 'Needs checkup', tone: 'error', pulse: false };
    case 'blocked':
      return { label: 'Blocked', tone: 'error', pulse: false };
    case 'failed':
      return { label: 'Failed', tone: 'error', pulse: false };
    case 'paused':
      return { label: 'Paused', tone: 'muted', pulse: false };
    case 'cancelled':
      return { label: 'Cancelled', tone: 'muted', pulse: false };
    case 'draft':
    default:
      return { label: 'Draft', tone: 'muted', pulse: false };
  }
}

export function objectiveStateMeta(state: ObjectiveState): {
  readonly label: string;
  readonly tone: SemanticTone;
  readonly pulse: boolean;
} {
  switch (state) {
    case 'succeeded':
      return { label: 'Done', tone: 'success', pulse: false };
    case 'running':
      return { label: 'Running', tone: 'brand', pulse: true };
    case 'ready':
      return { label: 'Ready', tone: 'brand', pulse: false };
    case 'blocked':
      return { label: 'Blocked', tone: 'error', pulse: false };
    case 'failed':
      return { label: 'Failed', tone: 'error', pulse: false };
    case 'skipped':
      return { label: 'Skipped', tone: 'muted', pulse: false };
    case 'pending':
    default:
      return { label: 'Waiting', tone: 'muted', pulse: false };
  }
}

export function capabilityStateTone(state: CapabilityState): SemanticTone {
  switch (state) {
    case 'validated':
    case 'reusable':
      return 'success';
    case 'testing':
    case 'task_local':
    case 'generating':
      return 'brand';
    case 'proposed':
      return 'warning';
    case 'rejected':
      return 'error';
    case 'deprecated':
    default:
      return 'muted';
  }
}

export function experimentStateTone(state: ExperimentState): SemanticTone {
  switch (state) {
    case 'deployed':
    case 'approved':
    case 'evaluated':
      return 'success';
    case 'evaluating':
    case 'building':
      return 'brand';
    case 'awaiting_approval':
    case 'hypothesis':
      return 'warning';
    case 'rejected':
    case 'rolled_back':
    default:
      return 'muted';
  }
}

export function findingSeverityTone(severity: FindingSeverity): SemanticTone {
  switch (severity) {
    case 'critical':
    case 'high':
      return 'error';
    case 'warning':
      return 'warning';
    case 'info':
    default:
      return 'brand';
  }
}

export function formatEnumLabel(value: string): string {
  return value.replace(/_/g, ' ');
}

export function formatEffectLabel(effect: MissionDraft['maxEffect']): string {
  switch (effect) {
    case 'read_only':
      return 'Read-only (no edits)';
    case 'idempotent_write':
      return 'Safe edits (repeatable)';
    case 'deduplicated_write':
      return 'Tracked edits (deduplicated)';
    case 'compensatable':
      return 'Reversible edits (rollbackable)';
    case 'non_idempotent_write':
      return 'Permanent edits';
    default:
      return 'Safe edits (repeatable)';
  }
}

export function formatEvidenceLabel(strength: EvidenceStrength): string {
  switch (strength) {
    case 'observed':
      return 'Activity trace';
    case 'deterministic':
      return 'Automated checks';
    case 'independent':
      return 'Independent check';
    case 'human':
      return 'Your sign-off';
    default:
      return strength;
  }
}

export function formatRelativeTime(ts: number, now = Date.now()): string {
  const diff = Math.max(0, now - ts);
  if (diff < 45_000) return 'just now';
  const mins = Math.round(diff / 60_000);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  return `${days}d ago`;
}

export function formatBudgetCompact(dim: string, value: number): string {
  if (dim === 'wall_ms') {
    if (value >= 60_000) return `${(value / 60_000).toFixed(1)}m`;
    if (value >= 1_000) return `${(value / 1_000).toFixed(1)}s`;
    return `${value}ms`;
  }
  if (dim === 'cost_micros') {
    return `$${(value / 1_000_000).toFixed(2)}`;
  }
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 10_000) return `${Math.round(value / 1_000)}k`;
  return value.toLocaleString();
}

export interface MissionBriefInput {
  readonly title: string;
  readonly desiredOutcome: string;
  readonly objectiveLines: string;
  readonly approvalMode: 'approval_required' | 'direct_ready';
  readonly maxEffect: MissionDraft['maxEffect'];
  readonly minimumEvidence: EvidenceStrength;
  readonly tokenLimit: number;
  readonly toolCallLimit: number;
  readonly constraintsText: string;
}

/**
 * Compiles a natural-language operator brief into a deterministic MissionDraft
 * without asking the user to manually author internal schema records.
 */
export function compileDraftFromBrief(input: MissionBriefInput): MissionDraft {
  const outcome = input.desiredOutcome.trim();
  const explicitTitle = input.title.trim();
  const title =
    explicitTitle ||
    outcome
      .split(/[.!?\n]/)[0]
      ?.trim()
      .slice(0, 72) ||
    'Untitled mission';

  const parsedLines = input.objectiveLines
    .split(/\n+/)
    .map((line) => line.replace(/^[-*\d.)\s]+/, '').trim())
    .filter(Boolean);

  const lines =
    parsedLines.length > 0
      ? parsedLines
      : outcome
        ? [outcome.split(/[.!?]/)[0]?.trim() || outcome]
        : ['Verify desired outcome'];

  const slug = (text: string, idx: number): string => {
    const clean = text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 28);
    return clean ? `obj_${idx + 1}_${clean}` : `obj_${idx + 1}`;
  };

  const objectives = lines.map((line, index) => {
    const key = slug(line, index);
    const prevKey = index > 0 ? slug(lines[index - 1] ?? '', index - 1) : null;
    return {
      key,
      title: line,
      acceptance: [`Verified completion of: ${line}`],
      dependsOn: prevKey ? [prevKey] : [],
      minimumEvidence: input.minimumEvidence,
      maxAttempts: 2,
    };
  });

  const constraints = input.constraintsText
    .split(/\n+/)
    .map((line) => line.trim())
    .filter(Boolean);

  return {
    title,
    desiredOutcome: outcome || title,
    successConditions: [
      {
        description: outcome || title,
        kind: input.minimumEvidence === 'human' ? 'human_confirm' : 'check',
        minimumEvidence: input.minimumEvidence,
        mandatory: true,
      },
    ],
    objectives,
    constraints,
    requiredApprovals: input.approvalMode === 'approval_required' ? ['operator_approval'] : [],
    maxEffect: input.maxEffect ?? 'idempotent_write',
    minimumEvidence: input.minimumEvidence,
    limits: {
      tokens: Math.max(10_000, input.tokenLimit),
      tool_calls: Math.max(5, input.toolCallLimit),
      provider_requests: Math.max(10, Math.round(input.tokenLimit / 2_000)),
      agent_slots: 2,
      wall_ms: 1_800_000,
      cost_micros: 2_000_000,
    },
  };
}

export interface DagNodeLayout {
  readonly objective: Objective;
  readonly layer: number;
  readonly row: number;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly runnable: boolean;
  readonly blockingDeps: readonly string[];
}

export interface DagEdgeLayout {
  readonly id: string;
  readonly fromId: string;
  readonly toId: string;
  readonly path: string;
  readonly satisfied: boolean;
}

export interface DagLayoutResult {
  readonly nodes: readonly DagNodeLayout[];
  readonly edges: readonly DagEdgeLayout[];
  readonly width: number;
  readonly height: number;
  readonly layers: number;
}

/**
 * Deterministic topological layering for an objective DAG. Avoids unstable
 * force-directed motion so operators can scan dependencies consistently.
 */
export function computeObjectiveDag(
  mission: Mission,
  readyObjectiveIds: readonly string[],
): DagLayoutResult {
  const objectives = mission.objectives;
  if (objectives.length === 0) {
    return { nodes: [], edges: [], width: 640, height: 220, layers: 0 };
  }

  const byId = new Map(objectives.map((obj) => [obj.id, obj]));
  const depthMemo = new Map<string, number>();

  const computeLayer = (id: string, trail: Set<string>): number => {
    const cached = depthMemo.get(id);
    if (cached !== undefined) return cached;
    if (trail.has(id)) return 0;
    const obj = byId.get(id);
    if (!obj || obj.dependsOn.length === 0) {
      depthMemo.set(id, 0);
      return 0;
    }
    const nextTrail = new Set(trail);
    nextTrail.add(id);
    const parentMax = Math.max(
      0,
      ...obj.dependsOn
        .filter((dep) => byId.has(dep))
        .map((dep) => computeLayer(dep, nextTrail)),
    );
    const layer = parentMax + 1;
    depthMemo.set(id, layer);
    return layer;
  };

  for (const obj of objectives) computeLayer(obj.id, new Set());

  const columns = new Map<number, Objective[]>();
  for (const obj of objectives) {
    const layer = depthMemo.get(obj.id) ?? 0;
    const bucket = columns.get(layer) ?? [];
    bucket.push(obj);
    columns.set(layer, bucket);
  }

  const maxLayer = Math.max(0, ...columns.keys());
  const maxRows = Math.max(1, ...Array.from(columns.values()).map((items) => items.length));

  const nodeWidth = 224;
  const nodeHeight = 86;
  const colGap = 72;
  const rowGap = 24;
  const padX = 28;
  const padY = 28;

  const totalHeight = padY * 2 + maxRows * nodeHeight + Math.max(0, maxRows - 1) * rowGap;
  const totalWidth = Math.max(
    640,
    padX * 2 + (maxLayer + 1) * nodeWidth + maxLayer * colGap,
  );

  const readySet = new Set(readyObjectiveIds);
  const nodeMap = new Map<string, DagNodeLayout>();
  const laidOut: DagNodeLayout[] = [];

  for (let layer = 0; layer <= maxLayer; layer++) {
    const col = columns.get(layer) ?? [];
    const colHeight = col.length * nodeHeight + Math.max(0, col.length - 1) * rowGap;
    const startY = Math.max(padY, (totalHeight - colHeight) / 2);
    col.forEach((objective, row) => {
      const x = padX + layer * (nodeWidth + colGap);
      const y = startY + row * (nodeHeight + rowGap);
      const blockingDeps = objective.dependsOn.filter((depId) => {
        const dep = byId.get(depId);
        return dep !== undefined && dep.state !== 'succeeded';
      });
      const node: DagNodeLayout = {
        objective,
        layer,
        row,
        x,
        y,
        width: nodeWidth,
        height: nodeHeight,
        runnable: readySet.has(objective.id),
        blockingDeps,
      };
      nodeMap.set(objective.id, node);
      laidOut.push(node);
    });
  }

  const edges: DagEdgeLayout[] = [];
  for (const node of laidOut) {
    for (const depId of node.objective.dependsOn) {
      const from = nodeMap.get(depId);
      if (!from) continue;
      const x1 = from.x + from.width;
      const y1 = from.y + from.height / 2;
      const x2 = node.x;
      const y2 = node.y + node.height / 2;
      const dx = Math.max(28, (x2 - x1) * 0.5);
      const path = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
      edges.push({
        id: `${from.objective.id}->${node.objective.id}`,
        fromId: from.objective.id,
        toId: node.objective.id,
        path,
        satisfied: from.objective.state === 'succeeded',
      });
    }
  }

  return {
    nodes: laidOut,
    edges,
    width: totalWidth,
    height: Math.max(230, totalHeight),
    layers: maxLayer + 1,
  };
}

export const TOPOLOGY_LABELS: Readonly<Record<TopologyKind, string>> = {
  direct: 'Direct run',
  sequential: 'Step by step',
  plan_execute: 'Plan, then run',
  hierarchical: 'Break into sub-tasks',
  parallel_investigation: 'Check in parallel',
  generate_critique: 'Draft & review',
  research_synthesize: 'Research & summarize',
  counterfactual_rehearsal: 'Test scenarios first',
  specialist_delegation: 'Specialist handoff',
  human_checkpoint: 'Ask human first',
};
