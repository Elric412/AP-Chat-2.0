/**
 * Lesson extraction.
 *
 * Learning from failure is only safe if it is evidence-driven. Every rule here
 * is produced by a deterministic detector over structured experience records —
 * never by asking a model to "reflect". A lesson starts `pending` and is not
 * applied. It is adopted only after the same mechanism is observed more than
 * once, and it is retired if applying it correlates with worse outcomes.
 *
 * Success is learned the same way: a tool sequence that reached verified
 * completion repeatedly becomes a procedure candidate, not a prompt slogan.
 */

import { uuidv7 } from '../../lib/uuid';
import { memoryLearningAllowedForScope } from '../../memory/capability';
import { bounded, normalizeText } from '../text';
import type {
  FailureMechanism,
  IntelligenceStore,
  Lesson,
  LessonTrigger,
  Procedure,
  ProcedureTransfer,
  RunExperience,
  TaskCategory,
  VerificationBasis,
} from '../types';
import { classifyOutcome, isFailure, isVerifiedSuccess, type OutcomeEvidence } from '../outcome';
import { summarizeLearningEvidence, toEvidenceBasis } from '../evidence';
import { wilsonInterval } from '../rsi/statistics';
import { touchedWorkspace } from './collector';

export interface ExtractionReport {
  created: Lesson[];
  updated: Lesson[];
  retired: Lesson[];
  procedures: Procedure[];
}

interface Observation {
  signature: string;
  mechanism: FailureMechanism;
  observation: string;
  rule: string;
  trigger: LessonTrigger;
  evidence: string[];
  categories: Set<TaskCategory>;
}

const MIN_ADOPTION_OCCURRENCES = 2;

function addObservation(map: Map<string, Observation>, input: Omit<Observation, 'categories'> & { category: TaskCategory }): void {
  const existing = map.get(input.signature);
  if (existing) {
    if (!existing.evidence.includes(input.evidence[0])) existing.evidence.push(...input.evidence);
    existing.categories.add(input.category);
    return;
  }
  map.set(input.signature, {
    signature: input.signature,
    mechanism: input.mechanism,
    observation: input.observation,
    rule: input.rule,
    trigger: input.trigger,
    evidence: [...input.evidence],
    categories: new Set([input.category]),
  });
}

/**
 * Deterministic detectors. Each returns at most one observation per signature,
 * carrying every experience that evidenced it.
 */
/**
 * True when the failure was caused by the environment or provider rather than
 * by the agent's method. Such a failure must never become a lesson about how
 * to do the task, and must not retire a useful procedure.
 */
export function isProviderOrEnvironmentFault(experience: RunExperience): boolean {
  if (experience.outcome !== 'failed' && experience.outcome !== 'aborted') return false;
  const providerTool = experience.tools.some((tool) =>
    tool.errorCategory === 'provider'
    || tool.errorCategory === 'rate_limit'
    || tool.errorCategory === 'auth'
    || tool.errorCategory === 'network'
    || tool.errorCategory === 'upstream');
  if (providerTool) return true;
  const signature = (experience.failureSignature ?? '').toLowerCase();
  return ['provider', 'rate limit', 'rate_limit', 'network', 'outage', 'upstream', 'timeout'].some((marker) => signature.includes(marker))
    && experience.tools.every((tool) => tool.status !== 'error' || tool.errorCategory !== 'validation');
}

