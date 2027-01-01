/**
 * The single authoritative registration point for first-party built-in
 * packages and standalone skill roots.
 *
 * Packages are registered explicitly here; AP-Chat never scans `src/builtins`
 * for arbitrary code or activates an unregistered directory. Registration is
 * static data, and every path stays inside the built-in source tree.
 */

import type {
  BuiltinDiagnostic,
  BuiltinPackageRegistration,
  BuiltinStandaloneSkillRootRegistration,
  NormalizedBuiltinPackage,
  NormalizedStandaloneRoot,
} from './types';
import { slugifyBuiltinIdentifier } from './ids';

export const BUILTIN_BASE_DIR = 'src/builtins';
export const BUILTIN_PACKAGE_ID_RE = /^[a-z0-9][a-z0-9-]{1,63}$/;

/**
 * Register each copied package with one entry:
 *   { kind: 'package', id: 'gdm-science-skills' }
 * `root` defaults to `plugins/<id>` and `skillRoots` defaults to `['skills']`.
 *
 * `id` is the stable canonical package identity. `root` keeps the upstream
 * directory name (which may contain spaces and uppercase letters) untouched.
 */
export const BUILTIN_PACKAGE_REGISTRATIONS: readonly BuiltinPackageRegistration[] = [
  {
    kind: 'package',
    id: 'anti-slop',
    root: 'plugins/Anti-slop',
    upstream: { source: 'https://github.com/miqdadbadjuber/anti-slop' },
    overrides: {
      name: 'Anti-slop',
      description: 'Coding, copywriting and UI anti-slop rules and review skills for AI agents.',
      author: 'miqdadbadjuber',
      license: 'MIT',
      category: 'general',
      tags: ['anti-slop', 'code-quality', 'copywriting'],
    },
  },
  {
    kind: 'package',
    id: 'emil-stack',
    root: 'plugins/Emil-Stack',
    upstream: { source: 'https://github.com/emilkowalski/skills' },
    overrides: {
      name: 'Emil Stack',
      description: 'Interface design, motion and engineering skills for designers and engineers.',
      author: 'Emil Kowalski',
      category: 'design',
      tags: ['design', 'motion', 'frontend'],
    },
  },
  {
    kind: 'package',
    id: 'k-dense-scientific-agent-skills',
    root: 'plugins/K-Dense Scientific Agent Skills',
    upstream: { source: 'https://github.com/K-Dense-AI/scientific-agent-skills' },
    overrides: {
      name: 'K-Dense Scientific Agent Skills',
      description: 'Scientific research, database, analysis and writing skills for agent workflows.',
      version: '2.72.0',
      author: 'K-Dense Inc.',
      license: 'MIT',
      category: 'analysis',
      tags: ['science', 'research', 'analysis'],
    },
  },
  {
    kind: 'package',
    id: 'modern-web-guidance',
    root: 'plugins/Modern-Web-Guidance',
    upstream: { source: 'https://github.com/GoogleChrome/modern-web-guidance' },
    overrides: {
      name: 'Modern Web Guidance',
      description: 'Modern web platform skills, best practices and browser compatibility guidance.',
      author: 'Google Chrome, Microsoft Edge, Mozilla Firefox and MDN teams',
      category: 'frontend',
      tags: ['web', 'frontend', 'browser'],
    },
  },
  {
    kind: 'package',
    id: 'superpowers',
    root: 'plugins/Superpowers',
    upstream: { source: 'https://github.com/obra/superpowers' },
    overrides: {
      name: 'Superpowers',
      description: 'A software development methodology built from composable procedural skills.',
      author: 'obra',
      category: 'devops',
      tags: ['coding', 'methodology', 'workflow'],
    },
  },
  {
    kind: 'package',
    id: 'threejs-game-skills',
    root: 'plugins/Threejs-Game-Skills',
    upstream: { source: 'https://github.com/Threejs-Game-Skills' },
    overrides: {
      name: 'Three.js Game Skills',
      description: 'Three.js game design, graphics, gameplay systems and QA skills.',
      license: 'MIT',
      category: 'frontend',
      tags: ['threejs', 'game', 'graphics'],
    },
  },
];

/** Standalone skills live in `src/builtins/skills/<skill-id>/SKILL.md`. */
export const BUILTIN_STANDALONE_ROOTS: readonly BuiltinStandaloneSkillRootRegistration[] = [
  { kind: 'standalone-skills', id: 'builtins', root: 'skills', enabled: true },
];

