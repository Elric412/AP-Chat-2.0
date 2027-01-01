/**
 * SkillUsageBadge — Shows which skills were applied to a message
 */

import { useAppStore } from '../../store';
import { SkillIcon } from './SkillIcon';
import styles from './SkillUsageBadge.module.css';

interface SkillUsageBadgeProps {
  skillIds: string[];
}

export function SkillUsageBadge({ skillIds }: SkillUsageBadgeProps): JSX.Element | null {
  const skills = useAppStore((s) => s.skills);
  const setSkillPanelOpen = useAppStore((s) => s.setSkillPanelOpen);

  if (skillIds.length === 0) return null;

  const appliedSkills = skillIds
    .map((id) => skills.find((s) => s.id === id))
    .filter(Boolean);

  if (appliedSkills.length === 0) return null;

  return (
    <div className={styles.wrapper}>
      {appliedSkills.map((skill) => (
        <button
          key={skill!.id}
          className={styles.badge}
          onClick={() => setSkillPanelOpen(true)}
          type="button"
          title={`Skill: ${skill!.name}`}
        >
          <SkillIcon
            icon={skill!.icon}
            skillId={skill!.id}
            category={skill!.category}
            size={12}
            className={styles.badgeIcon}
          />
          {skill!.name}
        </button>
      ))}
    </div>
  );
}
