import { Suspense, useEffect, useMemo, useRef, type ReactNode } from 'react';
import { BrowserRouter, Routes, Route, useLocation } from 'react-router-dom';
import { AnimatePresence, MotionConfig, motion, useIsPresent, useReducedMotion } from 'framer-motion';
import { useAutoSave } from './hooks/use-auto-save';
import { useTheme } from './hooks/use-theme';
import { useKeyboard } from './hooks/use-keyboard';
import { useAppStore } from './store';
import { AuthProvider } from './hooks/use-auth';
import { AppShell } from './components/layout/AppShell';
import { ToastStack } from './components/shared/ToastStack';
import { Toaster } from './components/whirl/toaster';
import { TooltipProvider } from './components/ui/tooltip';
import { ErrorBoundary } from './components/shared/ErrorBoundary';
import { LiquidGlassFilter } from './components/shared/LiquidGlassFilter';
import { subscribeDegradation } from './lib/degradation';
import { toSafeFilename } from './lib/file-utils';
import { lazyWithRetry } from './lib/lazy-with-retry';
import {
  agentPlanPanelLoader,
  commandPaletteLoader,
  loadApniPage,
  loadExtensionsPage,
  loadIntelligencePage,
  loadSettingsPage,
  loadStudioPage,
  loadWorkPage,
  messageBubbleLoader,
  shortcutReferenceLoader,
  vaultUnlockModalLoader,
  workspaceHeaderLoader,
} from './lib/route-preload';
import {
  computeRouteTransitionContext,
  getMotionConfigTransition,
  getRouteTransitionMotion,
  resolveRouteMeta,
  type RouteMeta,
  type RouteTransitionContext,
} from './lib/motion';
import { initPluginRuntime, subscribePlugins } from './plugin/runtime';
import { useAvailableProviders } from './hooks/use-available-providers';
import { resolveModelSelection } from './lib/model-availability';
import { MODEL_REGISTRY } from './constants/model-registry';
import { soundManager } from './lib/sound';

import { Sidebar } from './components/layout/Sidebar';
import { Header } from './components/layout/Header';
import { ChatPage } from './pages/ChatPage';

const WorkspaceHeader = lazyWithRetry(workspaceHeaderLoader.load);
const CommandPalette = lazyWithRetry(commandPaletteLoader.load);
const ShortcutReference = lazyWithRetry(shortcutReferenceLoader.load);
const VaultUnlockModal = lazyWithRetry(vaultUnlockModalLoader.load);

const AiSdkDemoPage = lazyWithRetry(() => import('./pages/AiSdkDemoPage').then((module) => ({ default: module.AiSdkDemoPage })));
const AiElementsPage = lazyWithRetry(() => import('./pages/AiElementsPage').then((module) => ({ default: module.AiElementsPage })));
const StudioPage = lazyWithRetry(loadStudioPage);
const WorkPage = lazyWithRetry(loadWorkPage);
const ExtensionsPage = lazyWithRetry(loadExtensionsPage);
const IntelligencePage = lazyWithRetry(loadIntelligencePage);
const ApniPage = lazyWithRetry(loadApniPage);
const SettingsPage = lazyWithRetry(loadSettingsPage);

function RouteLoadingFallback({ isSettings, isWorkspace }: { isSettings: boolean; isWorkspace: boolean }): JSX.Element | null {
  if (!isSettings && !isWorkspace) return null;
  return (
    <div
      className="flex h-full w-full flex-col gap-5 p-6 motion-safe:animate-pulse"
      style={{ maxWidth: isSettings ? 960 : 1200, margin: '0 auto' }}
      aria-busy="true"
      aria-label={isSettings ? 'Loading settings' : 'Loading workspace'}
    >
      <div className="flex flex-col gap-2">
        <div
          className="h-6 w-48 rounded-md"
          style={{ background: 'var(--color-surface-2)' }}
        />
        <div
          className="h-3.5 w-72 max-w-full rounded"
          style={{ background: 'var(--color-surface-2)', opacity: 0.65 }}
        />
      </div>
      <div
        className="grid gap-4"
        style={{ gridTemplateColumns: isSettings ? 'minmax(0, 1fr)' : 'repeat(auto-fit, minmax(220px, 1fr))' }}
      >
        <div className="h-24 rounded-lg" style={{ background: 'var(--color-surface-2)', opacity: 0.55 }} />
        <div className="h-24 rounded-lg" style={{ background: 'var(--color-surface-2)', opacity: 0.45 }} />
        {!isSettings && (
          <div className="h-24 rounded-lg" style={{ background: 'var(--color-surface-2)', opacity: 0.35 }} />
        )}
      </div>
    </div>
  );
}

