/**
 * Server-side multi-model review.
 *
 * Independent proposals come from models on different providers, all asked the
 * same question at the same time. The decision is made by `assessConsensus`
 * from the caller's evidence checks, not from agreement between models.
 *
 * A model that fails is reported as unavailable; its silence is never counted
 * as abstention. Keys come from the caller's stored credentials, the same
 * resolution the executors use.
 */

import { getAdapter } from '../../adapters/registry';
import { DEFAULT_PARAMETERS } from '../../constants/default-parameters';
import { findModel } from '../../constants/model-registry';
import {
  assessConsensus,
  type ConsensusResult,
  type EvidenceCheck,
  type ModelProposal,
  type ProposalClaim,
} from '../../intelligence/consensus';
import type { ModelEntry, ProviderId } from '../../types/models';
import { serverCredentials } from '../security/credentials';

const FALLBACK_MODELS = ['gemini-3.1-flash-lite', 'gpt-4o-mini', 'claude-3-5-sonnet-20241022'];
const MAX_MODELS = 3;
const MAX_CLAIMS = 12;
const MAX_RESPONSE_CHARS = 120_000;

export class ConsensusUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConsensusUnavailableError';
  }
}

export type ConsensusCandidate = Pick<ModelEntry, 'id' | 'providerId' | 'maxOutputTokens'>;

export type Propose = (
  candidate: ConsensusCandidate,
  apiKey: string,
  question: string,
  signal: AbortSignal,
) => Promise<string>;

export interface CollectOptions {
  candidates?: readonly ConsensusCandidate[];
  propose?: Propose;
  resolveApiKey?: (providerId: ProviderId, userId: string) => string | null;
  signal?: AbortSignal;
}

export interface ConsensusResponse {
  result: ConsensusResult;
  proposals: ModelProposal[];
  /** Models that were asked but produced nothing usable. */
  unavailable: string[];
}

export function proposalPrompt(question: string): string {
  return [
    'Answer the question as a short list of checkable claims.',
    'Return only JSON with this exact shape:',
    '{"claims":[{"text":"one claim","kind":"fact"}]}',
    'Rules:',
    '- 3 to 6 claims, each a single sentence that can be checked against evidence.',
    '- "kind" is "fact" or "recommendation".',
    '- Do not include reasoning, sources, markdown fences or commentary.',
    '',
    `Question:\n${question}`,
  ].join('\n');
}

function parseJson(text: string): unknown {
  const cleaned = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  if (!cleaned) throw new Error('the model returned an empty response');
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  const candidate = start >= 0 && end > start ? cleaned.slice(start, end + 1) : cleaned;
  return JSON.parse(candidate);
}

/**
 * Keep only claims that a person could check. Anything else is dropped rather
 * than repaired, and a proposal with no usable claim is null.
 */
export function parseProposal(text: string, candidate: ConsensusCandidate): ModelProposal | null {
  let body: unknown;
  try {
    body = parseJson(text);
  } catch {
    return null;
  }
  const entries = Array.isArray(body)
    ? body
    : body && typeof body === 'object' && Array.isArray((body as { claims?: unknown }).claims)
      ? (body as { claims: unknown[] }).claims
      : [];
  const claims: ProposalClaim[] = [];
  for (const [index, entry] of entries.entries()) {
    if (claims.length >= MAX_CLAIMS) break;
    if (!entry || typeof entry !== 'object') continue;
    const value = entry as { text?: unknown; kind?: unknown };
    if (typeof value.text !== 'string') continue;
    const textValue = value.text.replace(/\s+/g, ' ').trim();
    if (textValue.length < 5 || textValue.length > 400) continue;
    claims.push({
      id: `${candidate.id}-${index}`,
      text: textValue,
      kind: value.kind === 'recommendation' ? 'recommendation' : 'fact',
    });
  }
  if (claims.length === 0) return null;
  return { modelId: candidate.id, provider: candidate.providerId, claims };
}

function defaultCandidates(): ConsensusCandidate[] {
  const models: ConsensusCandidate[] = [];
  const seen = new Set<string>();
  for (const id of FALLBACK_MODELS) {
    const model = findModel(id);
    if (!model || seen.has(model.id)) continue;
    seen.add(model.id);
    models.push({ id: model.id, providerId: model.providerId, maxOutputTokens: model.maxOutputTokens });
  }
  return models;
}

