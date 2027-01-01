// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { useAppStore } from '../store';
import type { MessageNode } from '../types/messages';
import {
  isDeliverableFile,
  selectDeliverables,
  formatFileSize,
  classifyArtifactFile,
} from '../lib/artifact-file';
import {
  attachArtifactRefs,
  downloadArtifact,
  mergeCompletedArtifactRefs,
  registerArtifact,
  resolveArtifactRef,
  resolveArtifactRefs,
} from '../lib/artifact-delivery';
import { promoteSandboxFiles } from '../sandbox/artifact-promotion';
import { sandboxManager } from '../sandbox/manager';
import { ArtifactDelivery } from '../components/chat/ArtifactDelivery';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';

vi.mock('../lib/sound', () => ({
  soundManager: { play: vi.fn(), stop: vi.fn(), setEnabled: vi.fn() },
}));

vi.mock('../lib/api-client', () => ({
  apiClient: {
    getArtifact: vi.fn(() => Promise.reject(new Error('offline'))),
  },
}));

const HTML = '<!DOCTYPE html>\n<html><body><h1>Debugger</h1></body></html>';

function makeMessage(overrides: Partial<MessageNode> = {}): MessageNode {
  return {
    id: 'm1',
    conversationId: 'c1',
    parentId: null,
    branchId: 'm1',
    childIds: [],
    activeChildIndex: 0,
    role: 'assistant',
    content: [{ type: 'text', text: 'Created the site.' }],
    model: 'gemini-3.1-flash-lite',
    provider: 'google',
    parameters: DEFAULT_PARAMETERS,
    tokenCounts: { input: 0, output: 0, thinking: 0, cached: 0 },
    costEstimate: { inputCost: 0, outputCost: 0, thinkingCost: 0, cachedDiscount: 0, totalCost: 0 },
    timestamp: Date.now(),
    latency: null,
    status: 'complete',
    toolCalls: [],
    toolResults: [],
    thinkingContent: null,
    attachmentIds: [],
    webSearchResults: [],
    artifactRefs: [],
    comparisonId: null,
    summaryRefs: [],
    metadata: { pinned: false, bookmarked: false },
    _clock: 0,
    _deleted: false,
    ...overrides,
  };
}

function putMessageInStore(message: MessageNode): void {
  useAppStore.setState((state) => {
    state.messageMap.set(message.id, message);
  });
}

beforeEach(() => {
  useAppStore.setState((state) => {
    state.artifacts = new Map();
    state.activeArtifactId = null;
    state.canvasOpen = false;
    state.messageMap = new Map();
  });
  sandboxManager.reset('c1');
});

describe('deliverable detection', () => {
  it('keeps files the user asked for', () => {
    expect(isDeliverableFile('index.html')).toBe(true);
    expect(isDeliverableFile('src/app.tsx')).toBe(true);
    expect(isDeliverableFile('reports/summary.pdf')).toBe(true);
    expect(isDeliverableFile('chart.png')).toBe(true);
  });

  it('rejects temporary, internal and generated-by-tooling files', () => {
    expect(isDeliverableFile('debug.log')).toBe(false);
    expect(isDeliverableFile('node_modules/react/index.js')).toBe(false);
    expect(isDeliverableFile('package-lock.json')).toBe(false);
    expect(isDeliverableFile('.env.local')).toBe(false);
    expect(isDeliverableFile('dist/bundle.js')).toBe(false);
    expect(isDeliverableFile('tmp/scratch.py')).toBe(false);
    expect(isDeliverableFile('_run_abc.py')).toBe(false);
    expect(isDeliverableFile('coverage/index.html')).toBe(false);
  });

  it('leads with the entry point and de-duplicates paths', () => {
    const selected = selectDeliverables(['src/app.ts', 'index.html', './index.html', 'README.md']);
    expect(selected[0]).toBe('index.html');
    expect(selected.filter((path) => path === 'index.html')).toHaveLength(1);
  });

  it('classifies formats to a type, a MIME and a binary flag', () => {
    expect(classifyArtifactFile('index.html')).toMatchObject({ type: 'html', binary: false });
    expect(classifyArtifactFile('shot.png')).toMatchObject({ type: 'image', binary: true, mimeType: 'image/png' });
    expect(classifyArtifactFile('report.pdf')).toMatchObject({ type: 'pdf', binary: true });
    expect(classifyArtifactFile('notes.unknownext')).toBeNull();
  });

  it('formats sizes without inventing one', () => {
    expect(formatFileSize(undefined)).toBeNull();
    expect(formatFileSize(0)).toBeNull();
    expect(formatFileSize(28672)).toBe('28 KB');
  });
});

