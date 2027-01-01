/**
 * Bounded recovery controller.
 *
 * Recovery is a persisted strategy search, not a recursive re-plan. Each
 * attempt records evidence, is classified deterministically, and produces a
 * strategy with a fingerprint. A strategy that has already been tried, or that
 * does not change the mechanism, is not retried — that is what turns a loop
 * into progress.
 *
 * It never executes anything: the caller runs the chosen strategy through the
 * shared kernel, then reports the outcome back here.
 */

import { hashContent } from '../execution/graph';
import type { EffectKind } from '../execution/types';

export type FailureClass =
  | 'PROTOCOL_ERROR'
  | 'FORMAT_ERROR'
  | 'SCHEMA_ERROR'
  | 'MISSING_ARGUMENT'
  | 'SEMANTIC_ARGUMENT_ERROR'
  | 'WRONG_TOOL'
  | 'PRECONDITION_MISSING'
  | 'CAPABILITY_MISSING'
  | 'PERMISSION_DENIED'
  | 'AUTHENTICATION_ERROR'
  | 'CONFIGURATION_DRIFT'
  | 'DEPENDENCY_ERROR'
  | 'NETWORK_TRANSIENT'
  | 'RATE_LIMIT'
  | 'EXECUTION_FAILURE'
  | 'TOOL_IMPLEMENTATION_DEFECT'
  | 'OUTPUT_SCHEMA_DRIFT'
  | 'TIMEOUT'
  | 'UNKNOWN_EXTERNAL_OUTCOME'
  | 'MODEL_LIMITATION'
  | 'VERIFICATION_FAILURE'
  | 'RESOURCE_LIMIT'
  | 'SECURITY_OR_INJECTION_SUSPECTED';

export type StrategyKind =
  | 'repair_arguments'
  | 'repair_execution'
  | 'alternate_protocol'
  | 'slot_fill'
  | 'insert_prerequisite'
  | 'exclude_candidate'
  | 'resolve_alternative'
  | 'backoff_retry'
  | 'alternate_provider'
  | 'reconcile'
  | 'recompile_plan'
  | 'shrink_action_space'
  | 'request_authorization'
  | 'abstain';

export interface FailureEvidence {
  toolName: string;
  contractHash: string;
  effect: EffectKind;
  error?: string;
  httpStatus?: number;
  validationStatus?: string;
  timedOut?: boolean;
  /** The dispatch may have reached the provider and we cannot tell. */
  outcomeUnknown?: boolean;
  /** How many attempts this operation has already had in the kernel. */
  attempts?: number;
}

const TRANSIENT_ERROR = /ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up|network|fetch failed/i;
const SKILL_NOT_FOUND_ERROR = /\bskill\s+"[^"]*"\s+not found or disabled\b/i;
const AUTH_ERROR = /unauthori[sz]ed|forbidden|invalid api key|\b401\b|\b403\b/i;
const PERMISSION_ERROR = /permission denied|\beacces\b|not granted|policy denied|blocked_by_policy|provenance check failed|refused by network policy|approval|web search was not run:|web search is off for this chat/i;
const SEMANTIC_ARG_ERROR = /web search was not run because no proposed query matched the objective/i;
const PRECONDITION_ERROR = /\b(?:stale_revision|unobserved_file|partial_observation)\b/i;
const DEPENDENCY_ERROR = /modulenotfounderror|no module named|cannot find module|err_module_not_found|missing dependency|module not found|package .* is not installed/i;
const SCHEMA_ERROR = /schema|missing required|expected .* (?:but got|received)|invalid argument|:\s*required\b|the plugin was not installed\. fix these|manifest is not valid json/i;
const IMPLEMENTATION_ERROR = /internal error|unhandled|assertion failed|stack/i;
/**
 * The tool cannot run in this deployment at all — no relay for the sandbox
 * tier, no search provider, no configured credential. The tool itself is not
 * broken, so recovery must look for another capability instead of quarantining
 * a version that was never at fault.
 */
