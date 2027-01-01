/**
 * Reader for the XML tool-call shape open models emit when they answer with
 * their chat template's call form instead of a JSON envelope:
 *
 *   <tool_call>
 *   <function=update_plan>
 *   <parameter=steps>
 *   [{"id":"design","title":"Design","status":"done"}]
 *   </parameter>
 *   </function>
 *   </tool_call>
 *
 * This is not JSON, so the JSON parsers dropped it and the raw markup became
 * the assistant's message. Both the streaming parser and the end-of-turn
 * fallback read the shape here, so the two paths cannot drift apart.
 */

export interface XmlToolCall {
  name: string;
  args: Record<string, unknown>;
}

/** `<function=name>`, `<function name="name">` and `<function name=name>`. */
const FUNCTION_OPEN_RE = /<function(?:=|\s+name=)\s*["']?([A-Za-z0-9_.:-]+)["']?\s*>/i;
/** `<parameter=key>value</parameter>`, plus the `name="key"` spelling. */
const PARAMETER_RE =
  /<parameter(?:=|\s+name=)\s*["']?([A-Za-z0-9_.:-]+)["']?\s*>([\s\S]*?)<\/parameter\s*>/gi;
/** Either closing tag ends the call body; the first one wins. */
const BODY_CLOSE_RE = /<\/function\s*>|<\/tool_call\s*>/i;

/**
 * Which shape is this call body? `wait` means the text so far is still a
 * prefix of `<function…`, so a streaming reader must not decide yet.
 */
export function xmlToolBodyKind(remaining: string): 'xml' | 'json' | 'wait' {
  const head = remaining.replace(/^\s+/, '');
  if (head.length === 0) return 'wait';
  if (/^<function(?:\s|=|>)/i.test(head)) return 'xml';
  // A partial tag: "<", "<f", "<functio"… could still become <function.
  if (!head.includes('>') && '<function'.startsWith(head.slice(0, 9).toLowerCase())) return 'wait';
  return 'json';
}

/** End of the call body (exclusive) and the index just past its closing tag. */
export function findXmlCallEnd(text: string, from: number): { bodyEnd: number; next: number } | null {
  const match = BODY_CLOSE_RE.exec(text.slice(from));
  if (!match) return null;
  return { bodyEnd: from + match.index, next: from + match.index + match[0].length };
}

/** Parameter values arrive as raw template text, not JSON strings. */
function coerceParameterValue(raw: string): unknown {
  const value = raw.trim();
  if (value.length === 0) return '';
  if (/^(?:true|false|null)$/i.test(value)) return JSON.parse(value.toLowerCase());
  if (/^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(value)) return Number(value);
  if (value.startsWith('{') || value.startsWith('[') || value.startsWith('"')) {
    try {
      return JSON.parse(value);
    } catch {
      return value;
    }
  }
  return value;
}

/** Parse one `<function…>…</function>` body into a named call. */
export function parseXmlToolCall(
  body: string,
  fallbackName?: string | null,
): XmlToolCall | null {
  const name = FUNCTION_OPEN_RE.exec(body)?.[1] ?? fallbackName ?? null;
  if (!name) return null;
  const args: Record<string, unknown> = {};
  for (const match of body.matchAll(PARAMETER_RE)) {
    const key = match[1];
    if (key) args[key] = coerceParameterValue(match[2]);
  }
  return { name, args };
}
