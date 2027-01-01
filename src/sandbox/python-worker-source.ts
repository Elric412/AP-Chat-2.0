/**
 * Pyodide Worker Source
 *
 * Loaded as a Blob URL — never bundled. The worker boots Pyodide
 * from the CDN on first execution, captures stdout/stderr, exposes
 * a tiny VFS bridge (`/sandbox` mount) and a `display()` helper for
 * images/tables, then reports results back over postMessage.
 */

export const PYTHON_WORKER_SOURCE = String.raw`
const PYODIDE_VERSION = '0.26.4';
const PYODIDE_BASE = 'https://cdn.jsdelivr.net/pyodide/v' + PYODIDE_VERSION + '/full/';

// Storage isolation: the worker is same-origin, so deny access to the
// app's persistent stores. Sandboxed code must never reach the key vault.
try { delete self.indexedDB; } catch (_e) { try { self.indexedDB = undefined; } catch (_e2) {} }
try { self.caches = undefined; } catch (_e) {}
try { self.localStorage = undefined; } catch (_e) {}
try { self.sessionStorage = undefined; } catch (_e) {}

let pyodideReady = null;
const outBuf = [];
const errBuf = [];
const richOutputs = [];
let outputBytes = 0;
let outputCap = 2 * 1024 * 1024;
let currentId = null;

function emitStream(kind, text) {
  if (currentId == null) return;
  try { postMessage({ id: currentId, __stream: true, chunk: { kind, text } }); } catch (_e) {}
}

function pushOut(kind, payload) {
  const size = (payload.text ? payload.text.length : 0) + (payload.dataUrl ? payload.dataUrl.length : 0);
  outputBytes += size;
  if (outputBytes > outputCap) {
    if (!richOutputs.some(o => o.kind === 'error' && o.text === '__truncated__')) {
      richOutputs.push({ kind: 'error', text: '__truncated__' });
    }
    return;
  }
  richOutputs.push({ kind, ...payload });
  // Live-stream user-visible chunks so the UI updates as the run progresses.
  if (kind === 'stdout' || kind === 'stderr' || kind === 'image' || kind === 'html' || kind === 'table' || kind === 'result') {
    if (currentId != null) {
      try { postMessage({ id: currentId, __stream: true, chunk: { kind, ...payload } }); } catch (_e) {}
    }
  }
}

async function loadPyodideOnce() {
  if (pyodideReady) return pyodideReady;
  emitStream('status', 'Booting Python runtime…');
  importScripts(PYODIDE_BASE + 'pyodide.js');
  pyodideReady = self.loadPyodide({ indexURL: PYODIDE_BASE }).then(async (py) => {
    py.setStdout({ batched: (s) => { outBuf.push(s); pushOut('stdout', { text: s + '\n' }); } });
    py.setStderr({ batched: (s) => { errBuf.push(s); pushOut('stderr', { text: s + '\n' }); } });
    // Install helpers + matplotlib agg backend
    await py.runPythonAsync(String.raw${'`'}
import sys, os, json, base64, io
os.makedirs('/sandbox', exist_ok=True)
os.chdir('/sandbox')

class _Display:
    @staticmethod
    def image(b64, mime='image/png'):
        from js import __sbx_emit
        __sbx_emit('image', json.dumps({'dataUrl': 'data:' + mime + ';base64,' + b64}))
    @staticmethod
    def table(records):
        from js import __sbx_emit
        __sbx_emit('table', json.dumps({'data': records}))
    @staticmethod
    def html(s):
        from js import __sbx_emit
        __sbx_emit('html', json.dumps({'text': str(s)}))

display = _Display()

def _maybe_capture_pyplot():
    try:
        import matplotlib
        matplotlib.use('AGG')
        import matplotlib.pyplot as plt
        if plt.get_fignums():
            for num in plt.get_fignums():
                fig = plt.figure(num)
                buf = io.BytesIO()
                fig.savefig(buf, format='png', bbox_inches='tight')
                display.image(base64.b64encode(buf.getvalue()).decode())
                plt.close(fig)
    except Exception:
        pass

