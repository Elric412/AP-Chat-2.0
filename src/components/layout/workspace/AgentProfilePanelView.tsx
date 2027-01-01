import { useEffect, useMemo, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import {
  Check,
  ChevronDown,
  Compass,
  Cpu,
  Hammer,
  ListChecks,
  Search,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Wrench,
} from 'lucide-react';
import { useAppStore } from '../../../store';
import { BUILTIN_PROFILES, DEFAULT_PROFILE_ID, builtinProfile } from '../../../profiles/builtin';
import { profileCapabilityMatrix } from '../../../profiles/enforcement';
import { resolveProfile, sortProfiles } from '../../../profiles/resolve';
import { loadProfileCatalog, writeSelectedProfileId } from '../../../profiles/session';
import type { AgentProfile } from '../../../profiles/types';
import type { AdaptiveDecision, AdaptiveStage, ProfileMode } from '../../../profiles/adaptive/types';
import { liveInspectorBus } from '../../../inspector/live';
import { listSessionEvents } from '../../../session/log';
import { buildInspectorViewFromEvents } from '../../../inspector/view';
import type { getWorkspaceMotion } from '../../../lib/motion';
import { soundManager } from '../../../lib/sound';
import styles from './AgentProfilePanelView.module.css';

interface AgentProfilePanelViewProps {
  conversationId: string | null;
  motionConfig: ReturnType<typeof getWorkspaceMotion>;
}

const PRIMARY_PROFILE_IDS = new Set(['general', 'explore', 'plan', 'build', 'review', 'verify']);

const ADAPTIVE_STAGES: readonly { id: AdaptiveStage; label: string }[] = [
  { id: 'explore', label: 'Explore' },
  { id: 'plan', label: 'Plan' },
  { id: 'build', label: 'Build' },
  { id: 'verify', label: 'Verify' },
  { id: 'report', label: 'Report' },
];

export function formatAuthorityLabel(authority: string): string {
  switch (authority) {
    case 'read_only':
      return 'Read only';
    case 'workspace_write':
      return 'Workspace write';
    case 'elevated':
      return 'Elevated';
    default:
      return authority;
  }
}

function roleIcon(role: AgentProfile['role']) {
  switch (role) {
    case 'explore':
      return <Search size={13} aria-hidden="true" />;
    case 'plan':
      return <Compass size={13} aria-hidden="true" />;
    case 'build':
      return <Hammer size={13} aria-hidden="true" />;
    case 'review':
      return <ShieldCheck size={13} aria-hidden="true" />;
    case 'verify':
      return <ListChecks size={13} aria-hidden="true" />;
    default:
      return <Cpu size={13} aria-hidden="true" />;
  }
}

export function AgentProfilePanelView({
  conversationId,
  motionConfig,
}: AgentProfilePanelViewProps): JSX.Element {
  const profileMode = useAppStore((s) => s.profileMode);
  const setProfileMode = useAppStore((s) => s.setProfileMode);
  const selectedProfileId = useAppStore((s) => s.selectedProfileId);
  const setSelectedProfileId = useAppStore((s) => s.setSelectedProfileId);
  const taskProfileOverrides = useAppStore((s) => s.taskProfileOverrides);
  const setTaskProfileOverride = useAppStore((s) => s.setTaskProfileOverride);
  const clearTaskProfileOverride = useAppStore((s) => s.clearTaskProfileOverride);
  const sandboxEnabled = useAppStore((s) => s.sandboxEnabled);

  const [catalogProfiles, setCatalogProfiles] = useState<readonly AgentProfile[]>(() =>
    sortProfiles(BUILTIN_PROFILES),
  );
  const [catalogErrors, setCatalogErrors] = useState<readonly { id: string; message: string }[]>([]);
  const [specialistsOpen, setSpecialistsOpen] = useState(false);
  const [overrideOpen, setOverrideOpen] = useState(false);
  const [latestDecision, setLatestDecision] = useState<AdaptiveDecision | null>(() =>
    liveInspectorBus.getLatestAdaptiveDecision(conversationId),
  );

  useEffect(() => {
    let cancelled = false;
    void loadProfileCatalog().then((catalog) => {
      if (!cancelled) {
        setCatalogProfiles(sortProfiles(catalog.profiles));
        setCatalogErrors(catalog.errors);
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    setLatestDecision(liveInspectorBus.getLatestAdaptiveDecision(conversationId));
    if (!conversationId) return undefined;

    let cancelled = false;
    const unsubscribe = liveInspectorBus.subscribe(conversationId, (update) => {
      if (!cancelled && update.adaptiveDecision) {
        setLatestDecision(update.adaptiveDecision);
      }
    });

    void listSessionEvents(conversationId)
      .then((events) => {
        if (cancelled || events.length === 0) return;
        const view = buildInspectorViewFromEvents(events);
        if (view.advanced.adaptive && !liveInspectorBus.getLatestAdaptiveDecision(conversationId)) {
          setLatestDecision(view.advanced.adaptive);
        }
      })
      .catch(() => {
        // IndexedDB may be unavailable in non-browser tests; live bus remains authoritative.
      });

    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [conversationId]);

  const activeOverrideId = conversationId ? taskProfileOverrides[conversationId] ?? null : null;

  const activeProfileId = useMemo(() => {
    if (activeOverrideId) return activeOverrideId;
    if (profileMode === 'manual') return selectedProfileId;
    return latestDecision?.selectedProfileId ?? DEFAULT_PROFILE_ID;
  }, [activeOverrideId, profileMode, selectedProfileId, latestDecision]);

  const activeProfile = useMemo(
    () =>
      catalogProfiles.find((p) => p.id === activeProfileId)
      ?? builtinProfile(activeProfileId)
      ?? builtinProfile(DEFAULT_PROFILE_ID)
      ?? BUILTIN_PROFILES[0],
    [catalogProfiles, activeProfileId],
  );

  const effectiveProfile = useMemo(
    () => resolveProfile({ profile: activeProfile }),
    [activeProfile],
  );

  const capabilityRows = useMemo(
    () => profileCapabilityMatrix(effectiveProfile, { sandboxEnabled }),
    [effectiveProfile, sandboxEnabled],
  );

  const primaryProfiles = useMemo(
    () => catalogProfiles.filter((p) => PRIMARY_PROFILE_IDS.has(p.id) && !p.visibility.deprecated),
    [catalogProfiles],
  );

  const specialistProfiles = useMemo(
    () => catalogProfiles.filter((p) => !PRIMARY_PROFILE_IDS.has(p.id) && !p.visibility.deprecated),
    [catalogProfiles],
  );

  const handleModeChange = (nextMode: ProfileMode) => {
    if (nextMode === profileMode) return;
    soundManager.play('ui.select');
    setProfileMode(nextMode);
  };

  const handleManualSelect = (id: string) => {
    soundManager.play('ui.select');
    setSelectedProfileId(id);
    writeSelectedProfileId(id);
  };

  const handleOverrideSelect = (id: string) => {
    if (!conversationId) return;
    soundManager.play('ui.select');
    if (activeOverrideId === id) {
      clearTaskProfileOverride(conversationId);
    } else {
      setTaskProfileOverride(conversationId, id);
    }
  };

  const heroModeDotState = activeOverrideId
    ? 'override'
    : profileMode === 'adaptive'
      ? 'adaptive'
      : 'manual';

  const heroTitleText = activeOverrideId
    ? `Pinned · ${activeProfile.displayName}`
    : profileMode === 'adaptive'
      ? latestDecision
        ? `Adaptive · ${activeProfile.displayName}`
        : 'Adaptive · Auto-routing'
      : activeProfile.displayName;

  return (
    <div className={styles.root}>
      <section className={styles.heroCard} aria-label="Current profile selection">
        <div className={styles.heroTop}>
          <div className={styles.heroIdentity}>
            <span className={styles.heroEyebrow}>
              <span className={styles.modeDot} data-mode={heroModeDotState} aria-hidden="true" />
              {activeOverrideId
                ? 'Conversation override'
                : profileMode === 'adaptive'
                  ? 'Adaptive routing'
                  : 'Fixed manual profile'}
            </span>
            <div className={styles.heroTitleClip}>
              <AnimatePresence mode="wait" initial={false}>
                <motion.span
                  key={heroTitleText}
                  className={styles.heroTitle}
                  initial={motionConfig.isInstant ? false : { opacity: 0, y: 4 }}
                  animate={{ opacity: 1, y: 0, transition: { duration: 0.16 } }}
                  exit={motionConfig.isInstant ? undefined : { opacity: 0, y: -4, transition: { duration: 0.1 } }}
                >
                  {heroTitleText}
                </motion.span>
              </AnimatePresence>
            </div>
          </div>
          <span className={styles.authorityTag} data-authority={effectiveProfile.authority}>
            {effectiveProfile.authority === 'elevated' ? (
              <ShieldAlert size={11} aria-hidden="true" />
            ) : (
              <ShieldCheck size={11} aria-hidden="true" />
            )}
            {formatAuthorityLabel(effectiveProfile.authority)}
          </span>
        </div>

        <p className={styles.heroDesc}>{activeProfile.description}</p>

        {activeOverrideId && conversationId && (
          <div className={styles.overrideBanner}>
            <span>Pinned for this conversation only</span>
            <button
              type="button"
              className={styles.overrideClearBtn}
              onClick={() => {
                soundManager.play('ui.click');
                clearTaskProfileOverride(conversationId);
              }}
            >
              Clear override
            </button>
          </div>
        )}
      </section>

      <section className={styles.section} aria-label="Profile selection mode">
        <div className={styles.sectionHeader}>
          <span className={styles.sectionTitle}>Selection mode</span>
          <span className={styles.sectionMeta}>
            {profileMode === 'adaptive' ? 'Task-aware' : 'Fixed'}
          </span>
        </div>
        <div className={styles.segmented} role="radiogroup" aria-label="Profile selection mode">
          {(
            [
              { id: 'adaptive', label: 'Adaptive', icon: <Sparkles size={13} aria-hidden="true" /> },
              { id: 'manual', label: 'Manual', icon: <Wrench size={13} aria-hidden="true" /> },
            ] as const
          ).map((option) => {
            const active = profileMode === option.id;
            return (
              <button
                key={option.id}
                type="button"
                role="radio"
                aria-checked={active}
                data-active={active}
                className={styles.segmentBtn}
                onClick={() => handleModeChange(option.id)}
              >
                {active && (
                  <motion.span
                    layoutId="agent-profile-mode-indicator"
                    className={styles.segmentBg}
                    transition={motionConfig.spring}
                    aria-hidden="true"
                  />
                )}
                <span className={styles.segmentLabel}>
                  {option.icon}
                  {option.label}
                </span>
              </button>
            );
          })}
        </div>
        <p className={styles.modeHint}>
          {profileMode === 'adaptive'
            ? 'Deterministically picks the safest matching profile before each turn with zero extra model calls.'
            : 'Locks every new turn to the profile you choose below.'}
        </p>
      </section>

      <AnimatePresence mode="wait" initial={false}>
        {profileMode === 'adaptive' ? (
          <motion.div
            key="adaptive-panel"
            className={styles.section}
            variants={motionConfig.item}
            initial={motionConfig.isInstant ? false : 'initial'}
            animate="animate"
            exit="exit"
          >
            <div className={styles.sectionHeader}>
              <span className={styles.sectionTitle}>Adaptive decision</span>
              {latestDecision && (
                <span className={styles.sectionMeta}>
                  {Math.round(latestDecision.confidence * 100)}% confidence
                </span>
              )}
            </div>

            <div className={styles.stageTrack} aria-label="Adaptive workflow stage">
              {ADAPTIVE_STAGES.map((step) => {
                const isActive =
                  latestDecision?.stage === step.id
                  || (latestDecision?.stage === 'direct' && step.id === 'explore');
                return (
                  <span
                    key={step.id}
                    className={styles.stageStep}
                    data-active={isActive || undefined}
                  >
                    {step.label}
                  </span>
                );
              })}
            </div>

            <div className={styles.decisionBox}>
              {latestDecision ? (
                <>
                  <div className={styles.decisionStats}>
                    <div className={styles.statCell}>
                      <span className={styles.statLabel}>Category</span>
                      <span className={styles.statValue}>{latestDecision.category}</span>
                    </div>
                    <div className={styles.statCell}>
                      <span className={styles.statLabel}>Complexity</span>
                      <span className={styles.statValue}>{latestDecision.complexity}</span>
                    </div>
                    <div className={styles.statCell}>
                      <span className={styles.statLabel}>Confidence</span>
                      <span className={styles.statValue}>
                        {Math.round(latestDecision.confidence * 100)}%
                      </span>
                    </div>
                  </div>
                  {latestDecision.switchedFromPrevious && latestDecision.previousProfileId && (
                    <p className={styles.modeHint}>
                      Switched from {latestDecision.previousProfileId} for this task.
                    </p>
                  )}
                  {latestDecision.factors.length > 0 && (
                    <ul className={styles.factorList}>
                      {latestDecision.factors.map((factor) => (
                        <li key={factor}>{factor}</li>
                      ))}
                    </ul>
                  )}
                  {(latestDecision.constrainedBy.length > 0 || latestDecision.degradedCapabilities.length > 0) && (
                    <p className={styles.constraintNote}>
                      {[...latestDecision.constrainedBy, ...latestDecision.degradedCapabilities].join(' · ')}
                    </p>
                  )}
                </>
              ) : (
                <p className={styles.modeHint}>
                  Automatic routing chooses the best profile on your next turn without calling an extra model.
                </p>
              )}
            </div>

            {conversationId && (
              <div>
                <button
                  type="button"
                  className={styles.disclosureBtn}
                  aria-expanded={overrideOpen}
                  onClick={() => setOverrideOpen((prev) => !prev)}
                >
                  <span>
                    {activeOverrideId
                      ? `Override for this chat (${activeProfile.displayName})`
                      : 'Pin profile for this chat'}
                  </span>
                  <ChevronDown
                    size={15}
                    className={styles.disclosureChevron}
                    data-open={overrideOpen}
                    aria-hidden="true"
                  />
                </button>
                <AnimatePresence initial={false}>
                  {overrideOpen && (
                    <motion.div
                      className={styles.disclosureBody}
                      variants={motionConfig.disclosure}
                      initial="initial"
                      animate="animate"
                      exit="exit"
                    >
                      <div className={styles.profileList} role="listbox" aria-label="Conversation profile override">
                        {primaryProfiles.map((profile) => {
                          const selected = activeOverrideId === profile.id;
                          return (
                            <button
                              key={profile.id}
                              type="button"
                              role="option"
                              aria-selected={selected}
                              data-selected={selected}
                              className={styles.profileRow}
                              onClick={() => handleOverrideSelect(profile.id)}
                            >
                              <span className={styles.profileRowLead}>
                                <span className={styles.profileIcon}>{roleIcon(profile.role)}</span>
                                <span className={styles.profileCopy}>
                                  <span className={styles.profileNameLine}>
                                    <span className={styles.profileName}>{profile.displayName}</span>
                                    <span className={styles.profileAuth}>
                                      {formatAuthorityLabel(profile.permissions.maxAuthority)}
                                    </span>
                                  </span>
                                  <span className={styles.profileDesc}>{profile.description}</span>
                                </span>
                              </span>
                              <span className={styles.profileCheck} aria-hidden="true">
                                {selected ? <Check size={14} /> : null}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    </motion.div>
                  )}
                </AnimatePresence>
              </div>
            )}
          </motion.div>
        ) : (
          <motion.div
            key="manual-panel"
            className={styles.section}
            variants={motionConfig.item}
            initial={motionConfig.isInstant ? false : 'initial'}
            animate="animate"
            exit="exit"
          >
            <div className={styles.sectionHeader}>
              <span className={styles.sectionTitle}>Available profiles</span>
              <span className={styles.sectionMeta}>{catalogProfiles.length}</span>
            </div>

            <div className={styles.profileList} role="listbox" aria-label="Primary profiles">
              {primaryProfiles.map((profile) => {
                const selected = selectedProfileId === profile.id;
                return (
                  <button
                    key={profile.id}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    data-selected={selected}
                    className={styles.profileRow}
                    onClick={() => handleManualSelect(profile.id)}
                  >
                    <span className={styles.profileRowLead}>
                      <span className={styles.profileIcon}>{roleIcon(profile.role)}</span>
                      <span className={styles.profileCopy}>
                        <span className={styles.profileNameLine}>
                          <span className={styles.profileName}>{profile.displayName}</span>
                          <span className={styles.profileAuth}>
                            {formatAuthorityLabel(profile.permissions.maxAuthority)}
                          </span>
                        </span>
                        <span className={styles.profileDesc}>{profile.description}</span>
                      </span>
                    </span>
                    <span className={styles.profileCheck} aria-hidden="true">
                      {selected ? <Check size={14} /> : null}
                    </span>
                  </button>
                );
              })}
            </div>

            {specialistProfiles.length > 0 && (
              <div>
                <button
                  type="button"
                  className={styles.disclosureBtn}
                  aria-expanded={specialistsOpen}
                  onClick={() => setSpecialistsOpen((prev) => !prev)}
                >
                  <span>Specialists &amp; custom ({specialistProfiles.length})</span>
                  <ChevronDown
                    size={15}
                    className={styles.disclosureChevron}
                    data-open={specialistsOpen}
                    aria-hidden="true"
                  />
                </button>
                <AnimatePresence initial={false}>
                  {specialistsOpen && (
                    <motion.div
                      className={styles.disclosureBody}
                      variants={motionConfig.disclosure}
                      initial="initial"
                      animate="animate"
                      exit="exit"
                    >
                      <div className={styles.profileList} role="listbox" aria-label="Specialist profiles">
                        {specialistProfiles.map((profile) => {
                          const selected = selectedProfileId === profile.id;
                          return (
                            <button
                              key={profile.id}
                              type="button"
                              role="option"
                              aria-selected={selected}
                              data-selected={selected}
                              className={styles.profileRow}
                              onClick={() => handleManualSelect(profile.id)}
                            >
                              <span className={styles.profileRowLead}>
                                <span className={styles.profileIcon}>{roleIcon(profile.role)}</span>
                                <span className={styles.profileCopy}>
                                  <span className={styles.profileNameLine}>
                                    <span className={styles.profileName}>{profile.displayName}</span>
                                    <span className={styles.profileAuth}>
                                      {formatAuthorityLabel(profile.permissions.maxAuthority)}
                                      {profile.origin !== 'builtin' ? ` · ${profile.origin}` : ''}
                                    </span>
                                  </span>
                                  <span className={styles.profileDesc}>{profile.description}</span>
                                </span>
                              </span>
                              <span className={styles.profileCheck} aria-hidden="true">
                                {selected ? <Check size={14} /> : null}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    </motion.div>
                  )}
                </AnimatePresence>
              </div>
            )}

            {catalogErrors.length > 0 && (
              <p className={styles.catalogNotice}>
                {catalogErrors.length} custom profile(s) skipped due to schema errors:{' '}
                {catalogErrors.map((e) => `${e.id}: ${e.message}`).join('; ')}
              </p>
            )}
          </motion.div>
        )}
      </AnimatePresence>

      {effectiveProfile.specialist.deliverables.length > 0 && (
        <section className={styles.section} aria-label="Active profile deliverables">
          <span className={styles.sectionTitle}>Expected deliverables</span>
          <ul className={styles.deliverablesList}>
            {effectiveProfile.specialist.deliverables.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </section>
      )}

      <section className={styles.section} aria-label="Effective permissions and runtime limits">
        <div className={styles.sectionHeader}>
          <span className={styles.sectionTitle}>Effective permissions &amp; limits</span>
          <span className={styles.sectionMeta}>{effectiveProfile.profileId}</span>
        </div>
        <div className={styles.matrix}>
          {capabilityRows.map((row) => (
            <div key={row.key} className={styles.matrixRow}>
              <span className={styles.matrixLabel}>{row.label}</span>
              <span className={styles.matrixValueWrap}>
                <span className={styles.matrixValue}>{row.value}</span>
                {row.note && <span className={styles.matrixNote}>{row.note}</span>}
              </span>
              <span className={styles.enforcedMark} data-enforced={row.enforced}>
                {row.enforced ? 'Enforced' : 'Host-dep'}
              </span>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
