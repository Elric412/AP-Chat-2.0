/**
 * Continual-harness refinement.
 *
 * Prime Agent's `/refine` asks a model to rewrite parts of its harness. That is
 * powerful and unverifiable. This refiner is deterministic instead: it reads
 * structured evidence the runtime already recorded (outcomes, failed tools,
 * error classes, repeated shapes, user corrections) and proposes small harness
 * entries that cite the runs that justified them.
 *
 * Consequences, stated plainly:
 *
 *   - No model call, no invented instruction, no rewrite of unrelated entries.
 *   - A proposal with one observation stays a candidate and is never injected.
 *   - The registry, not the refiner, decides status and writes history.
 */

import type { RunExperience, TaskCategory } from '../types';
import { normalizeHarnessName } from './registry';
import type { HarnessEntry, HarnessProposal, RefineObservation } from './types';

const MAX_PROPOSALS = 6;

export function experienceToObservation(experience: RunExperience): RefineObservation {
  return {
    id: experience.id,
    category: experience.category,
    outcome: experience.outcome,
    feedback: experience.feedback,
    failures: experience.failures,
    tools: experience.tools.map((tool) => ({
      name: tool.name,
      status: tool.status,
      ...(tool.errorCategory ? { errorCategory: tool.errorCategory } : {}),
      ...(tool.observed !== undefined ? { observed: tool.observed } : {}),
    })),
    sequence: experience.sequence,
    constraints: experience.constraints,
    rlmUsed: experience.rlm.used,
  };
}

function signature(text: string): string {
  let hash = 0;
  for (let index = 0; index < text.length; index += 1) {
    hash = (hash * 31 + text.charCodeAt(index)) | 0;
  }
  return Math.abs(hash).toString(36);
}

function namesIn(observations: readonly RefineObservation[]): string[] {
  return [...new Set(observations.flatMap((item) => item.tools.map((tool) => tool.name)))].slice(0, 12);
}

function categoriesIn(observations: readonly RefineObservation[]): TaskCategory[] {
  return [...new Set(observations.map((item) => item.category))];
}

/** Failure guidance text per error class. Only known classes get advice. */
const FAILURE_ADVICE: Record<string, string> = {
  invalid_arguments:
    'Read the tool schema once, then send only the arguments it declares. One corrected call beats three near-misses.',
  timeout:
    'Prefer a narrower request over a retry of the same shape. If it timed out once, reduce the scope or split it.',
  network:
    'A network failure is not evidence about the task. Report it and retry once with the same inputs before changing approach.',
  permission:
    'Do not retry a denied operation. State what was refused and choose a different path or ask the user.',
  not_found:
    'Confirm the path or identifier exists before writing against it; a missing resource usually means the wrong root, not a transient fault.',
  rate_limit:
    'Back off and batch work instead of issuing the same call repeatedly.',
};

