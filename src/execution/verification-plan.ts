/**
 * Verification planning.
 *
 * The Intent Contract says what must be true; this module says what would
 * establish it. Every step names its executor because the difference matters:
 * a deterministic check is evidence, an agent-written test is a hypothesis
 * until it is shown to fail on a broken implementation.
 *
 * The plan is derived only from the contract, so it cannot be weakened by a
 * later plan revision that drops a criterion.
 */

import type { AcceptanceCriterion, IntentContract } from './types';

export type VerificationFamily =
  | 'artifact_integrity'
  | 'execution_evidence'
  | 'external_receipt'
  | 'typecheck'
  | 'unit_tests'
  | 'build'
  | 'lint'
  | 'security'
  | 'migration'
  | 'browser'
  | 'accessibility'
  | 'source_citation'
  | 'human_review';

export type VerificationExecutor = 'deterministic' | 'agent_generated' | 'human';

export interface VerificationStep {
  id: string;
  family: VerificationFamily;
  executor: VerificationExecutor;
  mandatory: boolean;
  criterionIds: string[];
  reason: string;
}

export interface VerificationPlan {
  intentId: string;
  steps: VerificationStep[];
  /** Requirements with no check that could establish them. */
  gaps: string[];
  /** What this plan deliberately cannot see. */
  blindSpots: string[];
  /** Share of steps that produce evidence without asking a model. */
  deterministicShare: number;
}

export interface VerificationPlanOptions {
  /** Paths the run will change. Defaults to the contract's deliverables. */
  paths?: readonly string[];
}

const CODE_FILE = /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|rb|php)$/i;
const UI_FILE = /\.(tsx|jsx|html|css|scss)$/i;
const MIGRATION_PATH = /(^|\/)(migrations?|schema|sql)\//i;

function familyForCriterion(criterion: AcceptanceCriterion): VerificationFamily | null {
  const check = criterion.check;
  if (!check) return null;
  switch (check.type) {
    case 'file_exists':
    case 'artifact_exists':
    case 'file_sha256':
    case 'file_contains':
    case 'json_shape':
      return 'artifact_integrity';
    case 'evidence_recorded':
      return 'execution_evidence';
    case 'external_operation':
      return 'external_receipt';
  }
}

function addStep(steps: VerificationStep[], step: Omit<VerificationStep, 'id'>): void {
  const id = `verify_${step.family}`;
  const existing = steps.find((candidate) => candidate.id === id);
  if (existing) {
    existing.criterionIds = [...new Set([...existing.criterionIds, ...step.criterionIds])];
    existing.mandatory = existing.mandatory || step.mandatory;
    return;
  }
  steps.push({ id, ...step });
}

/**
 * Build the plan from criteria, deliverable types and risk. A criterion with
 * no deterministic check becomes a human-review step, never a silent pass.
 */
