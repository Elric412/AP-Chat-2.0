/**
 * Experience stores.
 *
 * The in-memory store is for tests and ephemeral runs. The local-storage store
 * persists learned experience across browser sessions. Server deployments use
 * the JSON store under `src/server/agent`, which is kept out of this module so
 * the browser bundle never imports `node:fs`.
 */

import type { AgentExperience, ExperienceStore } from './types';

const MAX_EXPERIENCES = 500;

function clone(experience: AgentExperience): AgentExperience {
  return structuredClone(experience);
}

export class InMemoryExperienceStore implements ExperienceStore {
  private experiences: AgentExperience[] = [];

  async list(scope?: string): Promise<AgentExperience[]> {
    return this.experiences
      .filter((experience) => !scope || experience.scope === scope)
      .map(clone);
  }

  async append(experience: AgentExperience): Promise<void> {
    this.experiences = [
      ...this.experiences.filter((item) => item.id !== experience.id),
      clone(experience),
    ].slice(-MAX_EXPERIENCES);
  }
}

interface StringStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/**
 * Browser-persistent experience. Storage access is guarded because private
 * windows, SSR, and the Node test runner can all expose an unusable
 * `localStorage`; a failed store degrades to "no learned advice", never a
 * failed chat turn.
 */
export class LocalStorageExperienceStore implements ExperienceStore {
  constructor(private readonly key = 'ap-chat:agent-experience') {}

  private storage(): StringStorage | null {
    try {
      const candidate = (globalThis as unknown as { localStorage?: StringStorage }).localStorage;
      return candidate ?? null;
    } catch {
      return null;
    }
  }

  private read(): AgentExperience[] {
    const storage = this.storage();
    if (!storage) return [];
    try {
      const raw = storage.getItem(this.key);
      if (!raw) return [];
      const parsed = JSON.parse(raw) as unknown;
      return Array.isArray(parsed) ? parsed as AgentExperience[] : [];
    } catch {
      return [];
    }
  }

  async list(scope?: string): Promise<AgentExperience[]> {
    return this.read()
      .filter((experience) => !scope || experience.scope === scope)
      .map(clone);
  }

  async append(experience: AgentExperience): Promise<void> {
    const storage = this.storage();
    if (!storage) return;
    const next = [
      ...this.read().filter((item) => item.id !== experience.id),
      clone(experience),
    ].slice(-MAX_EXPERIENCES);
    try {
      storage.setItem(this.key, JSON.stringify(next));
    } catch {
      // Quota/privacy failures must not fail the turn.
    }
  }
}
