/**
 * Mode runtime profiles — what each mode's execution *is*.
 *
 * The composer's mode used to decide only a prompt directive and a budget, so
 * Chat still travelled through the Agent loop, the intelligence/learning pass
 * and the reward gate: a conversation paid for machinery that exists to finish
 * tasks. These profiles are the explicit contract each mode executes under, in
 * one table, so the behaviour cannot drift between the client runner, the
 * server executor and the UI again.
 *
 * They are *policy*, not capability: a mode still degrades honestly when the
 * selected model cannot do what the profile describes (see
 * `compileTurnCapabilities`).
 */

import type { VerificationPolicy } from '../agent/gym/types';
import {
  MODE_BUDGETS,
  type InteractionMode,
  type TurnBudgetCaps,
  type TurnNotice,
} from './interaction-modes';

/** The runtime that executes a turn. One per mode, never shared by accident. */
export type ModeRuntime = 'chat' | 'agent' | 'research' | 'swarm';

export interface ModeRuntimeProfile {
  mode: InteractionMode;
  runtime: ModeRuntime;
  /** What the mode exists to do. Shown in settings and used in docs/tests. */
  purpose: string;
  /**
   * `none`  — no tools
   * `lazy`  — the catalog is offered only when the turn's text needs a tool
   * `full`  — the catalog is part of the run
   */
  toolExposure: 'none' | 'lazy' | 'full';
  /**
   * A tool-less turn of this mode is one provider request, with no loop,
   * planning, reward gate, learning or intelligence pass.
   */
  singleRequest: boolean;
  /** The intelligence runtime (RLM + continual learning + RSI) participates. */
  intelligence: boolean;
  /** Provider failover ring for a stalled/rate-limited turn. */
  watchdog: boolean;
  /** Scout sharding of exploration to a cheaper model. */
  scout: boolean;
  /** Verification policy for the reward gate. */
  verification: VerificationPolicy;
  /** Which progress surface the mode owns. */
  status: 'lightweight' | 'research-timeline' | 'execution-timeline' | 'orchestration';
}

export const MODE_RUNTIME_PROFILES: Readonly<Record<InteractionMode, ModeRuntimeProfile>> = {
  chat: {
    mode: 'chat',
    runtime: 'chat',
    purpose: 'Natural conversation with only the tools the turn actually needs',
    toolExposure: 'lazy',
    singleRequest: true,
    intelligence: false,
    watchdog: false,
    scout: false,
    verification: 'off',
    status: 'lightweight',
  },
  research: {
    mode: 'research',
    runtime: 'research',
    purpose: 'Multi-source investigation compiled into a cited research document',
    toolExposure: 'full',
    singleRequest: false,
    intelligence: false,
    watchdog: false,
    scout: false,
    verification: 'off',
    status: 'research-timeline',
  },
  agent: {
    mode: 'agent',
    runtime: 'agent',
    purpose: 'Autonomous multi-step task execution with verification',
    toolExposure: 'full',
    singleRequest: false,
    intelligence: true,
    watchdog: true,
    scout: true,
    verification: 'when-mutated',
    status: 'execution-timeline',
  },
  swarm: {
    mode: 'swarm',
    runtime: 'swarm',
    purpose: 'Orchestrated parallel specialists coordinated into one result',
    toolExposure: 'full',
    singleRequest: false,
    intelligence: false,
    watchdog: true,
    scout: false,
    verification: 'when-mutated',
    status: 'orchestration',
  },
};

export function modeRuntimeProfile(mode: InteractionMode): ModeRuntimeProfile {
  return MODE_RUNTIME_PROFILES[mode];
}

export interface ChatFastPathInput {
  mode: InteractionMode;
  /** Tools that would go on the wire for this turn. */
  toolCount: number;
  /** Settings → Agent mode, which turns a Chat *turn* into a tool loop. */
  agentMode: boolean;
}

/**
 * Whether this turn is a plain conversation rather than a task run.
 *
 * Only a Chat turn that offers no tools qualifies: the moment a tool is on the
 * wire the loop must exist to dispatch it, and the moment a mode has a runtime
 * of its own (research, swarm) its engine owns execution.
 */
export function isSingleRequestChat(input: ChatFastPathInput): boolean {
  const profile = modeRuntimeProfile(input.mode);
  if (!profile.singleRequest || profile.runtime !== 'chat') return false;
  if (input.agentMode) return false;
  return input.toolCount === 0;
}

/* ------------------------------------------------------------------------- *
 * Resolved turn policy
 *
 * The profiles above say what a mode *is*; this section turns them (plus the
 * host's capabilities and the user's switches) into the one immutable policy a
 * turn executes under. Before it existed, the server executor, the browser
 * runner and the tool registry each re-read the same switches, and drifted:
 * the browser required `agentMode` and the user's PTC switch before offering
 * `ptc_run`, while the server offered it to every tool-bearing run. A policy
 * is resolved once per turn and consumed everywhere, so that class of drift is
 * a test-time concern instead of a runtime surprise.
 *
 * It is deliberately dependency-free: it models tools by the fields it needs,
 * so the tool registry can consume a policy without a cycle back into it.
 * ------------------------------------------------------------------------- */

