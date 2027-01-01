/**
 * Agent profile contract (P1).
 *
 * A profile says how an agent operates: which model policy, tools, skills,
 * context mode, budgets and authority ceiling it runs under. It grants nothing
 * on its own. `resolveProfile` intersects the declaration with the parent
 * profile and the turn policy, so a profile can only narrow what the session
 * already permits.
 *
 * The schema is strict on purpose: an unknown field is a configuration error,
 * not a silently ignored preference.
 */

import { z } from 'zod';

export const PROFILE_SCHEMA_VERSION = 1;

const MODEL_POLICY = ['pinned', 'inherit', 'router'] as const;
const EFFORT = ['low', 'medium', 'high', 'max'] as const;
const FALLBACK = ['fail', 'ask', 'first-allowed'] as const;
const CONTEXT_MODE = ['fresh', 'summary', 'fork'] as const;
export const AUTHORITY_LEVELS = ['read_only', 'workspace_write', 'elevated'] as const;
const ORIGIN = ['builtin', 'custom', 'project'] as const;
const ROLE = ['build', 'plan', 'explore', 'review', 'verify', 'general'] as const;

export type AgentRole = (typeof ROLE)[number];
export type AuthorityLevel = (typeof AUTHORITY_LEVELS)[number];
export type ProfileOrigin = (typeof ORIGIN)[number];
export type ContextMode = (typeof CONTEXT_MODE)[number];
export type FallbackPolicy = (typeof FALLBACK)[number];

const budgetSchema = z
  .object({
    maxTurns: z.number().int().positive().optional(),
    maxWallMs: z.number().int().positive().optional(),
    maxTokens: z.number().int().positive().optional(),
    maxCostUsd: z.number().positive().optional(),
    maxChildren: z.number().int().min(0).optional(),
    maxDepth: z.number().int().min(0).optional(),
  })
  .strict();

export const agentProfileSchema = z
  .object({
    schemaVersion: z.literal(PROFILE_SCHEMA_VERSION),
    id: z.string().min(1).regex(/^[a-z0-9][a-z0-9._-]*$/, 'Profile ids are lowercase slugs.'),
    version: z.number().int().positive(),
    displayName: z.string().min(1).max(80),
    description: z.string().min(1).max(600),
    role: z.enum(ROLE),
    origin: z.enum(ORIGIN),
    eligibility: z
      .object({
        primary: z.boolean(),
        subagent: z.boolean(),
      })
      .strict(),
    delegation: z
      .object({
        allowed: z.boolean(),
        auto: z.boolean(),
        maxDepth: z.number().int().min(0).max(4),
        maxConcurrent: z.number().int().min(0).max(16),
      })
      .strict(),
    model: z
      .object({
        policy: z.enum(MODEL_POLICY),
        modelId: z.string().min(1).optional(),
        providerId: z.string().min(1).optional(),
        effort: z.enum(EFFORT),
        fallback: z.enum(FALLBACK),
        allowedFallbacks: z.array(z.string().min(1)).max(8),
      })
      .strict(),
    tools: z
      .object({
        allow: z.array(z.string().min(1)).max(200).optional(),
        deny: z.array(z.string().min(1)).max(200),
      })
      .strict(),
    skills: z
      .object({
        preload: z.array(z.string().min(1)).max(16),
        onDemand: z.boolean(),
      })
      .strict(),
    permissions: z
      .object({
        maxAuthority: z.enum(AUTHORITY_LEVELS),
      })
      .strict(),
    context: z
      .object({
        mode: z.enum(CONTEXT_MODE),
        maxTokens: z.number().int().positive().optional(),
        summaryMaxTokens: z.number().int().positive().optional(),
      })
      .strict(),
    budgets: budgetSchema,
    memory: z
      .object({
        scope: z.enum(['none', 'session', 'project', 'user']),
        namespace: z.string().min(1).max(120).optional(),
      })
      .strict(),
    prompt: z
      .object({
        systemProfileId: z.string().min(1).optional(),
        instructions: z.string().max(8_000).optional(),
      })
      .strict(),
    specialist: z
      .object({
        purpose: z.string().min(1).max(1_200).optional(),
        deliverables: z.array(z.string().min(1).max(240)).max(8).optional(),
        completionCriteria: z.array(z.string().min(1).max(240)).max(8).optional(),
        verificationRequired: z.boolean().optional(),
      })
      .strict()
      .optional(),
    mcp: z
      .object({
        serverAllow: z.array(z.string().min(1).max(120)).max(32).optional(),
        toolAllow: z.array(z.string().min(1).max(200)).max(200).optional(),
        toolDeny: z.array(z.string().min(1).max(200)).max(200).optional(),
      })
      .strict()
      .optional(),
    isolation: z
      .object({
        worktree: z.boolean().optional(),
      })
      .strict()
      .optional(),
    visibility: z
      .object({
        listed: z.boolean(),
        deprecated: z.boolean(),
      })
      .strict(),
  })
  .strict();

