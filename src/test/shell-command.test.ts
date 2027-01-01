import { describe, expect, it } from 'vitest';
import {
  executeShellStages,
  parseShellScript,
  type ShellStageHost,
} from '../sandbox/shell-command';

function stageSummary(script: string): Array<[string, string]> | string {
  const plan = parseShellScript(script);
  if (!plan.ok) return plan.error;
  return plan.stages.map((stage) => [stage.after, stage.command]);
}

describe('shell command planning', () => {
  it('leaves a single simple command exactly as written', () => {
    expect(stageSummary('ls -la')).toEqual([['start', 'ls -la']]);
    expect(parseShellScript('  cat data.csv  ')).toEqual({
      ok: true,
      stages: [{ command: 'cat data.csv', after: 'start' }],
    });
  });

  it('keeps an operator inside quotes as part of the argument', () => {
    expect(stageSummary('echo "a | b && c"')).toEqual([['start', 'echo "a | b && c"']]);
  });

  it('splits sequencing into ordered stages', () => {
    expect(stageSummary('mkdir out ; cp a.txt out/ ; ls out')).toEqual([
      ['start', 'mkdir out'],
      ['then', 'cp a.txt out/'],
      ['then', 'ls out'],
    ]);
    expect(stageSummary('python -c "print(1)" && cat out.txt')).toEqual([
      ['start', 'python -c "print(1)"'],
      ['and', 'cat out.txt'],
    ]);
    expect(stageSummary('grep x f || echo missing')).toEqual([
      ['start', 'grep x f'],
      ['or', 'echo missing'],
    ]);
  });

  it('extracts output redirection, appended or overwritten', () => {
    expect(parseShellScript('echo hi > out/a.txt')).toEqual({
      ok: true,
      stages: [{ command: 'echo hi', after: 'start', redirect: { path: 'out/a.txt', append: false } }],
    });
    expect(parseShellScript('echo more >> out/a.txt')).toEqual({
      ok: true,
      stages: [{ command: 'echo more', after: 'start', redirect: { path: 'out/a.txt', append: true } }],
    });
    expect(parseShellScript('ls > files.txt && cat files.txt')).toEqual({
      ok: true,
      stages: [
        { command: 'ls', after: 'start', redirect: { path: 'files.txt', append: false } },
        { command: 'cat files.txt', after: 'and' },
      ],
    });
  });

  it('treats 2>&1 as the no-op it is and keeps the command', () => {
    expect(stageSummary('python -c "raise SystemExit(1)" 2>&1')).toEqual([
      ['start', 'python -c "raise SystemExit(1)"'],
    ]);
  });

  it('refuses a pipe with the working alternative instead of misreading it', () => {
    const plan = parseShellScript('ls | head -n 5');
    expect(plan.ok).toBe(false);
    if (!plan.ok) {
      expect(plan.error).toMatch(/pipes are not supported/i);
      expect(plan.error).toMatch(/head -n 20 file/);
      expect(plan.error).toMatch(/run_code/);
      expect(plan.error).toMatch(/Nothing was run/);
    }
  });

  it('refuses what only a shell could interpret', () => {
    for (const script of ['echo $(date)', 'echo `date`', 'cat < a.txt', 'sleep 1 &', 'ls\ncat a.txt']) {
      const plan = parseShellScript(script);
      expect(plan.ok, script).toBe(false);
    }
  });

  it('refuses malformed sequences and redirects outside the sandbox', () => {
    for (const script of ['', '   ', 'ls &&', '; ls', 'ls >', 'ls > /etc/passwd', 'ls > ../escape.txt', 'ls > a > b']) {
      const plan = parseShellScript(script);
      expect(plan.ok, script).toBe(false);
    }
  });
});

function fakeHost(statuses: Record<string, 'success' | 'error'>, files = new Map<string, string>()) {
  const ran: string[] = [];
  const host: ShellStageHost = {
    async run(command) {
      ran.push(command);
      const status = statuses[command] ?? 'success';
      return {
        status,
        stdout: status === 'success' ? `out:${command}` : '',
        stderr: status === 'success' ? '' : `bad:${command}`,
        ...(status === 'success' ? {} : { error: `bad:${command}` }),
      };
    },
    read: (path) => files.get(path) ?? null,
    write: (path, content) => { files.set(path, content); },
  };
  return { host, ran, files };
}

