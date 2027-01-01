/**
 * Project Brain persistence.
 *
 * Projects and their derived indexes are separate files. The index is
 * disposable by design: deleting it costs a rebuild, never data. Events are a
 * bounded activity log so the UI can show what happened without a metrics
 * pipeline.
 */

import fs from 'node:fs';
import path from 'node:path';
import type { IndexEvent, IndexSnapshot, ProjectRecord } from './types';

export interface ProjectStore {
  listProjects(ownerId: string): ProjectRecord[];
  getProject(projectId: string): ProjectRecord | null;
  saveProject(project: ProjectRecord): void;
  deleteProject(projectId: string): void;
  loadIndex(projectId: string): IndexSnapshot | null;
  saveIndex(snapshot: IndexSnapshot): void;
  loadEvents(projectId: string): IndexEvent[];
  appendEvent(event: IndexEvent): void;
}

export class MemoryProjectStore implements ProjectStore {
  private projects = new Map<string, ProjectRecord>();
  private indexes = new Map<string, IndexSnapshot>();
  private events = new Map<string, IndexEvent[]>();

  listProjects(ownerId: string): ProjectRecord[] {
    return [...this.projects.values()].filter((project) => project.ownerId === ownerId).sort((a, b) => b.updatedAt - a.updatedAt);
  }
  getProject(projectId: string): ProjectRecord | null {
    return this.projects.get(projectId) ?? null;
  }
  saveProject(project: ProjectRecord): void {
    this.projects.set(project.id, structuredClone(project));
  }
  deleteProject(projectId: string): void {
    this.projects.delete(projectId);
    this.indexes.delete(projectId);
    this.events.delete(projectId);
  }
  loadIndex(projectId: string): IndexSnapshot | null {
    const snapshot = this.indexes.get(projectId);
    return snapshot ? structuredClone(snapshot) : null;
  }
  saveIndex(snapshot: IndexSnapshot): void {
    this.indexes.set(snapshot.projectId, structuredClone(snapshot));
  }
  loadEvents(projectId: string): IndexEvent[] {
    return [...(this.events.get(projectId) ?? [])];
  }
  appendEvent(event: IndexEvent): void {
    const list = this.events.get(event.projectId) ?? [];
    list.push(event);
    if (list.length > 100) list.splice(0, list.length - 100);
    this.events.set(event.projectId, list);
  }
}

export class FileProjectStore implements ProjectStore {
  constructor(private readonly root: string) {}

  private projectsFile(): string {
    return path.join(this.root, 'projects.json');
  }

  private projectDir(projectId: string): string {
    if (!/^[a-z0-9][a-z0-9._-]{2,63}$/.test(projectId)) throw new Error(`invalid project id ${projectId}`);
    return path.join(this.root, 'projects', projectId);
  }

  private readJson<T>(file: string, fallback: T): T {
    if (!fs.existsSync(file)) return fallback;
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
    } catch {
      // A corrupt derived file is recoverable; a corrupt project list is not.
      const quarantine = `${file}.corrupt-${Date.now()}`;
      try {
        fs.renameSync(file, quarantine);
      } catch {
        // leave it; the caller gets the fallback
      }
      return fallback;
    }
  }

  private writeJson(file: string, value: unknown): void {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temporary = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(value, null, 2), 'utf8');
    fs.renameSync(temporary, file);
  }

  listProjects(ownerId: string): ProjectRecord[] {
    return this.readJson<ProjectRecord[]>(this.projectsFile(), [])
      .filter((project) => project.ownerId === ownerId)
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }
  getProject(projectId: string): ProjectRecord | null {
    return this.readJson<ProjectRecord[]>(this.projectsFile(), []).find((project) => project.id === projectId) ?? null;
  }
  saveProject(project: ProjectRecord): void {
    const projects = this.readJson<ProjectRecord[]>(this.projectsFile(), []);
    const index = projects.findIndex((entry) => entry.id === project.id);
    if (index >= 0) projects[index] = project;
    else projects.push(project);
    this.writeJson(this.projectsFile(), projects);
  }
  deleteProject(projectId: string): void {
    const projects = this.readJson<ProjectRecord[]>(this.projectsFile(), []).filter((project) => project.id !== projectId);
    this.writeJson(this.projectsFile(), projects);
    fs.rmSync(this.projectDir(projectId), { recursive: true, force: true });
  }
  loadIndex(projectId: string): IndexSnapshot | null {
    return this.readJson<IndexSnapshot | null>(path.join(this.projectDir(projectId), 'index.json'), null);
  }
  saveIndex(snapshot: IndexSnapshot): void {
    this.writeJson(path.join(this.projectDir(snapshot.projectId), 'index.json'), snapshot);
  }
  loadEvents(projectId: string): IndexEvent[] {
    return this.readJson<IndexEvent[]>(path.join(this.projectDir(projectId), 'events.json'), []);
  }
  appendEvent(event: IndexEvent): void {
    const events = this.loadEvents(event.projectId);
    events.push(event);
    this.writeJson(path.join(this.projectDir(event.projectId), 'events.json'), events.slice(-100));
  }
}
