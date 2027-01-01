import { describe, it, expect, beforeEach } from 'vitest';
import {
  DEFAULT_SWARM_PREFERENCES,
  MAX_SWARM_AGENTS,
  MIN_SWARM_AGENTS,
  buildSwarmConfigOverrides,
  clampSwarmAgentCount,
  clampSwarmRetries,
  normalizeSwarmPreferences,
} from '../swarm/preferences';
import { useAppStore } from '../store';

describe('swarm preferences & runtime config mapping', () => {
  beforeEach(() => {
    if (typeof localStorage !== 'undefined') localStorage.clear();
    useAppStore.getState().resetSwarmPreferences();
  });

  it('clamps agent count and retries within system bounds', () => {
    expect(clampSwarmAgentCount(0)).toBe(MIN_SWARM_AGENTS);
    expect(clampSwarmAgentCount(99)).toBe(MAX_SWARM_AGENTS);
    expect(clampSwarmAgentCount(4.6)).toBe(5);
    expect(clampSwarmRetries(-2)).toBe(0);
    expect(clampSwarmRetries(10)).toBe(3);
  });

  it('normalizes unknown models and invalid values safely', () => {
    const normalized = normalizeSwarmPreferences({
      agentCountMode: 'custom',
      customAgentCount: 14,
      plannerModelId: 'non-existent-model',
      workerModelId: 'claude-sonnet-5.5',
      executionMode: 'legacy',
      maxRetriesPerTask: 9,
    });

    expect(normalized.agentCountMode).toBe('custom');
    expect(normalized.customAgentCount).toBe(MAX_SWARM_AGENTS);
    expect(normalized.plannerModelId).toBeNull();
    expect(normalized.workerModelId).toBe('claude-sonnet-5.5');
    expect(normalized.executionMode).toBe('legacy');
    expect(normalized.maxRetriesPerTask).toBe(3);
  });

  it('builds auto vs custom orchestrator config overrides with role models', () => {
    const autoCfg = buildSwarmConfigOverrides(
      { ...DEFAULT_SWARM_PREFERENCES, agentCountMode: 'auto' },
      'google',
      'gemini-3.1-flash-lite',
    );
    expect(autoCfg.targetAgentCount).toBeUndefined();
    expect(autoCfg.decomposeModel).toEqual({ provider: 'google', model: 'gemini-3.1-flash-lite' });

    const customCfg = buildSwarmConfigOverrides(
      {
        ...DEFAULT_SWARM_PREFERENCES,
        agentCountMode: 'custom',
        customAgentCount: 6,
        plannerModelId: 'gpt-6.1-sol',
        workerModelId: 'claude-sonnet-5.5',
        enableVerification: false,
        enableAdaptiveReplanning: true,
        maxRetriesPerTask: 1,
      },
      'google',
      'gemini-3.1-flash-lite',
    );

    expect(customCfg.targetAgentCount).toBe(6);
    expect(customCfg.maxConcurrency).toBe(6);
    expect(customCfg.oqr?.partition?.maxBranches).toBe(6);
    expect(customCfg.decomposeModel).toEqual({ provider: 'openai', model: 'gpt-6.1-sol' });
    expect(customCfg.synthesizeModel).toEqual({ provider: 'anthropic', model: 'claude-sonnet-5.5' });
    expect(customCfg.enableVerification).toBe(false);
    expect(customCfg.enableAdaptiveReplanning).toBe(true);
    expect(customCfg.maxRetriesPerTask).toBe(1);
  });

  it('persists swarmPreferences updates and keeps forceSwarm synced in store', () => {
    useAppStore.getState().setSwarmPreferences({
      agentCountMode: 'custom',
      customAgentCount: 5,
      forceSwarm: false,
      plannerModelId: 'gpt-6-astra',
    });

    const state = useAppStore.getState();
    expect(state.swarmPreferences.agentCountMode).toBe('custom');
    expect(state.swarmPreferences.customAgentCount).toBe(5);
    expect(state.forceSwarm).toBe(false);

    state.resetSwarmPreferences();
    expect(useAppStore.getState().swarmPreferences).toEqual(DEFAULT_SWARM_PREFERENCES);
    expect(useAppStore.getState().forceSwarm).toBe(DEFAULT_SWARM_PREFERENCES.forceSwarm);
  });
});
