/**
 * Composition metadata for skills whose applicability, ordering or overlaps
 * are worth stating explicitly.
 *
 * This is an overlay, not a second registry: the skills themselves are still
 * discovered from `.agents/skills/<name>/SKILL.md`, and a skill that is not
 * listed here composes from its name, description and tags exactly as before.
 * Every entry below was written from the skill's actual contents.
 */

import type { SkillCompositionMeta } from '../types/skills';

export const SKILL_COMPOSITION_METADATA: Readonly<Record<string, SkillCompositionMeta>> = {
  'skill-transition-craft': {
    taskCategories: ['ui-motion', 'frontend'],
    requiresUiIntent: true,
    aliases: ['transition craft', 'transition-craft', 'motion craft'],
    negativeCriteria: [
      'scientific research', 'brain-computer interfaces', 'literature review',
      'backend-only', 'database migration', 'factual explanation', 'creative writing',
    ],
    activation: [
      'animate', 'animation', 'transition', 'spring', 'motion', 'gesture',
      'drag', 'sheet', 'modal', 'popover', 'toast', 'micro-interaction',
      'janky', 'buttery', 'feels fluid', 'feels premium', 'easing',
    ],
    phase: 'implementation',
    relatedSkills: ['skill-make-interfaces-feel-better', 'skill-frontend-design'],
    overlaps: ['skill-make-interfaces-feel-better', 'skill-frontend-design'],
    compositionHints: [
      'Motion is layered on the existing interface: the component, states and layout come first.',
      'The motion brief (trigger, purpose, frequency, distance, duration, curve) is written before code.',
      'Interruptible transitions and velocity-preserving springs override decorative, non-interruptible keyframe choreography.',
    ],
    resolutions: [
      {
        withSkillId: 'skill-frontend-design',
        topic: 'Whether motion is mandatory',
        resolution:
          'transition-craft wins on interaction motion: gate loudness by frequency, never animate keyboard-initiated or hundred-times-a-day actions, and provide a reduced-motion path. frontend-design still owns the visual concept and any one-shot ceremonial motion.',
      },
      {
        withSkillId: 'skill-make-interfaces-feel-better',
        topic: 'Motion values',
        resolution:
          'Use transition-craft for springs, gestures and drag physics; use the designer rulebook values in make-interfaces-feel-better for type, spacing, radii, shadows and component specs. Where both give a duration, hold one value for the project.',
      },
    ],
  },

  'skill-make-interfaces-feel-better': {
    taskCategories: ['ui-design-system', 'design-review', 'frontend'],
    requiresUiIntent: true,
    aliases: ['make interfaces feel better', 'interface polish', 'ui polish', 'design rulebook'],
    // Not for unrelated scientific research, educational explanations or
    // backend-only tasks: "interfaces" in a scientific request is not a UI task.
    negativeCriteria: [
      'scientific research', 'brain-computer interfaces', 'neuroscience', 'biomedical',
      'literature review', 'systematic review', 'research evidence', 'factual explanation',
      'explain why', 'backend-only', 'database migration', 'api endpoint', 'creative writing',
    ],
    activation: [
      'ui polish', 'make it look designed', 'too generic', 'looks ai-generated',
      'clean up this ui', 'design system', 'design tokens', 'border radius',
      'box shadow', 'typography', 'spacing', 'usability', 'critique this design',
      'redesign', 'restyle',
    ],
    phase: 'implementation',
    relatedSkills: ['skill-transition-craft', 'skill-frontend-design', 'skill-ux-designer'],
    overlaps: ['skill-transition-craft', 'skill-frontend-design'],
    compositionHints: [
      'Establishes the system first (tokens, type scale, colour ramp, 4px spacing, radii, borders, shadows), then the details.',
      'The di-* rulebook files are strongly opinionated defaults with ranges: one value per project, and a token that already exists in the design is kept.',
      'Motion guidance in this skill is about interaction physics; transition-craft has the deeper spring engine and gesture recipes.',
    ],
    resolutions: [
      {
        withSkillId: 'skill-frontend-design',
        topic: 'Aesthetic direction',
        resolution:
          'frontend-design picks the visual concept (bold maximalism or refined minimalism); make-interfaces-feel-better supplies exact component values and anti-slop rules inside that concept. It never replaces the chosen direction with its own.',
      },
    ],
  },

  'skill-principle-foundational-thinking': {
    taskCategories: ['architecture', 'planning', 'refactor'],
    activation: [
      'data model', 'data structure', 'architecture', 'refactor', 'design the types',
      'where do i start', 'plan the implementation', 'concurrency',
      'shared state', 'scaffold',
    ],
    phase: 'analysis',
    precedes: ['skill-systematic-debugging', 'skill-make-interfaces-feel-better'],
    relatedSkills: ['skill-systematic-debugging', 'skill-security-best-practices'],
    // The skill declares `disable-model-invocation: true`: it is a planning
    // discipline applied to non-trivial work, not a chat reply style.
    autoSelect: 'agent',
    compositionHints: [
      'Data structures first: choose the core types before writing logic, because a late data-shape change is a rewrite.',
      'Subtract dead weight before scaffolding, and sequence setup before features and tests before fixes.',
      'At code level it argues for simplicity: structural DRY, not premature abstractions.',
    ],
  },

  'skill-security-best-practices': {
    taskCategories: ['security-review', 'secure-coding'],
    activation: [
      'security review', 'security best practices', 'secure by default',
      'vulnerability', 'owasp', 'xss', 'csrf', 'injection', 'authentication',
      'authorization', 'secrets', 'sanitize',
    ],
    phase: 'verification',
    relatedSkills: ['skill-security-auditor', 'skill-systematic-debugging'],
    overlaps: ['skill-security-auditor'],
    compositionHints: [
      'Identify the languages and frameworks in scope first, then load only the matching references/<language>-<framework>-<stack>-security.md files.',
      'It constrains implementation and verification rather than replacing the feature work.',
      'It applies only when security guidance or a security review is actually requested; general code review and debugging are out of scope for it.',
    ],
    resolutions: [
      {
        withSkillId: 'skill-security-auditor',
        topic: 'Security review scope',
        resolution:
          'security-best-practices contributes language/framework-specific reference guidance; security-auditor contributes the general audit checklist. Apply both, and where they name different controls keep the union — they are complementary, not contradictory.',
      },
      {
        withSkillId: 'skill-systematic-debugging',
        topic: 'Fixing a security defect',
        resolution:
          'systematic-debugging owns the investigation order (root cause before fix); security-best-practices owns what a correct fix must satisfy and how it is verified.',
      },
    ],
  },

  'skill-systematic-debugging': {
    taskCategories: ['debugging', 'root-cause'],
    activation: [
      'bug', 'broken', 'failing', 'fails', 'failure', 'error', 'exception',
      'unexpected behavior', 'flaky', 'regression', 'not working', 'crash',
      'test failure', 'stack trace', 'debug',
    ],
    phase: 'analysis',
    precedes: ['skill-security-best-practices', 'skill-make-interfaces-feel-better'],
    relatedSkills: ['skill-principle-foundational-thinking', 'skill-security-best-practices'],
    compositionHints: [
      'The Iron Law holds inside any combination: no fix without a root-cause investigation first, and a symptom fix is a failure.',
      'Its companion files carry the depth: root-cause-tracing, defense-in-depth, condition-based-waiting, and the find-polluter.sh script.',
      'When another skill asks for a change to fix a defect, this skill still owns diagnosing it first.',
    ],
  },

  'skill-typescript-pro': {
    taskCategories: ['typescript', 'coding', 'backend', 'frontend'],
    activation: [
      'typescript', '.ts', '.tsx', 'tsconfig', 'zod', 'type error', 'type safety',
      'generics', 'interface', 'server action', 'api route', 'react hook', 'next.js',
    ],
    phase: 'implementation',
    relatedSkills: ['skill-backend-patterns', 'skill-systematic-debugging', 'skill-anti-slop-for-coding'],
    compositionHints: [
      'Prefer strict discriminated unions, validated boundary schemas, and explicit return types on public contracts.',
      'Pair with systematic-debugging when fixing failing type checks or runtime type mismatches.',
    ],
  },

  'skill-backend-patterns': {
    taskCategories: ['backend', 'api', 'architecture'],
    activation: [
      'backend', 'api route', 'rest api', 'middleware', 'authentication',
      'authorization', 'caching layer', 'rate limit', 'express', 'fastify',
      'server architecture', 'endpoint',
    ],
    phase: 'implementation',
    relatedSkills: ['skill-typescript-pro', 'skill-security-best-practices', 'skill-codebase-design'],
    compositionHints: [
      'Keep route handlers thin, validate untrusted inputs at the boundary, and enforce authorization in server handlers.',
      'Combine with security-best-practices for auth, session, and query-safety invariants.',
    ],
  },

  'skill-frontend-design': {
    taskCategories: ['frontend', 'ui-design-system'],
    requiresUiIntent: true,
    aliases: ['frontend design', 'front-end design', 'visual direction'],
    negativeCriteria: [
      'scientific research', 'brain-computer interfaces', 'literature review',
      'factual explanation', 'backend-only', 'database schema', 'creative writing',
    ],
    activation: [
      'landing page', 'dashboard', 'web app', 'frontend', 'front-end',
      'website', 'web site', 'web page', 'single html', 'html file',
      'ui layout', 'visual design', 'redesign', 'restyle', 'hero section',
      'typography', 'color palette', 'interface',
    ],
    phase: 'implementation',
    relatedSkills: ['skill-make-interfaces-feel-better', 'skill-transition-craft', 'skill-animating-icons'],
    overlaps: ['skill-make-interfaces-feel-better', 'skill-transition-craft'],
    compositionHints: [
      'Choose one intentional visual direction before writing markup or styles.',
      'Pair with make-interfaces-feel-better for spacing/radius/contrast specs and transition-craft for motion.',
    ],
  },

  'skill-codebase-design': {
    taskCategories: ['architecture', 'refactor'],
    activation: [
      'module interface', 'deep module', 'seam', 'testable', 'refactor architecture',
      'decouple', 'boundary', 'codebase design', 'ai-navigable',
    ],
    phase: 'analysis',
    autoSelect: 'agent',
    precedes: ['skill-typescript-pro', 'skill-backend-patterns'],
    relatedSkills: ['skill-principle-foundational-thinking'],
    compositionHints: [
      'Favor deep modules with small, crisp public interfaces and hidden internal complexity.',
      'Identify the real seam and caller contract before introducing new files or layers.',
    ],
  },

  'skill-best-practices': {
    taskCategories: ['code-quality', 'security-review'],
    activation: [
      'best practices', 'modernize code', 'compatibility', 'code quality review',
      'check for vulnerabilities', 'hardening',
    ],
    phase: 'verification',
    relatedSkills: ['skill-security-best-practices', 'skill-anti-slop-for-coding'],
    compositionHints: [
      'Apply modern security, compatibility, and maintainability checks without speculative rewrites.',
    ],
  },

  'skill-debug-like-expert': {
    taskCategories: ['debugging', 'root-cause'],
    activation: [
      'deep debug', 'intermittent', 'heisenbug', 'race condition', 'memory leak',
      'root cause analysis', 'hypothesis', 'hard bug', 'still failing',
    ],
    phase: 'analysis',
    autoSelect: 'agent',
    relatedSkills: ['skill-systematic-debugging'],
    overlaps: ['skill-systematic-debugging'],
    compositionHints: [
      'Use hypothesis-driven experiments and falsifiable checks before editing code.',
    ],
  },

  'skill-anti-slop-for-coding': {
    taskCategories: ['code-quality', 'linting'],
    activation: [
      'anti-slop', 'oxlint', 'lint plugin', 'low-signal', 'code hygiene',
      'slop', 'comment hygiene',
    ],
    phase: 'verification',
    autoSelect: 'agent',
    relatedSkills: ['skill-typescript-pro', 'skill-best-practices'],
    compositionHints: [
      'Keep changes grounded in executed evidence; avoid speculative abstractions and redundant comments.',
    ],
  },

  'skill-context-engineering': {
    taskCategories: ['architecture', 'agent-harness'],
    activation: [
      'context engineering', 'system prompt', 'rules file', 'working context',
      'memory injection', 'context bloat', 'token budget', 'retrieval context',
    ],
    phase: 'analysis',
    autoSelect: 'agent',
    relatedSkills: ['skill-codebase-design', 'skill-source-driven-development'],
    compositionHints: [
      'Curate the minimum high-signal context at the execution boundary instead of appending prose instructions.',
    ],
  },

  'skill-source-driven-development': {
    taskCategories: ['research', 'implementation'],
    activation: [
      'official docs', 'rfc', 'openapi', 'graphql spec', 'api spec',
      'new library', 'major version upgrade', 'canonical reference', 'verify api',
    ],
    phase: 'analysis',
    autoSelect: 'agent',
    relatedSkills: ['skill-typescript-pro', 'skill-backend-patterns'],
    compositionHints: [
      'Verify external library and protocol contracts from installed sources or canonical documentation before coding.',
    ],
  },

  'skill-dispatching-parallel-agents': {
    taskCategories: ['orchestration', 'swarm'],
    activation: [
      'parallel agents', 'subagents', 'delegate', 'independent tasks',
      'swarm', 'fan out', 'concurrent workers',
    ],
    phase: 'analysis',
    autoSelect: 'agent',
    compositionHints: [
      'Split only genuinely independent workstreams with non-overlapping write ownership.',
    ],
  },

  'skill-rust-best-practices': {
    taskCategories: ['rust', 'coding'],
    activation: [
      'rust', '.rs', 'cargo', 'crate', 'tokio', 'axum', 'serde',
      'borrow checker', 'lifetime', 'ownership', 'unsafe',
    ],
    phase: 'implementation',
    relatedSkills: ['skill-systematic-debugging', 'skill-security-best-practices'],
    compositionHints: [
      'Favor ownership clarity, explicit error types, and safe abstractions over unchecked unsafe blocks.',
    ],
  },

  'skill-animating-icons': {
    taskCategories: ['ui-motion', 'frontend'],
    requiresUiIntent: true,
    negativeCriteria: ['scientific research', 'backend-only', 'factual explanation', 'creative writing'],
    activation: [
      'animate icon', 'icon animation', 'hover animation', 'svg icon',
      'lucide', 'hugeicons', 'phosphor', 'glyph motion',
    ],
    phase: 'implementation',
    relatedSkills: ['skill-transition-craft', 'skill-make-interfaces-feel-better'],
    compositionHints: [
      'Use purposeful micro-gestures on hover with reduced-motion fallbacks.',
    ],
  },

  'skill-thermo-nuclear-review': {
    taskCategories: ['code-review', 'security-review'],
    activation: [
      'thermo nuclear', 'thermonuclear', 'deep review', 'branch audit', 'pr diff audit',
    ],
    phase: 'verification',
    autoSelect: 'agent',
    relatedSkills: ['skill-thermo-nuclear-code-quality-review', 'skill-security-best-practices'],
    compositionHints: [
      'Audit security boundaries, regressions, breaking changes, and devex issues against executed code.',
    ],
  },

  'skill-thermo-nuclear-code-quality-review': {
    taskCategories: ['code-review', 'refactor'],
    activation: [
      'thermo nuclear code quality', 'thermonuclear code quality', 'maintainability review',
      'spaghetti', 'giant file', 'god object', 'abstraction quality',
    ],
    phase: 'verification',
    autoSelect: 'agent',
    relatedSkills: ['skill-codebase-design', 'skill-thermo-nuclear-review', 'skill-thermos'],
    compositionHints: [
      'Scrutinize abstraction depth, oversized files, and duplicated sources of truth.',
    ],
  },

  'skill-thermos': {
    taskCategories: ['code-review', 'security-review', 'refactor'],
    activation: [
      'thermos', 'double thermo review', 'combined branch audit',
      'security and code quality audit',
    ],
    phase: 'verification',
    autoSelect: 'agent',
    relatedSkills: ['skill-thermo-nuclear-review', 'skill-thermo-nuclear-code-quality-review'],
    compositionHints: [
      'Coordinate the security/correctness audit and the maintainability/code-quality audit in parallel, then synthesize prioritized findings.',
    ],
  },

  'skill-frontend-skill': {
    taskCategories: ['frontend', 'ui-design-system'],
    requiresUiIntent: true,
    aliases: ['frontend-skill', 'frontend design'],
    negativeCriteria: [
      'scientific research', 'brain-computer interfaces', 'literature review',
      'factual explanation', 'backend-only', 'database schema', 'creative writing',
    ],
    activation: [
      'landing page', 'dashboard', 'web app', 'frontend', 'front-end',
      'ui layout', 'visual design', 'redesign', 'restyle', 'hero section',
      'typography', 'color palette', 'interface',
    ],
    phase: 'implementation',
    relatedSkills: ['skill-make-interfaces-feel-better', 'skill-transition-craft', 'skill-animating-icons'],
    overlaps: ['skill-frontend-design', 'skill-make-interfaces-feel-better', 'skill-transition-craft'],
    compositionHints: [
      'Choose one intentional visual direction before writing markup or styles.',
      'Pair with make-interfaces-feel-better for spacing/radius/contrast specs and transition-craft for motion.',
    ],
  },

  'skill-brainstorming': {
    taskCategories: ['planning', 'ideation'],
    activation: [
      'brainstorm', 'explore approaches', 'design options', 'creative direction',
      'what should we build', 'sketch out', 'new feature concept', 'explore ideas',
    ],
    phase: 'analysis',
    autoSelect: 'agent',
    relatedSkills: ['skill-idea-refine', 'skill-grill-me', 'skill-principle-foundational-thinking'],
    overlaps: ['skill-idea-refine'],
    compositionHints: [
      'Diverge across concrete build approaches and surface trade-offs before committing to code.',
    ],
  },

  'skill-idea-refine': {
    taskCategories: ['ideation', 'planning'],
    activation: [
      'refine this idea', 'ideate', 'is this worth building', 'poke holes in this',
      'help me think through', 'what are other angles', 'pressure test this idea',
      'raw idea', 'pre-brief',
    ],
    phase: 'analysis',
    relatedSkills: ['skill-brainstorming', 'skill-grill-me'],
    overlaps: ['skill-brainstorming'],
    compositionHints: [
      'Sharpen a raw concept through divergent then convergent questioning before creating a plan or writing code.',
    ],
  },

  'skill-grill-me': {
    taskCategories: ['planning', 'design-review'],
    activation: [
      'grill me', 'stress-test the plan', 'stress test my plan',
      'interrogate my design', 'resolve the decision tree', 'poke holes in my plan',
      'interview me',
    ],
    phase: 'analysis',
    relatedSkills: ['skill-brainstorming', 'skill-idea-refine', 'skill-principle-foundational-thinking'],
    compositionHints: [
      'Walk each unresolved branch of the decision tree sequentially before execution begins.',
    ],
  },

  'skill-receiving-code-review': {
    taskCategories: ['code-review', 'verification'],
    activation: [
      'receiving code review', 'review feedback', 'pr feedback', 'reviewer comments',
      'review comments', 'address feedback', 'address pr comments',
      'respond to review', 'push back on review',
    ],
    phase: 'verification',
    relatedSkills: ['skill-systematic-debugging', 'skill-anti-slop-for-coding'],
    compositionHints: [
      'Verify each piece of review feedback against the actual codebase and tests before accepting or implementing it.',
    ],
  },

  'skill-forge': {
    taskCategories: ['engineering', 'architecture', 'debugging'],
    activation: [
      'forge', 'engineering procedure', 'end-to-end engineering',
      'prove with checks', 'algorithmic problem', 'concurrency bug',
    ],
    phase: 'analysis',
    autoSelect: 'agent',
    relatedSkills: ['skill-systematic-debugging', 'skill-codebase-design', 'skill-typescript-pro'],
    compositionHints: [
      'Follow the full engineering loop: inspect boundaries, keep the design simple, and prove behavior with executed checks.',
    ],
  },

  'skill-create-skill': {
    taskCategories: ['authoring', 'agent-harness'],
    activation: [
      'create skill', 'create a skill', 'author skill', 'skill.md',
      'agent skill', 'skill creator', 'skill description', 'audit skill',
      'turn this into a skill', 'capture this workflow', 'package skill',
    ],
    phase: 'implementation',
    relatedSkills: ['skill-context-engineering', 'skill-create-workflow'],
    compositionHints: [
      'Structure SKILL.md for progressive disclosure with sharp trigger descriptions, clear completion criteria, and optional companion references.',
    ],
  },

  'skill-create-workflow': {
    taskCategories: ['authoring', 'automation'],
    activation: [
      'create a workflow', 'new workflow definition', 'scaffold a workflow yaml',
      'workflow yaml', 'maintenance workflow', 'automate this multi-step job',
      'workflow from template',
    ],
    phase: 'implementation',
    autoSelect: 'agent',
    relatedSkills: ['skill-create-skill'],
    compositionHints: [
      'Author deterministic, multi-step YAML maintenance workflows without mixing in user-facing UI brief logic.',
    ],
  },

  'skill-create-sound': {
    taskCategories: ['audio', 'frontend'],
    activation: [
      'create a sound', 'sound effect', 'sound design', 'design a sound',
      'sounddefinition', 'web audio', 'audio sprite', 'sfx', 'ui sound',
      'wav preview', 'reverse-engineer a sample',
    ],
    phase: 'implementation',
    relatedSkills: ['skill-transition-craft', 'skill-frontend-design'],
    compositionHints: [
      'Produce a valid SoundDefinition for @web-kits/audio and validate it cleanly.',
    ],
  },

  // Converter for turning books/documents into a skill. It is never a
  // substitute for a skill named in an external `skills` CLI command.
  'skill-book-to-skill': {
    taskCategories: ['skill-authoring', 'document-conversion'],
    activation: [
      'convert this book', 'convert a book', 'book to skill', 'book-to-skill',
      'turn this pdf into a skill', 'turn this book into a skill',
      'extract frameworks from this book', 'book to agent skill',
    ],
    exclusions: [
      'skills use', '--skill', 'npx skills', 'install a skill', 'use the wayfinder skill',
    ],
    phase: 'implementation',
    confidenceThreshold: 0.6,
    compositionHints: [
      'Only applies when the user asks to convert a book or document into a skill; it does not execute or replace another skill.',
    ],
  },

  'skill-btw': {
    taskCategories: ['general'],
    activation: ['btw', 'quick side question', 'by the way'],
    phase: 'analysis',
    autoSelect: 'explicit',
    compositionHints: [
      'Answer concisely from existing conversation context only without invoking tools or derailing the main task.',
    ],
  },

  // Community/sentiment skill: only for discussions, reviews and launch
  // reactions. Scholarly or scientific research requests are excluded.
  'skill-research-sources': {
    taskCategories: ['community-research', 'sentiment-analysis'],
    activation: [
      'reddit', 'subreddit', 'hacker news', 'hackernews', 'x posts', 'twitter', 'tweets',
      'app store', 'app store reviews', 'what people are saying', 'people saying',
      'community sentiment', 'community discussion', 'community reaction',
      'launch reactions', 'user complaints', 'customer complaints', 'customer reviews',
      'user reviews', 'forum discussion', 'forum posts', 'practitioners say', 'sentiment',
    ],
    exclusions: [
      'literature review', 'systematic review', 'scoping review', 'peer-reviewed',
      'academic research', 'scientific research', 'research paper', 'research papers',
      'meta-analysis', 'scholarly sources', 'clinical study', 'clinical studies',
      'clinical trial', 'clinical trials', 'pubmed', 'europe pmc',
    ],
    domains: ['community', 'social', 'sentiment'],
    taskTypes: ['community-research', 'sentiment-analysis'],
    sourceTypes: ['community', 'reddit', 'hacker news', 'x', 'app store'],
    outputTypes: ['sentiment-summary', 'discussion-summary'],
    phase: 'analysis',
    confidenceThreshold: 0.55,
    compositionHints: [
      'Community posts and reviews are first-hand opinions, not published evidence: count independent authors, quote exact URLs and never treat engagement as correctness.',
    ],
  },

  // K-Dense scientific package workflows (matched by id suffix).
  'skill-literature-review': {
    taskCategories: ['scientific-research', 'literature-review', 'evidence-synthesis'],
    activation: [
      'investigate recent advances', 'recent advances', 'compare the strongest evidence',
      'strongest evidence', 'brain-computer interfaces', 'brain-computer',
      'literature review', 'systematic review', 'scoping review', 'research synthesis',
      'evidence synthesis', 'evidence review', 'scientific literature', 'peer-reviewed',
      'preprint', 'scholarly sources', 'academic sources', 'review the literature',
      'meta-analysis', 'research paper', 'research papers', 'scientific research',
      'biomedical research', 'clinical study', 'clinical studies', 'research on',
    ],
    exclusions: [
      'reddit', 'hacker news', 'app store', 'sentiment', 'market research', 'pricing',
      'competitor', 'buying guide', 'purchase', 'product comparison', 'software comparison',
      'documentation', 'api reference', 'codebase', 'bug', 'breaking news', 'latest news',
      'grant proposal', 'grant writing', 'funding opportunity',
    ],
    domains: ['scientific', 'biomedical', 'academic', 'scholarly'],
    taskTypes: ['literature-review', 'evidence-synthesis', 'research-synthesis'],
    sourceTypes: ['academic', 'peer-reviewed', 'preprint'],
    outputTypes: ['report', 'review', 'dossier'],
    phase: 'analysis',
    confidenceThreshold: 0.55,
    relatedSkills: ['skill-research-lookup', 'skill-citation-management', 'skill-database-lookup'],
    compositionHints: [
      'Use systematic search and screening across scholarly databases, appraise study quality, and keep every claim tied to its source.',
    ],
  },

  'skill-research-lookup': {
    taskCategories: ['scientific-research', 'literature-discovery'],
    activation: [
      'investigate recent advances', 'recent advances', 'compare the strongest evidence',
      'strongest evidence', 'brain-computer interfaces',
      'scientific research', 'biomedical research', 'clinical research', 'research on',
      'literature search', 'find papers', 'find studies', 'research paper', 'research papers',
      'scholarly sources', 'academic research', 'scientific literature', 'pubmed',
      'europe pmc', 'clinicaltrials', 'clinical trials', 'biomedical database',
    ],
    exclusions: [
      'reddit', 'hacker news', 'app store', 'sentiment', 'market research', 'pricing',
      'competitor', 'buying guide', 'purchase', 'grant proposal', 'grant writing',
      'api reference', 'codebase', 'bug',
    ],
    domains: ['scientific', 'biomedical', 'academic'],
    taskTypes: ['literature-discovery', 'database-search', 'evidence-discovery'],
    sourceTypes: ['academic', 'biomedical-database', 'pubmed', 'europe pmc'],
    outputTypes: ['evidence-list', 'source-list', 'report'],
    phase: 'analysis',
    confidenceThreshold: 0.55,
    relatedSkills: ['skill-literature-review', 'skill-database-lookup', 'skill-citation-management'],
    compositionHints: [
      'Search scholarly and biomedical databases first, record identifiers (DOI/PMID/PMCID) and distinguish metadata or abstracts from full text.',
    ],
  },

  'skill-database-lookup': {
    taskCategories: ['biomedical-databases', 'scientific-data'],
    activation: [
      'database lookup', 'biomedical database', 'pubmed', 'europe pmc', 'clinicaltrials',
      'clinical trials', 'uniprot', 'protein database', 'gene database', 'chembl',
      'compound database', 'genomic database', 'biomarker database', 'pdb',
    ],
    exclusions: [
      'reddit', 'hacker news', 'app store', 'sentiment', 'market research', 'pricing',
      'grant proposal', 'grant writing',
    ],
    domains: ['scientific', 'biomedical'],
    taskTypes: ['database-search', 'literature-discovery'],
    sourceTypes: ['biomedical-database', 'academic'],
    outputTypes: ['evidence-list', 'dataset-summary'],
    phase: 'analysis',
    confidenceThreshold: 0.55,
    relatedSkills: ['skill-research-lookup', 'skill-literature-review'],
    compositionHints: [
      'Query curated biomedical databases by stable identifiers and record accession numbers, versions and retrieval dates.',
    ],
  },

  'skill-citation-management': {
    taskCategories: ['citations', 'references'],
    activation: [
      'citation management', 'citation manager', 'citations', 'bibtex', 'reference list',
      'bibliography', 'zotero', 'doi resolution', 'cite sources', 'format references',
    ],
    exclusions: ['reddit', 'hacker news', 'market research', 'grant writing'],
    domains: ['scientific', 'biomedical', 'academic'],
    taskTypes: ['citation-management', 'reference-formatting'],
    sourceTypes: ['academic'],
    outputTypes: ['reference-list', 'bibliography'],
    phase: 'verification',
    confidenceThreshold: 0.55,
    compositionHints: [
      'Resolve identifiers before formatting, preserve author order and publication dates, and never invent a citation for an unverified source.',
    ],
  },

  'skill-statistical-analysis': {
    taskCategories: ['statistics', 'data-analysis'],
    activation: [
      'statistical analysis', 'statistical test', 'regression', 'p-value', 'p value',
      'hypothesis test', 'confidence interval', 'anova', 'sample size', 'statistical power',
      'chi-square', 't-test',
    ],
    exclusions: ['reddit', 'hacker news', 'market research', 'grant writing'],
    domains: ['scientific', 'biomedical', 'academic'],
    taskTypes: ['statistical-analysis'],
    outputTypes: ['analysis', 'report'],
    phase: 'analysis',
    confidenceThreshold: 0.55,
    compositionHints: [
      'State assumptions and effect sizes, check the test against the study design, and report uncertainty rather than significance alone.',
    ],
  },

  'skill-research-grants': {
    taskCategories: ['grants', 'funding'],
    activation: [
      'grant proposal', 'grant writing', 'write a grant', 'research grant', 'funding proposal',
      'grant application', 'specific aims', 'nsf grant', 'nih grant', 'fellowship application',
      'funding opportunity',
    ],
    exclusions: [
      'literature review', 'systematic review', 'reddit', 'app store', 'sentiment',
      'market research', 'pricing',
    ],
    domains: ['grants'],
    taskTypes: ['grant-writing'],
    outputTypes: ['grant-proposal'],
    phase: 'implementation',
    confidenceThreshold: 0.55,
    compositionHints: [
      'A grant workflow applies only to funding proposals, not to general research or literature reviews.',
    ],
  },

  'skill-market-research-reports': {
    taskCategories: ['market-research', 'business'],
    activation: [
      'market research', 'market report', 'market analysis', 'competitor analysis',
      'competitive landscape', 'market size', 'industry analysis', 'swot', 'tam sam som',
      'customer segments', 'pricing strategy',
    ],
    exclusions: [
      'literature review', 'systematic review', 'peer-reviewed', 'pubmed', 'clinical trial',
      'reddit', 'sentiment',
    ],
    domains: ['business'],
    taskTypes: ['market-research'],
    outputTypes: ['market-report'],
    phase: 'analysis',
    confidenceThreshold: 0.55,
    compositionHints: [
      'A market-report workflow applies to commercial analysis, not scientific research.',
    ],
  },

  'skill-scientific-critical-thinking': {
    taskCategories: ['critical-appraisal', 'scientific-research'],
    activation: [
      'critical appraisal', 'critically evaluate', 'critique the methodology',
      'evaluate evidence quality', 'scientific critique', 'research limitations',
      'risk of bias', 'methodological quality',
    ],
    exclusions: ['reddit', 'hacker news', 'market research', 'grant writing'],
    domains: ['scientific', 'biomedical', 'academic'],
    taskTypes: ['critical-appraisal'],
    outputTypes: ['appraisal', 'report'],
    phase: 'verification',
    confidenceThreshold: 0.55,
    compositionHints: [
      'Appraise design, bias and strength of evidence before accepting a claim; distinguish correlation from causation.',
    ],
  },

  'skill-scientific-writing': {
    taskCategories: ['scientific-writing', 'writing'],
    activation: [
      'scientific writing', 'write a review paper', 'write a paper', 'manuscript',
      'write the methods', 'write the abstract', 'research manuscript', 'journal article',
      'scientific manuscript',
    ],
    exclusions: ['reddit', 'hacker news', 'app store', 'market research', 'pricing', 'grant proposal'],
    domains: ['scientific', 'biomedical', 'academic'],
    taskTypes: ['scientific-writing'],
    sourceTypes: ['academic'],
    outputTypes: ['manuscript', 'review-paper'],
    phase: 'implementation',
    confidenceThreshold: 0.55,
    compositionHints: [
      'Write with precise terminology, cite primary sources, preserve uncertainty and never claim more than the evidence shows.',
    ],
  },
};

/** Resolve `transition-craft` and `skill-transition-craft` to the same id. */
export function normalizeSkillId(ref: string): string {
  const clean = ref
    .trim()
    .toLowerCase()
    .replace(/^@/, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
  if (!clean) return '';
  return clean.startsWith('skill-') ? clean : `skill-${clean}`;
}
