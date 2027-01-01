import { describe, expect, it } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { MessageContent, parseSegments } from '../components/chat/MessageContent';
import { SourcesSection } from '../components/chat/SourcesSection';
import type { StructuredSource } from '../lib/citations';

const SAMPLE_SOURCES: StructuredSource[] = [
  {
    id: 'src-1',
    index: 1,
    title: 'Applying Information Thermodynamics to Neural Energy Trade-offs',
    url: 'https://arxiv.org/abs/2409.17599v1',
    domain: 'arxiv.org',
    publisher: 'arXiv',
    sourceType: 'paper',
    publishedAt: '2024-09-26',
    excerpt: 'Models link metabolic energy constraints directly to neural coding capacity.',
    claimSupported: 'Energy-information trade-offs constrain neural representations.',
    claimStatus: 'verified',
  },
];

describe('MessageContent rich rendering & citations', () => {
  it('tolerates unclosed code and display math fences while streaming', () => {
    const codeSegs = parseSegments('Intro\n```ts\nconst x = 1;');
    expect(codeSegs).toHaveLength(2);
    expect(codeSegs[1]).toMatchObject({ kind: 'code', language: 'ts', open: true });

    const mathSegs = parseSegments('Result:\n$$\nE = mc^2');
    expect(mathSegs).toHaveLength(2);
    expect(mathSegs[1]).toMatchObject({ kind: 'math', open: true });
  });

  it('renders headings, task lists, aligned tables, strikethrough, inline math, and avoids currency false positives', () => {
    render(
      <MessageContent
        messageId="m-rich"
        conversationId="c-rich"
        text={[
          '## Findings',
          '',
          '- [x] Verified baseline',
          '- [ ] Pending follow-up',
          '',
          'Price is $5 and $10; energy is $\\alpha + \\beta$ with ~~old~~ text.',
          '',
          '| Metric | Value |',
          '| :--- | ---: |',
          '| Latency | 120ms |',
        ].join('\n')}
      />,
    );

    expect(screen.getByRole('heading', { name: 'Findings' })).toBeInTheDocument();
    expect(screen.getByText('Verified baseline')).toBeInTheDocument();
    expect(screen.getByText('Pending follow-up')).toBeInTheDocument();
    expect(screen.getByText(/Price is \$5 and \$10/)).toBeInTheDocument();
    expect(screen.getByText(/α \+ β/)).toBeInTheDocument();
    expect(screen.getByText('old').tagName.toLowerCase()).toBe('del');
    expect(screen.getByRole('columnheader', { name: 'Value' })).toBeInTheDocument();
    expect(screen.getByRole('cell', { name: '120ms' })).toBeInTheDocument();
  });

  it('opens an inline citation detail popover with real source metadata', () => {
    render(
      <MessageContent
        messageId="m-cite"
        conversationId="c-cite"
        sources={SAMPLE_SOURCES}
        text="Recent work studies energy trade-offs [1]."
      />,
    );

    const chip = screen.getByRole('button', {
      name: /Applying Information Thermodynamics to Neural Energy Trade-offs/i,
    });
    fireEvent.click(chip);
    expect(screen.getByText('Models link metabolic energy constraints directly to neural coding capacity.')).toBeInTheDocument();
    expect(screen.getByText(/Energy-information trade-offs constrain neural representations/i)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Open/i })).toHaveAttribute('href', 'https://arxiv.org/abs/2409.17599v1');
  });

  it('renders SourcesSection collapsed by default and hides it when no sources exist', () => {
    const { container, rerender } = render(<SourcesSection sources={[]} />);
    expect(container.firstChild).toBeNull();

    rerender(<SourcesSection sources={SAMPLE_SOURCES} />);
    const toggle = screen.getByRole('button', { name: /Sources/i });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('Applying Information Thermodynamics to Neural Energy Trade-offs')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Show excerpt/i }));
    expect(screen.getByText('Models link metabolic energy constraints directly to neural coding capacity.')).toBeInTheDocument();
  });

  it('shows both the excerpt and the supported claim in source details without inventing metadata', () => {
    render(<SourcesSection sources={SAMPLE_SOURCES} />);
    fireEvent.click(screen.getByRole('button', { name: /Sources/i }));
    fireEvent.click(screen.getByRole('button', { name: /Show excerpt/i }));
    expect(screen.getByText('Models link metabolic energy constraints directly to neural coding capacity.')).toBeInTheDocument();
    expect(screen.getByText(/Energy-information trade-offs constrain neural representations/i)).toBeInTheDocument();
    expect(screen.getByText(/Claim \(verified\):/i)).toBeInTheDocument();
  });

  it('offers source-type filters when 4+ sources span multiple types', () => {
    const mixed: StructuredSource[] = [
      ...SAMPLE_SOURCES,
      { id: 'src-2', index: 2, title: 'Electrophysiology Press Note', url: 'https://news.google.com/a', domain: 'news.google.com', publisher: 'news.google.com', sourceType: 'news' },
      { id: 'src-3', index: 3, title: 'Recording Toolkit Repo', url: 'https://github.com/org/toolkit', domain: 'github.com', publisher: 'GitHub', sourceType: 'repository' },
      { id: 'src-4', index: 4, title: 'Signal Processing Docs', url: 'https://docs.example.org/guide', domain: 'docs.example.org', publisher: 'docs.example.org', sourceType: 'documentation' },
    ];
    render(<SourcesSection sources={mixed} />);
    fireEvent.click(screen.getByRole('button', { name: /Sources/i }));
    expect(screen.getByRole('tablist', { name: /Filter sources by type/i })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: /Repository/i }));
    expect(screen.getByText('Recording Toolkit Repo')).toBeInTheDocument();
    expect(screen.queryByText('Electrophysiology Press Note')).not.toBeInTheDocument();
  });
});
