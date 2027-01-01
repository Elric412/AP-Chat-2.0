/**
 * Synchronous virtual-filesystem shell runner for Tier-0 commands.
 *
 * Keeps ordinary shell inspection and file commands off Pyodide so simple
 * calls complete immediately without a 10 MB runtime download or Web Worker.
 */

export interface LocalShellVfs {
  readText(path: string): string | null;
  writeText(path: string, content: string, mimeType?: string): void;
  deleteFile(path: string): boolean;
  hasFile(path: string): boolean;
  listFilePaths(): string[];
  copyFileEntry(src: string, dst: string): void;
  dirs: Set<string>;
}

export interface LocalShellOutcome {
  status: 'success' | 'error';
  stdout: string;
  stderr: string;
  changedFiles: string[];
  cwd?: string;
  error?: string;
}

interface ParsedArg {
  value: string;
  quoted: boolean;
}

export function splitCommandArgs(command: string): { ok: true; args: ParsedArg[] } | { ok: false; error: string } {
  const args: ParsedArg[] = [];
  let current = '';
  let started = false;
  let quoted = false;
  let quote: '"' | "'" | null = null;

  const pushCurrent = () => {
    if (!started) return;
    args.push({ value: current, quoted });
    current = '';
    started = false;
    quoted = false;
  };

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < command.length) {
        const next = command[i + 1]!;
        if (next === '"' || next === '\\') {
          current += next;
          i += 1;
          continue;
        }
      }
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
      quoted = true;
      continue;
    }
    if (ch === '\\' && i + 1 < command.length) {
      current += command[i + 1]!;
      started = true;
      i += 1;
      continue;
    }
    if (/\s/.test(ch)) {
      pushCurrent();
      continue;
    }
    current += ch;
    started = true;
  }

  if (quote) {
    return { ok: false, error: `Unclosed ${quote === '"' ? 'double' : 'single'} quote.` };
  }
  pushCurrent();
  return { ok: true, args };
}

type PathResolve = { ok: true; path: string } | { ok: false; error: string };

function normalizeCwd(raw?: string): string {
  if (!raw) return '';
  const cleaned = raw.trim().replace(/\\/g, '/').replace(/^\/sandbox\/?/, '').replace(/^\/+/, '').replace(/\/+$/, '');
  if (!cleaned) return '';
  const parts = cleaned.split('/').filter((seg) => seg.length > 0 && seg !== '.');
  if (parts.some((seg) => seg === '..')) return '';
  return parts.join('/');
}

function resolvePath(raw: string, cwd = ''): PathResolve {
  if (raw.includes('\0')) {
    return { ok: false, error: `Invalid path "${raw}": contains NUL byte.` };
  }
  const unified = raw.trim().replace(/\\/g, '/');
  if (/^[A-Za-z]:\//.test(unified)) {
    return { ok: false, error: `Path "${raw}" is outside the sandbox.` };
  }

  let baseParts: string[] = [];
  let rel = unified;
  if (rel === '~' || rel === '~/' || rel === '/sandbox' || rel === '/sandbox/') {
    return { ok: true, path: '' };
  }
  if (rel.startsWith('~/')) {
    rel = rel.slice(2);
  } else if (rel.startsWith('/sandbox/')) {
    rel = rel.slice('/sandbox/'.length);
  } else if (rel.startsWith('/')) {
    return { ok: false, error: `Path "${raw}" is outside the sandbox.` };
  } else if (cwd) {
    baseParts = cwd.split('/').filter(Boolean);
  }

  const stack = [...baseParts];
  for (const seg of rel.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (stack.length === 0) {
        return { ok: false, error: `Path "${raw}" escapes the sandbox root. Use a path inside the sandbox, for example "notes.md".` };
      }
      stack.pop();
      continue;
    }
    stack.push(seg);
  }
  return { ok: true, path: stack.join('/') };
}

function parentDir(filePath: string): string {
  const idx = filePath.lastIndexOf('/');
  return idx === -1 ? '' : filePath.slice(0, idx);
}

function baseName(filePath: string): string {
  const idx = filePath.lastIndexOf('/');
  return idx === -1 ? filePath : filePath.slice(idx + 1);
}

function joinPath(dir: string, name: string): string {
  return dir ? `${dir}/${name}` : name;
}

function isDir(dirPath: string, vfs: LocalShellVfs): boolean {
  if (dirPath === '') return true;
  if (vfs.dirs.has(dirPath)) return true;
  const prefix = `${dirPath}/`;
  for (const fp of vfs.listFilePaths()) {
    if (fp.startsWith(prefix)) return true;
  }
  for (const d of vfs.dirs) {
    if (d.startsWith(prefix)) return true;
  }
  return false;
}

function ensureParentDirs(dirPath: string, vfs: LocalShellVfs): void {
  if (!dirPath) return;
  const parts = dirPath.split('/');
  let acc = '';
  for (const part of parts) {
    acc = acc ? `${acc}/${part}` : part;
    vfs.dirs.add(acc);
  }
}

