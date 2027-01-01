// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { MODEL_REGISTRY, resolveModelEntry } from '../constants/model-registry';
import { DEFAULT_COMPOSER_MODELS, useComposerModels } from '../lib/model-catalog';
import { createElement } from 'react';
import { renderHook, render } from '@testing-library/react';
import { ProviderIcon } from '../components/models/ProviderIcon';

describe('retired saved models', () => {
  it('falls back for a saved id that no longer exists', () => {
    for (const id of ['stealth/ox-alpha', 'nex-agi/nex-n2-pro:free', 'gpt-6.1-astra']) {
      const resolved = resolveModelEntry(id);
      expect(resolved.fellBack, id).toBe(true);
      expect(resolved.requestedId).toBe(id);
      expect(resolved.model.id, id).not.toBe(id);
      expect(MODEL_REGISTRY.some((model) => model.id === resolved.model.id)).toBe(true);
    }
  });

  it('keeps the provider usable when it falls back', () => {
    const ox = resolveModelEntry('stealth/ox-alpha', 'openrouter');
    expect(ox.fellBack).toBe(true);
    expect(ox.model.providerId).toBe('openrouter');
    expect(ox.model.isLegacy).toBeFalsy();

    const astra = resolveModelEntry('gpt-6.1-astra', 'openai');
    expect(astra.model.providerId).toBe('openai');
  });

  it('leaves a valid id untouched', () => {
    const resolved = resolveModelEntry('claude-fable-5.2', 'anthropic');
    expect(resolved.fellBack).toBe(false);
    expect(resolved.model.id).toBe('claude-fable-5.2');
  });

  it('resolves an empty id to the default instead of throwing', () => {
    const resolved = resolveModelEntry(null);
    expect(resolved.model.id).toBe('gemini-3.1-flash-lite');
  });
});

