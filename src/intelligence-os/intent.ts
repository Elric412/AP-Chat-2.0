/**
 * Mission Intent Router.
 *
 * One decision layer shared by browser and server conversation paths. It reads
 * the user's actual objective and conversation context, then decides which
 * runtime the work belongs in. The default implementation is deterministic and
 * structural: it scores objective complexity, dependency structure, persistence,
 * coordination, long-running work, outcome concreteness, uncertainty and risk.
 * A caller may inject a provider-agnostic model classifier, but a missing or
 * failing classifier never blocks ordinary chat.
 *
 * This module is pure and imports nothing from the execution kernel at runtime.
 */

import { z } from 'zod';
import type { EffectKind } from '../execution/types';
import { hashJson, type Ports } from './util';

export const MISSION_INTENT_VERSION = 'mission-intent/1';

export type IntentDecision =
  | 'respond'
  | 'execute_inline'
  | 'create_mission'
  | 'continue_mission'
  | 'clarify'
  | 'mission_control';

export type MissionControlAction = 'pause' | 'resume' | 'cancel' | 'retry' | 'replan' | 'inspect' | 'approve';

export interface IntentSignals {
  /** 0..1: how many independently meaningful objectives the outcome implies. */
  readonly objectiveComplexity: number;
  /** 0..1: does one part need another to finish first? */
  readonly dependencyStructure: number;
  /** 0..1: must work continue across turns, sessions or background runs? */
  readonly persistenceNeed: number;
  /** 0..1: multiple specialists, tools or execution paths required? */
  readonly coordinationNeed: number;
  /** 0..1: likely background execution, recovery or repeated validation? */
  readonly longRunning: number;
  /** 0..1: is there a concrete deliverable or measurable end state? */
  readonly outcomeConcrete: number;
  /** 0..1: can the objective be compiled without more information? */
  readonly uncertainty: number;
  /** 0..1: do the effects need approval or extra authorization? */
  readonly risk: number;
}

export interface MissionSummary {
  readonly missionId: string;
  readonly title: string;
  readonly desiredOutcome: string;
  readonly status: string;
  readonly lastInteractionAt: number | null;
}

export interface IntentContext {
  readonly tenantId: string;
  readonly userId: string;
  readonly conversationId: string | null;
  readonly messageId: string | null;
  /** The current user message, verbatim. */
  readonly text: string;
  /** Recent conversation turns, oldest first. Truncated by the caller. */
  readonly recentTurns?: readonly { readonly role: 'user' | 'assistant'; readonly text: string }[];
  /** Existing missions the sender may continue. */
  readonly missions?: readonly MissionSummary[];
  /** Effects the sender is already authorized to cause. */
  readonly authorizationCeiling?: EffectKind;
  /** True when the sender has a durable execution host available. */
  readonly hasDurableHost?: boolean;
}

export const intentSignalsSchema = z.object({
  objectiveComplexity: z.number().min(0).max(1),
  dependencyStructure: z.number().min(0).max(1),
  persistenceNeed: z.number().min(0).max(1),
  coordinationNeed: z.number().min(0).max(1),
  longRunning: z.number().min(0).max(1),
  outcomeConcrete: z.number().min(0).max(1),
  uncertainty: z.number().min(0).max(1),
  risk: z.number().min(0).max(1),
});

export const missionIntentDecisionSchema = z.object({
  version: z.literal(MISSION_INTENT_VERSION),
  decision: z.enum(['respond', 'execute_inline', 'create_mission', 'continue_mission', 'clarify', 'mission_control']),
  confidence: z.number().min(0).max(1),
  reasons: z.array(z.string().max(400)).max(12),
  signals: intentSignalsSchema,
  missionId: z.string().max(200).nullable(),
  missionControl: z.enum(['pause', 'resume', 'cancel', 'retry', 'replan', 'inspect', 'approve']).nullable(),
  persistence: z.enum(['none', 'conversation', 'mission']),
  authorization: z.object({
    maxEffect: z.enum(['read_only', 'idempotent_write', 'deduplicated_write', 'non_idempotent_write', 'compensatable']),
    requiredApprovals: z.array(z.string().max(200)).max(12),
  }),
  nextAction: z.string().max(600),
  clarification: z.object({ question: z.string().max(600), missing: z.array(z.string().max(120)).max(8) }).nullable(),
  fingerprint: z.string().min(1).max(64),
  source: z.enum(['deterministic', 'model', 'hybrid']),
});

