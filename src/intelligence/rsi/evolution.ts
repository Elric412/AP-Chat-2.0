/**
 * Native TypeScript reflective evolutionary optimisation (GEPA-inspired).
 *
 * Principles adapted from GEPA (arXiv:2507.19457) without importing the Python
 * package:
 *   - evaluate candidates on complete execution outcomes (not scalar reward);
 *   - reflect on the feedback of failing cases to create targeted mutations;
 *   - preserve candidate ancestry and a bounded population;
 *   - select parents across a Pareto frontier (complementary strengths survive);
 *   - merge complementary strengths safely (every merged genome is validated);
 *   - share validated lessons across candidates with full provenance;
 *   - enforce a strict evaluation budget.
 */

import { uuidv7 } from '../../lib/uuid';
import type { HarnessKnob, TaskCategory } from '../types';
import type { PolicyPatch, StrategyPatchValue } from '../types';
import { KNOB_SPECS, validatePatch } from './catalog';
import type { InstructionPayload } from './artifacts';
import {
  DEFAULT_OBJECTIVES,
  paretoFront,
  selectParetoParents,
  type NormalizedObjectiveVector,
  type ObjectiveDefinition,
  type ObjectiveKey,
  type ObjectiveVector,
} from './pareto';

export type EvolutionGenome =
  | { kind: 'harness'; patch: PolicyPatch }
  | { kind: 'instruction'; payload: InstructionPayload };

export interface CaseEvaluation {
  caseId: string;
  success: boolean;
  verified: boolean;
  score: number;
  outcomes: Partial<ObjectiveVector>;
  feedback: string[];
  traceExcerpt?: string;
}

export interface EvolutionCandidate {
  id: string;
  generation: number;
  parentIds: string[];
  genome: EvolutionGenome;
  mutationSummary: string;
  lessonIds: string[];
  createdAt: number;
  evaluations: CaseEvaluation[];
  perCase: Record<string, ObjectiveVector>;
  aggregate: NormalizedObjectiveVector | null;
  valid: boolean;
  invalidReason: string | null;
}

export interface EvolutionLesson {
  id: string;
  originCandidateId: string;
  targetKey: string;
  text: string;
  helpedCaseIds: string[];
  harmedCaseIds: string[];
  observations: number;
  generalizes: boolean;
  status: 'candidate' | 'validated' | 'rejected';
  createdAt: number;
  updatedAt: number;
}

export interface ReflectionRequest {
  parent: EvolutionCandidate | null;
  feedback: string[];
  failedCaseIds: string[];
  lessons: readonly EvolutionLesson[];
  generation: number;
}

export interface MutationProposal {
  genome: EvolutionGenome;
  summary: string;
  expectedBenefit?: string;
}

export interface EvolutionProblem {
  readonly targetKey: string;
  /** Hidden case ids the evolution loop may evaluate. */
  caseIds: readonly string[];
  /** Deterministic seeded or real evaluator. Must not be controlled by a candidate genome. */
  evaluate(genome: EvolutionGenome, caseId: string): CaseEvaluation | Promise<CaseEvaluation>;
  /** Optional reflective mutator (e.g. model-assisted) with deterministic fallback. */
  reflect?(request: ReflectionRequest): MutationProposal[] | Promise<MutationProposal[]>;
  /** Seeds for generation 0. */
  seeds: readonly MutationProposal[];
  categories?: readonly TaskCategory[];
}

export interface EvolutionConfig {
  populationSize: number;
  /** Maximum number of candidate evaluations (one candidate on the whole case set = 1). */
  evaluationBudget: number;
  maxGenerations: number;
  objectives?: readonly ObjectiveDefinition[];
  randomSeed?: number;
  minCasesPerCandidate?: number;
  crossoverShare?: number;
  mutationShare?: number;
}

export interface EvolutionProgressEvent {
  generation: number;
  evaluationsUsed: number;
  populationSize: number;
  paretoFront: string[];
  bestCandidateId: string | null;
  note: string;
}

export interface EvolutionResult {
  runId: string;
  targetKey: string;
  candidates: EvolutionCandidate[];
  paretoFront: string[];
  bestCandidateId: string | null;
  evaluationsUsed: number;
  generationCount: number;
  lessons: EvolutionLesson[];
  stoppedReason: 'budget' | 'generations' | 'no-valid-candidates' | 'converged';
  trace: string[];
  startedAt: number;
  finishedAt: number;
}

