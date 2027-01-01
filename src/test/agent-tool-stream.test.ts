// @vitest-environment jsdom
/**
 * End-to-end regression for the incident where a Qwen chat-template call came
 * back through OpenRouter as plain text:
 *
 *   <tool_call>
 *   <function=update_plan>
 *   <parameter=steps>
 *   [...]
 *   </parameter>
 *   </function>
 *   </tool_call>
 *
 * The user saw that XML as the assistant's answer, the plan panel stayed empty
 * and no website was built. Two things have to hold, and only the second was
 * covered before:
 *
 *  - the call is extracted, validated, dispatched and observed, and the loop
 *    continues for another inference request;
 *  - the markup never reaches the user, not even as a streamed `text_delta`
 *    that a later sanitized message would replace.
 *
 * The provider edge is the only fake part: the real runner loop, the real
 * parsers and the real plan validator run.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';
import type { AgentEvent, AgentTool } from '../agent/types';
import type { StreamMessage } from '../adapters/types';
import type { ToolDefinition } from '../types/tools';
import type { ToolCall, ToolResult } from '../types/messages';
import { ToolCallTextGate } from '../agent/streaming-tool-parser';

const harness = vi.hoisted(() => ({
  turns: [] as Array<{
    text?: string;
    /** Byte-level deltas, to exercise split tags and split arguments. */
    deltas?: string[];
    error?: string;
    /** A model/upstream that rejects a native tool transcript outright. */
    rejectToolMessages?: boolean;
    /** The provider stopped at its output-token limit. */
    finishReason?: 'stop' | 'length';
  }>,
  messages: [] as StreamMessage[][],
}));

vi.mock('../adapters/registry', () => ({
  getAdapter: () => ({
    providerId: 'openai',
    validateKey: async () => true,
    async *stream(_key: string, request: { messages: StreamMessage[] }) {
      harness.messages.push(request.messages.map((message) => ({ ...message })));
      const turn = harness.turns.shift();
      if (!turn) {
        yield { type: 'delta_text', content: 'No more scripted turns.' };
        return;
      }
      if (turn.rejectToolMessages && request.messages.some((message) => message.role === 'tool')) {
        yield {
          type: 'error',
          error: { message: 'Invalid request: tool messages are not supported by this model.' },
        };
        return;
      }
      if (turn.error) {
        yield { type: 'error', error: { message: turn.error } };
        return;
      }
      for (const delta of turn.deltas ?? (turn.text ? [turn.text] : [])) {
        yield { type: 'delta_text', content: delta };
      }
      yield { type: 'message_end', finishReason: turn.finishReason ?? 'stop' };
    },
  }),
}));

vi.mock('../vault/vault-manager', () => ({
  getDecryptedKey: async () => 'test-key',
}));

vi.mock('../engine/resilience', () => ({
  getProviderCircuit: () => ({ execute: (fn: () => Promise<unknown>) => fn() }),
}));

import { runAgent } from '../agent/runner';

const INCIDENT_XML = [
  '<tool_call>',
  '<function=update_plan>',
  '<parameter=steps>',
  '[',
  '  {"id":"design-concept","status":"done","title":"Define retro-futuristic terminal aesthetic"},',
  '  {"id":"hero-section","status":"active","title":"Build terminal-style hero with animated typing demo"},',
  '  {"id":"features-section","status":"pending","title":"Create feature cards with terminal card UI"},',
  '  {"id":"verify","status":"pending","title":"Verify HTML renders correctly in browser"}',
  ']',
  '</parameter>',
  '</function>',
  '</tool_call>',
].join('\n');

const PLAN_STEPS = [
  { id: 'design-concept', status: 'done', title: 'Define retro-futuristic terminal aesthetic' },
  { id: 'hero-section', status: 'active', title: 'Build terminal-style hero with animated typing demo' },
  { id: 'features-section', status: 'pending', title: 'Create feature cards with terminal card UI' },
  { id: 'verify', status: 'pending', title: 'Verify HTML renders correctly in browser' },
];

