/**
 * Fallback tool protocol — used ONLY for providers/models with no native
 * function calling. The model is instructed to emit a strict, unique sentinel
 * block that is unambiguous to parse and impossible to confuse with prose or
 * code fences:
 *
 *   <<CALL_TOOL name="run_code">>
 *   {"language":"python","code":"..."}
 *   <<END_CALL>>
 *
 * Design goals (why the old ```tool fence failed):
 *  - Unique sentinel tokens a code-writing model will never emit accidentally.
 *  - Args are raw JSON between the sentinels — tolerant of multi-line code.
 *  - At most ONE call per turn, so the transcript stays machine-parseable.
 *  - The block is stripped from anything shown to the user.
 */

import type { ToolDefinition } from '../types/tools';
import type { ToolCall } from '../types/messages';
import { uuidv7 } from '../lib/uuid';
import { parseAndRepairJson } from './json-repair';
import { parseXmlToolCall } from './xml-tool-call';

export const CALL_OPEN_RE = /<<CALL_TOOL(?:\s+name="([^"]+)")?\s*>>/i;
export const CALL_CLOSE = '<<END_CALL>>';
/** Open-source models often emit this isolated block form instead. */
export const TAG_OPEN_RE = /<tool_call(?:\s+name="([^"]+)")?\s*>/i;
export const TAG_CLOSE = '</tool_call>';

/** One sentence, length-capped: a weak model only needs the gist to choose. */
function oneLine(description: string): string {
  const text = (description.split(/(?<=\.)\s/)[0] ?? description).replace(/\s+/g, ' ').trim();
  return text.length > 160 ? `${text.slice(0, 157)}...` : text;
}

/**
 * `(language:string, code:string, stdin?:string)` — the exact key names, in
 * the form a small model can copy. The full JSON Schema for every tool was
 * several thousand tokens of noise for exactly the models this protocol
 * exists for, and long schemas made them invent keys.
 */
function toolSignature(def: ToolDefinition): string {
  const schema = def.parameters as {
    properties?: Record<string, { type?: string }>;
    required?: readonly string[];
  };
  const names = Object.keys(schema?.properties ?? {});
  if (names.length === 0) return '()';
  const required = new Set(schema?.required ?? []);
  const parts = names.map((name) => {
    const type = schema?.properties?.[name]?.type;
    return `${name}${required.has(name) ? '' : '?'}${type ? `:${type}` : ''}`;
  });
  return `(${parts.join(', ')})`;
}

/** Render the strict protocol block + tool catalog for the system prompt. */
export function renderFallbackToolInstructions(defs: ToolDefinition[]): string {
  if (defs.length === 0) return '';
  const catalog = defs
    .map((d) => `- ${d.name}${toolSignature(d)} — ${oneLine(d.description)}`)
    .join('\n');

  return [
    '## TOOLS (fallback protocol — follow it EXACTLY)',
    'You can call tools to get real results. To call ONE tool, output a block in this EXACT form, then STOP your turn:',
    '',
    '<<CALL_TOOL name="tool_name">>',
    '{"arg":"value"}',
    '<<END_CALL>>',
    '',
    'STRICT RULES:',
    '- The block must use those EXACT sentinel lines. Do NOT use markdown code fences for the call itself.',
    '- Put the arguments as a single JSON object between the two sentinel lines. The JSON may span multiple lines (e.g. for code).',
    '- Emit at most ONE tool block per turn. After the closing sentinel, STOP — do not also write the final answer.',
    '- After the tool runs you will get its result, then you may call another tool or give the final answer.',
    '- NEVER write the tool name or sentinels as plain prose, NEVER invent a different calling syntax, and NEVER write TypeScript/JavaScript type declarations for tools.',
    '- `<tool_call name="tool">{"arg":"value"}</tool_call>` and `<tool_call>{"name":"tool","arguments":{...}}</tool_call>` are also accepted if that is the form you emit.',
    '- Keys in the signature are the ONLY keys the call accepts. `name:string` is required; `name?:string` may be left out. Never invent or rename a key.',
    '- Send the required keys every time, with the real value you need — not a placeholder like "..." or "<value>".',
    '- Never repeat a call you already made with the same arguments: the result is already in the conversation, so use it.',
    '- When you have enough information, answer normally with NO tool block.',
    '',
    'Available tools:',
    catalog,
  ].join('\n');
}

