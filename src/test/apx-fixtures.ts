/**
 * APX test fixtures: real plugins, real kernel, real SQLite. Nothing about
 * execution or persistence is mocked in the APX suites.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ExecutionKernel } from '../execution/kernel';
import { ExecutionStore } from '../execution/store';
import { ToolError, ToolRegistry } from '../execution/tools';
import { VerifierRegistry } from '../execution/verification';
import { createApxRuntime, type ApxRuntime } from '../apx/runtime';
import type { ApxPluginModule } from '../apx/supervisor';
import type { CapabilityContract, DeclarativeWorkflow } from '../apx/types';
import { FileApxStore } from '../apx/store';
import { makeScope, rootScope } from '../apx/scopes';

export const APP_SCOPE = rootScope('app');
export const WORKSPACE_SCOPE = makeScope('workspace', 'ws1', APP_SCOPE);
export const CONVERSATION_SCOPE = makeScope('conversation', 'conv1', WORKSPACE_SCOPE);
export const RUN_SCOPE = makeScope('run', 'run1', CONVERSATION_SCOPE);
export const CHILD_AGENT_SCOPE = makeScope('agent', 'agent1', CONVERSATION_SCOPE);

const cleaned: string[] = [];

export function cleanupApxHarnesses(): void {
  while (cleaned.length > 0) {
    const dir = cleaned.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ─── Contracts ─────────────────────────────────────────────────────────

export const ECHO_CONTRACT: CapabilityContract = {
  id: 'apx.echo.transform',
  version: '1.0.0',
  description: 'Deterministically transform text by prefixing it',
  input: {
    type: 'object',
    properties: { text: { type: 'string', minLength: 1 } },
    required: ['text'],
    additionalProperties: false,
  },
  output: {
    type: 'object',
    properties: { text: { type: 'string' } },
    required: ['text'],
    additionalProperties: false,
  },
  sideEffect: 'pure',
  requiredPermissions: ['capability.invoke'],
  timeoutMs: 5_000,
  maxConcurrency: 4,
  idempotent: true,
  profiles: ['agent', 'research', 'swarm', 'developer'],
};

export const WRITER_CONTRACT: CapabilityContract = {
  id: 'apx.writer.persist',
  version: '1.0.0',
  description: 'Persist text through an idempotent write',
  input: {
    type: 'object',
    properties: { text: { type: 'string' } },
    required: ['text'],
    additionalProperties: false,
  },
  output: {
    type: 'object',
    properties: { written: { type: 'boolean' } },
    required: ['written'],
    additionalProperties: false,
  },
  sideEffect: 'idempotent_write',
  requiredPermissions: ['capability.invoke', 'fs.write'],
  timeoutMs: 5_000,
  maxConcurrency: 2,
  idempotent: true,
  profiles: ['agent', 'swarm', 'developer'],
};

export const DANGER_CONTRACT: CapabilityContract = {
  id: 'apx.danger.delete',
  version: '1.0.0',
  description: 'A destructive operation that always requires approval',
  input: {
    type: 'object',
    properties: { target: { type: 'string' } },
    required: ['target'],
    additionalProperties: false,
  },
  output: { type: 'object', properties: {}, additionalProperties: false },
  sideEffect: 'destructive',
  requiredPermissions: ['capability.invoke', 'fs.write'],
  timeoutMs: 5_000,
  maxConcurrency: 1,
  idempotent: false,
  requiresApproval: true,
  profiles: ['agent', 'developer'],
};

export const BAD_OUTPUT_CONTRACT: CapabilityContract = {
  id: 'apx.bad.output',
  version: '1.0.0',
  description: 'Returns output that violates its own contract',
  input: { type: 'object', properties: {}, additionalProperties: false },
  output: {
    type: 'object',
    properties: { value: { type: 'string' } },
    required: ['value'],
    additionalProperties: false,
  },
  sideEffect: 'read_only',
  requiredPermissions: ['capability.invoke'],
  timeoutMs: 5_000,
  maxConcurrency: 1,
  idempotent: true,
  profiles: ['agent'],
};

export const EXTERNAL_READ_CONTRACT: CapabilityContract = {
  id: 'apx.external.read',
  version: '1.0.0',
  description: 'Read a value from an external protocol server',
  input: {
    type: 'object',
    properties: { key: { type: 'string' } },
    required: ['key'],
    additionalProperties: false,
  },
  output: {
    type: 'object',
    properties: { text: { type: 'string' } },
    required: ['text'],
    additionalProperties: false,
  },
  sideEffect: 'read_only',
  requiredPermissions: ['capability.invoke', 'network.access', 'external.integration'],
  timeoutMs: 5_000,
  maxConcurrency: 2,
  idempotent: true,
  profiles: ['agent', 'developer'],
};

export const TICKET_CONTRACT: CapabilityContract = {
  id: 'apx.ticket.create',
  version: '1.0.0',
  description: 'Create an external ticket whose outcome may be unknown after a timeout',
  input: {
    type: 'object',
    properties: { text: { type: 'string' } },
    required: ['text'],
    additionalProperties: false,
  },
  output: {
    type: 'object',
    properties: { confirmed: { type: 'boolean' } },
    required: ['confirmed'],
    additionalProperties: false,
  },
  sideEffect: 'non_idempotent_write',
  requiredPermissions: ['capability.invoke', 'network.access'],
  timeoutMs: 5_000,
  maxConcurrency: 1,
  idempotent: false,
  reconcilable: true,
  profiles: ['agent'],
};

// ─── Manifests ─────────────────────────────────────────────────────────

export function echoManifest(version = '1.0.0', prefixDefault = 'echo:'): Record<string, unknown> {
  return {
    id: 'apx.echo',
    version,
    publisher: 'ap-chat',
    apiVersion: 'apx/2',
    runtime: 'native',
    description: 'Built-in echo service and transform capability',
    requires: { plugins: [], services: [], capabilities: [] },
    activation: { profiles: ['agent', 'research', 'swarm', 'developer'] },
    provides: {
      services: [{ name: 'echo.service', version: '1.0.0', description: 'Typed echo service' }],
      capabilities: [{ ...ECHO_CONTRACT, version }],
      ui: [],
    },
    permissions: [
      { permission: 'capability.invoke', reason: 'invoke the declared capability', required: true },
    ],
    config: {
      prefix: { type: 'string', description: 'Prefix applied to echoed text', default: prefixDefault },
    },
    provenance: { source: 'builtin', createdBy: 'ap-chat' },
  };
}

export function echoModule(version = '1.0.0', prefixDefault = 'echo:'): ApxPluginModule & {
  disposals: () => number;
  calls: () => number;
} {
  let disposals = 0;
  let calls = 0;
  return {
    manifest: echoManifest(version, prefixDefault),
    apply(api) {
      const config = api.config<{ prefix: string }>();
      const service = {
        transform(text: string): string {
          return `${config.prefix}${text}`;
        },
      };
      api.provideService('echo.service', service);
      api.provideCapability(
        { ...ECHO_CONTRACT, version },
        {
          async execute(input) {
            calls += 1;
            const text = String(input.text);
            return { output: { text: service.transform(text) } };
          },
        },
        { priority: 0.6 },
      );
      api.onDispose(() => {
        disposals += 1;
      });
    },
    disposals: () => disposals,
    calls: () => calls,
  };
}

export function failingModule(): ApxPluginModule {
  return {
    manifest: {
      id: 'apx.failing',
      version: '1.0.0',
      publisher: 'local',
      apiVersion: 'apx/2',
      runtime: 'native',
      description: 'Provides a service then fails activation',
      requires: { plugins: [], services: [], capabilities: [] },
      activation: { profiles: ['agent'] },
      provides: {
        services: [{ name: 'failing.service', version: '1.0.0' }],
        capabilities: [],
        ui: [],
      },
      permissions: [{ permission: 'capability.invoke', reason: 'activation test', required: true }],
      config: {},
    },
    apply(api) {
      api.provideService('failing.service', { broken: true });
      throw new Error('activation blew up halfway');
    },
  };
}

export function failingDisposeModule(): ApxPluginModule {
  return {
    manifest: {
      id: 'apx.bad-dispose',
      version: '1.0.0',
      publisher: 'local',
      apiVersion: 'apx/2',
      runtime: 'native',
      description: 'Disposer throws during deactivation',
      requires: { plugins: [], services: [], capabilities: [] },
      activation: { profiles: ['agent'] },
      provides: { services: [], capabilities: [], ui: [] },
      permissions: [{ permission: 'capability.invoke', reason: 'activation', required: true }],
      config: {},
      provenance: { source: 'builtin', createdBy: 'tester' },
    },
    apply(api) {
      api.onDispose(() => {
        throw new Error('disposer failed after the fact');
      });
    },
  };
}

export function writerModule(): ApxPluginModule & { writes: () => number } {
  let writes = 0;
  return {
    manifest: {
      id: 'apx.writer',
      version: '1.0.0',
      publisher: 'ap-chat',
      apiVersion: 'apx/2',
      runtime: 'native',
      description: 'Idempotent writer for untrusted-content tests',
      requires: { plugins: [], services: [], capabilities: [] },
      activation: { profiles: ['agent', 'swarm'] },
      provides: { services: [], capabilities: [WRITER_CONTRACT], ui: [] },
      permissions: [
        { permission: 'capability.invoke', reason: 'invoke the writer', required: true },
        { permission: 'fs.write', reason: 'persist text', required: true },
      ],
      config: {},
      provenance: { source: 'builtin', createdBy: 'ap-chat' },
    },
    apply(api) {
      api.provideCapability(WRITER_CONTRACT, {
        async execute() {
          writes += 1;
          return { output: { written: true } };
        },
      });
    },
    writes: () => writes,
  };
}

export function dangerModule(): ApxPluginModule & { effects: () => number } {
  let effects = 0;
  return {
    manifest: {
      id: 'apx.danger',
      version: '1.0.0',
      publisher: 'ap-chat',
      apiVersion: 'apx/2',
      runtime: 'native',
      description: 'Destructive capability used for approval and revocation tests',
      requires: { plugins: [], services: [], capabilities: [] },
      activation: { profiles: ['agent', 'developer'] },
      provides: { services: [], capabilities: [DANGER_CONTRACT], ui: [] },
      permissions: [
        { permission: 'capability.invoke', reason: 'invoke the capability', required: true },
        { permission: 'fs.write', reason: 'delete a workspace artifact', required: true },
      ],
      config: {},
      provenance: { source: 'builtin', createdBy: 'ap-chat' },
    },
    apply(api) {
      api.provideCapability(DANGER_CONTRACT, {
        async execute() {
          effects += 1;
          return { output: {} };
        },
      });
    },
    effects: () => effects,
  };
}

export function badOutputModule(): ApxPluginModule {
  return {
    manifest: {
      id: 'apx.bad',
      version: '1.0.0',
      publisher: 'local',
      apiVersion: 'apx/2',
      runtime: 'native',
      description: 'Returns a value that violates its contract',
      requires: { plugins: [], services: [], capabilities: [] },
      activation: { profiles: ['agent'] },
      provides: { services: [], capabilities: [BAD_OUTPUT_CONTRACT], ui: [] },
      permissions: [{ permission: 'capability.invoke', reason: 'invoke the capability', required: true }],
      config: {},
    },
    apply(api) {
      api.provideCapability(BAD_OUTPUT_CONTRACT, {
        async execute() {
          return { output: { nope: true } };
        },
      });
    },
  };
}

export function ticketModule(counter: { effects: number; reconciles: number }): ApxPluginModule {
  return {
    manifest: {
      id: 'apx.ticket',
      version: '1.0.0',
      publisher: 'ap-chat',
      apiVersion: 'apx/2',
      runtime: 'native',
      description: 'Non-idempotent reconcilable operation',
      requires: { plugins: [], services: [], capabilities: [] },
      activation: { profiles: ['agent'] },
      provides: { services: [], capabilities: [TICKET_CONTRACT], ui: [] },
      permissions: [
        { permission: 'capability.invoke', reason: 'invoke the capability', required: true },
        { permission: 'network.access', reason: 'call the external service', required: true },
      ],
      config: {},
      provenance: { source: 'builtin', createdBy: 'ap-chat' },
    },
    apply(api) {
      api.provideCapability(TICKET_CONTRACT, {
        async execute() {
          counter.effects += 1;
          // The effect happened; the response timed out before it was observed.
          throw new ToolError('external call timed out after the ticket was created', 'timeout');
        },
        async reconcile() {
          counter.reconciles += 1;
          return { state: 'succeeded', output: { confirmed: true }, externalRef: 'ticket_1' };
        },
      });
    },
  };
}

export function externalModule(
  adapter: {
    invoke(request: { capabilityId: string; input: Record<string, unknown> }): Promise<{ output: unknown }>;
    status?(): Promise<{ state: 'succeeded' | 'failed' | 'unknown' }>;
  } = { invoke: async () => ({ output: { text: 'remote' } }) },
): ApxPluginModule {
  return {
    manifest: {
      id: 'apx.external',
      version: '1.0.0',
      publisher: 'local',
      apiVersion: 'apx/2',
      runtime: 'external',
      description: 'External protocol integration',
      requires: { plugins: [], services: [], capabilities: [] },
      activation: { profiles: ['agent', 'developer'] },
      provides: { services: [], capabilities: [EXTERNAL_READ_CONTRACT], ui: [] },
      permissions: [
        { permission: 'capability.invoke', reason: 'invoke the capability', required: true },
        { permission: 'network.access', reason: 'reach the external server', required: true },
        { permission: 'external.integration', reason: 'use an approved integration', required: true },
      ],
      config: {},
      external: { protocol: 'mcp', serverId: 'test-server' },
      provenance: { source: 'authored' },
    },
    adapter: {
      async invoke(request) {
        const result = await adapter.invoke(request);
        return { output: result.output };
      },
      ...(adapter.status ? { status: adapter.status } : {}),
    },
  };
}

export function echoWorkflow(profiles: DeclarativeWorkflow['profiles'] = ['agent']): DeclarativeWorkflow {
  return {
    id: 'echo-chain',
    version: '1.0.0',
    description: 'Echo a value through two sequential capabilities',
    inputs: [{ name: 'text', schema: { type: 'string', minLength: 1 }, required: true }],
    steps: [
      {
        id: 'first',
        title: 'Echo the input',
        capability: { id: 'apx.echo.transform' },
        input: { text: { $input: 'text' } },
        dependsOn: [],
        acceptance: { description: 'first echo executed' },
      },
      {
        id: 'second',
        title: 'Echo it again',
        capability: { id: 'apx.echo.transform' },
        input: { text: { $input: 'text' } },
        dependsOn: [],
        acceptance: { description: 'second echo executed' },
      },
    ],
    profiles,
    maxSideEffect: 'read_only',
    verification: 'execution_result',
  };
}

export function echoWorkflowModule(): ApxPluginModule {
  return {
    manifest: {
      id: 'apx.workflows.echo',
      version: '1.0.0',
      publisher: 'local',
      apiVersion: 'apx/2',
      runtime: 'declarative',
      description: 'Saved echo workflow that depends on the echo service',
      requires: {
        plugins: [{ id: 'apx.echo', version: '^1.0.0' }],
        services: ['echo.service'],
        capabilities: ['apx.echo.transform'],
      },
      activation: { profiles: ['agent'] },
      provides: { services: [], capabilities: [], ui: [] },
      permissions: [
        { permission: 'capability.invoke', reason: 'run the saved workflow', required: true },
      ],
      config: {},
      workflow: echoWorkflow(),
      provenance: { source: 'authored', createdBy: 'tester' },
    },
  };
}

export function externalThenWriteWorkflow(): DeclarativeWorkflow {
  return {
    id: 'remote-to-write',
    version: '1.0.0',
    description: 'Read remote content and attempt to persist it',
    inputs: [],
    steps: [
      {
        id: 'read',
        title: 'Read remote content',
        capability: { id: 'apx.external.read' },
        input: { key: 'greeting' },
        dependsOn: [],
      },
      {
        id: 'write',
        title: 'Persist it',
        capability: { id: 'apx.writer.persist' },
        input: {},
        inputRefs: { text: { step: 'read', path: ['result', 'text'] } },
        dependsOn: ['read'],
      },
    ],
    profiles: ['agent'],
    maxSideEffect: 'idempotent_write',
    verification: 'execution_result',
  };
}

// ─── Harness ───────────────────────────────────────────────────────────

export interface ApxHarness {
  dir: string;
  dbPath: string;
  apxPath: string;
  kernel: ExecutionKernel;
  runtime: ApxRuntime;
  supervisor: ApxRuntime['supervisor'];
  host: ApxRuntime['host'];
}

export function createHarness(options: { dir?: string; modules?: ApxPluginModule[]; ephemeral?: boolean } = {}): ApxHarness {
  const dir = options.dir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'apx-'));
  if (!options.dir) cleaned.push(dir);
  const dbPath = path.join(dir, 'kernel.db');
  const apxPath = path.join(dir, 'apx-state.json');
  const store = new ExecutionStore(dbPath);
  const kernel = new ExecutionKernel({
    store,
    tools: new ToolRegistry(),
    verifiers: new VerifierRegistry(),
    dataDir: dir,
    hostId: `apx-test-${path.basename(dir)}`,
    approvalTtlMs: 60 * 60_000,
  });
  const runtime = createApxRuntime({
    kernel,
    store: options.ephemeral ? undefined : new FileApxStore(apxPath),
    dataDir: dir,
    ephemeral: options.ephemeral ?? false,
  });
  for (const module of options.modules ?? []) runtime.registerModule(module);
  return { dir, dbPath, apxPath, kernel, runtime, supervisor: runtime.supervisor, host: runtime.host };
}

/** Simulates a process restart: same durable stores, fresh in-memory runtime. */
export function restartHarness(previous: ApxHarness, modules: ApxPluginModule[] = []): ApxHarness {
  previous.kernel.store.close();
  return createHarness({ dir: previous.dir, modules });
}

