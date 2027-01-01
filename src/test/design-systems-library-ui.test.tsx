import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { MotionConfig } from 'framer-motion';
import { DesignSystemsWorkspace } from '../components/extensions/DesignSystemsWorkspace';
import { loadDesignSystemSettings, saveDesignSystemSettings } from '../design-systems/settings-repo';
import {
  extractDesignSpecimen,
  formatTokenCount,
  getDistinctiveTags,
  getSourceStem,
} from '../design-systems/specimen';
import { loadServerDesignSystem } from '../design-systems/server-repository';
import { loadBundledDesignSystemRaw } from '../design-systems/browser-repository';
import { DEFAULT_DESIGN_SYSTEM_SETTINGS } from '../types/design-systems';

function mockMatchMedia(matchesCompact: boolean) {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: query.includes('max-width: 1023px') ? matchesCompact : false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
}

function LocationProbe() {
  const loc = useLocation();
  return <div data-testid="loc-search">{loc.search}</div>;
}

function renderWorkspace(initialPath = '/extensions/design') {
  return render(
    <MotionConfig reducedMotion="always">
      <MemoryRouter initialEntries={[initialPath]}>
        <LocationProbe />
        <Routes>
          <Route path="/extensions/:tab" element={<DesignSystemsWorkspace />} />
        </Routes>
      </MemoryRouter>
    </MotionConfig>,
  );
}

describe('specimen extraction and catalog helpers', () => {
  it('extracts structured YAML tokens for declared design systems', async () => {
    const linear = loadServerDesignSystem('linear-app');
    const raw = await loadBundledDesignSystemRaw('linear-app');
    expect(linear).not.toBeNull();
    expect(raw).not.toBeNull();

    const specimen = extractDesignSpecimen(linear, raw);
    expect(specimen.sourceKind).toBe('structured-yaml');
    expect(specimen.colors.length).toBeGreaterThan(0);
    expect(specimen.typography.length).toBeGreaterThan(0);
  });

  it('extracts Markdown palette when YAML blocks are absent and returns none without visual data', async () => {
    const spotify = loadServerDesignSystem('spotify');
    const raw = await loadBundledDesignSystemRaw('spotify');
    expect(spotify).not.toBeNull();
    expect(raw).not.toBeNull();

    const specimen = extractDesignSpecimen(spotify, raw);
    expect(specimen.sourceKind).toBe('markdown-extracted');
    expect(specimen.colors.length).toBeGreaterThan(0);

    expect(extractDesignSpecimen(null, null)).toEqual({
      sourceKind: 'none',
      colors: [],
      typography: [],
      radii: [],
      fonts: [],
    });
  });

  it('formats token counts, source stems, and distinctive tags cleanly', () => {
    expect(formatTokenCount(950)).toBe('950');
    expect(formatTokenCount(2000)).toBe('2k');
    expect(formatTokenCount(2450)).toBe('2.5k');
    expect(getSourceStem('linear.app/DESIGN.md')).toBe('linear.app');

    const linear = loadServerDesignSystem('linear-app')!;
    const tags = getDistinctiveTags(linear, 3);
    expect(tags.length).toBeGreaterThan(0);
    expect(tags[0]).not.toBe('color');
  });
});

