import { useMemo, useState } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import { factorizedScore } from '../../apni/relationships';
import { useAppStore } from '../../store';
import { getAnimSpeedProfile } from '../../lib/motion';
import type {
  CausalGrade,
  CompetenceRecord,
  SynapticNodeKind,
  SynapticRelationship,
} from '../../apni/types';
import type { ApniObservatoryView } from './apni-types';
import { humanizeToken } from './apni-types';
import { TapButton } from './MotionPrimitives';
import styles from './ApniObservatory.module.css';

interface FieldNode {
  readonly key: string;
  readonly kind: SynapticNodeKind | 'belief';
  readonly id: string;
  readonly label: string;
  readonly lane: number;
  readonly x: number;
  readonly y: number;
  readonly degree: number;
}

interface FieldEdge {
  readonly id: string;
  readonly fromKey: string;
  readonly toKey: string;
  readonly relationship: SynapticRelationship;
}

const LANE_TITLES = [
  'Tasks & Context',
  'Models & Profiles',
  'Tools & Skills',
  'Strategies & Results',
] as const;

const CONCEPTUAL_LANES: readonly {
  readonly title: string;
  readonly items: readonly { readonly label: string; readonly role: string }[];
}[] = [
  {
    title: 'Tasks & Context',
    items: [
      { label: 'Task type', role: 'What you are doing' },
      { label: 'Project', role: 'Workspace scope' },
    ],
  },
  {
    title: 'Models & Profiles',
    items: [
      { label: 'Model', role: 'Chosen AI model' },
      { label: 'Profile', role: 'Working style preset' },
    ],
  },
  {
    title: 'Tools & Skills',
    items: [
      { label: 'Skill', role: 'Domain guidance' },
      { label: 'Tool', role: 'Actions available' },
    ],
  },
  {
    title: 'Strategies & Results',
    items: [
      { label: 'Strategy', role: 'Execution plan' },
      { label: 'Verification', role: 'Quality checks' },
    ],
  },
];

function laneForKind(kind: SynapticNodeKind): number {
  switch (kind) {
    case 'user':
    case 'preference':
    case 'project':
    case 'task':
      return 0;
    case 'model':
    case 'profile':
      return 1;
    case 'skill':
    case 'tool':
      return 2;
    case 'strategy':
    case 'verification':
    case 'recipe':
    case 'outcome':
      return 3;
  }
}

function causalColor(causal: CausalGrade, status: SynapticRelationship['status']): string {
  if (status === 'retracted' || status === 'superseded') return 'var(--color-text-3)';
  if (status === 'disputed') return 'var(--color-error)';
  if (causal === 'verified') return 'var(--color-success)';
  if (causal === 'controlled') return 'var(--color-brand)';
  return 'var(--color-warning)';
}

function causalPlainLabel(causal: CausalGrade): string {
  switch (causal) {
    case 'verified':
      return 'proven';
    case 'controlled':
      return 'tested';
    case 'association':
      return 'early match (≤50% cap)';
  }
}

