import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { clearSkillCache, resolveSkillScript } from '../server/skills/loader';
import { selectTools, toolsForCapabilities } from '../tools/registry';

let root = '';
const previousSkillsDir = process.env.SKILLS_DIR;

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-chat-skills-'));
  const skillDir = path.join(root, 'demo-skill');
  fs.mkdirSync(path.join(skillDir, 'scripts'), { recursive: true });
  fs.writeFileSync(
    path.join(skillDir, 'SKILL.md'),
    [
      '---',
      'name: demo-skill',
      'description: A fixture skill that runs a validation script.',
      '---',
      '',
      'Run `scripts/validate.py` before reporting results.',
      '',
    ].join('\n'),
    'utf-8',
  );
  fs.writeFileSync(path.join(skillDir, 'scripts', 'validate.py'), 'print("ok")\n', 'utf-8');
  fs.writeFileSync(path.join(skillDir, 'scripts', 'run.sh'), 'echo ok\n', 'utf-8');
  process.env.SKILLS_DIR = root;
  clearSkillCache();
});

afterAll(() => {
  if (previousSkillsDir === undefined) delete process.env.SKILLS_DIR;
  else process.env.SKILLS_DIR = previousSkillsDir;
  clearSkillCache();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('skill script resolution', () => {
  it('resolves a script that belongs to a discovered skill', () => {
    const resolved = resolveSkillScript('demo-skill', 'scripts/validate.py');
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.skillName).toBe('demo-skill');
    expect(resolved.language).toBe('python');
    expect(resolved.path).toBe('scripts/validate.py');
    expect(resolved.content).toContain('print("ok")');
  });

  it('rejects a path that escapes the skill directory', () => {
    const resolved = resolveSkillScript('demo-skill', '../outside.py');
    expect(resolved.ok).toBe(false);
    if (resolved.ok) return;
    expect(resolved.error).toMatch(/escapes the skill directory/);
  });

  it('rejects a missing script with an actionable message', () => {
    const resolved = resolveSkillScript('demo-skill', 'scripts/missing.py');
    expect(resolved.ok).toBe(false);
    if (resolved.ok) return;
    expect(resolved.error).toMatch(/does not exist/);
  });

  it('rejects a non-executable file rather than guessing an interpreter', () => {
    const resolved = resolveSkillScript('demo-skill', 'scripts/run.sh');
    expect(resolved.ok).toBe(false);
    if (resolved.ok) return;
    expect(resolved.error).toMatch(/not executable/);
  });

  it('rejects an unknown skill and lists what is available', () => {
    const resolved = resolveSkillScript('nope-skill', 'scripts/validate.py');
    expect(resolved.ok).toBe(false);
    if (resolved.ok) return;
    expect(resolved.error).toMatch(/Unknown skill/);
    expect(resolved.error).toMatch(/Available skills:/);
  });
});

describe('server-only tool surface', () => {
  it('offers run_skill_script only on the server surface', () => {
    const browser = selectTools({ sandboxEnabled: true, webSearchEnabled: false });
    expect(browser.definitions.map((d) => d.name)).not.toContain('run_skill_script');
    const reported = browser.availability.find((a) => a.name === 'run_skill_script');
    expect(reported?.available).toBe(false);
    expect(reported?.reason).toMatch(/server only/);

    const server = selectTools({ sandboxEnabled: true, webSearchEnabled: false, surface: 'server' });
    expect(server.definitions.map((d) => d.name)).toContain('run_skill_script');
  });

  it('keeps the script tool out of browser-executed swarm grants', () => {
    expect(toolsForCapabilities(['code']).map((d) => d.name)).not.toContain('run_skill_script');
  });

  it('stays gated behind the sandbox switch on the server', () => {
    const server = selectTools({ sandboxEnabled: false, webSearchEnabled: false, surface: 'server' });
    expect(server.definitions.map((d) => d.name)).not.toContain('run_skill_script');
  });
});

describe('skill script workspace runtime', () => {
  it('populates output sha256 and provides safe crypto/url/util/os/fs shims', async () => {
    const { runSkillScriptInWorkspace } = await import('../server/skills/script-runtime');
    const jsDir = path.join(root, 'js-demo', 'scripts');
    fs.mkdirSync(jsDir, { recursive: true });
    fs.writeFileSync(
      path.join(root, 'js-demo', 'SKILL.md'),
      ['---', 'name: js-demo', 'description: Runs a JS helper script.', '---', '', 'Run scripts/run.js.'].join('\n'),
      'utf-8',
    );
    fs.writeFileSync(
      path.join(jsDir, 'run.js'),
      [
        "const fs = require('fs');",
        "const path = require('path');",
        "const crypto = require('crypto');",
        "const util = require('util');",
        "const os = require('os');",
        "const outFile = path.join(process.env.OUTPUT_DIR, 'summary.txt');",
        "fs.writeFileSync(outFile, 'hello\\n');",
        "fs.appendFileSync(outFile, util.format('%s:%s', os.platform(), crypto.createHash('sha256').update('ok').digest('hex').slice(0, 8)));",
        "const stat = fs.statSync(outFile);",
        "console.log(JSON.stringify({ size: stat.size, hasHomedir: typeof os.homedir === 'function' }));",
      ].join('\n'),
      'utf-8',
    );
    clearSkillCache();

    const result = await runSkillScriptInWorkspace({
      skillRef: 'js-demo',
      scriptPath: 'scripts/run.js',
      skipSandboxPromotion: true,
    });
    expect(result.ok).toBe(true);
    expect(result.isolation).toBe('vm-isolated');
    expect(result.sandboxEnforced).toBe(false);
    expect(JSON.parse(result.stdout).hasHomedir).toBe(false);
    expect(result.outputs).toHaveLength(1);
    expect(result.outputs[0]?.path).toBe('summary.txt');
    expect(result.outputs[0]?.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('gives an actionable hint for ESM import syntax and blocks dangling symlink writes', async () => {
    const { runSkillScriptInWorkspace } = await import('../server/skills/script-runtime');
    const jsDir = path.join(root, 'js-demo', 'scripts');
    fs.writeFileSync(path.join(jsDir, 'esm.js'), "import fs from 'node:fs';\nconsole.log(fs);\n", 'utf-8');
    fs.writeFileSync(
      path.join(jsDir, 'escape.js'),
      [
        "const fs = require('fs');",
        "fs.writeFileSync('/etc/apchat-should-not-write', 'nope');",
      ].join('\n'),
      'utf-8',
    );
    clearSkillCache();

    const esm = await runSkillScriptInWorkspace({
      skillRef: 'js-demo',
      scriptPath: 'scripts/esm.js',
      skipSandboxPromotion: true,
    });
    expect(esm.ok).toBe(false);
    expect(esm.stderr).toMatch(/require\(\) and module\.exports/i);

    const escaped = await runSkillScriptInWorkspace({
      skillRef: 'js-demo',
      scriptPath: 'scripts/escape.js',
      skipSandboxPromotion: true,
    });
    expect(escaped.ok).toBe(false);
    expect(escaped.errorKind).toBe('permission_denied');
    expect(escaped.stderr).toMatch(/escapes execution workspace/i);
  });
});
