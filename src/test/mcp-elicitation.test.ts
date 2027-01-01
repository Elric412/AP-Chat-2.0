import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpClient } from '../mcp/client';
import {
  consentAnswer,
  parseElicitationRequest,
  sanitizeElicitationContent,
  type McpElicitationHandler,
} from '../mcp/elicitation';
import type { JsonRpcMessage, JsonRpcRequest } from '../mcp/jsonrpc';
import type { McpTransport } from '../mcp/transport';
import { NativeSemanticProvider } from '../project-brain/semantic/native-provider';

const here = path.dirname(fileURLToPath(import.meta.url));
const CONSENT_FIXTURE = path.join(here, 'fixtures', 'semantic-mcp-consent.mjs');
const POSIX = process.platform !== 'win32';

function decisionForm() {
  return {
    type: 'object',
    properties: {
      decision: { type: 'string', enum: ['allow_workspace', 'cancel'] },
    },
    required: ['decision'],
  };
}

function makeWorkspace(name: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), name));
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'auth.ts'), 'export function checkPermission() {}\n');
  return root;
}

function hostEnv(): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    APCHAT_SEMANTIC_ALLOW_STDIO: 'true',
  };
}

describe('user-input request parsing', () => {
  it('reads a decision form and keeps the message', () => {
    const request = parseElicitationRequest('key', {
      mode: 'form',
      message: 'Allow remote embedding?',
      requestedSchema: decisionForm(),
    });
    expect(request.mode).toBe('form');
    expect(request.message).toBe('Allow remote embedding?');
    expect(request.requestedSchema).not.toBeNull();
  });

  it('refuses a form that asks for a credential', () => {
    expect(() =>
      parseElicitationRequest('key', {
        mode: 'form',
        message: 'Provider key',
        requestedSchema: { type: 'object', properties: { apiKey: { type: 'string' } } },
      }),
    ).toThrow(/credential field/);
    expect(() =>
      parseElicitationRequest('key', {
        mode: 'form',
        message: 'Sign in',
        requestedSchema: { type: 'object', properties: { account: { type: 'object', properties: { password: { type: 'string' } } } } },
      }),
    ).toThrow(/account\.password/);
  });

  it('accepts only an http(s) link for a url request and refuses an empty form', () => {
    const request = parseElicitationRequest('key', { mode: 'url', message: 'Authorize', url: 'https://example.test/authorize' });
    expect(request.mode).toBe('url');
    expect(request.url).toBe('https://example.test/authorize');
    expect(() => parseElicitationRequest('key', { mode: 'url', message: 'Authorize', url: 'javascript:alert(1)' })).toThrow(/http/);
    expect(() => parseElicitationRequest('key', { mode: 'form', message: 'No form' })).toThrow(/requested schema/);
    expect(() => parseElicitationRequest('key', { mode: 'form', message: '' , requestedSchema: decisionForm() })).toThrow(/no message/);
  });
});

describe('answers are checked before they are sent', () => {
  it('keeps declared answer fields and drops the rest', () => {
    const schema = {
      type: 'object',
      properties: { decision: { type: 'string' }, count: { type: 'integer' } },
      required: ['decision'],
    };
    expect(sanitizeElicitationContent(schema, { decision: 'allow_workspace', extra: 'x' })).toEqual({ decision: 'allow_workspace' });
    expect(sanitizeElicitationContent(schema, { count: 2.7 })).toBeNull();
    expect(sanitizeElicitationContent(schema, { decision: 4 })).toBeNull();
    expect(sanitizeElicitationContent(null, { decision: 'allow_workspace' })).toBeNull();
  });

  it('turns a recorded permission into the listed choice', () => {
    const request = parseElicitationRequest('key', {
      mode: 'form',
      message: 'Allow remote embedding?',
      requestedSchema: decisionForm(),
    });
    expect(consentAnswer(request, true)).toEqual({ action: 'accept', content: { decision: 'allow_workspace' } });
    expect(consentAnswer(request, false)).toEqual({ action: 'accept', content: { decision: 'cancel' } });
  });

  it('cancels when the form has no usable choice', () => {
    const request = parseElicitationRequest('key', {
      mode: 'form',
      message: 'Free text',
      requestedSchema: { type: 'object', properties: { note: { type: 'string' } } },
    });
    expect(consentAnswer(request, true)).toEqual({ action: 'cancel', content: null });
    expect(consentAnswer(request, false)).toEqual({ action: 'decline', content: null });
  });
});