function listChildren(dirPath: string, vfs: LocalShellVfs): Array<{ name: string; fullPath: string; isDir: boolean }> {
  const map = new Map<string, { name: string; fullPath: string; isDir: boolean }>();
  const prefix = dirPath ? `${dirPath}/` : '';

  for (const fp of vfs.listFilePaths()) {
    if (prefix && !fp.startsWith(prefix)) continue;
    const rest = prefix ? fp.slice(prefix.length) : fp;
    if (!rest) continue;
    const slash = rest.indexOf('/');
    if (slash === -1) {
      map.set(rest, { name: rest, fullPath: fp, isDir: false });
    } else {
      const sub = rest.slice(0, slash);
      map.set(sub, { name: sub, fullPath: joinPath(dirPath, sub), isDir: true });
    }
  }

  for (const dp of vfs.dirs) {
    if (prefix && !dp.startsWith(prefix)) continue;
    const rest = prefix ? dp.slice(prefix.length) : dp;
    if (!rest) continue;
    const sub = rest.split('/')[0]!;
    if (!map.has(sub)) {
      map.set(sub, { name: sub, fullPath: joinPath(dirPath, sub), isDir: true });
    }
  }

  return [...map.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function allSubDirs(rootDir: string, vfs: LocalShellVfs): string[] {
  const dirs = new Set<string>();
  const prefix = rootDir ? `${rootDir}/` : '';
  for (const dp of vfs.dirs) {
    if (!prefix || dp.startsWith(prefix)) dirs.add(dp);
  }
  for (const fp of vfs.listFilePaths()) {
    if (prefix && !fp.startsWith(prefix)) continue;
    let cur = parentDir(fp);
    while (cur && (!prefix || cur === rootDir || cur.startsWith(prefix))) {
      dirs.add(cur);
      cur = parentDir(cur);
    }
  }
  if (rootDir && isDir(rootDir, vfs)) dirs.add(rootDir);
  return [...dirs].sort();
}

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  const body = escaped.replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]');
  return new RegExp(`^${body}$`);
}