/** Failure cause taxonomy kept separate from the corrective rule. */
export function classifyFailureCause(experience: RunExperience): FailureMechanism {
  if (isProviderOrEnvironmentFault(experience)) return 'provider_fault';
  if (experience.feedback === 'correction' || experience.feedback === 'rejection') return 'user_correction';
  const observedErrors = experience.tools.filter((tool) => tool.observed !== false && (tool.status === 'error' || tool.status === 'timeout'));
  if (observedErrors.some((tool) => tool.errorCategory === 'validation')) return 'invalid_arguments';
  if (observedErrors.some((tool) => tool.errorCategory === 'schema' || tool.errorCategory === 'protocol' || tool.errorCategory === 'internal')) return 'tool_defect';
  if (observedErrors.length > 0) {
    const counts = new Map<string, number>();
    for (const name of experience.sequence) counts.set(name, (counts.get(name) ?? 0) + 1);
    if ([...counts.values()].some((count) => count >= 3)) return 'repeated_retry';
    return 'tool_misuse';
  }
  if (touchedWorkspace(experience) && experience.verificationPassed !== true && experience.outcome !== 'verified') return 'verification_skipped';
  if (experience.replans >= 2 || experience.tools.some((tool) => tool.errorCategory === 'budget')) return 'budget_exhausted';
  if (experience.iterations >= 8 && !experience.rlm.used) return 'context_problem';
  if (experience.outcome === 'aborted' && experience.constraints.length === 0) return 'user_ambiguity';
  if (experience.rlm.used) return 'model_error';
  return 'unknown';
}

