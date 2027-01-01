import { create, type StateCreator } from 'zustand';
import { devtools } from 'zustand/middleware';
import { immer } from 'zustand/middleware/immer';
import type { UISlice } from './ui-slice';
import { createUISlice } from './ui-slice';
import type { VaultSlice } from './vault-slice';
import { createVaultSlice } from './vault-slice';
import type { ToastSlice } from './toast-slice';
import { createToastSlice } from './toast-slice';
import type { SessionsSlice } from './sessions-slice';
import { createSessionsSlice } from './sessions-slice';
import type { MessagesSlice } from './messages-slice';
import { createMessagesSlice } from './messages-slice';
import type { ArtifactsSlice } from './artifacts-slice';
import { createArtifactsSlice } from './artifacts-slice';
import type { ComparisonSlice } from './comparison-slice';
import { createComparisonSlice } from './comparison-slice';
import type { SystemPromptsSlice } from './system-prompts-slice';
import { createSystemPromptsSlice } from './system-prompts-slice';
import type { SkillsSlice } from './skills-slice';
import { createSkillsSlice } from './skills-slice';
import type { SandboxSlice } from './sandbox-slice';
import { createSandboxSlice } from './sandbox-slice';
import type { SwarmSlice } from './swarm-slice';
import { createSwarmSlice } from './swarm-slice';

export interface AppState extends UISlice, VaultSlice, ToastSlice, SessionsSlice, MessagesSlice, ArtifactsSlice, ComparisonSlice, SystemPromptsSlice, SkillsSlice, SandboxSlice, SwarmSlice {}

/**
 * A slice creator written against its own slice, mounted onto the full store.
 * Zustand's slice creators are invariant in the state parameter, so composing
 * them requires this widening at the composition boundary; each slice is still
 * fully checked inside its own module.
 */
type MountedSlice<T> = StateCreator<AppState, [['zustand/immer', never]], [], T>;

export const useAppStore = create<AppState>()(
  devtools(
    immer((...args) => ({
      ...(createUISlice as unknown as MountedSlice<UISlice>)(...args),
      ...(createVaultSlice as unknown as MountedSlice<VaultSlice>)(...args),
      ...(createToastSlice as unknown as MountedSlice<ToastSlice>)(...args),
      ...(createSessionsSlice as unknown as MountedSlice<SessionsSlice>)(...args),
      ...(createMessagesSlice as unknown as MountedSlice<MessagesSlice>)(...args),
      ...(createArtifactsSlice as unknown as MountedSlice<ArtifactsSlice>)(...args),
      ...(createComparisonSlice as unknown as MountedSlice<ComparisonSlice>)(...args),
      ...(createSystemPromptsSlice as unknown as MountedSlice<SystemPromptsSlice>)(...args),
      ...(createSkillsSlice as unknown as MountedSlice<SkillsSlice>)(...args),
      ...(createSandboxSlice as unknown as MountedSlice<SandboxSlice>)(...args),
      ...(createSwarmSlice as unknown as MountedSlice<SwarmSlice>)(...args),
    })),
    { name: 'byok-chat-store', enabled: typeof process !== 'undefined' ? process.env?.NODE_ENV !== 'production' : Boolean((import.meta as unknown as { env?: { DEV?: boolean } })?.env?.DEV) }
  )
);