describe('artifact registration', () => {
  it('registers one artifact per path and versions a rewrite', () => {
    putMessageInStore(makeMessage());
    const first = registerArtifact({
      conversationId: 'c1',
      messageNodeId: 'm1',
      path: 'index.html',
      content: HTML,
      externalId: 'srv-1',
    });
    const second = registerArtifact({
      conversationId: 'c1',
      messageNodeId: 'm1',
      path: 'index.html',
      content: HTML.replace('Debugger', 'Debugger v2'),
      externalId: 'srv-1',
    });

    expect(first).toBeTruthy();
    expect(second).toBe(first);
    const artifact = useAppStore.getState().artifacts.get(first!)!;
    expect(useAppStore.getState().artifacts.size).toBe(1);
    expect(artifact.versions).toHaveLength(2);
    expect(artifact.type).toBe('html');
    expect(artifact.fileName).toBe('index.html');
    expect(artifact.externalId).toBe('srv-1');
    expect(artifact.size).toBeGreaterThan(0);
  });

  it('never exposes an absolute host path as the file name', () => {
    const id = registerArtifact({
      conversationId: 'c1',
      messageNodeId: 'm1',
      path: '/sandbox/site/index.html',
      content: HTML,
    });
    const artifact = useAppStore.getState().artifacts.get(id!)!;
    expect(artifact.sandboxPath).toBe('site/index.html');
    expect(artifact.fileName).toBe('index.html');
  });

  it('attaches refs to the message once, however often the event replays', () => {
    putMessageInStore(makeMessage());
    const id = registerArtifact({
      conversationId: 'c1',
      messageNodeId: 'm1',
      path: 'index.html',
      content: HTML,
    });
    attachArtifactRefs('m1', [id]);
    attachArtifactRefs('m1', [id]);
    attachArtifactRefs('m1', [id, id]);

    const node = useAppStore.getState().messageMap.get('m1')!;
    expect(node.artifactRefs).toEqual([id]);
  });

  it('resolves a ref by local id and by the durable id it mirrors', () => {
    const id = registerArtifact({
      conversationId: 'c1',
      messageNodeId: 'm1',
      path: 'index.html',
      content: HTML,
      externalId: 'srv-9',
    });
    expect(resolveArtifactRef(id!)?.id).toBe(id);
    expect(resolveArtifactRef('srv-9')?.id).toBe(id);
    expect(resolveArtifactRef('missing')).toBeNull();
  });
});

describe('completion and failure', () => {
  it('keeps locally streamed refs when the authoritative message lands', () => {
    const localId = registerArtifact({
      conversationId: 'c1',
      messageNodeId: 'm1',
      path: 'index.html',
      content: HTML,
      externalId: 'srv-1',
    });
    const merged = mergeCompletedArtifactRefs([localId!], ['srv-1', 'srv-2']);
    // The same file named by the server resolves to its one local card, and an
    // unseen server ref survives for a later fetch.
    expect(merged).toEqual([localId, 'srv-2']);
  });

  it('marks files as incomplete when the task failed after writing them', () => {
    putMessageInStore(makeMessage());
    const id = registerArtifact({
      conversationId: 'c1',
      messageNodeId: 'm1',
      path: 'index.html',
      content: HTML,
    });
    useAppStore.getState().markArtifactsIncomplete('m1');
    expect(useAppStore.getState().artifacts.get(id!)!.incomplete).toBe(true);
    // A file from another turn is untouched.
    const other = registerArtifact({
      conversationId: 'c1',
      messageNodeId: 'm2',
      path: 'other.html',
      content: HTML,
    });
    expect(useAppStore.getState().artifacts.get(other!)!.incomplete).toBeUndefined();
  });

  it('restores delivered files when the conversation is reopened', () => {
    const id = registerArtifact({
      conversationId: 'c1',
      messageNodeId: 'm1',
      path: 'index.html',
      content: HTML,
      externalId: 'srv-1',
    });
    const stored = useAppStore.getState().artifacts.get(id!)!;

    // Simulate a reload: nothing in memory, the record comes back from disk.
    useAppStore.setState((state) => { state.artifacts = new Map(); });
    expect(resolveArtifactRefs([id!])).toHaveLength(0);

    useAppStore.getState().hydrateArtifactsFromRecords([stored]);
    const restored = resolveArtifactRefs([id!]);
    expect(restored).toHaveLength(1);
    expect(restored[0]!.fileName).toBe('index.html');
  });
});

