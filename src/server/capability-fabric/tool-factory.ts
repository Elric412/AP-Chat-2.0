/**
 * Unified Tool Factory view over existing tool owners.
 *
 * Built-in contracts, composite recipes, workspace script tools, skill scripts,
 * MCP tools and generated tools keep their own storage and execution owners.
 * This module normalizes their contracts for discovery and provides the
 * root-cause classification used before any repair is proposed. It does not
 * execute tools and does not create a second registry.
 */

import { classifyFailure, type FailureClass } from '../../agent/recovery';
import type { CapabilityToolDescriptor } from '../../capability-fabric/types';

export type ToolApprovalPosture = 'none' | 'requires_approval' | 'destructive';

export interface UnifiedToolContract {
  readonly id: string;
  readonly name: string;
  readonly kind: CapabilityToolDescriptor['kind'];
  readonly version: string;
  readonly description: string;
  readonly inputSchema?: CapabilityToolDescriptor['inputSchema'];
  readonly outputSchema?: CapabilityToolDescriptor['inputSchema'];
  readonly runtime?: string;
  readonly dependencies: readonly string[];
  readonly capabilities: readonly string[];
  readonly approval: ToolApprovalPosture;
  readonly timeoutMs?: number;
  readonly idempotent: boolean;
  readonly retryable: boolean;
  readonly source?: string;
  readonly testStatus: 'untested' | 'tested' | 'failed' | 'unknown';
  readonly health: 'healthy' | 'degraded' | 'unavailable' | 'unknown';
  /** Discovery, authorization and runtime availability are deliberately separate. */
  readonly discovery: {
    readonly discovered: true;
    readonly authorized: boolean;
    readonly authorizationReason: string;
  };
  readonly availability: {
    readonly available: boolean;
    readonly reason: string;
  };
  readonly provenance: {
    readonly owner: 'tool-contract' | 'recipe-store' | 'workspace-script-tools' | 'skill-script' | 'mcp' | 'generated';
    readonly source?: string;
    readonly testStatus: UnifiedToolContract['testStatus'];
  };
}

export interface BuildToolCatalogOptions {
  readonly availableRuntimes?: readonly string[];
}

function ownerForKind(kind: CapabilityToolDescriptor['kind']): UnifiedToolContract['provenance']['owner'] {
  switch (kind) {
    case 'composite':
      return 'recipe-store';
    case 'workspace':
      return 'workspace-script-tools';
    case 'skill_script':
      return 'skill-script';
    case 'mcp':
      return 'mcp';
    case 'generated':
      return 'generated';
    default:
      return 'tool-contract';
  }
}

export function normalizeToolContract(
  descriptor: CapabilityToolDescriptor,
  options: BuildToolCatalogOptions = {},
): UnifiedToolContract {
  const kind = descriptor.kind;
  const runtime = descriptor.runtime;
  const runtimes = options.availableRuntimes;
  let availability: UnifiedToolContract['availability'];
  if (descriptor.health === 'unavailable') {
    availability = { available: false, reason: 'Owner reports the tool is disabled or unavailable.' };
  } else if (runtime && runtimes && !runtimes.some((entry) => entry === runtime || entry.startsWith(`${runtime}@`))) {
    availability = { available: false, reason: `Required runtime "${runtime}" was not detected on this host.` };
  } else if (runtime && !runtimes) {
    availability = { available: true, reason: `Runtime "${runtime}" was not checked in this catalog view.` };
  } else {
    availability = { available: true, reason: 'Owner reports the tool is enabled and its runtime is available.' };
  }

  const approval: ToolApprovalPosture =
    descriptor.approval === 'none' || descriptor.approval === undefined
      ? 'none'
      : descriptor.approval === 'destructive'
        ? 'destructive'
        : 'requires_approval';

  return {
    id: `${kind}:${descriptor.name}`,
    name: descriptor.name,
    kind,
    version: descriptor.version ?? '1',
    description: descriptor.description,
    ...(descriptor.inputSchema !== undefined ? { inputSchema: descriptor.inputSchema } : {}),
    ...(descriptor.outputSchema !== undefined ? { outputSchema: descriptor.outputSchema } : {}),
    ...(runtime !== undefined ? { runtime } : {}),
    dependencies: descriptor.dependencies ?? [],
    capabilities: descriptor.capabilities ?? [],
    approval,
    ...(descriptor.timeoutMs !== undefined ? { timeoutMs: descriptor.timeoutMs } : {}),
    idempotent: descriptor.idempotent === true,
    retryable: descriptor.idempotent === true && approval === 'none',
    ...(descriptor.source !== undefined ? { source: descriptor.source } : {}),
    testStatus: descriptor.testStatus ?? 'unknown',
    health: descriptor.health ?? 'unknown',
    discovery: {
      discovered: true,
      authorized:
        approval === 'none'
        || (approval === 'requires_approval'
          && descriptor.kind === 'workspace'
          && descriptor.health !== 'unavailable'),
      authorizationReason:
        approval === 'none'
          ? 'No approval gate is declared by the owner.'
          : approval === 'requires_approval' && descriptor.kind === 'workspace'
            ? 'Workspace process policy authorizes this tool when enabled; each invocation remains subject to workspace policy.'
            : 'Explicit approval is required before invoking this tool.',
    },
    availability,
    provenance: {
      owner: ownerForKind(kind),
      ...(descriptor.source !== undefined ? { source: descriptor.source } : {}),
      testStatus: descriptor.testStatus ?? 'unknown',
    },
  };
}

