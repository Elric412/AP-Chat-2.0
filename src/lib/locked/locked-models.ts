import type { ComposerModel } from "../models";

export type LockedModelPolicy = Record<string, unknown> | null;

export function defaultLockedModel(_policy?: unknown): string {
  return "Auto";
}

export function filterLockedModels(models: ComposerModel[], _policy?: unknown): ComposerModel[] {
  return models;
}

export function lockedSendRejection(_model: string, _policy?: unknown): string | null {
  return null;
}

export function useLockedModels(_isLocked: boolean, allModels: ComposerModel[]) {
  return {
    policy: null as LockedModelPolicy,
    allowed: allModels,
  };
}
