/**
 * assistant-activity
 *
 * Derives what the assistant is *actually* doing from a message node's real
 * stream state — thinking tokens, tool-call lifecycle, text or nothing at all.
 *
 * Everything here is evidence from the message itself: no stage is reported
 * unless the corresponding event has happened, and no timer is invented.
 */

import type { MessageNode, ToolCall, WebSearchResult } from '../types/messages';

/** Tool names the app genuinely executes as web search (client + server). */
const WEB_SEARCH_TOOL = /web_?search|web_research|research_(?:inspect|continue|control)|^search$|^browse$|search_web/;

export function isWebSearchTool(toolName: string): boolean {
  return WEB_SEARCH_TOOL.test(toolName.toLowerCase());
}

/** A tool call that is still in flight — approval pending, approved or running. */
function isToolInFlight(call: ToolCall): boolean {
  return (
    call.status === 'executing' ||
    call.status === 'approved' ||
    call.status === 'pending_approval'
  );
}

function textOf(message: MessageNode): string {
  return message.content
    .filter((part) => part.type === 'text')
    .map((part) => (part as { type: 'text'; text: string }).text)
    .join('\n')
    .trim();
}

function secondsOf(latency: number | null): number | undefined {
  if (latency === null || !Number.isFinite(latency) || latency < 0) return undefined;
  return Math.max(0, Math.floor(latency / 1000));
}

function toolQuery(call: ToolCall | undefined): string | undefined {
  if (!call) return undefined;
  const args = call.arguments as Record<string, unknown> | undefined;
  const raw = args?.query ?? args?.q ?? args?.search;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
}

export type AssistantActivityState =
  | 'thinking'
  | 'tool'
  | 'writing'
  | 'done'
  | 'cancelled';

export interface AssistantActivity {
  state: AssistantActivityState;
  /** Label override for the states the app has to name itself. */
  label?: string;
  detail?: string;
  /** Whole seconds, known only for finished turns. */
  elapsedSeconds?: number;
  /** True while the assistant is still working. */
  active: boolean;
}

/**
 * `null` means "nothing worth reporting" — the caller keeps its idle presence
 * (the thinking orb) or stays quiet. Errors are `null` on purpose: the message
 * renders its own error card, and a second failure label would be noise.
 */
export function deriveAssistantActivity(
  message: MessageNode,
  isStreaming: boolean,
): AssistantActivity | null {
  const streaming = isStreaming && message.status === 'streaming';
  const text = textOf(message);
  const thinking = message.thinkingContent?.trim() ?? '';
  const toolCalls = message.toolCalls ?? [];
  const hasToolWork = toolCalls.length > 0;
  const hasThinkingWork =
    thinking.length > 0 || Boolean(message.blocks?.some((block) => block.type === 'think'));

  if (streaming) {
    const inFlight = toolCalls.find(isToolInFlight);
    if (inFlight) {
      // A tool the executor has not picked up yet is waiting on the user, not
      // running — saying "running" there would misreport the tool lifecycle.
      const awaitingApproval = inFlight.status === 'pending_approval';
      return {
        state: 'tool',
        label: awaitingApproval
          ? 'Needs your approval'
          : isWebSearchTool(inFlight.toolName)
            ? 'Searching'
            : 'Running tools',
        detail: humanizeToolName(inFlight.toolName),
        active: true,
      };
    }
    if (!hasThinkingWork && !text && !hasToolWork) return null;
    if (text) return { state: 'writing', label: 'Writing', active: true };
    return { state: 'thinking', label: 'Thinking', active: true };
  }

  if (message.status === 'cancelled' || message.status === 'aborted') {
    return {
      state: 'cancelled',
      elapsedSeconds: secondsOf(message.latency),
      active: false,
    };
  }

  // Only turns that actually made the user wait get a summary line.
  if (message.status === 'complete' && (hasThinkingWork || hasToolWork)) {
    const elapsedSeconds = secondsOf(message.latency);
    if (elapsedSeconds !== undefined) {
      return { state: 'done', elapsedSeconds, active: false };
    }
  }

  return null;
}

export function humanizeToolName(toolName: string): string {
  return toolName.replace(/[_-]+/g, ' ').replace(/\b\w/g, (char) => char.toUpperCase());
}

export interface SearchActivity {
  /** A search is genuinely in flight right now. */
  searching: boolean;
  /** The query handed to the search tool, when one is known. */
  query?: string;
  /** Sources gathered so far — never fabricated, only what the stream returned. */
  sources: WebSearchResult[];
  /** Share of the searches in this turn that have finished. */
  progress: number;
  calls: number;
  completed: number;
}

/**
 * Web-search activity for one assistant message. Returns `null` when this turn
 * touched no search at all, so callers can render nothing instead of an idle
 * spinner.
 */
export function deriveSearchActivity(
  message: MessageNode,
  isStreaming: boolean,
): SearchActivity | null {
  const calls = (message.toolCalls ?? []).filter((call) => isWebSearchTool(call.toolName));
  const sources = message.webSearchResults ?? [];
  if (calls.length === 0 && sources.length === 0) return null;

  const streaming = isStreaming && message.status === 'streaming';
  // "Already approved but not yet running" is not a search yet — only a tool
  // the executor has picked up counts as searching.
  const inFlight = streaming
    ? calls.find((call) => call.status === 'executing' || call.status === 'approved')
    : undefined;
  const completed = calls.filter(
    (call) => call.status === 'completed' || call.status === 'failed' || call.status === 'denied',
  ).length;
  // A bare citation with no tool call still means one finished search.
  const total = Math.max(calls.length, sources.length > 0 ? 1 : 0);

  return {
    searching: Boolean(inFlight),
    query: toolQuery(inFlight) ?? toolQuery(calls[0]),
    sources,
    progress: total === 0 ? 1 : Math.min(1, Math.max(0, completed / total)),
    calls: calls.length,
    completed,
  };
}
