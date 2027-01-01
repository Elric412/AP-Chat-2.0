/**
 * Shared UI-intent classification.
 *
 * Both the skill router and the design-system resolver ask the same question:
 * does this task actually involve building, changing or critiquing a visual
 * interface? Keeping the answer in one deterministic function stops a term
 * like "interfaces" in a scientific request from activating a UI skill, and
 * stops a backend-only task from loading a design system.
 */

export interface UiIntentResult {
  /** True only when the task has a real UI build/change/critique signal. */
  readonly isUi: boolean;
  /** Reasons that supported the decision; useful for routing traces. */
  readonly reasons: readonly string[];
  /** Non-UI domain hints found in the text, if any. */
  readonly nonUiSignals: readonly string[];
  /** Coarse surface inferred from the wording, when obvious. */
  readonly surface: string | null;
}

const UI_ACTIONS = /\b(?:build|create|design(?:ing|ed|s)?|make|redesign|restyle|style|implement|add|extend|update|change|improve|polish|fix|ship|prototype|wireframe|lay\s*out|mock\s*up|maintain|animat(?:e|ed|ing))\b/i;

const UI_NOUNS = /\b(?:website|web\s+site|web\s+app|webapp|landing\s+page|landing|homepage|dashboard|admin\s+panel|interface|ui|ux|frontend|front-end|page|screen|layout|component|design\s+system|design\s+tokens?|theme|css|tailwind|html\s+file|single\s+html|button|modal|dialog|navbar|nav\s+bar|sidebar|hero|banner|card|form|table|dropdown|menu|toast|popover|sheet|header|footer|icon|icons|svg|mobile\s+app|settings\s+page|settings\s+screen|pricing\s+page|billing\s+page|docs\s+page|portfolio|checkout|storefront|component\s+library)\b/i;

const UI_CRAFT_TERMS = /\b(?:ui\s+polish|looks?\s+(?:bad|generic|dated|ai[- ]generated)|too\s+generic|clean\s+up\s+this\s+ui|visual\s+polish|design\s+review|ui\s+critique|make\s+it\s+look|typography|color\s+palette|colour\s+palette|spacing|border\s+radius|box\s+shadow|micro[- ]?interaction|hover\s+animation|icon\s+animation|spring\s+transitions?|animation|transitions?|motion|modal\s+animation|gesture|drag|pressed\s+state|touch\s+target|responsive\s+layout|accessibility\s+audit)\b/i;

const NON_UI_RESEARCH = /\b(?:scientific\s+research|research\s+paper|research\s+papers|literature\s+review|systematic\s+review|peer[- ]reviewed|meta[- ]analysis|clinical\s+(?:study|studies|trial|trials)|brain[- ]computer|neuroscience|neurosci\w*|biomedical|genom\w*|hypothesis|evidence|study\s+design|compare\s+the\s+(?:strongest\s+)?evidence|investigate\s+recent\s+advances|recent\s+advances|scholarly|academic\s+research|pubmed)\b/i;

const NON_UI_BACKEND = /\b(?:sql|postgres(?:ql)?|mysql|sqlite|database\s+(?:schema|migration|query)|migration|migrations|queue\s+worker|api\s+route|rest\s+api|graphql\s+endpoint|backend[- ]only|server[- ]side\s+logic|etl\s+pipeline|terraform|cron\s+job|jwt|oauth\s+server)\b/i;

const FACTUAL_QUESTION = /^\s*(?:explain|what|why|how|when|where|who|describe|define|summari[sz]e|tell\s+me|compare)\b[^.?!]{0,120}[?]?\s*$/i;

const CREATIVE_WRITING = /\b(?:write\s+(?:a|an|the)\s+(?:short\s+)?(?:story|scene|poem|essay|chapter|opening)|opening\s+scene|short\s+story|creative\s+writing|fictional)\b/i;

const STRONG_UI_NOUN = /\b(?:website|web\s+site|web\s+app|webapp|landing\s+page|dashboard|admin\s+panel|interface|ui|ux|frontend|front-end|html\s+file|single\s+html|component|settings\s+page|settings\s+screen|pricing\s+page|billing\s+page|docs\s+page|mobile\s+app|checkout|storefront|design\s+system)\b/i;

const SURFACES: ReadonlyArray<{ surface: string; re: RegExp }> = [
  { surface: 'dashboard', re: /\b(?:dashboard|analytics|admin\s+panel|admin|metrics|console)\b/i },
  { surface: 'ecommerce', re: /\b(?:e-?commerce|shop|store|product\s+page|checkout)\b/i },
  { surface: 'landing', re: /\b(?:landing|marketing\s+site|homepage|hero|saas|pricing\s+page)\b/i },
  { surface: 'docs', re: /\b(?:docs?|documentation|developer\s+portal)\b/i },
  { surface: 'portfolio', re: /\b(?:portfolio|agency\s+site|showcase)\b/i },
  { surface: 'settings', re: /\b(?:settings|preferences|account\s+page|billing\s+page|admin\s+form)\b/i },
  { surface: 'mobile', re: /\b(?:mobile|responsive|tablet|touch)\b/i },
  { surface: 'component', re: /\b(?:component|button|modal|dialog|dropdown|form\s+field|card|sidebar|navbar|footer|header|menu|table|form|toast|popover|sheet)\b/i },
  { surface: 'general_ui', re: /\b(?:website|web\s+site|web\s+app|interface|ui|ux|frontend|front-end|page|screen|layout|redesign|restyle)\b/i },
];

