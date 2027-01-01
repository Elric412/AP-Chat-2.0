import crypto from 'crypto';
import type { ProviderId } from '../../types/models';
import { durableStore } from '../storage/durable-store';

// Server-level master secret for encrypting server-side user credentials at rest.
// There is deliberately no fallback: a committed default would make every stored
// key decryptable by anyone with the store file.
function getServerSecret(): string | null {
  return process.env.SERVER_ENCRYPTION_SECRET?.trim() || null;
}

const CIPHERTEXT_VERSION = 'v2';

function deriveKey(secret: string, salt: Buffer): Buffer {
  return Buffer.from(crypto.hkdfSync('sha256', secret, salt, 'byok-chat-credential-key', 32));
}

export class ServerCredentialManager {
  /** Whether this process can persist credentials at rest. */
  public isConfigured(): boolean {
    return getServerSecret() !== null;
  }

  /**
   * Encrypt a key before saving to durable store.
   * Throws when no secret is configured instead of using a known default.
   */
  public encryptKey(plainKey: string): string {
    const serverSecret = getServerSecret();
    if (!serverSecret) {
      throw new Error('SERVER_ENCRYPTION_SECRET is not configured');
    }
    const salt = crypto.randomBytes(16);
    const key = deriveKey(serverSecret, salt);
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    let encrypted = cipher.update(plainKey, 'utf8', 'hex');
    encrypted += cipher.final('hex');
    const authTag = cipher.getAuthTag();
    return `${CIPHERTEXT_VERSION}:${salt.toString('hex')}:${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted}`;
  }

  /**
   * Decrypt a key from durable store.
   * Reads the current v2 format and the legacy unsalted format.
   */
  public decryptKey(ciphertext: string): string | null {
    const parts = ciphertext.split(':');
    const serverSecret = getServerSecret();
    try {
      if (parts[0] === CIPHERTEXT_VERSION) {
        if (parts.length !== 5 || !serverSecret) return null;
        const [, saltHex, ivHex, authTagHex, encryptedHex] = parts;
        return this.decryptWithKey(
          deriveKey(serverSecret, Buffer.from(saltHex, 'hex')),
          ivHex,
          authTagHex,
          encryptedHex,
        );
      }

      // Legacy: sha256(secret) or sha256(committed default), no per-record salt.
      if (parts.length !== 3) return null;
      const [ivHex, authTagHex, encryptedHex] = parts;
      const secrets = serverSecret ? [serverSecret] : [];
      for (const secret of secrets) {
        const decrypted = this.decryptWithKey(
          crypto.createHash('sha256').update(secret).digest(),
          ivHex,
          authTagHex,
          encryptedHex,
        );
        if (decrypted !== null) return decrypted;
      }
      return null;
    } catch (err) {
      console.error('[ServerCredentialManager] Decryption failed:', err);
      return null;
    }
  }

