/**
 * ProfileMenu — the compact agent-profile selector in the chat header.
 *
 * The list is the merged built-in + stored catalog. Choosing a profile only
 * writes a preference; the runner resolves it against the turn policy, and a
 * read-only profile still cannot write through any tool path.
 */

import { useEffect, useMemo, useState } from 'react';
import { Check, ChevronDown, ShieldCheck, Sparkles } from 'lucide-react';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover';
import { useAppStore } from '../../store';
import { loadProfileCatalog, writeSelectedProfileId } from '../../profiles/session';
import { sortProfiles } from '../../profiles/resolve';
import type { AgentProfile } from '../../profiles/types';
import styles from './ProfileMenu.module.css';

const AUTHORITY_LABEL: Record<string, string> = {
  read_only: 'read only',
  workspace_write: 'can write',
  elevated: 'elevated',
};

export function ProfileMenu(): JSX.Element {
  const selectedProfileId = useAppStore((s) => s.selectedProfileId);
  const setSelectedProfileId = useAppStore((s) => s.setSelectedProfileId);
  const [profiles, setProfiles] = useState<readonly AgentProfile[]>([]);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void loadProfileCatalog().then((catalog) => {
      if (!cancelled) setProfiles(sortProfiles(catalog.profiles));
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const current = useMemo(
    () => profiles.find((profile) => profile.id === selectedProfileId) ?? null,
    [profiles, selectedProfileId],
  );

  const choose = (profile: AgentProfile): void => {
    setSelectedProfileId(profile.id);
    writeSelectedProfileId(profile.id);
    setOpen(false);
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className={styles.trigger}
          aria-label={`Agent profile: ${current?.displayName ?? selectedProfileId}`}
          title="Choose the agent profile for new turns"
        >
          <Sparkles size={12} aria-hidden="true" />
          <span className={styles.triggerLabel}>{current?.displayName ?? selectedProfileId}</span>
          <ChevronDown size={12} className={styles.chevron} aria-hidden="true" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" sideOffset={8} className={styles.panel} unstyled>
        <div className={styles.head}>
          <span className={styles.headTitle}>Agent profile</span>
          <span className={styles.headHint}>Narrows what a turn may do</span>
        </div>
        {profiles.length === 0 ? (
          <p className={styles.empty}>Loading profiles…</p>
        ) : (
          <ul className={styles.list} role="listbox" aria-label="Agent profiles">
            {profiles.map((profile) => {
              const selected = profile.id === selectedProfileId;
              return (
                <li key={profile.id}>
                  <button
                    type="button"
                    role="option"
                    aria-selected={selected}
                    className={styles.row}
                    data-selected={selected || undefined}
                    onClick={() => choose(profile)}
                  >
                    <span className={styles.rowMain}>
                      <span className={styles.rowName}>{profile.displayName}</span>
                      <span className={styles.rowMeta}>
                        <ShieldCheck size={10} aria-hidden="true" />
                        {AUTHORITY_LABEL[profile.permissions.maxAuthority] ?? profile.permissions.maxAuthority}
                        {profile.model.policy === 'pinned' && profile.model.modelId ? ` · ${profile.model.modelId}` : ''}
                      </span>
                      <span className={styles.rowDesc}>{profile.description}</span>
                    </span>
                    <span className={styles.rowCheck} aria-hidden="true">
                      {selected ? <Check size={13} /> : null}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </PopoverContent>
    </Popover>
  );
}
