/**
 * Swarm tool registry + text-protocol parser.
 *
 * Provider-agnostic: sub-agents emit tool calls as fenced ```tool blocks.
 * This module (a) publishes a compact level-1 index the agent reads, (b) parses
 * calls out of model output tolerantly, and (c) gates them by capability.
 *
 * Execution itself lives in `tool-runner.ts` (reuses the app's executeTool).
 */
import type {
  SwarmCapability,
  SwarmToolCall,
  SwarmToolInfo,
} from '../../types/swarm/tools';
import { uuidv7 } from '../../lib/uuid';
import { parseAndRepairJson } from '../../agent/json-repair';

export const TOOL_BLOCK_OPEN = '```tool';

/**
 * Level-1 tool catalog. Kept deliberately small and orthogonal
 * (per the tool-system blueprint: composable primitives, not an encyclopedia).
 */
export const SWARM_TOOLS: readonly SwarmToolInfo[] = [
  {
    name: 'web_search',
    purpose: 'Search the web for current, external, or factual information.',
    whenToUse: 'You lack a fact, need recent/live data, or must verify a claim.',
    argsHint: '{"query": string}',
    capability: 'web_search',
    effects: ['network'],
  },
  {
    name: 'source_research',
    purpose: 'Search and read X, Reddit, Hacker News and App Store discussions in one bounded pass.',
    whenToUse: 'The task needs what communities actually said, or a thread web search hides. Returns sources with URLs and per-platform failures.',
    argsHint: '{"query": string, "subreddit"?: string, "platforms"?: string[], "max_read"?: number}',
    capability: 'web_search',
    effects: ['network'],
  },
  {
    name: 'source_read',
    purpose: 'Read one X/Reddit/Hacker News/App Store thread with its replies and parent relationships.',
    whenToUse: 'A worker found a specific post or thread and needs its full content and discussion before quoting it.',
    argsHint: '{"url": string, "comments"?: number}',
    capability: 'web_search',
    effects: ['network'],
  },
  {
    name: 'run_code',
    purpose: 'Execute Python or JavaScript in an isolated sandbox and get real output.',
    whenToUse: 'Any computation, data analysis, plotting, or verification you would otherwise guess.',
    argsHint: '{"language": "python"|"javascript", "code": string}',
    capability: 'code',
    effects: ['process', 'write'],
  },
  {
    name: 'run_shell',
    purpose: 'Run one POSIX-ish shell command in the sandbox (ls, cat, grep, find, ...).',
    whenToUse: 'Quick filesystem inspection or manipulation between code runs.',
    argsHint: '{"command": string}',
    capability: 'code',
    effects: ['process', 'read'],
  },
  {
    name: 'view_file',
    purpose: 'Read a line-numbered window of a sandbox file (large-file safe).',
    whenToUse: 'The file may be long: page through it with offset/limit instead of reading everything at once.',
    argsHint: '{"path": string, "offset": number, "limit": number}',
    capability: 'files',
    effects: ['read'],
  },
  {
    name: 'read_file',
    purpose: 'Read a UTF-8 file from the sandbox filesystem.',
    whenToUse: 'You need the contents of a small file a prior step produced.',
    argsHint: '{"path": string}',
    capability: 'files',
    effects: ['read'],
  },
  {
    name: 'edit_file',
    purpose: 'Replace ONE unique occurrence in an existing file (surgical edit; target must match exactly once).',
    whenToUse: 'You need to change part of a file without rewriting it. View the file first and copy the target verbatim.',
    argsHint: '{"path": string, "target": string, "replacement": string}',
    capability: 'files',
    effects: ['write'],
  },
  {
    name: 'write_file',
    purpose: 'Create or overwrite a UTF-8 file in the sandbox filesystem.',
    whenToUse: 'You must persist an artifact for a later step or the user.',
    argsHint: '{"path": string, "content": string}',
    capability: 'files',
    effects: ['write'],
  },
  {
    name: 'list_files',
    purpose: 'List files currently present in the sandbox filesystem.',
    whenToUse: 'You need to discover what artifacts exist.',
    argsHint: '{}',
    capability: 'files',
    effects: ['read'],
  },
] as const;

