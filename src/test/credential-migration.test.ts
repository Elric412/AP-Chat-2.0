// @vitest-environment node
import { describe, it, expect, beforeEach, vi } from 'vitest';
import crypto from 'crypto';

const harness = vi.hoisted(() => {
  const records: Array<{ userId: string; providerId: string; ciphertext: string }> = [];
  const store = {
    putUserCredentials: (userId: string, providerId: string, encrypted: string) => {
      const existing = records.find((r) => r.userId === userId && r.providerId === providerId);
      if (existing) existing.ciphertext = encrypted;
      else records.push({ userId, providerId, ciphertext: encrypted });
    },
    getUserCredentials: (userId: string) => {
      const out: Record<string, string> = {};
      for (const record of records) {
        if (record.userId === userId) out[record.providerId] = record.ciphertext;
      }
      return out;
    },
    listUserCredentials: () => records.map((r) => ({ ...r })),
    getPalimpsestState: () => undefined,
    putPalimpsestState: () => undefined,
  };
  return { records, store };
});

vi.mock('../server/storage/durable-store', () => ({
  durableStore: harness.store,
  DurableStore: class {},
}));

describe('credential migration', () => {
  beforeEach(() => {
    harness.records.length = 0;
    process.env.SERVER_ENCRYPTION_SECRET = 'test-secret';
  });

  it('dry-runs without changing records and reports aggregates', async () => {
    vi.resetModules();
    const { ServerCredentialManager } = await import('../server/security/credentials');
    const manager = new ServerCredentialManager();

    const legacyKey = crypto.createHash('sha256').update('test-secret').digest();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', legacyKey, iv);
    let encrypted = cipher.update('legacy-key', 'utf8', 'hex');
    encrypted += cipher.final('hex');
    const legacyConfigured = `${iv.toString('hex')}:${cipher.getAuthTag().toString('hex')}:${encrypted}`;

    const fallbackKey = crypto.createHash('sha256').update('byok-chat-durable-server-master-secret-key-32b').digest();
    const iv2 = crypto.randomBytes(12);
    const cipher2 = crypto.createCipheriv('aes-256-gcm', fallbackKey, iv2);
    let encrypted2 = cipher2.update('fallback-key', 'utf8', 'hex');
    encrypted2 += cipher2.final('hex');
    const legacyFallback = `${iv2.toString('hex')}:${cipher2.getAuthTag().toString('hex')}:${encrypted2}`;

    harness.records.push({ userId: 'u1', providerId: 'google', ciphertext: legacyConfigured });
    harness.records.push({ userId: 'u2', providerId: 'openai', ciphertext: legacyFallback });
    harness.records.push({ userId: 'u3', providerId: 'anthropic', ciphertext: manager.encryptKey('v2-key') });
    harness.records.push({ userId: 'u4', providerId: 'cohere', ciphertext: 'not-a-ciphertext' });

    const report = manager.migrateCredentials({ dryRun: true });

    expect(report.examined).toBe(4);
    expect(report.migrated).toBe(2);
    expect(report.alreadyV2).toBe(1);
    expect(report.requiresReentry).toBe(1);
    expect(report.requiresRotation).toBe(1);
    expect(report.failed).toBe(0);
    expect(report.dryRun).toBe(true);

    // Dry run must not rewrite records.
    expect(harness.records[0].ciphertext).toBe(legacyConfigured);
    expect(harness.records[1].ciphertext).toBe(legacyFallback);
  });

  it('applies migration and preserves unmigratable records', async () => {
    vi.resetModules();
    const { ServerCredentialManager } = await import('../server/security/credentials');
    const manager = new ServerCredentialManager();

    const fallbackKey = crypto.createHash('sha256').update('byok-chat-durable-server-master-secret-key-32b').digest();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', fallbackKey, iv);
    let encrypted = cipher.update('fallback-key', 'utf8', 'hex');
    encrypted += cipher.final('hex');
    const legacyFallback = `${iv.toString('hex')}:${cipher.getAuthTag().toString('hex')}:${encrypted}`;

    harness.records.push({ userId: 'u1', providerId: 'google', ciphertext: legacyFallback });
    harness.records.push({ userId: 'u2', providerId: 'openai', ciphertext: 'not-a-ciphertext' });

    const report = manager.migrateCredentials({ apply: true });

    expect(report.dryRun).toBe(false);
    expect(report.migrated).toBe(1);
    expect(report.requiresReentry).toBe(1);
    expect(report.requiresRotation).toBe(1);
    expect(manager.decryptKey(harness.records[0].ciphertext)).toBe('fallback-key');
    expect(harness.records[1].ciphertext).toBe('not-a-ciphertext');
  });
});
