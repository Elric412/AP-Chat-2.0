/**
 * Persistence for the semantic index lifecycle.
 *
 * This is a *record of user decisions and observed state*, not the index
 * itself. The native index lives in the workspace; this file holds consent,
 * the chosen model, progress and diagnostics so a declined setup is not
 * re-prompted and a restarted host can report the same state.
 */

import fs from 'node:fs';
import path from 'node:path';
import type { SemanticIndexState } from './types';

const PROJECT_ID = /^[a-z0-9][a-z0-9._-]{2,63}$/;

export function emptySemanticState(projectId: string, now = Date.now()): SemanticIndexState {
  return {
    projectId,
    phase: 'absent',
    consent: 'unknown',
    embeddingMode: null,
    model: null,
    sourceRevision: null,
    jobId: null,
    progress: null,
    indexedFiles: null,
    skippedFiles: null,
    storageBytes: null,
    startedAt: null,
    updatedAt: now,
    completedAt: null,
    error: null,
    remoteConsent: 'unknown',
    verified: false,
    lastSearchAt: null,
  };
}

export interface SemanticIndexStore {
  load(projectId: string): SemanticIndexState | null;
  save(state: SemanticIndexState): void;
  remove(projectId: string): void;
}

export class MemorySemanticIndexStore implements SemanticIndexStore {
  private readonly states = new Map<string, SemanticIndexState>();

  load(projectId: string): SemanticIndexState | null {
    const state = this.states.get(projectId);
    return state ? structuredClone(state) : null;
  }

  save(state: SemanticIndexState): void {
    this.states.set(state.projectId, structuredClone(state));
  }

  remove(projectId: string): void {
    this.states.delete(projectId);
  }
}

export class FileSemanticIndexStore implements SemanticIndexStore {
  constructor(private readonly root: string) {}

  private fileFor(projectId: string): string {
    if (!PROJECT_ID.test(projectId)) throw new Error(`invalid project id ${projectId}`);
    return path.join(this.root, `${projectId}.json`);
  }

  load(projectId: string): SemanticIndexState | null {
    const file = this.fileFor(projectId);
    if (!fs.existsSync(file)) return null;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as SemanticIndexState;
      return parsed.projectId === projectId ? parsed : null;
    } catch {
      return null;
    }
  }

  save(state: SemanticIndexState): void {
    const file = this.fileFor(state.projectId);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temporary = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(state, null, 2), 'utf8');
    fs.renameSync(temporary, file);
  }

  remove(projectId: string): void {
    fs.rmSync(this.fileFor(projectId), { force: true });
  }
}
