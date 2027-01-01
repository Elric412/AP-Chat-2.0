/**
 * User-input requests.
 *
 * A server may need a decision from the user before it can answer a tool call.
 * This module reads that request, decides what this host is willing to ask, and
 * checks the answer before it goes back on the wire. A form that asks for a
 * credential is refused as a whole: AP-Chat never collects secrets this way,
 * and a partial form would still be a secret collection.
 */

import { McpProtocolError } from './jsonrpc';

export type McpElicitationMode = 'form' | 'url';
export type McpElicitationAction = 'accept' | 'decline' | 'cancel';

export interface McpElicitationRequest {
  /** Key the request is addressed by; the response is keyed the same way. */
  id: string;
  mode: McpElicitationMode;
  message: string;
  requestedSchema: Record<string, unknown> | null;
  url: string | null;
  elicitationId: string | null;
}

export interface McpElicitationResponse {
  action: McpElicitationAction;
  content: Record<string, unknown> | null;
}

export type McpElicitationHandler = (
  request: McpElicitationRequest,
  context: { serverId: string; signal?: AbortSignal },
) => Promise<McpElicitationResponse>;

/** The capabilities this client advertises for user-input requests. */
export const MCP_ELICITATION_CAPABILITY = { form: {}, url: {} } as const;

const SECRET_FIELD = /pass(word|phrase)?|secret|token|api[-_ ]?key|credentials?|private[-_ ]?key|access[-_ ]?key|bearer|cookie|session/i;
const MAX_MESSAGE_CHARS = 2_000;
const MAX_REQUESTS = 8;

