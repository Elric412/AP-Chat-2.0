/**
 * Static loader for AP-Chat's 18 Base Skill studio SVG logo assets.
 *
 * Each logo lives as an independent, editable SVG file under
 * `src/assets/skill-logos/<slug>.svg` (64x64 viewBox, self-contained hex colors,
 * zero filters/rasters/external refs).
 *
 * Plugin-provided skills are intentionally excluded from this registry.
 */

import frontendDesignSvg from '../../assets/skill-logos/frontend-design.svg?raw';
import backendDeveloperSvg from '../../assets/skill-logos/backend-developer.svg?raw';
import typescriptProSvg from '../../assets/skill-logos/typescript-pro.svg?raw';
import technicalWriterSvg from '../../assets/skill-logos/technical-writer.svg?raw';
import dataAnalystSvg from '../../assets/skill-logos/data-analyst.svg?raw';
import securityAuditorSvg from '../../assets/skill-logos/security-auditor.svg?raw';
import devopsEngineerSvg from '../../assets/skill-logos/devops-engineer.svg?raw';
import uxDesignerSvg from '../../assets/skill-logos/ux-designer.svg?raw';
import docxSvg from '../../assets/skill-logos/docx.svg?raw';
import multiSourceResearchSvg from '../../assets/skill-logos/multi-source-research.svg?raw';
import transitionCraftSvg from '../../assets/skill-logos/transition-craft.svg?raw';
import makeInterfacesFeelBetterSvg from '../../assets/skill-logos/make-interfaces-feel-better.svg?raw';
import principleFoundationalThinkingSvg from '../../assets/skill-logos/principle-foundational-thinking.svg?raw';
import securityBestPracticesSvg from '../../assets/skill-logos/security-best-practices.svg?raw';
import systematicDebuggingSvg from '../../assets/skill-logos/systematic-debugging.svg?raw';
import anatomySvg from '../../assets/skill-logos/anatomy.svg?raw';
import bookToSkillSvg from '../../assets/skill-logos/book-to-skill.svg?raw';
import jSpaceSvg from '../../assets/skill-logos/j-space.svg?raw';

export const BASE_SKILL_LOGO_SVGS = {
  'frontend-design': frontendDesignSvg,
  'backend-developer': backendDeveloperSvg,
  'typescript-pro': typescriptProSvg,
  'technical-writer': technicalWriterSvg,
  'data-analyst': dataAnalystSvg,
  'security-auditor': securityAuditorSvg,
  'devops-engineer': devopsEngineerSvg,
  'ux-designer': uxDesignerSvg,
  docx: docxSvg,
  'multi-source-research': multiSourceResearchSvg,
  'transition-craft': transitionCraftSvg,
  'make-interfaces-feel-better': makeInterfacesFeelBetterSvg,
  'principle-foundational-thinking': principleFoundationalThinkingSvg,
  'security-best-practices': securityBestPracticesSvg,
  'systematic-debugging': systematicDebuggingSvg,
  anatomy: anatomySvg,
  'book-to-skill': bookToSkillSvg,
  'j-space': jSpaceSvg,
} as const;

export type BaseSkillLogoKey = keyof typeof BASE_SKILL_LOGO_SVGS;

export const BASE_SKILL_LOGO_KEYS: readonly BaseSkillLogoKey[] = Object.keys(
  BASE_SKILL_LOGO_SVGS,
) as BaseSkillLogoKey[];

export interface ParsedSvgAsset {
  viewBox: string;
  innerMarkup: string;
}

const parsedCache = new Map<BaseSkillLogoKey, ParsedSvgAsset>();

/**
 * Extract viewBox and inner SVG markup from a raw standalone SVG file so
 * `<SkillIcon>` can render it inline with deterministic scoping.
 */
export function parseBaseSkillLogo(key: BaseSkillLogoKey): ParsedSvgAsset {
  const cached = parsedCache.get(key);
  if (cached) return cached;

  const raw = BASE_SKILL_LOGO_SVGS[key];
  const openIdx = raw.indexOf('<svg');
  const openEnd = openIdx >= 0 ? raw.indexOf('>', openIdx) : -1;
  const closeIdx = raw.lastIndexOf('</svg>');

  if (openIdx < 0 || openEnd < 0 || closeIdx <= openEnd) {
    const fallback = { viewBox: '0 0 64 64', innerMarkup: '' };
    parsedCache.set(key, fallback);
    return fallback;
  }

  const openTag = raw.slice(openIdx, openEnd + 1);
  const viewBoxMatch = openTag.match(/viewBox="([^"]+)"/i);
  const viewBox = viewBoxMatch?.[1] ?? '0 0 64 64';
  const innerMarkup = raw
    .slice(openEnd + 1, closeIdx)
    .replace(/<title>[\s\S]*?<\/title>\s*/i, '')
    .trim();

  const result = { viewBox, innerMarkup };
  parsedCache.set(key, result);
  return result;
}

/**
 * Scope SVG `<defs>` IDs (gradients, clip paths, masks) with a per-instance
 * suffix so rendering multiple copies of the same Base Skill logo inline on
 * one page never produces colliding `url(#...)` references.
 */
export function scopeSvgMarkupIds(innerMarkup: string, scopeId: string): string {
  const ids = new Set<string>();
  const idRe = /\bid="([^"]+)"/g;
  let match: RegExpExecArray | null;
  while ((match = idRe.exec(innerMarkup)) !== null) {
    if (match[1]) ids.add(match[1]);
  }
  if (ids.size === 0) return innerMarkup;

  const cleanScope = scopeId.replace(/[^a-zA-Z0-9_-]/g, '');
  let scoped = innerMarkup;
  for (const id of ids) {
    const replacement = `${id}-${cleanScope}`;
    scoped = scoped
      .replaceAll(`id="${id}"`, `id="${replacement}"`)
      .replaceAll(`url(#${id})`, `url(#${replacement})`)
      .replaceAll(`href="#${id}"`, `href="#${replacement}"`);
  }
  return scoped;
}

/**
 * Return the full standalone SVG string for consumers that inject SVG markup
 * directly (e.g. `IntegrationLogo` in `@mention` menus and installed rows).
 */
export function getBaseSkillLogoSvgString(key: BaseSkillLogoKey, scopeId?: string): string {
  const raw = BASE_SKILL_LOGO_SVGS[key].trim();
  if (!scopeId) return raw;
  const parsed = parseBaseSkillLogo(key);
  const scoped = scopeSvgMarkupIds(parsed.innerMarkup, scopeId);
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${parsed.viewBox}" width="64" height="64" fill="none" aria-hidden="true">${scoped}</svg>`;
}