export class HarnessRefiner {
  /**
   * @param observations recent runs, newest last
   * @param entries the active + candidate entries already stored
   */
  propose(
    observations: readonly RefineObservation[],
    entries: readonly HarnessEntry[],
  ): HarnessProposal[] {
    const proposals: HarnessProposal[] = [];
    const push = (proposal: HarnessProposal) => {
      if (proposals.length >= MAX_PROPOSALS) return;
      if (proposals.some((item) => item.kind === proposal.kind && item.name === proposal.name)) return;
      const existing = entries.find((entry) => entry.kind === proposal.kind && entry.name === proposal.name);
      // A retirement applies to an entry whose body is by definition unchanged.
      if (
        proposal.action !== 'retire'
        && existing
        && existing.body.trim() === proposal.body.trim()
        && existing.status === 'active'
      ) return;
      proposals.push({
        ...proposal,
        ...(existing ? { targetId: existing.id } : {}),
      });
    };

    /* 1. A tool that fails the same way twice gets one piece of advice. */
    const failures = new Map<string, RefineObservation[]>();
    for (const observation of observations) {
      for (const tool of observation.tools) {
        if (tool.status === 'unobserved' || tool.observed === false || tool.status === 'success' || tool.status === 'reused') continue;
        const key = `${tool.name}|${tool.errorCategory ?? 'unknown'}`;
        const bucket = failures.get(key) ?? [];
        if (!bucket.some((item) => item.id === observation.id)) bucket.push(observation);
        failures.set(key, bucket);
      }
    }
    for (const [key, bucket] of [...failures.entries()].sort((left, right) => right[1].length - left[1].length)) {
      if (bucket.length < 2) continue;
      const [toolName, errorCategory] = key.split('|');
      const advice = FAILURE_ADVICE[errorCategory ?? ''] ?? 'After a second identical failure, change the approach instead of retrying it.';
      push({
        id: `refine:${key}`,
        kind: 'prompt',
        name: normalizeHarnessName(`recover-${toolName}-${errorCategory}`),
        description: `Recovery guidance for ${toolName} (${errorCategory}).`,
        body: `${toolName} failed with ${errorCategory} in ${bucket.length} runs. ${advice}`,
        trigger: { tools: [toolName], categories: categoriesIn(bucket) },
        action: 'create',
        evidence: bucket.map((item) => item.id),
        confidence: 0.6,
        reason: 'same tool failed the same way repeatedly',
      });
    }

    /* 2. Unverified completions: the run must check before claiming success. */
    const unverified = observations.filter(
      (item) => item.outcome === 'completed' && item.failures === 0 && item.tools.length > 0,
    );
    if (unverified.length >= 2) {
      push({
        id: 'refine:verification',
        kind: 'prompt',
        name: 'verify-before-claiming',
        description: 'Verify work when the run changed or produced something.',
        body:
          `Runs that touched files or produced artifacts finished without verification ${unverified.length} times. `
          + 'When you changed something, run one concrete check (build, test, or a read-back of the result) and say what it returned.',
        trigger: { categories: categoriesIn(unverified) },
        action: 'create',
        evidence: unverified.map((item) => item.id),
        confidence: 0.55,
        reason: 'repeated unverified completion after tool use',
      });
    }

    /* 3. Repeating the identical tool shape twice in one run. */
    const repeated = observations.filter((item) => hasImmediateRepeat(item.sequence));
    if (repeated.length >= 2) {
      push({
        id: 'refine:repeats',
        kind: 'prompt',
        name: 'change-approach-on-repeat',
        description: 'Stop repeating an identical call.',
        body:
          `Identical tool calls repeated back-to-back in ${repeated.length} runs. `
          + 'If a call returns the same result twice, change the query, the scope or the tool — do not resend it.',
        trigger: { tools: namesIn(repeated) },
        action: 'create',
        evidence: repeated.map((item) => item.id),
        confidence: 0.55,
        reason: 'immediate repeated tool calls',
      });
    }

    /* 4. Failed research/analysis without externalizing context. */
    const contextMisses = observations.filter(
      (item) =>
        (item.category === 'research' || item.category === 'analysis' || item.category === 'coding')
        && item.outcome === 'failed'
        && !item.rlmUsed,
    );
    if (contextMisses.length >= 2) {
      push({
        id: 'refine:context',
        kind: 'memory',
        name: 'externalize-large-context',
        description: 'Inspect large material with the recursive context tools.',
        body:
          `Long ${[...new Set(contextMisses.map((item) => item.category))].join('/')} tasks failed without exploring externalized context `
          + `${contextMisses.length} times. When the answer depends on a large corpus, use the recursive context tools (outline, search, open) before answering.`,
        trigger: { categories: categoriesIn(contextMisses) },
        action: 'create',
        evidence: contextMisses.map((item) => item.id),
        confidence: 0.5,
        reason: 'context-heavy tasks failed without exploration',
      });
    }

    /* 5. A corrected answer becomes durable memory, with the user's own words. */
    const corrections = observations.filter((item) => item.feedback === 'correction');
    if (corrections.length >= 2) {
      const constraints = [...new Set(corrections.flatMap((item) => item.constraints))].slice(0, 3);
      push({
        id: 'refine:corrections',
        kind: 'memory',
        name: 'respect-stated-corrections',
        description: 'Apply corrections the user already made.',
        body:
          'Earlier answers in this workspace were corrected. '
          + (constraints.length > 0
            ? `The user stated: ${constraints.join('; ')}. `
            : '')
          + 'Check the constraint before answering instead of repeating the corrected shape.',
        trigger: { categories: categoriesIn(corrections) },
        action: 'create',
        evidence: corrections.map((item) => item.id),
        confidence: 0.6,
        reason: 'repeated user corrections',
      });
    }

    /* 6. A verified tool sequence that succeeded twice becomes a skill. */
    const skills = new Map<string, RefineObservation[]>();
    for (const observation of observations) {
      if (observation.outcome !== 'verified' || observation.sequence.length < 2) continue;
      const key = observation.sequence.join('>');
      const bucket = skills.get(key) ?? [];
      bucket.push(observation);
      skills.set(key, bucket);
    }
    for (const [key, bucket] of [...skills.entries()].sort((left, right) => right[1].length - left[1].length)) {
      if (bucket.length < 2) continue;
      push({
        id: `refine:skill:${signature(key)}`,
        kind: 'skill',
        name: normalizeHarnessName(`procedure-${key.split('>').slice(0, 3).join('-')}`),
        description: `Verified sequence: ${key.replace(/>/g, ' → ')}.`,
        body:
          `Verified in ${bucket.length} runs: ${key.replace(/>/g, ' → ')}. `
          + 'Follow this order when the task has the same shape, and keep the verification step last.',
        trigger: { tools: key.split('>').slice(0, 4), categories: categoriesIn(bucket) },
        action: 'create',
        evidence: bucket.map((item) => item.id),
        confidence: 0.6,
        reason: 'same sequence verified repeatedly',
      });
      break;
    }

    /* 7. A recurring role worth delegating to a specialist child. */
    const struggling = observations.filter((item) => item.outcome === 'failed' && item.tools.length >= 2);
    if (struggling.length >= 2) {
      const categories = categoriesIn(struggling);
      push({
        id: 'refine:subagent:verifier',
        kind: 'subagent',
        name: 'verification-specialist',
        description: 'Child agent that checks a change independently.',
        body:
          'Use a separate child agent to verify a finished change: it reads the diff, runs the relevant check, '
          + 'and reports pass/fail with the command output. It never edits the work it reviews.',
        trigger: { categories },
        action: 'create',
        evidence: struggling.map((item) => item.id),
        confidence: 0.5,
        reason: 'recurring failures suggest independent verification',
        spec: {
          role: 'verifier',
          capabilities: ['files', 'code'],
          maxIterations: 6,
          brief: 'Verify the parent agent\'s change without modifying it; report evidence, not opinions.',
        },
      });
    }

    /* 8. Retire an entry that has only ever hurt. */
    for (const entry of entries) {
      if (entry.status !== 'active' || entry.provenance !== 'refine') continue;
      if (entry.failureCount >= 2 && entry.successCount === 0) {
        push({
          id: `refine:retire:${entry.id}`,
          kind: entry.kind,
          name: entry.name,
          description: entry.description,
          body: entry.body,
          trigger: entry.trigger,
          action: 'retire',
          targetId: entry.id,
          evidence: entry.evidence,
          confidence: entry.confidence,
          reason: 'learned entry never helped a run',
        });
      }
    }

    return proposals.slice(0, MAX_PROPOSALS);
  }
}

function hasImmediateRepeat(sequence: readonly string[]): boolean {
  for (let index = 1; index < sequence.length; index += 1) {
    if (sequence[index] === sequence[index - 1]) return true;
  }
  return false;
}
