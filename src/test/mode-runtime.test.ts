/**
 * Mode runtime contracts.
 *
 * Every mode must have a distinct execution strategy, not just a different
 * label. These assertions are the contract: Chat is one request with no
 * intelligence/verification machinery, Agent keeps the loop, verification and
 * intelligence, Research and Swarm own their own runtimes.
 */
import { describe, expect, it } from 'vitest';
import {
  MODE_RUNTIME_PROFILES,
  isSingleRequestChat,
  modeRuntimeProfile,
} from '../lib/mode-runtime';
import { INTERACTION_MODES } from '../lib/interaction-modes';

describe('mode runtime profiles', () => {
  it('declares exactly one profile per composer mode', () => {
    expect(Object.keys(MODE_RUNTIME_PROFILES).sort()).toEqual(
      INTERACTION_MODES.map((mode) => mode.id).sort(),
    );
  });

  it('gives every mode a distinct runtime', () => {
    const runtimes = Object.values(MODE_RUNTIME_PROFILES).map((profile) => profile.runtime);
    expect(new Set(runtimes).size).toBe(runtimes.length);
  });

  it('keeps Chat lightweight: lazy tools, one request, no intelligence or gate', () => {
    const chat = modeRuntimeProfile('chat');

    expect(chat.runtime).toBe('chat');
    expect(chat.toolExposure).toBe('lazy');
    expect(chat.singleRequest).toBe(true);
    expect(chat.intelligence).toBe(false);
    expect(chat.watchdog).toBe(false);
    expect(chat.scout).toBe(false);
    expect(chat.verification).toBe('off');
    expect(chat.status).toBe('lightweight');
  });

  it('keeps Agent a full task runtime: loop, verification, intelligence, failover', () => {
    const agent = modeRuntimeProfile('agent');

    expect(agent.runtime).toBe('agent');
    expect(agent.singleRequest).toBe(false);
    expect(agent.intelligence).toBe(true);
    expect(agent.watchdog).toBe(true);
    expect(agent.scout).toBe(true);
    expect(agent.verification).toBe('when-mutated');
    expect(agent.toolExposure).toBe('full');
  });

  it('gives Research and Swarm their own runtimes rather than the chat path', () => {
    for (const mode of ['research', 'swarm'] as const) {
      const profile = modeRuntimeProfile(mode);
      expect(profile.runtime).toBe(mode);
      expect(profile.singleRequest).toBe(false);
      expect(profile.toolExposure).toBe('full');
    }
    expect(modeRuntimeProfile('research').status).toBe('research-timeline');
    expect(modeRuntimeProfile('swarm').status).toBe('orchestration');
  });
});

describe('single-request chat decision', () => {
  it('takes the fast path for a tool-less Chat turn', () => {
    expect(isSingleRequestChat({ mode: 'chat', toolCount: 0, agentMode: false })).toBe(true);
  });

  it('uses the loop as soon as a tool is on the wire', () => {
    expect(isSingleRequestChat({ mode: 'chat', toolCount: 1, agentMode: false })).toBe(false);
  });

  it('uses the loop when the Agent toggle turns Chat into a tool loop', () => {
    expect(isSingleRequestChat({ mode: 'chat', toolCount: 0, agentMode: true })).toBe(false);
  });

  it('never takes the chat path for another mode, even with no tools', () => {
    for (const mode of ['agent', 'research', 'swarm'] as const) {
      expect(isSingleRequestChat({ mode, toolCount: 0, agentMode: false })).toBe(false);
    }
  });
});