interface RouteStageProps {
  routeCtx: RouteTransitionContext;
  variants: ReturnType<typeof getRouteTransitionMotion>['variants'];
  isUtility: boolean;
  children: ReactNode;
}

function RouteStage({ routeCtx, variants, isUtility, children }: RouteStageProps): JSX.Element {
  const isPresent = useIsPresent();
  const inertAttr: Record<string, string> = !isPresent ? { inert: '' } : {};

  return (
    <motion.div
      custom={routeCtx}
      variants={variants}
      initial="initial"
      animate="animate"
      exit="exit"
      aria-hidden={!isPresent || undefined}
      style={{
        width: '100%',
        height: '100%',
        minWidth: 0,
        minHeight: 0,
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden',
        position: 'relative',
        background: 'var(--color-surface-0)',
        zIndex: isUtility ? 2 : isPresent ? 1 : 0,
        pointerEvents: isPresent ? 'auto' : 'none',
      }}
      {...inertAttr}
    >
      {children}
    </motion.div>
  );
}

// Vault is passwordless & auto-unlocks silently — no setup/unlock modals needed.
const ParameterDrawer = lazyWithRetry(() => import('./components/parameters/ParameterDrawer').then((module) => ({ default: module.ParameterDrawer })));
const SkillLibraryPanel = lazyWithRetry(() => import('./components/skills/SkillLibraryPanel').then((module) => ({ default: module.SkillLibraryPanel })));
const SpillModal = lazyWithRetry(() => import('./components/chat/SpillModal').then((module) => ({ default: module.SpillModal })));
const SessionLogDrawer = lazyWithRetry(() => import('./components/chat/SessionLogDrawer').then((module) => ({ default: module.SessionLogDrawer })));
const MemoryQuickDrawer = lazyWithRetry(() => import('./components/chat/MemoryQuickDrawer').then((module) => ({ default: module.MemoryQuickDrawer })));
const CompactionDrawer = lazyWithRetry(() => import('./components/chat/CompactionDrawer').then((module) => ({ default: module.CompactionDrawer })));

function DeferredOverlay({ open, children }: { open: boolean; children: ReactNode }): JSX.Element | null {
  const mountedRef = useRef(false);
  if (open) mountedRef.current = true;
  if (!mountedRef.current) return null;
  return <Suspense fallback={null}>{children}</Suspense>;
}

