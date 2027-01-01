/**
 * Server-side experience persistence. Kept separate from the browser store so
 * `node:fs` never enters the client bundle.
 */

import fs from 'node:fs';
import path from 'node:path';
import type { AgentExperience, ExperienceStore } from '../../agent/learning/types';
import { resolveDataDir } from '../storage/paths';

const MAX_EXPERIENCES = 500;

export class JsonFileExperienceStore implements ExperienceStore {
  constructor(
    private readonly filePath: string,
    private readonly maxExperiences = MAX_EXPERIENCES,
  ) {}

  private read(): AgentExperience[] {
    try {
      if (!fs.existsSync(this.filePath)) return [];
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf-8')) as unknown;
      return Array.isArray(parsed) ? parsed as AgentExperience[] : [];
    } catch (error) {
      console.warn('[agent-learning] could not read experience store', error);
      return [];
    }
  }

  private write(experiences: AgentExperience[]): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tempPath = `${this.filePath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tempPath, JSON.stringify(experiences, null, 2), 'utf-8');
    fs.renameSync(tempPath, this.filePath);
  }

  async list(scope?: string): Promise<AgentExperience[]> {
    return this.read().filter((experience) => !scope || experience.scope === scope);
  }

  async append(experience: AgentExperience): Promise<void> {
    const next = [
      ...this.read().filter((item) => item.id !== experience.id),
      experience,
    ].slice(-this.maxExperiences);
    this.write(next);
  }
}

export const serverExperienceStore = new JsonFileExperienceStore(
  path.join(resolveDataDir(), 'agent-experience.json'),
);
