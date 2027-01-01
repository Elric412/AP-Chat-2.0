import { describe, expect, it } from 'vitest';
import { StreamingToolCallParser } from '../agent/streaming-tool-parser';
import { isStandaloneTemplateCall, parseFallbackToolCall, stripFallbackBlocks } from '../agent/fallback';

describe('streaming fallback protocol', () => {
  it('emits as soon as the argument object closes, before the closing tag', () => {
    const parser = new StreamingToolCallParser();
    expect(parser.push('<tool_call name="run_shell">{"command":')).toEqual([]);
    expect(parser.push('"ls"')).toEqual([]);

    const calls = parser.push('}');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      toolName: 'run_shell',
      arguments: { command: 'ls' },
      repaired: false,
    });
  });

  it('accepts the sentinel protocol and ignores braces inside strings', () => {
    const parser = new StreamingToolCallParser();
    parser.push('<<CALL_TOOL name="run_code">>{"code":"print(\'{ not a brace }\')"');
    const calls = parser.push('}<<END_CALL>>');
    expect(calls).toHaveLength(1);
    expect(calls[0].toolName).toBe('run_code');
    expect(calls[0].arguments).toEqual({ code: "print('{ not a brace }')" });
  });

  it('reads the name and arguments out of an envelope', () => {
    const parser = new StreamingToolCallParser();
    const calls = parser.push('<tool_call>{"name":"web_search","arguments":{"query":"vitest"}}</tool_call>');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      toolName: 'web_search',
      arguments: { query: 'vitest' },
    });
  });

  it('repairs JSON left open by an interrupted stream', () => {
    const parser = new StreamingToolCallParser();
    parser.push('<tool_call name="run_code">{"language":"python","code":"print(1)"');
    const calls = parser.finish();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      toolName: 'run_code',
      arguments: { language: 'python', code: 'print(1)' },
      repaired: true,
    });
  });

  it('does not report a call with no tool name anywhere', () => {
    const parser = new StreamingToolCallParser();
    expect(parser.push('<tool_call>{"query":"x"}</tool_call>')).toEqual([]);
    expect(parser.finish()).toEqual([]);
  });
});

describe('fallback text protocol', () => {
  it('parses the isolated <tool_call> form end-of-turn', () => {
    const parsed = parseFallbackToolCall(
      'I will look.\n<tool_call name="run_shell">{"command":"ls -la"}</tool_call>',
    );
    expect(parsed?.toolName).toBe('run_shell');
    expect(parsed?.arguments).toEqual({ command: 'ls -la' });
  });

  it('strips both block forms from user-visible text', () => {
    const text = [
      'Before',
      '<<CALL_TOOL name="run_shell">>{"command":"ls"}<<END_CALL>>',
      '<tool_call name="web_search">{"query":"x"}</tool_call>',
      'After',
    ].join('\n');
    const stripped = stripFallbackBlocks(text);
    expect(stripped).not.toContain('CALL_TOOL');
    expect(stripped).not.toContain('tool_call');
    expect(stripped).toContain('Before');
    expect(stripped).toContain('After');
  });
});

describe('XML <function>/<parameter> tool calls', () => {
  // The exact shape a Qwen-family model emitted instead of a JSON envelope.
  const leaked = [
    '<tool_call>',
    '<function=update_plan>',
    '<parameter=steps>',
    '[{"id":"design-direction","title":"Define the direction","status":"done"},',
    ' {"id":"verify","title":"Verify the file works","status":"active"}]',
    '</parameter>',
    '</function>',
    '</tool_call>',
  ].join('\n');

  it('streams the call the moment </function> closes', () => {
    const parser = new StreamingToolCallParser();
    expect(parser.push('<tool_call>\n<function=update_plan>\n<parameter=steps>\n[')).toEqual([]);
    expect(parser.push('{"id":"verify","title":"Verify","status":"active"}]\n</parameter>')).toEqual([]);

    const calls = parser.push('\n</function>\n</tool_call>');
    expect(calls).toHaveLength(1);
    expect(calls[0].toolName).toBe('update_plan');
    expect(calls[0].arguments).toEqual({
      steps: [{ id: 'verify', title: 'Verify', status: 'active' }],
    });
  });

  it('reads several parameters and keeps unquoted values as strings', () => {
    const parser = new StreamingToolCallParser();
    const calls = parser.push([
      '<tool_call>',
      '<function name="run_shell">',
      '<parameter name="command">ls -la</parameter>',
      '<parameter name="timeout_ms">5000</parameter>',
      '</function>',
      '</tool_call>',
    ].join('\n'));
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      toolName: 'run_shell',
      arguments: { command: 'ls -la', timeout_ms: 5000 },
    });
  });

  it('parses the same shape at end of turn', () => {
    const parsed = parseFallbackToolCall(`Here is the plan.\n${leaked}`);
    expect(parsed?.toolName).toBe('update_plan');
    expect(parsed?.arguments.steps).toEqual([
      { id: 'design-direction', title: 'Define the direction', status: 'done' },
      { id: 'verify', title: 'Verify the file works', status: 'active' },
    ]);
  });

  it('recognizes a whole-answer template call and rejects one quoted inside prose', () => {
    expect(isStandaloneTemplateCall(leaked)).toBe(true);
    expect(isStandaloneTemplateCall(`  ${leaked}\n`)).toBe(true);
    expect(isStandaloneTemplateCall(`Here is how to call it:\n${leaked}`)).toBe(false);
    expect(isStandaloneTemplateCall('No call here.')).toBe(false);
    // The app's own sentinel is not a chat template, so it stays inert on a
    // native provider even as the whole answer.
    expect(isStandaloneTemplateCall('<<CALL_TOOL name="read_file">>{"path":"a.txt"}<<END_CALL>>')).toBe(false);
  });

  it('never leaves the markup in user-visible text', () => {
    expect(stripFallbackBlocks(leaked)).toBe('');
    expect(stripFallbackBlocks(`Before\n${leaked}\nAfter`)).toBe('Before\n\nAfter');
    // A stream cut off before the closing tag is still scaffolding.
    expect(stripFallbackBlocks('Before\n<tool_call>\n<function=update_plan>')).toBe('Before');
  });
});
