/**
 * PDF text extraction.
 *
 * A dependency-free extractor for the common case: PDFs whose text lives in
 * uncompressed or FlateDecode content streams. It is not a full PDF renderer —
 * scanned pages have no text layer, subset fonts without a usable encoding can
 * come out garbled, and both cases are reported honestly instead of being
 * presented as a successful read.
 *
 * The byte-level decode and stream inflation are async because
 * `DecompressionStream` is the only decompressor available in both the browser
 * and the run server without adding a zlib dependency.
 */

const PDF_MAGIC = '%PDF-';
const MAX_STREAMS = 400;
const MAX_TEXT_CHARS = 200_000;

export interface PdfText {
  text: string;
  title?: string;
  pages: number;
  /** True when the PDF declares encryption; text extraction is not attempted. */
  encrypted: boolean;
}

export function isPdfBytes(bytes: Uint8Array, contentType = '', url = ''): boolean {
  if (bytes.byteLength >= 5) {
    const head = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3], bytes[4]);
    if (head === PDF_MAGIC) return true;
  }
  if (/application\/pdf/i.test(contentType)) return true;
  return /\.pdf(?:$|[?#])/i.test(url);
}

function latin1(bytes: Uint8Array, from = 0, to = bytes.length): string {
  let output = '';
  const chunkSize = 8_192;
  for (let index = from; index < to; index += chunkSize) {
    const end = Math.min(to, index + chunkSize);
    output += String.fromCharCode(...bytes.subarray(index, end));
  }
  return output;
}

function toBytes(text: string): Uint8Array {
  const bytes = new Uint8Array(text.length);
  for (let index = 0; index < text.length; index++) bytes[index] = text.charCodeAt(index) & 0xff;
  return bytes;
}

async function inflate(bytes: Uint8Array): Promise<Uint8Array | null> {
  if (typeof DecompressionStream === 'undefined') return null;
  for (const format of ['deflate', 'deflate-raw'] as const) {
    try {
      const decompressed = new Blob([bytes.slice()])
        .stream()
        .pipeThrough(new DecompressionStream(format));
      const buffer = await new Response(decompressed).arrayBuffer();
      if (buffer.byteLength > 0) return new Uint8Array(buffer);
    } catch {
      // Try the next framing; some producers write raw deflate without zlib headers.
    }
  }
  return null;
}

/** Read one `( ... )` literal string starting at the opening parenthesis. */
function readLiteralString(content: string, start: number): [string, number] {
  let index = start + 1;
  let depth = 1;
  let output = '';
  while (index < content.length && depth > 0) {
    const char = content[index];
    if (char === '\\') {
      const next = content[index + 1];
      const simple: Record<string, string> = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', '(': '(', ')': ')', '\\': '\\' };
      if (next !== undefined && simple[next] !== undefined) {
        output += simple[next];
        index += 2;
        continue;
      }
      if (next !== undefined && /[0-7]/.test(next)) {
        const octal = /^[0-7]{1,3}/.exec(content.slice(index + 1))?.[0] ?? '';
        output += String.fromCharCode(Number.parseInt(octal, 8));
        index += 1 + octal.length;
        continue;
      }
      index += 2;
      continue;
    }
    if (char === '(') depth += 1;
    if (char === ')') {
      depth -= 1;
      if (depth === 0) break;
    }
    output += char;
    index += 1;
  }
  return [output, index + 1];
}

/** Read one `< ... >` hex string. */
function readHexString(content: string, start: number): [string, number] {
  const end = content.indexOf('>', start + 1);
  if (end < 0) return ['', start + 1];
  const hex = content.slice(start + 1, end).replace(/[^0-9a-f]/gi, '');
  let output = '';
  for (let index = 0; index + 1 < hex.length; index += 2) {
    output += String.fromCharCode(Number.parseInt(hex.slice(index, index + 2), 16));
  }
  return [output, end + 1];
}

/**
 * Pull text-showing operators out of one content stream. Only strings inside
 * BT/ET are read, so page furniture that happens to be drawn as text is not
 * mistaken for prose.
 */
export function textFromPdfContent(content: string): string {
  let output = '';
  let index = 0;
  let inText = false;
  const isWordChar = (char: string | undefined) => char !== undefined && /[A-Za-z0-9]/.test(char);

  while (index < content.length) {
    if (!inText && content.startsWith('BT', index) && !isWordChar(content[index - 1])) {
      inText = true;
      index += 2;
      continue;
    }
    if (inText && content.startsWith('ET', index) && !isWordChar(content[index - 1])) {
      inText = false;
      output += '\n';
      index += 2;
      continue;
    }
    if (!inText) {
      index += 1;
      continue;
    }

    const char = content[index];
    if (char === '(') {
      const [text, next] = readLiteralString(content, index);
      output += text;
      index = next;
      continue;
    }
    if (char === '<' && content[index + 1] !== '<') {
      const [text, next] = readHexString(content, index);
      output += text;
      index = next;
      continue;
    }
    if (content.startsWith('Td', index) || content.startsWith('TD', index) || content.startsWith('T*', index)) {
      output += '\n';
      index += 2;
      continue;
    }
    if (char === "'" || char === '"') {
      output += '\n';
      index += 1;
      continue;
    }
    index += 1;
  }
  return output;
}

function stripControlCharacters(value: string): string {
  let output = '';
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (char === '\n') output += '\n';
    else if (char === '\r') output += '';
    else if (char === '\t' || code >= 0x20) output += char;
    else output += ' ';
  }
  return output;
}

