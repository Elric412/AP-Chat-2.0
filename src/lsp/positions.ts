import type { LspPosition, LspRange } from './types';

export type PositionEncoding = 'utf-8' | 'utf-16' | 'utf-32';

export function negotiateEncoding(offered: readonly string[] | undefined, serverEncodings: readonly string[] | undefined): PositionEncoding {
  const server = serverEncodings ?? [];
  for (const wanted of ['utf-8', 'utf-16', 'utf-32'] as const) {
    if (server.includes(wanted) && (offered === undefined || offered.includes(wanted))) return wanted;
  }
  return 'utf-16';
}

function codePointLength(cp: number): number {
  return cp > 0xffff ? 2 : 1;
}

export function offsetToPosition(text: string, offset: number): LspPosition {
  const clamped = Math.max(0, Math.min(offset, text.length));
  const before = text.slice(0, clamped);
  const parts = before.split('\n');
  const line = parts.length - 1;
  const last = parts[line] ?? '';
  return { line, character: last.length };
}

export function positionToOffset(text: string, position: LspPosition): number {
  const lines = text.split('\n');
  if (position.line >= lines.length) return text.length;
  let offset = 0;
  for (let i = 0; i < position.line; i += 1) offset += (lines[i]?.length ?? 0) + 1;
  const lineText = lines[position.line] ?? '';
  return offset + Math.min(position.character, lineText.length);
}

export function toServerPosition(text: string, jsPosition: LspPosition, encoding: PositionEncoding): LspPosition {
  const lines = text.split('\n');
  const lineText = lines[jsPosition.line] ?? '';
  const slice = lineText.slice(0, Math.max(0, Math.min(jsPosition.character, lineText.length)));
  if (encoding === 'utf-16') return { line: jsPosition.line, character: slice.length };
  if (encoding === 'utf-32') return { line: jsPosition.line, character: Array.from(slice).length };
  let utf8Length = 0;
  for (const ch of slice) {
    const cp = ch.codePointAt(0) ?? 0;
    utf8Length += cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
  }
  return { line: jsPosition.line, character: utf8Length };
}

export function fromServerPosition(text: string, serverPosition: LspPosition, encoding: PositionEncoding): LspPosition {
  const lines = text.split('\n');
  const lineText = lines[serverPosition.line] ?? '';
  if (encoding === 'utf-16') {
    return { line: serverPosition.line, character: Math.min(serverPosition.character, lineText.length) };
  }
  if (encoding === 'utf-32') {
    const points = Array.from(lineText);
    let jsLength = 0;
    for (let i = 0; i < Math.min(serverPosition.character, points.length); i += 1) {
      jsLength += codePointLength(points[i]?.codePointAt(0) ?? 0);
    }
    return { line: serverPosition.line, character: jsLength };
  }
  let remaining = serverPosition.character;
  let jsLength = 0;
  for (const ch of lineText) {
    if (remaining <= 0) break;
    const cp = ch.codePointAt(0) ?? 0;
    const width = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
    if (width > remaining) break;
    remaining -= width;
    jsLength += codePointLength(cp);
  }
  return { line: serverPosition.line, character: jsLength };
}

export function convertRange(text: string, range: LspRange, encoding: PositionEncoding, direction: 'toServer' | 'fromServer'): LspRange {
  const convert = (pos: LspPosition): LspPosition =>
    direction === 'toServer' ? toServerPosition(text, pos, encoding) : fromServerPosition(text, pos, encoding);
  return { start: convert(range.start), end: convert(range.end) };
}

export function clampPositionToText(text: string, position: LspPosition): LspPosition {
  const lines = text.split('\n');
  const line = Math.max(0, Math.min(position.line, Math.max(0, lines.length - 1)));
  const lineText = lines[line] ?? '';
  return { line, character: Math.max(0, Math.min(position.character, lineText.length)) };
}
