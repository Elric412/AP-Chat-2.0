/**
 * Proposal compiler.
 *
 * The model proposes; this module decides whether the proposal is a *legal*
 * proposal before anything is validated as an argument object, let alone
 * dispatched. Two rules shape it:
 *
 *  1. A proposal may only name a capability the run actually offered. The
 *     candidate table is built by the runtime (`capability-resolver.ts`), and a
 *     name, URL or capability that is not in it is rejected rather than
 *     resolved — a model cannot widen its own action space.
 *  2. Normalization is recorded. Every repair keeps its original value, the
 *     normalized value, the repair type and the rule that authorized it, so a
 *     "successful" call can always be audited back to what the model emitted.
 *
 * COMPOSE is deliberately absent: the kernel compiles workflows, and adding a
 * second composition channel here would create a competing execution path.
 * A multi-call proposal is reported as unsupported instead of being silently
 * reduced to its first call.
 */

import type { ToolCall } from '../types/messages';
import type { ToolDefinition } from '../types/tools';
import { parseFallbackToolCall, stripFallbackBlocks } from './fallback';
import type { ToolErrorCategory } from '../tools/tool-contract';
import { getToolContract, toolContractFor } from '../tools/tool-contract';
import type { ToolContract } from '../tools/tool-contract';
import type { CandidateTable } from '../tools/capability-resolver';
import { renderToolCard, resolveCandidate } from '../tools/capability-resolver';
import type { ToolCallValidationResult } from './validate';
import { normalizeAndValidateToolCall, resolveToolName, schemaHint, type RepairContext } from './validate';

/** Bump when the compiler changes the shape of what it accepts or emits. */
export const PROPOSAL_COMPILER_VERSION = 'proposal-compiler/1';

export interface NormalizationRecord {
  original: string;
  normalized: string;
  repairType: string;
  /** The rule that authorized the repair, e.g. `schema.required` or `json.trailing_comma`. */
  rule: string;
  parserVersion: string;
}

export type Proposal =
  | { type: 'ANSWER'; content: string }
  | { type: 'CLARIFY'; missingFields: string[]; reason: string; candidateId: string | null }
  | {
      type: 'INVOKE';
      candidateId: string | null;
      toolName: string;
      arguments: Record<string, unknown>;
      toolCall: ToolCall;
      contractHash: string | null;
      repairs: NormalizationRecord[];
    }
  | { type: 'ABSTAIN'; reason: string };

export interface ProposalDiagnostic {
  code: ToolErrorCategory;
  message: string;
  field?: string;
}

export interface RawProposalCall {
  id?: string;
  /** Preferred identity. Resolved against the offered table. */
  candidateId?: string;
  /** Fallback identity, accepted only when the table contains it. */
  toolName?: string;
  arguments?: unknown;
  rawArguments?: string;
  thoughtSignature?: string;
}

export interface ProposalInput {
  /** Assistant text. Used when there are no provider-native calls. */
  text?: string;
  /** Provider-native calls, or a select-only envelope. */
  calls?: readonly RawProposalCall[];
  table: CandidateTable;
  /** The exact definitions this turn was authorized to use. */
  availableTools: readonly ToolDefinition[];
  /** Injection seam for tests. Defaults to the registry projection. */
  contractFor?: (name: string) => ToolContract | null;
  /** Provider/model dimensions for repair telemetry. Never credentials or arguments. */
  repairContext?: RepairContext | null;
}

export interface ProposalResult {
  proposal: Proposal;
  diagnostics: ProposalDiagnostic[];
}

function contractResolver(input: ProposalInput): (name: string) => ToolContract | null {
  if (input.contractFor) return input.contractFor;
  return (name) => getToolContract(name);
}

function requiredFields(contract: ToolContract | null): string[] {
  const schema = contract?.inputSchema as { required?: unknown } | undefined;
  return Array.isArray(schema?.required) ? schema.required.filter((key): key is string => typeof key === 'string') : [];
}

function missingFieldsFor(contract: ToolContract | null, args: unknown): string[] {
  const required = requiredFields(contract);
  if (!args || typeof args !== 'object') return required;
  const present = new Set(Object.keys(args as Record<string, unknown>));
  return required.filter((key) => !present.has(key));
}

