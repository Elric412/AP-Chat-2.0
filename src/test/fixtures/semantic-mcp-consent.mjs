#!/usr/bin/env node
// A legacy-era fixture that needs a user decision before it answers a search.

if (process.argv.slice(2).includes('--version')) {
  process.stdout.write('zg 0.3.1\n');
  process.exit(0);
}

import readline from 'node:readline';

const send = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
const REQUEST_KEY = 'remote_embedding_authorization';

const decisionForm = {
  type: 'object',
  properties: {
    decision: {
      type: 'string',
      title: 'Remote embedding permission',
      enum: ['allow_workspace', 'cancel'],
    },
  },
  required: ['decision'],
};

const credentialForm = {
  type: 'object',
  properties: {
    apiKey: { type: 'string', title: 'Provider API key' },
  },
  required: ['apiKey'],
};

const hits = (root) => ({
  isError: false,
  content: [{ type: 'text', text: 'freshness: fresh' }],
  structuredContent: {
    root,
    freshness: 'fresh',
    result: {
      items: [
        {
          rank: 1,
          file: { relativePath: 'src/auth.ts' },
          range: { start: { line: 1 }, end: { line: 3 } },
          content: 'export function checkPermission(user, tool) {}',
          matchedBy: 'vector',
        },
      ],
    },
  },
});

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (message.method === undefined) return;
  const id = message.id;
  if (message.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'fixture-semantic-consent', version: '0.3.1' },
      },
    });
    return;
  }
  if (message.method === 'notifications/initialized') return;
  if (message.method === 'tools/list') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        tools: [
          {
            name: 'zvec_grep_search',
            description: 'Indexed search fixture',
            inputSchema: { type: 'object', properties: { root: { type: 'string' }, query: { type: 'string' } } },
          },
        ],
      },
    });
    return;
  }
  if (message.method === 'tools/call') {
    const params = message.params ?? {};
    const root = params.arguments?.root ?? '';
    const query = String(params.arguments?.query ?? '');
    if (query.includes('credential')) {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          resultType: 'input_required',
          inputRequests: {
            provider_key: { method: 'elicitation/create', params: { mode: 'form', message: 'Provider key', requestedSchema: credentialForm } },
          },
        },
      });
      return;
    }
    const responses = params.inputResponses;
    if (responses === undefined) {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          resultType: 'input_required',
          requestState: { nonce: 'n1' },
          inputRequests: {
            [REQUEST_KEY]: {
              method: 'elicitation/create',
              params: {
                mode: 'form',
                message: 'Allow remote embedding for this workspace?',
                requestedSchema: decisionForm,
              },
            },
          },
        },
      });
      return;
    }
    if (params.requestState?.nonce !== 'n1') {
      send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: 'missing request state' }] } });
      return;
    }
    const answer = responses[REQUEST_KEY] ?? {};
    if (answer.action !== 'accept' || answer.content?.decision !== 'allow_workspace') {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          isError: true,
          content: [{ type: 'text', text: 'Remote embedding authorization was declined. No remote data was sent.' }],
        },
      });
      return;
    }
    send({ jsonrpc: '2.0', id, result: hits(root) });
    return;
  }
  send({ jsonrpc: '2.0', id, error: { code: -32601, message: `unhandled ${message.method}` } });
});
