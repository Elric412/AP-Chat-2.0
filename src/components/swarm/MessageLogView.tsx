/**
 * MessageLogView — append-only comms timeline of AgentMessages
 * (from → to, type, timestamp, and a short payload detail).
 */
import { useAppStore } from '../../store';
import type { AgentMessage, Endpoint, MessagePayload } from '../../types/swarm/messages';
import styles from './SwarmPanel.module.css';

function endpointLabel(e: Endpoint, resolveAgentName: (agentId: string) => string | undefined): string {
  switch (e.kind) {
    case 'orchestrator': return 'orch';
    case 'blackboard': return 'board';
    case 'agent': return resolveAgentName(e.agentId) ?? e.agentId.slice(0, 6);
  }
}

function typeKind(payload: MessagePayload): string {
  const type = payload.type;
  if (type === 'task_error' || type === 'spawn_denied') return 'error';
  if (type === 'spawn_request' || type === 'spawn_granted') return 'spawn';
  if (type === 'task_result') return 'result';
  if (type === 'log' && /^Tool /.test(payload.text)) return 'tool';
  return 'default';
}

function detail(payload: MessagePayload): string {
  switch (payload.type) {
    case 'task_assigned': return payload.instruction;
    case 'task_result': return payload.output.slice(0, 160);
    case 'task_error': return formatErr(payload.error);
    case 'spawn_request': return payload.childInstruction;
    case 'spawn_denied': return formatErr(payload.reason);
    case 'blackboard_write': return `${payload.key} (v${payload.expectedVersion})`;
    case 'blackboard_read': return payload.key;
    case 'status_update': return payload.status;
    case 'cancel': return payload.reason;
    case 'log': return payload.text;
    case 'synthesize_request': return `${payload.resultKeys.length} keys`;
    case 'spawn_granted': return payload.childTaskId.slice(0, 8);
    default: return '';
  }
}

function formatErr(e: { kind: string; message?: string }): string {
  return e.message ? `${e.kind}: ${e.message}` : e.kind;
}

const fmtTime = (ts: number): string =>
  new Date(ts).toLocaleTimeString(undefined, { hour12: false, minute: '2-digit', second: '2-digit' });

export function MessageLogView({ messages: propMessages }: { messages?: AgentMessage[] } = {}): JSX.Element {
  const storeMessages = useAppStore((s) => s.messages);
  const agentRuns = useAppStore((s) => s.agentRuns);
  const graph = useAppStore((s) => s.graph);
  const messages = propMessages ?? storeMessages;
  const resolveAgentName = (agentId: string): string | undefined => {
    if (agentRuns) {
      for (const agent of Object.values(agentRuns.agentsByTaskId)) {
        if (agent.agentId === agentId || agent.taskId === agentId) {
          return agent.displayName ?? agent.name;
        }
      }
    }
    const node = graph?.nodes.find((n) => n.assignedAgentId === agentId || n.id === agentId);
    return node?.agentName?.displayName ?? node?.title;
  };

  if (messages.length === 0) {
    return <div className={styles.empty}>No messages yet. The comms timeline fills as the swarm coordinates.</div>;
  }

  return (
    <ul className={styles.msgList}>
      {messages.map((m: AgentMessage) => (
        <li key={m.id} className={styles.msgRow}>
          <span className={styles.msgTime}>{fmtTime(m.timestamp)}</span>
          <div className={styles.msgBody}>
            <span className={styles.msgType} data-kind={typeKind(m.payload)}>{typeKind(m.payload) === 'tool' ? 'tool' : m.type}</span>
            <div className={styles.msgRoute}>
              {endpointLabel(m.from, resolveAgentName)}<span className={styles.msgArrow}>→</span>{endpointLabel(m.to, resolveAgentName)}
            </div>
            <div className={styles.msgDetail}>{detail(m.payload)}</div>
          </div>
        </li>
      ))}
    </ul>
  );
}
