/**
 * Mode benchmark — offline, deterministic baseline and regression guard.
 *
 * The product claims are about execution cost: how many provider requests a
 * turn makes, how much local work happens before the request, and how large the
 * prompt is per mode. Those are measurable without a key or a network, so this
 * script measures them against a scripted adapter and fails when a Chat turn
 * starts making more than one request.
 *
 * Run: npm run bench:modes
 *
 * It does NOT measure provider time-to-first-token (that is the provider's),
 * search quality or task success — those need live providers and are the
 * remaining benchmark work.
 */

import { performance } from 'node:perf_hooks';
import { runAgent, runChatTurn } from '../src/agent/runner';
import { composeSystemPrompt } from '../src/agent/system-prompt';
import { MODE_RUNTIME_PROFILES } from '../src/lib/mode-runtime';
import { planPromptCache } from '../src/engine/prompt-cache';
import { estimateJsonTokens } from '../src/lib/token-accounting';
import { selectTools, providerToolSchemas } from '../src/tools/registry';
import { DEFAULT_PARAMETERS } from '../src/constants/default-parameters';
import type { AgentRunRequest } from '../src/agent/types';
import type { ProviderAdapter, StreamMessage } from '../src/adapters/types';

const ANSWER_CHUNKS = Array.from({ length: 20 }, (_, i) => ` token${i}`);
const ACTION_ANSWER = 'The project is built with Vite and tested on every commit.';

interface Counters {
  requests: number;
}

function adapter(counters: Counters, answer: string): ProviderAdapter {
  return {
    providerId: 'openai',
    async *stream() {
      counters.requests += 1;
      for (const chunk of ANSWER_CHUNKS) yield { type: 'delta_text', content: chunk };
      if (answer) yield { type: 'delta_text', content: answer };
      yield {
        type: 'usage',
        usage: { inputTokens: 400, outputTokens: 60, thinkingTokens: 0, cachedTokens: 0, totalTokens: 460 },
      };
      yield { type: 'message_end', finishReason: 'stop' };
    },
    async validateKey() {
      return true;
    },
  };
}

const MESSAGES: StreamMessage[] = [
  { role: 'system', content: [{ type: 'text', text: 'You are a helpful assistant.' }] },
  { role: 'user', content: [{ type: 'text', text: 'Explain lexical scope briefly.' }] },
];

function request(fake: ProviderAdapter, answer: string): AgentRunRequest {
  const controller = new AbortController();
  return {
    provider: 'openai',
    model: 'gpt-5.2',
    parameters: { ...DEFAULT_PARAMETERS },
    messages: MESSAGES,
    tools: [],
    context: { conversationId: 'bench', signal: controller.signal, emit: () => {} },
    maxIterations: 1,
    nativeTools: true,
    adapter: fake,
    resolveApiKey: async () => 'bench-key',
    signal: controller.signal,
  };
}

async function measure(runs: number, fn: () => Promise<unknown>): Promise<{ medianMs: number; totalMs: number }> {
  const samples: number[] = [];
  for (let i = 0; i < runs; i += 1) {
    const started = performance.now();
    await fn();
    samples.push(performance.now() - started);
  }
  samples.sort((a, b) => a - b);
  return {
    medianMs: Number(samples[Math.floor(samples.length / 2)].toFixed(2)),
    totalMs: Number(samples.reduce((sum, value) => sum + value, 0).toFixed(1)),
  };
}

function tokens(text: string): number {
  return Math.ceil(text.length / 4);
}

function promptTokens(mode: 'chat' | 'agent', toolNames: string[]): number {
  return tokens(composeSystemPrompt('', {
    mode,
    toolNames,
    modelLabel: 'GPT-5.2',
    hasSkills: false,
    compact: false,
    datePlacement: 'turn',
    timeZone: 'UTC',
    maxSteps: mode === 'agent' ? 12 : 4,
  }));
}

