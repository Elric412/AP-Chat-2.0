// Minimal newline-delimited JSON-RPC MCP server over stdio (test fixture).
// Answers server/discover with the modern 2026-07-28 era, tools/list and
// tools/call for one echo tool. Intentionally tiny: it exists to prove the
// sibling-probe path end to end, not to model the full protocol.
import readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin });

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

const tools = [
  {
    name: 'echo',
    description: 'Echo the provided text.',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
  },
];

rl.on('line', (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  const { id, method, params } = message;
  if (id === undefined || id === null) return;
  if (method === 'server/discover') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        resultType: 'complete',
        supportedVersions: ['2026-07-28'],
        capabilities: { tools: {} },
        _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'fake-stdio-mcp', version: '1.0.0' } },
      },
    });
    return;
  }
  if (method === 'tools/list') {
    send({ jsonrpc: '2.0', id, result: { tools } });
    return;
  }
  if (method === 'tools/call') {
    const name = params?.name;
    const args = params?.arguments ?? {};
    if (name !== 'echo') {
      send({ jsonrpc: '2.0', id, error: { code: -32602, message: `unknown tool ${name}` } });
      return;
    }
    send({
      jsonrpc: '2.0',
      id,
      result: {
        content: [{ type: 'text', text: `echo:${String(args.text ?? '')}` }],
        structuredContent: { echo: args.text ?? '' },
      },
    });
    return;
  }
  if (method === 'ping') {
    send({ jsonrpc: '2.0', id, result: {} });
    return;
  }
  send({ jsonrpc: '2.0', id, error: { code: -32601, message: `unknown method ${method}` } });
});
