/** File readers for the instruction resolver: disk and server sandbox. */

import fs from 'node:fs';
import path from 'node:path';
import type { InstructionFileReader } from './instructions';
import type { ServerSandboxManager } from '../server/sandbox/server-sandbox-manager';

export function diskInstructionReader(rootDir: string): InstructionFileReader {
  const root = path.resolve(rootDir);
  const resolveInside = (relativePath: string): string => {
    const normalized = relativePath.replace(/\\/g, '/').replace(/^\.\//, '');
    const full = path.resolve(root, normalized);
    if (!full.startsWith(root + path.sep) && full !== root) {
      throw new Error(`Path escapes workspace: ${relativePath}`);
    }
    return full;
  };
  return {
    readText(relativePath) {
      const full = resolveInside(relativePath);
      try {
        if (!fs.existsSync(full) || !fs.statSync(full).isFile()) return null;
        return fs.readFileSync(full, 'utf-8');
      } catch {
        return null;
      }
    },
    listDir(relativePath) {
      const full = relativePath === '' ? root : resolveInside(relativePath);
      try {
        return fs.readdirSync(full, { withFileTypes: true })
          .filter((entry) => entry.isFile())
          .map((entry) => entry.name)
          .sort();
      } catch {
        return [];
      }
    },
    realpath(relativePath) {
      const full = relativePath === '' ? root : resolveInside(relativePath);
      try {
        return fs.realpathSync(full).replace(/\\/g, '/');
      } catch {
        return path.relative(root, full).replace(/\\/g, '/');
      }
    },
  };
}

export function sandboxInstructionReader(manager: ServerSandboxManager, conversationId: string): InstructionFileReader {
  return {
    readText(relativePath) {
      return manager.readFile(conversationId, relativePath);
    },
    listDir(relativePath) {
      const prefix = relativePath === '' ? '' : `${relativePath.replace(/\/+$/, '')}/`;
      const names = new Set<string>();
      for (const file of manager.listFiles(conversationId)) {
        if (!file.path.startsWith(prefix)) continue;
        const segment = file.path.slice(prefix.length).split('/')[0];
        if (segment) names.add(segment);
      }
      return [...names].sort();
    },
    realpath(relativePath) {
      return relativePath.replace(/\\/g, '/');
    },
  };
}
