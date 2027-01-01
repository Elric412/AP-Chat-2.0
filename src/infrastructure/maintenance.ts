/**
 * Independent guardian operation contract.
 *
 * The guardian is a separate maintenance control process outside the modifiable
 * agent workspace. It exposes a narrow, fixed set of operations; it never accepts
 * an arbitrary host command. A live activation needs a candidate with an
 * immutable revision, passing isolated verification and an authorization that
 * matches the current autonomy mode. High-risk changes always need a human
 * approval.
 */

import { z } from 'zod';

export const maintenanceOperationSchema = z.enum([
  'inspect_status',
  'validate_candidate',
  'run_verification',
  'prepare_activation',
  'wait_turn_complete',
  'drain_workers',
  'activate_build',
  'health_check',
  'rollback',
  'record_outcome',
]);
export type MaintenanceOperation = z.infer<typeof maintenanceOperationSchema>;

/** Verification steps the guardian may run; no free-form commands exist. */
export const VERIFICATION_CHECKS = ['typecheck', 'lint', 'test:unit', 'build'] as const;
export const verificationCheckSchema = z.enum(VERIFICATION_CHECKS);
export type VerificationCheck = z.infer<typeof verificationCheckSchema>;

/** Reuses AP-Chat's existing RSI autonomy modes rather than adding a second scale. */
export const autonomyModeSchema = z.enum(['observe', 'suggest', 'controlled_adaptive', 'research']);
export type AutonomyMode = z.infer<typeof autonomyModeSchema>;

/** Only controlled_adaptive may stage a canary or autonomous activation today. */
export function canStageCanary(mode: AutonomyMode): boolean {
  return mode === 'controlled_adaptive';
}

export const maintenanceStatusSchema = z.enum([
  'queued',
  'verifying',
  'approved',
  'rejected',
  'activating',
  'active',
  'rolled_back',
  'failed',
]);
export type MaintenanceStatus = z.infer<typeof maintenanceStatusSchema>;

export const riskClassSchema = z.enum(['low', 'medium', 'high']);

export const maintenanceRequestSchema = z
  .object({
    tenantId: z.string().trim().min(1).max(200),
    operation: maintenanceOperationSchema,
    idempotencyKey: z.string().trim().min(1).max(200),
    candidateRevision: z.string().trim().min(1).max(120),
    baseRevision: z.string().trim().min(1).max(120),
    candidateId: z.string().trim().min(1).max(200).optional(),
    reason: z.string().trim().min(1).max(2_000),
    requestedBy: z.string().trim().min(1).max(200),
    risk: riskClassSchema,
    autonomyMode: autonomyModeSchema,
    checks: z.array(verificationCheckSchema).min(1).max(VERIFICATION_CHECKS.length).optional(),
  })
  .strict();
export type MaintenanceRequest = z.infer<typeof maintenanceRequestSchema>;

const ALLOWED_TRANSITIONS: Readonly<Record<MaintenanceStatus, readonly MaintenanceStatus[]>> = {
  queued: ['verifying', 'rejected', 'failed'],
  verifying: ['approved', 'rejected', 'failed'],
  approved: ['activating', 'rejected', 'failed'],
  rejected: [],
  activating: ['active', 'rolled_back', 'failed'],
  active: ['rolled_back', 'failed'],
  rolled_back: [],
  failed: [],
};

export function canTransitionMaintenance(from: MaintenanceStatus, to: MaintenanceStatus): boolean {
  if (from === to) return true;
  return ALLOWED_TRANSITIONS[from]?.includes(to) ?? false;
}

export function isTerminalMaintenance(status: MaintenanceStatus): boolean {
  return status === 'rejected' || status === 'rolled_back' || status === 'failed';
}

/**
 * Whether a maintenance step needs an explicit human approval before it can run.
 *
 * Activation and rollback mutate the live system. They are allowed without a
 * named approver only in the existing `controlled_adaptive` RSI mode and only
 * for low- or medium-risk candidates; a high-risk change always requires a
 * human approver.
 */
export function requiresHumanApproval(input: {
  readonly operation: MaintenanceOperation;
  readonly risk: z.infer<typeof riskClassSchema>;
  readonly autonomyMode: AutonomyMode;
}): boolean {
  if (
    input.operation === 'inspect_status' ||
    input.operation === 'wait_turn_complete' ||
    input.operation === 'drain_workers' ||
    input.operation === 'health_check'
  ) {
    return false;
  }
  if (input.risk === 'high') return true;
  if (input.operation === 'activate_build' || input.operation === 'rollback' || input.operation === 'prepare_activation') {
    return !canStageCanary(input.autonomyMode);
  }
  return false;
}

/** Operations that mutate the live system and therefore need the full lifecycle. */
export function isLiveMutation(operation: MaintenanceOperation): boolean {
  return operation === 'activate_build' || operation === 'rollback';
}

export interface VerificationResult {
  readonly check: VerificationCheck;
  readonly passed: boolean;
  readonly exitCode: number | null;
  readonly detail: string;
  readonly finishedAt: number;
}