  private decryptWithKey(key: Buffer, ivHex: string, authTagHex: string, encryptedHex: string): string | null {
    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'));
      decipher.setAuthTag(Buffer.from(authTagHex, 'hex'));
      let decrypted = decipher.update(encryptedHex, 'hex', 'utf8');
      decrypted += decipher.final('utf8');
      return decrypted;
    } catch {
      return null;
    }
  }

  /**
   * Save a user's API key for a provider.
   * Returns false (and stores nothing) when no encryption secret is configured,
   * so a misconfigured deployment never writes keys under a known key.
   */
  public setKey(userId: string, providerId: ProviderId, plainKey: string): boolean {
    if (!plainKey) return false;
    if (!getServerSecret()) {
      console.error(
        '[ServerCredentialManager] SERVER_ENCRYPTION_SECRET is not set — refusing to persist provider credentials. Set it to store keys at rest.',
      );
      return false;
    }
    const encrypted = this.encryptKey(plainKey);
    durableStore.putUserCredentials(userId, providerId, encrypted);
    return true;
  }

  /**
   * Delete a user's API key for a provider.
   */
  public deleteKey(userId: string, providerId: ProviderId): void {
    durableStore.deleteUserCredentials(userId, providerId);
  }

  /**
   * Inspect the encryption format of a stored ciphertext without exposing it.
   */
  public inspectCredentialFormat(ciphertext: string): 'v2' | 'legacy-configured' | 'legacy-fallback' | 'unknown' {
    const parts = ciphertext.split(':');
    if (parts[0] === CIPHERTEXT_VERSION && parts.length === 5) {
      return this.decryptKey(ciphertext) !== null ? 'v2' : 'unknown';
    }
    if (parts.length === 3) {
      const serverSecret = getServerSecret();
      const [ivHex, authTagHex, encryptedHex] = parts;
      if (serverSecret) {
        const configured = this.decryptWithKey(
          crypto.createHash('sha256').update(serverSecret).digest(),
          ivHex,
          authTagHex,
          encryptedHex,
        );
        if (configured !== null) return 'legacy-configured';
      }
      const fallbackPlain = this.transitionalDecryptWithSecret(
        'byok-chat-durable-server-master-secret-key-32b',
        ivHex,
        authTagHex,
        encryptedHex,
      );
      if (fallbackPlain !== null) return 'legacy-fallback';
      return 'unknown';
    }
    return 'unknown';
  }

  /**
   * Transitional compatibility: decrypt a legacy record using a specific secret.
   * Used only by the migration path, never by normal runtime resolution.
   */
  private transitionalDecryptWithSecret(
    secret: string,
    ivHex: string,
    authTagHex: string,
    encryptedHex: string,
  ): string | null {
    try {
      return this.decryptWithKey(
        crypto.createHash('sha256').update(secret).digest(),
        ivHex,
        authTagHex,
        encryptedHex,
      );
    } catch {
      return null;
    }
  }

  public migrateCredentials(options: { dryRun?: boolean; apply?: boolean } = {}): {
    examined: number;
    migrated: number;
    alreadyV2: number;
    requiresReentry: number;
    requiresRotation: number;
    failed: number;
    failuresByCategory: Record<string, number>;
    dryRun: boolean;
  } {
    const dryRun = options.apply === true ? false : options.dryRun !== false;
    const report = {
      examined: 0,
      migrated: 0,
      alreadyV2: 0,
      requiresReentry: 0,
      requiresRotation: 0,
      failed: 0,
      failuresByCategory: {} as Record<string, number>,
      dryRun,
    };
    const fail = (category: string) => {
      report.failed += 1;
      report.failuresByCategory[category] = (report.failuresByCategory[category] ?? 0) + 1;
    };

    const secret = getServerSecret();
    const records = durableStore.listUserCredentials();
    for (const record of records) {
      report.examined += 1;
      const format = this.inspectCredentialFormat(record.ciphertext);
      if (format === 'v2') {
        report.alreadyV2 += 1;
        continue;
      }
      if (format === 'unknown') {
        report.requiresReentry += 1;
        continue;
      }
      if (!secret) {
        fail('missing_secret');
        continue;
      }
      const parts = record.ciphertext.split(':');
      const [ivHex, authTagHex, encryptedHex] = parts;
      const legacySecret =
        format === 'legacy-fallback'
          ? 'byok-chat-durable-server-master-secret-key-32b'
          : secret;
      const key = crypto.createHash('sha256').update(legacySecret).digest();
      const plain = this.decryptWithKey(key, ivHex, authTagHex, encryptedHex);
      if (!plain) {
        fail('undecryptable');
        continue;
      }
      if (!dryRun) {
        try {
          const encrypted = this.encryptKey(plain);
          durableStore.putUserCredentials(record.userId, record.providerId, encrypted);
        } catch {
          fail('persistence_error');
          continue;
        }
      }
      report.migrated += 1;
      if (format === 'legacy-fallback') {
        report.requiresRotation += 1;
      }
    }
    return report;
  }

  /**
   * Resolve an API key for a run execution
   * Priority:
   * 1. Run execution credentials in payload (if provided)
   * 2. User's saved credentials in durable store
   * 3. Environment variables (e.g. GEMINI_API_KEY, OPENAI_API_KEY, etc.)
   *
   * Pass `allowEnvFallback: false` for runs that must spend only the caller's
   * key (e.g. server-side Agent Swarm), so the operator's env key is never used.
   */
  public resolveApiKey(
    providerId: ProviderId,
    userId?: string,
    runCredentials?: Record<string, string>,
    directApiKey?: string,
    options?: { allowEnvFallback?: boolean },
  ): string | null {
    // 1. Direct explicit API key in run config
    if (directApiKey && typeof directApiKey === 'string' && directApiKey.trim()) {
      return directApiKey.trim();
    }

    // 2. Direct run credential override
    if (runCredentials) {
      if (runCredentials[providerId] && runCredentials[providerId].trim()) {
        return runCredentials[providerId].trim();
      }
      for (const [k, v] of Object.entries(runCredentials)) {
        if (k.toLowerCase() === providerId.toLowerCase() && v && v.trim()) {
          return v.trim();
        }
        // A generic `apiKey` entry used to satisfy *any* provider, in object
        // iteration order, so a key could be sent to the wrong vendor. A
        // provider must be named; `config.apiKey` is the unambiguous override.
      }
    }

    // 3. User stored credential
    if (userId) {
      const creds = durableStore.getUserCredentials(userId);
      if (creds[providerId]) {
        const decrypted = this.decryptKey(creds[providerId]);
        if (decrypted) return decrypted.trim();
      }
    }

    // 4. Server environment defaults / Free tier
    if (providerId === 'ollama') {
      return '';
    }
    if (options?.allowEnvFallback === false) {
      return null;
    }
    // Operator env keys are a deployment policy, not a silent default: each
    // provider needs its own explicit opt-in so a run cannot quietly spend
    // the operator's key. ALLOW_SHARED_KEY (all providers) also works.
    const envKeyVar: Partial<Record<ProviderId, string>> = {
      google: 'GEMINI_API_KEY', openai: 'OPENAI_API_KEY', anthropic: 'ANTHROPIC_API_KEY',
      groq: 'GROQ_API_KEY', mistral: 'MISTRAL_API_KEY', together: 'TOGETHER_API_KEY',
      openrouter: 'OPENROUTER_API_KEY', cohere: 'COHERE_API_KEY', kimi: 'KIMI_API_KEY',
      opencode: 'OPENCODE_API_KEY',
    };
    const varName = envKeyVar[providerId];
    if (varName) {
      const providerOptIn = `ALLOW_SHARED_${providerId.toUpperCase()}_KEY`;
      const legacyGoogle = providerId === 'google' && process.env.ALLOW_SHARED_GEMINI_KEY === 'true';
      if (process.env.ALLOW_SHARED_KEY === 'true' || process.env[providerOptIn] === 'true' || legacyGoogle) {
        return process.env[varName] || null;
      }
      return null;
    }

    return null;
  }
}

export const serverCredentials = new ServerCredentialManager();
