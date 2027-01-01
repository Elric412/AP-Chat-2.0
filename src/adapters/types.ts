/**
 * Provider Adapter Interface
 * 
 * Each provider adapter normalizes its streaming API into a common
 * AsyncGenerator<NormalizedStreamEvent> interface. Adapters are leaf
 * modules — no cross-adapter imports.
 */

import type { ProviderId } from '../types/models';
import type { NormalizedStreamEvent } from '../types/adapters';
import type { InferenceParameters } from '../types/parameters';
import type { ContentPart } from '../types/messages';

export interface StreamRequest {
  model: string;
  messages: StreamMessage[];
  parameters: InferenceParameters;
  signal?: AbortSignal;
  /** Processed attachments for the current user message (multimodal) */
  attachments?: import('../engine/attachment-processor').ProcessedAttachment[];
  /** Whether to enable web search / grounding for this request */
  webSearchEnabled?: boolean;
  /**
   * Provider-ready tool schemas for native function calling. Already
   * serialized into the provider's wire format (OpenAI `tools`, Anthropic
   * `tools`, Gemini `tools: [{functionDeclarations}]`). Adapters merge these
   * into the request body; when present the model can emit STRUCTURED tool
   * calls instead of inventing a text protocol.
   */
  tools?: Array<Record<string, unknown>>;
  /** OpenAI-style tool choice ('auto' | 'none'). Defaults to 'auto' when tools are present. */
  toolChoice?: 'auto' | 'none';
}

export interface StreamMessage {
  role: 'user' | 'assistant' | 'system' | 'tool';
  content: ContentPart[];
  toolCallId?: string;
  toolName?: string;
  /**
   * For assistant messages that made tool calls: the raw calls in
   * provider-normalized form, so adapters can rebuild the exact
   * assistant→tool transcript native function calling requires.
   */
  toolCalls?: Array<{ id: string; name: string; arguments: string; thoughtSignature?: string }>;
  /**
   * Opaque provider content for this assistant turn (Anthropic thinking and
   * its signature). Replayed verbatim; never rendered.
   */
  providerBlocks?: import('../types/adapters').ProviderBlock[];
}

export interface ProviderAdapter {
  readonly providerId: ProviderId;
  stream(apiKey: string, request: StreamRequest): AsyncGenerator<NormalizedStreamEvent, void, undefined>;
  validateKey(apiKey: string): Promise<boolean>;
}
