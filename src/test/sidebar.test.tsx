import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { Sidebar } from '../components/layout/Sidebar';
import { useAppStore } from '../store';
import type { Conversation } from '../types/conversations';

class MockResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

beforeAll(() => {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = MockResizeObserver;
});

function makeConversation(id: string, title: string, updatedAt: number): Conversation {
  return {
    id,
    title,
    rootNodeId: `${id}-root`,
    activeLeafId: `${id}-root`,
    createdAt: updatedAt,
    updatedAt,
    tags: [],
    totalCost: 0,
    totalTokens: { input: 0, output: 0, thinking: 0 },
    isArchived: false,
    _clock: 0,
    _deleted: false,
  };
}

const now = Date.now();
const alpha = makeConversation('conv-alpha', 'Alpha planning chat', now);
const beta = makeConversation('conv-beta', 'Beta release notes', now - 60_000);

function seed(collapsed: boolean) {
  useAppStore.setState((state) => {
    state.conversations = [alpha, beta];
    state.conversationsLoaded = true;
    state.activeConversationId = alpha.id;
    state.sidebarCollapsed = collapsed;
    return state;
  });
}

function renderSidebar() {
  return render(
    <MemoryRouter>
      <Sidebar />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  localStorage.clear();
});

describe('Sidebar conversation history', () => {
  it('renders the real conversations and marks the active one', () => {
    seed(false);
    renderSidebar();

    expect(screen.getByText('Alpha planning chat')).toBeInTheDocument();
    expect(screen.getByText('Beta release notes')).toBeInTheDocument();
    expect(screen.getByText('Alpha planning chat').closest('[role="button"]')).toHaveAttribute(
      'aria-pressed',
      'true',
    );
  });

  it('filters conversations from the search field', () => {
    seed(false);
    renderSidebar();

    const input = screen.getByPlaceholderText('Search chats…');
    fireEvent.change(input, { target: { value: 'beta' } });

    expect(screen.getByText('Beta release notes')).toBeInTheDocument();
    expect(screen.queryByText('Alpha planning chat')).not.toBeInTheDocument();
  });

  it('keeps a single search field and clears it on Escape', () => {
    seed(false);
    renderSidebar();

    // Regression: the old header button opened a second field below it.
    const inputs = screen.getAllByPlaceholderText('Search chats…');
    expect(inputs).toHaveLength(1);
    const input = inputs[0];
    fireEvent.change(input, { target: { value: 'beta' } });
    expect(input).toHaveValue('beta');

    fireEvent.keyDown(window, { key: 'Escape' });

    expect(input).toHaveValue('');
    expect(screen.getByText('Alpha planning chat')).toBeInTheDocument();
  });

  it('keeps conversations reachable as labelled icons in the collapsed rail', () => {
    seed(true);
    renderSidebar();

    expect(screen.queryByText('Alpha planning chat')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Alpha planning chat' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Beta release notes' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'New conversation' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Expand sidebar' })).toBeInTheDocument();
  });

  it('offers a working collapse control when expanded', () => {
    seed(false);
    renderSidebar();

    fireEvent.click(screen.getByRole('button', { name: 'Collapse sidebar' }));
    expect(useAppStore.getState().sidebarCollapsed).toBe(true);
  });

  it('exposes strictly five top-level destinations and quick create menu when expanded', () => {
    seed(false);
    renderSidebar();

    expect(screen.getByRole('button', { name: 'Chat — conversations & assistant' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Studio — projects, runs, research & artifacts' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Work — jobs, commitments & decisions' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Extensions — skills, plugins & MCP' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Settings' })).toBeInTheDocument();

    expect(screen.queryByRole('button', { name: 'Commitments & inbox' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Background jobs' })).not.toBeInTheDocument();

    const trigger = screen.getByRole('button', { name: 'Quick create' });
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('menu', { name: 'Quick create actions' })).not.toBeInTheDocument();

    const closedMenu = document.getElementById('sidebar-quick-create-menu');
    expect(closedMenu).toHaveAttribute('data-state', 'closed');
    expect(closedMenu).toHaveAttribute('aria-hidden', 'true');
    expect(closedMenu).toHaveAttribute('inert');

    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    const openMenu = screen.getByRole('menu', { name: 'Quick create actions' });
    expect(openMenu).toHaveAttribute('data-state', 'open');
    expect(openMenu).not.toHaveAttribute('inert');
    expect(screen.getByRole('menuitem', { name: 'New chat' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'New project' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'New autonomous run' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'New background job' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'New commitment' })).toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(openMenu).toHaveAttribute('data-state', 'closed');
    expect(openMenu).toHaveAttribute('inert');
    expect(document.activeElement).toBe(trigger);

    fireEvent.click(trigger);
    expect(openMenu).toHaveAttribute('data-state', 'open');
    fireEvent.pointerDown(document.body);
    expect(openMenu).toHaveAttribute('data-state', 'closed');
  });
});
