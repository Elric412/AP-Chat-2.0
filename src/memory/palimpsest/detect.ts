/**
 * Deterministic memory detection.
 *
 * The model is an optional enrichment, not the only way to learn. This module
 * turns explicit, first-person statements into claim proposals using rules, so
 * a fresh install starts learning on the first turn with no API key, no extra
 * latency and no token cost.
 *
 * Precision is deliberately favoured over recall. A missed preference costs
 * one less useful prompt; a false fact becomes a wrong belief the user has to
 * find and delete. Every rule therefore requires a first-person cue, refuses
 * questions, hypotheticals, third-party statements and secrets, and keeps the
 * object short enough to be re-used.
 */

import type { ClaimProposal } from './extract';
import type { LedgerEvent, Volatility } from './types';

export interface DetectionEvent {
  id: string;
  seq: number;
  text: string;
  occurredAt: string;
}

export interface DetectedMemory {
  proposal: ClaimProposal;
  importance: number;
  reason: string;
}

export interface DetectionOptions {
  /** Ignore statements that look hypothetical unless the rule opts in. */
  allowHypothetical?: boolean;
  maxClaims?: number;
  /** Previous user message, used to resolve "Actually, Berlin." across turns. */
  contextText?: string;
}

type RuleKind =
  | 'preference'
  | 'dislike'
  | 'tool'
  | 'project'
  | 'goal'
  | 'role'
  | 'employer'
  | 'location'
  | 'constraint'
  | 'status'
  | 'note'
  | 'diet'
  | 'relationship';

interface Rule {
  kind: RuleKind;
  predicate: string;
  /** Cue that identifies the statement. Must be first-person or imperative. */
  cue: RegExp;
  confidence: number;
  volatility: Volatility;
  allowHypothetical?: boolean;
  /** Restrict the object to these words (used for roles). */
  requireObject?: RegExp;
  /** Reject the object when it starts with one of these (usually requests). */
  rejectObjectStart?: RegExp;
  /**
   * Capture group holding a named entity that becomes the claim's subject.
   * "My teammate Priya owns billing" is a fact about Priya, not about the user.
   */
  subjectCapture?: number;
  /**
   * The statement is *about* a third party but authored by the user, so the
   * third-party filter (which rejects statements the user attributes to someone
   * else) does not apply. The claim's trust still comes from the user's event.
   */
  allowThirdPartySubject?: boolean;
  /** Capture group that *is* the object (e.g. a project name), instead of the clause after the cue. */
  objectCapture?: number;
}

