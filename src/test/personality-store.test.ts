// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from 'vitest';
import { useAppStore } from '../store';
import {
  generatePersonalityDirective,
  DEFAULT_PERSONALITY_CONFIG,
} from '../store/system-prompts-slice';

describe('Agent Personality & System Prompts Store', () => {
  beforeEach(() => {
    useAppStore.getState().resetPersonalityConfig();
    useAppStore.getState().setGlobalSystemPrompt('');
  });

  it('initializes with default personality traits', () => {
    const config = useAppStore.getState().personalityConfig;
    expect(config.formality).toBe('balanced');
    expect(config.creativity).toBe('balanced');
    expect(config.verbosity).toBe('balanced');
    expect(config.tone).toBe('friendly');
    expect(config.preset).toBe('default');
  });

  it('updates personality traits and marks preset as custom', () => {
    useAppStore.getState().setPersonalityConfig({
      formality: 'formal',
      verbosity: 'concise',
      preset: 'custom',
    });

    const config = useAppStore.getState().personalityConfig;
    expect(config.formality).toBe('formal');
    expect(config.verbosity).toBe('concise');
    expect(config.creativity).toBe('balanced');
    expect(config.preset).toBe('custom');
  });

  it('generates accurate directive for formal, analytical, concise traits', () => {
    const directive = generatePersonalityDirective({
      formality: 'formal',
      creativity: 'analytical',
      verbosity: 'concise',
      tone: 'direct',
      preset: 'executive',
    });

    expect(directive).toContain('formal');
    expect(directive).toContain('analytical');
    expect(directive).toContain('concise');
    expect(directive).toContain('straight to the point');
  });

  it('synthesizes personality traits into effective system prompt', () => {
    useAppStore.getState().setGlobalSystemPrompt('You are an expert engineer.');
    useAppStore.getState().setPersonalityConfig({
      formality: 'formal',
      verbosity: 'concise',
    });

    const effective = useAppStore.getState().getEffectiveSystemPrompt();
    expect(effective).toContain('You are an expert engineer.');
    expect(effective).toContain('[Personality & Style Directives]');
    expect(effective).toContain('formal');
    expect(effective).toContain('concise');
  });

  it('resets personality preferences to default', () => {
    useAppStore.getState().setPersonalityConfig({
      formality: 'casual',
      creativity: 'creative',
      tone: 'humorous',
    });

    useAppStore.getState().resetPersonalityConfig();
    const config = useAppStore.getState().personalityConfig;
    expect(config).toEqual(DEFAULT_PERSONALITY_CONFIG);
  });
});
