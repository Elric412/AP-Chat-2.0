/**
 * Deployment-aware persistence selection.
 *
 *   shared database configured   → postgres backend (multi-instance safe)
 *   local development            → file backend in the data directory
 *   serverless with no database  → configuration error, unless ephemeral
 *                                  storage was explicitly opted into for a
 *                                  throwaway environment
 *
 * A temporary filesystem is never silently adopted as authoritative storage.
 * Diagnostics report the backend and its real guarantees without credentials.
 */

import os from 'node:os';
import path from 'node:path';
import { LocalFilePersistenceStore } from './local-backend';
import { PostgresPersistenceStore } from './postgres-backend';
import { PersistenceConfigurationError, type PersistenceStore } from './types';

export * from './types';

export interface PersistenceConfig {
  readonly backend: 'local_file' | 'postgres';
  /** Storage location with the request of the runtime; true means data is lost on recycle. */
  readonly ephemeral: boolean;
  readonly source: 'DATABASE_URL' | 'POSTGRES_URL' | 'PERSISTENCE_BACKEND' | 'default_local' | 'explicit_data_dir' | 'ephemeral_opt_in';
  readonly dataDir: string | null;
}

interface ResolvedPersistenceConfig extends PersistenceConfig {
  /** Never include in diagnostics or logs. */
  readonly databaseUrl: string | null;
}

export interface PersistenceDiagnostic {
  readonly ok: boolean;
  readonly backend: PersistenceConfig['backend'] | null;
  readonly source: PersistenceConfig['source'] | null;
  readonly durable: boolean;
  readonly crossInstance: boolean;
  readonly transactional: boolean;
  readonly ephemeral: boolean;
  readonly warnings: readonly string[];
  readonly error?: string;
}

function isServerlessEnv(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env.VERCEL || env.VERCEL_ENV || env.AWS_LAMBDA_FUNCTION_NAME || env.NOW_REGION);
}

function resolve(env: NodeJS.ProcessEnv): ResolvedPersistenceConfig {
  const databaseUrl = env.DATABASE_URL?.trim() || env.POSTGRES_URL?.trim() || null;
  const databaseSource = env.DATABASE_URL?.trim() ? 'DATABASE_URL' : 'POSTGRES_URL';
  const requested = env.PERSISTENCE_BACKEND?.trim().toLowerCase();
  if (requested && requested !== 'postgres' && requested !== 'local') {
    throw new PersistenceConfigurationError(
      `PERSISTENCE_BACKEND="${requested}" is not supported. Use "postgres" or "local".`,
    );
  }
  if (requested === 'postgres' || (requested !== 'local' && databaseUrl)) {
    if (!databaseUrl) {
      throw new PersistenceConfigurationError(
        'PERSISTENCE_BACKEND=postgres requires DATABASE_URL (or POSTGRES_URL) to point to a PostgreSQL database.',
      );
    }
    return {
      backend: 'postgres',
      ephemeral: false,
      source: requested === 'postgres' && !env.DATABASE_URL?.trim() && !env.POSTGRES_URL?.trim()
        ? 'PERSISTENCE_BACKEND'
        : databaseSource,
      dataDir: null,
      databaseUrl,
    };
  }
  if (requested === 'local' && isServerlessEnv(env) && env.ALLOW_EPHEMERAL_STORAGE !== '1' && !env.DATA_DIR?.trim()) {
    // A serverless function explicitly asking for local storage still needs a
    // real path or an ephemeral acknowledgement; do not pretend /tmp is durable.
    throw new PersistenceConfigurationError(
      'Local file persistence in a serverless deployment is ephemeral. Configure DATABASE_URL (or POSTGRES_URL) for shared storage, or set DATA_DIR plus ALLOW_EPHEMERAL_STORAGE=1 to acknowledge that state is lost when the instance is recycled.',
    );
  }
  if (isServerlessEnv(env)) {
    const explicitDir = env.DATA_DIR?.trim() || null;
    if (explicitDir) {
      // An explicitly configured directory is honored, but a temporary path is
      // reported as ephemeral instead of being presented as durable storage.
      const ephemeral = isTemporaryPath(explicitDir);
      return { backend: 'local_file', ephemeral, source: 'explicit_data_dir', dataDir: explicitDir, databaseUrl: null };
    }
    if (env.ALLOW_EPHEMERAL_STORAGE === '1') {
      return { backend: 'local_file', ephemeral: true, source: 'ephemeral_opt_in', dataDir: '/tmp/byok-data', databaseUrl: null };
    }
    throw new PersistenceConfigurationError(
      'This serverless deployment has no shared persistence configured. Authoritative AP-Chat state cannot be stored in a temporary filesystem. Set DATABASE_URL (or POSTGRES_URL) to a PostgreSQL database, or set ALLOW_EPHEMERAL_STORAGE=1 only for a throwaway environment where every instance starts empty.',
    );
  }
  const dir = env.DATA_DIR?.trim() || path.join(process.cwd(), 'data');
  return { backend: 'local_file', ephemeral: false, source: 'default_local', dataDir: dir, databaseUrl: null };
}

