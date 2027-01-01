// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';
import type { AgentTool } from '../agent/types';
import type { StreamMessage } from '../adapters/types';
import type { ToolDefinition } from '../types/tools';
import type { ToolCall, ToolResult } from '../types/messages';
import {
  DISCOVERY_TOOL_NAME,
  createDisclosure,
  discoverTools,
  planToolDisclosure,
  toolProfileFromEnv,
  withheldToolMessage,
} from '../tools/disclosure';
import { getToolDefinition } from '../tools/registry';

// ─── Deterministic provider edge ─────────────────────────────────────
// Only the provider is fake: the loop, validation, disclosure gate and tool
// dispatch are the runner's real ones.
const harness = vi.hoisted(() => ({
  turns: [] as Array<{ text?: string; toolCalls?: Array<{ id: string; toolName: string; arguments: unknown }> }>,
  wireTools: [] as Array<Array<{ name?: string; function?: { name?: string } }>>,
}));

vi.mock('../adapters/registry', () => ({
  getAdapter: () => ({
    providerId: 'openai',
    validateKey: async () => true,
    async *stream(_key: string, request: { tools?: Array<{ name?: string; function?: { name?: string } }> }) {
      harness.wireTools.push(request.tools ?? []);
      const turn = harness.turns.shift();
      if (!turn) {
        yield { type: 'delta_text', content: 'No more scripted turns.' };
        return;
      }
      if (turn.text) yield { type: 'delta_text', content: turn.text };
      for (const call of turn.toolCalls ?? []) {
        yield { type: 'tool_call', toolCall: call };
      }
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

function definition(name: string): ToolDefinition {
  const found = getToolDefinition(name);
  if (!found) throw new Error(`missing registry tool ${name}`);
  return found;
}

function tool(name: string, execute: (call: ToolCall) => Promise<ToolResult> | ToolResult): AgentTool {
  return {
    definition: definition(name),
    execute: async (call) => execute(call),
  };
}

function run(tools: AgentTool[], overrides: Partial<Parameters<typeof runAgent>[0]> = {}) {
  const controller = new AbortController();
  return runAgent({
    provider: 'openai',
    model: 'test-model',
    parameters: DEFAULT_PARAMETERS,
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'test' }] },
      { role: 'user', content: [{ type: 'text', text: 'edit the file' }] },
    ],
    tools,
    context: { conversationId: 'conv-disclosure', signal: controller.signal, emit: () => undefined },
    maxIterations: 6,
    nativeTools: true,
    signal: controller.signal,
    ...overrides,
  });
}

function wireNames(turn: number): string[] {
  return (harness.wireTools[turn] ?? []).map((entry) => entry.function?.name ?? entry.name ?? '');
}

function harnessPlan() {
  return planToolDisclosure({
    definitions: [definition('update_plan'), definition('read_file'), definition('edit_file'), definition('web_open')],
    profile: 'disclosed',
  });
}

afterEach(() => {
  harness.turns = [];
  harness.wireTools = [];
});

describe('tool disclosure plan', () => {
  it('the full profile offers every authorized tool and injects no discovery tool', () => {
    const definitions = [definition('read_file'), definition('edit_file')];
    const plan = planToolDisclosure({ definitions, profile: 'full' });
    expect(plan.offered.map((d) => d.name)).toEqual(['read_file', 'edit_file']);
    expect(plan.withheld).toEqual([]);
    expect(createDisclosure(plan)).toBeNull();
    expect(plan.offered.some((d) => d.name === DISCOVERY_TOOL_NAME)).toBe(false);
  });

  it('the disclosed profile keeps core tools, withholds the rest and offers discovery', () => {
    const plan = harnessPlan();
    expect(plan.offered.map((d) => d.name)).toEqual(
      expect.arrayContaining([DISCOVERY_TOOL_NAME, 'update_plan', 'read_file', 'edit_file']),
    );
    expect(plan.withheld.map((d) => d.name)).toEqual(['web_open']);
    const disclosure = createDisclosure(plan);
    expect(disclosure?.withholds).toEqual(['web_open']);
  });

  it('is opt-in: full is the default and only an explicit opt-in discloses', () => {
    expect(toolProfileFromEnv({})).toBe('full');
    expect(toolProfileFromEnv({ AP_CHAT_TOOL_PROFILE: 'full' })).toBe('full');
    expect(toolProfileFromEnv({ AP_CHAT_TOOL_PROFILE: 'DISCLOSED' })).toBe('disclosed');
    expect(toolProfileFromEnv({ AP_CHAT_TOOL_PROFILE: 'yes' })).toBe('full');
  });
});

describe('deterministic discovery', () => {
  it('reveals matching tools with their real cards and nothing else', () => {
    const plan = harnessPlan();
    const found = discoverTools(plan, 'open a web page', 8);
    expect(found.names).toContain('web_open');
    expect(found.names).not.toContain('read_file');
    expect(found.text).toMatch(/Revealed \d+ tool/);
    expect(found.text).toContain('web_open');
    // The card is the registry's contract, not a paraphrase.
    expect(found.text).toMatch(/url|page|open/i);
  });

  it('names the boundary and the next step when nothing matches', () => {
    const found = discoverTools(harnessPlan(), 'send an email', 8);
    expect(found.names).toEqual([]);
    expect(found.text).toMatch(/No withheld tool matches/);
    expect(found.text).toMatch(/Call find_tools again|continue with the tools/);
  });

  it('the withheld-call message is actionable', () => {
    // Same contract as the baseline harness: names the boundary and the action.
    const text = withheldToolMessage('edit_file');
    expect(text).toMatch(/not run|withheld/i);
    expect(text).toMatch(new RegExp(`Call ${DISCOVERY_TOOL_NAME}`));
  });
});

describe('runner enforcement', () => {
  it('does not put withheld schemas on the wire, and reveals one on discovery', async () => {
    const plan = harnessPlan();
    const disclosure = createDisclosure(plan);
    let opens = 0;
    const tools = [
      tool('update_plan', () => ({ toolCallId: 'x', output: 'ok', isError: false })),
      tool('read_file', () => ({ toolCallId: 'x', output: 'a,b', isError: false })),
      tool('edit_file', () => ({ toolCallId: 'x', output: 'edited', isError: false })),
      tool('web_open', (call) => {
        opens += 1;
        return { toolCallId: call.id, output: 'page', isError: false };
      }),
    ];

    harness.turns = [
      { toolCalls: [{ id: 'c1', toolName: 'web_open', arguments: { url: 'https://example.com' } }] },
      { toolCalls: [{ id: 'c2', toolName: DISCOVERY_TOOL_NAME, arguments: { query: 'open a web page' } }] },
      { toolCalls: [{ id: 'c3', toolName: 'web_open', arguments: { url: 'https://example.com' } }] },
      { text: 'Done.' },
    ];

    const seen: Array<{ name: string; isError: boolean; output: string }> = [];
    const result = await run(tools, {
      disclosure: disclosure ?? undefined,
      context: {
        conversationId: 'conv-disclosure',
        signal: new AbortController().signal,
        emit: (event) => {
          if (event.type === 'tool_result') {
            seen.push({
              name: event.result.toolCallId,
              isError: event.result.isError,
              output: typeof event.result.output === 'string' ? event.result.output : JSON.stringify(event.result.output),
            });
          }
        },
      },
    });

    // Turn 1: the model sees the core set (including editing) and discovery,
    // never the withheld one.
    expect(wireNames(0)).toEqual(expect.arrayContaining(['read_file', 'edit_file', DISCOVERY_TOOL_NAME]));
    expect(wireNames(0)).not.toContain('web_open');
    // Turn 2 is still before discovery, so the withheld schema is absent.
    expect(wireNames(1)).not.toContain('web_open');
    // Turn 3 follows the discovery call, so it is offered.
    expect(wireNames(2)).toContain('web_open');

    expect(opens).toBe(1);
    expect(seen[0]?.isError).toBe(true);
    expect(seen[0]?.output).toMatch(new RegExp(DISCOVERY_TOOL_NAME));
    expect(seen[1]?.isError).toBe(false);
    expect(seen[1]?.output).toContain('web_open');
    expect(seen[2]?.isError).toBe(false);
    expect(result.text).toContain('Done.');
  });
});
