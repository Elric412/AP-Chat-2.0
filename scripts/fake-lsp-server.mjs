import process from 'node:process';

const mode = process.env.LSP_FAKE_MODE ?? 'normal';
let exitCode = 0;
let buffer = Buffer.alloc(0);
const documents = new Map();

function send(message) {
  const body = JSON.stringify(message);
  const header = `Content-Length: ${Buffer.byteLength(body, 'utf8')}\r\n\r\n`;
  process.stdout.write(header + body);
}

function notify(method, params) {
  send({ jsonrpc: '2.0', method, params });
}

function respond(id, result) {
  send({ jsonrpc: '2.0', id, result });
}

function respondError(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

function capabilities() {
  return {
    textDocumentSync: 2,
    positionEncoding: 'utf-16',
    hoverProvider: true,
    definitionProvider: true,
    referencesProvider: true,
    implementationProvider: true,
    typeDefinitionProvider: true,
    documentSymbolProvider: true,
    workspaceSymbolProvider: true,
    callHierarchyProvider: true,
    diagnosticProvider: mode === 'pull' || mode === 'mixed',
  };
}

function handleRequest(message) {
  const { id, method, params } = message;
  if (method === 'initialize') {
    if (mode === 'crash-on-start') {
      process.stderr.write('fake server crashing on start\n');
      process.exit(3);
    }
    respond(id, {
      capabilities: capabilities(),
      serverInfo: { name: 'fake-lsp', version: '0.1.0' },
    });
    return;
  }
  if (method === 'textDocument/didOpen' || method === 'textDocument/didChange') {
    respond(id, null);
    return;
  }
  if (method === 'textDocument/didSave' || method === 'textDocument/didClose') {
    if (id !== undefined) respond(id, null);
    return;
  }
  if (method === 'textDocument/hover') {
    respond(id, {
      contents: { kind: 'markdown', value: 'const x: number' },
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } },
    });
    return;
  }
  if (method === 'textDocument/definition') {
    respond(id, [{ uri: params.textDocument.uri, range: { start: { line: 0, character: 6 }, end: { line: 0, character: 12 } } }]);
    return;
  }
  if (method === 'textDocument/references') {
    respond(id, [
      { uri: params.textDocument.uri, range: { start: { line: 0, character: 6 }, end: { line: 0, character: 12 } } },
      { uri: params.textDocument.uri, range: { start: { line: 1, character: 0 }, end: { line: 1, character: 6 } } },
    ]);
    return;
  }
  if (method === 'textDocument/implementation') {
    respond(id, [{ uri: params.textDocument.uri, range: { start: { line: 2, character: 0 }, end: { line: 2, character: 6 } } }]);
    return;
  }
  if (method === 'textDocument/typeDefinition') {
    respond(id, [{ uri: params.textDocument.uri, range: { start: { line: 3, character: 0 }, end: { line: 3, character: 6 } } }]);
    return;
  }
  if (method === 'textDocument/documentSymbol') {
    respond(id, [
      {
        name: 'foo',
        kind: 12,
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 10 } },
        selectionRange: { start: { line: 0, character: 6 }, end: { line: 0, character: 9 } },
        children: [],
      },
    ]);
    return;
  }
  if (method === 'workspace/symbol') {
    const query = params.query ?? '';
    if (query) {
      respond(id, [
        { name: 'foo', kind: 12, location: { uri: params.textDocument?.uri ?? 'file:///tmp/fake.ts', range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } } } },
      ]);
    } else {
      respond(id, []);
    }
    return;
  }
  if (method === 'textDocument/prepareCallHierarchy') {
    respond(id, {
      name: 'foo',
      kind: 12,
      uri: params.textDocument.uri,
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 10 } },
      selectionRange: { start: { line: 0, character: 6 }, end: { line: 0, character: 9 } },
    });
    return;
  }
  if (method === 'callHierarchy/incomingCalls') {
    respond(id, [{ from: { name: 'caller', kind: 12, uri: params.item.uri, range: { start: { line: 4, character: 0 }, end: { line: 4, character: 6 } }, selectionRange: { start: { line: 4, character: 0 }, end: { line: 4, character: 6 } } }, fromRanges: [{ start: { line: 4, character: 0 }, end: { line: 4, character: 6 } }] }]);
    return;
  }
  if (method === 'callHierarchy/outgoingCalls') {
    respond(id, [{ to: { name: 'callee', kind: 12, uri: params.item.uri, range: { start: { line: 5, character: 0 }, end: { line: 5, character: 6 } }, selectionRange: { start: { line: 5, character: 0 }, end: { line: 5, character: 6 } } }, fromRanges: [{ start: { line: 5, character: 0 }, end: { line: 5, character: 6 } }] }]);
    return;
  }
  if (method === 'textDocument/diagnostic') {
    if (mode === 'slow-diagnostics') {
      setTimeout(() => {
        respond(id, { kind: 'full', items: [] });
      }, 5000);
      return;
    }
    respond(id, { kind: 'full', items: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } }, severity: 1, message: 'fake error', source: 'fake' }] });
    return;
  }
  if (method === 'shutdown') {
    respond(id, null);
    return;
  }
  if (method === 'exit') {
    process.exit(mode === 'crash-on-start' ? 1 : 0);
    return;
  }
  if (method === '$/cancelRequest') {
    return;
  }
  if (id !== undefined) respondError(id, -32601, `Method not found: ${method}`);
}