export type MissionIntentDecision = z.infer<typeof missionIntentDecisionSchema>;

export interface ModelIntentClassifier {
  /**
   * Ask the configured provider for a structured decision. Must return the raw
   * object; this module validates it. Returning null means "no opinion".
   */
  classify(input: { readonly text: string; readonly context: IntentContext; readonly deterministic: MissionIntentDecision }): Promise<unknown | null>;
}

export interface RouteOptions {
  readonly ports: Ports;
  /** Optional provider-backed classifier; never required. */
  readonly classifier?: ModelIntentClassifier;
  /** Minimum confidence before automatic mission creation. */
  readonly missionThreshold?: number;
  /** Minimum confidence before clarification / mission control is acted on. */
  readonly clarifyThreshold?: number;
}

const MISSION_THRESHOLD = 0.62;
const CLARIFY_THRESHOLD = 0.55;

// ── Feature extraction ─────────────────────────────────────────────────────

const CONTROL_PATTERNS: ReadonlyArray<{ readonly action: MissionControlAction; readonly re: RegExp }> = [
  { action: 'pause', re: /\b(pause|suspend|hold)\b(?:\s+(?:the|this|that))?\s*(?:mission|work|objective|task)/i },
  { action: 'resume', re: /\b(resume|unpause|continue)\b(?:\s+(?:the|this|that))?\s*(?:mission|work|objective|task)/i },
  { action: 'cancel', re: /\b(cancel|abort|stop)\b(?:\s+(?:the|this|that))?\s*(?:mission|objective|task)/i },
  { action: 'retry', re: /\b(retry|re-run|rerun)\b(?:\s+(?:the|this|that))?\s*(?:objective|step|task)?/i },
  { action: 'replan', re: /\b(replan|re-plan|adjust the plan|change the plan)\b/i },
  { action: 'inspect', re: /\b(what(?:'s| is) the status|show (?:me )?(?:the )?mission|mission status|how(?:'s| is) the mission)\b/i },
  { action: 'approve', re: /\b(approve|authorize)\b(?:\s+(?:the|this|that))?\s*(?:pending|action|step|approval)/i },
];

const QUESTION_RE = /^(?:what|why|how|when|where|which|who|explain|describe|define|show me how|tell me|is|are|does|do|can you explain)\b/i;
const EDIT_RE = /\b(rename|fix|update|change|edit|refactor|tweak|adjust|add|remove|replace|move)\b/i;
const SIMPLE_TASK_RE = /\b(quick|small|tiny|one[-\s]?off|single|just|only|example|snippet|one function|this function|this file|rename|typo)\b/i;
const BRAINSTORM_RE = /\b(brainstorm|ideas|suggest(?:ions)?|options for|pros and cons)\b/i;
const PERSISTENCE_RE = /\b(continuously|continuation|ongoing|over the next|each day|every day|daily|weekly|monitor|keep (?:an eye|watch)|from now on|across sessions|in the background)\b/i;
const SEQUENCE_RE = /\b(then|after that|afterwards|followed by|once|before that|first[, ]|second[, ]|finally|phase \d|step \d)\b/gi;
const CONJUNCTION_RE = /\b(and|plus|also|along with|as well as)\b/gi;
const DELIVERABLE_RE = /\b(build|implement|create|develop|design|write|produce|generate|ship|launch|deploy|publish|migrate|refactor|release|prepare|compile|assemble|deliver|set up|integrate|research|compare|investigate|audit|analy[sz]e|test|validate|verify)\b/gi;
const RISK_RE = /\b(delete|drop|wipe|purge|destroy|force[-\s]?push|overwrite|rotate|revoke|charge|pay|transfer|deploy to production|send email|post publicly|irreversible|permanently)\b/i;
const APPROVAL_RE = /\b(publish|deploy|send|charge|pay|transfer|delete|drop|production|external|public)\b/i;
const VAGUE_RE = /\b(something|some stuff|whatever|as needed|appropriate|etc\.?|a bunch of things)\b/i;
const MULTI_DOMAIN_RE = /\b(authentication|database|api|frontend|backend|deployment|tests?|documentation|design|infrastructure|migration|monitoring|security|performance)\b/gi;

