// Own file on purpose: framer-motion caches the reduced-motion media query at
// first use, so the preference has to be in place before this suite renders.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { HOURLY_GREETINGS, renderGreeting } from '../lib/greetings';
import { EmptyState } from '../components/chat/EmptyState';

const queries: string[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 2, 9, 21, 40, 0, 0));
  vi.stubGlobal('matchMedia', (query: string) => {
    queries.push(query);
    return {
      matches: query.includes('prefers-reduced-motion'),
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    };
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('prefers-reduced-motion', () => {
  it('asks for the reduced-motion preference and drops the travel animation', () => {
    const { getByRole } = render(
      <MemoryRouter>
        <EmptyState />
      </MemoryRouter>,
    );

    const heading = getByRole('heading', { level: 1 });
    const pool = HOURLY_GREETINGS[21].map((line) => renderGreeting(line));

    expect(pool).toContain(heading.textContent ?? '');
    expect(queries).toContain('(prefers-reduced-motion: reduce)');
    // No vertical travel: the line arrives at its final position.
    expect(heading.style.transform === '' || heading.style.transform === 'none').toBe(true);
  });
});
