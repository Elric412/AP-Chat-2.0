/**
 * Progressive tool disclosure.
 *
 * The registry answers which tools a run may use. That answer does not change
 * here: `planToolDisclosure` only decides which of those tools advertise their
 * schema up front. Every withheld tool stays authorized and executable — the
 * runner reveals it when the model asks through `find_tools` and refuses a
 * withheld call with a message that names the way forward.
 *
 * This is not a second selector. `selectTools` remains the only eligibility
 * decision; this module receives its output.
 */

import type { ToolDefinition } from '../types/tools';
import type { ToolDisclosure } from '../agent/types';
import { getToolSpec } from './registry';
import { getToolContract } from './tool-contract';
import { renderToolCard } from './capability-resolver';

/** A run-level exposure policy. `full` is the pre-disclosure behaviour. */
export type ToolProfile = 'full' | 'disclosed';

export const DISCOVERY_TOOL_NAME = 'find_tools';

/**
 * The tools a disclosed run starts with: enough to inspect the workspace,
 * execute, search, plan, read a spilled result and load a skill. Everything
 * else is one discovery call away.
 */
export const DISCLOSED_CORE_TOOL_NAMES: readonly string[] = [
  DISCOVERY_TOOL_NAME,
  'update_plan',
  'read_spill',
  'list_files',
  'read_file',
  'view_file',
  'write_file',
  'edit_file',
  'run_code',
  'run_shell',
  'run_shell_background',
  'shell_status',
  'pty_session',
  'workspace_info',
  'workspace_dev',
  'workspace_tool',
  'web_research',
  'web_search',
  'load_skill',
];

/**
 * The model-facing discovery tool.
 *
 * It is defined beside the profile rather than in the registry because it only
 * exists for a disclosed run, and its executor lives in the runner (it must be
 * able to reveal tools for the rest of the loop). It has no side effects and
 * changes nothing about eligibility.
 */
export const DISCOVERY_TOOL_DEFINITION: ToolDefinition = {
  name: DISCOVERY_TOOL_NAME,
  description:
    'Find a tool that is available in this run but whose schema was withheld to keep the request small. Call it with keywords when the tools you already have cannot do the next step — for example a capability the task needs but you do not see. It returns full cards for the matching tools and reveals them for the rest of the run; nothing else is executed. It cannot grant a tool the run is not allowed to use, and it is not a search engine: for the web use web_search.',
  parameters: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        description: 'What you need to do, in keywords (e.g. "edit file", "open page", "remember preference").',
      },
      limit: { type: 'number', description: 'Maximum tools to return (default 8, max 24).' },
    },
    required: ['query'],
  },
  requiresApproval: false,
  sideEffect: 'none',
  parallelSafe: true,
  timeoutMs: 5_000,
  retryPolicy: { maxAttempts: 1, retryable: false, idempotent: true },
};

export interface ToolDisclosurePlan {
  /** Definitions the model sees before any discovery call. */
  offered: ToolDefinition[];
  /** Authorized definitions whose schema is withheld until discovery. */
  withheld: ToolDefinition[];
}

/**
 * Resolve exposure for an already-authorized tool set.
 *
 * `find_tools` is offered whenever anything is withheld, even if the caller's
 * definition list does not contain it, because the runner injects its executor.
 */
export function planToolDisclosure(input: {
  definitions: readonly ToolDefinition[];
  profile?: ToolProfile;
}): ToolDisclosurePlan {
  const definitions = [...input.definitions];
  if ((input.profile ?? 'full') === 'full') {
    return { offered: definitions, withheld: [] };
  }
  const core = new Set(DISCLOSED_CORE_TOOL_NAMES);
  const offered = definitions.filter((definition) => core.has(definition.name));
  const withheld = definitions.filter((definition) => !core.has(definition.name));
  if (withheld.length > 0 && !offered.some((definition) => definition.name === DISCOVERY_TOOL_NAME)) {
    offered.unshift(DISCOVERY_TOOL_DEFINITION);
  }
  return { offered, withheld };
}

/**
 * The server opt-in. Disclosure is available, not enabled: the offline parity
 * measurement uses a scripted model that performs the discovery call, so
 * defaulting to it would ship an unmeasured capability risk to real models.
 */
export function toolProfileFromEnv(
  // This module is shared with the browser bundle: `process` must be guarded,
  // not merely typed away.
  env: Record<string, string | undefined> = typeof process === 'undefined' ? {} : process.env,
): ToolProfile {
  return (env.AP_CHAT_TOOL_PROFILE ?? '').trim().toLowerCase() === 'disclosed' ? 'disclosed' : 'full';
}