export function detectObservations(inputExperiences: readonly RunExperience[]): Observation[] {
  // Provider outages are an environment fault: skip them so they neither
  // create a permanent lesson nor count as evidence against a method.
  const experiences = inputExperiences.filter((experience) => !isProviderOrEnvironmentFault(experience));
  const observations = new Map<string, Observation>();

  const verificationMisses = experiences.filter((experience) => {
    const evidence = classifyOutcome(experience);
    if (evidence === 'aborted' || evidence === 'interrupted' || evidence === 'unknown' || evidence === 'partial') return false;
    return touchedWorkspace(experience)
      && experience.verificationPassed !== true
      && experience.outcome !== 'verified';
  });
  for (const experience of verificationMisses) {
    addObservation(observations, {
      signature: 'verification_skipped',
      mechanism: 'verification_skipped',
      observation: 'The run changed files and finished without a passing check afterwards.',
      rule: 'After changing files, run the project checks (tests, build or typecheck) and fix failures before claiming the task is complete. A check from before the last edit does not count.',
      trigger: { categories: ['coding', 'ops'] },
      evidence: [experience.id],
      category: experience.category,
    });
  }

  const budgetMisses = experiences.filter(
    (experience) =>
      experience.replans >= 2
      || experience.tools.some((tool) => tool.errorCategory === 'budget'),
  );
  for (const experience of budgetMisses) {
    addObservation(observations, {
      signature: 'budget_exhausted',
      mechanism: 'budget_exhausted',
      observation: 'The run ran out of tool steps or repeated its strategy.',
      rule: 'Split the work into smaller steps and finish each one; when two calls fail in a row, change approach rather than spending the remaining budget on the same call.',
      trigger: { categories: ['coding', 'ops', 'data'] },
      evidence: [experience.id],
      category: experience.category,
    });
  }

  const argumentFailures = new Map<string, RunExperience[]>();
  for (const experience of experiences) {
    for (const tool of experience.tools) {
      if (tool.errorCategory !== 'validation') continue;
      const bucket = argumentFailures.get(tool.name) ?? [];
      bucket.push(experience);
      argumentFailures.set(tool.name, bucket);
    }
  }
  for (const [toolName, evidence] of argumentFailures) {
    addObservation(observations, {
      signature: `invalid_arguments:${toolName}`,
      mechanism: 'invalid_arguments',
      observation: `Calls to ${toolName} were rejected because their arguments were invalid.`,
      rule: `Before calling ${toolName}, re-read its parameter schema and send only the documented fields with the correct types. Invalid arguments waste a whole step.`,
      trigger: { tools: [toolName] },
      evidence: evidence.map((experience) => experience.id),
      category: evidence[0].category,
    });
  }

  // A tool that fails most of the time in this workspace is a tool-choice
  // problem, not bad luck. Require at least three calls before saying so.
  const toolTotals = new Map<string, { total: number; failed: number; evidence: string[]; category: TaskCategory }>();
  for (const experience of experiences) {
    for (const tool of experience.tools) {
      // Unobserved invocations carry no evidence about tool reliability.
      if (tool.status === 'unobserved' || tool.observed === false) continue;
      const entry = toolTotals.get(tool.name) ?? { total: 0, failed: 0, evidence: [], category: experience.category };
      entry.total += 1;
      if (tool.status === 'error' || tool.status === 'timeout') {
        entry.failed += 1;
        entry.evidence.push(experience.id);
      }
      toolTotals.set(tool.name, entry);
    }
  }
  for (const [toolName, entry] of toolTotals) {
    if (entry.total < 3 || entry.failed / entry.total < 0.5) continue;
    addObservation(observations, {
      signature: `tool_misuse:${toolName}`,
      mechanism: 'tool_misuse',
      observation: `${toolName} failed in ${entry.failed} of ${entry.total} calls.`,
      rule: `${toolName} is unreliable here. Prefer an alternative tool for this capability, and inspect a failure before calling it again.`,
      trigger: { tools: [toolName] },
      evidence: [...new Set(entry.evidence)],
      category: entry.category,
    });
  }

  for (const experience of experiences) {
    if (experience.failures === 0) continue;
    if (classifyOutcome(experience) !== 'failure') continue;
    // Same tool called three or more times with failures in one run.
    const counts = new Map<string, number>();
    for (const name of experience.sequence) counts.set(name, (counts.get(name) ?? 0) + 1);
    const repeated = [...counts.entries()].find(([, count]) => count >= 3);
    if (!repeated) continue;
    addObservation(observations, {
      signature: `repeated_retry:${repeated[0]}`,
      mechanism: 'repeated_retry',
      observation: `${repeated[0]} was called ${repeated[1]} times in a run that still failed.`,
      rule: 'When a call fails twice, stop repeating it: change the arguments, choose another tool, or narrow the scope.',
      trigger: { tools: [repeated[0]] },
      evidence: [experience.id],
      category: experience.category,
    });
  }

  for (const experience of experiences) {
    if (experience.outcome !== 'failed') continue;
    if (experience.rlm.used || experience.iterations < 8) continue;
    if (experience.category !== 'coding' && experience.category !== 'research' && experience.category !== 'analysis') continue;
    addObservation(observations, {
      signature: 'context_miss',
      mechanism: 'context_miss',
      observation: 'A long run over a large task failed without inspecting the available context first.',
      rule: 'For a large codebase or document set, inspect the context outline and search it (rlm_outline / rlm_search) before reasoning about specifics.',
      trigger: { categories: ['coding', 'research', 'analysis'] },
      evidence: [experience.id],
      category: experience.category,
    });
  }

  for (const experience of experiences) {
    if (experience.category !== 'research' || experience.outcome !== 'failed') continue;
    const searched = experience.sequence.includes('web_search');
    const opened = experience.sequence.includes('web_open') || experience.sequence.includes('web_find');
    if (!searched || opened) continue;
    addObservation(observations, {
      signature: 'search_insufficient',
      mechanism: 'search_insufficient',
      observation: 'Research searched but never opened a source, and the run failed.',
      rule: 'Open the sources a search returns and cite them. Search snippets alone are not evidence.',
      trigger: { categories: ['research'] },
      evidence: [experience.id],
      category: experience.category,
    });
  }

  for (const experience of experiences) {
    if (experience.feedback !== 'correction') continue;
    addObservation(observations, {
      signature: 'user_correction',
      mechanism: 'user_correction',
      observation: 'The user corrected the previous answer.',
      rule: 'Before answering a follow-up that looks like a correction, re-read the user constraint it refers to and state the corrected behaviour explicitly.',
      trigger: { categories: [experience.category] },
      evidence: [experience.id],
      category: experience.category,
    });
  }

  return [...observations.values()];
}

export class LessonEngine {
  constructor(
    private readonly store: IntelligenceStore,
    private readonly scope: string,
  ) {}

  private get enabled(): boolean {
    return memoryLearningAllowedForScope(this.scope);
  }

  async list(): Promise<Lesson[]> {
    if (!this.enabled) return [];
    const all = await this.store.list<Lesson>('lessons');
    return all.filter((lesson) => lesson.scope === this.scope);
  }

