import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LspManager, type ProjectContext } from '../src/lsp/manager';
import { DEFAULT_LSP_CONFIG } from '../src/lsp/configuration';
import type { ServerDefinition } from '../src/lsp/registry';

function fakeDefinition(mode: string): ServerDefinition {
  return {
    id: 'fake',
    displayName: 'Fake LSP',
    extensions: ['.ts'],
    languageIds: ['typescript'],
    rootMarkers: ['package.json'],
    command: ['node', path.join(process.cwd(), 'scripts/fake-lsp-server.mjs')],
    priority: 10,
    coRun: false,
    startupTimeoutMs: 5000,
    envDefaults: { LSP_FAKE_MODE: mode },
  };
}

async function main(): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lsp-bench-'));
  fs.writeFileSync(path.join(root, 'package.json'), '{}');
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src/index.ts'), 'export const foo = 1;\nfoo;\n');
  const ctx: ProjectContext = { projectId: 'bench', ownerId: 'bench-user', workspaceRoot: root, allowedRoots: [root], sourceKind: 'server' };
  const manager = new LspManager({
    config: { ...DEFAULT_LSP_CONFIG, enabled: true, diagnosticsTimeoutMs: 3000, startupTimeoutMs: 5000 },
    definitions: [fakeDefinition('normal')],
    supportedRuntime: true,
  });
  try {
    const coldStart = Date.now();
    const first = await manager.diagnostics(ctx, 'src/index.ts', { waitMs: 3000 });
    const coldMs = Date.now() - coldStart;
    const warmStart = Date.now();
    const second = await manager.definition(ctx, 'src/index.ts', { line: 0, character: 7 });
    const warmMs = Date.now() - warmStart;
    await manager.definition(ctx, 'src/index.ts', { line: 0, character: 7 });
    const status = manager.statusForProject(ctx);
    const rss = status[0]?.rssBytes ?? null;
    console.log(JSON.stringify({
      coldFirstDiagnosticsMs: coldMs,
      firstDiagnosticsState: first.state,
      firstDiagnosticsCount: first.diagnostics.length,
      warmDefinitionMs: warmMs,
      definitionState: second.state,
      rssBytes: rss,
      openDocuments: status[0]?.openDocuments ?? null,
      cache: manager.cacheStats(),
    }, null, 2));
  } finally {
    await manager.shutdown();
  }
}

void main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
