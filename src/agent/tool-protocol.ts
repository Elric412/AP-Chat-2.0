/**
 * Pure provider/model tool-calling capability helpers.
 *
 * Kept free of runtime tool-executor, sandbox, and memory imports so UI and
 * chat entry paths can check tool support without pulling execution engines
 * into the initial bundle.
 */

import type { ModelCapabilities, ProviderId } from '../types/models';

/**
 * How a given model can call a tool.
 *
 * `native` — the provider wires real schemas and returns structured calls.
 * `text`   — the tolerant tagged-text protocol (Ollama and OpenRouter model
 *            templates, and any provider without a function-calling field).
 * `none`   — the model cannot call tools; a loop would only burn tokens, so
 *            Agent mode degrades to a plain turn instead.
 */
export type ToolProtocol = 'native' | 'text' | 'none';

export interface ToolProtocolSubject {
  providerId: ProviderId;
  capabilities?: Pick<ModelCapabilities, 'supportsToolUse' | 'supportsFunctionCalling'> | null;
}

/** Provider-facing capability check. Cohere has no native tool-calling adapter. */
const NATIVE_TOOL_PROVIDERS: ReadonlySet<ProviderId> = new Set<ProviderId>([
  'openai',
  'anthropic',
  'google',
  'mistral',
  'groq',
  'together',
  'openrouter',
  'opencode',
  'kimi',
  'ollama',
]);

export function supportsNativeToolCalling(provider: ProviderId): boolean {
  return NATIVE_TOOL_PROVIDERS.has(provider);
}

export function toolProtocolFor(subject: ToolProtocolSubject): ToolProtocol {
  const providerNative = supportsNativeToolCalling(subject.providerId);
  const caps = subject.capabilities ?? null;
  // An id the registry does not describe keeps the provider's default: the
  // registry cannot veto a custom model, and the provider still wires schemas.
  if (!caps) return providerNative ? 'native' : 'text';
  if (caps.supportsToolUse === false) return 'none';
  if (!providerNative) return 'text';
  return caps.supportsFunctionCalling === false ? 'text' : 'native';
}

/** Does this model support native function calling? */
export function supportsNativeToolsFor(subject: ToolProtocolSubject): boolean {
  return toolProtocolFor(subject) === 'native';
}

/** Does this provider support native function calling? (registry is authoritative) */
export function supportsNativeTools(provider: ProviderId): boolean {
  return supportsNativeToolCalling(provider);
}