describe('MODEL_REGISTRY internal consistency', () => {
  it('has unique model ids', () => {
    const ids = MODEL_REGISTRY.map((model) => model.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('declares a coherent context and output window for every model', () => {
    for (const model of MODEL_REGISTRY) {
      expect(model.contextWindow, `${model.id} contextWindow`).toBeGreaterThan(0);
      expect(model.maxOutputTokens, `${model.id} maxOutputTokens`).toBeGreaterThan(0);
      expect(model.maxOutputTokens, `${model.id} output exceeds context`).toBeLessThanOrEqual(model.contextWindow);
    }
  });

  it('keeps declared sampling defaults inside provider ranges', () => {
    for (const model of MODEL_REGISTRY) {
      const { temperature, topP } = model.defaultSafeParams;
      if (temperature !== undefined && temperature !== null) {
        expect(temperature, `${model.id} temperature`).toBeGreaterThanOrEqual(0);
        expect(temperature, `${model.id} temperature`).toBeLessThanOrEqual(2);
      }
      if (topP !== undefined && topP !== null) {
        expect(topP, `${model.id} topP`).toBeGreaterThan(0);
        expect(topP, `${model.id} topP`).toBeLessThanOrEqual(1);
      }
    }
  });

  it('keeps numeric thinking levels inside their declared budget bounds', () => {
    for (const model of MODEL_REGISTRY) {
      const config = model.thinkingConfig;
      if (!config) continue;
      for (const [level, value] of Object.entries(config.levels)) {
        if (typeof value !== 'number') continue;
        expect(value, `${model.id} ${level}`).toBeGreaterThan(0);
        if (config.minBudgetTokens !== undefined) {
          expect(value, `${model.id} ${level} below minBudgetTokens`).toBeGreaterThanOrEqual(config.minBudgetTokens);
        }
        if (config.maxBudgetTokens !== undefined) {
          expect(value, `${model.id} ${level} above maxBudgetTokens`).toBeLessThanOrEqual(config.maxBudgetTokens);
        }
      }
    }
  });

  it('only declares a thinking config alongside the thinking capability', () => {
    for (const model of MODEL_REGISTRY) {
      if (model.thinkingConfig) {
        expect(model.capabilities.supportsThinking, `${model.id} has a thinking config but not the capability`).toBe(true);
      }
    }
  });
});

describe('MODEL_REGISTRY updates and legacy categorization', () => {
  it('includes active new flagship models', () => {
    const ids = MODEL_REGISTRY.map((m) => m.id);

    // Google active flagships
    expect(ids).toContain('gemini-4-argon');
    expect(ids).toContain('gemini-4-hydrogen');
    expect(ids).toContain('gemini-3.8-flash');
    expect(ids).toContain('gemini-3.1-pro-preview');
    expect(ids).toContain('gemini-3.1-flash-lite');
    expect(ids).toContain('gemini-nano-banana-2.1');
    expect(ids).toContain('gemini-3.1-flash-lite-image');
    expect(ids).toContain('gemini-3-pro-image');
    expect(ids).toContain('gemini-3.8-live');

    // OpenAI latest models
    expect(ids).toContain('gpt-6-astra');
    expect(ids).toContain('gpt-6.1-sol');
    expect(ids).toContain('gpt-6-luna');

    // Anthropic latest models
    expect(ids).toContain('claude-fable-5.2');
    expect(ids).toContain('claude-opus-5.5');
    expect(ids).toContain('claude-sonnet-5.5');
    expect(ids).toContain('claude-haiku-5.5');

    // DeepSeek latest model
    expect(ids).toContain('deepseek/deepseek-v4.1-flash-1017');

    // Kimi latest models
    expect(ids).toContain('moonshotai/kimi-k3');
    expect(ids).toContain('moonshotai/kimi-k3.1-pro');
    expect(ids).toContain('moonshotai/kimi-k2.8');

    // Free OpenRouter additions
    expect(ids).toContain('inclusionai/ling-3.2-flash:free');
    expect(ids).toContain('perplexity/pplx-decider-v1.3:free');
    expect(ids).toContain('baidu/ernie-5.5-flash-preview:free');
    expect(ids).toContain('meta/muse-ember-1.1:free');
    expect(ids).toContain('prime-intellect/intellect-4:free');
    expect(ids).toContain('z-ai/glm-5.3:free');
    expect(ids).toContain('liquid/lfm-3-1.7b:free');

    const muse = MODEL_REGISTRY.find((m) => m.id === 'meta/muse-ember-1.1:free');
    expect(muse?.providerId).toBe('openrouter');
    expect(muse?.isFreeTier).toBe(false);
    expect(muse?.displayName).toBe('Muse Ember 1.1');
    expect(muse?.pricing).toEqual({ inputPerMillionTokens: 0, outputPerMillionTokens: 0 });
    expect(muse?.thinkingConfig?.parameterName).toBe('reasoning_effort');
    expect(muse?.capabilities.supportsThinking).toBe(true);

    for (const id of [
      'meta/muse-ember-1.1:free',
      'baidu/ernie-5.5-flash-preview:free',
      'inclusionai/ling-3.2-flash:free',
      'tencent/hy3:free',
    ]) {
      const entry = MODEL_REGISTRY.find((m) => m.id === id);
      expect(entry?.isFreeTier, id).toBe(false);
      expect(entry?.displayName, id).not.toMatch(/\(free\)/i);
    }

    for (const id of [
      'prime-intellect/intellect-4:free',
      'z-ai/glm-5.3:free',
      'liquid/lfm-3-1.7b:free',
    ]) {
      const entry = MODEL_REGISTRY.find((m) => m.id === id);
      expect(entry?.providerId, id).toBe('openrouter');
      expect(entry?.isFreeTier, id).toBe(true);
      expect(entry?.pricing.inputPerMillionTokens, id).toBe(0);
      expect(entry?.pricing.outputPerMillionTokens, id).toBe(0);
      expect(entry?.isLegacy, id).toBe(false);
    }
    expect(MODEL_REGISTRY.find((m) => m.id === 'liquid/lfm-3-1.7b:free')?.family).toBe('Liquid');
    expect(MODEL_REGISTRY.find((m) => m.id === 'z-ai/glm-5.3:free')?.family).toBe('GLM');

    // GLM latest models
    expect(ids).toContain('z-ai/glm-5.3');
    expect(ids).toContain('z-ai/glm-5.3-flash');

    // Minimax latest models
    expect(ids).toContain('minimax/minimax-m3.1-flash');
    expect(ids).toContain('minimax/minimax-m3');
  });

  it('correctly sets isLegacy: false on modern flagship models', () => {
    const activeIds = [
      'gemini-4-argon',
      'gemini-3.8-flash',
      'gemini-3.1-pro-preview',
      'gemini-3.1-flash-lite',
      'gemini-nano-banana-2.1',
      'gpt-6-astra',
      'gpt-6.1-sol',
      'gpt-6-luna',
      'claude-fable-5.2',
      'claude-opus-5.5',
      'claude-sonnet-5.5',
      'claude-haiku-5.5',
      'deepseek/deepseek-v4.1-flash-1017',
      'moonshotai/kimi-k3',
      'moonshotai/kimi-k2.8',
      'z-ai/glm-5.3',
      'z-ai/glm-5.3:free',
      'z-ai/glm-5.3-flash',
      'prime-intellect/intellect-4:free',
      'liquid/lfm-3-1.7b:free',
      'minimax/minimax-m3.1-flash',
      'minimax/minimax-m3',
    ];

    for (const id of activeIds) {
      const model = MODEL_REGISTRY.find((m) => m.id === id);
      expect(model, `Expected model ${id} to exist`).toBeDefined();
      expect(model?.isLegacy, `Expected model ${id} to not be legacy`).toBeFalsy();
      expect(model?.deprecated, `Expected model ${id} to not be deprecated`).toBeFalsy();
    }
  });

  it('correctly puts older models into legacy section', () => {
    const legacyIds = [
      // Older Google
      'gemini-3.7-flash',
      'gemini-3.6-flash',
      'gemini-3-pro-preview',
      'gemini-2.5-pro',
      'gemini-2.5-flash',
      'gemini-2.0-flash',
      'imagen-3.0-generate-002',
      // Older OpenAI
      'gpt-5.6-sol-pro',
      'gpt-5.5',
      'gpt-5.4-2026-03',
      'gpt-5.3-codex-2026-02',
      'gpt-5.3-chat-2026-02',
      'o4-mini',
      'o3-pro',
      'gpt-4.1-2025-04-14',
      'gpt-4o',
      'gpt-4o-mini',
      'o1',
      'o1-mini',
      'o3-2025-04-16',
      // Older Anthropic
      'claude-fable-5.1',
      'claude-opus-4.8',
      'claude-sonnet-5',
      'claude-opus-4-6',
      'claude-sonnet-4-6-20260301',
      'claude-haiku-4-5',
      'claude-3-7-sonnet',
      'claude-3-5-sonnet',
      'claude-3-5-haiku',
      // Older DeepSeek
      'deepseek/deepseek-v4-pro',
      'deepseek/deepseek-v4-flash',
      '~deepseek/deepseek-v4-flash-latest',
      // Older Kimi
      'moonshotai/kimi-k2.7-code',
      'moonshotai/kimi-k2.6',
      'kimi-for-coding',
      // Older Minimax
      'minimax/minimax-m3:free',
      // Older open models
      'llama-3.3-70b-versatile',
      'deepseek-r1-distill-llama-70b',
      'deepseek-ai/DeepSeek-R1',
      'deepseek-ai/DeepSeek-V3',
      'Qwen/Qwen2.5-72B-Instruct-Turbo',
    ];

    for (const id of legacyIds) {
      const model = MODEL_REGISTRY.find((m) => m.id === id);
      expect(model, `Expected legacy model ${id} to exist in registry`).toBeDefined();
      const isLegacyOrDeprecated = Boolean(model?.isLegacy || model?.deprecated);
      expect(isLegacyOrDeprecated, `Expected model ${id} to be marked legacy or deprecated`).toBe(true);
    }
  });

  it('configures Gemini 4 Argon with thinkingLevel parameter', () => {
    const argon = MODEL_REGISTRY.find((m) => m.id === 'gemini-4-argon');
    expect(argon).toBeDefined();
    expect(argon?.thinkingConfig?.parameterName).toBe('thinkingLevel');
    expect(argon?.thinkingConfig?.levels.low).toBe('low');
    expect(argon?.thinkingConfig?.levels.high).toBe('high');
  });

  it('DEFAULT_COMPOSER_MODELS includes Max (Argon) and Image (Nano Banana 2.1)', () => {
    const maxModel = DEFAULT_COMPOSER_MODELS.find((m) => m.key === 'Max');
    expect(maxModel).toBeDefined();
    expect(maxModel?.fullName).toBe('Gemini 4 Argon');

    const imageModel = DEFAULT_COMPOSER_MODELS.find((m) => m.key === 'Image');
    expect(imageModel).toBeDefined();
    expect(imageModel?.fullName).toBe('Nano Banana 2.1');

    const fastModel = DEFAULT_COMPOSER_MODELS.find((m) => m.key === 'Fast');
    expect(fastModel).toBeDefined();
    expect(fastModel?.fullName).toBe('Gemini 3.1 Flash Lite');

    const heavyModel = DEFAULT_COMPOSER_MODELS.find((m) => m.key === 'Heavy');
    expect(heavyModel).toBeDefined();
    expect(heavyModel?.fullName).toBe('Gemini 3.1 Pro');
  });

  it('useComposerModels merges default models with registry models with proper legacy flags', () => {
    const { result } = renderHook(() => useComposerModels());
    const models = result.current;

    const argon = models.find((m) => m.key === 'gemini-4-argon');
    expect(argon).toBeDefined();
    expect(argon?.legacy).toBeFalsy();

    const gemini37 = models.find((m) => m.key === 'gemini-3.7-flash');
    expect(gemini37).toBeDefined();
    expect(gemini37?.legacy).toBe(true);
  });

  it('renders custom brand SVGs for Prime Intellect and Muse families', () => {
    const prime = render(createElement(ProviderIcon, { providerId: 'openrouter', family: 'Prime Intellect', size: 16 }));
    const primeSvg = prime.container.querySelector('svg');
    expect(primeSvg?.getAttribute('viewBox')).toBe('0 0 512 326.1');
    expect(primeSvg?.querySelector('metadata')).toBeNull();
    prime.unmount();

    const muse = render(createElement(ProviderIcon, { providerId: 'openrouter', family: 'Muse', size: 16 }));
    const museSvg = muse.container.querySelector('svg');
    expect(museSvg?.getAttribute('viewBox')).toBe('0 0 256 171');
    expect(museSvg?.querySelectorAll('linearGradient')).toHaveLength(2);
    muse.unmount();
  });
});
