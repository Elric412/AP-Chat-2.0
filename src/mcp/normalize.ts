/**
 * Normalization of remote MCP metadata into local, deterministic shapes.
 *
 * Three rules drive this module:
 *
 *   1. The remote name is preserved verbatim as `remoteName`; the local name is
 *      a deterministic namespace so two servers cannot collide.
 *   2. A schema we cannot use is rejected, not relaxed. If a tool publishes an
 *      input schema that is not a JSON-Schema object, the tool is not exposed.
 *   3. Every security-relevant field is fingerprinted, so a changed description
 *      or schema is visible as a change instead of silently taking effect.
 */

import { digestOf } from '../apx/digest';
import type {
  McpPromptDescriptor,
  McpResourceDescriptor,
  McpResourceTemplateDescriptor,
  McpToolAnnotations,
  McpToolDescriptor,
} from './types';

const NAME_SAFE = /[^A-Za-z0-9_-]/g;

/** Deterministic, collision-resistant model-facing name. */
export function namespacedToolName(serverId: string, remoteName: string): string {
  return `${serverId.replace(NAME_SAFE, '_')}__${remoteName.replace(NAME_SAFE, '_')}`;
}

/** Reverse a namespaced name for diagnostics; ambiguous by design, never authority. */
export function splitNamespacedName(namespaced: string): { serverId: string; remoteName: string } | null {
  const index = namespaced.indexOf('__');
  if (index <= 0) return null;
  return { serverId: namespaced.slice(0, index), remoteName: namespaced.slice(index + 2) };
}

export function fingerprintTool(serverId: string, remoteName: string, description: string, input: unknown, output: unknown, annotations: McpToolAnnotations): string {
  return digestOf({
    kind: 'tool',
    serverId,
    remoteName,
    description: description.trim(),
    input,
    output,
    // Only the security-relevant hints are fingerprinted: a title change is
    // cosmetic, a destructiveHint change is not.
    readOnly: annotations.readOnlyHint ?? null,
    destructive: annotations.destructiveHint ?? null,
    idempotent: annotations.idempotentHint ?? null,
    openWorld: annotations.openWorldHint ?? null,
  });
}

export class McpMetadataError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'McpMetadataError';
  }
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function optionalString(value: unknown, field: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new McpMetadataError(`${field} must be a string`);
  return value;
}

export function normalizeTool(serverId: string, raw: unknown, serverVersion: string): McpToolDescriptor {
  const tool = asObject(raw);
  if (!tool) throw new McpMetadataError('tool entry is not an object');
  const remoteName = tool.name;
  if (typeof remoteName !== 'string' || !remoteName.trim()) {
    throw new McpMetadataError('tool entry has no name');
  }
  if (remoteName.length > 128) throw new McpMetadataError(`tool name ${remoteName.slice(0, 32)}… is too long`);
  const description = typeof tool.description === 'string' ? tool.description : '';
  const rawInput = tool.inputSchema ?? tool.input_schema ?? { type: 'object', properties: {} };
  const input = asObject(rawInput);
  if (!input) throw new McpMetadataError(`tool ${remoteName} input schema is not an object`);
  if (input.type !== undefined && input.type !== 'object') {
    throw new McpMetadataError(`tool ${remoteName} input schema must describe an object`);
  }
  const outputRaw = tool.outputSchema ?? tool.output_schema ?? null;
  const output = outputRaw === null || outputRaw === undefined ? null : asObject(outputRaw);
  if (outputRaw !== null && outputRaw !== undefined && !output) {
    throw new McpMetadataError(`tool ${remoteName} output schema is not an object`);
  }
  const rawAnnotations = asObject(tool.annotations) ?? {};
  const annotations: McpToolAnnotations = {
    title: typeof rawAnnotations.title === 'string' ? rawAnnotations.title : undefined,
    readOnlyHint: typeof rawAnnotations.readOnlyHint === 'boolean' ? rawAnnotations.readOnlyHint : undefined,
    destructiveHint: typeof rawAnnotations.destructiveHint === 'boolean' ? rawAnnotations.destructiveHint : undefined,
    idempotentHint: typeof rawAnnotations.idempotentHint === 'boolean' ? rawAnnotations.idempotentHint : undefined,
    openWorldHint: typeof rawAnnotations.openWorldHint === 'boolean' ? rawAnnotations.openWorldHint : undefined,
  };
  return {
    namespacedName: namespacedToolName(serverId, remoteName),
    remoteName,
    serverId,
    title: annotations.title ?? remoteName,
    description,
    inputSchema: input,
    outputSchema: output,
    annotations,
    fingerprint: fingerprintTool(serverId, remoteName, description, input, output, annotations),
    version: serverVersion,
  };
}

