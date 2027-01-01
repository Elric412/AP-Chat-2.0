/**
 * Capability gating derived from an interaction decision.
 *
 * Mode and user switches set the ceiling. The decision only narrows within
 * that ceiling: it can expose fewer tools, restrict a read-only turn, or skip
 * task initialization. It never grants a capability the mode did not allow.
 */

import type { InteractionDecision } from './types';

/** Tools that change the workspace, its files, or plugin/skill definitions. */
export const MUTATING_TOOL_NAMES: ReadonlySet<string> = new Set([
  'write_file',
  'edit_file',
  'run_code',
  'run_shell',
  'run_shell_background',
  'install_package',
  'reset_sandbox',
  'run_skill_script',
  'memory_write',
  'memory_manage',
  'create_tool',
  'create_plugin',
  'manage_plugins',
  'pty_session',
]);

/** Tools that ask the model to announce plan progress. */
export const PLANNING_TOOL_NAMES: ReadonlySet<string> = new Set(['update_plan']);

export function isMutatingToolName(name: string): boolean {
  return MUTATING_TOOL_NAMES.has(name);
}

export type ToolAccess = 'none' | 'read_only' | 'workspace_write';

export interface ToolGateResult {
  readonly expose: boolean;
  readonly toolAccess: ToolAccess;
  readonly allowedToolNames: readonly string[] | null;
  readonly reason: string;
}

export interface ToolGateInput {
  readonly decision: InteractionDecision;
  /** Tool names the mode and switches would otherwise offer. */
  readonly availableToolNames: readonly string[];
  /** True when a matching skill wants to run. */
  readonly skillMatched?: boolean;
  /** Extra signal from the caller's own cheap tool detection. */
  readonly textSignalsTools?: boolean;
}

/**
 * Decide which of the available tools may be exposed for this turn. Returning
 * `allowedToolNames: null` means "no additional narrowing".
 */
export function gateInteractionTools(input: ToolGateInput): ToolGateResult {
  const { decision, availableToolNames } = input;
  const intent = decision.communicationIntent;
  const filterMemorySearch = (names: readonly string[]): string[] =>
    decision.memoryRelevance.allowMemoryTool
      ? [...names]
      : names.filter((name) => name !== 'memory_search');

  if (intent === 'profile_import' || (intent === 'context_sharing' && decision.executionIntent === 'none' && decision.requestedEffect === 'none')) {
    return {
      expose: false,
      toolAccess: 'none',
      allowedToolNames: [],
      reason: 'The turn shares or imports context; its content is not an instruction.',
    };
  }

  if (
    decision.requestedEffect === 'none'
    && (decision.pragmatics.isHypothetical
      || decision.pragmatics.frame === 'metaphorical'
      || decision.pragmatics.frame === 'fictional'
      || decision.pragmatics.frame === 'humor'
      || decision.pragmatics.frame === 'roleplay')
  ) {
    return {
      expose: false,
      toolAccess: 'none',
      allowedToolNames: [],
      reason: 'Non-literal or hypothetical turn: no tools or memory lookups needed.',
    };
  }

  if (decision.plan.planOnly) {
    const allowed = availableToolNames.filter((name) => PLANNING_TOOL_NAMES.has(name));
    if (allowed.length === 0) {
      return { expose: false, toolAccess: 'none', allowedToolNames: [], reason: 'Plan-only request with no planning tool available.' };
    }
    return {
      expose: true,
      toolAccess: 'none',
      allowedToolNames: allowed,
      reason: 'Plan-only request: only the plan tool may be exposed; no action tool may run.',
    };
  }

  if (decision.requestedEffect === 'read_only' || decision.executionIntent === 'read_only_investigation') {
    const allowed = filterMemorySearch(availableToolNames.filter((name) => !MUTATING_TOOL_NAMES.has(name)));
    return {
      expose: allowed.length > 0,
      toolAccess: 'read_only',
      allowedToolNames: allowed,
      reason: 'Read-only investigation: mutating tools are withheld.',
    };
  }

  if (decision.requestedEffect === 'workspace_mutation' || decision.requestedEffect === 'external_side_effect' || decision.requestedEffect === 'persistent_mission') {
    const allowed = decision.memoryRelevance.allowMemoryTool ? null : filterMemorySearch(availableToolNames);
    return {
      expose: availableToolNames.length > 0,
      toolAccess: 'workspace_write',
      allowedToolNames: allowed,
      reason: 'Explicit action request within the mode ceiling.',
    };
  }

  // Conversation, inquiry, recommendations, brainstorming and other
  // direct-response turns: in Agent Mode the ceiling still offers read-only
  // tools, but mutating and plugin tools are withheld so a discussion cannot
  // turn into an accidental edit or plugin install. memory_search is
  // withheld when abstention decided it is not useful.
  if (decision.agentMode) {
    const allowed = availableToolNames.filter(
      (name) => !MUTATING_TOOL_NAMES.has(name)
        && (decision.memoryRelevance.allowMemoryTool || name !== 'memory_search'),
    );
    return {
      expose: allowed.length > 0,
      toolAccess: 'read_only',
      allowedToolNames: allowed,
      reason: 'Agent Mode ceiling retains read-only tools; ordinary conversation does not execute mutations.',
    };
  }

  const needsTool = input.textSignalsTools === true
    || input.skillMatched === true
    || decision.memoryRelevance.allowMemoryTool;
  if (!needsTool) {
    return {
      expose: false,
      toolAccess: 'none',
      allowedToolNames: [],
      reason: 'Direct response; no tool signal in the current instruction.',
    };
  }
  const allowed = filterMemorySearch(
    availableToolNames.filter((name) => !MUTATING_TOOL_NAMES.has(name) || decision.agentMode),
  );
  return {
    expose: allowed.length > 0,
    toolAccess: 'read_only',
    allowedToolNames: allowed,
    reason: 'A lookup or skill signal exposes read-only tools.',
  };
}

/**
 * Whether Agent Mode should initialize its durable task runtime and plan for
 * this turn. Ordinary questions, explanations and planning-only requests stay
 * conversational; only work that actually needs execution gets a task.
 */
export function shouldInitializeAgentTask(decision: InteractionDecision): boolean {
  if (!decision.agentMode) return false;
  if (decision.plan.planOnly) return false;
  if (decision.plan.required && decision.executionIntent !== 'none' && decision.executionIntent !== 'direct_response') return true;
  return (
    decision.executionIntent === 'bounded_action'
    || decision.executionIntent === 'multi_step_agent'
    || decision.executionIntent === 'read_only_investigation'
  );
}

/** True when an Agent Mode turn should answer as conversation rather than as a task. */
export function isConversationalAgentTurn(decision: InteractionDecision): boolean {
  if (!decision.agentMode) return false;
  if (decision.plan.planOnly) return false;
  return decision.executionIntent === 'none' || decision.executionIntent === 'direct_response';
}
