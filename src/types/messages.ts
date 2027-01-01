import type { ProviderId } from './models';
import type { InferenceParameters } from './parameters';
import type { ExecutionEvent } from '../lib/execution-events';

/** Discriminated union of content parts */
export type ContentPart =
  | { type: 'text'; text: string }
  | { type: 'image'; attachmentId: string; altText?: string; mimeType: string }
  | { type: 'audio'; attachmentId: string; mimeType: string; duration?: number }
  | { type: 'video'; attachmentId: string; mimeType: string; duration?: number }
  | { type: 'file'; attachmentId: string; fileName: string; mimeType: string }
  | { type: 'citation'; url: string; title: string; snippet: string; index: number };

export type MessageRole = 'user' | 'assistant' | 'system' | 'tool';
export type MessageStatus = 'pending' | 'streaming' | 'complete' | 'aborted' | 'cancelled' | 'error' | 'partial';

export type ErrorType =
  | 'auth'
  | 'rate_limit'
  | 'quota'
  | 'context_overflow'
  | 'content_policy'
  | 'network'
  | 'server'
  | 'malformed_request'
  | 'unsupported_capability'
  | 'unknown';

export interface MessageError {
  type: ErrorType;
  message: string;
  retryable: boolean;
  retryAfterMs?: number;
}

export interface ToolCall {
  id: string;
  toolName: string;
  arguments: Record<string, unknown>;
  /** Raw, unparsed argument payload from the provider (for repair/validation). */
  rawArguments?: string;
  /** Thought signature required by Gemini 2.5/3.x for tool calling multi-turn requests */
  thoughtSignature?: string;
  status: 'pending_approval' | 'approved' | 'denied' | 'executing' | 'completed' | 'failed';
}

export interface ToolResult {
  toolCallId: string;
  output: string | Record<string, unknown>;
  isError: boolean;
  artifact?: Record<string, unknown>;
  /** Structured citations produced by web_search, surfaced in the message UI. */
  searchResults?: WebSearchResult[];
  /** Identifies a research run so the UI can attach live state and its report. */
  research?: {
    runId: string;
    projectId: string;
    profile: 'normal' | 'deep';
    stage: string;
    complete?: boolean;
    gaps?: string[];
    objective?: string;
    summary?: string;
    findings?: Array<{
      claimId: string;
      statement: string;
      status: string;
      sources: Array<{ title: string; url: string; domain: string }>;
    }>;
    contradictions?: string[];
    unresolved?: string[];
    sources?: Array<{
      title: string;
      url: string;
      domain: string;
      category?: string;
      independence?: string;
      publishedAt?: string;
    }>;
    metrics?: {
      searches: number;
      sourcesOpened: number;
      investigations: number;
      claims: number;
      /** Independently verified on metricsVersion 2 dossiers; a legacy aggregate otherwise. */
      verifiedClaims: number;
      metricsVersion?: 2;
      supportedClaims?: number;
      independentlyVerifiedClaims?: number;
      contestedClaims?: number;
      unresolvedClaims?: number;
      refutedClaims?: number;
      staleClaims?: number;
      independentOrigins: number;
      contradictions: number;
      seconds: number;
    };
  };
}

export interface WebSearchResult {
  title: string;
  url: string;
  snippet: string;
  source: string;
  fetchedAt: number;
  selectedPassages?: string[];
}

/** Discriminated union for chronological interleaved stream elements matching screenshots */
export type StreamBlock =
  | {
      type: 'think';
      id: string;
      content: string;
      summary?: string;
      status?: 'running' | 'completed';
    }
  | {
      type: 'tool_call';
      id: string;
      toolName: string;
      title?: string;
      arguments?: Record<string, unknown> | string;
      rawArguments?: string;
      status: 'pending_approval' | 'approved' | 'denied' | 'executing' | 'completed' | 'failed';
      output?: string | Record<string, unknown>;
      error?: string;
    }
  | {
      type: 'context';
      id: string;
      label: string;
      source?: string;
    }
  | {
      type: 'text';
      id: string;
      text: string;
    };

export interface TokenCounts {
  input: number;
  output: number;
  thinking: number;
  cached: number;
}

export interface CostEstimate {
  inputCost: number;
  outputCost: number;
  thinkingCost: number;
  cachedDiscount: number;
  totalCost: number;
}

export interface MessageMetadata {
  editedFrom?: string;
  /** The provider stopped at the output limit; the visible reply is cut off. */
  truncated?: boolean;
  generationIndex?: number;
  pinned: boolean;
  bookmarked: boolean;
  /** When set, this assistant node was produced by an autonomous agent step. */
  agentStep?: number;
  /** When set, this message turn is backed by a swarm run; trace UI is shown inline. */
  swarmRunId?: string;
  /** True when this node holds the synthesized final answer of a swarm run. */
  swarmFinalAnswer?: boolean;
  /** Explicit user feedback persisted with the message for later evaluation. */
  feedback?: 'up' | 'down';
  /** Agent Mode task that produced this message (durable, inspectable). */
  agentTaskId?: string;
  agentTaskStatus?: string;
  /** Verification issues the answer must not paper over. */
  agentTaskIssues?: string[];
  /** Active backend durable run ID for reconnecting and resolving approvals. */
  activeRunId?: string;
  /** Provider-reported prompt-cache totals for this turn, when any were cached. */
  cache?: import('../lib/cache-metrics').CacheMetrics;
}

export interface MessageNode {
  id: string;
  conversationId: string;
  parentId: string | null;
  branchId: string;
  childIds: string[];
  activeChildIndex: number;
  role: MessageRole;
  content: ContentPart[];
  model: string | null;
  provider: ProviderId | null;
  parameters: InferenceParameters;
  tokenCounts: TokenCounts;
  costEstimate: CostEstimate;
  timestamp: number;
  latency: number | null;
  status: MessageStatus;
  error?: MessageError;
  toolCalls: ToolCall[];
  toolResults: ToolResult[];
  thinkingContent: string | null;
  /** Sequential chronological stream blocks for interleaved execution display */
  blocks?: StreamBlock[];
  attachmentIds: string[];
  webSearchResults: WebSearchResult[];
  artifactRefs: string[];
  /** Real, event-driven execution record rendered by the timeline/inspector. */
  executionEvents?: ExecutionEvent[];
  comparisonId: string | null;
  summaryRefs: string[];
  metadata: MessageMetadata;
  _clock: number;
  _deleted: boolean;
}
