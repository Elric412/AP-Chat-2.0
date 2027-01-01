import { registerErrorListener } from './error-mirror';
import { DiagnosticCollector } from './collector';
import { BrowserDiagnosticStore } from './store-browser';

let storeInstance: BrowserDiagnosticStore | null = null;
let collectorInstance: DiagnosticCollector | null = null;

export function getBrowserDiagnosticStore(): BrowserDiagnosticStore {
  if (!storeInstance) {
    storeInstance = new BrowserDiagnosticStore();
  }
  return storeInstance;
}

export function getBrowserDiagnosticCollector(): DiagnosticCollector {
  if (!collectorInstance) {
    collectorInstance = new DiagnosticCollector({
      store: typeof window !== 'undefined' ? getBrowserDiagnosticStore() : null,
      level: 'debug',
    });
    registerErrorListener(collectorInstance);
  }
  return collectorInstance;
}

export function resetBrowserDiagnosticsForTests(): void {
  registerErrorListener(null);
  storeInstance?.dispose();
  storeInstance = null;
  collectorInstance = null;
}
