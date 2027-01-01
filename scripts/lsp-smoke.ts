import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LspManager, type ProjectContext } from '../src/lsp/manager';
import { DEFAULT_LSP_CONFIG } from '../src/lsp/configuration';
import type { ServerDefinition } from '../src/lsp/registry';

const SERVER_ID = process.env.LSP_SMOKE_SERVER ?? 'typescript';
const FILE_REL = process.env.LSP_SMOKE_FILE ?? 'src/index.ts';
const TEXT = process.env.LSP_SMOKE_TEXT ?? 'export const smokeValue: number = 1;\nconsole.log(smokeValue);\n';

function typescriptDefinition(tsserverPath?: string): ServerDefinition {
  return {
    id: 'typescript',
    displayName: 'TypeScript',
    extensions: ['.ts', '.tsx'],
    languageIds: ['typescript', 'typescriptreact'],
    rootMarkers: ['tsconfig.json', 'package.json'],
    command: ['typescript-language-server', '--stdio'],
    priority: 10,
    coRun: false,
    startupTimeoutMs: 30000,
    initializationOptions: tsserverPath ? { tsserver: { path: tsserverPath } } : undefined,
  };
}

async function main(): Promise<void> {
  if (SERVER_ID !== 'typescript') {
    console.log(JSON.stringify({ skipped: true, reason: `no smoke fixture for ${SERVER_ID}` }));
    return;
  }
  const probe = spawnSync('typescript-language-server', ['--version'], { encoding: 'utf8', timeout: 10000 });
  if (probe.status !== 0) {
    console.log(JSON.stringify({ skipped: true, reason: 'typescript-language-server is not installed', output: (probe.stderr ?? '').slice(0, 200) }));
    return;
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lsp-smoke-'));
  const install = spawnSync('npm', ['install', '--prefix', root, '--no-save', '--no-audit', '--no-fund', 'typescript@5'], { encoding: 'utf8', timeout: 120000 });
  if (install.status !== 0) {
    console.log(JSON.stringify({ skipped: true, reason: 'could not install typescript into the smoke workspace', output: (install.stderr ?? '').slice(0, 300) }));
    return;
  }
  const tsserverPath = path.join(root, 'node_modules/typescript/lib');
  fs.writeFileSync(path.join(root, 'package.json'), '{}');
  fs.writeFileSync(path.join(root, 'tsconfig.json'), JSON.stringify({ compilerOptions: { module: 'commonjs', target: 'es2022', strict: true } }));
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, FILE_REL), TEXT);
  const ctx: ProjectContext = { projectId: 'smoke', ownerId: 'smoke-user', workspaceRoot: root, allowedRoots: [root], sourceKind: 'server' };
  const manager = new LspManager({
    config: { ...DEFAULT_LSP_CONFIG, enabled: true, diagnosticsTimeoutMs: 20000, startupTimeoutMs: 30000 },
    definitions: [typescriptDefinition(tsserverPath)],
    supportedRuntime: true,
  });
  try {
    const diagnostics = await manager.diagnostics(ctx, FILE_REL, { waitMs: 20000 });
    const hover = await manager.hover(ctx, FILE_REL, { line: 0, character: 15 });
    const definition = await manager.definition(ctx, FILE_REL, { line: 1, character: 14 });
    console.log(JSON.stringify({
      diagnosticsState: diagnostics.state,
      diagnosticsCount: diagnostics.diagnostics.length,
      hoverPresent: hover !== null,
      definitionState: definition.state,
      definitionCount: definition.locations.length,
      status: manager.statusForProject(ctx).map((s) => ({ serverId: s.serverId, state: s.state, serverVersion: s.serverVersion })),
    }, null, 2));
  } finally {
    await manager.shutdown();
  }
}

void main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
