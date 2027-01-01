import { parseAndRepairJson } from '../agent/json-repair';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Guarantee an OpenAI-compatible `function.arguments` value is valid JSON object text.
 * Preserves already-valid JSON object strings verbatim so replayed turns stay cache-stable.
 */
export function ensureJsonArgumentsString(primary: unknown, fallback?: unknown): string {
  if (typeof primary === 'string') {
    const trimmed = primary.trim();
    if (trimmed) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (isPlainObject(parsed)) return primary;
      } catch {
        // Fall through to repair or fallback.
      }
      const repaired = parseAndRepairJson(trimmed);
      if (repaired.success && isPlainObject(repaired.parsed)) {
        try {
          return JSON.stringify(repaired.parsed);
        } catch {
          // Fall through to fallback.
        }
      }
    }
  } else if (isPlainObject(primary)) {
    try {
      return JSON.stringify(primary);
    } catch {
      // Fall through to fallback.
    }
  }

  if (fallback !== undefined && fallback !== primary) {
    return ensureJsonArgumentsString(fallback);
  }
  return '{}';
}
