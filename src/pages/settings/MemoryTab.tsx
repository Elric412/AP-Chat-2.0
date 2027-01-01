import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import {
  AlertTriangle,
  Brain,
  Check,
  Layers,
  Pencil,
  Pin,
  Plus,
  RefreshCw,
  Search,
  Sliders,
  Trash2,
} from 'lucide-react';
import {
  ensureBrowserMemoryMigrated,
  hydrateMemoryCapabilityFromServer,
  memoryServiceFor,
} from '../../memory/palimpsest/browser-service';
import { isMemoryLearningEnabled } from '../../memory/capability';
import type { MemoryService, MemoryView, RecallResult } from '../../memory/memory-service';
import type { ProfileItem, ProfileSectionId } from '../../memory/palimpsest/profile';
import { useAppStore } from '../../store';
import { getWorkspaceMotion } from '../../lib/motion';
import { SegmentedTabs } from '../../components/workspace/SegmentedTabs';
import { Toggle, OptionRow, SliderOption } from './ui';
import styles from '../SettingsPage.module.css';
import cc from './ControlCenter.module.css';

type SectionFilter = 'all' | ProfileSectionId;
type DreamStatusView = Awaited<ReturnType<MemoryService['dreamStatus']>>;

const PROFILE_SECTIONS: ProfileSectionId[] = [
  'identity',
  'preferences',
  'projects',
  'goals',
  'constraints',
  'notes',
];

