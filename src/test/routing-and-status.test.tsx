import { describe, expect, it, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { composeSkills, type ComposableSkill } from '../engine/skill-composer';
import { isSkillNegated, scoreSkillsForTask } from '../engine/skill-injector';
import { rememberSkillSelection, getSkillSelection } from '../engine/skill-session-repo';
import {
  detectSecondarySurfaces,
  recommendDesignSystems,
  resolveDesignRoute,
} from '../design-systems/router';
import { listServerDesignSystems } from '../design-systems/server-repository';
import {
  rememberDesignRouteState,
  rememberDesignSelection,
} from '../design-systems/session-repo';
import { DesignSystemIndicator } from '../components/extensions/DesignSystemIndicator';
import { SkillRoutingIndicator } from '../components/skills/SkillRoutingIndicator';

const motionSkill: ComposableSkill = {
  id: 'skill-transition-craft',
  name: 'Transition Craft',
  description: 'Spring physics motion, gestures, and interruptible transitions.',
  instructions: 'Use springs and reduced-motion fallbacks.',
  tags: ['animation', 'motion', 'spring'],
  enabled: true,
};

const polishSkill: ComposableSkill = {
  id: 'skill-make-interfaces-feel-better',
  name: 'Make Interfaces Feel Better',
  description: 'UI polish: typography, spacing, border radius, and shadows.',
  instructions: 'Apply consistent spacing and type scale.',
  tags: ['ui-polish', 'design-system'],
  enabled: true,
};

const securitySkill: ComposableSkill = {
  id: 'skill-security-best-practices',
  name: 'Security Best Practices',
  description: 'OWASP vulnerability prevention and secure authentication.',
  instructions: 'Validate inputs and enforce authorization.',
  tags: ['security-review', 'owasp'],
  enabled: true,
};

const library = [motionSkill, polishSkill, securitySkill];
const catalog = listServerDesignSystems().summaries;

describe('advanced skill routing', () => {
  it('detects explicit skill negation and excludes negated skills', () => {
    expect(isSkillNegated('animate the modal without @TransitionCraft', motionSkill)).toBe(true);
    expect(isSkillNegated("don't use Security Best Practices on this draft", securitySkill)).toBe(true);
    expect(isSkillNegated('animate the modal with spring transitions', motionSkill)).toBe(false);

    const plan = composeSkills(
      library,
      'animate the modal with spring transitions, without transition-craft',
    );
    expect(plan.selections.map((s) => s.skill.id)).not.toContain('skill-transition-craft');
    expect(plan.omitted.some((o) => o.id === 'skill-transition-craft' && o.reason === 'excluded-by-user')).toBe(true);
  });

  it('scores multiple distinct cues higher than a single cue and exposes matchedCues/confidence', () => {
    const single = composeSkills([motionSkill], 'add an animation');
    const multi = composeSkills([motionSkill], 'add buttery spring gesture animation transitions to the modal');
    expect(multi.selections[0].score).toBeGreaterThan(single.selections[0].score);
    expect(multi.selections[0].confidence).toBeGreaterThan(single.selections[0].confidence);
    expect(multi.selections[0].matchKind).toBe('activation');
    expect(multi.selections[0].matchedCues.length).toBeGreaterThanOrEqual(3);
  });

  it('records matchedTerms and matchedPhrases on scoreSkillsForTask', () => {
    const scored = scoreSkillsForTask(library, 'check owasp security-review vulnerabilities');
    expect(scored[0].skill.id).toBe('skill-security-best-practices');
    expect(scored[0].matchedTerms?.length).toBeGreaterThan(0);
    expect(scored[0].matchedPhrases).toContain('security-review');
  });

  it('boosts complementary skills with synergy reasons when already evidenced', () => {
    const plan = composeSkills(
      library,
      'animate the modal with spring transitions and fix typography spacing and shadows',
    );
    const polish = plan.selections.find((entry) => entry.skill.id === 'skill-make-interfaces-feel-better');
    expect(polish).toBeDefined();
    expect(polish!.reasons.some((r) => r.includes('complements Transition Craft'))).toBe(true);
  });
});

describe('advanced design.md routing', () => {
  it('recovers minor typos only under explicit design cues', () => {
    const recovered = resolveDesignRoute('Make this dashboard look exactly like Linar', catalog);
    expect(recovered.intent).toBe('explicit_exact');
    expect(recovered.selected[0]?.designSystemId).toBe('linear-app');
    expect(recovered.selected[0]?.fuzzyMatch).toBe(true);
    expect(recovered.selected[0]?.reasonCodes).toContain('fuzzy_alias_match');

    const uncued = resolveDesignRoute('Check the Linar record in the database', catalog);
    expect(uncued.selected).toEqual([]);
  });

  it('detects expanded surface_depth and interaction axes', () => {
    const result = resolveDesignRoute('Use Linear elevation and shadows', catalog);
    expect(result.intent).toBe('explicit_exact');
    expect(result.selected[0]?.matchedAxes).toContain('surface_depth');
    expect(result.selected[0]?.reasonCodes).toContain('partial_axis');
  });

  it('captures secondary surfaces for multi-surface tasks', () => {
    const secondary = detectSecondarySurfaces('landing page with analytics dashboard preview', 'dashboard');
    expect(secondary).toContain('landing');

    const routed = resolveDesignRoute('Build a Linear-style landing page with analytics dashboard preview', catalog);
    expect(routed.surface).toBe('dashboard');
    expect(routed.secondarySurfaces).toContain('landing');
    expect(routed.selected[0]?.sectionReasons).toBeDefined();
  });

  it('provides non-binding recommendations on generic design tasks without auto-selecting', () => {
    const routed = resolveDesignRoute('Build a dark minimal developer dashboard', catalog);
    expect(routed.intent).toBe('generic_design_task');
    expect(routed.selected).toEqual([]);
    expect(routed.recommendations?.length).toBeGreaterThan(0);

    const direct = recommendDesignSystems('dark minimal developer', 'dashboard', catalog);
    expect(direct[0].matchedTerms.length).toBeGreaterThan(0);
  });
});

describe('live routing status indicators', () => {
  beforeEach(() => {
    sessionStorage.clear();
    localStorage.clear();
  });

  it('renders DesignSystemIndicator with combined names and opens details popover', () => {
    rememberDesignSelection('conv-ui-1', {
      id: 'linear-app',
      contentHash: 'h1',
      name: 'Linear',
      intent: 'explicit_exact',
      confidence: 0.96,
      loadScope: 'targeted',
      surface: 'dashboard',
      sections: ['overview', 'color', 'layout'],
      tokenEstimate: 1240,
      explanation: 'Composing Linear + Vercel for this dashboard task.',
      palette: ['#5e6ad2', '#0a0a0c'],
      reasonCodes: ['explicit_brand_exact', 'explicit_multi'],
      secondarySystems: [{ id: 'vercel', name: 'Vercel', contentHash: 'h2', sections: ['color'] }],
      excluded: [{ designSystemId: 'stripe', reason: 'anti_target' }],
      antiTargets: ['stripe'],
    });

    render(
      <MemoryRouter>
        <DesignSystemIndicator conversationId="conv-ui-1" />
      </MemoryRouter>,
    );

    const trigger = screen.getByRole('button', { name: /Linear \+ Vercel/i });
    expect(trigger).toBeInTheDocument();
    expect(trigger).toHaveTextContent('Exact 96%');

    fireEvent.click(trigger);
    expect(screen.getByRole('dialog', { name: /Design system routing details/i })).toBeInTheDocument();
    expect(screen.getByText('Linear (primary)')).toBeInTheDocument();
    expect(screen.getByText('Vercel (accent)')).toBeInTheDocument();
    expect(screen.getByText('#5e6ad2')).toBeInTheDocument();
    expect(screen.getByText('Avoided by prompt')).toBeInTheDocument();
  });

  it('shows non-binding design suggestions when no system is loaded', () => {
    rememberDesignRouteState('conv-ui-2', {
      intent: 'generic_design_task',
      surface: 'dashboard',
      explanation: 'General design task.',
      recommendations: [
        { id: 'linear-app', name: 'Linear', category: 'productivity', score: 4.5, matchedTerms: ['dark', 'dashboard'] },
      ],
    });

    render(
      <MemoryRouter>
        <DesignSystemIndicator conversationId="conv-ui-2" />
      </MemoryRouter>,
    );

    const trigger = screen.getByRole('button', { name: /1 design suggestion/i });
    fireEvent.click(trigger);
    expect(screen.getByText(/Matched: dark, dashboard/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Pin default/i })).toBeInTheDocument();
  });

  it('renders SkillRoutingIndicator with execution order, cues, and omitted toggle', () => {
    rememberSkillSelection('conv-skill-1', {
      mode: 'progressive',
      selected: [
        {
          id: 'skill-transition-craft',
          name: 'Transition Craft',
          phase: 'implementation',
          score: 11.5,
          confidence: 0.89,
          matchKind: 'activation',
          matchedCues: ['spring', 'modal', 'transition'],
          tokens: 820,
        },
      ],
      omitted: [
        { id: 'skill-security-best-practices', name: 'Security Best Practices', reason: 'below-relevance-threshold', score: 1.0 },
      ],
      tokenEstimate: 820,
      tokenBudget: 32000,
      updatedAt: Date.now(),
    });
    expect(getSkillSelection('conv-skill-1')?.selected).toHaveLength(1);

    render(<SkillRoutingIndicator conversationId="conv-skill-1" />);
    const trigger = screen.getByRole('button', { name: /1 skill selected: Transition Craft/i });
    expect(trigger).toHaveTextContent('89%');
    expect(trigger).toHaveTextContent('Selected');

    fireEvent.click(trigger);
    expect(screen.getByRole('dialog', { name: /Skill routing details/i })).toBeInTheDocument();
    expect(screen.getByText(/Matched: spring, modal, transition/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Show 1 not selected/i }));
    expect(screen.getByText('Security Best Practices')).toBeInTheDocument();
    expect(screen.getByText('Below threshold')).toBeInTheDocument();
  });

  it('does not claim Active or Applying solely because isStreaming is true', async () => {
    rememberSkillSelection('conv-truth-1', {
      mode: 'progressive',
      selected: [{ id: 'skill-a', name: 'Motion', phase: 'implementation', score: 8, confidence: 0.9, tokens: 300 }],
      omitted: [],
      tokenEstimate: 300,
      tokenBudget: 8000,
      updatedAt: Date.now(),
    });
    rememberDesignSelection('conv-truth-1', {
      id: 'huly',
      contentHash: 'huly-1',
      name: 'Huly',
      intent: 'explicit_exact',
      confidence: 0.91,
      loadScope: 'targeted',
      surface: 'landing',
      sections: ['color'],
      tokenEstimate: 420,
      explanation: 'Selected Huly.',
      palette: ['#0a0a0a'],
      reasonCodes: ['explicit_brand_exact'],
    });

    const { HarnessIndicator } = await import('../components/extensions/HarnessIndicator');
    const emptyMsg = { executionEvents: [] } as unknown as import('../types/messages').MessageNode;

    render(
      <MemoryRouter>
        <SkillRoutingIndicator conversationId="conv-truth-1" isStreaming activeMessage={emptyMsg} />
        <DesignSystemIndicator conversationId="conv-truth-1" isStreaming activeMessage={emptyMsg} />
        <HarnessIndicator activeMessage={emptyMsg} />
      </MemoryRouter>,
    );

    expect(screen.queryByText('Applying')).not.toBeInTheDocument();
    expect(screen.queryByText('Active')).not.toBeInTheDocument();
    expect(screen.queryByText('Harness')).not.toBeInTheDocument();
    expect(screen.getAllByText('Selected')).toHaveLength(2);
  });

  it('renders HarnessIndicator only when recorded harness events exist', async () => {
    const { HarnessIndicator } = await import('../components/extensions/HarnessIndicator');
    const msg = {
      id: 'm-h1',
      executionEvents: [
        {
          id: 'harness:m-h1:select:1',
          kind: 'memory_learned',
          executionId: 'm-h1',
          label: 'Learned harness applied',
          detail: 'Applied 2 learned rules',
          at: 1000,
          status: 'info',
          metadata: { stage: 'select', items: ['rule: concise output', 'rule: verify build'] },
        },
      ],
    } as unknown as import('../types/messages').MessageNode;

    render(<HarnessIndicator activeMessage={msg} />);
    const trigger = screen.getByRole('button', { name: /Harness rules selected: 2 rules/i });
    fireEvent.click(trigger);
    expect(screen.getByRole('dialog', { name: /Applied harness details/i })).toBeInTheDocument();
    expect(screen.getByText('Applied 2 learned rules')).toBeInTheDocument();
  });
});
