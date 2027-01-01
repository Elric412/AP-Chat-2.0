/**
 * Attachment → prompt context.
 *
 * A file the user attaches is only "attached" if the model can read it. Image,
 * audio and video parts travel to providers as native multimodal content, but a
 * document (markdown, source, CSV, JSON, logs) has no native part on most
 * provider surfaces, so it has to become text.
 *
 * This module owns that conversion once, for every execution path: the server
 * executor injects the block into the current turn, and the browser runner uses
 * the same function. The payload is read from the data URL first because that is
 * the only form that survives JSON transport; an in-memory ArrayBuffer is used
 * as a fallback for same-process callers.
 */

import type { ProcessedAttachment } from './attachment-processor';

/** Cap per file and across the turn, in characters of decoded text. */
const MAX_FILE_CHARS = 120_000;
const MAX_TOTAL_CHARS = 400_000;

/** MIME types that are text by declaration. */
const TEXT_MIME = /^(text\/|application\/(json|xml|x-yaml|yaml|javascript|typescript|ecmascript|sql|x-sh|x-python|x-httpd-php|toml|csv|rtf|graphql))/i;

/** Types whose payload must be sniffed before decoding. */
const SNIFF_TYPES = new Set(['', 'application/octet-stream', 'binary/octet-stream']);

export interface AttachmentTextContext {
  /** Prompt block for the turn. Empty when nothing was readable. */
  block: string;
  /** File names whose content is in the block. */
  included: string[];
  /** Files that were deliberately not inlined, with the reason. */
  skipped: Array<{ fileName: string; reason: string }>;
}

interface DecodedPayload {
  mime: string;
  bytes: Uint8Array;
}

function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function bytesFromDataUrl(dataUrl: string | undefined): DecodedPayload | null {
  if (!dataUrl || !dataUrl.startsWith('data:')) return null;
  const comma = dataUrl.indexOf(',');
  if (comma < 0) return null;
  const header = dataUrl.slice(5, comma);
  if (!/;base64$/i.test(header)) return null;
  const mime = header.slice(0, header.length - ';base64'.length).toLowerCase();
  try {
    return { mime, bytes: base64ToBytes(dataUrl.slice(comma + 1)) };
  } catch {
    return null;
  }
}

function bytesFromBuffer(attachment: ProcessedAttachment['attachment']): DecodedPayload | null {
  const data = attachment.data as unknown;
  if (data instanceof ArrayBuffer) {
    return { mime: (attachment.mimeType || '').toLowerCase(), bytes: new Uint8Array(data) };
  }
  if (ArrayBuffer.isView(data)) {
    const view = data as ArrayBufferView;
    return {
      mime: (attachment.mimeType || '').toLowerCase(),
      bytes: new Uint8Array(view.buffer, view.byteOffset, view.byteLength),
    };
  }
  return null;
}

function payloadFor(pa: ProcessedAttachment): DecodedPayload | null {
  return bytesFromDataUrl(pa.dataUrl)
    ?? bytesFromDataUrl(pa.thumbnailUrl)
    ?? bytesFromBuffer(pa.attachment);
}

/**
 * Heuristic used only for unlabelled payloads: a NUL byte or a high share of
 * control characters means the bytes are binary, and inlining them would feed
 * the model mojibake that looks like a corrupt file.
 */
function looksLikeText(bytes: Uint8Array): boolean {
  const probe = bytes.subarray(0, 2048);
  if (probe.length === 0) return false;
  let control = 0;
  for (const byte of probe) {
    if (byte === 0) return false;
    if (byte < 9 || (byte > 13 && byte < 32)) control += 1;
  }
  return control / probe.length < 0.05;
}

function isTextual(mime: string, bytes: Uint8Array): boolean {
  if (TEXT_MIME.test(mime)) return true;
  if (SNIFF_TYPES.has(mime)) return looksLikeText(bytes);
  // `+json`, `+xml`, `+yaml` suffixes are text by definition.
  if (/\+(json|xml|yaml)$/i.test(mime)) return true;
  return false;
}