export function IntelligenceFieldViz({ view }: { readonly view: ApniObservatoryView }): JSX.Element {
  const [statusFilter, setStatusFilter] = useState<'all' | 'active' | 'disputed'>('all');
  const [causalFilter, setCausalFilter] = useState<'all' | CausalGrade>('all');
  const [selectedNodeKey, setSelectedNodeKey] = useState<string | null>(null);
  const [hoveredNodeKey, setHoveredNodeKey] = useState<string | null>(null);
  const reduced = Boolean(useReducedMotion());
  const animSpeed = useAppStore((s) => s.animSpeed);
  const profile = useMemo(() => getAnimSpeedProfile(animSpeed), [animSpeed]);
  const isInstant = reduced || animSpeed === 'instant';

  const filteredRelationships = useMemo(() => {
    return view.relationships
      .filter((rel) => {
        if (statusFilter === 'active' && rel.status !== 'active') return false;
        if (statusFilter === 'disputed' && rel.status !== 'disputed') return false;
        if (causalFilter !== 'all' && rel.causal !== causalFilter) return false;
        return true;
      })
      .slice(0, 64);
  }, [view.relationships, statusFilter, causalFilter]);

  const { nodes, edges, height } = useMemo(() => {
    const nodeMap = new Map<string, { kind: SynapticNodeKind; id: string; label: string; degree: number }>();
    const edgeList: FieldEdge[] = [];

    for (const rel of filteredRelationships) {
      const fromKey = `${rel.from.kind}:${rel.from.id}`;
      const toKey = `${rel.to.kind}:${rel.to.id}`;
      const fromEntry = nodeMap.get(fromKey) ?? {
        kind: rel.from.kind,
        id: rel.from.id,
        label: rel.from.label || rel.from.id,
        degree: 0,
      };
      fromEntry.degree += 1;
      nodeMap.set(fromKey, fromEntry);

      const toEntry = nodeMap.get(toKey) ?? {
        kind: rel.to.kind,
        id: rel.to.id,
        label: rel.to.label || rel.to.id,
        degree: 0,
      };
      toEntry.degree += 1;
      nodeMap.set(toKey, toEntry);

      edgeList.push({ id: rel.id, fromKey, toKey, relationship: rel });
    }

    const lanes: [string, { kind: SynapticNodeKind; id: string; label: string; degree: number }][][] = [
      [],
      [],
      [],
      [],
    ];
    for (const entry of nodeMap.entries()) {
      lanes[laneForKind(entry[1].kind)].push(entry);
    }

    const maxPerLane = Math.max(1, ...lanes.map((lane) => lane.length));
    const canvasHeight = Math.max(340, 88 + maxPerLane * 58);
    const laneX = [132, 384, 636, 888];

    const positioned: FieldNode[] = [];
    lanes.forEach((lane, laneIdx) => {
      lane.sort((a, b) => b[1].degree - a[1].degree || a[0].localeCompare(b[0]));
      const step = (canvasHeight - 92) / Math.max(1, lane.length);
      lane.forEach(([key, meta], rowIdx) => {
        positioned.push({
          key,
          kind: meta.kind,
          id: meta.id,
          label: meta.label,
          lane: laneIdx,
          x: laneX[laneIdx],
          y: 66 + step * (rowIdx + 0.5),
          degree: meta.degree,
        });
      });
    });

    return { nodes: positioned, edges: edgeList, height: canvasHeight };
  }, [filteredRelationships]);

  const nodeByKey = useMemo(() => {
    const map = new Map<string, FieldNode>();
    for (const node of nodes) map.set(node.key, node);
    return map;
  }, [nodes]);

  const focusKey = hoveredNodeKey ?? selectedNodeKey;
  const connectedKeys = useMemo(() => {
    if (!focusKey) return null;
    const set = new Set<string>([focusKey]);
    for (const edge of edges) {
      if (edge.fromKey === focusKey) set.add(edge.toKey);
      if (edge.toKey === focusKey) set.add(edge.fromKey);
    }
    return set;
  }, [focusKey, edges]);

  const activeNode = selectedNodeKey ? nodeByKey.get(selectedNodeKey) ?? null : nodes[0] ?? null;

  const activeNodeRelations = useMemo(() => {
    if (!activeNode) return [];
    return filteredRelationships.filter(
      (rel) =>
        `${rel.from.kind}:${rel.from.id}` === activeNode.key ||
        `${rel.to.kind}:${rel.to.id}` === activeNode.key,
    );
  }, [activeNode, filteredRelationships]);

  const activeNodeCompetence: readonly CompetenceRecord[] = useMemo(() => {
    if (!activeNode) return [];
    return view.competence.filter(
      (cell) => cell.componentKind === activeNode.kind && cell.componentId === activeNode.id,
    );
  }, [activeNode, view.competence]);

  const sampleTask = useMemo(() => {
    const taskNode = nodes.find((node) => node.kind === 'task');
    return taskNode ? (taskNode.id as Parameters<typeof factorizedScore>[1]) : 'general';
  }, [nodes]);

  const factorized = useMemo(
    () => factorizedScore(view.relationships, sampleTask, null),
    [view.relationships, sampleTask],
  );

  if (view.relationships.length === 0) {
    return (
      <div className={styles.vizCanvasWrap}>
        <div className={styles.vizToolbar}>
          <div>
            <h2 className={styles.sectionTitle}>Learned Connections</h2>
            <p className={styles.sectionDesc}>
              No connections recorded yet. Once you complete a few chats, this map shows which models, tools, and strategies work best together.
            </p>
          </div>
          <span className={styles.monoTag}>0 connections · preview</span>
        </div>

        <div className="p-4 space-y-4">
          <div className={styles.lanePreviewGrid} role="region" aria-label="Conceptual preview of the four connection lanes">
            {CONCEPTUAL_LANES.map((lane) => (
              <div key={lane.title} className={styles.lanePreviewCol}>
                <span className={styles.lanePreviewTitle}>{lane.title}</span>
                {lane.items.map((item) => (
                  <div key={item.label} className={styles.lanePreviewNode}>
                    <span className="font-medium text-[var(--color-text-1)]">{item.label}</span>
                    <span className="text-[11px] text-[var(--color-text-3)]">{item.role}</span>
                  </div>
                ))}
              </div>
            ))}
          </div>

          <div className="space-y-1 text-xs leading-relaxed text-[var(--color-text-2)]">
            <p>
              APNI-X tracks links across these four groups — for example, whether a specific model and quality check reliably improve coding tasks.
            </p>
            <p className="text-[11px] text-[var(--color-text-3)]">
              Guardrail: early coincidences cap at 50% confidence until verified or controlled outcomes confirm cause and effect.
            </p>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className={styles.vizCanvasWrap}>
      <div className={styles.vizToolbar}>
        <div className="flex flex-wrap items-center gap-2">
          <div className={styles.filterGroup} role="group" aria-label="Filter by status">
            {(['all', 'active', 'disputed'] as const).map((status) => (
              <button
                key={status}
                type="button"
                aria-pressed={statusFilter === status}
                className={styles.filterBtn}
                onClick={() => setStatusFilter(status)}
              >
                {status === 'all' ? 'All statuses' : status === 'disputed' ? 'needs review' : status}
              </button>
            ))}
          </div>
          <span className="text-[var(--color-border-2)]" aria-hidden="true">|</span>
          <div className={styles.filterGroup} role="group" aria-label="Filter by proof level">
            {(['all', 'verified', 'controlled', 'association'] as const).map((grade) => (
              <button
                key={grade}
                type="button"
                aria-pressed={causalFilter === grade}
                className={styles.filterBtn}
                onClick={() => setCausalFilter(grade)}
              >
                {grade === 'all' ? 'All proof levels' : causalPlainLabel(grade)}
              </button>
            ))}
          </div>
        </div>

        <div className={styles.inlineMeta}>
          <span className={styles.toneSuccess}>solid · proven</span>
          <span>·</span>
          <span className={styles.toneBrand}>solid · tested</span>
          <span>·</span>
          <span className={styles.toneWarning}>dashed · early match (≤50%)</span>
        </div>
      </div>

      <div className={styles.graphLayout}>
        <div className="p-4 min-w-0">
          {nodes.length === 0 ? (
            <div className={styles.emptyState}>
              <p className={styles.emptyTitle}>No matching connections in this filter</p>
              <p className={styles.emptyBody}>
                {view.relationships.length} connection(s) exist, but none match the selected status and proof filters.
              </p>
            </div>
          ) : (
            <>
              <div className={`${styles.vizDesktop} overflow-x-auto`}>
                <svg
                  viewBox={`0 0 1020 ${height}`}
                  className="w-full min-w-[640px] h-auto"
                  role="img"
                  aria-label={`Connection map showing ${nodes.length} items and ${edges.length} relationships`}
                >
                  {LANE_TITLES.map((title, i) => {
                    const x = 132 + i * 252;
                    return (
                      <g key={title}>
                        <text
                          x={x}
                          y="26"
                          textAnchor="middle"
                          fill="var(--color-text-2)"
                          fontSize="10.5"
                          fontFamily="var(--font-sans)"
                          fontWeight="600"
                        >
                          {title}
                        </text>
                        <line
                          x1={x}
                          y1="38"
                          x2={x}
                          y2={height - 14}
                          stroke="var(--color-border-1)"
                          strokeOpacity="0.75"
                        />
                      </g>
                    );
                  })}

                  {edges.map((edge) => {
                    const from = nodeByKey.get(edge.fromKey);
                    const to = nodeByKey.get(edge.toKey);
                    if (!from || !to) return null;
                    const highlighted =
                      !focusKey ||
                      edge.fromKey === focusKey ||
                      edge.toKey === focusKey;
                    const dx = (to.x - from.x) * 0.45;
                    const pathD =
                      from.lane === to.lane
                        ? `M ${from.x + 76} ${from.y} C ${from.x + 148} ${from.y}, ${to.x + 148} ${to.y}, ${to.x + 76} ${to.y}`
                        : `M ${from.x} ${from.y} C ${from.x + dx} ${from.y}, ${to.x - dx} ${to.y}, ${to.x} ${to.y}`;
                    const stroke = causalColor(edge.relationship.causal, edge.relationship.status);
                    const isAssoc = edge.relationship.causal === 'association';

                    return (
                      <path
                        key={edge.id}
                        d={pathD}
                        fill="none"
                        stroke={stroke}
                        strokeWidth={highlighted && focusKey ? 1.8 + edge.relationship.strength * 1.4 : 1.1 + edge.relationship.strength}
                        strokeDasharray={
                          edge.relationship.status === 'disputed'
                            ? '2 3'
                            : isAssoc
                              ? '5 4'
                              : undefined
                        }
                        opacity={highlighted ? 0.85 : 0.14}
                        className={styles.svgEdge}
                      />
                    );
                  })}

                  {nodes.map((node) => {
                    const selected = activeNode?.key === node.key;
                    const dimmed = connectedKeys !== null && !connectedKeys.has(node.key);
                    const truncLabel =
                      node.label.length > 18 ? `${node.label.slice(0, 17)}…` : node.label;

                    return (
                      <g
                        key={node.key}
                        role="button"
                        tabIndex={0}
                        aria-pressed={selected}
                        aria-label={`${node.kind} ${node.label}, ${node.degree} connection(s)`}
                        className={styles.svgNodeGroup}
                        opacity={dimmed ? 0.25 : 1}
                        onMouseEnter={() => setHoveredNodeKey(node.key)}
                        onMouseLeave={() => setHoveredNodeKey(null)}
                        onClick={() => setSelectedNodeKey(node.key)}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter' || event.key === ' ') {
                            event.preventDefault();
                            setSelectedNodeKey(node.key);
                          }
                        }}
                      >
                        <rect
                          className={styles.svgNodeRect}
                          x={node.x - 82}
                          y={node.y - 21}
                          width="164"
                          height="42"
                          rx="8"
                          fill={selected ? 'var(--color-surface-3)' : 'var(--color-surface-2)'}
                          stroke={selected ? 'var(--color-brand)' : 'var(--color-border-2)'}
                          strokeWidth={selected ? 1.6 : 1}
                        />
                        <text
                          x={node.x - 70}
                          y={node.y - 4}
                          fill="var(--color-text-3)"
                          fontSize="9.5"
                          fontFamily="var(--font-mono)"
                        >
                          {node.kind} · {node.degree} links
                        </text>
                        <text
                          x={node.x - 70}
                          y={node.y + 12}
                          fill="var(--color-text-1)"
                          fontSize="11.5"
                          fontWeight="500"
                          fontFamily="var(--font-sans)"
                        >
                          {truncLabel}
                        </text>
                      </g>
                    );
                  })}
                </svg>
              </div>

              <div className={styles.vizMobile}>
                <div className={styles.mobileFlow}>
                  {nodes.map((node) => {
                    const selected = activeNode?.key === node.key;
                    return (
                      <button
                        key={node.key}
                        type="button"
                        aria-pressed={selected}
                        className={styles.mobileStageCard}
                        onClick={() => setSelectedNodeKey(node.key)}
                      >
                        <div className="min-w-0">
                          <span className="font-mono text-[11px] text-[var(--color-text-3)]">
                            {node.kind}
                          </span>
                          <p className="text-sm font-medium text-[var(--color-text-1)] break-words">
                            {node.label}
                          </p>
                        </div>
                        <span className="shrink-0 font-mono text-xs text-[var(--color-text-2)] tabular-nums">
                          {node.degree} links
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            </>
          )}
        </div>

        <aside className={styles.graphInspector}>
          <AnimatePresence mode="wait" initial={false}>
            <motion.div
              key={activeNode?.key ?? 'empty'}
              initial={isInstant ? false : { opacity: 0, y: 4 }}
              animate={{ opacity: 1, y: 0 }}
              exit={
                isInstant
                  ? { opacity: 0, transition: { duration: 0 } }
                  : {
                      opacity: 0,
                      y: -2,
                      transition: {
                        duration: Math.max(0.08, profile.exitMs / 1000 * 0.8),
                        ease: profile.easeOut,
                      },
                    }
              }
              transition={{
                duration: isInstant ? 0 : Math.max(0.12, profile.enterMs / 1000 * 0.85),
                ease: profile.easeOut,
              }}
            >
              {activeNode ? (
                <div className="flex flex-col gap-4">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <span className={styles.monoTag}>{activeNode.kind}</span>
                      <h3 className="mt-0.5 text-sm font-semibold text-[var(--color-text-1)] break-all">
                        {activeNode.label}
                      </h3>
                    </div>
                    {selectedNodeKey && (
                      <TapButton
                        type="button"
                        variant="ghost"
                        onClick={() => setSelectedNodeKey(null)}
                      >
                        Reset
                      </TapButton>
                    )}
                  </div>

                  {activeNodeCompetence.length > 0 && (
                    <div className="border-t border-[var(--color-border-1)] pt-3">
                      <p className="text-xs font-medium text-[var(--color-text-2)]">
                        Performance records ({activeNodeCompetence.length})
                      </p>
                      <ul className="mt-1.5 space-y-1 text-xs">
                        {activeNodeCompetence.slice(0, 4).map((cell) => (
                          <li key={cell.id} className="flex items-center justify-between gap-2 text-[var(--color-text-2)]">
                            <span>{humanizeToken(cell.conditions.taskType)}</span>
                            <span className="font-mono tabular-nums">
                              {cell.verifiedSuccesses}/{cell.observations} verified
                            </span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}

                  <div className="border-t border-[var(--color-border-1)] pt-3">
                    <p className="text-xs font-medium text-[var(--color-text-2)]">
                      Connected patterns ({activeNodeRelations.length})
                    </p>
                    <ul className="mt-2 divide-y divide-[var(--color-border-1)]">
                      {activeNodeRelations.slice(0, 8).map((rel) => (
                        <li key={rel.id} className="py-2.5 first:pt-0 last:pb-0 text-xs">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="text-[11px] font-medium text-[var(--color-brand-text)]">
                              {humanizeToken(rel.type).toLowerCase()}
                            </span>
                            <span className={styles.monoTag}>
                              {causalPlainLabel(rel.causal)} · {rel.status}
                            </span>
                          </div>
                          <p className="mt-1 font-mono text-[11px] text-[var(--color-text-1)] break-all">
                            {rel.from.kind}:{rel.from.id} → {rel.to.kind}:{rel.to.id}
                          </p>
                          <p className="mt-1 text-[11px] text-[var(--color-text-2)] tabular-nums">
                            strength {Math.round(rel.strength * 100)}% · confidence {Math.round(rel.confidence * 100)}% · {rel.successes}✓ {rel.failures}✗
                          </p>
                        </li>
                      ))}
                    </ul>
                  </div>

                  <div className="border-t border-[var(--color-border-1)] pt-3 text-xs">
                    <p className="font-medium text-[var(--color-text-2)]">
                      Combined score ({humanizeToken(sampleTask)})
                    </p>
                    <p className="mt-1 font-mono text-[11px] text-[var(--color-text-1)] tabular-nums">
                      total {factorized.total.toFixed(2)} · item {factorized.componentEffect.toFixed(2)} · context {factorized.contextEffect.toFixed(2)} · pair {factorized.interaction.toFixed(2)}
                    </p>
                    <p className="mt-1 text-[11px] text-[var(--color-text-3)]">{factorized.note}</p>
                  </div>
                </div>
              ) : (
                <p className="text-xs text-[var(--color-text-2)]">
                  Select any item to inspect what it works well with.
                </p>
              )}
            </motion.div>
          </AnimatePresence>
        </aside>
      </div>
    </div>
  );
}
