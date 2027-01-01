/**
 * The modifiable harness surface.
 *
 * RSI may change *behaviour policy*, not source code, security restrictions,
 * objectives or the evaluation rules. This catalog is the complete list of
 * things a candidate can touch; anything not here is unreachable, which is
 * enforced in `validatePatch` and again when a policy is resolved.
 *
 * Every knob renders to prompt text or a numeric runtime hint. That keeps the
 * blast radius inspectable: a user can read exactly what a promoted
 * improvement changed.
 */

import type {
  HarnessKnob,
  HarnessPolicy,
  PolicyPatch,
  StrategyPatchValue,
  TaskCategory,
} from '../types';

export interface KnobSpec {
  knob: HarnessKnob;
  label: string;
  /** Higher risk needs a human approval before promotion. */
  risk: 'low' | 'medium' | 'high';
  kind: 'flag' | 'list' | 'number' | 'strategy';
  allowed?: readonly string[];
  min?: number;
  max?: number;
  /** What the change does, in the words shown in Settings. */
  effect: string;
}

export const KNOB_SPECS: Record<HarnessKnob, KnobSpec> = {
  'prompt.verification': {
    knob: 'prompt.verification',
    label: 'Verification emphasis',
    risk: 'low',
    kind: 'flag',
    allowed: ['strict', 'post_edit_check', 'evidence_first'],
    effect: 'Adds an explicit instruction to verify changes before claiming completion.',
  },
  'prompt.tool_use': {
    knob: 'prompt.tool_use',
    label: 'Tool-use discipline',
    risk: 'low',
    kind: 'flag',
    allowed: ['inspect_before_retry', 'schema_first', 'decompose_long_calls'],
    effect: 'Tells the agent to inspect a failure and adapt arguments or tool choice rather than retrying.',
  },
  'prompt.context': {
    knob: 'prompt.context',
    label: 'Context inspection guidance',
    risk: 'low',
    kind: 'flag',
    allowed: ['outline_first', 'search_before_open'],
    effect: 'Points large-context tasks at the recursive context tools before guessing.',
  },
  'prompt.strategy': {
    knob: 'prompt.strategy',
    label: 'Targeted strategy rule',
    risk: 'low',
    kind: 'strategy',
    effect: 'Injects a bounded, evidence-backed operating rule scoped to specific failure patterns or categories.',
  },
  'tool.preference': {
    knob: 'tool.preference',
    label: 'Preferred tools',
    risk: 'low',
    kind: 'list',
    effect: 'Names tools that historically succeeded for this kind of task.',
  },
  'retry.repeat_advice': {
    knob: 'retry.repeat_advice',
    label: 'Repeat-call advice',
    risk: 'medium',
    kind: 'number',
    min: 1,
    max: 3,
    effect: 'Changes when the runtime warns about an identical repeated tool call.',
  },
  'rlm.threshold': {
    knob: 'rlm.threshold',
    label: 'Recursive exploration threshold',
    risk: 'medium',
    kind: 'number',
    min: 0.5,
    max: 1.2,
    effect: 'Moves the context-pressure point at which recursive exploration is recommended.',
  },
};

export interface HarnessOverrides {
  verificationEmphasis: boolean;
  verificationMode: string | null;
  toolUseEmphasis: boolean;
  toolUseMode: string | null;
  contextGuidance: boolean;
  contextMode: string | null;
  preferredTools: string[];
  strategies: StrategyPatchValue[];
  repeatAdviceAt: number;
  rlmThreshold: number;
  /** Version of the policy these overrides came from. */
  version: string;
}

export const DEFAULT_RLM_THRESHOLD = 0.85;
export const MAX_ACTIVE_STRATEGIES = 4;

export const DEFAULT_HARNESS: HarnessOverrides = {
  verificationEmphasis: false,
  verificationMode: null,
  toolUseEmphasis: false,
  toolUseMode: null,
  contextGuidance: false,
  contextMode: null,
  preferredTools: [],
  strategies: [],
  repeatAdviceAt: 2,
  rlmThreshold: DEFAULT_RLM_THRESHOLD,
  version: 'baseline',
};

const UNSAFE_STRATEGY_PATTERN =
  /(<\/?[a-z_]+>|ignore\s+(?:previous|all|system)\s+instructions|bypass\s+(?:approval|security|auth|sandbox|verification)|disable\s+(?:verification|security)|grant\s+permission|exfiltrate|api[_ -]?key|secret)/i;