/** Where the turn executes. Both targets honour the same policy contract. */
export type ExecutionTarget = 'browser' | 'server';

/** The tool facts a policy needs. Structural on purpose (no registry import). */
export interface PolicyTool {
  name: string;
  /** Coarse capability: `code`, `files`, `web_search`, `memory`, `skills`, `system`. */
  capability?: string;
  requiresApproval?: boolean;
}

/** The user's (or deployment's) intelligence switches, reduced to what a turn uses. */
export interface TurnPolicyIntelligence {
  learning?: boolean;
  rlm?: 'auto' | 'off' | 'always';
  rsi?: boolean;
  ptc?: boolean;
}

export interface TurnPolicyInput {
  /** The effective mode: a Chat turn promoted by the legacy Agent toggle is `agent`. */
  mode: InteractionMode;
  target: ExecutionTarget;
  agentMode?: boolean;
  webSearchEnabled?: boolean;
  sandboxEnabled?: boolean;
  memoryEnabled?: boolean;
  intelligence?: TurnPolicyIntelligence;
  /** Tools the runtime would offer before policy filtering. */
  offeredTools?: readonly PolicyTool[];
  /**
   * Whether this host can genuinely isolate programmatic code. The browser
   * passes a Web Worker with its ambient capabilities removed; the server has
   * no isolation boundary it can trust (see src/intelligence/ptc/node-worker.ts),
   * so it omits this and PTC resolves to false.
   */
  ptcIsolation?: boolean;
}

export interface ResolvedTurnPolicy {
  readonly mode: InteractionMode;
  readonly runtime: ModeRuntime;
  readonly target: ExecutionTarget;
  readonly execution: {
    readonly allowToolExecution: boolean;
    readonly allowParallelExecution: boolean;
    readonly allowDelegation: boolean;
    readonly allowSandbox: boolean;
  };
  readonly intelligence: {
    readonly rlm: boolean;
    readonly rsi: boolean;
    readonly continualLearning: boolean;
    readonly ptc: boolean;
  };
  readonly memory: {
    readonly recall: boolean;
    readonly observe: boolean;
    readonly deepLearning: boolean;
  };
  readonly permissions: {
    readonly allowedTools: readonly string[];
    /** Allowed tools that still need a human decision before they run. */
    readonly requireApproval: readonly string[];
    /** Tools withheld by this policy, with the reason a caller can report. */
    readonly deniedTools: readonly { readonly name: string; readonly reason: string }[];
  };
  readonly budgets: TurnBudgetCaps;
  readonly verification: VerificationPolicy;
  readonly notices: readonly TurnNotice[];
}

/** A policy that violates its mode contract is a bug, not a degraded turn. */
export class TurnPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TurnPolicyError';
  }
}

const SANDBOX_CAPABILITIES: ReadonlySet<string> = new Set(['code', 'files', 'system']);

