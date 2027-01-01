import { describe, it, expect } from 'vitest';

import { createResearchPdf } from '../research/pdf';

const decode = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

describe('research PDF export', () => {
  it('writes a valid multi-page PDF with escaped text', () => {
    const report = Array.from({ length: 120 }, (_, index) => `Finding ${index + 1}: a supported claim (with a citation).`).join('\n');
    const pdf = decode(createResearchPdf(report, 'Project report'));

    expect(pdf.startsWith('%PDF-1.4')).toBe(true);
    expect(pdf).toContain('%%EOF');
    expect(pdf).toMatch(/\/Count [2-9]/);
    expect(pdf).toContain('Project report');
    expect(pdf).toContain('Finding 1: a supported claim \\(with a citation\\).');
    expect(pdf).toContain('startxref');
    expect(pdf).toContain('/BaseFont /Helvetica');
  });

  it('keeps a short report on one page', () => {
    const pdf = decode(createResearchPdf('One short finding.', 'Short'));
    expect(pdf).toContain('/Count 1');
    expect(pdf).toContain('One short finding.');
  });
});