/** The assertion this incident is about: no protocol scaffolding is visible. */
function expectNoToolMarkup(text: string): void {
  expect(text).not.toMatch(/<tool_call|<function=|<parameter=|<\/parameter|<<CALL_TOOL/i);
}

function tool(
  definition: Partial<ToolDefinition> & Pick<ToolDefinition, 'name'>,
  execute: (call: ToolCall) => Promise<ToolResult>,
): AgentTool {
  return {
    definition: {
      description: definition.name,
      parameters: { type: 'object', properties: {}, required: [] },
      requiresApproval: false,
      ...definition,
    },
    execute: (call) => execute(call),
  };
}

function planTool(onCall: (call: ToolCall) => void) {
  return tool(
    {
      name: 'update_plan',
      parameters: {
        type: 'object',
        properties: { steps: { type: 'array', items: { type: 'object' } } },
        required: ['steps'],
      },
    },
    async (call) => {
      onCall(call);
      return { toolCallId: call.id, output: 'Plan updated.', isError: false };
    },
  );
}

function fileTool(onCall: (call: ToolCall) => void) {
  return tool(
    {
      name: 'write_file',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' }, content: { type: 'string' } },
        required: ['path', 'content'],
      },
    },
    async (call) => {
      onCall(call);
      return { toolCallId: call.id, output: 'Wrote index.html.', isError: false };
    },
  );
}

function run(
  tools: AgentTool[],
  overrides: Partial<Parameters<typeof runAgent>[0]> = {},
  events: AgentEvent[] = [],
) {
  const controller = new AbortController();
  return runAgent({
    provider: 'openrouter',
    model: 'qwen/qwen3-coder:free',
    parameters: DEFAULT_PARAMETERS,
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'test' }] },
      { role: 'user', content: [{ type: 'text', text: 'Create a beautiful website for an ai code debugger tool in a html file.' }] },
    ],
    tools,
    context: {
      conversationId: 'conv-incident',
      signal: controller.signal,
      emit: (event) => events.push(event),
    },
    maxIterations: 6,
    nativeTools: true,
    signal: controller.signal,
    ...overrides,
  });
}

function streamedText(events: readonly AgentEvent[]): string {
  return events
    .filter((event): event is Extract<AgentEvent, { type: 'text_delta' }> => event.type === 'text_delta')
    .map((event) => event.text)
    .join('');
}

afterEach(() => {
  harness.turns = [];
  harness.messages = [];
});

