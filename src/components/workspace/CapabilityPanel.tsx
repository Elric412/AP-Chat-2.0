import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronRight,
  Play,
  RefreshCw,
  Search,
  ShieldCheck,
  X,
} from 'lucide-react';
import styles from './CapabilityPanel.module.css';
import {
  workspaceApi,
  type CapabilityOverview,
  type CapabilityOverviewWorkflow,
} from '../../lib/workspace-client';
import type { CapabilityNegotiationStatus, ExecutionPlan } from '../../capability-fabric/types';

function errText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function statusTone(status: CapabilityNegotiationStatus | string): 'ok' | 'info' | 'warn' | 'danger' {
  switch (status) {
    case 'available':
      return 'ok';
    case 'preparable':
    case 'substitutable':
      return 'info';
    case 'requires_authorization':
    case 'requires_external_infrastructure':
    case 'missing_hardware':
      return 'warn';
    default:
      return 'danger';
  }
}

function maturityTone(level: string): 'ok' | 'info' | 'warn' | 'muted' {
  if (level === 'C5' || level === 'C6') return 'ok';
  if (level === 'C3' || level === 'C4') return 'info';
  if (level === 'C2') return 'warn';
  return 'muted';
}

function suggestedTask(workflow: CapabilityOverviewWorkflow): string {
  const intent = workflow.intent;
  if (intent === 'validate') return `Run validation checks for ${workflow.skillName} (${workflow.workflowId})`;
  if (intent === 'inference') return `Run inference with ${workflow.skillName}`;
  if (intent === 'train') return `Train or fine-tune with ${workflow.skillName}`;
  if (intent === 'inspect') return `Inspect ${workflow.skillName} environment and resources`;
  if (intent === 'install') return `Prepare native dependencies for ${workflow.skillName}`;
  return `Run ${workflow.title} for ${workflow.skillName}`;
}

function statusLabel(status: string): string {
  return status.replace(/_/g, ' ');
}

