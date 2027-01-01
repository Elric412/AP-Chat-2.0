import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  checkRelayHealth,
  createHttpRelay,
  normalizeRelayEndpoint,
  syncRemoteRelay,
} from '../agent/topology/http-relay';
import { clearRemoteSandboxRelay, getRemoteSandboxRelay } from '../agent/topology/relay';
import { sandboxManager } from '../sandbox/manager';
import { importRemoteArtifacts } from '../sandbox/remote-artifacts';

function fakeResponse(body: unknown, status = 200): Response {
  const text = JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => String(new TextEncoder().encode(text).length) },
    text: async () => text,
  } as unknown as Response;
}

function stubFetch(handler: (url: string, init: RequestInit) => Response) {
  const mock = vi.fn(async (url: string | URL, init?: RequestInit) => (
    handler(String(url), init ?? {})
  ));
  vi.stubGlobal('fetch', mock);
  return mock;
}

afterEach(() => {
  vi.unstubAllGlobals();
  clearRemoteSandboxRelay();
});

describe('relay endpoint validation', () => {
  it('requires HTTPS except for loopback', () => {
    expect(normalizeRelayEndpoint('https://relay.example.dev/')).toBe('https://relay.example.dev');
    expect(normalizeRelayEndpoint('http://127.0.0.1:8787')).toBe('http://127.0.0.1:8787');
    expect(normalizeRelayEndpoint('http://localhost:8787/prefix/')).toBe('http://localhost:8787/prefix');
    expect(() => normalizeRelayEndpoint('http://relay.example.dev')).toThrow(/HTTPS/);
    expect(() => normalizeRelayEndpoint('ftp://relay.example.dev')).toThrow(/HTTPS/);
  });

  it('rejects credentials and query secrets in the URL', () => {
    expect(() => normalizeRelayEndpoint('https://user:pass@relay.example.dev')).toThrow(/credentials/);
    expect(() => normalizeRelayEndpoint('https://relay.example.dev?token=secret')).toThrow(/token field/);
  });

  it('registers only a valid, enabled relay', () => {
    syncRemoteRelay({ endpoint: 'https://relay.example.dev' });
    expect(getRemoteSandboxRelay()).not.toBeNull();
    syncRemoteRelay(null);
    expect(getRemoteSandboxRelay()).toBeNull();
    syncRemoteRelay({ endpoint: 'http://relay.example.dev' });
    expect(getRemoteSandboxRelay()).toBeNull();
  });
});

describe('HTTP relay protocol', () => {
  it('posts the execution intent with a bearer token and normalizes the result', async () => {
    const mock = stubFetch(() => fakeResponse({
      status: 'success',
      stdout: 'ok',
      stderr: '',
      exitCode: 0,
      changedFiles: ['out.txt'],
      durationMs: 12,
      files: [{ path: 'out.txt', content: 'hello' }],
    }));

    const relay = createHttpRelay({ endpoint: 'https://relay.example.dev', token: 'secret', timeoutMs: 10_000 });
    const result = await relay.execute(
      { language: 'shell', command: 'npm test', sessionId: 'conv-1' },
      { timeoutMs: 10_000 },
    );

    expect(result).toMatchObject({
      status: 'success',
      stdout: 'ok',
      changedFiles: ['out.txt'],
      files: [{ path: 'out.txt', content: 'hello', encoding: 'utf8' }],
    });

    const [url, init] = mock.mock.calls[0];
    expect(url).toBe('https://relay.example.dev/execute');
    expect((init?.headers as Record<string, string>).authorization).toBe('Bearer secret');
    expect(JSON.parse(String(init?.body))).toMatchObject({
      sessionId: 'conv-1',
      language: 'shell',
      command: 'npm test',
      timeoutMs: 10_000,
    });
  });

  it('drops traversal paths from untrusted results', async () => {
    stubFetch(() => fakeResponse({
      status: 'success',
      changedFiles: ['ok.txt', '../escape', '/etc/passwd', 'a/../b'],
      files: [
        { path: '../escape', content: 'x' },
        { path: '/etc/passwd', content: 'x' },
        { path: 'nested/ok.txt', content: 'y' },
      ],
    }));

    const relay = createHttpRelay({ endpoint: 'https://relay.example.dev' });
    const result = await relay.execute({ language: 'javascript', code: '1' }, { timeoutMs: 1_000 });

    expect(result.changedFiles).toEqual(['ok.txt']);
    expect(result.files?.map((file) => file.path)).toEqual(['nested/ok.txt']);
  });

  it('surfaces HTTP errors and invalid envelopes without leaking the token', async () => {
    stubFetch(() => fakeResponse({ error: 'unauthorized' }, 401));
    const relay = createHttpRelay({ endpoint: 'https://relay.example.dev', token: 'top-secret' });
    await expect(relay.execute({ language: 'python', code: 'print(1)' }, { timeoutMs: 1_000 }))
      .rejects.toThrow(/HTTP 401: unauthorized/);

    stubFetch(() => fakeResponse({ status: 'weird' }));
    const invalid = await relay
      .execute({ language: 'python', code: 'print(1)' }, { timeoutMs: 1_000 })
      .then(() => null, (error: unknown) => error as Error);
    expect(invalid?.message).toMatch(/unrecognized result envelope/);
    expect(invalid?.message).not.toContain('top-secret');
  });

  it('reports cancellation and health without throwing', async () => {
    const relay = createHttpRelay({ endpoint: 'https://relay.example.dev' });
    const controller = new AbortController();
    controller.abort();
    await expect(relay.execute(
      { language: 'python', code: 'print(1)' },
      { timeoutMs: 1_000, signal: controller.signal },
    )).rejects.toThrow(/cancelled/i);

    vi.unstubAllGlobals();
    stubFetch(() => fakeResponse({ ok: true }));
    await expect(checkRelayHealth({ endpoint: 'http://127.0.0.1:8787' }))
      .resolves.toMatchObject({ ok: true });

    vi.unstubAllGlobals();
    stubFetch(() => fakeResponse({ error: 'nope' }, 500));
    await expect(checkRelayHealth({ endpoint: 'https://relay.example.dev' }))
      .resolves.toMatchObject({ ok: false });
  });
});

describe('remote artifact mirroring', () => {
  it('writes text and binary artifacts and skips unsafe paths', () => {
    const conversationId = `relay-test-${Date.now()}`;
    try {
      const written = importRemoteArtifacts(conversationId, [
        { path: 'src/out.txt', content: 'hello', encoding: 'utf8' },
        { path: 'pixel.bin', content: btoa('bytes'), encoding: 'base64' },
        { path: '../escape.txt', content: 'no', encoding: 'utf8' },
        { path: 'a/../../b.txt', content: 'no', encoding: 'utf8' },
      ]);

      expect(written).toEqual(['src/out.txt', 'pixel.bin']);
      expect(sandboxManager.readFile(conversationId, 'src/out.txt')).toBe('hello');
      expect(sandboxManager.readFile(conversationId, 'pixel.bin')).toBe('bytes');
      expect(sandboxManager.readFile(conversationId, '../escape.txt')).toBeNull();
    } finally {
      sandboxManager.reset(conversationId);
    }
  });
});
