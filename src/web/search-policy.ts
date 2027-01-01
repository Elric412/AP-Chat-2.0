/**
 * Shared search-decision and query-intelligence policy.
 *
 * Tool availability is not permission to search. This module decides whether a
 * public web search is useful for the user's actual objective, plans queries
 * that stay tied to that objective, validates each query before it runs, and
 * scores returned hits for relevance. It is deterministic and offline so both
 * the browser and the server apply the same rules.
 */

import type { SearchHit } from './types';

export type SearchDecisionKind =
  | 'no-search'
  | 'repository'
  | 'memory'
  | 'web-single'
  | 'web-multi'
  | 'research';

export interface SearchDecision {
  kind: SearchDecisionKind;
  shouldUseWeb: boolean;
  explicit: boolean;
  reason: string;
}

export interface SearchDecisionInput {
  request: string;
  /** The user asked for web search / sources in what they wrote. */
  explicitWebSearch?: boolean;
  /** The user asked not to use the web. */
  explicitNoWebSearch?: boolean;
  /** The turn already carries supplied content (a pasted document or block). */
  hasSuppliedContent?: boolean;
}

const EXPLICIT_NO_WEB =
  /\b(?:no\s+(?:web|internet|online|search)|without\s+(?:searching\s+|using\s+|accessing\s+)?(?:the\s+|any\s+)?(?:web|internet|online|search)|don'?t\s+(?:search|browse|google)|do\s+not\s+(?:search|browse)|offline\s+only|from\s+(?:your|the)\s+(?:own\s+)?(?:knowledge|memory)|answer\s+without\s+searching)\b/i;

const EXPLICIT_WEB =
  /\b(?:search\s+(?:the\s+)?(?:web|internet|online)|web\s+search|search\s+online|look\s+(?:it\s+|this\s+)?up\s+online|browse\s+(?:the\s+)?web|google\s+(?:it|this)|check\s+online|(?:with|using)\s+(?:web\s+)?sources|cite\s+(?:your\s+)?sources|find\s+(?:sources|articles|links)\s+(?:on|about))\b/i;

const RESEARCH_CUE =
  /\b(?:research|investigate|deep\s+dive|systematic\s+review|literature\s+review|multi[- ]source|compile\s+a\s+report|comprehensive\s+report|state\s+of\s+the\s+art|evidence\s+review)\b/i;

const TIME_SENSITIVE =
  /\b(?:latest|newest|current|currently|today|tonight|yesterday|this\s+(?:week|month|year)|recent|recently|news|breaking|live|release[ds]?|changelog|release\s+notes|updated?|now|20[2-9]\d)\b/i;

const EXTERNAL_FACT =
  /\b(?:documentation\s+for|docs\s+for|official\s+docs|api\s+reference|how\s+to\s+install|install(?:ation)?\s+guide|pricing|price\s+of|weather|forecast|stock\s+price|exchange\s+rate|score|winner|election|specifications?|spec\s+sheet|benchmark\s+results|compatibility|requirements|support\s+for)\b/i;

const SUPPLIED_TRANSFORM =
  /\b(?:summari[sz]e\s+(?:this|the\s+following|the\s+above)|explain\s+(?:this|the\s+following)\s+(?:code|text|block|snippet|error)|rewrite\s+(?:this|the\s+following)|translate\s+(?:this|the\s+following)|proofread|fix\s+(?:this|the\s+following)\s+(?:code|text)|refactor\s+(?:this|the\s+following)|what\s+does\s+this\s+code\s+do|explain\s+(?:a|an|the)\s+(?:code\s+block|snippet))\b/i;

const REPOSITORY_CUE =
  /\b(?:in\s+(?:this|our|the)\s+(?:repo|repository|project|codebase)|this\s+(?:repo|repository|project|codebase)|our\s+codebase|local\s+(?:repo|repository|files?)|in\s+my\s+(?:repo|project|codebase)|this\s+(?:function|class|component|module|file)\s+in\s+the\s+(?:repo|project|codebase))\b/i;

const MEMORY_CUE =
  /\b(?:what\s+did\s+we\s+(?:discuss|talk\s+about|decide)|remember\s+(?:when|that)|earlier\s+(?:in\s+this\s+)?conversation|from\s+(?:our|my)\s+(?:previous|earlier)\s+(?:chat|conversation)|my\s+notes|what\s+did\s+i\s+(?:say|tell\s+you))\b/i;

const MULTI_PART_CUE =
  /\b(?:compare|comparison|versus|vs\.?|difference\s+between|pros\s+and\s+cons|alternatives?\s+to|and\s+also|as\s+well\s+as|tradeoffs?)\b/i;

const STOP_WORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'but', 'of', 'for', 'to', 'in', 'on', 'at', 'by', 'with',
  'from', 'about', 'into', 'over', 'after', 'is', 'are', 'was', 'were', 'be', 'been',
  'being', 'am', 'do', 'does', 'did', 'have', 'has', 'had', 'can', 'could', 'should',
  'would', 'will', 'may', 'might', 'must', 'this', 'that', 'these', 'those', 'it', 'its',
  'i', 'me', 'my', 'we', 'our', 'you', 'your', 'they', 'them', 'their', 'he', 'she', 'his',
  'her', 'what', 'which', 'who', 'whom', 'whose', 'when', 'where', 'why', 'how', 'please',
  'hey', 'hi', 'ok', 'okay', 'just', 'very', 'really', 'some', 'any', 'all', 'more', 'most',
  'much', 'many', 'also', 'than', 'then', 'there', 'here', 'not', 'no', 'yes', 'if', 'so',
  'search', 'web', 'online', 'internet', 'google', 'look', 'find', 'tell', 'give', 'show',
  'want', 'need', 'know', 'using', 'use', 'used', 'get', 'make', 'let', 'help',
]);

