import { useMemo, useState } from 'react';
import { motion, AnimatePresence, useReducedMotion } from 'framer-motion';
import {
  Bot,
  ChevronDown,
  ChevronRight,
  GitBranch,
  Loader2,
  Maximize2,
  MessagesSquare,
  Network,
  ShieldCheck,
  Table2,
} from 'lucide-react';
import { useAppStore } from '../../store';
import { AgentRunsCard } from './AgentRunsCard';
import { TaskGraphView } from './TaskGraphView';
import { AgentListView } from './AgentCard';
import { BlackboardView } from './BlackboardView';
import { MessageLogView } from './MessageLogView';
import { VerificationTraceView } from './VerificationTraceView';
import styles from './SwarmTrace.module.css';

type InspectorTab = 'graph' | 'agents' | 'blackboard' | 'verifier' | 'messages';

interface SwarmTraceProps {
  runId: string;
}

export function SwarmTrace({ runId }: SwarmTraceProps): JSX.Element {
  const reduced = useReducedMotion();
  const verdicts = useAppStore((st) => st.verdicts);
  const activeRunId = useAppStore((s) => s.activeRunId);
  const status = useAppStore((s) => s.status);
  const graph = useAppStore((s) => s.graph);
  const blackboard = useAppStore((s) => s.blackboard);
  const messages = useAppStore((s) => s.messages);
  const nodeStatus = useAppStore((s) => s.nodeStatus);
  const nodeResults = useAppStore((s) => s.nodeResults);
  const agentStatus = useAppStore((s) => s.agentStatus);
  const running = useAppStore((s) => s.running);
  const cost = useAppStore((s) => s.cost);
  const agentRuns = useAppStore((s) => s.agentRuns);
  const archivedAgentRuns = useAppStore((s) => s.archivedAgentRuns);
  const archivedSwarmTraces = useAppStore((s) => s.archivedSwarmTraces);
  const loadingArchivedRuns = useAppStore((s) => s.loadingArchivedRuns);
  const loadArchivedSwarmRun = useAppStore((s) => s.loadArchivedSwarmRun);
  const abortSwarmRun = useAppStore((s) => s.abortSwarmRun);
  const setSwarmPanelOpen = useAppStore((s) => s.setSwarmPanelOpen);
  const openWorkspaceView = useAppStore((s) => (s as { openWorkspaceView?: (view: 'swarm') => void }).openWorkspaceView);

  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [tab, setTab] = useState<InspectorTab>('graph');

  const isThisRun = activeRunId === runId;
  const archivedTrace = archivedSwarmTraces[runId];
  const resolvedRuns = (isThisRun ? agentRuns : null) ?? archivedTrace?.agentRuns ?? archivedAgentRuns[runId] ?? null;
  const resolvedGraph = (isThisRun ? graph : null) ?? archivedTrace?.graph ?? null;
  const resolvedVerdicts = isThisRun ? verdicts : (archivedTrace?.verdicts ?? {});
  const resolvedBlackboard = isThisRun ? blackboard : (archivedTrace?.blackboard ?? {});
  const resolvedMessages = isThisRun ? messages : (archivedTrace?.messages ?? []);
  const resolvedNodeStatus = isThisRun ? nodeStatus : (resolvedRuns?.taskStatuses ?? {});
  const isLoadingArchived = !isThisRun && Boolean(loadingArchivedRuns[runId]);

  const isLive = isThisRun && running && status !== 'done' && status !== 'failed' && status !== 'aborted';

  const nodeTitles = useMemo(() => {
    const map: Record<string, string> = {};
    for (const n of resolvedGraph?.nodes ?? []) {
      map[String(n.id)] = n.title;
    }
    return map;
  }, [resolvedGraph]);

  const nodeCount = resolvedGraph?.nodes.length ?? 0;
  const agentCount = resolvedRuns?.spawnedAgentCount ?? (resolvedGraph?.nodes ?? []).filter((n) => n.assignedAgentId).length;
  const bbCount = Object.keys(resolvedBlackboard || {}).length;
  const totalTokens = isThisRun && cost?.tokenCounts
    ? (cost.tokenCounts.input ?? 0) + (cost.tokenCounts.output ?? 0)
    : resolvedRuns?.cost
      ? resolvedRuns.cost.inputTokens + resolvedRuns.cost.outputTokens
      : 0;

  const openSwarmWorkspace = () => {
    if (openWorkspaceView) {
      openWorkspaceView('swarm');
    } else {
      setSwarmPanelOpen(true);
    }
  };

  if (!isThisRun && !resolvedRuns && !isLoadingArchived) {
    return (
      <div className={styles.wrap}>
        <button
          type="button"
          className={styles.archivedBtn}
          onClick={() => void loadArchivedSwarmRun(runId)}
          aria-label="Agent runs — load saved execution trace"
        >
          <Network size={14} className={styles.archivedIcon} aria-hidden="true" />
          <span className={styles.archivedMain}>
            <span className={styles.archivedTitle}>Agent runs</span>
            <span className={styles.archivedSub}>Load execution trace</span>
          </span>
          <ChevronRight size={13} className={styles.archivedIcon} aria-hidden="true" />
        </button>
      </div>
    );
  }

  const tabs: { id: InspectorTab; label: string; icon: JSX.Element; count?: number }[] = [
    { id: 'graph', label: 'Graph', icon: <GitBranch size={12} />, count: nodeCount || undefined },
    { id: 'agents', label: 'Agents', icon: <Bot size={12} />, count: agentCount || undefined },
    { id: 'blackboard', label: 'Board', icon: <Table2 size={12} />, count: bbCount || undefined },
    { id: 'verifier', label: 'Verifier', icon: <ShieldCheck size={12} /> },
    { id: 'messages', label: 'Messages', icon: <MessagesSquare size={12} />, count: resolvedMessages.length || undefined },
  ];

  const hasDetailsToInspect =
    nodeCount > 0 ||
    agentCount > 0 ||
    bbCount > 0 ||
    Object.keys(resolvedVerdicts).length > 0 ||
    resolvedMessages.length > 0;

  return (
    <div className={styles.wrap}>
      <AgentRunsCard
        state={resolvedRuns}
        loading={isLoadingArchived}
        onCancelRun={isThisRun && isLive ? abortSwarmRun : undefined}
        onOpenWorkspace={isThisRun ? openSwarmWorkspace : undefined}
        defaultExpanded
        compact
      />

      {(hasDetailsToInspect || isThisRun || totalTokens > 0) && !isLoadingArchived && (
        <div className={styles.utilityBar}>
          <div className={styles.utilityLeft}>
            {hasDetailsToInspect && (
              <button
                type="button"
                className={styles.utilityBtn}
                data-active={inspectorOpen}
                aria-expanded={inspectorOpen}
                onClick={() => setInspectorOpen((v) => !v)}
              >
                <span>{inspectorOpen ? 'Hide trace' : 'Trace details'}</span>
                <ChevronDown
                  size={11}
                  style={{
                    transform: inspectorOpen ? 'rotate(180deg)' : 'rotate(0deg)',
                    transition: reduced ? 'none' : 'transform 180ms var(--ease-out)',
                  }}
                  aria-hidden="true"
                />
              </button>
            )}
            {totalTokens > 0 && (
              <span className={styles.utilityMeta}>{totalTokens.toLocaleString()} tok</span>
            )}
          </div>

          {isThisRun && (
            <button
              type="button"
              className={styles.utilityBtn}
              onClick={openSwarmWorkspace}
              title="Open Agent Swarm workspace"
            >
              <Maximize2 size={11} aria-hidden="true" />
              <span>Workspace</span>
            </button>
          )}
        </div>
      )}

      {isLoadingArchived && (
        <div className={styles.utilityBar}>
          <span className={styles.utilityLeft}>
            <Loader2 size={11} className={styles.spin} aria-hidden="true" />
            <span className={styles.utilityMeta}>Restoring execution trace…</span>
          </span>
        </div>
      )}

      <AnimatePresence initial={false}>
        {inspectorOpen && hasDetailsToInspect && (
          <motion.div
            className={styles.inspectorTray}
            initial={reduced ? { opacity: 0 } : { height: 0, opacity: 0 }}
            animate={reduced ? { opacity: 1 } : { height: 'auto', opacity: 1 }}
            exit={reduced ? { opacity: 0 } : { height: 0, opacity: 0 }}
            transition={{ duration: reduced ? 0.08 : 0.22, ease: [0.32, 0.72, 0, 1] }}
          >
            <nav className={styles.tabs} role="tablist" aria-label="Swarm trace details">
              {tabs.map((t) => (
                <button
                  key={t.id}
                  className={styles.tab}
                  data-active={tab === t.id}
                  role="tab"
                  aria-selected={tab === t.id}
                  type="button"
                  onClick={() => setTab(t.id)}
                >
                  {t.icon}
                  <span>{t.label}</span>
                  {t.count != null && <span className={styles.tabCount}>{t.count}</span>}
                </button>
              ))}
            </nav>
            <div className={styles.scroll}>
              {tab === 'graph' && (
                <TaskGraphView
                  graph={resolvedGraph}
                  nodeStatus={resolvedNodeStatus}
                  nodeResults={isThisRun ? nodeResults : {}}
                />
              )}
              {tab === 'agents' && (
                <AgentListView
                  graph={resolvedGraph}
                  agentStatus={isThisRun ? agentStatus : undefined}
                  nodeStatus={resolvedNodeStatus}
                  cost={isThisRun ? cost : null}
                />
              )}
              {tab === 'blackboard' && <BlackboardView blackboard={resolvedBlackboard} />}
              {tab === 'verifier' && <VerificationTraceView verdicts={resolvedVerdicts} nodeTitles={nodeTitles} />}
              {tab === 'messages' && <MessageLogView messages={resolvedMessages} />}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