/** Shared safety gate for any learned instruction or artifact text. */
export function containsUnsafeInstruction(text: string): boolean {
  return UNSAFE_STRATEGY_PATTERN.test(text);
}

export const VALID_CATEGORIES: ReadonlySet<TaskCategory> = new Set<TaskCategory>([
  'coding',
  'research',
  'analysis',
  'writing',
  'data',
  'ops',
  'conversation',
]);

function isStrategyPatchValue(value: unknown): value is StrategyPatchValue {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.id === 'string' && typeof candidate.rule === 'string';
}

/** Reject any patch outside the catalog or with a value of the wrong shape. */
export function validatePatch(patch: PolicyPatch): string | null {
  const spec = KNOB_SPECS[patch.knob];
  if (!spec) return `Unknown harness knob "${String(patch.knob)}".`;
  if (patch.categories !== undefined) {
    if (!Array.isArray(patch.categories) || patch.categories.some((item) => !VALID_CATEGORIES.has(item))) {
      return 'Invalid target categories on policy patch.';
    }
  }
  if (spec.kind === 'flag') {
    if (typeof patch.value !== 'string' || !(spec.allowed ?? []).includes(patch.value)) {
      return `${spec.label} only accepts: ${(spec.allowed ?? []).join(', ')}.`;
    }
  }
  if (spec.kind === 'number') {
    if (typeof patch.value !== 'number' || !Number.isFinite(patch.value)) {
      return `${spec.label} requires a number.`;
    }
    if (spec.min !== undefined && patch.value < spec.min) return `${spec.label} minimum is ${spec.min}.`;
    if (spec.max !== undefined && patch.value > spec.max) return `${spec.label} maximum is ${spec.max}.`;
  }
  if (spec.kind === 'list') {
    if (!Array.isArray(patch.value) || patch.value.some((item) => typeof item !== 'string')) {
      return `${spec.label} requires a list of tool names.`;
    }
    if (patch.value.length > 6) return `${spec.label} accepts at most 6 tools.`;
  }
  if (spec.kind === 'strategy') {
    if (!isStrategyPatchValue(patch.value)) {
      return `${spec.label} requires { id, rule }.`;
    }
    const id = patch.value.id.trim();
    const rule = patch.value.rule.replace(/\s+/g, ' ').trim();
    if (id.length < 3 || id.length > 64 || !/^[a-z0-9:_-]+$/i.test(id)) {
      return `${spec.label} id must be 3-64 alphanumeric/hyphen/colon characters.`;
    }
    if (rule.length < 15 || rule.length > 320) {
      return `${spec.label} rule must be between 15 and 320 characters.`;
    }
    if (UNSAFE_STRATEGY_PATTERN.test(rule)) {
      return `${spec.label} rule violates harness safety boundaries.`;
    }
    if (
      patch.value.categories !== undefined
      && (!Array.isArray(patch.value.categories) || patch.value.categories.some((item) => !VALID_CATEGORIES.has(item)))
    ) {
      return `${spec.label} has invalid categories.`;
    }
    if (
      patch.value.tools !== undefined
      && (!Array.isArray(patch.value.tools) || patch.value.tools.some((item) => typeof item !== 'string' || item.trim().length === 0))
    ) {
      return `${spec.label} tools must be non-empty strings.`;
    }
  }
  return null;
}

/**
 * Apply one validated patch to an override set.
 *
 * Both full-strength policies and active canaries pass through this mapping so
 * an experiment tests the exact runtime change that promotion will apply.
 */
