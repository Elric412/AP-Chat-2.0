import { describe, it, expect, afterEach } from 'vitest';
import { presentTool } from '../tools/presenters';
import {
  parseSpillMarker,
  readSpilledOutput,
  setSpillStore,
  spillToolOutput,
  SPILL_THRESHOLD_CHARS,
} from '../tools/spill';

function memoryStore() {
  const map = new Map<string, string>();
  return {
    map,
    put: async (id: string, text: string) => { map.set(id, text); },
    get: async (id: string) => map.get(id),
  };
}

afterEach(() => {
  setSpillStore(null);
});

describe('tool presenters', () => {
  it('describes a known tool from its own presenter', () => {
    const card = presentTool('read_file', { path: 'src/app.ts' });
    expect(card).toMatchObject({ title: 'Read file', subtitle: 'src/app.ts', kind: 'file' });
    expect(card.spilled).toBeNull();
  });

  it('gives an unknown tool a generic card instead of throwing', () => {
    const card = presentTool('mystery_tool', { foo: 'bar' });
    expect(card.title).toBe('Mystery Tool');
    expect(card.kind).toBe('generic');
    expect(card.subtitle).toBe('bar');
  });

  it('surfaces a spill marker from the rendered output', () => {
    const card = presentTool('run_shell', { command: 'ls' }, 'x\n\n[spilled: abc-1, 9000 chars — call read_spill]');
    expect(card.spilled).toEqual({ id: 'abc-1', chars: 9000 });
  });
});

describe('tool output spill', () => {
  it('leaves a result inside the budget untouched', async () => {
    const store = memoryStore();
    setSpillStore(store);
    const text = 'short output';
    await expect(spillToolOutput(text)).resolves.toBe(text);
    expect(store.map.size).toBe(0);
  });

  it('stores an oversized result and leaves a preview plus a marker', async () => {
    const store = memoryStore();
    setSpillStore(store);
    const text = 'a'.repeat(SPILL_THRESHOLD_CHARS + 500);

    const rendered = await spillToolOutput(text);

    expect(rendered.length).toBeLessThan(text.length);
    const marker = parseSpillMarker(rendered);
    expect(marker?.chars).toBe(text.length);
    expect(store.map.get(marker!.id)).toBe(text);
  });

  it('keeps the head and tail with a byte count and pagination pointer', async () => {
    const store = memoryStore();
    setSpillStore(store);
    const text = Array.from({ length: 200 }, (_, index) => `line ${index + 1} ${'x'.repeat(40)}`).join('\n');

    const rendered = await spillToolOutput(text);

    expect(rendered).toContain('line 1 ');
    expect(rendered).toContain('line 200 ');
    expect(rendered).not.toContain('line 100 ');
    expect(rendered).toMatch(/full log \d+ bytes at \/tmp\/output_/);
    expect(rendered).toContain('"offset":');
    expect(parseSpillMarker(rendered)?.chars).toBe(text.length);
  });

  it('pages through the stored text', async () => {
    const store = memoryStore();
    setSpillStore(store);
    const text = '0123456789'.repeat(50);
    store.map.set('spill-1', text);

    const first = await readSpilledOutput({ id: 'spill-1', limit: 100 });
    expect(first.isError).toBe(false);
    expect(first.output.startsWith(text.slice(0, 100))).toBe(true);
    expect(first.output).toContain('call read_spill with offset=100');

    const second = await readSpilledOutput({ id: 'spill-1', offset: 100, limit: 100 });
    expect(second.output.startsWith(text.slice(100, 200))).toBe(true);
  });

  it('reports an unknown spill instead of inventing output', async () => {
    setSpillStore(memoryStore());
    const result = await readSpilledOutput({ id: 'nope' });
    expect(result.isError).toBe(true);
    expect(result.output).toMatch(/unknown or expired/i);
  });

  it('requires an id', async () => {
    setSpillStore(memoryStore());
    await expect(readSpilledOutput({})).resolves.toMatchObject({ isError: true });
  });
});
