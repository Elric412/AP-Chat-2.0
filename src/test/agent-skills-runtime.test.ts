import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseSkillFrontmatter } from '../builtins/frontmatter';
import {
  classifyResourceKind,
  detectMimeType,
  detectScriptRuntime,
  getScriptRuntimePolicy,
  inspectCsvPreview,
  inspectJsonPreview,
  isAllowedDotfile,
  isExcludedDirectoryName,
  isSensitiveResourcePath,
  sliceTextByLines,
} from '../builtins/resources';
import {
  analyzeSkillDependencyFiles,
  detectPythonThirdPartyImports,
} from '../builtins/dependencies';
import { findDetailedSkillReferences } from '../builtins/skill-scan';
import {
  clearSkillEvents,
  getRecentSkillEvents,
} from '../builtins/telemetry';
import {
  getSkillFileContent,
  loadSkillDirectory,
  loadSkillLibrary,
  readSkillResourceRich,
  type SkillLibrary,
} from '../server/skills/loader';
import {
  probeSkillRuntime,
  runSkillScriptInWorkspace,
} from '../server/skills/script-runtime';

let fixtureRoot = '';
let skillDir = '';
let secretSkillDir = '';
let fixtureLibrary: SkillLibrary;

function writeFile(relPath: string, content: string | Buffer): string {
  const full = path.join(fixtureRoot, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  return full;
}

// Minimal valid 1x1 PNG buffer
const TINY_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
  0xde,
]);

// Minimal valid PDF with extractable text
const TINY_PDF = Buffer.from(
  '%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n' +
    '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n' +
    '3 0 obj << /Type /Page /Parent 2 0 R /Contents 4 0 R >> endobj\n' +
    '4 0 obj << /Length 62 >> stream\nBT /F1 12 Tf (Hello Agent Skill PDF extraction works!) Tj ET\nendstream endobj\n' +
    '%%EOF\n',
  'latin1',
);

// ZIP magic header for DOCX/XLSX detection
const TINY_DOCX = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);