interface FallbackBlock {
  name: string | null;
  argsRaw: string;
  /** The body is the XML `<function…>` form, not a JSON argument object. */
  xml: boolean;
}

/** Earliest opening block wins, whichever protocol the model used. */
function firstBlock(text: string): FallbackBlock | null {
  const sentinel = CALL_OPEN_RE.exec(text);
  const tag = TAG_OPEN_RE.exec(text);

  if (sentinel && (!tag || sentinel.index < tag.index)) {
    const afterOpen = text.slice(sentinel.index + sentinel[0].length);
    const closeIdx = afterOpen.indexOf(CALL_CLOSE);
    return {
      name: sentinel[1] ?? null,
      argsRaw: (closeIdx === -1 ? afterOpen : afterOpen.slice(0, closeIdx)).trim(),
      xml: false,
    };
  }
  if (tag) {
    const afterOpen = text.slice(tag.index + tag[0].length);
    const closeIdx = afterOpen.indexOf(TAG_CLOSE);
    const argsRaw = (closeIdx === -1 ? afterOpen : afterOpen.slice(0, closeIdx)).trim();
    return {
      name: tag[1] ?? null,
      argsRaw,
      xml: /^<function(?:\s|=|>)/i.test(argsRaw),
    };
  }
  return null;
}

/**
 * Resolve arguments for either shape: a bare argument object, or a
 * `{"name":...,"arguments":{...}}` envelope emitted by some models.
 */
function resolveArguments(
  nameAttr: string | null,
  argsRaw: string,
): { name: string | null; args: Record<string, unknown> | null } {
  if (argsRaw.length === 0) return { name: nameAttr, args: {} };

  const result = parseAndRepairJson(argsRaw);
  if (!result.success) return { name: nameAttr, args: null };

  let parsed = result.parsed;
  if (Array.isArray(parsed) && parsed.length === 1) parsed = parsed[0];
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { name: nameAttr, args: null };
  }

  const object = parsed as Record<string, unknown>;
  const nested = parseNestedArguments(object.arguments ?? object.args ?? object.parameters ?? object.input);
  const nestedName = object.name ?? object.tool ?? object.tool_name;
  const name = nameAttr ?? (typeof nestedName === 'string' ? nestedName : null);

  if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
    return { name, args: nested as Record<string, unknown> };
  }
  if (!nameAttr && typeof nestedName === 'string' && ('arguments' in object || 'args' in object)) {
    return { name, args: {} };
  }
  return { name, args: object };
}

/**
 * Arguments sometimes arrive as a JSON *string* (`"arguments": "{...}"`),
 * which is how several chat templates serialize a call. Parse it, so the call
 * is not rejected for a shape the model cannot see is wrong.
 */
