/**
 * Vault Manager
 * 
 * Manages the full key lifecycle: setup, unlock, lock, add/remove keys.
 * The master key is held in a closure-scoped variable — never stored in
 * any state management, localStorage, or serializable object.
 */

import {
  deriveKey,
  generateSalt,
  encrypt,
  decrypt,
  createVerificationToken,
  verifyPassword,
  createDisplayHint,
} from './crypto';
import type { CredentialId } from '../types/credentials';
import type { VaultEnvelope, EncryptedKeyRecord, VaultStatus, KeyHealthStatus } from '../types/vault';
import { getDB } from '../db/connection';
import { validatePasswordPolicy } from '../lib/password-policy';
import { validateApiKeyInput } from '../lib/api-key-validation';

/** Closure-scoped master key — NEVER exposed outside this module */
let masterKey: CryptoKey | null = null;

/** Auto-lock timer handle */
let autoLockTimer: ReturnType<typeof setTimeout> | null = null;

/** Default idle timeout: 15 minutes */
const DEFAULT_IDLE_TIMEOUT_MS = 15 * 60 * 1000;

/** Brute-force protection */
let failedAttempts = 0;
const BASE_DELAY_MS = 1000;
const MAX_DELAY_MS = 30_000;
const MAX_FAILED_ATTEMPTS = 10;
const LOCKOUT_WINDOW_MS = 30 * 60 * 1000;
let lockoutUntil: number | null = null;

/** Reset auto-lock timer */
function resetAutoLockTimer(onLock: () => void): void {
  if (autoLockTimer !== null) {
    clearTimeout(autoLockTimer);
  }
  autoLockTimer = setTimeout(() => {
    lock();
    onLock();
  }, DEFAULT_IDLE_TIMEOUT_MS);
}

/** Get the current vault status */
export async function getVaultStatus(): Promise<VaultStatus> {
  if (masterKey !== null) return 'unlocked';
  const db = await getDB();
  const envelope = await db.get('vault_envelope', 'primary');
  if (!envelope) return 'uninitialized';
  return 'locked';
}

/**
 * Passwordless auto-setup — generates a random AES-256 master key and
 * stores it directly in the envelope. No password required. The key
 * persists in IndexedDB so subsequent sessions auto-unlock silently.
 */
export async function setupVaultAuto(): Promise<void> {
  const key = await crypto.subtle.generateKey(
    { name: 'AES-GCM', length: 256 },
    false, // NON-extractable — the raw key material can never be exported
    ['encrypt', 'decrypt']
  );
  const salt = generateSalt();
  const { ciphertext, iv } = await createVerificationToken(key);

  const envelope: VaultEnvelope = {
    vaultVersion: 1,
    kdfAlgorithm: 'pbkdf2',
    kdfParams: { mode: 'passwordless' },
    salt,
    verificationCiphertext: ciphertext,
    verificationIV: iv,
    autoKeyHandle: key,
  };

  const db = await getDB();
  await db.put('vault_envelope', envelope, 'primary');
  masterKey = key;
}

/** Silent auto-unlock for passwordless vaults. Returns true if unlocked. */
export async function tryAutoUnlock(): Promise<boolean> {
  if (masterKey !== null) return true;
  const db = await getDB();
  const envelope = await db.get('vault_envelope', 'primary');
  if (!envelope) return false;

  if (envelope.autoKeyHandle) {
    masterKey = envelope.autoKeyHandle;
    return true;
  }

  // Legacy passwordless vaults persisted an extractable JWK next to the
  // ciphertext. Re-key onto a non-extractable handle and drop the JWK.
  if (envelope.autoKey) {
    try {
      const legacyKey = await crypto.subtle.importKey(
        'jwk',
        envelope.autoKey,
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt', 'decrypt'],
      );
      await migrateToNonExtractableKey(legacyKey);
      return masterKey !== null;
    } catch {
      return false;
    }
  }

  return false;
}