// Upstream directories may contain spaces, uppercase, apostrophes and other
// punctuation, e.g. "K-Dense Scientific Agent Skills" or "Ada's Toolkit".
// The canonical id is generated separately; only separators, control
// characters and leading dots are rejected for a directory segment.
function isSafePackageRootSegment(segment: string): boolean {
  if (!segment || segment.startsWith('.')) return false;
  if (!/^[A-Za-z0-9]/.test(segment)) return false;
  for (let index = 0; index < segment.length; index += 1) {
    const code = segment.charCodeAt(index);
    if (code < 0x20 || code === 0x7f || code === 0x2f || code === 0x5c) return false;
  }
  return true;
}

/** Directory names that are never first-party packages. */
export function isIgnoredBuiltinPluginDirectory(folderName: string): boolean {
  if (!folderName || folderName.startsWith('_') || folderName.startsWith('.')) return true;
  return ['__MACOSX', 'node_modules', '__pycache__', 'Thumbs.db', 'dist', 'build', '.git'].includes(folderName);
}

/** Exact folder name is the authoritative user-facing name. */
export function builtinPackageFolderNameFromRoot(root: string): string {
  const segments = root.split('/');
  return segments.length === 2 ? segments[1] : root;
}

/** Stable internal package id generated from the folder name, never the reverse. */
export function builtinPackageIdFromFolderName(folderName: string): string {
  return slugifyBuiltinIdentifier(folderName);
}

export interface DiscoveredBuiltinRegistrations {
  registrations: BuiltinPackageRegistration[];
  diagnostics: BuiltinDiagnostic[];
}

/**
 * Turn the immediate plugin directory names into package registrations.
 *
 * Folder names are preserved exactly in `root`; ids come from a separate
 * lowercase slug. Static registrations are treated as optional metadata hints
 * (upstream provenance, overrides, integration manifests, explicit roots),
 * never as the list of packages that exists.
 */
export function discoverBuiltinPackageRegistrations(
  folderNames: readonly string[],
  hints: readonly BuiltinPackageRegistration[] = BUILTIN_PACKAGE_REGISTRATIONS,
): DiscoveredBuiltinRegistrations {
  const diagnostics: BuiltinDiagnostic[] = [];
  const registrations: BuiltinPackageRegistration[] = [];
  const claimed = new Map<string, string>();
  const sorted = [...folderNames].sort((a, b) => a.localeCompare(b));

  for (const folderName of sorted) {
    if (isIgnoredBuiltinPluginDirectory(folderName)) continue;
    const normalizedFolder = normalizeRelativeBuiltinPath(`plugins/${folderName}`);
    if (!normalizedFolder) {
      diagnostics.push({
        severity: 'error',
        code: 'invalid-package-root',
        subject: folderName,
        message: `Plugin directory "${folderName}" cannot be represented as a safe built-in package root and was ignored.`,
      });
      continue;
    }
    const id = builtinPackageIdFromFolderName(folderName);
    if (!BUILTIN_PACKAGE_ID_RE.test(id)) {
      diagnostics.push({
        severity: 'error',
        code: 'invalid-package-id',
        subject: folderName,
        message: `Plugin directory "${folderName}" produced an invalid package id "${id}" and was ignored.`,
      });
      continue;
    }
    const existing = claimed.get(id);
    if (existing) {
      diagnostics.push({
        severity: 'error',
        code: 'duplicate-package-id',
        subject: id,
        packageId: id,
        message: `Plugin directory "${folderName}" maps to package id "${id}", which is already used by "${existing}"; "${folderName}" was ignored.`,
      });
      continue;
    }

    const hint = hints.find(
      (entry) => entry.root === normalizedFolder || entry.id === id,
    );
    claimed.set(id, folderName);
    registrations.push({
      kind: 'package',
      id,
      root: normalizedFolder,
      ...(hint?.skillRoots ? { skillRoots: [...hint.skillRoots] } : {}),
      ...(hint?.overrides ? { overrides: hint.overrides } : {}),
      ...(hint?.workspacePlugins ? { workspacePlugins: [...hint.workspacePlugins] } : {}),
      ...(hint?.apxManifests ? { apxManifests: [...hint.apxManifests] } : {}),
      ...(hint?.upstream ? { upstream: hint.upstream } : {}),
      enabled: hint?.enabled !== false,
    });
  }
  return { registrations, diagnostics };
}

