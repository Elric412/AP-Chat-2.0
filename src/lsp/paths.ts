import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export function isPathInside(candidate: string, root: string): boolean {
  const resolvedCandidate = path.resolve(candidate);
  const resolvedRoot = path.resolve(root);
  return resolvedCandidate === resolvedRoot || resolvedCandidate.startsWith(`${resolvedRoot}${path.sep}`);
}

export async function realpathInside(candidate: string, root: string): Promise<string | null> {
  const resolvedRoot = path.resolve(root);
  try {
    const realRoot = await fs.promises.realpath(resolvedRoot);
    const realCandidate = await fs.promises.realpath(path.resolve(candidate));
    if (realCandidate !== realRoot && !realCandidate.startsWith(`${realRoot}${path.sep}`)) return null;
    return realCandidate;
  } catch {
    return null;
  }
}

export function toFileUri(absolutePath: string): string {
  return pathToFileURL(path.resolve(absolutePath)).href;
}

export function fromFileUri(uri: string): string | null {
  if (!uri.startsWith('file://')) return null;
  try {
    return fileURLToPath(uri);
  } catch {
    return null;
  }
}

export function relativePosix(root: string, absolutePath: string): string | null {
  const resolvedRoot = path.resolve(root);
  const resolvedPath = path.resolve(absolutePath);
  if (!isPathInside(resolvedPath, resolvedRoot)) return null;
  return path.relative(resolvedRoot, resolvedPath).split(path.sep).join('/');
}

export function normalizedAbsolute(input: string): string {
  return path.resolve(input);
}

export function normalizeExtension(filePath: string): string {
  const base = path.posix.basename(filePath.replace(/\\/g, '/')).toLowerCase();
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot) : '';
}
