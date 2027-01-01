/**
 * Copies registered built-in package files into `dist/builtins` for production
 * builds, so the server reads skill resources and scripts without depending on
 * `src/builtins` being present in the deployment working directory.
 *
 * The browser receives its catalog from the Vite plugin; this step covers
 * server-side `read_skill_file`, `run_skill_script` and package licensing files.
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  BUILTIN_BASE_DIR,
} from '../src/builtins/registry';
import { readBuiltinSourcesFromDisk } from '../src/builtins/node-reader';

const IGNORED_ENTRIES = new Set(['node_modules', '__MACOSX', '.git', 'Thumbs.db']);

function copyTree(source: string, destination: string, relativeLabel: string): void {
  const stat = fs.lstatSync(source);
  if (stat.isSymbolicLink()) {
    throw new Error(`Refusing to copy symlink "${relativeLabel}" into the built-in production bundle.`);
  }
  if (stat.isDirectory()) {
    fs.mkdirSync(destination, { recursive: true });
    for (const entry of fs.readdirSync(source, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name.startsWith('.') || IGNORED_ENTRIES.has(entry.name)) continue;
      copyTree(
        path.join(source, entry.name),
        path.join(destination, entry.name),
        `${relativeLabel}/${entry.name}`,
      );
    }
    return;
  }
  if (stat.isFile()) {
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(source, destination);
  }
}

function main(): void {
  const repoRoot = process.cwd();
  const sourceBase = path.join(repoRoot, BUILTIN_BASE_DIR);
  const targetBase = path.join(repoRoot, 'dist', 'builtins');
  // Auto-discover package directories so production bundles cover every
  // immediate folder, not only statically registered ones.
  const sources = readBuiltinSourcesFromDisk({ repoRoot });
  for (const diagnostic of sources.diagnostics) {
    if (diagnostic.severity === 'error') {
      console.warn(`Built-in package diagnostic: ${diagnostic.message}`);
    }
  }

  fs.rmSync(targetBase, { recursive: true, force: true });
  fs.mkdirSync(targetBase, { recursive: true });

  const roots = [
    ...sources.packages.map((pkg) => pkg.registration.root),
    ...sources.standalone.map((root) => root.registration.root),
  ];

  for (const root of roots) {
    const source = path.join(sourceBase, ...root.split('/'));
    const destination = path.join(targetBase, ...root.split('/'));
    if (!fs.existsSync(source)) {
      console.warn(`Built-in root "${root}" is registered but not present; skipping copy.`);
      continue;
    }
    copyTree(source, destination, `${BUILTIN_BASE_DIR}/${root}`);
  }

  console.log(`Copied ${roots.length} built-in root(s) into dist/builtins.`);
}

main();
