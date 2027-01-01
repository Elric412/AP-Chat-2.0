/**
 * Server-side synthesiser for the execution compiler.
 *
 * It only proposes file content. The compiler validates the shape and
 * recompiles it deterministically, so a model cannot create a run, add an
 * artifact the user did not ask for, or mark work verified.
 *
 * Keys are resolved from the caller's stored credentials (with the same
 * environment fallback the executors use); the browser never supplies a key
 * for this path.
 */

import { getAdapter } from '../../adapters/registry';
import { DEFAULT_PARAMETERS } from '../../constants/default-parameters';
import { findModel } from '../../constants/model-registry';
import type { DeliverableSynthesizer, SynthesisRequest } from '../../execution/synthesis';
import type { ModelEntry } from '../../types/models';
import { serverCredentials } from '../security/credentials';

const FALLBACK_MODELS = ['gemini-3.1-flash-lite', 'gpt-4o-mini', 'claude-3-5-sonnet-20241022'];
const MAX_RESPONSE_CHARS = 600_000;

function candidateModels(): ModelEntry[] {
  const preferred = process.env.EXECUTION_SYNTHESIS_MODEL?.trim();
  const ids = preferred ? [preferred, ...FALLBACK_MODELS] : FALLBACK_MODELS;
  const seen = new Set<string>();
  const models: ModelEntry[] = [];
  for (const id of ids) {
    const model = findModel(id);
    if (!model || seen.has(model.id)) continue;
    seen.add(model.id);
    models.push(model);
  }
  return models;
}

function synthesisPrompt(input: SynthesisRequest): string {
  const constraints = input.constraints.length > 0
    ? `\nConstraints:\n${input.constraints.map((constraint) => `- ${constraint}`).join('\n')}`
    : '';
  return [
    'You are drafting file contents for a durable execution plan.',
    'Return only a JSON object with this exact shape:',
    '{"deliverables":[{"path":"relative/path.ext","content":"full file content"}]}',
    'Rules:',
    '- Produce exactly one entry for each requested path, using that exact path.',
    '- Content must be complete and self-contained, not a description or placeholder.',
    '- Do not add paths, fields, acceptance criteria or commentary.',
    '- Do not wrap the JSON in markdown fences.',
    '',
    `Request:\n${input.request}`,
    `Requested paths:\n${input.paths.map((path) => `- ${path}`).join('\n')}`,
    input.questions.length > 0 ? `The compiler asked:\n${input.questions.map((question) => `- ${question}`).join('\n')}` : '',
    constraints,
  ]
    .filter(Boolean)
    .join('\n');
}

function parseJson(text: string): unknown {
  const cleaned = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  if (!cleaned) throw new Error('the model returned an empty response');
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  const candidate = start >= 0 && end > start ? cleaned.slice(start, end + 1) : cleaned;
  return JSON.parse(candidate);
}

export function createModelDeliverableSynthesizer(userId: string): DeliverableSynthesizer {
  return async (input, signal) => {
    const models = candidateModels();
    let model: ModelEntry | null = null;
    let apiKey: string | null = null;
    for (const candidate of models) {
      const key = serverCredentials.resolveApiKey(candidate.providerId, userId);
      if (key && key.trim()) {
        model = candidate;
        apiKey = key.trim();
        break;
      }
    }
    if (!model || !apiKey) {
      throw new Error(
        'no synthesis model credential is configured; add a provider key in Settings or set EXECUTION_SYNTHESIS_MODEL',
      );
    }
    const adapter = getAdapter(model.providerId);
    if (!adapter) throw new Error(`no adapter is registered for ${model.providerId}`);

    let text = '';
    const stream = adapter.stream(apiKey, {
      model: model.id,
      messages: [{ role: 'user', content: [{ type: 'text', text: synthesisPrompt(input) }] }],
      parameters: {
        ...DEFAULT_PARAMETERS,
        temperature: 0.2,
        maxOutputTokens: Math.min(8_000, model.maxOutputTokens),
        thinkingEnabled: false,
      },
      signal,
      webSearchEnabled: false,
    });
    for await (const event of stream) {
      if (signal.aborted) throw new Error('synthesis timed out');
      if (event.type === 'delta_text' && event.content) {
        text += event.content;
        if (text.length > MAX_RESPONSE_CHARS) throw new Error('the model response exceeded the synthesis size limit');
      } else if (event.type === 'error') {
        throw new Error(event.error?.message || `${model.providerId} returned a stream error`);
      }
    }
    return parseJson(text);
  };
}
