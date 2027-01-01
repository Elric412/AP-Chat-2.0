/**
 * Deterministic research-intent routing.
 *
 * Decides whether a user request belongs to the dedicated Research Engine
 * (web_research) or to a lightweight web lookup, and which research profile
 * fits it. No model call: the host needs a stable answer before any tool runs.
 * The cues are domain-generic; no scientific field is special-cased.
 */

import type { SearchContext, SearchSourceType } from './types';

export type ResearchIntentKind =
  | 'quick_lookup'
  | 'focused_research'
  | 'broad_investigation'
  | 'deep_research'
  | 'community_research'
  | 'technical_research';

export type ResearchDomain = 'scientific' | 'biomedical' | 'technical' | 'community' | 'news' | 'general';

export interface ResearchIntentDecision {
  kind: ResearchIntentKind;
  /** True when the dedicated research engine should run this request. */
  research: boolean;
  profile: 'normal' | 'deep' | null;
  recommendedTool: 'web_research' | 'web_search' | 'source_research' | null;
  confidence: number;
  reasons: string[];
  domain: ResearchDomain;
  freshness?: 'day' | 'week' | 'month' | 'year';
  sourceTypes: SearchSourceType[];
}

const POLITE_PREFIX =
  /^(?:(?:please|hey|hi|ok(?:ay)?|so)\s+)*(?:(?:can\s+you|could\s+you|would\s+you|will\s+you|i\s+want\s+(?:you\s+)?to|i'?d\s+like\s+(?:you\s+)?to|i\s+need\s+(?:you\s+)?to|help\s+me|let'?s|let\s+us)\s+)*(?:do\s+some\s+|do\s+a\s+|do\s+an\s+|perform\s+a\s+|perform\s+an\s+|run\s+a\s+)?/i;

const EXPLICIT_RESEARCH =
  /\b(?:research|investigate|investigation|look\s+into|explore|survey|literature\s+review|systematic\s+review|scoping\s+review|evidence\s+review|meta-?analysis|deep\s+dive|report\s+on|overview|compare|comparison|review\s+the\s+literature|analyse|analyze|examine)\b/i;

const DEEP_CUES =
  /\b(?:literature\s+review|systematic\s+review|scoping\s+review|meta-?analysis|evidence\s+review|comprehensive|deep\s+dive|in[- ]depth|extensive|state[- ]of[- ]the[- ]art|multiple\s+sources|many\s+sources|various\s+sources|wide\s+range\s+of\s+sources|thorough|full\s+report|research\s+report|landscape|latest\s+developments?|current\s+state)\b/i;

const BROAD_CUES =
  /\b(?:current\s+approaches|approaches|developments?|trends?|landscape|challenges|applications|overview|compare|comparison|versus|vs\.?|state\s+of|emerging|advances|fields?|areas?|methods?)\b/i;

const COMMUNITY_CUES =
  /\b(?:reddit|subreddit|r\/[a-z0-9_]+|hacker\s*news|hackernews|news\.ycombinator\.com|x\.com|twitter|tweets?|app\s*store|itunes|google\s*play|user\s+reviews?|customer\s+reviews?|community\s+(?:sentiment|discussion|opinion|reaction|feedback)|what\s+(?:are\s+)?(?:people|users|practitioners|developers|customers)\s+(?:saying|think|thinking|complaining)|launch\s+reactions?|public\s+sentiment|forum\s+(?:posts?|discussions?))\b/i;

const TECHNICAL_CUES =
  /\b(?:docs?|documentation|api\s*(?:reference|docs?)|sdk|library|framework|package|install(?:ation)?|stack\s*trace|typescript|javascript|python|rust|golang|react|next\.?js|node(?:\.js)?|sql|regex|cli|github|repository|changelog|version|release\s+notes|how\s+to\s+(?:use|install|configure)|configure|config(?:uration)?|deploy(?:ment)?)\b/i;

const QUESTION_LEAD =
  /^\s*(?:what|who|when|where|which|whose|how\s+much|how\s+many|is|are|does|do|did|can|should)\b/i;