describe('incident: chat-template call rendered as text', () => {
  it('executes update_plan, emits the plan, continues the run and never streams the XML', async () => {
    harness.turns = [{ text: INCIDENT_XML }, { text: 'The debugger site is ready.' }];
    const events: AgentEvent[] = [];
    const calls: ToolCall[] = [];

    const result = await run([planTool((call) => calls.push(call))], {}, events);

    // 1. Parsed and dispatched with the model's own steps.
    expect(calls).toHaveLength(1);
    expect(calls[0].arguments.steps).toEqual(PLAN_STEPS);
    expect(result.invocations[0]).toMatchObject({ toolName: 'update_plan', status: 'success' });

    // 2. The plan panel is driven by a state-change event, not by guessing.
    const planEvent = events.find(
      (event): event is Extract<AgentEvent, { type: 'plan_updated' }> => event.type === 'plan_updated',
    );
    expect(planEvent?.steps.map((step) => step.id)).toEqual([
      'design-concept',
      'hero-section',
      'features-section',
      'verify',
    ]);

    // 3. The loop asked for another inference request and used the answer.
    expect(harness.messages).toHaveLength(2);
    expect(result.text).toBe('The debugger site is ready.');

    // 4. The raw block never reached the stream, at any point.
    const streamed = streamedText(events);
    expectNoToolMarkup(streamed);
    expect(streamed).not.toContain('update_plan');
    // Only the closing turn's prose was streamed; the call block never was.
    expect(streamed).toBe('The debugger site is ready.');
    expectNoToolMarkup(result.text);
  });

  it('suppresses the block when every tag is split across deltas', async () => {
    const deltas = [
      'Building the page now.\n',
      '<tool_c',
      'all>\n<funct',
      'ion=update_plan>\n<parameter=st',
      'eps>\n[{"id":"a","title":"Design","status":"done"},',
      '{"id":"b","title":"Build","status":"active"}]',
      '</param',
      'eter>\n</function>\n</tool_call>',
      '',
    ];
    harness.turns = [{ deltas }, { text: 'Done.' }];
    const events: AgentEvent[] = [];

    const result = await run([planTool(() => undefined)], {}, events);

    expect(result.invocations[0]).toMatchObject({ toolName: 'update_plan', status: 'success' });
    const streamed = streamedText(events);
    expect(streamed).toContain('Building the page now.');
    expectNoToolMarkup(streamed);
    expect(streamed).not.toContain('update_plan');
    expect(result.text).toBe('Done.');
  });

  it('keeps prose around an inline call and still runs the call', async () => {
    harness.turns = [{
      text: `Here is the plan I will follow.\n${INCIDENT_XML}\nStarting with the hero section.`,
    }, { text: 'All sections are built.' }];
    const events: AgentEvent[] = [];

    const result = await run([planTool(() => undefined)], {}, events);

    expect(result.invocations[0]).toMatchObject({ toolName: 'update_plan', status: 'success' });
    const streamed = streamedText(events);
    expect(streamed).toContain('Here is the plan I will follow.');
    expect(streamed).toContain('Starting with the hero section.');
    expectNoToolMarkup(streamed);
    expect(result.text).toContain('All sections are built.');
  });

  it('runs the whole-answer template call of a native provider not known to render text', async () => {
    harness.turns = [{ text: INCIDENT_XML }, { text: 'The plan is underway.' }];
    const events: AgentEvent[] = [];

    const result = await run([planTool(() => undefined)], {
      provider: 'groq',
      model: 'moonshotai/kimi-k2-instruct',
    }, events);

    expect(result.invocations[0]).toMatchObject({ toolName: 'update_plan', status: 'success' });
    expect(streamedText(events)).toBe('The plan is underway.');
    expect(result.text).toBe('The plan is underway.');
  });

  it('keeps the prose of a quoted example, drops its block and does not run it', async () => {
    const execute = vi.fn(async (call: ToolCall) => ({
      toolCallId: call.id,
      output: 'should not run',
      isError: false,
    }));
    harness.turns = [{
      text: 'To update a plan, send this block: <tool_call>\n<function=update_plan>\n<parameter=steps>[{"id":"a","title":"A","status":"active"}]</parameter>\n</function>\n</tool_call>',
    }];
    const events: AgentEvent[] = [];

    const result = await run([planTool(execute)], {
      provider: 'groq',
      model: 'moonshotai/kimi-k2-instruct',
    }, events);

    expect(execute).not.toHaveBeenCalled();
    expect(streamedText(events)).toContain('To update a plan, send this block:');
    expect(result.text).toContain('To update a plan, send this block:');
  });

  it('does not run a block quoted by a native-family model on the same router', async () => {
    // OpenRouter is not trusted wholesale: the Claude family never renders a
    // call as text, so its prose quote is content and must stay both visible
    // and unexecuted.
    const execute = vi.fn(async (call: ToolCall) => ({
      toolCallId: call.id,
      output: 'should not run',
      isError: false,
    }));
    harness.turns = [{
      text: `To update a plan, send this block:\n${INCIDENT_XML}`,
    }];
    const events: AgentEvent[] = [];

    const result = await run([planTool(execute)], {
      provider: 'openrouter',
      model: 'claude-sonnet-5.5',
    }, events);

    expect(execute).not.toHaveBeenCalled();
    expect(streamedText(events)).toContain('To update a plan, send this block:');
    expect(result.text).toContain('To update a plan, send this block:');
  });

  it('does not execute a truncated call and never leaks its partial markup', async () => {
    const execute = vi.fn(async (call: ToolCall) => ({
      toolCallId: call.id,
      output: 'should not run',
      isError: false,
    }));
    harness.turns = [{
      text: '<tool_call>\n<function=update_plan>\n<parameter=steps>\n[{"id":"a","title":"Design","status":"active"}',
    }];
    const events: AgentEvent[] = [];

    const result = await run([planTool(execute)], {}, events);

    expect(execute).not.toHaveBeenCalled();
    // It may be reported back as invalid arguments, but never run.
    expect(result.invocations.every((invocation) => invocation.status !== 'success')).toBe(true);
    expectNoToolMarkup(streamedText(events));
    expectNoToolMarkup(result.text);
  });

  it('runs several sequential text calls, each followed by a continuation request', async () => {
    const fileXml = [
      '<tool_call>',
      '<function=write_file>',
      '<parameter=path>index.html</parameter>',
      '<parameter=content><!doctype html><html>debugger</html></parameter>',
      '</function>',
      '</tool_call>',
    ].join('\n');
    harness.turns = [
      { text: INCIDENT_XML },
      { text: fileXml },
      { text: 'index.html is written and verified.' },
    ];
    const order: string[] = [];
    const events: AgentEvent[] = [];

    const result = await run([
      planTool((call) => order.push(call.toolName)),
      fileTool((call) => order.push(`${call.toolName}:${String(call.arguments.path)}`)),
    ], {}, events);

    expect(order).toEqual(['update_plan', 'write_file:index.html']);
    expect(harness.messages).toHaveLength(3);
    expect(result.text).toBe('index.html is written and verified.');
    expectNoToolMarkup(streamedText(events));
  });

  it('trusts an inline call only after this model has been observed rendering one', async () => {
    // A Groq/Together endpoint is not on the template-rendering allowlist, but
    // the model itself may still render calls. The first turn proves it (the
    // call is the whole answer); the second turn's inline block then runs
    // because the decision comes from observed behavior, not the provider.
    const inline = `Plan is set.
<tool_call>
<function=write_file>
<parameter=path>index.html</parameter>
<parameter=content><html>debugger</html></parameter>
</function>
</tool_call>`;
    harness.turns = [
      { text: INCIDENT_XML },
      { text: inline },
      { text: 'index.html is written.' },
    ];
    const order: string[] = [];

    const result = await run([
      planTool((call) => order.push(call.toolName)),
      fileTool((call) => order.push(`${call.toolName}:${String(call.arguments.path)}`)),
    ], { provider: 'groq', model: 'moonshotai/kimi-k2-instruct' });

    expect(order).toEqual(['update_plan', 'write_file:index.html']);
    expect(result.text).toBe('index.html is written.');
  });

  it('never shows a prose-led block that the output limit cut off', async () => {
    // The reported incident: the model announced the plan, opened the block and
    // was cut mid-argument. The call cannot run (its arguments do not exist), so
    // the only correct outcome is an invisible block and a spoken next step.
    const execute = vi.fn(async (call: ToolCall) => ({
      toolCallId: call.id,
      output: 'should not run',
      isError: false,
    }));
    harness.turns = [{
      text: 'I am updating the plan now.\n<tool_call>\n<function=update_plan>\n<parameter=steps>\n'
        + '[{"id": "design-direction", "title": "Define bold aesthetic direction", "status": "done"}, '
        + '{"id": "css-styling", "title": "Implement distinctive styling", "status": "active"',
      finishReason: 'length',
    }, { text: 'The debugger site is built in index.html.' }];
    const events: AgentEvent[] = [];

    const result = await run([planTool(execute)], {
      provider: 'openrouter',
      model: 'claude-sonnet-5.5',
    }, events);

    expect(execute).not.toHaveBeenCalled();
    const streamed = streamedText(events);
    expect(streamed).toContain('I am updating the plan now.');
    expectNoToolMarkup(streamed);
    expectNoToolMarkup(result.text);
    expect(result.text).toBe('The debugger site is built in index.html.');
  });

  it('tells the model its call was cut and finishes the run', async () => {
    harness.turns = [
      {
        text: '<tool_call>\n<function=write_file>\n<parameter=path>index.html</parameter>\n<parameter=content><html><body>cut off',
        finishReason: 'length',
      },
      { text: 'index.html now contains the page.' },
    ];
    const events: AgentEvent[] = [];

    const result = await run([fileTool(() => undefined)], {}, events);

    // The model was told what happened and what to change, not left guessing.
    expect(harness.messages).toHaveLength(2);
    const secondRequest = JSON.stringify(harness.messages[1]);
    expect(secondRequest).toContain('[output_limit]');
    expect(secondRequest).toContain('write_file');
    // …and the run still ends with an answer instead of an empty turn.
    expect(result.text).toBe('index.html now contains the page.');
    expectNoToolMarkup(streamedText(events));
  });

  it('joins a continued answer instead of dropping its first half', async () => {
    harness.turns = [
      { text: 'The hero section is a CSS grid, and the', finishReason: 'length' },
      { text: ' terminal demo types itself out.' },
    ];
    const events: AgentEvent[] = [];

    const result = await run([planTool(() => undefined)], {}, events);

    expect(result.text).toBe('The hero section is a CSS grid, and the terminal demo types itself out.');
    expect(streamedText(events)).toBe(result.text);
  });

  it('repairs the transcript once when the upstream rejects native tool messages', async () => {
    harness.turns = [
      { text: INCIDENT_XML },
      { rejectToolMessages: true },
      { text: 'The debugger site is ready.' },
    ];
    const events: AgentEvent[] = [];

    const result = await run([planTool(() => undefined)], {}, events);

    expect(result.invocations[0]).toMatchObject({ toolName: 'update_plan', status: 'success' });
    expect(result.text).toBe('The debugger site is ready.');
    // The retried request carries the observation as text, not as a tool turn.
    const retried = harness.messages[2];
    expect(retried.some((message) => message.role === 'tool')).toBe(false);
    expect(retried.some((message) =>
      message.role === 'user'
        && message.content.some((part) => part.type === 'text' && part.text.includes('[tool_result')))).toBe(true);
  });
});

