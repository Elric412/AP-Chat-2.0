import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const IMPORTED_SKILL_DIRS = [
  'transition-craft',
  'make-interfaces-feel-better',
  'principle-foundational-thinking',
  'security-best-practices',
  'systematic-debugging',
] as const;

const COMPANION_ASSET_RE = /\.(md|mdx|ts|tsx|js|mjs|cjs|py|sh|json|yaml|yml|txt|css|html)$/i;

export interface ImportedSkillsSnapshot {
  skills: Record<string, Record<string, string>>;
  watchedFiles: string[];
}

function resolveSkillsRoot(): string | null {
  const candidates = [process.cwd()];
  try {
    candidates.push(path.dirname(fileURLToPath(import.meta.url)));
  } catch {
    // Ignore when bundled into an environment without a file URL.
  }

  for (const base of candidates) {
    let dir = path.resolve(base);
    for (let depth = 0; depth < 6; depth++) {
      const candidate = path.join(dir, '.agents', 'skills');
      if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
        return candidate;
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return null;
}

function collectDirectoryFiles(
  rootDir: string,
  relDir: string,
  outFiles: Record<string, string>,
  watchedFiles: string[],
): void {
  const absDir = relDir ? path.join(rootDir, relDir) : rootDir;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(absDir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    if (
      entry.name.startsWith('.') ||
      entry.name === '__MACOSX' ||
      entry.name === 'node_modules' ||
      entry.name === 'Thumbs.db'
    ) {
      continue;
    }

    const relPath = relDir ? `${relDir}/${entry.name}` : entry.name;
    const absPath = path.join(absDir, entry.name);
    if (entry.isDirectory()) {
      collectDirectoryFiles(rootDir, relPath, outFiles, watchedFiles);
    } else if (entry.isFile() && COMPANION_ASSET_RE.test(entry.name)) {
      try {
        outFiles[relPath] = fs.readFileSync(absPath, 'utf-8');
        watchedFiles.push(absPath);
      } catch {
        // Skip unreadable companion assets rather than aborting catalog load.
      }
    }
  }
}

export function readImportedSkillsFromDisk(): ImportedSkillsSnapshot {
  const skills: Record<string, Record<string, string>> = {};
  const watchedFiles: string[] = [];
  const skillsRoot = resolveSkillsRoot();

  for (const dirName of IMPORTED_SKILL_DIRS) {
    const files: Record<string, string> = {};
    skills[dirName] = files;
    if (!skillsRoot) continue;
    const skillDir = path.join(skillsRoot, dirName);
    if (!fs.existsSync(skillDir) || !fs.statSync(skillDir).isDirectory()) continue;
    collectDirectoryFiles(skillDir, '', files, watchedFiles);
  }

  return { skills, watchedFiles };
}

// Inline `.agents/skills` assets for Vite and Vitest so browser builds never
// depend on `node:fs` while Node runtimes execute `imported-skills-assets.ts` directly.
export function importedSkillsPlugin() {
  return {
    name: 'imported-skills-assets',
    enforce: 'pre' as const,
    load(this: { addWatchFile?: (id: string) => void }, id: string) {
      const cleanId = id.split('?')[0].replace(/\\/g, '/');
      if (!cleanId.endsWith('/src/constants/imported-skills-assets.ts')) {
        return null;
      }
      const { skills, watchedFiles } = readImportedSkillsFromDisk();
      for (const filePath of watchedFiles) {
        this.addWatchFile?.(filePath);
      }
      return `export const RAW_IMPORTED_SKILLS = ${JSON.stringify(skills)};\n`;
    },
  };
}
