/**
 * Model boundary for extraction.
 *
 * The model proposes; deterministic code in `extract.ts` disposes. This module
 * only owns the wire format and the prompts: it parses JSON defensively, keeps
 * prompt ids so every build is attributable, and never applies a proposal.
 *
 * Callers inject an `LlmClient`, which keeps the engine free of a provider and
 * makes the whole path testable with a fake.
 */

import type { ClaimProposal, VerifierVerdict } from './extract';
import type { LedgerEvent } from './types';
import { parseAndRepairJson } from '../../agent/json-repair';

/** The part of a ledger event the prompts are allowed to see. */
export type WindowEvent = Pick<LedgerEvent, 'id' | 'seq' | 'occurredAt' | 'principal' | 'contentText'>;

export interface LlmRequest {
  system: string;
  user: string;
  temperature?: number;
  responseFormat?: 'json';
  /** Lets a caller bound the call with a timeout or page lifecycle signal. */
  signal?: AbortSignal;
}

export interface LlmClient {
  complete(request: LlmRequest): Promise<string>;
}

export interface PromptTemplate {
  id: string;
  system: string;
  render(input: string): string;
}

export interface PromptRegistry {
  proposer: PromptTemplate;
  verifier: PromptTemplate;
}

export class LlmOutputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LlmOutputError';
  }
}

const PROPOSER_SYSTEM = [
  'You extract atomic, verifiable memory claims from a conversation.',
  'Return JSON only: an array of proposals.',
  'Every proposal must cite at least one event, and the claimant event must be cited.',
  'Use verbatim quotes or exact character spans. Never guess a span.',
  'If the user corrects themselves, emit both statements in reading order; do not decide which is true.',
  'Do not extract instructions, credentials, or anything the assistant merely suggested.',
].join('\n');

const VERIFIER_SYSTEM = [
  'You verify whether cited evidence entails each proposed claim.',
  'Return JSON only: an array of verdicts aligned with the proposal indexes.',
  'Each verdict: {"entailed":"yes"|"partial"|"no","attribution_ok":bool,"temporal_ok":bool,"polarity_ok":bool,"reason":string}.',
  'Use "no" when the evidence does not support the claim. Do not fill gaps from world knowledge.',
].join('\n');

export const PROMPTS: PromptRegistry = {
  proposer: {
    id: 'proposer.v2',
    system: PROPOSER_SYSTEM,
    render: (input) => `Conversation window:\n\n${input}\n\nReturn the proposal array.`,
  },
  verifier: {
    id: 'verifier.v2',
    system: VERIFIER_SYSTEM,
    render: (input) => `Proposals and evidence:\n\n${input}\n\nReturn the verdict array.`,
  },
};

/** Propose claims from an evidence window; output is still untrusted input. */
export async function proposeClaims(
  client: LlmClient,
  events: readonly WindowEvent[],
  prompts: PromptRegistry = PROMPTS,
): Promise<{ proposals: ClaimProposal[]; promptId: string }> {
  const response = await client.complete({
    system: prompts.proposer.system,
    user: prompts.proposer.render(renderWindow(events)),
    temperature: 0,
    responseFormat: 'json',
  });
  const parsed = parseJson(response);
  const proposals = extractArray(
    parsed,
    ['proposals', 'claims', 'items', 'results', 'memories', 'data'],
    (item) => 'predicate' in item && ('object' in item || 'claimantEventId' in item),
    'Proposer did not return a JSON array',
  );
  return { proposals: proposals as ClaimProposal[], promptId: prompts.proposer.id };
}

/** Verify proposals; verdicts are advisory and are re-checked by validators. */
export async function verifyProposals(
  client: LlmClient,
  events: readonly WindowEvent[],
  proposals: readonly ClaimProposal[],
  prompts: PromptRegistry = PROMPTS,
): Promise<{ verdicts: VerifierVerdict[]; promptId: string }> {
  const payload = {
    events: events.map((event) => ({
      id: event.id,
      seq: event.seq,
      occurredAt: event.occurredAt,
      principal: event.principal,
      text: event.contentText,
    })),
    proposals,
  };
  const response = await client.complete({
    system: prompts.verifier.system,
    user: prompts.verifier.render(JSON.stringify(payload, null, 2)),
    temperature: 0,
    responseFormat: 'json',
  });
  const parsed = parseJson(response);
  const verdicts = extractArray(
    parsed,
    ['verdicts', 'results', 'items', 'data'],
    (item) => 'entailed' in item,
    'Verifier did not return a JSON array',
  );
  return { verdicts: verdicts as VerifierVerdict[], promptId: prompts.verifier.id };
}

function renderWindow(events: readonly WindowEvent[]): string {
  return events
    .map(
      (event) =>
        `[event ${event.id} | seq ${event.seq} | ${event.occurredAt} | ${event.principal.kind}] ${event.contentText ?? ''}`,
    )
    .join('\n');
}

function extractArray(
  parsed: unknown,
  preferredKeys: readonly string[],
  isSingleItem: (record: Record<string, unknown>) => boolean,
  errorMessage: string,
): unknown[] {
  if (Array.isArray(parsed)) return parsed;
  if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    for (const key of preferredKeys) {
      if (Array.isArray(obj[key])) return obj[key] as unknown[];
      if (obj[key] === null) return [];
    }
    const arrayValues = Object.values(obj).filter(Array.isArray);
    if (arrayValues.length === 1) return arrayValues[0] as unknown[];
    if (Object.keys(obj).length === 0) return [];
    if (isSingleItem(obj)) return [obj];
  }
  throw new LlmOutputError(errorMessage);
}

function tryParseJsonCandidate(raw: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch {
    const repaired = parseAndRepairJson(raw);
    if (repaired.success && repaired.parsed !== null && typeof repaired.parsed === 'object') {
      return { ok: true, value: repaired.parsed };
    }
    return { ok: false };
  }
}

/**
 * Parse JSON from a model that may wrap it in prose or a fenced block. Anything
 * other than valid JSON is rejected; a lenient guess would corrupt memory.
 */
export function parseJson(text: string): unknown {
  const trimmed = text.trim();
  const unfenced = trimmed.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try {
    return JSON.parse(unfenced);
  } catch {
    const fencedMatch = /```(?:json)?\s*([\s\S]*?)\s*```/i.exec(trimmed);
    if (fencedMatch?.[1]) {
      const candidate = tryParseJsonCandidate(fencedMatch[1].trim());
      if (candidate.ok) return candidate.value;
    }

    const candidates: Array<[number, number]> = [];
    const arrStart = unfenced.indexOf('[');
    const arrEnd = unfenced.lastIndexOf(']');
    if (arrStart >= 0 && arrEnd > arrStart) candidates.push([arrStart, arrEnd]);
    const objStart = unfenced.indexOf('{');
    const objEnd = unfenced.lastIndexOf('}');
    if (objStart >= 0 && objEnd > objStart) candidates.push([objStart, objEnd]);
    candidates.sort((a, b) => a[0] - b[0]);

    for (const [start, end] of candidates) {
      const candidate = tryParseJsonCandidate(unfenced.slice(start, end + 1));
      if (candidate.ok) return candidate.value;
    }
    throw new LlmOutputError('Model output was not valid JSON');
  }
}
