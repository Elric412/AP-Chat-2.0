/**
 * Agent harness adapter contract.
 *
 * A harness is the execution surface behind a turn: the built-in AP-Chat
 * runtime or an external coding CLI. Adapters normalize provider output into
 * one event shape and declare capabilities honestly; an adapter that cannot
 * run a feature says so in its descriptor instead of imitating it.
 */

export type HarnessProvider = 'native' | 'codex' | 'claude' | 'pi';

export interface HarnessCapabilities {
  /** Incremental text or structured events are delivered while the turn runs. */
  readonly streaming: boolean;
  /** Tool start/completion events are observable in the normalized stream. */
  readonly toolEvents: boolean;
  /** Interactive approvals can be requested and answered through the adapter. */
  readonly approvals: boolean;
  /** A paused or interrupted run can be resumed by run id. */
  readonly resume: boolean;
  /** Image inputs are accepted. */
  readonly images: boolean;
  /** Output can be constrained to a declared structured schema. */
  readonly structuredOutput: boolean;
  /** How usage is reported: complete, partial (some fields may be missing), or none. */
  readonly usageReporting: 'full' | 'partial' | 'none';
  /** A run can be cancelled through its AbortSignal or adapter.cancel. */
  readonly cancellation: boolean;
}

export interface HarnessAvailability {
  readonly available: boolean;
  /** Machine-readable reason when unavailable or degraded. */
  readonly reason: string | null;
  readonly executable: string | null;
}

export interface HarnessDescriptor {
  readonly id: string;
  readonly provider: HarnessProvider;
  readonly displayName: string;
  readonly transport: 'in-process' | 'cli';
  readonly version: string | null;
  readonly capabilities: HarnessCapabilities;
  readonly availability: HarnessAvailability;
}

export interface HarnessUsage {
  readonly inputTokens?: number | null;
  readonly outputTokens?: number | null;
  readonly cachedTokens?: number | null;
  readonly reasoningTokens?: number | null;
  readonly costUsd?: number | null;
}

export type NormalizedHarnessEvent =
  | { readonly type: 'turn.started'; readonly runId: string; readonly provider: HarnessProvider; readonly at: number }
  | { readonly type: 'text.delta'; readonly runId: string; readonly at: number; readonly text: string }
  | { readonly type: 'text.completed'; readonly runId: string; readonly at: number; readonly text: string }
  | {
      readonly type: 'tool.started';
      readonly runId: string;
      readonly at: number;
      readonly toolName: string;
      readonly callId: string | null;
      readonly inputSummary: string | null;
    }
  | {
      readonly type: 'tool.completed';
      readonly runId: string;
      readonly at: number;
      readonly toolName: string | null;
      readonly callId: string | null;
      readonly ok: boolean;
      readonly durationMs: number | null;
    }
  | {
      readonly type: 'usage';
      readonly runId: string;
      readonly at: number;
      readonly usage: HarnessUsage;
      readonly costSource: 'provider_reported' | 'unknown';
    }
  | {
      readonly type: 'error';
      readonly runId: string;
      readonly at: number;
      readonly code: string;
      readonly message: string;
      readonly retryable: boolean;
    }
  | {
      readonly type: 'turn.completed';
      readonly runId: string;
      readonly at: number;
      readonly outcome: 'completed' | 'cancelled' | 'failed';
      readonly finishReason: string | null;
    };

export interface HarnessRunRequest {
  readonly tenantId: string;
  readonly runId: string;
  readonly conversationId?: string;
  readonly turnId?: string;
  readonly prompt: string;
  readonly systemPrompt?: string;
  readonly cwd: string;
  readonly model?: string;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
  readonly signal?: AbortSignal;
  /**
   * Extra environment values for the child process (for example a provider key
   * resolved from a credential reference). Values are never copied into events.
   */
  readonly env?: Readonly<Record<string, string>>;
}

export interface HarnessAdapter {
  readonly id: string;
  readonly provider: HarnessProvider;
  describe(): Promise<HarnessDescriptor>;
  run(request: HarnessRunRequest): AsyncIterable<NormalizedHarnessEvent>;
  cancel(runId: string): void;
}

export class HarnessAdapterError extends Error {
  constructor(
    readonly code: 'unknown_adapter' | 'unavailable' | 'invalid_request',
    message: string,
  ) {
    super(message);
    this.name = 'HarnessAdapterError';
  }
}

export class HarnessRegistry {
  private readonly adapters = new Map<string, HarnessAdapter>();

  register(adapter: HarnessAdapter): void {
    if (this.adapters.has(adapter.id)) {
      throw new HarnessAdapterError('invalid_request', `Harness adapter "${adapter.id}" is already registered.`);
    }
    this.adapters.set(adapter.id, adapter);
  }

  get(id: string): HarnessAdapter | null {
    return this.adapters.get(id) ?? null;
  }

  require(id: string): HarnessAdapter {
    const adapter = this.adapters.get(id);
    if (!adapter) throw new HarnessAdapterError('unknown_adapter', `Unknown harness adapter "${id}".`);
    return adapter;
  }

  ids(): string[] {
    return [...this.adapters.keys()];
  }

  async list(): Promise<HarnessDescriptor[]> {
    return Promise.all([...this.adapters.values()].map((adapter) => adapter.describe()));
  }
}

export interface NativeHarnessPort {
  readonly version: string | null;
  capabilities(): Partial<HarnessCapabilities>;
  run(
    request: HarnessRunRequest,
    emit: (event: NormalizedHarnessEvent) => void,
  ): Promise<{ outcome?: 'completed' | 'failed' | 'cancelled'; finishReason?: string }>;
}
