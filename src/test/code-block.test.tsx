// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { render } from '@testing-library/react';
import { CodeBlock } from '../components/chat/CodeBlock';

describe('CodeBlock line numbering', () => {
  it('renders sequential 1-based line numbers and widens the gutter for 3-digit lines', () => {
    const code = Array.from({ length: 120 }, (_, i) => `const line${i + 1} = ${i + 1};`).join('\n');
    const { container } = render(
      <CodeBlock
        language="ts"
        code={code}
        messageId="m-code"
        conversationId="c-code"
      />,
    );

    const linesRoot = container.querySelector('[style*="--cb-gutter-digits"]') as HTMLElement | null;
    expect(linesRoot).not.toBeNull();
    expect(linesRoot?.style.getPropertyValue('--cb-gutter-digits')).toBe('3');

    const gutters = Array.from(container.querySelectorAll('[aria-hidden="true"]'))
      .filter((el) => el.tagName === 'SPAN' && /^\d+$/.test(el.textContent ?? ''));
    expect(gutters).toHaveLength(120);
    expect(gutters[0]?.textContent).toBe('1');
    expect(gutters[99]?.textContent).toBe('100');
    expect(gutters[119]?.textContent).toBe('120');
  });

  it('normalizes CRLF line endings so rows stay 1:1 with code lines', () => {
    const code = 'line one\r\nline two\r\nline three';
    const { container } = render(
      <CodeBlock
        language="html"
        code={code}
        messageId="m-crlf"
        conversationId="c-crlf"
      />,
    );

    const linesRoot = container.querySelector('[style*="--cb-gutter-digits"]') as HTMLElement | null;
    expect(linesRoot?.style.getPropertyValue('--cb-gutter-digits')).toBe('2');

    const codeCells = Array.from(container.querySelectorAll('code'));
    expect(codeCells.map((el) => el.textContent)).toEqual(['line one', 'line two', 'line three']);
  });
});
