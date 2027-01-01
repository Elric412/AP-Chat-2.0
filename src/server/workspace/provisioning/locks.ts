/**
 * In-process queue + cross-process filesystem locks.
 *
 * A lock is a directory created with mkdir (atomic on local filesystems). The
 * owner file carries a random token, so a waiter that removes a stale lock can
 * never remove a newer owner's lock. Installation stages publish atomically,
 * so a lock only serializes redundant work; it is not the publication guard.
 */

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export class LockTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LockTimeoutError';
  }
}

export class LockCancelledError extends Error {
  constructor() {
    super('Provisioning lock wait was cancelled.');
    this.name = 'LockCancelledError';
  }
}

export interface LockOptions {
  readonly timeoutMs?: number;
  readonly staleMs?: number;
  readonly signal?: AbortSignal;
}

interface LockOwner {
  readonly pid: number;
  readonly token: string;
  readonly acquiredAt: number;
  readonly label: string;
}

const inProcessQueues = new Map<string, Promise<void>>();

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new LockCancelledError());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new LockCancelledError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function readOwner(lockDir: string): LockOwner | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(lockDir, 'owner.json'), 'utf-8')) as Partial<LockOwner>;
    if (typeof parsed.pid !== 'number' || typeof parsed.token !== 'string' || typeof parsed.acquiredAt !== 'number') return null;
    return { pid: parsed.pid, token: parsed.token, acquiredAt: parsed.acquiredAt, label: typeof parsed.label === 'string' ? parsed.label : '' };
  } catch {
    return null;
  }
}

function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function tryRemoveStale(lockDir: string, staleMs: number, now: number): boolean {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(lockDir);
  } catch {
    return false;
  }
  const owner = readOwner(lockDir);
  const age = owner ? now - owner.acquiredAt : now - stat.mtimeMs;
  const ownerDead = owner ? !processAlive(owner.pid) : age > staleMs;
  if (age <= staleMs && !ownerDead) return false;
  try {
    fs.rmSync(lockDir, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

function acquireFilesystemLock(lockDir: string, label: string, options: LockOptions): () => void {
  const timeoutMs = Math.max(100, options.timeoutMs ?? 30_000);
  const staleMs = Math.max(1_000, options.staleMs ?? 120_000);
  const startedAt = Date.now();
  fs.mkdirSync(path.dirname(lockDir), { recursive: true });
  const token = randomUUID();
  for (;;) {
    if (options.signal?.aborted) throw new LockCancelledError();
    try {
      fs.mkdirSync(lockDir);
      const owner: LockOwner = { pid: process.pid, token, acquiredAt: Date.now(), label };
      fs.writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify(owner), 'utf-8');
      return () => {
        try {
          const current = readOwner(lockDir);
          if (current?.token === token) fs.rmSync(lockDir, { recursive: true, force: true });
        } catch {
          // A missing lock is already released.
        }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (tryRemoveStale(lockDir, staleMs, Date.now())) continue;
      const elapsed = Date.now() - startedAt;
      if (elapsed >= timeoutMs) {
        throw new LockTimeoutError(`Timed out after ${timeoutMs}ms waiting for provisioning lock "${label}".`);
      }
      // Synchronous lock acquisition is intentional: this module is used from
      // filesystem install routines in short critical sections. The async
      // wrapper yields between attempts so concurrent callers make progress.
      throw new RetryLockError(lockDir, label, options, startedAt, timeoutMs, staleMs);
    }
  }
}

class RetryLockError extends Error {
  constructor(
    readonly lockDir: string,
    readonly label: string,
    readonly options: LockOptions,
    readonly startedAt: number,
    readonly timeoutMs: number,
    readonly staleMs: number,
  ) {
    super('retry');
    this.name = 'RetryLockError';
  }
}

async function acquireFilesystemLockAsync(lockDir: string, label: string, options: LockOptions): Promise<() => void> {
  const timeoutMs = Math.max(100, options.timeoutMs ?? 30_000);
  const staleMs = Math.max(1_000, options.staleMs ?? 120_000);
  const startedAt = Date.now();
  fs.mkdirSync(path.dirname(lockDir), { recursive: true });
  const token = randomUUID();
  for (;;) {
    if (options.signal?.aborted) throw new LockCancelledError();
    try {
      fs.mkdirSync(lockDir);
      const owner: LockOwner = { pid: process.pid, token, acquiredAt: Date.now(), label };
      fs.writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify(owner), 'utf-8');
      return () => {
        try {
          const current = readOwner(lockDir);
          if (current?.token === token) fs.rmSync(lockDir, { recursive: true, force: true });
        } catch {
          // A missing lock is already released.
        }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (tryRemoveStale(lockDir, staleMs, Date.now())) continue;
      if (Date.now() - startedAt >= timeoutMs) {
        throw new LockTimeoutError(`Timed out after ${timeoutMs}ms waiting for provisioning lock "${label}".`);
      }
      await sleep(40 + Math.floor(Math.random() * 60), options.signal);
    }
  }
}

/** Serialize work across callers in this process and across processes. */
export async function withEnvironmentLock<T>(
  lockDir: string,
  label: string,
  options: LockOptions,
  work: () => Promise<T> | T,
): Promise<T> {
  const canonical = path.resolve(lockDir);
  const previous = inProcessQueues.get(canonical) ?? Promise.resolve();
  let releaseQueue: () => void = () => undefined;
  const current = new Promise<void>((resolve) => { releaseQueue = resolve; });
  const tail = previous.catch(() => undefined).then(() => current);
  inProcessQueues.set(canonical, tail);
  try {
    await previous.catch(() => undefined);
    if (options.signal?.aborted) throw new LockCancelledError();
    const release = await acquireFilesystemLockAsync(canonical, label, options);
    try {
      return await work();
    } finally {
      release();
    }
  } finally {
    releaseQueue();
    if (inProcessQueues.get(canonical) === tail) {
      // Keep the map bounded; a later lock recreates the chain.
      void tail.finally(() => {
        if (inProcessQueues.get(canonical) === tail) inProcessQueues.delete(canonical);
      });
    }
  }
}

export { acquireFilesystemLock };