export function buildUnifiedToolCatalog(
  descriptors: readonly CapabilityToolDescriptor[],
  options: BuildToolCatalogOptions = {},
): UnifiedToolContract[] {
  return descriptors
    .map((descriptor) => normalizeToolContract(descriptor, options))
    .sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name));
}

function tokenize(value: string): string[] {
  return value
    .toLowerCase()
    .split(/[^a-z0-9_]+/)
    .filter((token) => token.length >= 2);
}

export interface ToolSearchResult {
  readonly tool: UnifiedToolContract;
  readonly score: number;
  readonly matchedTerms: readonly string[];
}

/**
 * Lexical, metadata-filtered discovery over the unified catalog. Returns a
 * bounded list without injecting the whole catalog into a model request.
 */
export function searchToolCatalog(
  catalog: readonly UnifiedToolContract[],
  query: string,
  options: {
    kinds?: readonly CapabilityToolDescriptor['kind'][];
    requireAvailable?: boolean;
    requireAuthorized?: boolean;
    limit?: number;
  } = {},
): ToolSearchResult[] {
  const terms = tokenize(query);
  const limit = Math.max(1, Math.min(50, options.limit ?? 12));
  const results: ToolSearchResult[] = [];
  for (const tool of catalog) {
    if (options.kinds && !options.kinds.includes(tool.kind)) continue;
    if (options.requireAvailable && !tool.availability.available) continue;
    if (options.requireAuthorized && !tool.discovery.authorized) continue;
    const haystack = [
      tool.name,
      tool.kind,
      tool.description,
      ...tool.capabilities,
      tool.runtime ?? '',
      tool.source ?? '',
    ].join(' ').toLowerCase();
    const name = tool.name.toLowerCase();
    const matched: string[] = [];
    let score = 0;
    for (const term of terms) {
      if (name === term) {
        score += 12;
        matched.push(term);
      } else if (name.includes(term)) {
        score += 7;
        matched.push(term);
      } else if (haystack.includes(term)) {
        score += 2;
        matched.push(term);
      }
    }
    if (terms.length > 0 && matched.length === 0) continue;
    if (tool.testStatus === 'tested') score += 1;
    if (tool.availability.available) score += 0.5;
    results.push({ tool, score, matchedTerms: [...new Set(matched)] });
  }
  return results
    .sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name))
    .slice(0, limit);
}

// ---------------------------------------------------------------------------
// Failure classification and repair gating
// ---------------------------------------------------------------------------

export type ToolFailureCategory =
  | 'implementation_defect'
  | 'argument_schema_defect'
  | 'environment_problem'
  | 'dependency_conflict'
  | 'external_service_failure'
  | 'auth_issue'
  | 'permission_denied'
  | 'resource_exhausted'
  | 'timeout'
  | 'invalid_input';

export type RepairOwner = 'implementation' | 'arguments' | 'environment' | 'external' | 'user';

export interface ToolFailureInput {
  readonly toolName: string;
  readonly toolKind: CapabilityToolDescriptor['kind'];
  readonly error?: string;
  readonly stderr?: string;
  readonly parseError?: string | null;
  readonly exitCode?: number | null;
  readonly timedOut?: boolean;
  readonly errorKind?: string;
  readonly validationStatus?: string;
  readonly httpStatus?: number;
  readonly attempts?: number;
}

export interface ToolFailureDiagnosis {
  readonly category: ToolFailureCategory;
  readonly failureClass: FailureClass;
  readonly repairOwner: RepairOwner;
  readonly evidence: readonly string[];
  readonly smallestAction: string;
  readonly retryable: boolean;
  readonly preservePriorVersion: boolean;
  readonly modifySource: boolean;
  readonly requiresTrace: boolean;
}