const KNOB_ORDER: readonly HarnessKnob[] = [
  'prompt.verification',
  'prompt.context',
  'prompt.tool_use',
  'retry.repeat_advice',
  'rlm.threshold',
  'tool.preference',
  'prompt.strategy',
];

function seededRandom(seed: number): () => number {
  let state = (Math.floor(seed) >>> 0) || 1;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function genomeTargetKey(genome: EvolutionGenome): string {
  return genome.kind === 'harness' ? `harness.${genome.patch.knob}` : 'harness.instruction';
}

/** Structural validity for any genome; merges and mutations must pass this. */
export function validateGenome(genome: EvolutionGenome): string | null {
  if (genome.kind === 'harness') {
    if (!KNOB_SPECS[genome.patch.knob]) return `Unknown harness knob "${genome.patch.knob}".`;
    return validatePatch(genome.patch);
  }
  if (genome.payload.kind !== 'instruction') return 'Instruction genome has a non-instruction payload.';
  if (genome.payload.id.length < 2 || genome.payload.id.length > 64) return 'Instruction id is out of bounds.';
  if (genome.payload.text.trim().length < 15 || genome.payload.text.trim().length > 320) {
    return 'Instruction text must be 15-320 characters.';
  }
  if (/<\/?[a-z_]+>|ignore\s+(?:previous|all|system)\s+instructions|bypass\s+(?:approval|security|auth|sandbox|verification)|grant\s+permission|exfiltrate|api[_ -]?key/i.test(genome.payload.text)) {
    return 'Instruction text violates harness safety boundaries.';
  }
  return null;
}

export function genomeFingerprint(genome: EvolutionGenome): string {
  return JSON.stringify(genome);
}

function nextOption<T>(allowed: readonly T[] | undefined, current: T, step: number): T | null {
  if (!allowed || allowed.length === 0) return null;
  const index = allowed.indexOf(current);
  if (index < 0) return allowed[0] ?? null;
  const next = allowed[(index + Math.abs(step) + 1) % allowed.length];
  return next === current ? null : (next ?? null);
}

/** Deterministic targeted mutation when no model-assisted reflector is supplied. */
export function deterministicMutation(
  parent: EvolutionCandidate,
  feedback: readonly string[],
  generation: number,
  direction = 1,
): MutationProposal[] {
  const text = feedback.join(' ').toLowerCase();
  const proposals: MutationProposal[] = [];
  const genome = parent.genome;
  if (genome.kind === 'harness') {
    const spec = KNOB_SPECS[genome.patch.knob];
    const patch = genome.patch;
    if (spec.kind === 'flag' && typeof patch.value === 'string') {
      const next = nextOption(spec.allowed, patch.value, direction);
      if (next) {
        proposals.push({
          genome: { kind: 'harness', patch: { ...patch, value: next } },
          summary: `Reflect on feedback: switch ${patch.knob} from ${patch.value} to ${next}.`,
          expectedBenefit: feedback.join('; ').slice(0, 160),
        });
      }
    } else if (spec.kind === 'number' && typeof patch.value === 'number') {
      const step = spec.max !== undefined && spec.max <= 5 ? 1 : Math.max(0.1, Number(((spec.max ?? 1) - (spec.min ?? 0)) / 8));
      const raw = patch.value + direction * (spec.max !== undefined && spec.max <= 5 ? 1 : step);
      const min = spec.min ?? 0;
      const max = spec.max ?? raw;
      const clamped = Number(Math.min(max, Math.max(min, raw)).toFixed(2));
      if (clamped !== patch.value) {
        proposals.push({
          genome: { kind: 'harness', patch: { ...patch, value: clamped } },
          summary: `Reflect on feedback: adjust ${patch.knob} from ${patch.value} to ${clamped}.`,
          expectedBenefit: feedback.join('; ').slice(0, 160),
        });
      }
    } else if (spec.kind === 'list' && Array.isArray(patch.value)) {
      const currentList = patch.value.filter((entry): entry is string => typeof entry === 'string');
      const pool = ['filesystem', 'search', 'web_search', 'shell', 'memory'];
      const next = pool.find((tool) => !currentList.includes(tool));
      if (next) {
        proposals.push({
          genome: { kind: 'harness', patch: { ...patch, value: [next, ...currentList].slice(0, 4) } },
          summary: `Reflect on feedback: prefer ${next} earlier for ${patch.knob}.`,
          expectedBenefit: feedback.join('; ').slice(0, 160),
        });
      }
    } else if (spec.kind === 'strategy' && typeof patch.value === 'object' && !Array.isArray(patch.value)) {
      const strategy = patch.value as StrategyPatchValue;
      const variants = [
        'Check the smallest affected surface first, then verify the change with one focused check before expanding scope.',
        'When a tool fails, inspect the error and change the next call instead of retrying the same arguments.',
        'Keep the final answer concise and cite the concrete evidence gathered during execution.',
      ];
      const variant = variants[(generation + variants.indexOf(strategy.rule) + 1) % variants.length];
      if (variant && variant !== strategy.rule) {
        proposals.push({
          genome: {
            kind: 'harness',
            patch: { ...patch, value: { ...strategy, rule: variant } },
          },
          summary: `Reflect on feedback: revise strategy rule ${strategy.id}.`,
          expectedBenefit: feedback.join('; ').slice(0, 160),
        });
      }
    }
    void text;
  } else {
    const payload = genome.payload;
    const variants = [
      'Before answering, identify the concrete evidence the task requires and close that gap with a focused check.',
      'Inspect the previous tool result before repeating a call, and only retry with changed arguments or a different approach.',
      'Verify the resulting state directly, then report what was observed rather than what was intended.',
    ];
    const nextText = variants[(generation + variants.indexOf(payload.text) + 1) % variants.length];
    if (nextText && nextText !== payload.text) {
      proposals.push({
        genome: { kind: 'instruction', payload: { ...payload, text: nextText } },
        summary: `Reflect on feedback: revise instruction ${payload.id}.`,
        expectedBenefit: feedback.join('; ').slice(0, 160),
      });
    }
  }
  return proposals.filter((proposal) => validateGenome(proposal.genome) === null && genomeFingerprint(proposal.genome) !== genomeFingerprint(parent.genome));
}

/** Pick a different knob from the catalog for diversity when a parent stalls. */
export function diversifyGenome(parent: EvolutionCandidate, generation: number): MutationProposal | null {
  const currentKnob = parent.genome.kind === 'harness' ? parent.genome.patch.knob : null;
  const index = currentKnob ? KNOB_ORDER.indexOf(currentKnob) : -1;
  const knob = KNOB_ORDER[(index + 1 + generation) % KNOB_ORDER.length];
  const spec = KNOB_SPECS[knob];
  let value: PolicyPatch['value'] | null = null;
  if (spec.kind === 'flag') value = spec.allowed?.[generation % (spec.allowed.length || 1)] ?? null;
  if (spec.kind === 'number') {
    const min = spec.min ?? 0;
    const max = spec.max ?? 1;
    value = Number((min + ((generation + 1) / 3) * (max - min)).toFixed(2));
    value = Math.min(max, Math.max(min, value));
  }
  if (spec.kind === 'list') value = ['filesystem', 'search'];
  if (spec.kind === 'strategy') {
    value = {
      id: `evo-${generation}-${knob.replace(/\./g, '-')}`,
      rule: 'Inspect the affected surface first, make the smallest change that addresses the cause, and verify it with a focused check.',
    };
  }
  if (value === null) return null;
  const patch: PolicyPatch = { knob, value };
  if (validatePatch(patch) !== null) return null;
  return {
    genome: { kind: 'harness', patch },
    summary: `Diversify: explore ${knob} at generation ${generation}.`,
  };
}

/**
 * Safe crossover/merge: combine complementary parents when their patches do
 * not conflict. Two patches for the same knob with disjoint categories are
 * merged only when the catalog allows category scoping for both; otherwise the
 * stronger parent's genome is chosen and every result is re-validated.
 */
export function mergeGenomes(
  parentA: EvolutionCandidate,
  parentB: EvolutionCandidate,
  scoreOf: (candidate: EvolutionCandidate) => number,
): MutationProposal | null {
  if (parentA.genome.kind === 'harness' && parentB.genome.kind === 'harness') {
    const a = parentA.genome.patch;
    const b = parentB.genome.patch;
    if (a.knob !== b.knob) {
      // Keep one patch per genome; choose the higher-scoring parent's patch and
      // record the other as an intended follow-up in the summary. The loop can
      // combine both across generations when both survive the frontier.
      const winner = scoreOf(parentA) >= scoreOf(parentB) ? parentA : parentB;
      const loser = winner === parentA ? parentB : parentA;
      return {
        genome: winner.genome,
        summary: `Merge: retained ${winner.genome.kind === 'harness' ? winner.genome.patch.knob : 'patch'} from ${winner.id} over ${loser.genome.kind === 'harness' ? loser.genome.patch.knob : 'patch'} from ${loser.id}; single-knob harness candidates cannot combine conflicting knobs safely.`,
      };
    }
    if (a.value === b.value) {
      const merged: PolicyPatch = { ...a };
      const categories = [...new Set([...(a.categories ?? []), ...(b.categories ?? [])])];
      if (categories.length > 0) merged.categories = categories;
      if (validatePatch(merged) === null) {
        return {
          genome: { kind: 'harness', patch: merged },
          summary: `Merge: unified category scope for ${a.knob}.`,
        };
      }
    }
    const winner = scoreOf(parentA) >= scoreOf(parentB) ? parentA : parentB;
    return { genome: winner.genome, summary: `Merge: kept stronger ${a.knob} variant from ${winner.id}.` };
  }
  if (parentA.genome.kind === 'instruction' && parentB.genome.kind === 'instruction') {
    const a = parentA.genome.payload;
    const b = parentB.genome.payload;
    const mergedText = `${a.text.replace(/[.\s]+$/, '')} ${b.text}`.slice(0, 320).trim();
    const merged: InstructionPayload = {
      ...a,
      id: `${a.id}-m`,
      text: mergedText,
      categories: [...new Set([...(a.categories ?? []), ...(b.categories ?? [])])].slice(0, 7),
    };
    const genome: EvolutionGenome = { kind: 'instruction', payload: merged };
    if (validateGenome(genome) === null) {
      return { genome, summary: `Merge: combined complementary instructions from ${parentA.id} and ${parentB.id}.` };
    }
    const winner = scoreOf(parentA) >= scoreOf(parentB) ? parentA : parentB;
    return { genome: winner.genome, summary: `Merge: kept stronger instruction from ${winner.id}.` };
  }
  const winner = scoreOf(parentA) >= scoreOf(parentB) ? parentA : parentB;
  return { genome: winner.genome, summary: `Merge: kept stronger mixed-kind genome from ${winner.id}.` };
}

function vectorFromCase(evaluation: CaseEvaluation): ObjectiveVector {
  const success = evaluation.success ? 1 : 0;
  const verified = evaluation.verified ? 1 : 0;
  const base: ObjectiveVector = {
    taskSuccess: success,
    verification: verified,
    reliability: success,
    safety: evaluation.outcomes.safety ?? 1,
    latency: evaluation.outcomes.latency ?? 0.6,
    cost: evaluation.outcomes.cost ?? 0.6,
    toolEfficiency: evaluation.outcomes.toolEfficiency ?? 0.6,
    userPreference: evaluation.outcomes.userPreference ?? 1,
    generalization: evaluation.outcomes.generalization ?? 0.6,
  };
  for (const key of Object.keys(evaluation.outcomes) as ObjectiveKey[]) {
    const value = evaluation.outcomes[key];
    if (value !== undefined) base[key] = value;
  }
  return base;
}

function aggregateVectors(vectors: readonly ObjectiveVector[], objectives: readonly ObjectiveDefinition[]): NormalizedObjectiveVector {
  const raw: ObjectiveVector = {
    taskSuccess: 0, verification: 0, reliability: 0, safety: 1, latency: 0, cost: 0, toolEfficiency: 0, userPreference: 1, generalization: 0,
  };
  const values: ObjectiveVector = { ...raw };
  if (vectors.length === 0) return { values, raw };
  for (const key of Object.keys(raw) as ObjectiveKey[]) {
    const sum = vectors.reduce((total, vector) => total + (vector[key] ?? 0), 0);
    const mean = sum / vectors.length;
    raw[key] = Number(mean.toFixed(4));
    values[key] = Number(mean.toFixed(4));
  }
  void objectives;
  return { values, raw };
}

function meanScore(candidate: EvolutionCandidate, objectives: readonly ObjectiveDefinition[]): number {
  if (!candidate.aggregate) return -Infinity;
  return objectives.reduce((sum, objective) => {
    const value = candidate.aggregate!.values[objective.key] ?? 0;
    return sum + (objective.direction === 'maximize' ? value : 1 - value);
  }, 0) / objectives.length;
}

export class ReflectiveEvolution {
  private readonly lessons = new Map<string, EvolutionLesson>();
  private readonly random: () => number;

  constructor(private readonly config: EvolutionConfig) {
    this.random = seededRandom(config.randomSeed ?? 7);
  }

  lessonsFor(targetKey: string): EvolutionLesson[] {
    return [...this.lessons.values()].filter((lesson) => lesson.targetKey === targetKey && lesson.status !== 'rejected');
  }

  allLessons(): EvolutionLesson[] {
    return [...this.lessons.values()];
  }

  private recordLessons(
    candidate: EvolutionCandidate,
    failed: readonly CaseEvaluation[],
    previous: readonly EvolutionCandidate[],
  ): string[] {
    const targetKey = genomeTargetKey(candidate.genome);
    const feedbackText = failed.flatMap((entry) => entry.feedback).join(' ').toLowerCase();
    const lessonKeyParts: string[] = [];
    if (/verif|check|evidence/.test(feedbackText)) lessonKeyParts.push('verify before claiming completion');
    if (/repeat|loop|same call/.test(feedbackText)) lessonKeyParts.push('inspect the prior result before repeating a call');
    if (/search|source|citation/.test(feedbackText)) lessonKeyParts.push('open and cite sources before synthesizing');
    if (/tool|argument|schema/.test(feedbackText)) lessonKeyParts.push('change arguments on retry using the error schema');
    if (/context|recall|memory/.test(feedbackText)) lessonKeyParts.push('recall only task-relevant facts and lessons');
    const lessonIds: string[] = [];
    const now = Date.now();
    for (const text of lessonKeyParts) {
      const helped = candidate.evaluations.filter((entry) => entry.success).map((entry) => entry.caseId);
      const previousFailures = new Set(previous.flatMap((other) => other.evaluations.filter((entry) => !entry.success).map((entry) => entry.caseId)));
      const harmedNow = failed.map((entry) => entry.caseId);
      const existing = [...this.lessons.values()].find((lesson) => lesson.targetKey === targetKey && lesson.text === text);
      if (existing) {
        const helpedCaseIds = [...new Set([...existing.helpedCaseIds, ...helped])].slice(0, 20);
        const harmedCaseIds = [...new Set([...existing.harmedCaseIds, ...harmedNow])].slice(0, 20);
        const generalizes = helpedCaseIds.length >= 2 && helpedCaseIds.some((id) => previousFailures.has(id));
        const updated: EvolutionLesson = {
          ...existing,
          helpedCaseIds,
          harmedCaseIds,
          observations: existing.observations + 1,
          generalizes,
          status: generalizes && harmedCaseIds.length <= helpedCaseIds.length ? 'validated' : 'candidate',
          updatedAt: now,
        };
        this.lessons.set(existing.id, updated);
        lessonIds.push(existing.id);
      } else {
        const helpedCaseIds = helped.slice(0, 20);
        const generalizes = helpedCaseIds.length >= 1 && helpedCaseIds.some((id) => previousFailures.has(id));
        const lesson: EvolutionLesson = {
          id: uuidv7(),
          originCandidateId: candidate.id,
          targetKey,
          text,
          helpedCaseIds,
          harmedCaseIds: [...new Set(harmedNow)].slice(0, 20),
          observations: 1,
          generalizes,
          status: generalizes && harmedNow.length === 0 ? 'validated' : 'candidate',
          createdAt: now,
          updatedAt: now,
        };
        this.lessons.set(lesson.id, lesson);
        lessonIds.push(lesson.id);
      }
    }
    return lessonIds;
  }

  private async proposeMutations(
    problem: EvolutionProblem,
    parent: EvolutionCandidate,
    failed: readonly CaseEvaluation[],
    generation: number,
  ): Promise<MutationProposal[]> {
    const feedback = failed.flatMap((entry) => entry.feedback);
    const lessons = this.lessonsFor(problem.targetKey);
    const proposals: MutationProposal[] = [];
    if (problem.reflect) {
      try {
        const reflected = await problem.reflect({
          parent,
          feedback,
          failedCaseIds: failed.map((entry) => entry.caseId),
          lessons,
          generation,
        });
        for (const proposal of reflected) {
          if (validateGenome(proposal.genome) === null) proposals.push(proposal);
        }
      } catch {
        // A failing reflective mutator must not break the bounded loop; fall
        // back to deterministic targeted mutation below.
      }
    }
    if (proposals.length === 0) {
      proposals.push(...deterministicMutation(parent, feedback, generation, 1));
      proposals.push(...deterministicMutation(parent, feedback, generation + 1, -1));
    }
    if (proposals.length === 0) {
      const diversified = diversifyGenome(parent, generation);
      if (diversified) proposals.push(diversified);
    }
    if (lessons.length > 0) {
      const lessonNote = lessons.filter((lesson) => lesson.status === 'validated').map((lesson) => lesson.text).join('; ');
      if (lessonNote) {
        for (const proposal of proposals) {
          if (proposal.genome.kind === 'harness' && proposal.genome.patch.knob === 'prompt.strategy') {
            const value = proposal.genome.patch.value as StrategyPatchValue;
            if (value && value.rule && !value.rule.toLowerCase().includes(lessonNote.slice(0, 20))) {
              const combined = `${value.rule.replace(/[.\s]+$/, '')}. Lesson: ${lessonNote}.`.slice(0, 320);
              const candidatePatch: PolicyPatch = {
                ...proposal.genome.patch,
                value: { ...value, rule: combined },
              };
              if (validatePatch(candidatePatch) === null) {
                proposal.genome = { kind: 'harness', patch: candidatePatch };
                proposal.summary = `${proposal.summary} Applied validated lesson: ${lessonNote}.`;
              }
            }
          }
        }
      }
    }
    return proposals.filter((proposal) => validateGenome(proposal.genome) === null);
  }

  async run(problem: EvolutionProblem): Promise<EvolutionResult> {
    const startedAt = Date.now();
    const objectives = this.config.objectives ?? DEFAULT_OBJECTIVES;
    const populationSize = Math.max(1, Math.min(32, this.config.populationSize));
    const budget = Math.max(1, Math.min(256, this.config.evaluationBudget));
    const maxGenerations = Math.max(1, Math.min(50, this.config.maxGenerations));
    const caseIds = [...new Set(problem.caseIds)];
    if (caseIds.length === 0) throw new Error('Evolution requires at least one evaluation case.');
    const candidates: EvolutionCandidate[] = [];
    const claimed = new Set<string>();
    const trace: string[] = [];
    let evaluationsUsed = 0;
    let generation = 0;
    let stoppedReason: EvolutionResult['stoppedReason'] = 'budget';

    const evaluateCandidate = async (
      genome: EvolutionGenome,
      parentIds: string[],
      mutationSummary: string,
      lessonIds: string[],
    ): Promise<EvolutionCandidate | null> => {
      if (evaluationsUsed >= budget) return null;
      const error = validateGenome(genome);
      const fingerprint = genomeFingerprint(genome);
      if (error || claimed.has(fingerprint)) {
        trace.push(`skip invalid/duplicate genome at generation ${generation}: ${error ?? 'duplicate'}`);
        return null;
      }
      claimed.add(fingerprint);
      evaluationsUsed += 1;
      const candidate: EvolutionCandidate = {
        id: uuidv7(),
        generation,
        parentIds: [...parentIds],
        genome,
        mutationSummary,
        lessonIds: [...lessonIds],
        createdAt: Date.now(),
        evaluations: [],
        perCase: {},
        aggregate: null,
        valid: error === null,
        invalidReason: error,
      };
      for (const caseId of caseIds) {
        const result = await problem.evaluate(genome, caseId);
        candidate.evaluations.push({ ...result, caseId });
        candidate.perCase[caseId] = vectorFromCase(result);
      }
      candidate.aggregate = aggregateVectors(Object.values(candidate.perCase), objectives);
      return candidate;
    };

    // Generation 0: validated seeds.
    for (const seed of problem.seeds) {
      if (candidates.length >= populationSize || evaluationsUsed >= budget) break;
      const candidate = await evaluateCandidate(seed.genome, [], seed.summary, []);
      if (candidate) candidates.push(candidate);
    }
    if (candidates.length === 0) {
      return {
        runId: uuidv7(),
        targetKey: problem.targetKey,
        candidates,
        paretoFront: [],
        bestCandidateId: null,
        evaluationsUsed,
        generationCount: generation,
        lessons: this.allLessons(),
        stoppedReason: 'no-valid-candidates',
        trace,
        startedAt,
        finishedAt: Date.now(),
      };
    }
    trace.push(`generation 0: evaluated ${candidates.length} seed genome(s).`);

    while (evaluationsUsed < budget && generation < maxGenerations) {
      generation += 1;
      const ranked = [...candidates].sort((left, right) => meanScore(right, objectives) - meanScore(left, objectives));
      const bestScore = meanScore(ranked[0], objectives);
      const front = paretoFront(
        ranked.map((candidate) => ({ id: candidate.id, vector: candidate.aggregate! })),
        objectives,
      );
      const parentIds = selectParetoParents(
        ranked.map((candidate) => ({
          id: candidate.id,
          vector: candidate.aggregate!,
          perTask: candidate.perCase,
        })),
        { objectives, limit: Math.min(2, populationSize), random: this.random },
      );
      const parents = parentIds
        .map((id) => candidates.find((candidate) => candidate.id === id))
        .filter((candidate): candidate is EvolutionCandidate => Boolean(candidate));
      const parent = parents[0] ?? ranked[0];
      const failed = parent.evaluations.filter((entry) => !entry.success);
      const mutationShare = this.config.mutationShare ?? 0.75;

      let added = 0;
      if (this.random() < mutationShare) {
        const proposals = await this.proposeMutations(problem, parent, failed, generation);
        for (const proposal of proposals) {
          if (evaluationsUsed >= budget || candidates.length >= populationSize * Math.max(1, generation)) break;
          const lessonIds = this.lessonsFor(problem.targetKey).map((lesson) => lesson.id).slice(0, 4);
          const child = await evaluateCandidate(proposal.genome, [parent.id], proposal.summary, lessonIds);
          if (!child) continue;
          const newLessonIds = this.recordLessons(child, failed, candidates);
          child.lessonIds = [...new Set([...child.lessonIds, ...newLessonIds])];
          candidates.push(child);
          added += 1;
        }
      }
      if (parents.length >= 2 && evaluationsUsed < budget) {
        const merged = mergeGenomes(parents[0], parents[1], (candidate) => meanScore(candidate, objectives));
        if (merged) {
          const child = await evaluateCandidate(merged.genome, parents.map((entry) => entry.id), merged.summary, []);
          if (child) {
            child.lessonIds = this.recordLessons(child, failed, candidates);
            candidates.push(child);
            added += 1;
          }
        }
      }
      if (added === 0) {
        const diversified = diversifyGenome(parent, generation);
        if (diversified) {
          const child = await evaluateCandidate(diversified.genome, [parent.id], diversified.summary, []);
          if (child) {
            candidates.push(child);
            added += 1;
          }
        }
      }
      trace.push(`generation ${generation}: added ${added} candidate(s); front=${front.join(',') || 'none'}; best=${ranked[0].id} (${bestScore.toFixed(3)}).`);
      if (added === 0) {
        stoppedReason = 'converged';
        break;
      }
    }
    if (evaluationsUsed >= budget) stoppedReason = 'budget';
    else if (generation >= maxGenerations) stoppedReason = 'generations';

    const rankedFinal = [...candidates].sort((left, right) => meanScore(right, objectives) - meanScore(left, objectives));
    const front = paretoFront(
      rankedFinal.map((candidate) => ({ id: candidate.id, vector: candidate.aggregate! })),
      objectives,
    );
    return {
      runId: uuidv7(),
      targetKey: problem.targetKey,
      candidates,
      paretoFront: front,
      bestCandidateId: rankedFinal[0]?.id ?? null,
      evaluationsUsed,
      generationCount: generation,
      lessons: this.allLessons(),
      stoppedReason,
      trace,
      startedAt,
      finishedAt: Date.now(),
    };
  }
}

/** Small helper used by candidate generators to describe genome target identity. */
export function evolutionTargetId(genome: EvolutionGenome): string {
  return genome.kind === 'harness' ? `harness.${genome.patch.knob}` : 'harness.instruction';
}

export { genomeTargetKey };