/** Re-encrypt every stored key under a fresh non-extractable master key. */
async function migrateToNonExtractableKey(legacyKey: CryptoKey): Promise<void> {
  const db = await getDB();
  const envelope = await db.get('vault_envelope', 'primary');
  if (!envelope) return;

  const newKey = await crypto.subtle.generateKey(
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );

  const records = await db.getAll('encrypted_keys');
  const reEncrypted: EncryptedKeyRecord[] = [];
  for (const record of records) {
    try {
      const plaintext = await decrypt(legacyKey, record.ciphertext, record.iv);
      const { ciphertext, iv } = await encrypt(newKey, plaintext);
      reEncrypted.push({ ...record, ciphertext, iv });
    } catch {
      // Unreadable under the legacy key — drop rather than keep a broken record.
    }
  }

  const { ciphertext: verifyCt, iv: verifyIv } = await createVerificationToken(newKey);
  const nextEnvelope: VaultEnvelope = {
    ...envelope,
    verificationCiphertext: verifyCt,
    verificationIV: verifyIv,
    autoKeyHandle: newKey,
  };
  delete nextEnvelope.autoKey;

  const tx = db.transaction(['vault_envelope', 'encrypted_keys'], 'readwrite');
  await tx.objectStore('vault_envelope').put(nextEnvelope, 'primary');
  const keysStore = tx.objectStore('encrypted_keys');
  await keysStore.clear();
  for (const record of reEncrypted) await keysStore.put(record);
  await tx.done;

  masterKey = newKey;
}

/** Initialize the vault with a new master password (first-time setup) */
export async function setupVault(password: string): Promise<void> {
  const policy = validatePasswordPolicy(password);
  if (!policy.valid) {
    throw new Error(policy.errors[0] ?? 'Master password does not meet security requirements');
  }
  const salt = generateSalt();
  const key = await deriveKey(password, salt);
  const { ciphertext, iv } = await createVerificationToken(key);

  const envelope: VaultEnvelope = {
    vaultVersion: 1,
    kdfAlgorithm: 'pbkdf2',
    kdfParams: { iterations: 600_000, hash: 'SHA-256' },
    salt,
    verificationCiphertext: ciphertext,
    verificationIV: iv,
  };

  const db = await getDB();
  await db.put('vault_envelope', envelope, 'primary');

  masterKey = key;
}

/** Unlock the vault with the master password */
export async function unlockVault(password: string): Promise<boolean> {
  if (lockoutUntil && Date.now() < lockoutUntil) {
    return false;
  }

  // Brute-force protection: exponential backoff on failed attempts
  if (failedAttempts > 0) {
    const delay = Math.min(BASE_DELAY_MS * 2 ** (failedAttempts - 1), MAX_DELAY_MS);
    await new Promise((r) => setTimeout(r, delay));
  }

  const db = await getDB();
  const envelope = await db.get('vault_envelope', 'primary');

  if (!envelope) {
    throw new Error('Vault not initialized. Call setupVault first.');
  }

  const key = await deriveKey(password, envelope.salt);
  const isValid = await verifyPassword(key, envelope.verificationCiphertext, envelope.verificationIV);

  if (!isValid) {
    failedAttempts++;
    if (failedAttempts >= MAX_FAILED_ATTEMPTS) {
      lockoutUntil = Date.now() + LOCKOUT_WINDOW_MS;
      failedAttempts = 0;
    }
    return false;
  }

  failedAttempts = 0;
  lockoutUntil = null;
  masterKey = key;
  return true;
}

/** Lock the vault — clear the master key from memory */
export function lock(): void {
  masterKey = null;
  if (autoLockTimer !== null) {
    clearTimeout(autoLockTimer);
    autoLockTimer = null;
  }
}

/** Check if the vault is currently unlocked */
export function isUnlocked(): boolean {
  return masterKey !== null;
}

