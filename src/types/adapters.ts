import type { ProviderId } from './models';
import type { ToolCall } from './messages';

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  cachedTokens: number;
  totalTokens: number;
}

export interface TopLogprob {
  token: string;
  logprob: number;
  bytes?: number[] | null;
}

export interface TokenLogprob {
  token: string;
  logprob: number;
  topLogprobs?: TopLogprob[];
}

/**
 * Provider-native content that must be replayed verbatim.
 *
 * Anthropic rejects a continued tool loop whose thinking block is missing, and
 * the block is opaque: it is stored and sent back exactly as received, never
 * parsed, edited or rendered.
 */
export interface ProviderBlock {
  provider: ProviderId;
  kind: 'thinking' | 'signature' | 'reasoning';
  payload: unknown;
  opaque: boolean;
}

export type StreamEventType =
  | 'message_start'
  | 'provider_block'
  | 'tool_call_delta'
  | 'delta_text'
  | 'delta_thinking'
  | 'tool_call'
  | 'citation'
  | 'usage'
  | 'message_end'
  | 'error';

/**
 * Why the provider stopped generating, normalized across providers.
 * `length` means the reply was cut off by the output limit — the UI must
 * surface that instead of presenting a truncated answer as complete.
 */
export type FinishReason = 'stop' | 'length' | 'tool_calls' | 'content_filter' | 'pause' | 'unknown';

export interface NormalizedStreamEvent {
  type: StreamEventType;
  content?: string;
  /**
   * On `tool_call`, the assembled call. On `tool_call_delta`, a fragment:
   * `argumentsDelta` is the new raw JSON slice and `index` identifies the call
   * when the provider has not sent an id yet. A fragment is never executed.
   */
  toolCall?: Partial<ToolCall> & { argumentsDelta?: string; index?: number };
  citation?: { url: string; title: string; snippet: string; source: string; fetchedAt: number };
  usage?: TokenUsage;
  logprob?: TokenLogprob;
  /** Provider-native block to replay on the assistant turn. */
  providerBlock?: ProviderBlock;
  /** Set on `message_end` when the provider reported a stop reason. */
  finishReason?: FinishReason;
  error?: ClassifiedError;
}

export type ClassifiedErrorType =
  | 'auth'
  | 'rate_limit'
  | 'quota'
  | 'context_overflow'
  | 'content_policy'
  | 'network'
  | 'server'
  | 'malformed_request'
  | 'unsupported_capability'
  | 'provider_outage'
  | 'unknown';

export interface ClassifiedError {
  type: ClassifiedErrorType;
  message: string;
  retryable: boolean;
  retryAfterMs?: number;
  httpStatus?: number;
  providerId: ProviderId;
  raw?: unknown;
  /** Actionable provider failure category (free-tier limit, upstream capacity, ...). */
  failureKind?: import('./swarm/reliability').ProviderFailureKind;
  retryDomain?: 'account' | 'free_tier' | 'upstream' | 'model' | 'request' | 'none';
  providerCode?: string;
  retryDeadline?: number;
}
