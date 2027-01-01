/**
 * Source of the PTC worker.
 *
 * The worker is the isolation boundary for model-written programs:
 *
 *   - network, sockets, storage and importScripts are deleted before any cell
 *     runs, so a program cannot exfiltrate the vault or reach the app;
 *   - the only host capability is `tools.call(name, args)`, which is a
 *     round-trip the host authorizes, budgets and cancels;
 *   - the namespace persists across cells in `state`, so a long task can build
 *     a dataset once and query it without re-sending it through the model.
 *
 * The source is a plain string because it is compiled by the browser, not by
 * our TypeScript build. It therefore avoids template literals of its own.
 */

export const PTC_WORKER_SOURCE = String.raw`
'use strict';

// Isolation first: nothing below may touch the origin's storage or network.
try { delete self.fetch; } catch (_e) { self.fetch = undefined; }
try { self.XMLHttpRequest = undefined; } catch (_e) {}
try { self.WebSocket = undefined; } catch (_e) {}
try { self.EventSource = undefined; } catch (_e) {}
try { self.importScripts = undefined; } catch (_e) {}
try { delete self.indexedDB; } catch (_e) { self.indexedDB = undefined; }
try { self.caches = undefined; } catch (_e) {}
try { self.localStorage = undefined; } catch (_e) {}
try { self.sessionStorage = undefined; } catch (_e) {}

const MAX_OUTPUT_CHARS = 200000;
const MAX_CODE_CHARS = 200000;
const MAX_TOOL_NAME_CHARS = 64;
const MAX_BATCH_CALLS = 100;
const pending = new Map();
const state = Object.create(null);
let sequence = 0;

// The worker only ever receives host messages, but a boundary that trusts its
// inputs is not a boundary. Every field is checked here, once, so a malformed
// or forged message cannot reach the compiler or the pending-call table.
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isToolName(value) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= MAX_TOOL_NAME_CHARS
    && /^[A-Za-z0-9_.:-]+$/.test(value);
}

function safeText(value) {
  if (typeof value === 'string') return value;
  try {
    const json = JSON.stringify(value);
    return json === undefined ? String(value) : json;
  } catch (_e) {
    try { return String(value); } catch (_e2) { return '[unserializable]'; }
  }
}

function clip(text, limit) {
  if (text.length <= limit) return text;
  return text.slice(0, limit) + '\n[truncated by ptc output cap]';
}

function makeConsole(emit) {
  const write = (kind) => (...args) => {
    const text = args.map(safeText).join(' ');
    emit(kind, text);
  };
  return {
    log: write('out'),
    info: write('out'),
    warn: write('err'),
    error: write('err'),
    table: write('out'),
    debug: write('out'),
  };
}

function makeDisplay(emit) {
  const record = (kind) => (payload) => emit('out', '[' + kind + '] ' + safeText(payload));
  return { image: record('image'), table: record('table'), html: record('html') };
}

const tools = {
  call: function (name, args) {
    if (!isToolName(name)) {
      return Promise.reject(new Error('tools.call needs a tool name of 1-' + MAX_TOOL_NAME_CHARS + ' safe characters'));
    }
    if (args !== undefined && args !== null && !isRecord(args)) {
      return Promise.reject(new Error('tools.call arguments must be an object'));
    }
    const id = 'ptc-' + (++sequence);
    return new Promise(function (resolve, reject) {
      pending.set(id, { resolve: resolve, reject: reject });
      self.postMessage({ type: 'tool_call', id: id, name: name, arguments: args || {} });
    });
  },
  ready: true,
};

self.onmessage = function (event) {
  const message = event && event.data;
  if (!isRecord(message)) return;
  if (message.type === 'tool_reply') {
    if (typeof message.id !== 'string' || message.id.length === 0) return;
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    if (message.ok === true) entry.resolve(message.value);
    else entry.reject(new Error(clip(String(message.error || 'tool call failed'), 4000)));
    return;
  }
  if (message.type !== 'run') return;
  if (typeof message.id !== 'string' || message.id.length === 0) return;

  const out = [];
  const err = [];
  let outputChars = 0;
  let toolCalls = 0;

  if (typeof message.code !== 'string') {
    self.postMessage({
      type: 'result',
      id: message.id,
      ok: false,
      value: '',
      stdout: '',
      stderr: '',
      toolCalls: 0,
      error: 'TypeError: a ptc cell needs a string code argument',
    });
    return;
  }
  if (message.code.length > MAX_CODE_CHARS) {
    self.postMessage({
      type: 'result',
      id: message.id,
      ok: false,
      value: '',
      stdout: '',
      stderr: '',
      toolCalls: 0,
      error: 'RangeError: ptc cell code exceeds ' + MAX_CODE_CHARS + ' characters',
    });
    return;
  }
  const emit = (kind, text) => {
    if (outputChars >= MAX_OUTPUT_CHARS) return;
    const line = String(text);
    outputChars += line.length;
    (kind === 'err' ? err : out).push(line);
  };
  const consoleShim = makeConsole(emit);
  const displayShim = makeDisplay(emit);
  const trackedTools = {
    call: function (name, args) {
      toolCalls += 1;
      return tools.call(name, args);
    },
    batch: function (calls) {
      if (!Array.isArray(calls)) {
        return Promise.reject(new Error('tools.batch needs an array of calls'));
      }
      if (calls.length > MAX_BATCH_CALLS) {
        return Promise.reject(new Error('tools.batch accepts at most ' + MAX_BATCH_CALLS + ' calls'));
      }
      return Promise.all(calls.map(function (entry) {
        if (Array.isArray(entry)) {
          return trackedTools.call(entry[0], entry[1]);
        }
        if (isRecord(entry)) {
          const toolName = entry.name || entry.toolName || entry.tool;
          const toolArgs = entry.arguments || entry.args || entry.input || {};
          return trackedTools.call(toolName, toolArgs);
        }
        return Promise.reject(new Error('Each tools.batch entry must be [name, args] or { name, arguments }'));
      }));
    },
    all: function (calls) {
      return trackedTools.batch(calls);
    },
    ready: true,
  };

  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  let fn;
  try {
    fn = new AsyncFunction('tools', 'state', 'console', 'display', message.code);
  } catch (error) {
    self.postMessage({
      type: 'result',
      id: message.id,
      ok: false,
      value: '',
      stdout: join(out),
      stderr: join(err),
      toolCalls: toolCalls,
      error: 'SyntaxError: ' + String(error && error.message ? error.message : error),
    });
    return;
  }

  Promise.resolve()
    .then(function () { return fn(trackedTools, state, consoleShim, displayShim); })
    .then(function (value) {
      self.postMessage({
        type: 'result',
        id: message.id,
        ok: true,
        value: value === undefined ? '' : clip(safeText(value), MAX_OUTPUT_CHARS),
        stdout: join(out),
        stderr: join(err),
        toolCalls: toolCalls,
      });
    })
    .catch(function (error) {
      const name = error && error.name ? String(error.name) : 'Error';
      const rawDetail = error && error.message ? String(error.message) : String(error);
      const detail =
        name === 'ReferenceError' && /\brequire\b/.test(rawDetail)
          ? rawDetail + ' — PTC runs isolated JavaScript with no require() or Node modules; use tools.call(name, args) or plain JS.'
          : rawDetail;
      const stack = error && error.stack ? String(error.stack).split('\n').slice(0, 6).join('\n') : '';
      self.postMessage({
        type: 'result',
        id: message.id,
        ok: false,
        value: '',
        stdout: join(out),
        stderr: join(err),
        toolCalls: toolCalls,
        error: clip((name + ': ' + detail + (stack ? '\n' + stack : '')), 4000),
      });
    });
};

function join(parts) {
  return clip(parts.join('\n'), MAX_OUTPUT_CHARS);
}

self.postMessage({ type: 'ready' });
`;
