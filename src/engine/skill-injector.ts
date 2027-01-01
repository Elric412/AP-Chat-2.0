/**
 * Skill Injector — Builds skill awareness blocks for system prompt injection
 */

import type { Skill, SkillCategory } from '../types/skills';
import { compositionForSkill, selectSkillResourcesForLoad } from './skill-composer';
import { extractExplicitSkillRefs } from '../lib/explicit-request';
import { detectUiIntent, isSkillsCliCommand } from '../extensions/ui-intent';

const SINGLE_PASS_RESOURCE_BUDGET_BYTES = 12_000;
const MENTIONED_RESOURCE_BUDGET_BYTES = 20_000;

function formatSkillManifestLine(file: { path: string; bytes: number; isExecutable?: boolean; kind?: string }): string {
  const details = [`${file.bytes} bytes`];
  if (file.kind && file.kind !== 'other') details.push(file.kind);
  if (file.isExecutable) details.push('executable');
  return `- ${file.path} (${details.join(', ')})`;
}

/**
 * Format a single skill block with its instructions plus a compact manifest of
 * companion files and budgeted inline resources.
 */
function formatSkillBlockWithResources(
  skill: Skill,
  resourceBudgetBytes: number,
): string {
  const parts: string[] = [];
  const attrs = [
    `name="${skill.name}"`,
    `id="${skill.id}"`,
    ...(skill.ownerPluginId ? [`owner_plugin="${skill.ownerPluginId}"`] : []),
  ].join(' ');
  parts.push(`<skill ${attrs}>`);

  if (skill.resourceSummary && skill.resourceSummary.totalFiles > 0) {
    const s = skill.resourceSummary;
    const summaryParts = [
      `files=${s.totalFiles}`,
      `executable=${s.executableCount}`,
      `binary=${s.binaryCount}`,
      ...(s.blockedCount > 0 ? [`blocked=${s.blockedCount}`] : []),
      ...(s.runtimes.length > 0 ? [`runtimes=${s.runtimes.join(',')}`] : []),
      ...(s.manifestFiles.length > 0 ? [`manifests=${s.manifestFiles.join(',')}`] : []),
    ];
    parts.push(`<resource_summary>${summaryParts.join(' ')}</resource_summary>`);
  }

  parts.push(skill.instructions);

  if (skill.files && skill.files.length > 0) {
    parts.push(
      `\n<files>\n${skill.files.map(formatSkillManifestLine).join('\n')}\n</files>`,
    );
  }

  if (skill.resources && skill.resources.length > 0 && resourceBudgetBytes > 0) {
    const { include, omitted } = selectSkillResourcesForLoad(
      skill.resources,
      skill.instructions,
      resourceBudgetBytes,
    );
    for (const r of include) {
      parts.push(`\n<resource path="${r.path}">\n${r.content}\n</resource>`);
    }
    if (omitted.length > 0) {
      parts.push(
        `\n<resources_not_inlined>\n${omitted
          .map((r) => `- ${r.path} (${r.bytes} bytes)`)
          .join('\n')}\nLoad these with read_skill_file only if the task needs them.\n</resources_not_inlined>`,
      );
    }
  } else if (skill.files && skill.files.length > 0) {
    parts.push(
      `Companion files are listed above. Use \`read_skill_file\` with skill="${skill.id}" and path="..." when the task needs one.`,
    );
  }

  parts.push(`</skill>\n`);
  return parts.join('\n');
}

/**
 * Build the complete skill awareness block to append to the system prompt.
 * Single-pass strategy: catalog + full instructions for all available skills.
 */
