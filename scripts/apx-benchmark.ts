/**
 * APX fabric microbenchmarks.
 *
 * Measures the deterministic paths that run in the request/response hot path:
 * manifest validation, capability resolution, snapshot assembly and lifecycle
 * activation/disposal. It performs no model calls and no network access.
 *
 *   npm run bench:apx
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { ExecutionKernel } from '../src/execution/kernel';
import { ExecutionStore } from '../src/execution/store';
import { ToolRegistry } from '../src/execution/tools';
import { VerifierRegistry } from '../src/execution/verification';
import { createApxRuntime } from '../src/apx/runtime';
import { buildApxSnapshot } from '../src/apx/execution';
import { makeScope, rootScope } from '../src/apx/scopes';
import { validateManifest } from '../src/apx/manifest';
import type { ApxPluginModule } from '../src/apx/supervisor';
import type { CapabilityContract } from '../src/apx/types';

const PLUGINS = Number(process.env.APX_BENCH_PLUGINS ?? 100);
const RESOLUTIONS = Number(process.env.APX_BENCH_RESOLUTIONS ?? 20_000);
const SNAPSHOTS = Number(process.env.APX_BENCH_SNAPSHOTS ?? 5_000);
const MANIFESTS = Number(process.env.APX_BENCH_MANIFESTS ?? 20_000);

const APP_SCOPE = rootScope('app');
const RUN_SCOPE = makeScope('run', 'bench-run', makeScope('conversation', 'bench-conv', makeScope('workspace', 'bench-ws', APP_SCOPE)));
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apx-bench-'));

function moduleFor(index: number): ApxPluginModule {
  const id = `bench.capability.${index}`;
  const contract: CapabilityContract = {
    id,
    version: '1.0.0',
    description: `Synthetic capability ${index}`,
    input: { type: 'object', properties: {}, required: [], additionalProperties: false },
    output: {
      type: 'object',
      properties: { value: { type: 'number' } },
      required: ['value'],
      additionalProperties: false,
    },
    sideEffect: 'pure',
    requiredPermissions: ['capability.invoke'],
    timeoutMs: 5_000,
    maxConcurrency: 8,
    idempotent: true,
    profiles: ['agent', 'developer'],
  };
  return {
    manifest: {
      id: `bench.plugin.${index}`,
      version: '1.0.0',
      publisher: 'bench',
      apiVersion: 'apx/2',
      runtime: 'native',
      description: `Synthetic provider ${index}`,
      requires: { plugins: [], services: [], capabilities: [] },
      activation: { profiles: ['agent', 'developer'] },
      provides: { services: [], capabilities: [contract], ui: [] },
      permissions: [{ permission: 'capability.invoke', reason: 'invoke', required: true }],
      config: {},
      provenance: { source: 'builtin', createdBy: 'benchmark' },
    },
    apply(api) {
      api.provideCapability(contract, {
        async execute() {
          return { output: { value: index } };
        },
      });
    },
  };
}

function ms(start: number): string {
  return (performance.now() - start).toFixed(1);
}

function perOp(start: number, operations: number): string {
  return ((performance.now() - start) / operations * 1000).toFixed(2);
}

async function main(): Promise<void> {
  const store = ExecutionStore.openMemory();
  const kernel = new ExecutionKernel({
    store,
    tools: new ToolRegistry(),
    verifiers: new VerifierRegistry(),
    dataDir,
    hostId: 'apx-bench',
    approvalTtlMs: 60_000,
  });
  const runtime = createApxRuntime({ kernel, dataDir, ephemeral: true });
  const modules = Array.from({ length: PLUGINS }, (_, index) => moduleFor(index));

  const installStart = performance.now();
  const instanceIds: string[] = [];
  for (const module of modules) {
    runtime.registerModule(module);
    const installed = await runtime.supervisor.install(module, {
      scope: APP_SCOPE,
      profile: 'agent',
      autoApproveHost: true,
    });
    if (!installed.instanceId) throw new Error(installed.errors.join('; '));
    instanceIds.push(installed.instanceId);
  }
  const installMs = ms(installStart);

  const activateStart = performance.now();
  for (const instanceId of instanceIds) {
    const enabled = await runtime.supervisor.enable(instanceId);
    if (!enabled.ok) throw new Error(enabled.reasons.join('; '));
  }
  const activateMs = ms(activateStart);

  const targetInstance = instanceIds[Math.floor(PLUGINS / 2)];
  const targetCapability = `bench.capability.${Math.floor(PLUGINS / 2)}`;
  const grants = runtime.supervisor.grantsFor(targetInstance);
  const snapshotGrants = runtime.supervisor.grants.snapshotFor({
    instanceId: targetInstance,
    scope: RUN_SCOPE,
    permissionIds: ['capability.invoke'],
  });
  const resolveInput = {
    capabilityId: targetCapability,
    scope: RUN_SCOPE,
    profile: 'agent' as const,
    grants,
    now: Date.now(),
  };
  // Warm up the JIT before measuring.
  for (let i = 0; i < 100; i += 1) runtime.supervisor.registry.resolve(resolveInput);
  const resolveStart = performance.now();
  for (let i = 0; i < RESOLUTIONS; i += 1) {
    const result = runtime.supervisor.registry.resolve(resolveInput);
    if (!result.ok) throw new Error(result.reasons.join('; '));
  }
  const resolveMs = ms(resolveStart);

  const generation = runtime.supervisor.activeGeneration();
  if (!generation) throw new Error('no active generation');
  const resolved = runtime.supervisor.registry.resolve(resolveInput);
  if (!resolved.provider) throw new Error('provider did not resolve');
  const snapshotInput = {
    runId: 'bench-run',
    generation,
    profile: 'agent' as const,
    scope: RUN_SCOPE,
    workflow: null,
    workflowInstance: null,
    providers: [resolved.provider],
    grants: snapshotGrants,
  };
  const snapshotStart = performance.now();
  for (let i = 0; i < SNAPSHOTS; i += 1) buildApxSnapshot(snapshotInput);
  const snapshotMs = ms(snapshotStart);

  const manifest = modules[0].manifest as Record<string, unknown>;
  const manifestStart = performance.now();
  for (let i = 0; i < MANIFESTS; i += 1) validateManifest(manifest);
  const manifestMs = ms(manifestStart);

  const disposeStart = performance.now();
  for (const instanceId of instanceIds) {
    const disabled = await runtime.supervisor.disable(instanceId);
    if (!disabled.ok) throw new Error(disabled.reasons.join('; '));
  }
  const disposeMs = ms(disposeStart);

  const memory = process.memoryUsage();
  console.log(`APX fabric benchmark (plugins=${PLUGINS})`);
  console.log(`  install ${PLUGINS} plugins             ${installMs} ms total`);
  console.log(`  activate ${PLUGINS} plugins            ${activateMs} ms total`);
  console.log(`  resolve capability         ${perOp(resolveStart, RESOLUTIONS)} µs/op (${RESOLUTIONS} ops)`);
  console.log(`  build execution snapshot   ${perOp(snapshotStart, SNAPSHOTS)} µs/op (${SNAPSHOTS} ops)`);
  console.log(`  validate manifest          ${perOp(manifestStart, MANIFESTS)} µs/op (${MANIFESTS} ops)`);
  console.log(`  dispose ${PLUGINS} plugins             ${disposeMs} ms total`);
  console.log(`  heap used                  ${(memory.heapUsed / 1024 / 1024).toFixed(1)} MiB`);
  console.log(`  rss                        ${(memory.rss / 1024 / 1024).toFixed(1)} MiB`);

  store.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
}

void main();
