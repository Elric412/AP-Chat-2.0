// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import {
  getConversationProvenance,
  getWebEngine,
  resetWebEngines,
  seedWebProvenance,
} from '../web/engine';
import { classifyFailure } from '../agent/recovery';
import { sandboxManager } from '../sandbox/manager';
import { PYTHON_WORKER_SOURCE } from '../sandbox/python-worker-source';

afterEach(() => {
  resetWebEngines();
});

describe('diagnostics export fixes', () => {
  it('shares one provenance registry per conversation instead of one per engine', () => {
    const chat = getWebEngine('conv-shared');
    const shared = getConversationProvenance('conv-shared');
    expect(chat.provenance).toBe(shared);

    // A URL discovered by the research engine lands in the same registry.
    shared.add('https://www.example.org/articles/story', 'search');
    expect(getWebEngine('conv-shared').provenance.has('https://www.example.org/articles/story')).toBe(true);
  });

  it('re-seeds URLs from the transcript so a reloaded engine can still open them', () => {
    const transcript = [
      '1. [Cortical recording](https://www.example.org/articles/cortical-recording)',
      '{"url":"https://news.google.com/rss/articles/CBMi-abc"}',
    ].join('\n');

    expect(seedWebProvenance('conv-reload', transcript)).toBeGreaterThan(0);
    const engine = getWebEngine('conv-reload');
    expect(engine.provenance.has('https://www.example.org/articles/cortical-recording')).toBe(true);
    expect(engine.provenance.has('https://news.google.com/rss/articles/CBMi-abc')).toBe(true);
  });

  it('classifies an unknown skill as an argument error, not a network fault', () => {
    const failure = classifyFailure({
      toolName: 'load_skill',
      contractHash: 'h1',
      effect: 'read_only',
      error: 'Skill "wayfinder" not found or disabled. Available skills: Frontend Design (skill-frontend-design), Network Guide (skill-network-guide)',
    });

    expect(failure).toBe('SEMANTIC_ARGUMENT_ERROR');
  });

  it('normalises sandbox paths with stray whitespace so later tool reads find them', () => {
    const conv = 'conv-paths';
    sandboxManager.reset(conv);
    sandboxManager.writeFile(conv, ' sandbox/opening_hook.md', '# Hook');

    expect(sandboxManager.readFile(conv, 'sandbox/opening_hook.md')).toBe('# Hook');
    expect(sandboxManager.listFiles(conv).map((file) => file.path)).toEqual(['sandbox/opening_hook.md']);
    expect(sandboxManager.readFile(conv, ' sandbox/opening_hook.md')).toBe('# Hook');
    sandboxManager.reset(conv);
  });

  it('normalises paths synced out of the Python worker and prunes stale worker files', () => {
    expect(PYTHON_WORKER_SOURCE).toContain('function normalizeRelPath');
    expect(PYTHON_WORKER_SOURCE).toContain('function pruneFs');
  });
});