describe('DesignSystemsWorkspace library UI and persistence', () => {
  beforeEach(() => {
    localStorage.clear();
    mockMatchMedia(false);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('displays overview stats, switches Automatic/Off mode, and persists changes', () => {
    renderWorkspace();

    expect(screen.getByText('77 of 77 enabled')).toBeInTheDocument();
    expect(screen.getByText('Operational')).toBeInTheDocument();

    const offTab = screen.getByRole('tab', { name: 'Off' });
    fireEvent.click(offTab);

    expect(screen.getByText('Paused')).toBeInTheDocument();
    expect(loadDesignSystemSettings().mode).toBe('off');

    fireEvent.click(screen.getByRole('tab', { name: 'Automatic' }));
    expect(screen.getByText('Operational')).toBeInTheDocument();
    expect(loadDesignSystemSettings().mode).toBe('auto');
  });

  it('toggles individual systems, filters by Enabled/Disabled, and filters by search/aliases', () => {
    renderWorkspace();

    const disableLinear = screen.getByRole('switch', { name: 'Disable Linear' });
    expect(disableLinear).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(disableLinear);

    expect(screen.getByText('76 of 77 enabled')).toBeInTheDocument();
    expect(loadDesignSystemSettings().disabledIds).toContain('linear-app');

    const statusTabs = screen.getByRole('tablist', { name: 'Filter design systems by status' });
    fireEvent.click(within(statusTabs).getByRole('tab', { name: 'Disabled' }));

    expect(screen.getByText('Linear')).toBeInTheDocument();
    expect(screen.queryByText('Vercel')).not.toBeInTheDocument();

    fireEvent.click(within(statusTabs).getByRole('tab', { name: 'All' }));
    const search = screen.getByLabelText('Search design systems');
    fireEvent.change(search, { target: { value: 'linear.app' } });
    expect(screen.getByText('Linear')).toBeInTheDocument();
    expect(screen.queryByText('Stripe')).not.toBeInTheDocument();

    fireEvent.change(search, { target: { value: 'nonexistent-system-xyz' } });
    expect(screen.getByText('No matching design systems')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Reset all filters' }));
    expect(screen.getByText('77 systems')).toBeInTheDocument();
  });

  it('rolls back UI state and surfaces an alert when storage persistence fails', () => {
    saveDesignSystemSettings(DEFAULT_DESIGN_SYSTEM_SETTINGS);
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('QuotaExceededError', 'QuotaExceededError');
    });

    renderWorkspace();
    const disableLinear = screen.getByRole('switch', { name: 'Disable Linear' });
    fireEvent.click(disableLinear);

    expect(screen.getByRole('alert')).toHaveTextContent(/QuotaExceededError|Could not/i);
    expect(screen.getByRole('switch', { name: 'Disable Linear' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByText('77 of 77 enabled')).toBeInTheDocument();
  });

  it('supports pinning preferred systems, facet filtering, and sorting', () => {
    renderWorkspace();

    fireEvent.click(screen.getByRole('button', { name: 'Pin Linear as preferred' }));
    expect(screen.getByText('77 of 77 enabled · 1 pinned')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Pinned / Default' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Pinned / Default' }));
    expect(screen.getByText('1 of 77')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Unpin Linear' }));
    expect(screen.getByText('77 of 77 enabled')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Markdown only' }));
    expect(screen.getByText('Spotify')).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Sort design systems'), { target: { value: 'sections' } });
    expect(screen.getAllByRole('listitem').length).toBe(10);
  });

  it('opens the desktop detail inspector with truthful specimen and section disclosures', async () => {
    renderWorkspace();

    fireEvent.click(screen.getByRole('button', { name: 'Inspect Linear design system' }));

    await waitFor(() => {
      expect(screen.getByTestId('loc-search')).toHaveTextContent('?system=linear-app');
    });

    const inspector = screen.getByRole('complementary', { name: 'Linear design system details' });
    await waitFor(() => {
      expect(within(inspector).getByText('Token specimen')).toBeInTheDocument();
    });

    const sectionButtons = within(inspector).getAllByRole('button', { expanded: true });
    expect(sectionButtons.length).toBeGreaterThan(0);
    fireEvent.click(sectionButtons[0]);
    expect(sectionButtons[0]).toHaveAttribute('aria-expanded', 'false');

    fireEvent.click(within(inspector).getByRole('tab', { name: 'Markdown' }));
    expect(inspector.querySelector('pre')?.textContent).toMatch(/linear\.app\/DESIGN\.md|Linear/i);

    fireEvent.click(within(inspector).getByRole('button', { name: 'Close design system details' }));
  });

  it('renders the mobile draggable bottom sheet on compact viewports', async () => {
    mockMatchMedia(true);
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) =>
      window.setTimeout(() => cb(performance.now()), 16),
    );
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => window.clearTimeout(id));

    renderWorkspace();

    fireEvent.click(screen.getByRole('button', { name: 'Inspect Spotify design system' }));

    const dialog = await screen.findByRole('dialog', { name: 'Spotify design system details' });
    expect(dialog).toBeInTheDocument();
    await waitFor(() => {
      expect(within(dialog).getByText('Extracted palette & type')).toBeInTheDocument();
    });

    fireEvent.click(within(dialog).getByRole('button', { name: 'Close design system details' }));
    await waitFor(
      () => {
        expect(screen.queryByRole('dialog', { name: 'Spotify design system details' })).not.toBeInTheDocument();
      },
      { timeout: 2500 },
    );
  });

  it('opens and closes mobile sheet immediately under prefers-reduced-motion', async () => {
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: query.includes('max-width: 1023px') || query.includes('prefers-reduced-motion: reduce'),
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });

    renderWorkspace();

    fireEvent.click(screen.getByRole('button', { name: 'Inspect Linear design system' }));
    const dialog = await screen.findByRole('dialog', { name: 'Linear design system details' });
    expect(dialog.getAttribute('style')).toContain('translate3d(0, 0px, 0)');

    fireEvent.click(within(dialog).getByRole('button', { name: 'Close design system details' }));
    expect(screen.queryByRole('dialog', { name: 'Linear design system details' })).not.toBeInTheDocument();
  });
});