export function CapabilityPanel(): JSX.Element {
  const [overview, setOverview] = useState<CapabilityOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<CapabilityOverviewWorkflow | null>(null);
  const [task, setTask] = useState('');
  const [previewInstall, setPreviewInstall] = useState(false);
  const [planning, setPlanning] = useState(false);
  const [plan, setPlan] = useState<ExecutionPlan | null>(null);
  const [planError, setPlanError] = useState<string | null>(null);

  const load = useCallback(async (refresh = false): Promise<void> => {
    setLoading(true);
    setError(null);
    try {
      const data = await workspaceApi.capabilityOverview(refresh);
      setOverview(data);
      setSelected((previous) => {
        if (previous) {
          const stillPresent = data.workflows.find(
            (item) => item.skillId === previous.skillId && item.workflowId === previous.workflowId,
          );
          if (stillPresent) return stillPresent;
        }
        const preferred = data.workflows.find((item) => item.skillName === 'pufferlib' && item.workflowId === 'bundled-checks')
          ?? data.workflows.find((item) => item.skillName === 'transformers' && item.workflowId === 'local-validation')
          ?? data.workflows[0]
          ?? null;
        return preferred;
      });
    } catch (caught) {
      setError(errText(caught));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load(false);
  }, [load]);

  useEffect(() => {
    if (selected && !task.trim()) setTask(suggestedTask(selected));
    // Only seed the task when the workflow changes; user text stays editable.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected?.skillId, selected?.workflowId]);

  const filteredWorkflows = useMemo(() => {
    if (!overview) return [];
    const needle = query.trim().toLowerCase();
    if (!needle) return overview.workflows;
    return overview.workflows.filter((item) =>
      `${item.skillName} ${item.skillId} ${item.workflowId} ${item.title} ${item.intent}`.toLowerCase().includes(needle),
    );
  }, [overview, query]);

  const chooseWorkflow = (item: CapabilityOverviewWorkflow): void => {
    const changed = selected?.skillId !== item.skillId || selected?.workflowId !== item.workflowId;
    setSelected(item);
    if (changed) setTask(suggestedTask(item));
    setPlan(null);
    setPlanError(null);
  };

  const buildPlan = async (): Promise<void> => {
    if (!selected || !task.trim()) return;
    setPlanning(true);
    setPlanError(null);
    try {
      const res = await workspaceApi.capabilityPlan({
        task: task.trim(),
        skill: selected.skillId,
        workflow: selected.workflowId,
        policy: previewInstall
          ? { allowDependencyInstall: true, allowNetwork: true }
          : { allowDependencyInstall: false, allowNetwork: false },
      });
      setPlan(res.plan);
    } catch (caught) {
      setPlanError(errText(caught));
      setPlan(null);
    } finally {
      setPlanning(false);
    }
  };

  if (loading && !overview) {
    return (
      <div className={styles.root}>
        <div className={styles.loadingState}>Reading capability graph and host environment…</div>
      </div>
    );
  }

  if (error && !overview) {
    return (
      <div className={styles.root}>
        <div className={styles.errorCard} role="alert">
          <AlertTriangle size={16} aria-hidden="true" />
          <div>
            <strong>Capability Fabric unavailable</strong>
            <p>{error}</p>
          </div>
          <button type="button" className={styles.button} onClick={() => void load(true)}>
            <RefreshCw size={13} aria-hidden="true" /> Retry
          </button>
        </div>
      </div>
    );
  }

  if (!overview) return <div className={styles.root} />;

  const env = overview.environment;
  const envChipTone = env.sandbox.enforced ? 'ok' : 'warn';
  const c2Plus = overview.workflows.filter((item) => Number(item.maturity.slice(1)) >= 2).length;

  return (
    <div className={styles.root}>
      <div className={styles.header}>
        <div className={styles.headerCopy}>
          <span className={styles.eyebrow}>Capability Operating System</span>
          <h3>Capabilities, workflows, and dry-run plans</h3>
          <p>
            Built from the existing skill loader, tool contracts and workspace owners. Readiness states are evidence-backed;
            a loaded instruction or manifest never counts as a prepared environment.
          </p>
        </div>
        <button
          type="button"
          className={styles.button}
          onClick={() => void load(true)}
          disabled={loading}
          aria-label="Refresh capability overview"
        >
          <RefreshCw size={13} aria-hidden="true" />
          {loading ? 'Refreshing…' : 'Refresh'}
        </button>
      </div>

      {error && (
        <div className={styles.inlineError} role="alert">
          <span>{error}</span>
          <button type="button" className={styles.iconButton} onClick={() => setError(null)} aria-label="Dismiss error">
            <X size={12} aria-hidden="true" />
          </button>
        </div>
      )}

      <div className={styles.metrics} aria-label="Capability totals">
        <div className={styles.metric}>
          <span className={styles.metricLabel}>Skills</span>
          <span className={styles.metricValue}>{overview.usableSkills}<small> / {overview.packages}</small></span>
          <span className={styles.metricSub}>usable / discovered</span>
        </div>
        <div className={styles.metric}>
          <span className={styles.metricLabel}>Workflows</span>
          <span className={styles.metricValue}>{overview.totals.workflows}</span>
          <span className={styles.metricSub}>{c2Plus} analyzed at C2+</span>
        </div>
        <div className={styles.metric}>
          <span className={styles.metricLabel}>Tools</span>
          <span className={styles.metricValue}>{overview.tools.total}</span>
          <span className={styles.metricSub}>
            {Object.entries(overview.tools.byKind).map(([kind, count]) => `${count} ${kind}`).join(' · ') || 'none indexed'}
          </span>
        </div>
        <div className={styles.metric}>
          <span className={styles.metricLabel}>Skill Doctor</span>
          <span className={styles.metricValue}>
            {overview.totals.validSkills}<small> / {overview.totals.skills} valid</small>
          </span>
          <span className={styles.metricSub}>
            {overview.totals.brokenReferences} broken refs · {overview.findingsBySeverity.error ?? 0} errors · {overview.findingsBySeverity.warning ?? 0} warnings
          </span>
        </div>
      </div>

      <div className={styles.environmentStrip} aria-label="Detected host environment">
        <span className={styles.environmentLabel}>Detected host</span>
        <span className={styles.envChip} data-tone={envChipTone}>
          {env.sandbox.enforced ? <ShieldCheck size={12} aria-hidden="true" /> : <AlertTriangle size={12} aria-hidden="true" />}
          {env.sandbox.enforced ? `${env.sandbox.adapter} isolation` : 'no enforced sandbox'}
        </span>
        <span className={styles.envChip}>{env.platform} · {env.arch}</span>
        {env.osRelease && <span className={styles.envChip}>{env.osRelease}</span>}
        <span className={styles.envChip} data-tone={env.gpus.length > 0 ? 'ok' : 'muted'}>
          {env.gpus.length > 0 ? env.gpus.map((gpu) => `${gpu.vendor} ${gpu.model}`).join(', ') : 'no GPU detected'}
        </span>
        <span className={styles.envChip}>
          {env.runtimes.length > 0 ? env.runtimes.slice(0, 5).join(' · ') : 'no runtimes detected'}
        </span>
        <span className={styles.envChip} data-tone={env.networkEgressVerified ? 'ok' : 'muted'}>
          network: {env.networkEgressVerified ? 'verified' : 'reachability unverified'}
        </span>
      </div>

      <div className={styles.layout}>
        <section className={styles.workflowPane} aria-label="Workflow catalog">
          <div className={styles.paneHeader}>
            <label className={styles.searchField}>
              <Search size={13} aria-hidden="true" />
              <input
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="Filter skills, workflows, intents…"
                aria-label="Filter workflows"
              />
            </label>
            <span className={styles.paneCount}>{filteredWorkflows.length} shown</span>
          </div>
          <div className={styles.workflowList} role="listbox" aria-label="Capability workflows">
            {filteredWorkflows.length === 0 && (
              <div className={styles.emptyList}>No workflows match “{query.trim()}”. Try another name or intent.</div>
            )}
            {filteredWorkflows.map((item) => {
              const active = selected?.skillId === item.skillId && selected.workflowId === item.workflowId;
              return (
                <button
                  key={`${item.skillId}:${item.workflowId}`}
                  type="button"
                  role="option"
                  aria-selected={active}
                  className={styles.workflowRow}
                  data-active={active}
                  onClick={() => chooseWorkflow(item)}
                >
                  <div className={styles.workflowTop}>
                    <span className={styles.workflowSkill}>{item.skillName}</span>
                    <span className={styles.sourceTag} data-source={item.source}>{item.source}</span>
                    {item.optional && <span className={styles.optionalTag}>profile</span>}
                  </div>
                  <div className={styles.workflowTitle}>{item.title}</div>
                  <div className={styles.workflowMeta}>
                    <span className={styles.intentTag}>{item.intent}</span>
                    <span className={styles.maturityTag} data-tone={maturityTone(item.maturity)}>{item.maturity}</span>
                    <span className={styles.metaText}>{item.workflowId}</span>
                    {item.declaredVerification > 0 && <span className={styles.metaText}>{item.declaredVerification} verify</span>}
                    <ChevronRight size={12} aria-hidden="true" className={styles.chevron} />
                  </div>
                </button>
              );
            })}
          </div>
        </section>

        <section className={styles.planPane} aria-label="Execution planner">
          <div className={styles.planHeader}>
            <div>
              <span className={styles.eyebrow}>Dry-run planner</span>
              <h4>{selected ? `${selected.skillName} · ${selected.workflowId}` : 'Select a workflow'}</h4>
            </div>
            {selected && <span className={styles.maturityTag} data-tone={maturityTone(selected.maturity)}>{selected.maturity}</span>}
          </div>

          {!selected ? (
            <p className={styles.hint}>Choose a workflow on the left to inspect its capability negotiation plan.</p>
          ) : (
            <>
              <p className={styles.hint}>
                This planner reports real host probes, provenance-tagged requirements, environment fingerprints and required
                authorizations. It does not install packages, run commands or invoke tools.
              </p>
              <label className={styles.field}>
                <span>Task</span>
                <input
                  className={styles.input}
                  value={task}
                  onChange={(event) => setTask(event.target.value)}
                  maxLength={6000}
                  placeholder="Describe the intended result…"
                />
              </label>
              <div className={styles.planControls}>
                <label className={styles.checkbox}>
                  <input
                    type="checkbox"
                    checked={previewInstall}
                    onChange={(event) => setPreviewInstall(event.target.checked)}
                  />
                  <span>Preview dependency preparation (isolated environment + package registry network; no install happens)</span>
                </label>
                <button
                  type="button"
                  className={styles.primaryButton}
                  onClick={() => void buildPlan()}
                  disabled={planning || !task.trim()}
                >
                  <Play size={12} aria-hidden="true" />
                  {planning ? 'Planning…' : 'Build dry-run plan'}
                </button>
              </div>

              {planError && (
                <div className={styles.inlineError} role="alert">
                  <span>{planError}</span>
                </div>
              )}

              {plan && (
                <div className={styles.planResult}>
                  <div className={styles.planSummary}>
                    <span className={styles.statusBadge} data-tone={statusTone(plan.status)}>
                      {statusTone(plan.status) === 'ok' ? <CheckCircle2 size={12} aria-hidden="true" /> : <AlertTriangle size={12} aria-hidden="true" />}
                      {statusLabel(plan.status)}
                    </span>
                    <span className={styles.planMeta}>dry-run only · setup est. {plan.estimatedSetupMs} ms</span>
                  </div>

                  {plan.approvals.length > 0 && (
                    <div className={styles.block} data-tone="warn">
                      <span className={styles.blockTitle}>Needs authorization or approval</span>
                      <ul>
                        {plan.approvals.map((approval) => <li key={approval}>{approval}</li>)}
                      </ul>
                    </div>
                  )}

                  {plan.negotiation.length > 0 && (
                    <div className={styles.tableWrap}>
                      <table className={styles.table}>
                        <caption className={styles.srOnly}>Capability negotiation</caption>
                        <thead>
                          <tr>
                            <th scope="col">Requirement</th>
                            <th scope="col">Kind</th>
                            <th scope="col">State</th>
                            <th scope="col">Evidence</th>
                          </tr>
                        </thead>
                        <tbody>
                          {plan.negotiation.map((item) => (
                            <tr key={`${item.requirementId}:${item.status}`} data-optional={item.optional}>
                              <td>
                                <span className={styles.reqName}>{item.name}</span>
                                {item.optional && <span className={styles.optionalTag}>optional</span>}
                              </td>
                              <td className={styles.monoCell}>{item.kind}</td>
                              <td>
                                <span className={styles.statusBadge} data-tone={statusTone(item.status)}>
                                  {statusLabel(item.status)}
                                </span>
                              </td>
                              <td>
                                <span className={styles.reasonText}>{item.reason}</span>
                                {item.action && <span className={styles.actionText}>{item.action}</span>}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}

                  <div className={styles.detailGrid}>
                    <div className={styles.detailCard}>
                      <span className={styles.blockTitle}>Environment plan</span>
                      {plan.environmentPlans.length === 0 ? (
                        <span className={styles.muted}>No environment plan.</span>
                      ) : plan.environmentPlans.map((envPlan) => (
                        <div key={envPlan.id} className={styles.envPlan}>
                          <div className={styles.fingerprintRow}>
                            <span className={styles.monoCell}>{envPlan.fingerprint.slice(0, 24)}…</span>
                            <span className={styles.envChip}>{envPlan.runtime}{envPlan.runtimeVersion ? ` ${envPlan.runtimeVersion}` : ''}</span>
                            <span className={styles.envChip}>adapter: {envPlan.adapter}</span>
                          </div>
                          <div className={styles.layerRow}>
                            {envPlan.layers.map((layer) => (
                              <span key={layer.name} className={styles.layerChip} data-mutable={layer.mutable}>
                                {layer.name}{envPlan.cacheHits.includes(layer.name) ? ' · cached' : ''}
                              </span>
                            ))}
                          </div>
                          {envPlan.installs.length > 0 && (
                            <div className={styles.listBlock}>
                              <span className={styles.blockTitle}>Would install in capsule</span>
                              <div className={styles.pillRow}>
                                {envPlan.installs.map((item) => (
                                  <span key={`${item.ecosystem}:${item.name}`} className={styles.pill}>
                                    {item.ecosystem}:{item.name}{item.spec ? ` ${item.spec}` : ''}
                                  </span>
                                ))}
                              </div>
                            </div>
                          )}
                          {envPlan.downloads.length > 0 && (
                            <div className={styles.listBlock}>
                              <span className={styles.blockTitle}>Downloads / contacts</span>
                              <ul>
                                {envPlan.downloads.map((download) => <li key={download}>{download}</li>)}
                              </ul>
                            </div>
                          )}
                          {envPlan.estimatedSetupMs > 0 && (
                            <span className={styles.muted}>Estimated setup cost: {envPlan.estimatedSetupMs} ms (dry-run estimate).</span>
                          )}
                        </div>
                      ))}
                    </div>

                    <div className={styles.detailCard}>
                      <span className={styles.blockTitle}>Stages</span>
                      <ol className={styles.stageList}>
                        {plan.stages.map((stage) => (
                          <li key={stage.id} className={styles.stage} data-kind={stage.kind}>
                            <div className={styles.stageHead}>
                              <span className={styles.stageKind}>{stage.kind.replace(/_/g, ' ')}</span>
                              <span className={styles.stageTitle}>{stage.title}</span>
                              {stage.approvalRequired && <span className={styles.optionalTag}>approval</span>}
                            </div>
                            {stage.dependsOn.length > 0 && (
                              <span className={styles.stageDeps}>after {stage.dependsOn.join(', ')}</span>
                            )}
                            {stage.commands && stage.commands.length > 0 && (
                              <code className={styles.commandLine}>{stage.commands.join('  ·  ')}</code>
                            )}
                          </li>
                        ))}
                      </ol>
                      {plan.verification.length > 0 && (
                        <div className={styles.listBlock}>
                          <span className={styles.blockTitle}>Verification commands</span>
                          {plan.verification.map((command) => (
                            <code key={command} className={styles.commandLine}>{command}</code>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>

                  {plan.limitations.length > 0 && (
                    <details className={styles.limitations}>
                      <summary>Limitations and unverified boundaries ({plan.limitations.length})</summary>
                      <ul>
                        {plan.limitations.map((limitation) => <li key={limitation}>{limitation}</li>)}
                      </ul>
                    </details>
                  )}
                </div>
              )}
            </>
          )}
        </section>
      </div>
    </div>
  );
}
