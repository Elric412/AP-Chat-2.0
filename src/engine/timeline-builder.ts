/**
 * timeline-builder.ts
 *
 * Reconstructs or structures linear, interleaved chronological execution
 * timeline blocks (Think, Tool call, Tool card with status/output, Context injection, Text)
 * matching the user's screenshot design.
 */

import type { MessageNode, StreamBlock, ToolCall, ToolResult, WebSearchResult } from '../types/messages';

/**
 * Parses raw text containing <think> tags into separate think and text blocks.
 */
export function extractThinkTags(rawText: string): Array<{ type: 'think' | 'text'; content: string }> {
  const parts: Array<{ type: 'think' | 'text'; content: string }> = [];
  const thinkRegex = /<(?:think|thought)>([\s\S]*?)<\/(?:think|thought)>/gi;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = thinkRegex.exec(rawText)) !== null) {
    if (match.index > lastIndex) {
      const textBefore = rawText.slice(lastIndex, match.index).trim();
      if (textBefore) {
        parts.push({ type: 'text', content: textBefore });
      }
    }
    const thinkContent = match[1].trim();
    if (thinkContent) {
      parts.push({ type: 'think', content: thinkContent });
    }
    lastIndex = thinkRegex.lastIndex;
  }

  if (lastIndex < rawText.length) {
    const textAfter = rawText.slice(lastIndex).trim();
    if (textAfter) {
      parts.push({ type: 'text', content: textAfter });
    }
  }

  // If no think tags were found, return original text as single item
  if (parts.length === 0 && rawText.trim()) {
    parts.push({ type: 'text', content: rawText });
  }

  return parts;
}

/**
 * Summarizes the first sentence or key thought of a thinking block for clean collapsed view.
 */
export function summarizeThought(content: string, maxLength = 110): string {
  if (!content) return '';
  const start = content.search(/\S/);
  if (start === -1) return '';
  const nlIdx = content.indexOf('\n', start);
  const firstRawLine = nlIdx === -1 ? content.slice(start) : content.slice(start, nlIdx);
  // Strip raw markdown formatting (headings, bold, italics, code) for a clean inline title
  const firstLine = firstRawLine
    .replace(/^#+\s*/, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/_([^_]+)_/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .trim();
  const sentenceBreak = firstLine.search(/(?<=[.!?])\s+/);
  const firstSentence = sentenceBreak === -1 ? firstLine : (firstLine.slice(0, sentenceBreak) || firstLine);
  if (firstSentence.length <= maxLength) return firstSentence;
  return firstSentence.slice(0, maxLength - 1) + '…';
}

/**
 * Formats tool arguments for concise inline display.
 */
export function formatToolArgumentsSummary(toolName: string, args: Record<string, unknown> | string | undefined): string {
  if (!args) return '{}';
  if (typeof args === 'string') {
    try {
      const parsed = JSON.parse(args);
      return formatToolArgumentsSummary(toolName, parsed);
    } catch {
      return args.length > 50 ? args.slice(0, 47) + '…' : args;
    }
  }

  const keys = Object.keys(args);
  if (keys.length === 0) return '{}';

  // Common tool shortcuts
  if ('command' in args || 'cmd' in args || 'commandLine' in args) {
    const cmd = String(args.command || args.cmd || args.commandLine);
    return cmd.length > 60 ? cmd.slice(0, 57) + '…' : cmd;
  }
  if ('query' in args || 'q' in args) {
    const q = String(args.query || args.q);
    return q.length > 50 ? q.slice(0, 47) + '…' : q;
  }
  if ('path' in args || 'filePath' in args || 'targetFile' in args) {
    return String(args.path || args.filePath || args.targetFile);
  }
  if ('action' in args || 'method' in args) {
    return String(args.action || args.method);
  }

  // General 1-2 key display
  if (keys.length === 1) {
    const val = args[keys[0]];
    if (typeof val === 'string' || typeof val === 'number') {
      return String(val);
    }
  }

  const json = JSON.stringify(args);
  return json.length > 50 ? json.slice(0, 47) + '…' : json;
}

/**
 * Label prefix for the per-citation context blocks. The assistant message
 * renders those sources through the web-search status card instead, so the
 * timeline drops them rather than listing every source twice.
 */
export const WEB_CITATION_LABEL_PREFIX = 'Web Citation:';

function isWebCitationBlock(block: StreamBlock): boolean {
  return block.type === 'context' && block.label.startsWith(WEB_CITATION_LABEL_PREFIX);
}

/**
 * Reconstructs or retrieves the chronological StreamBlock[] for any MessageNode.
 */
export function buildStreamTimeline(message: MessageNode, isStreaming = false): StreamBlock[] {
  // 1. If the message already has explicit blocks, return them
  if (message.blocks && message.blocks.length > 0) {
    return message.blocks.filter((block) => !isWebCitationBlock(block));
  }

  const blocks: StreamBlock[] = [];
  const rawTextContent = message.content
    .filter((p) => p.type === 'text')
    .map((p) => (p as { type: 'text'; text: string }).text)
    .join('\n');

  // 2. Parse any <think> tags from text
  const extractedParts = extractThinkTags(rawTextContent);
  const explicitThoughts: string[] = [];

  // Also include message.thinkingContent if present
  if (message.thinkingContent && message.thinkingContent.trim().length > 0) {
    const clean = message.thinkingContent.trim();
    // Split on paragraph breaks if multiple discrete thoughts exist
    const paragraphs = clean.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
    if (paragraphs.length > 1) {
      explicitThoughts.push(...paragraphs);
    } else {
      explicitThoughts.push(clean);
    }
  }

  // Add extracted thoughts from text tags
  for (const part of extractedParts) {
    if (part.type === 'think' && !explicitThoughts.includes(part.content)) {
      explicitThoughts.push(part.content);
    }
  }

  const toolCalls = message.toolCalls || [];
  const toolResults = message.toolResults || [];

  // If we have multiple thoughts, tool calls, or text blocks:
  // Build a natural interleaved timeline

  // Initial thoughts before tools
  if (explicitThoughts.length > 0) {
    explicitThoughts.forEach((thought, idx) => {
      blocks.push({
        type: 'think',
        id: `think-${message.id}-${idx}`,
        content: thought,
        summary: summarizeThought(thought),
        status: isStreaming && idx === explicitThoughts.length - 1 && toolCalls.length === 0 ? 'running' : 'completed',
      });
    });
  }

  // Interleave tool calls
  if (toolCalls.length > 0) {
    toolCalls.forEach((tc, idx) => {
      const res = toolResults.find((r) => r.toolCallId === tc.id);
      let outputStr: string | undefined;
      if (res?.output !== undefined) {
        outputStr = typeof res.output === 'object' ? JSON.stringify(res.output, null, 2) : String(res.output);
      }

      blocks.push({
        type: 'tool_call',
        id: tc.id || `tool-${message.id}-${idx}`,
        toolName: tc.toolName,
        title: tc.toolName,
        arguments: tc.arguments,
        rawArguments: tc.rawArguments,
        status: tc.status || (res ? (res.isError ? 'failed' : 'completed') : isStreaming ? 'executing' : 'completed'),
        output: outputStr,
      });
    });
  }

  // Add clean text blocks (excluding think tags that were already pulled out)
  const nonThinkText = extractedParts
    .filter((p) => p.type === 'text')
    .map((p) => p.content)
    .join('\n\n')
    .trim();

  if (nonThinkText) {
    blocks.push({
      type: 'text',
      id: `text-${message.id}`,
      text: nonThinkText,
    });
  }

  return blocks;
}
