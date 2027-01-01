import { describe, it, expect, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { MotionConfig } from 'framer-motion';
import { ApniPage } from '../pages/ApniPage';
import { browserApni, resetBrowserApni, APNI_LOCAL_IDENTITY } from '../apni/browser';
import { useAppStore } from '../store';

function renderApniRoute(initialEntry = '/apni') {
  return render(
    <MotionConfig reducedMotion="user">
      <MemoryRouter initialEntries={[initialEntry]}>
        <Routes>
          <Route path="/apni" element={<ApniPage />} />
          <Route path="/apni/:tab" element={<ApniPage />} />
        </Routes>
      </MemoryRouter>
    </MotionConfig>,
  );
}

describe('APNI-X Adaptive Intelligence Observatory', () => {
  beforeEach(() => {
    resetBrowserApni();
    localStorage.clear();
    useAppStore.setState((s) => {
      s.animSpeed = 'instant';
      return s;
    });
  });

  it('renders honest empty state, 5 primary tabs, and mode switching on Overview', () => {
    renderApniRoute('/apni');

    expect(screen.getByRole('heading', { name: 'Adaptive Intelligence' })).toBeInTheDocument();
    expect(screen.getByText('No active reply rules yet')).toBeInTheDocument();
    expect(
      screen.getByRole('img', { name: /APNI-X five-stage adaptive learning loop/i }),
    ).toBeInTheDocument();

    const tabs = screen.getAllByRole('tab');
    expect(tabs).toHaveLength(5);
    expect(tabs.map((tab) => tab.textContent)).toEqual([
      'Overview',
      'Connections',
      'Track Record',
      'Activity',
      'Rules & Controls',
    ]);

    const advisoryBtn = screen.getByRole('button', { name: 'Advisory' });
    fireEvent.click(advisoryBtn);

    expect(browserApni().engine.controls.mode).toBe('advisory');
    expect(advisoryBtn).toHaveAttribute('aria-pressed', 'true');
  });

  it('supports legacy route aliases and keyboard tab navigation across views', async () => {
    renderApniRoute('/apni/user');

    const controlsTab = screen.getByRole('tab', { name: /Rules & Controls/i });
    expect(controlsTab).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('heading', { name: /Rule Priority & Active Preferences/i })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: /Connections/i }));
    await waitFor(() => {
      expect(screen.getByRole('tab', { name: /Connections/i })).toHaveAttribute('aria-selected', 'true');
      expect(screen.getByText(/0 connections · preview/i)).toBeInTheDocument();
    });

    fireEvent.keyDown(screen.getByRole('tab', { name: /Connections/i }), { key: 'ArrowRight' });
    await waitFor(() => {
      expect(screen.getByRole('tab', { name: /Track Record/i })).toHaveAttribute('aria-selected', 'true');
    });
  });

  it('reflects real turn learning, explicit preferences, reply rules, topic filtering, guardrail tuning, and reset', async () => {
    const { engine } = browserApni();
    const userId = APNI_LOCAL_IDENTITY.userId;

    const turn = engine.beginTurn({
      userId,
      tenantId: APNI_LOCAL_IDENTITY.tenantId,
      conversationId: 'conv-test-1',
      projectId: 'proj-alpha',
      missionId: null,
      surface: 'chat',
      stage: 'build',
      taskType: 'implement',
      complexity: 'medium',
      prompt: 'Always be concise in replies.',
      modelId: 'gemini-2.5-pro',
      providerId: 'google',
      profileId: 'architect',
      availableTools: ['read_file', 'shell_exec'],
      candidateModelIds: ['gemini-2.5-pro'],
      baseMemoryBudgetChars: 6000,
      authorizationCeiling: 'standard',
      memoryConsent: true,
    });

    engine.completeTurn({
      policyId: turn.policy.id,
      conversationId: 'conv-test-1',
      projectId: 'proj-alpha',
      missionId: null,
      taskType: 'implement',
      complexity: 'medium',
      promptDigest: 'concise prompt',
      components: {
        modelId: 'gemini-2.5-pro',
        providerId: 'google',
        profileId: 'architect',
        skills: ['typescript-pro'],
        tools: ['read_file'],
        strategy: 'direct',
      },
      outcome: {
        completed: true,
        verified: true,
        verificationMethod: 'tests',
        failureKinds: [],
        userCorrected: false,
        userAccepted: true,
        tokens: 850,
        latencyMs: 920,
        costUsd: 0.0021,
      },
      startedAt: turn.policy.createdAt,
      causalEvidence: 'verified',
    });

    renderApniRoute('/apni/intelligence');

    expect(screen.getAllByText(/detail level/i).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/concise/i).length).toBeGreaterThan(0);

    // Add a new explicit preference via UI disclosure form
    fireEvent.click(screen.getByRole('button', { name: /Set preference/i }));
    fireEvent.change(screen.getByLabelText('Setting'), { target: { value: 'tone' } });
    fireEvent.click(screen.getByRole('button', { name: /Save preference/i }));
    expect(engine.userIntelligence(userId).beliefs.length).toBeGreaterThanOrEqual(2);

    // Reply Rules and Privacy & Guardrails live as continuous sections in Rules & Controls
    expect(screen.getByRole('heading', { name: /Reply Rules v1/i })).toBeInTheDocument();
    expect(screen.getByText(/Permission limit:/i)).toBeInTheDocument();

    const prefSwitch = screen.getByRole('switch', { name: 'preferenceLearning' });
    expect(prefSwitch).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(prefSwitch);
    expect(engine.consent.preferenceLearning).toBe(false);

    // Filter topics and toggle one dimension
    fireEvent.change(screen.getByLabelText('Filter preference topics'), { target: { value: 'tone' } });
    fireEvent.click(screen.getByRole('button', { name: /Tone/i }));
    expect(engine.controls.disabledDimensions).toContain('tone');

    // Expand Guardrails tuning and Architecture accordion
    fireEvent.click(screen.getByRole('button', { name: /Tune guardrails/i }));
    fireEvent.change(screen.getByLabelText(/Examples to activate/i), { target: { value: '5' } });
    fireEvent.click(screen.getByRole('button', { name: /Save guardrails/i }));
    expect(engine.learningPolicy.activationSamples).toBe(5);

    fireEvent.click(screen.getByRole('button', { name: /How the 8 parts work together/i }));
    expect(screen.getByRole('heading', { name: /How the 8 Parts Work Together/i })).toBeInTheDocument();

    // Inspect Track Record lens
    fireEvent.click(screen.getByRole('tab', { name: /Track Record/i }));
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: /Track Record & Confidence/i })).toBeInTheDocument();
      expect(screen.getAllByText(/model:gemini-2\.5-pro/i).length).toBeGreaterThan(0);
    });

    // Inspect Activity lens and trigger manual pattern review
    fireEvent.click(screen.getByRole('tab', { name: /Activity/i }));
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: /Pattern Review Queue/i })).toBeInTheDocument();
      expect(screen.getByRole('heading', { name: /Learning Activity Log/i })).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole('button', { name: /Run pattern review/i }));
    expect(screen.getAllByText(/consolidation requested by the user/i).length).toBeGreaterThan(0);

    // Return to Rules & Controls and run two-step reset
    fireEvent.click(screen.getByRole('tab', { name: /Rules & Controls/i }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Reset personalization/i })).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole('button', { name: /Reset personalization/i }));
    fireEvent.click(screen.getByRole('button', { name: /Confirm reset/i }));
    expect(engine.overview(userId).episodes).toBe(0);
    expect(engine.overview(userId).beliefs.total).toBe(0);
  });
});
