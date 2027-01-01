import { useState, type FormEvent, type KeyboardEvent } from 'react';
import { Play, Square, RotateCcw, AlertCircle } from 'lucide-react';
import { useAppStore } from '../../store';
import styles from './SwarmPanel.module.css';

export function RunControls(): JSX.Element {
  const start = useAppStore((s) => s.startSwarmRun);
  const setForceSwarm = useAppStore((s) => s.setForceSwarm);
  const routing = useAppStore((s) => s.routing);
  const abort = useAppStore((s) => s.abortSwarmRun);
  const reset = useAppStore((s) => s.resetSwarmRun);
  const running = useAppStore((s) => s.running);
  const errorMessage = useAppStore((s) => s.errorMessage);
  const rootTask = useAppStore((s) => s.rootTask);
  const cost = useAppStore((s) => s.cost);
  const agentRuns = useAppStore((s) => s.agentRuns);

  const [task, setTask] = useState('');

  const submitTask = async () => {
    const value = task.trim();
    if (!value || running) return;
    await start(value);
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    await submitTask();
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      void submitTask();
    }
  };

  const retry = async () => {
    if (running || !rootTask) return;
    await start(rootTask);
  };

  const inputTokens = cost?.tokenCounts?.input ?? agentRuns?.cost?.inputTokens ?? 0;
  const outputTokens = cost?.tokenCounts?.output ?? agentRuns?.cost?.outputTokens ?? 0;
  const agentCount = Math.max(
    Object.keys(cost?.perAgent ?? {}).length,
    agentRuns?.spawnedAgentCount ?? 0,
  );
  const showTelemetry = Boolean(cost || agentRuns || running);

  return (
    <>
      {routing && !running ? (
        <div className={styles.routingHint}>
          <p className={styles.routingReason}>{routing.reason}</p>
          {!routing.swarm && (
            <button
              type="button"
              className={styles.routingOverrideBtn}
              onClick={() => {
                setForceSwarm(true);
                if (rootTask) void start(rootTask);
              }}
            >
              Run as a swarm anyway
            </button>
          )}
        </div>
      ) : null}

      <form className={styles.composer} onSubmit={submit}>
        <textarea
          className={styles.textarea}
          placeholder="Describe a complex task. The swarm will decompose it into sub-tasks and synthesize one answer."
          value={task}
          onChange={(e) => setTask(e.target.value)}
          onKeyDown={handleKeyDown}
          rows={3}
          disabled={running}
          aria-label="Swarm task prompt"
        />
        <div className={styles.actions}>
          {!running ? (
            <button className={styles.primaryBtn} type="submit" disabled={!task.trim()}>
              <Play size={14} aria-hidden="true" /> Run
            </button>
          ) : (
            <button className={styles.dangerBtn} type="button" onClick={abort}>
              <Square size={14} aria-hidden="true" /> Abort
            </button>
          )}
          {rootTask && !running && (
            <button className={styles.retryBtn} type="button" onClick={retry} title="Re-run the same task">
              <RotateCcw size={13} aria-hidden="true" /> Retry
            </button>
          )}
          <button className={styles.ghostBtn} type="button" onClick={reset} disabled={running}>
            Reset
          </button>
        </div>
      </form>

      {errorMessage && (
        <div className={styles.errorBanner} role="alert">
          <AlertCircle size={14} aria-hidden="true" /> {errorMessage}
        </div>
      )}

      {showTelemetry && (
        <div className={styles.costGrid} aria-label="Swarm token usage">
          <div className={styles.costItem}>
            <span className={styles.costLabel}>Input</span>
            <span className={styles.costValue}>{inputTokens.toLocaleString()}</span>
          </div>
          <div className={styles.costItem}>
            <span className={styles.costLabel}>Output</span>
            <span className={styles.costValue}>{outputTokens.toLocaleString()}</span>
          </div>
          <div className={styles.costItem}>
            <span className={styles.costLabel}>Agents</span>
            <span className={styles.costValue}>{agentCount}</span>
          </div>
        </div>
      )}
    </>
  );
}
