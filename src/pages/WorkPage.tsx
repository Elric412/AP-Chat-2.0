import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import { AnimatePresence, useReducedMotion } from 'framer-motion';
import { Activity, LayoutDashboard, ListChecks } from 'lucide-react';
import { DestinationHeader } from '../components/workspace/DestinationHeader';
import { TabSlidePanel } from '../components/workspace/TabSlidePanel';
import type { SegmentedTabItem } from '../components/workspace/SegmentedTabs';
import { WorkOverview } from '../components/work/WorkOverview';
import { JobsWorkspace } from '../components/work/JobsWorkspace';
import { CommitmentsWorkspace } from '../components/work/CommitmentsWorkspace';
import { useAppStore } from '../store';
import { getTabSlideMotion } from '../lib/motion';
import { apiClient } from '../lib/api-client';
import { isJobAwaitingUser } from '../jobs/types';
import workspaceStyles from './WorkspacePage.module.css';

type WorkTab = 'overview' | 'jobs' | 'commitments';
const WORK_TAB_ORDER: Record<WorkTab, number> = {
  overview: 0,
  jobs: 1,
  commitments: 2,
};

function resolveTab(pathname: string, tabParam?: string): WorkTab {
  if (tabParam === 'jobs' || pathname.startsWith('/jobs')) return 'jobs';
  if (tabParam === 'commitments' || pathname.startsWith('/commitments')) return 'commitments';
  if (tabParam === 'overview') return 'overview';
  return 'overview';
}

export function WorkPage(): JSX.Element {
  const { tab: tabParam } = useParams<{ tab?: string }>();
  const location = useLocation();
  const navigate = useNavigate();

  const animSpeed = useAppStore((s) => s.animSpeed);
  const reduced = useReducedMotion();

  const [counts, setCounts] = useState<{ jobsAttention: number; inbox: number }>({
    jobsAttention: 0,
    inbox: 0,
  });
  const [createTrigger, setCreateTrigger] = useState(0);

  const activeTab = resolveTab(location.pathname, tabParam);
  const tabNavRef = useRef<{ tab: WorkTab; dir: 1 | -1 }>({ tab: activeTab, dir: 1 });
  if (tabNavRef.current.tab !== activeTab) {
    tabNavRef.current = {
      tab: activeTab,
      dir: WORK_TAB_ORDER[activeTab] >= WORK_TAB_ORDER[tabNavRef.current.tab] ? 1 : -1,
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
    let mounted = true;
    void (async () => {
      try {
        const headers = apiClient.getAuthHeaders();
        const [jobsRes, saRes] = await Promise.all([
          fetch('/api/jobs', { headers }).catch(() => null),
          fetch('/api/superagent/state', { headers }).catch(() => null),
        ]);
        let jobsAttention = 0;
        let inbox = 0;
        if (jobsRes && jobsRes.ok) {
          const jText = await jobsRes.text();
          if (jText) {
            const parsed = JSON.parse(jText) as { jobs?: Array<{ status: string }> };
            jobsAttention = (parsed.jobs ?? []).filter(
              (job) => isJobAwaitingUser(job.status as never) || job.status === 'needs_attention',
            ).length;
          }
        }
        if (saRes && saRes.ok) {
          const sText = await saRes.text();
          if (sText) {
            const parsed = JSON.parse(sText) as { inbox?: unknown[] };
            inbox = parsed.inbox?.length ?? 0;
          }
        }
        if (mounted) setCounts({ jobsAttention, inbox });
      } catch {
        /* ignore badge count load failure */
      }
    })();
    return () => {
      mounted = false;
    };
  }, [activeTab]);

  const totalAttention = counts.jobsAttention + counts.inbox;

  const tabs: ReadonlyArray<SegmentedTabItem<WorkTab>> = [
    { id: 'overview', label: 'Overview', icon: LayoutDashboard, count: totalAttention > 0 ? totalAttention : undefined },
    { id: 'jobs', label: 'Jobs', icon: Activity, count: counts.jobsAttention > 0 ? counts.jobsAttention : undefined },
    { id: 'commitments', label: 'Commitments', icon: ListChecks, count: counts.inbox > 0 ? counts.inbox : undefined },
  ];

  const handleTabChange = (next: WorkTab, query = '') => {
    navigate(`/work/${next}${query}`);
  };

  return (
    <main className={workspaceStyles.page}>
      <div className={workspaceStyles.inner}>
        <DestinationHeader
          eyebrow="Execution & accountability"
          title="Work"
          description="Monitor durable background workers and ledger-verified commitments across a unified decision queue while keeping each execution engine intact."
          tabs={tabs}
          activeTab={activeTab}
          onTabChange={(next) => handleTabChange(next)}
          tabLayoutId="work-destination-tabs"
        />

        <div className={workspaceStyles.sectionGrid}>
          <AnimatePresence mode="sync" initial={false} custom={tabDir}>
            <TabSlidePanel
              key={activeTab}
              direction={tabDir}
              variants={tabMotion.variants}
              className={workspaceStyles.sectionFrame}
            >
              {activeTab === 'overview' && <WorkOverview onNavigateTab={handleTabChange} />}
              {activeTab === 'jobs' && <JobsWorkspace createTrigger={createTrigger} />}
              {activeTab === 'commitments' && <CommitmentsWorkspace createTrigger={createTrigger} />}
            </TabSlidePanel>
          </AnimatePresence>
        </div>
      </div>
    </main>
  );
}

export default WorkPage;