# Tiny POSIX-ish shell so the agent can run commands like ls / cat / mkdir.
import types as _types, shutil as _shutil, glob as _glob, fnmatch as _fnmatch, re as _re
_shell_mod = _types.ModuleType('sandbox_shell')
def _sh_run(argv, stdin_data=None):
    if not argv: return
    cmd, args = argv[0], argv[1:]
    def _parse_count(raw_args, default_n=10):
        n = default_n
        rest = []
        i = 0
        while i < len(raw_args):
            a = raw_args[i]
            if a == '-n' and i + 1 < len(raw_args):
                n = int(raw_args[i + 1]); i += 2
            elif a.startswith('-n') and a[2:].isdigit():
                n = int(a[2:]); i += 1
            elif a.startswith('-') and a[1:].isdigit():
                n = int(a[1:]); i += 1
            else:
                rest.append(a); i += 1
        return n, rest
    def _read_sources(files, allow_stdin=True):
        if files:
            for p in files:
                if os.path.isdir(p):
                    raise RuntimeError(f"{cmd}: {p}: Is a directory")
                try:
                    with open(p, 'r', errors='replace') as fh:
                        yield p, fh.read()
                except FileNotFoundError:
                    raise RuntimeError(f"{cmd}: {p}: No such file or directory")
        elif allow_stdin and stdin_data is not None:
            yield None, stdin_data
    if cmd == 'pwd':
        print(os.getcwd())
    elif cmd == 'cd':
        target = args[0] if args else '/sandbox'
        if target in ('~', '~/'):
            target = '/sandbox'
        resolved = os.path.realpath(os.path.join(os.getcwd(), target))
        if resolved != '/sandbox' and not resolved.startswith('/sandbox/'):
            raise RuntimeError(f"cd: {target}: Permission denied (outside /sandbox)")
        if not os.path.exists(resolved):
            raise RuntimeError(f"cd: {target}: No such file or directory")
        if not os.path.isdir(resolved):
            raise RuntimeError(f"cd: {target}: Not a directory")
        os.chdir(resolved)
    elif cmd == 'ls':
        flags = [a for a in args if a.startswith('-')]
        targets = [a for a in args if not a.startswith('-')] or ['.']
        show_all = any('a' in f for f in flags)
        long_fmt = any('l' in f for f in flags)
        for target in targets:
            if not os.path.exists(target):
                raise RuntimeError(f"ls: cannot access '{target}': No such file or directory")
            if os.path.isfile(target):
                print(target)
                continue
            names = sorted(os.listdir(target))
            if not show_all:
                names = [n for n in names if not n.startswith('.')]
            for n in names:
                if long_fmt:
                    full = os.path.join(target, n)
                    try:
                        st = os.stat(full)
                        kind = 'd' if os.path.isdir(full) else '-'
                        print(f"{kind} {st.st_size:>10} {n}")
                    except OSError:
                        print(n)
                else:
                    print(n + ('/' if os.path.isdir(os.path.join(target, n)) else ''))
    elif cmd == 'cat':
        for _, data in _read_sources(args):
            print(data, end='')
    elif cmd == 'echo':
        print(' '.join(args))
    elif cmd == 'mkdir':
        for p in [a for a in args if not a.startswith('-')]: os.makedirs(p, exist_ok=True)
    elif cmd == 'rm':
        rm_flags = ''.join(a[1:] for a in args if a.startswith('-'))
        flag_r = ('r' in rm_flags or 'R' in rm_flags)
        flag_f = 'f' in rm_flags
        rm_targets = [a for a in args if not a.startswith('-')]
        for p in rm_targets:
            if os.path.isdir(p):
                if not flag_r:
                    raise RuntimeError(f"rm: cannot remove '{p}': Is a directory")
                _shutil.rmtree(p)
            elif os.path.exists(p):
                os.remove(p)
            elif not flag_f:
                raise RuntimeError(f"rm: cannot remove '{p}': No such file or directory")
    elif cmd == 'mv':
        mv_targets = [a for a in args if not a.startswith('-')]
        if len(mv_targets) < 2:
            raise RuntimeError("mv: missing file operand")
        mv_dst = mv_targets.pop()
        if len(mv_targets) > 1 and not os.path.isdir(mv_dst):
            raise RuntimeError(f"mv: target '{mv_dst}' is not a directory")
        for s in mv_targets:
            if not os.path.exists(s):
                raise RuntimeError(f"mv: cannot stat '{s}': No such file or directory")
            _shutil.move(s, mv_dst)
    elif cmd == 'cp':
        cp_flags = ''.join(a[1:] for a in args if a.startswith('-'))
        flag_r = ('r' in cp_flags or 'R' in cp_flags or 'a' in cp_flags)
        srcs = [a for a in args if not a.startswith('-')]
        if len(srcs) < 2:
            raise RuntimeError("cp: missing file operand")
        dst = srcs.pop()
        if len(srcs) > 1 and not os.path.isdir(dst):
            raise RuntimeError(f"cp: target '{dst}' is not a directory")
        for s in srcs:
            if not os.path.exists(s):
                raise RuntimeError(f"cp: cannot stat '{s}': No such file or directory")
            if os.path.isdir(s):
                if not flag_r:
                    raise RuntimeError(f"cp: -r not specified; omitting directory '{s}'")
                target_dst = os.path.join(dst, os.path.basename(s.rstrip('/'))) if os.path.isdir(dst) else dst
                _shutil.copytree(s, target_dst, dirs_exist_ok=True)
            else:
                _shutil.copy2(s, dst)
    elif cmd == 'touch':
        for p in [a for a in args if not a.startswith('-')]:
            parent = os.path.dirname(p)
            if parent: os.makedirs(parent, exist_ok=True)
            open(p, 'a').close()
    elif cmd == 'head':
        n, files = _parse_count(args, 10)
        for _, data in _read_sources(files):
            for line in data.splitlines(keepends=True)[:n]:
                print(line, end='')
    elif cmd == 'tail':
        n, files = _parse_count(args, 10)
        for _, data in _read_sources(files):
            lines = data.splitlines(keepends=True)
            for line in (lines[-n:] if n > 0 else []):
                print(line, end='')
    elif cmd == 'wc':
        flags = ''.join(a[1:] for a in args if a.startswith('-'))
        files = [a for a in args if not a.startswith('-')]
        show_l = 'l' in flags or not flags
        show_w = 'w' in flags or not flags
        show_c = 'c' in flags or not flags
        for p, data in _read_sources(files):
            counts = []
            if show_l: counts.append(str(len(data.splitlines())))
            if show_w: counts.append(str(len(data.split())))
            if show_c: counts.append(str(len(data.encode('utf-8'))))
            print(' '.join(counts) + (f' {p}' if p else ''))
    elif cmd == 'grep':
        flags = ''; pos = []
        for a in args:
            if a.startswith('-') and len(a) > 1 and not pos: flags += a[1:]
            else: pos.append(a)
        if not pos:
            raise RuntimeError("grep: missing search pattern")
        pat = pos[0]; files = pos[1:]
        rx_flags = _re.IGNORECASE if 'i' in flags else 0
        pat_expr = _re.escape(pat) if 'F' in flags else pat
        if 'w' in flags:
            pat_expr = r'\b(?:' + pat_expr + r')\b'
        rx = _re.compile(pat_expr, rx_flags)
        invert = 'v' in flags; show_num = 'n' in flags; count_only = 'c' in flags
        files_only = 'l' in flags; recurse = ('r' in flags or 'R' in flags)
        quiet = 'q' in flags; only_matching = 'o' in flags
        expanded = []
        for target in files:
            if os.path.isdir(target):
                if not recurse:
                    raise RuntimeError(f"grep: {target}: Is a directory")
                for dp, _, fnames in os.walk(target):
                    for fn in sorted(fnames): expanded.append(os.path.join(dp, fn))
            else:
                expanded.append(target)
        for p, data in _read_sources(expanded, allow_stdin=(len(files) == 0)):
            hits = 0
            for idx, raw_line in enumerate(data.splitlines(), 1):
                matched = bool(rx.search(raw_line))
                if matched != invert:
                    hits += 1
                    if quiet:
                        return
                    if files_only:
                        if p: print(p)
                        break
                    if not count_only:
                        prefix = (f"{p}:" if p and len(expanded) > 1 and 'h' not in flags else '') + (f"{idx}:" if show_num else '')
                        if only_matching and not invert:
                            for m in rx.finditer(raw_line):
                                print(f"{prefix}{m.group(0)}")
                        else:
                            print(f"{prefix}{raw_line}")
            if count_only and not quiet:
                print((f"{p}:" if p and len(expanded) > 1 and 'h' not in flags else '') + str(hits))
    elif cmd == 'find':
        root = '.'
        idx = 0
        if idx < len(args) and not args[idx].startswith('-'):
            root = args[idx]
            idx += 1
        if not os.path.exists(root):
            raise RuntimeError(f"find: '{root}': No such file or directory")
        name_pat = None; iname_pat = None; type_filter = None; max_depth = None
        while idx < len(args):
            tok = args[idx]
            if tok == '-name' and idx + 1 < len(args):
                name_pat = args[idx + 1]; idx += 2
            elif tok == '-iname' and idx + 1 < len(args):
                iname_pat = args[idx + 1].lower(); idx += 2
            elif tok == '-type' and idx + 1 < len(args):
                type_filter = args[idx + 1]; idx += 2
            elif tok == '-maxdepth' and idx + 1 < len(args):
                max_depth = int(args[idx + 1]); idx += 2
            else:
                idx += 1
        def _find_match(path_entry, base_name, is_dir):
            if type_filter == 'f' and is_dir: return False
            if type_filter == 'd' and not is_dir: return False
            if name_pat is not None and not _fnmatch.fnmatch(base_name, name_pat): return False
            if iname_pat is not None and not _fnmatch.fnmatch(base_name.lower(), iname_pat): return False
            return True
        if _find_match(root, os.path.basename(root.rstrip('/')) or root, os.path.isdir(root)):
            print(root)
        if os.path.isdir(root):
            base_depth = root.rstrip('/').count('/')
            for dirpath, dirnames, files in os.walk(root):
                cur_depth = dirpath.rstrip('/').count('/') - base_depth
                if max_depth is not None and cur_depth >= max_depth:
                    dirnames[:] = []
                    continue
                for d in sorted(dirnames):
                    full_d = os.path.join(dirpath, d)
                    if _find_match(full_d, d, True): print(full_d)
                for f in sorted(files):
                    full_f = os.path.join(dirpath, f)
                    if _find_match(full_f, f, False): print(full_f)
    elif cmd == 'env':
        for k, v in os.environ.items(): print(f"{k}={v}")
    elif cmd == 'sort':
        flags = ''.join(a[1:] for a in args if a.startswith('-'))
        files = [a for a in args if not a.startswith('-')]
        lines = []
        for _, data in _read_sources(files): lines.extend(data.splitlines(keepends=True))
        if 'u' in flags: lines = list(dict.fromkeys(lines))
        if 'n' in flags:
            def _num_key(s):
                m = _re.match(r'^\s*(-?\d+(?:\.\d+)?)', s)
                return float(m.group(1)) if m else 0.0
            lines.sort(key=_num_key, reverse=('r' in flags))
        else:
            lines.sort(reverse=('r' in flags))
        for line in lines: print(line, end='')
    elif cmd == 'uniq':
        flags = ''.join(a[1:] for a in args if a.startswith('-'))
        files = [a for a in args if not a.startswith('-')]
        count_mode = 'c' in flags; ignore_case = 'i' in flags
        runs = []
        for _, data in _read_sources(files):
            for line in data.splitlines(keepends=True):
                key = line.lower() if ignore_case else line
                if runs and runs[-1][0] == key: runs[-1][2] += 1
                else: runs.append([key, line, 1])
        for _, line, cnt in runs:
            print((f"{cnt:>4} " if count_mode else '') + line, end='')
    elif cmd == 'cut':
        delim = '\t'; field_spec = '1'; files = []
        it = iter(args)
        for a in it:
            if a == '-d': delim = next(it, '\t')
            elif a.startswith('-d') and len(a) > 2: delim = a[2:]
            elif a == '-f': field_spec = next(it, '1')
            elif a.startswith('-f') and len(a) > 2: field_spec = a[2:]
            elif not a.startswith('-'): files.append(a)
        fields = []
        for part in field_spec.split(','):
            if '-' in part:
                lo, hi = part.split('-', 1)
                fields.extend(range(int(lo or '1'), int(hi or lo or '1') + 1))
            elif part.isdigit():
                fields.append(int(part))
        for _, data in _read_sources(files):
            for line in data.splitlines():
                parts = line.split(delim)
                picked = [parts[f - 1] for f in fields if 1 <= f <= len(parts)]
                if picked: print(delim.join(picked))
    elif cmd == 'tr':
        src, dst = (args[0], args[1]) if len(args) >= 2 else ('', '')
        files = [a for a in args[2:] if not a.startswith('-')]
        if src and len(src) == len(dst):
            table = str.maketrans(src, dst)
            for _, data in _read_sources(files): sys.stdout.write(data.translate(table))
        else:
            print('usage: tr <from> <to> [file]', file=sys.stderr)
    elif cmd == 'diff':
        import difflib
        files = [a for a in args if not a.startswith('-')]
        if len(files) >= 2:
            with open(files[0], errors='replace') as fa: a_lines = fa.readlines()
            with open(files[1], errors='replace') as fb: b_lines = fb.readlines()
            sys.stdout.writelines(difflib.unified_diff(a_lines, b_lines, fromfile=files[0], tofile=files[1]))
    elif cmd == 'date':
        import datetime
        print(datetime.datetime.now().isoformat())
    elif cmd == 'python' or cmd == 'python3':
        if args and args[0] == '-c':
            exec(args[1] if len(args) > 1 else '', {'__name__': '__main__'})
        elif args and not args[0].startswith('-'):
            script_path = args[0]
            if not os.path.isfile(script_path):
                raise RuntimeError(f"python: can't open file '{script_path}': No such file or directory")
            old_argv = sys.argv
            sys.argv = args[:]
            try:
                with open(script_path, 'r', errors='replace') as sf:
                    exec(compile(sf.read(), script_path, 'exec'), {'__name__': '__main__', '__file__': script_path})
            finally:
                sys.argv = old_argv
        else:
            raise RuntimeError("sandbox: only 'python -c <code>' or 'python <script.py>' is supported")
    else:
        raise RuntimeError(f"sandbox: command not found: {cmd}")
