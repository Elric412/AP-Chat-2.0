/**
 * JavaScript Worker Source
 *
 * Lightweight in-worker JS evaluator. Provides:
 *   - console.{log,error,warn,info} capture
 *   - display.image / display.table / display.html helpers
 *   - in-memory VFS via globalThis.files (read/write)
 *   - network disabled by default (we delete `fetch` etc unless allowed)
 *
 * The worker is a fresh Worker per execution to maintain isolation.
 */

export const JS_WORKER_SOURCE = String.raw`
// Storage isolation: same-origin worker must not reach the app's
// IndexedDB (API-key vault) or other persistent stores.
try { delete self.indexedDB; } catch (_e) { try { self.indexedDB = undefined; } catch (_e2) {} }
try { self.caches = undefined; } catch (_e) {}
try { self.localStorage = undefined; } catch (_e) {}
try { self.sessionStorage = undefined; } catch (_e) {}

const richOutputs = [];
const stdoutBuf = [];
const stderrBuf = [];
let outputBytes = 0;
let outputCap = 2 * 1024 * 1024;
let currentId = null;

function pushOut(kind, payload) {
  const size = (payload.text ? payload.text.length : 0) + (payload.dataUrl ? payload.dataUrl.length : 0);
  outputBytes += size;
  if (outputBytes > outputCap) return;
  richOutputs.push({ kind, ...payload });
  if (currentId != null) {
    try { postMessage({ id: currentId, __stream: true, chunk: { kind, ...payload } }); } catch (_e) {}
  }
}

function fmt(args) {
  return args.map(a => {
    if (typeof a === 'string') return a;
    try { return JSON.stringify(a, null, 2); } catch (_e) { return String(a); }
  }).join(' ');
}

const console_ = {
  log:  (...a) => { const t = fmt(a); stdoutBuf.push(t); pushOut('stdout', { text: t + '\n' }); },
  info: (...a) => { const t = fmt(a); stdoutBuf.push(t); pushOut('stdout', { text: t + '\n' }); },
  warn: (...a) => { const t = fmt(a); stderrBuf.push(t); pushOut('stderr', { text: t + '\n' }); },
  error:(...a) => { const t = fmt(a); stderrBuf.push(t); pushOut('stderr', { text: t + '\n' }); },
};

const display = {
  image: (dataUrl) => pushOut('image', { dataUrl }),
  table: (records) => pushOut('table', { data: records }),
  html:  (text) => pushOut('html', { text }),
};

self.onmessage = async (ev) => {
  const { id, code, files, limits, networkAllowed } = ev.data;
  currentId = id;
  outputCap = (limits && limits.maxOutputBytes) || outputCap;

  // Network is denied unless the caller EXPLICITLY opts in. Agent-triggered
  // executions never do, which removes the exfiltration channel.
  if (networkAllowed !== true) {
    try { self.fetch = undefined; } catch (_e) {}
    try { self.XMLHttpRequest = undefined; } catch (_e) {}
    try { self.WebSocket = undefined; } catch (_e) {}
  }

  // Build an in-memory FS map from inputs
  const vfs = new Map();
  for (const f of (files || [])) {
    vfs.set(f.path, {
      path: f.path,
      contentB64: f.contentB64,
      bytes: f.bytes,
      mimeType: f.mimeType,
      updatedAt: Date.now(),
    });
  }
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  function b64ToBytes(b64) { return Uint8Array.from(atob(b64), c => c.charCodeAt(0)); }
  function bytesToB64(bytes) {
    let s = ''; const CHUNK = 0x8000;
    for (let i = 0; i < bytes.length; i += CHUNK) s += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
    return btoa(s);
  }
  // Files live under /sandbox in Python and in the tool descriptions, but the
  // VFS keys are relative. Normalizing here keeps both spellings one file.
  function normPath(path) {
    return String(path).replace(/^\/sandbox\/?/, '').replace(/^\.\//, '').replace(/^\/+/, '');
  }
  const fs = {
    read(path)  { const f = vfs.get(normPath(path)); return f ? decoder.decode(b64ToBytes(f.contentB64)) : null; },
    write(path, text) {
      const key = normPath(path);
      const bytes = encoder.encode(String(text));
      vfs.set(key, { path: key, contentB64: bytesToB64(bytes), bytes: bytes.length, mimeType: 'text/plain', updatedAt: Date.now() });
    },
    list() { return Array.from(vfs.keys()); },
  };

  /*
   * CommonJS compatibility.
   *
   * Agents routinely emit const fs = require('fs'). This worker is a browser
   * Worker, not Node, so without a shim that code died with a bare
   * "require is not defined" before a single statement ran. The modules below
   * are implemented over the sandbox VFS and Web APIs. Anything else fails with
   * an explanation the model can act on instead of a ReferenceError.
   */
  function inspectValue(value, depth) {
    if (depth === undefined) depth = 0;
    if (typeof value === 'string') return depth === 0 ? value : JSON.stringify(value);
    if (typeof value !== 'object' || value === null) return String(value);
    if (depth > 3) return '[Object]';
    try { return JSON.stringify(value, null, 2); } catch (_e) { return String(value); }
  }

  const nodeFs = {
    readFileSync(path, encoding) {
      const text = fs.read(path);
      if (text === null) {
        const err = new Error('ENOENT: no such file or directory, open ' + String(path));
        err.code = 'ENOENT';
        throw err;
      }
      return encoding ? text : encoder.encode(text);
    },
    writeFileSync(path, data) {
      fs.write(path, typeof data === 'string' ? data : decoder.decode(data));
    },
    appendFileSync(path, data) {
      const text = typeof data === 'string' ? data : decoder.decode(data);
      fs.write(path, (fs.read(path) || '') + text);
    },
    existsSync(path) { return fs.read(path) !== null; },
    readdirSync(path) {
      const prefix = normPath(path).replace(/\/$/, '');
      const names = [];
      for (const key of vfs.keys()) {
        if (prefix && key.indexOf(prefix + '/') !== 0) continue;
        const rest = prefix ? key.slice(prefix.length + 1) : key;
        const first = rest.split('/')[0];
        if (first && names.indexOf(first) < 0) names.push(first);
      }
      return names;
    },
    statSync(path) {
      const text = fs.read(path);
      if (text === null) throw new Error('ENOENT: no such file or directory, stat ' + String(path));
      const size = encoder.encode(text).length;
      return { size, isFile: function () { return true; }, isDirectory: function () { return false; } };
    },
    unlinkSync(path) { vfs.delete(normPath(path)); },
    mkdirSync() { /* directories are implied by file paths */ },
  };
  nodeFs.promises = {
    readFile: function (path, encoding) { return Promise.resolve(nodeFs.readFileSync(path, encoding)); },
    writeFile: function (path, data) { return Promise.resolve(nodeFs.writeFileSync(path, data)); },
    readdir: function (path) { return Promise.resolve(nodeFs.readdirSync(path)); },
    stat: function (path) { return Promise.resolve(nodeFs.statSync(path)); },
  };

  function pathJoin() {
    const parts = [];
    for (let i = 0; i < arguments.length; i += 1) {
      if (arguments[i] !== undefined && arguments[i] !== null && String(arguments[i]) !== '') parts.push(String(arguments[i]));
    }
    return parts.join('/').replace(/\/+/g, '/').replace(/\.\//g, '');
  }
  const pathModule = {
    sep: '/',
    join: pathJoin,
    resolve: function () { return pathJoin.apply(null, arguments).replace(/^\/+/, ''); },
    normalize: function (p) { return pathJoin(String(p)); },
    basename: function (p, ext) {
      const base = String(p).replace(/\/+$/, '').split('/').pop() || '';
      return ext && base.slice(-String(ext).length) === String(ext) ? base.slice(0, -String(ext).length) : base;
    },
    dirname: function (p) {
      const parts = String(p).split('/');
      parts.pop();
      return parts.join('/') || '.';
    },
    extname: function (p) {
      const base = pathModule.basename(p);
      const dot = base.lastIndexOf('.');
      return dot > 0 ? base.slice(dot) : '';
    },
  };

  const utilModule = {
    format: function () {
      const parts = [];
      for (let i = 0; i < arguments.length; i += 1) parts.push(inspectValue(arguments[i], 0));
      return parts.join(' ');
    },
    inspect: function (value) { return inspectValue(value, 1); },
    isDeepStrictEqual: function (a, b) {
      try { return JSON.stringify(a) === JSON.stringify(b); } catch (_e) { return a === b; }
    },
    TextEncoder: TextEncoder,
    TextDecoder: TextDecoder,
  };

  function assert(value, message) {
    if (!value) throw new Error(message || 'Assertion failed');
  }
  assert.ok = assert;
  assert.equal = function (actual, expected, message) {
    if (actual != expected) throw new Error(message || ('Expected ' + inspectValue(expected, 0) + ' but got ' + inspectValue(actual, 0)));
  };
  assert.strictEqual = function (actual, expected, message) {
    if (actual !== expected) throw new Error(message || ('Expected ' + inspectValue(expected, 0) + ' but got ' + inspectValue(actual, 0)));
  };
  assert.deepStrictEqual = function (actual, expected, message) {
    if (!utilModule.isDeepStrictEqual(actual, expected)) throw new Error(message || 'Expected values to be deeply equal');
  };
  assert.throws = function (fn, expected) {
    let threw = false;
    try { fn(); } catch (err) {
      threw = true;
      if (expected instanceof RegExp && !expected.test(String(err && err.message))) throw err;
    }
    if (!threw) throw new Error('Expected the function to throw');
  };

  const cryptoModule = {
    randomUUID: function () {
      if (globalThis.crypto && globalThis.crypto.randomUUID) return globalThis.crypto.randomUUID();
      return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
        const r = (Math.random() * 16) | 0;
        return (c === 'x' ? r : ((r & 0x3) | 0x8)).toString(16);
      });
    },
    getRandomValues: function (array) {
      if (globalThis.crypto && globalThis.crypto.getRandomValues) return globalThis.crypto.getRandomValues(array);
      for (let i = 0; i < array.length; i += 1) array[i] = Math.floor(Math.random() * 256);
      return array;
    },
    subtle: globalThis.crypto ? globalThis.crypto.subtle : undefined,
  };

  const urlModule = { URL: URL, URLSearchParams: URLSearchParams };
  const osModule = {
    EOL: '\n',
    platform: function () { return 'browser'; },
    cwd: function () { return '/sandbox'; },
    tmpdir: function () { return '/sandbox'; },
    homedir: function () { return '/sandbox'; },
  };
  const processShim = {
    argv: ['node', '/sandbox/main.js'],
    env: {},
    platform: 'browser',
    version: '',
    cwd: function () { return '/sandbox'; },
    exit: function (code) { throw new Error('process.exit(' + (code === undefined ? 0 : code) + ') called'); },
    stdout: { write: function (text) { console_.log(String(text).replace(/\n$/, '')); } },
    stderr: { write: function (text) { console_.error(String(text).replace(/\n$/, '')); } },
  };

  const moduleCache = Object.create(null);

  function resolveLocalModule(rawSpecifier) {
    const cleaned = normPath(rawSpecifier);
    if (!cleaned || cleaned.split('/').some(function (seg) { return seg === '..'; })) return null;
    const candidates = [cleaned, cleaned + '.js', cleaned + '.json', cleaned + '/index.js'];
    for (let i = 0; i < candidates.length; i += 1) {
      if (vfs.has(candidates[i])) return candidates[i];
    }
    return null;
  }

  function requireShim(name) {
    const raw = String(name);
    const id = raw.replace(/^node:/, '');
    if (id === 'fs') return nodeFs;
    if (id === 'path') return pathModule;
    if (id === 'util') return utilModule;
    if (id === 'assert') return assert;
    if (id === 'crypto') return cryptoModule;
    if (id === 'url') return urlModule;
    if (id === 'os') return osModule;

    if (raw.startsWith('./') || raw.startsWith('../') || raw.startsWith('/sandbox/') || raw.startsWith('/')) {
      const resolvedKey = resolveLocalModule(raw);
      if (resolvedKey) {
        if (moduleCache[resolvedKey]) return moduleCache[resolvedKey].exports;
        const sourceText = fs.read(resolvedKey);
        if (resolvedKey.endsWith('.json')) {
          const parsed = JSON.parse(sourceText || 'null');
          moduleCache[resolvedKey] = { exports: parsed };
          return parsed;
        }
        const mod = { exports: {} };
        moduleCache[resolvedKey] = mod;
        try {
          const fn = new Function('exports', 'require', 'module', '__filename', '__dirname', sourceText || '');
          const dir = pathModule.dirname('/sandbox/' + resolvedKey);
          fn(mod.exports, requireShim, mod, '/sandbox/' + resolvedKey, dir);
        } catch (err) {
          delete moduleCache[resolvedKey];
          throw err;
        }
        return mod.exports;
      }
      throw new Error('Cannot find module "' + raw + '" in /sandbox.');
    }

    throw new Error(
      'require("' + name + '") is not supported: this sandbox is a browser Worker, not Node. '
      + 'It provides fs, path, util, assert, crypto, url and os over /sandbox only. '
      + 'Rewrite the code with Web APIs, or use language "python".',
    );
  }

  class BufferShim extends Uint8Array {
    toString(encoding) {
      const enc = String(encoding || 'utf8').toLowerCase();
      if (enc === 'base64') return bytesToB64(this);
      if (enc === 'hex') {
        let out = '';
        for (let i = 0; i < this.length; i += 1) out += this[i].toString(16).padStart(2, '0');
        return out;
      }
      return decoder.decode(this);
    }
    static from(input, encoding) {
      if (typeof input === 'string') {
        const enc = String(encoding || 'utf8').toLowerCase();
        if (enc === 'base64') return new BufferShim(b64ToBytes(input));
        if (enc === 'hex') {
          const len = Math.floor(input.length / 2);
          const out = new BufferShim(len);
          for (let i = 0; i < len; i += 1) out[i] = parseInt(input.slice(i * 2, i * 2 + 2), 16);
          return out;
        }
        return new BufferShim(encoder.encode(input));
      }
      if (ArrayBuffer.isView(input)) return new BufferShim(new Uint8Array(input.buffer, input.byteOffset, input.byteLength));
      if (input instanceof ArrayBuffer) return new BufferShim(new Uint8Array(input));
      if (Array.isArray(input)) return new BufferShim(input);
      return new BufferShim(0);
    }
    static alloc(size, fill) {
      const buf = new BufferShim(size);
      if (fill !== undefined) buf.fill(typeof fill === 'string' ? fill.charCodeAt(0) : Number(fill));
      return buf;
    }
    static allocUnsafe(size) { return new BufferShim(size); }
    static isBuffer(obj) { return obj instanceof Uint8Array; }
    static concat(list, totalLength) {
      const len = typeof totalLength === 'number'
        ? totalLength
        : list.reduce((sum, item) => sum + item.length, 0);
      const out = new BufferShim(len);
      let offset = 0;
      for (const item of list) {
        if (offset >= len) break;
        const slice = item.subarray(0, Math.min(item.length, len - offset));
        out.set(slice, offset);
        offset += slice.length;
      }
      return out;
    }
  }

  function rewriteEsmToCjs(source) {
    let out = source
      .replace(/^import\s+\*\s+as\s+([A-Za-z_$][\w$]*)\s+from\s+(['"])([^'"]+)\2\s*;?/gm, 'const $1 = require($2$3$2);')
      .replace(/^import\s+([A-Za-z_$][\w$]*)\s*,\s*\{([^}]+)\}\s+from\s+(['"])([^'"]+)\3\s*;?/gm, (_, def, named, q, mod) => {
        const cleanNamed = named.replace(/\s+as\s+/g, ': ');
        return 'const ' + def + ' = require(' + q + mod + q + '); const {' + cleanNamed + '} = ' + def + ';';
      })
      .replace(/^import\s+\{([^}]+)\}\s+from\s+(['"])([^'"]+)\2\s*;?/gm, (_, named, q, mod) => {
        const cleanNamed = named.replace(/\s+as\s+/g, ': ');
        return 'const {' + cleanNamed + '} = require(' + q + mod + q + ');';
      })
      .replace(/^import\s+([A-Za-z_$][\w$]*)\s+from\s+(['"])([^'"]+)\2\s*;?/gm, 'const $1 = require($2$3$2);')
      .replace(/^import\s+(['"])([^'"]+)\1\s*;?/gm, 'require($1$2$1);')
      .replace(/^export\s+default\s+(?=(?:async\s+)?function\b|class\b)/gm, '')
      .replace(/^export\s+default\s+/gm, 'module.exports = ')
      .replace(/^export\s+(?=(?:async\s+)?function\b|class\b|const\b|let\b|var\b)/gm, '');
    return out;
  }

  function compileUserCode(rawCode) {
    const build = (src) => new Function(
      'console', 'display', 'fs', 'require', 'module', 'exports', 'process', 'Buffer', 'global', '__filename', '__dirname',
      '"use strict";\nreturn (async () => {\n' + src + '\n})();',
    );
    try {
      return build(rawCode);
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      if (!/import|export/i.test(msg)) throw err;
      const rewritten = rewriteEsmToCjs(rawCode);
      if (rewritten === rawCode) throw err;
      return build(rewritten);
    }
  }

  // Signature by CONTENTS, not byte count: an edit that keeps the same size is
  // still a changed file, and the Canvas/artifact promotion depends on it.
  const beforeSignatures = new Map(Array.from(vfs.entries()).map(([k, v]) => [k, v.contentB64]));

  try {
    const moduleShim = { exports: {} };
    const userFn = compileUserCode(code);
    const r = await userFn(
      console_, display, fs, requireShim, moduleShim, moduleShim.exports, processShim, BufferShim, globalThis, '/sandbox/main.js', '/sandbox',
    );
    if (r !== undefined) {
      let repr;
      try { repr = typeof r === 'string' ? r : JSON.stringify(r, null, 2); } catch (_e) { repr = String(r); }
      pushOut('result', { text: repr });
    }
    const all = Array.from(vfs.values());
    const changed = all
      .filter(f => beforeSignatures.get(f.path) !== f.contentB64)
      .map(f => f.path);
    postMessage({
      id, ok: true,
      stdout: stdoutBuf.join('\n'),
      stderr: stderrBuf.join('\n'),
      outputs: richOutputs,
      files: all,
      changedFiles: changed,
    });
  } catch (err) {
    const errName = (err && err.name) ? String(err.name) : 'Error';
    const errMsg = (err && err.message) ? String(err.message) : String(err);
    const formattedError = errName !== 'Error' && !errMsg.startsWith(errName)
      ? errName + ': ' + errMsg
      : errMsg;
    postMessage({
      id, ok: false,
      stdout: stdoutBuf.join('\n'),
      stderr: stderrBuf.join('\n'),
      outputs: richOutputs,
      error: formattedError,
    });
  }
};
`;
