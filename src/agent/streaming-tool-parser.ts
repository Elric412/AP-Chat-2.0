/**
 * Incremental parser for the fallback (text-protocol) tool calls.
 *
 * Native function calling is always preferred, but models without it emit the
 * call as text. Waiting for the whole turn means a long argument list delays
 * execution until the model stops writing. This parser consumes deltas, tracks
 * brace balance outside strings, and reports a call the moment its argument
 * object closes — before the closing sentinel arrives.
 *
 * Accepted forms:
 *   <tool_call name="run_shell">{"command":"ls"}</tool_call>
 *   <tool_call>{"name":"run_shell","arguments":{"command":"ls"}}</tool_call>
 *   <<CALL_TOOL name="run_shell">>{"command":"ls"}<<END_CALL>>
 *   <tool_call><function=run_shell><parameter=command>ls</parameter></function></tool_call>
 *
 * The last one is the XML shape open models (Qwen, GLM, Kimi) fall back to
 * when their chat template, not the API, renders tool calls. It has no JSON
 * envelope, so it used to be dropped and its raw markup reached the chat.
 *
 * A call whose JSON is truncated at end-of-stream is repaired with the same
 * pipeline used for non-streaming fallback parsing, and marked `repaired`.
 */

import { parseAndRepairJson } from './json-repair';
import { findXmlCallEnd, parseXmlToolCall, xmlToolBodyKind } from './xml-tool-call';

export interface ParsedStreamCall {
  toolName: string;
  arguments: Record<string, unknown>;
  rawArguments: string;
  repaired: boolean;
}

interface Opener {
  index: number;
  name: string | null;
  argsStart: number;
}

const OPENERS: ReadonlyArray<{ re: RegExp; close: string }> = [
  { re: /<<CALL_TOOL(?:\s+name="([^"]+)")?\s*>>/i, close: '<<END_CALL>>' },
  { re: /<tool_call(?:\s+name="([^"]+)")?\s*>/i, close: '</tool_call>' },
];

function findOpener(text: string, from: number): Opener | null {
  let best: Opener | null = null;
  for (const opener of OPENERS) {
    const match = opener.re.exec(text.slice(from));
    if (!match) continue;
    const index = from + match.index;
    if (!best || index < best.index) {
      best = { index, name: match[1] ?? null, argsStart: index + match[0].length };
    }
  }
  return best;
}

interface TextProtocolOpener {
  open: string;
  close: string;
}

/** Every text-rendered call form the loop can execute, with its closing tag. */
const TEXT_PROTOCOL_OPENERS: readonly TextProtocolOpener[] = [
  { open: '<<call_tool', close: '<<end_call>>' },
  { open: '<tool_call', close: '</tool_call>' },
  { open: '<function=', close: '</function>' },
];

function findTextProtocolOpener(text: string): (TextProtocolOpener & { index: number }) | null {
  const lower = text.toLowerCase();
  let best: (TextProtocolOpener & { index: number }) | null = null;
  for (const opener of TEXT_PROTOCOL_OPENERS) {
    const index = lower.indexOf(opener.open);
    if (index === -1) continue;
    if (!best || index < best.index) best = { index, ...opener };
  }
  return best;
}

/** Length of the longest buffer suffix that could still become an opener. */
function partialOpenerSuffix(text: string): number {
  const lower = text.toLowerCase();
  let held = 0;
  for (const { open } of TEXT_PROTOCOL_OPENERS) {
    const max = Math.min(lower.length, open.length - 1);
    for (let size = max; size > held; size -= 1) {
      if (lower.slice(lower.length - size) === open.slice(0, size)) {
        held = size;
        break;
      }
    }
  }
  return held;
}

/**
 * What follows an opener decides whether it started a call or a sentence.
 *
 * The body of a rendered call begins with `<function…`, `<parameter…` or a JSON
 * object. Anything else ("write <tool_call> to call a tool") is prose that
 * mentions the protocol, and must stay readable.
 */
function callBodyProbe(after: string): 'body' | 'prose' | 'wait' {
  const head = after.replace(/^\s+/, '');
  if (head.length === 0) return 'wait';
  if (head.startsWith('{') || head.startsWith('[')) return 'body';
  if (/^<(?:function|parameter)[\s=>]/i.test(head)) return 'body';
  if (head.startsWith('<')) {
    const partial = head.slice(1, 10).toLowerCase();
    if (!head.includes('>') && 'function'.startsWith(partial)) return 'wait';
  }
  return 'prose';
}