describe('shell stage execution', () => {
  it('stops an && chain at the first failure and reports the skipped stage', async () => {
    const { host, ran } = fakeHost({ 'cat missing.txt': 'error' });
    const plan = parseShellScript('cat missing.txt && echo after');
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;

    const result = await executeShellStages(plan.stages, host);

    expect(ran).toEqual(['cat missing.txt']);
    expect(result.status).toBe('error');
    expect(result.error).toContain('bad:cat missing.txt');
    expect(result.steps.map((step) => step.status)).toEqual(['error', 'skipped']);
  });

  it('runs the || fallback only after a failure', async () => {
    const { host, ran } = fakeHost({ 'grep x f': 'error' });
    const plan = parseShellScript('grep x f || echo missing');
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;

    const result = await executeShellStages(plan.stages, host);

    expect(ran).toEqual(['grep x f', 'echo missing']);
    // The fallback succeeded, so the sequence as a whole did too.
    expect(result.status).toBe('success');
    expect(result.stdout).toBe('out:echo missing');
  });

  it('writes redirected output to the sandbox file and appends on >>', async () => {
    const { host, files } = fakeHost({});
    const plan = parseShellScript('ls > files.txt && echo second >> files.txt');
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;

    const result = await executeShellStages(plan.stages, host);

    expect(result.status).toBe('success');
    // Redirected output belongs in the file, not in the tool result.
    expect(result.steps[0]?.stdout).toBe('');
    expect(files.get('files.txt')).toBe('out:ls\nout:echo second');
  });

  it('supports backslash escaping, inline # comments, and blocks Windows/backslash redirects', () => {
    expect(stageSummary('echo hello\\ world')).toEqual([['start', 'echo hello\\ world']]);
    expect(stageSummary('ls -la # list directory')).toEqual([['start', 'ls -la']]);
    expect(stageSummary('echo foo#bar')).toEqual([['start', 'echo foo#bar']]);
    expect(parseShellScript('# only a comment').ok).toBe(false);
    expect(parseShellScript('ls > C:\\Windows\\evil.txt').ok).toBe(false);
    expect(parseShellScript('ls > ..\\escape.txt').ok).toBe(false);
    expect(parseShellScript('ls > sub\\file.txt').ok).toBe(false);
  });

  it('extracts leading KEY=VALUE env assignments per stage and forwards them with exitCode/durationMs', async () => {
    const plan = parseShellScript('NODE_ENV=test LOG_LEVEL=debug npm test && echo ok');
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.stages[0]).toEqual({
      command: 'npm test',
      after: 'start',
      env: { NODE_ENV: 'test', LOG_LEVEL: 'debug' },
    });
    expect(plan.stages[1]).toEqual({ command: 'echo ok', after: 'and' });

    const seenEnv: Array<Record<string, string> | undefined> = [];
    const host: ShellStageHost = {
      async run(command, _stdin, env) {
        seenEnv.push(env);
        return {
          status: 'success',
          stdout: `ok:${command}`,
          stderr: '',
          exitCode: 0,
          signal: null,
          durationMs: 12,
        };
      },
      read: () => null,
      write: () => {},
    };
    const result = await executeShellStages(plan.stages, host);
    expect(seenEnv).toEqual([{ NODE_ENV: 'test', LOG_LEVEL: 'debug' }, undefined]);
    expect(result.exitCode).toBe(0);
    expect(result.signal).toBeNull();
    expect(result.steps[0]?.exitCode).toBe(0);
    expect(result.steps[0]?.durationMs).toBe(12);
  });
});

describe('local sandbox shell cd builtin', () => {
  it('supports cd /sandbox, subdirectories, relative .., and blocks root escapes', async () => {
    const { runLocalShell } = await import('../sandbox/local-shell');
    const files = new Map<string, string>([['app/index.ts', 'export const ok = true;\n']]);
    const dirs = new Set<string>(['app']);
    const vfs = {
      dirs,
      readText: (p: string) => files.get(p) ?? null,
      writeText: (p: string, c: string) => { files.set(p, c); },
      deleteFile: (p: string) => files.delete(p),
      hasFile: (p: string) => files.has(p),
      listFilePaths: () => [...files.keys()],
      copyFileEntry: (src: string, dst: string) => {
        const val = files.get(src);
        if (val !== undefined) files.set(dst, val);
      },
    };

    const atRoot = runLocalShell('cd /sandbox', vfs);
    expect(atRoot.status).toBe('success');
    expect(atRoot.cwd).toBe('');

    const intoApp = runLocalShell('cd app', vfs, undefined, atRoot.cwd);
    expect(intoApp.status).toBe('success');
    expect(intoApp.cwd).toBe('app');
    expect(runLocalShell('pwd', vfs, undefined, intoApp.cwd).stdout).toBe('/sandbox/app');
    expect(runLocalShell('cat index.ts', vfs, undefined, intoApp.cwd).stdout).toContain('ok = true');

    const backRoot = runLocalShell('cd ..', vfs, undefined, intoApp.cwd);
    expect(backRoot.status).toBe('success');
    expect(backRoot.cwd).toBe('');

    const escape = runLocalShell('cd ../..', vfs, undefined, intoApp.cwd);
    expect(escape.status).toBe('error');
    expect(escape.error).toMatch(/escapes the sandbox root/i);

    const missing = runLocalShell('cd does-not-exist', vfs);
    expect(missing.status).toBe('error');
    expect(missing.error).toMatch(/No such file or directory/i);

    const notDir = runLocalShell('cd app/index.ts', vfs);
    expect(notDir.status).toBe('error');
    expect(notDir.error).toMatch(/Not a directory/i);
  });
});
