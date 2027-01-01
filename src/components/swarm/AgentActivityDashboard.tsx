import { useMemo, useState } from 'react';
import { Activity, Cpu, PauseCircle, Search, Users, Wrench } from 'lucide-react';
import { useAppStore } from '../../store';
import type { AgentRunStatus, SwarmRunsState } from '../../types/swarm/agent-runs';
import { AgentRunsCard } from './AgentRunsCard';
import styles from './AgentActivityDashboard.module.css';

type StatusFilter = 'all' | 'active' | 'waiting' | 'done' | 'failed';

function matchesFilter(status: AgentRunStatus, filter: StatusFilter): boolean {
  switch (filter) {
    case 'all':
      return true;
    case 'active':
      return status === 'running' || status === 'starting';
    case 'waiting':
      return status === 'waiting' || status === 'queued';
    case 'done':
      return status === 'completed';
    case 'failed':
      return status === 'failed' || status === 'cancelled';
  }
}

function filterRunsState(
  state: SwarmRunsState,
  filter: StatusFilter,
  query: string,
): SwarmRunsState {
  const q = query.trim().toLowerCase();
  if (filter === 'all' && !q) return state;

  const filteredOrder = state.agentOrder.filter((taskId) => {
    const agent = state.agentsByTaskId[taskId];
    if (!agent) return false;
    if (!matchesFilter(agent.status, filter)) return false;
    if (!q) return true;
    return (
      (agent.displayName ?? agent.name).toLowerCase().includes(q) ||
      agent.name.toLowerCase().includes(q) ||
      (agent.role?.toLowerCase().includes(q) ?? false) ||
      agent.taskDescription.toLowerCase().includes(q) ||
      (agent.currentActivity?.toLowerCase().includes(q) ?? false)
    );
  });

  const filteredMap: SwarmRunsState['agentsByTaskId'] = {};
  for (const taskId of filteredOrder) {
    filteredMap[taskId] = state.agentsByTaskId[taskId];
  }

  return {
    ...state,
    agentOrder: filteredOrder,
    agentsByTaskId: filteredMap,
  };
}

export function AgentActivityDashboard(): JSX.Element {
  const agentRuns = useAppStore((s) => s.agentRuns);
  const cost = useAppStore((s) => s.cost);
  const running = useAppStore((s) => s.running);
  const abortSwarmRun = useAppStore((s) => s.abortSwarmRun);

  const [filter, setFilter] = useState<StatusFilter>('all');
  const [search, setSearch] = useState('');

  const metrics = useMemo(() => {
    if (!agentRuns) {
      return {
        spawned: 0,
        active: 0,
        waiting: 0,
        completed: 0,
        failed: 0,
        activeTools: 0,
        totalTokens: 0,
      };
    }

    const agents = Object.values(agentRuns.agentsByTaskId);
    let activeTools = 0;
    for (const agent of agents) {
      for (const tc of agent.toolCalls) {
        if (tc.status === 'running' || tc.status === 'assembling' || tc.status === 'waiting_approval') {
          activeTools += 1;
        }
      }
    }

    const totalTokens = cost?.tokenCounts
      ? (cost.tokenCounts.input ?? 0) + (cost.tokenCounts.output ?? 0)
      : agentRuns.cost
        ? agentRuns.cost.inputTokens + agentRuns.cost.outputTokens
        : 0;

    return {
      spawned: agentRuns.spawnedAgentCount,
      active: agentRuns.runningCount + agentRuns.startingCount,
      waiting: agentRuns.waitingCount + agentRuns.queuedCount,
      completed: agentRuns.completedCount,
      failed: agentRuns.failedCount + agentRuns.cancelledCount,
      activeTools,
      totalTokens,
    };
  }, [agentRuns, cost]);

  const displayedRuns = useMemo(() => {
    if (!agentRuns) return null;
    return filterRunsState(agentRuns, filter, search);
  }, [agentRuns, filter, search]);

  return (
    <div className={styles.dashboard}>
      <section className={styles.telemetryGrid} aria-label="Swarm Telemetry">
        <div className={styles.metricCard}>
          <span className={styles.metricLabel}>
            <Users size={11} aria-hidden="true" />
            Spawned
          </span>
          <span className={styles.metricValue}>{metrics.spawned}</span>
          <span className={styles.metricSub}>
            {metrics.completed} done
          </span>
        </div>

        <div className={styles.metricCard}>
          <span className={styles.metricLabel}>
            <Activity size={11} aria-hidden="true" />
            Running
          </span>
          <span className={styles.metricValue}>{metrics.active}</span>
          <span className={styles.metricSub}>
            {metrics.waiting} waiting
          </span>
        </div>

        <div className={styles.metricCard}>
          <span className={styles.metricLabel}>
            <Wrench size={11} aria-hidden="true" />
            Active Tools
          </span>
          <span className={styles.metricValue}>{metrics.activeTools}</span>
          <span className={styles.metricSub}>Live calls</span>
        </div>

        <div className={styles.metricCard}>
          <span className={styles.metricLabel}>
            <Cpu size={11} aria-hidden="true" />
            Tokens
          </span>
          <span className={styles.metricValue}>
            {metrics.totalTokens >= 1000
              ? `${(metrics.totalTokens / 1000).toFixed(1)}k`
              : metrics.totalTokens}
          </span>
          <span className={styles.metricSub}>Run usage</span>
        </div>
      </section>

      {agentRuns && (
        <section className={styles.controlsBar}>
          <div className={styles.controlsTop}>
            <div className={styles.filterSegment} role="group" aria-label="Filter agents">
              <button
                type="button"
                className={styles.filterBtn}
                data-active={filter === 'all'}
                onClick={() => setFilter('all')}
              >
                All
                <span className={styles.filterCount}>({agentRuns.agentOrder.length})</span>
              </button>
              <button
                type="button"
                className={styles.filterBtn}
                data-active={filter === 'active'}
                onClick={() => setFilter('active')}
              >
                Running
                <span className={styles.filterCount}>({metrics.active})</span>
              </button>
              <button
                type="button"
                className={styles.filterBtn}
                data-active={filter === 'waiting'}
                onClick={() => setFilter('waiting')}
              >
                <PauseCircle size={11} aria-hidden="true" />
                Waiting
                <span className={styles.filterCount}>({metrics.waiting})</span>
              </button>
              <button
                type="button"
                className={styles.filterBtn}
                data-active={filter === 'done'}
                onClick={() => setFilter('done')}
              >
                Done
                <span className={styles.filterCount}>({metrics.completed})</span>
              </button>
              {metrics.failed > 0 && (
                <button
                  type="button"
                  className={styles.filterBtn}
                  data-active={filter === 'failed'}
                  onClick={() => setFilter('failed')}
                >
                  Failed
                  <span className={styles.filterCount}>({metrics.failed})</span>
                </button>
              )}
            </div>

            <div className={styles.searchInputWrapper}>
              <Search size={12} className={styles.searchIcon} aria-hidden="true" />
              <input
                type="text"
                placeholder="Filter by agent, role, or task…"
                className={styles.searchInput}
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                aria-label="Filter agents by keyword"
              />
            </div>
          </div>
        </section>
      )}

      <AgentRunsCard
        state={displayedRuns}
        onCancelRun={running ? abortSwarmRun : undefined}
        defaultExpanded
        compact={false}
      />
    </div>
  );
}