function words(text: string): string[] {
  return text.toLowerCase().match(/[a-z0-9][a-z0-9'_-]+/g) ?? [];
}

const STOP = new Set([
  'the', 'a', 'an', 'and', 'or', 'to', 'of', 'for', 'with', 'in', 'on', 'at', 'by', 'from', 'this', 'that',
  'these', 'those', 'it', 'its', 'is', 'are', 'be', 'been', 'was', 'were', 'i', 'you', 'we', 'me', 'my',
  'please', 'can', 'could', 'would', 'should', 'will', 'do', 'does', 'did', 'how', 'what', 'why', 'if',
  'then', 'so', 'as', 'into', 'about', 'all', 'some', 'any', 'has', 'have', 'had', 'not', 'but', 'also',
  'mission', 'task', 'work', 'project',
]);

function significant(text: string): string[] {
  return [...new Set(words(text).filter((word) => word.length > 2 && !STOP.has(word)))];
}

function countMatches(text: string, re: RegExp): number {
  const pattern = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
  return [...text.matchAll(pattern)].length;
}

function clamp01(value: number): number {
  if (Number.isNaN(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

export function extractSignals(text: string): IntentSignals {
  const trimmed = text.trim();
  const sequences = countMatches(trimmed, SEQUENCE_RE);
  const conjunctions = countMatches(trimmed, CONJUNCTION_RE);
  const deliverables = countMatches(trimmed, DELIVERABLE_RE);
  const domains = new Set([...trimmed.matchAll(new RegExp(MULTI_DOMAIN_RE.source, 'gi'))].map((m) => m[0].toLowerCase())).size;
  const sentences = trimmed.split(/[.!?\n]+/).filter((part) => part.trim().length > 0).length;
  const bullets = (trimmed.match(/(?:^|\n)\s*(?:[-*]|\d+[.)])\s+/g) ?? []).length;
  const persistence = PERSISTENCE_RE.test(trimmed);
  const risk = RISK_RE.test(trimmed);
  const vague = VAGUE_RE.test(trimmed);
  const question = QUESTION_RE.test(trimmed);
  const simple = SIMPLE_TASK_RE.test(trimmed);
  const brainstorm = BRAINSTORM_RE.test(trimmed);
  const concrete = /\b(so that|must|should|acceptance|verified|green|passing|working|complete|ready)\b|\.(?:ts|tsx|js|json|md|html)\b/i.test(trimmed);

  const deliverableLoad = Math.min(1, (deliverables + Math.max(0, sentences - 1) + Math.max(0, bullets - 1)) / 5);
  const domainLoad = Math.min(1, Math.max(domains, 1) / 3);
  const objectiveComplexity = clamp01(deliverableLoad * 0.55 + domainLoad * 0.45);
  const dependencyStructure = clamp01((sequences + conjunctions * 0.35 + Math.max(0, bullets - 1) * 0.5) / 3);
  const persistenceNeed = persistence ? 1 : sentenceCountAtLeast(trimmed, 3) ? 0.35 : 0.1;
  const coordinationNeed = clamp01((domains / 4) * 0.7 + Math.min(1, Math.max(0, sentences - 1) / 3) * 0.3);
  const longRunning = persistence ? 1 : clamp01(objectiveComplexity * 0.5 + dependencyStructure * 0.3);
  const outcomeConcrete = concrete ? 0.85 : deliverables > 0 ? 0.6 : question ? 0.2 : 0.4;
  const uncertainty = clamp01((vague ? 0.7 : 0) + (deliverables > 0 && !concrete ? 0.25 : 0) + (question ? 0.15 : 0));
  const riskScore = clamp01(risk ? 0.9 : APPROVAL_RE.test(trimmed) ? 0.45 : 0.05);
  const adjustedOutcome = simple || brainstorm ? Math.min(0.3, outcomeConcrete) : outcomeConcrete;
  const adjustedComplexity = question && deliverables === 0 ? Math.min(0.25, objectiveComplexity) : objectiveComplexity;
  return {
    objectiveComplexity: adjustedComplexity,
    dependencyStructure,
    persistenceNeed,
    coordinationNeed,
    longRunning,
    outcomeConcrete: adjustedOutcome,
    uncertainty,
    risk: riskScore,
  };
}

function sentenceCountAtLeast(text: string, count: number): boolean {
  return text.split(/[.!?\n]+/).filter((part) => part.trim().length > 0).length >= count;
}

/**
 * Cheap eligibility gate. It runs on every turn and must stay O(text). A false
 * positive only costs one deeper deterministic pass, never a model call.
 */
export function intentEligibilityGate(text: string, signals = extractSignals(text)): boolean {
  const trimmed = text.trim();
  if (trimmed.length < 12) return false;
  if (QUESTION_RE.test(trimmed) && countMatches(trimmed, DELIVERABLE_RE) === 0) return false;
  const domains = new Set([...trimmed.matchAll(new RegExp(MULTI_DOMAIN_RE.source, 'gi'))].map((match) => match[0].toLowerCase())).size;
  // A construction request that spans several subsystems is worth a deeper
  // pass even when its sentence count is small.
  if (domains >= 2 && countMatches(trimmed, DELIVERABLE_RE) >= 1) return true;
  const aggregate =
    signals.objectiveComplexity * 0.3 +
    signals.dependencyStructure * 0.15 +
    signals.persistenceNeed * 0.15 +
    signals.coordinationNeed * 0.15 +
    signals.longRunning * 0.1 +
    signals.outcomeConcrete * 0.15;
  return aggregate >= 0.35 || signals.persistenceNeed >= 0.9;
}

// ── Mission matching ───────────────────────────────────────────────────────

const FOLLOW_UP_RE = /\b(it|that|this mission|the mission|continue|carry on|next step|what(?:'s| is) left|pick up)\b/i;

function similarity(text: string, mission: MissionSummary): number {
  const message = new Set(significant(text));
  const target = new Set(significant(`${mission.title} ${mission.desiredOutcome}`));
  let shared = 0;
  for (const token of message) if (target.has(token)) shared += 1;
  if (shared === 0) return 0;
  // Jaccard on the union keeps a long mission description from matching everything.
  return shared / new Set([...message, ...target]).size;
}

export function matchMission(text: string, missions: readonly MissionSummary[]): { readonly mission: MissionSummary; readonly similarity: number } | null {
  const live = missions.filter((mission) => !['completed', 'cancelled', 'failed'].includes(mission.status));
  if (live.length === 0) return null;
  const followUp = FOLLOW_UP_RE.test(text);
  let best: { mission: MissionSummary; similarity: number } | null = null;
  for (const mission of live) {
    const score = similarity(text, mission);
    if (!best || score > best.similarity) best = { mission, similarity: score };
  }
  if (!best) return null;
  const threshold = followUp ? 0.2 : 0.34;
  return best.similarity >= threshold ? best : null;
}

// ── Decision ───────────────────────────────────────────────────────────────

export function fingerprintIntent(context: IntentContext): string {
  // Retries, reconnects and replayed provider responses share a fingerprint.
  return hashJson({
    tenant: context.tenantId,
    conversation: context.conversationId,
    text: context.text.trim().toLowerCase().replace(/\s+/g, ' '),
  });
}

function controlAction(text: string): MissionControlAction | null {
  for (const pattern of CONTROL_PATTERNS) {
    if (pattern.re.test(text)) return pattern.action;
  }
  return null;
}

function requiredApprovalsFor(text: string, maxEffect: EffectKind): string[] {
  if (maxEffect === 'read_only') return [];
  const approvals: string[] = [];
  if (/\b(publish(?:ing)?|post publicly|send email|send message)\b/i.test(text)) approvals.push('external_publish');
  if (/\b(deploy(?:ment|ed|ing|s)?|release to production|production)\b/i.test(text)) approvals.push('production_deploy');
  if (/\b(delete|drop|wipe|purge|destroy)\b/i.test(text)) approvals.push('destructive_change');
  if (/\b(pay|charge|transfer|purchase)\b/i.test(text)) approvals.push('financial_effect');
  return approvals;
}

function maxEffectFor(text: string): EffectKind {
  if (/\b(delete|drop|wipe|purge|destroy|force[-\s]?push|rotate credentials)\b/i.test(text)) return 'non_idempotent_write';
  if (/\b(deploy(?:ment|ed|ing|s)?|publish|send|charge|pay|transfer)\b/i.test(text)) return 'compensatable';
  return 'idempotent_write';
}

function buildDecision(input: {
  context: IntentContext;
  decision: IntentDecision;
  confidence: number;
  reasons: readonly string[];
  signals: IntentSignals;
  missionId?: string | null;
  missionControl?: MissionControlAction | null;
  clarification?: { question: string; missing: string[] } | null;
  source?: MissionIntentDecision['source'];
}): MissionIntentDecision {
  const maxEffect = maxEffectFor(input.context.text);
  const approvals = requiredApprovalsFor(input.context.text, maxEffect);
  const nextAction = nextActionFor(input.decision, input.missionId ?? null, input.missionControl ?? null);
  return missionIntentDecisionSchema.parse({
    version: MISSION_INTENT_VERSION,
    decision: input.decision,
    confidence: Number(input.confidence.toFixed(3)),
    reasons: [...input.reasons],
    signals: input.signals,
    missionId: input.missionId ?? null,
    missionControl: input.missionControl ?? null,
    persistence: input.decision === 'create_mission' || input.decision === 'continue_mission' ? 'mission' : input.decision === 'execute_inline' ? 'conversation' : 'none',
    authorization: { maxEffect, requiredApprovals: approvals },
    nextAction,
    clarification: input.clarification ?? null,
    fingerprint: fingerprintIntent(input.context),
    source: input.source ?? 'deterministic',
  });
}

function nextActionFor(decision: IntentDecision, missionId: string | null, control: MissionControlAction | null): string {
  switch (decision) {
    case 'respond':
      return 'answer in conversation';
    case 'execute_inline':
      return 'execute one bounded task in the current runtime';
    case 'create_mission':
      return 'compile a mission draft, validate the objective graph and begin orchestration';
    case 'continue_mission':
      return `attach the follow-up to mission ${missionId ?? '(unresolved)'} and continue orchestration`;
    case 'clarify':
      return 'ask one focused question before planning or consequential execution';
    case 'mission_control':
      return `${control ?? 'inspect'} mission ${missionId ?? '(unresolved)'}`;
    default:
      return 'answer in conversation';
  }
}

export function decideMissionIntent(context: IntentContext): MissionIntentDecision {
  const text = context.text.trim();
  const signals = extractSignals(text);
  const control = controlAction(text);
  const matched = matchMission(text, context.missions ?? []);

  if (control !== null) {
    return buildDecision({
      context,
      decision: 'mission_control',
      confidence: matched ? 0.9 : 0.72,
      reasons: [`explicit ${control} instruction`, matched ? `matched mission by intent similarity ${matched.similarity.toFixed(2)}` : 'no live mission matched'],
      signals,
      missionId: matched?.mission.missionId ?? null,
      missionControl: control,
    });
  }

  if (signals.uncertainty >= 0.6 && countMatches(text, DELIVERABLE_RE) > 0) {
    return buildDecision({
      context,
      decision: 'clarify',
      confidence: 0.72,
      reasons: ['the objective names work but leaves the deliverable undefined'],
      signals,
      clarification: {
        question: 'What exact deliverable and done condition should this produce?',
        missing: ['deliverable', 'acceptance criteria'],
      },
    });
  }

  if (matched && FOLLOW_UP_RE.test(text) && signals.objectiveComplexity < 0.75) {
    return buildDecision({
      context,
      decision: 'continue_mission',
      confidence: Math.min(0.92, 0.55 + matched.similarity),
      reasons: ['follow-up language plus shared intent with an existing mission', `matched ${matched.mission.missionId}`],
      signals,
      missionId: matched.mission.missionId,
    });
  }

  const aggregate =
    signals.objectiveComplexity * 0.28 +
    signals.dependencyStructure * 0.16 +
    signals.persistenceNeed * 0.16 +
    signals.coordinationNeed * 0.14 +
    signals.longRunning * 0.12 +
    signals.outcomeConcrete * 0.14;

  if (signals.risk >= 0.9 && signals.uncertainty >= 0.5) {
    return buildDecision({
      context,
      decision: 'clarify',
      confidence: 0.78,
      reasons: ['irreversible effect requested without a defined target or scope'],
      signals,
      clarification: {
        question: 'Which exact target should this irreversible action affect, and what must stay untouched?',
        missing: ['target', 'scope'],
      },
    });
  }

  const domains = new Set([...text.matchAll(new RegExp(MULTI_DOMAIN_RE.source, 'gi'))].map((match) => match[0].toLowerCase())).size;
  const deliverables = countMatches(text, DELIVERABLE_RE);
  // Structural mission signals that do not depend on sentence length.
  const multiDomainConstruction = domains >= 3 && deliverables >= 1 && !QUESTION_RE.test(text) && !SIMPLE_TASK_RE.test(text) && !BRAINSTORM_RE.test(text);
  const persistentWork = signals.persistenceNeed >= 0.9 && signals.outcomeConcrete >= 0.3;
  const eligible = intentEligibilityGate(text, signals);
  if (eligible && (aggregate >= MISSION_THRESHOLD || multiDomainConstruction || persistentWork)) {
    return buildDecision({
      context,
      decision: 'create_mission',
      confidence: Math.min(0.95, Math.max(aggregate + 0.1, 0.68)),
      reasons: [
        `${signals.objectiveComplexity >= 0.5 ? 'multiple' : 'a'} deliverable objective`,
        signals.persistenceNeed >= 0.5 ? 'work must continue beyond one turn' : 'work benefits from durable coordination',
        signals.dependencyStructure >= 0.4 ? 'objectives have dependencies' : 'objectives can be sequenced safely',
      ],
      signals,
    });
  }

  if (
    signals.objectiveComplexity >= 0.3 ||
    signals.dependencyStructure >= 0.3 ||
    (EDIT_RE.test(text) && !QUESTION_RE.test(text) && !BRAINSTORM_RE.test(text))
  ) {
    return buildDecision({
      context,
      decision: 'execute_inline',
      confidence: 0.7,
      reasons: ['bounded work that one runtime can finish'],
      signals,
    });
  }

  return buildDecision({
    context,
    decision: 'respond',
    confidence: 0.85,
    reasons: ['conversational request with no persistent coordination need'],
    signals,
  });
}

/**
 * Route a turn. The deterministic decision is authoritative unless a caller
 * injected a model classifier that returns a schema-valid, more confident
 * decision. Any classifier error falls back to the deterministic result.
 */
export async function routeMissionIntent(context: IntentContext, options: RouteOptions): Promise<MissionIntentDecision> {
  const deterministic = decideMissionIntent(context);
  const classifier = options.classifier;
  if (!classifier) return deterministic;
  if (!intentEligibilityGate(context.text)) return deterministic;
  try {
    const raw = await classifier.classify({ text: context.text, context, deterministic });
    if (raw === null) return deterministic;
    const parsed = missionIntentDecisionSchema.safeParse(raw);
    if (!parsed.success) return deterministic;
    // A classifier may raise confidence, never invent a mission without one.
    if (parsed.data.decision === 'create_mission' && parsed.data.confidence < (options.missionThreshold ?? MISSION_THRESHOLD)) {
      return deterministic;
    }
    if (parsed.data.confidence < deterministic.confidence) return deterministic;
    return { ...parsed.data, fingerprint: deterministic.fingerprint, source: 'hybrid' };
  } catch {
    return deterministic;
  }
}

export const DECISION_THRESHOLDS = Object.freeze({ mission: MISSION_THRESHOLD, clarify: CLARIFY_THRESHOLD });
