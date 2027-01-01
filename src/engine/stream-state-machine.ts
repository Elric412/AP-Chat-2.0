import type { MessageNode, ToolCall } from '../types/messages';

export type StreamExecutionPhase =
  | 'idle'
  | 'preparing'
  | 'connecting'
  | 'thinking'
  | 'awaiting_approval'
  | 'executing_tools'
  | 'streaming_text'
  | 'compacting'
  | 'finalizing'
  | 'completed'
  | 'error'
  | 'cancelled';

export const VALID_STREAM_PHASE_TRANSITIONS: Record<
  StreamExecutionPhase,
  readonly StreamExecutionPhase[]
> = {
  idle: ['preparing', 'connecting', 'error', 'cancelled'],
  preparing: ['connecting', 'error', 'cancelled'],
  connecting: [
    'thinking',
    'executing_tools',
    'awaiting_approval',
    'streaming_text',
    'finalizing',
    'completed',
    'error',
    'cancelled',
  ],
  thinking: [
    'awaiting_approval',
    'executing_tools',
    'streaming_text',
    'finalizing',
    'completed',
    'error',
    'cancelled',
  ],
  awaiting_approval: [
    'executing_tools',
    'streaming_text',
    'thinking',
    'finalizing',
    'completed',
    'error',
    'cancelled',
  ],
  executing_tools: [
    'thinking',
    'awaiting_approval',
    'executing_tools',
    'streaming_text',
    'finalizing',
    'completed',
    'error',
    'cancelled',
  ],
  streaming_text: [
    'thinking',
    'awaiting_approval',
    'executing_tools',
    'compacting',
    'finalizing',
    'completed',
    'error',
    'cancelled',
  ],
  compacting: [
    'streaming_text',
    'finalizing',
    'completed',
    'error',
    'cancelled',
  ],
  finalizing: ['completed', 'error', 'cancelled'],
  completed: ['preparing', 'connecting', 'idle'],
  error: ['preparing', 'connecting', 'idle'],
  cancelled: ['preparing', 'connecting', 'idle'],
};

export function canTransitionStreamPhase(
  from: StreamExecutionPhase,
  to: StreamExecutionPhase,
): boolean {
  if (from === to) return true;
  const allowed = VALID_STREAM_PHASE_TRANSITIONS[from];
  return allowed ? allowed.includes(to) : false;
}

export function isStreamActive(phase: StreamExecutionPhase): boolean {
  return (
    phase === 'preparing' ||
    phase === 'connecting' ||
    phase === 'thinking' ||
    phase === 'awaiting_approval' ||
    phase === 'executing_tools' ||
    phase === 'streaming_text' ||
    phase === 'compacting' ||
    phase === 'finalizing'
  );
}

export function isStreamTerminal(phase: StreamExecutionPhase): boolean {
  return phase === 'completed' || phase === 'error' || phase === 'cancelled';
}

export interface StreamDerivationContext {
  message?: MessageNode | null;
  isStreaming?: boolean;
  isPreparing?: boolean;
  isCompacting?: boolean;
  activeRunId?: string | null;
}

function hasActiveText(message: MessageNode): boolean {
  return message.content.some(
    (p) => p.type === 'text' && typeof p.text === 'string' && p.text.trim().length > 0,
  );
}

function hasThinkingActivity(message: MessageNode): boolean {
  if (typeof message.thinkingContent === 'string' && message.thinkingContent.trim().length > 0) {
    return true;
  }
  return Boolean(
    message.blocks?.some(
      (b) => b.type === 'think' && (b.status === 'running' || b.content?.trim()),
    ),
  );
}

function findInFlightTool(toolCalls?: ToolCall[]): ToolCall | undefined {
  if (!toolCalls || toolCalls.length === 0) return undefined;
  return toolCalls.find(
    (tc) =>
      tc.status === 'pending_approval' ||
      tc.status === 'approved' ||
      tc.status === 'executing' ||
      (tc.status as string) === 'running',
  );
}

export function deriveStreamExecutionPhase(
  ctx: StreamDerivationContext,
): StreamExecutionPhase {
  if (ctx.isCompacting) {
    return 'compacting';
  }

  if (ctx.isPreparing) {
    return 'preparing';
  }

  const { message, isStreaming } = ctx;
  if (!message) {
    return isStreaming ? 'connecting' : 'idle';
  }

  if (message.status === 'cancelled' || message.status === 'aborted') {
    return 'cancelled';
  }
  if (message.status === 'error') {
    return 'error';
  }
  if (message.status === 'complete' && !isStreaming) {
    return 'completed';
  }

  if (!isStreaming && message.status !== 'streaming') {
    return 'idle';
  }

  const inFlightTool = findInFlightTool(message.toolCalls);
  if (inFlightTool) {
    if (inFlightTool.status === 'pending_approval') {
      return 'awaiting_approval';
    }
    return 'executing_tools';
  }

  const hasText = hasActiveText(message);
  if (hasText) {
    return 'streaming_text';
  }

  if (hasThinkingActivity(message)) {
    return 'thinking';
  }

  return 'connecting';
}
