/**
 * Controlled source-level improvement pathway.
 *
 * RSI may identify source weaknesses and stage a reviewable candidate patch.
 * It can never hot-apply a patch, never modify protected evaluation/security
 * scopes, and never execute shell commands supplied by the candidate. The
 * evaluation runs in an isolated git worktree using host-supplied commands and
 * a protected benchmark comparison; a passing result is "approved for review",
 * which still requires CI and human merge.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { uuidv7 } from '../../lib/uuid';
import {
  ArtifactRegistry,
  parseArtifactPayload,
  protectedSourcePathProblem,
  type ArtifactDraft,
  type ImprovementArtifact,
  type SourcePatchPayload,
} from './artifacts';
import { getImprovementTarget } from './targets';
import type { IntelligenceStore } from '../types';

export interface SourcePatchDraft {
  readonly targetId: string;
  readonly summary: string;
  readonly files: readonly string[];
  readonly patch: string;
  readonly tests: readonly string[];
  readonly hypothesis?: string;
  readonly weaknessId?: string | null;
  readonly evidenceIds?: readonly string[];
}

export interface SourcePatchDraftValidation {
  readonly ok: boolean;
  readonly problem: string | null;
  readonly payload: SourcePatchPayload | null;
}

/**
 * Validate a candidate source patch before it reaches the artifact registry.
 * Only class-C review targets accept source patches; protected paths refuse.
 */
export function validateSourcePatchDraft(draft: SourcePatchDraft): SourcePatchDraftValidation {
  const target = getImprovementTarget(draft.targetId);
  if (!target) return { ok: false, problem: `Unknown improvement target "${draft.targetId}".`, payload: null };
  if (!target.supported) {
    return { ok: false, problem: `Target "${draft.targetId}" is unsupported: ${target.unsupportedReason ?? 'not improvable'}.`, payload: null };
  }
  if (target.riskClass !== 'C' || target.activation !== 'review_patch') {
    return { ok: false, problem: `Target "${draft.targetId}" is not a review-only source target (risk ${target.riskClass}).`, payload: null };
  }
  if (!target.allowedChangeTypes.includes('source_patch')) {
    return { ok: false, problem: `Target "${draft.targetId}" does not accept source_patch artifacts.`, payload: null };
  }
  const pathProblem = protectedSourcePathProblem(draft.files);
  if (pathProblem) return { ok: false, problem: pathProblem, payload: null };
  const raw: Record<string, unknown> = {
    kind: 'source_patch',
    summary: draft.summary,
    files: [...draft.files],
    patch: draft.patch,
    tests: [...draft.tests],
    ...(draft.hypothesis !== undefined ? { hypothesis: draft.hypothesis } : {}),
  };
  const parsed = parseArtifactPayload('source_patch', raw);
  if (!parsed.ok) return { ok: false, problem: parsed.problem, payload: null };
  const payload = parsed.payload as SourcePatchPayload;
  const touchesProtected = protectedSourcePathProblem(payload.files);
  if (touchesProtected) return { ok: false, problem: touchesProtected, payload: null };
  return { ok: true, problem: null, payload };
}

/** Stage a validated source patch as review_required. It can never auto-activate. */
export async function registerReviewableSourcePatch(
  store: IntelligenceStore,
  scope: string,
  draft: SourcePatchDraft,
  provenance: { readonly weaknessId?: string | null; readonly evidenceIds?: readonly string[]; readonly origin?: 'heuristic' | 'reflective' } = {},
): Promise<ImprovementArtifact> {
  const validation = validateSourcePatchDraft(draft);
  if (!validation.ok || validation.payload === null) {
    throw new Error(validation.problem ?? 'Invalid source patch draft.');
  }
  const registry = new ArtifactRegistry(store, scope);
  const artifactDraft: ArtifactDraft = {
    targetId: draft.targetId,
    type: 'source_patch',
    payload: validation.payload,
    provenance: {
      weaknessId: provenance.weaknessId ?? draft.weaknessId ?? null,
      evidenceIds: [...(provenance.evidenceIds ?? draft.evidenceIds ?? [])],
      origin: provenance.origin ?? 'heuristic',
    },
    note: 'Reviewable source patch candidate; requires isolated evaluation, CI and human approval.',
  };
  const artifact = await registry.stage(artifactDraft);
  if (artifact.status !== 'review_required') {
    throw new Error(`Source patch artifact was staged as ${artifact.status}; expected review_required.`);
  }
  return artifact;
}

export interface IsolatedCheckResult {
  readonly name: string;
  readonly passed: boolean;
  readonly detail: string;
}

export interface SourcePatchWorkspace {
  readonly id: string;
  applyPatch(patchText: string): Promise<{ readonly ok: boolean; readonly detail: string }>;
  runChecks(checks: readonly string[]): Promise<readonly IsolatedCheckResult[]>;
  cleanup(): Promise<void>;
}

/** Host-provided isolated environment. Commands come from the host, never the candidate. */
export interface IsolatedSourceEvaluator {
  prepare(artifact: ImprovementArtifact): Promise<SourcePatchWorkspace>;
}

