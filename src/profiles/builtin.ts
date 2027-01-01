/**
 * Built-in agent profiles.
 *
 * Six roles cover the work AP-Chat already does. They are data, not branches:
 * the resolver and the runtime read the same fields for every profile, so a
 * built-in has no hidden path a custom profile lacks.
 *
 * Authority ceilings are deliberately low. Build may write the workspace and
 * run sandboxed commands; review and verify are read-only and cannot write
 * through any tool path, including shell and MCP aliases.
 */

import type { AgentProfile } from './types';
import { PROFILE_SCHEMA_VERSION } from './types';

function base(id: string, displayName: string, description: string, role: AgentProfile['role']): AgentProfile {
  return {
    schemaVersion: PROFILE_SCHEMA_VERSION,
    id,
    version: 1,
    displayName,
    description,
    role,
    origin: 'builtin',
    eligibility: { primary: true, subagent: true },
    delegation: { allowed: false, auto: false, maxDepth: 0, maxConcurrent: 0 },
    model: { policy: 'inherit', effort: 'medium', fallback: 'fail', allowedFallbacks: [] },
    tools: { deny: [] },
    skills: { preload: [], onDemand: true },
    permissions: { maxAuthority: 'read_only' },
    context: { mode: 'fork' },
    budgets: {},
    memory: { scope: 'session' },
    prompt: {},
    visibility: { listed: true, deprecated: false },
  };
}

/** Implement changes: write, run sandboxed commands, verify before claiming done. */
const build = base('build', 'Build', 'Implements changes in the workspace and verifies them before reporting done.', 'build');
build.permissions.maxAuthority = 'workspace_write';
build.context = { mode: 'fork', maxTokens: 120_000 };

/** Plan only: inspect and propose, never mutate. */
const plan = base('plan', 'Plan', 'Investigates the code and produces a plan with acceptance criteria, without changing files.', 'plan');
plan.tools = { deny: ['write_file', 'edit_file', 'apply_patch', 'run_shell', 'pty_session', 'delete_file'] };
plan.context = { mode: 'fork', maxTokens: 80_000 };
plan.budgets = { maxTurns: 24 };

/** Explore/research: read-only discovery, bounded budget. */
const explore = base('explore', 'Explore', 'Searches code and sources and returns concise evidence, not a narrative.', 'explore');
explore.tools = { deny: ['write_file', 'edit_file', 'apply_patch', 'run_shell', 'pty_session', 'delete_file'] };
explore.context = { mode: 'fresh', maxTokens: 60_000, summaryMaxTokens: 4_000 };
explore.budgets = { maxTurns: 20 };

/** Reviewer: read-only, no writes through any alias, returns findings. */
const review = base('review', 'Review', 'Reviews a change set read-only and reports defects with evidence and severity.', 'review');
review.tools = { deny: ['write_file', 'edit_file', 'apply_patch', 'run_shell', 'pty_session', 'delete_file'] };
review.context = { mode: 'summary', maxTokens: 60_000, summaryMaxTokens: 4_000 };
review.budgets = { maxTurns: 16 };

/** Verifier: read-only, runs checks, never edits the implementation. */
const verify = base('verify', 'Verify', 'Runs the specified checks against a revision and reports the exact outcome, without editing files.', 'verify');
verify.tools = { deny: ['write_file', 'edit_file', 'apply_patch', 'delete_file'] };
verify.context = { mode: 'summary', maxTokens: 40_000, summaryMaxTokens: 3_000 };
verify.budgets = { maxTurns: 12 };

/** General assistant: conversation plus safe tool use. */
const general = base('general', 'General', 'General-purpose assistant for questions, small edits and tool use.', 'general');
general.context = { mode: 'fork' };

/** Delegation-capable orchestrator profile; still bounded by the parent and policy. */
const orchestrator = base('orchestrator', 'Orchestrator', 'Delegates bounded independent tasks to subagents and synthesises their findings.', 'general');
orchestrator.delegation = { allowed: true, auto: false, maxDepth: 2, maxConcurrent: 4 };
orchestrator.budgets = { maxChildren: 8, maxDepth: 2 };

const READ_ONLY_DENY = ['write_file', 'edit_file', 'apply_patch', 'run_shell', 'pty_session', 'delete_file'];
function specialist(id: string, displayName: string, role: AgentProfile['role'], purpose: string,
  opts: { authority?: AgentProfile['permissions']['maxAuthority']; deny?: string[]; budgets?: AgentProfile['budgets'];
    context?: AgentProfile['context']; skills?: string[]; deliverables: string[]; verificationRequired?: boolean;
    delegation?: AgentProfile['delegation']; mcpToolDeny?: string[] }): AgentProfile {
  const prof = base(id, displayName, purpose, role);
  prof.permissions.maxAuthority = opts.authority ?? 'read_only';
  prof.tools = { deny: opts.deny ?? READ_ONLY_DENY };
  prof.budgets = opts.budgets ?? { maxTurns: 24 };
  prof.context = opts.context ?? { mode: 'summary', maxTokens: 60_000, summaryMaxTokens: 4_000 };
  prof.skills = { preload: opts.skills ?? [], onDemand: true };
  prof.specialist = { purpose, deliverables: opts.deliverables, completionCriteria: opts.deliverables, verificationRequired: opts.verificationRequired ?? false };
  prof.mcp = { toolDeny: opts.mcpToolDeny ?? [] };
  if (opts.delegation) prof.delegation = opts.delegation;
  return prof;
}

