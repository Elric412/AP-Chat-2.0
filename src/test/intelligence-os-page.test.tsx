import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { IntelligencePage } from '../pages/IntelligencePage';
import { resetBrowserIntelligence } from '../intelligence-os/browser';
import { useAppStore } from '../store';

class MockResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

beforeAll(() => {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = MockResizeObserver;
});

function renderIntelligence(initialPath = '/intelligence') {
  return render(
    <MemoryRouter initialEntries={[initialPath]}>
      <Routes>
        <Route path="/intelligence" element={<IntelligencePage />} />
        <Route path="/intelligence/:tab" element={<IntelligencePage />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('IntelligencePage Command Center', () => {
  beforeEach(() => {
    resetBrowserIntelligence();
    localStorage.clear();
    useAppStore.setState({ animSpeed: 'instant' });
  });

  it('creates a multi-step mission, prioritizes approval in Overview, and approves inline', () => {
    renderIntelligence('/intelligence');

    expect(screen.getByRole('heading', { name: 'Intelligence OS' })).toBeInTheDocument();
    expect(screen.getByText('No missions yet')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Code audit & tests' }));
    expect(screen.getByLabelText('What do you want to achieve?')).toHaveValue(
      'Review recent code changes, verify test coverage, and surface regressions before shipping.',
    );

    fireEvent.change(screen.getByLabelText('What do you want to achieve?'), {
      target: { value: 'Ship an audited release verification pipeline' },
    });
    fireEvent.change(
      screen.getByLabelText(/Steps \(optional/i),
      { target: { value: 'Scan workspace dependencies\nRun regression verification suite' } },
    );
    fireEvent.click(screen.getByRole('button', { name: 'Create mission' }));

    expect(screen.getByText(/needs your approval/i)).toBeInTheDocument();
    const approveBtn = screen.getByRole('button', { name: 'Approve' });
    fireEvent.click(approveBtn);

    expect(
      screen.getByText(
        'Nothing is waiting on you right now — no pending approvals, failed steps, or urgent alerts.',
      ),
    ).toBeInTheDocument();
  });

  it('renders structured step graph, switches details selection, plans strategy, and edits plan', () => {
    renderIntelligence('/intelligence');

    fireEvent.change(screen.getByLabelText('What do you want to achieve?'), {
      target: { value: 'Refactor session persistence layer safely' },
    });
    fireEvent.change(
      screen.getByLabelText(/Steps \(optional/i),
      { target: { value: 'Audit session schema\nMigrate storage adapter' } },
    );
    fireEvent.click(screen.getByRole('button', { name: 'Create mission' }));

    fireEvent.click(screen.getByRole('tab', { name: /Missions/i }));

    const dagSvg = screen.getByRole('img', { name: /Objective dependency graph/i });
    expect(dagSvg).toBeInTheDocument();

    const secondNode = within(dagSvg).getByRole('button', { name: /Migrate storage adapter/i });
    fireEvent.click(secondNode);

    const inspector = screen.getByLabelText('Step details');
    expect(inspector).toHaveTextContent('Migrate storage adapter');
    expect(inspector).toHaveTextContent('Verified completion of: Migrate storage adapter');

    fireEvent.click(screen.getByRole('button', { name: 'Plan strategy & reserve budget' }));
    fireEvent.click(screen.getByRole('tab', { name: /Strategy & Limits/i }));

    expect(screen.getByText('Why this strategy was chosen')).toBeInTheDocument();
    expect(screen.getByText('Mission total budget')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: /Checks & Proof/i }));
    expect(
      screen.getByText(/Waiting for proof — mission cannot finish until all required checks pass/i),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Edit plan/i }));
    fireEvent.change(screen.getByLabelText('New step name'), {
      target: { value: 'Verify migration roundtrip' },
    });
    fireEvent.change(screen.getByLabelText('Why are you adding this?'), {
      target: { value: 'Ensure data migration safety' },
    });
    fireEvent.click(screen.getByRole('button', { name: /Save Plan v2/i }));

    expect(screen.getByText('Plan v2')).toBeInTheDocument();
  });

  it('supports Workspace watchers, Tools & Skills gap checks, and honest Learning & Safety view', async () => {
    renderIntelligence('/intelligence/stewards');

    expect(screen.getByRole('heading', { name: 'Workspace Map' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Add watcher for/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Run check' }));
    expect(screen.getAllByText(/issue|alert|check/i).length).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole('tab', { name: /Tools & Skills/i }));
    expect(
      screen.getByText('Code sandbox is unavailable in browser mode'),
    ).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('What do you need the assistant to do?'), {
      target: { value: 'Verify custom protobuf binary wire schemas' },
    });
    fireEvent.change(screen.getByLabelText(/Keywords/i), {
      target: { value: 'protobuf, wire' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Search existing tools' }));
    expect(screen.getByText('No matching tool found')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Pre-fill new tool form' }));
    fireEvent.click(screen.getByRole('button', { name: 'Draft tool' }));
    expect(screen.getByText(/Custom tool pipeline \(1\)/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Build tool' }));
    fireEvent.click(screen.getByRole('button', { name: 'Move to testing' }));
    fireEvent.click(screen.getByRole('button', { name: 'Run safety check' }));
    expect(await screen.findByText(/Safety check blocked/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: /Learning & Safety/i }));
    expect(screen.getByText('No improvement tests yet')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Saved workflows & lessons learned' })).toBeInTheDocument();
  });

  it('routes legacy /intelligence/registry URL to Tools & Skills view', () => {
    renderIntelligence('/intelligence/registry');
    expect(screen.getByRole('heading', { name: 'Check existing tools' })).toBeInTheDocument();
  });
});
