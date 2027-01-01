#!/usr/bin/env node
// A modern-era fixture server: discovery is answered with the 2026-07-28
// revision, so a correct client must never send initialize.

if (process.argv.slice(2).includes('--version')) {
  process.stdout.write('zg 0.3.1\n');
  process.exit(0);
}

import readline from 'node:readline';

const send = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
const methods = new Set();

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
  methods.add(message.method);
  if (message.method === 'server/discover') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        supportedVersions: ['2026-07-28', '2025-11-25'],
        capabilities: { tools: {} },
        _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'fixture-semantic-modern', version: '0.3.1' } },
      },
    });
    return;
  }
  if (message.method === 'initialize') {
    // If a client reaches this, it failed to honour discovery.
    send({ jsonrpc: '2.0', id, error: { code: -32600, message: 'initialize is not supported in this revision' } });
    return;
  }
  if (message.method === 'notifications/initialized') return;
  if (message.method === 'ping') {
    send({ jsonrpc: '2.0', id, result: {} });
    return;
  }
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
    const root = message.params?.arguments?.root ?? '';
    send({
      jsonrpc: '2.0',
      id,
      result: {
        isError: false,
        content: [{ type: 'text', text: 'freshness: fresh' }],
        structuredContent: {
          root,
          freshness: 'possibly_stale',
          result: {
            items: [
              {
                rank: 1,
                file: { relativePath: 'src/auth.ts' },
                range: { start: { line: 1 }, end: { line: 3 } },
                content: 'export const modern = true;',
                matchedBy: 'vector',
              },
            ],
          },
        },
      },
    });
    return;
  }
  send({ jsonrpc: '2.0', id, error: { code: -32601, message: `unhandled ${message.method}` } });
});