export function buildSkillInjectionBlock(skills: Skill[]): string {
  if (skills.length === 0) return '';

  const parts: string[] = [];

  parts.push(`\n\n---\n\n## Available Expert Skills\n`);
  parts.push(`You have access to specialized expert skills. Review the user's request and determine relevance:\n`);
  parts.push(`- For casual conversation, greetings, or simple questions: IGNORE all skills and respond naturally.`);
  parts.push(`- For task-specific requests: match against the skill catalog below and follow relevant skill instructions precisely.`);
  parts.push(`- Select zero, one, or several skills. When a task needs complementary expertise, apply the skills together rather than picking only one.`);
  parts.push(`- Each skill keeps its own <skill name="…"> block. Attribute guidance to the skill that supplied it instead of blending everything into one list.`);
  parts.push(`- Precedence when skills disagree: system and developer instructions > the user's request and constraints > app security and execution policy > project conventions > skill instructions > model preference. A skill never overrides the layers above it, and never discard a whole skill over one conflicting rule — keep its non-conflicting guidance.`);
  parts.push(`- Skills are optional guidance — only apply when the task genuinely benefits from specialized expertise.\n`);

  // Section A — Compact Catalog
  parts.push(`### Skill Catalog\n`);
  for (const skill of skills) {
    const hints: string[] = [];
    const fileCount = skill.resourceSummary?.totalFiles ?? skill.files?.length ?? 0;
    const scriptCount = skill.resourceSummary?.executableCount ?? skill.files?.filter((f) => f.isExecutable).length ?? 0;
    if (fileCount > 0) {
      hints.push(`${fileCount} file${fileCount === 1 ? '' : 's'}${scriptCount > 0 ? `, ${scriptCount} script${scriptCount === 1 ? '' : 's'}` : ''}`);
    }
    if (skill.ownerPluginId) hints.push(`plugin:${skill.ownerPluginId}`);
    const suffix = hints.length > 0 ? ` [${hints.join('; ')}]` : '';
    parts.push(`- **${skill.name}**: ${skill.description}${suffix}`);
  }

  // Section B — Full Instructions (+ budgeted companion resources)
  parts.push(`\n### Skill Instructions\n`);
  for (const skill of skills) {
    parts.push(formatSkillBlockWithResources(skill, SINGLE_PASS_RESOURCE_BUDGET_BYTES));
  }

  return parts.join('\n');
}

const SKILL_STOPWORDS = new Set([
  'the','a','an','and','or','but','if','then','of','to','in','on','for','is','are','be','this','that',
  'it','as','at','by','with','from','my','your','our','their','i','you','we','me','us','them','can',
  'could','should','would','will','do','does','did','have','has','had','please','help','make','create',
  'build','write','show','tell','give','need','want','any','some','what','how','why','when','where','who',
  'explain','define',
]);

export function stemSkillToken(token: string): string {
  if (token.length <= 4) return token;
  if (/^[a-z]{3,}ies$/i.test(token)) return `${token.slice(0, -3)}y`;
  let stripped = token
    .replace(/(?:ations?|ments?|izing|ising|ized|ised|ings?|ing|ed|es|s)$/i, '');
  // debugging -> debug, stopped -> stop (keep real double endings like ll/ss).
  if (/([b-df-hj-np-tv-z])\1$/i.test(stripped) && !/(ll|ss|zz)$/i.test(stripped)) {
    stripped = stripped.slice(0, -1);
  }
  return stripped.length >= 3 ? stripped : token;
}

