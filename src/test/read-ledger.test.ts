import { describe, expect, it } from 'vitest';
import { ReadLedger, dedupKeyFor } from '../tools/read-ledger';

const conversation = 'conv-ledger';

function observation(overrides: Partial<Parameters<ReadLedger['record']>[1]> = {}) {
  return {
    path: 'src/app.ts',
    revision: 'r1',
    startLine: 1,
    endLine: 10,
    totalLines: 10,
    bytes: 100,
    lineTruncated: false,
    complete: true,
    mode: 'exact' as const,
    at: 1,
    ...overrides,
  };
}

describe('read ledger — mutation safety', () => {
  it('allows a full write after a complete read at the current revision', () => {
    const ledger = new ReadLedger();
    ledger.record(conversation, observation());
    expect(ledger.checkMutation({
      conversationId: conversation,
      path: 'src/app.ts',
      currentRevision: 'r1',
      fileExists: true,
      existingIsEmpty: false,
      mode: 'write',
    }).ok).toBe(true);
  });

  it('refuses a blind overwrite of a file that was never read', () => {
    const ledger = new ReadLedger();
    const decision = ledger.checkMutation({
      conversationId: conversation,
      path: 'src/app.ts',
      currentRevision: 'r1',
      fileExists: true,
      existingIsEmpty: false,
      mode: 'write',
    });
    expect(decision.ok).toBe(false);
    if (!decision.ok) {
      expect(decision.code).toBe('unobserved_file');
      expect(decision.message).toContain('read_file');
      expect(decision.message).toContain('"overwrite":true');
    }
  });

  it('refuses overwriting unseen portions after a partial read, and names the window', () => {
    const ledger = new ReadLedger();
    ledger.record(conversation, observation({ endLine: 3, totalLines: 40, complete: false }));
    const decision = ledger.checkMutation({
      conversationId: conversation,
      path: 'src/app.ts',
      currentRevision: 'r1',
      fileExists: true,
      existingIsEmpty: false,
      mode: 'write',
    });
    expect(decision.ok).toBe(false);
    if (!decision.ok) {
      expect(decision.code).toBe('partial_observation');
      expect(decision.message).toContain('lines 1-3 of 40');
    }
  });

  it('does not deadlock a clipped but complete view of the raw bytes', () => {
    const ledger = new ReadLedger();
    // A clipped line is flagged; a complete raw observation later still wins.
    ledger.record(conversation, observation({ startLine: 1, endLine: 2, totalLines: 10, complete: false, lineTruncated: true }));
    ledger.record(conversation, observation({ complete: true }));
    expect(ledger.checkMutation({
      conversationId: conversation,
      path: 'src/app.ts',
      currentRevision: 'r1',
      fileExists: true,
      existingIsEmpty: false,
      mode: 'write',
    }).ok).toBe(true);
  });

  it('refuses a stale expected revision instead of overwriting newer bytes', () => {
    const ledger = new ReadLedger();
    ledger.record(conversation, observation({ revision: 'r1' }));
    const decision = ledger.checkMutation({
      conversationId: conversation,
      path: 'src/app.ts',
      currentRevision: 'r2',
      fileExists: true,
      existingIsEmpty: false,
      mode: 'write',
      expectedRevision: 'r1',
    });
    expect(decision.ok).toBe(false);
    if (!decision.ok) {
      expect(decision.code).toBe('stale_revision');
      expect(decision.message).toContain('r2');
    }
  });

  it('lets an explicit overwrite of an existing file through, and new files always', () => {
    const ledger = new ReadLedger();
    expect(ledger.checkMutation({
      conversationId: conversation,
      path: 'new.txt',
      currentRevision: 'r0',
      fileExists: false,
      existingIsEmpty: true,
      mode: 'write',
    }).ok).toBe(true);
    expect(ledger.checkMutation({
      conversationId: conversation,
      path: 'src/app.ts',
      currentRevision: 'r1',
      fileExists: true,
      existingIsEmpty: false,
      mode: 'write',
      overwrite: true,
    }).ok).toBe(true);
  });

  it('allows creating a new file with sentinel expected_revision values and refuses deleted files with real revisions', () => {
    const ledger = new ReadLedger();
    for (const sentinel of ['0', 'none', 'absent', 'new']) {
      expect(ledger.checkMutation({
        conversationId: conversation,
        path: 'index.html',
        currentRevision: '',
        fileExists: false,
        existingIsEmpty: true,
        mode: 'write',
        expectedRevision: sentinel,
      }).ok).toBe(true);
    }

    const deleted = ledger.checkMutation({
      conversationId: conversation,
      path: 'index.html',
      currentRevision: '',
      fileExists: false,
      existingIsEmpty: true,
      mode: 'write',
      expectedRevision: '42:abc123',
    });
    expect(deleted.ok).toBe(false);
    if (!deleted.ok) {
      expect(deleted.code).toBe('stale_revision');
      expect(deleted.message).toContain('does not exist');
      expect(deleted.message).not.toContain('0:ztntfp');
      expect(deleted.message).not.toContain('read_file');
    }

    const nonToken = ledger.checkMutation({
      conversationId: conversation,
      path: 'empty.html',
      currentRevision: '0:ztntfp',
      fileExists: true,
      existingIsEmpty: true,
      mode: 'write',
      expectedRevision: '0',
    });
    expect(nonToken.ok).toBe(false);
    if (!nonToken.ok) {
      expect(nonToken.code).toBe('stale_revision');
      expect(nonToken.message).toContain('0:ztntfp');
      expect(nonToken.message).toContain('not a version number');
    }
  });

  it('an edit is never blocked for an unread file, but a stale revision still conflicts', () => {
    const ledger = new ReadLedger();
    const unread = ledger.checkMutation({
      conversationId: conversation,
      path: 'src/app.ts',
      currentRevision: 'r1',
      fileExists: true,
      existingIsEmpty: false,
      mode: 'edit',
    });
    expect(unread.ok).toBe(true);
    const stale = ledger.checkMutation({
      conversationId: conversation,
      path: 'src/app.ts',
      currentRevision: 'r2',
      fileExists: true,
      existingIsEmpty: false,
      mode: 'edit',
      expectedRevision: 'r1',
    });
    expect(stale.ok).toBe(false);
  });

  it('a write invalidates earlier observations', () => {
    const ledger = new ReadLedger();
    ledger.record(conversation, observation());
    ledger.invalidate(conversation, 'src/app.ts');
    expect(ledger.observations(conversation, 'src/app.ts')).toEqual([]);
  });

  it('deduplicates once, then serves content again so a retry cannot loop', () => {
    const ledger = new ReadLedger();
    const key = dedupKeyFor({ conversationId: conversation, path: 'a.ts', revision: 'r1', startLine: 1, endLine: 5, mode: 'exact' });
    expect(ledger.claimDedup(key)).toBe(false);
    expect(ledger.claimDedup(key)).toBe(true);
    expect(ledger.claimDedup(key)).toBe(false);
    // A different window is not a duplicate.
    const other = dedupKeyFor({ conversationId: conversation, path: 'a.ts', revision: 'r1', startLine: 2, endLine: 6, mode: 'exact' });
    expect(ledger.claimDedup(other)).toBe(false);
  });

  it('after compaction no dedup stub is served', () => {
    const ledger = new ReadLedger();
    const key = dedupKeyFor({ conversationId: conversation, path: 'a.ts', revision: 'r1', startLine: 1, endLine: 5, mode: 'exact' });
    expect(ledger.claimDedup(key)).toBe(false);
    ledger.markContextCompacted();
    expect(ledger.claimDedup(key)).toBe(false);
  });
});