function isTemporaryPath(value: string): boolean {
  const resolved = path.resolve(value);
  return resolved === '/tmp'
    || resolved.startsWith('/tmp/')
    || resolved.startsWith(os.tmpdir());
}

/** Throws a PersistenceConfigurationError when the deployment cannot store authoritative state. */
export function assertPersistenceConfiguration(env: NodeJS.ProcessEnv = process.env): PersistenceConfig {
  const { databaseUrl: _secret, ...config } = resolve(env);
  return config;
}

export function createPersistenceStore(env: NodeJS.ProcessEnv = process.env): PersistenceStore {
  const config = resolve(env);
  if (config.backend === 'postgres') {
    return new PostgresPersistenceStore(config.databaseUrl as string);
  }
  return new LocalFilePersistenceStore(config.dataDir as string, !config.ephemeral);
}

/** Structured, secret-free description of the selected persistence mode. */
export function persistenceDiagnostic(env: NodeJS.ProcessEnv = process.env): PersistenceDiagnostic {
  try {
    const config = resolve(env);
    const warnings: string[] = [];
    if (config.backend === 'local_file' && !config.ephemeral) {
      warnings.push('Local file persistence supports one writer instance only; multiple instances do not share the snapshot.');
    }
    if (config.ephemeral) {
      warnings.push('Ephemeral storage is enabled: authoritative state is lost when this environment is recycled.');
    }
    return {
      ok: true,
      backend: config.backend,
      source: config.source,
      durable: config.backend === 'postgres' || !config.ephemeral,
      crossInstance: config.backend === 'postgres',
      transactional: config.backend === 'postgres',
      ephemeral: config.ephemeral,
      warnings,
    };
  } catch (error) {
    return {
      ok: false,
      backend: null,
      source: null,
      durable: false,
      crossInstance: false,
      transactional: false,
      ephemeral: false,
      warnings: [],
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

let activeStore: PersistenceStore | null = null;

/** Process-wide store for code that needs the persistence contract. */
export function getPersistenceStore(env: NodeJS.ProcessEnv = process.env): PersistenceStore {
  if (!activeStore) activeStore = createPersistenceStore(env);
  return activeStore;
}

export async function closePersistenceStore(): Promise<void> {
  const store = activeStore;
  activeStore = null;
  if (store) await store.close();
}

/**
 * One-line startup diagnostic. Logs identifiers and capabilities only; never
 * connection strings or credentials.
 */
export function logPersistenceDiagnostic(
  logger: Pick<Console, 'info' | 'error'> = console,
  env: NodeJS.ProcessEnv = process.env,
): PersistenceDiagnostic {
  const diagnostic = persistenceDiagnostic(env);
  if (diagnostic.ok) {
    logger.info(JSON.stringify({
      event: 'persistence.diagnostic',
      backend: diagnostic.backend,
      source: diagnostic.source,
      durable: diagnostic.durable,
      crossInstance: diagnostic.crossInstance,
      transactional: diagnostic.transactional,
      ephemeral: diagnostic.ephemeral,
      warnings: diagnostic.warnings,
    }));
  } else {
    logger.error(JSON.stringify({
      event: 'persistence.misconfigured',
      message: diagnostic.error,
    }));
  }
  return diagnostic;
}
