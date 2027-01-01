import { describe, it, expect, beforeAll } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { SettingsPage, normalizeTab } from '../pages/SettingsPage';
import { useAppStore } from '../store';

class MockResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

beforeAll(() => {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = MockResizeObserver;
});

function renderSettings(initialEntry: string) {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <Routes>
        <Route path="/settings" element={<SettingsPage />} />
        <Route path="/settings/:tab" element={<SettingsPage />} />
      </Routes>
    </MemoryRouter>
  );
}

describe('SettingsPage & Tab Normalization', () => {
  it('normalizes legacy and alias tab names', () => {
    expect(normalizeTab('vault')).toBe('api-keys');
    expect(normalizeTab('keys')).toBe('api-keys');
    expect(normalizeTab('api')).toBe('api-keys');
    expect(normalizeTab('api-keys')).toBe('api-keys');
    expect(normalizeTab('general')).toBe('appearance');
    expect(normalizeTab('theme')).toBe('appearance');
    expect(normalizeTab('models')).toBe('behaviour');
    expect(normalizeTab('inference')).toBe('behaviour');
    expect(normalizeTab('tools')).toBe('agent');
    expect(normalizeTab('skills')).toBe('skills');
    expect(normalizeTab('memory')).toBe('memory');
    expect(normalizeTab('plugins')).toBe('plugins');
    expect(normalizeTab('storage')).toBe('data');
    expect(normalizeTab('data')).toBe('data');
    expect(normalizeTab('diagnostics')).toBe('diagnostics');
    expect(normalizeTab('error-log')).toBe('diagnostics');
    expect(normalizeTab('errors')).toBe('diagnostics');
    expect(normalizeTab('logs')).toBe('diagnostics');
    expect(normalizeTab('unknown_random_tab')).toBe('appearance');
    expect(normalizeTab(null)).toBe('appearance');
    expect(normalizeTab(undefined)).toBe('appearance');
  });

  it('renders without crashing on default tab', () => {
    const { container } = renderSettings('/settings');
    expect(container).toBeDefined();
    expect(screen.getByText('Settings')).toBeDefined();
    expect(screen.getAllByText('Appearance').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText('Live workspace preview')).toBeDefined();
  });

  it('renders when tab query is legacy vault', () => {
    renderSettings('/settings?tab=vault');
    expect(screen.getByText('API Keys & Providers')).toBeDefined();
    expect(screen.getByText('Provider coverage matrix')).toBeDefined();
  });

  it('renders when tab path is /settings/plugins', () => {
    renderSettings('/settings/plugins');
    expect(screen.getByText('Plugin Kernel & Tool Surface')).toBeDefined();
  });

  it('renders when tab path is /settings/memory', () => {
    renderSettings('/settings/memory');
    expect(screen.getByText('Memory & Long-Term Recall')).toBeDefined();
    expect(screen.getByText('Memory observatory')).toBeDefined();
  });

  it('normalizes personality tab aliases and renders /settings/personality', () => {
    expect(normalizeTab('personality')).toBe('personality');
    expect(normalizeTab('persona')).toBe('personality');
    expect(normalizeTab('traits')).toBe('personality');
    expect(normalizeTab('instructions')).toBe('personality');

    renderSettings('/settings/personality');

    expect(screen.getByText('Persona Presets')).toBeDefined();
    expect(screen.getByText('Personality Traits')).toBeDefined();
    expect(screen.getByText('Persona footprint')).toBeDefined();
    expect(screen.getByText('Executive Briefing')).toBeDefined();
    expect(screen.getByText('Global System Prompt')).toBeDefined();
  });

  it('supports Control Center Model Capability Explorer filtering and selection', () => {
    renderSettings('/settings/behaviour');
    expect(screen.getByText('Model capability explorer')).toBeDefined();
    expect(screen.getByText('Live sampling profile preview')).toBeDefined();

    const filterInput = screen.getByLabelText('Filter models');
    fireEvent.change(filterInput, { target: { value: 'claude' } });

    const options = screen.getAllByRole('option');
    expect(options.length).toBeGreaterThan(0);
    fireEvent.click(options[0]);
    expect(useAppStore.getState().selectedModelId.toLowerCase()).toContain('claude');
  });

  it('supports Agent Mode cards, capability resolution, and context partition', () => {
    renderSettings('/settings/agent');
    expect(screen.getByText('Interaction mode & capability resolution')).toBeDefined();
    expect(screen.getByText('Execution topology')).toBeDefined();
    expect(screen.getByText('Context window allocation')).toBeDefined();

    const researchRadio = screen.getByRole('radio', { name: /Research/i });
    fireEvent.click(researchRadio);
    expect(useAppStore.getState().interactionMode).toBe('research');
    expect(screen.getByText('Research depth:')).toBeDefined();
  });

  it('renders Intelligence pipeline, Security posture, Data usage ledger, Chat UX preview, and About', () => {
    const intel = renderSettings('/settings/intelligence');
    expect(screen.getByText('Self-improvement pipeline')).toBeDefined();
    intel.unmount();

    const sec = renderSettings('/settings/security');
    expect(screen.getByText('Client-side safeguard layers')).toBeDefined();
    sec.unmount();

    const data = renderSettings('/settings/data');
    expect(screen.getByText('On this device')).toBeDefined();
    data.unmount();

    const chat = renderSettings('/settings/chat');
    expect(screen.getByText('Live code & density rendering')).toBeDefined();
    chat.unmount();

    renderSettings('/settings/about');
    expect(screen.getByText('Architecture')).toBeDefined();
  });

  it('persists Spacious and Compact spacing to store, localStorage, and root data-density', () => {
    renderSettings('/settings/appearance');

    fireEvent.click(screen.getByRole('button', { name: 'Spacious' }));
    expect(useAppStore.getState().density).toBe('spacious');
    expect(document.documentElement.getAttribute('data-density')).toBe('spacious');
    expect(localStorage.getItem('byok-density')).toBe('spacious');
    expect(screen.getByText('24px 32px')).toBeDefined();

    fireEvent.click(screen.getByRole('button', { name: 'Compact' }));
    expect(useAppStore.getState().density).toBe('compact');
    expect(document.documentElement.getAttribute('data-density')).toBe('compact');
    expect(localStorage.getItem('byok-density')).toBe('compact');
    expect(screen.getByText('10px 14px')).toBeDefined();

    fireEvent.click(screen.getByRole('button', { name: 'Default' }));
    expect(useAppStore.getState().density).toBe('comfortable');
    expect(document.documentElement.getAttribute('data-density')).toBe('comfortable');
  });

  it('applies crafted Fast, Slow, Normal, and None motion profiles globally', () => {
    renderSettings('/settings/appearance');

    fireEvent.click(screen.getByRole('button', { name: 'Fast' }));
    expect(useAppStore.getState().animSpeed).toBe('fast');
    expect(document.documentElement.getAttribute('data-anim-speed')).toBe('fast');
    expect(localStorage.getItem('byok-anim-speed')).toBe('fast');
    expect(screen.getByText('Expo Out · 135ms · crisp brake')).toBeDefined();

    fireEvent.click(screen.getByRole('button', { name: 'Slow' }));
    expect(useAppStore.getState().animSpeed).toBe('relaxed');
    expect(document.documentElement.getAttribute('data-anim-speed')).toBe('relaxed');
    expect(screen.getByText('Silk Out · 350ms · weighted glide')).toBeDefined();

    fireEvent.click(screen.getByRole('button', { name: 'None' }));
    expect(useAppStore.getState().animSpeed).toBe('instant');
    expect(document.documentElement.getAttribute('data-anim-speed')).toBe('instant');
    expect(screen.getByText('Instant cut · 0ms')).toBeDefined();

    fireEvent.click(screen.getByRole('button', { name: 'Normal' }));
    expect(useAppStore.getState().animSpeed).toBe('normal');
    fireEvent.click(screen.getByRole('button', { name: /Test motion/i }));
    expect(screen.getByText('Quint Out · 175ms · crisp settle')).toBeDefined();
  });

  it('renders RSI autonomy mode controls with stacked layout, permission summary, and disabled posture', () => {
    localStorage.removeItem('ap-chat:intelligence-settings');
    renderSettings('/settings/intelligence');

    const group = screen.getByRole('group', { name: 'RSI autonomy mode' });
    expect(group.getAttribute('data-layout')).toBe('grid');

    const controlledBtn = within(group).getByRole('button', { name: 'Controlled Adaptive' });
    const researchBtn = within(group).getByRole('button', { name: 'Research' });
    const observeBtn = within(group).getByRole('button', { name: 'Observe' });

    expect(controlledBtn).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText('Up to 2 concurrent · 3 evals/cycle')).toBeDefined();
    expect(screen.getByText('Canary + auto-activate class A')).toBeDefined();

    fireEvent.click(researchBtn);
    expect(researchBtn).toHaveAttribute('aria-pressed', 'true');
    expect(controlledBtn).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByText('Up to 2 concurrent · 6 evals/cycle')).toBeDefined();
    expect(screen.getByText('Reviewable patches only')).toBeDefined();

    fireEvent.click(observeBtn);
    expect(observeBtn).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText('No background experiments')).toBeDefined();
    expect(screen.getByText('Signals & diagnosis only')).toBeDefined();

    const switches = screen.getAllByRole('switch');
    const rsiSwitch = switches[1];
    fireEvent.click(rsiSwitch);

    expect(within(group).getByRole('button', { name: 'Controlled Adaptive' })).toBeDisabled();
    expect(
      screen.getByText('Turn on Self-improvement (RSI) above to choose an autonomy mode.'),
    ).toBeDefined();
  });

  it('preloads SettingsPage cleanly without delay', async () => {
    const { loadSettingsPage, preloadSettingsPage } = await import('../lib/route-preload');
    preloadSettingsPage();
    const first = loadSettingsPage();
    const second = loadSettingsPage();
    expect(first).toBe(second);
    const mod = await first;
    expect(mod.default).toBe(SettingsPage);
  });
});

