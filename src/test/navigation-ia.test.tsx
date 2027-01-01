import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
import { MotionConfig } from 'framer-motion';
import { StudioPage } from '../pages/StudioPage';
import { WorkPage } from '../pages/WorkPage';
import { ExtensionsPage } from '../pages/ExtensionsPage';
import { useAppStore } from '../store';

class MockResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

beforeAll(() => {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = MockResizeObserver;
});

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/api/jobs')) {
        return new Response(JSON.stringify({ jobs: [], durable: true, activeCount: 0 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/api/execution/runs')) {
        return new Response(JSON.stringify({ runs: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/api/superagent/state')) {
        return new Response(
          JSON.stringify({
            commitments: [],
            inbox: [],
            notifications: [],
            events: [],
            scoreboard: {
              commitmentsCreated: 0,
              commitmentsClosed: 0,
              closureRate: 0,
              p50TimeToCloseMs: 0,
              p95TimeToCloseMs: 0,
              humanMinutes: 0,
              interruptPrecision: 0,
              planRejectionRate: 0,
              incidents: 0,
              guardRecall: null,
              cacheHitRate: 0,
              costPerClosedUsd: 0,
              orphanViolations: 0,
            },
            usage: { inputTokens: 0, cachedInputTokens: 0, costUsd: 0, calls: 0 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/api/projects')) {
        return new Response(JSON.stringify({ projects: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }),
  );
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Consolidated IA destinations', () => {
  it('renders Studio tabs and supports /projects and /studio/artifacts routes', async () => {
    const map = new Map();
    map.set('art-1', {
      id: 'art-1',
      title: 'Release Checklist',
      type: 'markdown',
      content: '# Checklist\n\n- Ready',
      conversationId: 'conv-1',
      messageId: 'msg-1',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      version: 1,
      versions: [{ version: 1, content: '# Checklist\n\n- Ready', timestamp: Date.now() }],
    });
    useAppStore.setState((s) => {
      s.artifacts = map;
      return s;
    });

    render(
      <MotionConfig reducedMotion="always">
        <MemoryRouter initialEntries={['/studio/artifacts']}>
          <Routes>
            <Route path="/studio/:tab" element={<StudioPage />} />
          </Routes>
        </MemoryRouter>
      </MotionConfig>,
    );

    expect(screen.getByRole('heading', { name: 'Studio' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /Projects/i })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /Runs/i })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /Research/i })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /Artifacts/i })).toHaveAttribute('aria-selected', 'true');
    await waitFor(() => {
      expect(screen.getAllByText('Release Checklist').length).toBeGreaterThan(0);
    });
  });

  it('renders Work overview, jobs, and commitments routes cleanly', async () => {
    render(
      <MotionConfig reducedMotion="always">
        <MemoryRouter initialEntries={['/work/overview']}>
          <Routes>
            <Route path="/work/:tab" element={<WorkPage />} />
          </Routes>
        </MemoryRouter>
      </MotionConfig>,
    );

    expect(screen.getByRole('heading', { name: 'Work' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /Overview/i })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tab', { name: /Jobs/i })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /Commitments/i })).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByText('Needs your decision')).toBeInTheDocument();
    });
  });

  it('renders Extensions skills and plugins routes cleanly', async () => {
    render(
      <MotionConfig reducedMotion="always">
        <MemoryRouter initialEntries={['/extensions/plugins']}>
          <Routes>
            <Route path="/extensions/:tab" element={<ExtensionsPage />} />
          </Routes>
        </MemoryRouter>
      </MotionConfig>,
    );

    expect(screen.getByRole('heading', { name: 'Extensions' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /Skills/i })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /Plugins/i })).toHaveAttribute('aria-selected', 'true');
    await waitFor(() => {
      expect(screen.getByText('Catalog')).toBeInTheDocument();
    });
  });

  it('renders the design systems workspace in Extensions and filters the library', async () => {
    render(
      <MotionConfig reducedMotion="always">
        <MemoryRouter initialEntries={['/extensions/design']}>
          <Routes>
            <Route path="/extensions/:tab" element={<ExtensionsPage />} />
          </Routes>
        </MemoryRouter>
      </MotionConfig>,
    );

    expect(screen.getByRole('tab', { name: /Design Systems/i })).toHaveAttribute('aria-selected', 'true');
    await waitFor(() => {
      expect(screen.getByText(/77 of 77 enabled/)).toBeInTheDocument();
    });
    fireEvent.change(screen.getByLabelText('Search design systems'), { target: { value: 'linear' } });
    await waitFor(() => {
      expect(screen.getAllByText('Linear').length).toBeGreaterThan(0);
    });
    expect(screen.queryByText('Vercel')).not.toBeInTheDocument();
  });

  it('opens Studio run & project popups with visible Close and Cancel controls and supports re-triggering', async () => {
    function TriggerHelper() {
      const navigate = useNavigate();
      return (
        <button type="button" onClick={() => navigate('/studio/runs?new=1')}>
          Reopen run dialog
        </button>
      );
    }

    render(
      <MotionConfig reducedMotion="always">
        <MemoryRouter initialEntries={['/studio/runs?new=1']}>
          <TriggerHelper />
          <Routes>
            <Route path="/studio/:tab" element={<StudioPage />} />
          </Routes>
        </MemoryRouter>
      </MotionConfig>,
    );

    expect(await screen.findByRole('dialog', { name: 'Compile a new run' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument();
    const cancelBtn = screen.getByRole('button', { name: 'Cancel' });
    expect(cancelBtn).toBeInTheDocument();

    fireEvent.click(cancelBtn);
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Compile a new run' })).not.toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Reopen run dialog' }));
    expect(await screen.findByRole('dialog', { name: 'Compile a new run' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Compile a new run' })).not.toBeInTheDocument();
    });
  });

  it('opens Projects, Jobs, and Commitments popups with visible Close and Cancel controls', async () => {
    const { unmount } = render(
      <MotionConfig reducedMotion="always">
        <MemoryRouter initialEntries={['/studio/projects?new=1']}>
          <Routes>
            <Route path="/studio/:tab" element={<StudioPage />} />
          </Routes>
        </MemoryRouter>
      </MotionConfig>,
    );

    expect(await screen.findByRole('dialog', { name: 'Add project workspace' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Add project workspace' })).not.toBeInTheDocument();
    });
    unmount();

    const jobsRender = render(
      <MotionConfig reducedMotion="always">
        <MemoryRouter initialEntries={['/work/jobs?new=1']}>
          <Routes>
            <Route path="/work/:tab" element={<WorkPage />} />
          </Routes>
        </MemoryRouter>
      </MotionConfig>,
    );

    expect(await screen.findByRole('dialog', { name: 'New background job' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'New background job' })).not.toBeInTheDocument();
    });
    jobsRender.unmount();

    render(
      <MotionConfig reducedMotion="always">
        <MemoryRouter initialEntries={['/work/commitments?new=1']}>
          <Routes>
            <Route path="/work/:tab" element={<WorkPage />} />
          </Routes>
        </MemoryRouter>
      </MotionConfig>,
    );

    expect(await screen.findByRole('dialog', { name: 'New commitment' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'New commitment' })).not.toBeInTheDocument();
    });
  });

  it('memoizes Studio, Work, and Extensions route preloaders for zero-lag popup transitions', async () => {
    const preload = await import('../lib/route-preload');
    preload.preloadStudioPage();
    preload.preloadWorkPage();
    preload.preloadExtensionsPage();

    expect(preload.loadStudioPage()).toBe(preload.loadStudioPage());
    expect(preload.loadWorkPage()).toBe(preload.loadWorkPage());
    expect(preload.loadExtensionsPage()).toBe(preload.loadExtensionsPage());

    const [studioMod, workMod, extMod] = await Promise.all([
      preload.loadStudioPage(),
      preload.loadWorkPage(),
      preload.loadExtensionsPage(),
    ]);
    expect(studioMod.default).toBe(StudioPage);
    expect(workMod.default).toBe(WorkPage);
    expect(extMod.default).toBe(ExtensionsPage);
  });
});