const TOOL_BY_NAME = new Map(SWARM_TOOLS.map((t) => [t.name, t]));

export function getSwarmTool(name: string): SwarmToolInfo | undefined {
  return TOOL_BY_NAME.get(name);
}

/** Tools available given a capability grant. */
export function toolsForCapabilities(caps: ReadonlyArray<SwarmCapability>): SwarmToolInfo[] {
  const set = new Set(caps);
  return SWARM_TOOLS.filter((t) => set.has(t.capability));
}

/**
 * Render the level-1 index + protocol instructions into a system-prompt block.
 * Returns '' when no tools are granted (keeps the prompt tight for pure-reasoning
 * agents — a context-engineering win).
 */
export function renderToolInstructions(caps: ReadonlyArray<SwarmCapability>): string {
  const tools = toolsForCapabilities(caps);
  if (tools.length === 0) return '';

  const lines = tools.map(
    (t) => `- ${t.name} — ${t.purpose} Use when: ${t.whenToUse} Args: ${t.argsHint}`,
  );

  return [
    'You have TOOLS. When a tool would materially improve correctness, call it instead of guessing.',
    'To call a tool, emit EXACTLY one fenced block on its own line and then STOP your turn:',
    '',
    '```tool',
    '{"tool":"<name>","args":{ ... }}',
    '```',
    '',
    'Rules:',
    '- Emit at most ONE tool block per turn. After the block, stop — do not also write the final answer.',
    '- You will receive the tool result as an observation, then you may call another tool or answer.',
    '- Only call a tool that appears in the list below. Do not invent tools or arguments.',
    '- Prefer a cheap probe (one search, one small script) over a large speculative call.',
    '- When you have enough evidence, write the final answer with NO tool block.',
    '',
    'Available tools:',
    ...lines,
  ].join('\n');
}

/** Escape for building a RegExp from a literal fence marker. */
function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const FENCE_RE = new RegExp(
  '```[ \\t]*tool[ \\t]*\\r?\\n([\\s\\S]*?)```',
  'i',
);

/**
 * Parse the FIRST tool call out of model output. Tolerant of:
 *  - ```tool fenced blocks (preferred)
 *  - a bare top-level {"tool": "...", "args": {...}} object
 * Returns null when no valid call is present.
 *
 * Exported for unit testing.
 */
export function parseToolCall(text: string): SwarmToolCall | null {
  const fence = text.match(FENCE_RE);
  const candidates: string[] = [];
  if (fence) candidates.push(fence[1].trim());

  // Fallback: a bare JSON object that looks like a tool call.
  const trimmed = text.trim();
  if (candidates.length === 0 && trimmed.startsWith('{') && trimmed.includes('"tool"')) {
    const first = trimmed.indexOf('{');
    const last = trimmed.lastIndexOf('}');
    if (first !== -1 && last > first) candidates.push(trimmed.slice(first, last + 1));
  }

  for (const raw of candidates) {
    const parsed = tryParseToolJson(raw);
    if (parsed) {
      return {
        id: uuidv7(),
        tool: parsed.tool,
        args: parsed.args,
        raw,
      };
    }
  }
  return null;
}

function tryParseToolJson(raw: string): { tool: string; args: Record<string, unknown> } | null {
  const res = parseAndRepairJson(raw);
  if (!res.success || !res.parsed || typeof res.parsed !== 'object' || Array.isArray(res.parsed)) {
    return null;
  }
  const rec = res.parsed as Record<string, unknown>;
  const tool = rec.tool || rec.name;
  if (typeof tool !== 'string' || tool.length === 0) return null;
  const args = rec.args || rec.arguments || rec.parameters || rec.input;
  const parsedArgs = args && typeof args === 'object' && !Array.isArray(args) ? (args as Record<string, unknown>) : {};
  return { tool, args: parsedArgs };
}

/** Remove every ```tool block from a final answer so it never leaks to the user. */
export function stripToolBlocks(text: string): string {
  return text
    .replace(new RegExp(escapeRegExp('```') + '[ \\t]*tool[ \\t]*\\r?\\n[\\s\\S]*?' + escapeRegExp('```'), 'gi'), '')
    .trim();
}