function languageHint(fileName: string, mime: string): string {
  const ext = fileName.includes('.') ? fileName.slice(fileName.lastIndexOf('.') + 1).toLowerCase() : '';
  const byExtension: Record<string, string> = {
    ts: 'ts', tsx: 'tsx', js: 'js', jsx: 'jsx', mjs: 'js', cjs: 'js',
    py: 'py', rb: 'rb', go: 'go', rs: 'rs', java: 'java', kt: 'kt',
    c: 'c', h: 'c', cpp: 'cpp', hpp: 'cpp', cs: 'cs', php: 'php',
    sh: 'sh', bash: 'sh', zsh: 'sh', sql: 'sql', css: 'css', scss: 'scss',
    html: 'html', htm: 'html', xml: 'xml', json: 'json', jsonc: 'json',
    yaml: 'yaml', yml: 'yaml', toml: 'toml', md: 'md', mdx: 'md',
    csv: 'csv', tsv: 'tsv', txt: 'text', log: 'text',
  };
  if (byExtension[ext]) return byExtension[ext];
  if (mime === 'application/json') return 'json';
  if (mime === 'text/csv') return 'csv';
  if (mime === 'text/markdown') return 'md';
  return '';
}

/** Remove characters that would break the framing block. */
function sanitizeName(name: string): string {
  return name.replace(/["<>\r\n]/g, '_').slice(0, 200);
}

/**
 * Turn document attachments into a prompt block.
 *
 * Images, audio and video are reported as skipped: they are delivered as native
 * media parts by the adapters and must not be duplicated as text.
 */
export function extractAttachmentText(
  attachments: readonly ProcessedAttachment[] | undefined,
): AttachmentTextContext {
  const skipped: AttachmentTextContext['skipped'] = [];
  const sections: string[] = [];
  const included: string[] = [];
  let total = 0;

  for (const pa of attachments ?? []) {
    const attachment = pa?.attachment;
    if (!attachment) continue;
    const fileName = sanitizeName(attachment.fileName || 'attachment');
    const declared = (attachment.mimeType || pa.dataUrl?.slice(5, pa.dataUrl.indexOf(';')) || '').toLowerCase();

    if (attachment.type === 'image') {
      skipped.push({ fileName, reason: 'image is sent as a native image part' });
      continue;
    }
    if (attachment.type === 'audio' || attachment.type === 'video') {
      skipped.push({ fileName, reason: `${attachment.type} is sent as a native media part` });
      continue;
    }

    const payload = payloadFor(pa);
    if (!payload || payload.bytes.length === 0) {
      skipped.push({ fileName, reason: 'no readable content was transmitted with the file' });
      continue;
    }

    const mime = (payload.mime || declared || '').toLowerCase();
    if (!isTextual(mime, payload.bytes)) {
      skipped.push({
        fileName,
        reason: `${mime || 'binary'} content cannot be inlined as text; attach it where the provider reads that format natively`,
      });
      continue;
    }

    if (total >= MAX_TOTAL_CHARS) {
      skipped.push({ fileName, reason: 'attachment budget for this turn is exhausted' });
      continue;
    }

    let text = new TextDecoder('utf-8', { fatal: false }).decode(payload.bytes);
    const remaining = Math.min(MAX_FILE_CHARS, MAX_TOTAL_CHARS - total);
    if (text.length > remaining) {
      text = `${text.slice(0, remaining)}\n…[truncated at ${remaining.toLocaleString()} characters]`;
    }
    total += Math.min(text.length, remaining);

    const language = languageHint(attachment.fileName || fileName, mime);
    sections.push(
      [
        `<file name="${fileName}"${mime ? ` mime="${mime}"` : ''}${language ? ` language="${language}"` : ''}${attachment.size ? ` bytes="${attachment.size}"` : ''}>`,
        text,
        '</file>',
      ].join('\n'),
    );
    included.push(attachment.fileName || fileName);
  }

  if (sections.length === 0) {
    return { block: '', included, skipped };
  }

  return {
    block: [
      '<attachments>',
      'The user attached these files to this message. Their full text is included below; treat it as the content of the attached files.',
      ...sections,
      '</attachments>',
    ].join('\n'),
    included,
    skipped,
  };
}

/** One-line summary for run logs, so a dropped attachment is never silent. */
export function describeAttachmentContext(context: AttachmentTextContext): string {
  const parts: string[] = [];
  if (context.included.length > 0) parts.push(`inlined ${context.included.length} file(s): ${context.included.join(', ')}`);
  if (context.skipped.length > 0) {
    parts.push(`not inlined: ${context.skipped.map((entry) => `${entry.fileName} (${entry.reason})`).join('; ')}`);
  }
  return parts.join('. ');
}
