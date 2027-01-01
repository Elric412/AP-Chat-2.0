/**
 * Project-aware design context.
 *
 * Pure analysis over a bounded set of project files (path + content). The
 * server helper reads only a fixed, small list of likely design files so this
 * stays cheap and never turns routing into a repository crawl.
 */

import type { ProjectDesignContextSnapshot } from '../types/design-systems';
import type { DesignRegistryEntry } from '../types/extensions';
import { buildDesignRegistry, resolveExplicitDesignReferences } from './design-registry';
import type { DesignSystemSummary } from '../types/design-systems';

export interface ProjectFileSample {
  readonly path: string;
  readonly content: string;
}

const KNOWN_LIBRARIES: ReadonlyArray<{ name: string; re: RegExp }> = [
  { name: 'shadcn', re: /\bshadcn\b/ },
  { name: 'radix-ui', re: /@radix-ui\// },
  { name: 'mui', re: /@mui\/material/ },
  { name: 'chakra-ui', re: /@chakra-ui\// },
  { name: 'antd', re: /\bantd\b/ },
  { name: 'bootstrap', re: /\bbootstrap\b/ },
  { name: 'tailwindcss', re: /\btailwindcss\b/ },
  { name: 'lucide', re: /\blucide-(?:react|vue|svelte)\b/ },
  { name: 'framer-motion', re: /\bframer-motion\b/ },
  { name: 'cva', re: /\bclass-variance-authority\b/ },
];

function detectFramework(deps: Record<string, unknown>): string | undefined {
  if ('next' in deps) return 'next';
  if ('react' in deps) return 'react';
  if ('vue' in deps) return 'vue';
  if ('svelte' in deps) return 'svelte';
  if ('@angular/core' in deps) return 'angular';
  if ('astro' in deps) return 'astro';
  if ('vite' in deps) return 'vite';
  return undefined;
}

/** Analyze project files deterministically. No LLM, no heuristics on content meaning. */
export function analyzeProjectDesignContext(
  files: readonly ProjectFileSample[],
  registryOrCatalog: readonly DesignRegistryEntry[] | readonly DesignSystemSummary[],
): ProjectDesignContextSnapshot {
  const registry = registryOrCatalog.length > 0 && 'aliases' in registryOrCatalog[0]! && 'capabilities' in registryOrCatalog[0]!
    ? registryOrCatalog as readonly DesignRegistryEntry[]
    : buildDesignRegistry(registryOrCatalog as readonly DesignSystemSummary[]);
  const notes: string[] = [];
  let framework: string | undefined;
  let hasDesignMd = false;
  let designMdPath: string | undefined;
  let designMdContent = '';
  let tailwind = false;
  let existingDesignSystemId: string | undefined;
  const cssVariables = new Set<string>();
  const libraries = new Set<string>();

  for (const file of files) {
    const normalized = file.path.replace(/\\/g, '/');
    const base = normalized.split('/').pop()?.toLowerCase() ?? '';
    const content = file.content;
    if (base === 'design.md') {
      hasDesignMd = true;
      designMdPath = normalized;
      designMdContent += `\n${content}`;
      notes.push(`Existing design document: ${normalized}`);
    }
    if (/^tailwind\.config\./.test(base) || /@import\s+["']tailwindcss["']|@tailwind\b/.test(content)) {
      tailwind = true;
    }
    if (base === 'package.json') {
      try {
        const parsed: unknown = JSON.parse(content);
        if (parsed && typeof parsed === 'object') {
          const record = parsed as Record<string, unknown>;
          const deps: Record<string, unknown> = {
            ...(record.dependencies && typeof record.dependencies === 'object' ? record.dependencies as Record<string, unknown> : {}),
            ...(record.devDependencies && typeof record.devDependencies === 'object' ? record.devDependencies as Record<string, unknown> : {}),
          };
          framework = detectFramework(deps) ?? framework;
          for (const lib of KNOWN_LIBRARIES) {
            if (Object.keys(deps).some((name) => lib.re.test(name))) libraries.add(lib.name);
          }
        }
      } catch {
        notes.push('package.json could not be parsed.');
      }
    }
    if (/\.(css|scss|less|html)$/i.test(base)) {
      for (const match of content.matchAll(/--([a-z0-9][a-z0-9-]{1,40})\s*:/gi)) {
        if (cssVariables.size < 24 && match[1]) cssVariables.add(`--${match[1].toLowerCase()}`);
      }
    }
    if (/\.(tsx|jsx|vue|svelte|html)$/i.test(base)) {
      for (const lib of KNOWN_LIBRARIES) {
        if (lib.re.test(content)) libraries.add(lib.name);
      }
    }
  }

  // Identify the project's design system from design.md identity or explicit mention.
  if (hasDesignMd) {
    const refs = resolveExplicitDesignReferences(
      `Follow the design.md named ${(/^#\s+(.+)$/m.exec(designMdContent)?.[1] ?? '').trim() || 'project'}. Use this design.md`,
      registry,
    );
    const matched = refs.find((ref) => ref.status === 'resolved' && ref.designSystemId)?.designSystemId;
    if (matched) {
      existingDesignSystemId = matched;
      notes.push(`Project design.md resolves to registered system: ${matched}`);
    } else {
      // Filename-only mention in the text above should still map directory/design.md if present.
      const dir = designMdPath?.split('/').slice(-2, -1)[0]?.toLowerCase();
      if (dir) {
        const byDir = registry.find((entry) => entry.aliases.includes(dir));
        if (byDir) {
          existingDesignSystemId = byDir.id;
          notes.push(`Project design.md directory matches system: ${byDir.id}`);
        }
      }
      if (!existingDesignSystemId) notes.push('Project design.md is a local convention not in the bundled registry.');
    }
  }
  if (!tailwind && libraries.has('tailwindcss')) tailwind = true;
  if (tailwind) notes.push('Tailwind is configured; adapt tokens to utility classes or CSS variables.');
  if (framework) notes.push(`Framework detected: ${framework}`);

  return {
    ...(framework ? { framework } : {}),
    hasDesignMd,
    ...(designMdPath ? { designMdPath } : {}),
    cssVariables: [...cssVariables].sort(),
    tailwind,
    componentLibraries: [...libraries].sort(),
    ...(existingDesignSystemId ? { existingDesignSystemId } : {}),
    notes,
  };
}
