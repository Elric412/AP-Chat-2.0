import { useMemo, useRef } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import { AnimatePresence, useReducedMotion } from 'framer-motion';
import { BookOpen, Palette, Puzzle } from 'lucide-react';
import { DestinationHeader } from '../components/workspace/DestinationHeader';
import { TabSlidePanel } from '../components/workspace/TabSlidePanel';
import type { SegmentedTabItem } from '../components/workspace/SegmentedTabs';
import { SkillsWorkspace } from '../components/extensions/SkillsWorkspace';
import { DesignSystemsWorkspace } from '../components/extensions/DesignSystemsWorkspace';
import { PluginCenter } from '../components/plugins/PluginCenter';
import { ApxFabric } from '../components/plugins/ApxFabric';
import { useAppStore } from '../store';
import { usePluginRuntime } from '../hooks/use-plugins';
import { useCustomSkills } from '../lib/custom-skills';
import { useBuiltinPluginState } from '../hooks/use-builtin-plugins';
import { BUILTIN_PACKAGES, isBuiltinPackageEffectivelyEnabled } from '../builtins/catalog-bridge';
import { getTabSlideMotion } from '../lib/motion';
import workspaceStyles from './WorkspacePage.module.css';

type ExtensionsTab = 'skills' | 'design' | 'plugins';
const EXTENSIONS_TAB_ORDER: Record<ExtensionsTab, number> = {
  skills: 0,
  design: 1,
  plugins: 2,
};

function resolveTab(pathname: string, tabParam?: string): ExtensionsTab {
  if (tabParam === 'plugins' || pathname.startsWith('/plugins')) return 'plugins';
  if (tabParam === 'design' || tabParam === 'design-systems') return 'design';
  if (tabParam === 'skills') return 'skills';
  return 'skills';
}

export function ExtensionsPage(): JSX.Element {
  const { tab: tabParam } = useParams<{ tab?: string }>();
  const location = useLocation();
  const navigate = useNavigate();

  const skills = useAppStore((s) => s.skills);
  const builtinPluginState = useBuiltinPluginState();
  const { skills: customSkills } = useCustomSkills();
  const pluginRuntime = usePluginRuntime();
  const animSpeed = useAppStore((s) => s.animSpeed);
  const reduced = useReducedMotion();

  const activeTab = resolveTab(location.pathname, tabParam);
  const tabNavRef = useRef<{ tab: ExtensionsTab; dir: 1 | -1 }>({ tab: activeTab, dir: 1 });
  if (tabNavRef.current.tab !== activeTab) {
    tabNavRef.current = {
      tab: activeTab,
      dir: EXTENSIONS_TAB_ORDER[activeTab] >= EXTENSIONS_TAB_ORDER[tabNavRef.current.tab] ? 1 : -1,
    };
  }
  const tabDir = tabNavRef.current.dir;
  const tabMotion = useMemo(() => getTabSlideMotion(animSpeed, Boolean(reduced)), [animSpeed, reduced]);

  const enabledSkillsCount =
    skills.filter((s) => s.enabled).length + (customSkills ?? []).filter((s) => s.enabled).length;
  const activeBuiltinPluginsCount = useMemo(
    () => BUILTIN_PACKAGES.filter((pkg) => isBuiltinPackageEffectivelyEnabled(pkg, builtinPluginState)).length,
    [builtinPluginState],
  );
  const activePluginsCount = pluginRuntime.plugins.filter((p) => p.active).length + activeBuiltinPluginsCount;

  const tabs: ReadonlyArray<SegmentedTabItem<ExtensionsTab>> = [
    { id: 'skills', label: 'Skills', icon: BookOpen, count: enabledSkillsCount || undefined },
    { id: 'design', label: 'Design Systems', icon: Palette },
    { id: 'plugins', label: 'Plugins', icon: Puzzle, count: activePluginsCount || undefined },
  ];

  const handleTabChange = (next: ExtensionsTab) => {
    navigate(`/extensions/${next}`);
  };

  return (
    <main className={workspaceStyles.page}>
      <div className={workspaceStyles.inner}>
        <DestinationHeader
          eyebrow="Capabilities & host"
          title="Extensions"
          description="Reusable model skills, bundled design systems, workspace plugins, capability fabric providers, and external MCP integrations."
          tabs={tabs}
          activeTab={activeTab}
          onTabChange={handleTabChange}
          tabLayoutId="extensions-destination-tabs"
        />

        <div className={workspaceStyles.sectionGrid}>
          <AnimatePresence mode="sync" initial={false} custom={tabDir}>
            <TabSlidePanel
              key={activeTab}
              direction={tabDir}
              variants={tabMotion.variants}
              className={workspaceStyles.sectionFrame}
            >
              {activeTab === 'skills' ? (
                <SkillsWorkspace />
              ) : activeTab === 'design' ? (
                <DesignSystemsWorkspace />
              ) : (
                <>
                  <PluginCenter />
                  <ApxFabric />
                </>
              )}
            </TabSlidePanel>
          </AnimatePresence>
        </div>
      </div>
    </main>
  );
}

export default ExtensionsPage;