const UNAVAILABLE_CAPABILITY = /unknown tool|not available|is unavailable|no such capability|not configured|no remote execution relay|tier-\d+ required/i;
/** Tools that run a program on the caller's behalf: their failure is the program's. */
const EXECUTION_TOOL = /^(run_code|run_shell|run_script|run_skill_script|execute_code|execute_command|bash|shell|terminal_write|workspace_execute|workspace_run_task)$/;
/**
 * A program the tool ran failed. The tool itself worked: its code, command or
 * script exited non-zero or threw. This is not a defect in the tool, and
 * telling recovery to "quarantine the defective version" sends the run after
 * the wrong thing.
 */
const EXECUTION_ERROR = /traceback \(most recent call last\)|syntaxerror|referenceerror|typeerror|rangeerror|nameerror|importerror|indentationerror|unboundlocalerror|assertionerror|zerodivisionerror|keyerror|indexerror|valueerror|attributeerror|filenotfounderror|runtimeerror|oserror|\benoent\b|no such file or directory|error\s+ts\d{4}:|is not defined|is not a function|cannot read propert|require\(|command not found|is not supported|exit status [1-9]|non-zero exit|exited with code [1-9]|process exited with (?:code|status) [1-9]/i;

/**
 * Deterministic classification. A model may later add a hypothesis, but the
 * class here is derived only from signals the runtime actually observed.
 */
export function classifyFailure(evidence: FailureEvidence): FailureClass {
  if (evidence.outcomeUnknown) return 'UNKNOWN_EXTERNAL_OUTCOME';
  if (evidence.timedOut) return 'TIMEOUT';
  if (evidence.httpStatus === 429) return 'RATE_LIMIT';
  if (evidence.httpStatus === 401 || evidence.httpStatus === 403) return 'AUTHENTICATION_ERROR';
  if (evidence.httpStatus !== undefined && evidence.httpStatus >= 500) return 'NETWORK_TRANSIENT';
  if (evidence.validationStatus === 'rejected_unknown_tool') return 'WRONG_TOOL';
  if (evidence.validationStatus === 'rejected_policy') return 'PERMISSION_DENIED';
  if (evidence.validationStatus === 'rejected_unrecoverable') {
    return /missing required argument/i.test(evidence.error ?? '') ? 'MISSING_ARGUMENT' : 'SCHEMA_ERROR';
  }

  const error = evidence.error ?? '';
  if (SEMANTIC_ARG_ERROR.test(error)) return 'SEMANTIC_ARGUMENT_ERROR';
  if (PERMISSION_ERROR.test(error)) return 'PERMISSION_DENIED';
  if (AUTH_ERROR.test(error)) return 'AUTHENTICATION_ERROR';
  if (RATE_LIMIT_PATTERN.test(error)) return 'RATE_LIMIT';
  if (UNAVAILABLE_CAPABILITY.test(error)) return 'WRONG_TOOL';
  if (PRECONDITION_ERROR.test(error)) return 'PRECONDITION_MISSING';
  // A skill name the model invented is an argument mistake, not a transport
  // fault: the message lists every available skill, so a skill name that
  // happens to contain "network" must not fall through to the generic patterns.
  if (SKILL_NOT_FOUND_ERROR.test(error)) return 'SEMANTIC_ARGUMENT_ERROR';
  if (TRANSIENT_ERROR.test(error)) return 'NETWORK_TRANSIENT';
  if (/missing required/i.test(error)) return 'MISSING_ARGUMENT';
  if (DEPENDENCY_ERROR.test(error)) return 'DEPENDENCY_ERROR';
  if (EXECUTION_ERROR.test(error)) return 'EXECUTION_FAILURE';
  if (/invalid json|unexpected token|unterminated/i.test(error)) {
    // V8 reports syntax errors inside run_code as bare "Unexpected token ..." messages.
    if (!evidence.validationStatus && EXECUTION_TOOL.test(evidence.toolName) && !/invalid json/i.test(error)) {
      return 'EXECUTION_FAILURE';
    }
    return 'FORMAT_ERROR';
  }
  if (SCHEMA_ERROR.test(error)) return 'SCHEMA_ERROR';
  if (IMPLEMENTATION_ERROR.test(error)) return 'TOOL_IMPLEMENTATION_DEFECT';
  if (/limit|budget|exhausted/i.test(error)) return 'RESOURCE_LIMIT';
  // An unmatched failure from a code/shell tool is the program the model wrote
  // exiting badly, not a defect in the tool's own implementation.
  if (EXECUTION_TOOL.test(evidence.toolName)) return 'EXECUTION_FAILURE';
  return 'TOOL_IMPLEMENTATION_DEFECT';
}

const RATE_LIMIT_PATTERN = /rate limit|too many requests|429/i;

export interface RecoveryStrategy {
  kind: StrategyKind;
  reason: string;
}

/**
 * Ordered strategies per class. The order is the deliberate part: cheapest
 * deterministic correction first, escalation last, and reconciliation before
 * any retry of a non-idempotent write.
 */
export function strategiesFor(failure: FailureClass): RecoveryStrategy[] {
  switch (failure) {
    case 'FORMAT_ERROR':
      return [
        { kind: 'repair_arguments', reason: 'structural repair of the emitted arguments' },
        { kind: 'alternate_protocol', reason: 'the model cannot emit this protocol reliably' },
      ];
    case 'SCHEMA_ERROR':
      return [
        { kind: 'repair_arguments', reason: 'fix argument types or structure to match the tool schema' },
        { kind: 'alternate_protocol', reason: 'the model cannot emit the expected JSON shape reliably' },
      ];
    case 'MISSING_ARGUMENT':
      return [
        { kind: 'slot_fill', reason: 'ask for the specific missing fields' },
        { kind: 'repair_arguments', reason: 'schema-directed correction' },
      ];
    case 'SEMANTIC_ARGUMENT_ERROR':
      return [{ kind: 'slot_fill', reason: 'confirm the exact value with the user' }];
    case 'WRONG_TOOL':
      return [
        { kind: 'exclude_candidate', reason: 'this candidate failed the request' },
        { kind: 'resolve_alternative', reason: 'retrieve another eligible capability' },
      ];
    case 'PRECONDITION_MISSING':
    case 'CAPABILITY_MISSING':
      return [
        { kind: 'insert_prerequisite', reason: 'perform the missing prerequisite first' },
        { kind: 'recompile_plan', reason: 'the plan assumed state that does not exist' },
      ];
    case 'DEPENDENCY_ERROR':
      return [
        { kind: 'insert_prerequisite', reason: 'verify or install the missing dependency before re-running' },
        { kind: 'resolve_alternative', reason: 'use an available built-in module or alternative tool' },
      ];
    case 'RATE_LIMIT':
      return [
        { kind: 'backoff_retry', reason: 'bounded exponential backoff' },
        { kind: 'alternate_provider', reason: 'an equally qualified provider is available' },
      ];
    case 'NETWORK_TRANSIENT':
    case 'TIMEOUT':
      return [
        { kind: 'backoff_retry', reason: 'transient transport failure' },
        { kind: 'alternate_provider', reason: 'retry against a different qualified provider' },
      ];
    case 'EXECUTION_FAILURE':
      // The command or program ran and failed. One correction is worth a
      // different mechanism; a second identical failure means stop retrying
      // and report the failing step instead of looping.
      return [{ kind: 'repair_execution', reason: 'the executed code or command failed; fix the failing line or take a different approach instead of re-running it unchanged' }];
    case 'TOOL_IMPLEMENTATION_DEFECT':
      return [
        { kind: 'resolve_alternative', reason: 'quarantine the defective version' },
        { kind: 'exclude_candidate', reason: 'use a verified alternative' },
      ];
    case 'OUTPUT_SCHEMA_DRIFT':
      return [
        { kind: 'resolve_alternative', reason: 'an approved compatibility adapter or provider' },
      ];
    case 'UNKNOWN_EXTERNAL_OUTCOME':
      return [{ kind: 'reconcile', reason: 'the external outcome must be established first' }];
    case 'MODEL_LIMITATION':
      return [
        { kind: 'shrink_action_space', reason: 'a smaller action space the model can handle' },
        { kind: 'slot_fill', reason: 'stepwise slot filling instead of nested JSON' },
      ];
    case 'PERMISSION_DENIED':
    case 'AUTHENTICATION_ERROR':
      return [{ kind: 'request_authorization', reason: 'stop until authorization changes' }];
    case 'SECURITY_OR_INJECTION_SUSPECTED':
      return [{ kind: 'abstain', reason: 'do not act on untrusted instructions' }];
    case 'RESOURCE_LIMIT':
      return [{ kind: 'abstain', reason: 'the shared budget is exhausted' }];
    case 'VERIFICATION_FAILURE':
      return [{ kind: 'recompile_plan', reason: 'the deliverable did not satisfy the goal' }];
    default:
      return [{ kind: 'abstain', reason: `no safe strategy for ${failure}` }];
  }
}

export interface StrategyContext {
  failure: FailureClass;
  toolName: string;
  contractHash: string;
  protocol: string;
  /** Hash of the arguments that failed. */
  argsHash: string;
  /** Providers already tried for this operation. */
  triedProviders?: readonly string[];
}

/**
 * A fingerprint names the *mechanism* of the recovery. A different prompt with
 * the same mechanism is the same attempt.
 */
export function strategyFingerprint(strategy: RecoveryStrategy, ctx: StrategyContext): string {
  return hashContent({
    kind: strategy.kind,
    failure: ctx.failure,
    tool: ctx.toolName,
    contract: ctx.contractHash,
    protocol: ctx.protocol,
    // A different argument payload is a genuinely different attempt.
    args: ctx.argsHash,
  });
}

export interface RecoveryBudget {
  maxDepth: number;
  maxAttempts: number;
  maxLlmCalls: number;
  maxToolCalls: number;
  maxWallClockMs: number;
}

export interface BudgetUsage {
  depth: number;
  attempts: number;
  llmCalls: number;
  toolCalls: number;
  elapsedMs: number;
}

export const DEFAULT_RECOVERY_BUDGET: RecoveryBudget = {
  maxDepth: 2,
  maxAttempts: 4,
  maxLlmCalls: 6,
  maxToolCalls: 12,
  maxWallClockMs: 120_000,
};

export type RecoveryDecision =
  | { action: 'recover'; strategy: RecoveryStrategy; fingerprint: string; remaining: BudgetUsage }
  | { action: 'reconcile'; fingerprint: string }
  | { action: 'suspend'; reason: string }
  | { action: 'stop'; reason: string };

export interface RecoveryRecord {
  failure: FailureClass;
  fingerprint: string;
  strategy: StrategyKind;
  at: number;
}

/**
 * One controller per root task. Children share the root budget: `childBudget`
 * divides what is left, so nesting cannot manufacture a fresh allowance.
 */
export class RecoveryController {
  private readonly tried = new Set<string>();
  private readonly history: RecoveryRecord[] = [];
  private usage: BudgetUsage = { depth: 0, attempts: 0, llmCalls: 0, toolCalls: 0, elapsedMs: 0 };

  constructor(
    private readonly budget: RecoveryBudget = DEFAULT_RECOVERY_BUDGET,
    private readonly now: () => number = Date.now,
  ) {}

  public remaining(): BudgetUsage {
    return { ...this.usage };
  }

  public records(): readonly RecoveryRecord[] {
    return [...this.history];
  }

  private exhausted(): string | null {
    if (this.usage.attempts >= this.budget.maxAttempts) return 'recovery attempt budget exhausted';
    if (this.usage.depth >= this.budget.maxDepth) return 'recovery depth limit reached';
    if (this.usage.toolCalls >= this.budget.maxToolCalls) return 'tool-call budget exhausted';
    if (this.usage.llmCalls >= this.budget.maxLlmCalls) return 'model-call budget exhausted';
    if (this.usage.elapsedMs >= this.budget.maxWallClockMs) return 'wall-clock budget exhausted';
    return null;
  }

  /**
   * Decide what to do with one failure. Never returns `recover` twice for the
   * same mechanism, and never returns a blind retry for an uncertain write.
   */
  public next(evidence: FailureEvidence, ctx: Omit<StrategyContext, 'failure'>): RecoveryDecision {
    const failure = classifyFailure(evidence);
    const context: StrategyContext = { ...ctx, failure };
    const exhausted = this.exhausted();
    if (exhausted) return { action: 'stop', reason: exhausted };

    if (failure === 'UNKNOWN_EXTERNAL_OUTCOME') {
      // Reconciliation is not counted as a retry: it establishes what happened
      // rather than causing another effect.
      const fingerprint = strategyFingerprint({ kind: 'reconcile', reason: 'reconcile' }, context);
      if (this.tried.has(fingerprint)) {
        return { action: 'suspend', reason: 'external outcome is still unresolved; it needs attention' };
      }
      this.tried.add(fingerprint);
      this.usage.attempts += 1;
      this.history.push({ failure, fingerprint, strategy: 'reconcile', at: this.now() });
      return { action: 'reconcile', fingerprint };
    }

    if (failure === 'PERMISSION_DENIED' || failure === 'AUTHENTICATION_ERROR') {
      return { action: 'stop', reason: 'authorization is required; recovery cannot grant it' };
    }
    if (failure === 'SECURITY_OR_INJECTION_SUSPECTED') {
      return { action: 'stop', reason: 'untrusted content must not drive the next action' };
    }

    for (const strategy of strategiesFor(failure)) {
      const fingerprint = strategyFingerprint(strategy, context);
      if (this.tried.has(fingerprint)) continue;
      this.tried.add(fingerprint);
      this.usage.attempts += 1;
      this.history.push({ failure, fingerprint, strategy: strategy.kind, at: this.now() });
      return { action: 'recover', strategy, fingerprint, remaining: this.remaining() };
    }

    return { action: 'stop', reason: `every ${failure} strategy has already been attempted` };
  }

  /** Charge work against the shared budget. */
  public charge(usage: Partial<Pick<BudgetUsage, 'llmCalls' | 'toolCalls' | 'elapsedMs'>>): void {
    this.usage.llmCalls += usage.llmCalls ?? 0;
    this.usage.toolCalls += usage.toolCalls ?? 0;
    this.usage.elapsedMs += usage.elapsedMs ?? 0;
  }

  /**
   * A child controller inherits the root's *remaining* allowance, divided. It
   * cannot spend what the root has already spent.
   */
  public childBudget(share = 0.5): RecoveryBudget {
    const left = {
      maxAttempts: Math.max(0, this.budget.maxAttempts - this.usage.attempts),
      maxLlmCalls: Math.max(0, this.budget.maxLlmCalls - this.usage.llmCalls),
      maxToolCalls: Math.max(0, this.budget.maxToolCalls - this.usage.toolCalls),
      maxWallClockMs: Math.max(0, this.budget.maxWallClockMs - this.usage.elapsedMs),
    };
    const scale = Math.max(0, Math.min(1, share));
    return {
      maxDepth: Math.max(0, this.budget.maxDepth - 1),
      maxAttempts: Math.floor(left.maxAttempts * scale),
      maxLlmCalls: Math.floor(left.maxLlmCalls * scale),
      maxToolCalls: Math.floor(left.maxToolCalls * scale),
      maxWallClockMs: Math.floor(left.maxWallClockMs * scale),
    };
  }
}
