import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  loadSkillDirectory,
  getSkillFileContent,
  clearSkillCache,
  renderSkillInjection,
} from '../server/skills/loader';
import { ServerToolExecutor } from '../server/tools/server-tool-executor';
import { durableStore } from '../server/storage/durable-store';

describe('Skill Companion Files Loading & Exposure', () => {
  let tempRoot = '';
  let skillDir = '';
  const prevSkillsDir = process.env.SKILLS_DIR;

  beforeAll(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'skills-companion-test-'));
    skillDir = path.join(tempRoot, 'data-pipeline-skill');

    fs.mkdirSync(path.join(skillDir, 'references'), { recursive: true });
    fs.mkdirSync(path.join(skillDir, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(skillDir, 'rules'), { recursive: true });

    // Root SKILL.md
    fs.writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      [
        '---',
        'name: Data Pipeline Expert',
        'description: End-to-end data pipeline operations and validation',
        '---',
        '# Data Pipeline Expert',
        'Use the pipeline scripts and schema specifications to validate datasets.',
      ].join('\n'),
      'utf-8'
    );

    // Companion files in references, scripts, rules, and root
    fs.writeFileSync(
      path.join(skillDir, 'references', 'schema.json'),
      JSON.stringify({ type: 'object', properties: { id: { type: 'string' } } }),
      'utf-8'
    );
    fs.writeFileSync(
      path.join(skillDir, 'scripts', 'validate_dataset.py'),
      'import sys\nprint("Dataset valid")\n',
      'utf-8'
    );
    fs.writeFileSync(
      path.join(skillDir, 'rules', 'quality_checks.md'),
      '# Quality Checks\n1. Check nulls\n2. Check duplicates\n',
      'utf-8'
    );
    fs.writeFileSync(
      path.join(skillDir, 'pipeline_config.yaml'),
      'batch_size: 500\nretries: 3\n',
      'utf-8'
    );

    process.env.SKILLS_DIR = tempRoot;
    clearSkillCache();
  });

  afterAll(() => {
    durableStore.deleteCustomSkill('custom-formatter');
    if (prevSkillsDir === undefined) delete process.env.SKILLS_DIR;
    else process.env.SKILLS_DIR = prevSkillsDir;
    clearSkillCache();
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  it('discovers all companion files in addition to SKILL.md', () => {
    const loaded = loadSkillDirectory(skillDir);
    expect(loaded).not.toBeNull();
    if (!loaded) return;

    expect(loaded.name).toBe('Data Pipeline Expert');
    expect(loaded.files.length).toBe(4);

    const paths = loaded.files.map((f) => f.path);
    expect(paths).toContain('references/schema.json');
    expect(paths).toContain('scripts/validate_dataset.py');
    expect(paths).toContain('rules/quality_checks.md');
    expect(paths).toContain('pipeline_config.yaml');
  });

  it('loads content of companion text files into resources', () => {
    const loaded = loadSkillDirectory(skillDir);
    expect(loaded).not.toBeNull();
    if (!loaded) return;

    expect(loaded.resources.length).toBe(4);
    const schemaRes = loaded.resources.find((r) => r.path === 'references/schema.json');
    expect(schemaRes).toBeDefined();
    expect(schemaRes?.content).toContain('"properties"');

    const scriptRes = loaded.resources.find((r) => r.path === 'scripts/validate_dataset.py');
    expect(scriptRes).toBeDefined();
    expect(scriptRes?.content).toContain('Dataset valid');

    const yamlRes = loaded.resources.find((r) => r.path === 'pipeline_config.yaml');
    expect(yamlRes).toBeDefined();
    expect(yamlRes?.content).toContain('batch_size: 500');
  });

  it('retrieves specific companion files via getSkillFileContent', () => {
    const res = getSkillFileContent('data-pipeline-skill', 'references/schema.json');
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.path).toBe('references/schema.json');
    expect(res.content).toContain('"type":"object"');
    expect(res.isText).toBe(true);
  });

  it('protects getSkillFileContent against directory traversal attacks', () => {
    const res = getSkillFileContent('data-pipeline-skill', '../../etc/passwd');
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).toMatch(/escapes the skill directory/i);
  });

  it('includes companion file manifest in renderSkillInjection', () => {
    const loaded = loadSkillDirectory(skillDir);
    expect(loaded).not.toBeNull();
    if (!loaded) return;

    const rendered = renderSkillInjection([loaded]);
    expect(rendered).toContain('<skill_files>');
    expect(rendered).toContain('references/schema.json');
    expect(rendered).toContain('scripts/validate_dataset.py');
    expect(rendered).toContain('rules/quality_checks.md');
    expect(rendered).toContain('<resource path="references/schema.json">');
  });

  it('executes load_skill tool and returns instructions, files manifest, and resources', async () => {
    const executor = new ServerToolExecutor();
    const result = await executor.executeTool(
      {
        id: 'call-1',
        toolName: 'load_skill',
        arguments: { name: 'Data Pipeline Expert' },
        status: 'pending_approval',
      },
      'conv-1',
      'run-1',
      true,
      true,
      undefined,
      'user-1'
    );

    expect(result.isError).toBe(false);
    expect(typeof result.output).toBe('string');
    const output = result.output as string;
    expect(output).toContain('<instructions>');
    expect(output).toContain('<files>');
    expect(output).toContain('references/schema.json');
    expect(output).toContain('scripts/validate_dataset.py');
    expect(output).toContain('<resource path="references/schema.json">');
  });

  it('executes read_skill_file tool to retrieve a companion file', async () => {
    const executor = new ServerToolExecutor();
    const result = await executor.executeTool(
      {
        id: 'call-2',
        toolName: 'read_skill_file',
        arguments: { skill: 'Data Pipeline Expert', path: 'rules/quality_checks.md' },
        status: 'pending_approval',
      },
      'conv-1',
      'run-1',
      true,
      true,
      undefined,
      'user-1'
    );

    expect(result.isError).toBe(false);
    const output = result.output as string;
    expect(output).toContain('<skill_file');
    expect(output).toContain('path="rules/quality_checks.md"');
    expect(output).toContain('Check nulls');
  });

  it('executes read_skill_file for custom skills in durableStore', async () => {
    // Add a custom skill to durableStore
    durableStore.putCustomSkill({
      id: 'custom-formatter',
      name: 'Custom Formatter',
      description: 'Format custom output',
      instructions: 'Format data nicely',
      enabled: true,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      files: [{ path: 'templates/format.txt', bytes: 24, isText: true }],
      resources: [{ path: 'templates/format.txt', bytes: 24, content: 'HEADER\n{body}\nFOOTER' }],
    });

    const executor = new ServerToolExecutor();
    const result = await executor.executeTool(
      {
        id: 'call-3',
        toolName: 'read_skill_file',
        arguments: { skill: 'custom-formatter', path: 'templates/format.txt' },
        status: 'pending_approval',
      },
      'conv-1',
      'run-1',
      true,
      true,
      undefined,
      'user-1'
    );

    expect(result.isError).toBe(false);
    const output = result.output as string;
    expect(output).toContain('HEADER\n{body}\nFOOTER');
  });
});
