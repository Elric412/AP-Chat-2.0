import { describe, expect, it } from 'vitest';
import { validateProviderApiKey } from '../server/security/key-validator';
import type { ProviderId } from '../types/models';

describe('provider key validation', () => {
  it('fails closed for a provider it has no endpoint for', async () => {
    // The route used to cast the body straight to ProviderId, so any string
    // reached the validator's default branch and was reported as valid.
    const result = await validateProviderApiKey('not-a-provider' as ProviderId, 'sk-test');
    expect(result.valid).toBe(false);
    expect(result.message).toContain('not-a-provider');
  });

  it('rejects an empty key before contacting a provider', async () => {
    const result = await validateProviderApiKey('openai', '   ');
    expect(result.valid).toBe(false);
    expect(result.message).toBe('API key cannot be empty');
  });
});
