/**
 * CommandPalette — Cmd+K fuzzy-search command palette
 *
 * Actions: navigate, new chat, switch model, toggle theme, export, etc.
 */

import { useState, useRef, useEffect, useMemo, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import { motion, AnimatePresence, useReducedMotion } from 'framer-motion';
import {
  Search, MessageSquare, Plus, Sun, Moon, Settings,
  Columns2, PanelRight, Eye, SlidersHorizontal, FileJson, FileText, BookOpen, Puzzle,
  Volume2, VolumeX, Layers, Boxes, Activity, FileSearch, ListChecks, LayoutDashboard,
  Keyboard, BrainCircuit, Sparkles,
} from 'lucide-react';
import { useAppStore } from '../../store';
import { usePluginRuntime } from '../../hooks/use-plugins';
import { pluginCommands } from '../../plugin/runtime';
import { runPluginCommand } from '../plugins/run-plugin-command';
import { MODEL_REGISTRY } from '../../constants/model-registry';
import { PROVIDER_META } from '../../constants/provider-meta';
import { useTheme } from '../../hooks/use-theme';
import { getCommandPaletteMotion } from '../../lib/motion';
import { soundManager } from '../../lib/sound';
import { useSoundPreferences } from '../../hooks/use-sound-preferences';
import {
  preloadApniPage,
  preloadExtensionsPage,
  preloadIntelligencePage,
  preloadSettingsPage,
  preloadStudioPage,
  preloadWorkPage,
} from '../../lib/route-preload';
import styles from './CommandPalette.module.css';

export interface CommandAction {
  id: string;
  label: string;
  category: string;
  icon: React.ReactNode;
  keywords?: string[];
  action: () => void;
}

interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
}

