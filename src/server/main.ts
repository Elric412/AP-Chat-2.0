import express from 'express';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import { apiRouter } from './api/routes';
import { createGeminiStreamRouter, isSharedGeminiKeyEnabled } from './api/gemini-stream';
import { taskScheduler } from './runtime/task-scheduler';
import { durableStore } from './storage/durable-store';
import { getExecutionRuntime } from './execution/runtime';
import { getBackgroundJobRuntime } from './jobs/runtime';
import { getServerIntelligence } from './intelligence-os/runtime';
import { reconcileTerminalApniOutcomes, reconcilePendingJobApniOutcomes } from './apni-outcome-recovery';
import { installShellTaskPersistence } from './jobs/shell-persistence';
import { configureRepairRulesFromEnv } from '../agent/validate';
import { setServerCapabilities, serverCapabilities } from './runtime/capabilities';
import { rejectCrossSiteMutation } from './security/auth-middleware';
import { createSecurityHeadersMiddleware } from './security/security-headers';
import { closeServerDiagnostics } from '../diagnostics/server-runtime';
import { closeLspManager } from './lsp/runtime';
import { resolveListenOptions } from './listen-options';
import { assertPersistenceConfiguration, logPersistenceDiagnostic } from './storage/persistence';
import { workspaceService } from './workspace/workspace-service';
import { setContextArchiveStore } from '../context/archive';
import { serverContextArchiveStore } from './storage/context-archive';

const getDirname = (): string => {
  if (typeof __dirname !== 'undefined') {
    return __dirname;
  }
  try {
    if (typeof import.meta !== 'undefined' && import.meta.url) {
      return path.dirname(fileURLToPath(import.meta.url));
    }
  } catch {
    // ignore
  }
  return process.cwd();
};

const appDir = getDirname();