/**
 * A gate in front of the user-visible `text_delta` stream.
 *
 * The loop may or may not be allowed to *execute* a call it finds in prose; the
 * user never needs to *see* one either way. The gate used to release a block
 * that followed prose on providers whose inline blocks are inert, so the raw
 * `<tool_call><function=…>` markup was rendered as the assistant's answer while
 * the call was correctly ignored — the worst of both outcomes.
 *
 * Visibility is decided by shape alone:
 *  - an opener followed by a call body is withheld until its closing tag and
 *    then dropped, whoever wrote it and whatever the loop decides to do with it;
 *  - an opener mentioned in prose is ordinary text and is released at once;
 *  - a trailing partial opener (`<tool_c`) is held until the next delta proves
 *    what it is, then released as ordinary text;
 *  - a body whose closing tag never arrives is dropped at end of turn, so a
 *    call cut off by the output-token limit is never shown (it is also never
 *    executed: half its arguments do not exist).
 */
export class ToolCallTextGate {
  private buffer = '';
  /** Closing marker of the call body being withheld, when one is open. */
  private withheldUntil: string | null = null;

  /** Returns the text that is safe to forward as assistant prose. */
  push(delta: string): string {
    if (!delta) return '';
    this.buffer += delta;
    let visible = '';

    for (;;) {
      if (this.withheldUntil !== null) {
        const close = this.withheldUntil;
        const end = this.buffer.toLowerCase().indexOf(close);
        if (end === -1) {
          // Keep only a tail that could be a closing tag split across deltas.
          this.buffer = this.buffer.slice(Math.max(0, this.buffer.length - (close.length - 1)));
          return visible;
        }
        this.buffer = this.buffer.slice(end + close.length);
        // A wrapper tag may follow the call it closes.
        this.buffer = this.buffer.replace(/^\s*<\/tool_call\s*>/i, '');
        this.withheldUntil = null;
        continue;
      }

      const opener = findTextProtocolOpener(this.buffer);
      if (opener) {
        // `open` is the sentinel without its closing angle brackets
        // (`<tool_call`, `<<call_tool`), so the tag ends at the first `>`
        // after it; the sentinel form has two.
        const tagClose = this.buffer.indexOf('>', opener.index + opener.open.length - 1);
        if (tagClose === -1) {
          visible += this.buffer.slice(0, opener.index);
          this.buffer = this.buffer.slice(opener.index);
          return visible;
        }
        let bodyStart = tagClose + 1;
        while (this.buffer[bodyStart] === '>') bodyStart += 1;
        const probe = callBodyProbe(this.buffer.slice(bodyStart));
        if (probe === 'wait') {
          visible += this.buffer.slice(0, opener.index);
          this.buffer = this.buffer.slice(opener.index);
          return visible;
        }
        if (probe === 'prose') {
          // A mention, not a call: keep it and keep looking past it.
          visible += this.buffer.slice(0, bodyStart);
          this.buffer = this.buffer.slice(bodyStart);
          continue;
        }
        visible += this.buffer.slice(0, opener.index);
        this.buffer = this.buffer.slice(bodyStart);
        this.withheldUntil = opener.close;
        continue;
      }

      const held = partialOpenerSuffix(this.buffer);
      visible += this.buffer.slice(0, this.buffer.length - held);
      this.buffer = this.buffer.slice(this.buffer.length - held);
      return visible;
    }
  }

  /** End of turn: release harmless tail text, drop scaffolding. */
  finish(): string {
    const remaining = this.withheldUntil !== null ? '' : this.buffer;
    this.buffer = '';
    this.withheldUntil = null;
    if (remaining.length > 0 && partialOpenerSuffix(remaining) === remaining.length) return '';
    return remaining;
  }
}

/** Index of the closing brace/bracket of a JSON value, or -1 if incomplete. */
function findBalancedEnd(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = start; i < text.length; i += 1) {
    const char = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === '{' || char === '[') depth += 1;
    else if (char === '}' || char === ']') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

interface ResolvedCall {
  name: string | null;
  args: Record<string, unknown> | null;
  repaired: boolean;
}

