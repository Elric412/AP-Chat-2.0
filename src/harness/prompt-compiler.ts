/**
 * Provider-aware prompt compiler.
 *
 * Builds a typed Prompt IR from canonical components, budgets it, then
 * renders it per provider profile. Stable content renders byte-identically
 * for identical inputs; volatile content never enters the stable prefix.
 */

import { stableStringify } from '../execution/graph';
import { contentRevision } from '../tools/file-ops';
import type { ModelEntry } from '../types/models';
import { findModel } from '../constants/model-registry';
import { HarnessError, estimateTokens } from './types';

export type PromptCategory =
  | 'platform_policy'
  | 'harness_policy'
  | 'user_preference'
  | 'instruction'
  | 'mode_profile'
  | 'tool_guidance'
  | 'skill'
  | 'memory'
  | 'environment'
  | 'history'
  | 'runtime_fact'
  | 'untrusted_observation'
  | 'attachment'
  | 'recovery';

export type TrustClass = 'trusted' | 'untrusted_project' | 'untrusted_external';
export type StabilityClass = 'stable' | 'volatile';

export interface PromptComponent {
  readonly id: string;
  readonly category: PromptCategory;
  readonly content: string;
  readonly provenance: string;
  readonly trust: TrustClass;
  readonly stability: StabilityClass;
  readonly priority: number;
  readonly tokens: number;
  /** A mandatory component may not be dropped to make room for another. */
  readonly mandatory?: boolean;
}

export interface PromptProfiles {
  readonly contextWindow: number;
  readonly maxOutputTokens: number;
  readonly nativeTools: boolean;
  readonly textTools: boolean;
  readonly structuredOutput: boolean;
  readonly reasoningBlocks: boolean;
  readonly cacheMode: 'explicit' | 'implicit' | 'none';
  readonly systemRole: 'system' | 'developer' | 'user_prefix';
  readonly charsPerToken: number;
}

export function providerProfile(modelId: string): PromptProfiles {
  const model: ModelEntry | undefined = findModel(modelId);
  const provider = model?.providerId ?? 'openai-compat';
  const contextWindow = model?.contextWindow ?? 128000;
  const maxOutputTokens = model?.maxOutputTokens ?? 4096;
  const supportsCaching = model?.capabilities.supportsCaching === true;
  if (provider === 'anthropic') {
    return {
      contextWindow, maxOutputTokens, nativeTools: true, textTools: false,
      structuredOutput: model?.capabilities.supportsStructuredOutput === true,
      reasoningBlocks: true, cacheMode: supportsCaching ? 'explicit' : 'none',
      systemRole: 'system', charsPerToken: 4,
    };
  }
  if (provider === 'google') {
    return {
      contextWindow, maxOutputTokens, nativeTools: true, textTools: false,
      structuredOutput: model?.capabilities.supportsStructuredOutput === true,
      reasoningBlocks: false, cacheMode: 'none', systemRole: 'system', charsPerToken: 4,
    };
  }
  return {
    contextWindow, maxOutputTokens, nativeTools: true, textTools: true,
    structuredOutput: model?.capabilities.supportsStructuredOutput === true,
    reasoningBlocks: false, cacheMode: supportsCaching ? 'implicit' : 'none',
    // The adapters deliver one merged leading `system` message (see
    // src/adapters/system-instructions.ts); developer-role instructions are
    // not assumed for Chat Completions or compatible servers.
    systemRole: 'system', charsPerToken: 4,
  };
}

export interface CompileInput {
  readonly components: readonly PromptComponent[];
  readonly modelId: string;
  readonly reservedOutputTokens?: number;
  readonly toolSchemaTokens?: number;
  readonly charsPerToken?: number;
}

export interface CompiledPrompt {
  readonly manifestId: string;
  readonly stablePrefix: string;
  readonly stableHash: string;
  readonly volatileBlock: string;
  readonly included: readonly PromptComponent[];
  readonly omitted: readonly { readonly id: string; readonly reason: string }[];
  readonly totalTokens: number;
  readonly budgetTokens: number;
  /** Schema tokens already subtracted from the budget. */
  readonly toolSchemaTokens: number;
  readonly reservedOutputTokens: number;
  readonly profile: PromptProfiles;
}

export function componentTokens(content: string, charsPerToken = 4): number {
  return estimateTokens(content, charsPerToken);
}

export function makeComponent(
  id: string,
  category: PromptCategory,
  content: string,
  trust: TrustClass,
  stability: StabilityClass,
  priority: number,
  provenance: string,
  charsPerToken = 4,
  mandatory = false,
): PromptComponent {
  const component: PromptComponent = {
    id,
    category,
    content,
    provenance,
    trust,
    stability,
    priority,
    tokens: estimateTokens(content, charsPerToken),
  };
  return mandatory ? { ...component, mandatory: true } : component;
}

const SECRET_PATTERNS: readonly RegExp[] = [
  /sk-[A-Za-z0-9_-]{16,}/g,
  /ghp_[A-Za-z0-9]{20,}/g,
  /AKIA[0-9A-Z]{16}/g,
  /xox[baprs]-[A-Za-z0-9-]{10,}/g,
];

export function redactSecrets(text: string): string {
  let out = text;
  for (const pattern of SECRET_PATTERNS) out = out.replace(pattern, '[redacted credential]');
  return out;
}

