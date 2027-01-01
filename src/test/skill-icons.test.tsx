// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { BUILTIN_SKILLS } from '../constants/built-in-skills';
import { SkillCard } from '../components/skills/SkillCard';
import { SkillUsageBadge } from '../components/skills/SkillUsageBadge';
import { SkillEditor } from '../components/skills/SkillEditor';
import {
  SkillIcon,
  SKILL_ICON_PRESETS,
  getSkillIconSvgString,
  resolveSkillIconKey,
} from '../components/skills/SkillIcon';
import { BASE_SKILL_LOGO_KEYS } from '../components/skills/base-skill-logos';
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
    expect(BUILTIN_SKILLS).toHaveLength(18);
    expect(BASE_SKILL_LOGO_KEYS).toHaveLength(18);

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
      expect(svg!.getAttribute('viewBox')).toBe('0 0 64 64');
      return svg!.innerHTML;
    });
    expect(new Set(renderedMarkups).size).toBe(BUILTIN_SKILLS.length);
  });

  it('serves self-contained 64x64 studio SVG logo strings for all 18 Base Skills', () => {
    const svgs = BUILTIN_SKILLS.map((skill) =>
      getSkillIconSvgString({ icon: skill.icon, skillId: skill.id, category: skill.category }),
    );
    expect(new Set(svgs).size).toBe(18);
    for (const svg of svgs) {
      expect(svg).toContain('viewBox="0 0 64 64"');
      expect(svg).not.toMatch(/<image\b|<script\b|<filter\b|var\(--|oklch\(/i);
    }
  });

  it('scopes inline SVG gradient/clip IDs per SkillIcon instance to prevent DOM collisions', () => {
    const skill = BUILTIN_SKILLS[0];
    const { container } = render(
      <>
        <SkillIcon icon={skill.icon} skillId={skill.id} category={skill.category} />
        <SkillIcon icon={skill.icon} skillId={skill.id} category={skill.category} />
      </>,
    );
    const ids = Array.from(container.querySelectorAll('[id]')).map((el) => el.id);
    expect(ids.length).toBeGreaterThan(0);
    expect(new Set(ids).size).toBe(ids.length);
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
