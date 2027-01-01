import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import express, { type NextFunction, type Request, type Response } from 'express';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createWorkspaceRouter } from './routes';
import { WorkspaceService, type WorkspaceRegistryPort, type WorkspaceSandboxBindingPort } from './workspace-service';
import type { WorkspaceProcess, WorkspaceRecord } from '../../workspace/types';

class MemoryRegistry implements WorkspaceRegistryPort {
  records = new Map<string, WorkspaceRecord>();
  load(): WorkspaceRecord[] { return [...this.records.values()]; }
  put(record: WorkspaceRecord): void { this.records.set(record.workspaceId, record); }
  remove(workspaceId: string): void { this.records.delete(workspaceId); }
}

class FakeSandbox implements WorkspaceSandboxBindingPort {
  bindWorkspace(): string { return ''; }
  unbindWorkspace(): void {}
  workspaceForConversation(): { workspaceId: string; rootDir: string } | null { return null; }
}

interface SseFrame {
  event: string;
  data: Record<string, unknown>;
}

function parseFrames(raw: string): SseFrame[] {
  return raw
    .split('\n\n')
    .map((block) => block.trim())
    .filter((block) => block.length > 0 && !block.startsWith(':'))
    .map((block) => {
      let event = 'message';
      const dataLines: string[] = [];
      for (const line of block.split('\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
      }
      let data: Record<string, unknown> = {};
      try { data = JSON.parse(dataLines.join('\n')) as Record<string, unknown>; } catch { data = {}; }
      return { event, data };
    });
}

let baseUrl = '';
let server: http.Server;
let baseDir = '';
let service: WorkspaceService;

async function api<T>(method: string, route: string, user: string, body?: unknown): Promise<{ status: number; body: T }> {
  const res = await fetch(`${baseUrl}${route}`, {
    method,
    headers: {
      'x-test-user': user,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let parsed: unknown = null;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: res.status, body: parsed as T };
}

/** Read an SSE response until `until` is satisfied, the stream ends, or the timeout fires. */
async function readStream(
  route: string,
  user: string,
  until: (acc: string) => boolean = () => false,
  timeoutMs = 8000,
): Promise<{ status: number; contentType: string; body: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${baseUrl}${route}`, { headers: { 'x-test-user': user }, signal: controller.signal });
    const contentType = res.headers.get('content-type') ?? '';
    if (!res.body) return { status: res.status, contentType, body: await res.text() };
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let acc = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      acc += decoder.decode(value, { stream: true });
      if (until(acc)) break;
    }
    controller.abort();
    return { status: res.status, contentType, body: acc };
  } catch (error) {
    if ((error as { name?: string }).name === 'AbortError') return { status: 200, contentType: 'text/event-stream', body: '' };
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function createTrustedWorkspace(conversationId?: string): Promise<string> {
  const created = await api<{ workspace: WorkspaceRecord }>('POST', '/api/workspaces', 'user-a', {
    name: 'Stream workspace',
    policy: { executionProfile: 'trusted-local' },
    ...(conversationId ? { conversationId } : {}),
  });
  expect(created.status).toBe(201);
  return created.body.workspace.workspaceId;
}

beforeAll(async () => {
  baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apchat-ws-logstream-'));
  service = new WorkspaceService({
    baseDir,
    registry: new MemoryRegistry(),
    sandbox: new FakeSandbox(),
    runtimeKind: () => 'local',
  });
  const app = express();
  app.use(express.json({ limit: '2mb' }));
  app.use((req: Request, _res: Response, next: NextFunction) => {
    const user = req.headers['x-test-user'];
    (req as unknown as { user: { id: string; isAnonymous: boolean } }).user = { id: typeof user === 'string' && user ? user : 'user-a', isAnonymous: false };
    next();
  });
  app.use('/api', createWorkspaceRouter(service));
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address && typeof address === 'object') baseUrl = `http://127.0.0.1:${address.port}`;
      resolve();
    });
  });
});

afterAll(async () => {
  service.dispose();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  fs.rmSync(baseDir, { recursive: true, force: true });
});

afterEach(() => {
  // Each test owns its workspace and stops its own processes.
});

