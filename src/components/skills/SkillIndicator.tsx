/**
 * SkillIndicator — Compact skill status button for ChatInput action bar
 */

import { useEffect, useState } from 'react';
import { BookOpen } from 'lucide-react';
import { useAppStore } from '../../store';
import { getSkillSelection, type StoredSkillSelection } from '../../engine/skill-session-repo';
import styles from './SkillIndicator.module.css';

export function SkillIndicator({ conversationId = null }: { conversationId?: string | null }): JSX.Element {
  const skillConfig = useAppStore((s) => s.skillConfig);
  const getAvailableSkills = useAppStore((s) => s.getAvailableSkills);
  const setSkillPanelOpen = useAppStore((s) => s.setSkillPanelOpen);
  const [routed, setRouted] = useState<StoredSkillSelection | null>(() =>
    conversationId ? getSkillSelection(conversationId) : null,
  );

  useEffect(() => {
    setRouted(conversationId ? getSkillSelection(conversationId) : null);
    if (typeof window === 'undefined') return;
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<{ conversationId: string; selection: StoredSkillSelection | null }>).detail;
      if (!conversationId || !detail || detail.conversationId === conversationId) {
        setRouted(detail?.selection ?? null);
      }
    };
    window.addEventListener('ap-chat:skills-resolved', handler);
    return () => window.removeEventListener('ap-chat:skills-resolved', handler);
  }, [conversationId]);

  const available = getAvailableSkills();
  const isActive = skillConfig.mode !== 'disabled';
  const routedCount = routed?.selected.length ?? 0;
  const label = !isActive
    ? 'Skills disabled'
    : routedCount > 0
      ? `${routedCount} of ${available.length} skills active: ${routed!.selected.map((s) => s.name).join(', ')}`
      : `${available.length} skills available`;

  return (
    <button
      className={styles.indicator}
      data-active={isActive}
      data-disabled={!isActive}
      onClick={() => setSkillPanelOpen(true)}
      type="button"
      aria-label={label}
      title={label}
    >
      <BookOpen size={14} />
      {isActive && (routedCount > 0 || available.length > 0) && (
        <span className={styles.count}>
          {routedCount > 0 ? routedCount : available.length}
        </span>
      )}
    </button>
  );
}
