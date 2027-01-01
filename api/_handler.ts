import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Express } from 'express';
import {
  assertPersistenceConfiguration,
  logPersistenceDiagnostic,
} from '../src/server/storage/persistence';

let appPromise: Promise<Express> | null = null;

interface ApiAppModule {
  createApiApp: () => Express;
}

function ensureWritablePaths(): void {
  if (process.env.VERCEL || process.env.VERCEL_ENV || process.env.AWS_LAMBDA_FUNCTION_NAME) {
    // Only temporary execution artifacts live in the serverless temp disk.
    // Authoritative application state (DATA_DIR) is never silently pointed at
    // /tmp here: persistence selection validates the deployment explicitly.
    process.env.SKILLS_DIR ??= '/tmp/byok-skills';
    process.env.EXECUTION_DATA_DIR ??= '/tmp/byok-execution';
    process.env.SANDBOX_DATA_DIR ??= '/tmp/byok-data/sandboxes';
  }
}

function ensurePersistenceConfigured(): void {
  ensureWritablePaths();
  assertPersistenceConfiguration();
  const diagnostic = logPersistenceDiagnostic();
  if (!diagnostic.ok) {
    throw new Error(diagnostic.error ?? 'Persistence is not configured for this deployment.');
  }
}

async function loadApiAppModule(): Promise<ApiAppModule> {
  let bundledError: unknown;
  if (!process.env.VITEST) {
    // Load the pre-bundled ESM file on Vercel where extensionless TS imports fail.
    const bundledPath = './_app.mjs';
    try {
      return (await import(bundledPath)) as ApiAppModule;
    } catch (error) {
      bundledError = error;
    }
  }

  // Fall back to TypeScript source under tsx/dev runners when not pre-built.
  try {
    return await import('../src/server/api/app');
  } catch (sourceError) {
    if (bundledError === undefined) throw sourceError;
    throw new Error(
      `Bundled API app failed to load (${messageOf(bundledError)}); TypeScript source fallback failed too: ${messageOf(sourceError)}`,
    );
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function getApp(): Promise<Express> {
  if (!appPromise) {
    ensurePersistenceConfigured();
    appPromise = loadApiAppModule()
      .then(({ createApiApp }) => createApiApp())
      .catch((error) => {
        appPromise = null;
        throw error;
      });
  }
  return appPromise;
}

export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  try {
    const app = await getApp();
    app(req as never, res as never);
  } catch (error) {
    console.error('[api/handler] failure:', error);
    if (!res.headersSent) {
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(
        JSON.stringify({
          error: {
            code: 'SERVER_INIT_FAILED',
            message: error instanceof Error ? error.message : 'Server initialization failed',
          },
        }),
      );
    } else if (!res.writableEnded) {
      res.end();
    }
  }
}