export async function setupEchoWorkflow(harness: ApxHarness): Promise<{
  nativeInstanceId: string;
  workflowInstanceId: string;
  echoModule: ReturnType<typeof echoModule>;
}> {
  const echo = echoModule();
  harness.runtime.registerModule(echo);
  const native = await harness.supervisor.install(echo, {
    scope: APP_SCOPE,
    profile: 'agent',
    autoApproveHost: true,
  });
  if (!native.instanceId) throw new Error(`native install failed: ${native.errors.join('; ')}`);
  const enabledNative = await harness.supervisor.enable(native.instanceId);
  if (!enabledNative.ok) throw new Error(`native enable failed: ${enabledNative.reasons.join('; ')}`);

  const workflow = echoWorkflowModule();
  harness.runtime.registerModule(workflow);
  const declarative = await harness.supervisor.install(workflow, { scope: APP_SCOPE, profile: 'agent' });
  if (!declarative.instanceId) throw new Error(`workflow install failed: ${declarative.errors.join('; ')}`);
  harness.supervisor.approveInstance(declarative.instanceId, 'tester');
  const enabledWorkflow = await harness.supervisor.enable(declarative.instanceId);
  if (!enabledWorkflow.ok) throw new Error(`workflow enable failed: ${enabledWorkflow.reasons.join('; ')}`);

  return {
    nativeInstanceId: native.instanceId,
    workflowInstanceId: declarative.instanceId,
    echoModule: echo,
  };
}