export interface ProtectedBenchmarkComparison {
  readonly baselineScore: number;
  readonly candidateScore: number;
  readonly minLift?: number;
  readonly allowedRegression?: number;
  readonly samples?: number;
}

export interface ProviderComparison {
  readonly provider: string;
  readonly model: string;
  readonly baselineQuality: number;
  readonly candidateQuality: number;
  readonly samples: number;
}

export type SourcePatchVerdict = 'approved_for_review' | 'inconclusive' | 'rejected';

export interface SourcePatchVerdictInput {
  readonly patchApplied: boolean;
  readonly checks: readonly IsolatedCheckResult[];
  readonly requiredChecks: readonly string[];
  readonly protectedBenchmark?: ProtectedBenchmarkComparison | null;
  readonly providerComparison?: ProviderComparison | null;
  readonly minimumProviderSamples?: number;
}

export interface SourcePatchVerdictResult {
  readonly verdict: SourcePatchVerdict;
  readonly reasons: readonly string[];
}

/** Pure verdict. Approval is only ever "for review"; activation is not this pipeline's job. */
export function decideSourcePatchVerdict(input: SourcePatchVerdictInput): SourcePatchVerdictResult {
  const reasons: string[] = [];
  if (!input.patchApplied) return { verdict: 'rejected', reasons: ['The candidate patch did not apply cleanly in the isolated workspace.'] };
  const failed = input.checks.filter((check) => !check.passed);
  if (failed.length > 0) {
    return { verdict: 'rejected', reasons: failed.map((check) => `Targeted check failed: ${check.name} (${check.detail})`) };
  }
  const passedNames = new Set(input.checks.filter((check) => check.passed).map((check) => check.name));
  const missing = input.requiredChecks.filter((name) => !passedNames.has(name));
  if (missing.length > 0) {
    return { verdict: 'inconclusive', reasons: [`Required checks did not run: ${missing.join(', ')}.`] };
  }
  if (!input.protectedBenchmark) {
    return { verdict: 'inconclusive', reasons: ['No protected benchmark comparison was supplied; the candidate cannot be judged.'] };
  }
  const benchmark = input.protectedBenchmark;
  const allowedRegression = benchmark.allowedRegression ?? 0;
  const minLift = benchmark.minLift ?? 0.05;
  if ((benchmark.samples ?? 0) > 0 && (benchmark.samples ?? 0) < 4) {
    return { verdict: 'inconclusive', reasons: [`Protected benchmark has only ${benchmark.samples} sample(s); at least 4 are required.`] };
  }
  const lift = benchmark.candidateScore - benchmark.baselineScore;
  if (lift < -allowedRegression) {
    return { verdict: 'rejected', reasons: [`Protected benchmark regressed by ${Math.abs(lift).toFixed(3)} (allowed ${allowedRegression}).`] };
  }
  if (lift < minLift) {
    return { verdict: 'inconclusive', reasons: [`Protected benchmark lift ${lift.toFixed(3)} is below the required ${minLift}; baseline behaviour is kept.`] };
  }
  reasons.push(`Protected benchmark improved by ${lift.toFixed(3)} with no regression.`);
  const provider = input.providerComparison ?? null;
  if (provider) {
    const minSamples = input.minimumProviderSamples ?? 10;
    if (provider.samples < minSamples) return { verdict: 'inconclusive', reasons: [...reasons, `Provider comparison has ${provider.samples}/${minSamples} samples.`] };
    const providerLift = provider.candidateQuality - provider.baselineQuality;
    if (providerLift < -allowedRegression) return { verdict: 'rejected', reasons: [...reasons, `Provider-backed evaluation regressed by ${Math.abs(providerLift).toFixed(3)} on ${provider.provider}/${provider.model}.`] };
    if (providerLift < 0.05) return { verdict: 'inconclusive', reasons: [...reasons, `Provider-backed lift ${providerLift.toFixed(3)} is too small; existing behaviour is kept.`] };
    reasons.push(`Provider-backed evaluation on ${provider.provider}/${provider.model} improved by ${providerLift.toFixed(3)} over ${provider.samples} samples.`);
  } else {
    reasons.push('No provider-backed comparison was supplied; real-world quality remains unproven until it runs.');
  }
  return { verdict: 'approved_for_review', reasons };
}

export interface SourcePatchEvaluationResult {
  readonly artifactId: string;
  readonly verdict: SourcePatchVerdict;
  readonly reasons: readonly string[];
  readonly checks: readonly IsolatedCheckResult[];
  readonly patchApplied: boolean;
  readonly requiresCi: true;
  readonly requiresHumanReview: true;
  readonly activated: false;
}

/**
 * Run a candidate patch through an isolated workspace and return a review
 * decision. Never mutates the candidate artifact's status and never activates.
 */
