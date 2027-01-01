/**
 * Sidebar — conversation navigation for BYOK Chat.
 *
 * Two layouts of one component: the full list, and a 56px rail that keeps every
 * destination reachable (icon buttons carry `title` + `aria-label` because the
 * region clips overflow while its width animates). Conversations, search and
 * the new-chat action all read and write the app store — this is the only
 * source of truth for history.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import {
  Plus,
  Settings,
  MessageSquare,
  Search,
  X,
  ListChecks,
  Activity,
  PanelLeftClose,
  PanelLeftOpen,
  Puzzle,
  Layers,
  Boxes,
  Clock,
  BrainCircuit,
  Sparkles,
} from 'lucide-react';
import { useAppStore } from '../../store';
import { usePluginRuntime } from '../../hooks/use-plugins';
import { useCustomSkills } from '../../lib/custom-skills';
import { useMediaQuery } from '../../hooks/use-media-query';
import { GlideMenu } from '../shared/GlideMenu';
import { SidebarItem } from './SidebarItem';
import type { Conversation } from '../../types/conversations';
import { soundManager } from '../../lib/sound';
import {
  preloadApniPage,
  preloadExtensionsPage,
  preloadIntelligencePage,
  preloadSettingsPage,
  preloadStudioPage,
  preloadWorkPage,
} from '../../lib/route-preload';
import { getAnimSpeedProfile } from '../../lib/motion';
import styles from './Sidebar.module.css';

/** Conversations shown in the collapsed rail — the most recent ones. */
const RAIL_LIMIT = 24;

function groupByDate(conversations: Conversation[]): { label: string; items: Conversation[] }[] {
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const yesterday = today - 86400000;
  const weekAgo = today - 7 * 86400000;
  const monthAgo = today - 30 * 86400000;

  const groups: Record<string, Conversation[]> = {};
  const order = ['Today', 'Yesterday', 'This week', 'This month', 'Older'];

  for (const conv of conversations) {
    const t = conv.updatedAt;
    let label: string;
    if (t >= today) label = 'Today';
    else if (t >= yesterday) label = 'Yesterday';
    else if (t >= weekAgo) label = 'This week';
    else if (t >= monthAgo) label = 'This month';
    else label = 'Older';
    (groups[label] ??= []).push(conv);
  }

  return order.filter((l) => groups[l]?.length).map((label) => ({ label, items: groups[label] }));
}