function parseNestedArguments(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (!/^[{[]/.test(trimmed)) return value;
  const parsed = parseAndRepairJson(trimmed);
  return parsed.success ? parsed.parsed : value;
}

/** A whole-answer block, fenced or not: the shape chat templates emit. */
const FENCED_ANSWER_RE = /^```[a-z_]*\s*\n([\s\S]*?)\n```$/i;

/**
 * Weak models often skip both sentinels and answer with a bare JSON call,
 * usually inside one fence: `{"name":"web_search","arguments":{"query":"x"}}`
 * (or `{"tool":…,"args":…}`). Accept it only when the JSON IS the whole
 * answer or the whole fenced block AND names a tool, so an example object
 * inside a normal answer is never executed.
 */
function envelopeBlock(text: string): FallbackBlock | null {
  const trimmed = text.trim();
  const fenced = FENCED_ANSWER_RE.exec(trimmed);
  const body = (fenced ? fenced[1] : trimmed).trim();
  if (!/^[{[]/.test(body)) return null;
  const parsed = parseAndRepairJson(body);
  if (!parsed.success) return null;
  let value: unknown = parsed.parsed;
  if (Array.isArray(value) && value.length === 1) value = value[0];
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;

  const object = value as Record<string, unknown>;
  const named = object.name ?? object.tool ?? object.tool_name;
  if (typeof named !== 'string' || named.trim().length === 0) return null;

  const nested = parseNestedArguments(object.arguments ?? object.args ?? object.parameters ?? object.input);
  // A plain argument object has no call shape; only `{"name":"tool"}` is a call.
  if (nested === undefined && Object.keys(object).length !== 1) return null;
  if (nested !== undefined && (typeof nested !== 'object' || nested === null || Array.isArray(nested))) {
    return null;
  }
  return { name: named.trim(), argsRaw: JSON.stringify(nested ?? {}), xml: false };
}

/** Parse the FIRST fallback tool call out of model output. */
export function parseFallbackToolCall(text: string): ToolCall | null {
  const block = firstBlock(text) ?? envelopeBlock(text);
  if (!block) return null;

  if (block.xml) {
    const xml = parseXmlToolCall(block.argsRaw, block.name);
    if (!xml) return null;
    return {
      id: uuidv7(),
      toolName: xml.name,
      arguments: xml.args,
      // Validation and provider replay both expect JSON here, not the markup.
      rawArguments: JSON.stringify(xml.args),
      status: 'pending_approval',
    };
  }

  const { name, args } = resolveArguments(block.name, block.argsRaw);
  if (!name) return null;

  if (!args) {
    // Preserve rawArguments so the validator can reject/repair it with feedback.
    return { id: uuidv7(), toolName: name, arguments: {}, rawArguments: block.argsRaw, status: 'pending_approval' };
  }

  return { id: uuidv7(), toolName: name, arguments: args, rawArguments: block.argsRaw, status: 'pending_approval' };
}

/**
 * A chat-template call (`<tool_call><function=…>`) that is the model's entire
 * message, with no prose around it.
 *
 * Providers on the template-text allowlist may interleave prose and a call, so
 * their blocks are read wherever they appear. Every other provider only gets
 * this narrow form: an open model behind a compatible endpoint answers with
 * nothing but its template's call, which is clearly an action, while markup
 * quoted inside an explanation stays inert. The `<<CALL_TOOL>>` sentinel is
 * excluded: it is this app's own protocol, so a native model writing one is
 * copying instructions, not rendering a template.
 */
export function isStandaloneTemplateCall(text: string): boolean {
  if (!/^\s*<tool_call(?:\s+name="[^"]*")?\s*>\s*<function(?:=|\s+name=)/i.test(text)) {
    return false;
  }
  return parseFallbackToolCall(text) !== null && stripFallbackBlocks(text).length === 0;
}

/** Remove every fallback block (and any stray sentinels/tags) from an answer. */
export function stripFallbackBlocks(text: string): string {
  // A bare call envelope is scaffolding too — but only when it is the whole
  // answer. An example object inside prose is content and stays.
  if (envelopeBlock(text)) return '';
  const escapeForRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const blockRe = new RegExp(
    [
      `${CALL_OPEN_RE.source}[\\s\\S]*?${escapeForRegex(CALL_CLOSE)}`,
      `${TAG_OPEN_RE.source}[\\s\\S]*?${escapeForRegex(TAG_CLOSE)}`,
    ].join('|'),
    'gi',
  );
  return text
    .replace(blockRe, '')
    // A stream cut off before the closing tag: everything from the opener on
    // is call scaffolding, not prose.
    .replace(/<tool_call(?:\s+name="[^"]*")?[\s\S]*$/i, '')
    .replace(/<<CALL_TOOL[^\n]*>>/gi, '')
    .replace(/<<END_CALL>>/gi, '')
    .replace(/<\/?tool_call[^>]*>/gi, '')
    .trim();
}
