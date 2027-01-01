#!/usr/bin/env node
// A legacy-era fixture server: it rejects discovery, so the client must fall
// back to the initialize handshake before it can list or call a tool.

import readline from 'node:readline';

const VERSION = process.env.FIXTURE_VERSION ?? '0.3.1';
const args = process.argv.slice(2);

if (args.includes('--version')) {
  process.stdout.write(`zg ${VERSION}\n`);
  process.exit(0);
}

if (args[0] === 'index') {
  const root = args[1] ?? '';
  if (root.includes('fail-index')) {
    process.stderr.write('fixture indexing failure\n');
    process.exit(1);
  }
  process.stdout.write('indexing\nready\n');
  process.exit(0);
}

const send = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);

const items = (root) => [
  {
    kind: 'indexed_entity',
    rank: 1,
    file: { relativePath: 'src/auth.ts', absolutePath: `${root}/src/auth.ts`, rootPath: root },
    range: { start: { line: 10, character: 0 }, end: { line: 24, character: 1 } },
    excerptRange: { start: { line: 12, character: 0 }, end: { line: 16, character: 1 } },
    content: 'export function checkPermission(user, tool) {\n  return user.permissions.includes(tool);\n}',
    status: 'fresh',
    matchedBy: 'hybrid',
    score: 0.91,
    metadata: { kind: 'code', symbolName: 'checkPermission' },
  },
  {
    kind: 'lexical_match',
    rank: 2,
    file: { relativePath: '../../etc/passwd' },
    range: { start: { line: 1 }, end: { line: 2 } },
    content: 'root:x:0:0',
    matchedBy: 'lexical',
  },
  {
    kind: 'lexical_match',
    rank: 3,
    file: { absolutePath: '/etc/hosts' },
    range: { start: { line: 1 }, end: { line: 2 } },
    content: '127.0.0.1 localhost',
    matchedBy: 'lexical',
  },
  {
    kind: 'lexical_match',
    rank: 4,
    file: { relativePath: 'src/broken.ts' },
    range: { start: { line: 30 }, end: { line: 4 } },
    content: 'nonsense',
    matchedBy: 'lexical',
  },
];

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  const id = message.id;
  const method = message.method;
  if (method === undefined) return;
  if (method === 'server/discover') {
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'method not found' } });
    return;
  }
  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'fixture-semantic', version: VERSION },
      },
    });
    return;
  }
  if (method === 'notifications/initialized') return;
  if (method === 'ping') {
    send({ jsonrpc: '2.0', id, result: {} });
    return;
  }
  if (method === 'tools/list') {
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
  if (method === 'tools/call') {
    const params = message.params ?? {};
    const root = params.arguments?.root ?? '';
    const query = params.arguments?.query ?? '';
    if (String(query).includes('missing-index')) {
      send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: 'no index exists for this root' }] } });
      return;
    }
    send({
      jsonrpc: '2.0',
      id,
      result: {
        isError: false,
        content: [{ type: 'text', text: 'freshness: fresh\nsrc/auth.ts:10-24\nmatched: 12-16\nsource:\n12  export function checkPermission(user, tool) {' }],
        structuredContent: { root, freshness: 'fresh', result: { items: items(String(root)) } },
      },
    });
    return;
  }
  send({ jsonrpc: '2.0', id, error: { code: -32601, message: `unhandled ${method}` } });
});
