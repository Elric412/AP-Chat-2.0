import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { Header } from '../components/layout/Header';
import { useAppStore } from '../store';
import { DEFAULT_SWARM_PREFERENCES } from '../swarm/preferences';

function mockCompactMedia(matchesCompact: boolean) {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: (query: string) => ({
      matches: matchesCompact && (query.includes('480px') || query.includes('768px')),
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }),
  });
}

describe('Header three-dot WorkspacePanel', () => {
  const originalMatchMedia = window.matchMedia;

  beforeEach(() => {
    mockCompactMedia(true);
    useAppStore.setState((state) => {
      state.workspaceOpen = false;
      state.workspaceView = 'root';
      state.comparisonMode = false;
      state.comparisonModelIds = [];
      state.swarmMode = false;
      state.interactionMode = 'chat';
      state.swarmPreferences = { ...DEFAULT_SWARM_PREFERENCES };
      state.forceSwarm = DEFAULT_SWARM_PREFERENCES.forceSwarm;
      state.panelOpen = false;
      state.running = false;
      state.agentRuns = null;
      state.graph = null;
      state.errorMessage = null;
      state.paramDrawerOpen = false;
      state.memoryDrawerOpen = false;
      state.sessionLogOpen = false;
      state.memoryEnabled = true;
      return state;
    });
  });

  afterEach(() => {
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: originalMatchMedia,
    });
    vi.restoreAllMocks();
  });

  function renderHeader() {
    return render(
      <MemoryRouter>
        <Header />
      </MemoryRouter>,
    );
  }

  it('opens Workspace side panel on both desktop and compact viewports with all 6 preserved options', () => {
    mockCompactMedia(false);
    const { unmount } = renderHeader();
    expect(screen.getByRole('button', { name: 'More actions' })).toBeInTheDocument();
    unmount();

    mockCompactMedia(true);
    renderHeader();

    const trigger = screen.getByRole('button', { name: 'More actions' });
    expect(trigger).toHaveAttribute('aria-expanded', 'false');

    fireEvent.click(trigger);

    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('dialog', { name: 'Workspace' })).toBeInTheDocument();

    expect(screen.getByRole('switch', { name: 'Parallel compare' })).toBeInTheDocument();
    expect(screen.getByRole('switch', { name: 'Agent swarm' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Parameters' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Chat memory' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Session log' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Orbs gallery' })).toBeInTheDocument();
  });

  it('toggles Parallel compare and Agent swarm switches in place while respecting mutual exclusivity', () => {
    renderHeader();
    fireEvent.click(screen.getByRole('button', { name: 'More actions' }));

    const compareSwitch = screen.getByRole('switch', { name: 'Parallel compare' });
    const swarmSwitch = screen.getByRole('switch', { name: 'Agent swarm' });

    fireEvent.click(compareSwitch);
    expect(useAppStore.getState().comparisonMode).toBe(true);
    expect(compareSwitch).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('dialog', { name: 'Workspace' })).toBeInTheDocument();

    fireEvent.click(swarmSwitch);
    expect(useAppStore.getState().swarmMode).toBe(true);
    expect(useAppStore.getState().comparisonMode).toBe(false);
    expect(swarmSwitch).toHaveAttribute('aria-checked', 'true');
    expect(compareSwitch).toHaveAttribute('aria-checked', 'false');
  });

  it('configures Parallel compare models, columns, search, and provider filters inside WorkspacePanel', async () => {
    renderHeader();
    fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
    fireEvent.click(screen.getByRole('button', { name: 'Configure parallel compare' }));

    const dialog = await screen.findByRole('dialog', { name: 'Parallel compare' });
    const searchInput = await within(dialog).findByLabelText('Search comparison models');
    fireEvent.change(searchInput, { target: { value: 'GPT' } });

    const gptAstra = within(dialog).getByRole('button', { name: /GPT 6 Astra/i });
    const gptSol = within(dialog).getByRole('button', { name: /GPT 6\.1 Sol/i });
    fireEvent.click(gptAstra);
    fireEvent.click(gptSol);

    expect(useAppStore.getState().comparisonModelIds).toEqual(['gpt-6-astra', 'gpt-6.1-sol']);
    expect(within(dialog).getByText('Columns (2/4)')).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove GPT 6 Astra' }));
    expect(useAppStore.getState().comparisonModelIds).toEqual(['gpt-6.1-sol']);

    fireEvent.click(within(dialog).getByRole('button', { name: 'Back to workspace' }));
    expect(await screen.findByRole('button', { name: 'Parameters' })).toBeInTheDocument();
  });

  it('configures Agent swarm Auto/Custom count, role model popover with Escape guard, and advanced settings', async () => {
    renderHeader();
    fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
    fireEvent.click(screen.getByRole('button', { name: 'Configure agent swarm' }));

    const dialog = await screen.findByRole('dialog', { name: 'Agent swarm' });
    expect(await within(dialog).findByText(/picks 2–8 specialists automatically/i)).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole('radio', { name: 'Custom' }));
    expect(useAppStore.getState().swarmPreferences.agentCountMode).toBe('custom');

    const increaseBtn = within(dialog).getByRole('button', { name: 'Increase agent count' });
    fireEvent.click(increaseBtn);
    expect(useAppStore.getState().swarmPreferences.customAgentCount).toBe(5);

    const plannerTrigger = within(dialog).getAllByRole('button', { name: /Same as chat/i })[0];
    fireEvent.click(plannerTrigger);
    const popover = within(dialog).getByRole('dialog', { name: 'Coordinator & planner model' });
    expect(popover).toBeInTheDocument();

    // Pressing Escape dismisses the open role popover without closing WorkspacePanel.
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(within(dialog).queryByRole('dialog', { name: 'Coordinator & planner model' })).not.toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: 'Agent swarm' })).toBeInTheDocument();

    fireEvent.click(plannerTrigger);
    const reopenedPopover = within(dialog).getByRole('dialog', { name: 'Coordinator & planner model' });
    fireEvent.change(within(reopenedPopover).getByLabelText('Search Coordinator & planner model'), {
      target: { value: 'Sonnet 5.5' },
    });
    fireEvent.click(within(reopenedPopover).getByRole('button', { name: /Sonnet 5\.5/i }));
    expect(useAppStore.getState().swarmPreferences.plannerModelId).toBe('claude-sonnet-5.5');

    fireEvent.click(within(dialog).getByRole('button', { name: 'Advanced settings' }));
    fireEvent.click(within(dialog).getByRole('radio', { name: '3' }));
    expect(useAppStore.getState().swarmPreferences.maxRetriesPerTask).toBe(3);

    fireEvent.click(within(dialog).getByRole('button', { name: 'Open workspace' }));
    expect(useAppStore.getState().workspaceOpen).toBe(true);
    expect(useAppStore.getState().workspaceView).toBe('swarm');
    expect(await within(dialog).findByLabelText('Swarm task prompt')).toBeInTheDocument();
    expect(within(dialog).getByRole('tablist', { name: 'Swarm observability views' })).toBeInTheDocument();
  });

  it('opens directly to integrated Agent swarm workspace via openWorkspaceView', async () => {
    renderHeader();
    useAppStore.getState().openWorkspaceView('swarm');

    const dialog = await screen.findByRole('dialog', { name: 'Agent swarm' });
    expect(dialog).toBeInTheDocument();
    expect(within(dialog).getByRole('tab', { name: 'Workspace' })).toBeInTheDocument();
    expect(within(dialog).getByRole('tab', { name: 'Configure' })).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('tab', { name: 'Workspace' }));
    expect(await within(dialog).findByLabelText('Swarm task prompt')).toBeInTheDocument();
  });

  it('reveals Parameters, Chat memory, Session log, and Orbs gallery inside WorkspacePanel', async () => {
    renderHeader();
    fireEvent.click(screen.getByRole('button', { name: 'More actions' }));

    fireEvent.click(screen.getByRole('button', { name: 'Parameters' }));
    expect(screen.getByRole('dialog', { name: 'Parameters' })).toBeInTheDocument();
    expect(await screen.findByLabelText('Temperature')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Back to workspace' }));

    fireEvent.click(await screen.findByRole('button', { name: 'Chat memory' }));
    expect(screen.getByRole('dialog', { name: 'Chat memory' })).toBeInTheDocument();
    const memorySwitch = await screen.findByRole('switch', { name: 'Recall durable memory' });
    expect(memorySwitch).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(memorySwitch);
    expect(useAppStore.getState().memoryEnabled).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Back to workspace' }));

    fireEvent.click(await screen.findByRole('button', { name: 'Session log' }));
    expect(screen.getByRole('dialog', { name: 'Session log' })).toBeInTheDocument();
    expect(await screen.findByRole('tablist', { name: 'Filter session events' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Back to workspace' }));

    fireEvent.click(await screen.findByRole('button', { name: 'Orbs gallery' }));
    const orbsDialog = screen.getByRole('dialog', { name: 'Orbs gallery' });
    expect(orbsDialog).toBeInTheDocument();
    fireEvent.click(await within(orbsDialog).findByRole('button', { name: /Solving/i }));
    expect(within(orbsDialog).getByText('Solving · Deducing')).toBeInTheDocument();
  });

  it('collapses root sections and closes on Escape key', () => {
    renderHeader();
    fireEvent.click(screen.getByRole('button', { name: 'More actions' }));

    const modesToggle = screen.getByRole('button', { name: 'Modes' });
    expect(modesToggle).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(modesToggle);
    expect(modesToggle).toHaveAttribute('aria-expanded', 'false');

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'Workspace' })).not.toBeInTheDocument();
  });
});
