// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import JSZip from 'jszip';
import {
  buildResourceSummaryFromFiles,
  classifySkillFileEntry,
  importSkillArchiveInBrowser,
  parseSkillFrontmatter,
  sanitizeSkillRelativePath,
} from '../lib/skill-uploader';
import {
  buildMentionedSkillsBlock,
  buildSkillInjectionBlock,
} from '../engine/skill-injector';
import { SkillEditor } from '../components/skills/SkillEditor';
import { useAppStore } from '../store';
import type { Skill } from '../types/skills';

function makeSkill(overrides: Partial<Skill> & Pick<Skill, 'id' | 'name'>): Skill {
  return {
    description: `${overrides.name} routing description`,
    instructions: `Follow ${overrides.name}.`,
    category: 'analysis',
    tags: ['test'],
    icon: 'custom-core',
    isBuiltin: false,
    enabled: true,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

describe('skill uploader helpers & companion file handling', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('sanitizes valid relative companion paths and blocks traversal or null bytes', () => {
    expect(sanitizeSkillRelativePath('references/guide.md')).toBe('references/guide.md');
    expect(sanitizeSkillRelativePath('./scripts\\run.py')).toBe('scripts/run.py');
    expect(sanitizeSkillRelativePath('../secret.txt')).toBeNull();
    expect(sanitizeSkillRelativePath('references/../../etc/passwd')).toBeNull();
    expect(sanitizeSkillRelativePath('/etc/passwd')).toBeNull();
    expect(sanitizeSkillRelativePath('C:\\Windows\\system32')).toBeNull();
    expect(sanitizeSkillRelativePath('references/bad\0.md')).toBeNull();
    expect(sanitizeSkillRelativePath('references/')).toBeNull();
  });

  it('parses scalar, inline list, and multiline list YAML frontmatter', () => {
    const raw = [
      '---',
      'name: "Data Review"',
      'description: Review CSV and Parquet datasets carefully.',
      'tags: [csv, parquet, quality]',
      'activation:',
      '  - data audit',
      '  - missing values',
      '---',
      '# Instructions',
      'Check nulls and schema drift.',
    ].join('\n');

    const parsed = parseSkillFrontmatter(raw);
    expect(parsed.meta.name).toBe('Data Review');
    expect(parsed.meta.description).toBe('Review CSV and Parquet datasets carefully.');
    expect(parsed.lists.tags).toEqual(['csv', 'parquet', 'quality']);
    expect(parsed.lists.activation).toEqual(['data audit', 'missing values']);
    expect(parsed.body.trim()).toContain('# Instructions');
  });

  it('classifies companion files and builds accurate resource summaries', () => {
    const py = classifySkillFileEntry('scripts/check.py', 250, true);
    const sh = classifySkillFileEntry('scripts/run.sh', 120, true);
    const env = classifySkillFileEntry('.env', 40, true);
    const req = classifySkillFileEntry('requirements.txt', 80, true);
    const ref = classifySkillFileEntry('references/guide.md', 500, true);
    const img = classifySkillFileEntry('assets/diagram.png', 1024, false);

    expect(py.entry.kind).toBe('script');
    expect(py.entry.isExecutable).toBe(true);
    expect(sh.entry.kind).toBe('script');
    expect(sh.entry.isExecutable).toBe(false);
    expect(env.blocked).toBe(true);
    expect(ref.entry.kind).toBe('reference');
    expect(img.entry.kind).toBe('image');

    const summary = buildResourceSummaryFromFiles(
      [py.entry, sh.entry, env.entry, req.entry, ref.entry, img.entry],
      'skill-test',
    );
    expect(summary.totalFiles).toBe(6);
    expect(summary.executableCount).toBe(1);
    expect(summary.binaryCount).toBe(1);
    expect(summary.blockedCount).toBe(1);
    expect(summary.runtimes).toContain('python');
    expect(summary.manifestFiles).toEqual(['requirements.txt']);
  });

  it('imports a zip skill archive with classified companions, ignores traversal, and omits secrets from inline resources', async () => {
    const zip = new JSZip();
    zip.file(
      'lab-skill/SKILL.md',
      [
        '---',
        'name: Lab Review',
        'description: Analyze lab CSV tables and generate QA notes.',
        'activation:',
        '  - lab table',
        '  - assay qa',
        '---',
        'Always read references/protocol.md before scoring.',
      ].join('\n'),
    );
    zip.file('lab-skill/references/protocol.md', '# Protocol\nStep 1: check blanks.');
    zip.file('lab-skill/scripts/score.py', 'print("ok")\n');
    zip.file('lab-skill/.env', 'API_KEY=secret');
    zip.file('lab-skill/../escape.txt', 'should be rejected');

    const blob = await zip.generateAsync({ type: 'blob' });
    const file = new File([blob], 'lab-skill.zip', { type: 'application/zip' });
    if (typeof file.arrayBuffer !== 'function') {
      Object.defineProperty(file, 'arrayBuffer', {
        value: async () => blob.arrayBuffer(),
      });
    }

    const result = await importSkillArchiveInBrowser(file);
    expect(result.ok).toBe(true);
    expect(result.skill.name).toBe('Lab Review');
    expect(result.skill.description).toBe('Analyze lab CSV tables and generate QA notes.');
    expect(result.skill.composition?.activation).toEqual(['lab table', 'assay qa']);
    expect(result.skill.files?.some((f) => f.path.includes('escape'))).toBe(false);

    const pyEntry = result.skill.files?.find((f) => f.path === 'scripts/score.py');
    expect(pyEntry?.kind).toBe('script');
    expect(pyEntry?.isExecutable).toBe(true);

    // .env must never be inlined into resources
    expect(result.skill.resources?.some((r) => r.path === '.env')).toBe(false);
    // referenced protocol.md should be prioritized first
    expect(result.skill.resources?.[0]?.path).toBe('references/protocol.md');
    expect(result.skill.resourceSummary?.executableCount).toBe(1);
    expect(result.skill.resourceSummary?.blockedCount).toBe(1);
  });
});

describe('skill-injector companion files support', () => {
  it('includes skill id, owner plugin, files manifest, inline resources, and omitted pointers', () => {
    const largeContent = 'A'.repeat(25_000);
    const s = makeSkill({
      id: 'k-dense:assay',
      name: 'Assay Analysis',
      ownerPluginId: 'k-dense',
      instructions: 'Inspect references/small.md first.',
      files: [
        { path: 'references/small.md', bytes: 24, isText: true, kind: 'reference' },
        { path: 'references/large.md', bytes: 25_000, isText: true, kind: 'reference' },
        { path: 'scripts/run.py', bytes: 50, isText: true, isExecutable: true, kind: 'script' },
      ],
      resources: [
        { path: 'references/small.md', bytes: 24, content: '# Small\nUse control set.' },
        { path: 'references/large.md', bytes: 25_000, content: largeContent },
      ],
      resourceSummary: buildResourceSummaryFromFiles([
        { path: 'references/small.md', bytes: 24, isText: true, kind: 'reference' },
        { path: 'references/large.md', bytes: 25_000, isText: true, kind: 'reference' },
        { path: 'scripts/run.py', bytes: 50, isText: true, isExecutable: true, kind: 'script' },
      ], 'k-dense:assay'),
    });

    const singlePass = buildSkillInjectionBlock([s]);
    expect(singlePass).toContain('owner_plugin="k-dense"');
    expect(singlePass).toContain('id="k-dense:assay"');
    expect(singlePass).toContain('<files>');
    expect(singlePass).toContain('scripts/run.py (50 bytes, script, executable)');
    expect(singlePass).toContain('<resource path="references/small.md">');
    expect(singlePass).toContain('Use control set.');
    expect(singlePass).toContain('<resources_not_inlined>');
    expect(singlePass).toContain('references/large.md');

    const mentioned = buildMentionedSkillsBlock([s], 'Please use @k-dense:assay');
    expect(mentioned).toContain('<resource path="references/small.md">');
    expect(mentioned).toContain('<resources_not_inlined>');
  });
});

describe('SkillEditor description & supporting files', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    useAppStore.setState({ skillEditorOpen: false, editingSkillId: null, skills: [] });
  });

  it('preserves description and allows adding and editing supporting files', () => {
    const existing = makeSkill({
      id: 'skill-custom-edit-test',
      name: 'SQL Tuning',
      description: 'Optimize PostgreSQL queries and index plans.',
      instructions: 'Inspect EXPLAIN ANALYZE output.',
    });
    useAppStore.setState({
      skills: [existing],
      editingSkillId: existing.id,
      skillEditorOpen: true,
    });

    render(<SkillEditor />);

    // Description must be preserved (not overwritten by name)
    const descInput = screen.getByLabelText('Skill description') as HTMLTextAreaElement;
    expect(descInput.value).toBe('Optimize PostgreSQL queries and index plans.');

    // Add a supporting file
    const pathInput = screen.getByLabelText('New supporting file path');
    fireEvent.change(pathInput, { target: { value: 'references/indexes.md' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));

    // Edit the supporting file content inline
    const contentArea = screen.getByLabelText('Content of references/indexes.md');
    fireEvent.change(contentArea, { target: { value: 'Prefer partial indexes for skewed flags.' } });

    // Save changes
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

    const saved = useAppStore.getState().skills.find((s) => s.id === existing.id);
    expect(saved?.description).toBe('Optimize PostgreSQL queries and index plans.');
    expect(saved?.files?.map((f) => f.path)).toEqual(['references/indexes.md']);
    expect(saved?.resources?.[0]?.content).toBe('Prefer partial indexes for skewed flags.');
    expect(saved?.resourceSummary?.totalFiles).toBe(1);
  });
});
