/**
 * ANSI/VT text → styled segments for the workspace terminal.
 *
 * Only what terminal output actually needs is interpreted: SGR colors and
 * attributes (16/256/truecolor), carriage-return line rewrites, backspace,
 * and stripping of non-printing control sequences. It is deliberately a
 * pure function so the renderer can be memoized and unit tested.
 */

export interface AnsiSegment {
  text: string;
  color?: string;
  backgroundColor?: string;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  inverse?: boolean;
}

interface AnsiStyle {
  color?: string;
  backgroundColor?: string;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  inverse?: boolean;
}

// eslint-disable-next-line no-control-regex -- terminal escape parsing matches control bytes by design.
const ERASE_LINE_RE = /\x1b\[[0-2]?K/g;
// eslint-disable-next-line no-control-regex -- see above.
const TRAILING_ESCAPE_RE = /\x1b(?:\[[0-9;?:]*|\][^\x07\x1b]*|\([A-Za-z0-9])?$/;

/** Normalize carriage returns, backspaces and line-erase sequences into plain lines. */
function normalizeLines(text: string): string {
  const withoutErase = text.replace(ERASE_LINE_RE, '');
  const lines = withoutErase.replace(/\r\n/g, '\n').split('\n');
  return lines
    .map((line) => {
      let body = line;
      if (line.includes('\r')) {
        const chunks = line.split('\r');
        while (chunks.length > 1 && chunks[chunks.length - 1] === '') chunks.pop();
        body = chunks[chunks.length - 1] ?? '';
      }
      if (body.includes('\b')) {
        const out: string[] = [];
        for (const char of body) {
          if (char === '\b') out.pop();
          else out.push(char);
        }
        body = out.join('');
      }
      return body;
    })
    .join('\n');
}

function grayColor(value: number): string {
  return `rgb(${value}, ${value}, ${value})`;
}

/** Resolve an SGR color index to a CSS color. 0-15 use theme-aware variables. */
export function resolveAnsiColor(index: number): string | undefined {
  if (!Number.isFinite(index) || index < 0 || index > 255) return undefined;
  if (index < 16) return `var(--ansi-${index})`;
  if (index < 232) {
    const offset = index - 16;
    const steps = [0, 95, 135, 175, 215, 255];
    const r = steps[Math.floor(offset / 36) % 6];
    const g = steps[Math.floor(offset / 6) % 6];
    const b = steps[offset % 6];
    return `rgb(${r}, ${g}, ${b})`;
  }
  return grayColor(8 + (index - 232) * 10);
}

function clampChannel(value: number): number {
  return Math.max(0, Math.min(255, Math.trunc(value)));
}

function rgbColor(r: number, g: number, b: number): string {
  return `rgb(${clampChannel(r)}, ${clampChannel(g)}, ${clampChannel(b)})`;
}

function applySgr(params: string, style: AnsiStyle): void {
  const codes = params.length === 0 ? [0] : params.split(';').map((part) => {
    const parsed = Number.parseInt(part, 10);
    return Number.isFinite(parsed) ? parsed : 0;
  });
  for (let i = 0; i < codes.length; i += 1) {
    const code = codes[i];
    if (code === 0) {
      delete style.color;
      delete style.backgroundColor;
      delete style.bold;
      delete style.dim;
      delete style.italic;
      delete style.underline;
      delete style.strike;
      delete style.inverse;
    } else if (code === 1) style.bold = true;
    else if (code === 2) style.dim = true;
    else if (code === 3) style.italic = true;
    else if (code === 4) style.underline = true;
    else if (code === 7) style.inverse = true;
    else if (code === 9) style.strike = true;
    else if (code === 21 || code === 22) {
      delete style.bold;
      delete style.dim;
    } else if (code === 23) delete style.italic;
    else if (code === 24) delete style.underline;
    else if (code === 27) delete style.inverse;
    else if (code === 29) delete style.strike;
    else if (code >= 30 && code <= 37) style.color = resolveAnsiColor(code - 30);
    else if (code === 39) delete style.color;
    else if (code >= 40 && code <= 47) style.backgroundColor = resolveAnsiColor(code - 40);
    else if (code === 49) delete style.backgroundColor;
    else if (code >= 90 && code <= 97) style.color = resolveAnsiColor(code - 90 + 8);
    else if (code >= 100 && code <= 107) style.backgroundColor = resolveAnsiColor(code - 100 + 8);
    else if (code === 38 || code === 48) {
      const isForeground = code === 38;
      const mode = codes[i + 1];
      if (mode === 5) {
        const color = resolveAnsiColor(codes[i + 2] ?? -1);
        if (color) {
          if (isForeground) style.color = color;
          else style.backgroundColor = color;
        }
        i += 2;
      } else if (mode === 2) {
        const color = rgbColor(codes[i + 2] ?? 0, codes[i + 3] ?? 0, codes[i + 4] ?? 0);
        if (isForeground) style.color = color;
        else style.backgroundColor = color;
        i += 4;
      }
    }
  }
}

function styleKey(style: AnsiStyle): string {
  return [
    style.color ?? '',
    style.backgroundColor ?? '',
    style.bold ? 'b' : '',
    style.dim ? 'd' : '',
    style.italic ? 'i' : '',
    style.underline ? 'u' : '',
    style.strike ? 's' : '',
    style.inverse ? 'v' : '',
  ].join('|');
}

function pushSegment(segments: AnsiSegment[], text: string, style: AnsiStyle): void {
  if (!text) return;
  const previous = segments[segments.length - 1];
  if (previous && styleKey(style) === styleKey(previous)) {
    previous.text += text;
    return;
  }
  const segment: AnsiSegment = { text };
  if (style.color) segment.color = style.color;
  if (style.backgroundColor) segment.backgroundColor = style.backgroundColor;
  if (style.bold) segment.bold = true;
  if (style.dim) segment.dim = true;
  if (style.italic) segment.italic = true;
  if (style.underline) segment.underline = true;
  if (style.strike) segment.strike = true;
  if (style.inverse) segment.inverse = true;
  segments.push(segment);
}

function isPrintableControl(char: string): boolean {
  const code = char.charCodeAt(0);
  if (char === '\n' || char === '\t') return true;
  if (code < 0x20 || code === 0x7f) return false;
  return true;
}

/**
 * Parse terminal output into styled segments. Consecutive text with the same
 * style is merged so the renderer emits far fewer spans than raw chunks.
 */
export function parseAnsi(input: string): AnsiSegment[] {
  if (!input) return [];
  const text = normalizeLines(input).replace(TRAILING_ESCAPE_RE, '');
  const segments: AnsiSegment[] = [];
  const style: AnsiStyle = {};
  let buffer = '';

  const flush = (): void => {
    if (buffer) {
      pushSegment(segments, buffer, style);
      buffer = '';
    }
  };

  let index = 0;
  while (index < text.length) {
    const char = text[index];
    if (char === '\x1b') {
      flush();
      const next = text[index + 1];
      if (next === '[') {
        // CSI: parameter bytes followed by an intermediate/final byte.
        let cursor = index + 2;
        while (cursor < text.length && !/[@-~]/.test(text[cursor])) cursor += 1;
        const final = text[cursor];
        if (final === 'm') {
          applySgr(text.slice(index + 2, cursor), style);
        }
        index = cursor < text.length ? cursor + 1 : text.length;
        continue;
      }
      if (next === ']') {
        // OSC (hyperlinks, window titles): drop up to BEL or ST.
        let cursor = index + 2;
        while (cursor < text.length) {
          if (text[cursor] === '\x07') { cursor += 1; break; }
          if (text[cursor] === '\x1b' && text[cursor + 1] === '\\') { cursor += 2; break; }
          cursor += 1;
        }
        index = cursor;
        continue;
      }
      if (next === '(' || next === ')' || next === '*' || next === '+') {
        index += 3;
        continue;
      }
      index += 2;
      continue;
    }
    if (isPrintableControl(char)) buffer += char;
    index += 1;
  }
  flush();
  return segments;
}

/** Plain text with all terminal control sequences removed. */
export function stripAnsi(input: string): string {
  return parseAnsi(input).map((segment) => segment.text).join('');
}

/**
 * Keep the tail of a large buffer so the DOM only renders recent scrollback.
 * Returns the original text when it already fits.
 */
export function tailTerminalBuffer(
  input: string,
  maxLines: number,
): { text: string; hiddenLines: number } {
  if (!input) return { text: '', hiddenLines: 0 };
  const lines = input.split('\n');
  if (lines.length <= maxLines) return { text: input, hiddenLines: 0 };
  const hiddenLines = lines.length - maxLines;
  return { text: lines.slice(hiddenLines).join('\n'), hiddenLines };
}
