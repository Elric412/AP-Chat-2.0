import type { ProviderId } from '../../types/models';

export interface KeyValidationResponse {
  valid: boolean;
  message?: string;
  status?: number;
}

export async function validateProviderApiKey(
  providerId: ProviderId,
  apiKey: string,
): Promise<KeyValidationResponse> {
  const trimmedKey = apiKey.trim();

  if (providerId === 'ollama') {
    return { valid: true, message: 'Ollama local endpoint' };
  }

  if (!trimmedKey) {
    return { valid: false, message: 'API key cannot be empty' };
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 8000);

  try {
    switch (providerId) {
      case 'google': {
        const url = `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(trimmedKey)}`;
        const res = await fetch(url, { signal: controller.signal });
        clearTimeout(timeoutId);
        if (res.ok) {
          return { valid: true, message: 'Google Gemini API key verified' };
        }
        if (res.status === 429) {
          return { valid: true, message: 'Google Gemini API key verified (currently rate-limited or quota exceeded)' };
        }
        const text = await res.text();
        if (text.toLowerCase().includes('quota') || text.toLowerCase().includes('resource_exhausted')) {
          return { valid: true, message: 'Google Gemini API key verified (quota exceeded)' };
        }
        return { valid: false, message: 'Invalid Google Gemini API key or unauthorized project', status: res.status };
      }

      case 'openai': {
        const res = await fetch('https://api.openai.com/v1/models', {
          headers: { Authorization: `Bearer ${trimmedKey}` },
          signal: controller.signal,
        });
        clearTimeout(timeoutId);
        if (res.ok) {
          return { valid: true, message: 'OpenAI API key verified' };
        }
        if (res.status === 429) {
          return { valid: true, message: 'OpenAI API key verified (rate limit or low balance)' };
        }
        if (res.status === 401) {
          return { valid: false, message: 'Invalid OpenAI API key (authentication failed)', status: 401 };
        }
        return { valid: false, message: `OpenAI verification error (${res.status})`, status: res.status };
      }

      case 'anthropic': {
        const res = await fetch('https://api.anthropic.com/v1/messages', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-api-key': trimmedKey,
            'anthropic-version': '2023-06-01',
          },
          body: JSON.stringify({
            model: 'claude-3-haiku-20240307',
            max_tokens: 1,
            messages: [{ role: 'user', content: 'test' }],
          }),
          signal: controller.signal,
        });
        clearTimeout(timeoutId);
        if (res.ok || res.status === 429 || res.status === 402 || res.status === 400) {
          return { valid: true, message: 'Anthropic Claude API key verified' };
        }
        if (res.status === 401 || res.status === 403) {
          return { valid: false, message: 'Invalid Anthropic API key', status: res.status };
        }
        return { valid: false, message: `Anthropic returned status ${res.status}`, status: res.status };
      }

      case 'groq': {
        const res = await fetch('https://api.groq.com/openai/v1/models', {
          headers: { Authorization: `Bearer ${trimmedKey}` },
          signal: controller.signal,
        });
        clearTimeout(timeoutId);
        if (res.ok || res.status === 429) {
          return { valid: true, message: 'Groq API key verified' };
        }
        if (res.status === 401) {
          return { valid: false, message: 'Invalid Groq API key', status: 401 };
        }
        return { valid: false, message: `Groq error (${res.status})`, status: res.status };
      }

      case 'openrouter': {
        const res = await fetch('https://openrouter.ai/api/v1/auth/key', {
          headers: { Authorization: `Bearer ${trimmedKey}` },
          signal: controller.signal,
        });
        clearTimeout(timeoutId);
        if (res.ok || res.status === 429) {
          return { valid: true, message: 'OpenRouter API key verified' };
        }
        if (res.status === 401) {
          return { valid: false, message: 'Invalid OpenRouter API key', status: 401 };
        }
        return { valid: false, message: `OpenRouter error (${res.status})`, status: res.status };
      }

      case 'together': {
        const res = await fetch('https://api.together.xyz/v1/models', {
          headers: { Authorization: `Bearer ${trimmedKey}` },
          signal: controller.signal,
        });
        clearTimeout(timeoutId);
        if (res.ok || res.status === 429) {
          return { valid: true, message: 'Together AI key verified' };
        }
        if (res.status === 401) {
          return { valid: false, message: 'Invalid Together AI key', status: 401 };
        }
        return { valid: false, message: `Together AI error (${res.status})`, status: res.status };
      }

      case 'mistral': {
        const res = await fetch('https://api.mistral.ai/v1/models', {
          headers: { Authorization: `Bearer ${trimmedKey}` },
          signal: controller.signal,
        });
        clearTimeout(timeoutId);
        if (res.ok || res.status === 429) {
          return { valid: true, message: 'Mistral API key verified' };
        }
        if (res.status === 401) {
          return { valid: false, message: 'Invalid Mistral API key', status: 401 };
        }
        return { valid: false, message: `Mistral error (${res.status})`, status: res.status };
      }

      case 'cohere': {
        const res = await fetch('https://api.cohere.ai/v1/models', {
          headers: { Authorization: `Bearer ${trimmedKey}` },
          signal: controller.signal,
        });
        clearTimeout(timeoutId);
        if (res.ok || res.status === 429) {
          return { valid: true, message: 'Cohere API key verified' };
        }
        if (res.status === 401) {
          return { valid: false, message: 'Invalid Cohere API key', status: 401 };
        }
        return { valid: false, message: `Cohere error (${res.status})`, status: res.status };
      }

      case 'kimi': {
        const baseUrl = trimmedKey.startsWith('sk-kimi-')
          ? 'https://api.moonshot.cn/v1/models'
          : 'https://api.moonshot.ai/v1/models';
        const res = await fetch(baseUrl, {
          headers: { Authorization: `Bearer ${trimmedKey}` },
          signal: controller.signal,
        });
        clearTimeout(timeoutId);
        if (res.ok || res.status === 429) {
          return { valid: true, message: 'Kimi Moonshot API key verified' };
        }
        if (res.status === 401) {
          return { valid: false, message: 'Invalid Kimi API key', status: 401 };
        }
        return { valid: false, message: `Kimi error (${res.status})`, status: res.status };
      }

      case 'opencode': {
        const res = await fetch('https://opencode.ai/zen/v1/models', {
          headers: { Authorization: `Bearer ${trimmedKey}` },
          signal: controller.signal,
        });
        clearTimeout(timeoutId);
        if (res.ok || res.status === 429) {
          return { valid: true, message: 'OpenCode API key verified' };
        }
        if (res.status === 401) {
          return { valid: false, message: 'Invalid OpenCode key', status: 401 };
        }
        return { valid: false, message: `OpenCode error (${res.status})`, status: res.status };
      }

      default:
        clearTimeout(timeoutId);
        // Fail closed: an unrecognised provider was never contacted, so nothing
        // verified the key. Reporting valid:true here told the user their key
        // worked when no request had been made.
        return { valid: false, message: `No validation endpoint for provider "${String(providerId)}"` };
    }
  } catch (err: unknown) {
    clearTimeout(timeoutId);
    const msg = err instanceof Error ? err.message : String(err);
    if ((err as { name?: string }).name === 'AbortError') {
      return { valid: false, message: 'Validation timed out connecting to provider' };
    }
    return { valid: false, message: `Connection error: ${msg}` };
  }
}
