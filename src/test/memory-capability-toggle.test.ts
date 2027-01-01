// @vitest-environment jsdom
/**
 * Global Memory & Learning master switch.
 *
 * These tests exercise the real Palimpsest/MemoryService, policy snapshot,
 * learning runtime, tools and durable server store with the capability off,
 * then re-enable it to prove existing memories survive untouched.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_MEMORY_SETTINGS, MemoryService } from '../memory/memory-service';
import { Palimpsest } from '../memory/palimpsest/engine';
import { createInMemoryRepository } from '../memory/palimpsest/store';
import {
  isMemoryLearningEnabled,
  refreshMemoryLearningFromStorage,
  resetMemoryCapabilityForTests,
  setMemoryLearningEnabled,
  MEMORY_CAPABILITY_STORAGE_KEY,
} from '../memory/capability';
import {
  captureBrowserMemoryPolicySnapshot,
  memoryPolicyFor,
  memoryPolicyFromRunConfig,
} from '../memory/policy';
import { readBrowserMemoryPolicySnapshot } from '../memory/palimpsest/browser-service';
import { executeMemoryTool } from '../memory/tools';
import type { MemoryEngine } from '../memory/engine';
import { executeMemoryServiceTool } from '../memory/tools-v2';
import { DurableStore } from '../server/storage/durable-store';
import {
  isServerMemoryLearningEnabled,
  setServerMemoryLearningEnabled,
} from '../server/memory-capability';
import { IntelligenceRuntime } from '../intelligence/runtime';
import { MemoryIntelligenceStore } from '../intelligence/store';
import { upsertFact } from '../intelligence/learning/memory';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';
import { runManager } from '../server/runtime/run-manager';

const NOW = Date.parse('2026-06-01T09:00:00.000Z');

function makeService(userId = 'user_toggle'): MemoryService {
  const engine = new Palimpsest({
    repository: createInMemoryRepository(),
    clock: () => NOW,
  });
  return new MemoryService({
    engine,
    userId,
    clock: () => NOW,
    settings: { ...DEFAULT_MEMORY_SETTINGS },
  });
}

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'apchat-memory-capability-'));
}

beforeEach(() => {
  window.localStorage.clear();
  resetMemoryCapabilityForTests(true);
});

afterEach(() => {
  vi.restoreAllMocks();
  resetMemoryCapabilityForTests(true);
});

describe('MemoryService global capability gate', () => {
  it('blocks reads, writes, retrieval, learning, Dream and upkeep; re-enabling restores preserved memories', async () => {
    const service = makeService();
    const learned = await service.remember('I prefer TypeScript with strict mode');
    expect(learned.status).toBe('learned');
    const before = await service.list();
    expect(before.claims.length).toBeGreaterThan(0);
    const beforeRecall = await service.recall({ text: 'What language do I prefer?' });
    expect(beforeRecall.block).toContain('TypeScript');

    setMemoryLearningEnabled(false);
    expect(service.settings().enabled).toBe(false);
    expect(service.settings().autoLearn).toBe(false);
    expect(service.settings().deepLearning).toBe(false);
    expect(service.settings().injectProfile).toBe(false);
    expect(service.settings().dreamEnabled).toBe(false);
    expect(service.settings().dreamSynthesis).toBe(false);

    // Reads and retrieval are closed.
    const recall = await service.recall({ text: 'What language do I prefer?' });
    expect(recall.reason).toBe('disabled');
    expect(recall.block).toBe('');
    expect(recall.items).toEqual([]);
    expect((await service.search('TypeScript')).hits).toEqual([]);
    expect(await service.listClaims()).toEqual([]);
    expect((await service.list()).claims).toEqual([]);
    expect((await service.list()).stats.total).toBe(0);
    expect(await service.patterns()).toEqual([]);
    expect((await service.health()).counts.totalClaims).toBe(0);
    expect((await service.doctor()).findings).toEqual([]);
    expect(await service.inspect('anything')).toBeNull();
    expect((await service.claimHistory('anything')).versions).toEqual([]);
    expect((await service.audit()).ok).toBe(false);

    // Writes, learning, explicit remember/import and mutations are closed.
    expect((await service.remember('I love Rust')).status).toBe('disabled');
    expect(
      (await service.learnTurn({
        sessionId: 's1',
        turnId: 't1',
        userText: 'My favorite editor is Neovim.',
      })).status,
    ).toBe('disabled');
    expect(
      (await service.importMemories({
        sessionId: 's1',
        turnId: 't1',
        sourceLabel: 'test',
        items: [{
          statement: 'I prefer dark mode',
          predicate: 'prefers',
          temporal: 'current',
          volatility: 'durable',
          confidence: 0.9,
        }],
      })).status,
    ).toBe('disabled');
    await service.delete(before.claims[0].id);
    await service.edit(before.claims[0].id, 'changed');
    await service.clearAll();
    expect(await service.clearTier('long_term')).toBe(0);
    expect(await service.forgetCategory({ axis: 'language' })).toBe(0);

    // Dream, scheduling, consolidation and background upkeep are closed.
    expect(await service.dream()).toBeNull();
    const status = await service.dreamStatus();
    expect(status.enabled).toBe(false);
    expect(status.nextRunAt).toBeNull();
    expect(await service.processDueWork()).toEqual({ dream: null, embeddings: null });

    // Existing memories were preserved, not erased by the disabled period.
    setMemoryLearningEnabled(true);
    expect(isMemoryLearningEnabled()).toBe(true);
    const after = await service.list();
    expect(after.claims.length).toBe(before.claims.length);
    expect(after.claims.map((claim) => claim.id)).toEqual(before.claims.map((claim) => claim.id));
    const restoredRecall = await service.recall({ text: 'What language do I prefer?' });
    expect(restoredRecall.block).toContain('TypeScript');
    expect((await service.remember('I also like Go')).status).toBe('learned');
    expect((await service.list()).claims.length).toBeGreaterThan(before.claims.length);
  });

  it('does not read or write through memory service tools while disabled', async () => {
    const service = makeService();
    await service.remember('My name is Alex');
    setMemoryLearningEnabled(false);

    const search = await executeMemoryServiceTool(service, 'memory_search', { query: 'Alex' });
    expect(search?.output).toBe('No matching memories.');
    const write = await executeMemoryServiceTool(service, 'memory_write', {
      content: 'Remember that I like tea',
    });
    expect(write?.output).toContain('Memory is off');
    const list = await executeMemoryServiceTool(service, 'memory_list', {});
    expect(list?.output).toBe('No memories match that filter.');
    const dream = await executeMemoryServiceTool(service, 'memory_dream', {});
    expect(dream?.output).toContain('Dream disabled');

    setMemoryLearningEnabled(true);
    const restored = await executeMemoryServiceTool(service, 'memory_search', { query: 'Alex' });
    expect(restored?.output).toContain('Alex');
  });

  it('blocks the legacy memory tool adapter before it can touch its engine', async () => {
    const recall = vi.fn();
    const remember = vi.fn();
    const getUsage = vi.fn();
    const prune = vi.fn();
    const engine = { recall, remember, getUsage, prune } as unknown as MemoryEngine;

    setMemoryLearningEnabled(false);
    for (const [tool, args] of [
      ['memory_search', { query: 'secret' }],
      ['memory_write', { content: 'secret fact' }],
      ['memory_usage', {}],
      ['memory_prune', {}],
    ] as const) {
      const result = await executeMemoryTool(engine, tool, args as Record<string, unknown>);
      expect(result?.output).toContain('Memory & Learning is off');
    }
    expect(recall).not.toHaveBeenCalled();
    expect(remember).not.toHaveBeenCalled();
    expect(getUsage).not.toHaveBeenCalled();
    expect(prune).not.toHaveBeenCalled();
  });
});

describe('policy and browser persistence', () => {
  it('closes every policy capability when the global switch is off', () => {
    setMemoryLearningEnabled(false);
    const snapshot = captureBrowserMemoryPolicySnapshot({ memoryEnabled: true }, NOW);
    expect(snapshot.enabled).toBe(false);
    expect(snapshot.autoLearn).toBe(false);
    expect(snapshot.deepLearning).toBe(false);
    expect(snapshot.injectProfile).toBe(false);
    expect(snapshot.dreamEnabled).toBe(false);
    expect(snapshot.dreamSynthesis).toBe(false);
    expect(snapshot.dreamModelSynthesis).toBe(false);

    const policy = memoryPolicyFor(true, snapshot);
    expect(policy.recallAllowed).toBe(false);
    expect(policy.memoryToolsAllowed).toBe(false);
    expect(policy.writesAllowed).toBe(false);
    expect(policy.learnedMemoryAllowed).toBe(false);
    expect(policy.dreamAllowed).toBe(false);
    expect(policy.profileInjectionAllowed).toBe(false);
  });

  it('persists the browser toggle and restores it after a fresh module state', () => {
    setMemoryLearningEnabled(false);
    expect(window.localStorage.getItem(MEMORY_CAPABILITY_STORAGE_KEY)).toBe('false');
    expect(readBrowserMemoryPolicySnapshot(NOW).enabled).toBe(false);

    // Simulate a page reload: module memory resets, localStorage persists.
    resetMemoryCapabilityForTests(true);
    refreshMemoryLearningFromStorage();
    expect(isMemoryLearningEnabled()).toBe(false);
    expect(readBrowserMemoryPolicySnapshot(NOW).enabled).toBe(false);

    setMemoryLearningEnabled(true);
    expect(window.localStorage.getItem(MEMORY_CAPABILITY_STORAGE_KEY)).toBe('true');
    resetMemoryCapabilityForTests(false);
    refreshMemoryLearningFromStorage();
    expect(isMemoryLearningEnabled()).toBe(true);
  });
});

describe('server persistence and background paths', () => {
  it('persists the per-tenant switch in the durable store across a reload', () => {
    const dir = tempDir();
    try {
      const store = new DurableStore(dir);
      expect(store.getMemoryCapability('user-a').enabled).toBe(true);
      const saved = store.putMemoryCapability('user-a', false);
      expect(saved.enabled).toBe(false);
      store.flushSync();

      const reloaded = new DurableStore(dir);
      expect(reloaded.getMemoryCapability('user-a').enabled).toBe(false);
      expect(reloaded.getMemoryCapability('user-b').enabled).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enforces the server switch dynamically on existing services and run configs', async () => {
    const userId = `user_toggle_server_${Date.now()}`;
    setServerMemoryLearningEnabled(userId, false);
    expect(isServerMemoryLearningEnabled(userId)).toBe(false);
    expect(isMemoryLearningEnabled(userId)).toBe(false);

    const service = makeService(userId);
    expect((await service.remember('Server secret memory')).status).toBe('disabled');
    expect((await service.recall({ text: 'secret' })).reason).toBe('disabled');

    const policy = memoryPolicyFromRunConfig({ memoryEnabled: true }, userId);
    expect(policy.recallAllowed).toBe(false);
    expect(policy.lessonExtractionAllowed).toBe(false);
    expect(policy.experienceCollectionAllowed).toBe(false);

    const run = runManager.createRun({
      conversationId: `conv_toggle_${Date.now()}`,
      type: 'chat',
      input: { text: 'hello' },
      config: {
        memoryEnabled: true,
        memoryPreferences: {
          enabled: true,
          autoLearn: true,
          deepLearning: true,
          injectProfile: true,
          dreamEnabled: true,
          dreamSynthesis: true,
          dreamModelSynthesis: true,
        },
      },
    }, userId);
    expect(run.config.memoryEnabled).toBe(false);
    expect(run.config.memoryPolicySnapshot?.enabled).toBe(false);
    expect(run.config.memoryPolicySnapshot?.autoLearn).toBe(false);

    setServerMemoryLearningEnabled(userId, true);
    expect(isServerMemoryLearningEnabled(userId)).toBe(true);
    expect((await service.remember('Server public memory')).status).toBe('learned');
  });

  it('skips background intelligence maintenance for a user with memory disabled', async () => {
    const { runServerIntelligenceMaintenance } = await import('../server/jobs/intelligence-maintenance');
    const store = new MemoryIntelligenceStore();
    const experience = {
      id: 'exp_1',
      scope: 'user:disabled_bg',
      surface: 'server',
      goal: 'Fix bug',
      goalSummary: 'Fix bug',
      provider: 'openai',
      model: 'test',
      startedAt: NOW - 1_000,
      finishedAt: NOW,
      outcome: 'completed',
      verificationPassed: true,
      iterations: 1,
      replans: 0,
      toolCalls: 0,
      failures: 0,
      tools: [],
      sequence: [],
      failureSignature: null,
      feedback: 'none',
      constraints: [],
      rlm: { used: false, calls: 0, modelCalls: 0, tokens: 0, costUsd: 0 },
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      durationMs: 1_000,
      sensitivity: 'normal',
      schemaVersion: 1,
      createdAt: NOW,
    };
    await store.upsert('experiences', experience);
    const userId = 'disabled_bg';
    setServerMemoryLearningEnabled(userId, false);
    const result = await runServerIntelligenceMaintenance({ store, now: NOW });
    expect(result.scopes.find((scope) => scope.scope === `user:${userId}`)).toBeUndefined();
    setServerMemoryLearningEnabled(userId, true);
  });
});

describe('intelligence learning runtime', () => {
  it('does not recall learned facts or record learning while disabled', async () => {
    const store = new MemoryIntelligenceStore();
    await upsertFact(store, 'local', {
      key: 'language',
      value: 'TypeScript',
      confidence: 0.95,
      importance: 0.9,
      source: 'user',
    }, NOW);
    setMemoryLearningEnabled(false);

    const runtime = new IntelligenceRuntime({
      store,
      scope: 'local',
      surface: 'browser',
      provider: 'openai',
      model: 'gpt-test',
      contextWindowTokens: 8_000,
      parameters: DEFAULT_PARAMETERS,
      signal: new AbortController().signal,
      settings: { learning: true, continual: true, rsi: true, rlm: 'off', longRun: true },
      now: () => NOW,
    });

    const prepared = await runtime.prepare({
      goal: 'Which language do I use for this code?',
      toolNames: [],
      mode: 'agent',
      category: 'coding',
    });
    expect(prepared.recall).toBeNull();
    expect(prepared.promptBlock).not.toContain('TypeScript');

    const report = await runtime.finish({
      goal: 'Which language do I use for this code?',
      outcome: 'completed',
      verificationPassed: true,
      iterations: 1,
      replans: 0,
      startedAt: NOW - 100,
    });
    expect(report.experience).toBeNull();
    expect(report.consolidated).toBe(false);
    expect(report.rsi).toBeNull();
    expect(await store.list('experiences')).toHaveLength(0);
    expect(await store.list('working')).toHaveLength(0);
    expect(await store.list('lessons')).toHaveLength(0);
  });
});
