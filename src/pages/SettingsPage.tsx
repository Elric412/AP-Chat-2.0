import React, {
  useState,
  useEffect,
  useCallback,
  useMemo,
  useRef,
  type KeyboardEvent,
} from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { motion, AnimatePresence, LayoutGroup, useReducedMotion, type Variants } from 'framer-motion';
import { Search, SearchX, X } from 'lucide-react';
import { useTheme } from '../hooks/use-theme';
import { useAvailableProviders } from '../hooks/use-available-providers';
import { useAppStore } from '../store';
import { MODEL_REGISTRY, findModel } from '../constants/model-registry';
import { interactionModeMeta } from '../lib/interaction-modes';
import { ProviderIcon } from '../components/models/ProviderIcon';
import { SkillsCard } from '../components/whirl/skills-card';
import { TabSlidePanel } from '../components/workspace/TabSlidePanel';
import { getAnimSpeedProfile } from '../lib/motion';
import styles from './SettingsPage.module.css';

import {
  type SettingsTab,
  type GlassLevel,
  type BehaviourPrefs,
  type SecurityPrefs,
  TABS,
  TAB_GROUPS,
  TAB_HEADINGS,
  GLASS_KEY,
  VAULT_PROMPT_KEY,
  BEHAVIOUR_KEY,
  SECURITY_KEY,
  getStoredGlass,
  getStoredBehaviour,
  getStoredSecurity,
  getStoredVaultPrompt,
  inferDiagnosticsIntent,
  normalizeTab,
} from './settings/types';

import { AppearanceTab } from './settings/AppearanceTab';
import { PersonalityTab } from './settings/PersonalityTab';
import { BehaviourTab } from './settings/BehaviourTab';
import { AgentTab } from './settings/AgentTab';
import { MemoryTab } from './settings/MemoryTab';
import { PluginsTab } from './settings/PluginsTab';
import { IntelligenceTab } from './settings/IntelligenceTab';
import { ChatUXTab } from './settings/ChatUXTab';
import { SoundTab } from './settings/SoundTab';
import { ApiKeysTab } from './settings/ApiKeysTab';
import { SecurityTab } from './settings/SecurityTab';
import { DataStorageTab } from './settings/DataStorageTab';
import { DiagnosticsTab } from './settings/DiagnosticsTab';
import { AboutTab } from './settings/AboutTab';
import { soundManager } from '../lib/sound';

export type { SettingsTab };
export { normalizeTab };