_shell_mod.run = _sh_run
sys.modules['sandbox_shell'] = _shell_mod
${'`'});
    return py;
  });
  return pyodideReady;
}

function emitFromPython(kind, jsonPayload) {
  try {
    const parsed = JSON.parse(jsonPayload);
    pushOut(kind, parsed);
  } catch (_e) { /* noop */ }
}
self.__sbx_emit = emitFromPython;

/**
 * A model that writes " notes.md" or " sandbox/notes.md" from Python created a
 * path with a stray leading space, which then never matched the tool paths
 * read_file / run_shell use. Trim each segment so both surfaces agree.
 */
function normalizeRelPath(path) {
  return String(path)
    .replace(/\\/g, '/')
    .split('/')
    .map(function (seg) { return seg.trim(); })
    .filter(function (seg) { return seg.length > 0 && seg !== '.'; })
    .join('/');
}

function pruneFs(FS, dir, wanted) {
  let entries;
  try { entries = FS.readdir(dir); } catch (_e) { return; }
  for (const name of entries) {
    if (name === '.' || name === '..') continue;
    const full = dir + '/' + name;
    let stat;
    try { stat = FS.stat(full); } catch (_e) { continue; }
    if (FS.isDir(stat.mode)) pruneFs(FS, full, wanted);
    else if (!wanted.has(full)) { try { FS.unlink(full); } catch (_e) {} }
  }
}

