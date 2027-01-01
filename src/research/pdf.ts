/**
 * Minimal, dependency-free PDF writer for research reports.
 *
 * The report is plain text; this produces a real downloadable PDF with
 * Helvetica text, page breaks and a valid cross-reference table. It is not a
 * layout engine and deliberately drops characters outside WinAnsi rather than
 * emitting a corrupt document.
 */

const PAGE_WIDTH = 612;
const PAGE_HEIGHT = 792;
const MARGIN = 50;
const FONT_SIZE = 10.5;
const LEADING = 14;
const MAX_LINE = 92;
const LINES_PER_PAGE = Math.floor((PAGE_HEIGHT - MARGIN * 2) / LEADING);

function ascii(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/[^\x20-\x7e\n]/g, '')
    .replace(/\t/g, '  ');
}

function wrap(text: string): string[] {
  const output: string[] = [];
  for (const rawLine of ascii(text).split('\n')) {
    const line = rawLine.trimEnd();
    if (!line) {
      output.push('');
      continue;
    }
    let current = '';
    for (const word of line.split(/\s+/)) {
      if (word.length > MAX_LINE) {
        if (current) {
          output.push(current);
          current = '';
        }
        for (let index = 0; index < word.length; index += MAX_LINE) {
          output.push(word.slice(index, index + MAX_LINE));
        }
        continue;
      }
      const candidate = current ? `${current} ${word}` : word;
      if (candidate.length > MAX_LINE) {
        output.push(current);
        current = word;
      } else {
        current = candidate;
      }
    }
    output.push(current);
  }
  return output;
}

function escapePdfText(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

export function createResearchPdf(text: string, title = 'Research report'): Uint8Array {
  const lines = wrap(`${title}\n\n${text}`);
  const pages: string[][] = [];
  for (let index = 0; index < lines.length; index += LINES_PER_PAGE) {
    pages.push(lines.slice(index, index + LINES_PER_PAGE));
  }
  if (pages.length === 0) pages.push(['']);

  const firstPageId = 4;
  const pageIds = pages.map((_, index) => firstPageId + index * 2);
  const objects = new Map<number, string>();
  objects.set(1, '<< /Type /Catalog /Pages 2 0 R >>');
  objects.set(
    2,
    `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>`,
  );
  objects.set(3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');

  pages.forEach((pageLines, index) => {
    const pageId = pageIds[index];
    const contentId = pageId + 1;
    const operations = ['BT', `/F1 ${FONT_SIZE} Tf`, `${LEADING} TL`, `${MARGIN} ${PAGE_HEIGHT - MARGIN} Td`];
    pageLines.forEach((line, lineIndex) => {
      if (lineIndex > 0) operations.push('T*');
      if (line) operations.push(`(${escapePdfText(line)}) Tj`);
    });
    operations.push('ET');
    const stream = operations.join('\n');
    objects.set(
      pageId,
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_WIDTH} ${PAGE_HEIGHT}] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentId} 0 R >>`,
    );
    objects.set(contentId, `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  });

  const maxId = Math.max(...objects.keys());
  let body = '%PDF-1.4\n';
  const offsets: number[] = [];
  for (let id = 1; id <= maxId; id += 1) {
    offsets[id] = body.length;
    body += `${id} 0 obj\n${objects.get(id) ?? '<< >>'}\nendobj\n`;
  }
  const xrefOffset = body.length;
  body += `xref\n0 ${maxId + 1}\n0000000000 65535 f \n`;
  for (let id = 1; id <= maxId; id += 1) {
    body += `${String(offsets[id]).padStart(10, '0')} 00000 n \n`;
  }
  body += `trailer\n<< /Size ${maxId + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;

  return new TextEncoder().encode(body);
}

export function researchPdfBlob(text: string, title?: string): Blob {
  const bytes = createResearchPdf(text, title);
  return new Blob([bytes.buffer as ArrayBuffer], { type: 'application/pdf' });
}