describe('process log push stream', () => {
  it('pushes new output as it arrives and ends when the process exits', async () => {
    const workspaceId = await createTrustedWorkspace();
    await api('PUT', `/api/workspaces/${workspaceId}/file`, 'user-a', {
      path: 'worker.mjs',
      content: "console.log('tick-1'); setTimeout(() => console.log('tick-2'), 150); setTimeout(() => process.exit(0), 650);\n",
    });
    const started = await api<{ process: WorkspaceProcess }>('POST', `/api/workspaces/${workspaceId}/processes`, 'user-a', {
      executable: 'node',
      args: ['worker.mjs'],
      timeoutMs: 20_000,
    });
    expect(started.status).toBe(201);

    const stream = await readStream(`/api/workspaces/${workspaceId}/processes/${started.body.process.processId}/log/stream?offset=0`, 'user-a');
    expect(stream.status).toBe(200);
    expect(stream.contentType).toContain('text/event-stream');
    const frames = parseFrames(stream.body);
    expect(frames.length).toBeGreaterThanOrEqual(2);
    expect(frames.every((frame) => frame.event === 'log' || frame.event === 'end')).toBe(true);

    const logFrames = frames.filter((frame) => frame.event === 'log');
    const combined = logFrames.map((frame) => String(frame.data.text ?? '')).join('');
    expect(combined).toContain('tick-1');
    // Offsets move forward and the final offset equals the last frame's nextOffset.
    const offsets = logFrames.map((frame) => Number(frame.data.nextOffset));
    expect(offsets.every((value, index) => index === 0 || value >= offsets[index - 1]!)).toBe(true);
    expect(logFrames[logFrames.length - 1]!.data.nextOffset).toBe(offsets[offsets.length - 1]);

    const end = frames.find((frame) => frame.event === 'end');
    expect(end).toBeDefined();
    expect(end!.data.status).toBe('exited');
  });

  it('resumes from a supplied offset and reports an already-finished process immediately', async () => {
    const workspaceId = await createTrustedWorkspace();
    await api('PUT', `/api/workspaces/${workspaceId}/file`, 'user-a', { path: 'once.mjs', content: "console.log('only-line');\n" });
    const started = await api<{ process: WorkspaceProcess }>('POST', `/api/workspaces/${workspaceId}/processes`, 'user-a', {
      executable: 'node',
      args: ['once.mjs'],
      timeoutMs: 20_000,
    });
    const processId = started.body.process.processId;
    // Wait for the process to finish.
    await api('POST', `/api/workspaces/${workspaceId}/processes/${processId}/wait`, 'user-a', { timeoutMs: 5000 });

    const full = parseFrames((await readStream(`/api/workspaces/${workspaceId}/processes/${processId}/log/stream?offset=0`, 'user-a')).body);
    const fullText = full.filter((frame) => frame.event === 'log').map((frame) => String(frame.data.text ?? '')).join('');
    expect(fullText).toContain('only-line');
    expect(full.some((frame) => frame.event === 'end')).toBe(true);

    // Reconnecting at the end of the buffer yields no replayed text.
    const atEnd = parseFrames((await readStream(`/api/workspaces/${workspaceId}/processes/${processId}/log/stream?offset=${fullText.length}`, 'user-a')).body);
    const atEndText = atEnd.filter((frame) => frame.event === 'log').map((frame) => String(frame.data.text ?? '')).join('');
    expect(atEndText).toBe('');
    expect(atEnd.some((frame) => frame.event === 'end')).toBe(true);
  });

  it('rejects another tenant and unknown processes before opening a stream', async () => {
    const workspaceId = await createTrustedWorkspace();
    const created = await api<{ process: WorkspaceProcess }>('POST', `/api/workspaces/${workspaceId}/processes`, 'user-a', {
      command: 'sleep 5',
      timeoutMs: 20_000,
    });
    const processId = created.body.process.processId;

    const foreign = await readStream(`/api/workspaces/${workspaceId}/processes/${processId}/log/stream?offset=0`, 'user-b');
    expect(foreign.status).toBe(404);
    expect(foreign.contentType).toContain('application/json');

    const missing = await readStream(`/api/workspaces/${workspaceId}/processes/p_does_not_exist/log/stream?offset=0`, 'user-a');
    expect(missing.status).toBe(404);

    await api('POST', `/api/workspaces/${workspaceId}/processes/${processId}/stop`, 'user-a', {});
  });
});