function inferSurface(text: string): string | null {
  for (const entry of SURFACES) {
    if (entry.re.test(text)) return entry.surface;
  }
  return null;
}

/** Remove code spans and blockquotes so data samples do not look like requests. */
export function stripNonIntentSpans(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\n]*`/g, ' ')
    .replace(/^[ \t]*>.*$/gm, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Decide whether a task needs visual-interface context. Conservative: a UI
 * noun alone is not enough; the task must look like interface work.
 */
export function detectUiIntent(rawText: string): UiIntentResult {
  const text = stripNonIntentSpans(rawText);
  const reasons: string[] = [];
  const nonUiSignals: string[] = [];
  if (!text) return { isUi: false, reasons: ['empty-task'], nonUiSignals, surface: null };

  const research = NON_UI_RESEARCH.test(text);
  const backend = NON_UI_BACKEND.test(text);
  const factual = FACTUAL_QUESTION.test(text);
  const creative = CREATIVE_WRITING.test(text);
  if (research) nonUiSignals.push('research');
  if (backend) nonUiSignals.push('backend');
  if (factual) nonUiSignals.push('factual-question');
  if (creative) nonUiSignals.push('creative-writing');

  const action = UI_ACTIONS.test(text);
  const strongNoun = STRONG_UI_NOUN.test(text);
  const uiNoun = UI_NOUNS.test(text);
  const craft = UI_CRAFT_TERMS.test(text);
  const surface = inferSurface(text);

  // An explicit design-system command or named design document is UI work even
  // without a separate action verb ("Use Huly design", "huly/design.md").
  const designVerbCue = /\b(?:use|apply|follow|adopt|exactly\s+like|inspired\s+by|in\s+the\s+style\s+of|clone|replicate|copy)\b[^.!?\n]{0,60}\b(?:design(?:\s+system|\s+language)?|style|look)\b/i.test(text);
  const designDocumentRef = /\bdesign\.md\b/i.test(text);
  const namedDesignPhrase = /\b(?:[A-Z][A-Za-z0-9.-]*|[a-z0-9][a-z0-9-]*)\s+design(?:\s+system|\s+language)?\b/.test(text)
    && !/\b(?:database|schema|api|backend|circuit|game|instructional|software|system)\s+design\b/i.test(text);
  const explicitDesignCue = designVerbCue || designDocumentRef || namedDesignPhrase;

  if (action && (strongNoun || uiNoun || craft)) reasons.push('ui-action+noun');
  if (strongNoun && craft) reasons.push('ui-noun+craft');
  if (action && !strongNoun && !uiNoun && surface !== null) reasons.push('ui-action+surface');
  if (explicitDesignCue) reasons.push('explicit-design-command');
  if (craft && (UI_NOUNS.test(text) || action)) reasons.push('ui-craft-task');

  // Hard exclusions: a research or backend-only request with no explicit
  // design-system command stays out of UI routing even if it mentions
  // "interfaces", "pages" or "data".
  const explicitDesign = explicitDesignCue && !research && !backend && !factual && !creative;
  if (!explicitDesign && (research || backend || factual || creative)) {
    return { isUi: false, reasons: [`non-ui:${nonUiSignals.join('+')}`], nonUiSignals, surface: null };
  }

  const isUi = reasons.length > 0 && (action || craft || explicitDesignCue) && (uiNoun || strongNoun || craft || surface !== null || explicitDesign);
  if (action) reasons.push('ui-action');
  if (uiNoun || strongNoun) reasons.push('ui-noun');
  if (craft) reasons.push('ui-craft');
  return {
    isUi,
    reasons: [...new Set(reasons)],
    nonUiSignals,
    surface: isUi ? surface : null,
  };
}

/**
 * True when the text is a shell invocation of the `skills` CLI that installs,
 * adds or invokes a named skill from an external repository. Such a request is
 * command execution, not a topic for local skill routing.
 */
export function isSkillsCliCommand(text: string): boolean {
  return /\b(?:(?:npx|pnpm\s+dlx|bunx|yarn\s+dlx)\s+)?skills?\s+(?:use|run|add|install)\b[^\n]*--skill\b/i.test(text)
    || /^\s*\$?\s*(?:npx|pnpm\s+dlx|bunx|yarn\s+dlx)\s+skills?\s+(?:use|run|add|install)\b/i.test(text);
}
