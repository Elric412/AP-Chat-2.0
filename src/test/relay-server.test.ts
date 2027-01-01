import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const TOKEN = 'test-relay-token';
const ORIGIN = 'http://localhost:3000';
const hasPython = spawnSync('python3', ['--version'], { stdio: 'ignore' }).status === 0;

let child: ChildProcess | null = null;
let baseUrl = '';
let workspace = '';

function startRelay(): Promise<string> {
  return new Promise((resolve, reject) => {
    child = spawn(process.execPath, [path.resolve('relay/server.mjs')], {
      env: {
        ...process.env,
        RELAY_HOST: '127.0.0.1',
        RELAY_PORT: '0',
        RELAY_TOKEN: TOKEN,
        RELAY_ORIGINS: ORIGIN,
        RELAY_WORKSPACE: workspace,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let output = '';
    const timer = setTimeout(() => {
      child?.kill('SIGKILL');
      reject(new Error(`relay did not start:\n${output}`));
    }, 8_000);

    const onChunk = (chunk: Buffer) => {
      output += chunk.toString('utf8');
      const match = output.match(/http:\/\/127\.0\.0\.1:\d+/);
      if (match) {
        clearTimeout(timer);
        resolve(match[0]);
      }
    };
    child.stdout?.on('data', onChunk);
    child.stderr?.on('data', onChunk);
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`relay exited with ${code}:\n${output}`));
    });
  });
}

function execute(body: Record<string, unknown>, authorized = true): Promise<Response> {
  return fetch(`${baseUrl}/execute`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: ORIGIN,
      ...(authorized ? { authorization: `Bearer ${TOKEN}` } : {}),
    },
    body: JSON.stringify({ sessionId: 'session-1', timeoutMs: 10_000, ...body }),
  });
}

beforeAll(async () => {
  workspace = await mkdtemp(path.join(tmpdir(), 'relay-test-'));
  baseUrl = await startRelay();
}, 15_000);

afterAll(async () => {
  child?.kill('SIGKILL');
  await rm(workspace, { recursive: true, force: true });
});

describe('reference relay', () => {
  it('serves health and enforces the bearer token', async () => {
    const health = await fetch(`${baseUrl}/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true });

    const denied = await execute({ language: 'shell', command: 'echo hi' }, false);
    expect(denied.status).toBe(401);
  });

  it('enforces the CORS allowlist', async () => {
    const forbidden = await fetch(`${baseUrl}/execute`, {
      method: 'OPTIONS',
      headers: { origin: 'http://evil.example' },
    });
    expect(forbidden.status).toBe(403);

    const allowed = await fetch(`${baseUrl}/execute`, {
      method: 'OPTIONS',
      headers: { origin: ORIGIN },
    });
    expect(allowed.status).toBe(204);
    expect(allowed.headers.get('access-control-allow-origin')).toBe(ORIGIN);
  });

  it('rejects malformed intents', async () => {
    const response = await execute({ language: 'ruby', code: 'puts 1' });
    expect(response.status).toBe(400);
  });

  it.runIf(hasPython)('runs code, reports changed files and reuses the session workspace', async () => {
    const first = await execute({
      language: 'python',
      code: 'from pathlib import Path\nPath("out.txt").write_text("hello", encoding="utf-8")\nprint("hi")',
    });
    expect(first.status).toBe(200);
    const result = await first.json() as {
      status: string;
      stdout: string;
      changedFiles: string[];
      files: Array<{ path: string; content: string; encoding: string }>;
    };
    expect(result.status).toBe('success');
    expect(result.stdout.trim()).toBe('hi');
    expect(result.changedFiles).toContain('out.txt');
    expect(result.files.find((file) => file.path === 'out.txt'))
      .toMatchObject({ content: 'hello', encoding: 'utf8' });

    const second = await execute({ language: 'shell', command: 'cat out.txt' });
    const reused = await second.json() as { stdout: string; status: string };
    expect(reused.status).toBe('success');
    expect(reused.stdout.trim()).toBe('hello');
  }, 15_000);
});
