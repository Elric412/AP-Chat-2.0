import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { AgentPlanPanel } from '../components/chat/AgentPlanPanel';
import { useAppStore } from '../store';
import type { PlanStep } from '../types/plan';

beforeAll(() => {
  // framer-motion's reduced-motion hook and the panel's visibility check.
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => undefined,
      removeListener: () => undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: () => false,
    }),
  });
});

const step = (
  id: string,
  title: string,
  status: PlanStep['status'],
): PlanStep => ({ id, title, status });

function seedPlan(conversationId: string, steps: PlanStep[]): void {
  useAppStore.setState({ interactionMode: 'agent' });
  useAppStore.getState().setPlan(steps, conversationId);
}

afterEach(() => {
  cleanup();
  useAppStore.setState({ interactionMode: 'chat' });
});

describe('AgentPlanPanel', () => {
  it('names the active step and its position while collapsed', () => {
    seedPlan('conv-collapsed', [
      step('a', 'Define the aesthetic direction', 'done'),
      step('b', 'Build semantic HTML structure with all sections', 'active'),
      step('c', 'Verify the complete file renders correctly', 'pending'),
    ]);

    render(<AgentPlanPanel conversationId="conv-collapsed" />);
    // A new plan opens itself; collapsing is the user's choice.
    fireEvent.click(screen.getByRole('button', { expanded: true }));

    const trigger = screen.getByRole('button', { expanded: false });
    expect(trigger).toHaveTextContent('Build semantic HTML structure with all sections');
    // Unambiguous progress: which step, and out of how many.
    expect(trigger).toHaveTextContent('Step 2 of 3');
    expect(trigger).not.toHaveTextContent('1/3');
  });

  it('shows the plan and an explicit completion count when expanded', () => {
    seedPlan('conv-expanded', [
      step('a', 'Define the aesthetic direction', 'done'),
      step('b', 'Build semantic HTML structure with all sections', 'active'),
      step('c', 'Verify the complete file renders correctly', 'pending'),
    ]);

    render(<AgentPlanPanel conversationId="conv-expanded" />);

    const trigger = screen.getByRole('button', { expanded: true });
    expect(trigger).toHaveTextContent('Plan');
    expect(trigger).toHaveTextContent('1 of 3 completed');

    const rows = screen.getAllByRole('listitem');
    expect(rows.map((row) => row.getAttribute('data-status'))).toEqual(['done', 'active', 'pending']);
    expect(rows[1]).toHaveAttribute('aria-current', 'step');
    expect(rows[1]).toHaveTextContent('In progress');
    expect(rows[2]).not.toHaveAttribute('aria-current');
  });

  it('renders a failed step as an error state, not as activity', () => {
    seedPlan('conv-failed', [
      step('a', 'Write the migration', 'blocked'),
      step('b', 'Run the checks', 'pending'),
    ]);

    const { container } = render(<AgentPlanPanel conversationId="conv-failed" />);

    const rows = screen.getAllByRole('listitem');
    expect(rows[0]).toHaveAttribute('data-status', 'failed');
    expect(rows[0]).toHaveTextContent('Failed');
    expect(container.querySelector('[aria-current="step"]')).toBeNull();

    // Collapsed, the failure is named instead of hiding behind the next step.
    fireEvent.click(screen.getByRole('button', { expanded: true }));
    const collapsed = screen.getByRole('button', { expanded: false });
    expect(collapsed).toHaveTextContent('Write the migration');
    expect(collapsed).toHaveTextContent('Failed at step 1 of 2');
  });

  it('shows what a waiting step depends on, with the dependency state', () => {
    seedPlan('conv-deps', [
      { ...step('inspect', 'Inspect the input', 'done') },
      { ...step('write', 'Write the report', 'active'), dependsOn: ['inspect'] },
    ]);

    render(<AgentPlanPanel conversationId="conv-deps" />);

    const rows = screen.getAllByRole('listitem');
    expect(rows[1]).toHaveTextContent('After Inspect the input (done)');
  });

  it('renders nothing for a conversation without a plan', () => {
    useAppStore.setState({ interactionMode: 'agent' });
    const { container } = render(<AgentPlanPanel conversationId="conv-empty" />);
    expect(container.querySelectorAll('li')).toHaveLength(0);
  });
});
