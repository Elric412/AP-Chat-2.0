/**
 * Adversarial PTC and turn-policy tests.
 *
 * Two security claims are checked here, not assumed:
 *
 *  1. the server cannot evaluate model-written code (no OS boundary exists);
 *  2. a turn's mode cannot obtain a capability its policy does not grant —
 *     specifically, Chat with web search stays a Chat turn, and PTC is an
 *     Agent-only, browser-only capability.
 */

import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createNodePtcRuntime, PtcIsolationUnavailableError } from '../intelligence/ptc/node-worker';
import { PTC_WORKER_SOURCE } from '../intelligence/ptc/worker-source';
import {
  policyAllowsTool,
  resolveTurnPolicy,
  TurnPolicyError,
  validateTurnPolicy,
} from '../lib/mode-runtime';
import { createVmPtcRuntime } from './support/ptc-vm-runtime';

const signal = () => new AbortController().signal;

describe('server ptc has no execution boundary', () => {
  it('refuses construction instead of pretending a worker thread is a sandbox', () => {
    expect(() => createNodePtcRuntime(async () => ({ output: 'ok' }))).toThrow(PtcIsolationUnavailableError);
  });

  it('contains no worker-thread or dynamic-code machinery to re-enable', () => {
    const source = fs.readFileSync(
      path.resolve(__dirname, '../intelligence/ptc/node-worker.ts'),
      'utf8',
    );
    expect(source).not.toContain('node:worker_threads');
    expect(source).not.toContain('new Worker');
    expect(source).not.toMatch(/new\s+AsyncFunction|AsyncFunction\s*\(/);
  });

  it('the server policy never grants ptc, even when the user switch is on', () => {
    const policy = resolveTurnPolicy({
      mode: 'agent',
      target: 'server',
      agentMode: true,
      sandboxEnabled: true,
      intelligence: { learning: true, rlm: 'auto', rsi: true, ptc: true },
      offeredTools: [{ name: 'web_search', capability: 'web_search' }, { name: 'ptc_run' }],
      ptcIsolation: false,
    });

    expect(policy.intelligence.ptc).toBe(false);
    expect(policyAllowsTool(policy, 'ptc_run')).toBe(false);
    expect(policy.notices.some((notice) => /no isolated execution boundary/.test(notice.message))).toBe(true);
  });

  it('rejects a policy that claims ptc on the server', () => {
    const policy = resolveTurnPolicy({
      mode: 'agent',
      target: 'server',
      agentMode: true,
      offeredTools: [{ name: 'web_search' }],
    });
    expect(() => validateTurnPolicy({
      ...policy,
      intelligence: { ...policy.intelligence, ptc: true },
    })).toThrow(TurnPolicyError);
  });
});

describe('mode separation under the resolved policy', () => {
  it('keeps Chat + web search a Chat turn with no autonomous intelligence', () => {
    const policy = resolveTurnPolicy({
      mode: 'chat',
      target: 'server',
      webSearchEnabled: true,
      intelligence: { learning: true, rlm: 'always', rsi: true, ptc: true },
      offeredTools: [{ name: 'web_search', capability: 'web_search' }],
    });

    expect(policy.mode).toBe('chat');
    expect(policy.execution.allowDelegation).toBe(false);
    expect(policy.execution.allowParallelExecution).toBe(false);
    expect(policy.intelligence).toEqual({
      rlm: false,
      rsi: false,
      continualLearning: false,
      ptc: false,
    });
    expect(policy.memory.deepLearning).toBe(false);
    expect(policy.verification).toBe('off');
    expect(policy.permissions.allowedTools).toEqual(['web_search']);
  });

  it('gives only Swarm delegation, and never sandbox access to Research', () => {
    const swarm = resolveTurnPolicy({ mode: 'swarm', target: 'server', sandboxEnabled: true });
    expect(swarm.execution.allowDelegation).toBe(true);
    expect(swarm.execution.allowParallelExecution).toBe(true);
    expect(swarm.intelligence.continualLearning).toBe(false);

    const research = resolveTurnPolicy({ mode: 'research', target: 'server', sandboxEnabled: true });
    expect(research.execution.allowDelegation).toBe(false);
    expect(research.execution.allowSandbox).toBe(false);
    expect(research.permissions.allowedTools).toEqual([]);
  });

  it('withholds sandbox tools unless the turn granted the sandbox', () => {
    const denied = resolveTurnPolicy({
      mode: 'chat',
      target: 'server',
      sandboxEnabled: false,
      offeredTools: [
        { name: 'web_search', capability: 'web_search' },
        { name: 'read_file', capability: 'files' },
        { name: 'run_code', capability: 'code' },
      ],
    });
    expect(denied.permissions.allowedTools).toEqual(['web_search']);
    expect(denied.permissions.deniedTools.map((entry) => entry.name).sort()).toEqual(['read_file', 'run_code']);

    const granted = resolveTurnPolicy({
      mode: 'agent',
      target: 'server',
      agentMode: true,
      sandboxEnabled: true,
      offeredTools: [{ name: 'read_file', capability: 'files' }],
    });
    expect(granted.permissions.allowedTools).toEqual(['read_file']);
  });

  it('separates "allowed" from "allowed only after approval"', () => {
    const policy = resolveTurnPolicy({
      mode: 'agent',
      target: 'browser',
      agentMode: true,
      sandboxEnabled: true,
      ptcIsolation: true,
      intelligence: { ptc: true },
      offeredTools: [
        { name: 'read_file', capability: 'files' },
        { name: 'write_file', capability: 'files', requiresApproval: true },
        { name: 'ptc_run' },
      ],
    });
    expect(policy.permissions.allowedTools).toEqual(['read_file', 'write_file', 'ptc_run']);
    expect(policy.permissions.requireApproval).toEqual(['write_file']);
    expect(policy.intelligence.ptc).toBe(true);
  });

  it('does not offer ptc on the browser when every tool needs approval', () => {
    const policy = resolveTurnPolicy({
      mode: 'agent',
      target: 'browser',
      agentMode: true,
      sandboxEnabled: true,
      ptcIsolation: true,
      intelligence: { ptc: true },
      offeredTools: [{ name: 'write_file', capability: 'files', requiresApproval: true }, { name: 'ptc_run' }],
    });
    expect(policy.intelligence.ptc).toBe(false);
    expect(policyAllowsTool(policy, 'ptc_run')).toBe(false);
  });
});

describe('ptc worker message boundary', () => {
  it('ignores malformed messages instead of compiling them', async () => {
    const runtime = createVmPtcRuntime(async () => ({ output: 'unused' }));
    try {
      for (const payload of [null, 'nope', 42, {}, { type: 'run' }, { type: 'run', id: '' }, { type: 'tool_reply' }]) {
        expect(() => runtime.sendRaw(payload)).not.toThrow();
      }
      expect(runtime.results).toEqual([]);
      // A forged reply for an unknown call is ignored, not resolved.
      expect(() => runtime.sendRaw({ type: 'tool_reply', id: 'forged', ok: true, value: 'x' })).not.toThrow();
      expect(runtime.results).toEqual([]);
    } finally {
      runtime.dispose();
    }
  });

  it('refuses a cell whose code is not a bounded string', async () => {
    const runtime = createVmPtcRuntime(async () => ({ output: 'unused' }));
    try {
      runtime.sendRaw({ type: 'run', id: 'no-code', code: 42 });
      runtime.sendRaw({ type: 'run', id: 'huge', code: 'x'.repeat(200_001) });

      const messages = runtime.results.map((entry) => String(entry.error));
      expect(messages[0]).toContain('string code argument');
      expect(messages[1]).toContain('exceeds');
      expect(runtime.results.every((entry) => entry.ok === false)).toBe(true);
    } finally {
      runtime.dispose();
    }
  });

  it('validates tool names, argument shape and batch size inside a program', async () => {
    const runtime = createVmPtcRuntime(async () => ({ output: 'ok' }));
    try {
      const badName = await runtime.run('await tools.call("bad name!", {})', signal());
      expect(badName.error).toContain('safe characters');

      const badArgs = await runtime.run('await tools.call("echo", "not-an-object")', signal());
      expect(badArgs.error).toContain('must be an object');

      const hugeBatch = await runtime.run(
        'await tools.batch(new Array(101).fill(["echo", {}]));',
        signal(),
      );
      expect(hugeBatch.error).toContain('at most 100');
    } finally {
      runtime.dispose();
    }
  });

  it('runs without Node or network globals and with the ambient capabilities removed', async () => {
    const runtime = createVmPtcRuntime(async () => ({ output: 'ok' }));
    try {
      const outcome = await runtime.run(
        'return [typeof process, typeof require, typeof self.fetch, typeof self.XMLHttpRequest, typeof self.WebSocket, typeof self.importScripts].join(",");',
        signal(),
      );
      expect(outcome.error).toBeUndefined();
      expect(outcome.value).toBe('undefined,undefined,undefined,undefined,undefined,undefined');
      // Guard the deletions themselves: removing one would silently widen the
      // boundary this test just measured.
      for (const name of ['fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'importScripts', 'indexedDB', 'caches', 'localStorage']) {
        expect(PTC_WORKER_SOURCE).toContain(`${name} = undefined`);
      }
    } finally {
      runtime.dispose();
    }
  });
});
