import fs from 'node:fs';
import path from 'node:path';

const RELATIVE_LIBRARY = 'src/assets/design-system-library';

/** Resolve the bundled library root for a Node runtime. */
export function resolveDesignSystemLibraryRoot(cwd = process.cwd()): string {
  const candidates = [
    path.resolve(cwd, RELATIVE_LIBRARY),
    path.resolve(cwd, '..', RELATIVE_LIBRARY),
    path.resolve(cwd, 'assets/design-system-library'),
  ];
  return candidates.find((candidate) => fs.existsSync(candidate) && fs.statSync(candidate).isDirectory())
    ?? candidates[0];
}