export function normalizeRelativeBuiltinPath(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('\0') || trimmed.includes('\\')) return null;
  if (trimmed.startsWith('/') || /^[A-Za-z]:/.test(trimmed)) return null;
  const segments = trimmed.replace(/\/+$/, '').split('/');
  if (segments.length === 0) return null;
  if (segments.some((segment) => segment.length === 0 || segment === '.' || segment === '..')) {
    return null;
  }
  return segments.join('/');
}

function validatePackageRoot(rawRoot: string | undefined, id: string): { root?: string; diagnostic?: string } {
  const candidate = rawRoot ?? `plugins/${id}`;
  const normalized = normalizeRelativeBuiltinPath(candidate);
  if (!normalized) {
    return { diagnostic: `Package "${id}" has an invalid root "${candidate}": use a relative path inside ${BUILTIN_BASE_DIR}.` };
  }
  const segments = normalized.split('/');
  if (segments.length !== 2 || segments[0] !== 'plugins' || !isSafePackageRootSegment(segments[1])) {
    return {
      diagnostic: `Package "${id}" root "${candidate}" must be a direct directory under ${BUILTIN_BASE_DIR}/plugins/.`,
    };
  }
  return { root: normalized };
}

function validateSkillRoot(rawRoot: string, packageId: string): { root?: string; diagnostic?: string } {
  const normalized = normalizeRelativeBuiltinPath(rawRoot);
  if (!normalized) {
    return {
      diagnostic: `Package "${packageId}" has an invalid skill root "${rawRoot}": skill roots must be relative paths inside the package.`,
    };
  }
  return { root: normalized };
}

function validateIntegrationPath(rawPath: string, packageId: string, kind: string): { path?: string; diagnostic?: string } {
  const normalized = normalizeRelativeBuiltinPath(rawPath);
  if (!normalized) {
    return {
      diagnostic: `Package "${packageId}" ${kind} path "${rawPath}" must be a relative path inside the package.`,
    };
  }
  return { path: normalized };
}

function validateStandaloneRoot(rawRoot: string, id: string): { root?: string; diagnostic?: string } {
  const normalized = normalizeRelativeBuiltinPath(rawRoot);
  if (!normalized) {
    return {
      diagnostic: `Standalone skill root "${id}" has an invalid root "${rawRoot}": use a relative path inside ${BUILTIN_BASE_DIR}/skills/.`,
    };
  }
  if (normalized !== 'skills' && !normalized.startsWith('skills/')) {
    return {
      diagnostic: `Standalone skill root "${id}" root "${rawRoot}" must live under ${BUILTIN_BASE_DIR}/skills/.`,
    };
  }
  return { root: normalized };
}

export interface NormalizedBuiltinRegistrations {
  packages: NormalizedBuiltinPackage[];
  standalone: NormalizedStandaloneRoot[];
  diagnostics: BuiltinDiagnostic[];
}

export interface NormalizeBuiltinRegistrationOptions {
  registrations?: readonly BuiltinPackageRegistration[];
  standaloneRoots?: readonly BuiltinStandaloneSkillRootRegistration[];
}