function handleMessage(message) {
  if (message.method === undefined) {
    return;
  }
  if (message.method === 'initialized') {
    return;
  }
  if (message.method.startsWith('textDocument/did')) {
    if (message.method === 'textDocument/didOpen') {
      const doc = message.params.textDocument;
      documents.set(doc.uri, doc);
    } else if (message.method === 'textDocument/didChange') {
      const doc = message.params.textDocument;
      const existing = documents.get(doc.uri);
      if (existing) {
        existing.version = doc.version;
        const changes = message.params.contentChanges ?? [];
        const last = changes[changes.length - 1];
        if (last && !last.range) existing.text = last.text;
      }
    } else if (message.method === 'textDocument/didClose') {
      documents.delete(message.params.textDocument.uri);
    }
    if (message.id !== undefined) respond(message.id, null);
    if (mode === 'normal' || mode === 'mixed' || mode === 'push-diagnostics') {
      for (const [uri, doc] of documents) {
        notify('textDocument/publishDiagnostics', {
          uri,
          version: doc.version,
          diagnostics: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } }, severity: 1, message: 'fake error', source: 'fake' }],
        });
      }
    }
    return;
  }
  handleRequest(message);
}

process.stdin.on('data', (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  while (true) {
    const headerEnd = buffer.indexOf('\r\n\r\n');
    if (headerEnd === -1) break;
    const header = buffer.subarray(0, headerEnd).toString('utf8');
    const match = /Content-Length: (\d+)/i.exec(header);
    if (!match) {
      process.stderr.write(`invalid header: ${header}\n`);
      process.exitCode = 1;
      buffer = buffer.subarray(headerEnd + 4);
      continue;
    }
    const length = Number(match[1]);
    const bodyStart = headerEnd + 4;
    if (buffer.length < bodyStart + length) break;
    const body = buffer.subarray(bodyStart, bodyStart + length).toString('utf8');
    buffer = buffer.subarray(bodyStart + length);
    let message;
    try {
      message = JSON.parse(body);
    } catch (error) {
      process.stderr.write(`invalid json: ${error.message}\n`);
      continue;
    }
    handleMessage(message);
  }
});

process.stdin.on('end', () => {
  process.exit(exitCode);
});

if (mode === 'crash-on-start') {
  process.stderr.write('fake crash-on-start armed\n');
}
