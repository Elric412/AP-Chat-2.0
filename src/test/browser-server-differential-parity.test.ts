import { describe, expect, it } from 'vitest';
import { resolveExecutionContract } from '../execution/contract';
import type { HarnessContext } from '../harness/types';

const MODES = ['chat', 'agent', 'research', 'swarm'] as const;

function identity(mode: (typeof MODES)[number], surface: 'browser' | 'server'): HarnessContext {
  return {
    tenantId: 't1', userId: 'u1', workspaceId: 'w1', conversationId: 'c1',
    sessionId: 's1', runId: 'r1', agentId: 'a1', surface,
    mode, policyVersion: 'execution-policy/1', workspaceRevision: 'rev1',
    correlationId: 'corr1',
  };
}

const OFFERED = [{ name: 'web_search' }, { name: 'read_file' }];

describe('browser/server differential parity — contract consumption', () => {
  for (const mode of MODES) {
    it(`${mode}: allowed tools match across surfaces`, () => {
      const browser = resolveExecutionContract({
        identity: identity(mode, 'browser'), mode, target: 'browser',
        memoryEnabled: true, offeredTools: OFFERED, ptcIsolation: true,
      });
      const server = resolveExecutionContract({
        identity: identity(mode, 'server'), mode, target: 'server',
        memoryEnabled: true, offeredTools: OFFERED, ptcIsolation: false,
      });
      expect(server.turnPolicy.permissions.allowedTools).toEqual(browser.turnPolicy.permissions.allowedTools);
    });

    it(`${mode}: memory consent matches across surfaces`, () => {
      const browser = resolveExecutionContract({
        identity: identity(mode, 'browser'), mode, target: 'browser',
        memoryEnabled: true, offeredTools: OFFERED,
      });
      const server = resolveExecutionContract({
        identity: identity(mode, 'server'), mode, target: 'server',
        memoryEnabled: true, offeredTools: OFFERED,
      });
      expect(server.memory).toEqual(browser.memory);
    });

    it(`${mode}: learning eligibility matches across surfaces`, () => {
      const browser = resolveExecutionContract({
        identity: identity(mode, 'browser'), mode, target: 'browser',
        memoryEnabled: true, offeredTools: OFFERED,
      });
      const server = resolveExecutionContract({
        identity: identity(mode, 'server'), mode, target: 'server',
        memoryEnabled: true, offeredTools: OFFERED,
      });
      expect(server.learning).toEqual(browser.learning);
    });

    it(`${mode}: verification policy matches across surfaces`, () => {
      const browser = resolveExecutionContract({
        identity: identity(mode, 'browser'), mode, target: 'browser',
        memoryEnabled: true, offeredTools: OFFERED,
      });
      const server = resolveExecutionContract({
        identity: identity(mode, 'server'), mode, target: 'server',
        memoryEnabled: true, offeredTools: OFFERED,
      });
      expect(server.verification).toEqual(browser.verification);
    });

    it(`${mode}: ptc isolation is browser-only`, () => {
      const browser = resolveExecutionContract({
        identity: identity(mode, 'browser'), mode, target: 'browser',
        agentMode: mode === 'agent',
        memoryEnabled: true, offeredTools: OFFERED, ptcIsolation: true,
        intelligence: { ptc: true, rlm: 'auto', rsi: true, learning: true },
      });
      const server = resolveExecutionContract({
        identity: identity(mode, 'server'), mode, target: 'server',
        agentMode: mode === 'agent',
        memoryEnabled: true, offeredTools: OFFERED, ptcIsolation: false,
        intelligence: { ptc: true, rlm: 'auto', rsi: true, learning: true },
      });
      if (mode === 'agent') {
        expect(browser.turnPolicy.intelligence.ptc).toBe(true);
      }
      expect(server.turnPolicy.intelligence.ptc).toBe(false);
    });
  }
});