/**
 * Resolve the run's exposure policy.
 *
 * An explicit environment choice always wins. Otherwise a large catalogue is
 * disclosed by default: sending hundreds of schemas costs more context than one
 * discovery call and pushes real instructions out of the window. Small
 * catalogues stay full so a simple run pays no discovery round-trip.
 */
export function toolProfileFor(input: {
  readonly offeredCount: number;
  readonly env?: Record<string, string | undefined>;
  readonly disclosedThreshold?: number;
}): ToolProfile {
  const explicit = (input.env ?? (typeof process === 'undefined' ? {} : process.env)).AP_CHAT_TOOL_PROFILE;
  if (explicit !== undefined && explicit.trim().length > 0) {
    return explicit.trim().toLowerCase() === 'disclosed' ? 'disclosed' : 'full';
  }
  const threshold = input.disclosedThreshold ?? 32;
  return input.offeredCount >= threshold ? 'disclosed' : 'full';
}

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'a', 'an', 'to',
  'of', 'in', 'on', 'is', 'are', 'it', 'be', 'me', 'my', 'we', 'our', 'you',
  'can', 'could', 'would', 'should', 'please', 'then', 'than', 'some', 'any',
  'tool', 'tools', 'need', 'want', 'use', 'using', 'get',
]);

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9_]+/)
    .filter((token) => token.length > 2 && !STOPWORDS.has(token));
}

function cardFor(definition: ToolDefinition): string {
  const contract = getToolContract(definition.name);
  if (contract) return renderToolCard(contract, 'L1');
  return `${definition.name} — ${definition.description}`;
}

function score(definition: ToolDefinition, queryLower: string, queryTokens: readonly string[]): number {
  const name = definition.name.toLowerCase();
  let total = 0;
  if (queryLower.includes(name)) total += 6;
  const words = new Set(tokenize(`${definition.name} ${definition.description}`));
  for (const token of queryTokens) {
    if (words.has(token)) total += 1;
    if (name.split('_').includes(token)) total += 1;
  }
  const capability = getToolSpec(definition.name)?.capability;
  if (capability && queryTokens.some((token) => capability.includes(token))) total += 1.5;
  return total;
}

/**
 * Deterministic discovery. No model, no embeddings: a tool the runtime does
 * not already know about can never be revealed, and the same query returns the
 * same cards so a test can pin it.
 */
export function discoverTools(
  plan: ToolDisclosurePlan,
  query: string,
  limit = 8,
): { text: string; names: string[] } {
  const capped = Math.max(1, Math.min(Math.trunc(limit) || 8, 24));
  const queryLower = query.trim().toLowerCase();
  const queryTokens = tokenize(query);
  const ranked = plan.withheld
    .map((definition) => ({ definition, score: score(definition, queryLower, queryTokens) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.definition.name.localeCompare(b.definition.name))
    .slice(0, capped);

  if (ranked.length === 0) {
    const capabilities = [...new Set(plan.withheld.map((definition) => getToolSpec(definition.name)?.capability ?? 'system'))].sort();
    return {
      text: [
        `No withheld tool matches "${query.trim() || '(empty query)'}", so nothing was revealed and nothing was executed.`,
        `Withheld capabilities: ${capabilities.join(', ')}.`,
        'Call find_tools again with one of those words, or continue with the tools you already have.',
      ].join('\n'),
      names: [],
    };
  }

  const names = ranked.map((entry) => entry.definition.name);
  return {
    text: [
      `Revealed ${names.length} tool(s) for "${query.trim() || '(all)'}": ${names.join(', ')}. They are available for the rest of this run.`,
      '',
      ...ranked.map((entry) => cardFor(entry.definition)),
      '',
      'Call one of them now if it does the next step.',
    ].join('\n'),
    names,
  };
}

/** Build the runner-facing disclosure, or null when nothing is withheld. */
export function createDisclosure(plan: ToolDisclosurePlan): ToolDisclosure | null {
  if (plan.withheld.length === 0) return null;
  const withheld = plan.withheld.map((definition) => definition.name);
  return {
    withholds: withheld,
    discover: (query, limit) => discoverTools(plan, query, limit),
  };
}

/**
 * The refusal message for a call to a tool whose schema was withheld. It has
 * to be actionable: the harness treats an error that names neither the
 * boundary nor the next step as a defect.
 */
export function withheldToolMessage(toolName: string): string {
  return [
    `Tool "${toolName}" was not run: its schema is withheld in this run to keep the request small.`,
    `Call ${DISCOVERY_TOOL_NAME} with query "${toolName}" to reveal it; the schema then appears in your tool list for the rest of the run.`,
    'Do not repeat this call before that.',
  ].join('\n');
}