export function normalizeBuiltinRegistrations(
  options: NormalizeBuiltinRegistrationOptions = {},
): NormalizedBuiltinRegistrations {
  const registrations = options.registrations ?? BUILTIN_PACKAGE_REGISTRATIONS;
  const standaloneRoots = options.standaloneRoots ?? BUILTIN_STANDALONE_ROOTS;
  const packages: NormalizedBuiltinPackage[] = [];
  const standalone: NormalizedStandaloneRoot[] = [];
  const diagnostics: BuiltinDiagnostic[] = [];
  const claimedIds = new Map<string, string>();

  for (const registration of registrations) {
    if (registration.kind !== 'package') {
      diagnostics.push({
        severity: 'error',
        code: 'invalid-package-root',
        subject: String(registration.id ?? 'unknown'),
        message: `Unsupported built-in registration kind "${String((registration as { kind?: unknown }).kind)}"; pack entry ignored.`,
      });
      continue;
    }
    const id = registration.id;
    if (typeof id !== 'string' || !BUILTIN_PACKAGE_ID_RE.test(id)) {
      diagnostics.push({
        severity: 'error',
        code: 'invalid-package-id',
        subject: String(id ?? 'unknown'),
        message: `Invalid package id "${String(id)}": use lowercase letters, digits and hyphens (2-64 characters).`,
      });
      continue;
    }
    const existing = claimedIds.get(id);
    if (existing) {
      diagnostics.push({
        severity: 'error',
        code: 'duplicate-package-id',
        subject: id,
        packageId: id,
        message: `Package id "${id}" is already registered by ${existing}; the duplicate registration was ignored.`,
      });
      continue;
    }

    const rootCheck = validatePackageRoot(registration.root, id);
    if (!rootCheck.root) {
      diagnostics.push({
        severity: 'error',
        code: 'invalid-package-root',
        subject: id,
        packageId: id,
        message: rootCheck.diagnostic!,
      });
      continue;
    }

    const skillRootInputs = registration.skillRoots && registration.skillRoots.length > 0
      ? registration.skillRoots
      : ['skills'];
    const skillRoots: string[] = [];
    let invalidSkillRoot: BuiltinDiagnostic | null = null;
    for (const rawRoot of skillRootInputs) {
      const check = validateSkillRoot(rawRoot, id);
      if (!check.root) {
        invalidSkillRoot = {
          severity: 'error',
          code: 'invalid-skill-root',
          subject: id,
          packageId: id,
          message: check.diagnostic!,
        };
        break;
      }
      if (!skillRoots.includes(check.root)) skillRoots.push(check.root);
    }
    if (invalidSkillRoot) {
      diagnostics.push(invalidSkillRoot);
      continue;
    }

    const workspacePlugins: string[] = [];
    for (const rawPath of registration.workspacePlugins ?? []) {
      const check = validateIntegrationPath(rawPath, id, 'WorkspacePlugin manifest');
      if (!check.path) {
        diagnostics.push({
          severity: 'error',
          code: 'integration-path-invalid',
          subject: id,
          packageId: id,
          message: check.diagnostic!,
        });
        continue;
      }
      workspacePlugins.push(check.path);
    }

    const apxManifests: string[] = [];
    for (const rawPath of registration.apxManifests ?? []) {
      const check = validateIntegrationPath(rawPath, id, 'APX manifest');
      if (!check.path) {
        diagnostics.push({
          severity: 'error',
          code: 'integration-path-invalid',
          subject: id,
          packageId: id,
          message: check.diagnostic!,
        });
        continue;
      }
      apxManifests.push(check.path);
    }

    const upstreamSource = registration.upstream?.source;
    const folderName = builtinPackageFolderNameFromRoot(rootCheck.root);
    claimedIds.set(id, `package directory ${BUILTIN_BASE_DIR}/${rootCheck.root}`);
    packages.push({
      kind: 'package',
      id,
      root: rootCheck.root,
      folderName,
      displayName: folderName,
      skillRoots,
      skillRootsDeclared: registration.skillRoots !== undefined,
      ...(registration.overrides ? { overrides: registration.overrides } : {}),
      workspacePlugins,
      apxManifests,
      ...(typeof upstreamSource === 'string' && upstreamSource.trim()
        ? { upstreamSource: upstreamSource.trim() }
        : {}),
      enabled: registration.enabled !== false,
    });
  }

  for (const registration of standaloneRoots) {
    const id = registration.id;
    if (typeof id !== 'string' || !BUILTIN_PACKAGE_ID_RE.test(id)) {
      diagnostics.push({
        severity: 'error',
        code: 'invalid-package-id',
        subject: String(id ?? 'unknown'),
        message: `Invalid standalone skill root id "${String(id)}": use lowercase letters, digits and hyphens (2-64 characters).`,
      });
      continue;
    }
    const existing = claimedIds.get(id);
    if (existing) {
      diagnostics.push({
        severity: 'error',
        code: 'duplicate-package-id',
        subject: id,
        message: `Registration id "${id}" is already registered by ${existing}; the duplicate standalone root was ignored.`,
      });
      continue;
    }
    const rootCheck = validateStandaloneRoot(registration.root, id);
    if (!rootCheck.root) {
      diagnostics.push({
        severity: 'error',
        code: 'invalid-skill-root',
        subject: id,
        message: rootCheck.diagnostic!,
      });
      continue;
    }
    claimedIds.set(id, `standalone skill root ${BUILTIN_BASE_DIR}/${rootCheck.root}`);
    standalone.push({
      kind: 'standalone-skills',
      id,
      root: rootCheck.root,
      enabled: registration.enabled !== false,
    });
  }

  return { packages, standalone, diagnostics };
}
