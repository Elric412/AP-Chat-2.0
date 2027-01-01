/**
 * TaskGraphView — Interactive D3 force-directed communication flow graph
 * combined with DAG node list, live status colors, and per-node result disclosure.
 */
import { useState } from 'react';
import { Loader2, CheckCircle2, GitBranch, Network, ListOrdered } from 'lucide-react';
import { useAppStore } from '../../store';
import type { TaskStatus } from '../../types/swarm/task-graph';
import { SwarmD3Graph } from './SwarmD3Graph';
import styles from './SwarmPanel.module.css';

const STATUS_COLOR: Record<string, string> = {
  pending: 'var(--color-text-3)',
  ready: 'var(--color-info-text)',
  running: 'var(--color-info-text)',
  done: 'var(--color-success-text)',
  failed: 'var(--color-error-text)',
  skipped: 'var(--color-text-3)',
};

export interface TaskGraphViewProps {
  graph?: import('../../types/swarm/task-graph').SerializedGraph | null;
  nodeStatus?: Record<string, TaskStatus>;
  nodeResults?: Record<string, string>;
}

export function TaskGraphView(props: TaskGraphViewProps = {}): JSX.Element {
  const storeGraph = useAppStore((s) => s.graph);
  const storeNodeStatus = useAppStore((s) => s.nodeStatus);
  const storeNodeResults = useAppStore((s) => s.nodeResults);
  const graph = props.graph !== undefined ? props.graph : storeGraph;
  const nodeStatus = props.nodeStatus ?? storeNodeStatus;
  const nodeResults = props.nodeResults ?? storeNodeResults;
  const [viewMode, setViewMode] = useState<'flow' | 'list'>('flow');

  if (!graph || graph.nodes.length === 0) {
    return (
      <div className="flex flex-col gap-3 p-3">
        <SwarmD3Graph />
        <div className={styles.empty}>Interactive Swarm Topology · Ready for dispatch</div>
      </div>
    );
  }

  return (
    <section className={styles.section}>
      <div className="flex items-center justify-between mb-2">
        <h3 className={styles.sectionTitle} style={{ margin: 0 }}>
          <GitBranch size={13} /> {graph.nodes.length} nodes · {graph.edges.length} edges
        </h3>
        <div className="inline-flex items-center p-0.5 rounded-lg bg-[var(--color-surface-2)] border border-[var(--color-border-1)] text-[11px]">
          <button
            type="button"
            onClick={() => setViewMode('flow')}
            className={`inline-flex items-center gap-1 px-2 py-1 rounded-md font-medium transition-colors ${
              viewMode === 'flow'
                ? 'bg-[var(--color-surface-0)] text-[var(--color-text-1)] shadow-sm'
                : 'text-[var(--color-text-3)] hover:text-[var(--color-text-2)]'
            }`}
          >
            <Network size={12} />
            <span>Flow (D3)</span>
          </button>
          <button
            type="button"
            onClick={() => setViewMode('list')}
            className={`inline-flex items-center gap-1 px-2 py-1 rounded-md font-medium transition-colors ${
              viewMode === 'list'
                ? 'bg-[var(--color-surface-0)] text-[var(--color-text-1)] shadow-sm'
                : 'text-[var(--color-text-3)] hover:text-[var(--color-text-2)]'
            }`}
          >
            <ListOrdered size={12} />
            <span>DAG List</span>
          </button>
        </div>
      </div>

      {viewMode === 'flow' ? (
        <div className="flex flex-col gap-2">
          <SwarmD3Graph />
        </div>
      ) : (
        <ul className={styles.nodeList}>
          {graph.nodes.map((n) => {
            const st: TaskStatus = nodeStatus[n.id] ?? n.status;
            return (
              <li
                key={n.id}
                className={styles.node}
                data-status={st}
                style={{ paddingLeft: n.depth > 0 ? `${n.depth * 14}px` : undefined }}
              >
                <span className={styles.dot} style={{ background: STATUS_COLOR[st] }} />
                <div className={styles.nodeBody}>
                  <div className={styles.nodeTitle}>
                    <span>{n.agentName?.displayName ?? n.title}</span>
                    {n.agentName && n.title !== n.agentName.displayName && (
                      <span className={styles.nodeTaskTitle}>{n.title}</span>
                    )}
                    {(n.agentRole || n.contract?.role) && (
                      <span className="ml-1.5 inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-medium tracking-wide bg-blue-500/10 text-blue-600 dark:text-blue-400">
                        {n.agentRole || n.contract?.role}
                      </span>
                    )}
                    {n.depth > 0 && (
                      <span className="ml-1 inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-medium tracking-wide bg-amber-500/10 text-amber-600 dark:text-amber-400">
                        Spawned
                      </span>
                    )}
                    {st === 'running' && <Loader2 size={12} className={styles.spin} />}
                    {st === 'done' && <CheckCircle2 size={12} color={STATUS_COLOR.done} />}
                  </div>
                  <div className={styles.nodeInstruction}>{n.instruction}</div>
                  {n.dependsOn.length > 0 && (
                    <div className={styles.nodeInstruction} style={{ opacity: 0.7 }}>
                      depends on {n.dependsOn.length} task{n.dependsOn.length > 1 ? 's' : ''}
                    </div>
                  )}
                  {nodeResults[n.id] && (
                    <details className={styles.nodeResult}>
                      <summary>Result</summary>
                      <pre>{nodeResults[n.id]}</pre>
                    </details>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