function fnmatch(text: string, pattern: string, ignoreCase = false): boolean {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  const body = escaped.replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${body}$`, ignoreCase ? 'i' : '').test(text);
}

function expandArgGlobs(cmd: string, args: ParsedArg[], vfs: LocalShellVfs, cwd = ''): string[] {
  const out: string[] = [];
  let skipNextPattern = false;
  let positionalIndex = 0;

  for (const arg of args) {
    if (skipNextPattern) {
      out.push(arg.value);
      skipNextPattern = false;
      continue;
    }
    if (cmd === 'find' && (arg.value === '-name' || arg.value === '-iname')) {
      out.push(arg.value);
      skipNextPattern = true;
      continue;
    }
    const isFlag = arg.value.startsWith('-');
    const isGrepPattern = cmd === 'grep' && !isFlag && positionalIndex === 0;
    if (!isFlag) positionalIndex += 1;

    if (arg.quoted || !/[*?]/.test(arg.value) || isGrepPattern) {
      out.push(arg.value);
      continue;
    }

    const resolved = resolvePath(arg.value, cwd);
    if (!resolved.ok) {
      out.push(arg.value);
      continue;
    }
    const rx = globToRegExp(resolved.path);
    const candidates = [...new Set([...vfs.listFilePaths(), ...allSubDirs('', vfs)])].sort();
    const matches = candidates.filter((entry) => rx.test(entry));
    if (matches.length > 0) out.push(...matches);
    else out.push(arg.value);
  }
  return out;
}

function splitLinesKeepEnds(text: string): string[] {
  if (!text) return [];
  const matches = text.match(/[^\n]*\n|[^\n]+$/g);
  return matches ?? [];
}

function parseLineCount(args: string[], defaultCount: number): { count: number; files: string[] } {
  let count = defaultCount;
  const files: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (a === '-n' && i + 1 < args.length) {
      const n = Number.parseInt(args[i + 1]!, 10);
      if (!Number.isNaN(n) && n >= 0) count = n;
      i += 1;
    } else if (/^-n\d+$/.test(a)) {
      count = Number.parseInt(a.slice(2), 10);
    } else if (/^-\d+$/.test(a)) {
      count = Number.parseInt(a.slice(1), 10);
    } else if (!a.startsWith('-')) {
      files.push(a);
    }
  }
  return { count, files };
}

function readSources(
  cmd: string,
  fileArgs: string[],
  vfs: LocalShellVfs,
  stdin?: string,
  cwd = '',
): { ok: true; sources: Array<{ path: string; data: string }> } | { ok: false; error: string } {
  if (fileArgs.length === 0) {
    if (stdin !== undefined) return { ok: true, sources: [{ path: '', data: stdin }] };
    return { ok: false, error: `${cmd}: missing file operand` };
  }
  const sources: Array<{ path: string; data: string }> = [];
  for (const raw of fileArgs) {
    if (raw === '-') {
      sources.push({ path: '', data: stdin ?? '' });
      continue;
    }
    const res = resolvePath(raw, cwd);
    if (!res.ok) return { ok: false, error: `${cmd}: ${res.error}` };
    if (isDir(res.path, vfs) && !vfs.hasFile(res.path)) {
      return { ok: false, error: `${cmd}: ${raw}: Is a directory` };
    }
    const data = vfs.readText(res.path);
    if (data === null) {
      return { ok: false, error: `${cmd}: ${raw}: No such file or directory` };
    }
    sources.push({ path: raw, data });
  }
  return { ok: true, sources };
}

function expandTrSet(spec: string): string {
  const unescaped = spec.replace(/\\n/g, '\n').replace(/\\t/g, '\t').replace(/\\r/g, '\r').replace(/\\\\/g, '\\');
  let out = '';
  for (let i = 0; i < unescaped.length; i += 1) {
    if (i + 2 < unescaped.length && unescaped[i + 1] === '-') {
      const start = unescaped.charCodeAt(i);
      const end = unescaped.charCodeAt(i + 2);
      if (start <= end) {
        for (let code = start; code <= end; code += 1) {
          out += String.fromCharCode(code);
        }
        i += 2;
        continue;
      }
    }
    out += unescaped[i]!;
  }
  return out;
}

function fail(error: string, changedFiles: string[] = []): LocalShellOutcome {
  return { status: 'error', stdout: '', stderr: error, changedFiles, error };
}

function succeed(stdout: string, changedFiles: string[] = []): LocalShellOutcome {
  return { status: 'success', stdout, stderr: '', changedFiles };
}

export function runLocalShell(
  command: string,
  vfs: LocalShellVfs,
  stdin?: string,
  initialCwd = '',
): LocalShellOutcome {
  const cwd = normalizeCwd(initialCwd);
  const absCwd = cwd ? `/sandbox/${cwd}` : '/sandbox';
  const trimmed = command.trim();
  if (!trimmed) return fail('Empty command.');

  const split = splitCommandArgs(trimmed);
  if (!split.ok) return fail(split.error);
  if (split.args.length === 0) return fail('Empty command.');

  const cmd = split.args[0]!.value;
  const rawArgs = split.args.slice(1);
  const args = expandArgGlobs(cmd, rawArgs, vfs, cwd);
  const changed = new Set<string>();

  switch (cmd) {
    case 'true':
      return succeed('');
    case 'false':
      return fail('');
    case 'pwd':
      return succeed(absCwd);
    case 'cd': {
      const target = args[0] ?? '/sandbox';
      if (target === '-') {
        return { ...succeed('/sandbox'), cwd: '' };
      }
      const res = resolvePath(target, cwd);
      if (!res.ok) return fail(`cd: ${res.error}`);
      if (res.path && vfs.hasFile(res.path)) {
        return fail(`cd: ${target}: Not a directory`);
      }
      if (res.path && !isDir(res.path, vfs)) {
        return fail(`cd: ${target}: No such file or directory`);
      }
      return { ...succeed(''), cwd: res.path };
    }
    case 'env':
      return succeed(['SANDBOX=1', 'HOME=/sandbox', `PWD=${absCwd}`, 'PATH=/sandbox/bin'].join('\n'));
    case 'date':
      return succeed(new Date().toISOString());

    case 'echo': {
      let interpretEscapes = false;
      let idx = 0;
      while (idx < args.length && /^-[neE]+$/.test(args[idx]!)) {
        if (args[idx]!.includes('e')) interpretEscapes = true;
        if (args[idx]!.includes('E')) interpretEscapes = false;
        idx += 1;
      }
      let out = args.slice(idx).join(' ');
      if (interpretEscapes) {
        out = out.replace(/\\n/g, '\n').replace(/\\t/g, '\t').replace(/\\r/g, '\r').replace(/\\\\/g, '\\');
      }
      return succeed(out);
    }

    case 'ls': {
      const flags = args.filter((a) => a.startsWith('-'));
      const targets = args.filter((a) => !a.startsWith('-'));
      const listTargets = targets.length > 0 ? targets : ['.'];
      const showAll = flags.some((f) => f.includes('a'));
      const longFmt = flags.some((f) => f.includes('l'));
      const recursive = flags.some((f) => f.includes('R'));
      const lines: string[] = [];

      const formatDir = (dirPath: string) => {
        const children = listChildren(dirPath, vfs).filter((c) => showAll || !c.name.startsWith('.'));
        for (const child of children) {
          if (longFmt) {
            if (child.isDir) {
              lines.push(`d ${'0'.padStart(10)} ${child.name}/`);
            } else {
              const size = (vfs.readText(child.fullPath) ?? '').length;
              lines.push(`- ${String(size).padStart(10)} ${child.name}`);
            }
          } else {
            lines.push(child.isDir ? `${child.name}/` : child.name);
          }
        }
        if (recursive) {
          for (const child of children) {
            if (child.isDir) {
              lines.push('', `${child.fullPath}:`);
              formatDir(child.fullPath);
            }
          }
        }
      };

      for (let i = 0; i < listTargets.length; i += 1) {
        const rawTarget = listTargets[i]!;
        const res = resolvePath(rawTarget, cwd);
        if (!res.ok) return fail(`ls: ${res.error}`);
        const target = res.path;

        if (vfs.hasFile(target)) {
          if (longFmt) {
            const size = (vfs.readText(target) ?? '').length;
            lines.push(`- ${String(size).padStart(10)} ${rawTarget}`);
          } else {
            lines.push(rawTarget);
          }
          continue;
        }
        if (!isDir(target, vfs)) {
          return fail(`ls: cannot access '${rawTarget}': No such file or directory`);
        }
        if (listTargets.length > 1) {
          if (i > 0) lines.push('');
          lines.push(`${rawTarget}:`);
        }
        formatDir(target);
      }
      return succeed(lines.join('\n'));
    }

    case 'cat': {
      const showNums = args.some((a) => a === '-n');
      const fileArgs = args.filter((a) => a === '-' || !a.startsWith('-'));
      const read = readSources('cat', fileArgs, vfs, stdin, cwd);
      if (!read.ok) return fail(read.error);
      let out = read.sources.map((s) => s.data).join('');
      if (showNums && out.length > 0) {
        const numbered = splitLinesKeepEnds(out).map((line, i) => `${String(i + 1).padStart(6)}  ${line}`);
        out = numbered.join('');
      }
      return succeed(out);
    }

    case 'mkdir': {
      const flagP = args.some((a) => a.startsWith('-') && a.includes('p'));
      const targets = args.filter((a) => !a.startsWith('-'));
      if (targets.length === 0) return fail('mkdir: missing operand');
      for (const raw of targets) {
        const res = resolvePath(raw, cwd);
        if (!res.ok) return fail(`mkdir: ${res.error}`);
        if (!res.path) continue;
        if (vfs.hasFile(res.path)) {
          return fail(`mkdir: cannot create directory '${raw}': File exists`);
        }
        if (!flagP) {
          const parent = parentDir(res.path);
          if (parent && !isDir(parent, vfs)) {
            return fail(`mkdir: cannot create directory '${raw}': No such file or directory`);
          }
          if (isDir(res.path, vfs)) {
            return fail(`mkdir: cannot create directory '${raw}': File exists`);
          }
          vfs.dirs.add(res.path);
        } else {
          ensureParentDirs(res.path, vfs);
        }
      }
      return succeed('');
    }

    case 'rm': {
      const flagStr = args.filter((a) => a.startsWith('-')).map((a) => a.slice(1)).join('');
      const flagR = flagStr.includes('r') || flagStr.includes('R');
      const flagF = flagStr.includes('f');
      const targets = args.filter((a) => !a.startsWith('-'));
      if (targets.length === 0 && !flagF) return fail('rm: missing operand');

      for (const raw of targets) {
        const res = resolvePath(raw, cwd);
        if (!res.ok) return fail(`rm: ${res.error}`);
        if (!res.path) return fail("rm: cannot remove sandbox root '/'");

        if (vfs.hasFile(res.path)) {
          if (vfs.deleteFile(res.path)) changed.add(res.path);
          continue;
        }
        if (isDir(res.path, vfs)) {
          if (!flagR) {
            return fail(`rm: cannot remove '${raw}': Is a directory`);
          }
          const prefix = `${res.path}/`;
          for (const fp of vfs.listFilePaths()) {
            if (fp.startsWith(prefix) && vfs.deleteFile(fp)) changed.add(fp);
          }
          for (const dp of [...vfs.dirs]) {
            if (dp === res.path || dp.startsWith(prefix)) vfs.dirs.delete(dp);
          }
          continue;
        }
        if (!flagF) {
          return fail(`rm: cannot remove '${raw}': No such file or directory`);
        }
      }
      return succeed('', [...changed]);
    }

    case 'touch': {
      const targets = args.filter((a) => !a.startsWith('-'));
      if (targets.length === 0) return fail('touch: missing file operand');
      for (const raw of targets) {
        const res = resolvePath(raw, cwd);
        if (!res.ok) return fail(`touch: ${res.error}`);
        if (!res.path) continue;
        ensureParentDirs(parentDir(res.path), vfs);
        if (!vfs.hasFile(res.path)) {
          vfs.writeText(res.path, '', 'text/plain');
          changed.add(res.path);
        }
      }
      return succeed('', [...changed]);
    }

    case 'mv': {
      const targets = args.filter((a) => !a.startsWith('-'));
      if (targets.length < 2) return fail('mv: missing file operand');
      const rawDst = targets.pop()!;
      const dstRes = resolvePath(rawDst, cwd);
      if (!dstRes.ok) return fail(`mv: ${dstRes.error}`);
      const dstIsDir = isDir(dstRes.path, vfs) && !vfs.hasFile(dstRes.path);
      if (targets.length > 1 && !dstIsDir) {
        return fail(`mv: target '${rawDst}' is not a directory`);
      }

      for (const rawSrc of targets) {
        const srcRes = resolvePath(rawSrc, cwd);
        if (!srcRes.ok) return fail(`mv: ${srcRes.error}`);
        if (vfs.hasFile(srcRes.path)) {
          const finalDst = dstIsDir ? joinPath(dstRes.path, baseName(srcRes.path)) : dstRes.path;
          ensureParentDirs(parentDir(finalDst), vfs);
          vfs.copyFileEntry(srcRes.path, finalDst);
          if (srcRes.path !== finalDst) {
            vfs.deleteFile(srcRes.path);
            changed.add(srcRes.path);
          }
          changed.add(finalDst);
        } else if (isDir(srcRes.path, vfs)) {
          const targetBase = dstIsDir ? joinPath(dstRes.path, baseName(srcRes.path)) : dstRes.path;
          const prefix = `${srcRes.path}/`;
          ensureParentDirs(targetBase, vfs);
          for (const fp of vfs.listFilePaths()) {
            if (fp.startsWith(prefix)) {
              const moved = joinPath(targetBase, fp.slice(prefix.length));
              ensureParentDirs(parentDir(moved), vfs);
              vfs.copyFileEntry(fp, moved);
              vfs.deleteFile(fp);
              changed.add(fp);
              changed.add(moved);
            }
          }
          for (const dp of [...vfs.dirs]) {
            if (dp === srcRes.path || dp.startsWith(prefix)) {
              vfs.dirs.delete(dp);
              const suffix = dp === srcRes.path ? '' : dp.slice(prefix.length);
              vfs.dirs.add(suffix ? joinPath(targetBase, suffix) : targetBase);
            }
          }
        } else {
          return fail(`mv: cannot stat '${rawSrc}': No such file or directory`);
        }
      }
      return succeed('', [...changed]);
    }

    case 'cp': {
      const flagStr = args.filter((a) => a.startsWith('-')).map((a) => a.slice(1)).join('');
      const flagR = flagStr.includes('r') || flagStr.includes('R') || flagStr.includes('a');
      const targets = args.filter((a) => !a.startsWith('-'));
      if (targets.length < 2) return fail('cp: missing file operand');
      const rawDst = targets.pop()!;
      const dstRes = resolvePath(rawDst, cwd);
      if (!dstRes.ok) return fail(`cp: ${dstRes.error}`);
      const dstIsDir = isDir(dstRes.path, vfs) && !vfs.hasFile(dstRes.path);
      if (targets.length > 1 && !dstIsDir) {
        return fail(`cp: target '${rawDst}' is not a directory`);
      }

      for (const rawSrc of targets) {
        const srcRes = resolvePath(rawSrc, cwd);
        if (!srcRes.ok) return fail(`cp: ${srcRes.error}`);
        if (vfs.hasFile(srcRes.path)) {
          const finalDst = dstIsDir ? joinPath(dstRes.path, baseName(srcRes.path)) : dstRes.path;
          ensureParentDirs(parentDir(finalDst), vfs);
          vfs.copyFileEntry(srcRes.path, finalDst);
          changed.add(finalDst);
        } else if (isDir(srcRes.path, vfs)) {
          if (!flagR) {
            return fail(`cp: -r not specified; omitting directory '${rawSrc}'`);
          }
          const targetBase = dstIsDir ? joinPath(dstRes.path, baseName(srcRes.path)) : dstRes.path;
          const prefix = `${srcRes.path}/`;
          ensureParentDirs(targetBase, vfs);
          for (const fp of vfs.listFilePaths()) {
            if (fp.startsWith(prefix)) {
              const copied = joinPath(targetBase, fp.slice(prefix.length));
              ensureParentDirs(parentDir(copied), vfs);
              vfs.copyFileEntry(fp, copied);
              changed.add(copied);
            }
          }
        } else {
          return fail(`cp: cannot stat '${rawSrc}': No such file or directory`);
        }
      }
      return succeed('', [...changed]);
    }

    case 'head': {
      const { count, files } = parseLineCount(args, 10);
      const read = readSources('head', files, vfs, stdin, cwd);
      if (!read.ok) return fail(read.error);
      const chunks = read.sources.map((s) => splitLinesKeepEnds(s.data).slice(0, count).join(''));
      return succeed(chunks.join(''));
    }

    case 'tail': {
      const { count, files } = parseLineCount(args, 10);
      const read = readSources('tail', files, vfs, stdin, cwd);
      if (!read.ok) return fail(read.error);
      const chunks = read.sources.map((s) => {
        if (count <= 0) return '';
        return splitLinesKeepEnds(s.data).slice(-count).join('');
      });
      return succeed(chunks.join(''));
    }

    case 'wc': {
      const flagStr = args.filter((a) => a.startsWith('-')).map((a) => a.slice(1)).join('');
      const files = args.filter((a) => a === '-' || !a.startsWith('-'));
      const showL = flagStr.includes('l') || !flagStr;
      const showW = flagStr.includes('w') || !flagStr;
      const showC = flagStr.includes('c') || !flagStr;
      const read = readSources('wc', files, vfs, stdin, cwd);
      if (!read.ok) return fail(read.error);

      const utf8 = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;
      const outLines: string[] = [];
      for (const s of read.sources) {
        const lineCount = s.data ? splitLinesKeepEnds(s.data).length : 0;
        const wordCount = s.data.trim() ? s.data.trim().split(/\s+/).length : 0;
        const byteCount = utf8 ? utf8.encode(s.data).byteLength : s.data.length;
        const cols: string[] = [];
        if (showL) cols.push(String(lineCount));
        if (showW) cols.push(String(wordCount));
        if (showC) cols.push(String(byteCount));
        outLines.push(`${cols.join(' ')}${s.path ? ` ${s.path}` : ''}`);
      }
      return succeed(outLines.join('\n'));
    }

    case 'grep': {
      let flagStr = '';
      const pos: string[] = [];
      for (const a of args) {
        if (a.startsWith('-') && a.length > 1 && pos.length === 0) flagStr += a.slice(1);
        else pos.push(a);
      }
      if (pos.length === 0) return fail('grep: missing search pattern');
      const pattern = pos[0]!;
      const fileTargets = pos.slice(1);
      const ignoreCase = flagStr.includes('i');
      const fixed = flagStr.includes('F');
      const wholeWord = flagStr.includes('w');
      const invert = flagStr.includes('v');
      const showNum = flagStr.includes('n');
      const countOnly = flagStr.includes('c');
      const filesOnly = flagStr.includes('l');
      const recurse = flagStr.includes('r') || flagStr.includes('R');
      const quiet = flagStr.includes('q');
      const onlyMatching = flagStr.includes('o');
      const noFilename = flagStr.includes('h');

      let expr = fixed ? pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : pattern;
      if (wholeWord) expr = `\\b(?:${expr})\\b`;
      let rx: RegExp;
      try {
        rx = new RegExp(expr, `${ignoreCase ? 'i' : ''}${onlyMatching ? 'g' : ''}`);
      } catch (err) {
        return fail(`grep: invalid pattern: ${err instanceof Error ? err.message : String(err)}`);
      }

      const expandedFiles: string[] = [];
      if (fileTargets.length === 0 && recurse) {
        expandedFiles.push(...vfs.listFilePaths().sort());
      } else {
        for (const rawTarget of fileTargets) {
          const res = resolvePath(rawTarget, cwd);
          if (!res.ok) return fail(`grep: ${res.error}`);
          if (isDir(res.path, vfs) && !vfs.hasFile(res.path)) {
            if (!recurse) return fail(`grep: ${rawTarget}: Is a directory`);
            const prefix = res.path ? `${res.path}/` : '';
            for (const fp of vfs.listFilePaths().sort()) {
              if (!prefix || fp.startsWith(prefix)) expandedFiles.push(fp);
            }
          } else {
            expandedFiles.push(rawTarget);
          }
        }
      }

      const read = readSources('grep', expandedFiles, vfs, stdin, cwd);
      if (!read.ok) return fail(read.error);

      const outLines: string[] = [];
      const multi = expandedFiles.length > 1 && !noFilename;
      for (const s of read.sources) {
        let hits = 0;
        const lines = s.data.length === 0 ? [] : s.data.replace(/\n$/, '').split('\n');
        for (let i = 0; i < lines.length; i += 1) {
          const line = lines[i]!;
          rx.lastIndex = 0;
          const matched = rx.test(line);
          if (matched === invert) continue;
          hits += 1;
          if (quiet) return succeed('');
          if (filesOnly) {
            if (s.path) outLines.push(s.path);
            break;
          }
          if (!countOnly) {
            const prefix = `${multi && s.path ? `${s.path}:` : ''}${showNum ? `${i + 1}:` : ''}`;
            if (onlyMatching && !invert) {
              rx.lastIndex = 0;
              for (const m of line.matchAll(rx)) {
                outLines.push(`${prefix}${m[0]}`);
              }
            } else {
              outLines.push(`${prefix}${line}`);
            }
          }
        }
        if (countOnly && !quiet) {
          outLines.push(`${multi && s.path ? `${s.path}:` : ''}${hits}`);
        }
      }
      return succeed(outLines.join('\n'));
    }

    case 'find': {
      let idx = 0;
      let rawRoot = '.';
      if (idx < args.length && !args[idx]!.startsWith('-')) {
        rawRoot = args[idx]!;
        idx += 1;
      }
      const rootRes = resolvePath(rawRoot, cwd);
      if (!rootRes.ok) return fail(`find: ${rootRes.error}`);
      const rootPath = rootRes.path;
      if (rootPath && !vfs.hasFile(rootPath) && !isDir(rootPath, vfs)) {
        return fail(`find: '${rawRoot}': No such file or directory`);
      }

      let namePat: string | null = null;
      let inamePat: string | null = null;
      let typeFilter: string | null = null;
      let maxDepth: number | null = null;

      while (idx < args.length) {
        const tok = args[idx]!;
        if (tok === '-name' && idx + 1 < args.length) {
          namePat = args[idx + 1]!;
          idx += 2;
        } else if (tok === '-iname' && idx + 1 < args.length) {
          inamePat = args[idx + 1]!;
          idx += 2;
        } else if (tok === '-type' && idx + 1 < args.length) {
          typeFilter = args[idx + 1]!;
          idx += 2;
        } else if (tok === '-maxdepth' && idx + 1 < args.length) {
          const parsed = Number.parseInt(args[idx + 1]!, 10);
          if (!Number.isNaN(parsed)) maxDepth = parsed;
          idx += 2;
        } else {
          idx += 1;
        }
      }

      const matchesFilter = (entryBase: string, entryIsDir: boolean): boolean => {
        if (typeFilter === 'f' && entryIsDir) return false;
        if (typeFilter === 'd' && !entryIsDir) return false;
        if (namePat !== null && !fnmatch(entryBase, namePat, false)) return false;
        if (inamePat !== null && !fnmatch(entryBase, inamePat, true)) return false;
        return true;
      };

      const displayRoot = rawRoot.replace(/\/+$/, '') || '.';
      const results: string[] = [];

      const rootIsDir = isDir(rootPath, vfs) && !vfs.hasFile(rootPath);
      const rootBase = rootPath ? baseName(rootPath) : '.';
      if (matchesFilter(rootBase, rootIsDir)) {
        results.push(displayRoot);
      }

      if (rootIsDir) {
        const prefix = rootPath ? `${rootPath}/` : '';
        const candidateDirs = allSubDirs(rootPath, vfs).filter((d) => d !== rootPath);
        const candidateFiles = vfs.listFilePaths().filter((f) => !prefix || f.startsWith(prefix));
        const allEntries: Array<{ path: string; isDir: boolean }> = [
          ...candidateDirs.map((p) => ({ path: p, isDir: true })),
          ...candidateFiles.map((p) => ({ path: p, isDir: false })),
        ].sort((a, b) => a.path.localeCompare(b.path));

        for (const entry of allEntries) {
          const rel = prefix ? entry.path.slice(prefix.length) : entry.path;
          const depth = rel.split('/').length;
          if (maxDepth !== null && depth > maxDepth) continue;
          if (!matchesFilter(baseName(entry.path), entry.isDir)) continue;
          const rendered = displayRoot === '.' ? rel : `${displayRoot}/${rel}`;
          results.push(rendered);
        }
      }
      return succeed(results.join('\n'));
    }

    case 'sort': {
      const flagStr = args.filter((a) => a.startsWith('-')).map((a) => a.slice(1)).join('');
      const files = args.filter((a) => a === '-' || !a.startsWith('-'));
      const read = readSources('sort', files, vfs, stdin, cwd);
      if (!read.ok) return fail(read.error);
      let lines: string[] = [];
      for (const s of read.sources) {
        if (s.data.length > 0) lines.push(...s.data.replace(/\n$/, '').split('\n'));
      }
      if (flagStr.includes('u')) lines = [...new Set(lines)];
      const rev = flagStr.includes('r');
      if (flagStr.includes('n')) {
        const numVal = (line: string) => {
          const m = line.match(/^\s*(-?\d+(?:\.\d+)?)/);
          return m ? Number.parseFloat(m[1]!) : 0;
        };
        lines.sort((a, b) => (rev ? numVal(b) - numVal(a) : numVal(a) - numVal(b)));
      } else {
        const fold = flagStr.includes('f');
        lines.sort((a, b) => {
          const ka = fold ? a.toLowerCase() : a;
          const kb = fold ? b.toLowerCase() : b;
          const cmp = ka < kb ? -1 : ka > kb ? 1 : 0;
          return rev ? -cmp : cmp;
        });
      }
      return succeed(lines.join('\n'));
    }

    case 'uniq': {
      const flagStr = args.filter((a) => a.startsWith('-')).map((a) => a.slice(1)).join('');
      const files = args.filter((a) => a === '-' || !a.startsWith('-'));
      const read = readSources('uniq', files, vfs, stdin, cwd);
      if (!read.ok) return fail(read.error);
      const countMode = flagStr.includes('c');
      const ignoreCase = flagStr.includes('i');
      const onlyDup = flagStr.includes('d');
      const onlyUnique = flagStr.includes('u');
      const runs: Array<{ key: string; line: string; count: number }> = [];
      for (const s of read.sources) {
        const lines = s.data.length > 0 ? s.data.replace(/\n$/, '').split('\n') : [];
        for (const line of lines) {
          const key = ignoreCase ? line.toLowerCase() : line;
          const prev = runs[runs.length - 1];
          if (prev && prev.key === key) prev.count += 1;
          else runs.push({ key, line, count: 1 });
        }
      }
      const filtered = runs.filter((r) => {
        if (onlyDup && r.count < 2) return false;
        if (onlyUnique && r.count !== 1) return false;
        return true;
      });
      return succeed(filtered.map((r) => `${countMode ? `${String(r.count).padStart(4)} ` : ''}${r.line}`).join('\n'));
    }

    case 'cut': {
      let delim = '\t';
      let fieldSpec = '1';
      const files: string[] = [];
      for (let i = 0; i < args.length; i += 1) {
        const a = args[i]!;
        if (a === '-d' && i + 1 < args.length) { delim = args[++i]!; }
        else if (a.startsWith('-d') && a.length > 2) { delim = a.slice(2); }
        else if (a === '-f' && i + 1 < args.length) { fieldSpec = args[++i]!; }
        else if (a.startsWith('-f') && a.length > 2) { fieldSpec = a.slice(2); }
        else if (a === '-' || !a.startsWith('-')) { files.push(a); }
      }
      const fields: number[] = [];
      for (const part of fieldSpec.split(',')) {
        if (part.includes('-')) {
          const [loStr, hiStr] = part.split('-', 2);
          const lo = Number.parseInt(loStr || '1', 10);
          const hi = Number.parseInt(hiStr || loStr || '1', 10);
          for (let k = lo; k <= hi; k += 1) fields.push(k);
        } else if (/^\d+$/.test(part)) {
          fields.push(Number.parseInt(part, 10));
        }
      }
      const read = readSources('cut', files, vfs, stdin, cwd);
      if (!read.ok) return fail(read.error);
      const out: string[] = [];
      for (const s of read.sources) {
        const lines = s.data.length > 0 ? s.data.replace(/\n$/, '').split('\n') : [];
        for (const line of lines) {
          const parts = line.split(delim);
          const picked = fields.filter((f) => f >= 1 && f <= parts.length).map((f) => parts[f - 1]!);
          if (picked.length > 0) out.push(picked.join(delim));
        }
      }
      return succeed(out.join('\n'));
    }

    case 'tr': {
      const delMode = args.includes('-d');
      const pos = args.filter((a) => !a.startsWith('-'));
      if (pos.length === 0) return fail('usage: tr [-d] <from> [to] [file]');
      const srcSet = expandTrSet(pos[0]!);
      const dstSet = delMode ? '' : expandTrSet(pos[1] ?? '');
      const fileArgs = delMode ? pos.slice(1) : pos.slice(2);
      if (!delMode && (!srcSet || !dstSet)) {
        return fail('usage: tr <from> <to> [file]');
      }
      const read = readSources('tr', fileArgs, vfs, stdin, cwd);
      if (!read.ok) return fail(read.error);
      const removeChars = new Set(srcSet.split(''));
      const translateMap = new Map<string, string>();
      if (!delMode) {
        for (let i = 0; i < srcSet.length; i += 1) {
          translateMap.set(srcSet[i]!, dstSet[Math.min(i, dstSet.length - 1)]!);
        }
      }
      const out = read.sources
        .map((s) => {
          let result = '';
          for (const ch of s.data) {
            if (delMode) {
              if (!removeChars.has(ch)) result += ch;
            } else {
              result += translateMap.get(ch) ?? ch;
            }
          }
          return result;
        })
        .join('');
      return succeed(out);
    }

    case 'diff': {
      const files = args.filter((a) => !a.startsWith('-'));
      if (files.length < 2) return fail('diff: missing operand');
      const read = readSources('diff', files.slice(0, 2), vfs, stdin, cwd);
      if (!read.ok) return fail(read.error);
      const aLines = read.sources[0]!.data.split('\n');
      const bLines = read.sources[1]!.data.split('\n');
      const out: string[] = [];
      const maxLen = Math.max(aLines.length, bLines.length);
      let hasDiff = false;
      for (let i = 0; i < maxLen; i += 1) {
        const al = aLines[i];
        const bl = bLines[i];
        if (al === bl) continue;
        if (!hasDiff) {
          out.push(`--- ${files[0]}`, `+++ ${files[1]}`, `@@ -1,${aLines.length} +1,${bLines.length} @@`);
          hasDiff = true;
        }
        if (al !== undefined) out.push(`-${al}`);
        if (bl !== undefined) out.push(`+${bl}`);
      }
      return succeed(out.join('\n'));
    }

    default:
      return fail(`sandbox: command not found: ${cmd}. Use a supported command (cd, ls, cat, pwd, grep, find, echo, head, tail, wc, sort, python), or run_code for other work.`);
  }
}