export function deriveVerificationPlan(
  intent: IntentContract,
  options: VerificationPlanOptions = {},
): VerificationPlan {
  const steps: VerificationStep[] = [];
  const gaps: string[] = [];
  const paths = options.paths ?? intent.deliverables.map((deliverable) => deliverable.path ?? '');
  const codePaths = paths.filter((path) => CODE_FILE.test(path));
  const uiPaths = paths.filter((path) => UI_FILE.test(path));
  const migrationPaths = paths.filter((path) => MIGRATION_PATH.test(path));
  const objective = intent.normalizedObjective.toLowerCase();

  for (const criterion of intent.acceptanceCriteria) {
    const family = familyForCriterion(criterion);
    if (!family) {
      if (criterion.criterionClass === 'deterministic') {
        gaps.push(`${criterion.id}: a deterministic criterion has no check to run`);
        continue;
      }
      addStep(steps, {
        family: 'human_review',
        executor: 'human',
        mandatory: criterion.mandatory,
        criterionIds: [criterion.id],
        reason: `"${criterion.description}" is a ${criterion.criterionClass} criterion; a person must confirm it`,
      });
      continue;
    }
    addStep(steps, {
      family,
      executor: 'deterministic',
      mandatory: criterion.mandatory,
      criterionIds: [criterion.id],
      reason: `criterion ${criterion.id} has a registered ${family.replace(/_/g, ' ')} check`,
    });
  }

  if (codePaths.length > 0) {
    addStep(steps, {
      family: 'typecheck',
      executor: 'agent_generated',
      mandatory: true,
      criterionIds: [],
      reason: `code deliverables changed (${codePaths.slice(0, 3).join(', ')}); types must still compile`,
    });
    addStep(steps, {
      family: 'unit_tests',
      executor: 'agent_generated',
      mandatory: true,
      criterionIds: [],
      reason: 'a passing test must run after the last change, not before it',
    });
    addStep(steps, {
      family: 'lint',
      executor: 'agent_generated',
      mandatory: false,
      criterionIds: [],
      reason: 'style and unused-code checks catch defects that tests do not',
    });
  }

  if (migrationPaths.length > 0) {
    addStep(steps, {
      family: 'migration',
      executor: 'deterministic',
      mandatory: true,
      criterionIds: [],
      reason: `schema or migration paths changed (${migrationPaths.slice(0, 3).join(', ')}); forward and rollback must both run`,
    });
  }

  if (uiPaths.length > 0) {
    addStep(steps, {
      family: 'browser',
      executor: 'agent_generated',
      mandatory: true,
      criterionIds: [],
      reason: 'UI changes are only verified by a rendered result, not by the source diff',
    });
    addStep(steps, {
      family: 'accessibility',
      executor: 'agent_generated',
      mandatory: false,
      criterionIds: [],
      reason: 'controls changed; names and focus order can regress while the layout looks right',
    });
  }

  if (intent.riskClass === 'high' || intent.riskClass === 'critical') {
    addStep(steps, {
      family: 'security',
      executor: 'agent_generated',
      mandatory: true,
      criterionIds: [],
      reason: `risk is ${intent.riskClass}; an independent check must cover permissions and secrets`,
    });
  }

  if (/\b(cite|citation|sources?|references?|research)\b/.test(objective)) {
    addStep(steps, {
      family: 'source_citation',
      executor: 'deterministic',
      mandatory: false,
      criterionIds: [],
      reason: 'the request asks for evidence; claims must point at a source that exists',
    });
  }

  const blindSpots = [
    'a passing generated test does not prove the test can fail',
    'type and unit checks cover compiled code, not runtime behaviour under load',
  ];
  if (uiPaths.length === 0) blindSpots.push('no rendered UI check; visual behaviour is unverified');
  if (intent.riskClass === 'low') blindSpots.push('one model judgment is not independent review');

  const deterministic = steps.filter((step) => step.executor === 'deterministic').length;
  return {
    intentId: intent.id,
    steps,
    gaps,
    blindSpots,
    deterministicShare: steps.length === 0 ? 0 : Number((deterministic / steps.length).toFixed(2)),
  };
}

// ─── Generated-test qualification ──────────────────────────────────────

export interface GeneratedTest {
  name: string;
  /** Number of assertions the test performs. */
  assertions: number;
  skipped?: boolean;
  /** The assertion is on a literal, so no implementation change can fail it. */
  assertsOnLiteral?: boolean;
  covers?: 'positive' | 'negative' | 'boundary';
}

export interface TestSuiteFinding {
  test: string | null;
  severity: 'fatal' | 'warning' | 'info';
  message: string;
}

export interface TestSuiteAssessment {
  verdict: 'accepted' | 'needs_work' | 'rejected';
  findings: TestSuiteFinding[];
  /** Tests that could never fail, so they contribute no evidence. */
  vacuous: string[];
}

/**
 * Structural review of a generated suite. This is a heuristic: it rejects a
 * suite that cannot fail, and it never accepts one as proof on its own.
 */
export function assessGeneratedTestSuite(tests: readonly GeneratedTest[]): TestSuiteAssessment {
  const findings: TestSuiteFinding[] = [];
  const vacuous: string[] = [];

  if (tests.length === 0) {
    findings.push({ test: null, severity: 'fatal', message: 'the suite contains no tests' });
    return { verdict: 'rejected', findings, vacuous };
  }

  for (const test of tests) {
    if (test.skipped) {
      findings.push({ test: test.name, severity: 'warning', message: 'test is skipped, so it proves nothing' });
      vacuous.push(test.name);
      continue;
    }
    if (test.assertions === 0) {
      findings.push({ test: test.name, severity: 'fatal', message: 'test makes no assertion' });
      vacuous.push(test.name);
      continue;
    }
    if (test.assertsOnLiteral) {
      findings.push({
        test: test.name,
        severity: 'fatal',
        message: 'test asserts a literal value, so a broken implementation still passes',
      });
      vacuous.push(test.name);
    }
  }

  const live = tests.filter((test) => !test.skipped);
  if (live.length > 0 && live.every((test) => test.covers !== 'negative')) {
    findings.push({
      test: null,
      severity: 'warning',
      message: 'no negative case; a check that only exercises the happy path proves little',
    });
  }

  const anyFatal = findings.some((finding) => finding.severity === 'fatal');
  const anyWarning = findings.some((finding) => finding.severity === 'warning');
  return {
    verdict: anyFatal ? 'rejected' : anyWarning ? 'needs_work' : 'accepted',
    findings,
    vacuous,
  };
}