/**
 * Sensitive values whose *type* the validator changes are refused for a write.
 * A lossy conversion (`"123"` → `123`, `12.9` → `12`) can silently redirect the
 * action at a different object, and no schema rule can make that safe.
 */
function consequentialTypeChanges(
  original: unknown,
  normalized: Record<string, unknown>,
  contract: ToolContract | null,
): string[] {
  if (!contract || contract.effects.kind === 'read_only') return [];
  if (!original || typeof original !== 'object' || Array.isArray(original)) return [];
  const changes: string[] = [];
  for (const key of contract.security.sensitiveArguments) {
    const before = (original as Record<string, unknown>)[key];
    const after = normalized[key];
    if (before === undefined || after === undefined) continue;
    if (typeof before !== typeof after) changes.push(key);
  }
  return changes;
}

function toToolContract(input: ProposalInput, name: string): ToolContract | null {
  const resolve = contractResolver(input);
  const contract = resolve(name);
  if (contract) return contract;
  // A mounted tool that the resolver did not project still has a definition in
  // this turn's authorized set; project it from the registry rather than
  // treating an honest tool as unknown.
  const definition = input.availableTools.find((tool) => tool.name === name);
  if (!definition) return null;
  return toolContractFor({
    definition,
    capability: 'system',
    gate: 'none',
  });
}

/**
 * Compile a model proposal into exactly one executable shape, or a refusal.
 * Never dispatches and never mutates the proposal it was given.
 */