/** Add or update an encrypted API key for a provider */
export async function addKey(
  providerId: CredentialId,
  rawKey: string,
  onLock: () => void
): Promise<EncryptedKeyRecord> {
  if (!masterKey) {
    // Self-heal only for envelopes this device can open by itself. A password
    // vault must be unlocked explicitly — never replaced — before adding a key.
    await tryAutoUnlock();
  }
  if (!masterKey) throw new Error('Vault is locked. Unlock it before adding a key.');

  const validation = validateApiKeyInput(rawKey, providerId);
  if (!validation.valid) {
    throw new Error(validation.error ?? 'Invalid API key');
  }

  const displayHint = createDisplayHint(validation.sanitizedKey);
  const { ciphertext, iv } = await encrypt(masterKey, validation.sanitizedKey);

  const record: EncryptedKeyRecord = {
    providerId,
    iv,
    ciphertext,
    createdAt: Date.now(),
    storageMode: 'persistent',
    healthStatus: 'unverified',
    lastVerifiedAt: null,
    displayHint,
  };

  const db = await getDB();
  await db.put('encrypted_keys', record);

  resetAutoLockTimer(onLock);

  return record;
}

/** Decrypt and return a key for runtime use (e.g., making an API call) */
export async function getDecryptedKey(providerId: CredentialId): Promise<string | null> {
  if (!masterKey) {
    await tryAutoUnlock();
  }
  if (!masterKey) return null;

  const db = await getDB();
  const record = await db.get('encrypted_keys', providerId);

  if (!record) return null;

  return decrypt(masterKey, record.ciphertext, record.iv);
}

/** Remove a key from the vault */
export async function removeKey(providerId: CredentialId): Promise<void> {
  const db = await getDB();
  await db.delete('encrypted_keys', providerId);
}

/** Get all stored key records (encrypted — no plaintext) */
export async function getAllKeyRecords(): Promise<EncryptedKeyRecord[]> {
  const db = await getDB();
  return db.getAll('encrypted_keys');
}

/** Update the health status of a key */
export async function updateKeyHealth(
  providerId: CredentialId,
  healthStatus: KeyHealthStatus
): Promise<void> {
  const db = await getDB();
  const record = await db.get('encrypted_keys', providerId);
  if (!record) return;

  record.healthStatus = healthStatus;
  record.lastVerifiedAt = Date.now();
  await db.put('encrypted_keys', record);
}

/** Change the master password — re-encrypts all keys atomically */
export async function changeMasterPassword(
  currentPassword: string,
  newPassword: string
): Promise<boolean> {
  const db = await getDB();
  const envelope = await db.get('vault_envelope', 'primary');
  if (!envelope) return false;

  // Verify current password
  const currentKey = await deriveKey(currentPassword, envelope.salt);
  const isValid = await verifyPassword(currentKey, envelope.verificationCiphertext, envelope.verificationIV);
  if (!isValid) return false;

  const policy = validatePasswordPolicy(newPassword);
  if (!policy.valid) return false;

  // Derive new key
  const newSalt = generateSalt();
  const newKey = await deriveKey(newPassword, newSalt);
  const { ciphertext: verifyCt, iv: verifyIv } = await createVerificationToken(newKey);

  // Re-encrypt all keys
  const allRecords = await db.getAll('encrypted_keys');
  const reEncryptedRecords: EncryptedKeyRecord[] = [];

  for (const record of allRecords) {
    const plaintext = await decrypt(currentKey, record.ciphertext, record.iv);
    const { ciphertext, iv } = await encrypt(newKey, plaintext);
    reEncryptedRecords.push({ ...record, ciphertext, iv });
  }

  // Write atomically
  const tx = db.transaction(['vault_envelope', 'encrypted_keys'], 'readwrite');
  const envelopeStore = tx.objectStore('vault_envelope');
  const keysStore = tx.objectStore('encrypted_keys');

  const newEnvelope: VaultEnvelope = {
    ...envelope,
    salt: newSalt,
    verificationCiphertext: verifyCt,
    verificationIV: verifyIv,
  };
  // Switching to password protection removes any auto-unlock material.
  delete newEnvelope.autoKeyHandle;
  delete newEnvelope.autoKey;

  await envelopeStore.put(newEnvelope, 'primary');

  for (const record of reEncryptedRecords) {
    await keysStore.put(record);
  }

  await tx.done;

  masterKey = newKey;
  return true;
}