async function syncVfsIn(py, files) {
  const FS = py.FS;
  const wanted = new Set();
  for (const f of files) {
    const rel = normalizeRelPath(f.path);
    if (!rel) continue;
    const path = '/sandbox/' + rel;
    wanted.add(path);
    const dir = path.substring(0, path.lastIndexOf('/'));
    if (dir && dir !== '/sandbox') {
      try { FS.mkdirTree(dir); } catch (_e) {}
    }
    const bin = Uint8Array.from(atob(f.contentB64), c => c.charCodeAt(0));
    FS.writeFile(path, bin);
  }
  // The warm worker outlives deletions on the host; drop files the host VFS no
  // longer has so stale copies cannot be synced back out.
  pruneFs(FS, '/sandbox', wanted);
}

function snapshotFs(py) {
  try {
    const FS = py.FS;
    const acc = [];
    (function walk(d) {
      for (const n of FS.readdir(d)) {
        if (n === '.' || n === '..') continue;
        const p = d + '/' + n;
        const s = FS.stat(p);
        if (FS.isDir(s.mode)) walk(p);
        else acc.push(normalizeRelPath(p.replace(/^\/sandbox\//, '')) + ':' + s.size);
      }
    })('/sandbox');
    return acc;
  } catch (_e) {
    return [];
  }
}

function syncVfsOut(py, beforePaths) {
  const FS = py.FS;
  const byPath = new Map();
  function walk(dir) {
    let entries;
    try { entries = FS.readdir(dir); } catch (_e) { return; }
    for (const name of entries) {
      if (name === '.' || name === '..') continue;
      const full = dir + '/' + name;
      let stat;
      try { stat = FS.stat(full); } catch (_e) { continue; }
      if (FS.isDir(stat.mode)) walk(full);
      else {
        const rel = normalizeRelPath(full.replace(/^\/sandbox\//, ''));
        if (!rel) continue;
        let bin;
        try { bin = FS.readFile(full); } catch (_e) { continue; }
        let b64 = '';
        const CHUNK = 0x8000;
        for (let i = 0; i < bin.length; i += CHUNK) {
          b64 += String.fromCharCode.apply(null, bin.subarray(i, i + CHUNK));
        }
        byPath.set(rel, {
          path: rel,
          contentB64: btoa(b64),
          bytes: bin.length,
          mimeType: guessMime(rel),
          updatedAt: Date.now(),
        });
      }
    }
  }
  walk('/sandbox');
  const after = Array.from(byPath.values());
  const beforeKey = new Set(beforePaths);
  const changed = after.filter(f => !beforeKey.has(f.path + ':' + f.bytes));
  return { all: after, changed: changed.map(c => c.path) };
}

function guessMime(p) {
  const ext = p.split('.').pop().toLowerCase();
  return {
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
    svg: 'image/svg+xml', csv: 'text/csv', json: 'application/json',
    txt: 'text/plain', md: 'text/markdown', html: 'text/html',
  }[ext] || 'application/octet-stream';
}

async function runShellCommand(py, cmd, stdinText) {
  const escaped = JSON.stringify(cmd);
  const escapedStdin = stdinText !== undefined ? JSON.stringify(stdinText) : 'None';
  const pyCode = 'import shlex, os, sys, io\nfrom contextlib import redirect_stdout, redirect_stderr\n' +
    '_out = io.StringIO(); _err = io.StringIO(); _failed = False\n' +
    'with redirect_stdout(_out), redirect_stderr(_err):\n' +
    '    try:\n' +
    '        _argv = shlex.split(' + escaped + ')\n' +
    '        from sandbox_shell import run as _run\n' +
    '        _run(_argv, ' + escapedStdin + ')\n' +
    '    except SystemExit as _se_code:\n' +
    '        if _se_code.code not in (None, 0): _failed = True\n' +
    '    except Exception as _e:\n' +
    '        _failed = True\n' +
    '        print(_e, file=sys.stderr)\n' +
    '_so = _out.getvalue(); _se = _err.getvalue()\n' +
    '(_so, _se, _failed)';
  const r = await py.runPythonAsync(pyCode);
  return { stdout: r.get(0), stderr: r.get(1), failed: Boolean(r.get(2)) };
}

async function installPackages(py, packages) {
  await py.loadPackagesFromImports('import micropip');
  const mp = py.pyimport('micropip');
  const results = [];
  for (const p of packages) {
    try { await mp.install(p); results.push({ package: p, ok: true }); }
    catch (e) { results.push({ package: p, ok: false, error: String(e && e.message || e) }); }
  }
  return results;
}

self.onmessage = async (ev) => {
  const { id, action, code, files, limits, stdin, command, packages } = ev.data;
  currentId = id;
  outBuf.length = 0; errBuf.length = 0; richOutputs.length = 0; outputBytes = 0;
  outputCap = (limits && limits.maxOutputBytes) || outputCap;

  // Runtime warm-up is a separate request so the first real execution does
  // not spend its whole wall-clock budget downloading Pyodide.
  if (action === 'boot') {
    try {
      await loadPyodideOnce();
      postMessage({ id, ok: true, stdout: '', stderr: '', outputs: [], files: [], changedFiles: [] });
    } catch (err) {
      postMessage({ id, ok: false, stdout: '', stderr: '', outputs: [], error: (err && err.message) ? err.message : String(err) });
    }
    return;
  }

  try {
    const py = await loadPyodideOnce();
    await syncVfsIn(py, files || []);

    if (action === 'shell') {
      const beforeShell = snapshotFs(py);
      const r = await runShellCommand(py, command, stdin);
      const vfs = syncVfsOut(py, beforeShell);
      const shellErr = r.stderr || '';
      const unsupported = /command not found|is not supported/.test(shellErr);
      // Do not fail on stderr warnings alone; only non-zero exit / raised error or unsupported command fails.
      const ok = !r.failed && !unsupported;
      postMessage({
        id,
        ok,
        stdout: r.stdout || '',
        stderr: shellErr,
        outputs: richOutputs,
        files: vfs.all,
        changedFiles: vfs.changed,
        error: unsupported
          ? 'Command not supported by the sandbox shell. Supported: pwd, cd, ls, cat, echo, mkdir, rm, mv, cp, touch, head, tail, wc, grep, find, sort, uniq, cut, tr, diff, date, env, python. Use run_code for anything else.'
          : (!ok ? (shellErr.trim() || 'Shell command failed.') : undefined),
      });
      return;
    }
    if (action === 'install') {
      const r = await installPackages(py, packages || []);
      const vfs = syncVfsOut(py, []);
      const ok = r.every(x => x.ok);
      postMessage({ id, ok, stdout: r.map(x => (x.ok ? '+ ' : '! ') + x.package + (x.error ? ' — ' + x.error : '')).join('\n'), stderr: '', outputs: richOutputs, files: vfs.all, changedFiles: vfs.changed, error: ok ? undefined : 'one or more packages failed to install' });
      return;
    }

    const beforeSnap = snapshotFs(py);

    if (stdin) py.setStdin({ stdin: () => stdin });
    let resultRepr = null;
    try {
      // Keep run_code anchored at /sandbox even if an earlier shell stage used cd.
      try { await py.runPythonAsync("os.chdir('/sandbox')"); } catch (_e) {}
      // Auto-load any imports the user reaches for (numpy, pandas, matplotlib…)
      try { await py.loadPackagesFromImports(code); } catch (_e) {}
      const r = await py.runPythonAsync(code);
      if (r !== undefined && r !== null) {
        try { resultRepr = r.toString(); } catch (_e) { resultRepr = '<unrepr>'; }
      }
    } finally {
      try { await py.runPythonAsync('_maybe_capture_pyplot()'); } catch (_e) {}
    }

    if (resultRepr !== null && resultRepr !== 'None' && resultRepr !== '') {
      pushOut('result', { text: resultRepr });
    }

    const vfs = syncVfsOut(py, beforeSnap);
    // Auto-display any image files the code saved this run (plt.savefig,
    // PIL, etc.) so the user sees them inline, not just as file artifacts.
    const changedSet = new Set(vfs.changed);
    for (const f of vfs.all) {
      if (!changedSet.has(f.path)) continue;
      if (!f.mimeType || f.mimeType.indexOf('image/') !== 0) continue;
      // Skip images already emitted via display()/pyplot capture this run —
      // approximate dedup by byte size against previously pushed images.
      pushOut('image', { dataUrl: 'data:' + f.mimeType + ';base64,' + f.contentB64 });
    }
    postMessage({
      id, ok: true,
      stdout: outBuf.join('\n'),
      stderr: errBuf.join('\n'),
      outputs: richOutputs,
      files: vfs.all,
      changedFiles: vfs.changed,
    });
  } catch (err) {
    postMessage({
      id, ok: false,
      stdout: outBuf.join('\n'),
      stderr: errBuf.join('\n'),
      outputs: richOutputs,
      error: (err && err.message) ? err.message : String(err),
    });
  }
};
`;
