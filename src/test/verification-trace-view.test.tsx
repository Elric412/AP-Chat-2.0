import { render, screen, fireEvent } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { VerificationTraceView } from '../components/swarm/VerificationTraceView';
import type { ReviewVerdict } from '../types/swarm/verification';

function makeVerdict(overrides: Partial<ReviewVerdict> = {}): ReviewVerdict {
  return {
    id: 'v-1',
    status: 'needs_followup',
    overallScore: 0.67,
    criteriaScores: [
      {
        criterionId: 'c-1',
        name: 'Evidence grounding',
        score: 0.67,
        passed: false,
        reasoning: 'Missing primary source citation.',
      },
    ],
    deterministicChecks: [],
    decision: 'needs_followup',
    feedback: 'Add concrete citations before synthesis.',
    strengths: [],
    weaknesses: [],
    gaps: ['Unverified numeric claim'],
    evaluations: 1,
    latencyMs: 1250,
    scoreMethod: 'structured_distribution',
    calibrated: true,
    verifiedAt: 1700000000000,
    ...overrides,
  };
}

describe('VerificationTraceView', () => {
  it('renders readable labels, summary stats, and no nested interactive buttons', () => {
    const verdicts: Record<string, ReviewVerdict> = {
      'task-a': makeVerdict({ overallScore: 0.67, scoreMethod: 'structured_distribution' }),
      'task-b': makeVerdict({ id: 'v-2', overallScore: 0.93, scoreMethod: 'fallback_calibrated' }),
    };

    const { container } = render(
      <VerificationTraceView
        verdicts={verdicts}
        nodeTitles={{
          'task-a': 'Analyze market pricing trends',
          'task-b': 'Validate competitor feature matrix',
        }}
      />,
    );

    expect(screen.getByText('Verifier Evaluations (2)')).toBeInTheDocument();
    expect(screen.getByText('avg 80%')).toBeInTheDocument();
    expect(screen.getByText('2 follow-up')).toBeInTheDocument();
    expect(screen.getByText('Analyze market pricing trends')).toBeInTheDocument();
    expect(screen.getByText('Distribution')).toBeInTheDocument();
    expect(screen.getByText('Fallback')).toBeInTheDocument();
    expect(screen.getAllByText('Follow-up')).toHaveLength(2);
    expect(container.querySelector('button button')).toBeNull();
    expect(screen.queryByText('NEEDS_FOLLOWUP')).toBeNull();
  });

  it('toggles details panel accessibly via aria-expanded and aria-controls', () => {
    const verdicts: Record<string, ReviewVerdict> = {
      'task-a': makeVerdict(),
    };

    render(<VerificationTraceView verdicts={verdicts} nodeTitles={{ 'task-a': 'Verify output' }} />);

    const toggle = screen.getByRole('button', { name: /Verify output/i });
    const detailsId = toggle.getAttribute('aria-controls');
    expect(detailsId).toBeTruthy();
    expect(toggle).toHaveAttribute('aria-expanded', 'false');

    const detailsEl = document.getElementById(detailsId!);
    expect(detailsEl).toHaveAttribute('data-open', 'false');

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(detailsEl).toHaveAttribute('data-open', 'true');
    expect(screen.getByText('Add concrete citations before synthesis.')).toBeInTheDocument();
    expect(screen.getByText('Evidence grounding')).toBeInTheDocument();
  });

  it('never displays an unverified verdict as accepted and handles non-finite scores', () => {
    const verdicts: Record<string, ReviewVerdict> = {
      'task-u': makeVerdict({
        status: 'accepted',
        decision: 'accept',
        unverified: true,
        overallScore: Number.NaN,
      }),
    };

    render(<VerificationTraceView verdicts={verdicts} nodeTitles={{ 'task-u': 'Pending check' }} />);

    expect(screen.getByText('Unverified')).toBeInTheDocument();
    expect(screen.getByText('1 unverified')).toBeInTheDocument();
    expect(screen.getByText('—')).toBeInTheDocument();
    expect(screen.queryByText('Accepted')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /Pending check/i }));
    expect(
      screen.getByText('This result was marked unverified and cannot be treated as accepted.'),
    ).toBeInTheDocument();
  });
});