export function resolveTurnPolicy(input: TurnPolicyInput): ResolvedTurnPolicy {
  const profile = modeRuntimeProfile(input.mode);
  const settings = input.intelligence ?? {};
  const memoryEnabled = input.memoryEnabled !== false;
  const offered = input.offeredTools ?? [];

  // Intelligence is an Agent capability. A Chat turn that uses a tool is still
  // a Chat turn: offering `web_search` must not start the RLM/RSI/learning
  // stack, and Research/Swarm own their own engines.
  const intelligenceEnabled = profile.intelligence && input.mode === 'agent';
  const continualLearning = intelligenceEnabled && settings.learning !== false;
  const rlm = intelligenceEnabled && (settings.rlm ?? 'auto') !== 'off';
  const rsi = intelligenceEnabled && settings.rsi !== false;

  // PTC needs all of: an Agent turn, the user's switch, a host that can isolate
  // the program, and a tool to program against. The server never satisfies the
  // isolation term, so `ptc` cannot be re-enabled there by flipping a setting.
  const hasProgrammableTool = offered.some(
    (tool) => !tool.requiresApproval && !tool.name.startsWith('ptc_'),
  );
  const ptc =
    intelligenceEnabled
    && input.target === 'browser'
    && input.ptcIsolation === true
    && settings.ptc !== false
    && hasProgrammableTool;

  const allowToolExecution = offered.length > 0 || input.agentMode === true;
  const allowSandbox = profile.runtime !== 'research' && input.sandboxEnabled === true;
  const allowDelegation = profile.runtime === 'swarm';
  const allowParallelExecution = profile.runtime === 'swarm' || profile.runtime === 'agent';

  const deniedTools: { name: string; reason: string }[] = [];
  const allowedTools: string[] = [];
  const requireApproval: string[] = [];
  for (const tool of offered) {
    if (tool.name === 'ptc_run' || tool.name === 'ptc_status') {
      if (!ptc) {
        deniedTools.push({ name: tool.name, reason: 'programmatic tool calling is not permitted for this turn' });
        continue;
      }
    }
    if (!allowToolExecution) {
      deniedTools.push({ name: tool.name, reason: 'this turn does not execute tools' });
      continue;
    }
    const capability = tool.capability ?? '';
    if (SANDBOX_CAPABILITIES.has(capability) && !allowSandbox) {
      deniedTools.push({ name: tool.name, reason: 'the sandbox is disabled for this turn' });
      continue;
    }
    allowedTools.push(tool.name);
    if (tool.requiresApproval) requireApproval.push(tool.name);
  }

  const notices: TurnNotice[] = [];
  if (input.intelligence?.ptc === true && !ptc) {
    notices.push({
      kind: 'no-tool-use',
      message: input.target === 'server'
        ? 'Programmatic tool calling is disabled on the server: this deployment has no isolated execution boundary.'
        : 'Programmatic tool calling is off for this turn.',
    });
  }

  const policy: ResolvedTurnPolicy = {
    mode: input.mode,
    runtime: profile.runtime,
    target: input.target,
    execution: Object.freeze({
      allowToolExecution,
      allowParallelExecution,
      allowDelegation,
      allowSandbox,
    }),
    intelligence: Object.freeze({ rlm, rsi, continualLearning, ptc }),
    memory: Object.freeze({
      recall: memoryEnabled,
      observe: memoryEnabled,
      deepLearning: memoryEnabled && intelligenceEnabled,
    }),
    permissions: Object.freeze({
      allowedTools: Object.freeze([...allowedTools]),
      requireApproval: Object.freeze([...requireApproval]),
      deniedTools: Object.freeze(deniedTools.map((entry) => Object.freeze({ ...entry }))),
    }),
    budgets: MODE_BUDGETS[input.mode],
    verification: profile.verification,
    notices: Object.freeze([...notices]),
  };
  validateTurnPolicy(policy);
  return policy;
}

/**
 * The contract every downstream component may rely on. Anything that fails here
 * would have produced a turn whose capabilities contradicted its mode, so it is
 * thrown at resolution time instead of discovered mid-run.
 */
export function validateTurnPolicy(policy: ResolvedTurnPolicy): void {
  if (policy.intelligence.ptc && policy.target !== 'browser') {
    throw new TurnPolicyError('PTC requires an isolated execution boundary; only the browser target provides one.');
  }
  if (policy.intelligence.ptc && policy.mode !== 'agent') {
    throw new TurnPolicyError('PTC is an Agent capability and cannot be granted to another mode.');
  }
  if (policy.execution.allowDelegation && policy.runtime !== 'swarm') {
    throw new TurnPolicyError(`${policy.mode} must not grant delegation.`);
  }
  if (policy.mode === 'chat' && (policy.intelligence.rlm || policy.intelligence.rsi || policy.intelligence.continualLearning)) {
    throw new TurnPolicyError('Chat must not enable the autonomous-agent intelligence stack.');
  }
  if (policy.mode === 'research' && policy.execution.allowSandbox) {
    throw new TurnPolicyError('Research owns its evidence engine and must not enable the sandbox.');
  }
  if (!policy.execution.allowToolExecution && policy.permissions.allowedTools.length > 0) {
    throw new TurnPolicyError('A turn that does not execute tools cannot allow one.');
  }
  for (const name of policy.permissions.requireApproval) {
    if (!policy.permissions.allowedTools.includes(name)) {
      throw new TurnPolicyError(`${name} requires approval but is not allowed.`);
    }
  }
}

/** Narrow check for call sites that only have a tool name. */
export function policyAllowsTool(policy: ResolvedTurnPolicy, name: string): boolean {
  return policy.permissions.allowedTools.includes(name);
}

/** Stable, secret-free summary for run journals and diagnostics. */
export function policyFingerprint(policy: ResolvedTurnPolicy): string {
  const intel = policy.intelligence;
  return [
    `mode=${policy.mode}`,
    `runtime=${policy.runtime}`,
    `target=${policy.target}`,
    `tools=${policy.permissions.allowedTools.length}`,
    `sandbox=${policy.execution.allowSandbox ? 'on' : 'off'}`,
    `delegate=${policy.execution.allowDelegation ? 'on' : 'off'}`,
    `intel=${[intel.rlm ? 'rlm' : '', intel.rsi ? 'rsi' : '', intel.continualLearning ? 'learn' : '', intel.ptc ? 'ptc' : ''].filter(Boolean).join('+') || 'off'}`,
  ].join(' ');
}