export function CommandPalette({ open, onClose }: CommandPaletteProps): JSX.Element | null {
  const [query, setQuery] = useState('');
  const [selectedIndex, setSelectedIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const navigate = useNavigate();
  const { resolvedTheme, toggleTheme } = useTheme();
  const pluginRuntime = usePluginRuntime();
  const addToast = useAppStore((s) => s.addToast);

  const conversations = useAppStore((s) => s.conversations);
  const activeConversationId = useAppStore((s) => s.activeConversationId);
  const artifacts = useAppStore((s) => s.artifacts);
  const setActiveArtifact = useAppStore((s) => s.setActiveArtifact);
  const createConversation = useAppStore((s) => s.createConversation);
  const setSelectedModelId = useAppStore((s) => s.setSelectedModelId);
  const toggleCanvas = useAppStore((s) => s.toggleCanvas);
  const toggleFocusMode = useAppStore((s) => s.toggleFocusMode);
  const setParamDrawerOpen = useAppStore((s) => s.setParamDrawerOpen);
  const paramDrawerOpen = useAppStore((s) => s.paramDrawerOpen);
  const setComparisonMode = useAppStore((s) => s.setComparisonMode);
  const skillConfig = useAppStore((s) => s.skillConfig);
  const setSkillMode = useAppStore((s) => s.setSkillMode);
  const animSpeed = useAppStore((s) => s.animSpeed);
  const reduced = Boolean(useReducedMotion());
  const paletteMotion = useMemo(() => getCommandPaletteMotion(animSpeed, reduced), [animSpeed, reduced]);
  const { prefs: soundPrefs, setEnabled: setSoundEnabled } = useSoundPreferences();
  const actions = useMemo((): CommandAction[] => {
    const list: CommandAction[] = [];

    // Navigation
    list.push(
      {
        id: 'new-chat',
        label: 'New Conversation',
        category: 'Actions',
        icon: <Plus size={16} />,
        keywords: ['new', 'chat', 'conversation', 'create'],
        action: () => {
          const conv = createConversation();
          navigate(`/chat/${conv.id}`);
        },
      },
      {
        id: 'find-in-conversation',
        label: 'Find in Conversation',
        category: 'Actions',
        icon: <Search size={16} />,
        keywords: ['search', 'find', 'conversation', 'message', 'text', 'grep'],
        action: () => {
          if (!activeConversationId) {
            addToast({
              type: 'info',
              title: 'Open a conversation to search it',
              dismissible: true,
              duration: 3000,
            });
            return;
          }
          window.dispatchEvent(new CustomEvent('byok:search-conversation'));
        },
      },
      {
        id: 'keyboard-shortcuts',
        label: 'Keyboard Shortcuts',
        category: 'Actions',
        icon: <Keyboard size={16} />,
        keywords: ['shortcuts', 'keys', 'keyboard', 'help'],
        action: () => window.dispatchEvent(new CustomEvent('byok:shortcuts')),
      },
      {
        id: 'new-project',
        label: 'New Studio Project',
        category: 'Actions',
        icon: <Boxes size={16} />,
        keywords: ['new', 'project', 'brain', 'index', 'studio'],
        action: () => navigate('/studio/projects?new=1'),
      },
      {
        id: 'new-run',
        label: 'New Autonomous Run',
        category: 'Actions',
        icon: <Activity size={16} />,
        keywords: ['new', 'run', 'execution', 'studio'],
        action: () => navigate('/studio/runs?new=1'),
      },
      {
        id: 'new-job',
        label: 'New Background Job',
        category: 'Actions',
        icon: <Activity size={16} />,
        keywords: ['new', 'job', 'background', 'worker', 'work'],
        action: () => navigate('/work/jobs?new=1'),
      },
      {
        id: 'new-commitment',
        label: 'New Commitment',
        category: 'Actions',
        icon: <ListChecks size={16} />,
        keywords: ['new', 'commitment', 'ledger', 'work'],
        action: () => navigate('/work/commitments?new=1'),
      },
      {
        id: 'nav-chat',
        label: 'Go to Chat',
        category: 'Navigation',
        icon: <MessageSquare size={16} />,
        keywords: ['chat', 'home', 'conversation'],
        action: () => navigate(activeConversationId ? `/chat/${activeConversationId}` : '/'),
      },
      {
        id: 'nav-studio-projects',
        label: 'Studio: Projects',
        category: 'Navigation',
        icon: <Boxes size={16} />,
        keywords: ['studio', 'projects', 'brain', 'codebase'],
        action: () => navigate('/studio/projects'),
      },
      {
        id: 'nav-studio-runs',
        label: 'Studio: Execution Runs',
        category: 'Navigation',
        icon: <Activity size={16} />,
        keywords: ['studio', 'runs', 'execution', 'replay'],
        action: () => navigate('/studio/runs'),
      },
      {
        id: 'nav-studio-research',
        label: 'Studio: Research',
        category: 'Navigation',
        icon: <FileSearch size={16} />,
        keywords: ['studio', 'research', 'dossier', 'investigations'],
        action: () => navigate('/studio/research'),
      },
      {
        id: 'nav-studio-artifacts',
        label: 'Studio: Artifacts',
        category: 'Navigation',
        icon: <Layers size={16} />,
        keywords: ['studio', 'artifacts', 'files', 'preview'],
        action: () => navigate('/studio/artifacts'),
      },
      {
        id: 'nav-work-overview',
        label: 'Work: Overview',
        category: 'Navigation',
        icon: <LayoutDashboard size={16} />,
        keywords: ['work', 'overview', 'queue', 'attention'],
        action: () => navigate('/work/overview'),
      },
      {
        id: 'nav-work-jobs',
        label: 'Work: Background Jobs',
        category: 'Navigation',
        icon: <Activity size={16} />,
        keywords: ['work', 'jobs', 'worker'],
        action: () => navigate('/work/jobs'),
      },
      {
        id: 'nav-work-commitments',
        label: 'Work: Commitments',
        category: 'Navigation',
        icon: <ListChecks size={16} />,
        keywords: ['work', 'commitments', 'inbox', 'scoreboard'],
        action: () => navigate('/work/commitments'),
      },
      {
        id: 'nav-intelligence',
        label: 'Intelligence OS',
        category: 'Navigation',
        icon: <BrainCircuit size={16} />,
        keywords: ['intelligence', 'missions', 'plans', 'workspace', 'tools', 'safety'],
        action: () => {
          preloadIntelligencePage();
          navigate('/intelligence');
        },
      },
      {
        id: 'nav-apni',
        label: 'APNI-X: Adaptive Intelligence',
        category: 'Navigation',
        icon: <Sparkles size={16} />,
        keywords: ['apni', 'adaptive', 'preferences', 'learning', 'rules'],
        action: () => {
          preloadApniPage();
          navigate('/apni');
        },
      },
      {
        id: 'nav-ext-skills',
        label: 'Extensions: Skills',
        category: 'Navigation',
        icon: <BookOpen size={16} />,
        keywords: ['extensions', 'skills', 'prompts'],
        action: () => navigate('/extensions/skills'),
      },
      {
        id: 'nav-ext-plugins',
        label: 'Extensions: Plugins & MCP',
        category: 'Navigation',
        icon: <Puzzle size={16} />,
        keywords: ['extensions', 'plugins', 'apx', 'mcp'],
        action: () => navigate('/extensions/plugins'),
      },
      {
        id: 'settings',
        label: 'Open Settings',
        category: 'Navigation',
        icon: <Settings size={16} />,
        keywords: ['settings', 'keys', 'api', 'vault'],
        action: () => {
          preloadSettingsPage();
          navigate('/settings');
        },
      },
    );

    list.push({
      id: 'toggle-theme',
      label: `Switch to ${resolvedTheme === 'dark' ? 'Light' : 'Dark'} Mode`,
      category: 'Actions',
      icon: resolvedTheme === 'dark' ? <Sun size={16} /> : <Moon size={16} />,
      keywords: ['theme', 'dark', 'light', 'mode'],
      action: toggleTheme,
    });

    list.push({
      id: 'toggle-sound',
      label: soundPrefs.enabled ? 'Mute Sound Effects' : 'Enable Sound Effects',
      category: 'Actions',
      icon: soundPrefs.enabled ? <VolumeX size={16} /> : <Volume2 size={16} />,
      keywords: ['sound', 'audio', 'mute', 'unmute', 'sfx', 'volume'],
      action: () => {
        const next = !soundPrefs.enabled;
        setSoundEnabled(next);
        if (next) soundManager.play('ui.select');
      },
    });

    list.push({
      id: 'toggle-canvas',
      label: 'Toggle Canvas Panel',
      category: 'Actions',
      icon: <PanelRight size={16} />,
      keywords: ['canvas', 'panel', 'artifact'],
      action: toggleCanvas,
    });

    list.push({
      id: 'toggle-focus',
      label: 'Toggle Focus Mode',
      category: 'Actions',
      icon: <Eye size={16} />,
      keywords: ['focus', 'distraction', 'zen'],
      action: toggleFocusMode,
    });

    list.push({
      id: 'toggle-params',
      label: 'Toggle Parameters Drawer',
      category: 'Actions',
      icon: <SlidersHorizontal size={16} />,
      keywords: ['parameters', 'settings', 'temperature'],
      action: () => setParamDrawerOpen(!paramDrawerOpen),
    });

    list.push({
      id: 'compare-mode',
      label: 'Start Parallel Comparison',
      category: 'Actions',
      icon: <Columns2 size={16} />,
      keywords: ['compare', 'parallel', 'side'],
      action: () => setComparisonMode(true),
    });

    // Skills
    list.push({
      id: 'open-skills',
      label: 'Open Skill Library',
      category: 'Actions',
      icon: <BookOpen size={16} />,
      keywords: ['skills', 'library', 'expertise', 'extensions'],
      action: () => navigate('/extensions/skills'),
    });

    list.push({
      id: 'toggle-skills',
      label: skillConfig.mode === 'disabled' ? 'Enable Skill Library' : 'Disable Skill Library',
      category: 'Actions',
      icon: <BookOpen size={16} />,
      keywords: ['skills', 'toggle', 'enable', 'disable'],
      action: () => setSkillMode(skillConfig.mode === 'disabled' ? 'all' : 'disabled'),
    });

    list.push({
      id: 'export-md',
      label: 'Export as Markdown',
      category: 'Export',
      icon: <FileText size={16} />,
      keywords: ['export', 'markdown', 'download', 'save'],
      action: () => {
        document.dispatchEvent(new CustomEvent('byok:export', { detail: { format: 'markdown' } }));
      },
    });

    list.push({
      id: 'export-json',
      label: 'Export as JSON',
      category: 'Export',
      icon: <FileJson size={16} />,
      keywords: ['export', 'json', 'download', 'data'],
      action: () => {
        document.dispatchEvent(new CustomEvent('byok:export', { detail: { format: 'json' } }));
      },
    });

    // Models
    for (const model of MODEL_REGISTRY.filter((m) => !m.deprecated)) {
      const meta = PROVIDER_META[model.providerId];
      list.push({
        id: `model-${model.id}`,
        label: `Switch to ${model.displayName}`,
        category: 'Models',
        icon: (
          <span
            style={{
              width: 8,
              height: 8,
              borderRadius: '50%',
              background: `var(${meta.colorVar})`,
              display: 'inline-block',
            }}
          />
        ),
        keywords: [model.displayName.toLowerCase(), model.providerId, model.family.toLowerCase()],
        action: () => setSelectedModelId(model.id),
      });
    }

    // Recent conversations
    for (const conv of conversations.slice(0, 8)) {
      list.push({
        id: `conv-${conv.id}`,
        label: conv.title,
        category: 'Conversations',
        icon: <MessageSquare size={16} />,
        keywords: [conv.title.toLowerCase()],
        action: () => navigate(`/chat/${conv.id}`),
      });
    }

    for (const artifact of Array.from(artifacts.values()).slice(0, 8)) {
      list.push({
        id: `artifact-${artifact.id}`,
        label: artifact.title,
        category: 'Artifacts',
        icon: <Layers size={16} />,
        keywords: [artifact.title.toLowerCase(), artifact.type, 'artifact'],
        action: () => {
          setActiveArtifact(artifact.id);
          navigate('/studio/artifacts');
        },
      });
    }

    for (const command of pluginRuntime.plugins.some((plugin) => plugin.active) ? pluginCommands() : []) {
      list.push({
        id: `plugin:${command.pluginId}:${command.id}`,
        label: command.label,
        category: 'Plugins',
        icon: <Puzzle size={16} />,
        keywords: [command.pluginName, 'plugin', ...(command.keywords ?? [])],
        action: () => {
          void runPluginCommand(command, navigate).then((message) => {
            if (!message) return;
            addToast({
              type: 'info',
              title: command.label,
              description: message,
              dismissible: true,
              duration: 4000,
            });
          });
        },
      });
    }

    return list;
  }, [
    conversations, activeConversationId, artifacts, setActiveArtifact, createConversation, navigate, resolvedTheme, toggleTheme,
    toggleCanvas, toggleFocusMode, setParamDrawerOpen, paramDrawerOpen,
    setSelectedModelId, setComparisonMode, skillConfig.mode, setSkillMode,
    pluginRuntime.plugins, addToast, soundPrefs.enabled, setSoundEnabled,
  ]);

  const filtered = useMemo(() => {
    if (!query.trim()) return actions;
    const q = query.toLowerCase();
    return actions.filter((a) => {
      if (a.label.toLowerCase().includes(q)) return true;
      if (a.category.toLowerCase().includes(q)) return true;
      return a.keywords?.some((k) => k.includes(q)) ?? false;
    });
  }, [query, actions]);

  // Reset on open and restore prior focus on close
  useEffect(() => {
    if (open) {
      preloadSettingsPage();
      preloadStudioPage();
      preloadWorkPage();
      preloadExtensionsPage();
      preloadIntelligencePage();
      preloadApniPage();
      previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setQuery('');
      setSelectedIndex(0);
      const raf = requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
      return () => cancelAnimationFrame(raf);
    } else if (previousFocusRef.current) {
      const target = previousFocusRef.current;
      previousFocusRef.current = null;
      target.focus?.({ preventScroll: true });
    }
  }, [open]);

  // Keyboard navigation
  const handleKeyDown = useCallback((e: React.KeyboardEvent) => {
    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault();
        setSelectedIndex((prev) => Math.min(prev + 1, filtered.length - 1));
        break;
      case 'ArrowUp':
        e.preventDefault();
        setSelectedIndex((prev) => Math.max(prev - 1, 0));
        break;
      case 'Enter':
        e.preventDefault();
        if (filtered[selectedIndex]) {
          const item = filtered[selectedIndex];
          if (item.id !== 'toggle-sound') {
            soundManager.play('ui.select');
          }
          item.action();
          onClose();
        }
        break;
      case 'Escape':
        e.preventDefault();
        onClose();
        break;
    }
  }, [filtered, selectedIndex, onClose]);

  // Scroll selected into view
  useEffect(() => {
    const el = listRef.current?.querySelector('[data-selected="true"]') as HTMLElement | null | undefined;
    el?.scrollIntoView({ block: 'nearest' });
  }, [selectedIndex, query]);

  // Group by category
  const grouped = new Map<string, CommandAction[]>();
  for (const a of filtered) {
    const list = grouped.get(a.category) ?? [];
    list.push(a);
    grouped.set(a.category, list);
  }

  let flatIndex = -1;

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          key="command-palette-overlay"
          className={styles.overlay}
          initial="initial"
          animate="animate"
          exit="exit"
        >
          <motion.div
            className={styles.backdrop}
            onClick={onClose}
            aria-hidden="true"
            variants={paletteMotion.backdrop}
          />
          <motion.div
            className={styles.palette}
            data-glass-surface
            role="dialog"
            aria-modal="true"
            aria-label="Command palette"
            onKeyDown={handleKeyDown}
            variants={paletteMotion.panel}
          >
            <div className={styles.searchRow}>
              <Search size={16} className={styles.searchIcon} aria-hidden="true" />
              <input
                ref={inputRef}
                className={`${styles.searchInput} border-none`}
                type="text"
                value={query}
                onChange={(e) => { setQuery(e.target.value); setSelectedIndex(0); }}
                placeholder="Type a command…"
                aria-label="Search commands"
              />
            </div>
            <motion.div className={styles.resultList} ref={listRef} variants={paletteMotion.results}>
              {filtered.length === 0 && (
                <div className={styles.emptyResult}>No matching commands</div>
              )}
              {Array.from(grouped.entries()).map(([category, items]) => (
                <div key={category}>
                  <div className={styles.categoryLabel}>{category}</div>
                  {items.map((item) => {
                    flatIndex++;
                    const idx = flatIndex;
                    const isSelected = idx === selectedIndex;
                    return (
                      <button
                        key={item.id}
                        className={styles.resultItem}
                        data-selected={isSelected}
                        onClick={() => {
                          if (item.id !== 'toggle-sound') {
                            soundManager.play('ui.select');
                          }
                          item.action();
                          onClose();
                        }}
                        onMouseEnter={() => setSelectedIndex(idx)}
                        type="button"
                      >
                        {isSelected && (
                          <span
                            className={styles.resultActiveBg}
                            aria-hidden="true"
                          />
                        )}
                        <span className={styles.resultIcon}>{item.icon}</span>
                        <span className={styles.resultLabel}>{item.label}</span>
                      </button>
                    );
                  })}
                </div>
              ))}
            </motion.div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
