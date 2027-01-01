import type { ResearchProject, ResearchRunState, ResearchRunStore } from '../../research/types';
import { durableStore } from './durable-store';

/**
 * Server research checkpoints live in the same durable store as runs and
 * messages, so a reconnecting client can reload the investigation even after
 * the original SSE connection is gone.
 */
export const serverResearchRunStore: ResearchRunStore = {
  async save(state: ResearchRunState): Promise<void> {
    durableStore.putResearchRun(structuredClone(state));
  },

  async load(runId: string): Promise<ResearchRunState | undefined> {
    return durableStore.getResearchRun(runId) ?? undefined;
  },

  async list(filter: { conversationId?: string; projectId?: string } = {}): Promise<ResearchRunState[]> {
    return durableStore.listResearchRuns({ conversationId: filter.conversationId })
      .filter((state) => !filter.projectId || state.projectId === filter.projectId);
  },

  async saveProject(project: ResearchProject): Promise<void> {
    durableStore.putResearchProject(structuredClone(project));
  },

  async listProjects(): Promise<ResearchProject[]> {
    return durableStore.listResearchProjects();
  },
};
