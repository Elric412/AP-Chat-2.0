/**
 * Deterministic dependency and contribution-collision checks for workspace
 * plugins. The host resolves the graph before activation; a missing required
 * dependency or a cycle is a blocking error, never a silent partial mount.
 */

import { satisfiesRange } from '../apx/contracts';
import type { WorkspacePlugin } from './types';

export interface DependencyResolution {
  ok: boolean;
  errors: string[];
  warnings: string[];
  missingRequired: string[];
  missingOptional: string[];
  versionMismatches: string[];
  cycles: string[][];
  /** All reachable manifests in dependency-first order. */
  order: string[];
}

export function resolvePluginDependencies(
  roots: readonly string[],
  manifests: ReadonlyMap<string, WorkspacePlugin>,
): DependencyResolution {
  const errors: string[] = [];
  const warnings: string[] = [];
  const missingRequired = new Set<string>();
  const missingOptional = new Set<string>();
  const versionMismatches = new Set<string>();
  const cycles: string[][] = [];
  const seenCycles = new Set<string>();
  const order: string[] = [];
  const color = new Map<string, 'visiting' | 'done'>();
  const stack: string[] = [];

  for (const root of roots) {
    if (!manifests.has(root)) {
      errors.push(`plugin "${root}" is not registered`);
    }
  }

  const visit = (id: string): void => {
    const state = color.get(id);
    if (state === 'done') return;
    if (state === 'visiting') {
      const start = stack.indexOf(id);
      const cycle = [...stack.slice(Math.max(0, start)), id];
      const key = cycle.join(' -> ');
      if (!seenCycles.has(key)) {
        seenCycles.add(key);
        cycles.push(cycle);
        errors.push(`dependency cycle: ${key}`);
      }
      return;
    }
    const manifest = manifests.get(id);
    if (!manifest) return;
    color.set(id, 'visiting');
    stack.push(id);

    const dependencies = [...(manifest.dependencies ?? [])].sort((a, b) => a.id.localeCompare(b.id));
    for (const dependency of dependencies) {
      const target = manifests.get(dependency.id);
      if (!target) {
        if (dependency.optional) {
          missingOptional.add(dependency.id);
          warnings.push(`optional dependency "${dependency.id}" is not installed`);
        } else {
          missingRequired.add(dependency.id);
          errors.push(`plugin "${id}" requires missing dependency "${dependency.id}" (${dependency.version})`);
        }
        continue;
      }
      if (!satisfiesRange(target.version, dependency.version)) {
        const message = `plugin "${id}" requires "${dependency.id}" ${dependency.version}, but ${target.version} is installed`;
        if (dependency.optional) {
          warnings.push(`${message} (optional)`);
        } else {
          versionMismatches.add(dependency.id);
          errors.push(message);
        }
      }
      visit(dependency.id);
    }

    stack.pop();
    color.set(id, 'done');
    order.push(id);
  };

  for (const root of [...roots].sort((a, b) => a.localeCompare(b))) visit(root);

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    missingRequired: [...missingRequired].sort(),
    missingOptional: [...missingOptional].sort(),
    versionMismatches: [...versionMismatches].sort(),
    cycles,
    order,
  };
}

/**
 * Contribution identities that resolve in a global namespace must be unique.
 * Plugin-scoped ids (skills, prompts, panels) are namespaced by their owner
 * and stay individually addressable.
 */
export function detectContributionCollisions(
  candidate: WorkspacePlugin,
  others: readonly WorkspacePlugin[],
): string[] {
  const errors: string[] = [];
  const ownTools = new Set(candidate.contributions.tools.map((tool) => tool.name));
  const ownServices = new Set((candidate.contributions.services ?? []).map((service) => service.name));
  const ownMcpServers = new Set((candidate.contributions.mcp ?? []).map((entry) => entry.serverId));
  const ownSkillNames = new Set(candidate.contributions.skills.map((skill) => skill.name.trim().toLowerCase()));

  for (const other of others) {
    if (other.id === candidate.id) continue;
    for (const tool of other.contributions.tools) {
      if (ownTools.has(tool.name)) {
        errors.push(`tool "${tool.name}" is already provided by plugin "${other.id}"`);
      }
    }
    for (const service of other.contributions.services ?? []) {
      if (ownServices.has(service.name)) {
        errors.push(`service "${service.name}" is already provided by plugin "${other.id}"`);
      }
    }
    for (const entry of other.contributions.mcp ?? []) {
      if (ownMcpServers.has(entry.serverId)) {
        errors.push(`MCP server "${entry.serverId}" is already contributed by plugin "${other.id}"`);
      }
    }
    for (const skill of other.contributions.skills) {
      const key = skill.name.trim().toLowerCase();
      if (ownSkillNames.has(key)) {
        errors.push(`skill "${skill.name}" is already provided by plugin "${other.id}"`);
      }
    }
  }
  return errors;
}
