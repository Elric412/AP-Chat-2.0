import { readImportedSkillsFromDisk } from './imported-skills-plugin';

// Vite replaces this module via `importedSkillsPlugin` for browser bundles; Node
// entrypoints (`tsx server.ts`, `dist/server.mjs`) read directly from disk.
export const RAW_IMPORTED_SKILLS: Record<string, Record<string, string>> =
  readImportedSkillsFromDisk().skills;