const RULES: readonly Rule[] = [
  {
    kind: 'preference',
    predicate: 'prefers',
    cue: /\b(?:i|we)\s+(?:really\s+|usually\s+|definitely\s+|strongly\s+|generally\s+)?(?:prefer|like|love|enjoy|favour|favor|am a fan of)\b/i,
    confidence: 0.84,
    volatility: 'durable',
  },
  {
    kind: 'preference',
    predicate: 'prefers',
    cue: /\b(?:i'?d|i would)\s+(?:much\s+)?(?:prefer|rather|like|love)\b/i,
    confidence: 0.8,
    volatility: 'durable',
    allowHypothetical: true,
  },
  {
    kind: 'dislike',
    predicate: 'dislikes',
    cue: /\b(?:i|we)\s+(?:really\s+|usually\s+|definitely\s+)?(?:don'?t\s+(?:really\s+)?like|do not like|dislike|hate|can'?t stand|avoid|am not a fan of)\b/i,
    confidence: 0.84,
    volatility: 'durable',
  },
  {
    kind: 'dislike',
    predicate: 'dislikes',
    cue: /\b(?:i|we)\s+never\s+(?:use|write|touch|reach for)\b/i,
    confidence: 0.8,
    volatility: 'slow',
  },
  {
    kind: 'tool',
    predicate: 'stopped_using',
    cue: /\b(?:i|we)\s+(?:have\s+)?(?:stopped using|moved off|switched (?:away )?from|dropped|no longer use)\b/i,
    confidence: 0.8,
    volatility: 'slow',
  },
  {
    kind: 'tool',
    predicate: 'uses_tool',
    cue: /\b(?:i|we)\s+(?:mostly\s+|usually\s+|generally\s+|currently\s+|now\s+)?(?:use|work with|code in|write in|build with|develop with|run)\b/i,
    confidence: 0.8,
    volatility: 'slow',
    rejectObjectStart: /^(?:it|that|this|them|those|these)\b/i,
  },
  {
    // "Detent is a coding harness project I'm working on." names the project
    // first; the ordinary cue below only captures what follows the verb.
    kind: 'project',
    predicate: 'works_on',
    cue: /\b([A-Z][A-Za-z0-9]*(?:[-_.][A-Za-z0-9]+)*)\s+is\s+(?:a|an|my|the)\s+(?:[a-z][\w-]*\s+){0,3}(?:project|app|application|service|tool|harness|codebase|library|platform|product|website|engine)\b/i,
    confidence: 0.86,
    volatility: 'slow',
    objectCapture: 1,
    allowThirdPartySubject: true,
    rejectObjectStart: /^(?:it|that|this|them|those|these)\b/i,
  },
  {
    kind: 'project',
    predicate: 'works_on',
    cue: /\b(?:i'?m|i am|we'?re|we are)\s+(?:currently\s+|now\s+|still\s+)?(?:working on|building|developing|creating|shipping|maintaining|rewriting|migrating)\b/i,
    confidence: 0.82,
    volatility: 'slow',
    rejectObjectStart: /^(?:it|that|this|them|those|these)\b/i,
  },
  {
    kind: 'goal',
    predicate: 'goal',
    cue: /\b(?:my (?:main |primary |long[- ]term )?goal is|my objective is|i(?:'ve| have) decided to|i plan to|i'?m planning to|i intend to|i aim to)\b/i,
    confidence: 0.75,
    volatility: 'durable',
    allowHypothetical: true,
    rejectObjectStart: /^(?:it|that|this|them|those|these)\b/i,
  },
  {
    kind: 'goal',
    predicate: 'aspiration',
    cue: /\b(?:i want to|i'?d like to|i hope to|i'?m trying to|i'?m learning)\b/i,
    confidence: 0.66,
    volatility: 'durable',
    allowHypothetical: true,
    rejectObjectStart: /^(?:it|that|this|them|those|these)\b/i,
  },
  {
    kind: 'goal',
    predicate: 'aspiration',
    cue: /\b(?:i'?m|i am)\s+(?:thinking about|considering)\b/i,
    confidence: 0.48,
    volatility: 'transient',
    allowHypothetical: true,
  },
  {
    kind: 'role',
    predicate: 'has_role',
    cue: /\b(?:i'?m|i am|i work as)\s+(?:a|an)\s+/i,
    confidence: 0.85,
    volatility: 'slow',
    requireObject: /\b(?:developer|engineer|designer|manager|director|founder|writer|researcher|scientist|analyst|consultant|teacher|student|professor|architect|devops|sre|marketer|artist)\b/i,
  },
  {
    kind: 'employer',
    predicate: 'works_at',
    cue: /\b(?:i work at|i work for|i'?m at|i am at|employed (?:at|by)|my company is)\b/i,
    confidence: 0.85,
    volatility: 'slow',
  },
  {
    kind: 'location',
    predicate: 'lives_in',
    cue: /\b(?:i live in|i'?m based in|i am based in|i'?m located in|i moved to|i'?m living in)\b/i,
    confidence: 0.88,
    volatility: 'slow',
  },
  {
    kind: 'constraint',
    predicate: 'constraint:never',
    cue: /^\s*(?:please\s+)?(?:never|don'?t ever|do not ever)\s+/i,
    confidence: 0.9,
    volatility: 'durable',
  },
  {
    kind: 'preference',
    predicate: 'prefers',
    cue: /^\s*(?:please\s+)?always\s+(?:use|write|format|answer|reply|respond|keep|avoid|include|add|explain)\b/i,
    confidence: 0.82,
    volatility: 'durable',
  },
  {
    kind: 'status',
    predicate: 'current_status',
    cue: /\b(?:i'?m|i am|we'?re|we are)\s+(?:currently\s+|right now\s+)?(?:debugging|working through|stuck on|blocked on|waiting on|reviewing|testing|refactoring|migrating|prototyping)\b/i,
    confidence: 0.6,
    volatility: 'transient',
  },
  {
    kind: 'note',
    predicate: 'note',
    cue: /\b(?:my (?:time ?zone|editor|operating system|os|shell|keyboard|setup|dog|cat) is|my (?:time ?zone|editor|operating system|os|shell) is|i have a (?:dog|cat) named)\b/i,
    confidence: 0.65,
    volatility: 'durable',
  },
  {
    // Copular self-description is how people actually state a diet: "I'm
    // vegetarian", "we are pescatarian now". The lookahead keeps it from
    // swallowing "I'm a backend engineer" (that is the role rule).
    kind: 'diet',
    predicate: 'diet',
    cue: /\b(?:i'?m|i am|we'?re|we are)\s+(?:now\s+|currently\s+|still\s+|mostly\s+)?(?:a\s+|an\s+)?(?=(?:vegetarian|vegan|pescatarian|omnivore|carnivore|plant[- ]based|gluten[- ]free|dairy[- ]free|keto|halal|kosher)\b)/i,
    confidence: 0.88,
    volatility: 'durable',
  },
  {
    // A hard technical constraint on the work, not on the assistant's conduct:
    // "our project must stay on Node 22". It belongs to a project, so it is
    // recalled for technical turns instead of every turn.
    kind: 'constraint',
    predicate: 'project_constraint',
    cue: /\b(?:(?:our|my|the)\s+(?:project|app|service|codebase|repo|stack|api|platform)|we|i)\s+(?:must|need to|have to|has to)\s+(?:stay|remain|keep|stick)\s+(?:on|with|to)\s+/i,
    confidence: 0.82,
    volatility: 'durable',
    allowThirdPartySubject: true,
  },
  {
    // An ownership fact names its subject. Case-sensitive on purpose: a name is
    // capitalised, and matching it loosely would turn "my teammate said ..."
    // into an entity.
    kind: 'relationship',
    predicate: 'owns',
    cue: /\b[Mm]y\s+(?:teammate|colleague|coworker|co-?founder|manager|lead|boss)\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)\s+(?:owns|leads|runs|maintains|handles|is responsible for|builds|built)\s+/,
    confidence: 0.85,
    volatility: 'slow',
    subjectCapture: 1,
    allowThirdPartySubject: true,
  },
];

const CORRECTION_MARKER = /\b(?:actually|correction|scratch that|i changed my mind|on second thought|no,?\s+i meant)\b[:,]?/i;
const TEMPORARY_MARKER = /\b(?:right now|for now|at the moment|this week|this month|these days|temporarily|currently)\b/i;
const HYPOTHETICAL = /\b(?:if|might|maybe|perhaps|hypothetically|in theory|someday|one day|probably)\b/i;
const SOFT_MODAL = /\b(?:would|could)\b/i;
const THIRD_PARTY = /\b(?:my (?:friend|friends|colleague|boss|manager|wife|husband|partner|son|daughter|team|brother|sister)|he|she|they)\b/i;

const SECRET = /\b(?:password|passcode|api[_ -]?key|secret|credential|access token|private key|credit card|cvv|iban|routing number|social security)\b/i;
const EMAIL = /\b[\w.+-]+@[\w-]+\.[\w.]+\b/;
const LONG_DIGITS = /\b\d{12,}\b/;

/** Facets turn many-valued preferences into replaceable slots. */
const SLOTS: readonly { match: RegExp; slot: string }[] = [
  { match: /\b(?:tabs?|spaces?)\b.*\b(?:indent|indentation)\b|\b(?:indent|indentation)\b.*\b(?:tabs?|spaces?)\b|\b(?:2|4|two|four)[- ]space\b/i, slot: 'indentation' },
  { match: /\b(?:tabs?|spaces?)\b/i, slot: 'indentation' },
  { match: /\b(?:node(?:\.?js)?|deno|bun)\s*v?\d+/i, slot: 'runtime' },
  { match: /\b(pnpm|npm|yarn|bun)\b/i, slot: 'package_manager' },
  { match: /\b(typescript|javascript|python|rust|golang|go|java|c\+\+|c#|ruby|php|swift|kotlin)\b/i, slot: 'language' },
  { match: /\b(react|vue|svelte|angular|next\.?js|nuxt|astro|solidjs|solid)\b/i, slot: 'framework' },
  { match: /\b(postgres(?:ql)?|mysql|sqlite|mongodb|redis|dynamodb|supabase|firebase)\b/i, slot: 'database' },
  { match: /\b(vs ?code|visual studio code|neovim|vim|emacs|jetbrains|intellij|zed)\b/i, slot: 'editor' },
  { match: /\b(?:dark|light)\s*(?:mode|theme)\b/i, slot: 'theme' },
  { match: /\b(metric|imperial)\b/i, slot: 'units' },
  { match: /\b(?:concise|brief|short|detailed|thorough|bullet points?|step by step)\b/i, slot: 'answer_style' },
  { match: /\b(macos|linux|windows|ubuntu|arch|fedora|debian)\b/i, slot: 'os' },
  { match: /\b(vitest|jest|playwright|cypress|pytest|mocha)\b/i, slot: 'testing' },
  { match: /\b(tailwind|css|scss|styled[- ]components|css modules)\b/i, slot: 'styling' },
];

/**
 * Detect every memory worth considering in one user message.
 *
 * Each proposal cites the ledger event it came from. No span is guessed: the
 * deterministic path cites the event, and the validator accepts an event-only
 * citation, so a text normalisation can never invalidate the evidence.
 */
export function detectMemories(
  event: DetectionEvent,
  options: DetectionOptions = {},
): DetectedMemory[] {
  const text = event.text;
  if (!text.trim() || isQuestion(text)) return [];
  const imperative = /^\s*(?:please\s+)?(?:never|don'?t ever|always)\b/i.test(text);
  if (!hasFirstPersonSignal(text) && !imperative) return [];
  if (SECRET.test(text)) return [];

  const maxClaims = options.maxClaims ?? 4;
  const correction = CORRECTION_MARKER.test(text);
  const detected: DetectedMemory[] = [];
  const consumed: Array<[number, number]> = [];
  const globalTemporary = TEMPORARY_MARKER.test(text);

  for (const rule of RULES) {
    if (detected.length >= maxClaims) break;
    const cue = rule.cue.exec(text);
    if (!cue) continue;

    const cueStart = cue.index;
    const cueEnd = cueStart + cue[0].length;
    if (overlaps(consumed, cueStart, cueEnd)) continue;

    const sentence = sentenceAround(text, cueStart);
    if (!rule.allowHypothetical && !options.allowHypothetical && isHypothetical(sentence)) continue;
    if (usesThirdParty(sentence, rule)) continue;
    if (isNegatedBefore(text, cueStart, rule)) continue;

    const rawClause = clauseFrom(text, cueEnd);
    const rawObject = rule.objectCapture !== undefined ? (cue[rule.objectCapture] ?? '') : rawClause.text;
    const object = cleanObject(rawObject);
    if (!object) continue;
    if (rule.rejectObjectStart?.test(object)) continue;
    if (rule.requireObject && !rule.requireObject.test(object)) continue;
    if (!isUsefulObject(object)) continue;

    const volatility = globalTemporary && rule.volatility !== 'permanent' ? 'transient' : rule.volatility;
    const slot = inferSlot(`${object} ${sentence}`, rule);
    const confidence = clamp01(rule.confidence + (correction ? 0.06 : 0) - (volatility === 'transient' ? 0.05 : 0));

    const subjectName = rule.subjectCapture !== undefined ? cue[rule.subjectCapture]?.trim() : undefined;
    detected.push(makeMemory({
      event,
      predicate: rule.predicate,
      object,
      confidence,
      volatility,
      slot,
      kind: rule.kind,
      correction,
      explicit: hasExplicitRemember(text),
      ...(subjectName ? { subject: { name: subjectName, kind: 'person' } } : {}),
    }));
    consumed.push([cueStart, Math.max(cueEnd, cueEnd + rawClause.text.length)]);
  }

  // A correction without a repeated cue ("... Lisbon. Actually, Berlin." or a
  // following "No, I meant Berlin") inherits the predicate of the statement it
  // corrects. Without this, the most common correction shape is ignored.
  if (correction) {
    const marker = CORRECTION_MARKER.exec(text);
    if (marker) {
      const tail = text.slice(marker.index + marker[0].length);
      const tailHasCue = RULES.some((rule) => rule.cue.test(tail));
      const value = tailHasCue ? '' : cleanObject(clauseFrom(tail, 0).text);
      if (value && isUsefulObject(value) && !detected.some((item) => String(item.proposal.object.value).toLowerCase() === value.toLowerCase())) {
        const previous = previousSentence(text, marker.index) ?? options.contextText;
        const lastDetected = detected[detected.length - 1];
        const inherited = lastDetected
          ? RULES.find((rule) => rule.predicate === lastDetected.proposal.predicate)
          : previous
            ? RULES.find((rule) => rule.cue.test(previous))
            : undefined;
        if (inherited) {
          detected.push(makeMemory({
            event,
            predicate: inherited.predicate,
            object: value,
            confidence: clamp01(inherited.confidence + 0.05),
            volatility: inherited.volatility,
            slot: inferSlot(`${value} ${previous ?? ''}`, inherited),
            kind: inherited.kind,
            correction: true,
            explicit: false,
          }));
        }
      }
    }
  }

  // "Remember that ..." with no recognised predicate is still an explicit
  // request. Only a first-person fact is stored; a task reminder is not.
  if (detected.length === 0 && hasExplicitRemember(text)) {
    const match = /\bremember (?:that )?(.+)$/i.exec(text);
    const value = match ? cleanObject(match[1]) : '';
    if (value && /^(?:i|my|we|our)\b/i.test(value) && isUsefulObject(value)) {
      detected.push(makeMemory({
        event,
        predicate: 'note',
        object: value,
        confidence: 0.9,
        volatility: 'durable',
        slot: undefined,
        kind: 'note',
        correction: false,
        explicit: true,
      }));
    }
  }

  return dedupeDetected(detected);
}

function makeMemory(input: {
  event: DetectionEvent;
  predicate: string;
  object: string;
  confidence: number;
  volatility: Volatility;
  slot: string | undefined;
  kind: RuleKind;
  correction: boolean;
  explicit: boolean;
  subject?: { name: string; kind: string };
}): DetectedMemory {
  const durability: Record<Volatility, number> = {
    permanent: 1,
    durable: 0.9,
    slow: 0.75,
    transient: 0.42,
    ephemeral: 0.25,
  };
  const importance = clamp01(
    0.3 +
      0.3 * input.confidence +
      0.25 * durability[input.volatility] +
      (input.explicit ? 0.15 : 0) +
      (input.correction ? 0.1 : 0) +
      (input.kind === 'constraint' ? 0.1 : 0),
  );

  return {
    reason: `${input.kind}${input.correction ? ' (correction)' : ''}${input.slot ? ` [${input.slot}]` : ''}`,
    importance,
    proposal: {
      subject: input.subject ?? { name: 'User', kind: 'person' },
      predicate: input.predicate,
      ...(input.slot ? { slot: input.slot } : {}),
      object: { type: 'string', value: input.object },
      claimantEventId: input.event.id,
      evidence: [{ eventId: input.event.id }],
      confidence: input.confidence,
      importance,
      volatility: input.volatility,
      ...(input.volatility !== defaultVolatility(input.predicate)
        ? { volatilityJustification: `Detected ${input.kind} cue (${input.volatility}).` }
        : {}),
    },
  };
}

function defaultVolatility(predicate: string): Volatility {
  switch (predicate) {
    case 'lives_in':
    case 'works_at':
    case 'has_role':
    case 'owns':
      return 'slow';
    case 'diet':
    case 'project_constraint':
      return 'durable';
    case 'prefers':
    case 'dislikes':
    case 'constraint:never':
    case 'goal':
    case 'aspiration':
    case 'note':
      return 'durable';
    case 'uses_tool':
    case 'stopped_using':
    case 'works_on':
    case 'project_uses':
      return 'slow';
    case 'current_status':
      return 'transient';
    default:
      return 'durable';
  }
}

function dedupeDetected(items: DetectedMemory[]): DetectedMemory[] {
  const seen = new Set<string>();
  const output: DetectedMemory[] = [];
  for (const item of items) {
    const key = `${item.proposal.predicate}:${item.proposal.slot ?? ''}:${String(item.proposal.object.value).toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    output.push(item);
  }
  return output;
}

/** Detect across a batch of evidence events, in ledger order. */
export function detectMemoriesForEvents(
  events: readonly DetectionEvent[],
  options: DetectionOptions = {},
): DetectedMemory[] {
  let previous: string | undefined = options.contextText;
  return events.flatMap((event) => {
    const detected = detectMemories(event, { ...options, ...(previous ? { contextText: previous } : {}) });
    previous = event.text;
    return detected;
  });
}

export function detectionEventFor(event: LedgerEvent): DetectionEvent | null {
  if (event.principal.kind !== 'user' || !event.contentText) return null;
  return {
    id: event.id,
    seq: event.seq,
    text: event.contentText,
    occurredAt: event.occurredAt,
  };
}

function inferSlot(text: string, rule: Rule): string | undefined {
  if (rule.kind === 'goal' && /\b(?:my (?:main |primary |long[- ]term )?goal is|my objective is|i(?:'ve| have) decided to)\b/i.test(text)) {
    return 'primary_goal';
  }
  // Diet is one replaceable facet: a correction must supersede, not accumulate.
  if (rule.kind === 'diet') return 'diet';
  if (rule.predicate === 'owns') return undefined;
  // A standing "never X" rule has no facet; a project constraint does: its
  // technology slot is what lets "Node 22" replace "Node 20".
  if (rule.predicate === 'constraint:never') return undefined;
  const match = SLOTS.find((entry) => entry.match.test(text));
  return match?.slot;
}

function cleanObject(raw: string): string {
  let value = raw.replace(/^[\s:;,.!?—–-]+/, '').trim();
  value = value.replace(/^(?:that|to|about|for|with)\s+/i, '');
  // Drop trailing justification and coordination: the fact is the head.
  value = value.replace(/\s+(?:because|since|although|though|but)\s+.*$/i, '');
  value = value.replace(/,\s*(?:but|however|although|though)\b.*$/i, '');
  // "pescatarian rather than vegetarian" states one value plus an exclusion.
  value = value.replace(/\s+(?:rather than|instead of)\s+.*$/i, '');
  value = value.replace(/\s+(?:for now|right now|at the moment|these days)$/i, '');
  value = value.replace(/\s+(?:now|today|currently)$/i, '');
  value = value.replace(/[.!?。]+$/g, '').trim();
  value = value.replace(/^["'`“”]+|["'`“”]+$/g, '').trim();
  return value.replace(/\s+/g, ' ');
}

function clauseFrom(text: string, start: number): { text: string; start: number } {
  const rest = text.slice(start);
  // ", so ..." and ", because ..." are justifications, not part of the value.
  const terminator = /[.!?;\n]|,\s*(?:but|however|although|though|so|because|since)\b/.exec(rest);
  const body = terminator ? rest.slice(0, terminator.index) : rest;
  return { text: body, start };
}

function sentenceAround(text: string, index: number): string {
  const before = text.slice(0, index);
  const start = Math.max(
    before.lastIndexOf('. ') + 2,
    before.lastIndexOf('\n') + 1,
    before.lastIndexOf('? ') + 2,
    before.lastIndexOf('! ') + 2,
    0,
  );
  const after = text.slice(index);
  const end = /[.!?\n]/.exec(after);
  return text.slice(start, end ? index + end.index : text.length);
}

function previousSentence(text: string, index: number): string | null {
  const before = text.slice(0, index).trim();
  if (!before) return null;
  const match = /([^.!?\n]+[.!?]?)\s*$/.exec(before);
  return match ? match[1] : null;
}

function isQuestion(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed.endsWith('?')) return false;
  // "Can you ...?" is a request, not a fact. A rhetorical question that
  // contains a first-person preference is not worth the false-positive risk.
  return true;
}

function isHypothetical(sentence: string): boolean {
  if (HYPOTHETICAL.test(sentence)) return true;
  return SOFT_MODAL.test(sentence) && !/\b(?:would (?:prefer|like|love|rather)|i'?d (?:prefer|like|love|rather))\b/i.test(sentence);
}

function usesThirdParty(sentence: string, rule: Rule): boolean {
  // Constraints are the user's own rule, and an ownership fact is *about* a
  // named third party while still being the user's assertion.
  if (rule.kind === 'constraint' || rule.allowThirdPartySubject) return false;
  return THIRD_PARTY.test(sentence) && !/\b(?:i|we|my|our)\b/i.test(sentence.replace(THIRD_PARTY, ''));
}

function isNegatedBefore(text: string, cueStart: number, rule: Rule): boolean {
  if (rule.kind === 'dislike' || rule.kind === 'constraint') return false;
  const window = text.slice(Math.max(0, cueStart - 30), cueStart);
  return /\b(?:don'?t|do not|not really|never)\b/i.test(window);
}

function hasFirstPersonSignal(text: string): boolean {
  return /\b(?:i|i'?m|i'?ve|i'?d|my|me|we|we'?re|our)\b/i.test(text);
}

function isUsefulObject(object: string): boolean {
  if (object.length < 2 || object.length > 120) return false;
  if (object.split(/\s+/).length > 16) return false;
  if (SECRET.test(object) || EMAIL.test(object) || LONG_DIGITS.test(object)) return false;
  if (/^(?:it|that|this|them|those|these|something|anything|stuff|things?)$/i.test(object)) return false;
  if (/^(?:https?:|www\.)/i.test(object)) return false;
  // A request to the assistant is not a user fact.
  if (/^(?:can you|could you|please|help me|write me|give me|show me)\b/i.test(object)) return false;
  return true;
}

function overlaps(consumed: Array<[number, number]>, start: number, end: number): boolean {
  return consumed.some(([from, to]) => start < to && end > from);
}

export function hasExplicitRemember(text: string): boolean {
  return /\b(?:remember (?:that )?|don'?t forget (?:that )?|keep in mind (?:that )?|note that)\b/i.test(text);
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, Number.isFinite(value) ? value : 0));
}