describe('a server-driven decision', () => {
  function fakeTransport(): { transport: McpTransport; emit: (message: JsonRpcMessage) => void } {
    let handler: ((message: JsonRpcMessage) => void) | null = null;
    const transport = {
      kind: 'stdio' as const,
      sessionId: null,
      sent: [] as JsonRpcMessage[],
      start: async () => undefined,
      send: async (message: JsonRpcMessage) => {
        transport.sent.push(message);
      },
      request: async (message: JsonRpcRequest): Promise<JsonRpcMessage> => ({
        jsonrpc: '2.0',
        id: message.id,
        result: {
          protocolVersion: '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'fake', version: '1.0.0' },
        },
      }),
      onMessage: (next: (message: JsonRpcMessage) => void) => {
        handler = next;
      },
      close: async () => undefined,
    };
    return { transport: transport as unknown as McpTransport, emit: (message) => handler?.(message) };
  }

  it('answers elicitation/create over the transport with the handler decision', async () => {
    const { transport, emit } = fakeTransport();
    const seen: string[] = [];
    const onElicitation: McpElicitationHandler = async (request) => {
      seen.push(request.message);
      return consentAnswer(request, true);
    };
    const client = new McpClient({ serverId: 'fake', transport, negotiation: 'legacy', onElicitation });
    await client.connect();
    emit({
      jsonrpc: '2.0',
      id: 42,
      method: 'elicitation/create',
      params: { mode: 'form', message: 'Allow remote embedding?', requestedSchema: decisionForm() },
    });
    const sent = (transport as unknown as { sent: JsonRpcMessage[] }).sent;
    const started = Date.now();
    let reply = sent.find((entry) => 'id' in entry && entry.id === 42 && !('method' in entry));
    while (!reply && Date.now() - started < 2_000) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      reply = sent.find((entry) => 'id' in entry && entry.id === 42 && !('method' in entry));
    }
    expect(seen).toEqual(['Allow remote embedding?']);
    expect(reply).toEqual({ jsonrpc: '2.0', id: 42, result: { action: 'accept', content: { decision: 'allow_workspace' } } });
    await client.close();
  });
});

describe.skipIf(!POSIX)('native provider answers the decision from recorded consent', () => {
  let root: string;
  let provider: NativeSemanticProvider;

  beforeAll(() => {
    fs.chmodSync(CONSENT_FIXTURE, 0o755);
    root = makeWorkspace('semantic-consent-');
    provider = new NativeSemanticProvider({
      allowedRoots: [root],
      launchCwd: root,
      hostEnv: hostEnv(),
      binPath: CONSENT_FIXTURE,
    });
  });

  afterAll(async () => {
    await provider.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('resends the call with the approval echoed and the same request state', async () => {
    const result = await provider.search({
      root,
      query: 'how are permissions checked',
      limit: 5,
      remoteEmbeddingAuthorized: true,
    });
    expect(result.hits.map((hit) => hit.path)).toEqual(['src/auth.ts']);
  });

  it('sends a decline when the user did not approve remote embedding', async () => {
    await expect(
      provider.search({ root, query: 'how are permissions checked', limit: 5, remoteEmbeddingAuthorized: false }),
    ).rejects.toThrow(/declined/);
  });

  it('refuses a form that asks for a credential and never answers it', async () => {
    await expect(
      provider.search({ root, query: 'credential lookup', limit: 5, remoteEmbeddingAuthorized: true }),
    ).rejects.toThrow(/credential field/);
  });
});
