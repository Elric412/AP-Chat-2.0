import path from 'node:path';
import { resolveDataDir } from '../server/storage/paths';
import { DiagnosticCollector } from './collector';
import { ServerDiagnosticStore } from './store-server';

let storeInstance: ServerDiagnosticStore | null = null;
let collectorInstance: DiagnosticCollector | null = null;

export function getServerDiagnosticStore(): ServerDiagnosticStore {
  if (!storeInstance) {
    const dbPath = path.join(resolveDataDir(), 'diagnostics.db');
    storeInstance = new ServerDiagnosticStore(dbPath);
  }
  return storeInstance;
}

export function getServerDiagnosticCollector(): DiagnosticCollector {
  if (!collectorInstance) {
    collectorInstance = new DiagnosticCollector({
      store: getServerDiagnosticStore(),
    });
  }
  return collectorInstance;
}

export async function closeServerDiagnostics(): Promise<void> {
  if (collectorInstance) {
    await collectorInstance.shutdown().catch(() => {});
    collectorInstance = null;
  }
  if (storeInstance) {
    storeInstance.close();
    storeInstance = null;
  }
}
