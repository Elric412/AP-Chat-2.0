import { useMemo } from "react";
import type { MentionTarget } from "./integrations";
import { useAppStore } from "@/store";
import { useCustomSkills, getStoredCustomSkills } from "./custom-skills";
import { getSkillIconSvgString } from "@/components/skills/SkillIcon";
import type { InstalledSkill } from "@/types/skills";

export type { InstalledSkill };

/**
 * Hook to retrieve installed/built-in curated skills from the application store.
 */
export function useInstalledSkills(): InstalledSkill[] {
  const storeSkills = useAppStore((s) => s.skills);

  return useMemo(() => {
    return storeSkills
      .filter((s) => s.isBuiltin)
      .map((skill) => ({
        installId: skill.id,
        name: skill.name,
        description: skill.description,
        author: "System",
        verified: true,
        logoUrl: null,
        iconSvg: getSkillIconSvgString({
          icon: skill.icon,
          skillId: skill.id,
          category: skill.category,
        }),
        enabled: skill.enabled,
        installedAt: skill.createdAt || 1700000000000,
      }));
  }, [storeSkills]);
}

/**
 * Returns mentionable skills for the Whirl Composer (@mention list and AttachMenu).
 * Combines enabled built-in skills with user-created custom skills.
 */
export function useMentionableSkills(): MentionTarget[] {
  const storeSkills = useAppStore((s) => s.skills);
  const { skills: customSkills } = useCustomSkills();

  return useMemo(() => {
    const list: MentionTarget[] = [];
    const seen = new Set<string>();

    // Built-in enabled skills
    for (const skill of storeSkills) {
      if (!skill.enabled) continue;
      const mentionName = skill.name.replace(/\s+/g, "");
      if (seen.has(mentionName.toLowerCase())) continue;
      seen.add(mentionName.toLowerCase());
      list.push({
        serverId: skill.id,
        name: mentionName,
        logoUrl: null,
        iconSvg: getSkillIconSvgString({
          icon: skill.icon,
          skillId: skill.id,
          category: skill.category,
        }),
      });
    }

    // Custom user skills
    const customs = customSkills ?? getStoredCustomSkills();
    for (const skill of customs) {
      if (!skill.enabled) continue;
      const mentionName = skill.name.replace(/\s+/g, "");
      if (seen.has(mentionName.toLowerCase())) continue;
      seen.add(mentionName.toLowerCase());
      list.push({
        serverId: skill.id,
        name: mentionName,
        logoUrl: null,
        iconSvg: getSkillIconSvgString({ skillId: skill.id }),
      });
    }

    return list;
  }, [storeSkills, customSkills]);
}
