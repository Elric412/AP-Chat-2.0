import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { motion } from 'framer-motion';
import {
  AlertTriangle,
  ArrowRight,
  Download,
  ExternalLink,
  FileText,
  FolderOpen,
  Github,
  Loader2,
  RefreshCw,
  Search,
  X,
} from 'lucide-react';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';
import { cn } from '@/lib/utils';
import { SegmentedTabs, type SegmentedTabItem } from '../workspace/SegmentedTabs';
import { fetchGitHubProjectSnapshot, type GitHubProjectSnapshot } from '../../research/github-sync';
import { apiClient } from '../../lib/api-client';
import { getResearchEngine } from '../../web/research-runtime';
import { renderDossierMarkdown } from '../../research/synthesize';
import { researchPdfBlob } from '../../research/pdf';
import { useAppStore } from '../../store';
import { getAnimSpeedProfile } from '../../lib/motion';
import type { ResearchInspection, ResearchProject } from '../../research/types';
import modalStyles from '../workspace/WorkspaceModal.module.css';
import styles from './ResearchWorkspace.module.css';

interface SelectedProject {
  project: ResearchProject;
  inspection: ResearchInspection;
}

function downloadBlob(name: string, blob: Blob): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = name;
  anchor.click();
  URL.revokeObjectURL(url);
}

