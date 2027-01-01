import fs from 'node:fs';
import path from 'node:path';
import type { ServerDefinition } from './registry';

export interface RootResolution {
  root: string;
  reason: string;
  marker: string | null;
}

function markerMatches(marker: string, entryName: string): boolean {
  if (marker.includes('*')) {
    const pattern = new RegExp(`^${marker.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);
    return pattern.test(entryName);
  }
  return marker === entryName;
}

function listNames(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

function findMarkerUpward(startDir: string, boundary: string, markers: readonly string[]): { dir: string; marker: string } | null {
  let current = path.resolve(startDir);
  const boundaryResolved = path.resolve(boundary);
  for (let depth = 0; depth < 64; depth += 1) {
    const names = listNames(current);
    for (const marker of markers) {
      if (names.some((name) => markerMatches(marker, name))) return { dir: current, marker };
    }
    if (current === boundaryResolved) break;
    const parent = path.dirname(current);
    if (parent === current) break;
    if (!(parent === boundaryResolved || parent.startsWith(`${boundaryResolved}${path.sep}`) || current.startsWith(`${boundaryResolved}${path.sep}`))) break;
    current = parent;
  }
  return null;
}

function hasMarker(dir: string, markers: readonly string[] | undefined): boolean {
  if (!markers || markers.length === 0) return false;
  const names = listNames(dir);
  return markers.some((marker) => names.some((name) => markerMatches(marker, name)));
}

function cargoWorkspaceRoot(cargoTomlPath: string): string | null {
  try {
    const text = fs.readFileSync(cargoTomlPath, 'utf8');
    if (/^\s*\[workspace\]/m.test(text)) return path.dirname(cargoTomlPath);
    return null;
  } catch {
    return null;
  }
}

export function detectRoot(
  definition: ServerDefinition,
  fileAbsolutePath: string,
  projectBoundary: string,
): RootResolution {
  const startDir = path.dirname(path.resolve(fileAbsolutePath));
  const boundary = path.resolve(projectBoundary);

  if (definition.id === 'rust') {
    const found = findMarkerUpward(startDir, boundary, ['Cargo.toml']);
    if (found) {
      const workspace = cargoWorkspaceRoot(path.join(found.dir, 'Cargo.toml'));
      if (workspace && (workspace === boundary || workspace.startsWith(`${boundary}${path.sep}`))) {
        return { root: workspace, reason: 'cargo workspace', marker: 'Cargo.toml' };
      }
      return { root: found.dir, reason: 'cargo manifest', marker: 'Cargo.toml' };
    }
    return { root: boundary, reason: 'project boundary', marker: null };
  }

  if (definition.id === 'gopls') {
    const work = findMarkerUpward(startDir, boundary, ['go.work']);
    if (work) return { root: work.dir, reason: 'go workspace', marker: work.marker };
    const mod = findMarkerUpward(startDir, boundary, ['go.mod']);
    if (mod) return { root: mod.dir, reason: 'go module', marker: mod.marker };
    return { root: boundary, reason: 'project boundary', marker: null };
  }

  if (definition.excludeMarkers && definition.excludeMarkers.length > 0) {
    const excluded = findMarkerUpward(startDir, boundary, definition.excludeMarkers);
    if (excluded && excluded.dir !== boundary) {
      const fallback = findMarkerUpward(startDir, boundary, definition.rootMarkers);
      if (fallback && fallback.dir !== excluded.dir) {
        return { root: fallback.dir, reason: `root marker ${fallback.marker}, excluded marker at ${excluded.dir}`, marker: fallback.marker };
      }
      if (fallback) return { root: fallback.dir, reason: `root marker ${fallback.marker}`, marker: fallback.marker };
    }
  }

  const found = findMarkerUpward(startDir, boundary, definition.rootMarkers);
  if (found) {
    if (definition.includeIfMarkers && definition.includeIfMarkers.length > 0) {
      if (!hasMarker(found.dir, definition.includeIfMarkers) && found.dir !== boundary) {
        const boundaryHit = findMarkerUpward(boundary, boundary, definition.includeIfMarkers);
        if (!boundaryHit) return { root: boundary, reason: 'include marker not found; project boundary', marker: found.marker };
      }
    }
    return { root: found.dir, reason: `root marker ${found.marker}`, marker: found.marker };
  }
  return { root: boundary, reason: 'project boundary', marker: null };
}

export function discoverProjectFiles(projectRoot: string, maxDepth = 24): string[] {
  const results: string[] = [];
  const walk = (dir: string, depth: number): void => {
    if (depth > maxDepth || results.length > 50_000) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === '.git') continue;
        walk(full, depth + 1);
      } else if (entry.isFile()) {
        results.push(path.relative(projectRoot, full).split(path.sep).join('/'));
      }
    }
  };
  walk(path.resolve(projectRoot), 0);
  return results;
}
