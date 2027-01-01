import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readSnapshotSync, writeSnapshotSync } from '../server/superagent/snapshot-file';

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'byok-superagent-'));
}

describe('superagent snapshot file', () => {
  it('round-trips atomically and leaves no temp file behind', () => {
    const dir = tempDir();
    const file = path.join(dir, 'superagent.json');

    writeSnapshotSync(file, { commitments: [], version: 1 });

    expect(readSnapshotSync(file)).toEqual({
      kind: 'loaded',
      value: { commitments: [], version: 1 },
    });
    expect(fs.readdirSync(dir).filter((name) => name.includes('.tmp.'))).toEqual([]);
  });

  it('quarantines a corrupt snapshot instead of letting the next save overwrite it', () => {
    const dir = tempDir();
    const file = path.join(dir, 'superagent.json');
    fs.writeFileSync(file, '{"commitments":', 'utf-8');

    const loaded = readSnapshotSync(file);
    expect(loaded.kind).toBe('corrupt');
    expect(fs.existsSync(file)).toBe(false);

    const preserved = fs.readdirSync(dir).find((name) => name.includes('.corrupt-'));
    expect(preserved).toBeDefined();
    expect(fs.readFileSync(path.join(dir, preserved!), 'utf-8')).toBe('{"commitments":');

    // A fresh snapshot can be written, and the evidence stays beside it.
    writeSnapshotSync(file, { ok: true });
    expect(readSnapshotSync(file).kind).toBe('loaded');
    expect(fs.readdirSync(dir).some((name) => name.includes('.corrupt-'))).toBe(true);
  });

  it('treats a missing file as missing and an empty file as corrupt', () => {
    const dir = tempDir();
    expect(readSnapshotSync(path.join(dir, 'none.json')).kind).toBe('missing');

    const empty = path.join(dir, 'empty.json');
    fs.writeFileSync(empty, '', 'utf-8');
    expect(readSnapshotSync(empty).kind).toBe('corrupt');
  });
});
