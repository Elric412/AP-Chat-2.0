/**
 * Action space adapters.
 *
 * The model still calls the registry's tools; this module is the single place
 * that translates a tool call into the formal action space and back. No new
 * model-facing tools are introduced, so gating, validation, approvals and
 * timeouts keep their one implementation in the runner.
 */

import type { ToolCall, ToolResult } from '../../types/messages';
import { toolResultText } from '../types';
import type { GymAction, GymLanguage, GymObservation, ObservationStatus } from './types';
import { summarizeObservation } from './trajectory';

/** Classify a tool call into the grid. Unknown tools are control-plane steps. */
export function classifyToolCall(call: ToolCall): GymAction {
  const args = call.arguments ?? {};
  switch (call.toolName) {
    case 'run_shell':
      return { kind: 'bash', command: String(args.command ?? ''), language: 'shell' };
    case 'run_code': {
      const language = String(args.language ?? 'python') as GymLanguage;
      return { kind: 'bash', command: String(args.code ?? ''), language };
    }
    case 'read_file':
      return { kind: 'editor', op: 'view', path: String(args.path ?? '') };
    case 'write_file':
      return { kind: 'editor', op: 'create', path: String(args.path ?? ''), content: String(args.content ?? '') };
    case 'edit_file':
      return {
        kind: 'editor',
        op: 'str_replace',
        path: String(args.path ?? ''),
        target: String(args.target ?? ''),
        replacement: String(args.replacement ?? ''),
      };
    case 'evaluator':
      return {
        kind: 'evaluator',
        suite: String(args.suite ?? 'evaluate'),
        command: String(args.command ?? ''),
      };
    case 'web_search':
      return { kind: 'browser', query: String(args.query ?? '') };
    default:
      return { kind: 'control', tool: call.toolName };
  }
}

/**
 * Map a formal action back to a registry tool call. `insert_at_line` has no
 * single tool (it is a read-modify-write), so it is executed by the environment
 * through its file ports instead.
 */
export function actionToToolCall(action: GymAction, id: string): ToolCall | null {
  const executing = 'executing' as const;
  switch (action.kind) {
    case 'bash':
      return action.language && action.language !== 'shell'
        ? { id, toolName: 'run_code', arguments: { language: action.language, code: action.command }, status: executing }
        : { id, toolName: 'run_shell', arguments: { command: action.command }, status: executing };
    case 'editor':
      if (action.op === 'view') return { id, toolName: 'read_file', arguments: { path: action.path }, status: executing };
      if (action.op === 'create') {
        return { id, toolName: 'write_file', arguments: { path: action.path, content: action.content ?? '' }, status: executing };
      }
      if (action.op === 'str_replace') {
        return {
          id,
          toolName: 'edit_file',
          arguments: { path: action.path, target: action.target ?? '', replacement: action.replacement ?? '' },
          status: executing,
        };
      }
      return null;
    case 'browser':
      return { id, toolName: 'web_search', arguments: { query: action.query }, status: executing };
    case 'evaluator':
      return { id, toolName: 'run_shell', arguments: { command: action.command }, status: executing };
    case 'control':
      return null;
  }
}

export interface ToolObservationMeta {
  actionId?: string;
  durationMs?: number;
  at?: number;
}

/**
 * Convert a real tool result into an observation. Structured sandbox output
 * carries a real exit code and changed-file list; a string result falls back to
 * `isError` plus any explicit exit code the tool printed.
 */
export function observationFromToolResult(
  action: GymAction,
  result: ToolResult,
  meta: ToolObservationMeta = {},
): GymObservation {
  const at = meta.at ?? Date.now();
  const base = {
    actionId: meta.actionId ?? result.toolCallId,
    kind: action.kind,
    durationMs: meta.durationMs ?? 0,
    at,
  };

  if (result.output && typeof result.output === 'object') {
    const output = result.output as Record<string, unknown>;
    const rawStatus = String(output.status ?? '');
    const status: ObservationStatus = rawStatus === 'timeout' ? 'timeout' : result.isError ? 'error' : 'ok';
    const exitCode = typeof output.exitCode === 'number'
      ? output.exitCode
      : typeof output.exit_code === 'number'
        ? output.exit_code
        : rawStatus === 'success'
          ? 0
          : result.isError || rawStatus === 'error'
            ? 1
            : 0;
    const observation: GymObservation = {
      ...base,
      status,
      exitCode,
      stdout: typeof output.stdout === 'string' ? output.stdout : '',
      stderr: typeof output.stderr === 'string' ? output.stderr : '',
      summary: '',
      changedFiles: Array.isArray(output.changedFiles) ? output.changedFiles.map(String) : [],
    };
    return { ...observation, summary: summarizeObservation(observation) };
  }

  const text = toolResultText(result);
  const exitMatch = /\bexit(?:\s+code)?[:\s]+(-?\d+)\b/i.exec(text);
  const changedMatch = /<changed_files>\n([\s\S]*?)\n<\/changed_files>/.exec(text);
  const changedFiles = changedMatch
    ? changedMatch[1].split('\n').map((line) => line.trim()).filter(Boolean)
    : [];
  const observation: GymObservation = {
    ...base,
    status: result.isError ? 'error' : 'ok',
    exitCode: exitMatch ? Number(exitMatch[1]) : result.isError ? 1 : 0,
    stdout: result.isError ? '' : text,
    stderr: result.isError ? text : '',
    summary: '',
    changedFiles,
  };
  return { ...observation, summary: summarizeObservation(observation) };
}

const VERIFICATION_COMMAND = /\b(vitest|jest|mocha|pytest|playwright|npm\s+(run\s+)?(test|build|typecheck|lint)|pnpm\s+(test|build|typecheck|lint)|yarn\s+(test|build|typecheck|lint)|bun\s+test|tsc\b|eslint|ruff|mypy|cargo\s+test|go\s+test|make\s+(test|check)|node\s+--check|python\s+-m\s+(pytest|unittest|compileall))/i;
const ASSERTION = /\b(assert\b|expect\s*\(|console\.assert)/i;
const MUTATING_COMMAND = /(\b(rm|mv|cp|mkdir|touch|tee|install)\b|\bpip\s+install\b|\bnpm\s+(ci|install)\b|\bpnpm\s+(add|install)\b|\byarn\s+add\b)/i;

/** Whether this action is a check, regardless of whether it passed. */
export function isVerificationCommand(action: GymAction): boolean {
  if (action.kind === 'evaluator') return true;
  if (action.kind !== 'bash') return false;
  if (VERIFICATION_COMMAND.test(action.command)) return true;
  return (action.language ?? 'shell') !== 'shell' && ASSERTION.test(action.command);
}

/** Whether this observation is a check the gate can accept as evidence. */
export function isVerificationObservation(action: GymAction, observation: GymObservation): boolean {
  if (observation.status !== 'ok') return false;
  if (observation.exitCode !== null && observation.exitCode !== 0) return false;
  return isVerificationCommand(action);
}

/** Whether this step changed workspace state and therefore needs re-verifying. */
export function hasMutation(action: GymAction, observation: GymObservation): boolean {
  if (observation.changedFiles.length > 0) return true;
  if (action.kind === 'editor') return action.op !== 'view';
  if (action.kind === 'bash') return (action.language ?? 'shell') === 'shell' && MUTATING_COMMAND.test(action.command);
  return false;
}
