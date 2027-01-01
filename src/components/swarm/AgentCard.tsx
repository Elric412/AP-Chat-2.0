/**
 * AgentCard / AgentListView — per-agent status, role, skill badge, depth indent,
 * and live token count. Agents are derived from the graph nodes that have been
 * assigned an agent id, joined with the live agentStatus + cost.perAgent maps.
 */
import { Bot } from 'lucide-react';
import { useAppStore } from '../../store';
import { ThinkingOrb } from '../orb';
import type { OrbState } from '../orb';
import type { AgentStatus } from '../../types/swarm/agent';
import styles from './SwarmPanel.module.css';

/** Map a live agent status to the orb animation that reads truest for it. */
function agentOrbState(status: AgentStatus | 'idle'): OrbState {
  switch (status) {
    case 'calling_tool':
      return 'working';
    case 'awaiting_child':
      return 'connecting';
    case 'thinking':
      return 'solving';
    case 'idle':
      return 'breathing';
    default:
      return 'working';
  }
}

interface DerivedAgent {
  agentId: string;
  displayName: string;
  title: string;
  role: string;
  depth: number;
  status: AgentStatus | 'idle';
  tokens: number;
}

export interface AgentListViewProps {
  graph?: import('../../types/swarm/task-graph').SerializedGraph | null;
  agentStatus?: Record<string, AgentStatus>;
  nodeStatus?: Record<string, import('../../types/swarm/task-graph').TaskStatus>;
  cost?: import('../../types/swarm/run').CostRollup | null;
}

export function AgentListView(props: AgentListViewProps = {}): JSX.Element {
  const storeGraph = useAppStore((s) => s.graph);
  const storeAgentStatus = useAppStore((s) => s.agentStatus);
  const storeNodeStatus = useAppStore((s) => s.nodeStatus);
  const storeCost = useAppStore((s) => s.cost);
  const graph = props.graph !== undefined ? props.graph : storeGraph;
  const agentStatus = props.agentStatus ?? storeAgentStatus;
  const nodeStatus = props.nodeStatus ?? storeNodeStatus;
  const cost = props.cost !== undefined ? props.cost : storeCost;

  const agents: DerivedAgent[] = (graph?.nodes ?? []).map((n) => {
    const agentId = n.assignedAgentId ?? n.id;
    const perAgent = cost?.perAgent ? cost.perAgent[agentId] : undefined;
    const tokens = perAgent ? (perAgent.input ?? 0) + (perAgent.output ?? 0) : 0;
    const rawNodeSt = nodeStatus[n.id] ?? n.status;
    const fallbackStatus: AgentStatus | 'idle' =
      rawNodeSt === 'done' ? 'done'
      : rawNodeSt === 'running' ? 'thinking'
      : rawNodeSt === 'failed' ? 'failed'
      : 'idle';
    const status = (n.assignedAgentId && agentStatus[n.assignedAgentId]) ? agentStatus[n.assignedAgentId] : fallbackStatus;

    return {
      agentId,
      displayName: n.agentName?.displayName ?? n.title,
      title: n.title,
      role: n.agentRole ? `${n.agentRole}${n.depth > 0 ? ` (Spawned d${n.depth})` : ''}` : (n.depth === 0 ? 'Root specialist' : `Spawned · depth ${n.depth}`),
      depth: n.depth,
      status,
      tokens,
    };
  });

  if (agents.length === 0) {
    return <div className={styles.empty}>No agents dispatched yet.</div>;
  }

  return (
    <ul className={styles.agentList}>
      {agents.map((a) => (
        <AgentCard key={a.agentId} agent={a} />
      ))}
    </ul>
  );
}

function AgentCard({ agent }: { agent: DerivedAgent }): JSX.Element {
  const active = agent.status === 'thinking' || agent.status === 'calling_tool' || agent.status === 'awaiting_child';
  return (
    <li className={styles.agentCard} style={{ marginLeft: agent.depth > 0 ? `${agent.depth * 12}px` : undefined }}>
      <div className={styles.agentTop}>
        {agent.depth > 0 && <span className={styles.depthIndent} />}
        <Bot size={15} className={styles.agentIcon} aria-hidden="true" />
        <div className={styles.agentName}>{agent.displayName}</div>
        {active && (
          <span className={styles.agentOrb} aria-hidden="true">
            <ThinkingOrb state={agentOrbState(agent.status)} size={20} theme="auto" />
          </span>
        )}
      </div>
      <div className={styles.agentRole}>
        {agent.role}
        {agent.title !== agent.displayName ? ` · ${agent.title}` : ''}
      </div>
      <div className={styles.agentBadges}>
        <span className={`${styles.badge} ${styles.statusBadge}`} data-status={agent.status}>
          {active && <span className={styles.statusPulse} aria-hidden="true" />}
          {agent.status.replace('_', ' ')}
        </span>
        {agent.tokens > 0 && <span className={styles.badge}>{agent.tokens.toLocaleString()} tok</span>}
      </div>
    </li>
  );
}