describe('streaming text gate', () => {
  it('holds a partial opener until it can be classified', () => {
    const gate = new ToolCallTextGate();
    expect(gate.push('Good <')).toBe('Good ');
    expect(gate.push('div> markup')).toBe('<div> markup');
    expect(gate.finish()).toBe('');
  });

  it('drops an incomplete call and its partial opener at end of stream', () => {
    const gate = new ToolCallTextGate();
    expect(gate.push('Answer first')).toBe('Answer first');
    expect(gate.push('\n<tool_call>\n<function=run_code>')).toBe('\n');
    expect(gate.finish()).toBe('');
  });

  it('resumes ordinary text after a completed call', () => {
    const gate = new ToolCallTextGate();
    expect(gate.push('A <tool_call>{"name":"x","arguments":{}}</tool_call> B')).toBe('A  B');
    expect(gate.finish()).toBe('');
  });

  it('leaves a bare mention of the protocol readable', () => {
    // No call body follows the opener, so this is a sentence about the tool
    // protocol, not an action that was cut off.
    const gate = new ToolCallTextGate();
    expect(gate.push('Write <tool_call> to call a tool.')).toBe('Write <tool_call> to call a tool.');
  });

  it('withholds a block after prose exactly as it withholds one before it', () => {
    // Whether the loop will execute the call is not the user's problem: the
    // markup must not be shown either way.
    const gate = new ToolCallTextGate();
    const head = 'Updating the plan now.\n<tool_call>\n<function=update_plan>\n<parameter=steps>\n[{"id":"a"';
    expect(gate.push(head)).toBe('Updating the plan now.\n');
    expect(gate.finish()).toBe('');
  });
});