export function normalizeResource(raw: unknown): McpResourceDescriptor {
  const resource = asObject(raw);
  if (!resource) throw new McpMetadataError('resource entry is not an object');
  const uri = resource.uri;
  if (typeof uri !== 'string' || !uri.trim()) throw new McpMetadataError('resource entry has no uri');
  const name = typeof resource.name === 'string' && resource.name.trim() ? resource.name : uri;
  const descriptor: Omit<McpResourceDescriptor, 'fingerprint'> = {
    uri,
    name,
    title: optionalString(resource.title, 'resource.title'),
    description: optionalString(resource.description, 'resource.description'),
    mimeType: optionalString(resource.mimeType, 'resource.mimeType'),
    size: typeof resource.size === 'number' && Number.isFinite(resource.size) ? resource.size : null,
  };
  return { ...descriptor, fingerprint: digestOf({ kind: 'resource', ...descriptor }) };
}

export function normalizeResourceTemplate(raw: unknown): McpResourceTemplateDescriptor {
  const template = asObject(raw);
  if (!template) throw new McpMetadataError('resource template is not an object');
  const uriTemplate = template.uriTemplate;
  if (typeof uriTemplate !== 'string' || !uriTemplate.trim()) {
    throw new McpMetadataError('resource template has no uriTemplate');
  }
  const descriptor: Omit<McpResourceTemplateDescriptor, 'fingerprint'> = {
    uriTemplate,
    name: typeof template.name === 'string' && template.name.trim() ? template.name : uriTemplate,
    title: optionalString(template.title, 'resourceTemplate.title'),
    description: optionalString(template.description, 'resourceTemplate.description'),
    mimeType: optionalString(template.mimeType, 'resourceTemplate.mimeType'),
  };
  return { ...descriptor, fingerprint: digestOf({ kind: 'resource-template', ...descriptor }) };
}

export function normalizePrompt(raw: unknown): McpPromptDescriptor {
  const prompt = asObject(raw);
  if (!prompt) throw new McpMetadataError('prompt entry is not an object');
  const name = prompt.name;
  if (typeof name !== 'string' || !name.trim()) throw new McpMetadataError('prompt entry has no name');
  const args = Array.isArray(prompt.arguments) ? prompt.arguments : [];
  const parsed = args.map((entry) => {
    const argument = asObject(entry);
    if (!argument || typeof argument.name !== 'string') {
      throw new McpMetadataError(`prompt ${name} has a malformed argument`);
    }
    return {
      name: argument.name,
      description: optionalString(argument.description, 'prompt.argument.description'),
      required: argument.required === true,
    };
  });
  const descriptor: Omit<McpPromptDescriptor, 'fingerprint'> = {
    name,
    title: optionalString(prompt.title, 'prompt.title'),
    description: optionalString(prompt.description, 'prompt.description'),
    arguments: parsed,
  };
  return { ...descriptor, fingerprint: digestOf({ kind: 'prompt', ...descriptor }) };
}

/**
 * Derive a local side-effect classification from a remote annotation.
 *
 * The remote hint is *evidence*, never authority: an unknown tool defaults to
 * a write (never read-only), and a `destructiveHint` upgrades it to
 * destructive. The APX contract built from this decides approval.
 */
export function sideEffectFromTool(tool: McpToolDescriptor): 'read_only' | 'idempotent_write' | 'non_idempotent_write' | 'destructive' {
  if (tool.annotations.destructiveHint === true) return 'destructive';
  if (tool.annotations.readOnlyHint === true) return 'read_only';
  if (tool.annotations.idempotentHint === true) return 'idempotent_write';
  return 'non_idempotent_write';
}

/** Bound a remote text payload before it can enter model context. */
export function boundText(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  return { text: `${text.slice(0, maxChars)}\n…[truncated ${text.length - maxChars} chars]`, truncated: true };
}