const STOP_BIGRAMS = new Set([
  'search the web', 'search web', 'on the web', 'look it up', 'web search',
]);

export function meaningfulTerms(text: string): string[] {
  const matches = text.toLowerCase().match(/[a-z0-9][a-z0-9.+#_/-]*/g) ?? [];
  const out: string[] = [];
  for (const raw of matches) {
    const token = raw.replace(/^[-/._]+|[-/._]+$/g, '');
    if (token.length < 2 || STOP_WORDS.has(token)) continue;
    if (!out.includes(token)) out.push(token);
  }
  return out;
}

/** Named entities, versions and numbers that a relevant query must keep. */
export function namedEntities(text: string): string[] {
  const found = new Set<string>();
  for (const match of text.matchAll(/\b[A-Z][A-Za-z0-9.+#_-]*[A-Za-z0-9+#]\b|\b[A-Z]{2,}\b/g)) {
    const value = match[0];
    if (!STOP_WORDS.has(value.toLowerCase()) && value.length >= 2) found.add(value.toLowerCase());
  }
  for (const match of text.matchAll(/\b(?:v?\d+(?:\.\d+){1,3}|\d{4})\b/g)) {
    found.add(match[0].toLowerCase());
  }
  return [...found];
}

function stripConversationalPrefix(request: string): string {
  return request
    .trim()
    .replace(/^(?:(?:please|could\s+you|can\s+you|would\s+you|hey|hi)\s+)*(?:search\s+(?:the\s+web\s+|online\s+)?for|look\s+up|find\s+(?:out|me|info\s+on|information\s+about)?|google|check\s+(?:online\s+for)?|tell\s+me\s+about)\s+/i, '')
    .replace(/[?!.]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function hasMultiPart(request: string): boolean {
  const questionCount = (request.match(/\?/g) ?? []).length;
  if (questionCount > 1) return true;
  if (MULTI_PART_CUE.test(request)) return true;
  if (/\n\s*[-*]\s+/m.test(request)) return true;
  return /\b(?:and|plus)\b/i.test(request) && meaningfulTerms(request).length >= 5 && TIME_SENSITIVE.test(request);
}

/**
 * Decide whether external web search is useful for this request.
 * Conservative by design: a plain explanation, a supplied-text transform, or a
 * local repository task does not trigger a public web search.
 */
export function decideSearch(input: SearchDecisionInput): SearchDecision {
  const raw = input.request ?? '';
  const request = raw.replace(/\s+/g, ' ').trim();
  if (!request) {
    return { kind: 'no-search', shouldUseWeb: false, explicit: false, reason: 'The request is empty.' };
  }
  if (input.explicitNoWebSearch || EXPLICIT_NO_WEB.test(request)) {
    return { kind: 'no-search', shouldUseWeb: false, explicit: true, reason: 'The user asked not to use the web.' };
  }
  const explicit = Boolean(input.explicitWebSearch || EXPLICIT_WEB.test(request));
  const stripped = stripConversationalPrefix(request);

  if (MEMORY_CUE.test(request)) {
    return { kind: 'memory', shouldUseWeb: false, explicit: false, reason: 'The answer comes from conversation or memory, not the public web.' };
  }
  if (REPOSITORY_CUE.test(request)) {
    return { kind: 'repository', shouldUseWeb: false, explicit, reason: 'This asks about the local repository; inspect project files instead of the public web.' };
  }
  if (input.hasSuppliedContent || SUPPLIED_TRANSFORM.test(request)) {
    return { kind: 'no-search', shouldUseWeb: false, explicit, reason: 'The answer is derived from supplied content or provided text.' };
  }

  const research = RESEARCH_CUE.test(request);
  if (research) {
    return { kind: 'research', shouldUseWeb: true, explicit, reason: 'The request asks for a multi-source investigation.' };
  }
  if (explicit) {
    return hasMultiPart(stripped)
      ? { kind: 'web-multi', shouldUseWeb: true, explicit: true, reason: 'The user asked for web search across several parts.' }
      : { kind: 'web-single', shouldUseWeb: true, explicit: true, reason: 'The user explicitly asked for web search.' };
  }
  if (TIME_SENSITIVE.test(request) || EXTERNAL_FACT.test(request)) {
    return hasMultiPart(stripped)
      ? { kind: 'web-multi', shouldUseWeb: true, explicit: false, reason: 'Current or external information is needed for several parts of the request.' }
      : { kind: 'web-single', shouldUseWeb: true, explicit: false, reason: 'The request depends on current or external information.' };
  }
  return {
    kind: 'no-search',
    shouldUseWeb: false,
    explicit: false,
    reason: 'The request can be answered from reasoning or the current context; no external lookup is needed.',
  };
}

export interface SearchQueryPlanItem {
  query: string;
  question: string;
  entities: string[];
  reason: string;
  expectedResultType: 'documentation' | 'article' | 'news' | 'paper' | 'reference' | 'general';
  freshness?: 'day' | 'week' | 'month' | 'year';
}

export interface SearchPlan {
  objective: string;
  decision: SearchDecision;
  queries: SearchQueryPlanItem[];
  rejected: Array<{ query: string; reasons: string[] }>;
  revisions: Array<{ from: string; to: string; reason: string }>;
}

function expectedTypeFor(text: string): SearchQueryPlanItem['expectedResultType'] {
  if (/\b(papers?|stud(y|ies)|journal|literature|arxiv|research)\b/i.test(text)) return 'paper';
  if (/\b(news|today|latest|breaking|election|price|weather|score)\b/i.test(text)) return 'news';
  if (/\b(docs?|documentation|api|reference|changelog|release\s+notes|install)\b/i.test(text)) return 'documentation';
  if (/\b(vs\.?|versus|compare|comparison|alternative)\b/i.test(text)) return 'article';
  if (/\b(what\s+is|who\s+is|define|definition|meaning)\b/i.test(text)) return 'reference';
  return 'general';
}

function freshnessFor(text: string): SearchQueryPlanItem['freshness'] | undefined {
  if (/\b(today|tonight|breaking|right\s+now|live)\b/i.test(text)) return 'week';
  if (/\b(latest|recent|this\s+week|newly|news)\b/i.test(text)) return 'month';
  if (/\b(current|this\s+year|20[2-9]\d)\b/i.test(text)) return 'year';
  return undefined;
}

function subjectPhrase(objective: string): string {
  const terms = meaningfulTerms(stripConversationalPrefix(objective));
  return terms.slice(0, 6).join(' ') || stripConversationalPrefix(objective).slice(0, 80);
}

/** Split a compound request into distinct sub-questions, keeping the subject. */
function splitSubQuestions(objective: string): string[] {
  const clean = stripConversationalPrefix(objective);
  const pieces = clean
    .split(/\n+|;\s*|\s+(?:and\s+also|and\s+compare|versus|vs\.?)\s+|\?\s+(?=[A-Z])/i)
    .map((piece) => piece.replace(/^(?:and|also|compare|research|investigate|find\s+out)\s+/i, '').trim())
    .filter((piece) => meaningfulTerms(piece).length >= 2);
  if (pieces.length <= 1) return [clean];
  return [...new Set([clean, ...pieces])].slice(0, 4);
}

export interface QueryValidation {
  ok: boolean;
  reasons: string[];
  revised?: string;
}

/**
 * Check a candidate query against the user's objective before execution.
 * Fails when it is malformed, too broad, or has lost the subject and named
 * entities. Returns a revised query that restores the subject when possible.
 */
export function validateSearchQuery(query: string, objective: string): QueryValidation {
  const clean = query.replace(/\s+/g, ' ').trim();
  const reasons: string[] = [];
  if (clean.length < 2) return { ok: false, reasons: ['The query is empty or too short.'] };
  if (clean.length > 300) reasons.push('The query is longer than 300 characters.');

  const queryTerms = new Set(meaningfulTerms(clean));
  const objectiveTerms = meaningfulTerms(stripConversationalPrefix(objective));
  const entities = namedEntities(stripConversationalPrefix(objective));

  if (queryTerms.size === 0) {
    return { ok: false, reasons: [...reasons, 'The query has no meaningful search terms.'] };
  }
  // A single generic word is too broad to answer a specific objective.
  if (queryTerms.size < 2 && (objectiveTerms.length >= 3 || entities.length > 0)) {
    reasons.push('The query is too broad for the objective.');
  }

  const entityMissing = entities.length > 0 && entities.some((entity) => {
    const bare = entity.replace(/^v/, '');
    return !clean.toLowerCase().includes(entity) && !clean.toLowerCase().includes(bare);
  });
  const subjectTerms = objectiveTerms.filter((term) => !STOP_WORDS.has(term));
  const overlap = subjectTerms.filter((term) => queryTerms.has(term));
  const requiredOverlap = subjectTerms.length >= 2 ? 1 : 0;

  if (overlap.length < requiredOverlap) {
    reasons.push(
      entities.length > 0
        ? 'The query dropped the subject and named entities of the request.'
        : 'The query shares no subject terms with the request.',
    );
  } else if (subjectTerms.length >= 4 && overlap.length < 2 && entityMissing) {
    reasons.push('The query covers too little of the request to answer it.');
  }

  if (reasons.length > 0) {
    const anchor = entities.length > 0 ? `${entities.slice(0, 2).join(' ')} ${subjectPhrase(objective)}` : subjectPhrase(objective);
    const existingLower = clean.toLowerCase();
    const tokensToAdd = anchor
      .split(/\s+/)
      .filter((token) => token && !existingLower.includes(token.toLowerCase()));
    if (tokensToAdd.length > 0) {
      const revised = `${tokensToAdd.join(' ')} ${clean}`.replace(/\s+/g, ' ').trim().slice(0, 300);
      return { ok: false, reasons, revised };
    }
  }
  return { ok: true, reasons };
}

export interface PlanSearchInput {
  /** The user's original request; the authority query relevance is judged against. */
  request: string;
  /** The specific objective, if the caller has one (defaults to the request). */
  objective?: string;
  /** Queries the model or caller proposed; empty derives them from the objective. */
  proposed?: readonly string[];
  decision?: SearchDecision;
  maxQueries?: number;
}

/**
 * Produce validated queries tied to the objective. Proposed queries that lose
 * the subject are revised; malformed or duplicate ones are dropped and
 * recorded. When no proposal exists, the planner derives queries from the
 * objective's own terms rather than turning the whole prompt into a query.
 */
export function planSearchQueries(input: PlanSearchInput): SearchPlan {
  const objective = (input.objective ?? input.request).replace(/\s+/g, ' ').trim();
  const decision = input.decision ?? decideSearch({ request: input.request });
  const maxQueries = Math.min(4, Math.max(1, input.maxQueries ?? (decision.kind === 'web-multi' || decision.kind === 'research' ? 3 : 1)));
  const entities = namedEntities(stripConversationalPrefix(objective));
  const rejected: SearchPlan['rejected'] = [];
  const revisions: SearchPlan['revisions'] = [];
  const queries: SearchQueryPlanItem[] = [];
  const seen = new Set<string>();

  const push = (raw: string, question: string): void => {
    const candidate = raw.replace(/\s+/g, ' ').trim();
    if (!candidate) return;
    const key = candidate.toLowerCase();
    if (seen.has(key)) {
      rejected.push({ query: candidate, reasons: ['Duplicate of a query already in the plan.'] });
      return;
    }
    const validation = validateSearchQuery(candidate, objective);
    let finalQuery = candidate;
    if (!validation.ok) {
      if (!validation.revised) {
        rejected.push({ query: candidate, reasons: validation.reasons });
        return;
      }
      finalQuery = validation.revised;
      revisions.push({ from: candidate, to: finalQuery, reason: validation.reasons.join(' ') });
    }
    const finalKey = finalQuery.toLowerCase();
    if (seen.has(finalKey)) {
      rejected.push({ query: candidate, reasons: ['Revised query duplicates one already in the plan.'] });
      return;
    }
    seen.add(finalKey);
    queries.push({
      query: finalQuery,
      question,
      entities,
      reason: `Answers: ${question.slice(0, 140)}`,
      expectedResultType: expectedTypeFor(objective),
      ...(freshnessFor(objective) ? { freshness: freshnessFor(objective) } : {}),
    });
  };

  const proposed = (input.proposed ?? []).map((query) => query.trim()).filter(Boolean);
  if (proposed.length > 0) {
    for (const query of proposed) {
      if (queries.length >= maxQueries) {
        rejected.push({ query, reasons: ['The search plan already has its maximum number of queries.'] });
        continue;
      }
      push(query, stripConversationalPrefix(objective));
    }
  } else {
    const subject = subjectPhrase(objective);
    const questions = decision.kind === 'web-multi' || decision.kind === 'research'
      ? splitSubQuestions(objective)
      : [stripConversationalPrefix(objective)];
    for (const question of questions) {
      if (queries.length >= maxQueries) break;
      const questionTerms = meaningfulTerms(question);
      const subjectTerms = new Set(subject.split(' '));
      const extra = questionTerms.filter((term) => !subjectTerms.has(term)).slice(0, 4);
      // Keep the subject first, then only the aspect terms of this sub-question.
      push([subject, ...extra].join(' '), question);
    }
  }

  return { objective, decision, queries, rejected, revisions };
}

export interface HitRelevance {
  relevant: boolean;
  score: number;
  reasons: string[];
}

function hitText(hit: Pick<SearchHit, 'title' | 'snippet' | 'url'>): string {
  return `${hit.title} ${hit.snippet} ${hit.url}`;
}

/**
 * Score one result against the objective and the query it came from. Provider
 * rank is a signal, not truth: a hit that shares none of the query's terms is
 * rejected even when the provider placed it first.
 */
export function evaluateHitRelevance(
  hit: Pick<SearchHit, 'title' | 'snippet' | 'url'>,
  query: string,
  objective: string,
): HitRelevance {
  const reasons: string[] = [];
  const haystack = hitText(hit).toLowerCase();
  const titleLower = hit.title.toLowerCase();
  const queryTerms = meaningfulTerms(query);
  const objectiveTerms = meaningfulTerms(stripConversationalPrefix(objective));
  const entities = namedEntities(stripConversationalPrefix(objective));
  const uniqueQuery = queryTerms.slice(0, 12);

  let matchedQuery = 0;
  let score = 0;
  for (const term of uniqueQuery) {
    if (titleLower.includes(term)) {
      matchedQuery += 1;
      score += 2.2;
    } else if (haystack.includes(term)) {
      matchedQuery += 1;
      score += 1.0;
    }
  }

  const queryCoverage = uniqueQuery.length > 0 ? matchedQuery / uniqueQuery.length : 0;
  score += queryCoverage * 2;

  let matchedObjective = 0;
  for (const term of objectiveTerms.slice(0, 16)) {
    if (haystack.includes(term)) matchedObjective += 1;
  }
  const objectiveCoverage = objectiveTerms.length > 0 ? matchedObjective / Math.min(objectiveTerms.length, 16) : 0;
  score += objectiveCoverage * 1.5;

  const entityHit = entities.filter((entity) => {
    const bare = entity.replace(/^v/, '');
    return haystack.includes(entity) || haystack.includes(bare);
  });
  if (entityHit.length > 0) score += 1.5 + entityHit.length * 0.4;

  const phrase = query.toLowerCase().trim();
  if (phrase.length >= 6 && titleLower.includes(phrase)) score += 1.5;

  if (matchedQuery === 0) reasons.push('The result shares no terms with the executed query.');
  if (uniqueQuery.length >= 3 && matchedQuery === 1 && entityHit.length === 0 && queryCoverage < 0.34) {
    reasons.push('The result covers too little of the query to answer it.');
  }
  if (entities.length > 0 && entityHit.length === 0 && matchedQuery < Math.max(2, uniqueQuery.length / 2)) {
    reasons.push('The result does not mention the subject or named entities of the request.');
  }

  const relevant = reasons.length === 0;
  return { relevant, score: Number(score.toFixed(4)), reasons };
}

export interface RelevanceFilterResult {
  kept: SearchHit[];
  rejected: Array<{ hit: SearchHit; reasons: string[]; score: number }>;
}

/**
 * Filter and rerank provider results against the real objective. Keeps
 * provider relevance as a small tie-breaker, not as the decision.
 */
export function filterHitsForRelevance(
  hits: readonly SearchHit[],
  query: string,
  objective: string,
): RelevanceFilterResult {
  const kept: Array<{ hit: SearchHit; total: number }> = [];
  const rejected: RelevanceFilterResult['rejected'] = [];
  for (const hit of hits) {
    const evaluation = evaluateHitRelevance(hit, query, objective);
    if (!evaluation.relevant) {
      rejected.push({ hit, reasons: evaluation.reasons, score: evaluation.score });
      continue;
    }
    const providerSignal = Number.isFinite(hit.score) ? Math.max(0, Math.min(2, hit.score)) * 0.25 : 0;
    kept.push({ hit: { ...hit, score: Number((evaluation.score + providerSignal).toFixed(4)) }, total: evaluation.score + providerSignal });
  }
  kept.sort((a, b) => b.total - a.total);
  return { kept: kept.map((entry) => entry.hit), rejected };
}