  /**
   * Record a structured lesson signal from another subsystem (for example an
   * RSI experiment failure) through the same evidence gate. One observation is
   * pending; repeated observations adopt the lesson. Callers cannot force
   * adoption directly.
   */
  async recordSignal(input: {
    signature: string;
    mechanism: FailureMechanism;
    observation: string;
    rule: string;
    trigger: LessonTrigger;
    evidenceIds: readonly string[];
    repeatCount?: number;
  }): Promise<{ lesson: Lesson; created: boolean; adoptedNow: boolean }> {
    if (!this.enabled) {
      const now = Date.now();
      return {
        lesson: {
          id: 'disabled',
          scope: this.scope,
          kind: 'failure',
          signature: input.signature,
          mechanism: input.mechanism,
          observation: input.observation,
          rule: input.rule,
          trigger: input.trigger,
          evidence: [...input.evidenceIds],
          occurrences: 0,
          confidence: 0,
          status: 'pending',
          appliedCount: 0,
          helpedCount: 0,
          hurtCount: 0,
          version: 0,
          createdAt: now,
          updatedAt: now,
        },
        created: false,
        adoptedNow: false,
      };
    }
    const existing = (await this.list()).find((lesson) => lesson.signature === input.signature);
    const now = Date.now();
    const evidence = [...new Set(input.evidenceIds)].slice(-24);
    const weight = Math.max(1, Math.min(8, Math.round(input.repeatCount ?? 1)));
    if (!existing) {
      const occurrences = Math.max(weight, evidence.length);
      const lesson: Lesson = {
        id: uuidv7(),
        scope: this.scope,
        kind: 'failure',
        signature: input.signature,
        mechanism: input.mechanism,
        observation: input.observation,
        rule: input.rule,
        trigger: input.trigger,
        evidence,
        occurrences,
        confidence: confidenceFor(occurrences),
        status: occurrences >= MIN_ADOPTION_OCCURRENCES ? 'adopted' : 'pending',
        appliedCount: 0,
        helpedCount: 0,
        hurtCount: 0,
        version: 1,
        createdAt: now,
        updatedAt: now,
      };
      await this.store.upsert('lessons', lesson);
      return { lesson, created: true, adoptedNow: lesson.status === 'adopted' };
    }
    const mergedEvidence = [...new Set([...existing.evidence, ...evidence])].slice(-24);
    const occurrences = Math.max(existing.occurrences + weight, mergedEvidence.length);
    const promoted = existing.status === 'pending' && occurrences >= MIN_ADOPTION_OCCURRENCES;
    const next: Lesson = {
      ...existing,
      evidence: mergedEvidence,
      occurrences,
      confidence: confidenceFor(occurrences),
      status: promoted ? 'adopted' : existing.status,
      version: existing.version + 1,
      updatedAt: now,
    };
    await this.store.upsert('lessons', next);
    return { lesson: next, created: false, adoptedNow: promoted };
  }

  async adopted(): Promise<Lesson[]> {
    return (await this.list()).filter((lesson) => lesson.status === 'adopted');
  }