function AppInner(): JSX.Element {
  useTheme();
  const { commandPaletteOpen, setCommandPaletteOpen, shortcutsOpen, setShortcutsOpen } = useKeyboard();
  useAutoSave();
  const location = useLocation();
  const animSpeed = useAppStore((s) => s.animSpeed);
  const reduced = useReducedMotion();
  const isSettings = location.pathname.startsWith('/settings');
  const isWorkspaceRoute = [
    '/studio',
    '/work',
    '/extensions',
    '/projects',
    '/research',
    '/jobs',
    '/commitments',
    '/plugins',
    '/intelligence',
    '/apni',
  ].some((prefix) => location.pathname.startsWith(prefix));

  const routeMeta = useMemo(() => resolveRouteMeta(location.pathname), [location.pathname]);
  const routeTransitionRef = useRef<{ meta: RouteMeta; ctx: RouteTransitionContext }>({
    meta: routeMeta,
    ctx: { mode: 'peer', dir: 1 },
  });
  if (routeTransitionRef.current.meta.key !== routeMeta.key) {
    routeTransitionRef.current = {
      meta: routeMeta,
      ctx: computeRouteTransitionContext(routeTransitionRef.current.meta, routeMeta),
    };
  }
  const routeCtx = routeTransitionRef.current.ctx;
  const routeMotion = useMemo(
    () => getRouteTransitionMotion(animSpeed, Boolean(reduced)),
    [animSpeed, reduced],
  );

  const initVault = useAppStore((s) => s.initVault);
  const initSkills = useAppStore((s) => s.initSkills);
  const rehydrateSwarm = useAppStore((s) => s.rehydrateSwarm);
  const loadConversations = useAppStore((s) => s.loadConversations);
  const selectedModelId = useAppStore((s) => s.selectedModelId);
  const setSelectedModelId = useAppStore((s) => s.setSelectedModelId);
  const paramDrawerOpen = useAppStore((s) => s.paramDrawerOpen);
  const skillPanelOpen = useAppStore((s) => s.skillPanelOpen);
  const sessionLogOpen = useAppStore((s) => s.sessionLogOpen);
  const memoryDrawerOpen = useAppStore((s) => s.memoryDrawerOpen);
  const compactionDrawerOpen = useAppStore((s) => s.compactionDrawerOpen);
  const spillModalOpen = useAppStore((s) => Boolean(s.spillModalTarget));
  const vaultLockedOrPrompted = useAppStore((s) => s.vaultStatus === 'locked' || s.forceVaultPrompt);
  const availableProviders = useAvailableProviders();

  // A stored model whose provider has no key in this workspace cannot answer a
  // single turn. Once the vault reports what it holds, fall back to a model the
  // user can actually reach instead of failing on the first send.
  useEffect(() => {
    if (!selectedModelId) return;
    const resolved = resolveModelSelection(MODEL_REGISTRY, availableProviders, selectedModelId);
    if (resolved !== selectedModelId) setSelectedModelId(resolved);
  }, [availableProviders, selectedModelId, setSelectedModelId]);

  useEffect(() => {
    initVault();
    initPluginRuntime();
    initSkills();
    void rehydrateSwarm();
    void loadConversations();
  }, [initVault, initSkills, rehydrateSwarm, loadConversations]);

  // Heavy workspace and settings routes are prefetched on hover/focus in Sidebar
  // rather than eagerly fetched during first paint. Warm only the core chat
  // transcript chunks on idle so opening the first conversation is instant.
  useEffect(() => {
    const win = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    const warm = () => {
      void messageBubbleLoader.load();
      void agentPlanPanelLoader.load();
    };
    if (typeof win.requestIdleCallback === 'function') {
      const id = win.requestIdleCallback(warm, { timeout: 1800 });
      return () => win.cancelIdleCallback?.(id);
    }
    const timer = window.setTimeout(warm, 900);
    return () => window.clearTimeout(timer);
  }, []);

  // A soft recall failure keeps the turn alive but must not be silent: the
  // user is told once per session.
  useEffect(() => {
    return subscribeDegradation((notice) => {
      useAppStore.getState().addToast({
        type: 'warning',
        title: notice.title,
        description: notice.detail,
        dismissible: true,
      });
    });
  }, []);

  // A plugin contributes skills to the same library, so installing one while
  // the app is open must re-derive the list instead of waiting for a reload.
  useEffect(() => {
    const unsubscribe = subscribePlugins(() => initSkills());
    return unsubscribe;
  }, [initSkills]);

  // The command palette and the `?` key open the same reference.
  useEffect(() => {
    const handler = () => setShortcutsOpen(true);
    window.addEventListener('byok:shortcuts', handler);
    return () => window.removeEventListener('byok:shortcuts', handler);
  }, [setShortcutsOpen]);

  // Listen for export events dispatched from command palette
  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent).detail as { format: string } | undefined;
      if (!detail) return;

      const store = useAppStore.getState();
      const convId = store.activeConversationId;
      const conv = store.conversations.find((c) => c.id === convId);
      if (!conv) {
        store.addToast({ type: 'warning', title: 'No conversation to export', dismissible: true });
        return;
      }

      const messages = store.getActiveBranchMessages();
      if (messages.length === 0) {
        store.addToast({ type: 'warning', title: 'No messages to export', dismissible: true });
        return;
      }

      const safeBasename = toSafeFilename(conv.title);

      void import('./engine/export-engine').then(({ exportAsMarkdown, exportAsJson, downloadFile }) => {
        if (detail.format === 'markdown') {
          const md = exportAsMarkdown(conv, messages);
          downloadFile(md, `${safeBasename}.md`, 'text/markdown');
          soundManager.play('action.success');
          store.addToast({ type: 'success', title: 'Exported as Markdown', dismissible: true });
          return;
        }

        if (detail.format === 'json') {
          const json = exportAsJson(conv, messages);
          downloadFile(json, `${safeBasename}.json`, 'application/json');
          soundManager.play('action.success');
          store.addToast({ type: 'success', title: 'Exported as JSON', dismissible: true });
        }
      });
    };

    document.addEventListener('byok:export', handler);
    return () => document.removeEventListener('byok:export', handler);
  }, []);

  return (
    <>
      <LiquidGlassFilter />
      <AppShell
        sidebar={<Sidebar />}
        header={
          isWorkspaceRoute ? (
            <Suspense fallback={null}>
              <WorkspaceHeader onOpenCommandPalette={() => setCommandPaletteOpen(true)} />
            </Suspense>
          ) : (
            <Header />
          )
        }
      >
        <AnimatePresence mode="sync" initial={false} custom={routeCtx}>
          <RouteStage
            key={routeMeta.key}
            routeCtx={routeCtx}
            variants={routeMotion.variants}
            isUtility={routeMeta.kind === 'utility'}
          >
            {/* Freeze Routes on the stage's snapshot location so an exiting view keeps its outgoing UI while leaving. */}
            <Suspense fallback={<RouteLoadingFallback isSettings={isSettings} isWorkspace={isWorkspaceRoute} />}>
              <Routes location={location}>
                <Route path="/" element={<ChatPage />} />
                <Route path="/chat/:conversationId" element={<ChatPage />} />
                <Route path="/settings" element={<SettingsPage />} />
                <Route path="/settings/:tab" element={<SettingsPage />} />
                <Route path="/settings/*" element={<SettingsPage />} />
                <Route path="/studio" element={<StudioPage />} />
                <Route path="/studio/:tab" element={<StudioPage />} />
                <Route path="/projects" element={<StudioPage />} />
                <Route path="/research" element={<StudioPage />} />
                <Route path="/work" element={<WorkPage />} />
                <Route path="/work/:tab" element={<WorkPage />} />
                <Route path="/jobs" element={<WorkPage />} />
                <Route path="/commitments" element={<WorkPage />} />
                <Route path="/extensions" element={<ExtensionsPage />} />
                <Route path="/extensions/:tab" element={<ExtensionsPage />} />
                <Route path="/plugins" element={<ExtensionsPage />} />
                <Route path="/intelligence" element={<IntelligencePage />} />
                <Route path="/intelligence/:tab" element={<IntelligencePage />} />
                <Route path="/apni" element={<ApniPage />} />
                <Route path="/apni/:tab" element={<ApniPage />} />
                <Route path="/ai-sdk-demo" element={<AiSdkDemoPage />} />
                <Route path="/ai-elements" element={<AiElementsPage />} />
                <Route path="*" element={<ChatPage />} />
              </Routes>
            </Suspense>
          </RouteStage>
        </AnimatePresence>
      </AppShell>
      <DeferredOverlay open={paramDrawerOpen}>
        <ParameterDrawer />
      </DeferredOverlay>
      <DeferredOverlay open={skillPanelOpen}>
        <SkillLibraryPanel />
      </DeferredOverlay>
      <DeferredOverlay open={sessionLogOpen}>
        <SessionLogDrawer />
      </DeferredOverlay>
      <DeferredOverlay open={memoryDrawerOpen}>
        <MemoryQuickDrawer />
      </DeferredOverlay>
      <DeferredOverlay open={compactionDrawerOpen}>
        <CompactionDrawer />
      </DeferredOverlay>
      <DeferredOverlay open={spillModalOpen}>
        <SpillModal />
      </DeferredOverlay>
      <ToastStack />
      <Toaster />
      {/* A password-protected vault stays locked instead of being wiped; this is
          the only surface that can ask for its master password. */}
      <DeferredOverlay open={vaultLockedOrPrompted}>
        <VaultUnlockModal />
      </DeferredOverlay>
      <DeferredOverlay open={commandPaletteOpen}>
        <CommandPalette
          open={commandPaletteOpen}
          onClose={() => setCommandPaletteOpen(false)}
        />
      </DeferredOverlay>
      <DeferredOverlay open={shortcutsOpen}>
        <ShortcutReference open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} />
      </DeferredOverlay>
    </>
  );
}

export function App(): JSX.Element {
  const animSpeed = useAppStore((s) => s.animSpeed);
  const motionTransition = getMotionConfigTransition(animSpeed);

  return (
    <ErrorBoundary>
      <AuthProvider>
        <BrowserRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
          {/* Radix tooltips need one provider above every trigger. Mounted here
              so any surface (menu rows, headers, sidebars) can use `Tooltip`;
              the sidebar's own provider stays for its zero-delay rail tips. */}
          <TooltipProvider delayDuration={80}>
            <MotionConfig
              reducedMotion={animSpeed === 'instant' ? 'always' : 'user'}
              transition={motionTransition}
            >
              <AppInner />
            </MotionConfig>
          </TooltipProvider>
        </BrowserRouter>
      </AuthProvider>
    </ErrorBoundary>
  );
}

export default App;