function categoryFor(
  failureClass: FailureClass,
  evidenceText: string,
  toolKind: CapabilityToolDescriptor['kind'],
): ToolFailureCategory {
  switch (failureClass) {
    case 'TOOL_IMPLEMENTATION_DEFECT':
      return 'implementation_defect';
    case 'EXECUTION_FAILURE':
      // A program run by a script/workflow tool failed; only surface-level
      // script tools can own a source repair. For builtins/external tools this
      // is the executed input failing, not AP-Chat-owned code.
      return toolKind === 'workspace' || toolKind === 'skill_script' || toolKind === 'generated'
        ? 'implementation_defect'
        : 'invalid_input';
    case 'OUTPUT_SCHEMA_DRIFT':
      return 'implementation_defect';
    case 'SCHEMA_ERROR':
    case 'MISSING_ARGUMENT':
    case 'SEMANTIC_ARGUMENT_ERROR':
    case 'WRONG_TOOL':
    case 'PROTOCOL_ERROR':
    case 'FORMAT_ERROR':
      return 'argument_schema_defect';
    case 'DEPENDENCY_ERROR':
    case 'CONFIGURATION_DRIFT':
    case 'CAPABILITY_MISSING':
      return /conflict|incompatible|version|requires-python|not satisfiable/i.test(evidenceText)
        ? 'dependency_conflict'
        : 'environment_problem';
    case 'NETWORK_TRANSIENT':
    case 'RATE_LIMIT':
    case 'UNKNOWN_EXTERNAL_OUTCOME':
      return 'external_service_failure';
    case 'AUTHENTICATION_ERROR':
      return 'auth_issue';
    case 'PERMISSION_DENIED':
    case 'SECURITY_OR_INJECTION_SUSPECTED':
      return 'permission_denied';
    case 'RESOURCE_LIMIT':
      return 'resource_exhausted';
    case 'TIMEOUT':
      return 'timeout';
    case 'PRECONDITION_MISSING':
    case 'MODEL_LIMITATION':
    case 'VERIFICATION_FAILURE':
    default:
      return 'invalid_input';
  }
}

const OWNER_BY_CATEGORY: Record<ToolFailureCategory, RepairOwner> = {
  implementation_defect: 'implementation',
  argument_schema_defect: 'arguments',
  environment_problem: 'environment',
  dependency_conflict: 'environment',
  external_service_failure: 'external',
  auth_issue: 'user',
  permission_denied: 'user',
  resource_exhausted: 'environment',
  timeout: 'environment',
  invalid_input: 'user',
};

const SMALLEST_ACTION: Record<ToolFailureCategory, string> = {
  implementation_defect:
    'Capture the execution trace, reproduce the failure, inspect source, apply the smallest correction, preserve the prior version, run existing and new tests, and promote only after all pass. Roll back if promotion fails.',
  argument_schema_defect:
    'Repair the call against the tool input schema and retry the same operation; do not modify implementation code.',
  environment_problem:
    'Resolve the missing runtime/dependency in an isolated environment capsule for this workflow, then re-run the failing tool in that capsule.',
  dependency_conflict:
    'Keep the existing lockfile, isolate a compatible environment for this workflow or select a compatible version set, and record the resolution before retrying.',
  external_service_failure:
    'Respect retry/idempotency policy, back off or switch provider; reconcile outcome before retrying any non-idempotent call.',
  auth_issue:
    'Request explicit authorization/credentials for the external service; never read or echo credential values.',
  permission_denied:
    'Request the minimum additional capability grant or choose a permitted alternative; never bypass isolation or policy.',
  resource_exhausted:
    'Use a smaller input or increase resource limits through an explicit policy change; do not silently retry.',
  timeout:
    'Inspect running processes, reduce scope/time or extend the timeout through policy; do not retry non-idempotent work blindly.',
  invalid_input:
    'Return the concrete validation or precondition failure to the caller/user without changing the tool.',
};

const RETRYABLE = new Set<ToolFailureCategory>(['external_service_failure', 'timeout']);

/**
 * Classify observed execution evidence before proposing any repair. The
 * classification reuses the existing bounded-recovery classifier so router,
 * agent loop and Tool Factory agree on failure causes.
 */
