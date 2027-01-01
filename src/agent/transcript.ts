/**
 * Provider transcripts — record real wire behaviour, replay it deterministically.
 *
 * A transcript is the normalized event stream a provider adapter produced for
 * each assistant turn of one run, captured verbatim. Replaying it drives the
 * SAME agent loop the app uses, so a recorded live conversation becomes a
 * regression fixture that runs in CI without credentials, network, or tokens.
 *
 * What replay does NOT do: it never re-enters the provider, so it cannot prove
 * a provider still behaves that way — only that the runtime handles the
 * recorded wire shape correctly. Refresh recordings when providers change.
 */

import type { ProviderAdapter, StreamRequest } from '../adapters/types';
import type { NormalizedStreamEvent } from '../types/adapters';
import type { ProviderId } from '../types/models';

export const TRANSCRIPT_FORMAT_VERSION = 1;

export interface ProviderTranscript {
  version: number;
  provider: ProviderId;
  model: string;
  /** ISO timestamp of the recording; informational only, never asserted on. */
  recordedAt: string;
  /** One entry per `stream()` call, in the order the loop made them. */
  turns: NormalizedStreamEvent[][];
}

export interface TranscriptRecorder {
  /** Wrap this in the run so events are captured as they stream. */
  adapter: ProviderAdapter;
  transcript: ProviderTranscript;
}

/**
 * Wrap a real adapter so everything it yields is also recorded. A turn that
 * throws is dropped rather than persisted half-written — a partial turn would
 * replay as a truncated answer and misrepresent what the provider did.
 */
export function recordTranscript(
  adapter: ProviderAdapter,
  meta: { provider: ProviderId; model: string },
): TranscriptRecorder {
  const transcript: ProviderTranscript = {
    version: TRANSCRIPT_FORMAT_VERSION,
    provider: meta.provider,
    model: meta.model,
    recordedAt: new Date().toISOString(),
    turns: [],
  };

  return {
    transcript,
    adapter: {
      providerId: adapter.providerId,
      validateKey: (apiKey) => adapter.validateKey(apiKey),
      async *stream(apiKey: string, request: StreamRequest) {
        const events: NormalizedStreamEvent[] = [];
        transcript.turns.push(events);
        try {
          for await (const event of adapter.stream(apiKey, request)) {
            events.push(event);
            yield event;
          }
        } catch (error) {
          transcript.turns.pop();
          throw error;
        }
      },
    },
  };
}

/**
 * Adapter that replays a recorded transcript turn by turn. Running out of
 * turns throws instead of inventing a reply, so a fixture that no longer
 * matches the loop fails loudly.
 */
export function replayAdapter(
  transcript: ProviderTranscript,
  source = 'transcript',
): ProviderAdapter {
  let index = 0;
  return {
    providerId: transcript.provider,
    validateKey: async () => true,
    async *stream() {
      const turn = transcript.turns[index];
      if (!turn) {
        throw new Error(
          `${source} exhausted: the loop asked for turn ${index + 1}, `
            + `but only ${transcript.turns.length} were recorded.`,
        );
      }
      index += 1;
      for (const event of turn) yield event;
    },
  };
}

export function serializeTranscript(transcript: ProviderTranscript): string {
  return `${JSON.stringify(transcript, null, 2)}\n`;
}

/** Parse a transcript file, rejecting anything this build cannot replay. */
export function parseTranscript(raw: string, source = 'transcript'): ProviderTranscript {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch (error) {
    throw new Error(
      `${source} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error(`${source} must contain a JSON object.`);
  }

  const candidate = data as Partial<ProviderTranscript>;
  if (candidate.version !== TRANSCRIPT_FORMAT_VERSION) {
    throw new Error(
      `${source} uses format version ${String(candidate.version)}; this build reads `
        + `version ${TRANSCRIPT_FORMAT_VERSION}. Re-record it.`,
    );
  }
  if (typeof candidate.provider !== 'string' || typeof candidate.model !== 'string') {
    throw new Error(`${source} is missing "provider" or "model".`);
  }
  if (!Array.isArray(candidate.turns) || candidate.turns.length === 0) {
    throw new Error(`${source} has no recorded turns.`);
  }
  for (const [i, turn] of candidate.turns.entries()) {
    if (!Array.isArray(turn) || turn.some((e) => !e || typeof e !== 'object')) {
      throw new Error(`${source} turn ${i + 1} is not an array of stream events.`);
    }
  }

  return {
    version: candidate.version,
    provider: candidate.provider as ProviderId,
    model: candidate.model,
    recordedAt: typeof candidate.recordedAt === 'string' ? candidate.recordedAt : '',
    turns: candidate.turns,
  };
}
