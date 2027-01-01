/**
 * Research persistence.
 *
 * Two stores: every run state (graphs, events, dossier) and a project index.
 * Browser runs use the same IndexedDB connection as chat; server runs use an
 * in-process store, so a checkpoint survives a worker failure but not a server
 * restart — the run id is always reported so that limitation is explicit.
 */

import { getDB } from '../db/connection';
import type { ResearchProject, ResearchRunState, ResearchRunStore } from './types';

export class MemoryResearchRunStore implements ResearchRunStore {
  private readonly runs = new Map<string, ResearchRunState>();
  private readonly projects = new Map<string, ResearchProject>();

  async save(state: ResearchRunState): Promise<void> {
    this.runs.set(state.runId, structuredClone(state));
  }

  async load(runId: string): Promise<ResearchRunState | undefined> {
    const state = this.runs.get(runId);
    return state ? structuredClone(state) : undefined;
  }

  async list(filter: { conversationId?: string; projectId?: string } = {}): Promise<ResearchRunState[]> {
    return [...this.runs.values()]
      .filter((state) => (!filter.projectId || state.projectId === filter.projectId)
        && (!filter.conversationId || state.conversationId === filter.conversationId))
      .map((state) => structuredClone(state));
  }

  async saveProject(project: ResearchProject): Promise<void> {
    this.projects.set(project.projectId, structuredClone(project));
  }

  async listProjects(): Promise<ResearchProject[]> {
    return [...this.projects.values()].map((project) => structuredClone(project));
  }
}

export const browserResearchRunStore: ResearchRunStore = {
  async save(state: ResearchRunState): Promise<void> {
    const db = await getDB();
    await db.put('research_state', state);
  },

  async load(runId: string): Promise<ResearchRunState | undefined> {
    const db = await getDB();
    return (await db.get('research_state', runId)) as ResearchRunState | undefined;
  },

  async list(filter: { conversationId?: string; projectId?: string } = {}): Promise<ResearchRunState[]> {
    const db = await getDB();
    const all = (await db.getAll('research_state')) as ResearchRunState[];
    return all.filter((state) => {
      if (filter.projectId && state.projectId !== filter.projectId) return false;
      if (filter.conversationId && state.conversationId !== filter.conversationId) return false;
      return true;
    });
  },

  async saveProject(project: ResearchProject): Promise<void> {
    const db = await getDB();
    await db.put('research_projects', project);
  },

  async listProjects(): Promise<ResearchProject[]> {
    const db = await getDB();
    const projects = (await db.getAll('research_projects')) as ResearchProject[];
    return projects.sort((a, b) => b.updatedAt - a.updatedAt);
  },
};
