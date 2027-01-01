/**
 * Adaptive RLM threshold evaluation.
 *
 * The adjustment is bounded and evidence-gated:
 *   - verified outcomes only (`verificationPassed`), never clean completions
 *   - runs whose verification was unavailable are excluded from verified rates
 *     instead of being counted as failures
 *   - treated and control runs are only compared inside the same category and
 *     task-size band (cohorts from recorded decision inputs)
 *   - a cohort must have at least RLM_ADAPT_MIN_SAMPLES verified runs per arm
 *   - the threshold moves only when the 95% Wilson interval for the treated arm
 *     excludes the control rate, so noisy small samples change nothing
 *   - assignment is observed, not randomised: this is association, not causal
 *     proof, and the bounded step reflects that
 */

import { classifyOutcome } from '../outcome';
import { wilsonInterval } from '../rsi/statistics';
import type { RlmCategoryEvidence, RunExperience, TaskCategory } from '../types';

export const RLM_ADAPT_MIN_SAMPLES = 6;
export const RLM_ADAPT_STEP = 0.05;
const OFFSET_MIN = -0.2;
const OFFSET_MAX = 0.3;

export type TaskSizeShape = 'small' | 'medium' | 'large' | 'unknown';

export function taskSizeShape(experience: RunExperience): TaskSizeShape {
  const externalChars = experience.signals?.externalChars;
  if (typeof externalChars !== 'number' || !Number.isFinite(externalChars)) return 'unknown';
  if (externalChars < 16_000) return 'small';
  if (externalChars < 48_000) return 'medium';
  return 'large';
}

interface Group {
  withVerified: number;
  withSuccess: number;
  withoutVerified: number;
  withoutSuccess: number;
  withClean: number;
  withoutClean: number;
  withUnverified: number;
  withoutUnverified: number;
  from: number | null;
  to: number | null;
}

function emptyGroup(): Group {
  return {
    withVerified: 0, withSuccess: 0,
    withoutVerified: 0, withoutSuccess: 0,
    withClean: 0, withoutClean: 0,
    withUnverified: 0, withoutUnverified: 0,
    from: null, to: null,
  };
}

export interface RlmAdaptationOptions {
  readonly now: number;
  /** Categories already present in stored metadata, so stale entries persist. */
  readonly existingCategories?: readonly TaskCategory[];
}

export function evaluateRlmAdaptation(
  experiences: readonly RunExperience[],
  previous: Partial<Record<TaskCategory, RlmCategoryEvidence>>,
  options: RlmAdaptationOptions,
): Partial<Record<TaskCategory, RlmCategoryEvidence>> {
  const totals = new Map<TaskCategory, Group>();
  const cohorts = new Map<string, { category: TaskCategory; shape: TaskSizeShape; group: Group }>();

  for (const experience of experiences) {
    const outcome = classifyOutcome(experience);
    const verifiedSuccess = outcome === 'verified_success';
    // Verification was available when a check actually ran (passed or failed).
    // An execution failure without a check is NOT a verified failure.
    const verificationAvailable = verifiedSuccess
      || experience.verificationPassed === false;
    const clean = verifiedSuccess || (outcome === 'unverified_success' && experience.failures === 0);
    const shape = taskSizeShape(experience);

    const total = totals.get(experience.category) ?? emptyGroup();
    totals.set(experience.category, total);
    const targets: Group[] = [total];
    if (shape !== 'unknown') {
      const key = `${experience.category}|${shape}`;
      const existing = cohorts.get(key);
      const cohort = existing ?? { category: experience.category, shape, group: emptyGroup() };
      if (!existing) cohorts.set(key, cohort);
      targets.push(cohort.group);
    }

    for (const target of targets) {
      target.from = target.from === null ? experience.finishedAt : Math.min(target.from, experience.finishedAt);
      target.to = target.to === null ? experience.finishedAt : Math.max(target.to, experience.finishedAt);
      if (experience.rlm.used) {
        if (clean) target.withClean += 1;
        if (verificationAvailable) {
          target.withVerified += 1;
          if (verifiedSuccess) target.withSuccess += 1;
        } else {
          target.withUnverified += 1;
        }
      } else {
        if (clean) target.withoutClean += 1;
        if (verificationAvailable) {
          target.withoutVerified += 1;
          if (verifiedSuccess) target.withoutSuccess += 1;
        } else {
          target.withoutUnverified += 1;
        }
      }
    }
  }

  const categories = new Set<TaskCategory>([
    ...totals.keys(),
    ...Object.keys(previous) as TaskCategory[],
    ...(options.existingCategories ?? []),
  ]);
  const result: Partial<Record<TaskCategory, RlmCategoryEvidence>> = {};

  for (const category of categories) {
    const total = totals.get(category) ?? emptyGroup();
    let offset = previous[category]?.thresholdOffset ?? 0;

    const comparable = [...cohorts.values()]
      .filter((cohort) => cohort.category === category
        && cohort.group.withVerified >= RLM_ADAPT_MIN_SAMPLES
        && cohort.group.withoutVerified >= RLM_ADAPT_MIN_SAMPLES)
      .sort((left, right) => {
        const leftMin = Math.min(left.group.withVerified, left.group.withoutVerified);
        const rightMin = Math.min(right.group.withVerified, right.group.withoutVerified);
        return rightMin - leftMin;
      });
    const cohort = comparable[0];

    if (cohort) {
      const group = cohort.group;
      const withoutRate = group.withoutSuccess / group.withoutVerified;
      const [withLower, withUpper] = wilsonInterval(group.withSuccess, group.withVerified);
      if (withLower > withoutRate) {
        offset = clampOffset(offset - RLM_ADAPT_STEP);
      } else if (withUpper < withoutRate) {
        offset = clampOffset(offset + RLM_ADAPT_STEP);
      }
    }

    result[category] = {
      withRlm: total.withVerified + total.withUnverified,
      withoutRlm: total.withoutVerified + total.withoutUnverified,
      withRlmSuccess: total.withSuccess,
      withoutRlmSuccess: total.withoutSuccess,
      withRlmVerified: total.withVerified,
      withoutRlmVerified: total.withoutVerified,
      withRlmClean: total.withClean,
      withoutRlmClean: total.withoutClean,
      withRlmUnverified: total.withUnverified,
      withoutRlmUnverified: total.withoutUnverified,
      ...(cohort ? {
        withRlmLower: Number(wilsonInterval(cohort.group.withSuccess, cohort.group.withVerified)[0].toFixed(3)),
        withoutRlmLower: Number(wilsonInterval(cohort.group.withoutSuccess, cohort.group.withoutVerified)[0].toFixed(3)),
        windowFrom: cohort.group.from,
        windowTo: cohort.group.to,
      } : {}),
      thresholdOffset: offset,
      updatedAt: options.now,
    };
  }

  return result;
}

function clampOffset(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(OFFSET_MAX, Math.max(OFFSET_MIN, Number(value.toFixed(3))));
}