export function compileProposal(input: ProposalInput): ProposalResult {
  const diagnostics: ProposalDiagnostic[] = [];
  const calls = input.calls ?? [];

  if (calls.length > 1) {
    return {
      proposal: {
        type: 'ABSTAIN',
        reason:
          'Multiple tool calls arrived in one proposal. Use one call per turn, or ask the runtime for a composed workflow.',
      },
      diagnostics: [
        {
          code: 'MODEL_LIMITATION',
          message: `${calls.length} calls proposed; this compiler executes one at a time`,
        },
      ],
    };
  }

  // ── Text-only path: a fallback block is a proposal, prose is an answer ──
  let raw: RawProposalCall | null = calls[0] ?? null;
  if (!raw) {
    const text = input.text ?? '';
    const parsed = parseFallbackToolCall(text);
    if (parsed) {
      raw = {
        id: parsed.id,
        toolName: parsed.toolName,
        arguments: parsed.arguments,
        rawArguments: parsed.rawArguments,
        thoughtSignature: parsed.thoughtSignature,
      };
    } else {
      const content = stripFallbackBlocks(text).trim();
      if (content.length === 0) {
        return {
          proposal: { type: 'ABSTAIN', reason: 'The response contained no answer and no tool call.' },
          diagnostics: [{ code: 'MODEL_LIMITATION', message: 'empty assistant response' }],
        };
      }
      return { proposal: { type: 'ANSWER', content }, diagnostics };
    }
  }

  // ── Identity: the offered table is the only authority ──
  const offered = input.table.candidates;
  let toolName: string | null = null;
  let candidateId: string | null = null;
  /** Name repairs, so an alias resolution is as auditable as an argument one. */
  const nameRepairs: string[] = [];

  if (raw.candidateId) {
    const candidate = resolveCandidate(input.table, raw.candidateId);
    if (!candidate) {
      return {
        proposal: {
          type: 'ABSTAIN',
          reason: `Capability "${raw.candidateId}" was not offered in this turn.`,
        },
        diagnostics: [
          {
            code: 'WRONG_TOOL',
            message: `candidate ${raw.candidateId} is not in table ${input.table.tableHash}`,
            field: 'candidateId',
          },
        ],
      };
    }
    candidateId = candidate.candidateId;
    toolName = candidate.toolName;
  } else if (raw.toolName) {
    const candidate = offered.find((entry) => entry.toolName === raw.toolName || entry.contractId === raw.toolName);
    if (candidate) {
      candidateId = candidate.candidateId;
      toolName = candidate.toolName;
    } else {
      /*
       * Casing, snake_case and known aliases were resolved by `validate.ts`
       * before this compiler existed, and weak models depend on it: they say
       * `bash` or `Read_File` for `run_shell` and `read_file`. Exact-match-only
       * identity turned every one of those into WRONG_TOOL, which the model
       * cannot recover from because it was never told the real name.
       *
       * The ladder is restored with one restriction that keeps the original
       * guarantee: resolution may only land on a capability this turn offered,
       * so an alias can rename a proposal but never widen it. With no table
       * (the bootstrap caller) the authorized toolset is the offered set.
       */
      let resolvable = input.availableTools;
      if (offered.length > 0) {
        const offeredNames = new Set(offered.map((entry) => entry.toolName));
        resolvable = input.availableTools.filter((tool) => offeredNames.has(tool.name));
      }
      const resolution = resolveToolName(raw.toolName, [...resolvable]);
      if (!resolution.resolvedDef) {
        return {
          proposal: {
            type: 'ABSTAIN',
            reason: `Capability "${raw.toolName}" is not available in this run.`,
          },
          diagnostics: [
            { code: 'WRONG_TOOL', message: `tool ${raw.toolName} was not offered`, field: 'toolName' },
          ],
        };
      }
      toolName = resolution.resolvedDef.name;
      candidateId = offered.find((entry) => entry.toolName === toolName)?.candidateId ?? null;
      nameRepairs.push(...resolution.repairs);
    }
  }

  if (!toolName) {
    return {
      proposal: { type: 'ABSTAIN', reason: 'The proposal named no capability.' },
      diagnostics: [{ code: 'PROTOCOL_ERROR', message: 'proposal has neither candidateId nor toolName' }],
    };
  }

  const contract = toToolContract(input, toolName);

  // ── Argument validation reuses the existing repair ladder ──
  const validation = normalizeAndValidateToolCall(
    {
      id: raw.id,
      toolName,
      arguments: raw.arguments,
      rawArguments: raw.rawArguments,
      thoughtSignature: raw.thoughtSignature,
      context: input.repairContext ?? null,
    },
    input.availableTools.filter((tool) => tool.name === toolName),
  );

  if (!validation.ok) {
    const missing = missingFieldsFor(contract, raw.arguments);
    const errors = validation.errors.join('; ');
    if (validation.status === 'rejected_unknown_tool') {
      return {
        proposal: { type: 'ABSTAIN', reason: `${toolName} is not executable in this run.` },
        diagnostics: [{ code: 'WRONG_TOOL', message: errors, field: 'toolName' }],
      };
    }
    if (missing.length > 0 || /missing required argument/i.test(errors)) {
      return {
        proposal: {
          type: 'CLARIFY',
          candidateId,
          missingFields: missing.length > 0 ? missing : requiredFields(contract),
          reason: `The call to ${toolName} is missing required information: ${errors}`,
        },
        diagnostics: [{ code: 'MISSING_ARGUMENT', message: errors }],
      };
    }
    return {
      proposal: { type: 'ABSTAIN', reason: `The call to ${toolName} did not validate: ${errors}` },
      diagnostics: [{ code: 'SCHEMA_ERROR', message: errors }],
    };
  }

  // ── Semantic guard: no lossy identity change on a write ──
  const changed = consequentialTypeChanges(raw.arguments, validation.canonicalCall.arguments, contract);
  if (changed.length > 0) {
    return {
      proposal: {
        type: 'CLARIFY',
        candidateId,
        missingFields: changed,
        reason: `Refusing to convert the type of ${changed.join(', ')} for ${toolName}; confirm the exact value.`,
      },
      diagnostics: [
        {
          code: 'SEMANTIC_ARGUMENT_ERROR',
          message: `type coercion would change a sensitive write argument: ${changed.join(', ')}`,
          field: changed[0],
        },
      ],
    };
  }

  const allRepairs = [...nameRepairs, ...validation.repairsApplied];
  let repairs: NormalizationRecord[] = [];
  if (allRepairs.length > 0) {
    const original = validation.originalRawArguments === undefined ? '' : safeString(validation.originalRawArguments);
    const normalized = safeString(validation.canonicalCall.arguments);
    repairs = allRepairs.map((repair) => ({
      original,
      normalized,
      repairType: repair.split(':')[0],
      rule: repair,
      parserVersion: PROPOSAL_COMPILER_VERSION,
    }));
  }

  return {
    proposal: {
      type: 'INVOKE',
      candidateId,
      toolName,
      arguments: validation.canonicalCall.arguments,
      toolCall: validation.canonicalCall,
      contractHash: contract?.contractHash ?? null,
      repairs,
    },
    diagnostics,
  };
}

