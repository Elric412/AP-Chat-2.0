import { useMemo, useRef, useState } from 'react';
import { Crosshair, Maximize2, ZoomIn, ZoomOut } from 'lucide-react';
import type { Mission } from '../../intelligence-os/types';
import {
  computeObjectiveDag,
  objectiveStateMeta,
  type DagNodeLayout,
} from './types';
import { StatusIndicatorDot, TapButton, toneClass } from './MotionPrimitives';
import styles from './IntelligenceCommand.module.css';

interface ObjectiveDagCanvasProps {
  readonly mission: Mission;
  readonly readyObjectiveIds: readonly string[];
  readonly selectedObjectiveId: string | null;
  readonly onSelectObjective: (objectiveId: string) => void;
}

function truncateLabel(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars - 1)}…`;
}

function nodeBoxStateClass(node: DagNodeLayout, selected: boolean): string {
  const parts = [styles.dagNodeBox];
  if (node.objective.state === 'succeeded') parts.push(styles.dagNodeBoxSucceeded);
  else if (node.objective.state === 'running') parts.push(styles.dagNodeBoxRunning);
  else if (node.objective.state === 'blocked') parts.push(styles.dagNodeBoxBlocked);
  else if (node.objective.state === 'failed') parts.push(styles.dagNodeBoxFailed);
  if (selected) parts.push(styles.dagNodeBoxSelected);
  return parts.join(' ');
}

export function ObjectiveDagCanvas({
  mission,
  readyObjectiveIds,
  selectedObjectiveId,
  onSelectObjective,
}: ObjectiveDagCanvasProps): JSX.Element {
  const layout = useMemo(
    () => computeObjectiveDag(mission, readyObjectiveIds),
    [mission, readyObjectiveIds],
  );
  const canvasRef = useRef<HTMLDivElement>(null);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [isDragging, setIsDragging] = useState(false);
  const dragRef = useRef<{
    active: boolean;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
  } | null>(null);

  const stageGroups = useMemo(() => {
    const groups = new Map<number, DagNodeLayout[]>();
    for (const node of layout.nodes) {
      const bucket = groups.get(node.layer) ?? [];
      bucket.push(node);
      groups.set(node.layer, bucket);
    }
    return Array.from(groups.entries()).sort((a, b) => a[0] - b[0]);
  }, [layout.nodes]);

  const focusNode = (objectiveId: string | null): void => {
    const node = layout.nodes.find((n) => n.objective.id === objectiveId);
    const canvas = canvasRef.current;
    if (!node || !canvas) {
      setZoom(1);
      setPan({ x: 0, y: 0 });
      return;
    }
    const targetZoom = 1.05;
    const rect = canvas.getBoundingClientRect();
    const viewW = rect.width || 640;
    const viewH = rect.height || 300;
    const cx = node.x + node.width / 2;
    const cy = node.y + node.height / 2;
    setZoom(targetZoom);
    setPan({
      x: Math.round(viewW / 2 - cx * targetZoom),
      y: Math.round(viewH / 2 - cy * targetZoom),
    });
  };

  const nodeTitleById = useMemo(
    () => new Map(mission.objectives.map((obj) => [obj.id, obj.title])),
    [mission.objectives],
  );

  if (layout.nodes.length === 0) {
    return (
      <div className={styles.emptyState}>
        <p className={styles.emptyTitle}>No objectives in this mission</p>
        <p className={styles.emptyBody}>
          Use Replan to define at least one objective with acceptance criteria.
        </p>
      </div>
    );
  }

  return (
    <div className={styles.graphViewportWrap}>
      <div className={styles.dagDesktop}>
        <div className={styles.graphToolbar}>
          <div className="flex flex-wrap items-center gap-3 text-xs text-[var(--color-text-2)]">
            <span className="font-medium text-[var(--color-text-1)]">
              Step flow
            </span>
            <span className={styles.mono}>
              {layout.nodes.length} step(s) · {layout.layers} stage(s)
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <TapButton
              type="button"
              size="small"
              aria-label="Zoom out graph"
              onClick={() => setZoom((z) => Math.max(0.55, Number((z - 0.15).toFixed(2))))}
            >
              <ZoomOut size={12} aria-hidden="true" />
            </TapButton>
            <span className={`${styles.mono} px-1.5 text-[var(--color-text-2)]`}>
              {Math.round(zoom * 100)}%
            </span>
            <TapButton
              type="button"
              size="small"
              aria-label="Zoom in graph"
              onClick={() => setZoom((z) => Math.min(1.65, Number((z + 0.15).toFixed(2))))}
            >
              <ZoomIn size={12} aria-hidden="true" />
            </TapButton>
            <TapButton
              type="button"
              size="small"
              onClick={() => {
                setZoom(1);
                setPan({ x: 0, y: 0 });
              }}
            >
              <Maximize2 size={12} aria-hidden="true" />
              <span>Fit</span>
            </TapButton>
            {selectedObjectiveId && (
              <TapButton
                type="button"
                size="small"
                onClick={() => focusNode(selectedObjectiveId)}
              >
                <Crosshair size={12} aria-hidden="true" />
                <span>Focus</span>
              </TapButton>
            )}
          </div>
        </div>

        <div
          ref={canvasRef}
          className={styles.graphCanvas}
          data-dragging={isDragging ? 'true' : 'false'}
          style={{ height: `${Math.min(460, Math.max(280, layout.height + 24))}px` }}
          onPointerDown={(event) => {
            if (event.button !== 0) return;
            try {
              event.currentTarget.setPointerCapture(event.pointerId);
            } catch {
              // Synthetic pointer events in tests may not support capture.
            }
            setIsDragging(true);
            dragRef.current = {
              active: true,
              startX: event.clientX,
              startY: event.clientY,
              originX: pan.x,
              originY: pan.y,
            };
          }}
          onPointerMove={(event) => {
            const drag = dragRef.current;
            if (!drag?.active) return;
            setPan({
              x: drag.originX + (event.clientX - drag.startX),
              y: drag.originY + (event.clientY - drag.startY),
            });
          }}
          onPointerUp={(event) => {
            try {
              event.currentTarget.releasePointerCapture(event.pointerId);
            } catch {
              // Ignore if capture was never active.
            }
            setIsDragging(false);
            if (dragRef.current) dragRef.current.active = false;
          }}
          onPointerCancel={() => {
            setIsDragging(false);
            if (dragRef.current) dragRef.current.active = false;
          }}
          onPointerLeave={() => {
            if (!dragRef.current?.active) return;
            setIsDragging(false);
            dragRef.current.active = false;
          }}
        >
          <svg
            role="img"
            aria-label={`Objective dependency graph for ${mission.title}`}
            width="100%"
            height="100%"
            viewBox={`0 0 ${layout.width} ${layout.height}`}
            preserveAspectRatio="xMinYMid meet"
          >
            <g
              className={styles.dagViewportGroup}
              data-dragging={isDragging ? 'true' : 'false'}
              style={{ transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})` }}
            >
              {stageGroups.map(([layer, nodes]) => {
                const first = nodes[0];
                if (!first) return null;
                return (
                  <text
                    key={`stage-hdr-${layer}`}
                    x={first.x}
                    y={16}
                    fontSize={10}
                    fontFamily="var(--font-mono)"
                    fill="var(--color-text-3)"
                  >
                    {`STAGE ${layer + 1}`}
                  </text>
                );
              })}

              {layout.edges.map((edge) => {
                const touchesSelected =
                  selectedObjectiveId !== null &&
                  (edge.fromId === selectedObjectiveId || edge.toId === selectedObjectiveId);
                const edgeClass = [
                  styles.dagEdge,
                  edge.satisfied ? styles.dagEdgeSatisfied : '',
                  touchesSelected ? styles.dagEdgeHighlight : '',
                ]
                  .filter(Boolean)
                  .join(' ');
                return <path key={edge.id} d={edge.path} className={edgeClass} />;
              })}

              {layout.nodes.map((node) => {
                const meta = objectiveStateMeta(node.objective.state);
                const isSelected = selectedObjectiveId === node.objective.id;
                const dotColor =
                  meta.tone === 'success'
                    ? 'var(--color-success)'
                    : meta.tone === 'error'
                      ? 'var(--color-error)'
                      : meta.tone === 'warning'
                        ? 'var(--color-warning)'
                        : meta.tone === 'brand'
                          ? 'var(--color-brand)'
                          : 'var(--color-text-3)';

                return (
                  <g
                    key={node.objective.id}
                    className={styles.dagNode}
                    role="button"
                    tabIndex={0}
                    aria-pressed={isSelected}
                    aria-label={`${node.objective.title} (${meta.label})`}
                    onPointerDown={(event) => event.stopPropagation()}
                    onClick={() => onSelectObjective(node.objective.id)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        onSelectObjective(node.objective.id);
                      }
                    }}
                  >
                    <rect
                      x={node.x}
                      y={node.y}
                      width={node.width}
                      height={node.height}
                      rx={10}
                      className={nodeBoxStateClass(node, isSelected)}
                    />

                    <circle cx={node.x + 16} cy={node.y + 20} r={4} fill={dotColor} />

                    <text
                      x={node.x + 28}
                      y={node.y + 24}
                      fontSize={11}
                      fontWeight={600}
                      fontFamily="var(--font-sans)"
                      fill={dotColor}
                    >
                      {node.runnable && node.objective.state === 'pending' ? 'Ready' : meta.label}
                    </text>

                    <text
                      x={node.x + node.width - 12}
                      y={node.y + 24}
                      textAnchor="end"
                      fontSize={10}
                      fontFamily="var(--font-mono)"
                      fill="var(--color-text-3)"
                    >
                      {`${node.objective.attempts}/${node.objective.maxAttempts}`}
                    </text>

                    <text
                      x={node.x + 14}
                      y={node.y + 46}
                      fontSize={12.5}
                      fontWeight={500}
                      fontFamily="var(--font-sans)"
                      fill="var(--color-text-1)"
                    >
                      {truncateLabel(node.objective.title, 26)}
                    </text>

                    <text
                      x={node.x + 14}
                      y={node.y + 68}
                      fontSize={10.5}
                      fontFamily="var(--font-mono)"
                      fill="var(--color-text-3)"
                    >
                      {node.blockingDeps.length > 0
                        ? `waiting on ${node.blockingDeps.length} step(s)`
                        : `proof: ${node.objective.minimumEvidence}`}
                    </text>
                  </g>
                );
              })}
            </g>
          </svg>
        </div>
      </div>

      {/* Narrow/mobile structured stage fallback instead of shrinking SVG coordinates */}
      <div className={styles.dagMobile}>
        <div className={styles.graphToolbar}>
          <span className="text-xs font-medium text-[var(--color-text-1)]">
            Stages ({layout.layers})
          </span>
          <span className={styles.mono}>{layout.nodes.length} step(s)</span>
        </div>
        <div className="p-3 flex flex-col gap-3">
          {stageGroups.map(([layer, nodes]) => (
            <div key={`mobile-stage-${layer}`} className="flex flex-col gap-1.5">
              <span className={`${styles.mono} text-[var(--color-text-3)]`}>
                STAGE {layer + 1}
              </span>
              <div className="flex flex-col gap-1.5">
                {nodes.map((node) => {
                  const meta = objectiveStateMeta(node.objective.state);
                  const isSelected = selectedObjectiveId === node.objective.id;
                  return (
                    <button
                      key={node.objective.id}
                      type="button"
                      className={styles.rowButton}
                      data-selected={isSelected ? 'true' : 'false'}
                      onClick={() => onSelectObjective(node.objective.id)}
                    >
                      <div className="flex items-center justify-between gap-2 w-full">
                        <span className="flex items-center gap-2 text-xs font-medium text-[var(--color-text-1)] truncate">
                          <StatusIndicatorDot tone={meta.tone} pulse={meta.pulse} />
                          <span className="truncate">{node.objective.title}</span>
                        </span>
                        <span className={`text-xs ${toneClass(meta.tone)}`}>{meta.label}</span>
                      </div>
                      <div className="flex flex-wrap gap-2 text-xs text-[var(--color-text-3)]">
                        <span className={styles.mono}>proof:{node.objective.minimumEvidence}</span>
                        {node.objective.dependsOn.length > 0 && (
                          <span className="truncate">
                            after:{' '}
                            {node.objective.dependsOn
                              .map((id) => nodeTitleById.get(id) ?? id)
                              .join(', ')}
                          </span>
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
