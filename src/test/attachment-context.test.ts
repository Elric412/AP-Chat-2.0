// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { extractAttachmentText, describeAttachmentContext } from '../engine/attachment-context';
import type { ProcessedAttachment } from '../engine/attachment-processor';

function make(
  name: string,
  type: 'text/markdown' | 'image/png' | 'application/pdf' | 'application/octet-stream',
  body: string,
): ProcessedAttachment {
  const classified = type === 'image/png' ? 'image' : type === 'application/pdf' ? 'document' : 'document';
  return {
    dataUrl: `data:${type};base64,${Buffer.from(body, 'utf-8').toString('base64')}`,
    attachment: {
      id: `a-${name}`,
      conversationId: 'c-1',
      type: classified as ProcessedAttachment['attachment']['type'],
      fileName: name,
      mimeType: type,
      size: body.length,
      data: new ArrayBuffer(0),
      metadata: {},
      createdAt: 0,
    },
  };
}

describe('attachment context', () => {
  it('inlines a document as text so the model can read it', () => {
    const context = extractAttachmentText([make('design-system.md', 'text/markdown', '# Tokens\n--radius-lg: 12px')]);
    expect(context.included).toEqual(['design-system.md']);
    expect(context.block).toContain('<attachments>');
    expect(context.block).toContain('name="design-system.md"');
    expect(context.block).toContain('--radius-lg: 12px');
    expect(context.block).toContain('language="md"');
  });

  it('reads a payload from the data URL even when the buffer was lost in transport', () => {
    // JSON transport turns an ArrayBuffer into {}, so the data URL is the source.
    const attachment = make('notes.txt', 'text/markdown', 'hello from the file');
    const context = extractAttachmentText([{ ...attachment, attachment: { ...attachment.attachment, data: {} as ArrayBuffer } }]);
    expect(context.block).toContain('hello from the file');
  });

  it('never duplicates an image as text', () => {
    const context = extractAttachmentText([make('shot.png', 'image/png', 'binary')]);
    expect(context.block).toBe('');
    expect(context.skipped[0].reason).toContain('native image part');
  });

  it('reports a binary document instead of feeding the model mojibake', () => {
    const context = extractAttachmentText([make('report.pdf', 'application/pdf', '%PDF-1.7 binary')]);
    expect(context.block).toBe('');
    expect(context.skipped[0].fileName).toBe('report.pdf');
    expect(describeAttachmentContext(context)).toContain('not inlined');
  });

  it('sniffs an unlabelled text payload', () => {
    const context = extractAttachmentText([make('mystery', 'application/octet-stream', 'plain words here')]);
    expect(context.block).toContain('plain words here');
  });

  it('returns no block when nothing was attached', () => {
    expect(extractAttachmentText(undefined)).toEqual({ block: '', included: [], skipped: [] });
  });

  it('reports a file whose content never arrived', () => {
    const empty = make('empty.md', 'text/markdown', '');
    const context = extractAttachmentText([empty]);
    expect(context.included).toHaveLength(0);
    expect(context.block).toBe('');
    expect(context.skipped[0].reason).toContain('no readable content');
  });
});