export function MemoryTab({
  memoryEnabled,
  setMemoryEnabled,
  memoryMaxChars,
  setMemoryMaxChars,
  memoryAutoLearn,
  setMemoryAutoLearn,
  memoryDeepLearning,
  setMemoryDeepLearning,
  memoryInjectProfile,
  setMemoryInjectProfile,
  memoryDreamEnabled,
  setMemoryDreamEnabled,
  memoryDreamSynthesis,
  setMemoryDreamSynthesis,
  memoryDreamModelSynthesis,
  setMemoryDreamModelSynthesis,
}: {
  memoryEnabled: boolean;
  setMemoryEnabled: (v: boolean) => void;
  memoryMaxChars: number;
  setMemoryMaxChars: (v: number) => void;
  memoryAutoLearn: boolean;
  setMemoryAutoLearn: (v: boolean) => void;
  memoryDeepLearning: boolean;
  setMemoryDeepLearning: (v: boolean) => void;
  memoryInjectProfile: boolean;
  setMemoryInjectProfile: (v: boolean) => void;
  memoryDreamEnabled: boolean;
  setMemoryDreamEnabled: (v: boolean) => void;
  memoryDreamSynthesis: boolean;
  setMemoryDreamSynthesis: (v: boolean) => void;
  memoryDreamModelSynthesis: boolean;
  setMemoryDreamModelSynthesis: (v: boolean) => void;
}) {
  const service = useMemo(() => memoryServiceFor(), []);
  const animSpeed = useAppStore((s) => s.animSpeed);
  const reduced = useReducedMotion();
  const motionPresets = useMemo(
    () => getWorkspaceMotion(reduced ? 'instant' : animSpeed),
    [animSpeed, reduced],
  );
  const [view, setView] = useState<MemoryView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const [filterQuery, setFilterQuery] = useState('');
  const [filterSection, setFilterSection] = useState<SectionFilter>('all');
  const [showAddForm, setShowAddForm] = useState(false);
  const [newContent, setNewContent] = useState('');
  const [newKind, setNewKind] = useState<'preference' | 'note'>('preference');

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editValue, setEditValue] = useState('');
  const [whyId, setWhyId] = useState<string | null>(null);
  const [why, setWhy] = useState<{ id: string; evidence: { text: string; at: string }[] } | null>(null);

  const [simQuery, setSimQuery] = useState('');
  const [sim, setSim] = useState<RecallResult | null>(null);
  const [confirmClear, setConfirmClear] = useState<'short_term' | 'long_term' | 'all' | null>(null);
  const [dream, setDream] = useState<DreamStatusView | null>(null);
  const [forgetAxis, setForgetAxis] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      await ensureBrowserMemoryMigrated(service);
      const [nextView, nextDream] = await Promise.all([service.list(), service.dreamStatus()]);
      setView(nextView);
      setDream(nextDream);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [service]);

  useEffect(() => {
    void (async () => {
      await hydrateMemoryCapabilityFromServer();
      const current = isMemoryLearningEnabled();
      if (useAppStore.getState().memoryEnabled !== current) {
        useAppStore.setState({ memoryEnabled: current });
      }
      await load();
    })();
  }, [load]);

  useEffect(() => {
    void load();
  }, [memoryEnabled, load]);

  const notify = (title: string, type: 'success' | 'info' | 'error' = 'success') => {
    useAppStore.getState().addToast({ type, title, duration: 2200, dismissible: true });
  };

  const run = async (key: string, action: () => Promise<unknown>, message: string) => {
    setBusy(key);
    try {
      await action();
      await load();
      notify(message);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Memory action failed', 'error');
    } finally {
      setBusy(null);
    }
  };

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newContent.trim()) return;
    await run('add', () => service.remember(newContent.trim(), { kind: newKind }), 'Memory recorded');
    setNewContent('');
    setShowAddForm(false);
  };

  const handleEdit = async (item: ProfileItem) => {
    if (!editValue.trim() || editValue.trim() === item.object) {
      setEditingId(null);
      return;
    }
    await run(`edit:${item.id}`, () => service.edit(item.id, editValue.trim()), 'Memory corrected');
    setEditingId(null);
  };

  const handleWhy = async (item: ProfileItem) => {
    if (whyId === item.id) {
      setWhyId(null);
      setWhy(null);
      return;
    }
    setWhyId(item.id);
    setWhy(null);
    try {
      const result = (await service.inspect(item.id)) as {
        evidence?: { contentText: string | null; occurredAt: string }[];
      };
      setWhy({
        id: item.id,
        evidence: (result.evidence ?? [])
          .filter((event) => event.contentText)
          .slice(-3)
          .map((event) => ({ text: event.contentText ?? '', at: event.occurredAt })),
      });
    } catch {
      setWhy({ id: item.id, evidence: [] });
    }
  };

  const handleSimulate = async () => {
    if (!simQuery.trim()) return;
    setBusy('simulate');
    try {
      setSim(await service.recall({ text: simQuery, budgetChars: memoryMaxChars }));
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Recall failed', 'error');
    } finally {
      setBusy(null);
    }
  };

  const handleClear = async (target: 'short_term' | 'long_term' | 'all') => {
    setBusy(`clear:${target}`);
    try {
      const count = target === 'all'
        ? await service.clearAll()
        : await service.clearTier(target);
      await load();
      setConfirmClear(null);
      notify(`Cleared ${count} ${target === 'all' ? 'learned' : target.replace('_', '-')} memories`, 'info');
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not clear memory', 'error');
    } finally {
      setBusy(null);
    }
  };

  const filtered = useMemo(() => {
    const items = view?.claims ?? [];
    const query = filterQuery.trim().toLowerCase();
    return items.filter((item) => {
      if (filterSection !== 'all' && item.section !== filterSection) return false;
      if (!query) return true;
      return item.text.toLowerCase().includes(query) || item.object.toLowerCase().includes(query);
    });
  }, [view, filterQuery, filterSection]);

  const grouped = useMemo(() => {
    const sections: { id: ProfileSectionId; title: string; items: ProfileItem[] }[] = [];
    for (const section of view?.profile.sections ?? []) {
      const items = filtered.filter((item) => item.section === section.id);
      if (items.length > 0) sections.push({ id: section.id, title: section.title, items });
    }
    return sections;
  }, [view, filtered]);

  const sectionBreakdown = useMemo(() => {
    const claims = view?.claims ?? [];
    const counts = new Map<ProfileSectionId, number>();
    for (const sec of PROFILE_SECTIONS) counts.set(sec, 0);
    for (const item of claims) {
      counts.set(item.section, (counts.get(item.section) ?? 0) + 1);
    }
    const maxCount = Math.max(1, ...counts.values());
    return PROFILE_SECTIONS.map((sec) => {
      const count = counts.get(sec) ?? 0;
      return {
        id: sec,
        label: sec.charAt(0).toUpperCase() + sec.slice(1),
        count,
        pct: Math.round((count / maxCount) * 100),
      };
    });
  }, [view]);

  const categories = useMemo(() => {
    const found = new Set<string>();
    for (const item of view?.claims ?? []) for (const axis of item.axis ?? []) found.add(axis);
    return [...found].sort();
  }, [view]);

  const handleForgetCategory = async (axis: string) => {
    setBusy(`forget:${axis}`);
    try {
      const count = await service.forgetCategory({ axis });
      await load();
      notify(`Forgot ${count} ${axis} memories`, 'info');
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not forget that category', 'error');
    } finally {
      setBusy(null);
      setForgetAxis(null);
    }
  };

  const handleDreamNow = async () => {
    setBusy('dream');
    try {
      const report = await service.dream();
      await load();
      if (!report) notify('Dream is off, so nothing ran', 'info');
      else if (report.status === 'skipped') notify(`Nothing to consolidate: ${report.reason ?? 'already current'}`, 'info');
      else notify(`Dream ${report.status}: ${report.summary.merged} merged, ${report.summary.superseded} replaced, ${report.summary.synthesized} patterns`);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Dream failed', 'error');
    } finally {
      setBusy(null);
    }
  };

  const stats = view?.stats;
  const totalClaims = stats?.total ?? 0;
  const longPct = totalClaims > 0 ? Math.round(((stats?.longTerm ?? 0) / totalClaims) * 100) : 0;
  const shortPct = totalClaims > 0 ? Math.max(0, 100 - longPct) : 0;
  const lastDream = dream?.lastRun;
  const simUsedPct = sim?.block ? Math.min(100, Math.round((sim.block.length / Math.max(1, memoryMaxChars)) * 100)) : 0;

  return (
    <div className={styles.section}>
      <div className={styles.sectionBlock}>
        <div className={cc.sectionHeadingRow}>
          <span className={styles.sectionLabel}>Memory observatory</span>
          <button type="button" className={styles.actionBtnSmall} onClick={() => void load()} disabled={loading}>
            <RefreshCw size={12} className={loading ? 'animate-spin' : ''} />
            <span>{loading ? 'Refreshing…' : 'Refresh'}</span>
          </button>
        </div>

        {!memoryEnabled && (
          <div className={cc.panel} role="status" aria-live="polite">
            <span className={cc.mutedText}>
              Memory &amp; Learning is off. Existing memories are kept, but nothing is
              read, stored, learned, consolidated or shared with agents until you turn it back on.
            </span>
          </div>
        )}

        {error && (
          <div className={cc.errorText}>
            Memory could not be read: {error}
          </div>
        )}

        <div className={cc.panel}>
          <div className={cc.kpiStrip}>
            <div className={cc.kpiCell}>
              <span className={cc.kpiValue}>{stats?.total ?? 0}</span>
              <span className={cc.kpiLabel}>Learned</span>
            </div>
            <div className={cc.kpiCell} data-tone="info">
              <span className={cc.kpiValue}>{stats?.longTerm ?? 0}</span>
              <span className={cc.kpiLabel}>Long-term</span>
            </div>
            <div className={cc.kpiCell}>
              <span className={cc.kpiValue}>{stats?.shortTerm ?? 0}</span>
              <span className={cc.kpiLabel}>Short-term</span>
            </div>
            <div className={cc.kpiCell}>
              <span className={cc.kpiValue}>{stats?.sessions ?? 0}</span>
              <span className={cc.kpiLabel}>Sessions</span>
            </div>
          </div>

          {totalClaims > 0 && (
            <>
              <div className={cc.stackTrack} aria-label="Memory tier distribution">
                <div className={cc.stackSegment} data-tone="info" style={{ width: `${longPct}%` }} />
                <div className={cc.stackSegment} data-tone="amber" style={{ width: `${shortPct}%` }} />
              </div>
              <div className={cc.legendRow}>
                <span className={cc.legendItem}>
                  <span className={cc.legendSwatch} data-tone="info" />
                  Long-term durable ({longPct}%)
                </span>
                <span className={cc.legendItem}>
                  <span className={cc.legendSwatch} data-tone="amber" />
                  Short-term provisional ({shortPct}%)
                </span>
              </div>
            </>
          )}

          <div className={cc.sectionDistList}>
            {sectionBreakdown.map((sec) => (
              <button
                key={sec.id}
                type="button"
                className={cc.sectionDistBtn}
                data-active={filterSection === sec.id}
                onClick={() => setFilterSection((curr) => (curr === sec.id ? 'all' : sec.id))}
              >
                <div className={cc.sectionDistTop}>
                  <span>{sec.label}</span>
                  <span className={cc.monoMetric}>{sec.count}</span>
                </div>
                <div className={cc.meterTrack}>
                  <div className={cc.meterFill} data-tone="info" style={{ width: `${sec.count > 0 ? sec.pct : 0}%` }} />
                </div>
              </button>
            ))}
          </div>

          <div className={cc.sectionHeadingRow}>
            <span className={cc.mutedText}>
              {stats?.disputed ? `${stats.disputed} conflicting item${stats.disputed === 1 ? '' : 's'} need your call` : 'No conflicting memories'}
            </span>
            <span className={cc.mutedText}>
              Last learned: {stats?.lastLearnedAt ? new Date(stats.lastLearnedAt).toLocaleString() : 'never'}
            </span>
          </div>
        </div>
      </div>

      <div className={styles.sectionBlock}>
        <span className={styles.sectionLabel}>Memory &amp; Learning</span>
        <OptionRow
          icon={Brain}
          label="Memory & Learning"
          badge={memoryEnabled ? 'On' : 'Off'}
          description="Master switch for the whole memory ecosystem: recall, personalization, learning, consolidation, Dream, memory tools and agent access. Turning it off keeps existing memories for later."
        >
          <Toggle
            on={memoryEnabled}
            ariaLabel="Memory & Learning"
            onToggle={() => setMemoryEnabled(!memoryEnabled)}
          />
        </OptionRow>

        <OptionRow
          icon={Brain}
          label="Remember across chats"
          badge="On device"
          description="Recall what is relevant to this turn: preferences, projects, goals and constraints."
          disabled={!memoryEnabled}
        >
          <Toggle
            on={memoryEnabled}
            ariaLabel="Remember across chats"
            disabled={!memoryEnabled}
            onToggle={() => setMemoryEnabled(!memoryEnabled)}
          />
        </OptionRow>

        <OptionRow
          icon={Layers}
          label="Learn automatically"
          description="Detect explicit preferences, projects and goals from your messages. No extra model call."
          disabled={!memoryEnabled}
        >
          <Toggle
            on={memoryAutoLearn}
            ariaLabel="Learn automatically"
            disabled={!memoryEnabled}
            onToggle={() => setMemoryAutoLearn(!memoryAutoLearn)}
          />
        </OptionRow>

        <OptionRow
          icon={Brain}
          label="Deep learning"
          description="Also let your chat model propose subtler memories. Uses one extra model call per learned turn."
          disabled={!memoryEnabled}
        >
          <Toggle
            on={memoryDeepLearning}
            ariaLabel="Deep learning"
            disabled={!memoryEnabled}
            onToggle={() => setMemoryDeepLearning(!memoryDeepLearning)}
          />
        </OptionRow>

        <OptionRow
          icon={Sliders}
          label="Include the user profile"
          description="Add a compact profile (identity, preferences, projects) alongside task-relevant memories."
          disabled={!memoryEnabled}
        >
          <Toggle
            on={memoryInjectProfile}
            ariaLabel="Include the user profile"
            disabled={!memoryEnabled}
            onToggle={() => setMemoryInjectProfile(!memoryInjectProfile)}
          />
        </OptionRow>

        <SliderOption
          icon={Sliders}
          label="Memory size limit"
          description="How many characters of memory may be added to a prompt."
          value={memoryMaxChars}
          displayValue={`${memoryMaxChars.toLocaleString()} chars (~${Math.round(memoryMaxChars / 4).toLocaleString()} tokens)`}
          min={400}
          max={8000}
          step={200}
          disabled={!memoryEnabled}
          onChange={(v) => setMemoryMaxChars(v)}
          subtitle="Only what is relevant is included; the profile and task memories share this budget."
        />
      </div>

      <div className={styles.sectionBlock}>
        <div className={cc.sectionHeadingRow}>
          <span className={styles.sectionLabel}>Dream · consolidation</span>
          <button
            type="button"
            className={styles.actionBtnSmall}
            onClick={() => void handleDreamNow()}
            disabled={busy === 'dream' || !memoryEnabled || !memoryDreamEnabled}
          >
            <RefreshCw size={12} className={busy === 'dream' ? 'animate-spin' : ''} />
            <span>{busy === 'dream' ? 'Consolidating…' : 'Run now'}</span>
          </button>
        </div>

        <OptionRow
          icon={Brain}
          label="Consolidate memory in the background"
          description="Merge duplicates, close values that a newer statement replaced, and derive patterns across sessions. Runs when this tab is idle, so a closed tab defers it rather than losing it."
          disabled={!memoryEnabled}
        >
          <Toggle
            on={memoryDreamEnabled}
            ariaLabel="Consolidate memory in the background"
            disabled={!memoryEnabled}
            onToggle={() => setMemoryDreamEnabled(!memoryDreamEnabled)}
          />
        </OptionRow>

        <OptionRow
          icon={Layers}
          label="Derive patterns"
          description="Add higher-level memories when several independent sessions agree. Patterns cite their sources and are added alongside the observations, never instead of them."
          disabled={!memoryEnabled}
        >
          <Toggle
            on={memoryDreamSynthesis}
            ariaLabel="Derive patterns"
            disabled={!memoryEnabled}
            onToggle={() => setMemoryDreamSynthesis(!memoryDreamSynthesis)}
          />
        </OptionRow>

        <OptionRow
          icon={Brain}
          label="Use the model for pattern wording"
          description="Let your configured model propose the wording of derived patterns. Every proposal is still validated and must cite its sources; deterministic synthesis stays active when the model is unavailable."
          disabled={!memoryEnabled}
        >
          <Toggle
            on={memoryDreamModelSynthesis}
            ariaLabel="Use the model for pattern wording"
            disabled={!memoryEnabled}
            onToggle={() => setMemoryDreamModelSynthesis(!memoryDreamModelSynthesis)}
          />
        </OptionRow>

        <div className={cc.mutedText}>
          {lastDream
            ? `Last run ${lastDream.status} · ${new Date(lastDream.completedAt ?? lastDream.createdAt).toLocaleString()}`
            : 'No consolidation run yet.'}
          {dream?.nextRunAt ? ` · next ${new Date(dream.nextRunAt).toLocaleString()}` : ''}
        </div>

        {lastDream?.summary && (
          <div className={styles.memoryPreviewBlock}>
            <div>
              {lastDream.summary.merged} merged · {lastDream.summary.superseded} replaced ·{' '}
              {lastDream.summary.synthesized} patterns · {lastDream.summary.contradictions} conflicts
            </div>
            {lastDream.summary.changes.slice(-4).map((change, index) => (
              <div key={`${change.kind}-${index}`}>- {change.detail}</div>
            ))}
            {lastDream.summary.rejectedReasons.slice(0, 3).map((reason, index) => (
              <div key={`rejected-${index}`} className={cc.mutedText}>
                kept as is: {reason}
              </div>
            ))}
          </div>
        )}
      </div>

      <div className={styles.sectionBlock}>
        <div className={cc.sectionHeadingRow}>
          <span className={styles.sectionLabel}>Memories</span>
          <button
            type="button"
            className={styles.actionBtnSmall}
            onClick={() => setShowAddForm((v) => !v)}
            disabled={!memoryEnabled}
          >
            <Plus size={12} />
            <span>{showAddForm ? 'Cancel' : 'Teach a memory'}</span>
          </button>
        </div>

        <AnimatePresence initial={false}>
          {showAddForm && (
            <motion.form
              key="new-memory-form"
              className={styles.memoryFormBox}
              style={{ overflow: 'hidden' }}
              initial={motionPresets.disclosure.initial}
              animate={motionPresets.disclosure.animate}
              exit={motionPresets.disclosure.exit}
              onSubmit={handleAdd}
            >
              <span className={styles.optionLabel}>New memory</span>
              <textarea
                className={styles.memoryInput}
                rows={2}
                placeholder="e.g. Prefers TypeScript with strict typing."
                value={newContent}
                onChange={(e) => setNewContent(e.target.value)}
                required
              />
              <div className={styles.memoryFormRow}>
                <select
                  className={styles.select}
                  value={newKind}
                  onChange={(e) => setNewKind(e.target.value as 'preference' | 'note')}
                >
                  <option value="preference">Preference</option>
                  <option value="note">Fact / context</option>
                </select>
                <button type="submit" className={styles.actionBtnSmall} disabled={busy === 'add' || !newContent.trim()}>
                  {busy === 'add' ? 'Saving…' : 'Save'}
                </button>
              </div>
            </motion.form>
          )}
        </AnimatePresence>

        <div className={cc.filterRow}>
          <div className={cc.searchField}>
            <Search size={13} aria-hidden="true" />
            <input
              type="text"
              className={cc.searchInput}
              placeholder="Search learned memories"
              value={filterQuery}
              onChange={(e) => setFilterQuery(e.target.value)}
            />
          </div>
          <SegmentedTabs
            size="compact"
            layoutId="memory-section-filter"
            ariaLabel="Filter memories by category"
            value={filterSection}
            onChange={(next) => setFilterSection(next)}
            tabs={(['all', ...PROFILE_SECTIONS] as const).map((section) => ({
              id: section,
              label: section === 'all' ? 'All' : section.charAt(0).toUpperCase() + section.slice(1),
            }))}
          />
        </div>

        {loading ? (
          <div className={cc.panel}>
            <span className={cc.mutedText}>Reading memory…</span>
          </div>
        ) : grouped.length === 0 ? (
          <div className={cc.panel}>
            <span className={cc.mutedText}>
              {view?.claims.length === 0
                ? 'Nothing learned yet. Mention a preference or project naturally, or teach one above.'
                : 'No memories match this filter.'}
            </span>
          </div>
        ) : (
          <div className={styles.memoryCardList}>
            {grouped.map((section) => (
              <div key={section.id} className={styles.sectionBlock}>
                <span className={styles.sectionLabel}>{section.title}</span>
                <div className={styles.memoryCardList}>
                  {section.items.map((item) => (
                    <div key={item.id} className={styles.memoryCard}>
                      <div className={styles.memoryTop}>
                        <div className={styles.memoryBadgeGroup}>
                          <span className={styles.memoryKindBadge} data-kind={item.disputed ? 'fact' : 'preference'}>
                            {item.predicate.replace(/[_:]/g, ' ')}
                          </span>
                          <span className={styles.memoryScopeBadge}>{item.tier.replace('_', '-')}</span>
                          <span className={cc.monoMetric}>
                            {Math.round(item.confidence * 100)}%
                          </span>
                          {item.disputed && (
                            <span className={cc.warningText}>
                              <AlertTriangle size={11} className="inline mr-1" /> conflict
                            </span>
                          )}
                          {item.unverified && !item.disputed && (
                            <span className={cc.mutedText}>unverified</span>
                          )}
                        </div>
                        <div className={styles.memoryFormRow}>
                          <button
                            type="button"
                            className={styles.memoryDeleteBtn}
                            title="Edit this memory"
                            onClick={() => {
                              setEditingId(item.id);
                              setEditValue(item.object);
                            }}
                          >
                            <Pencil size={13} />
                          </button>
                          <button
                            type="button"
                            className={styles.memoryDeleteBtn}
                            title="Pin as long-term"
                            onClick={() => void run(`pin:${item.id}`, () => service.pin(item.id), 'Pinned')}
                          >
                            <Pin size={13} />
                          </button>
                          <button
                            type="button"
                            className={styles.memoryDeleteBtn}
                            title="Confirm still true"
                            onClick={() => void run(`confirm:${item.id}`, () => service.confirm(item.id), 'Confirmed')}
                          >
                            <Check size={13} />
                          </button>
                          <button
                            type="button"
                            className={styles.memoryDeleteBtn}
                            title="Delete memory"
                            onClick={() => void run(`delete:${item.id}`, () => service.delete(item.id), 'Memory deleted')}
                          >
                            <Trash2 size={13} />
                          </button>
                        </div>
                      </div>

                      {editingId === item.id ? (
                        <div className={styles.memoryFormRow}>
                          <input
                            className={styles.memoryInput}
                            value={editValue}
                            onChange={(e) => setEditValue(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) void handleEdit(item);
                              if (e.key === 'Escape') setEditingId(null);
                            }}
                            autoFocus
                          />
                          <button type="button" className={styles.actionBtnSmall} onClick={() => void handleEdit(item)}>
                            Save
                          </button>
                          <button type="button" className={cc.btnInline} onClick={() => setEditingId(null)}>
                            Cancel
                          </button>
                        </div>
                      ) : (
                        <div className={styles.memoryContentText}>{item.text}</div>
                      )}

                      <div className={styles.memoryFooter}>
                        <div className={styles.memoryTagsGroup}>
                          <span>
                            {item.evidenceCount} source{item.evidenceCount === 1 ? '' : 's'} · importance {Math.round(item.importance * 100)}%
                          </span>
                          <button
                            type="button"
                            className={cc.btnInline}
                            onClick={() => void handleWhy(item)}
                          >
                            {whyId === item.id ? 'Hide why' : 'Why?'}
                          </button>
                        </div>
                        <span>Updated {new Date(item.updatedAt).toLocaleDateString()}</span>
                      </div>

                      <AnimatePresence initial={false}>
                        {whyId === item.id && (
                          <motion.div
                            key="why-panel"
                            className={styles.memoryPreviewBlock}
                            style={{ overflow: 'hidden' }}
                            initial={motionPresets.disclosure.initial}
                            animate={motionPresets.disclosure.animate}
                            exit={motionPresets.disclosure.exit}
                          >
                            {why === null
                              ? 'Reading evidence…'
                              : why.evidence.length === 0
                                ? 'The original message is no longer available.'
                                : why.evidence.map((event, index) => (
                                    <div key={`${event.at}-${index}`}>
                                      <span className={cc.mutedText}>{new Date(event.at).toLocaleDateString()}: </span>
                                      “{event.text.slice(0, 220)}”
                                    </div>
                                  ))}
                          </motion.div>
                        )}
                      </AnimatePresence>
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {(view?.patterns.length ?? 0) > 0 && (
        <div className={styles.sectionBlock}>
          <span className={styles.sectionLabel}>Patterns across sessions</span>
          <div className={styles.memoryCardList}>
            {view!.patterns.map((pattern) => (
              <div key={pattern.id} className={styles.memoryCard}>
                <div className={styles.memoryTop}>
                  <div className={styles.memoryBadgeGroup}>
                    <span className={styles.memoryScopeBadge}>{pattern.axis.replace(/_/g, ' ')}</span>
                    <span className={cc.monoMetric}>
                      {pattern.supportCount} sources · {pattern.sessions} sessions · {Math.round(pattern.confidence * 100)}%
                    </span>
                  </div>
                </div>
                <div className={styles.memoryContentText}>{pattern.statement}</div>
              </div>
            ))}
          </div>
        </div>
      )}

      {(view?.episodes.length ?? 0) > 0 && (
        <div className={styles.sectionBlock}>
          <span className={styles.sectionLabel}>Sessions remembered</span>
          <div className={styles.memoryCardList}>
            {view!.episodes.slice(0, 8).map((episode) => (
              <div key={episode.id} className={styles.memoryCard}>
                <div className={styles.memoryTop}>
                  <div className={styles.memoryBadgeGroup}>
                    <span className={styles.memoryScopeBadge}>episode</span>
                    <span className={cc.monoMetric}>{episode.eventCount} messages</span>
                  </div>
                  <span className={cc.mutedText}>
                    {new Date(episode.startedAt).toLocaleDateString()}
                  </span>
                </div>
                <div className={styles.memoryContentText}>{episode.title}</div>
                {episode.gist && <div className={cc.mutedText}>{episode.gist}</div>}
              </div>
            ))}
          </div>
        </div>
      )}

      <div className={styles.sectionBlock}>
        <span className={styles.sectionLabel}>Test recall</span>
        <div className={styles.memorySimulatorCard}>
          <div className={cc.panelSub}>
            See exactly what would be added to a prompt for a given message, and how much of the budget it uses.
          </div>
          <div className={cc.filterRow}>
            <input
              type="text"
              className={styles.memoryInput}
              placeholder="e.g. Help me refactor this React component"
              value={simQuery}
              onChange={(e) => setSimQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) void handleSimulate();
              }}
            />
            <button
              type="button"
              className={styles.actionBtnSmall}
              onClick={() => void handleSimulate()}
              disabled={!memoryEnabled || busy === 'simulate' || !simQuery.trim()}
            >
              {busy === 'simulate' ? 'Testing…' : 'Test'}
            </button>
          </div>

          {sim && (
            sim.block ? (
              <div className={styles.sectionBlock}>
                <div className={cc.sectionHeadingRow}>
                  <span className={cc.mutedText}>
                    Mode: {sim.mode} · {sim.items.length} profile items · ~{sim.tokens} tokens
                  </span>
                  <span className={cc.monoMetric}>
                    {sim.block.length} / {memoryMaxChars} chars ({simUsedPct}%)
                  </span>
                </div>
                <div className={cc.meterTrack}>
                  <div
                    className={cc.meterFill}
                    data-tone={simUsedPct > 90 ? 'warning' : 'success'}
                    style={{ width: `${simUsedPct}%` }}
                  />
                </div>
                <div className={styles.memoryPreviewBlock}>{sim.block}</div>
              </div>
            ) : (
              <div className={cc.mutedText}>
                {sim.reason === 'disabled'
                  ? 'Memory is off, so nothing would be added.'
                  : 'Nothing relevant enough would be added for this message.'}
              </div>
            )
          )}
        </div>
      </div>

      {(view?.claims.length ?? 0) > 0 && (
        <div className={styles.sectionBlock}>
          <span className={styles.sectionLabel}>Control</span>
          <OptionRow
            icon={Layers}
            label="Clear short-term memory"
            description="Forget recent, provisional context. Long-term profile facts are kept."
          >
            {confirmClear === 'short_term' ? (
              <div className={styles.memoryFormRow}>
                <button type="button" className={styles.dangerBtnSmall} onClick={() => void handleClear('short_term')}>
                  Yes, clear
                </button>
                <button type="button" className={cc.btnInline} onClick={() => setConfirmClear(null)}>Cancel</button>
              </div>
            ) : (
              <button type="button" className={cc.btnInline} onClick={() => setConfirmClear('short_term')}>
                Clear short-term
              </button>
            )}
          </OptionRow>

          <OptionRow
            icon={Layers}
            label="Clear long-term memory"
            description="Forget stable profile facts. Short-term context is kept until it expires."
          >
            {confirmClear === 'long_term' ? (
              <div className={styles.memoryFormRow}>
                <button type="button" className={styles.dangerBtnSmall} onClick={() => void handleClear('long_term')}>
                  Yes, clear
                </button>
                <button type="button" className={cc.btnInline} onClick={() => setConfirmClear(null)}>Cancel</button>
              </div>
            ) : (
              <button type="button" className={cc.btnInline} onClick={() => setConfirmClear('long_term')}>
                Clear long-term
              </button>
            )}
          </OptionRow>

          {categories.length > 0 && (
            <OptionRow
              icon={Layers}
              label="Forget one category"
              description="Remove every memory about one facet, together with the patterns that cited it. History is deleted, not archived."
            >
              <div className={styles.pillGroup}>
                {categories.map((axis) => (
                  <button
                    key={axis}
                    type="button"
                    className={forgetAxis === axis ? styles.dangerBtnSmall : cc.btnInline}
                    disabled={busy === `forget:${axis}`}
                    onClick={() => {
                      if (forgetAxis === axis) void handleForgetCategory(axis);
                      else setForgetAxis(axis);
                    }}
                  >
                    {forgetAxis === axis ? `Forget ${axis}?` : axis.replace(/_/g, ' ')}
                  </button>
                ))}
              </div>
            </OptionRow>
          )}

          <OptionRow
            icon={Trash2}
            label="Delete all learned memories"
            description="Remove every learned fact. Your chat history is not deleted."
          >
            {confirmClear === 'all' ? (
              <div className={styles.memoryFormRow}>
                <button
                  type="button"
                  className={styles.dangerBtnSmall}
                  disabled={busy === 'clear:all'}
                  onClick={() => void handleClear('all')}
                >
                  Yes, delete all
                </button>
                <button type="button" className={cc.btnInline} onClick={() => setConfirmClear(null)}>Cancel</button>
              </div>
            ) : (
              <button type="button" className={styles.dangerBtnSmall} onClick={() => setConfirmClear('all')}>
                Delete all memories
              </button>
            )}
          </OptionRow>
        </div>
      )}
    </div>
  );
}