beforeAll(() => {
  fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'apchat-agent-skills-test-'));
  skillDir = path.join(fixtureRoot, 'bio-pipeline');
  secretSkillDir = path.join(fixtureRoot, 'secret-guard');

  writeFile(
    'bio-pipeline/SKILL.md',
    [
      '---',
      'name: bio-pipeline',
      'description: Scientific multi-file fixture skill with sibling imports, assets, configs, and outputs.',
      'license: MIT',
      'compatibility: Python 3.10+ or Node 22+',
      'allowed-tools: read_skill_file run_skill_script',
      'disable-model-invocation: false',
      'user-invocable: true',
      'context: scientific',
      'argument-hint: "<dataset>"',
      'metadata:',
      '  author: AP-Chat Tests',
      '  domain: bioinformatics',
      '---',
      '# Bio Pipeline',
      '',
      'See [API Reference](references/api%20ref.md#section-1), [Rules](<rules/analysis rules.md>), and ![Diagram](assets/diagram.png).',
      'External link ignored: [Docs](https://example.com/docs).',
    ].join('\n'),
  );

  writeFile('bio-pipeline/references/api ref.md', '# API Ref\nLine 2\nLine 3\nLine 4\nLine 5\n');
  writeFile('bio-pipeline/rules/analysis rules.md', '# Analysis Rules\nAlways validate inputs.\n');
  writeFile('bio-pipeline/examples/sample.json', JSON.stringify({ experiment: 'alpha', values: [1, 2, 3, 4] }, null, 2));
  writeFile('bio-pipeline/data/measurements.csv', 'sample,score,status\nS1,0.95,pass\nS2,0.42,fail\nS3,0.88,pass\n');
  writeFile('bio-pipeline/config.json', JSON.stringify({ multiplier: 10, label: 'fixture-ok' }));
  writeFile('bio-pipeline/requirements.txt', '# core deps\nnumpy>=1.26\npandas\n');
  writeFile('bio-pipeline/.prettierrc', '{"semi": true}\n');
  writeFile('bio-pipeline/assets/diagram.png', TINY_PNG);
  writeFile('bio-pipeline/assets/report.pdf', TINY_PDF);
  writeFile('bio-pipeline/assets/template.docx', TINY_DOCX);
  writeFile('bio-pipeline/.env', 'SECRET_KEY=do-not-expose\n');
  writeFile('bio-pipeline/certs/private.pem', '-----BEGIN PRIVATE KEY-----\n');
  writeFile('bio-pipeline/node_modules/ignored/index.js', 'module.exports = 1;');
  writeFile('bio-pipeline/__pycache__/helpers.cpython-311.pyc', Buffer.from([0, 1, 2, 3]));

  // Python sibling helper + main script
  writeFile(
    'bio-pipeline/scripts/helpers.py',
    [
      'import json, os',
      'def load_config():',
      '    cfg_path = os.path.join(os.environ["SKILL_ROOT"], "config.json")',
      '    with open(cfg_path, "r", encoding="utf-8") as f:',
      '        return json.load(f)',
    ].join('\n'),
  );
  writeFile(
    'bio-pipeline/scripts/analyze.py',
    [
      'import csv, json, os, sys',
      'from helpers import load_config',
      'cfg = load_config()',
      'user_file = os.path.join(os.environ["INPUT_DIR"], "input.txt")',
      'user_val = open(user_file, "r", encoding="utf-8").read().strip() if os.path.exists(user_file) else "none"',
      'csv_path = os.path.join(os.environ["SKILL_ROOT"], "data", "measurements.csv")',
      'with open(csv_path, "r", encoding="utf-8") as f:',
      '    rows = list(csv.DictReader(f))',
      'secret_present = os.path.exists(os.path.join(os.environ["SKILL_ROOT"], ".env"))',
      'result = {',
      '    "label": cfg["label"],',
      '    "multiplier": cfg["multiplier"],',
      '    "rowCount": len(rows),',
      '    "userInput": user_val,',
      '    "argv": sys.argv[1:],',
      '    "secretPresent": secret_present,',
      '}',
      'out_path = os.path.join(os.environ["OUTPUT_DIR"], "result.json")',
      'with open(out_path, "w", encoding="utf-8") as f:',
      '    json.dump(result, f)',
      'print(json.dumps(result))',
    ].join('\n'),
  );
  writeFile('bio-pipeline/scripts/missing_dep.py', 'import definitely_nonexistent_pkg_xyz_999\n');
  writeFile('bio-pipeline/scripts/slow.py', 'import time\ntime.sleep(5)\nprint("late")\n');
  writeFile('bio-pipeline/scripts/legacy.sh', '#!/bin/sh\necho blocked\n');

  // JS & TS sibling scripts
  writeFile(
    'bio-pipeline/scripts/math_helper.js',
    'module.exports = { scale: (n, factor) => n * factor };\n',
  );
  writeFile(
    'bio-pipeline/scripts/compute.js',
    [
      'const fs = require("fs");',
      'const path = require("path");',
      'const { scale } = require("./math_helper");',
      'const cfg = JSON.parse(fs.readFileSync(path.join(process.env.SKILL_ROOT, "config.json"), "utf8"));',
      'const out = { scaled: scale(3, cfg.multiplier), label: cfg.label };',
      'fs.writeFileSync(path.join(process.env.OUTPUT_DIR, "js-out.json"), JSON.stringify(out));',
      'console.log(JSON.stringify(out));',
    ].join('\n'),
  );
  writeFile(
    'bio-pipeline/scripts/compute_ts.ts',
    [
      'const fs = require("fs");',
      'const path = require("path");',
      'const greet = (name: string): string => `hello:${name}`;',
      'const out: { msg: string; arg: string } = { msg: greet("ts"), arg: process.argv[2] ?? "" };',
      'fs.writeFileSync(path.join(process.env.OUTPUT_DIR, "ts-out.json"), JSON.stringify(out));',
      'console.log(JSON.stringify(out));',
    ].join('\n'),
  );

  // Symlink escape fixture (pointing outside skill root)
  const outsideFile = writeFile('outside-secret.txt', 'TOP_SECRET');
  writeFile('secret-guard/SKILL.md', '---\nname: secret-guard\ndescription: Security test fixture.\n---\n# Guard\n');
  writeFile('secret-guard/safe.txt', 'ok');
  try {
    fs.symlinkSync(outsideFile, path.join(secretSkillDir, 'escape-link.txt'));
  } catch {
    // ignore on platforms restricting symlinks
  }

  const bio = loadSkillDirectory(skillDir);
  const guard = loadSkillDirectory(secretSkillDir);
  if (!bio || !guard) throw new Error('Failed to load fixture skills');
  fixtureLibrary = { skills: [bio, guard], errors: [] };
});

