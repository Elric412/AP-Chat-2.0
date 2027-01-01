import { useCallback, useEffect, useMemo, useState } from 'react';
import { AnimatePresence, LayoutGroup, motion, useReducedMotion } from 'framer-motion';
import {
  Activity,
  AlertTriangle,
  Boxes,
  ChevronRight,
  FileCode2,
  FolderPlus,
  GitBranch,
  Loader2,
  Network,
  RefreshCw,
  Search,
  Sparkles,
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
import { useAppStore } from '../../store';
import { apiClient } from '../../lib/api-client';
import { getAnimSpeedProfile, prefersReducedMotion } from '../../lib/motion';
import modalStyles from '../workspace/WorkspaceModal.module.css';
import styles from './ProjectsWorkspace.module.css';

export interface ProjectRecord {
  id: string;
  name: string;
  description: string;
  source: { kind: string; locator: string; branch?: string | null };
  languages: string[];
  frameworks: string[];
  updatedAt: number;
}

export interface IndexSummary {
  status: string;
  revisionId: string | null;
  sourceRevision: string | null;
  indexedAt: number | null;
  fileCount: number;
  symbolCount: number;
  edgeCount: number;
  testFileCount: number;
  languages: string[];
  stale: boolean;
  staleReason: string | null;
  error: string | null;
  durationMs: number | null;
}

export interface ProjectStatus {
  project: ProjectRecord;
  index: IndexSummary;
  freshness: { stale: boolean; reason: string | null };
}

interface SearchHit {
  kind: string;
  path: string;
  line: number | null;
  name: string;
  score: number;
  reason: string;
  symbolId?: string;
}

interface FilePreview {
  path: string;
  language: string;
  totalLines: number;
  startLine: number;
  endLine: number;
  text: string;
  revision: string | null;
  stale: boolean;
}

interface ImpactReport {
  target: { kind: string; ref: string };
  directDependents: Array<{ path: string; confidence: number }>;
  referencingSymbols: Array<{ file: string; name: string; confidence: number }>;
  relatedTests: Array<{ path: string; confidence: number; reason: string }>;
  publicInterfaces: Array<{ name: string; kind: string; file: string }>;
  transitivelyAffected: Array<{ path: string; depth: number }>;
  coverage: { semanticIndex: boolean; note: string };
  confidence: string;
}

interface ArchitectureReport {
  modules: Array<{ directory: string; files: number; symbols: number; inbound: number }>;
  entryPoints: Array<{ path: string; reason: string }>;
  mostImported: Array<{ path: string; importers: number }>;
  testCoverage: { testFiles: number; testedFiles: number; untestedSources: string[] };
  languages: Array<{ language: string; files: number }>;
  packages: string[];
}

interface IndexEvent {
  at: number;
  revisionId: string;
  changed: number;
  added: number;
  removed: number;
  durationMs: number;
}

type SemanticPhase = 'absent' | 'awaiting_consent' | 'queued' | 'indexing' | 'ready' | 'stale' | 'failed' | 'cancelled';

interface SemanticStatus {
  projectId: string;
  sourceKind: string;
  supported: boolean;
  unsupportedReason: string | null;
  workspaceRoot: string | null;
  runtime: {
    availability: string;
    reason: string | null;
    executable: string | null;
    version: string | null;
    pinnedVersion: string;
    supportedRange: string;
    protocolEra: 'modern' | 'legacy' | null;
    connection: string;
    tools: string[];
    searchTool: string | null;
  };
  index: {
    phase: SemanticPhase;
    consent: string;
    embeddingMode: 'local' | 'remote' | null;
    model: string | null;
    sourceRevision: string | null;
    jobId: string | null;
    progress: { phase: string; processed: number; total: number } | null;
    indexedFiles: number | null;
    skippedFiles: number | null;
    storageBytes: number | null;
    startedAt: number | null;
    updatedAt: number | null;
    completedAt: number | null;
    error: string | null;
    remoteConsent: string;
    verified: boolean;
    lastSearchAt: number | null;
  };
  consistency: { structuralRevision: string | null; semanticRevision: string | null; aligned: boolean; note: string | null };
  models: Array<{ id: string; label: string; kind: 'local' | 'remote'; note: string }>;
}

type ProjectTab = 'overview' | 'explorer' | 'architecture' | 'activity' | 'semantic';

const PROJECT_TABS: ReadonlyArray<SegmentedTabItem<ProjectTab>> = [
  { id: 'overview', label: 'Overview' },
  { id: 'explorer', label: 'Explorer' },
  { id: 'architecture', label: 'Architecture' },
  { id: 'activity', label: 'Activity' },
  { id: 'semantic', label: 'Semantic' },
];

interface ProjectsWorkspaceProps {
  activeProjectId: string | null;
  onSelectProjectId: (id: string | null) => void;
  onProjectsLoaded?: (projects: ProjectStatus[]) => void;
  createTrigger?: number;
}

export function ProjectsWorkspace({
  activeProjectId,
  onSelectProjectId,
  onProjectsLoaded,
  createTrigger = 0,
}: ProjectsWorkspaceProps): JSX.Element {
  const animSpeed = useAppStore((s) => s.animSpeed);
  const reduced = useReducedMotion();
  const profile = useMemo(() => getAnimSpeedProfile(animSpeed), [animSpeed]);
  const isInstant = Boolean(reduced) || animSpeed === 'instant' || prefersReducedMotion();
  const enterSec = isInstant ? 0.001 : Math.max(0.14, Number((profile.enterMs / 1000).toFixed(3)));
  const exitSec = isInstant ? 0.001 : Math.max(0.085, Number((profile.exitMs / 1000).toFixed(3)));

  const [projects, setProjects] = useState<ProjectStatus[]>([]);
  const [events, setEvents] = useState<IndexEvent[]>([]);
  const [tab, setTab] = useState<ProjectTab>('overview');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [filterQuery, setFilterQuery] = useState('');

  const [createOpen, setCreateOpen] = useState(false);
  const [form, setForm] = useState({ name: '', kind: 'github' as 'github' | 'server', locator: '', branch: '' });
  const [createError, setCreateError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [preview, setPreview] = useState<FilePreview | null>(null);
  const [impact, setImpact] = useState<ImpactReport | null>(null);
  const [architecture, setArchitecture] = useState<ArchitectureReport | null>(null);

  const [semantic, setSemantic] = useState<SemanticStatus | null>(null);
  const [semanticBusy, setSemanticBusy] = useState<string | null>(null);
  const [semanticConsentOpen, setSemanticConsentOpen] = useState(false);
  const [semanticRebuild, setSemanticRebuild] = useState(false);
  const [semanticRemoveOpen, setSemanticRemoveOpen] = useState(false);
  const [semanticModel, setSemanticModel] = useState('local/potion-code-16m-v2');
  const [semanticRemoteConsent, setSemanticRemoteConsent] = useState(false);

  useEffect(() => {
    if (createTrigger <= 0) return;
    setCreateOpen(true);
  }, [createTrigger]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    if (params.get('new') !== '1') return;
    params.delete('new');
    const nextQuery = params.toString();
    const nextUrl = `${window.location.pathname}${nextQuery ? `?${nextQuery}` : ''}${window.location.hash}`;
    window.history.replaceState(null, '', nextUrl);
    setCreateOpen(true);
  }, []);

  const request = useCallback(async <T,>(path: string, init: RequestInit = {}): Promise<T | null> => {
    try {
      const response = await fetch(path, {
        ...init,
        headers: { ...apiClient.getAuthHeaders(), 'content-type': 'application/json', ...(init.headers ?? {}) },
      });
      const text = await response.text();
      const payload = text ? JSON.parse(text) : {};
      if (!response.ok) {
        throw new Error(payload?.error?.message ?? `Request failed (${response.status})`);
      }
      setError(null);
      return payload as T;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      return null;
    }
  }, []);

  const loadProjects = useCallback(async () => {
    setLoading(true);
    try {
      const payload = await request<{ projects: ProjectStatus[] }>('/api/projects');
      if (payload) {
        setProjects(payload.projects);
        onProjectsLoaded?.(payload.projects);
        if (payload.projects.length === 0) {
          onSelectProjectId(null);
        } else if (!activeProjectId || !payload.projects.some((p) => p.project.id === activeProjectId)) {
          onSelectProjectId(payload.projects[0].project.id);
        }
      }
    } finally {
      setLoading(false);
    }
  }, [activeProjectId, onProjectsLoaded, onSelectProjectId, request]);

  useEffect(() => {
    void loadProjects();
  }, [loadProjects]);

  const active = projects.find((entry) => entry.project.id === activeProjectId) ?? projects[0] ?? null;
  const projectId = active?.project.id ?? null;

  const loadDetail = useCallback(async () => {
    if (!projectId) return;
    const payload = await request<{ status: ProjectStatus; events: IndexEvent[] }>(`/api/projects/${projectId}`);
    if (payload) {
      setProjects((current) => current.map((entry) => (entry.project.id === projectId ? payload.status : entry)));
      setEvents(payload.events);
    }
  }, [projectId, request]);

  useEffect(() => {
    void loadDetail();
    setHits([]);
    setPreview(null);
    setImpact(null);
    setArchitecture(null);
    setSemantic(null);
  }, [loadDetail]);

  const createProject = async (): Promise<void> => {
    if (!form.name.trim() || !form.locator.trim()) {
      setCreateError('Enter a project name and source location.');
      return;
    }
    setCreating(true);
    setCreateError(null);
    try {
      const response = await fetch('/api/projects', {
        method: 'POST',
        headers: { ...apiClient.getAuthHeaders(), 'content-type': 'application/json' },
        body: JSON.stringify({
          name: form.name.trim(),
          source: { kind: form.kind, locator: form.locator.trim(), branch: form.branch.trim() || null },
        }),
      });
      const text = await response.text();
      const payload = text ? (JSON.parse(text) as { project?: ProjectRecord; error?: { message?: string } }) : {};
      if (!response.ok || !payload.project) {
        throw new Error(payload?.error?.message ?? `Request failed (${response.status})`);
      }
      setForm({ name: '', kind: form.kind, locator: '', branch: '' });
      setCreateOpen(false);
      onSelectProjectId(payload.project.id);
      await loadProjects();
    } catch (cause) {
      setCreateError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setCreating(false);
    }
  };

  const indexProject = async (force: boolean): Promise<void> => {
    if (!projectId) return;
    setBusy('index');
    try {
      await request(`/api/projects/${projectId}/${force ? 'refresh' : 'index'}`, { method: 'POST' });
      await loadProjects();
      await loadDetail();
    } finally {
      setBusy(null);
    }
  };

  const search = async (): Promise<void> => {
    if (!projectId || !query.trim()) return;
    setBusy('search');
    try {
      const payload = await request<{ hits: SearchHit[] }>(`/api/projects/${projectId}/search?q=${encodeURIComponent(query)}`);
      if (payload) setHits(payload.hits);
    } finally {
      setBusy(null);
    }
  };

  const openFile = async (path: string, start?: number, end?: number): Promise<void> => {
    if (!projectId) return;
    const params = new URLSearchParams({ path });
    if (start) params.set('start', String(Math.max(1, start - 5)));
    if (end) params.set('end', String(end + 5));
    const payload = await request<FilePreview>(`/api/projects/${projectId}/file?${params.toString()}`);
    if (payload) setPreview(payload);
  };

  const loadImpact = async (ref: string, kind: 'file' | 'symbol'): Promise<void> => {
    if (!projectId) return;
    const payload = await request<ImpactReport>(`/api/projects/${projectId}/impact?ref=${encodeURIComponent(ref)}&kind=${kind}`);
    if (payload) setImpact(payload);
  };

  const loadArchitecture = useCallback(async (): Promise<void> => {
    if (!projectId) return;
    const payload = await request<ArchitectureReport>(`/api/projects/${projectId}/architecture`);
    if (payload) setArchitecture(payload);
  }, [projectId, request]);

  useEffect(() => {
    if (tab === 'architecture') {
      void loadArchitecture();
    }
  }, [tab, loadArchitecture]);

  const loadSemantic = useCallback(async (): Promise<void> => {
    if (!projectId) return;
    const payload = await request<SemanticStatus>(`/api/projects/${projectId}/semantic`);
    if (payload) setSemantic(payload);
  }, [projectId, request]);

  useEffect(() => {
    if (tab === 'semantic') void loadSemantic();
  }, [tab, loadSemantic]);

  const semanticRunning = semantic?.index.phase === 'queued' || semantic?.index.phase === 'indexing';

  useEffect(() => {
    if (!semanticRunning) return;
    const timer = setInterval(() => void loadSemantic(), 1_200);
    return () => clearInterval(timer);
  }, [semanticRunning, loadSemantic]);

  const openSemanticConsent = (rebuild: boolean): void => {
    setSemanticModel(semantic?.index.model ?? 'local/potion-code-16m-v2');
    setSemanticRemoteConsent(false);
    setSemanticRebuild(rebuild);
    setSemanticConsentOpen(true);
  };

  const startSemanticIndex = async (): Promise<void> => {
    if (!projectId) return;
    setSemanticBusy('index');
    setSemanticConsentOpen(false);
    try {
      const remote = semanticModel.startsWith('local/') ? false : true;
      const payload = await request<SemanticStatus>(`/api/projects/${projectId}/semantic/index`, {
        method: 'POST',
        body: JSON.stringify({
          confirm: true,
          model: semanticModel,
          embeddingMode: remote ? 'remote' : 'local',
          remoteConsent: remote ? semanticRemoteConsent : false,
          rebuild: semanticRebuild,
        }),
      });
      if (payload) setSemantic(payload);
    } finally {
      setSemanticBusy(null);
    }
  };

  const cancelSemanticIndex = async (): Promise<void> => {
    if (!projectId) return;
    setSemanticBusy('cancel');
    try {
      const payload = await request<SemanticStatus>(`/api/projects/${projectId}/semantic/cancel`, { method: 'POST' });
      if (payload) setSemantic(payload);
    } finally {
      setSemanticBusy(null);
    }
  };

  const removeSemanticIndex = async (): Promise<void> => {
    if (!projectId) return;
    setSemanticBusy('remove');
    try {
      const payload = await request<SemanticStatus>(`/api/projects/${projectId}/semantic?confirm=true`, { method: 'DELETE' });
      if (payload) setSemantic(payload);
    } finally {
      setSemanticBusy(null);
    }
  };

  const removeProject = async (id: string): Promise<void> => {
    await request(`/api/projects/${id}`, { method: 'DELETE' });
    onSelectProjectId(null);
    await loadProjects();
  };

  const filteredProjects = useMemo(() => {
    const q = filterQuery.trim().toLowerCase();
    if (!q) return projects;
    return projects.filter(
      (entry) =>
        entry.project.name.toLowerCase().includes(q) ||
        entry.project.source.locator.toLowerCase().includes(q),
    );
  }, [projects, filterQuery]);

  return (
    <div className={styles.workspace}>
      <AnimatePresence initial={false}>
        {error && (
          <motion.div
            className={styles.errorBanner}
            role="alert"
            initial={isInstant ? false : { opacity: 0, y: -4 }}
            animate={{ opacity: 1, y: 0, transition: { duration: enterSec, ease: profile.easeOut } }}
            exit={{ opacity: 0, y: -4, transition: { duration: isInstant ? 0.001 : 0.12 } }}
          >
            <span className={styles.errorMain}>
              <AlertTriangle size={14} aria-hidden="true" />
              <span>{error}</span>
            </span>
            <button type="button" className={styles.dismissBtn} onClick={() => setError(null)} aria-label="Dismiss error">
              <X size={13} aria-hidden="true" />
            </button>
          </motion.div>
        )}
      </AnimatePresence>

      {!loading && projects.length === 0 ? (
        <div className={styles.emptyStage}>
          <span className={styles.emptyIcon}>
            <Boxes size={20} aria-hidden="true" />
          </span>
          <h2>No projects indexed yet</h2>
          <p>
            Connect a GitHub repository or server workspace to build a revision-aware symbol index, explore change
            impact, and share context across runs and research.
          </p>
          <div className={styles.actions}>
            <button type="button" className={styles.primaryBtn} onClick={() => setCreateOpen(true)}>
              <FolderPlus size={14} aria-hidden="true" />
              Add project
            </button>
            <button type="button" className={styles.ghostBtn} onClick={() => void loadProjects()}>
              <RefreshCw size={14} aria-hidden="true" />
              Refresh
            </button>
          </div>
        </div>
      ) : (
        <div className={styles.layout}>
          <aside className={styles.rail} aria-label="Workspace projects">
            <div className={styles.railTop}>
              <span className={styles.railCount}>
                {projects.length} project{projects.length === 1 ? '' : 's'}
              </span>
              <div className={styles.railControls}>
                <button
                  type="button"
                  className={styles.iconBtn}
                  onClick={() => void loadProjects()}
                  aria-label="Refresh projects"
                  title="Refresh projects"
                >
                  <RefreshCw size={13} className={loading ? styles.spinning : undefined} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className={styles.primaryBtn}
                  onClick={() => setCreateOpen(true)}
                >
                  <FolderPlus size={13} aria-hidden="true" />
                  New project
                </button>
              </div>
            </div>

            <label className={styles.searchWrap}>
              <Search size={13} aria-hidden="true" />
              <input
                type="search"
                value={filterQuery}
                onChange={(e) => setFilterQuery(e.target.value)}
                placeholder="Filter projects…"
                aria-label="Filter projects"
              />
            </label>

            <div className={styles.list}>
              {filteredProjects.length === 0 ? (
                <p className={styles.muted}>No matching projects.</p>
              ) : (
                <AnimatePresence initial={false}>
                  {filteredProjects.map((entry) => {
                    const isActive = entry.project.id === projectId;
                    return (
                      <motion.div
                        key={entry.project.id}
                        className="w-full"
                        initial={isInstant ? false : { opacity: 0, y: 5 }}
                        animate={{
                          opacity: 1,
                          y: 0,
                          transition: isInstant
                            ? { duration: 0.001 }
                            : { duration: enterSec, ease: profile.easeOut },
                        }}
                        exit={
                          isInstant
                            ? { opacity: 0, transition: { duration: 0.001 } }
                            : {
                                opacity: 0,
                                y: -3,
                                transition: { duration: exitSec, ease: profile.easeOut },
                              }
                        }
                      >
                        <button
                          type="button"
                          className={styles.projectCard}
                          data-active={isActive}
                          onClick={() => onSelectProjectId(entry.project.id)}
                        >
                          {isActive && (
                            <motion.span
                              layoutId="studio-project-rail-active"
                              className={styles.activeEdge}
                              aria-hidden="true"
                              transition={isInstant ? { duration: 0.001 } : profile.spring}
                            />
                          )}
                          <span className={styles.projectName}>{entry.project.name}</span>
                          <span className={styles.projectMeta}>
                            {entry.project.source.kind === 'github' ? <GitBranch size={11} aria-hidden="true" /> : <Boxes size={11} aria-hidden="true" />}
                            {entry.project.source.locator}
                          </span>
                          <span className={styles.projectMeta}>
                            {entry.index.fileCount} files · {entry.index.symbolCount} symbols
                            {entry.index.stale ? ' · stale' : ''}
                          </span>
                        </button>
                      </motion.div>
                    );
                  })}
                </AnimatePresence>
              )}
            </div>
          </aside>

          <section className={styles.detail} aria-label="Project intelligence detail">
            {!active ? (
              <div className={styles.emptyStage}>
                <h2>Select a project</h2>
                <p>Pick a project from the list or add a new workspace repository.</p>
              </div>
            ) : (
              <motion.div
                key={active.project.id}
                className={styles.detailCard}
                initial={isInstant ? false : { opacity: 0, y: profile.travelPx }}
                animate={{ opacity: 1, y: 0, transition: { duration: enterSec, ease: profile.easeOut } }}
              >
                <div className={styles.detailHead}>
                  <div className={styles.detailTitle}>
                    <h2>{active.project.name}</h2>
                    <p>
                      {active.project.source.kind} · {active.project.source.locator}
                      {active.project.source.branch ? ` @ ${active.project.source.branch}` : ''}
                    </p>
                  </div>
                  <div className={styles.actions}>
                    <button type="button" className={styles.primaryBtn} onClick={() => void indexProject(false)} disabled={busy !== null}>
                      <Sparkles size={13} aria-hidden="true" />
                      {busy === 'index' ? 'Indexing…' : 'Index'}
                    </button>
                    <button type="button" className={styles.ghostBtn} onClick={() => void indexProject(true)} disabled={busy !== null}>
                      <RefreshCw size={13} aria-hidden="true" />
                      Rebuild
                    </button>
                    <button type="button" className={styles.dangerBtn} onClick={() => void removeProject(active.project.id)}>
                      Remove
                    </button>
                  </div>
                </div>

                <div className={styles.metricsStrip}>
                  <MetricCell label="Status" value={active.index.status} />
                  <MetricCell label="Files" value={active.index.fileCount} />
                  <MetricCell label="Symbols" value={active.index.symbolCount} />
                  <MetricCell label="Edges" value={active.index.edgeCount} />
                  <MetricCell label="Tests" value={active.index.testFileCount} />
                  <MetricCell label="Revision" value={active.index.sourceRevision?.slice(0, 8) ?? '—'} />
                </div>

                {active.index.stale && (
                  <p className={styles.warningNote}>
                    <AlertTriangle size={14} aria-hidden="true" />
                    <span>
                      The index is stale: {active.index.staleReason ?? 'the workspace moved'}. Re-index before relying on
                      exact line numbers.
                    </span>
                  </p>
                )}

                {active.index.error && (
                  <p className={styles.errorBanner} role="alert">
                    Last indexing error: {active.index.error}
                  </p>
                )}

                <SegmentedTabs
                  tabs={PROJECT_TABS}
                  value={tab}
                  onChange={setTab}
                  layoutId="project-detail-subtabs"
                  ariaLabel="Project inspector sections"
                  size="compact"
                  className={styles.projectTabs}
                />

                {tab === 'overview' && (
                  <section className={styles.section}>
                    <div className={styles.infoGrid}>
                      <div className={styles.infoBox}>
                        <h3>Languages &amp; Frameworks</h3>
                        <p>{active.index.languages.join(', ') || 'No languages detected yet'}</p>
                        <p>{active.project.frameworks.join(', ') || 'No frameworks detected from manifests'}</p>
                      </div>
                      <div className={styles.infoBox}>
                        <h3>Index Provenance</h3>
                        <p>
                          Revision <code>{active.index.revisionId ?? '—'}</code>
                        </p>
                        <p>
                          Built {active.index.indexedAt ? new Date(active.index.indexedAt).toLocaleString() : 'never'}
                          {active.index.durationMs !== null ? ` in ${active.index.durationMs}ms` : ''}
                        </p>
                        <p>Freshness: {active.freshness.stale ? active.freshness.reason ?? 'stale' : 'current'}</p>
                      </div>
                    </div>
                    <p className={styles.muted}>
                      Project Brain answers from syntax: declarations, imports, and identifier scans. Every answer cites
                      a file, line range, and revision.
                    </p>
                  </section>
                )}

                {tab === 'explorer' && (
                  <section className={styles.section}>
                    <form
                      className={styles.searchRow}
                      onSubmit={(event) => {
                        event.preventDefault();
                        void search();
                      }}
                    >
                      <label className={styles.searchField}>
                        <Search size={14} aria-hidden="true" />
                        <input
                          value={query}
                          onChange={(event) => setQuery(event.target.value)}
                          placeholder="Find a symbol, file, or concept"
                          aria-label="Search project index"
                        />
                      </label>
                      <button type="submit" className={styles.primaryBtn} disabled={busy !== null}>
                        Search
                      </button>
                    </form>

                    <div className={styles.explorerGrid}>
                      <div className={styles.hits}>
                        {hits.length === 0 ? (
                          <p className={styles.muted}>No hits yet. Search the project index above.</p>
                        ) : (
                          hits.map((hit, index) => (
                            <button
                              key={`${hit.path}-${hit.name}-${index}`}
                              type="button"
                              className={styles.hit}
                              onClick={() => {
                                if (hit.kind === 'symbol' && hit.symbolId) void loadImpact(hit.symbolId, 'symbol');
                                else void loadImpact(hit.path, 'file');
                                void openFile(hit.path, hit.line ?? undefined);
                              }}
                            >
                              <span className={styles.hitName}>
                                <FileCode2 size={12} aria-hidden="true" /> {hit.name}
                              </span>
                              <span className={styles.hitPath}>
                                {hit.path}
                                {hit.line ? `:${hit.line}` : ''}
                              </span>
                              <span className={styles.hitReason}>{hit.reason}</span>
                            </button>
                          ))
                        )}
                      </div>

                      <div className={styles.explorerDetail}>
                        {preview ? (
                          <div>
                            <div className={styles.previewHead}>
                              <code>{preview.path}</code>
                              <span>
                                lines {preview.startLine}-{preview.endLine} of {preview.totalLines}
                                {preview.stale ? ' · stale' : ''}
                              </span>
                            </div>
                            <pre className={styles.code}>{preview.text}</pre>
                          </div>
                        ) : (
                          <p className={styles.muted}>Select a search hit to inspect source and impact.</p>
                        )}

                        {impact && (
                          <div className={styles.impact}>
                            <h3>
                              <Network size={14} aria-hidden="true" /> Impact · {impact.target.ref.split('/').pop()}
                            </h3>
                            <p className={styles.muted}>
                              Confidence {impact.confidence} ·{' '}
                              {impact.coverage.semanticIndex ? 'semantic index' : 'syntax index only'}
                            </p>

                            <h4>Direct dependents</h4>
                            <ul>
                              {impact.directDependents.length === 0 ? (
                                <li className={styles.muted}>None found</li>
                              ) : (
                                impact.directDependents.map((entry) => (
                                  <li key={entry.path}>
                                    <button type="button" className={styles.linkBtn} onClick={() => void openFile(entry.path)}>
                                      {entry.path}
                                    </button>{' '}
                                    <span className={styles.muted}>({entry.confidence.toFixed(2)})</span>
                                  </li>
                                ))
                              )}
                            </ul>

                            <h4>References</h4>
                            <ul>
                              {impact.referencingSymbols.length === 0 ? (
                                <li className={styles.muted}>None found</li>
                              ) : (
                                impact.referencingSymbols.map((entry, idx) => (
                                  <li key={`${entry.file}-${idx}`}>
                                    <button type="button" className={styles.linkBtn} onClick={() => void openFile(entry.file)}>
                                      {entry.file}
                                    </button>{' '}
                                    <span className={styles.muted}>{entry.name}</span>
                                  </li>
                                ))
                              )}
                            </ul>

                            <h4>Related tests</h4>
                            <ul>
                              {impact.relatedTests.length === 0 ? (
                                <li className={styles.muted}>None found</li>
                              ) : (
                                impact.relatedTests.map((entry) => (
                                  <li key={entry.path}>
                                    <button type="button" className={styles.linkBtn} onClick={() => void openFile(entry.path)}>
                                      {entry.path}
                                    </button>{' '}
                                    <span className={styles.muted}>{entry.reason}</span>
                                  </li>
                                ))
                              )}
                            </ul>

                            <h4>Transitively affected</h4>
                            <p className={styles.muted}>
                              {impact.transitivelyAffected.length === 0
                                ? 'None found'
                                : impact.transitivelyAffected.map((entry) => `${entry.path} (depth ${entry.depth})`).join(', ')}
                            </p>
                            <p className={styles.coverage}>{impact.coverage.note}</p>
                          </div>
                        )}
                      </div>
                    </div>
                  </section>
                )}

                {tab === 'architecture' && (
                  <section className={styles.section}>
                    {!architecture ? (
                      <p className={styles.muted}>Loading module map…</p>
                    ) : (
                      <div className={styles.archGrid}>
                        <div>
                          <div className={styles.tableWrap}>
                            <table className={styles.table}>
                              <thead>
                                <tr>
                                  <th>Directory</th>
                                  <th>Files</th>
                                  <th>Symbols</th>
                                  <th>Inbound</th>
                                </tr>
                              </thead>
                              <tbody>
                                {architecture.modules.slice(0, 20).map((mod) => (
                                  <tr key={mod.directory}>
                                    <td>{mod.directory}</td>
                                    <td>{mod.files}</td>
                                    <td>{mod.symbols}</td>
                                    <td>{mod.inbound}</td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        </div>

                        <div className={styles.section}>
                          <div className={styles.infoBox}>
                            <h3>Entry points</h3>
                            <ul className={styles.plainList}>
                              {architecture.entryPoints.slice(0, 10).map((entry) => (
                                <li key={entry.path}>
                                  <button type="button" className={styles.linkBtn} onClick={() => void openFile(entry.path)}>
                                    {entry.path}
                                  </button>
                                  <span className={styles.muted}>— {entry.reason}</span>
                                </li>
                              ))}
                            </ul>
                          </div>

                          <div className={styles.infoBox}>
                            <h3>Most imported</h3>
                            <ul className={styles.plainList}>
                              {architecture.mostImported.slice(0, 10).map((entry) => (
                                <li key={entry.path}>
                                  <button type="button" className={styles.linkBtn} onClick={() => void openFile(entry.path)}>
                                    {entry.path}
                                  </button>
                                  <span className={styles.muted}>{entry.importers} importers</span>
                                </li>
                              ))}
                            </ul>
                          </div>

                          <div className={styles.infoBox}>
                            <h3>Test coverage by import</h3>
                            <p>
                              {architecture.testCoverage.testedFiles} source files imported by tests across{' '}
                              {architecture.testCoverage.testFiles} indexed test files.
                            </p>
                          </div>
                        </div>
                      </div>
                    )}
                  </section>
                )}

                {tab === 'activity' && (
                  <section className={styles.section}>
                    {events.length === 0 ? (
                      <p className={styles.muted}>No indexing run has been recorded yet.</p>
                    ) : (
                      <ul className={styles.plainList}>
                        {events.toReversed().map((event) => (
                          <li key={`${event.at}-${event.revisionId}`}>
                            <Activity size={12} aria-hidden="true" />
                            <span>{new Date(event.at).toLocaleString()}</span>
                            <span>
                              · {event.added} added, {event.changed} changed, {event.removed} removed · {event.durationMs}ms
                            </span>
                            <code>{event.revisionId}</code>
                          </li>
                        ))}
                      </ul>
                    )}
                  </section>
                )}

                {tab === 'semantic' && (
                  <section className={styles.section}>
                    {!semantic ? (
                      <p className={styles.muted}>Loading retrieval status…</p>
                    ) : (
                      <>
                        <div className={styles.infoGrid}>
                          <div className={styles.infoBox}>
                            <h3>Retrieval service</h3>
                            <p>
                              Availability: <strong>{semantic.runtime.availability}</strong>
                              {semantic.runtime.version ? ` · v${semantic.runtime.version}` : ''}
                            </p>
                            <p>
                              Connection: {semantic.runtime.connection}
                              {semantic.runtime.protocolEra ? ` · ${semantic.runtime.protocolEra} protocol` : ''}
                            </p>
                            <p className={styles.muted}>
                              {semantic.runtime.reason ?? `Tested range ${semantic.runtime.supportedRange}.`}
                            </p>
                          </div>
                          <div className={styles.infoBox}>
                            <h3>Structural index</h3>
                            <p>
                              {active.index.status} · {active.index.fileCount} files · {active.index.symbolCount} symbols
                            </p>
                            <p>Freshness: {active.freshness.stale ? 'stale' : 'current'}</p>
                            <p className={styles.muted}>Revision {semantic.consistency.structuralRevision ?? active.index.sourceRevision ?? '—'}</p>
                          </div>
                        </div>

                        <div className={styles.metricsStrip}>
                          <MetricCell label="Semantic index" value={semantic.index.phase} />
                          <MetricCell label="Model" value={semantic.index.model ?? '—'} />
                          <MetricCell label="Mode" value={semantic.index.embeddingMode ?? '—'} />
                          <MetricCell label="Verified" value={semantic.index.verified ? 'by a search' : 'not yet'} />
                          <MetricCell label="Indexed files" value={semantic.index.indexedFiles ?? '—'} />
                          <MetricCell
                            label="Updated"
                            value={semantic.index.updatedAt ? new Date(semantic.index.updatedAt).toLocaleString() : '—'}
                          />
                        </div>

                        {!semantic.supported && (
                          <p className={styles.warningNote}>
                            <AlertTriangle size={14} aria-hidden="true" />
                            <span>{semantic.unsupportedReason ?? 'Semantic retrieval is not supported for this source.'}</span>
                          </p>
                        )}

                        {semantic.index.error && (
                          <p className={styles.errorBanner} role="alert">
                            {semantic.index.error}
                          </p>
                        )}

                        {semantic.consistency.note && (
                          <p className={styles.warningNote}>
                            <AlertTriangle size={14} aria-hidden="true" />
                            <span>{semantic.consistency.note}</span>
                          </p>
                        )}

                        <div className={styles.actions}>
                          <button
                            type="button"
                            className={styles.primaryBtn}
                            onClick={() => openSemanticConsent(false)}
                            disabled={!semantic.supported || semanticBusy !== null || semanticRunning}
                          >
                            <Sparkles size={13} aria-hidden="true" />
                            {semantic.index.phase === 'absent' ? 'Create index' : 'Review and index'}
                          </button>
                          <button
                            type="button"
                            className={styles.ghostBtn}
                            onClick={() => openSemanticConsent(true)}
                            disabled={!semantic.supported || semanticBusy !== null || semanticRunning}
                          >
                            <RefreshCw size={13} aria-hidden="true" />
                            Rebuild
                          </button>
                          <button
                            type="button"
                            className={styles.ghostBtn}
                            onClick={() => void cancelSemanticIndex()}
                            disabled={!semanticRunning || semanticBusy !== null}
                          >
                            <X size={13} aria-hidden="true" />
                            Cancel
                          </button>
                          <button
                            type="button"
                            className={styles.dangerBtn}
                            onClick={() => setSemanticRemoveOpen(true)}
                            disabled={semantic.index.phase === 'absent' || semanticBusy !== null}
                          >
                            Remove index
                          </button>
                        </div>

                        {semanticRunning && (
                          <p className={styles.muted}>
                            <Loader2 size={12} className={styles.spinning} aria-hidden="true" /> Building the semantic index in the
                            background. The structural index stays usable while this runs.
                          </p>
                        )}

                        <p className={styles.muted}>
                          Exact lookups stay on the structural index. Semantic retrieval only adds evidence when the wording or the
                          location is unknown, and every cited range is re-read through the workspace reader before an agent uses it.
                          Local models keep workspace content on this host; a remote model needs its own approval.
                        </p>
                      </>
                    )}
                  </section>
                )}

                <p className={styles.capabilityNote}>
                  <ChevronRight size={12} aria-hidden="true" />
                  <span>
                    Agents query this workspace via <code>project.search</code>, <code>project.semantic_search</code>,{' '}
                    <code>project.find_references</code>, <code>project.impact_analysis</code>, and{' '}
                    <code>project.context_package</code>.
                  </span>
                </p>

                <Dialog open={semanticConsentOpen} onOpenChange={(open) => !semanticBusy && setSemanticConsentOpen(open)}>
                  <DialogContent className={modalStyles.dialog}>
                    <DialogHeader className={cn('flex-row space-y-0', modalStyles.header)}>
                      <span className={modalStyles.headerIcon} aria-hidden="true">
                        <Sparkles size={16} />
                      </span>
                      <div className={modalStyles.headerText}>
                        <DialogTitle className={modalStyles.title}>
                          {semanticRebuild ? 'Rebuild the semantic index' : 'Create a semantic index'}
                        </DialogTitle>
                        <DialogDescription className={modalStyles.description}>
                          This stores an index inside the workspace and may download a model the first time. Nothing is indexed until
                          you confirm here.
                        </DialogDescription>
                      </div>
                    </DialogHeader>
                    <DialogBody className={modalStyles.body}>
                      <div className={modalStyles.fieldGroup}>
                        <span className={modalStyles.fieldLabel}>Embedding model</span>
                        <div role="radiogroup" aria-label="Embedding model" className={modalStyles.fieldStack}>
                          {(semantic?.models ?? []).map((model) => (
                            <label key={model.id} className={modalStyles.fieldLabelRow}>
                              <input
                                type="radio"
                                name="semantic-model"
                                checked={semanticModel === model.id}
                                onChange={() => {
                                  setSemanticModel(model.id);
                                  if (model.kind === 'local') setSemanticRemoteConsent(false);
                                }}
                              />
                              <span>
                                {model.label} <span className={styles.muted}>({model.kind}) — {model.note}</span>
                              </span>
                            </label>
                          ))}
                        </div>
                      </div>

                      {!semanticModel.startsWith('local/') && (
                        <div className={modalStyles.fieldGroup}>
                          <label className={modalStyles.fieldLabelRow}>
                            <input
                              type="checkbox"
                              checked={semanticRemoteConsent}
                              onChange={(event) => setSemanticRemoteConsent(event.target.checked)}
                            />
                            <span>
                              I approve sending query text and workspace content to the remote embedding provider for this model.
                            </span>
                          </label>
                          <p className={modalStyles.fieldMeta}>
                            Connecting to the retrieval service never implies this approval. Provider credentials are never collected here.
                          </p>
                        </div>
                      )}

                      <p className={modalStyles.fieldMeta}>
                        The index is stored in a hidden directory inside the workspace and is separate from the structural index. Changing the
                        model rebuilds the stored vectors.
                      </p>
                    </DialogBody>
                    <DialogFooter className={cn('sm:flex-col sm:items-stretch', modalStyles.footer)}>
                      <div className={modalStyles.footerActions}>
                        <button type="button" className={modalStyles.cancelBtn} onClick={() => setSemanticConsentOpen(false)}>
                          Decline
                        </button>
                        <button
                          type="button"
                          className={modalStyles.submitBtn}
                          onClick={() => void startSemanticIndex()}
                          disabled={
                            semanticBusy !== null ||
                            (!semanticModel.startsWith('local/') && !semanticRemoteConsent)
                          }
                        >
                          {semanticRebuild ? 'Rebuild index' : 'Create index'}
                        </button>
                      </div>
                    </DialogFooter>
                  </DialogContent>
                </Dialog>

                <Dialog open={semanticRemoveOpen} onOpenChange={(open) => !semanticBusy && setSemanticRemoveOpen(open)}>
                  <DialogContent className={modalStyles.dialog}>
                    <DialogHeader className={cn('flex-row space-y-0', modalStyles.header)}>
                      <span className={modalStyles.headerIcon} aria-hidden="true">
                        <AlertTriangle size={16} />
                      </span>
                      <div className={modalStyles.headerText}>
                        <DialogTitle className={modalStyles.title}>Remove the semantic index?</DialogTitle>
                        <DialogDescription className={modalStyles.description}>
                          The stored vectors and extracted entities are deleted from the workspace. The structural index and your project
                          record are not touched.
                        </DialogDescription>
                      </div>
                    </DialogHeader>
                    <DialogFooter className={cn('sm:flex-col sm:items-stretch', modalStyles.footer)}>
                      <div className={modalStyles.footerActions}>
                        <button type="button" className={modalStyles.cancelBtn} onClick={() => setSemanticRemoveOpen(false)}>
                          Keep index
                        </button>
                        <button
                          type="button"
                          className={modalStyles.cancelBtn}
                          data-destructive="true"
                          onClick={() => {
                            setSemanticRemoveOpen(false);
                            void removeSemanticIndex();
                          }}
                          disabled={semanticBusy !== null}
                        >
                          Remove index
                        </button>
                      </div>
                    </DialogFooter>
                  </DialogContent>
                </Dialog>
              </motion.div>
            )}
          </section>
        </div>
      )}

      <Dialog
        open={createOpen}
        onOpenChange={(open) => {
          if (!creating) {
            setCreateOpen(open);
            if (!open) setCreateError(null);
          }
        }}
      >
        <DialogContent className={modalStyles.dialog}>
          <DialogHeader className={cn('flex-row space-y-0', modalStyles.header)}>
            <span className={modalStyles.headerIcon} aria-hidden="true">
              <Boxes size={16} />
            </span>
            <div className={modalStyles.headerText}>
              <DialogTitle className={modalStyles.title}>Add project workspace</DialogTitle>
              <DialogDescription className={modalStyles.description}>
                Index a GitHub repository or server workspace for codebase search and impact analysis.
              </DialogDescription>
            </div>
          </DialogHeader>
          <form
            className={modalStyles.form}
            aria-busy={creating}
            onSubmit={(event) => {
              event.preventDefault();
              void createProject();
            }}
          >
            <DialogBody className={modalStyles.body}>
              <div className={modalStyles.fieldGroup}>
                <label className={modalStyles.fieldLabel} htmlFor="project-name">
                  Name
                </label>
                <input
                  id="project-name"
                  className={modalStyles.input}
                  value={form.name}
                  onChange={(event) => setForm({ ...form, name: event.target.value })}
                  placeholder="My repository"
                  disabled={creating}
                />
              </div>

              <div className={modalStyles.fieldGroup}>
                <span className={modalStyles.fieldLabel}>Source</span>
                <LayoutGroup id="project-source-segment">
                  <div className={modalStyles.segmented} role="radiogroup" aria-label="Project source type">
                    <button
                      type="button"
                      role="radio"
                      aria-checked={form.kind === 'github'}
                      data-active={form.kind === 'github'}
                      className={modalStyles.segmentBtn}
                      disabled={creating}
                      onClick={() => setForm({ ...form, kind: 'github' })}
                    >
                      {form.kind === 'github' && (
                        <motion.span
                          layoutId="project-source-pill"
                          className={modalStyles.segmentIndicator}
                          aria-hidden="true"
                          transition={isInstant ? { duration: 0.001 } : profile.spring}
                        />
                      )}
                      <span className={modalStyles.segmentInner}>
                        <GitBranch size={13} aria-hidden="true" />
                        GitHub repository
                      </span>
                    </button>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={form.kind === 'server'}
                      data-active={form.kind === 'server'}
                      className={modalStyles.segmentBtn}
                      disabled={creating}
                      onClick={() => setForm({ ...form, kind: 'server' })}
                    >
                      {form.kind === 'server' && (
                        <motion.span
                          layoutId="project-source-pill"
                          className={modalStyles.segmentIndicator}
                          aria-hidden="true"
                          transition={isInstant ? { duration: 0.001 } : profile.spring}
                        />
                      )}
                      <span className={modalStyles.segmentInner}>
                        <FolderPlus size={13} aria-hidden="true" />
                        Server workspace
                      </span>
                    </button>
                  </div>
                </LayoutGroup>
              </div>

              <div className={modalStyles.fieldStack}>
                <div className={modalStyles.fieldGroup}>
                  <label className={modalStyles.fieldLabel} htmlFor="project-locator">
                    {form.kind === 'github' ? 'Repository (owner/repo or URL)' : 'Directory path'}
                  </label>
                  <input
                    id="project-locator"
                    className={modalStyles.input}
                    value={form.locator}
                    onChange={(event) => setForm({ ...form, locator: event.target.value })}
                    placeholder={form.kind === 'github' ? 'owner/repo' : '/workspace/project'}
                    disabled={creating}
                  />
                </div>

                <div className="t-disclosure" data-open={form.kind === 'github' ? 'true' : 'false'}>
                  <div className="t-disclosure-inner" {...(form.kind !== 'github' ? { inert: '' } : {})}>
                    <div className={modalStyles.disclosureFieldInner}>
                      <div className={modalStyles.fieldGroup}>
                        <div className={modalStyles.fieldLabelRow}>
                          <label className={modalStyles.fieldLabel} htmlFor="project-branch">
                            Branch
                          </label>
                          <span className={modalStyles.fieldMeta}>Optional</span>
                        </div>
                        <input
                          id="project-branch"
                          className={modalStyles.input}
                          value={form.branch}
                          onChange={(event) => setForm({ ...form, branch: event.target.value })}
                          placeholder="main"
                          disabled={creating || form.kind !== 'github'}
                        />
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </DialogBody>

            <DialogFooter className={cn('sm:flex-col sm:items-stretch', modalStyles.footer)}>
              <AnimatePresence initial={false}>
                {createError && (
                  <motion.div
                    className={modalStyles.errorWrap}
                    initial={isInstant ? false : { opacity: 0, y: -4 }}
                    animate={{
                      opacity: 1,
                      y: 0,
                      transition: isInstant
                        ? { duration: 0.001 }
                        : { duration: enterSec * 0.85, ease: profile.easeOut },
                    }}
                    exit={
                      isInstant
                        ? { opacity: 0, transition: { duration: 0.001 } }
                        : {
                            opacity: 0,
                            y: -3,
                            transition: { duration: exitSec * 0.8, ease: profile.easeOut },
                          }
                    }
                  >
                    <p className={modalStyles.errorBox} role="alert">
                      <AlertTriangle size={14} aria-hidden="true" />
                      <span>{createError}</span>
                    </p>
                  </motion.div>
                )}
              </AnimatePresence>
              <div className={modalStyles.footerActions}>
                <button
                  type="button"
                  className={modalStyles.cancelBtn}
                  onClick={() => setCreateOpen(false)}
                  disabled={creating}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className={modalStyles.submitBtn}
                  disabled={creating || !form.name.trim() || !form.locator.trim()}
                >
                  {creating ? <Loader2 size={14} className={modalStyles.spin} /> : <FolderPlus size={14} aria-hidden="true" />}
                  {creating ? 'Creating…' : 'Create project'}
                </button>
              </div>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function MetricCell({ label, value }: { label: string; value: string | number }): JSX.Element {
  return (
    <div className={styles.metricCell}>
      <span className={styles.metricLabel}>{label}</span>
      <span className={styles.metricValue}>{value}</span>
    </div>
  );
}