const NEWS_CUES =
  /\b(?:breaking\s+news|latest\s+news|news\s+about|news\s+on|today'?s\s+news|headlines?|announcement|announced|launch(?:ed)?|release[ds]?|this\s+week|this\s+month|yesterday|today|tonight)\b/i;

const FRESHNESS_CUES = {
  week: /\b(?:this\s+week|today|tonight|yesterday|breaking|right\s+now|just\s+announced)\b/i,
  month: /\b(?:latest|recent|recently|newly|new\s+developments?|last\s+month|this\s+month)\b/i,
  year: /\b(?:current|currently|this\s+year|state\s+of|latest\s+developments?|recent\s+years|202[5-9]|203\d)\b/i,
} as const;

const BIOMEDICAL_TERMS =
  /\b(?:clinical|medical|biomedical|medicine|patient|patients|disease|diseases|therapy|therapies|treatment|treatments|pharmacology|drug|drugs|epidemiology|pathology|immunology|health|healthcare|gene|genes|genetic|genomics|cellular|molecular|cancer|cardiac|diagnosis|diagnostic|biomarker|biomarkers|physiology|physiological|neuroscience|neurology|neurosurgery|psychiatry)\b/i;

/**
 * Generic scholarly vocabulary plus morphology shared by scientific
 * disciplines (-logy, -ics, -science, -metry, -graphy). This recognises a
 * scientific subject without enumerating fields.
 */
const SCIENTIFIC_TERMS =
  /\b(?:science|sciences|scientific|scholarly|academic|research|literature|study|studies|empirical|methodology|theoretical|experimental|clinical|biomedical|mechanism|mechanisms|cognitive|neural|neuro|biology|biological|chemistry|chemical|physics|physical|genetics|genomic|physiology|physiological|pharmacology|immunology|epidemiology|psychology|sociology|anthropology|geology|ecology|astronomy|statistics|informatics|mechanics|dynamics|optics|acoustics|imaging)\b/i;

const SCIENTIFIC_MORPHOLOGY =
  /\b[a-z]{3,}(?:logy|logies|science|sciences|physics|chemistry|biology|genetics|genomics|medicine|informatics|statistics|mechanics|dynamics|electronics|optics|acoustics|metry|graphy)\b/i;

const PRODUCT_QUALIFIER =
  /\b(?:price|pricing|cost|subscription|plan|plans|version\s+\d|v\d+(?:\.\d+)?|release\s+notes|changelog|install|download|buy|purchase|best\s+\w+\s+to\s+buy)\b/i;

export function looksScientificSubject(text: string): boolean {
  return SCIENTIFIC_MORPHOLOGY.test(text) || SCIENTIFIC_TERMS.test(text);
}

export function looksBiomedicalSubject(text: string): boolean {
  return BIOMEDICAL_TERMS.test(text);
}

/** Remove conversational and imperative wrappers, keeping the subject phrase. */
export function researchIntentSubject(request: string): string {
  const stripped = request
    .replace(/\s+/g, ' ')
    .trim()
    .replace(POLITE_PREFIX, '')
    .replace(/^(?:conduct|perform|do|run|make)\s+(?:a\s+|an\s+)?(?:(?:systematic|scoping|literature|evidence)\s+review|research|investigation|analysis|overview)\s+(?:on|about|into|of)?\s*/i, '')
    .replace(/^(?:research|investigate|explore|survey|examine|analy[sz]e|study|report\s+on|look\s+into)\s+(?:on|about|into|of)?\s*/i, '')
    .replace(/[?!.]+$/g, '')
    .trim();
  return stripped || request.trim();
}

function detectFreshness(text: string): ResearchIntentDecision['freshness'] {
  if (FRESHNESS_CUES.week.test(text) && !/\bthis\s+year\b/i.test(text)) return 'week';
  if (/\b(?:latest\s+developments?|latest\s+research|current\s+state|state[- ]of[- ]the[- ]art)\b/i.test(text)) return 'year';
  if (FRESHNESS_CUES.month.test(text)) return 'month';
  if (FRESHNESS_CUES.year.test(text)) return 'year';
  return undefined;
}

function sourceTypesFor(domain: ResearchDomain, freshness?: ResearchIntentDecision['freshness']): SearchSourceType[] {
  const types = new Set<SearchSourceType>();
  if (domain === 'scientific' || domain === 'biomedical') {
    types.add('academic');
    types.add('primary');
    types.add('official');
  } else if (domain === 'community') {
    types.add('community');
    types.add('primary');
  } else if (domain === 'technical') {
    types.add('technical');
    types.add('official');
    types.add('primary');
  } else {
    types.add('primary');
    types.add('official');
    types.add('reference');
  }
  if (domain === 'news' || freshness) types.add('news');
  types.add('any');
  return [...types];
}

function coordinateSubject(subject: string): boolean {
  return /(?:\s&\s|\s+(?:and|versus|vs\.?)\s+)/i.test(subject);
}

export function classifyResearchIntent(request: string): ResearchIntentDecision {
  const text = (request ?? '').replace(/\s+/g, ' ').trim();
  const reasons: string[] = [];
  if (!text) {
    return {
      kind: 'quick_lookup',
      research: false,
      profile: null,
      recommendedTool: 'web_search',
      confidence: 0.6,
      reasons: ['empty request'],
      domain: 'general',
      sourceTypes: ['any'],
    };
  }

  const subject = researchIntentSubject(text);
  const words = subject.split(/\s+/).filter(Boolean);
  const freshness = detectFreshness(text);
  const scientific = looksScientificSubject(text) || looksScientificSubject(subject);
  const biomedical = looksBiomedicalSubject(text) || looksBiomedicalSubject(subject);
  const community = COMMUNITY_CUES.test(text);
  const technical = TECHNICAL_CUES.test(text) && !scientific;
  const researchVerb = EXPLICIT_RESEARCH.test(text);
  const deepCue = DEEP_CUES.test(text);
  const multipleSources = /\b(?:multiple|many|various|several|wide\s+range\s+of)\s+(?:sources|studies|sources?)\b/i.test(text);
  const questionLead = QUESTION_LEAD.test(text.trim());
  const news = NEWS_CUES.test(text);

  let domain: ResearchDomain = 'general';
  if (community) domain = 'community';
  else if (technical) domain = 'technical';
  else if (biomedical) domain = 'biomedical';
  else if (scientific) domain = 'scientific';
  else if (news) domain = 'news';

  // 1. Community / sentiment research. Explicit research verbs route through
  // the research engine; a direct "what are people saying" lookup stays on the
  // lighter multi-source tools.
  if (community) {
    const wantsEngine = researchVerb || deepCue || multipleSources;
    reasons.push('community or sentiment source cues');
    const deep = deepCue || (wantsEngine && /\b(?:comprehensive|deep|in[- ]depth|multiple\s+sources)\b/i.test(text));
    if (wantsEngine) reasons.push('explicit research request');
    return {
      kind: 'community_research',
      research: wantsEngine,
      profile: wantsEngine ? (deep ? 'deep' : 'normal') : null,
      recommendedTool: wantsEngine ? 'web_research' : 'source_research',
      confidence: 0.82,
      reasons,
      domain,
      ...(freshness ? { freshness } : {}),
      sourceTypes: sourceTypesFor(domain, freshness),
    };
  }

  // 2. Technical documentation and code lookups stay lightweight unless the
  // request explicitly asks for a multi-source investigation.
  if (technical) {
    const wantsEngine = researchVerb && (deepCue || multipleSources || /\b(?:investigate|research|survey|landscape|comprehensive)\b/i.test(text));
    reasons.push('technical documentation or code cues');
    if (wantsEngine) reasons.push('explicit multi-source investigation');
    return {
      kind: 'technical_research',
      research: wantsEngine,
      profile: wantsEngine ? (deepCue ? 'deep' : 'normal') : null,
      recommendedTool: wantsEngine ? 'web_research' : 'web_search',
      confidence: 0.8,
      reasons,
      domain,
      sourceTypes: sourceTypesFor(domain, freshness),
    };
  }

  // 3. Quick factual lookups. A question lead with no research verb, no depth
  // cue and a short subject is a lookup even when the topic is scientific.
  if (
    questionLead
    && !researchVerb
    && !deepCue
    && !multipleSources
    && words.length <= 18
    && !/\b(?:latest\s+developments?|current\s+state|landscape|compare|comparison|versus|vs\.?)\b/i.test(text)
  ) {
    reasons.push('short factual question without a research request');
    return {
      kind: 'quick_lookup',
      research: false,
      profile: null,
      recommendedTool: 'web_search',
      confidence: 0.84,
      reasons,
      domain,
      sourceTypes: sourceTypesFor(domain, freshness),
    };
  }

  if (!researchVerb && !deepCue && !multipleSources) {
    reasons.push('no research verb, depth cue or multi-source requirement');
    return {
      kind: 'quick_lookup',
      research: false,
      profile: null,
      recommendedTool: 'web_search',
      confidence: 0.72,
      reasons,
      domain,
      ...(freshness ? { freshness } : {}),
      sourceTypes: sourceTypesFor(domain, freshness),
    };
  }

  // 4. Dedicated research: broad, focused or deep.
  const productSpecific = PRODUCT_QUALIFIER.test(text);
  const coordinate = coordinateSubject(subject);
  let deep = false;
  const deepReasons: string[] = [];

  if (deepCue && (scientific || multipleSources || /\b(?:literature\s+review|systematic\s+review|scoping\s+review|meta-?analysis|comprehensive|deep\s+dive|in[- ]depth|multiple\s+sources|many\s+sources|various\s+sources)\b/i.test(text))) {
    deep = true;
    deepReasons.push('explicit deep-research or multi-source cue');
  } else if (deepCue && researchVerb && !productSpecific) {
    deep = true;
    deepReasons.push('explicit depth or breadth cue');
  }
  // A single-field "research on X" without a depth cue stays a focused normal
  // investigation; a coordinated multi-domain scientific subject is broad.
  if (!deep && researchVerb && scientific && coordinate && !productSpecific) {
    deep = true;
    deepReasons.push('broad multi-domain scientific subject with an explicit research request');
  }

  const comparison = /\b(?:compare|comparison|versus|vs\.?|difference\s+between|alternatives?)\b/i.test(text);
  const broadCue = BROAD_CUES.test(text) || coordinate || multipleSources;
  const kind: ResearchIntentKind = deep
    ? 'deep_research'
    : comparison || broadCue
      ? 'broad_investigation'
      : 'focused_research';
  const profile: 'normal' | 'deep' = deep ? 'deep' : 'normal';
  reasons.push(researchVerb ? 'explicit research request' : 'research depth cue');
  reasons.push(...deepReasons);
  if (comparison) reasons.push('comparison objective');
  if (scientific) reasons.push('scientific subject recognised by general scholarly vocabulary');
  if (news && freshness) reasons.push(`freshness window: ${freshness}`);

  return {
    kind,
    research: true,
    profile,
    recommendedTool: 'web_research',
    confidence: deep ? 0.86 : 0.8,
    reasons,
    domain,
    ...(freshness ? { freshness } : {}),
    sourceTypes: sourceTypesFor(domain, freshness),
  };
}

/** Typed search context carried from the original request into every query. */
export function buildSearchContext(
  request: string,
  options: { subQuestion?: string; depth?: 'quick' | 'normal' | 'deep' } = {},
): SearchContext {
  const decision = classifyResearchIntent(request);
  const academic = decision.sourceTypes.includes('academic');
  return {
    objective: request,
    domain: decision.domain,
    researchIntent: decision.kind,
    academic,
    sourceTypes: decision.sourceTypes,
    ...(decision.freshness ? { freshness: decision.freshness } : {}),
    depth: options.depth ?? decision.profile ?? 'normal',
    ...(options.subQuestion ? { subQuestion: options.subQuestion } : {}),
    exclusions: [],
  };
}
