/**
 * Tier 1 HTTP relay client.
 *
 * Protocol: `POST {endpoint}/execute` with
 * `{ sessionId, language, code, command, timeoutMs }`. The relay replies with a
 * normalized result envelope plus the contents of files it changed, which the
 * caller mirrors into the local sandbox VFS. `GET {endpoint}/health` backs the
 * settings probe.
 *
 * The endpoint is user-supplied, so it is validated before use and the response
 * is treated as untrusted: status/shape are checked, sizes are capped, and file
 * paths are sanitized before they reach the VFS.
 */

import { z } from 'zod';
import { safeRemotePath } from '../../lib/remote-path';
import { setRemoteSandboxRelay } from './relay';
import type {
  ExecutionIntent,
  RemoteExecutionRelay,
  RemoteExecutionResult,
  RemoteFileArtifact,
} from './types';

export interface RemoteRelayConfig {
  endpoint: string;
  /** Bearer token for the relay. Never logged or persisted by this module. */
  token?: string;
  /** Per-request execution budget. Default 120s. */
  timeoutMs?: number;
}

const NETWORK_SLACK_MS = 10_000;
const MAX_RESPONSE_CHARS = 8 * 1024 * 1024;
const MAX_FILE_CHARS = 700_000;
const MAX_FILES = 64;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

const FileSchema = z.object({
  path: z.string().max(1024),
  content: z.string().max(MAX_FILE_CHARS),
  encoding: z.enum(['utf8', 'base64']).optional(),
});

const ResultSchema = z.object({
  status: z.enum(['success', 'error', 'timeout']),
  stdout: z.string().max(MAX_RESPONSE_CHARS).optional(),
  stderr: z.string().max(MAX_RESPONSE_CHARS).optional(),
  exitCode: z.number().int().optional(),
  changedFiles: z.array(z.string().max(1024)).max(512).optional(),
  durationMs: z.number().finite().nonnegative().optional(),
  files: z.array(FileSchema).max(MAX_FILES * 2).optional(),
  error: z.string().max(4000).optional(),
});

/**
 * Validate and canonicalize a relay endpoint. Plain HTTP is accepted only for
 * loopback, and credentials/query secrets in the URL are rejected so tokens do
 * not leak into history or logs.
 */
export function normalizeRelayEndpoint(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error('Enter a full relay URL, for example http://127.0.0.1:8787.');
  }
  if (url.username || url.password) throw new Error('The relay URL must not contain credentials.');
  if (url.search || url.hash) throw new Error('Put the relay token in the token field, not in the URL.');
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname))) {
    throw new Error('Use HTTPS for a remote relay; plain HTTP is allowed only for localhost.');
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

function headerToken(token?: string): Record<string, string> {
  return token ? { authorization: `Bearer ${token}` } : {};
}

function relayHttpError(status: number, detail: string): Error {
  const clean = detail.replace(/\s+/g, ' ').trim().slice(0, 200);
  return new Error(`The relay rejected the request (HTTP ${status}${clean ? `: ${clean}` : ''}).`);
}

async function request(
  url: string,
  init: RequestInit,
  budgetMs: number,
  signal?: AbortSignal,
): Promise<unknown> {
  if (signal?.aborted) throw new Error('Remote execution cancelled.');

  const controller = new AbortController();
  let timedOut = false;
  const onAbort = () => controller.abort(signal?.reason);
  signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, budgetMs);

  try {
    let response: Response;
    try {
      response = await fetch(url, {
        ...init,
        signal: controller.signal,
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'error',
      });
    } catch {
      if (signal?.aborted) throw new Error('Remote execution cancelled.');
      if (timedOut) throw new Error(`The relay did not respond within ${Math.round(budgetMs / 1000)}s.`);
      throw new Error(
        `The relay at ${new URL(url).origin} is unreachable. Check that it is running and that its CORS allowlist includes this app.`,
      );
    }

    const declared = Number(response.headers.get('content-length') ?? 0);
    if (declared > MAX_RESPONSE_CHARS) throw new Error('The relay response was too large.');
    const text = await response.text();
    if (text.length > MAX_RESPONSE_CHARS) throw new Error('The relay response was too large.');

    let body: unknown = null;
    if (text.length > 0) {
      try {
        body = JSON.parse(text);
      } catch {
        throw new Error(`The relay returned a non-JSON response (HTTP ${response.status}).`);
      }
    }
    if (!response.ok) {
      const detail = body && typeof body === 'object' && 'error' in body
        ? String((body as { error: unknown }).error)
        : '';
      throw relayHttpError(response.status, detail);
    }
    return body;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

/** Build a relay from a validated config. Throws on an invalid endpoint. */
export function createHttpRelay(config: RemoteRelayConfig): RemoteExecutionRelay {
  const endpoint = normalizeRelayEndpoint(config.endpoint);
  const timeoutMs = Math.max(5_000, config.timeoutMs ?? 120_000);

  const execute = async (
    intent: ExecutionIntent,
    options: { timeoutMs: number; signal?: AbortSignal },
  ): Promise<RemoteExecutionResult> => {
    const raw = await request(
      `${endpoint}/execute`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headerToken(config.token) },
        body: JSON.stringify({
          sessionId: intent.sessionId ?? 'default',
          language: intent.language,
          code: intent.code,
          command: intent.command,
          timeoutMs: options.timeoutMs,
        }),
      },
      options.timeoutMs + NETWORK_SLACK_MS,
      options.signal,
    );

    const parsed = ResultSchema.safeParse(raw);
    if (!parsed.success) throw new Error('The relay returned an unrecognized result envelope.');
    const data = parsed.data;

    const files: RemoteFileArtifact[] = [];
    for (const file of data.files ?? []) {
      if (files.length >= MAX_FILES) break;
      if (safeRemotePath(file.path) === null) continue;
      files.push({ path: file.path, content: file.content, encoding: file.encoding ?? 'utf8' });
    }

    return {
      status: data.status,
      stdout: data.stdout ?? '',
      stderr: data.stderr ?? '',
      exitCode: data.exitCode ?? (data.status === 'success' ? 0 : -1),
      changedFiles: (data.changedFiles ?? [])
        .filter((path) => safeRemotePath(path) !== null)
        .slice(0, 512),
      durationMs: data.durationMs ?? 0,
      files,
      error: data.error,
    };
  };

  return { execute };
}

/** Probe a relay for the settings panel. Never throws, never echoes the token. */
export async function checkRelayHealth(
  config: RemoteRelayConfig,
): Promise<{ ok: boolean; detail: string }> {
  try {
    const endpoint = normalizeRelayEndpoint(config.endpoint);
    const body = await request(
      `${endpoint}/health`,
      { method: 'GET', headers: headerToken(config.token) },
      8_000,
    );
    const ok = Boolean(body && typeof body === 'object' && (body as { ok?: unknown }).ok === true);
    return {
      ok,
      detail: ok ? 'Relay reachable.' : 'The relay replied, but not with a health acknowledgement.',
    };
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Register or clear the relay from stored settings. An invalid or disabled
 * endpoint leaves Tier 1 unavailable, so remote-only requests are refused
 * rather than attempted against a broken target.
 */
export function syncRemoteRelay(config: RemoteRelayConfig | null): void {
  if (!config || !config.endpoint.trim()) {
    setRemoteSandboxRelay(null);
    return;
  }
  try {
    setRemoteSandboxRelay(createHttpRelay(config));
  } catch {
    setRemoteSandboxRelay(null);
  }
}