async function streamProposal(
  candidate: ConsensusCandidate,
  apiKey: string,
  question: string,
  signal: AbortSignal,
): Promise<string> {
  const adapter = getAdapter(candidate.providerId);
  if (!adapter) throw new Error(`no adapter is registered for ${candidate.providerId}`);
  let text = '';
  const stream = adapter.stream(apiKey, {
    model: candidate.id,
    messages: [{ role: 'user', content: [{ type: 'text', text: proposalPrompt(question) }] }],
    parameters: {
      ...DEFAULT_PARAMETERS,
      temperature: 0.2,
      maxOutputTokens: Math.min(2_000, candidate.maxOutputTokens),
      thinkingEnabled: false,
    },
    signal,
    webSearchEnabled: false,
  });
  for await (const event of stream) {
    if (signal.aborted) throw new Error('consensus request timed out');
    if (event.type === 'delta_text' && event.content) {
      text += event.content;
      if (text.length > MAX_RESPONSE_CHARS) throw new Error('the model response exceeded the size limit');
    } else if (event.type === 'error') {
      throw new Error(event.error?.message || `${candidate.providerId} returned a stream error`);
    }
  }
  return text;
}

/**
 * Ask up to three providers independently, then assess the claims against the
 * caller's evidence. No proposal is retried with another model's answer in
 * context.
 */
export async function collectConsensus(
  userId: string,
  input: { question: string; evidence: readonly EvidenceCheck[] },
  options: CollectOptions = {},
): Promise<ConsensusResponse> {
  const resolveApiKey =
    options.resolveApiKey ?? ((providerId: ProviderId, user: string) => serverCredentials.resolveApiKey(providerId, user));
  const propose = options.propose ?? streamProposal;
  const candidates = (options.candidates ?? defaultCandidates()).slice(0, MAX_MODELS);

  const usable = candidates
    .map((candidate) => ({ candidate, apiKey: resolveApiKey(candidate.providerId, userId) }))
    .filter((entry): entry is { candidate: ConsensusCandidate; apiKey: string } => Boolean(entry.apiKey && entry.apiKey.trim()));
  if (usable.length === 0) {
    throw new ConsensusUnavailableError(
      'no provider credential is configured for multi-model review; add a key in Settings',
    );
  }

  const signal = options.signal ?? new AbortController().signal;
  const outcomes = await Promise.allSettled(
    usable.map(async ({ candidate, apiKey }) => {
      const text = await propose(candidate, apiKey, input.question, signal);
      const proposal = parseProposal(text, candidate);
      if (!proposal) throw new Error('no usable claim was returned');
      return proposal;
    }),
  );

  const proposals: ModelProposal[] = [];
  const unavailable: string[] = [];
  outcomes.forEach((outcome, index) => {
    if (outcome.status === 'fulfilled') proposals.push(outcome.value);
    else unavailable.push(usable[index].candidate.id);
  });

  if (proposals.length === 0) {
    throw new ConsensusUnavailableError('no model returned a usable proposal; nothing was assessed');
  }

  return { result: assessConsensus(proposals, input.evidence), proposals, unavailable };
}

/** Runtime validation for the route's evidence list. */
export function parseEvidence(value: unknown): EvidenceCheck[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error('evidence must be an array');
  if (value.length > 20) throw new Error('evidence is limited to 20 entries');
  return value.map((entry, index) => {
    if (!entry || typeof entry !== 'object') throw new Error(`evidence[${index}] must be an object`);
    const record = entry as Record<string, unknown>;
    const claim = typeof record.claim === 'string' ? record.claim.trim() : '';
    const method = typeof record.method === 'string' ? record.method.trim() : '';
    const reference = typeof record.reference === 'string' ? record.reference.trim() : '';
    if (claim.length < 3 || claim.length > 400) throw new Error(`evidence[${index}].claim is required`);
    if (method.length < 1 || method.length > 120) throw new Error(`evidence[${index}].method is required`);
    if (reference.length < 1 || reference.length > 300) throw new Error(`evidence[${index}].reference is required`);
    if (record.result !== 'supports' && record.result !== 'refutes' && record.result !== 'inconclusive') {
      throw new Error(`evidence[${index}].result must be supports, refutes or inconclusive`);
    }
    return { claim, method, reference, result: record.result };
  });
}