  /**
   * Fold new observations into the stored lesson set. Adoption is gated on
   * repeated evidence; a single failure produces a `pending` record that is
   * visible in the UI but never injected into a prompt.
   */
  async extract(experiences: readonly RunExperience[]): Promise<ExtractionReport> {
    const report: ExtractionReport = { created: [], updated: [], retired: [], procedures: [] };
    if (!this.enabled || experiences.length === 0) return report;

    // The same execution record may arrive more than once (replay, retry,
    // re-import). It is one observation, so it must not inflate occurrence
    // counts or confidence.
    const uniqueExperiences = [...new Map(experiences.map((experience) => [experience.id, experience])).values()];
    const existing = await this.list();
    const bySignature = new Map(existing.map((lesson) => [lesson.signature, lesson]));
    const now = Date.now();
    const observations = detectObservations(uniqueExperiences);

    for (const observation of observations) {
      const current = bySignature.get(observation.signature);
      const evidence = [...new Set(observation.evidence)].slice(-24);
      const occurrences = Math.max(current?.occurrences ?? 0, evidence.length);
      if (!current) {
        const lesson: Lesson = {
          id: uuidv7(),
          scope: this.scope,
          kind: 'failure',
          signature: observation.signature,
          mechanism: observation.mechanism,
          observation: observation.observation,
          rule: observation.rule,
          trigger: {
            ...observation.trigger,
            categories: observation.trigger.categories
              ?? [...observation.categories],
          },
          evidence,
          occurrences,
          confidence: confidenceFor(occurrences),
          status: occurrences >= MIN_ADOPTION_OCCURRENCES ? 'adopted' : 'pending',
          appliedCount: 0,
          helpedCount: 0,
          hurtCount: 0,
          version: 1,
          createdAt: now,
          updatedAt: now,
        };
        await this.store.upsert('lessons', lesson);
        bySignature.set(lesson.signature, lesson);
        report.created.push(lesson);
        continue;
      }

      const mergedEvidence = [...new Set([...current.evidence, ...evidence])].slice(-24);
      const nextOccurrences = Math.max(current.occurrences, mergedEvidence.length);
      const promoted = current.status === 'pending' && nextOccurrences >= MIN_ADOPTION_OCCURRENCES;
      const next: Lesson = {
        ...current,
        evidence: mergedEvidence,
        occurrences: nextOccurrences,
        confidence: confidenceFor(nextOccurrences),
        // A retired lesson is not resurrected by the same evidence that retired it.
        status: promoted ? 'adopted' : current.status,
        version: current.version + 1,
        updatedAt: now,
      };
      if (
        promoted
        || next.confidence !== current.confidence
        || mergedEvidence.length !== current.evidence.length
      ) {
        await this.store.upsert('lessons', next);
        bySignature.set(next.signature, next);
        report.updated.push(next);
      }
    }

    report.procedures = await this.learnProcedures(uniqueExperiences);
    return report;
  }

  /**
   * Outcome feedback for lessons that were actually injected into a run.
   *
   * Credit is granted only for verified success. An unverified completion is
   * counted as applied but not as evidence of help, and a failure counts
   * against the rule. A boolean is still accepted for callers that only know
   * "did something go wrong", where `true` is deliberately mapped to the weak
   * class rather than to verified success.
   */
  async applyOutcome(
    lessonIds: readonly string[],
    evidence: OutcomeEvidence | boolean,
  ): Promise<void> {
    if (!this.enabled || lessonIds.length === 0) return;
    const outcome: OutcomeEvidence = typeof evidence === 'boolean'
      ? (evidence ? 'unverified_success' : 'failure')
      : evidence;
    const lessons = await this.list();
    for (const lesson of lessons) {
      if (!lessonIds.includes(lesson.id)) continue;
      const next: Lesson = {
        ...lesson,
        appliedCount: lesson.appliedCount + 1,
        helpedCount: lesson.helpedCount + (outcome === 'verified_success' ? 1 : 0),
        hurtCount: lesson.hurtCount + (outcome === 'failure' || outcome === 'aborted' ? 1 : 0),
        version: lesson.version + 1,
        updatedAt: Date.now(),
      };
      if (next.hurtCount >= 3 && next.hurtCount > next.helpedCount * 2) {
        next.status = 'retired';
      }
      await this.store.upsert('lessons', next);
    }
  }