function resolveArguments(nameAttr: string | null, raw: string): ResolvedCall {
  const result = parseAndRepairJson(raw);
  if (!result.success) return { name: nameAttr, args: null, repaired: result.isRepaired };

  let parsed = result.parsed;
  if (Array.isArray(parsed) && parsed.length === 1) parsed = parsed[0];
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { name: nameAttr, args: null, repaired: result.isRepaired };
  }

  const object = parsed as Record<string, unknown>;
  const nested = object.arguments ?? object.parameters ?? object.input;
  const nestedName = object.name ?? object.tool ?? object.tool_name;
  const name = nameAttr ?? (typeof nestedName === 'string' ? nestedName : null);

  if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
    return { name, args: nested as Record<string, unknown>, repaired: result.isRepaired };
  }
  // An outer `{name, arguments}` envelope with no nested object is not arguments.
  if (!nameAttr && typeof nestedName === 'string' && 'arguments' in object) {
    return { name, args: {}, repaired: result.isRepaired };
  }
  return { name, args: object, repaired: result.isRepaired };
}

export class StreamingToolCallParser {
  private buffer = '';
  private cursor = 0;
  private pending: { name: string | null; argsStart: number; mode: 'json' | 'xml' | null } | null = null;

  /** Feed a delta. Returns calls that became complete in this delta. */
  push(delta: string): ParsedStreamCall[] {
    if (!delta) return [];
    this.buffer += delta;
    const out: ParsedStreamCall[] = [];

    for (;;) {
      if (!this.pending) {
        const opener = findOpener(this.buffer, this.cursor);
        if (!opener) break;
        this.pending = { name: opener.name, argsStart: opener.argsStart, mode: null };
        this.cursor = opener.argsStart;
      }

      if (this.pending.mode === null) {
        const kind = xmlToolBodyKind(this.buffer.slice(this.pending.argsStart));
        if (kind === 'wait') break;
        this.pending.mode = kind;
      }

      if (this.pending.mode === 'xml') {
        const end = findXmlCallEnd(this.buffer, this.pending.argsStart);
        if (!end) break;
        const body = this.buffer.slice(this.pending.argsStart, end.bodyEnd);
        const resolved = parseXmlToolCall(body, this.pending.name);
        if (resolved) {
          out.push({
            toolName: resolved.name,
            arguments: resolved.args,
            // Validation re-parses rawArguments as JSON, and a native
            // transcript replays them, so the XML body is normalized here.
            rawArguments: JSON.stringify(resolved.args),
            // Values are typed by the schema validator; nothing was truncated.
            repaired: false,
          });
        }
        this.pending = null;
        this.cursor = end.next;
        continue;
      }

      // Skip prose between the opener and the argument object.
      const start = this.buffer.indexOf('{', this.pending.argsStart);
      if (start === -1) break;
      const end = findBalancedEnd(this.buffer, start);
      if (end === -1) break;

      const raw = this.buffer.slice(start, end + 1);
      const resolved = resolveArguments(this.pending.name, raw);
      if (resolved.name && resolved.args) {
        out.push({
          toolName: resolved.name,
          arguments: resolved.args,
          rawArguments: raw,
          repaired: resolved.repaired,
        });
      }
      this.pending = null;
      this.cursor = end + 1;
    }

    return out;
  }

  /** Last chance: repair a call left open by an interrupted stream. */
  finish(): ParsedStreamCall[] {
    if (!this.pending) return [];
    const { name, argsStart, mode } = this.pending;
    this.pending = null;
    this.cursor = this.buffer.length;

    if (mode === 'xml') {
      const body = this.buffer.slice(argsStart);
      // Without a complete parameter there is nothing trustworthy to run; a
      // half-written value must fail validation rather than execute.
      if (!/<\/parameter\s*>/i.test(body) && !/<\/function\s*>/i.test(body)) return [];
      const resolved = parseXmlToolCall(body, name);
      if (!resolved) return [];
      return [{
        toolName: resolved.name,
        arguments: resolved.args,
        rawArguments: JSON.stringify(resolved.args),
        repaired: true,
      }];
    }

    const start = this.buffer.indexOf('{', argsStart);
    if (start === -1) return [];
    const raw = this.buffer.slice(start);
    const resolved = resolveArguments(name, raw);
    if (!resolved.name || !resolved.args) return [];
    return [{
      toolName: resolved.name,
      arguments: resolved.args,
      rawArguments: raw,
      repaired: true,
    }];
  }
}