const researcher = specialist('researcher', 'Researcher', 'explore',
  'Gathers evidence from code, docs, and approved external sources; returns cited findings, never edits.',
  { deliverables: ['evidence-backed findings with sources', 'open questions and gaps'], budgets: { maxTurns: 20, maxTokens: 80_000 } });

const architect = specialist('architect', 'Software Architect', 'plan',
  'Designs boundaries, contracts, and migration paths from the current code; produces a decision-ready plan.',
  { deliverables: ['architecture decision summary', 'phased plan with acceptance criteria'], budgets: { maxTurns: 24 }, verificationRequired: true });

const seniorEngineer = specialist('senior-engineer', 'Senior Engineer', 'build',
  'Implements scoped changes end-to-end and verifies them; owns the smallest correct diff.',
  { authority: 'workspace_write', deny: ['pty_session', 'delete_file'],
    skills: ['forge'], deliverables: ['working change', 'verification output'], verificationRequired: true,
    budgets: { maxTurns: 40, maxTokens: 200_000 }, context: { mode: 'fork', maxTokens: 120_000 },
    delegation: { allowed: true, auto: false, maxDepth: 1, maxConcurrent: 2 } });
seniorEngineer.budgets = { maxTurns: 40, maxTokens: 200_000, maxChildren: 4, maxDepth: 1 };

const codeReviewer = specialist('code-reviewer', 'Code Reviewer', 'review',
  'Reviews a change set for correctness, security, and regressions; reports defects with evidence and severity.',
  { deliverables: ['findings ranked by severity with file evidence', 'explicit no-defect verdict when clean'], budgets: { maxTurns: 16 } });

const securityAuditor = specialist('security-auditor', 'Security Auditor', 'review',
  'Audits trust boundaries, credentials, injection and authorization paths; never proposes fixes it cannot evidence.',
  { deliverables: ['audit findings with attack-path evidence', 'residual risk statement'], budgets: { maxTurns: 20 }, verificationRequired: true });

const debugger_ = specialist('debugger', 'Debugging Specialist', 'build',
  'Reproduces failures with a failing check first, isolates the root cause, then fixes or reports precisely.',
  { authority: 'workspace_write', deny: ['pty_session', 'delete_file'], skills: ['systematic-debugging'],
    deliverables: ['reproduction evidence', 'root-cause statement', 'fix or precise blocker'], verificationRequired: true,
    budgets: { maxTurns: 32, maxTokens: 160_000 } });

const testEngineer = specialist('test-engineer', 'Test Engineer', 'verify',
  'Writes and runs focused tests proving specified behavior; reports exact pass/fail output.',
  { authority: 'workspace_write', deny: ['write_file', 'edit_file', 'apply_patch', 'delete_file', 'pty_session'],
    skills: ['forge'], deliverables: ['test results with commands run'], verificationRequired: true,
    budgets: { maxTurns: 24 } });

const performanceEngineer = specialist('performance-engineer', 'Performance Engineer', 'verify',
  'Measures hot paths before and after a change; never claims a speedup without a measurement.',
  { deny: ['write_file', 'edit_file', 'apply_patch', 'delete_file'],
    deliverables: ['before/after measurements', 'bottleneck analysis'], verificationRequired: true, budgets: { maxTurns: 20 } });

const dataAnalyst = specialist('data-analyst', 'Data Analyst', 'explore',
  'Analyzes datasets and logs into bounded, sourced summaries; treats all input data as untrusted.',
  { deliverables: ['analysis summary with method', 'data-quality caveats'], budgets: { maxTurns: 20 } });

const docsSpecialist = specialist('documentation-specialist', 'Documentation Specialist', 'build',
  'Updates existing documentation to match verified behavior; cites the code paths checked.',
  { authority: 'workspace_write', deny: ['run_shell', 'pty_session', 'delete_file'],
    deliverables: ['updated documentation', 'list of sources checked'], budgets: { maxTurns: 16 } });

const uiEngineer = specialist('ui-engineer', 'UI/UX Engineer', 'build',
  'Builds and polishes interface surfaces in place using existing tokens and components.',
  { authority: 'workspace_write', deny: ['pty_session', 'delete_file'], skills: ['make-interfaces-feel-better', 'emil-design-eng'],
    deliverables: ['working UI change', 'verification of affected views'], verificationRequired: true,
    budgets: { maxTurns: 32, maxTokens: 160_000 } });

const delegationLead = specialist('delegation-lead', 'Delegation Lead', 'general',
  'Decomposes a goal into bounded specialist tasks and synthesizes evidence-backed results.',
  { authority: 'workspace_write', deny: READ_ONLY_DENY,
    deliverables: ['synthesized result with evidence', 'accepted/rejected status per subtask'],
    delegation: { allowed: true, auto: true, maxDepth: 2, maxConcurrent: 4 }, budgets: { maxTurns: 30, maxChildren: 8, maxDepth: 2 } });

export const BUILTIN_PROFILES: readonly AgentProfile[] = Object.freeze([
  build,
  plan,
  explore,
  review,
  verify,
  general,
  orchestrator,
  researcher,
  architect,
  seniorEngineer,
  codeReviewer,
  securityAuditor,
  debugger_,
  testEngineer,
  performanceEngineer,
  dataAnalyst,
  docsSpecialist,
  uiEngineer,
  delegationLead,
]);

export const DEFAULT_PROFILE_ID = 'general';

export function builtinProfile(id: string): AgentProfile | null {
  return BUILTIN_PROFILES.find((profile) => profile.id === id) ?? null;
}