  /**
   * Skill acquisition, from observed trajectories.
   *
   * A tool sequence becomes procedural memory only when verified runs support
   * it. Three verified successes with no failures in that shape are required
   * for adoption; anything weaker stays a candidate and is never injected into
   * a prompt. Unverified completions can raise a candidate's confidence but
   * cannot on their own produce an adopted procedure, because "the run ended"
   * is not evidence that the sequence achieved anything.
   *
   * Adoption is not permanent. Failure evidence retires a procedure, and a
   * measured negative transfer (it stops working outside the category it was
   * learned in) retires it too, instead of letting it spread.
   */
  private async learnProcedures(experiences: readonly RunExperience[]): Promise<Procedure[]> {
    const groups = new Map<string, { steps: string[]; runs: RunExperience[] }>();
    for (const experience of experiences) {
      const steps = experience.sequence
        .filter((name): name is string => typeof name === 'string' && !name.startsWith('rlm_'))
        .slice(0, 8);
      if (steps.length < 2) continue;
      const key = steps.join('>');
      const group = groups.get(key) ?? { steps, runs: [] };
      group.runs.push(experience);
      groups.set(key, group);
    }

    const existing = (await this.store.list<Procedure>('procedures')).filter(
      (procedure) => procedure.scope === this.scope,
    );
    const byKey = new Map(existing.map((procedure) => [procedure.steps.join('>'), procedure]));
    const changed: Procedure[] = [];

    for (const [key, group] of groups) {
      const verified = group.runs.filter(isVerifiedSuccess);
      const unverifiedClean = group.runs.filter(
        (experience) => classifyOutcome(experience) === 'unverified_success' && experience.failures === 0,
      );
      const failed = group.runs.filter((experience) => isFailure(experience) || experience.failures > 0);
      // Weighted evidence: verified 1.0, unverified-clean 0.5. Below two units
      // there is not enough signal to record anything.
      const weight = verified.length + unverifiedClean.length * 0.5;
      if (weight < 2) continue;

      const current = byKey.get(key);
      const evidenceBasis = summarizeLearningEvidence(group.runs);
      const basis: VerificationBasis = evidenceBasis.verifiedSamples >= 3 && evidenceBasis.unverifiedSamples === 0
        ? 'verified'
        : evidenceBasis.verifiedSamples > 0
          ? 'mixed'
          : 'unverified';
      const categories = [...new Set(group.runs.map((experience) => experience.category))];
      const surfaces = [...new Set(group.runs.map((experience) => experience.interactionSurface).filter((value): value is string => typeof value === 'string' && value.length > 0))];
      const projects = [...new Set(group.runs.map((experience) => experience.projectId).filter((value): value is string => typeof value === 'string' && value.length > 0))];
      // Transfer is measured from where the sequence was *verified*, not from
      // everywhere it was tried: a category where it failed is the evidence of
      // negative transfer, not a home category.
      const homeCategories = verified.length > 0
        ? [...new Set(verified.map((experience) => experience.category))]
        : categories;
      const priorAdopted = current?.status === 'adopted';
      // Adoption needs both a floor (three verified successes) and a share: if
      // most runs of the sequence are unverified, three lucky verifications do
      // not describe the sequence, they describe the runs that happened to be
      // checked. The Wilson lower bound keeps that conservative without letting
      // a single unbounded unverified tail block a genuinely proven sequence.
      const verifiedShare = group.runs.length > 0 ? verified.length / group.runs.length : 0;
      const adoptionBound = wilsonInterval(verified.length, group.runs.length)[0];
      // The shared evidence policy additionally requires recency-weighted
      // verified samples, so a stale or replayed batch cannot adopt a rule on
      // its own. `adoptionReady` already covers sample count, failures,
      // Wilson lower bound and recency.
      const adoptNow = evidenceBasis.adoptionReady
        && verifiedShare > 0
        && adoptionBound >= 0.4;
      const retireForFailures = priorAdopted && failed.length >= 3 && failed.length > verified.length;
      const transfer = this.measureTransfer(group.steps, experiences, homeCategories, verified.length);
      const retireForTransfer = priorAdopted && transfer?.generalises === false;
      const status: Procedure['status'] = retireForFailures || retireForTransfer
        ? 'retired'
        : adoptNow
          ? 'adopted'
          : priorAdopted
            ? 'adopted'
            : 'candidate';

      const next: Procedure = {
        id: current?.id ?? uuidv7(),
        scope: this.scope,
        name: describeSequence(group.steps),
        trigger: {
          // Applicability is claimed only where the sequence actually worked.
          categories: homeCategories,
          tools: [...new Set(group.steps)],
          ...(surfaces.length > 0 ? { surfaces } : {}),
          ...(projects.length > 0 ? { projects } : {}),
        },
        steps: group.steps,
        successCount: verified.length,
        failureCount: failed.length,
        confidence: Number((weight / Math.max(1, group.runs.length)).toFixed(3)),
        status,
        evidence: group.runs
          .filter((experience) => !isFailure(experience))
          .map((experience) => experience.id)
          .slice(-12),
        version: (current?.version ?? 0) + 1,
        createdAt: current?.createdAt ?? Date.now(),
        updatedAt: Date.now(),
        verificationBasis: basis,
        preconditions: [
          `Task category: ${categories.join(', ')}`,
          `Tools available: ${group.steps.join(', ')}`,
        ],
        verification: verified.length > 0
          ? ['A check must run after the last change and pass before completion is claimed.']
          : ['Not verified yet: this sequence is a candidate, not an established procedure.'],
        failureModes: [...new Set(
          failed.map((experience) => experience.failureSignature ?? 'run failed'),
        )].slice(0, 6),
        models: [...new Set(group.runs.map((experience) => experience.model))].slice(0, 6),
        transfer,
        retiredAt: status === 'retired' ? Date.now() : current?.retiredAt ?? null,
        contraindications: failed.length > 0
          ? [...new Set(failed.map((experience) => experience.failureSignature ?? 'a run with this sequence failed'))]
            .slice(0, 4)
            .map((signature) => `Observed failure for this sequence: ${signature}`)
          : ['Not established outside the recorded category, tools, surface and project.'],
        requiredCapabilities: [...new Set(group.steps)],
        expectedResult: `Verified completion of a ${homeCategories.join(', ')} task using ${group.steps.join(' > ')}.`,
        applicability: {
          ...(surfaces.length > 0 ? { surfaces } : {}),
          ...(projects.length > 0 ? { projects } : {}),
        },
        performanceHistory: group.runs.slice(-8).map((experience) => ({
          at: experience.finishedAt,
          outcome: isVerifiedSuccess(experience) ? 'verified' as const : 'failed' as const,
          runId: experience.id,
        })),
        evidenceBasis: toEvidenceBasis(evidenceBasis),
      };
      await this.store.upsert('procedures', next);
      changed.push(next);
    }
    return changed;
  }