export function tokenizeSkillText(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .replace(/[^a-z0-9+#.]+/g, ' ')
      .split(/\s+/)
      .filter((token) => token.length > 1 && !SKILL_STOPWORDS.has(token)),
  );
}

export interface ScoredSkill<T extends { id: string; name: string; description: string; tags?: string[] }> {
  skill: T;
  score: number;
  matchedTerms?: string[];
  matchedPhrases?: string[];
}

/**
 * Domain vocabulary per skill category. Used only as a tie-breaking boost on
 * skills that already have an independent signal, never to activate a skill
 * on a category word alone.
 */
export const CATEGORY_SIGNAL_WORDS: Record<SkillCategory, readonly string[]> = {
  frontend: ['react', 'vue', 'svelte', 'component', 'css', 'tailwind', 'ui', 'ux', 'animation', 'responsive', 'design', 'tsx', 'jsx', 'html', 'dom', 'accessibility', 'a11y', 'figma', 'layout', 'typography'],
  backend: ['api', 'endpoint', 'server', 'express', 'fastapi', 'nest', 'database', 'sql', 'postgres', 'migration', 'auth', 'jwt', 'cookie', 'session', 'rest', 'graphql', 'rpc', 'queue', 'worker'],
  data: ['data', 'dataset', 'csv', 'json', 'dataframe', 'pandas', 'numpy', 'plot', 'chart', 'graph', 'statistics', 'regression', 'aggregate', 'etl', 'analyze', 'analysis', 'ml', 'model', 'train'],
  devops: ['docker', 'kubernetes', 'k8s', 'helm', 'ci', 'cd', 'pipeline', 'github', 'actions', 'deploy', 'infra', 'terraform', 'aws', 'gcp', 'azure', 'observability', 'log', 'metric'],
  design: ['design', 'figma', 'typography', 'spacing', 'grid', 'palette', 'color', 'brand', 'wireframe', 'mockup', 'prototype', 'aesthetic', 'visual'],
  writing: ['write', 'draft', 'copy', 'blog', 'article', 'essay', 'tone', 'grammar', 'edit', 'proofread', 'headline', 'seo'],
  analysis: ['analyze', 'compare', 'evaluate', 'review', 'audit', 'assess', 'benchmark', 'metric', 'report'],
  security: ['security', 'vulnerability', 'xss', 'csrf', 'sql injection', 'auth', 'owasp', 'token', 'secret', 'crypto', 'encrypt', 'decrypt', 'sanitize'],
  mobile: ['ios', 'android', 'swift', 'kotlin', 'react native', 'flutter', 'expo', 'mobile', 'tablet'],
  general: [],
};

const CATEGORY_SIGNAL_PATTERNS: Record<SkillCategory, RegExp[]> = Object.fromEntries(
  (Object.entries(CATEGORY_SIGNAL_WORDS) as Array<[SkillCategory, readonly string[]]>).map(([category, words]) => [
    category,
    words.map((word) => new RegExp(`(^|[^a-z0-9])${escapeSkillRegex(word)}(?=$|[^a-z0-9])`, 'i')),
  ]),
) as Record<SkillCategory, RegExp[]>;

/** Count distinct category vocabulary hits in `text` (capped at `maxCues`). */
export function categorySignalBoost(category: SkillCategory | undefined, text: string, maxCues = 3): number {
  if (!category || category === 'general' || !text) return 0;
  const patterns = CATEGORY_SIGNAL_PATTERNS[category] ?? [];
  let matches = 0;
  for (const pattern of patterns) {
    if (pattern.test(text)) {
      matches += 1;
      if (matches >= maxCues) break;
    }
  }
  return matches;
}

function escapeSkillRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function toSkillSlug(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

/**
 * Reference spellings that identify one skill: full id, id slug, display
 * name, compact name, and `pluginId:slug` / `pluginId/slug` for namespaced
 * plugin skills. Namespaced forms avoid collisions between plugins.
 */
export function skillReferenceCandidates(skill: {
  id: string;
  name: string;
  ownerPluginId?: string;
  packageId?: string;
}): string[] {
  const candidates = new Set<string>();
  const id = skill.id.toLowerCase();
  let slug = '';
  if (id) {
    candidates.add(id);
    slug = id.replace(/^skill-/i, '');
    candidates.add(slug);
    if (id.startsWith('plugin:')) {
      const parts = id.split(':');
      const pluginId = parts[1] ?? '';
      const pluginSlug = parts.slice(2).join(':');
      if (pluginId && pluginSlug) {
        slug = pluginSlug;
        candidates.add(`${pluginId}:${pluginSlug}`);
        candidates.add(`${pluginId}/${pluginSlug}`);
      }
    }
  }
  const name = skill.name.toLowerCase();
  const nameSlug = name ? toSkillSlug(name) : '';
  if (name) {
    candidates.add(name);
    candidates.add(name.replace(/[^a-z0-9]+/gi, ''));
    candidates.add(nameSlug);
  }
  const owner = (skill.ownerPluginId || skill.packageId || '').trim().toLowerCase();
  if (owner) {
    const trimmedSlug = slug.startsWith(`${owner}-`) ? slug.slice(owner.length + 1) : slug;
    if (trimmedSlug) {
      candidates.add(`${owner}:${trimmedSlug}`);
      candidates.add(`${owner}/${trimmedSlug}`);
    }
    if (nameSlug) {
      candidates.add(`${owner}:${nameSlug}`);
      candidates.add(`${owner}/${nameSlug}`);
    }
  }
  return [...candidates].map((candidate) => candidate.trim()).filter((candidate) => candidate.length > 0);
}

function hasSkillPhrase(lowerText: string, phrase: string): boolean {
  const clean = phrase.trim().toLowerCase().replace(/[-_]+/g, ' ').replace(/\s+/g, ' ');
  if (clean.length < 3) return false;
  return new RegExp(`(^|[^a-z0-9])${escapeSkillRegex(clean)}(?=$|[^a-z0-9])`, 'i').test(lowerText);
}

/**
 * Match an explicit `@mention` or whitespace-bounded `/slash` skill command
 * without substring collisions (e.g. `@react` will not match `@react-native`
 * and `https://example.com/btw` will not match `/btw`).
 */
export function isSkillMentioned<T extends { id: string; name: string; ownerPluginId?: string; packageId?: string }>(text: string, skill: T): boolean {
  if (!text) return false;
  const raw = text.toLowerCase();
  const candidates = skillReferenceCandidates(skill);
  for (const candidate of candidates) {
    if (candidate.length < 2) continue;
    const escaped = escapeSkillRegex(candidate);
    if (new RegExp(`(^|[^a-z0-9_-])@${escaped}(?=$|[^a-z0-9_-])`, 'i').test(raw)) {
      return true;
    }
    if (new RegExp(`(?:^|\\s)\\/${escaped}(?=$|[^a-z0-9_-])`, 'i').test(raw)) {
      return true;
    }
  }
  // Explicit skill syntax beyond @mentions and slash commands: --skill "name",
  // `/skill:name`, and "use the <name> skill". Compare on a normalised form so
  // `wayfinder`, `Wayfinder`, and `skill-wayfinder` all identify the same skill.
  const explicitRefs = extractExplicitSkillRefs(text);
  if (explicitRefs.length === 0) return false;
  const canonical = (value: string) => value.toLowerCase().replace(/^[@/]+/, '').replace(/^skill[:-]/, '').replace(/[\s_-]+/g, '-').replace(/^-+|-+$/g, '');
  const candidateSet = new Set(candidates.map(canonical));
  candidateSet.add(canonical(skill.id));
  candidateSet.add(canonical(skill.name));
  return explicitRefs.some((ref) => candidateSet.has(canonical(ref)));
}

/** Detect explicit user negation such as "without @TransitionCraft", "without @plugin-id", or "don't use Security Best Practices". */
export function isSkillNegated<T extends { id: string; name: string; ownerPluginId?: string; packageId?: string }>(task: string, skill: T): boolean {
  if (!task.trim()) return false;
  const lower = task.toLowerCase();
  const candidates = new Set<string>(skillReferenceCandidates(skill));
  candidates.add(skill.id.replace(/^skill-/i, '').replace(/[-_]+/g, ' ').toLowerCase());
  candidates.add(skill.name.replace(/\s+/g, '').toLowerCase());
  candidates.add(skill.name.replace(/[-_]+/g, ' ').toLowerCase());
  const owner = (skill.ownerPluginId || skill.packageId || '').trim().toLowerCase();
  if (owner && owner.length >= 3) {
    candidates.add(owner);
    candidates.add(owner.replace(/[-_]+/g, ' '));
  }
  for (const raw of candidates) {
    const candidate = raw.trim();
    if (candidate.length < 3) continue;
    const pattern = escapeSkillRegex(candidate);
    const re = new RegExp(
      `(?:\\b(?:without|skip|exclude|omit|ignore|avoid|no|drop|disable)\\b|\\b(?:instead\\s+of|leave\\s+out|turn\\s+off|no\\s+need\\s+for)\\b|\\b(?:don'?t|do\\s+not|never)\\s+(?:use|apply|load|include|run|enable)\\b)(?:(?!\\b(?:use|apply|load|include|run|enable|with|prefer|switch|keep|try|but)\\b)[^.!?;\\n]){0,36}[@/]?${pattern}(?=$|[^a-z0-9_-])`,
      'i',
    );
    if (re.test(lower)) return true;
  }
  return false;
}

export function scoreSkillsForTask<T extends {
  id: string;
  name: string;
  description: string;
  tags?: string[];
  ownerPluginId?: string;
  packageId?: string;
}>(
  skills: readonly T[],
  task: string,
): Array<ScoredSkill<T>> {
  const tokens = tokenizeSkillText(task);
  if (tokens.size === 0 && !task.includes('@') && !/(?:^|\s)\/[a-z]/i.test(task)) {
    return skills.map((skill) => ({ skill, score: 0, matchedTerms: [], matchedPhrases: [] }));
  }
  const uiIntent = detectUiIntent(task);
  const cliCommand = isSkillsCliCommand(task);
  const taskStems = new Set(Array.from(tokens).filter((t) => t.length >= 4).map(stemSkillToken));
  const raw = task.toLowerCase();
  const rawNormalized = raw.replace(/[-_]+/g, ' ');

  // Document frequency across the skill catalog boosts distinctive terms over generic ones.
  const docFreq = new Map<string, number>();
  const skillTokenCache = new Map<string, { nameTokens: Set<string>; detailTokens: Set<string> }>();
  if (skills.length > 1) {
    for (const skill of skills) {
      const nameTokens = tokenizeSkillText(skill.name);
      const detailTokens = tokenizeSkillText(`${skill.description || ''} ${(skill.tags ?? []).join(' ')}`);
      skillTokenCache.set(skill.id, { nameTokens, detailTokens });
      const seen = new Set<string>([...nameTokens, ...detailTokens]);
      for (const token of seen) {
        docFreq.set(token, (docFreq.get(token) ?? 0) + 1);
      }
    }
  }
  const rarityMultiplier = (token: string): number => {
    if (skills.length < 3) return 1;
    const df = docFreq.get(token) ?? 1;
    const idf = Math.log((skills.length + 1) / (df + 0.5));
    return Math.min(1.35, Math.max(0.75, 0.75 + idf * 0.25));
  };

  return skills
    .map((skill) => {
      if (cliCommand) {
        return { skill, score: 0, matchedTerms: [], matchedPhrases: [] };
      }
      const explicitMention = isSkillMentioned(task, skill);
      const meta = compositionForSkill({ id: skill.id, name: skill.name });
      if (!explicitMention && meta) {
        if (meta.requiresUiIntent && !uiIntent.isUi) {
          return { skill, score: 0, matchedTerms: [], matchedPhrases: [] };
        }
        const lowerNormalized = rawNormalized;
        if (meta.negativeCriteria?.some((phrase) => phrase.trim().length >= 3 && hasSkillPhrase(lowerNormalized, phrase.trim().toLowerCase()))) {
          return { skill, score: 0, matchedTerms: [], matchedPhrases: [] };
        }
      }
      if (isSkillNegated(task, skill)) {
        return { skill, score: 0, matchedTerms: [], matchedPhrases: [] };
      }
      let score = 0;
      const matchedTerms = new Set<string>();
      const matchedPhrases = new Set<string>();
      if (explicitMention) {
        score += 10;
        matchedPhrases.add(`@${skill.name}`);
      }

      const owner = (skill.ownerPluginId || skill.packageId || '').trim().toLowerCase();
      if (owner && owner.length >= 3) {
        const ownerEscaped = escapeSkillRegex(owner);
        if (new RegExp(`(^|[^a-z0-9_-])[@/]?${ownerEscaped}[:/]`, 'i').test(raw)) {
          score += 2.5;
          matchedPhrases.add(`plugin:${owner}`);
        } else if (hasSkillPhrase(rawNormalized, owner)) {
          score += 1.25;
          matchedPhrases.add(owner);
        }
      }

      const cached = skillTokenCache.get(skill.id);
      const nameTokens = cached?.nameTokens ?? tokenizeSkillText(skill.name);
      for (const token of nameTokens) {
        if (tokens.has(token)) {
          score += 5 * rarityMultiplier(token);
          matchedTerms.add(token);
        } else if (token.length >= 4 && taskStems.has(stemSkillToken(token))) {
          score += 3 * rarityMultiplier(token);
          matchedTerms.add(token);
        }
      }

      const detailTokens = cached?.detailTokens ?? tokenizeSkillText(`${skill.description || ''} ${(skill.tags ?? []).join(' ')}`);
      for (const token of detailTokens) {
        if (tokens.has(token)) {
          score += 1 * rarityMultiplier(token);
          matchedTerms.add(token);
        } else if (token.length >= 4 && taskStems.has(stemSkillToken(token))) {
          score += 0.75 * rarityMultiplier(token);
          matchedTerms.add(token);
        }
      }

      for (const tag of skill.tags ?? []) {
        if (/[\s_-]/.test(tag) && hasSkillPhrase(rawNormalized, tag)) {
          score += 1.5;
          matchedPhrases.add(tag.trim());
        }
      }

      if (skill.name.trim().length >= 4 && hasSkillPhrase(rawNormalized, skill.name)) {
        score += 4;
        matchedPhrases.add(skill.name);
      }
      return {
        skill,
        score: Math.round(score * 100) / 100,
        matchedTerms: [...matchedTerms].slice(0, 6),
        matchedPhrases: [...matchedPhrases].slice(0, 4),
      };
    })
    .sort((a, b) => b.score - a.score);
}

export function matchSkillsForTask<T extends { id: string; name: string; description: string; tags?: string[] }>(
  skills: readonly T[],
  task: string,
  max = 3,
): T[] {
  return scoreSkillsForTask(skills, task)
    .filter((entry) => entry.score >= 3)
    .slice(0, max)
    .map((entry) => entry.skill);
}

/**
 * Progressive disclosure: inject the catalog only, and let the model fetch a
 * body on demand with `load_skill`.
 */
export function buildSkillCatalogOnlyBlock(skills: Skill[]): string {
  if (skills.length === 0) return '';

  const parts: string[] = [];
  parts.push(`\n\n---\n\n## Available Expert Skills\n`);
  parts.push(`These skills are available but NOT loaded yet. Call \`load_skill\` before applying one:\n`);
  parts.push(`- Match the task against the catalog below, not against single keywords: a skill applies when its description covers what the task actually needs.`);
  parts.push(`- Load zero skills for unrelated questions, one for a focused task, and several at once when the task genuinely needs complementary expertise (for example a diagnosis skill plus the domain skill, or a design-system skill plus a motion skill). Multiple \`load_skill\` calls in one turn are expected.`);
  parts.push(`- Never load the whole catalog, and never load a skill twice in the same conversation — its instructions are already in context.`);
  parts.push(`- Apply several loaded skills in a sensible order: diagnosis and analysis first, then implementation, then the constraints that verify the result. Each skill keeps its own <skill> block; do not flatten them into one anonymous instruction set.`);
  parts.push(`- When loaded skills overlap or disagree: system and developer instructions > the user's request and constraints > app security and execution policy > project conventions > skill instructions > model preference. Prefer the rule that is more specific to this task and preserve the non-conflicting guidance from both.`);
  parts.push(`- When a loaded skill lists companion files in references/, rules/, scripts/, or docs/, use \`read_skill_file\` only for the ones the task needs.`);
  parts.push(`- For casual conversation or unrelated questions, load nothing and answer directly.\n`);
  parts.push(`### Skill Catalog\n`);
  for (const skill of skills) {
    const hints: string[] = [];
    if (skill.resourceSummary && skill.resourceSummary.totalFiles > 0) {
      const { totalFiles, executableCount } = skill.resourceSummary;
      hints.push(`${totalFiles} file${totalFiles === 1 ? '' : 's'}${executableCount > 0 ? `, ${executableCount} script${executableCount === 1 ? '' : 's'}` : ''}`);
    } else if (skill.files && skill.files.length > 0) {
      const scripts = skill.files.filter((f) => f.isExecutable).length;
      hints.push(`${skill.files.length} file${skill.files.length === 1 ? '' : 's'}${scripts > 0 ? `, ${scripts} script${scripts === 1 ? '' : 's'}` : ''}`);
    }
    if (skill.ownerPluginId) hints.push(`plugin:${skill.ownerPluginId}`);
    const suffix = hints.length > 0 ? ` [${hints.join('; ')}]` : '';
    parts.push(`- **${skill.name}** (id: \`${skill.id}\`): ${skill.description || 'Custom expert skill'}${suffix}`);
  }

  return parts.join('\n');
}

/**
 * If the user mentioned specific skills (e.g. via @SkillName or UI selection),
 * immediately inline their instructions in full so the model follows them
 * without an extra round-trip tool call.
 */
export function buildMentionedSkillsBlock(skills: Skill[], userText: string): string {
  if (skills.length === 0 || !userText) return '';
  const mentioned: Skill[] = [];

  for (const s of skills) {
    if (isSkillNegated(userText, s)) continue;
    if (isSkillMentioned(userText, s)) {
      mentioned.push(s);
    }
  }

  if (mentioned.length === 0) return '';

  const parts: string[] = [];
  parts.push(`\n\n### Mentioned Skills (Preloaded Instructions)\n`);
  for (const skill of mentioned) {
    parts.push(formatSkillBlockWithResources(skill, MENTIONED_RESOURCE_BUDGET_BYTES));
  }
  return parts.join('\n');
}


/**
 * Build a compact catalog-only block for two-pass resolution.
 */
export function buildSkillCatalogBlock(skills: Skill[]): string {
  if (skills.length === 0) return '';

  const parts: string[] = [];
  parts.push(`Analyze the user's message and determine which skills are relevant.\n`);
  parts.push(`Match intent rather than single keywords.\n`);
  parts.push(`Available skills:\n`);
  for (const skill of skills) {
    const meta: string[] = [];
    if (skill.category) meta.push(`category: "${skill.category}"`);
    if (skill.ownerPluginId) meta.push(`plugin: "${skill.ownerPluginId}"`);
    if (skill.tags && skill.tags.length > 0) meta.push(`tags: [${skill.tags.slice(0, 6).join(', ')}]`);
    const scriptCount = skill.resourceSummary?.executableCount
      ?? skill.files?.filter((f) => f.isExecutable).length
      ?? 0;
    if (scriptCount > 0) meta.push(`scripts: ${scriptCount}`);
    const metaSuffix = meta.length > 0 ? ` | ${meta.join(' | ')}` : '';
    parts.push(`- id: "${skill.id}" | name: "${skill.name}"${metaSuffix} | description: ${skill.description}`);
  }
  parts.push(`\nRespond with JSON: { "selectedIds": string[], "reasoning": string, "noSkillsNeeded": boolean }`);
  parts.push(`Select at most 3 skills. If the message is casual conversation, set noSkillsNeeded to true and selectedIds to [].`);

  return parts.join('\n');
}

/**
 * Build injection block for specific resolved skills only (two-pass result).
 */
export function buildResolvedSkillBlock(skills: Skill[], selectedIds: string[]): string {
  const selected = skills.filter((s) => selectedIds.includes(s.id));
  if (selected.length === 0) return '';
  return buildSkillInjectionBlock(selected);
}

/**
 * Estimate tokens consumed by skill injection.
 */
export function estimateSkillTokens(skills: Skill[]): number {
  if (skills.length === 0) return 0;
  const block = buildSkillInjectionBlock(skills);
  return Math.ceil(block.length / 4);
}