function updatedLabel(at: number): string {
  return new Date(at).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

interface ResearchWorkspaceProps {
  projectName?: string | null;
}

export function ResearchWorkspace({ projectName }: ResearchWorkspaceProps): JSX.Element {
  const animSpeed = useAppStore((s) => s.animSpeed);
  const profile = getAnimSpeedProfile(animSpeed);
  const isInstant = animSpeed === 'instant';

  const [projects, setProjects] = useState<ResearchProject[]>([]);
  const [selected, setSelected] = useState<SelectedProject | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [scope, setScope] = useState<'all' | 'project'>('all');
  const [followUp, setFollowUp] = useState('');
  const [syncOpen, setSyncOpen] = useState(false);
  const [repoUrl, setRepoUrl] = useState('');
  const [syncing, setSyncing] = useState(false);
  const [snapshot, setSnapshot] = useState<GitHubProjectSnapshot | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);

  useEffect(() => {
    if (!projectName && scope === 'project') {
      setScope('all');
    }
  }, [projectName, scope]);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      let list: ResearchProject[] = [];
      try {
        list = await apiClient.listResearchProjects();
      } catch {
        list = await getResearchEngine().listProjects();
      }
      setProjects(list.toSorted((a, b) => b.updatedAt - a.updatedAt));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Research projects could not be loaded.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const openProject = async (project: ResearchProject): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      let inspection: ResearchInspection | null = null;
      try {
        inspection = await apiClient.getResearchInspection(project.latestRunId);
      } catch {
        inspection = null;
      }
      if (!inspection) {
        inspection = await getResearchEngine().inspect(project.latestRunId);
      }
      if (!inspection) {
        setError('The latest run for this research project could not be found.');
        return;
      }
      setSelected({ project, inspection });
      setSnapshot(null);
      setSyncError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'The report could not be opened.');
    } finally {
      setBusy(false);
    }
  };

  const continueProject = async (): Promise<void> => {
    if (!selected) return;
    setBusy(true);
    setError(null);
    try {
      let runId: string | null = null;
      let inspection: ResearchInspection | null = null;
      try {
        const continuation = await apiClient.continueResearchProject(
          selected.project.projectId,
          followUp.trim() || undefined,
        );
        runId = continuation.runId;
        const maxWaitMs = 15000;
        const start = Date.now();
        while (Date.now() - start < maxWaitMs) {
          await new Promise((r) => setTimeout(r, 1000));
          const state = await apiClient.getResearchInspection(runId).catch(() => null);
          if (state && (state.stage === 'completed' || state.stage === 'failed' || state.dossier)) {
            inspection = state;
            break;
          }
        }
        if (!inspection && runId) {
          inspection = await apiClient.getResearchInspection(runId).catch(() => null);
        }
      } catch {
        const outcome = await getResearchEngine().continueProject({
          projectId: selected.project.projectId,
          ...(followUp.trim() ? { objective: followUp.trim() } : {}),
        });
        if (!outcome.ok) {
          setError(outcome.error);
          return;
        }
        runId = outcome.run.runId;
        inspection = await getResearchEngine().inspect(runId);
      }

      if (inspection && runId) {
        setSelected({
          project: {
            ...selected.project,
            latestRunId: runId,
            runIds: [...selected.project.runIds, runId].slice(-20),
            updatedAt: inspection.updatedAt || Date.now(),
          },
          inspection,
        });
      }
      setFollowUp('');
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'The research project could not be continued.');
    } finally {
      setBusy(false);
    }
  };

  const syncProject = async (): Promise<void> => {
    if (!repoUrl.trim()) {
      setSyncError('Enter a GitHub repository URL.');
      return;
    }
    setSyncing(true);
    setSyncError(null);
    try {
      const next = await fetchGitHubProjectSnapshot(repoUrl);
      setSnapshot(next);
      setSyncOpen(false);
      setRepoUrl('');
    } catch (cause) {
      setSyncError(cause instanceof Error ? cause.message : 'The repository could not be synced.');
    } finally {
      setSyncing(false);
    }
  };

  const filteredProjects = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return projects.filter((project) => {
      if (scope === 'project' && projectName) {
        const hay = `${project.title} ${project.objective}`.toLowerCase();
        if (!hay.includes(projectName.toLowerCase())) return false;
      }
      if (!q) return true;
      return `${project.title} ${project.objective}`.toLowerCase().includes(q);
    });
  }, [projects, searchQuery, scope, projectName]);

  const scopeTabs: ReadonlyArray<SegmentedTabItem<'all' | 'project'>> = useMemo(() => {
    if (!projectName) return [];
    const matched = projects.filter((p) => `${p.title} ${p.objective}`.toLowerCase().includes(projectName.toLowerCase())).length;
    return [
      { id: 'all', label: 'All sessions', count: projects.length },
      { id: 'project', label: projectName, count: matched },
    ];
  }, [projectName, projects]);

  const dossier = selected?.inspection.dossier;
  const findings = dossier?.keyFindings ?? [];
  const sources = dossier?.sources ?? [];
  const enterSec = isInstant ? 0.001 : profile.enterMs / 1000;

  return (
    <div className={styles.workspace}>
      <div className={styles.toolbar}>
        <div className={styles.toolbarLeft}>
          <label className={styles.searchWrap}>
            <Search size={13} aria-hidden="true" />
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search research reports…"
              aria-label="Search research reports"
            />
          </label>
          {scopeTabs.length > 0 && (
            <SegmentedTabs
              tabs={scopeTabs}
              value={scope}
              onChange={setScope}
              layoutId="studio-research-scope"
              ariaLabel="Filter research by project"
              size="compact"
            />
          )}
        </div>

        <div className={styles.toolbarActions}>
          <button type="button" className={styles.iconBtn} onClick={() => void load()} aria-label="Refresh research projects">
            <RefreshCw size={14} className={loading ? styles.spinning : undefined} aria-hidden="true" />
          </button>
          <Link to="/" className={styles.primaryLink}>
            Start research chat <ArrowRight size={13} aria-hidden="true" />
          </Link>
        </div>
      </div>

      {error && (
        <div className={styles.errorBanner} role="alert">
          <span>{error}</span>
          <button type="button" className={styles.dismissBtn} onClick={() => setError(null)} aria-label="Dismiss error">
            <X size={13} aria-hidden="true" />
          </button>
        </div>
      )}

      {!loading && projects.length === 0 ? (
        <div className={styles.emptyStage}>
          <span className={styles.emptyIcon}>
            <FolderOpen size={20} aria-hidden="true" />
          </span>
          <h2>No research projects yet</h2>
          <p>
            Run Research mode in any conversation to preserve claims, evidence sources, and revalidation reports
            here—either linked to a project or standalone.
          </p>
          <Link to="/" className={styles.primaryLink}>
            Start a research chat <ArrowRight size={14} aria-hidden="true" />
          </Link>
        </div>
      ) : (
        <div className={styles.layout}>
          <section className={styles.list} aria-label="Research projects">
            {loading && projects.length === 0 ? (
              <p className={styles.muted}>Loading research projects…</p>
            ) : filteredProjects.length === 0 ? (
              <p className={styles.muted}>No matching research sessions.</p>
            ) : (
              filteredProjects.map((project) => {
                const active = selected?.project.projectId === project.projectId;
                return (
                  <button
                    key={project.projectId}
                    type="button"
                    className={styles.card}
                    data-active={active}
                    onClick={() => void openProject(project)}
                    disabled={busy}
                  >
                    {active && (
                      <motion.span
                        layoutId="studio-research-active"
                        className={styles.activeEdge}
                        aria-hidden="true"
                        transition={profile.spring}
                      />
                    )}
                    <span className={styles.cardIcon}>
                      <FileText size={15} aria-hidden="true" />
                    </span>
                    <span className={styles.cardBody}>
                      <strong>{project.title || project.objective}</strong>
                      <span className={styles.cardObjective}>{project.objective}</span>
                      <span className={styles.meta}>
                        {project.runIds.length} run{project.runIds.length === 1 ? '' : 's'} · {updatedLabel(project.updatedAt)}
                      </span>
                    </span>
                  </button>
                );
              })
            )}
          </section>

          <aside className={styles.report} aria-label="Selected research report">
            {!selected ? (
              <div className={styles.emptyStage}>
                <FileText size={20} aria-hidden="true" />
                <h2>Select a research project</h2>
                <p>Open a dossier to inspect verified findings, sources, exports, or continue with a follow-up question.</p>
              </div>
            ) : (
              <motion.div
                key={selected.inspection.runId}
                className={styles.section}
                initial={isInstant ? false : { opacity: 0, y: profile.travelPx }}
                animate={{ opacity: 1, y: 0, transition: { duration: enterSec, ease: profile.easeOut } }}
              >
                <header className={styles.reportHeader}>
                  <div>
                    <span className={styles.reportStage}>{selected.inspection.stage.replace(/_/g, ' ')}</span>
                    <h2>{selected.project.title || selected.project.objective}</h2>
                    <p>{selected.inspection.contract.objective}</p>
                  </div>
                  <div className={styles.reportHeaderRight}>
                    <span className={styles.reportCount}>
                      {findings.length} finding{findings.length === 1 ? '' : 's'}
                    </span>
                    {selected.inspection.conversationId && (
                      <Link className={styles.ghostBtn} to={`/chat/${selected.inspection.conversationId}`}>
                        Open in chat <ArrowRight size={13} aria-hidden="true" />
                      </Link>
                    )}
                  </div>
                </header>

                <p className={styles.summary}>
                  {dossier?.executiveSummary || 'This run does not have a synthesized report yet.'}
                </p>

                {findings.length > 0 && (
                  <section className={styles.section}>
                    <h3>Key findings</h3>
                    <ul className={styles.findings}>
                      {findings.map((finding) => (
                        <li key={finding.claimId}>
                          <span className={styles.claimStatus} data-status={finding.status}>
                            {finding.status}
                          </span>
                          <span>{finding.statement}</span>
                          {finding.sources.length > 0 && (
                            <span className={styles.findingSources}>
                              {finding.sources.map((source) => (
                                <a key={source.url} href={source.url} target="_blank" rel="noreferrer">
                                  {source.domain || source.title}
                                </a>
                              ))}
                            </span>
                          )}
                        </li>
                      ))}
                    </ul>
                  </section>
                )}

                {sources.length > 0 && (
                  <section className={styles.section}>
                    <h3>Sources</h3>
                    <ul className={styles.sources}>
                      {sources.map((source) => (
                        <li key={source.url}>
                          <a href={source.url} target="_blank" rel="noreferrer">
                            {source.title}
                          </a>
                          <span>
                            {source.domain}
                            {source.publishedAt ? ` · ${source.publishedAt.slice(0, 10)}` : ''}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </section>
                )}

                <div className={styles.actions}>
                  <button
                    type="button"
                    className={styles.actionBtn}
                    onClick={() => {
                      const text = dossier
                        ? renderDossierMarkdown(dossier)
                        : `${selected.inspection.contract.objective}\n\nNo synthesized report is available yet.`;
                      downloadBlob(
                        `research-${selected.inspection.runId.slice(0, 8)}.md`,
                        new Blob([text], { type: 'text/markdown;charset=utf-8' }),
                      );
                    }}
                  >
                    <Download size={13} aria-hidden="true" /> Markdown
                  </button>
                  <button
                    type="button"
                    className={styles.actionBtn}
                    onClick={() => {
                      const text = dossier
                        ? renderDossierMarkdown(dossier)
                        : `${selected.inspection.contract.objective}\n\nNo synthesized report is available yet.`;
                      downloadBlob(
                        `research-${selected.inspection.runId.slice(0, 8)}.pdf`,
                        researchPdfBlob(text, selected.project.title),
                      );
                    }}
                  >
                    <Download size={13} aria-hidden="true" /> PDF
                  </button>
                  <button
                    type="button"
                    className={styles.actionBtn}
                    onClick={() => {
                      setSyncError(null);
                      setSyncOpen(true);
                    }}
                  >
                    <Github size={13} aria-hidden="true" /> Sync GitHub
                  </button>
                </div>

                {snapshot && (
                  <section className={styles.github} aria-label="GitHub repository">
                    <header className={styles.githubHeader}>
                      <a className={styles.githubRepo} href={snapshot.target.url} target="_blank" rel="noreferrer">
                        <Github size={14} aria-hidden="true" />
                        {snapshot.fullName}
                        <ExternalLink size={12} aria-hidden="true" />
                      </a>
                      <span className={styles.githubSynced}>Synced {updatedLabel(snapshot.fetchedAt)}</span>
                    </header>
                    <div className={styles.githubStats}>
                      <span>{snapshot.stars.toLocaleString()} stars</span>
                      <span>{snapshot.openIssues.toLocaleString()} open issues</span>
                      <span>Default branch {snapshot.defaultBranch}</span>
                      {snapshot.pushedAt && <span>Last push {snapshot.pushedAt.slice(0, 10)}</span>}
                    </div>
                    {snapshot.description && <p className={styles.githubDescription}>{snapshot.description}</p>}
                    {snapshot.readme ? (
                      <pre className={styles.readme}>{snapshot.readme}</pre>
                    ) : (
                      <p className={styles.githubDescription}>No README found on the default branch.</p>
                    )}
                  </section>
                )}

                <section className={styles.continue}>
                  <h3>Continue this investigation</h3>
                  <p>Ask what changed. The new run revalidates earlier findings and preserves lineage.</p>
                  <div className={styles.continueRow}>
                    <input
                      value={followUp}
                      onChange={(event) => setFollowUp(event.target.value)}
                      placeholder="What changed since the last report?"
                      aria-label="Follow-up question"
                      onKeyDown={(event) => {
                        if (event.key === 'Enter' && !busy && !event.nativeEvent.isComposing && event.keyCode !== 229) void continueProject();
                      }}
                    />
                    <button type="button" onClick={() => void continueProject()} disabled={busy}>
                      {busy ? 'Working…' : 'Continue'}
                    </button>
                  </div>
                </section>
              </motion.div>
            )}
          </aside>
        </div>
      )}

      <Dialog
        open={syncOpen}
        onOpenChange={(open) => {
          if (!syncing) {
            setSyncOpen(open);
            if (!open) setSyncError(null);
          }
        }}
      >
        <DialogContent className={modalStyles.dialogCompact}>
          <DialogHeader className={cn('flex-row space-y-0', modalStyles.header)}>
            <span className={modalStyles.headerIcon} aria-hidden="true">
              <Github size={16} />
            </span>
            <div className={modalStyles.headerText}>
              <DialogTitle className={modalStyles.title}>Sync with GitHub</DialogTitle>
              <DialogDescription className={modalStyles.description}>
                Fetch the latest README and repository metadata directly from GitHub.
              </DialogDescription>
            </div>
          </DialogHeader>
          <form
            className={modalStyles.form}
            aria-busy={syncing}
            onSubmit={(event) => {
              event.preventDefault();
              void syncProject();
            }}
          >
            <DialogBody className={modalStyles.body}>
              <div className={modalStyles.fieldGroup}>
                <label className={modalStyles.fieldLabel} htmlFor="github-repo-url">
                  Repository URL
                </label>
                <input
                  id="github-repo-url"
                  className={modalStyles.input}
                  value={repoUrl}
                  onChange={(event) => setRepoUrl(event.target.value)}
                  placeholder="https://github.com/owner/repo"
                  disabled={syncing}
                />
                <p className={modalStyles.hint}>
                  Paste a full GitHub repository URL or <code>owner/repo</code> slug.
                </p>
              </div>
            </DialogBody>
            <DialogFooter className={cn('sm:flex-col sm:items-stretch', modalStyles.footer)}>
              {syncError && (
                <p className={modalStyles.errorBox} role="alert">
                  <AlertTriangle size={14} aria-hidden="true" />
                  <span>{syncError}</span>
                </p>
              )}
              <div className={modalStyles.footerActions}>
                <button
                  type="button"
                  className={modalStyles.cancelBtn}
                  onClick={() => setSyncOpen(false)}
                  disabled={syncing}
                >
                  Cancel
                </button>
                <button type="submit" className={modalStyles.submitBtn} disabled={syncing || !repoUrl.trim()}>
                  {syncing ? <Loader2 size={14} className={modalStyles.spin} /> : <Github size={14} aria-hidden="true" />}
                  {syncing ? 'Syncing…' : 'Sync repository'}
                </button>
              </div>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
