import type { MessageNode, ToolCall } from '../../types/messages';
import type { OrbState } from './orb-types';
import type { OrbPhase } from './ThinkingOrbStatus';
import type { StreamExecutionPhase } from '../../engine/stream-state-machine';

export interface InferredOrbState {
  phase: OrbPhase;
  state: OrbState;
  label: string;
  verb: string;
  detail?: string;
}

/**
 * Maps a tool name to the most narrative orb animation state.
 */
export function toolToOrbState(toolName: string): { state: OrbState; phase: OrbPhase; label: string } {
  const n = toolName.toLowerCase();
  
  if (/search|browse|web|google|fetch|lookup|retrieve|query|tavily|grounding|scrape/.test(n)) {
    return { state: 'searching', phase: 'searching', label: 'Searching the web' };
  }
  if (/connect|network|agent|swarm|delegate|sync|peer|route|broadcast|mesh/.test(n)) {
    return { state: 'connecting', phase: 'connecting', label: 'Coordinating agents' };
  }
  if (/synthesize|merge|combine|weave|collate|compare|aggregate|summarize/.test(n)) {
    return { state: 'weaving', phase: 'weaving', label: 'Synthesizing data' };
  }
  if (/format|transform|schema|refactor|shape|build|artifact|code|execute_code|canvas|render/.test(n)) {
    return { state: 'shaping', phase: 'shaping', label: 'Structuring artifacts' };
  }
  if (/solve|calc|evaluate|verify|check|test|math|equation|logic|benchmark/.test(n)) {
    return { state: 'solving', phase: 'reasoning', label: 'Calculating & solving' };
  }
  if (/listen|audio|speech|record|mic|voice|transcribe|whisper/.test(n)) {
    return { state: 'listening', phase: 'listening', label: 'Processing audio' };
  }
  if (/compose|draft|generate|write|author|story|prose/.test(n)) {
    return { state: 'composing', phase: 'composing', label: 'Drafting text' };
  }
  
  return { state: 'working', phase: 'tool', label: `Running ${toolName}` };
}

/**
 * Intelligently determines the exact state the LLM is currently in
 * based on message content, reasoning tokens, tool calls, streaming status,
 * active mode (swarm / comparison), and structured output formatting.
 */
export function inferLLMOrbState(
  message?: MessageNode | null,
  isStreaming?: boolean,
  context?: {
    swarmMode?: boolean;
    comparisonMode?: boolean;
    streamPhase?: StreamExecutionPhase;
  }
): InferredOrbState {
  // If awaiting approval from the explicit state machine
  if (context?.streamPhase === 'awaiting_approval') {
    return {
      phase: 'tool',
      state: 'working',
      label: 'Needs Approval',
      verb: 'is awaiting your approval',
      detail: 'Tool execution requires confirmation',
    };
  }

  // If compacting context
  if (context?.streamPhase === 'compacting') {
    return {
      phase: 'weaving',
      state: 'weaving',
      label: 'Compacting Context',
      verb: 'is compacting context',
    };
  }

  // If no streaming is happening and message is complete/idle
  if (!isStreaming || !message || message.status === 'complete') {
    return {
      phase: 'breathing',
      state: 'breathing',
      label: 'Ready',
      verb: 'is ready',
    };
  }

  // 1. Swarm / multi-agent coordination active
  if (context?.swarmMode || message.metadata?.swarmRunId) {
    return {
      phase: 'connecting',
      state: 'connecting',
      label: 'Swarm Coordinating',
      verb: 'is coordinating agents',
      detail: 'Multi-agent orchestration in progress',
    };
  }

  // 2. Parallel model comparison mode
  if (context?.comparisonMode || message.comparisonId) {
    return {
      phase: 'weaving',
      state: 'weaving',
      label: 'Comparing Models',
      verb: 'is comparing outputs',
      detail: 'Parallel inference streams active',
    };
  }

  // 3. Active Tool Calls
  if (message.toolCalls && message.toolCalls.length > 0) {
    const activeTool = message.toolCalls.find(
      (t: ToolCall) =>
        t.status === 'executing' ||
        (t.status as string) === 'running' ||
        t.status === 'pending_approval' ||
        t.status === 'approved'
    ) || message.toolCalls[message.toolCalls.length - 1];

    if (activeTool && (activeTool.status !== 'completed' && activeTool.status !== 'failed' && activeTool.status !== 'denied')) {
      const toolMapping = toolToOrbState(activeTool.toolName);
      return {
        phase: toolMapping.phase,
        state: toolMapping.state,
        label: toolMapping.label,
        verb: `is ${toolMapping.label.toLowerCase()}`,
        detail: activeTool.toolName,
      };
    }
  }

  // 4. Web Search Grounding Citations
  if (message.webSearchResults && message.webSearchResults.length > 0) {
    const textPart = message.content.find((c) => c.type === 'text') as { text: string } | undefined;
    const textLength = textPart?.text?.length ?? 0;
    if (textLength < 80) {
      return {
        phase: 'searching',
        state: 'searching',
        label: 'Searching Web',
        verb: 'is searching the web',
        detail: `${message.webSearchResults.length} citation${message.webSearchResults.length > 1 ? 's' : ''}`,
      };
    }
  }

  // 5. Extended Thinking / Chain-of-Thought Reasoning
  const textContent = message.content
    .filter((p) => p.type === 'text')
    .map((p) => (p as { type: 'text'; text: string }).text)
    .join('\n');

  if (message.thinkingContent && (!textContent || textContent.length === 0)) {
    return {
      phase: 'reasoning',
      state: 'solving',
      label: 'Reasoning',
      verb: 'is reasoning',
      detail: 'Chain-of-thought deduction',
    };
  }

  // 6. Structured Code & Artifact Generation
  // Detect if an unclosed code block or structured JSON/schema is being typed
  const codeBlockMatches = textContent.match(/```/g);
  const isInCodeBlock = codeBlockMatches ? codeBlockMatches.length % 2 === 1 : false;
  if (isInCodeBlock || message.artifactRefs.length > 0) {
    return {
      phase: 'shaping',
      state: 'shaping',
      label: 'Structuring Code',
      verb: 'is generating code & artifacts',
    };
  }

  // 7. Active Text Streaming / Composing
  if (textContent.length > 0) {
    return {
      phase: 'composing',
      state: 'composing',
      label: 'Composing Response',
      verb: 'is composing',
    };
  }

  // 8. Initial Latency / Waiting for First Token
  return {
    phase: 'waiting',
    state: 'working',
    label: 'Thinking',
    verb: 'is thinking',
  };
}
