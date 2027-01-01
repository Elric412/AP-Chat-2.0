import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseShellCommand, ServerSandboxManager } from '../server/sandbox/server-sandbox-manager';

const dirs: string[] = [];

function manager(): ServerSandboxManager {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-test-'));
  dirs.push(dir);
  return new ServerSandboxManager(dir);
}

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('shell sandbox', () => {
  it('refuses a newline-injected second command', async () => {
    const sandbox = manager();
    const result = await sandbox.runShell('conv', 'echo hi\nid');
    expect(result.status).toBe('error');
    expect(result.stderr).toMatch(/blocked/i);
    expect(result.stdout).not.toMatch(/uid=/);
  });

  it('refuses operators and subshells', async () => {
    const sandbox = manager();
    for (const command of ['echo hi && id', 'echo $(id)', 'ls | wc -l']) {
      expect(parseShellCommand(command)).toBeNull();
      const result = await sandbox.runShell('conv', command);
      expect(result.status).toBe('error');
    }
  });

  it('refuses an absolute path argument', async () => {
    const sandbox = manager();
    const result = await sandbox.runShell('conv', 'cat /etc/hostname');
    expect(result.status).toBe('error');
    expect(result.stderr).toMatch(/outside the sandbox/i);
  });

  it('still runs an ordinary command with quoted arguments', async () => {
    const sandbox = manager();
    const result = await sandbox.runShell('conv', 'echo "hello world"');
    expect(result.status).toBe('success');
    expect(result.stdout).toBe('hello world');
  });
});

describe('javascript sandbox', () => {
  it('cannot reach the host realm through a function constructor', async () => {
    const sandbox = manager();
    const result = await sandbox.execute({
      sessionId: 'js-conv',
      language: 'javascript',
      code: "console.log(console.log.constructor('return process')().env)",
    });
    expect(result.status).toBe('error');
    expect(`${result.stderr}${result.error ?? ''}`).toMatch(/code generation|not a function|undefined/i);
  });

  it('cannot reach the host realm through an injected array or object', async () => {
    const sandbox = manager();
    const result = await sandbox.execute({
      sessionId: 'js-conv',
      language: 'javascript',
      code: "console.log(__out.constructor.constructor('return process')().env)",
    });
    expect(result.status).toBe('error');
  });

  it('runs ordinary javascript', async () => {
    const sandbox = manager();
    const result = await sandbox.execute({
      sessionId: 'js-conv',
      language: 'javascript',
      code: 'console.log([1,2,3].reduce((a, b) => a + b, 0))',
    });
    expect(result.status).toBe('success');
    expect(result.stdout).toBe('6');
  });

  it('persists sandbox file writes', async () => {
    const sandbox = manager();
    const result = await sandbox.execute({
      sessionId: 'js-conv',
      language: 'javascript',
      code: "fs.writeFileSync('out.txt', 'hello'); console.log(fs.readFileSync('out.txt'))",
    });
    expect(result.status).toBe('success');
    expect(result.stdout).toBe('hello');
    expect(result.changedFiles).toContain('out.txt');
    expect(sandbox.readFile('js-conv', 'out.txt')).toBe('hello');
  });
});

describe('python sandbox', () => {
  const run = async (code: string) => {
    const sandbox = manager();
    return sandbox.execute({ sessionId: 'py-conv', language: 'python', code });
  };

  it('refuses reading a host file without importing anything', async () => {
    const result = await run("print(open('/etc/hostname').read())");
    expect(result.status).toBe('error');
    expect(`${result.stderr}${result.error ?? ''}`).toMatch(/sandbox|PermissionError/i);
  });

  it('refuses spawning a process', async () => {
    const result = await run("import os\nos.system('id')");
    expect(result.status).toBe('error');
  });

  it('still runs ordinary python', async () => {
    const result = await run('import json\nprint(json.dumps({"sum": sum([1,2,3])}))');
    expect(result.status).toBe('success');
    expect(result.stdout).toContain('"sum": 6');
  }, 20_000);
});
