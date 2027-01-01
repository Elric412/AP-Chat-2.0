/**
 * Vercel Node runtime entry for the API.
 *
 * This file is plain ESM JavaScript on purpose: the host runs `api/index.js`
 * without transpiling it, and Node ESM only resolves relative imports that
 * carry an explicit file extension. TypeScript sources live in `src/` and are
 * pre-bundled into `_app.mjs` by `npm run build:vercel`; the TypeScript
 * fallback below is only reached by local runners and tests.
 */

/**
 * @typedef {import('node:http').IncomingMessage} IncomingMessage
 * @typedef {import('node:http').ServerResponse} ServerResponse
 */

/**
 * @typedef {object} ApiAppModule
 * @property {() => import('express').Express} createApiApp
 * @property {(req: IncomingMessage, res: ServerResponse) => { statusCode: number; code: string; message: string } | null} normalizeServerlessRequest
 */

/** @type {Promise<{ app: import('express').Express; normalizeServerlessRequest: ApiAppModule['normalizeServerlessRequest'] }> | null} */
let runtimePromise = null;

function ensureServerlessWritablePaths() {
  if (process.env.VERCEL || process.env.VERCEL_ENV || process.env.AWS_LAMBDA_FUNCTION_NAME) {
    process.env.DATA_DIR ??= '/tmp/byok-data';
    process.env.SKILLS_DIR ??= '/tmp/byok-skills';
    process.env.EXECUTION_DATA_DIR ??= '/tmp/byok-execution';
    process.env.APX_DATA_DIR ??= '/tmp/byok-data';
    process.env.SANDBOX_DATA_DIR ??= '/tmp/byok-data/sandboxes';
  }
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

/** @returns {Promise<ApiAppModule>} */
async function loadApiAppModule() {
  let bundledError;
  if (!process.env.VITEST) {
    // Load the pre-bundled ESM file on Vercel where extensionless TS imports fail.
    try {
      return /** @type {ApiAppModule} */ (await import('./_app.mjs'));
    } catch (error) {
      bundledError = error;
    }
  }

  // Fall back to TypeScript source under tsx/dev runners when not pre-built.
  try {
    return /** @type {ApiAppModule} */ (await import('../src/server/api/app'));
  } catch (sourceError) {
    if (bundledError === undefined) throw sourceError;
    throw new Error(
      `Bundled API app failed to load (${messageOf(bundledError)}); TypeScript source fallback failed too: ${messageOf(sourceError)}`,
    );
  }
}

async function getRuntime() {
  if (!runtimePromise) {
    ensureServerlessWritablePaths();
    runtimePromise = loadApiAppModule()
      .then((module) => ({
        app: module.createApiApp(),
        normalizeServerlessRequest: module.normalizeServerlessRequest,
      }))
      .catch((error) => {
        runtimePromise = null;
        throw error;
      });
  }
  return runtimePromise;
}

function sendJson(res, statusCode, body) {
  if (res.headersSent) {
    if (!res.writableEnded) res.end();
    return;
  }
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(body));
}

/**
 * Hand the request to Express and keep the function invocation alive until the
 * response finishes. An async handler that resolves before Express has written
 * its response lets the host runtime freeze the instance mid-request.
 */
function dispatch(app, req, res) {
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      res.removeListener('finish', done);
      res.removeListener('close', done);
      res.removeListener('error', onError);
      resolve();
    };
    const onError = (error) => {
      console.error('[api/handler] response stream error:', error.message);
      done();
    };
    res.once('finish', done);
    res.once('close', done);
    res.once('error', onError);
    try {
      app(req, res);
    } catch (error) {
      console.error('[api/handler] dispatch failure:', error);
      sendJson(res, 500, {
        error: {
          code: 'SERVER_ERROR',
          message: 'The request could not be handled.',
        },
      });
      done();
    }
  });
}

/**
 * @param {IncomingMessage} req
 * @param {ServerResponse} res
 */
export default async function handler(req, res) {
  try {
    const { app, normalizeServerlessRequest } = await getRuntime();
    const problem = normalizeServerlessRequest(req, res);
    if (problem) {
      sendJson(res, problem.statusCode, {
        error: { code: problem.code, message: problem.message },
      });
      return;
    }
    await dispatch(app, req, res);
  } catch (error) {
    console.error('[api/handler] failure:', error);
    sendJson(res, 500, {
      error: {
        code: 'SERVER_INIT_FAILED',
        message: error instanceof Error ? error.message : 'Server initialization failed',
      },
    });
  }
}
