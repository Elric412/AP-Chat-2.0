/**
 * Skills imported from the repo's native discovery root (`.agents/skills/`).
 *
 * The instruction bodies are imported from the skill files themselves at build
 * time rather than copied in here, so `.agents/skills/<name>/SKILL.md` stays
 * the single source of truth for both the browser catalog and the server
 * loader. Companion files (references, scripts, examples) stay on disk and are
 * read on demand through `read_skill_file` / `/api/skills/:id/file`.
 */

import type { Skill, SkillCategory, SkillFileEntry, SkillResourceEntry } from '../types/skills';
import { SKILL_COMPOSITION_METADATA } from './skill-composition';
import { RAW_IMPORTED_SKILLS } from './imported-skills-assets';
import { stripSkillFrontmatter } from '../builtins/frontmatter';

export { stripSkillFrontmatter };

const EXECUTABLE_COMPANION_RE = /\.(py|sh|bash|m?js|ts)$/i;
const utf8Encoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;

function byteLength(text: string): number {
  return utf8Encoder ? utf8Encoder.encode(text).byteLength : text.length;
}

function getImportedSkillSource(dirName: string): string {
  const entries = RAW_IMPORTED_SKILLS[dirName] ?? {};
  for (const [relPath, content] of Object.entries(entries)) {
    if (relPath.toLowerCase() === 'skill.md') {
      return content;
    }
  }
  return '';
}

function collectCompanionAssets(dirName: string): {
  dir: string;
  files: SkillFileEntry[];
  resources: SkillResourceEntry[];
} {
  const entries = RAW_IMPORTED_SKILLS[dirName] ?? {};
  const files: SkillFileEntry[] = [];
  const resources: SkillResourceEntry[] = [];

  for (const [relPath, content] of Object.entries(entries)) {
    if (typeof content !== 'string') continue;
    if (!relPath || relPath.toLowerCase() === 'skill.md') continue;
    const bytes = byteLength(content);
    files.push({
      path: relPath,
      bytes,
      isText: true,
      isExecutable: EXECUTABLE_COMPANION_RE.test(relPath),
    });
    resources.push({
      path: relPath,
      bytes,
      content,
    });
  }

  files.sort((a, b) => a.path.localeCompare(b.path));
  resources.sort((a, b) => a.path.localeCompare(b.path));
  return {
    dir: `.agents/skills/${dirName}`,
    files,
    resources,
  };
}

function importedSkill(entry: {
  id: string;
  dirName: string;
  name: string;
  description: string;
  category: SkillCategory;
  tags: string[];
  icon: string;
}): Skill {
  const assets = collectCompanionAssets(entry.dirName);
  const source = getImportedSkillSource(entry.dirName);
  return {
    id: entry.id,
    name: entry.name,
    description: entry.description,
    instructions: stripSkillFrontmatter(source),
    category: entry.category,
    tags: entry.tags,
    icon: entry.icon,
    isBuiltin: true,
    enabled: true,
    createdAt: 0,
    updatedAt: 0,
    dir: assets.dir,
    files: assets.files,
    resources: assets.resources,
    composition: SKILL_COMPOSITION_METADATA[entry.id],
  };
}

export const IMPORTED_SKILLS: Skill[] = [
  importedSkill({
    id: 'skill-transition-craft',
    dirName: 'transition-craft',
    name: 'Transition Craft',
    description:
      'Premium, Apple-style UI motion: spring physics with velocity continuity, gesture-driven sheets, shared-element morphs, and tested enter/exit and micro-interaction recipes.',
    category: 'frontend',
    tags: ['animation', 'motion', 'spring', 'transition', 'gesture', 'micro-interaction', 'ui'],
    icon: 'transition-craft',
  }),
  importedSkill({
    id: 'skill-make-interfaces-feel-better',
    dirName: 'make-interfaces-feel-better',
    name: 'Make Interfaces Feel Better',
    description:
      'Interface polish from design system to pixel: tokens, anti-AI-slop rules, type scale, spacing, borders/shadows, component specs and interaction physics, plus UI critique.',
    category: 'design',
    tags: ['ui-polish', 'design-system', 'design-tokens', 'typography', 'spacing', 'ui-critique'],
    icon: 'interface-polish',
  }),
  importedSkill({
    id: 'skill-principle-foundational-thinking',
    dirName: 'principle-foundational-thinking',
    name: 'Foundational Thinking',
    description:
      'Apply before writing logic: choose core types and data structures first, sequence scaffold before features, and isolate shared state before concurrent actors touch it.',
    category: 'general',
    tags: ['architecture', 'data-structures', 'planning', 'refactor', 'concurrency'],
    icon: 'foundational-thinking',
  }),
  importedSkill({
    id: 'skill-security-best-practices',
    dirName: 'security-best-practices',
    name: 'Security Best Practices',
    description:
      'Language- and framework-specific security review and secure-by-default guidance for Python, JavaScript/TypeScript and Go, backed by reference files per stack.',
    category: 'security',
    tags: ['security-review', 'secure-coding', 'owasp', 'xss', 'csrf', 'injection', 'references'],
    icon: 'security-baseline',
  }),
  importedSkill({
    id: 'skill-systematic-debugging',
    dirName: 'systematic-debugging',
    name: 'Systematic Debugging',
    description:
      'Root cause before any fix: an Iron Law investigation process for bugs, failing tests and unexpected behavior, with tracing, defense-in-depth and waiting-test companions.',
    category: 'analysis',
    tags: ['debugging', 'root-cause', 'testing', 'investigation', 'regression', 'flaky'],
    icon: 'debugging-trace',
  }),
];
