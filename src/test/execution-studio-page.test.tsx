import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { MotionConfig } from 'framer-motion';

const VERCEL_NOT_FOUND = 'The page could not be found\n\nNOT_FOUND\n\nbom1::nrt28-1794724876148-396151c269f7';

describe('ExecutionStudioPage under Vercel static 404', () => {
  beforeEach(() => {
    vi.resetModules();
    window.localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders cleanly without displaying NOT_FOUND error banner', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(VERCEL_NOT_FOUND, { status: 404, headers: { 'Content-Type': 'text/plain' } })),
    );

    const { ExecutionStudioPage } = await import('../pages/ExecutionStudioPage');
    render(
      <MotionConfig reducedMotion="always">
        <ExecutionStudioPage />
      </MotionConfig>,
    );

    await waitFor(() => {
      expect(screen.getAllByText('No runs yet').length).toBeGreaterThan(0);
    });

    expect(screen.queryByRole('alert')).toBeNull();
    expect(document.body.textContent).not.toContain('NOT_FOUND');
    expect(document.body.textContent).not.toContain('The page could not be found');
  });
});