export class McpElicitationRequiredError extends Error {
  constructor(
    message: string,
    public readonly requests: McpElicitationRequest[],
    public readonly requestState: unknown,
    public readonly toolName: string,
  ) {
    super(message);
    this.name = 'McpElicitationRequiredError';
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function schemaType(schema: Record<string, unknown>): string | null {
  return typeof schema.type === 'string' ? schema.type : null;
}

function secretFieldPath(schema: Record<string, unknown>, prefix: string[]): string[] | null {
  const properties = asRecord(schema.properties);
  if (!properties) return null;
  for (const [name, value] of Object.entries(properties)) {
    const path = [...prefix, name];
    if (SECRET_FIELD.test(name)) return path;
    const nested = asRecord(value);
    if (!nested) continue;
    if (schemaType(nested) === 'string' && (nested.format === 'password' || nested.writeOnly === true)) {
      return path;
    }
    const deeper = secretFieldPath(nested, path);
    if (deeper) return deeper;
  }
  return null;
}

/**
 * Read one request. Anything ambiguous is a protocol error rather than a guess:
 * a form we cannot describe is a form we must not show.
 */
export function parseElicitationRequest(id: string, params: unknown): McpElicitationRequest {
  const record = asRecord(params);
  if (!record) throw new McpProtocolError('an elicitation request has no params object', -32602);
  const message = typeof record.message === 'string' ? record.message.trim().slice(0, MAX_MESSAGE_CHARS) : '';
  if (!message) throw new McpProtocolError('an elicitation request has no message', -32602);
  const mode: McpElicitationMode = record.mode === 'url' ? 'url' : 'form';
  const elicitationId = typeof record.elicitationId === 'string' ? record.elicitationId : null;
  if (mode === 'url') {
    const raw = typeof record.url === 'string' ? record.url.trim() : '';
    let parsed: URL | null = null;
    try {
      parsed = raw ? new URL(raw) : null;
    } catch {
      parsed = null;
    }
    if (!parsed || (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')) {
      throw new McpProtocolError('an elicitation link is not an http(s) URL', -32602);
    }
    return { id, mode, message, requestedSchema: null, url: parsed.toString(), elicitationId };
  }
  const requestedSchema = asRecord(record.requestedSchema);
  if (!requestedSchema) throw new McpProtocolError('an elicitation form has no requested schema', -32602);
  const type = schemaType(requestedSchema);
  if (type !== null && type !== 'object') {
    throw new McpProtocolError(`an elicitation form must describe an object, not ${type}`, -32602);
  }
  const secret = secretFieldPath(requestedSchema, []);
  if (secret) {
    throw new McpProtocolError(
      `the server asked for a credential field (${secret.join('.')}); this host never collects credentials through a form`,
      -32602,
    );
  }
  return { id, mode, message, requestedSchema, url: null, elicitationId };
}

/** Read the request list of an `input_required` tool result. */
export function parseInputRequests(raw: unknown): McpElicitationRequest[] {
  const record = asRecord(raw);
  if (!record) return [];
  const entries = Object.entries(record);
  if (entries.length > MAX_REQUESTS) {
    throw new McpProtocolError(`the server asked for ${entries.length} inputs at once; the limit is ${MAX_REQUESTS}`, -32602);
  }
  const requests: McpElicitationRequest[] = [];
  for (const [key, value] of entries) {
    const entry = asRecord(value);
    if (!entry) continue;
    const method = typeof entry.method === 'string' ? entry.method : 'elicitation/create';
    if (method !== 'elicitation/create') {
      throw new McpProtocolError(`this host cannot answer the input request method ${method}`, -32602);
    }
    requests.push(parseElicitationRequest(key, entry.params ?? entry));
  }
  return requests;
}

function coerceValue(declared: Record<string, unknown>, value: unknown): unknown {
  const type = schemaType(declared);
  if (type === 'string' && typeof value === 'string') return value.slice(0, 4_000);
  if ((type === 'number' || type === 'integer') && typeof value === 'number' && Number.isFinite(value)) {
    return type === 'integer' ? Math.trunc(value) : value;
  }
  if (type === 'boolean' && typeof value === 'boolean') return value;
  if (type === 'array' && Array.isArray(value)) {
    const items = asRecord(declared.items);
    const kind = items ? schemaType(items) : null;
    const allowed = kind === null || kind === 'string' || kind === 'number' || kind === 'boolean';
    if (!allowed) return undefined;
    return value
      .filter((entry) => typeof entry === 'string' || typeof entry === 'number' || typeof entry === 'boolean')
      .slice(0, 50)
      .map((entry) => (typeof entry === 'string' ? entry.slice(0, 1_000) : entry));
  }
  return undefined;
}

/**
 * Keep only the answers the form declared, with the type it declared. An
 * undeclared key is dropped instead of forwarded to the server.
 */
export function sanitizeElicitationContent(
  schema: Record<string, unknown> | null,
  content: unknown,
): Record<string, unknown> | null {
  const properties = schema ? asRecord(schema.properties) : null;
  const values = asRecord(content);
  if (!properties || !values) return null;
  const accepted: Record<string, unknown> = {};
  for (const [name, raw] of Object.entries(values)) {
    const declared = asRecord(properties[name]);
    if (!declared) continue;
    const coerced = coerceValue(declared, raw);
    if (coerced !== undefined) accepted[name] = coerced;
  }
  const required = Array.isArray(schema?.required) ? schema.required.filter((name): name is string => typeof name === 'string') : [];
  if (required.some((name) => !(name in accepted))) return null;
  return accepted;
}

/** Validate a handler's answer before it is sent. */
export function toElicitationAnswer(
  request: McpElicitationRequest,
  response: McpElicitationResponse,
): Record<string, unknown> {
  if (response.action === 'decline' || response.action === 'cancel') return { action: response.action };
  const content = sanitizeElicitationContent(request.requestedSchema, response.content);
  // An answer that does not match the form is a decline, never a guess.
  if (!content) return { action: 'decline' };
  return { action: 'accept', content };
}

interface EnumField {
  name: string;
  values: string[];
}

function enumFields(schema: Record<string, unknown> | null): EnumField[] {
  const properties = schema ? asRecord(schema.properties) : null;
  if (!properties) return [];
  const fields: EnumField[] = [];
  for (const [name, value] of Object.entries(properties)) {
    const declared = asRecord(value);
    if (!declared) continue;
    const listed = Array.isArray(declared.enum)
      ? declared.enum.filter((entry): entry is string => typeof entry === 'string')
      : [];
    const branches = Array.isArray(declared.oneOf) ? declared.oneOf : [];
    const constants = branches
      .map((branch) => asRecord(branch)?.const)
      .filter((entry): entry is string => typeof entry === 'string');
    const values = listed.length > 0 ? listed : constants;
    if (values.length > 0) fields.push({ name, values });
  }
  return fields;
}

/**
 * Answer a decision form from a policy instead of a person: used when the user
 * already gave the same permission in the app. Only a listed choice is sent,
 * and a form with no usable choice is declined.
 */
export function consentAnswer(request: McpElicitationRequest, allow: boolean): McpElicitationResponse {
  const fields = enumFields(request.requestedSchema);
  const pattern = allow ? /allow.*workspace|allow|grant|permit/i : /cancel|decline|deny|reject|no\b/i;
  for (const field of fields) {
    const chosen = allow
      ? (field.values.find((value) => /allow.*workspace|workspace.*allow/i.test(value)) ??
        field.values.find((value) => pattern.test(value)))
      : field.values.find((value) => pattern.test(value));
    if (chosen) return { action: 'accept', content: { [field.name]: chosen } };
  }
  return allow ? { action: 'cancel', content: null } : { action: 'decline', content: null };
}
