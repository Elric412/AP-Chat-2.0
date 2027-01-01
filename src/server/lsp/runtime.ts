import { parseLspConfigFromEnv, mergeDefinitions } from '../../lsp/configuration';
import { LspManager } from '../../lsp/manager';
import { getServerDiagnosticCollector } from '../../diagnostics/server-runtime';

let manager: LspManager | null = null;

export function isServerlessRuntime(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.VERCEL === '1' || env.AWS_LAMBDA_FUNCTION_NAME !== undefined || env.VERCEL_ENV !== undefined;
}

export function getLspManager(): LspManager {
  if (manager) return manager;
  const config = parseLspConfigFromEnv(process.env);
  const definitions = mergeDefinitions(config);
  const supported = !isServerlessRuntime() && config.enabled;
  manager = new LspManager({
    config,
    definitions,
    supportedRuntime: supported,
    onDiagnosticEvent: (event) => {
      try {
        const collector = getServerDiagnosticCollector();
        collector.record({
          level: event.level,
          category: 'runtime',
          event: 'lsp.server',
          message: event.message.slice(0, 500),
          traceId: `lsp-${event.projectId}`,
          source: 'server',
          component: 'lsp',
          operation: event.serverId,
          metadata: { projectId: event.projectId, serverId: event.serverId },
        });
      } catch {
        return;
      }
    },
  });
  return manager;
}

export async function closeLspManager(): Promise<void> {
  if (!manager) return;
  const current = manager;
  manager = null;
  await current.shutdown();
}