export function classifyToolFailure(input: ToolFailureInput): ToolFailureDiagnosis {
  const evidenceText = [input.error, input.stderr, input.parseError, input.errorKind, input.validationStatus]
    .filter((part): part is string => typeof part === 'string' && part.length > 0)
    .join('\n');
  const failureClass = classifyFailure({
    toolName: input.toolName,
    contractHash: 'tool-factory',
    effect: 'read_only',
    ...(evidenceText ? { error: evidenceText } : {}),
    ...(input.timedOut ? { timedOut: true } : {}),
    ...(input.httpStatus !== undefined ? { httpStatus: input.httpStatus } : {}),
    ...(input.validationStatus ? { validationStatus: input.validationStatus } : {}),
    ...(input.attempts !== undefined ? { attempts: input.attempts } : {}),
  });
  let category = categoryFor(failureClass, evidenceText, input.toolKind);
  if (input.timedOut || input.errorKind === 'timeout') category = 'timeout';
  if (input.parseError) category = 'implementation_defect';
  if (/timeout|timed out/i.test(input.errorKind ?? '')) category = 'timeout';
  if (/permission denied|policy_blocked|policy denied|not permitted/i.test(evidenceText)) category = 'permission_denied';
  if (/modulenotfounderror|no module named|cannot find module|command not found/i.test(evidenceText)) {
    category = 'environment_problem';
  }
  if (/version conflict|conflicting requirements|incompatible|requires-python/i.test(evidenceText)) {
    category = 'dependency_conflict';
  }

  const modifySource =
    category === 'implementation_defect'
    && (input.toolKind === 'workspace' || input.toolKind === 'skill_script' || input.toolKind === 'generated');
  const preservePriorVersion = modifySource;
  const evidence: string[] = [
    `failureClass=${failureClass}`,
    `toolKind=${input.toolKind}`,
    ...(input.exitCode !== undefined && input.exitCode !== null ? [`exitCode=${input.exitCode}`] : []),
    ...(input.parseError ? ['parseError=present'] : []),
    ...(evidenceText ? [`signal=${evidenceText.replace(/\s+/g, ' ').slice(0, 240)}`] : []),
  ];
  return {
    category,
    failureClass,
    repairOwner: OWNER_BY_CATEGORY[category],
    evidence,
    smallestAction: SMALLEST_ACTION[category],
    retryable: RETRYABLE.has(category) && input.attempts !== undefined ? input.attempts < 2 : RETRYABLE.has(category),
    preservePriorVersion,
    modifySource,
    requiresTrace: modifySource,
  };
}

// ---------------------------------------------------------------------------
// Workflow-to-tool promotion candidates
// ---------------------------------------------------------------------------

export interface WorkflowExecutionRecord {
  readonly signature: string;
  readonly verified: boolean;
  readonly succeeded: boolean;
  readonly durationMs: number;
  readonly taskClass: string;
}

export interface PromotionCandidate {
  readonly signature: string;
  readonly taskClass: string;
  readonly successes: number;
  readonly verifiedSuccesses: number;
  readonly medianDurationMs: number;
  readonly reason: string;
}

/**
 * Identify repeated, independently verified workflows that may deserve
 * promotion. Promotion is never automatic: this only returns candidates.
 */
export function detectPromotionCandidates(
  records: readonly WorkflowExecutionRecord[],
  options: { minSuccesses?: number; minVerified?: number } = {},
): PromotionCandidate[] {
  const minSuccesses = Math.max(2, options.minSuccesses ?? 3);
  const minVerified = Math.max(1, options.minVerified ?? 2);
  const groups = new Map<string, WorkflowExecutionRecord[]>();
  for (const record of records) {
    const list = groups.get(record.signature) ?? [];
    list.push(record);
    groups.set(record.signature, list);
  }
  const candidates: PromotionCandidate[] = [];
  for (const [signature, list] of groups) {
    const successes = list.filter((record) => record.succeeded);
    const verifiedSuccesses = successes.filter((record) => record.verified);
    if (successes.length < minSuccesses || verifiedSuccesses.length < minVerified) continue;
    const durations = successes.map((record) => record.durationMs).sort((a, b) => a - b);
    const median = durations[Math.floor(durations.length / 2)] ?? 0;
    candidates.push({
      signature,
      taskClass: successes[0]?.taskClass ?? 'unknown',
      successes: successes.length,
      verifiedSuccesses: verifiedSuccesses.length,
      medianDurationMs: median,
      reason: `${verifiedSuccesses.length}/${successes.length} independently verified successes for "${signature}" (median ${median} ms); candidate for composite/script/skill promotion, not promoted automatically.`,
    });
  }
  return candidates.sort((a, b) => b.verifiedSuccesses - a.verifiedSuccesses || a.signature.localeCompare(b.signature));
}