export function compilePrompt(input: CompileInput): CompiledPrompt {
  const profile = providerProfile(input.modelId);
  const charsPerToken = input.charsPerToken ?? profile.charsPerToken;
  const reserved = input.reservedOutputTokens ?? Math.min(profile.maxOutputTokens, 8192);
  const toolSchemaTokens = Math.max(0, Math.floor(input.toolSchemaTokens ?? 0));
  const budget = Math.max(1024, profile.contextWindow - reserved - toolSchemaTokens);
  const sorted = [...input.components].sort((a, b) =>
    b.priority - a.priority || a.id.localeCompare(b.id));
  const included: PromptComponent[] = [];
  const omitted: { id: string; reason: string }[] = [];
  let total = 0;
  // Mandatory components are admitted first. If they alone exceed the budget,
  // the request is invalid and the caller must see a named failure instead of a
  // prompt that silently lost an instruction.
  const measured = sorted.map((component) => ({
    component,
    tokens: estimateTokens(component.content, charsPerToken),
  }));
  const mandatory = measured.filter((entry) => entry.component.mandatory === true);
  const mandatoryTokens = mandatory.reduce((sum, entry) => sum + entry.tokens, 0);
  if (mandatoryTokens > budget) {
    const names = mandatory.map((entry) => entry.component.id).join(', ');
    throw new HarnessError(
      'budget_exceeded',
      `Mandatory prompt components need ${mandatoryTokens} tokens but the budget is ${budget}. Required: ${names}.`,
      'Reduce or compress these sources, or choose a model with a larger context window.',
    );
  }
  for (const { component, tokens } of measured) {
    if (component.mandatory === true) {
      total += tokens;
      included.push({
        ...component,
        content: component.trust === 'trusted' ? component.content : redactSecrets(component.content),
        tokens,
      });
      continue;
    }
    if (total + tokens > budget) {
      omitted.push({ id: component.id, reason: 'over budget' });
      continue;
    }
    total += tokens;
    included.push({
      ...component,
      content: component.trust === 'trusted' ? component.content : redactSecrets(component.content),
      tokens,
    });
  }
  const stable = included.filter((c) => c.stability === 'stable').sort((a, b) => a.id.localeCompare(b.id));
  const volatile = included.filter((c) => c.stability === 'volatile').sort((a, b) => a.id.localeCompare(b.id));
  const stablePrefix = stable.map((c) => c.content).join('\n\n');
  const volatileBlock = volatile.map((c) => c.content).join('\n\n');
  const manifestId = contentRevision(stableStringify({
    stable: stable.map((c) => c.id),
    volatile: volatile.map((c) => c.id),
    total,
  }));
  return {
    manifestId,
    stablePrefix,
    stableHash: contentRevision(stablePrefix),
    volatileBlock,
    included,
    omitted,
    totalTokens: total,
    budgetTokens: budget,
    toolSchemaTokens,
    reservedOutputTokens: reserved,
    profile,
  };
}

export interface ValidateCompiledInput {
  readonly compiled: CompiledPrompt;
  readonly toolNames: readonly string[];
  /** Components the caller required; each must be present in the result. */
  readonly mandatoryIds?: readonly string[];
}

/**
 * Production validation. A compiled prompt that fails here must not be sent:
 * the checks cover budget, mandatory presence and unavailable tool references.
 */
export function validateCompiled(input: ValidateCompiledInput): void {
  const { compiled, toolNames } = input;
  if (compiled.totalTokens > compiled.budgetTokens) {
    throw new HarnessError('budget_exceeded', 'Compiled prompt exceeds its token budget.', 'Reduce tool schemas or drop low-priority components.');
  }
  const includedIds = new Set(compiled.included.map((component) => component.id));
  const missing = (input.mandatoryIds ?? []).filter((id) => !includedIds.has(id));
  if (missing.length > 0) {
    throw new HarnessError(
      'budget_exceeded',
      `Compiled prompt is missing mandatory component(s): ${missing.join(', ')}.`,
      'Make room for these components or report the budget conflict to the user.',
    );
  }
  const mentioned = new Set<string>();
  const blocks = [compiled.stablePrefix, compiled.volatileBlock];
  for (const block of blocks) {
    for (const line of block.split('\n')) {
      // Match tool references, not arbitrary prose that happens to contain the
      // word "tool". This project's tool names are snake_case identifiers, so
      // an unquoted reference must contain an underscore; a backtick-quoted
      // token is treated as a code/tool reference regardless of shape.
      // A backtick-quoted token is treated as a tool reference only when it
      // looks like one of this project's tool names (snake_case with an
      // underscore). Single English words such as "comparisons" or property
      // names such as "retryable" are prose, not tool references, and must
      // not be mistaken for unavailable tools.
      const backticked = /\btool\s+`([a-z][a-z0-9_]*_[a-z0-9_]*)`/gi;
      const unquoted = /\btool\s+([a-z][a-z0-9_]*_[a-z0-9_]*)\b/gi;
      for (const regex of [backticked, unquoted]) {
        let match: RegExpExecArray | null;
        while ((match = regex.exec(line)) !== null) {
          const name = match[1];
          if (name) mentioned.add(name);
        }
      }
    }
  }
  const known = new Set(toolNames ?? []);
  for (const name of mentioned) {
    if (!known.has(name)) {
      throw new HarnessError('invalid_input', `Prompt mentions unavailable tool ${name}.`, 'Remove the tool guidance or offer the tool.');
    }
  }
}
