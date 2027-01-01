/**
 * Real-provider smoke tests.
 *
 * These are the only tests that touch a live model API. They are double-gated:
 * `RUN_PROVIDER_SMOKE=1` must be set, and the provider's key must be present.
 * Without both, every case is skipped — the deterministic suites cover the
 * loop's behaviour, and this file only proves the wire format works against
 * real providers.
 *
 *   RUN_PROVIDER_SMOKE=1 OPENAI_API_KEY=… ANTHROPIC_API_KEY=… GEMINI_API_KEY=… \
 *     npx vitest run src/test/provider-smoke.test.ts
 *
 * Add `RECORD_PROVIDER_TRANSCRIPTS=1` to also write the normalized event stream
 * to `src/test/fixtures/provider-transcripts/<provider>-tool-call.json`, which
 * `provider-transcripts.test.ts` replays in CI without credentials.
 *
 * Model ids can be overridden with SMOKE_<PROVIDER>_MODEL when a default has
 * been retired upstream.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';
import type { ProviderId } from '../types/models';
import type { ToolCall } from '../types/messages';
import { getAdapter } from '../adapters/registry';
import { recordTranscript, serializeTranscript } from '../agent/transcript';
import { LOOKUP_CODE, LOOKUP_REQUEST, lookupTool } from './support/tool-call-case';
import { runAgent } from '../agent/runner';

const SMOKE_ENABLED = process.env.RUN_PROVIDER_SMOKE === '1';
const RECORD_ENABLED = process.env.RECORD_PROVIDER_TRANSCRIPTS === '1';
const TRANSCRIPT_DIR = process.env.PROVIDER_TRANSCRIPT_DIR
  ?? path.resolve(process.cwd(), 'src/test/fixtures/provider-transcripts');

interface ProviderCase {
  provider: ProviderId;
  model: string;
  apiKey: string | undefined;
}

const CASES: ProviderCase[] = [
  { provider: 'openai', model: process.env.SMOKE_OPENAI_MODEL ?? 'gpt-4o-mini', apiKey: process.env.OPENAI_API_KEY },
  { provider: 'anthropic', model: process.env.SMOKE_ANTHROPIC_MODEL ?? 'claude-3-5-haiku-20241022', apiKey: process.env.ANTHROPIC_API_KEY },
  { provider: 'google', model: process.env.SMOKE_GOOGLE_MODEL ?? 'gemini-2.0-flash', apiKey: process.env.GEMINI_API_KEY ?? process.env.GOOGLE_API_KEY },
  { provider: 'mistral', model: process.env.SMOKE_MISTRAL_MODEL ?? 'mistral-small-latest', apiKey: process.env.MISTRAL_API_KEY },
  { provider: 'groq', model: process.env.SMOKE_GROQ_MODEL ?? 'llama-3.1-8b-instant', apiKey: process.env.GROQ_API_KEY },
  { provider: 'cohere', model: process.env.SMOKE_COHERE_MODEL ?? 'command-r', apiKey: process.env.COHERE_API_KEY },
  { provider: 'together', model: process.env.SMOKE_TOGETHER_MODEL ?? 'meta-llama/Meta-Llama-3.1-8B-Instruct-Turbo', apiKey: process.env.TOGETHER_API_KEY },
  { provider: 'ollama', model: process.env.SMOKE_OLLAMA_MODEL ?? 'llama3.1', apiKey: process.env.OLLAMA_API_KEY ?? 'ollama' },
  { provider: 'kimi', model: process.env.SMOKE_KIMI_MODEL ?? 'moonshot-v1-8k', apiKey: process.env.KIMI_API_KEY ?? process.env.MOONSHOT_API_KEY },
  { provider: 'openrouter', model: process.env.SMOKE_OPENROUTER_MODEL ?? 'openai/gpt-4o-mini', apiKey: process.env.OPENROUTER_API_KEY },
  { provider: 'opencode', model: process.env.SMOKE_OPENCODE_MODEL ?? 'gpt-4o-mini', apiKey: process.env.OPENCODE_API_KEY ?? process.env.OPENAI_API_KEY },
];

describe.skipIf(!SMOKE_ENABLED)('real provider tool calling', () => {
  for (const testCase of CASES) {
    it.skipIf(!testCase.apiKey)(
      `${testCase.provider} calls a tool and uses its result`,
      async () => {
        const calls: ToolCall[] = [];
        const recorder = RECORD_ENABLED
          ? recordTranscript(getAdapter(testCase.provider), {
            provider: testCase.provider,
            model: testCase.model,
          })
          : null;

        const controller = new AbortController();
        const result = await runAgent({
          provider: testCase.provider,
          model: testCase.model,
          parameters: { ...DEFAULT_PARAMETERS, temperature: 0 },
          messages: [
            { role: 'system', content: [{ type: 'text', text: 'You are a precise assistant. Use tools when asked.' }] },
            { role: 'user', content: [{ type: 'text', text: LOOKUP_REQUEST }] },
          ],
          tools: [lookupTool(calls)],
          context: { conversationId: null, signal: controller.signal, emit: () => undefined },
          maxIterations: 3,
          nativeTools: true,
          resolveApiKey: async () => testCase.apiKey ?? null,
          ...(recorder ? { adapter: recorder.adapter } : {}),
          signal: controller.signal,
        });

        expect(calls.length).toBeGreaterThan(0);
        expect(calls[0].arguments).toMatchObject({ id: '42' });
        expect(result.invocations.every((record) => record.status === 'success')).toBe(true);
        expect(result.text).toContain(LOOKUP_CODE);

        if (recorder) {
          fs.mkdirSync(TRANSCRIPT_DIR, { recursive: true });
          const file = path.join(TRANSCRIPT_DIR, `${testCase.provider}-tool-call.json`);
          fs.writeFileSync(file, serializeTranscript(recorder.transcript), 'utf8');
          // A recording with no tool call would replay as a fixture that cannot
          // assert anything, so never leave that on disk.
          expect(recorder.transcript.turns.length).toBeGreaterThan(1);
        }
      },
      120_000,
    );
  }
});
