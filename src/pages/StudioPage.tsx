import { Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import { AnimatePresence, useReducedMotion } from 'framer-motion';
import { Activity, Boxes, FileSearch, Layers } from 'lucide-react';
import { DestinationHeader } from '../components/workspace/DestinationHeader';
import { TabSlidePanel } from '../components/workspace/TabSlidePanel';
import type { SegmentedTabItem } from '../components/workspace/SegmentedTabs';
import { ProjectsWorkspace, type ProjectStatus } from '../components/studio/ProjectsWorkspace';
import { RunsWorkspace } from '../components/studio/RunsWorkspace';
import { useAppStore } from '../store';
import { getTabSlideMotion } from '../lib/motion';
import { apiClient } from '../lib/api-client';
import { lazyWithRetry } from '../lib/lazy-with-retry';
import {
  loadArtifactsWorkspace,
  loadResearchWorkspace,
  preloadArtifactsWorkspace,
  preloadResearchWorkspace,
} from '../lib/route-preload';
import workspaceStyles from './WorkspacePage.module.css';
import styles from './StudioPage.module.css';

const ResearchWorkspace = lazyWithRetry(loadResearchWorkspace);
const ArtifactsWorkspace = lazyWithRetry(loadArtifactsWorkspace);

function WorkspaceTabFallback(): JSX.Element {
  return (
    <div className="flex min-h-[240px] w-full items-center justify-center text-xs text-muted-foreground" aria-busy="true">
      Loading workspace…
    </div>
  );
}

type StudioTab = 'projects' | 'runs' | 'research' | 'artifacts';
const STUDIO_TAB_ORDER: Record<StudioTab, number> = {
  projects: 0,
  runs: 1,
  research: 2,
  artifacts: 3,
};

function resolveTab(pathname: string, tabParam?: string): StudioTab {
  if (tabParam === 'projects' || pathname.startsWith('/projects')) return 'projects';
  if (tabParam === 'research' || pathname.startsWith('/research')) return 'research';
  if (tabParam === 'artifacts') return 'artifacts';
  if (tabParam === 'runs') return 'runs';
  return 'runs';
}

export function StudioPage(): JSX.Element {
  const { tab: tabParam } = useParams<{ tab?: string }>();
  const location = useLocation();
  const navigate = useNavigate();

  const activeStudioProjectId = useAppStore((s) => s.activeStudioProjectId);
  const setActiveStudioProjectId = useAppStore((s) => s.setActiveStudioProjectId);
  const artifactsCount = useAppStore((s) => s.artifacts.size);
  const animSpeed = useAppStore((s) => s.animSpeed);
  const reduced = useReducedMotion();

  const [projects, setProjects] = useState<ProjectStatus[]>([]);
  const [createTrigger, setCreateTrigger] = useState(0);
  const activeTab = resolveTab(location.pathname, tabParam);
  const tabNavRef = useRef<{ tab: StudioTab; dir: 1 | -1 }>({ tab: activeTab, dir: 1 });
  if (tabNavRef.current.tab !== activeTab) {
    tabNavRef.current = {
      tab: activeTab,
      dir: STUDIO_TAB_ORDER[activeTab] >= STUDIO_TAB_ORDER[tabNavRef.current.tab] ? 1 : -1,
    };
  }
  const tabDir = tabNavRef.current.dir;
  const tabMotion = useMemo(() => getTabSlideMotion(animSpeed, Boolean(reduced)), [animSpeed, reduced]);

  useEffect(() => {
    const params = new URLSearchParams(location.search);
    if (params.get('new') === '1') {
      setCreateTrigger((count) => count + 1);
      params.delete('new');
      const next = params.toString();
      navigate(`${location.pathname}${next ? `?${next}` : ''}${location.hash}`, { replace: true });
    }
  }, [location.search, location.pathname, location.hash, navigate]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      preloadResearchWorkspace();
      preloadArtifactsWorkspace();
    }, 150);
    return () => window.clearTimeout(timer);
  }, []);

  useEffect(() => {
    let mounted = true;
    void (async () => {
      try {
        const res = await fetch('/api/projects', { headers: apiClient.getAuthHeaders() });
        if (!res.ok) return;
        const data = (await res.json()) as { projects?: ProjectStatus[] };
        if (mounted && Array.isArray(data.projects)) {
          setProjects(data.projects);
        }
      } catch {
        /* ProjectsWorkspace also surfaces any load error */
      }
    })();
    return () => {
      mounted = false;
    };
  }, []);

  const activeProject = projects.find((entry) => entry.project.id === activeStudioProjectId) ?? null;

  const tabs: ReadonlyArray<SegmentedTabItem<StudioTab>> = [
    { id: 'projects', label: 'Projects', icon: Boxes, count: projects.length > 0 ? projects.length : undefined },
    { id: 'runs', label: 'Runs', icon: Activity },
    { id: 'research', label: 'Research', icon: FileSearch },
    { id: 'artifacts', label: 'Artifacts', icon: Layers, count: artifactsCount > 0 ? artifactsCount : undefined },
  ];

  const handleTabChange = (next: StudioTab) => {
    if (next === 'research') preloadResearchWorkspace();
    if (next === 'artifacts') preloadArtifactsWorkspace();
    navigate(`/studio/${next}`);
  };

  return (
    <main className={workspaceStyles.page}>
      <div className={workspaceStyles.inner}>
        <DestinationHeader
          eyebrow="Unified workspace"
          title="Studio"
          description="Indexed codebase intelligence, verifiable execution runs, evidence-backed research, and generated artifacts in one context."
          tabs={tabs}
          activeTab={activeTab}
          onTabChange={handleTabChange}
          tabLayoutId="studio-destination-tabs"
          contextSlot={
            projects.length > 0 ? (
              <label className={styles.projectPicker}>
                <Boxes size={13} aria-hidden="true" />
                <span className={styles.projectPickerLabel}>Project</span>
                <select
                  className={styles.projectSelect}
                  value={activeStudioProjectId ?? ''}
                  onChange={(e) => setActiveStudioProjectId(e.target.value || null)}
                  aria-label="Active workspace project"
                >
                  <option value="">All projects</option>
                  {projects.map((entry) => (
                    <option key={entry.project.id} value={entry.project.id}>
                      {entry.project.name}
                    </option>
                  ))}
                </select>
              </label>
            ) : undefined
          }
        />

        <div className={workspaceStyles.sectionGrid}>
          <AnimatePresence mode="sync" initial={false} custom={tabDir}>
            <TabSlidePanel
              key={activeTab}
              direction={tabDir}
              variants={tabMotion.variants}
              className={workspaceStyles.sectionFrame}
            >
              {activeTab === 'projects' && (
                <ProjectsWorkspace
                  activeProjectId={activeStudioProjectId}
                  onSelectProjectId={setActiveStudioProjectId}
                  onProjectsLoaded={setProjects}
                  createTrigger={createTrigger}
                />
              )}
              {activeTab === 'runs' && (
                <RunsWorkspace
                  projectName={activeProject?.project.name ?? null}
                  createTrigger={createTrigger}
                />
              )}
              {activeTab === 'research' && (
                <Suspense fallback={<WorkspaceTabFallback />}>
                  <ResearchWorkspace projectName={activeProject?.project.name ?? null} />
                </Suspense>
              )}
              {activeTab === 'artifacts' && (
                <Suspense fallback={<WorkspaceTabFallback />}>
                  <ArtifactsWorkspace projectName={activeProject?.project.name ?? null} />
                </Suspense>
              )}
            </TabSlidePanel>
          </AnimatePresence>
        </div>
      </div>
    </main>
  );
}

export default StudioPage;
