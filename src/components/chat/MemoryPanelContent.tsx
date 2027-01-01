import { forwardRef, useCallback, useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { motion, AnimatePresence, useIsPresent } from 'framer-motion';
import { Check, Pin, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { useAppStore } from '../../store';
import { memoryServiceFor } from '../../memory/palimpsest/browser-service';
import { isStaleMemory, memoryAge } from '../../lib/memory-age';
import { getWorkspaceMotion } from '../../lib/motion';
import type { MemoryView } from '../../memory/memory-service';
import styles from './MemoryPanelContent.module.css';

interface MemoryPanelContentProps {
  active?: boolean;
  showEnabledToggle?: boolean;
}

const MemoryItemCard = forwardRef<
  HTMLDivElement,
  {
    wsMotion: ReturnType<typeof getWorkspaceMotion>;
    children: ReactNode;
  }
>(function MemoryItemCard({ wsMotion, children }, ref) {
  const isPresent = useIsPresent();
  const inertAttr: Record<string, string> = !isPresent ? { inert: '' } : {};
  return (
    <motion.div
      ref={ref}
      layout={!wsMotion.isInstant ? 'position' : false}
      className={styles.item}
      variants={wsMotion.item}
      initial="initial"
      animate="animate"
      exit="exit"
      transition={wsMotion.spring}
      aria-hidden={!isPresent || undefined}
      style={!isPresent ? { pointerEvents: 'none' } : undefined}
      {...inertAttr}
    >
      {children}
    </motion.div>
  );
});

export function MemoryPanelContent({
  active = true,
  showEnabledToggle = true,
}: MemoryPanelContentProps): JSX.Element {
  const animSpeed = useAppStore((s) => s.animSpeed);
  const wsMotion = useMemo(() => getWorkspaceMotion(animSpeed), [animSpeed]);
  const memoryEnabled = useAppStore((s) => s.memoryEnabled);
  const setMemoryEnabled = useAppStore((s) => s.setMemoryEnabled);
  const memoryMaxChars = useAppStore((s) => s.memoryMaxChars);

  const service = useMemo(() => memoryServiceFor(), []);
  const [view, setView] = useState<MemoryView | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [newContent, setNewContent] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [dreamNote, setDreamNote] = useState<string | null>(null);
  const [dreaming, setDreaming] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setView(await service.list());
      const status = await service.dreamStatus();
      setDreamNote(
        status.lastRun
          ? `Dream ${status.lastRun.status} ${new Date(status.lastRun.completedAt ?? status.lastRun.createdAt).toLocaleDateString()}`
          : 'Dream has not run yet',
      );
    } catch (e) {
      console.warn('[MemoryPanelContent] failed to load memories', e);
      setError('Could not load saved memories.');
    } finally {
      setLoading(false);
    }
  }, [service]);

  useEffect(() => {
    if (!active) return;
    void load();
  }, [active, load]);

  const handleAdd = async (e: FormEvent) => {
    e.preventDefault();
    if (!newContent.trim()) return;
    setSubmitting(true);
    setError(null);
    try {
      await service.remember(newContent.trim(), { kind: 'preference' });
      setNewContent('');
      await load();
    } catch {
      setError('Failed to save memory.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleDreamNow = async () => {
    setDreaming(true);
    setError(null);
    try {
      const report = await service.dream();
      await load();
      if (report && report.status !== 'skipped') {
        setDreamNote(
          `Dream ${report.status}: ${report.summary.merged} merged, ${report.summary.superseded} replaced, ${report.summary.synthesized} patterns`,
        );
      }
    } catch {
      setError('Consolidation failed.');
    } finally {
      setDreaming(false);
    }
  };

  const handleConfirm = async (id: string) => {
    try {
      await service.confirm(id);
      await load();
    } catch {
      setError('Could not confirm memory.');
    }
  };

  const handlePin = async (id: string) => {
    try {
      await service.pin(id);
      await load();
    } catch {
      setError('Could not pin memory.');
    }
  };

  const handleDelete = async (id: string) => {
    try {
      await service.delete(id);
      await load();
    } catch {
      setError('Could not delete memory.');
    }
  };

  const items = view?.claims ?? [];

  return (
    <div className={styles.root}>
      <div className={styles.summaryBand}>
        {showEnabledToggle && (
          <div className={styles.toggleRow}>
            <div className={styles.toggleCopy}>
              <span className={styles.toggleTitle}>Recall durable memory</span>
              <span className={styles.toggleHint}>
                {memoryEnabled
                  ? 'Active — relevant preferences follow each chat.'
                  : 'Paused — saved memories are kept but not injected.'}
              </span>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={memoryEnabled}
              aria-label="Recall durable memory"
              data-on={memoryEnabled}
              className={styles.switchBtn}
              onClick={() => setMemoryEnabled(!memoryEnabled)}
            >
              <span className={styles.switchThumb} />
            </button>
          </div>
        )}

        <div className={styles.statsRow}>
          <span>
            {items.length} learned · {view?.stats.longTerm ?? 0} long-term · {view?.stats.shortTerm ?? 0} short-term
          </span>
          <span className={styles.budgetVal}>{memoryMaxChars.toLocaleString()} chars</span>
        </div>

        <div className={styles.dreamRow}>
          <span>{dreamNote ?? 'Dream has not run yet'}</span>
          <button
            type="button"
            className={styles.dreamBtn}
            title="Run consolidation now"
            onClick={() => void handleDreamNow()}
            disabled={dreaming}
          >
            <RefreshCw size={12} className={dreaming ? 'animate-spin' : undefined} aria-hidden="true" />
            <span>{dreaming ? 'Running…' : 'Consolidate'}</span>
          </button>
        </div>
      </div>

      <form className={styles.inputSection} onSubmit={handleAdd}>
        <div className={styles.inputRow}>
          <input
            type="text"
            className={styles.input}
            placeholder="Teach a preference, e.g. Always use TypeScript strict mode"
            value={newContent}
            onChange={(e) => setNewContent(e.target.value)}
            aria-label="New memory preference"
          />
          <button type="submit" className={styles.addBtn} disabled={submitting || !newContent.trim()}>
            <Plus size={14} aria-hidden="true" />
            <span>Add</span>
          </button>
        </div>
      </form>

      <AnimatePresence initial={false}>
        {error && (
          <motion.div
            key="memory-error"
            className={styles.errorBanner}
            role="alert"
            variants={wsMotion.disclosure}
            initial="initial"
            animate="animate"
            exit="exit"
          >
            {error}
          </motion.div>
        )}
      </AnimatePresence>

      <div className={styles.list}>
        {items.length === 0 ? (
          <div className={styles.empty}>
            {loading
              ? 'Reading memory…'
              : 'Nothing learned yet. Mention a preference or project naturally and it will appear here.'}
          </div>
        ) : (
          <AnimatePresence initial={false} mode="popLayout">
            {items.map((item) => (
              <MemoryItemCard key={item.id} wsMotion={wsMotion}>
                <div className={styles.itemTop}>
                  <div className={styles.metaLine}>
                    <span className={styles.predicate}>{item.predicate.replace(/[_:]/g, ' ')}</span>
                    <span aria-hidden="true">·</span>
                    <span>{item.tier.replace('_', '-')}</span>
                    <span aria-hidden="true">·</span>
                    <span title={item.updatedAt}>
                      {memoryAge(item.updatedAt)}
                    </span>
                    {isStaleMemory(item.updatedAt) && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className={styles.conflictText}>stale</span>
                      </>
                    )}
                    {item.disputed && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className={styles.conflictText}>conflict</span>
                      </>
                    )}
                  </div>
                  <div className={styles.itemActions}>
                    <button
                      type="button"
                      className={styles.actionBtn}
                      onClick={() => void handleConfirm(item.id)}
                      title="Confirm still true"
                      aria-label={`Confirm memory: ${item.text}`}
                    >
                      <Check size={13} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className={styles.actionBtn}
                      onClick={() => void handlePin(item.id)}
                      title="Pin as long-term"
                      aria-label={`Pin memory: ${item.text}`}
                    >
                      <Pin size={13} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className={`${styles.actionBtn} ${styles.deleteBtn}`}
                      onClick={() => void handleDelete(item.id)}
                      title="Delete memory"
                      aria-label={`Delete memory: ${item.text}`}
                    >
                      <Trash2 size={13} aria-hidden="true" />
                    </button>
                  </div>
                </div>
                <div className={styles.itemContent}>{item.text}</div>
              </MemoryItemCard>
            ))}
          </AnimatePresence>
        )}
      </div>
    </div>
  );
}