function safeString(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/**
 * Adapt a compiled proposal to the shape the agent loop already consumes, so
 * wiring this in does not introduce a second rejection/feedback path. Every
 * refusal keeps the compiler's diagnostic as the error, not a generic string.
 */
export function proposalToValidationResult(
  result: ProposalResult,
  availableTools: readonly ToolDefinition[],
): ToolCallValidationResult {
  const { proposal, diagnostics } = result;
  const errorCategory = diagnostics[0]?.code === 'WRONG_TOOL'
    ? 'tool_name'
    : diagnostics[0]?.code === 'MISSING_ARGUMENT'
      ? 'schema'
      : diagnostics[0]?.code === 'PROTOCOL_ERROR'
        ? 'structural'
        : 'semantic';

  if (proposal.type === 'INVOKE') {
    const definition = availableTools.find((tool) => tool.name === proposal.toolName) ?? null;
    return {
      ok: true,
      status: proposal.repairs.length > 0 ? 'repaired' : 'valid',
      toolDefinition: definition,
      canonicalCall: proposal.toolCall,
      originalToolName: proposal.toolName,
      originalRawArguments: undefined,
      repairsApplied: proposal.repairs.map((repair) => repair.rule),
      errors: [],
      schemaHint: definition ? schemaHint(definition) : '{}',
    };
  }

  const toolName = proposal.type === 'CLARIFY'
    ? (proposal.candidateId ?? 'unknown')
    : 'unknown';
  const reason = proposal.type === 'ANSWER'
    ? 'the model answered instead of calling a tool'
    : proposal.reason;
  const definition = availableTools.find((tool) => tool.name === toolName) ?? null;

  return {
    ok: false,
    status: errorCategory === 'tool_name' ? 'rejected_unknown_tool' : 'rejected_unrecoverable',
    toolDefinition: definition,
    canonicalCall: {
      id: 'proposal-rejected',
      toolName,
      arguments: {},
      status: 'failed',
    },
    originalToolName: toolName,
    originalRawArguments: undefined,
    repairsApplied: [],
    errors: [reason],
    errorCategory,
    schemaHint: definition ? schemaHint(definition) : '{}',
  };
}

/**
 * The weak-model menu. A model that cannot emit a function call can still pick
 * an option and supply flat values; the runtime then builds the argument object
 * through the same compiler.
 *
 * Deliberately flat: an option line and, at most, one required slot per line.
 */
export function renderSelectProtocol(table: CandidateTable, level: 'L0' | 'L1' = 'L0'): string {
  if (table.candidates.length === 0) {
    return [
      'No tools are available for this request.',
      'Reply with the best answer you can from what you already know, or ask the user one clarifying question.',
    ].join('\n');
  }
  const options = table.candidates.map((candidate) => {
    const contract = getToolContract(candidate.toolName);
    const card = contract ? renderToolCard(contract, level) : candidate.card;
    return `${candidate.candidateId}: ${card}`;
  });
  return [
    'Choose ONE option. Reply with a single line in this exact form:',
    'CHOOSE <id> <json arguments>   — for example: CHOOSE c1 {"query":"current CPU prices"}',
    'CHOOSE none                     — you can answer without a tool',
    'CHOOSE ask <one question>       — you need information only the user has',
    '',
    ...options,
  ].join('\n');
}

/**
 * Parse the select-only protocol back into proposals. Kept here so the menu and
 * its parser can never drift apart.
 */
export function parseSelectResponse(text: string, table: CandidateTable): RawProposalCall[] | null {
  const match = /^\s*CHOOSE\s+(?:(\S+))?\s*([\s\S]*)$/im.exec(text);
  if (!match) return null;
  const target = (match[1] ?? '').toLowerCase();
  if (target === 'none') return [];
  if (target === 'ask') return [];
  const rawArgs = match[2].trim();
  let args: unknown = {};
  if (rawArgs.length > 0) {
    try {
      args = JSON.parse(rawArgs);
    } catch {
      return [{ candidateId: match[1], rawArguments: rawArgs }];
    }
  }
  return [{ candidateId: match[1], arguments: args }];
}