export function Sidebar(): JSX.Element {
  const skills = useAppStore((s) => s.skills);
  const { skills: customSkills } = useCustomSkills();
  const artifactCount = useAppStore((s) => s.artifacts.size);
  const sidebarOpen = useAppStore((s) => s.sidebarOpen);
  const sidebarCollapsed = useAppStore((s) => s.sidebarCollapsed);
  const setSidebarCollapsed = useAppStore((s) => s.setSidebarCollapsed);
  const setSidebarOpen = useAppStore((s) => s.setSidebarOpen);
  const conversations = useAppStore((s) => s.conversations);
  const activeConversationId = useAppStore((s) => s.activeConversationId);
  const conversationsLoaded = useAppStore((s) => s.conversationsLoaded);
  const loadConversations = useAppStore((s) => s.loadConversations);
  const createConversation = useAppStore((s) => s.createConversation);
  const setActiveConversation = useAppStore((s) => s.setActiveConversation);
  const deleteConversation = useAppStore((s) => s.deleteConversation);
  const restoreConversation = useAppStore((s) => s.restoreConversation);
  const addToast = useAppStore((s) => s.addToast);
  const removeToast = useAppStore((s) => s.removeToast);

  const navigate = useNavigate();
  const location = useLocation();
  const pluginRuntime = usePluginRuntime();
  const isMobile = useMediaQuery('(max-width: 768px)');
  const headerRef = useRef<HTMLDivElement>(null);
  const createWrapRef = useRef<HTMLDivElement>(null);
  const createButtonRef = useRef<HTMLButtonElement>(null);
  const createMenuRef = useRef<HTMLDivElement>(null);
  const openedViaKeyboardRef = useRef(false);

  const animSpeed = useAppStore((s) => s.animSpeed);
  const framerReduced = useReducedMotion();
  const motionProfile = useMemo(() => getAnimSpeedProfile(animSpeed), [animSpeed]);
  const isInstant = Boolean(framerReduced) || animSpeed === 'instant';

  const [searchQuery, setSearchQuery] = useState('');
  const [createMenuOpen, setCreateMenuOpen] = useState(false);
  const [createPressed, setCreatePressed] = useState(false);
  const [pressedMenuItemId, setPressedMenuItemId] = useState<string | null>(null);
  const [pinnedIds, setPinnedIds] = useState<string[]>(() => {
    try {
      const saved = localStorage.getItem('chat_pinned_conversations');
      return saved ? JSON.parse(saved) : [];
    } catch {
      return [];
    }
  });

  const handleTogglePin = useCallback((id: string) => {
    setPinnedIds((prev) => {
      const next = prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id];
      try {
        localStorage.setItem('chat_pinned_conversations', JSON.stringify(next));
      } catch {
        /* ignore localStorage errors */
      }
      return next;
    });
  }, []);

  const { pinnedConversations, unpinnedConversations } = useMemo(() => {
    const pinnedSet = new Set(pinnedIds);
    const pinned: Conversation[] = [];
    const unpinned: Conversation[] = [];

    for (const c of conversations) {
      if (pinnedSet.has(c.id)) pinned.push(c);
      else unpinned.push(c);
    }
    return { pinnedConversations: pinned, unpinnedConversations: unpinned };
  }, [conversations, pinnedIds]);

  const isFiltering = searchQuery.trim().length > 0;

  const matches = useCallback(
    (conversation: Conversation) =>
      !isFiltering ||
      (conversation?.title || '').toLowerCase().includes(searchQuery.trim().toLowerCase()),
    [isFiltering, searchQuery],
  );

  const filteredPinned = useMemo(
    () => pinnedConversations.filter(matches),
    [pinnedConversations, matches],
  );

  const filteredUnpinned = useMemo(
    () => unpinnedConversations.filter(matches),
    [unpinnedConversations, matches],
  );

  const grouped = useMemo(() => groupByDate(filteredUnpinned), [filteredUnpinned]);

  /** Collapsed rail: most recently touched conversations, newest first. */
  const railConversations = useMemo(() => {
    const all = [...filteredPinned, ...filteredUnpinned];
    return all.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, RAIL_LIMIT);
  }, [filteredPinned, filteredUnpinned]);

  useEffect(() => {
    if (!conversationsLoaded) void loadConversations();
  }, [conversationsLoaded, loadConversations]);

  useEffect(() => {
    if (!isMobile || !sidebarOpen) return;
    preloadIntelligencePage();
    preloadApniPage();
    preloadStudioPage();
    preloadWorkPage();
    preloadExtensionsPage();
    preloadSettingsPage();
  }, [isMobile, sidebarOpen]);

  const syncCreateMenuOrigin = useCallback(() => {
    const btn = createButtonRef.current;
    const header = headerRef.current;
    const menu = createMenuRef.current;
    if (!btn || !header || !menu) return;
    const btnRect = btn.getBoundingClientRect();
    const headerRect = header.getBoundingClientRect();
    const leftOffset = menu.offsetLeft || 12;
    const topOffset = menu.offsetTop || Math.max(0, headerRect.height - 4);
    const ox = btnRect.left + btnRect.width / 2 - (headerRect.left + leftOffset);
    const oy = btnRect.top + btnRect.height / 2 - (headerRect.top + topOffset);
    menu.style.setProperty('--ox', `${Math.round(ox)}px`);
    menu.style.setProperty('--oy', `${Math.round(oy)}px`);
  }, []);

  // Escape closes quick-create menu first, then search, then mobile drawer.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (createMenuOpen) {
        setCreateMenuOpen(false);
        createButtonRef.current?.focus();
        return;
      }
      if (searchQuery) {
        setSearchQuery('');
        return;
      }
      if (isMobile) setSidebarOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [createMenuOpen, searchQuery, isMobile, setSidebarOpen]);

  useEffect(() => {
    if (!createMenuOpen) return;
    preloadStudioPage();
    preloadWorkPage();
    syncCreateMenuOrigin();
    if (openedViaKeyboardRef.current) {
      openedViaKeyboardRef.current = false;
      requestAnimationFrame(() => {
        createMenuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
      });
    }
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      const inButton = createWrapRef.current?.contains(target);
      const inMenu = createMenuRef.current?.contains(target);
      if (!inButton && !inMenu) {
        setCreateMenuOpen(false);
      }
    };
    window.addEventListener('pointerdown', onPointerDown);
    return () => window.removeEventListener('pointerdown', onPointerDown);
  }, [createMenuOpen, syncCreateMenuOrigin]);

  const handleNewChat = useCallback(() => {
    soundManager.play('ui.click');
    setCreateMenuOpen(false);
    const conv = createConversation();
    navigate(`/chat/${conv.id}`);
    if (isMobile) setSidebarOpen(false);
  }, [createConversation, navigate, isMobile, setSidebarOpen]);

  const handleSelectConversation = useCallback(
    (id: string) => {
      if (id !== activeConversationId) {
        soundManager.play('ui.select');
      }
      setActiveConversation(id);
      navigate(`/chat/${id}`);
      if (isMobile) setSidebarOpen(false);
    },
    [activeConversationId, setActiveConversation, navigate, isMobile, setSidebarOpen],
  );

  const handleDeleteConversation = useCallback(
    (id: string) => {
      void (async () => {
        const snapshot = await deleteConversation(id);
        if (activeConversationId === id) navigate('/');
        if (!snapshot) return;
        // Only offer Undo for the data actually captured. The snapshot holds
        // the messages and artifacts, so restoring is a real restore.
        let toastId = '';
        toastId = addToast({
          type: 'info',
          title: 'Conversation deleted',
          description: `“${snapshot.conversation.title}” and its messages can still be restored.`,
          dismissible: true,
          duration: 8000,
          action: {
            label: 'Undo',
            onClick: () => {
              removeToast(toastId);
              void restoreConversation(snapshot).then(() => {
                navigate(`/chat/${snapshot.conversation.id}`);
              });
            },
          },
        });
      })();
    },
    [deleteConversation, activeConversationId, navigate, addToast, removeToast, restoreConversation],
  );

  const handleToggleCollapsed = useCallback(() => {
    soundManager.play('ui.click');
    const next = !sidebarCollapsed;
    setSidebarCollapsed(next);
    if (next) {
      setSearchQuery('');
      setCreateMenuOpen(false);
    }
  }, [sidebarCollapsed, setSidebarCollapsed]);

  const activeExtensionCount = useMemo(
    () =>
      skills.filter((s) => s.enabled).length +
      (customSkills ?? []).filter((s) => s.enabled).length +
      pluginRuntime.plugins.filter((p) => p.active).length,
    [skills, customSkills, pluginRuntime.plugins],
  );

  const isChatRoute = location.pathname === '/' || location.pathname.startsWith('/chat');
  const isStudioRoute =
    location.pathname.startsWith('/studio') ||
    location.pathname.startsWith('/projects') ||
    location.pathname.startsWith('/research');
  const isWorkRoute =
    location.pathname.startsWith('/work') ||
    location.pathname.startsWith('/jobs') ||
    location.pathname.startsWith('/commitments');
  const isExtensionsRoute =
    location.pathname.startsWith('/extensions') || location.pathname.startsWith('/plugins');
  const isIntelligenceRoute = location.pathname.startsWith('/intelligence');
  const isApniRoute = location.pathname.startsWith('/apni');

  const shortcuts = useMemo(
    () => [
      {
        id: 'chat',
        icon: MessageSquare,
        label: 'Chat',
        tip: 'Chat — conversations & assistant',
        active: isChatRoute,
        onClick: () => {
          navigate(activeConversationId ? `/chat/${activeConversationId}` : '/');
          if (isMobile) setSidebarOpen(false);
        },
      },
      {
        id: 'studio',
        icon: Layers,
        label: `Studio${artifactCount > 0 ? ` · ${artifactCount}` : ''}`,
        tip: 'Studio — projects, runs, research & artifacts',
        active: isStudioRoute,
        onPreload: preloadStudioPage,
        onClick: () => {
          navigate('/studio/projects');
          if (isMobile) setSidebarOpen(false);
        },
      },
      {
        id: 'work',
        icon: ListChecks,
        label: 'Work',
        tip: 'Work — jobs, commitments & decisions',
        active: isWorkRoute,
        onPreload: preloadWorkPage,
        onClick: () => {
          navigate('/work');
          if (isMobile) setSidebarOpen(false);
        },
      },
      {
        id: 'intelligence',
        icon: BrainCircuit,
        label: 'Intelligence',
        tip: 'Intelligence OS — missions, environment, evidence',
        active: isIntelligenceRoute,
        onPreload: preloadIntelligencePage,
        onClick: () => {
          navigate('/intelligence');
          if (isMobile) setSidebarOpen(false);
        },
      },
      {
        id: 'apni',
        icon: Sparkles,
        label: 'APNI-X',
        tip: 'APNI-X — learned preferences, competence and behaviour',
        active: isApniRoute,
        onPreload: preloadApniPage,
        onClick: () => {
          navigate('/apni');
          if (isMobile) setSidebarOpen(false);
        },
      },
      {
        id: 'extensions',
        icon: Puzzle,
        label: `Extensions${activeExtensionCount > 0 ? ` · ${activeExtensionCount}` : ''}`,
        tip: 'Extensions — skills, plugins & MCP',
        active: isExtensionsRoute,
        onPreload: preloadExtensionsPage,
        onClick: () => {
          navigate('/extensions/skills');
          if (isMobile) setSidebarOpen(false);
        },
      },
    ],
    [
      isChatRoute,
      isStudioRoute,
      isWorkRoute,
      isExtensionsRoute,
      isIntelligenceRoute,
      isApniRoute,
      activeConversationId,
      artifactCount,
      activeExtensionCount,
      navigate,
      isMobile,
      setSidebarOpen,
    ],
  );

  const quickCreateActions = useMemo(
    () => [
      {
        id: 'create-chat',
        label: 'New chat',
        icon: MessageSquare,
        onSelect: () => handleNewChat(),
      },
      {
        id: 'create-project',
        label: 'New project',
        icon: Boxes,
        onSelect: () => {
          setCreateMenuOpen(false);
          navigate('/studio/projects?new=1');
          if (isMobile) setSidebarOpen(false);
        },
      },
      {
        id: 'create-run',
        label: 'New autonomous run',
        icon: Activity,
        onSelect: () => {
          setCreateMenuOpen(false);
          navigate('/studio/runs?new=1');
          if (isMobile) setSidebarOpen(false);
        },
      },
      {
        id: 'create-job',
        label: 'New background job',
        icon: Clock,
        onSelect: () => {
          setCreateMenuOpen(false);
          navigate('/work/jobs?new=1');
          if (isMobile) setSidebarOpen(false);
        },
      },
      {
        id: 'create-commitment',
        label: 'New commitment',
        icon: ListChecks,
        onSelect: () => {
          setCreateMenuOpen(false);
          navigate('/work/commitments?new=1');
          if (isMobile) setSidebarOpen(false);
        },
      },
    ],
    [handleNewChat, navigate, isMobile, setSidebarOpen],
  );

  const isOnSettings = location.pathname.startsWith('/settings');
  const hasResults = filteredPinned.length > 0 || filteredUnpinned.length > 0;

  return (
    <nav
      className={styles.sidebar}
      data-glass-surface
      data-collapsed={sidebarCollapsed}
      aria-label="Conversations"
    >
      {/* ── Header: search, new chat, collapse ── */}
      <div className={styles.sidebarHeader} ref={headerRef} data-menu-open={createMenuOpen}>
        {!sidebarCollapsed && (
          <div className={styles.searchField}>
            <Search size={15} className={styles.searchFieldIcon} aria-hidden="true" />
            <input
              id="sidebar-chat-search"
              className={`${styles.searchFieldInput} bare-input`}
              type="text"
              placeholder="Search chats…"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              aria-label="Search conversations"
            />
            <AnimatePresence initial={false}>
              {searchQuery && (
                <motion.button
                  key="sidebar-search-clear"
                  className={styles.searchFieldClear}
                  onClick={() => setSearchQuery('')}
                  type="button"
                  aria-label="Clear search"
                  initial={isInstant ? false : { opacity: 0, scale: 0.9 }}
                  animate={{ opacity: 1, scale: 1, transition: { duration: 0.11, ease: motionProfile.easeOut } }}
                  exit={isInstant ? { opacity: 0, transition: { duration: 0.001 } } : { opacity: 0, scale: 0.9, transition: { duration: 0.075, ease: motionProfile.easeOut } }}
                >
                  <X size={11} aria-hidden="true" />
                </motion.button>
              )}
            </AnimatePresence>
          </div>
        )}
        <div className={styles.createWrap} ref={createWrapRef}>
          <button
            ref={createButtonRef}
            type="button"
            className={styles.iconButton}
            data-open={createMenuOpen && !sidebarCollapsed ? 'true' : undefined}
            data-pressed={createPressed || undefined}
            onPointerDown={(e) => {
              if (e.pointerType === 'mouse' && e.button !== 0) return;
              openedViaKeyboardRef.current = false;
              setCreatePressed(true);
              if (!sidebarCollapsed) {
                preloadStudioPage();
                preloadWorkPage();
              }
            }}
            onPointerEnter={(e) => {
              if (!sidebarCollapsed) {
                preloadStudioPage();
                preloadWorkPage();
              }
              if (e.buttons & 1) setCreatePressed(true);
            }}
            onFocus={() => {
              if (!sidebarCollapsed) {
                preloadStudioPage();
                preloadWorkPage();
              }
            }}
            onPointerLeave={() => setCreatePressed(false)}
            onPointerUp={() => setCreatePressed(false)}
            onPointerCancel={() => setCreatePressed(false)}
            onKeyDown={(e) => {
              if (e.key === ' ' || e.key === 'Enter') {
                openedViaKeyboardRef.current = true;
                setCreatePressed(true);
              } else if (e.key === 'ArrowDown' && !sidebarCollapsed) {
                e.preventDefault();
                openedViaKeyboardRef.current = true;
                syncCreateMenuOrigin();
                setCreateMenuOpen(true);
              }
            }}
            onKeyUp={() => setCreatePressed(false)}
            onBlur={() => setCreatePressed(false)}
            onClick={() => {
              if (sidebarCollapsed) {
                handleNewChat();
              } else {
                soundManager.play('ui.click');
                syncCreateMenuOrigin();
                setCreateMenuOpen((open) => !open);
              }
            }}
            aria-label={sidebarCollapsed ? 'New conversation' : 'Quick create'}
            aria-haspopup={sidebarCollapsed ? undefined : 'menu'}
            aria-expanded={sidebarCollapsed ? undefined : createMenuOpen}
            aria-controls={sidebarCollapsed ? undefined : 'sidebar-quick-create-menu'}
            title={sidebarCollapsed ? 'New conversation' : 'Quick create'}
          >
            <span className={styles.createIconWrap} data-open={createMenuOpen && !sidebarCollapsed ? 'true' : 'false'}>
              <Plus size={16} aria-hidden="true" />
            </span>
          </button>
        </div>
        {isMobile ? (
          <button
            type="button"
            className={styles.iconButton}
            onClick={() => setSidebarOpen(false)}
            aria-label="Close sidebar"
            title="Close sidebar"
          >
            <X size={16} aria-hidden="true" />
          </button>
        ) : (
          <button
            type="button"
            className={styles.iconButton}
            onClick={handleToggleCollapsed}
            aria-label={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            aria-pressed={sidebarCollapsed}
            title={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          >
            {sidebarCollapsed ? (
              <PanelLeftOpen size={16} aria-hidden="true" />
            ) : (
              <PanelLeftClose size={16} aria-hidden="true" />
            )}
          </button>
        )}

        {!sidebarCollapsed && (
          <div
            id="sidebar-quick-create-menu"
            ref={createMenuRef}
            className={styles.createMenu}
            role="menu"
            aria-label="Quick create actions"
            aria-hidden={!createMenuOpen}
            data-state={createMenuOpen ? 'open' : 'closed'}
            {...(!createMenuOpen ? { inert: '' } : {})}
            onKeyDown={(e) => {
              if (!createMenuOpen) return;
              const items = Array.from(
                e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
              );
              if (items.length === 0) return;
              const idx = items.indexOf(document.activeElement as HTMLButtonElement);
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                items[(idx + 1) % items.length]?.focus();
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                items[(idx - 1 + items.length) % items.length]?.focus();
              } else if (e.key === 'Home') {
                e.preventDefault();
                items[0]?.focus();
              } else if (e.key === 'End') {
                e.preventDefault();
                items[items.length - 1]?.focus();
              } else if (e.key === 'Tab') {
                setCreateMenuOpen(false);
              }
            }}
          >
            {quickCreateActions.map((item, index) => (
              <div key={item.id} className={styles.createMenuSlot}>
                {index === 1 && <div className={styles.createMenuDivider} role="separator" />}
                <button
                  type="button"
                  role="menuitem"
                  tabIndex={createMenuOpen ? 0 : -1}
                  className={styles.createMenuItem}
                  data-pressed={pressedMenuItemId === item.id || undefined}
                  style={{ '--i': index } as React.CSSProperties}
                  onPointerDown={(e) => {
                    if (e.pointerType === 'mouse' && e.button !== 0) return;
                    setPressedMenuItemId(item.id);
                  }}
                  onPointerUp={() => setPressedMenuItemId(null)}
                  onPointerLeave={() => setPressedMenuItemId(null)}
                  onPointerCancel={() => setPressedMenuItemId(null)}
                  onBlur={() => setPressedMenuItemId(null)}
                  onClick={() => {
                    setPressedMenuItemId(null);
                    soundManager.play('ui.click');
                    item.onSelect();
                  }}
                >
                  <span className={styles.createMenuIcon} aria-hidden="true">
                    <item.icon size={15} />
                  </span>
                  <span className={styles.createMenuLabel}>{item.label}</span>
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* ── Primary navigation ── */}
      <GlideMenu className={styles.shortcuts} glideClassName={styles.glide}>
        {shortcuts.map((item) => (
          <button
            key={item.id}
            type="button"
            data-glide-item=""
            className={styles.shortcutItem}
            data-active={item.active}
            onPointerEnter={'onPreload' in item ? item.onPreload : undefined}
            onFocus={'onPreload' in item ? item.onPreload : undefined}
            onPointerDown={'onPreload' in item ? item.onPreload : undefined}
            onClick={() => {
              soundManager.play('ui.click');
              item.onClick();
            }}
            aria-label={item.tip}
            aria-pressed={item.active}
            title={sidebarCollapsed ? item.tip : undefined}
          >
            <item.icon size={16} aria-hidden="true" />
            <span className={styles.shortcutLabel}>{item.label}</span>
          </button>
        ))}
      </GlideMenu>

      {/* ── Chat history ── */}
      <div className={styles.conversationList}>
        {!hasResults ? (
          <div className={styles.emptyList}>
            <span className={styles.emptyIconWrap} aria-hidden="true">
              <MessageSquare size={17} className={styles.emptyIcon} />
            </span>
            {!sidebarCollapsed && (
              <div className={styles.emptyCopy}>
                <p className={styles.emptyText}>
                  {searchQuery ? 'No matching chats' : 'No conversations yet'}
                </p>
                {!searchQuery && <p className={styles.emptyHint}>Start a new chat to begin</p>}
              </div>
            )}
          </div>
        ) : sidebarCollapsed ? (
          railConversations.map((conv) => (
            <SidebarItem
              key={conv.id}
              conversation={conv}
              compact
              isActive={conv.id === activeConversationId}
              onClick={handleSelectConversation}
              onDelete={handleDeleteConversation}
            />
          ))
        ) : (
          <>
            {filteredPinned.length > 0 && (
              <div className={styles.dateGroup}>
                <span className={styles.dateLabel}>★ Pinned</span>
                {filteredPinned.map((conv) => (
                  <div key={conv.id} className={styles.conversationRow}>
                    <SidebarItem
                      conversation={conv}
                      isActive={conv.id === activeConversationId}
                      onClick={handleSelectConversation}
                      onDelete={handleDeleteConversation}
                      isPinned={true}
                      onTogglePin={handleTogglePin}
                    />
                  </div>
                ))}
              </div>
            )}

            {grouped.map((group) => (
              <div key={group.label} className={styles.dateGroup}>
                <span className={styles.dateLabel}>{group.label}</span>
                {group.items.map((conv) => (
                  <div key={conv.id} className={styles.conversationRow}>
                    <SidebarItem
                      conversation={conv}
                      isActive={conv.id === activeConversationId}
                      onClick={handleSelectConversation}
                      onDelete={handleDeleteConversation}
                      isPinned={false}
                      onTogglePin={handleTogglePin}
                    />
                  </div>
                ))}
              </div>
            ))}
          </>
        )}
      </div>

      {/* ── Account / settings ── */}
      <div className={styles.accountSection}>
        <button
          className={styles.accountTrigger}
          onPointerEnter={preloadSettingsPage}
          onFocus={preloadSettingsPage}
          onPointerDown={preloadSettingsPage}
          onClick={() => {
            soundManager.play('ui.click');
            navigate('/settings');
            if (isMobile) setSidebarOpen(false);
          }}
          type="button"
          data-active={isOnSettings}
          aria-current={isOnSettings ? 'page' : undefined}
          title={sidebarCollapsed ? 'Settings' : undefined}
        >
          <div className={styles.accountAvatar}>
            <Settings size={14} aria-hidden="true" />
          </div>
          <span className={styles.accountName}>Settings</span>
        </button>
      </div>
    </nav>
  );
}
