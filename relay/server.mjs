#!/usr/bin/env node
/**
 * Reference Tier 1 relay.
 *
 * Accepts the protocol in src/agent/topology/http-relay.ts and runs Python,
 * JavaScript, TypeScript or shell in a per-session workspace. It is a
 * *reference*: it executes untrusted code with the privileges of the account
 * that starts it. Bind it to loopback, set RELAY_TOKEN, and put HTTPS in front
 * before exposing it to anything else.
 *
 *   RELAY_TOKEN=... node relay/server.mjs
 *   GET  /health   -> { ok: true }
 *   POST /execute  -> RemoteExecutionResult
 *
 * Workspaces persist per sessionId under RELAY_WORKSPACE so a multi-turn build
 * (`npm install`, then `npm test`) sees its earlier files. Limits are fixed and
 * deliberately small; raise them in LIMITS if your workloads need it.
 */

import { spawn } from 'node:child_process';
import { createHash, timingSafeEqual } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const LIMITS = Object.freeze({
  bodyBytes: 1024 * 1024,
  codeChars: 256 * 1024,
  outputChars: 256 * 1024,
  fileBytes: 512 * 1024,
  files: 64,
  filesTotalBytes: 4 * 1024 * 1024,
  workspaceEntries: 4000,
});

const LANGUAGES = new Set(['python', 'javascript', 'typescript', 'shell']);
const ENTRYPOINTS = { python: 'main.py', javascript: 'main.mjs', typescript: 'main.ts' };
const SKIP_DIRS = new Set(['node_modules', '.git', '__pycache__', '.venv', 'venv']);
const BINARY_EXT = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'ico', 'pdf', 'zip', 'gz', 'tar',
  'wasm', 'woff', 'woff2', 'ttf', 'otf', 'mp3', 'mp4', 'wav', 'parquet',
]);
const CORS_HEADERS = 'Authorization, Content-Type';

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function send(res, status, body) {
  if (status === 204) {
    res.writeHead(204);
    res.end();
    return;
  }
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
  });
  res.end(text);
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > LIMITS.bodyBytes) throw new HttpError(413, 'request body too large');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'invalid JSON body');
  }
}

function parseIntent(body) {
  const language = body?.language;
  if (!LANGUAGES.has(language)) throw new HttpError(400, 'unsupported language');
  const code = typeof body.code === 'string' ? body.code : '';
  const command = typeof body.command === 'string' ? body.command : '';
  if (language === 'shell' ? command.trim().length === 0 : code.trim().length === 0) {
    throw new HttpError(400, 'missing code or command');
  }
  if (code.length > LIMITS.codeChars || command.length > LIMITS.codeChars) {
    throw new HttpError(413, 'code or command too large');
  }
  const sessionId = typeof body.sessionId === 'string' ? body.sessionId.slice(0, 200) : 'default';
  const requested = Number(body.timeoutMs);
  const timeoutMs = Number.isFinite(requested)
    ? Math.min(300_000, Math.max(1_000, requested))
    : 120_000;
  return { language, code, command, sessionId, timeoutMs };
}

function authorized(req, token) {
  if (!token) return true;
  const header = req.headers.authorization ?? '';
  const expected = `Bearer ${token}`;
  const actualBuffer = Buffer.from(header);
  const expectedBuffer = Buffer.from(expected);
  return actualBuffer.length === expectedBuffer.length && timingSafeEqual(actualBuffer, expectedBuffer);
}

function parseOrigins(raw) {
  return new Set(String(raw ?? '').split(',').map((value) => value.trim()).filter(Boolean));
}

function extensionOf(relativePath) {
  const base = relativePath.split('/').pop() ?? relativePath;
  const dot = base.lastIndexOf('.');
  return dot >= 0 ? base.slice(dot + 1).toLowerCase() : '';
}

async function snapshot(root) {
  const entries = new Map();
  async function walk(directory, relative, depth) {
    if (entries.size >= LIMITS.workspaceEntries || depth > 8) return;
    let children;
    try {
      children = await readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const child of children) {
      if (entries.size >= LIMITS.workspaceEntries) return;
      if (SKIP_DIRS.has(child.name)) continue;
      const childRelative = relative ? `${relative}/${child.name}` : child.name;
      const absolute = path.join(directory, child.name);
      if (child.isDirectory()) {
        await walk(absolute, childRelative, depth + 1);
      } else if (child.isFile()) {
        try {
          const info = await stat(absolute);
          entries.set(childRelative, { size: info.size, mtimeMs: info.mtimeMs });
        } catch {
          // Raced with the process; skip.
        }
      }
    }
  }
  await walk(root, '', 0);
  return entries;
}

function killTree(child) {
  try {
    if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGKILL');
    else child.kill('SIGKILL');
  } catch {
    // Already gone.
  }
}

function runProcess(file, args, cwd, timeoutMs) {
  return new Promise((resolve) => {
    const child = spawn(file, args, {
      cwd,
      env: {
        PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
        HOME: cwd,
        LANG: 'C.UTF-8',
        PYTHONUNBUFFERED: '1',
        CI: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let spawnError;

    const append = (current, chunk) => (
      current.length >= LIMITS.outputChars ? current : (current + chunk).slice(0, LIMITS.outputChars)
    );

    child.stdout.on('data', (chunk) => { stdout = append(stdout, chunk.toString('utf8')); });
    child.stderr.on('data', (chunk) => { stderr = append(stderr, chunk.toString('utf8')); });
    child.on('error', (error) => { spawnError = error.message; });

    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, timeoutMs);

    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut, spawnError });
    });
  });
}

