import { describe, it, expect } from 'vitest';

import type { ProviderAdapter, StreamRequest } from '../adapters/types';
import type { NormalizedStreamEvent } from '../types/adapters';
import type { InferenceParameters } from '../types/parameters';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';
import type { AgentPersonalityConfig } from '../types/system-prompts';
import {
  PERSONALITY_HEADER,
  compilePersonalization,
  generatePersonalityDirective,
  withPersonalization,
} from '../personalization/personalization';
import { createResearchModel } from '../research/model-adapter';
import { buildSystemPrompt as buildSwarmPrompt, defaultSwarmConfig } from '../swarm/orchestrator';

const PERSONALITY: AgentPersonalityConfig = {
  formality: 'formal',
  creativity: 'analytical',
  verbosity: 'concise',
  tone: 'direct',
  preset: 'executive',
};

function adapter(seen: StreamRequest[]): ProviderAdapter {
  return {
    providerId: 'openai' as ProviderAdapter['providerId'],
    async validateKey() {
      return true;
    },
    async *stream(_apiKey: string, request: StreamRequest) {
      seen.push(request);
      yield { type: 'delta_text', content: 'ok' } as NormalizedStreamEvent;
    },
  };
}

const parameters: InferenceParameters = {
  ...DEFAULT_PARAMETERS,
  temperature: 0.2,
  maxOutputTokens: 500,
  topP: 0.9,
};

function systemTextOf(request: StreamRequest): string {
  const system = request.messages.find((message) => message.role === 'system');
  return (system?.content ?? [])
    .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
    .map((part) => part.text)
    .join('\n');
}

describe('personalization compilation', () => {
  it('appends the trait directive after the user instructions', () => {
    const compiled = compilePersonalization({
      personality: PERSONALITY,
      globalPrompt: 'You are an expert engineer.',
    });

    expect(compiled.scope).toBe('global');
    expect(compiled.instructions).toBe('You are an expert engineer.');
    expect(compiled.text).toContain('You are an expert engineer.');
    expect(compiled.text).toContain(PERSONALITY_HEADER);
    expect(compiled.text).toContain('formal');
    expect(compiled.text).toContain('straight to the point');
    // Instructions come first so a trait cannot precede what the user typed.
    expect(compiled.text.indexOf('You are an expert engineer.'))
      .toBeLessThan(compiled.text.indexOf(PERSONALITY_HEADER));
  });

  it('lets a conversation override replace the global instructions without merging them', () => {
    const compiled = compilePersonalization({
      personality: PERSONALITY,
      globalPrompt: 'Global instructions.',
      conversationPrompt: 'Conversation instructions.',
    });

    expect(compiled.scope).toBe('conversation');
    expect(compiled.text).toContain('Conversation instructions.');
    expect(compiled.text).not.toContain('Global instructions.');
  });

  it('ignores a conversation override when the surface has no conversation', () => {
    const compiled = compilePersonalization({
      personality: PERSONALITY,
      globalPrompt: 'Global instructions.',
      conversationPrompt: 'Conversation instructions.',
      allowConversationPrompt: false,
    });

    expect(compiled.scope).toBe('global');
    expect(compiled.text).toContain('Global instructions.');
    expect(compiled.text).not.toContain('Conversation instructions.');
  });

  it('still compiles the traits when the user wrote no instructions', () => {
    const compiled = compilePersonalization({ personality: PERSONALITY });
    expect(compiled.scope).toBe('none');
    expect(compiled.text).toBe(generatePersonalityDirective(PERSONALITY));
  });

  it('keeps a surface’s own rules after the user’s block', () => {
    const text = withPersonalization('Never invent citations.', 'Be concise.');
    expect(text).toBe('Be concise.\n\nNever invent citations.');
    expect(withPersonalization('Never invent citations.', '')).toBe('Never invent citations.');
  });
});

describe('research mode receives personalization', () => {
  it('puts the user traits and instructions in the advisor system message', async () => {
    const seen: StreamRequest[] = [];
    const personalization = compilePersonalization({
      personality: PERSONALITY,
      globalPrompt: 'You are my research assistant.',
    }).text;
    const model = createResearchModel({
      adapter: adapter(seen),
      apiKey: 'test-key',
      modelId: 'test-model',
      parameters,
      personalization,
    });

    await model.complete({
      system: 'You write research summaries. Never add facts.',
      prompt: 'Summarise.',
    });

    const system = systemTextOf(seen[0]);
    expect(system).toContain('You are my research assistant.');
    expect(system).toContain('Be concise and direct');
    // The advisor's own citation rule survives, after the user's block.
    expect(system).toContain('Never add facts.');
    expect(system.indexOf('You are my research assistant.'))
      .toBeLessThan(system.indexOf('Never add facts.'));
  });

  it('leaves the advisor system text unchanged when the user has no preferences', async () => {
    const seen: StreamRequest[] = [];
    const model = createResearchModel({
      adapter: adapter(seen),
      apiKey: 'test-key',
      modelId: 'test-model',
      parameters,
      personalization: '',
    });

    await model.complete({ system: 'You write research summaries.', prompt: 'Summarise.' });
    expect(systemTextOf(seen[0])).toBe('You write research summaries.');
  });
});

describe('swarm sub-agents receive personalization', () => {
  it('places the user block above skill technique and below the task', () => {
    const skill = {
      id: 'skill-1',
      name: 'Analyst',
      instructions: 'ALWAYS produce a table.',
    } as unknown as Parameters<typeof buildSwarmPrompt>[0];
    const prompt = buildSwarmPrompt(
      skill,
      'Researcher',
      'You are a specialist researcher.',
      'TOOL RULES',
      '',
      [],
      compilePersonalization({
        personality: PERSONALITY,
        globalPrompt: 'Answer in my voice.',
      }).text,
    );

    expect(prompt).toContain('Answer in my voice.');
    expect(prompt).toContain('Be concise and direct');
    expect(prompt.indexOf('You are a specialist researcher.'))
      .toBeLessThan(prompt.indexOf('Answer in my voice.'));
    expect(prompt.indexOf('Answer in my voice.'))
      .toBeLessThan(prompt.indexOf('Selected specialist skill'));
    // Tool policy is untouched and last.
    expect(prompt.indexOf('TOOL RULES')).toBeGreaterThan(prompt.indexOf('Selected specialist skill'));
  });

  it('carries the personalization into the default orchestrator config', () => {
    const withUser = defaultSwarmConfig('openai', 'test-model', { personalization: 'Be concise.' });
    const withoutUser = defaultSwarmConfig('openai', 'test-model');

    expect(withUser.personalization).toBe('Be concise.');
    expect(withoutUser.personalization).toBeNull();
  });

  it('renders no user section when the user has no preferences', () => {
    const prompt = buildSwarmPrompt(null, 'Researcher', null, 'TOOL RULES', '', [], '');
    expect(prompt).not.toContain("The user's instructions");
    expect(prompt).toContain('TOOL RULES');
  });
});