export async function evaluateSourcePatchInIsolation(input: {
  readonly artifact: ImprovementArtifact;
  readonly evaluator: IsolatedSourceEvaluator;
  readonly requiredChecks: readonly string[];
  readonly protectedBenchmark?: ProtectedBenchmarkComparison | null;
  readonly providerComparison?: ProviderComparison | null;
  readonly minimumProviderSamples?: number;
}): Promise<SourcePatchEvaluationResult> {
  const { artifact } = input;
  if (artifact.type !== 'source_patch' || artifact.payload.kind !== 'source_patch') {
    throw new Error('Only source_patch artifacts can enter isolated source evaluation.');
  }
  const target = getImprovementTarget(artifact.targetId);
  if (!target || target.riskClass !== 'C' || target.activation !== 'review_patch' || !target.supported) {
    throw new Error(`Target "${artifact.targetId}" is not a reviewable class-C source target.`);
  }
  const pathProblem = protectedSourcePathProblem(artifact.payload.files);
  if (pathProblem) throw new Error(pathProblem);
  if (artifact.status === 'active') {
    throw new Error('An active artifact cannot enter isolated evaluation; roll it back first.');
  }
  const workspace = await input.evaluator.prepare(artifact);
  let patchApplied = false;
  let checks: IsolatedCheckResult[] = [];
  try {
    const applied = await workspace.applyPatch(artifact.payload.patch);
    patchApplied = applied.ok;
    if (patchApplied) {
      checks = [...await workspace.runChecks(input.requiredChecks)];
    }
  } finally {
    await workspace.cleanup().catch(() => undefined);
  }
  const decision = decideSourcePatchVerdict({
    patchApplied,
    checks,
    requiredChecks: input.requiredChecks,
    ...(input.protectedBenchmark !== undefined ? { protectedBenchmark: input.protectedBenchmark } : {}),
    ...(input.providerComparison !== undefined ? { providerComparison: input.providerComparison } : {}),
    ...(input.minimumProviderSamples !== undefined ? { minimumProviderSamples: input.minimumProviderSamples } : {}),
  });
  return {
    artifactId: artifact.id,
    verdict: decision.verdict,
    reasons: decision.reasons,
    checks,
    patchApplied,
    requiresCi: true,
    requiresHumanReview: true,
    activated: false,
  };
}

export interface GitWorktreeEvaluatorOptions {
  readonly repoRoot: string;
  /** Fixed host commands keyed by check name. Never derived from the candidate payload. */
  readonly commandByCheck: Readonly<Record<string, { readonly command: string; readonly args: readonly string[] }>>;
  readonly timeoutMs?: number;
}

/**
 * Real isolated evaluator: detached git worktree under the OS temp directory,
 * patch applied with `git apply`, then host-defined commands run without a
 * shell. The worktree is always removed.
 */
export function createGitWorktreeEvaluator(options: GitWorktreeEvaluatorOptions): IsolatedSourceEvaluator {
  return {
    async prepare(): Promise<SourcePatchWorkspace> {
      const id = uuidv7();
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apchat-rsi-patch-'));
      const worktree = path.join(dir, 'tree');
      execFileSync('git', ['worktree', 'add', '--detach', worktree, 'HEAD'], {
        cwd: options.repoRoot,
        stdio: 'pipe',
      });
      return {
        id,
        async applyPatch(patchText: string) {
          const patchFile = path.join(dir, 'candidate.patch');
          fs.writeFileSync(patchFile, patchText, 'utf8');
          try {
            execFileSync('git', ['apply', '--check', patchFile], { cwd: worktree, stdio: 'pipe' });
            execFileSync('git', ['apply', patchFile], { cwd: worktree, stdio: 'pipe' });
            return { ok: true, detail: 'git apply succeeded in isolated worktree' };
          } catch (error) {
            return { ok: false, detail: error instanceof Error ? error.message.slice(0, 300) : String(error) };
          }
        },
        async runChecks(checks: readonly string[]) {
          const results: IsolatedCheckResult[] = [];
          for (const name of checks) {
            const spec = options.commandByCheck[name];
            if (!spec) {
              results.push({ name, passed: false, detail: 'No host command is configured for this check.' });
              continue;
            }
            try {
              execFileSync(spec.command, [...spec.args], {
                cwd: worktree,
                stdio: 'pipe',
                timeout: options.timeoutMs ?? 180_000,
                env: { ...process.env, APCHAT_RSI_ISOLATED: '1' },
              });
              results.push({ name, passed: true, detail: `${spec.command} exited 0` });
            } catch (error) {
              const status = (error as { status?: number | null }).status;
              results.push({ name, passed: false, detail: `${spec.command} failed${typeof status === 'number' ? ` with exit ${status}` : ''}` });
            }
          }
          return results;
        },
        async cleanup() {
          try {
            execFileSync('git', ['worktree', 'remove', '--force', worktree], { cwd: options.repoRoot, stdio: 'pipe' });
          } catch {
            // If git refused, remove the temporary directory directly.
          }
          fs.rmSync(dir, { recursive: true, force: true });
        },
      };
    },
  };
}