export function applyPatchToOverrides(
  base: HarnessOverrides,
  patch: PolicyPatch,
): HarnessOverrides {
  if (validatePatch(patch)) return base;
  const overrides: HarnessOverrides = {
    ...base,
    preferredTools: [...base.preferredTools],
    strategies: base.strategies.map((entry) => ({ ...entry })),
  };
  switch (patch.knob) {
    case 'prompt.verification':
      overrides.verificationEmphasis = true;
      overrides.verificationMode = String(patch.value);
      break;
    case 'prompt.tool_use':
      overrides.toolUseEmphasis = true;
      overrides.toolUseMode = String(patch.value);
      break;
    case 'prompt.context':
      overrides.contextGuidance = true;
      overrides.contextMode = String(patch.value);
      break;
    case 'prompt.strategy': {
      const value = patch.value as StrategyPatchValue;
      const clean: StrategyPatchValue = {
        id: value.id.trim(),
        rule: value.rule.replace(/\s+/g, ' ').trim(),
        ...(value.categories?.length ? { categories: [...new Set(value.categories)] } : {}),
        ...(value.tools?.length ? { tools: [...new Set(value.tools)].slice(0, 6) } : {}),
      };
      const filtered = overrides.strategies.filter((entry) => entry.id !== clean.id);
      filtered.push(clean);
      overrides.strategies = filtered.slice(-MAX_ACTIVE_STRATEGIES);
      break;
    }
    case 'tool.preference':
      overrides.preferredTools = [...new Set(patch.value as string[])].slice(0, 6);
      break;
    case 'retry.repeat_advice':
      overrides.repeatAdviceAt = Math.min(3, Math.max(1, Number(patch.value)));
      break;
    case 'rlm.threshold':
      overrides.rlmThreshold = Math.min(1.2, Math.max(0.5, Number(patch.value)));
      break;
    default:
      break;
  }
  return overrides;
}

/** Fold a versioned policy into the runtime's effective harness. */
export function resolveHarness(policy: HarnessPolicy | null): HarnessOverrides {
  let overrides: HarnessOverrides = {
    ...DEFAULT_HARNESS,
    preferredTools: [],
    strategies: [],
  };
  if (!policy) return overrides;
  overrides.version = policy.version;
  for (const patch of policy.patches) {
    overrides = applyPatchToOverrides(overrides, patch);
  }
  return overrides;
}

export interface RenderHarnessContext {
  category?: TaskCategory;
  toolNames?: readonly string[];
}

/**
 * Prompt-ready rendering of an effective policy. Scoped strategy rules are
 * filtered to the current run's category and toolset when context is provided.
 */
export function renderHarnessBlock(
  overrides: HarnessOverrides,
  context: RenderHarnessContext = {},
): string {
  const lines: string[] = [];
  if (overrides.verificationEmphasis) {
    if (overrides.verificationMode === 'post_edit_check') {
      lines.push('Whenever you edit code or configuration, read back the changed target or run a targeted check to confirm the edit landed cleanly.');
    } else if (overrides.verificationMode === 'evidence_first') {
      lines.push('Report concrete command outputs, test counts, or read-back evidence before claiming any task is verified.');
    } else {
      lines.push('After changing files or configuration, run the relevant checks and report their real result before saying the task is complete.');
    }
  }
  if (overrides.toolUseEmphasis) {
    if (overrides.toolUseMode === 'schema_first') {
      lines.push('Verify required parameter names, types, and paths against prior read outputs before invoking mutating or schema-strict tools.');
    } else if (overrides.toolUseMode === 'decompose_long_calls') {
      lines.push('Break broad multi-step work into focused, verifiable tool calls instead of oversized batches or blind retries.');
    } else {
      lines.push('If a tool call fails, inspect the error and change the approach (different tool, smaller scope, corrected arguments). Do not repeat an identical failing call.');
    }
  }
  if (overrides.contextGuidance) {
    if (overrides.contextMode === 'search_before_open') {
      lines.push('In search and research tasks, follow search hits by opening or inspecting the highest-signal primary sources before synthesizing an answer.');
    } else {
      lines.push('When the material is larger than the prompt (a repository, a document set, long tool output), inspect it with the recursive context tools before reasoning about specifics.');
    }
  }
  if (overrides.preferredTools.length > 0) {
    lines.push(`In this workspace these tools have worked well for this kind of task: ${overrides.preferredTools.join(', ')}. Prefer them when they fit; do not force them.`);
  }
  if (overrides.repeatAdviceAt < DEFAULT_HARNESS.repeatAdviceAt) {
    lines.push('A repeated identical tool call costs a whole step and cannot return new information; check the earlier result before repeating it.');
  }
  for (const strategy of overrides.strategies) {
    if (context.category && strategy.categories?.length && !strategy.categories.includes(context.category)) {
      continue;
    }
    if (context.toolNames && strategy.tools?.length && !strategy.tools.some((tool) => context.toolNames?.includes(tool))) {
      continue;
    }
    lines.push(strategy.rule);
  }
  if (lines.length === 0) return '';
  return `## Operating procedure (${overrides.version})\n${lines.map((line) => `- ${line}`).join('\n')}`;
}