function cleanExtractedText(raw: string): string {
  return stripControlCharacters(raw)
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter((line, index, all) => line.length > 0 && line !== all[index - 1])
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Text is only useful if it is mostly letters/numbers, not binary noise. */
function looksLikeText(text: string): boolean {
  if (text.length < 24) return false;
  const visible = text.replace(/\s/g, '');
  if (visible.length === 0) return false;
  const meaningful = (text.match(/[\p{L}\p{N}]/gu) ?? []).length;
  return meaningful / visible.length >= 0.5;
}

export async function extractPdfText(bytes: Uint8Array): Promise<PdfText> {
  const raw = latin1(bytes);
  const encrypted = /\/Encrypt\s/.test(raw.slice(0, 4_000)) || /\/Encrypt\s+\d+\s+\d+\s+R/.test(raw);
  const titleMatch = /\/Title\s*\(([^)]{1,300})\)/.exec(raw.slice(0, 30_000));
  const pages = Math.max(1, (raw.match(/\/Type\s*\/Page[^s]/g) ?? []).length);

  if (encrypted) {
    return { text: '', pages, encrypted: true, ...(titleMatch ? { title: decodePdfTitle(titleMatch[1]) } : {}) };
  }

  const chunks: string[] = [];
  let cursor = 0;
  let streams = 0;

  while (streams < MAX_STREAMS) {
    const marker = raw.indexOf('stream', cursor);
    if (marker < 0) break;
    // Ignore `endstream` and the word inside dictionaries.
    if (raw.slice(marker - 3, marker) === 'end') {
      cursor = marker + 6;
      continue;
    }
    let start = marker + 6;
    if (raw[start] === '\r') start += 1;
    if (raw[start] === '\n') start += 1;
    const end = raw.indexOf('endstream', start);
    if (end < 0) break;

    const dictionary = raw.slice(Math.max(0, marker - 800), marker);
    const flate = /\/FlateDecode/.test(dictionary);
    const data = toBytes(raw.slice(start, end));
    streams += 1;
    cursor = end + 9;

    let content: Uint8Array | null = data;
    if (flate) content = await inflate(data);
    if (!content) continue;
    chunks.push(textFromPdfContent(latin1(content)));
    if (chunks.join('').length > MAX_TEXT_CHARS) break;
  }

  const text = cleanExtractedText(chunks.join('\n'))
    .slice(0, MAX_TEXT_CHARS);

  return {
    text: looksLikeText(text) ? text : '',
    pages,
    encrypted: false,
    ...(titleMatch ? { title: decodePdfTitle(titleMatch[1]) } : {}),
  };
}

function decodePdfTitle(value: string): string {
  return value.replace(/\\([nrt()\\])/g, (_, escaped: string) => ({ n: '\n', r: '\r', t: '\t', '(': '(', ')': ')', '\\': '\\' }[escaped] ?? escaped)).trim();
}
