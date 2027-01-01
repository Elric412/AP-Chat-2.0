// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { BUILTIN_SKILLS } from '../constants/built-in-skills';
import { SkillCard } from '../components/skills/SkillCard';
import { SkillUsageBadge } from '../components/skills/SkillUsageBadge';
import { SkillEditor } from '../components/skills/SkillEditor';
import { SkillIcon, SKILL_ICON_PRESETS, resolveSkillIconKey } from '../components/skills/SkillIcon';
import { useAppStore } from '../store';

describe('Skill bespoke SVG icons', () => {
  beforeEach(() => {
    useAppStore.setState({
      skills: BUILTIN_SKILLS,
      skillEditorOpen: false,
      editingSkillId: null,
    });
  });

  it('assigns a unique non-emoji SVG icon key to every built-in skill', () => {
    const keys = BUILTIN_SKILLS.map((s) => resolveSkillIconKey({ icon: s.icon, skillId: s.id, category: s.category }));
    expect(new Set(keys).size).toBe(BUILTIN_SKILLS.length);
    for (const skill of BUILTIN_SKILLS) {
      expect(skill.icon).toMatch(/^[a-z0-9-]+$/);
    }

    const renderedMarkups = BUILTIN_SKILLS.map((skill) => {
      const { container } = render(
        <SkillIcon icon={skill.icon} skillId={skill.id} category={skill.category} framed />
      );
      const svg = container.querySelector('svg');
      expect(svg).not.toBeNull();
      return svg!.innerHTML;
    });
    expect(new Set(renderedMarkups).size).toBe(BUILTIN_SKILLS.length);
  });

  it('renders SVG graphics instead of emojis in SkillCard and SkillUsageBadge', () => {
    const legacySkill = {
      ...BUILTIN_SKILLS[0],
      icon: '🎨',
    };

    const { container: cardContainer } = render(
      <SkillCard skill={legacySkill} mode="all" isCustomSelected={false} />
    );
    expect(cardContainer.querySelector('svg')).not.toBeNull();
    expect(cardContainer.textContent).not.toContain('🎨');

    const { container: badgeContainer } = render(
      <SkillUsageBadge skillIds={[BUILTIN_SKILLS[0].id]} />
    );
    expect(badgeContainer.querySelector('svg')).not.toBeNull();
    expect(badgeContainer.textContent).toContain('Frontend Design');
    expect(badgeContainer.textContent).not.toContain('frontend-design');
  });

  it('lets users pick a bespoke SVG icon in SkillEditor without emoji text input', () => {
    useAppStore.setState({ skillEditorOpen: true, editingSkillId: null });
    render(<SkillEditor />);

    const trigger = screen.getByRole('button', { name: 'Skill icon' });
    expect(trigger.querySelector('svg')).not.toBeNull();

    fireEvent.click(trigger);
    const listbox = screen.getByRole('listbox', { name: 'Choose skill icon' });
    expect(listbox.querySelectorAll('[role="option"]').length).toBe(SKILL_ICON_PRESETS.length);

    const terminalOption = screen.getByRole('option', { name: 'Command Shell' });
    fireEvent.click(terminalOption);

    expect(screen.queryByRole('listbox', { name: 'Choose skill icon' })).toBeNull();
  });
});