export type AgentProfile = z.infer<typeof agentProfileSchema>;
export type ExecutionBudget = z.infer<typeof budgetSchema>;

/** Thrown for a profile document that is unsafe to execute. */
export class ProfileConfigError extends Error {
  constructor(readonly path: string, message: string) {
    super(`${path}: ${message}`);
    this.name = 'ProfileConfigError';
  }
}

/**
 * Parse an untrusted profile document once, at the boundary. A zod issue keeps
 * its path so a user can fix the exact field.
 */
export function parseAgentProfile(input: unknown, source = 'profile'): AgentProfile {
  const result = agentProfileSchema.safeParse(input);
  if (!result.success) {
    const first = result.error.issues[0];
    const path = first?.path.length ? first.path.join('.') : source;
    throw new ProfileConfigError(path, first?.message ?? 'invalid profile');
  }
  return result.data;
}

/** A profile resolved for one run. Frozen: editing the source cannot change it. */
export interface EffectiveProfile {
  readonly schemaVersion: 1;
  readonly profileId: string;
  readonly profileVersion: number;
  readonly displayName: string;
  readonly role: AgentRole;
  readonly origin: ProfileOrigin;
  readonly model: {
    readonly policy: 'pinned' | 'inherit' | 'router';
    readonly modelId: string | null;
    readonly providerId: string | null;
    readonly effort: (typeof EFFORT)[number];
    readonly fallback: FallbackPolicy;
    readonly allowedFallbacks: readonly string[];
  };
  readonly tools: {
    readonly allow: readonly string[] | null;
    readonly deny: readonly string[];
  };
  readonly skills: {
    readonly preload: readonly string[];
    readonly onDemand: boolean;
  };
  readonly authority: AuthorityLevel;
  readonly context: {
    readonly mode: ContextMode;
    readonly maxTokens: number | null;
    readonly summaryMaxTokens: number | null;
  };
  readonly budgets: Readonly<Required<Omit<ExecutionBudget, 'maxWallMs' | 'maxTokens' | 'maxCostUsd'>> & {
    maxWallMs: number | null;
    maxTokens: number | null;
    maxCostUsd: number | null;
  }>;
  readonly delegation: {
    readonly allowed: boolean;
    readonly auto: boolean;
    readonly maxDepth: number;
    readonly maxConcurrent: number;
  };
  readonly memory: {
    readonly scope: 'none' | 'session' | 'project' | 'user';
    readonly namespace: string | null;
  };
  readonly prompt: {
    readonly systemProfileId: string | null;
    readonly instructions: string | null;
  };
  readonly specialist: {
    readonly purpose: string | null;
    readonly deliverables: readonly string[];
    readonly completionCriteria: readonly string[];
    readonly verificationRequired: boolean;
  };
  readonly mcp: {
    readonly serverAllow: readonly string[] | null;
    readonly toolAllow: readonly string[] | null;
    readonly toolDeny: readonly string[];
  };
  readonly isolation: { readonly worktree: boolean };
  /** Stable digest of the resolved fields, used to detect a stale snapshot. */
  readonly fingerprint: string;
  /** Human-readable merge decisions, in order. */
  readonly explanation: readonly string[];
}