export async function startServer() {
  // Fail fast when this deployment cannot store authoritative state durably,
  // and report the selected backend and its real capabilities.
  assertPersistenceConfiguration();
  const persistence = logPersistenceDiagnostic();
  if (!persistence.ok) {
    throw new Error(persistence.error ?? 'Persistence is not configured for this deployment.');
  }
  setContextArchiveStore(serverContextArchiveStore);
  const app = express();
  // Express owns the listener, so the HTTP server is created up front: the
  // Vite dev middleware needs it to attach its HMR WebSocket to.
  const httpServer = http.createServer(app);
  const { port: PORT, host: HOST } = resolveListenOptions();

  // Behind Cloud Run/Vercel, req.ip is the proxy unless Express is told how
  // many hops to trust. Without this every client behind the proxy shared one
  // anonymous tenant and one rate-limit bucket.
  const proxyHops = Number.parseInt(process.env.TRUST_PROXY_HOPS ?? '1', 10);
  app.set('trust proxy', Number.isFinite(proxyHops) ? proxyHops : 1);

  // Matches the serverless entry point: anonymous callers cannot make the
  // process buffer 50 MB per request.
  app.use(express.json({ limit: '10mb' }));
  app.use(express.urlencoded({ extended: true, limit: '10mb' }));

  app.use(createSecurityHeadersMiddleware({ isDev: process.env.NODE_ENV !== 'production' }));

  // Initialize and start background task scheduler & recovery loop
  taskScheduler.start();
  // This process owns the queue and the stream proxy; the stateless API entry
  // (api/[...path].js) advertises neither.
  setServerCapabilities({ durableRuns: true, geminiProxy: true, sandbox: 'driver' });

  // Background jobs share the execution kernel's SQLite database and its host
  // lease, and install the Model Passport observation sink for every provider
  // path that is instrumented. Constructing it here also means a job created in
  // the first second after boot is duck-typed against a ready store.
  const backgroundJobs = getBackgroundJobRuntime();
  backgroundJobs.start();
  try {
    const jobApni = reconcilePendingJobApniOutcomes(backgroundJobs.jobs);
    if (jobApni.finalized > 0 || jobApni.pending > 0) {
      console.info('[APNI] pending job outcome reconciliation:', jobApni);
    }
  } catch (error) {
    console.warn('[APNI] pending job outcome reconciliation failed:', error instanceof Error ? error.message : String(error));
  }
  // Shell tasks are durable in the same database, so a restart marks their
  // processes interrupted instead of losing them.
  installShellTaskPersistence();
  // Persistent workspaces reattach their conversations to workspace roots
  // before serving traffic so the sandbox and UI see the same files.
  try {
    workspaceService.initialize();
  } catch (error) {
    console.warn('[Workspace] initialization failed:', error instanceof Error ? error.message : String(error));
  }
  // Repair policy is configuration, not code: an operator can turn one rule
  // off for one provider without cutting a release.
  configureRepairRulesFromEnv();

  // Recover interrupted autonomous runs before serving execution traffic. This
  // is asynchronous because reconciliation may call an external status probe;
  // requests made before it finishes see the durable pre-recovery state.
  void getExecutionRuntime()
    .start()
    .then((result) => {
      if (!result.recovered) {
        console.warn('[Execution] startup recovery incomplete:', result.problem);
      }
      const apniRecovery = reconcileTerminalApniOutcomes();
      if (apniRecovery.recorded > 0 || apniRecovery.pending > 0) {
        console.info('[APNI] terminal outcome reconciliation:', apniRecovery);
      }
      // Mission orchestration starts only after kernel recovery succeeded: it
      // must reconcile authoritative state before dispatching new work.
      try {
        const intelligence = getServerIntelligence();
        void intelligence.tick().then((report) => {
          if (report.dispatched.length > 0) console.info('[Mission] recovery tick dispatched:', report.dispatched.length);
        });
        intelligence.start();
      } catch (error) {
        console.warn('[Mission] orchestration did not start:', error instanceof Error ? error.message : String(error));
      }
    })
    .catch((error) => console.error('[Execution] startup recovery failed:', error));

  // Refuse cross-site browser writes before any route handler sees them.
  app.use('/api', rejectCrossSiteMutation);

  // Mount Durable Server Run, Sync & Gemini Proxy API routes
  app.use('/api', apiRouter);
  app.use('/api', createGeminiStreamRouter());

  // API Routes FIRST
  app.get('/api/health', (_req, res) => {
    let recoveryState = 'ready';
    let recoveryProblem: string | null = null;
    try { const rt = getExecutionRuntime(); recoveryState = rt.recoveryState; recoveryProblem = rt.recoveryProblem; } catch { recoveryState = 'unknown'; }
    res.json({
      status: recoveryState === 'ready' ? 'ok' : 'degraded',
      recoveryState,
      recoveryProblem,
      geminiConfigured: isSharedGeminiKeyEnabled(),
      defaultFreeModel: 'gemini-3.1-flash-lite',
      geminiProxy: serverCapabilities.geminiProxy,
      capabilities: serverCapabilities,
    });
  });

  // Ensure all unmatched API requests return JSON and NEVER fall through to Vite SPA HTML fallback
  app.use('/api', (_req, res) => {
    res.status(404).json({
      error: 'API endpoint not found',
      status: 404,
    });
  });

  // Robust production detection for Google Cloud Run / Container deployment
  const cwdDist = path.join(process.cwd(), 'dist');
  const appDist = path.join(appDir, 'dist');
  const isProduction = process.env.NODE_ENV === 'production';

  // Vite middleware for development only
  if (!isProduction) {
    const { createServer: createViteServer } = await import('vite');
    const rootDir = fs.existsSync(path.join(process.cwd(), 'index.html'))
      ? process.cwd()
      : path.resolve(appDir, '..', '..');
    const vite = await createViteServer({
      root: rootDir,
      server: {
        middlewareMode: true,
        // The HMR client is loaded regardless of this flag (every CSS module
        // imports it), so instead of disabling HMR — which left the client
        // retrying a socket that no server accepted — hand Vite the Express
        // HTTP server to attach its WebSocket upgrade handler to.
        hmr: { server: httpServer },
      },
      // Express owns the SPA fallback; using custom mode prevents Vite from
      // injecting its browser HMR client into the preview HTML.
      appType: 'custom',
    });
    const serveDevIndex = async (req: express.Request, res: express.Response, next: express.NextFunction) => {
      if (req.path.startsWith('/assets/') || (path.extname(req.path) && !req.path.endsWith('.html'))) {
        res.status(404).type('text/plain').send('Not found');
        return;
      }
      try {
        const indexPath = path.join(rootDir, 'index.html');
        const template = await fs.promises.readFile(indexPath, 'utf8');
        // Transform the entry HTML through Vite so the React refresh preamble,
        // @vite/client and module imports are properly injected into the DOM.
        const transformed = await vite.transformIndexHtml(req.originalUrl, template);
        res.status(200).set({ 'Content-Type': 'text/html' }).send(transformed);
      } catch (error) {
        vite.ssrFixStacktrace(error as Error);
        next(error);
      }
    };

    // Mount Vite middleware first so module scripts, HMR and assets are handled
    app.use(vite.middlewares);
    app.use(serveDevIndex);
  } else {
    // Production static asset serving: check process.cwd()/dist or appDir/dist or appDir
    const distPath = fs.existsSync(path.join(cwdDist, 'index.html'))
      ? cwdDist
      : fs.existsSync(path.join(appDist, 'index.html'))
      ? appDist
      : fs.existsSync(path.join(appDir, 'index.html'))
      ? appDir
      : cwdDist;

    app.use(
      express.static(distPath, {
        index: false,
        setHeaders: (res, filePath) => {
          // Hashed build output can be cached forever; a new build always emits new names.
          if (filePath.includes(`${path.sep}assets${path.sep}`)) {
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          }
        },
      })
    );
    app.get('*all', (req, res) => {
      // Never answer a missing file with the SPA shell.
      if (req.path.startsWith('/assets/') || path.extname(req.path)) {
        res.status(404).type('text/plain').send('Not found');
        return;
      }

      const indexPath = path.join(distPath, 'index.html');
      if (fs.existsSync(indexPath)) {
        // The HTML references hashed assets, so it must always be revalidated.
        res.sendFile(indexPath, {
          cacheControl: false,
          headers: { 'Cache-Control': 'no-cache' },
        });
      } else {
        res.status(404).send('Application build files not found. Please run npm run build.');
      }
    });
  }

  const server = await new Promise<http.Server>((resolve, reject) => {
    const onError = (err: Error) => {
      httpServer.removeListener('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      httpServer.removeListener('error', onError);
      console.log(`[CloudRun] Server successfully listening on http://${HOST}:${PORT} in ${isProduction ? 'production' : 'development'} mode`);
      resolve(httpServer);
    };
    httpServer.once('error', onError);
    httpServer.once('listening', onListening);
    httpServer.listen(PORT, HOST);
  });

  let shuttingDown = false;
  const handleShutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[CloudRun] Received ${signal}, closing HTTP server gracefully...`);

    // The platform kills the process after a grace period. Every step below is
    // bounded so shutdown always finishes before that: in-flight runs are
    // aborted (they reach a terminal state), the durable store is flushed, then
    // the listener closes. A stuck SSE client cannot hold the process open.
    const forceExit = setTimeout(() => {
      console.error('[CloudRun] Graceful shutdown exceeded its deadline; exiting.');
      process.exit(1);
    }, 12_000);
    forceExit.unref();

    void (async () => {
      try {
        // Stop accepting new mission work first: a tick that starts during
        // shutdown would dispatch against a host that is about to close.
        getServerIntelligence().close();
      } catch (error) {
        console.error('[CloudRun] Error stopping mission orchestration:', error);
      }
      try {
        await taskScheduler.shutdown(5_000);
      } catch (error) {
        console.error('[CloudRun] Error stopping the run scheduler:', error);
      }
      try {
        // Stop claiming work and abort in-flight attempts before the host lease
        // is released and before the durable store closes.
        await backgroundJobs.close();
      } catch (error) {
        console.error('[CloudRun] Error stopping background jobs:', error);
      }
      try {
        // Release the execution host lease and close SQLite cleanly so another
        // replica can take over without waiting for the lease to expire.
        getExecutionRuntime().close();
      } catch (error) {
        console.error('[CloudRun] Error closing the execution runtime:', error);
      }
      try {
        await durableStore.close();
      } catch (error) {
        console.error('[CloudRun] Error flushing the durable store:', error);
      }
      try {
        await closeServerDiagnostics();
      } catch (error) {
        console.error('[CloudRun] Error closing diagnostics store:', error);
      }
      try {
        await closeLspManager();
      } catch (error) {
        console.error('[CloudRun] Error closing language servers:', error);
      }

      server.closeAllConnections?.();
      server.close(() => {
        console.log('[CloudRun] HTTP server closed cleanly.');
        clearTimeout(forceExit);
        process.exit(0);
      });
    })();
  };

  process.on('SIGTERM', () => handleShutdown('SIGTERM'));
  process.on('SIGINT', () => handleShutdown('SIGINT'));

  return server;
}

// Auto-start when executed directly or required
startServer().catch((err) => {
  console.error('[CloudRun] Fatal startup error in startServer:', err);
  process.exit(1);
});