async function main(): Promise<void> {
  const RUNS = 25;
  const failures: string[] = [];

  console.log('\n=== Mode runtime profiles ===');
  for (const profile of Object.values(MODE_RUNTIME_PROFILES)) {
    console.log(
      `${profile.mode.padEnd(9)} runtime=${profile.runtime.padEnd(9)} tools=${profile.toolExposure.padEnd(5)}` +
      ` singleRequest=${String(profile.singleRequest).padEnd(5)} intelligence=${String(profile.intelligence).padEnd(5)}` +
      ` verification=${profile.verification}`,
    );
  }

  console.log('\n=== Chat: provider requests per turn ===');
  const fastCounters: Counters = { requests: 0 };
  const fast = adapter(fastCounters, '');
  const fastTiming = await measure(RUNS, () => runChatTurn(request(fast, '')));
  console.log(`chat fast path    requests/turn=${(fastCounters.requests / RUNS).toFixed(1)}  median=${fastTiming.medianMs}ms`);
  if (fastCounters.requests !== RUNS) {
    failures.push(`chat fast path made ${fastCounters.requests} requests for ${RUNS} turns (expected 1 per turn)`);
  }

  const loopCounters: Counters = { requests: 0 };
  const loop = adapter(loopCounters, '');
  const loopTiming = await measure(RUNS, () => runAgent(request(loop, '')));
  console.log(`chat agent loop   requests/turn=${(loopCounters.requests / RUNS).toFixed(1)}  median=${loopTiming.medianMs}ms`);
  if (loopCounters.requests !== RUNS) {
    failures.push(`tool-less agent loop made ${loopCounters.requests} requests for ${RUNS} turns (expected 1 per turn)`);
  }

  console.log('\n=== Chat: answers that mention work-like verbs ===');
  const actionCounters: Counters = { requests: 0 };
  const actionAdapter = adapter(actionCounters, ACTION_ANSWER);
  const actionResult = await runAgent(request(actionAdapter, ACTION_ANSWER));
  console.log(`requests=${actionCounters.requests}  partialSuffix=${actionResult.text.includes('[Partial answer')}`);
  if (actionCounters.requests !== 1) {
    failures.push(`an ordinary answer mentioning "built"/"tested" made ${actionCounters.requests} requests (expected 1)`);
  }
  if (actionResult.text.includes('[Partial answer')) {
    failures.push('an ordinary answer was stamped with a non-model "[Partial answer]" block');
  }

  console.log('\n=== Prompt budget (system instructions only, ~tokens) ===');
  const chatPrompt = promptTokens('chat', []);
  const chatSearchPrompt = promptTokens('chat', ['web_search', 'web_open', 'web_find']);
  const agentPrompt = promptTokens('agent', [
    'run_code', 'run_shell', 'install_package', 'view_file', 'read_file', 'write_file',
    'edit_file', 'list_files', 'reset_sandbox', 'run_skill_script', 'web_search', 'web_open',
  ]);
  console.log(`chat (no tools)     ~${chatPrompt}`);
  console.log(`chat (web tools)    ~${chatSearchPrompt}`);
  console.log(`agent (12 tools)    ~${agentPrompt}`);
  console.log(`agent/chat ratio    ${(agentPrompt / chatPrompt).toFixed(2)}x`);

  if (chatPrompt > agentPrompt) {
    failures.push('the chat prompt is larger than the agent prompt');
  }

  console.log('\n=== Prompt-prefix caching (stable prefix per mode) ===');
  const chatSchemas = providerToolSchemas('anthropic', selectTools({
    sandboxEnabled: false, webSearchEnabled: true, surface: 'server', memoryEnabled: true, agentMode: false,
  }).definitions);
  const agentSchemas = providerToolSchemas('anthropic', selectTools({
    sandboxEnabled: true, webSearchEnabled: true, surface: 'server', memoryEnabled: true, agentMode: true,
  }).definitions);
  const cases = [
    { label: 'chat', systemTokens: chatPrompt, toolTokens: estimateJsonTokens(chatSchemas) },
    { label: 'agent', systemTokens: agentPrompt, toolTokens: estimateJsonTokens(agentSchemas) },
  ];
  for (const item of cases) {
    const plan = planPromptCache({ providerId: 'anthropic', systemTokens: item.systemTokens, toolTokens: item.toolTokens });
    console.log(
      `${item.label.padEnd(9)} prefix≈${plan.stableTokens} tokens ` +
      `(system ${item.systemTokens} + tools ${item.toolTokens}) -> ` +
      (plan.annotate ? `cached (${plan.breakpoints.join(', ')})` : `not cached: ${plan.reason ?? 'automatic'}`),
    );
  }

  console.log('\n=== Summary ===');
  console.log(`chat turn overhead vs loop: ${(loopTiming.medianMs - fastTiming.medianMs).toFixed(2)}ms median (local, scripted adapter)`);
  console.log(`provider requests per simple chat turn: 1`);

  if (failures.length > 0) {
    console.error('\nFAILED:');
    for (const failure of failures) console.error(` - ${failure}`);
    process.exitCode = 1;
    return;
  }
  console.log('\nAll mode benchmark guards passed.');
}

void main();
