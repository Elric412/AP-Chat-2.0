import { useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import {
  AlertTriangle,
  FileSearch,
  FolderOpen,
  GitFork,
  Play,
  Plus,
  Search,
  Shield,
} from 'lucide-react';
import { useAppStore } from '../../store';
import { getAnimSpeedProfile } from '../../lib/motion';
import {
  dependenciesOf,
  dependentsOf,
  predictImpact,
  queryEnvironment,
} from '../../intelligence-os/environment';
import type { EnvironmentNode, EnvironmentNodeKind } from '../../intelligence-os/types';
import {
  findingSeverityTone,
  formatEnumLabel,
  formatRelativeTime,
  type IntelligencePerspectiveId,
} from './types';
import type { IntelligenceWorkspaceState } from './useIntelligenceWorkspace';
import {
  RevealSection,
  StatusIndicatorDot,
  TapButton,
  toneClass,
} from './MotionPrimitives';
import styles from './IntelligenceCommand.module.css';

interface EnvironmentWorkspaceProps {
  readonly ws: IntelligenceWorkspaceState;
  readonly onNavigate: (tab: IntelligencePerspectiveId) => void;
}

export function EnvironmentWorkspace({ ws, onNavigate }: EnvironmentWorkspaceProps): JSX.Element {
  const [projectId, setProjectId] = useState(
    ws.environments[0]?.projectId ?? 'local-project',
  );
  const [selectedGraphId, setSelectedGraphId] = useState<string | null>(null);
  const [nodeSearch, setNodeSearch] = useState('');
  const [kindFilter, setKindFilter] = useState<'all' | EnvironmentNodeKind>('all');
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const dirInputRef = useRef<HTMLInputElement>(null);
  const animSpeed = useAppStore((s) => s.animSpeed);
  const reduced = useReducedMotion();
  const profile = useMemo(() => getAnimSpeedProfile(animSpeed), [animSpeed]);
  const isInstant = Boolean(reduced) || animSpeed === 'instant';
  const enterSec = Math.max(0.1, (profile.enterMs / 1000) * 0.75);
  const exitSec = Math.max(0.065, (profile.exitMs / 1000) * 0.62);

  const sortedGraphs = useMemo(
    () => ws.environments.toSorted((a, b) => b.createdAt - a.createdAt),
    [ws.environments],
  );

  const activeGraph = useMemo(
    () => sortedGraphs.find((g) => g.id === selectedGraphId) ?? sortedGraphs[0] ?? null,
    [sortedGraphs, selectedGraphId],
  );

  const provenanceSummary = useMemo(() => {
    if (!activeGraph) return { observed: 0, derived: 0, hypothesis: 0, historical: 0 };
    return activeGraph.nodes.reduce(
      (acc, node) => {
        acc[node.provenance.fact] += 1;
        return acc;
      },
      { observed: 0, derived: 0, hypothesis: 0, historical: 0 },
    );
  }, [activeGraph]);

  const matchingNodes = useMemo(() => {
    if (!activeGraph) return [];
    return queryEnvironment(activeGraph, {
      kinds: kindFilter === 'all' ? undefined : [kindFilter],
      text: nodeSearch.trim() || undefined,
      limit: 60,
    });
  }, [activeGraph, kindFilter, nodeSearch]);

  const selectedNode: EnvironmentNode | null = useMemo(() => {
    if (!activeGraph) return null;
    return (
      activeGraph.nodes.find((n) => n.id === selectedNodeId) ??
      matchingNodes[0] ??
      null
    );
  }, [activeGraph, matchingNodes, selectedNodeId]);

  const nodeImpact = useMemo(() => {
    if (!activeGraph || !selectedNode) return null;
    const deps = dependenciesOf(activeGraph, selectedNode.id);
    const revDeps = dependentsOf(activeGraph, selectedNode.id);
    const impact = selectedNode.path
      ? predictImpact(activeGraph, [selectedNode.path])
      : null;
    return { deps, revDeps, impact };
  }, [activeGraph, selectedNode]);

  const nodeById = useMemo(
    () => new Map((activeGraph?.nodes ?? []).map((n) => [n.id, n])),
    [activeGraph],
  );

  const dirAttributes = { webkitdirectory: '' } as Record<string, string>;

  return (
    <div className={styles.stagePanel}>
      <RevealSection index={0}>
        <section className={styles.surface} aria-labelledby="env-scan-heading">
          <div className={styles.sectionHeader}>
            <div>
              <h2 id="env-scan-heading" className={styles.sectionTitle}>
                Workspace Map
              </h2>
              <p className={styles.sectionDesc}>
                Scan files or a project folder to map what imports what, see which tests a change
                affects, and catch edits even when file size and timestamp stay the same.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <input
                ref={fileInputRef}
                type="file"
                multiple
                className="sr-only"
                aria-label="Select workspace files"
                onChange={(e) => {
                  void ws.scanEnvironmentFiles(projectId, e.target.files);
                  e.target.value = '';
                }}
              />
              <input
                ref={dirInputRef}
                type="file"
                multiple
                {...dirAttributes}
                className="sr-only"
                aria-label="Select workspace folder"
                onChange={(e) => {
                  void ws.scanEnvironmentFiles(projectId, e.target.files);
                  e.target.value = '';
                }}
              />
              <TapButton
                type="button"
                size="small"
                variant="primary"
                onClick={() => fileInputRef.current?.click()}
              >
                <FileSearch size={13} aria-hidden="true" />
                <span>Scan files</span>
              </TapButton>
              <TapButton
                type="button"
                size="small"
                onClick={() => dirInputRef.current?.click()}
              >
                <FolderOpen size={13} aria-hidden="true" />
                <span>Scan folder</span>
              </TapButton>
            </div>
          </div>

          <div className="mt-4 grid gap-3 sm:grid-cols-2">
            <label className={styles.fieldLabel}>
              Project name
              <input
                className={styles.field}
                value={projectId}
                onChange={(e) => setProjectId(e.target.value)}
                placeholder="local-project"
              />
            </label>

            {sortedGraphs.length > 0 && (
              <label className={styles.fieldLabel}>
                Saved scan
                <select
                  className={styles.select}
                  value={activeGraph?.id ?? ''}
                  onChange={(e) => {
                    setSelectedGraphId(e.target.value);
                    setSelectedNodeId(null);
                  }}
                >
                  {sortedGraphs.map((g) => (
                    <option key={g.id} value={g.id}>
                      {g.projectId} @ {g.revision} ({g.files.length} files,{' '}
                      {formatRelativeTime(g.createdAt)})
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>

          <AnimatePresence initial={false}>
            {ws.lastEnvChanges && (
              <motion.div
                key={`changes-${activeGraph?.id ?? 'latest'}`}
                className={`${styles.callout} ${
                  ws.lastEnvChanges.metadataTrap.length > 0 ? '' : styles.calloutInfo
                } mt-4`}
                initial={isInstant ? false : { opacity: 0, y: 4 }}
                animate={{ opacity: 1, y: 0 }}
                exit={
                  isInstant
                    ? undefined
                    : { opacity: 0, y: -2, transition: { duration: exitSec, ease: profile.easeOut } }
                }
                transition={{ duration: enterSec, ease: profile.easeOut }}
              >
                <GitFork size={15} className={styles.toneBrand} aria-hidden="true" />
                <div className="flex flex-col gap-1 text-xs">
                  <span className="font-medium text-[var(--color-text-1)]">
                    Changes since last scan: {ws.lastEnvChanges.added.length} added ·{' '}
                    {ws.lastEnvChanges.modified.length} modified ·{' '}
                    {ws.lastEnvChanges.removed.length} removed ·{' '}
                    {ws.lastEnvChanges.unchanged.length} unchanged
                  </span>
                  {ws.lastEnvChanges.metadataTrap.length > 0 && (
                    <span className={styles.toneWarning}>
                      Content changed on {ws.lastEnvChanges.metadataTrap.join(', ')} even though file
                      size and modified time looked identical.
                    </span>
                  )}
                </div>
              </motion.div>
            )}
          </AnimatePresence>
        </section>
      </RevealSection>

      {activeGraph ? (
        <RevealSection index={1}>
          <section className={styles.splitHalf} aria-label="Workspace explorer and impact">
            <div className={styles.surface}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-sm font-semibold text-[var(--color-text-1)]">
                    Scanned items ({activeGraph.nodes.length})
                  </h3>
                  <p className="text-xs text-[var(--color-text-3)]">
                    {provenanceSummary.observed} verified directly · {provenanceSummary.derived} inferred ·{' '}
                    {provenanceSummary.hypothesis} guessed · {activeGraph.edges.length} links
                  </p>
                </div>
              </div>

              <div className="mt-3 grid gap-2 sm:grid-cols-[minmax(0,1fr)_140px]">
                <div className={styles.searchWrap}>
                  <Search size={14} className={styles.searchIcon} aria-hidden="true" />
                  <input
                    type="search"
                    aria-label="Search workspace items"
                    className={`${styles.field} ${styles.searchInput}`}
                    placeholder="Filter files or symbols…"
                    value={nodeSearch}
                    onChange={(e) => setNodeSearch(e.target.value)}
                  />
                </div>
                <select
                  aria-label="Filter item type"
                  className={styles.select}
                  value={kindFilter}
                  onChange={(e) => setKindFilter(e.target.value as 'all' | EnvironmentNodeKind)}
                >
                  <option value="all">All types</option>
                  <option value="file">Files</option>
                  <option value="module">Modules</option>
                  <option value="symbol">Symbols</option>
                  <option value="test">Tests</option>
                  <option value="observation">Observations</option>
                </select>
              </div>

              {matchingNodes.length === 0 ? (
                <div className={`${styles.emptyState} mt-3`}>
                  <p className={styles.emptyTitle}>No items match this filter</p>
                </div>
              ) : (
                <div className={`${styles.list} mt-3 max-h-[360px] overflow-y-auto gap-1`}>
                  {matchingNodes.map((node) => (
                    <button
                      key={node.id}
                      type="button"
                      className={styles.rowButton}
                      data-selected={selectedNode?.id === node.id ? 'true' : 'false'}
                      onClick={() => setSelectedNodeId(node.id)}
                    >
                      <div className="flex items-center justify-between gap-2 w-full">
                        <span className="text-xs font-medium text-[var(--color-text-1)] truncate">
                          {node.label}
                        </span>
                        <span className={`${styles.mono} text-[var(--color-text-3)]`}>
                          {node.kind} · {node.provenance.fact}
                        </span>
                      </div>
                      {node.path && (
                        <span className={`${styles.mono} text-[var(--color-text-3)] truncate`}>
                          {node.path}
                        </span>
                      )}
                    </button>
                  ))}
                </div>
              )}
            </div>

            <div className={styles.surface}>
              <h3 className="text-sm font-semibold text-[var(--color-text-1)]">
                Details & change impact
              </h3>
              <AnimatePresence mode="wait" initial={false}>
                {!selectedNode ? (
                  <motion.p
                    key="empty"
                    className="mt-2 text-xs text-[var(--color-text-3)]"
                    initial={isInstant ? false : { opacity: 0 }}
                    animate={{ opacity: 1 }}
                    exit={
                      isInstant
                        ? undefined
                        : { opacity: 0, transition: { duration: exitSec, ease: profile.easeOut } }
                    }
                    transition={{ duration: enterSec, ease: profile.easeOut }}
                  >
                    Pick a file, symbol, or test on the left to see what depends on it and which
                    tests should re-run if it changes.
                  </motion.p>
                ) : (
                  <motion.div
                    key={selectedNode.id}
                    className="mt-3 flex flex-col gap-3"
                    initial={isInstant ? false : { opacity: 0, y: 4 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={
                      isInstant
                        ? undefined
                        : { opacity: 0, y: -2, transition: { duration: exitSec, ease: profile.easeOut } }
                    }
                    transition={{ duration: enterSec, ease: profile.easeOut }}
                  >
                    <div className={styles.insetPanel}>
                      <div className="text-xs font-semibold text-[var(--color-text-1)]">
                        {selectedNode.label}
                      </div>
                      <div className={`${styles.mono} text-[var(--color-text-3)] mt-0.5`}>
                        {selectedNode.key}
                      </div>
                      <div className="mt-2 flex flex-col">
                        <div className={styles.kvRow}>
                          <span className="text-[var(--color-text-2)]">How we know</span>
                          <span className={styles.mono}>
                            {selectedNode.provenance.fact} ({selectedNode.provenance.method},{' '}
                            {Math.round(selectedNode.provenance.confidence * 100)}%)
                          </span>
                        </div>
                        <div className={styles.kvRow}>
                          <span className="text-[var(--color-text-2)]">Scan</span>
                          <span className={styles.mono}>{selectedNode.revision}</span>
                        </div>
                        {selectedNode.provenance.contentHash && (
                          <div className={styles.kvRow}>
                            <span className="text-[var(--color-text-2)]">File hash</span>
                            <span className={styles.mono}>
                              {selectedNode.provenance.contentHash.slice(0, 16)}…
                            </span>
                          </div>
                        )}
                      </div>
                    </div>

                    {nodeImpact && (
                      <>
                        <div className="flex flex-col gap-1.5">
                          <span className="text-xs font-medium text-[var(--color-text-2)]">
                            Uses ({nodeImpact.deps.length}) · Used by ({nodeImpact.revDeps.length})
                          </span>
                          {nodeImpact.revDeps.length > 0 ? (
                            <ul className="flex flex-wrap gap-1.5">
                              {nodeImpact.revDeps.slice(0, 12).map((id) => (
                                <li key={id} className={`${styles.insetPanel} py-1 px-2 text-xs`}>
                                  <span className={styles.mono}>{nodeById.get(id)?.label ?? id}</span>
                                </li>
                              ))}
                            </ul>
                          ) : (
                            <p className="text-xs text-[var(--color-text-3)]">
                              Nothing else in this scan imports this item.
                            </p>
                          )}
                        </div>

                        {nodeImpact.impact && (
                          <div className={styles.insetPanel}>
                            <span className="text-xs font-semibold text-[var(--color-text-1)]">
                              If this changes
                            </span>
                            <p className="mt-1 text-xs text-[var(--color-text-2)]">
                              {nodeImpact.impact.affected.length} affected item(s) ·{' '}
                              {nodeImpact.impact.testsToRun.length} test(s) to re-run ·{' '}
                              {nodeImpact.impact.staleFacts.length} item(s) to refresh
                            </p>
                            {nodeImpact.impact.testsToRun.length > 0 && (
                              <p className={`${styles.mono} mt-1 text-[var(--color-brand-text)]`}>
                                Tests: {nodeImpact.impact.testsToRun.join(', ')}
                              </p>
                            )}
                          </div>
                        )}
                      </>
                    )}
                  </motion.div>
                )}
              </AnimatePresence>
            </div>
          </section>
        </RevealSection>
      ) : (
        <RevealSection index={1}>
          <div className={styles.emptyState}>
            <p className={styles.emptyTitle}>No workspace scanned yet</p>
            <p className={styles.emptyBody}>
              Choose files or a project folder above to map dependencies and see what changes could
              affect.
            </p>
          </div>
        </RevealSection>
      )}

      <RevealSection index={2}>
        <section className={styles.band} aria-labelledby="stewards-heading">
          <div className={styles.sectionHeader}>
            <div>
              <h2 id="stewards-heading" className={styles.sectionTitle}>
                Project Watchers
              </h2>
              <p className={styles.sectionDesc}>
                Read-only monitors that spot broken imports, outdated scans, or readiness issues and
                suggest follow-up missions without ever editing your files.
              </p>
            </div>
            {ws.runtimeTarget === 'local' && (
              <TapButton
                type="button"
                size="small"
                variant="primary"
                onClick={() => ws.createSteward(projectId)}
              >
                <Plus size={13} aria-hidden="true" />
                <span>Add watcher for {projectId || 'local-project'}</span>
              </TapButton>
            )}
          </div>

          <div className={styles.splitHalf}>
            <div className={styles.surface}>
              <h3 className="text-sm font-semibold text-[var(--color-text-1)]">
                Active watchers ({ws.stewards.length})
              </h3>
              {ws.stewards.length === 0 ? (
                <div className={`${styles.emptyState} mt-3`}>
                  <p className={styles.emptyTitle}>No watchers added yet</p>
                  <p className={styles.emptyBody}>
                    Add a read-only watcher to check architecture health, dependencies, and project
                    readiness.
                  </p>
                </div>
              ) : (
                <ul className="mt-3 flex flex-col">
                  {ws.stewards.map((steward) => (
                    <li key={steward.id} className={styles.dividerRow}>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="flex items-center gap-2 text-xs font-semibold text-[var(--color-text-1)]">
                          <StatusIndicatorDot tone={steward.enabled ? 'success' : 'muted'} />
                          <span>{steward.projectId}</span>
                        </span>
                        <span className={`${styles.mono} text-[var(--color-text-3)]`}>
                          {steward.readOnly ? 'read-only' : 'read-write'} ·{' '}
                          {steward.lastRunAt ? `checked ${formatRelativeTime(steward.lastRunAt)}` : 'never checked'}
                        </span>
                      </div>
                      <p className="text-xs text-[var(--color-text-2)]">
                        {steward.responsibilities.map(formatEnumLabel).join(' · ')}
                      </p>
                      {ws.runtimeTarget === 'local' && (
                        <div className="flex flex-wrap gap-2 pt-1">
                          <TapButton
                            type="button"
                            size="small"
                            variant="primary"
                            onClick={() => ws.runStewardCheck(steward)}
                          >
                            <Play size={12} aria-hidden="true" />
                            <span>Run check</span>
                          </TapButton>
                          <TapButton
                            type="button"
                            size="small"
                            onClick={() => ws.toggleSteward(steward)}
                          >
                            <Shield size={12} aria-hidden="true" />
                            <span>{steward.enabled ? 'Pause' : 'Enable'}</span>
                          </TapButton>
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className={styles.surface}>
              <h3 className="text-sm font-semibold text-[var(--color-text-1)]">
                Watcher alerts ({ws.findings.length})
              </h3>
              {ws.findings.length === 0 ? (
                <div className={`${styles.emptyState} mt-3`}>
                  <p className={styles.emptyTitle}>No issues flagged</p>
                  <p className={styles.emptyBody}>
                    Run a check after scanning files to catch outdated facts, circular imports, or
                    missing readiness checks.
                  </p>
                </div>
              ) : (
                <ul className="mt-3 flex flex-col">
                  {ws.findings.map((finding) => {
                    const tone = findingSeverityTone(finding.severity);
                    return (
                      <li key={finding.id} className={styles.dividerRow}>
                        <div className="flex items-start justify-between gap-2">
                          <span className="flex items-center gap-2 text-xs font-semibold text-[var(--color-text-1)]">
                            <AlertTriangle
                              size={13}
                              className={toneClass(tone)}
                              aria-hidden="true"
                            />
                            <span>{finding.summary}</span>
                          </span>
                          <span className={`${styles.mono} ${toneClass(tone)}`}>
                            {finding.severity}
                          </span>
                        </div>
                        <p className="text-xs text-[var(--color-text-2)]">{finding.detail}</p>
                        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--color-text-3)]">
                          <span className={styles.mono}>
                            {finding.projectId} · {formatEnumLabel(finding.responsibility)} ·{' '}
                            {finding.status}
                          </span>
                          {finding.missionId && (
                            <TapButton
                              type="button"
                              size="small"
                              onClick={() => {
                                ws.setSelectedMissionId(finding.missionId);
                                onNavigate('missions');
                              }}
                            >
                              <span>Open suggested mission</span>
                            </TapButton>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </div>
        </section>
      </RevealSection>
    </div>
  );
}
