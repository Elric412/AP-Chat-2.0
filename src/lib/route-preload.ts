import type { ComponentType } from 'react';

type PageModule = { default: ComponentType };
type ResearchWorkspaceModule = { default: ComponentType<{ projectName?: string | null }> };
type ArtifactsWorkspaceModule = { default: ComponentType<{ projectName?: string | null }> };

let settingsPromise: Promise<PageModule> | null = null;
let studioPromise: Promise<PageModule> | null = null;
let workPromise: Promise<PageModule> | null = null;
let extensionsPromise: Promise<PageModule> | null = null;
let intelligencePromise: Promise<PageModule> | null = null;
let apniPromise: Promise<PageModule> | null = null;
let researchWorkspacePromise: Promise<ResearchWorkspaceModule> | null = null;
let artifactsWorkspacePromise: Promise<ArtifactsWorkspaceModule> | null = null;

export function loadSettingsPage(): Promise<PageModule> {
  if (!settingsPromise) {
    settingsPromise = import('../pages/SettingsPage').then((module) => ({
      default: module.SettingsPage,
    }));
  }
  return settingsPromise;
}

export function preloadSettingsPage(): void {
  void loadSettingsPage().catch(() => {
    settingsPromise = null;
  });
}

export function loadStudioPage(): Promise<PageModule> {
  if (!studioPromise) {
    studioPromise = import('../pages/StudioPage').then((module) => ({
      default: module.StudioPage,
    }));
  }
  return studioPromise;
}

export function preloadStudioPage(): void {
  void loadStudioPage().catch(() => {
    studioPromise = null;
  });
}

export function loadWorkPage(): Promise<PageModule> {
  if (!workPromise) {
    workPromise = import('../pages/WorkPage').then((module) => ({
      default: module.WorkPage,
    }));
  }
  return workPromise;
}

export function preloadWorkPage(): void {
  void loadWorkPage().catch(() => {
    workPromise = null;
  });
}

export function loadExtensionsPage(): Promise<PageModule> {
  if (!extensionsPromise) {
    extensionsPromise = import('../pages/ExtensionsPage').then((module) => ({
      default: module.ExtensionsPage,
    }));
  }
  return extensionsPromise;
}

export function preloadExtensionsPage(): void {
  void loadExtensionsPage().catch(() => {
    extensionsPromise = null;
  });
}

export function loadIntelligencePage(): Promise<PageModule> {
  if (!intelligencePromise) {
    intelligencePromise = import('../pages/IntelligencePage').then((module) => ({
      default: module.IntelligencePage,
    }));
  }
  return intelligencePromise;
}

export function preloadIntelligencePage(): void {
  void loadIntelligencePage().catch(() => {
    intelligencePromise = null;
  });
}

export function loadApniPage(): Promise<PageModule> {
  if (!apniPromise) {
    apniPromise = import('../pages/ApniPage').then((module) => ({
      default: module.ApniPage,
    }));
  }
  return apniPromise;
}

export function preloadApniPage(): void {
  void loadApniPage().catch(() => {
    apniPromise = null;
  });
}

export function loadResearchWorkspace(): Promise<ResearchWorkspaceModule> {
  if (!researchWorkspacePromise) {
    researchWorkspacePromise = import('../components/studio/ResearchWorkspace').then((module) => ({
      default: module.ResearchWorkspace,
    }));
  }
  return researchWorkspacePromise;
}

export function preloadResearchWorkspace(): void {
  void loadResearchWorkspace().catch(() => {
    researchWorkspacePromise = null;
  });
}

export function loadArtifactsWorkspace(): Promise<ArtifactsWorkspaceModule> {
  if (!artifactsWorkspacePromise) {
    artifactsWorkspacePromise = import('../components/studio/ArtifactsWorkspace').then((module) => ({
      default: module.ArtifactsWorkspace,
    }));
  }
  return artifactsWorkspacePromise;
}

export function preloadArtifactsWorkspace(): void {
  void loadArtifactsWorkspace().catch(() => {
    artifactsWorkspacePromise = null;
  });
}

function createPreloader<T>(loader: () => Promise<T>) {
  let promise: Promise<T> | null = null;
  const load = (): Promise<T> => {
    if (!promise) {
      promise = loader().catch((err) => {
        promise = null;
        throw err;
      });
    }
    return promise;
  };
  const preload = (): void => {
    void load().catch(() => {
      // swallow prefetch errors so real navigation/click retries cleanly
    });
  };
  return { load, preload };
}

export const modelSelectorLoader = createPreloader(() =>
  import('../components/models/ModelSelector').then((m) => ({ default: m.ModelSelector })),
);
export const workspacePanelLoader = createPreloader(() =>
  import('../components/layout/WorkspacePanel').then((m) => ({ default: m.WorkspacePanel })),
);
export const thinkingOrbsPlaygroundLoader = createPreloader(() =>
  import('../components/orb/ThinkingOrbsPlayground').then((m) => ({ default: m.ThinkingOrbsPlayground })),
);
export const trendingNewsLoader = createPreloader(() =>
  import('../components/news/TrendingNews').then((m) => ({ default: m.TrendingNews })),
);
export const messageBubbleLoader = createPreloader(() =>
  import('../components/chat/MessageBubble').then((m) => ({ default: m.MessageBubble })),
);
export const agentPlanPanelLoader = createPreloader(() =>
  import('../components/chat/AgentPlanPanel').then((m) => ({ default: m.AgentPlanPanel })),
);
export const comparisonViewLoader = createPreloader(() =>
  import('../components/comparison/ComparisonView').then((m) => ({ default: m.ComparisonView })),
);
export const comparisonSetupLoader = createPreloader(() =>
  import('../components/comparison/ComparisonSetup').then((m) => ({ default: m.ComparisonSetup })),
);
export const commandPaletteLoader = createPreloader(() =>
  import('../components/command/CommandPalette').then((m) => ({ default: m.CommandPalette })),
);
export const shortcutReferenceLoader = createPreloader(() =>
  import('../components/shared/ShortcutReference').then((m) => ({ default: m.ShortcutReference })),
);
export const vaultUnlockModalLoader = createPreloader(() =>
  import('../components/vault/VaultUnlockModal').then((m) => ({ default: m.VaultUnlockModal })),
);
export const workspaceHeaderLoader = createPreloader(() =>
  import('../components/layout/WorkspaceHeader').then((m) => ({ default: m.WorkspaceHeader })),
);

export function preloadChatTranscript(): void {
  messageBubbleLoader.preload();
  agentPlanPanelLoader.preload();
}

export function preloadComparison(): void {
  comparisonViewLoader.preload();
  comparisonSetupLoader.preload();
}

