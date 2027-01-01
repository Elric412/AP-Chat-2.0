/**
 * SkillCard — Individual skill display within the panel
 */

import { useCallback } from 'react';
import { Edit3, Copy, Trash2, Check, Folder } from 'lucide-react';
import { useAppStore } from '../../store';
import type { Skill, SkillLibraryMode } from '../../types/skills';
import { SkillIcon } from './SkillIcon';
import styles from './SkillCard.module.css';

interface SkillCardProps {
  skill: Skill;
  mode: SkillLibraryMode;
  isCustomSelected: boolean;
  onInspectFiles?: (skill: Skill) => void;
}

export function SkillCard({
  skill,
  mode,
  isCustomSelected,
  onInspectFiles,
}: SkillCardProps): JSX.Element {
  const toggleSkillEnabled = useAppStore((s) => s.toggleSkillEnabled);
  const toggleSkillCustomSelection = useAppStore((s) => s.toggleSkillCustomSelection);
  const setSkillEditorOpen = useAppStore((s) => s.setSkillEditorOpen);
  const duplicateSkill = useAppStore((s) => s.duplicateSkill);
  const deleteSkill = useAppStore((s) => s.deleteSkill);

  const handleToggle = useCallback(() => {
    if (mode === 'custom') {
      toggleSkillCustomSelection(skill.id);
    } else {
      toggleSkillEnabled(skill.id);
    }
  }, [mode, skill.id, toggleSkillEnabled, toggleSkillCustomSelection]);

  const fileCount = skill.resourceSummary?.totalFiles ?? skill.files?.length ?? 0;
  const scriptCount =
    skill.resourceSummary?.executableCount ??
    skill.files?.filter((f) => f.isExecutable || f.kind === 'script').length ??
    0;
  const pluginLabel = skill.provenance?.packageName || skill.ownerPluginId;

  return (
    <div
      className={styles.card}
      data-disabled={!skill.enabled && mode !== 'custom'}
      data-selected={mode === 'custom' && isCustomSelected}
    >
      <SkillIcon
        icon={skill.icon}
        skillId={skill.id}
        category={skill.category}
        size={18}
        framed
        className={styles.iconWell}
      />

      <div className={styles.body}>
        <div className={styles.nameRow}>
          <span className={styles.name}>{skill.name}</span>
          {skill.isBuiltin && <span className={styles.originLabel}>Built-in</span>}
        </div>
        {skill.description && skill.description !== skill.name && (
          <p className={styles.description}>{skill.description}</p>
        )}
        {(pluginLabel || fileCount > 0 || skill.tags.length > 0) && (
          <div className={styles.metaRow}>
            {pluginLabel && <span className={styles.metaItem}>{pluginLabel}</span>}
            {fileCount > 0 && (
              <>
                {pluginLabel && <span className={styles.metaSep} aria-hidden="true">·</span>}
                <button
                  type="button"
                  className={styles.filesLink}
                  onClick={() => onInspectFiles?.(skill)}
                  aria-label={`Inspect ${fileCount} supporting file${fileCount === 1 ? '' : 's'} for ${skill.name}`}
                >
                  <Folder size={11} />
                  <span>
                    {fileCount} file{fileCount === 1 ? '' : 's'}
                    {scriptCount > 0 ? `, ${scriptCount} script${scriptCount === 1 ? '' : 's'}` : ''}
                  </span>
                </button>
              </>
            )}
            {skill.tags.length > 0 && (
              <>
                {(pluginLabel || fileCount > 0) && (
                  <span className={styles.metaSep} aria-hidden="true">·</span>
                )}
                <span className={styles.tags}>
                  {skill.tags.slice(0, 4).join(' · ')}
                </span>
              </>
            )}
          </div>
        )}
      </div>

      <div className={styles.controls}>
        <button
          className={styles.actionBtn}
          onClick={() => setSkillEditorOpen(true, skill.id)}
          type="button"
          aria-label="Edit skill"
        >
          <Edit3 size={13} />
        </button>
        <button
          className={styles.actionBtn}
          onClick={() => duplicateSkill(skill.id)}
          type="button"
          aria-label="Duplicate skill"
        >
          <Copy size={13} />
        </button>
        {!skill.isBuiltin && (
          <button
            className={styles.actionBtn}
            data-destructive="true"
            onClick={() => deleteSkill(skill.id)}
            type="button"
            aria-label="Delete skill"
          >
            <Trash2 size={13} />
          </button>
        )}

        {/* Toggle or Checkbox */}
        {mode === 'custom' ? (
          <button
            className={styles.checkbox}
            data-checked={isCustomSelected}
            onClick={handleToggle}
            type="button"
            aria-label={isCustomSelected ? 'Deselect skill' : 'Select skill'}
          >
            {isCustomSelected && <Check size={10} />}
          </button>
        ) : (
          <button
            className={styles.toggle}
            data-on={skill.enabled}
            onClick={handleToggle}
            type="button"
            aria-label={skill.enabled ? 'Disable skill' : 'Enable skill'}
          />
        )}
      </div>
    </div>
  );
}