export function SettingsPage(): JSX.Element {
  const reduced = useReducedMotion();
  const navigate = useNavigate();
  const { tab: pathTab } = useParams<{ tab?: string }>();
  const [searchParams, setSearchParams] = useSearchParams();
  const rawTab = pathTab || searchParams.get('tab');
  const [activeTab, setActiveTab] = useState<SettingsTab>(() => normalizeTab(rawTab));
  const diagnosticsIntent = useMemo(() => inferDiagnosticsIntent(rawTab), [rawTab]);

  const { theme, resolvedTheme, setTheme } = useTheme();
  const availableProviders = useAvailableProviders();

  const density = useAppStore((s) => s.density);
  const setDensity = useAppStore((s) => s.setDensity);
  const animSpeed = useAppStore((s) => s.animSpeed);
  const setAnimSpeed = useAppStore((s) => s.setAnimSpeed);
  const timeZone = useAppStore((s) => s.timeZone);
  const setTimeZone = useAppStore((s) => s.setTimeZone);
  const conversations = useAppStore((s) => s.conversations);
  const keyRecords = useAppStore((s) => s.keyRecords);
  const vaultStatus = useAppStore((s) => s.vaultStatus);
  const activeConversationId = useAppStore((s) => s.activeConversationId);
  const selectedModelId = useAppStore((s) => s.selectedModelId);
  const setSelectedModelId = useAppStore((s) => s.setSelectedModelId);
  const inferenceParams = useAppStore((s) => s.inferenceParams);
  const setInferenceParams = useAppStore((s) => s.setInferenceParams);
  const interactionMode = useAppStore((s) => s.interactionMode);

  const sandboxEnabled = useAppStore((s) => s.sandboxEnabled);
  const setSandboxEnabled = useAppStore((s) => s.setSandboxEnabled);
  const agentModeEnabled = useAppStore((s) => s.agentModeEnabled);
  const setAgentModeEnabled = useAppStore((s) => s.setAgentModeEnabled);
  const smartSkillRouting = useAppStore((s) => s.smartSkillRouting);
  const setSmartSkillRouting = useAppStore((s) => s.setSmartSkillRouting);
  const webSearchEnabled = useAppStore((s) => s.webSearchEnabled);
  const setWebSearchEnabled = useAppStore((s) => s.setWebSearchEnabled);
  const memoryEnabled = useAppStore((s) => s.memoryEnabled);
  const setMemoryEnabled = useAppStore((s) => s.setMemoryEnabled);
  const memoryMaxChars = useAppStore((s) => s.memoryMaxChars);
  const setMemoryMaxChars = useAppStore((s) => s.setMemoryMaxChars);
  const memoryAutoLearn = useAppStore((s) => s.memoryAutoLearn);
  const setMemoryAutoLearn = useAppStore((s) => s.setMemoryAutoLearn);
  const memoryDeepLearning = useAppStore((s) => s.memoryDeepLearning);
  const setMemoryDeepLearning = useAppStore((s) => s.setMemoryDeepLearning);
  const memoryInjectProfile = useAppStore((s) => s.memoryInjectProfile);
  const setMemoryInjectProfile = useAppStore((s) => s.setMemoryInjectProfile);
  const memoryDreamEnabled = useAppStore((s) => s.memoryDreamEnabled);
  const setMemoryDreamEnabled = useAppStore((s) => s.setMemoryDreamEnabled);
  const memoryDreamSynthesis = useAppStore((s) => s.memoryDreamSynthesis);
  const setMemoryDreamSynthesis = useAppStore((s) => s.setMemoryDreamSynthesis);
  const memoryDreamModelSynthesis = useAppStore((s) => s.memoryDreamModelSynthesis);
  const setMemoryDreamModelSynthesis = useAppStore((s) => s.setMemoryDreamModelSynthesis);
  const skillLoadingMode = useAppStore((s) => s.skillLoadingMode);
  const setSkillLoadingMode = useAppStore((s) => s.setSkillLoadingMode);
  const compactionEnabled = useAppStore((s) => s.compactionEnabled);
  const setCompactionEnabled = useAppStore((s) => s.setCompactionEnabled);
  const compactionMaxSummaryTokens = useAppStore((s) => s.compactionMaxSummaryTokens);
  const setCompactionMaxSummaryTokens = useAppStore((s) => s.setCompactionMaxSummaryTokens);
  const setSpillModalTarget = useAppStore((s) => s.setSpillModalTarget);

  const [glassLevel, setGlassLevelState] = useState<GlassLevel>(getStoredGlass);
  const [behaviour, setBehaviourState] = useState<BehaviourPrefs>(getStoredBehaviour);
  const [security, setSecurityState] = useState<SecurityPrefs>(getStoredSecurity);
  const [vaultAutoPrompt, setVaultAutoPromptState] = useState<boolean>(getStoredVaultPrompt);

  const [searchQuery, setSearchQuery] = useState('');
  const searchInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (glassLevel === 'off') {
      document.documentElement.removeAttribute('data-glass');
    } else {
      document.documentElement.setAttribute('data-glass', glassLevel);
    }
  }, [glassLevel]);

  const { totalModels, providerCount } = useMemo(() => {
    const active = MODEL_REGISTRY.filter((m) => !m.deprecated);
    return {
      totalModels: active.length,
      providerCount: new Set(MODEL_REGISTRY.map((m) => m.providerId)).size,
    };
  }, []);
  const motionProfile = useMemo(() => getAnimSpeedProfile(animSpeed), [animSpeed]);
  const activeModel = useMemo(() => findModel(selectedModelId), [selectedModelId]);
  const modeMeta = useMemo(() => interactionModeMeta(interactionMode), [interactionMode]);
  const readyProviderCount = availableProviders ? availableProviders.size : keyRecords.length;

  useEffect(() => {
    const raw = searchParams.get('tab') || pathTab;
    if (raw) {
      setActiveTab(normalizeTab(raw));
    }
  }, [pathTab, searchParams]);

  const handleTabChange = useCallback((tab: SettingsTab) => {
    setActiveTab((prev) => {
      if (prev !== tab) {
        soundManager.play('ui.select');
      }
      return tab;
    });
    if (pathTab) {
      navigate(`/settings/${tab}`, { replace: true });
    } else {
      setSearchParams({ tab }, { replace: true });
    }
  }, [navigate, pathTab, setSearchParams]);

  const returnToWorkspace = useCallback(() => {
    soundManager.play('ui.click');
    navigate(activeConversationId ? `/chat/${activeConversationId}` : '/');
  }, [activeConversationId, navigate]);

  useEffect(() => {
    const handleKeyDown = (e: globalThis.KeyboardEvent) => {
      const activeEl = document.activeElement;
      const isInput = activeEl instanceof HTMLInputElement
        || activeEl instanceof HTMLTextAreaElement
        || activeEl instanceof HTMLSelectElement;

      if (e.key === '/' && !isInput && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        searchInputRef.current?.focus();
        return;
      }
      if (e.key === 'Escape') {
        if (searchQuery) {
          e.preventDefault();
          setSearchQuery('');
          return;
        }
        if (isInput) {
          activeEl?.blur();
          return;
        }
        e.preventDefault();
        returnToWorkspace();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [returnToWorkspace, searchQuery]);

  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);

  const focusTab = useCallback((index: number) => {
    const next = (index + TABS.length) % TABS.length;
    const tab = TABS[next];
    handleTabChange(tab.id);
    tabRefs.current[next]?.focus();
  }, [handleTabChange]);

  const handleTabKeyDown = useCallback((e: KeyboardEvent<HTMLButtonElement>, index: number) => {
    switch (e.key) {
      case 'ArrowDown':
      case 'ArrowRight':
        e.preventDefault();
        focusTab(index + 1);
        break;
      case 'ArrowUp':
      case 'ArrowLeft':
        e.preventDefault();
        focusTab(index - 1);
        break;
      case 'Home':
        e.preventDefault();
        focusTab(0);
        break;
      case 'End':
        e.preventDefault();
        focusTab(TABS.length - 1);
        break;
      default:
        break;
    }
  }, [focusTab]);

  const setGlassLevel = useCallback((level: GlassLevel) => {
    setGlassLevelState(level);
    try { localStorage.setItem(GLASS_KEY, level); } catch { /* noop */ }
    if (level === 'off') {
      document.documentElement.removeAttribute('data-glass');
    } else {
      document.documentElement.setAttribute('data-glass', level);
    }
  }, []);

  const toggleVaultAutoPrompt = useCallback(() => {
    setVaultAutoPromptState((prev) => {
      const next = !prev;
      try { localStorage.setItem(VAULT_PROMPT_KEY, String(next)); } catch { /* noop */ }
      return next;
    });
  }, []);

  const updateBehaviour = useCallback((patch: Partial<BehaviourPrefs>) => {
    setBehaviourState((prev) => {
      const next = { ...prev, ...patch };
      try { localStorage.setItem(BEHAVIOUR_KEY, JSON.stringify(next)); } catch { /* noop */ }
      return next;
    });
  }, []);

  const updateSecurity = useCallback((patch: Partial<SecurityPrefs>) => {
    setSecurityState((prev) => {
      const next = { ...prev, ...patch };
      try { localStorage.setItem(SECURITY_KEY, JSON.stringify(next)); } catch { /* noop */ }
      return next;
    });
  }, []);

  const tabMatches = useMemo(() => {
    if (!searchQuery.trim()) return {};
    const q = searchQuery.toLowerCase();
    const result: Partial<Record<SettingsTab, number>> = {};
    for (const tab of TABS) {
      let count = 0;
      if (tab.label.toLowerCase().includes(q)) count += 3;
      if (tab.description.toLowerCase().includes(q)) count += 2;
      for (const kw of tab.keywords) {
        if (kw.includes(q)) count += 1;
      }
      if (count > 0) result[tab.id] = count;
    }
    return result;
  }, [searchQuery]);

  const matchingTabs = useMemo(() => {
    if (!searchQuery.trim()) return TABS;
    return TABS.filter((t) => tabMatches[t.id] != null);
  }, [searchQuery, tabMatches]);

  useEffect(() => {
    if (searchQuery.trim() && matchingTabs.length > 0 && !matchingTabs.some((t) => t.id === activeTab)) {
      handleTabChange(matchingTabs[0].id);
    }
  }, [searchQuery, matchingTabs, activeTab, handleTabChange]);

  const tabMetaMap = useMemo<Partial<Record<SettingsTab, string>>>(() => ({
    behaviour: activeModel?.displayName.split(' ').slice(0, 2).join(' ') ?? selectedModelId,
    agent: sandboxEnabled ? 'Sandbox on' : 'Sandbox off',
    memory: memoryEnabled ? 'On' : 'Off',
    'api-keys': `${readyProviderCount}/${providerCount}`,
    security: vaultStatus === 'unlocked' ? 'Open' : 'Locked',
    data: `${conversations.length}`,
  }), [activeModel, selectedModelId, sandboxEnabled, memoryEnabled, readyProviderCount, providerCount, vaultStatus, conversations.length]);

  const activeHeading = TAB_HEADINGS[activeTab] || TAB_HEADINGS.appearance;
  const activeGroup = TAB_GROUPS.find((group) => group.id === TABS.find((t) => t.id === activeTab)?.group);
  const hasSearchResults = !searchQuery.trim() || matchingTabs.length > 0;

  const isInstant = Boolean(reduced) || animSpeed === 'instant';
  const tabEnterDurationSec = isInstant ? 0.001 : Math.max(0.15, motionProfile.enterMs / 1000);
  const tabExitDurationSec = isInstant ? 0.001 : Math.max(0.09, motionProfile.exitMs / 1000);
  const travel = isInstant ? 0 : Math.min(14, Math.max(6, motionProfile.travelPx));

  const panelKey = hasSearchResults ? activeTab : 'empty-search';
  const tabNavRef = useRef<{ key: string; dir: 1 | -1 }>({ key: panelKey, dir: 1 });
  if (tabNavRef.current.key !== panelKey) {
    const prevIdx = TABS.findIndex((t) => t.id === tabNavRef.current.key);
    const nextIdx = TABS.findIndex((t) => t.id === panelKey);
    const dir: 1 | -1 = prevIdx >= 0 && nextIdx >= 0 && nextIdx < prevIdx ? -1 : 1;
    tabNavRef.current = { key: panelKey, dir };
  }
  const tabDir = tabNavRef.current.dir;

  const verticalTabVariants = useMemo<Variants>(() => ({
    initial: (dir: 1 | -1) => (
      isInstant
        ? { opacity: 1, y: 0 }
        : { opacity: 0, y: dir * travel }
    ),
    animate: {
      opacity: 1,
      y: 0,
      transition: isInstant
        ? { duration: 0.001 }
        : {
            y: { duration: tabEnterDurationSec, ease: motionProfile.easeOut },
            opacity: { duration: Number((tabEnterDurationSec * 0.85).toFixed(3)), ease: motionProfile.easeOut },
          },
    },
    exit: (dir: 1 | -1) => (
      isInstant
        ? { opacity: 0, y: 0, transition: { duration: 0.001 } }
        : {
            opacity: 0,
            y: -dir * Math.max(2, Math.round(travel * 0.6)),
            transition: {
              y: { duration: tabExitDurationSec, ease: motionProfile.easeOut },
              opacity: { duration: tabExitDurationSec, ease: motionProfile.easeOut },
            },
          }
    ),
  }), [isInstant, motionProfile.easeOut, tabEnterDurationSec, tabExitDurationSec, travel]);

  const headerSwapVariants = useMemo<Variants>(() => ({
    initial: isInstant ? { opacity: 1, y: 0 } : { opacity: 0, y: Math.min(4, Math.round(travel * 0.35)) },
    animate: {
      opacity: 1,
      y: 0,
      transition: isInstant
        ? { duration: 0.001 }
        : { duration: Number((tabEnterDurationSec * 0.85).toFixed(3)), ease: motionProfile.easeOut },
    },
    exit: isInstant
      ? { opacity: 0, y: 0, transition: { duration: 0.001 } }
      : {
          opacity: 0,
          y: -Math.min(3, Math.round(travel * 0.25)),
          transition: { duration: tabExitDurationSec, ease: motionProfile.easeOut },
        },
  }), [isInstant, motionProfile.easeOut, tabEnterDurationSec, tabExitDurationSec, travel]);

  return (
    <div className={styles.settingsPage}>
      <h1 className="sr-only">Settings</h1>

      <header className={styles.settingsHeader}>
        <div className={styles.headerLeft}>
          <div className={styles.headerTitleBlock}>
            <span className={styles.pageTitle}>Control Center</span>
          </div>
        </div>

        <nav className={styles.postureStrip} aria-label="System posture shortcuts">
          <button
            type="button"
            className={styles.postureBtn}
            onClick={() => handleTabChange('behaviour')}
            title="Active default model"
          >
            {activeModel && (
              <ProviderIcon providerId={activeModel.providerId} family={activeModel.family} size={13} />
            )}
            <span className={styles.postureMono}>
              {activeModel?.displayName ?? selectedModelId}
            </span>
          </button>
          <button
            type="button"
            className={styles.postureBtn}
            onClick={() => handleTabChange('agent')}
            title="Current interaction mode and sandbox state"
          >
            <span className={styles.postureDot} data-tone={sandboxEnabled ? 'ok' : undefined} />
            <span>{modeMeta.label}</span>
            <span className={styles.postureMono}>
              {sandboxEnabled ? 'Sandbox' : 'Text only'}
            </span>
          </button>
          <button
            type="button"
            className={styles.postureBtn}
            onClick={() => handleTabChange('api-keys')}
            title="Configured providers and vault lock status"
          >
            <span
              className={styles.postureDot}
              data-tone={readyProviderCount > 0 ? 'ok' : 'warn'}
            />
            <span>Providers</span>
            <span className={styles.postureMono}>{readyProviderCount}/{providerCount}</span>
          </button>
          <button
            type="button"
            className={styles.postureBtn}
            onClick={() => handleTabChange('security')}
            title="Local vault status"
          >
            <span
              className={styles.postureDot}
              data-tone={vaultStatus === 'unlocked' ? 'ok' : undefined}
            />
            <span>Vault</span>
            <span className={styles.postureMono}>
              {vaultStatus === 'unlocked' ? 'Unlocked' : 'Locked'}
            </span>
          </button>
        </nav>
      </header>

      <div className={styles.settingsBody}>
        <aside className={styles.tabNavSidebar} aria-label="Settings navigation">
          <div className={styles.tabSearchBox}>
            <Search size={13} className={styles.tabSearchIcon} aria-hidden="true" />
            <input
              ref={searchInputRef}
              type="text"
              placeholder="Search settings (/)"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className={styles.tabSearchInput}
              aria-label="Search settings"
            />
            {searchQuery && (
              <button
                type="button"
                className={styles.tabSearchClear}
                onClick={() => setSearchQuery('')}
                aria-label="Clear search"
              >
                <X size={12} aria-hidden="true" />
              </button>
            )}
          </div>

          <LayoutGroup id="settings-rail">
            <div className={styles.tabNav} role="tablist" aria-label="Settings sections" aria-orientation="vertical">
              {TAB_GROUPS.map((group) => {
                const groupTabs = matchingTabs.filter((tab) => tab.group === group.id);
                if (groupTabs.length === 0) return null;
                return (
                  <div key={group.id} className={styles.tabGroup}>
                    <span className={styles.tabGroupLabel}>{group.label}</span>
                    {groupTabs.map((tab) => {
                      const index = TABS.indexOf(tab);
                      const isActive = activeTab === tab.id;
                      const rightMeta = tabMetaMap[tab.id];
                      return (
                        <button
                          key={tab.id}
                          ref={(el) => { tabRefs.current[index] = el; }}
                          id={`settings-tab-${tab.id}`}
                          className={styles.tabBtn}
                          data-active={isActive}
                          onClick={() => handleTabChange(tab.id)}
                          onKeyDown={(e) => handleTabKeyDown(e, index)}
                          type="button"
                          role="tab"
                          aria-selected={isActive}
                          aria-controls={`settings-panel-${tab.id}`}
                          tabIndex={isActive ? 0 : -1}
                        >
                          {isActive && (
                            <motion.span
                              layoutId="settings-active-bar"
                              className={styles.tabActiveBar}
                              transition={isInstant ? { duration: 0.001 } : motionProfile.spring}
                              aria-hidden="true"
                            />
                          )}
                          <span className={styles.tabIconWrap}>
                            <tab.icon size={15} strokeWidth={1.75} aria-hidden="true" />
                          </span>
                          <span className={styles.tabLabelStack}>
                            <span className={styles.tabLabel}>{tab.label}</span>
                            <span className={styles.tabDesc}>{tab.description}</span>
                          </span>
                          {rightMeta && (
                            <span className={styles.tabCountMeta}>{rightMeta}</span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                );
              })}
            </div>
          </LayoutGroup>
        </aside>

        <main
          className={styles.settingsContent}
          role="tabpanel"
          id={`settings-panel-${activeTab}`}
          aria-labelledby={`settings-tab-${activeTab}`}
          tabIndex={0}
        >
          <div className={styles.contentInner}>
            <div className={styles.contentHeaderGrid}>
              <AnimatePresence mode="sync" initial={false}>
                <motion.header
                  key={panelKey}
                  className={styles.contentHeader}
                  variants={headerSwapVariants}
                  initial="initial"
                  animate="animate"
                  exit="exit"
                >
                  <span className={styles.contentEyebrow}>
                    {hasSearchResults ? (activeGroup?.label ?? 'Settings') : 'Settings'}
                  </span>
                  <h2 className={styles.contentTitle}>
                    {hasSearchResults ? activeHeading.title : 'Search'}
                  </h2>
                  <p className={styles.contentSubtitle}>
                    {hasSearchResults ? activeHeading.subtitle : 'Find any setting by name or topic.'}
                  </p>
                </motion.header>
              </AnimatePresence>
            </div>

            <div className={styles.tabPanelGrid}>
              <AnimatePresence mode="sync" initial={false} custom={tabDir}>
                <TabSlidePanel
                  key={panelKey}
                  direction={tabDir}
                  variants={verticalTabVariants}
                >
                {!hasSearchResults ? (
                  <div className={styles.emptySearch}>
                    <SearchX size={20} aria-hidden="true" />
                    <span className={styles.emptySearchTitle}>No settings match “{searchQuery}”</span>
                    <span className={styles.emptySearchText}>
                      Try a shorter word, like “theme”, “memory”, or “keys”.
                    </span>
                    <button
                      type="button"
                      className={styles.searchClearLink}
                      onClick={() => setSearchQuery('')}
                    >
                      Clear search
                    </button>
                  </div>
                ) : (
                  <>
                    {searchQuery.trim() && (
                      <div className={styles.searchMatchesBanner}>
                        <span>
                          {matchingTabs.length} {matchingTabs.length === 1 ? 'section' : 'sections'} match “{searchQuery}”
                        </span>
                        <button
                          type="button"
                          className={styles.searchClearLink}
                          onClick={() => setSearchQuery('')}
                        >
                          Clear
                        </button>
                      </div>
                    )}

                    {activeTab === 'appearance' && (
                      <AppearanceTab
                        theme={theme}
                        resolvedTheme={resolvedTheme}
                        setTheme={setTheme}
                        density={density}
                        setDensity={setDensity}
                        animSpeed={animSpeed}
                        setAnimSpeed={setAnimSpeed}
                        timeZone={timeZone}
                        setTimeZone={setTimeZone}
                        glassLevel={glassLevel}
                        setGlassLevel={setGlassLevel}
                      />
                    )}

                    {activeTab === 'personality' && (
                      <PersonalityTab />
                    )}

                    {activeTab === 'behaviour' && (
                      <BehaviourTab
                        behaviour={behaviour}
                        updateBehaviour={updateBehaviour}
                        inferenceParams={inferenceParams}
                        setInferenceParams={setInferenceParams}
                        selectedModelId={selectedModelId}
                        setSelectedModelId={setSelectedModelId}
                        activeConversationId={activeConversationId}
                      />
                    )}

                    {activeTab === 'skills' && <SkillsCard />}

                    {activeTab === 'agent' && (
                      <AgentTab
                        sandboxEnabled={sandboxEnabled}
                        setSandboxEnabled={setSandboxEnabled}
                        agentModeEnabled={agentModeEnabled}
                        setAgentModeEnabled={setAgentModeEnabled}
                        smartSkillRouting={smartSkillRouting}
                        setSmartSkillRouting={setSmartSkillRouting}
                        webSearchEnabled={webSearchEnabled}
                        setWebSearchEnabled={setWebSearchEnabled}
                        skillLoadingMode={skillLoadingMode}
                        setSkillLoadingMode={setSkillLoadingMode}
                        compactionEnabled={compactionEnabled}
                        setCompactionEnabled={setCompactionEnabled}
                        compactionMaxSummaryTokens={compactionMaxSummaryTokens}
                        setCompactionMaxSummaryTokens={setCompactionMaxSummaryTokens}
                      />
                    )}

                    {activeTab === 'memory' && (
                      <MemoryTab
                        memoryEnabled={memoryEnabled}
                        setMemoryEnabled={setMemoryEnabled}
                        memoryMaxChars={memoryMaxChars}
                        setMemoryMaxChars={setMemoryMaxChars}
                        memoryAutoLearn={memoryAutoLearn}
                        setMemoryAutoLearn={setMemoryAutoLearn}
                        memoryDeepLearning={memoryDeepLearning}
                        setMemoryDeepLearning={setMemoryDeepLearning}
                        memoryInjectProfile={memoryInjectProfile}
                        setMemoryInjectProfile={setMemoryInjectProfile}
                        memoryDreamEnabled={memoryDreamEnabled}
                        setMemoryDreamEnabled={setMemoryDreamEnabled}
                        memoryDreamSynthesis={memoryDreamSynthesis}
                        setMemoryDreamSynthesis={setMemoryDreamSynthesis}
                        memoryDreamModelSynthesis={memoryDreamModelSynthesis}
                        setMemoryDreamModelSynthesis={setMemoryDreamModelSynthesis}
                      />
                    )}

                    {activeTab === 'intelligence' && <IntelligenceTab />}

                    {activeTab === 'plugins' && (
                      <PluginsTab />
                    )}

                    {activeTab === 'chat' && (
                      <ChatUXTab
                        behaviour={behaviour}
                        updateBehaviour={updateBehaviour}
                      />
                    )}

                    {activeTab === 'sound' && <SoundTab />}

                    {activeTab === 'api-keys' && <ApiKeysTab />}

                    {activeTab === 'security' && (
                      <SecurityTab
                        security={security}
                        updateSecurity={updateSecurity}
                        vaultStatus={vaultStatus}
                        vaultAutoPrompt={vaultAutoPrompt}
                        toggleVaultAutoPrompt={toggleVaultAutoPrompt}
                      />
                    )}

                    {activeTab === 'data' && (
                      <DataStorageTab
                        conversationsCount={conversations.length}
                        keyRecordsCount={keyRecords.length}
                        setAnimSpeed={setAnimSpeed}
                        setGlassLevel={setGlassLevel}
                        setBehaviourState={setBehaviourState}
                        setSecurityState={setSecurityState}
                        setVaultAutoPromptState={setVaultAutoPromptState}
                        onOpenSpill={(spill) => setSpillModalTarget({ id: spill.id, chars: spill.text?.length ?? 0 })}
                      />
                    )}

                    {activeTab === 'diagnostics' && (
                      <DiagnosticsTab
                        initialSubView={diagnosticsIntent.subView}
                        initialErrorsFilter={diagnosticsIntent.errorsFilter}
                      />
                    )}

                    {activeTab === 'about' && (
                      <AboutTab
                        totalModels={totalModels}
                        providerCount={providerCount}
                        totalConversations={conversations.length}
                        configuredProviders={keyRecords.length}
                      />
                    )}
                  </>
                )}
                </TabSlidePanel>
              </AnimatePresence>
            </div>
          </div>
        </main>
      </div>
    </div>
  );
}