  /**
   * Transfer measurement over the same history: does this exact sequence work
   * outside the category it was learned in? Negative transfer is the reason a
   * popular sequence must not be applied globally.
   */
  private measureTransfer(
    steps: readonly string[],
    experiences: readonly RunExperience[],
    sourceCategories: readonly TaskCategory[],
    verifiedAtHome: number,
  ): ProcedureTransfer | null {
    if (verifiedAtHome === 0) return null;
    const key = steps.join('>');
    const elsewhere = experiences.filter((experience) =>
      !sourceCategories.includes(experience.category)
      && experience.sequence.filter((name) => !name.startsWith('rlm_')).slice(0, 8).join('>') === key,
    );
    if (elsewhere.length === 0) {
      return {
        sourceCategories: [...sourceCategories],
        verifiedElsewhere: [],
        trials: 0,
        successes: 0,
        failures: 0,
        generalises: null,
      };
    }
    const successes = elsewhere.filter(isVerifiedSuccess);
    const failures = elsewhere.filter((experience) => isFailure(experience) || experience.failures > 0);
    // Three trials is the minimum before claiming either direction.
    const generalises = elsewhere.length >= 3
      ? successes.length / elsewhere.length >= 0.6
      : null;
    return {
      sourceCategories: [...sourceCategories],
      verifiedElsewhere: [...new Set(successes.map((experience) => experience.category))],
      trials: elsewhere.length,
      successes: successes.length,
      failures: failures.length,
      generalises,
    };
  }
}

function confidenceFor(occurrences: number): number {
  // 2 observations → 0.5, 4 → 0.67, 9 → 0.82. Never certainty.
  return Number(Math.min(0.9, occurrences / (occurrences + 2)).toFixed(3));
}

function describeSequence(steps: readonly string[]): string {
  return bounded(steps.map((step) => step.replace(/_/g, ' ')).join(' → '), 120);
}

/** Corrections are recognized from structure, not sentiment. */
export function detectCorrectionSignal(text: string): boolean {
  const clean = normalizeText(text);
  if (clean.length === 0) return false;
  return /^(no\b|nope\b|not quite\b|that'?s (?:wrong|incorrect|not what)\b|actually\b|i (?:meant|said)\b|instead\b|you (?:missed|forgot|got)\b)/.test(clean)
    || /\b(i (?:meant|wanted|said)|not what i asked|try again|redo (?:this|it))\b/.test(clean);
}