afterAll(() => {
  if (fixtureRoot) {
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

describe('YAML frontmatter parser (yaml core schema)', () => {
  it('normalizes official Agent Skills fields and ecosystem extensions with diagnostics', () => {
    const parsed = parseSkillFrontmatter([
      '---',
      'name: My_Skill Name',
      'description: Test skill',
      'license: Apache-2.0',
      'compatibility: Python 3.11',
      'allowed-tools: read_skill_file run_skill_script',
      'disable-model-invocation: true',
      'user-invocable: false',
      'context: research',
      'model: gpt-5',
      'argument-hint: "[topic]"',
      'when_to_use: Always verify citations',
      '---',
      'Body text',
    ].join('\n'));

    expect(parsed.normalized.license).toBe('Apache-2.0');
    expect(parsed.normalized.allowedTools).toEqual(['read_skill_file', 'run_skill_script']);
    expect(parsed.normalized.disableModelInvocation).toBe(true);
    expect(parsed.normalized.userInvocable).toBe(false);
    expect(parsed.normalized.context).toBe('research');
    expect(parsed.normalized.whenToUse).toBe('Always verify citations');
    expect(parsed.diagnostics.some((d) => d.code === 'invalid-skill-name')).toBe(true);
    expect(parsed.diagnostics.some((d) => d.code === 'allowed-tools-declaration')).toBe(true);
    expect(parsed.body.trim()).toBe('Body text');
  });

  it('reports line/column diagnostics on malformed YAML without throwing', () => {
    const parsed = parseSkillFrontmatter('---\nname: broken\ndescription: [unterminated\n---\nBody');
    expect(parsed.diagnostics.some((d) => d.code === 'yaml-syntax-error' && (d.line ?? 0) >= 1)).toBe(true);
  });
});

describe('Resource descriptors, magic-byte MIME detection, and security policies', () => {
  it('detects binary signatures and protects secrets without hiding safe dotfiles', () => {
    expect(detectMimeType('photo.bin', TINY_PNG).mimeType).toBe('image/png');
    expect(detectMimeType('doc.bin', TINY_PDF).mimeType).toBe('application/pdf');
    expect(detectMimeType('sheet.docx', TINY_DOCX).mimeType).toContain('wordprocessingml.document');
    expect(detectMimeType('fake.txt', Buffer.from([0x41, 0x00, 0x42])).isBinarySignature).toBe(true);

    expect(isSensitiveResourcePath('.env')).toBe(true);
    expect(isSensitiveResourcePath('certs/private.pem')).toBe(true);
    expect(isSensitiveResourcePath('.env.example')).toBe(false);
    expect(isAllowedDotfile('.prettierrc')).toBe(true);
    expect(isExcludedDirectoryName('node_modules')).toBe(true);
    expect(isExcludedDirectoryName('.venv')).toBe(true);

    expect(classifyResourceKind('rules/analysis.md')).toBe('rule');
    expect(classifyResourceKind('data/items.csv')).toBe('data');
    expect(classifyResourceKind('scripts/legacy.sh')).toBe('script');
    expect(detectScriptRuntime('scripts/legacy.sh')).toBe('shell');
    expect(getScriptRuntimePolicy('shell').status).toBe('unsupported-policy');
  });

  it('parses spaces, URL-encoded links, fragments, images, and ignores remote URLs', () => {
    const refs = findDetailedSkillReferences(
      'See [A](references/api%20ref.md#top), [B](<rules/analysis rules.md>), ![Img](assets/diagram.png), [Shared](plugin:shared/guide.md), and [Web](https://example.com).',
    );
    expect(refs.some((r) => r.normalized === 'references/api ref.md')).toBe(true);
    expect(refs.some((r) => r.normalized === 'rules/analysis rules.md')).toBe(true);
    expect(refs.some((r) => r.isImage && r.normalized === 'assets/diagram.png')).toBe(true);
    expect(refs.some((r) => r.isPluginShared && r.normalized === 'plugin:shared/guide.md')).toBe(true);
    expect(refs.some((r) => r.normalized.includes('example.com'))).toBe(false);
  });

  it('analyzes dependency manifests and extracts third-party Python imports', () => {
    const report = analyzeSkillDependencyFiles([
      { path: 'requirements.txt', content: '# comment\nnumpy>=1.26\npandas\n' },
      { path: 'pyproject.toml', content: '[project]\nrequires-python = ">=3.11"\ndependencies = ["scipy>=1.11"]\n' },
      { path: 'package.json', content: '{"dependencies":{"zod":"^3.0"},"engines":{"node":">=22"}}' },
      { path: 'environment.yml', content: 'dependencies:\n  - python=3.11\n  - biopython\n' },
      { path: 'uv.lock', content: '' },
    ]);
    expect(report.pythonPackages).toEqual(['numpy', 'pandas', 'scipy']);
    expect(report.nodePackages).toEqual(['zod']);
    expect(report.condaPackages).toEqual(['biopython', 'python']);
    expect(report.requiresPython).toBe('>=3.11');
    expect(report.requiresNode).toBe('>=22');
    expect(report.hasLockfile).toBe(true);

    expect(detectPythonThirdPartyImports('import os, json\nimport numpy as np\nfrom scipy.stats import ttest_ind\n')).toEqual(['numpy', 'scipy']);
  });
});

describe('Resource catalog & typed/paginated reading', () => {
  it('builds rich descriptors excluding caches/symlinks and blocks secret reads', async () => {
    const skill = fixtureLibrary.skills[0];
    expect(skill.missingResources).toEqual([]);
    expect(skill.resourceDescriptors?.some((d) => d.relativePath === '.prettierrc')).toBe(true);
    expect(skill.resourceDescriptors?.some((d) => d.relativePath.includes('node_modules'))).toBe(false);
    expect(skill.resourceDescriptors?.some((d) => d.relativePath.includes('__pycache__'))).toBe(false);
    expect(skill.resourceDescriptors?.some((d) => d.relativePath === '.env')).toBe(false);
    expect(skill.resourceDescriptors?.find((d) => d.relativePath === 'certs/private.pem')?.availability).toBe('blocked');
    expect(skill.resourceDescriptors?.find((d) => d.relativePath === 'scripts/legacy.sh')?.availability).toBe('readable');
    expect(skill.resourceSummary?.manifestFiles).toContain('requirements.txt');
    expect(skill.dependencyReport?.pythonPackages).toContain('numpy');

    // Secret file reads rejected
    expect(getSkillFileContent('bio-pipeline', '.env', { library: fixtureLibrary }).ok).toBe(false);
    expect(getSkillFileContent('bio-pipeline', 'certs/private.pem', { library: fixtureLibrary }).ok).toBe(false);
    // Traversal & symlink escape rejected
    expect(getSkillFileContent('secret-guard', '../outside-secret.txt', { library: fixtureLibrary }).ok).toBe(false);
    if (fs.existsSync(path.join(secretSkillDir, 'escape-link.txt'))) {
      expect(getSkillFileContent('secret-guard', 'escape-link.txt', { library: fixtureLibrary }).ok).toBe(false);
    }

    // Line pagination
    const ranged = getSkillFileContent('bio-pipeline', 'references/api ref.md', {
      library: fixtureLibrary,
      startLine: 2,
      endLine: 3,
    });
    expect(ranged.ok).toBe(true);
    if (ranged.ok) {
      expect(ranged.content).toBe('Line 2\nLine 3');
      expect(ranged.inspectionKind).toBe('range');
    }

    // Structured CSV & JSON previews
    const csvRes = getSkillFileContent('bio-pipeline', 'data/measurements.csv', {
      library: fixtureLibrary,
      mode: 'preview',
    });
    expect(csvRes.ok && csvRes.inspectionKind === 'csv-preview').toBe(true);
    const jsonRes = getSkillFileContent('bio-pipeline', 'examples/sample.json', {
      library: fixtureLibrary,
      mode: 'preview',
    });
    expect(jsonRes.ok && jsonRes.inspectionKind === 'json-preview').toBe(true);

    // Image metadata (no Base64 dump)
    const imgRes = getSkillFileContent('bio-pipeline', 'assets/diagram.png', { library: fixtureLibrary });
    expect(imgRes.ok).toBe(true);
    if (imgRes.ok) {
      expect(imgRes.inspectionKind).toBe('image-metadata');
      expect(imgRes.metadata?.width).toBe(1);
      expect(imgRes.metadata?.height).toBe(1);
      expect(imgRes.content).toContain('/api/skills/');
    }

    // Office DOCX honest limitation (no Base64 dump)
    const docxRes = getSkillFileContent('bio-pipeline', 'assets/template.docx', { library: fixtureLibrary });
    expect(docxRes.ok).toBe(true);
    if (docxRes.ok) {
      expect(docxRes.inspectionKind).toBe('binary-metadata');
      expect(docxRes.content.toLowerCase()).toContain('office binary format');
    }

    // PDF text extraction via existing src/web/pdf.ts
    const pdfRes = await readSkillResourceRich('bio-pipeline', 'assets/report.pdf', { library: fixtureLibrary });
    expect(pdfRes.ok).toBe(true);
    if (pdfRes.ok) {
      expect(pdfRes.inspectionKind).toBe('pdf-text');
      expect(pdfRes.content).toContain('Hello Agent Skill PDF extraction works!');
    }

    // Pure helpers sanity
    expect(sliceTextByLines('a\nb\nc\nd', { startLine: 2, endLine: 3 }).content).toBe('b\nc');
    expect(inspectCsvPreview('a,b\n1,2\n3,4', { maxRows: 1 }).truncated).toBe(true);
    expect(inspectJsonPreview('{"k":1}').topLevelKeys).toEqual(['k']);
  });
});

describe('Execution-scoped script runtime', () => {
  it('runs Python script with sibling import, config, data, user-input, output capture, and secret exclusion', async () => {
    clearSkillEvents();
    const res = await runSkillScriptInWorkspace({
      skillRef: 'bio-pipeline',
      scriptPath: 'scripts/analyze.py',
      args: ['--mode', 'fast'],
      inlineInputs: { 'input.txt': 'sample-alpha' },
      conversationId: 'conv-py-1',
      executionId: 'exec-py-1',
      toolCallId: 'tool-py-1',
      library: fixtureLibrary,
      skipSandboxPromotion: true,
    });

    expect(res.ok).toBe(true);
    expect(res.runtime).toBe('python');
    expect(res.stagedFileCount).toBeGreaterThanOrEqual(8);
    expect(res.outputs.some((o) => o.path === 'result.json')).toBe(true);
    const parsed = JSON.parse(res.stdout) as Record<string, unknown>;
    expect(parsed.label).toBe('fixture-ok');
    expect(parsed.multiplier).toBe(10);
    expect(parsed.rowCount).toBe(3);
    expect(parsed.userInput).toBe('sample-alpha');
    expect(parsed.argv).toEqual(['--mode', 'fast']);
    expect(parsed.secretPresent).toBe(false);

    // Telemetry correlation check
    const events = getRecentSkillEvents({ executionId: 'exec-py-1' });
    expect(events.some((e) => e.type === 'skill.script.prepared')).toBe(true);
    expect(events.some((e) => e.type === 'skill.execution.started')).toBe(true);
    expect(events.some((e) => e.type === 'skill.execution.completed')).toBe(true);
    expect(events.some((e) => e.type === 'skill.artifact.created')).toBe(true);
  });

  it('reports missing dependencies honestly without installing', async () => {
    const res = await runSkillScriptInWorkspace({
      skillRef: 'bio-pipeline',
      scriptPath: 'scripts/missing_dep.py',
      library: fixtureLibrary,
      skipSandboxPromotion: true,
    });
    expect(res.ok).toBe(false);
    expect(res.errorKind).toBe('missing_dependency');
    expect(res.missingDependency).toBe('definitely_nonexistent_pkg_xyz_999');
  });

  it('enforces timeout and abort cancellation cleanly', async () => {
    const timed = await runSkillScriptInWorkspace({
      skillRef: 'bio-pipeline',
      scriptPath: 'scripts/slow.py',
      timeoutMs: 1_000,
      library: fixtureLibrary,
      skipSandboxPromotion: true,
    });
    expect(timed.ok).toBe(false);
    expect(timed.status).toBe('timeout');

    const controller = new AbortController();
    setTimeout(() => controller.abort(), 150);
    const cancelled = await runSkillScriptInWorkspace({
      skillRef: 'bio-pipeline',
      scriptPath: 'scripts/slow.py',
      timeoutMs: 10_000,
      signal: controller.signal,
      library: fixtureLibrary,
      skipSandboxPromotion: true,
    });
    expect(cancelled.ok).toBe(false);
    expect(cancelled.status).toBe('cancelled');
  });

  it('isolates concurrent parallel script executions with distinct inputs', async () => {
    const [a, b] = await Promise.all([
      runSkillScriptInWorkspace({
        skillRef: 'bio-pipeline',
        scriptPath: 'scripts/analyze.py',
        inlineInputs: { 'input.txt': 'agent-A' },
        executionId: 'swarm-a',
        library: fixtureLibrary,
        skipSandboxPromotion: true,
      }),
      runSkillScriptInWorkspace({
        skillRef: 'bio-pipeline',
        scriptPath: 'scripts/analyze.py',
        inlineInputs: { 'input.txt': 'agent-B' },
        executionId: 'swarm-b',
        library: fixtureLibrary,
        skipSandboxPromotion: true,
      }),
    ]);
    expect(a.ok && b.ok).toBe(true);
    expect(JSON.parse(a.stdout).userInput).toBe('agent-A');
    expect(JSON.parse(b.stdout).userInput).toBe('agent-B');
  });

  it('executes JavaScript and TypeScript scripts with sibling requires and output capture', async () => {
    const jsRes = await runSkillScriptInWorkspace({
      skillRef: 'bio-pipeline',
      scriptPath: 'scripts/compute.js',
      library: fixtureLibrary,
      skipSandboxPromotion: true,
    });
    expect(jsRes.ok).toBe(true);
    expect(jsRes.isolation).toBe('vm-isolated');
    expect(jsRes.sandboxEnforced).toBe(false);
    expect(JSON.parse(jsRes.stdout)).toEqual({ scaled: 30, label: 'fixture-ok' });
    expect(jsRes.outputs.some((o) => o.path === 'js-out.json')).toBe(true);

    const tsRes = await runSkillScriptInWorkspace({
      skillRef: 'bio-pipeline',
      scriptPath: 'scripts/compute_ts.ts',
      args: ['world'],
      library: fixtureLibrary,
      skipSandboxPromotion: true,
    });
    expect(tsRes.ok, tsRes.stderr || tsRes.error).toBe(true);
    expect(JSON.parse(tsRes.stdout)).toEqual({ msg: 'hello:ts', arg: 'world' });
    expect(tsRes.outputs.some((o) => o.path === 'ts-out.json')).toBe(true);
  });

  it('refuses shell scripts (.sh) honestly under execution policy', async () => {
    const shRes = await runSkillScriptInWorkspace({
      skillRef: 'bio-pipeline',
      scriptPath: 'scripts/legacy.sh',
      library: fixtureLibrary,
      skipSandboxPromotion: true,
    });
    expect(shRes.ok).toBe(false);
    expect(shRes.status).toBe('unsupported');
    expect(shRes.errorKind).toBe('unsupported_policy');
  });

  it('probes host runtime availability and declared dependencies without installing', () => {
    const probe = probeSkillRuntime('bio-pipeline', { library: fixtureLibrary });
    expect(probe).not.toBeNull();
    expect(probe?.autoInstall).toBe(false);
    expect(probe?.networkPolicy).toBe('denied-by-default');
    expect(probe?.runtimes.shell.available).toBe(false);
    expect(probe?.scripts.some((s) => s.path === 'scripts/legacy.sh' && s.policyStatus === 'unsupported-policy')).toBe(true);
    expect(probe?.dependencies?.pythonPackages).toContain('numpy');
  });
});

describe('Real built-in plugin packages discovery & performance', () => {
  it('loads real src/builtins/plugins/* with full resource descriptors and no absolute paths', () => {
    const start = Date.now();
    const lib = loadSkillLibrary();
    const elapsedMs = Date.now() - start;

    expect(lib.skills.length).toBeGreaterThan(50);
    expect(elapsedMs).toBeLessThan(15_000);

    for (const skill of lib.skills) {
      expect(skill.resourceDescriptors).toBeDefined();
      for (const desc of skill.resourceDescriptors ?? []) {
        expect(path.isAbsolute(desc.relativePath)).toBe(false);
        if (desc.sourcePath) {
          expect(path.isAbsolute(desc.sourcePath)).toBe(false);
        }
      }
    }
  });
});
