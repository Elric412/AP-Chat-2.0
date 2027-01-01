import { describe, expect, it } from 'vitest';
import {
  classifyMcpFailure,
  mcpContentText,
  normalizeMcpToolResult,
} from '../mcp/result-contract';
import type { McpToolCallResult } from '../mcp/client';

function result(patch: Partial<McpToolCallResult> = {}): McpToolCallResult {
  return {
    content: [{ type: 'text', text: 'ok' }],
    structuredContent: null,
    isError: false,
    untrusted: true,
    serverId: 'srv',
    toolName: 'do_thing',
    ...patch,
  };
}

describe('MCP result contract', () => {
  it('keeps a reported tool error a tool error, not a protocol failure', () => {
    const outcome = normalizeMcpToolResult(result({ isError: true, content: [{ type: 'text', text: 'quota exceeded' }] }));
    expect(outcome.kind).toBe('tool_error');
    expect(outcome.isError).toBe(true);
    expect(outcome.text).toContain('quota exceeded');
    expect(outcome.retrySafe).toBe(false);
    expect(outcome.uncertain).toBe(false);
  });

  it('accepts an empty success without inventing content', () => {
    const outcome = normalizeMcpToolResult(result({ content: [] }));
    expect(outcome.kind).toBe('ok');
    expect(outcome.text).toBe('(the tool returned no content)');
  });

  it('falls back to structured content when there is no text part', () => {
    const outcome = normalizeMcpToolResult(result({ content: [], structuredContent: { count: 2 } }));
    expect(outcome.text).toContain('"count": 2');
  });

  it('names non-text parts instead of dropping them silently', () => {
    expect(mcpContentText([{ type: 'text', text: 'a' }, { type: 'image' }, { type: 'audio' }])).toBe('a\n[image]\n[audio]');
  });

  it('treats a timeout as an unknown outcome unless the tool is idempotent', () => {
    const timeout = Object.assign(new Error('request timed out'), { name: 'TimeoutError' });
    const unknown = classifyMcpFailure(timeout, { dispatched: true });
    expect(unknown.kind).toBe('timeout_unknown');
    expect(unknown.uncertain).toBe(true);
    expect(unknown.retrySafe).toBe(false);
    const safe = classifyMcpFailure(timeout, { dispatched: true, idempotent: true });
    expect(safe.retrySafe).toBe(true);
    expect(safe.uncertain).toBe(false);
  });

  it('retries a protocol failure only when nothing was dispatched', () => {
    const failure = new Error('transport closed');
    expect(classifyMcpFailure(failure, { dispatched: false }).kind).toBe('protocol_error');
    expect(classifyMcpFailure(failure, { dispatched: false }).retrySafe).toBe(true);
    expect(classifyMcpFailure(failure, { dispatched: true }).retrySafe).toBe(false);
  });
});
