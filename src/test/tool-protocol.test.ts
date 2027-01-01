/**
 * Per-model tool capability.
 *
 * The runtime used to ask whether the *provider* supports native function
 * calling. That is the wrong question for OpenRouter and Ollama, which each
 * serve many models: a model that cannot render a call got real schemas
 * anyway, so Agent mode spun a loop it could never finish.
 */
import { describe, expect, it } from 'vitest';
import { supportsNativeToolsFor, toolProtocolFor } from '../agent/catalog';
import { findModel } from '../constants/model-registry';
import { parseFallbackToolCall, renderFallbackToolInstructions, stripFallbackBlocks } from '../agent/fallback';
import { rendersToolCallsAsText } from '../tools/registry';
import { composeSystemPrompt } from '../agent/system-prompt';
import type { ToolDefinition } from '../types/tools';

const WEB_SEARCH: ToolDefinition = {
  name: 'web_search',
  description: 'Search the live web and return ranked results. Follow up with web_open.',
  requiresApproval: false,
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Search query' },
      max_results: { type: 'number', description: 'Results per query' },
    },
    required: ['query'],
  },
};

const caps = (supportsToolUse: boolean, supportsFunctionCalling: boolean) => ({
  supportsToolUse,
  supportsFunctionCalling,
});

describe('toolProtocolFor', () => {
  it('uses native calls when the provider and the model both support them', () => {
    expect(toolProtocolFor({ providerId: 'openrouter', capabilities: caps(true, true) })).toBe('native');
    expect(supportsNativeToolsFor({ providerId: 'openrouter', capabilities: caps(true, true) })).toBe(true);
  });

  it('falls back to the text protocol for a model without function calling', () => {
    expect(toolProtocolFor({ providerId: 'openrouter', capabilities: caps(true, false) })).toBe('text');
    expect(supportsNativeToolsFor({ providerId: 'openrouter', capabilities: caps(true, false) })).toBe(false);
  });

  it('offers no tools at all to a model that declares none', () => {
    expect(toolProtocolFor({ providerId: 'openrouter', capabilities: caps(false, true) })).toBe('none');
    expect(toolProtocolFor({ providerId: 'openai', capabilities: caps(false, false) })).toBe('none');
  });

  it('keeps the provider default for a model the registry does not describe', () => {
    expect(toolProtocolFor({ providerId: 'openrouter', capabilities: null })).toBe('native');
  });

  it('reads the curated registry flags, not the optimistic default', () => {
    const ling = findModel('inclusionai/ling-3.2-flash:free');
    expect(ling).toBeTruthy();
    expect(toolProtocolFor({ providerId: 'openrouter', capabilities: ling?.capabilities ?? null })).toBe('none');

    // A mainstream model keeps native calling.
    const gpt = findModel('gpt-6-astra');
    expect(toolProtocolFor({ providerId: 'openai', capabilities: gpt?.capabilities ?? null })).toBe('native');
  });
});

describe('rendersToolCallsAsText', () => {
  it('follows the model family, not the router that serves it', () => {
    expect(rendersToolCallsAsText('openrouter', 'qwen/qwen3-coder:free')).toBe(true);
    expect(rendersToolCallsAsText('openrouter', 'claude-sonnet-5.5')).toBe(false);
    expect(rendersToolCallsAsText('groq', 'moonshotai/kimi-k2-instruct')).toBe(false);
  });

  it('keeps the provider signal for the local runtime and unknown ids', () => {
    expect(rendersToolCallsAsText('ollama', 'qwen2.5:72b')).toBe(true);
    expect(rendersToolCallsAsText('ollama', 'my-custom-model')).toBe(true);
    expect(rendersToolCallsAsText('openrouter', 'someone/new-model')).toBe(false);
    expect(rendersToolCallsAsText('openrouter')).toBe(false);
  });
});

describe('text protocol instructions', () => {
  it('gives a small model the exact keys instead of a JSON schema dump', () => {
    const rendered = renderFallbackToolInstructions([WEB_SEARCH]);
    expect(rendered).toContain('<<CALL_TOOL name="tool_name">>');
    // Signature form: required key bare, optional key marked, types inline.
    expect(rendered).toContain('- web_search(query:string, max_results?:number)');
    expect(rendered).not.toContain('"properties"');
    // The two rules a weak model breaks most often.
    expect(rendered).toContain('Never invent or rename a key');
    expect(rendered).toContain('Never repeat a call you already made');
  });

  it('tells a text-protocol model that a block IS the way to call', () => {
    const prompt = composeSystemPrompt('', { toolNames: ['web_search'], toolProtocol: 'text' });
    expect(prompt).toContain('TOOLS block');
    expect(prompt).not.toContain('Text that looks like a call is not executed');
  });

  it('keeps the native rule for a native model', () => {
    const prompt = composeSystemPrompt('', { toolNames: ['web_search'] });
    expect(prompt).toContain('Text that looks like a call is not executed');
  });
});

describe('bare call envelopes', () => {
  it('parses a fenced envelope with name and arguments', () => {
    const parsed = parseFallbackToolCall(
      '```json\n{"name":"web_search","arguments":{"query":"vitest coverage"}}\n```',
    );
    expect(parsed?.toolName).toBe('web_search');
    expect(parsed?.arguments).toEqual({ query: 'vitest coverage' });
  });

  it('parses an unfenced tool/args envelope', () => {
    const parsed = parseFallbackToolCall('{"tool":"web_search","args":{"query":"nvidia nemotron"}}');
    expect(parsed?.toolName).toBe('web_search');
    expect(parsed?.arguments).toEqual({ query: 'nvidia nemotron' });
  });

  it('parses arguments sent as a JSON string', () => {
    const parsed = parseFallbackToolCall('{"name":"web_search","arguments":"{\\"query\\":\\"a\\"}"}');
    expect(parsed?.arguments).toEqual({ query: 'a' });
  });

  it('does not treat an example object inside an answer as a call', () => {
    const answer = 'The shape is {"name":"web_search","arguments":{"query":"x"}} in this protocol.';
    expect(parseFallbackToolCall(answer)).toBeNull();
    expect(stripFallbackBlocks(answer)).toBe(answer);
  });

  it('strips a whole-answer envelope from the visible reply', () => {
    expect(stripFallbackBlocks('{"name":"web_search","arguments":{"query":"x"}}')).toBe('');
  });
});