/** Execute one request in a workspace. Exported for tests and alternate hosts. */
export async function executeInWorkspace({ intent, workspace, timeoutMs }) {
  let file = '/bin/sh';
  let args = ['-c', intent.command];

  if (intent.language !== 'shell') {
    const entrypoint = ENTRYPOINTS[intent.language];
    await writeFile(path.join(workspace, entrypoint), intent.code, 'utf8');
    if (intent.language === 'python') {
      file = 'python3';
      args = [entrypoint];
    } else if (intent.language === 'javascript') {
      file = 'node';
      args = [entrypoint];
    } else {
      // TypeScript is stripped by Node (>= 22.6); no npm install required.
      file = 'node';
      args = ['--experimental-strip-types', entrypoint];
    }
  }

  const startedAt = Date.now();
  const before = await snapshot(workspace);
  const run = await runProcess(file, args, workspace, timeoutMs);
  const after = await snapshot(workspace);

  const changedFiles = [];
  const files = [];
  let totalBytes = 0;

  for (const [relative, meta] of after) {
    const previous = before.get(relative);
    if (previous && previous.mtimeMs === meta.mtimeMs && previous.size === meta.size) continue;
    if (ENTRYPOINTS[intent.language] === relative) continue;
    changedFiles.push(relative);
    if (files.length >= LIMITS.files) continue;
    if (meta.size > LIMITS.fileBytes || totalBytes + meta.size > LIMITS.filesTotalBytes) continue;

    const buffer = await readFile(path.join(workspace, relative));
    if (buffer.length > LIMITS.fileBytes || totalBytes + buffer.length > LIMITS.filesTotalBytes) continue;
    totalBytes += buffer.length;
    const binary = BINARY_EXT.has(extensionOf(relative)) || buffer.includes(0);
    files.push({
      path: relative,
      content: binary ? buffer.toString('base64') : buffer.toString('utf8'),
      encoding: binary ? 'base64' : 'utf8',
    });
  }

  return {
    status: run.timedOut ? 'timeout' : run.code === 0 ? 'success' : 'error',
    stdout: run.stdout,
    stderr: run.stderr,
    exitCode: run.code ?? -1,
    changedFiles: changedFiles.slice(0, 256),
    durationMs: Date.now() - startedAt,
    files,
    error: run.timedOut
      ? `Execution exceeded ${timeoutMs}ms and was terminated.`
      : run.spawnError,
  };
}

export function createRelayServer(options = {}) {
  const token = options.token ?? process.env.RELAY_TOKEN ?? '';
  const origins = options.origins ?? parseOrigins(process.env.RELAY_ORIGINS);
  const execute = options.execute ?? executeInWorkspace;
  const rootPromise = options.workspaceRoot
    ? mkdir(options.workspaceRoot, { recursive: true }).then(() => options.workspaceRoot)
    : mkdtemp(path.join(tmpdir(), 'tier1-relay-'));

  async function handle(req, res) {
    const url = new URL(req.url ?? '/', 'http://relay');
    const origin = req.headers.origin;

    if (origin) {
      if (!origins.has('*') && !origins.has(origin)) {
        send(res, 403, { error: 'origin not allowed' });
        return;
      }
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Headers', CORS_HEADERS);
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    }

    if (req.method === 'OPTIONS') {
      send(res, 204);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/health') {
      send(res, 200, { ok: true });
      return;
    }
    if (url.pathname !== '/execute') {
      send(res, 404, { error: 'not found' });
      return;
    }
    if (req.method !== 'POST') {
      send(res, 405, { error: 'method not allowed' });
      return;
    }
    if (!authorized(req, token)) {
      send(res, 401, { error: 'unauthorized' });
      return;
    }

    const intent = parseIntent(await readBody(req));
    const root = await rootPromise;
    const name = createHash('sha256').update(intent.sessionId).digest('hex').slice(0, 32);
    const workspace = path.join(root, name);
    await mkdir(workspace, { recursive: true });

    const result = await execute({ intent, workspace, timeoutMs: intent.timeoutMs });
    send(res, 200, result);
  }

  return createServer((req, res) => {
    handle(req, res).catch((error) => {
      const status = error instanceof HttpError ? error.status : 500;
      if (!res.headersSent) {
        send(res, status, { error: status === 500 ? 'relay failure' : error.message });
      } else {
        res.end();
      }
      if (status === 500) console.error('[relay]', error);
    });
  });
}

const isMain = process.argv[1]
  && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  const host = process.env.RELAY_HOST ?? '127.0.0.1';
  const port = Number(process.env.RELAY_PORT ?? process.env.PORT ?? 8787);
  if (!process.env.RELAY_TOKEN) {
    console.warn('[relay] RELAY_TOKEN is not set; any local client can execute code.');
  }
  const server = createRelayServer();
  server.listen(port, host, () => {
    console.log(`tier1 relay listening on http://${host}:${server.address().port}`);
  });
  const shutdown = () => server.close(() => process.exit(0));
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
