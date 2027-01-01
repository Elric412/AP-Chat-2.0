/**
 * Native tool serialization — converts our ToolDefinition into the exact
 * per-provider function-calling schema so models emit STRUCTURED tool calls
 * (never free-text protocols they invent).
 */

import type { ToolDefinition } from '../types/tools';

export interface SerializedTool {
  /** Provider-specific wire format, ready to merge into the request body. */
  wire: Record<string, unknown>;
}

const openAiToolCache = new WeakMap<ToolDefinition, Record<string, unknown>>();
const anthropicToolCache = new WeakMap<ToolDefinition, Record<string, unknown>>();
const googleDeclCache = new WeakMap<ToolDefinition, { value: Record<string, unknown> }>();

// Empty object nodes omit `parameters` at depth 0 but coerce to string at depth > 0.
const geminiRootSchemaCache = new WeakMap<object, { value: unknown }>();
const geminiNestedSchemaCache = new WeakMap<object, { value: unknown }>();

/** OpenAI / OpenAI-compatible (Mistral, Groq, Together, Ollama, OpenRouter, Kimi). */
export function toOpenAITool(def: ToolDefinition): Record<string, unknown> {
  let cached = openAiToolCache.get(def);
  if (!cached) {
    cached = {
      type: 'function',
      function: {
        name: def.name,
        description: def.description,
        parameters: def.parameters,
      },
    };
    openAiToolCache.set(def, cached);
  }
  return { ...cached };
}

/** Anthropic Messages API. */
export function toAnthropicTool(def: ToolDefinition): Record<string, unknown> {
  let cached = anthropicToolCache.get(def);
  if (!cached) {
    cached = {
      name: def.name,
      description: def.description,
      input_schema: def.parameters,
    };
    anthropicToolCache.set(def, cached);
  }
  return { ...cached };
}

/**
 * Schema keywords Gemini rejects. It validates the declaration strictly, so a
 * JSON-Schema keyword it does not implement fails the whole request.
 */
const GEMINI_UNSUPPORTED_SCHEMA_KEYS = new Set([
  '$schema',
  '$id',
  '$comment',
  '$defs',
  'definitions',
  '$ref',
  'additionalProperties',
  'patternProperties',
  'unevaluatedProperties',
  'propertyNames',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'contentMediaType',
  'contentEncoding',
  'strict',
  'default',
  'examples',
  'const',
  'deprecated',
  'readOnly',
  'writeOnly',
]);

/**
 * Make a schema acceptable to Gemini's functionDeclarations.
 *
 * Google rejects `OBJECT` nodes whose `properties` are empty or missing, so
 * parameterless tool roots omit `parameters` while nested untyped objects
 * become JSON-object strings (parsed back by `coerceScalar`).
 */
export function sanitizeGeminiSchema(value: unknown, depth = 0): unknown {
  if (Array.isArray(value)) return value.map((entry) => sanitizeGeminiSchema(entry, depth));
  if (!value || typeof value !== 'object') return value;

  const cache = depth === 0 ? geminiRootSchemaCache : geminiNestedSchemaCache;
  const hit = cache.get(value);
  if (hit) return hit.value;

  const raw = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};

  for (const [key, entry] of Object.entries(raw)) {
    if (GEMINI_UNSUPPORTED_SCHEMA_KEYS.has(key)) continue;
    if (key === 'properties' && entry && typeof entry === 'object' && !Array.isArray(entry)) {
      const props: Record<string, unknown> = {};
      for (const [propName, propSchema] of Object.entries(entry as Record<string, unknown>)) {
        const sanitizedProp = sanitizeGeminiSchema(propSchema, depth + 1);
        if (sanitizedProp !== undefined) props[propName] = sanitizedProp;
      }
      out.properties = props;
      continue;
    }
    if (key === 'items') {
      const sanitizedItems = sanitizeGeminiSchema(entry, depth + 1);
      if (sanitizedItems !== undefined) out.items = sanitizedItems;
      continue;
    }
    if (key === 'type' && Array.isArray(entry)) {
      const nonNull = entry.filter((t) => t !== 'null');
      out.type = nonNull[0] ?? 'string';
      if (entry.includes('null')) out.nullable = true;
      continue;
    }
    out[key] = sanitizeGeminiSchema(entry, depth);
  }

  let result: unknown = out;
  if (out.type === 'object') {
    const properties = out.properties;
    const hasProperties = Boolean(properties)
      && typeof properties === 'object'
      && Object.keys(properties as Record<string, unknown>).length > 0;
    if (!hasProperties) {
      delete out.properties;
      delete out.required;
      if (depth === 0) {
        result = undefined;
      } else {
        const desc = typeof out.description === 'string' ? out.description.trim() : '';
        result = {
          type: 'string',
          description: desc
            ? `${desc} (Serialize as a valid JSON object string.)`
            : 'JSON object serialized as a string.',
        };
      }
    } else if (Array.isArray(out.required) && out.required.length === 0) {
      delete out.required;
    }
  }

  cache.set(value, { value: result });
  return result;
}

function toGoogleFunctionDeclaration(def: ToolDefinition): Record<string, unknown> {
  let cached = googleDeclCache.get(def);
  if (!cached) {
    const parameters = sanitizeGeminiSchema(def.parameters, 0);
    cached = {
      value: {
        name: def.name,
        description: def.description,
        ...(parameters !== undefined ? { parameters } : {}),
      },
    };
    googleDeclCache.set(def, cached);
  }
  return { ...cached.value };
}

/** Google Gemini — a single functionDeclarations wrapper. */
export function toGoogleFunctionDeclarations(defs: ToolDefinition[]): Record<string, unknown> {
  return {
    functionDeclarations: defs.map(toGoogleFunctionDeclaration),
  };
}