describe('sandbox promotion', () => {
  it('promotes the deliverable and drops the scaffolding', () => {
    sandboxManager.writeFile('c1', 'index.html', HTML);
    sandboxManager.writeFile('c1', 'debug.log', 'noise');
    sandboxManager.writeFile('c1', 'node_modules/pkg/index.js', 'module.exports = 1;');
    putMessageInStore(makeMessage({ id: 'm-promote' }));

    const ids = promoteSandboxFiles('c1', 'm-promote', [
      'index.html',
      'debug.log',
      'node_modules/pkg/index.js',
    ]);

    expect(ids).toHaveLength(1);
    const promoted = useAppStore.getState().artifacts.get(ids[0]!)!;
    expect(promoted.fileName).toBe('index.html');
    expect(promoted.type).toBe('html');
    expect(useAppStore.getState().messageMap.get('m-promote')!.artifactRefs).toEqual(ids);
  });
});

describe('artifact cards', () => {
  it('presents a delivered file with its format, size and actions', () => {
    const id = registerArtifact({
      conversationId: 'c1',
      messageNodeId: 'm1',
      path: 'index.html',
      content: HTML,
      size: 28672,
    });
    render(<ArtifactDelivery message={makeMessage({ artifactRefs: [id!] })} />);

    expect(screen.getByText('index.html')).toBeInTheDocument();
    expect(screen.getByText('HTML')).toBeInTheDocument();
    expect(screen.getByText('28 KB')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Preview index.html' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Download index.html' })).toBeInTheDocument();
  });

  it('opens the preview surface for the clicked artifact', () => {
    const id = registerArtifact({
      conversationId: 'c1',
      messageNodeId: 'm1',
      path: 'index.html',
      content: HTML,
    });
    render(<ArtifactDelivery message={makeMessage({ artifactRefs: [id!] })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Preview index.html' }));

    expect(useAppStore.getState().canvasOpen).toBe(true);
    expect(useAppStore.getState().activeArtifactId).toBe(id);
  });

  it('downloads the original bytes under the original name', () => {
    const createObjectURL = vi.fn((_blob: Blob) => 'blob:artifact');
    const revokeObjectURL = vi.fn((_url: string) => undefined);
    Object.defineProperty(URL, 'createObjectURL', { value: createObjectURL, configurable: true });
    Object.defineProperty(URL, 'revokeObjectURL', { value: revokeObjectURL, configurable: true });

    const id = registerArtifact({
      conversationId: 'c1',
      messageNodeId: 'm1',
      path: 'index.html',
      content: HTML,
    });
    render(<ArtifactDelivery message={makeMessage({ artifactRefs: [id!] })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Download index.html' }));

    expect(createObjectURL).toHaveBeenCalledTimes(1);
    const blob = createObjectURL.mock.calls[0]![0];
    expect(blob.type).toBe('text/html');
    expect(blob.size).toBe(new TextEncoder().encode(HTML).length);
  });

  it('keeps a long result scannable and expands on request', () => {
    const ids = Array.from({ length: 7 }, (_, index) => registerArtifact({
      conversationId: 'c1',
      messageNodeId: 'm1',
      path: `file-${index}.html`,
      content: `${HTML}\n<!-- ${index} -->`,
    })) as string[];

    render(<ArtifactDelivery message={makeMessage({ artifactRefs: ids })} />);
    expect(screen.queryByText('file-6.html')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Show 2 more files' }));
    expect(screen.getByText('file-6.html')).toBeInTheDocument();
  });

  it('reports an unresolvable reference instead of offering a dead link', async () => {
    render(<ArtifactDelivery message={makeMessage({ artifactRefs: ['srv-unknown'] })} />);
    await waitFor(() => {
      expect(screen.getByText('File unavailable')).toBeInTheDocument();
    });
    expect(screen.queryByRole('button', { name: /Download/ })).not.toBeInTheDocument();
  });

  it('renders nothing for a message that produced no files', () => {
    const { container } = render(<ArtifactDelivery message={makeMessage({ artifactRefs: [] })} />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe('download helper', () => {
  it('refuses to fake a download when the content is gone', () => {
    const artifact = {
      id: 'a1',
      conversationId: 'c1',
      messageNodeId: 'm1',
      type: 'html' as const,
      title: 'index.html',
      versions: [],
      activeVersionIndex: 0,
      createdAt: 0,
      updatedAt: 0,
    };
    expect(downloadArtifact(artifact)).toBe(false);
  });
});
