import type { CredentialId, SearchProviderId } from './credentials';
import type { ProviderId } from './models';

export type KeyHealthStatus =
  | 'unverified'
  | 'healthy'
  | 'cooldown'
  | 'invalid'
  | 'expired'
  | 'revoked';

export type KdfAlgorithm = 'argon2id' | 'pbkdf2';
export type StorageMode = 'persistent' | 'session';
export type VaultStatus = 'uninitialized' | 'locked' | 'unlocked';

export interface EncryptedKeyRecord {
  /** A model provider or a web-search provider; both live in one vault. */
  providerId: CredentialId;
  iv: Uint8Array;
  ciphertext: Uint8Array;
  createdAt: number;
  storageMode: StorageMode;
  healthStatus: KeyHealthStatus;
  lastVerifiedAt: number | null;
  displayHint: string;
}

/** A model-provider key, as the chat runtime sees it. */
export interface ModelKeyRecord extends EncryptedKeyRecord {
  providerId: ProviderId;
}

/** A web-search provider key. Never valid as a model provider. */
export interface SearchKeyRecord extends EncryptedKeyRecord {
  providerId: SearchProviderId;
}

export interface VaultEnvelope {
  vaultVersion: number;
  kdfAlgorithm: KdfAlgorithm;
  kdfParams: Record<string, unknown>;
  salt: Uint8Array;
  verificationCiphertext: Uint8Array;
  verificationIV: Uint8Array;
  /**
   * Passwordless mode: a NON-EXTRACTABLE AES-256-GCM CryptoKey handle,
   * persisted via IndexedDB structured clone. The raw key material can
   * never be read back out by any script, so the vault contents cannot
   * be bulk-exported even if IndexedDB is readable.
   */
  autoKeyHandle?: CryptoKey;
  /**
   * @deprecated Legacy passwordless mode stored the raw JWK (extractable).
   * Migrated to `autoKeyHandle` on first load and then removed.
   */
  autoKey?: JsonWebKey;
}
