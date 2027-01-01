import { useState, useEffect, useMemo } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { X, Copy, Check, Download, Search, FileCode, Layers, ChevronLeft, ChevronRight } from 'lucide-react';
import { useAppStore } from '../../store';
import { browserSpillStore } from '../../db/tool-spills-repo';
import { downloadFile } from '../../engine/export-engine';
import { backdropTransition, modalMotion } from '../../lib/motion';
import styles from './SpillModal.module.css';

const PAGE_SIZE = 4000;

export function SpillModal(): JSX.Element | null {
  const target = useAppStore((s) => s.spillModalTarget);
  const setTarget = useAppStore((s) => s.setSpillModalTarget);

  const [fullText, setFullText] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [page, setPage] = useState(0);
  const [viewMode, setViewMode] = useState<'full' | 'paged'>('full');
  const [searchQuery, setSearchQuery] = useState('');
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!target) {
      setFullText(null);
      setPage(0);
      setSearchQuery('');
      return;
    }

    let active = true;
    setLoading(true);

    void browserSpillStore.get(target.id).then((text) => {
      if (active) {
        setFullText(text || '[Spill content not found or already purged from local storage]');
        setLoading(false);
      }
    }).catch(() => {
      if (active) {
        setFullText('[Failed to load spilled output from storage]');
        setLoading(false);
      }
    });

    return () => { active = false; };
  }, [target]);

  // Keyboard escape
  useEffect(() => {
    if (!target) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setTarget(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [target, setTarget]);

  const totalPages = useMemo(() => {
    if (!fullText) return 1;
    return Math.max(1, Math.ceil(fullText.length / PAGE_SIZE));
  }, [fullText]);

  const displayedContent = useMemo(() => {
    if (!fullText) return '';
    let content = fullText;
    if (viewMode === 'paged') {
      const start = page * PAGE_SIZE;
      content = fullText.slice(start, start + PAGE_SIZE);
    }
    return content;
  }, [fullText, viewMode, page]);

  const handleCopy = async () => {
    if (!fullText) return;
    try {
      await navigator.clipboard.writeText(fullText);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch { /* noop */ }
  };

  const handleDownload = () => {
    if (!fullText || !target) return;
    downloadFile(fullText, `spill-${target.id.slice(0, 8)}.txt`, 'text/plain');
  };

  return (
    <AnimatePresence>
      {target && (
        <motion.div
          className={styles.overlay}
          onClick={() => setTarget(null)}
          role="dialog"
          aria-modal="true"
          initial={backdropTransition.initial}
          animate={backdropTransition.animate}
          exit={backdropTransition.exit}
        >
          <motion.div
            className={styles.modal}
            onClick={(e) => e.stopPropagation()}
            initial={modalMotion.initial}
            animate={modalMotion.animate}
            exit={modalMotion.exit}
          >
          {/* Header */}
          <div className={styles.header}>
            <div className={styles.headerLeft}>
              <div className={styles.iconBadge}>
                <FileCode size={18} />
              </div>
              <div className={styles.titleBlock}>
                <div className={styles.title}>
                  <span>Spilled Output</span>
                  {target.toolName && <span className={styles.badge}>{target.toolName}</span>}
                </div>
                <div className={styles.meta}>
                  ID: {target.id.slice(0, 16)}… · {target.chars.toLocaleString()} characters ({((fullText?.length || target.chars) / 1024).toFixed(1)} KB)
                </div>
              </div>
            </div>

            <div className={styles.headerActions}>
              <button
                type="button"
                className={styles.btn}
                onClick={() => setViewMode(viewMode === 'full' ? 'paged' : 'full')}
                title="Switch between Full View and Paged (4,000 char chunks)"
              >
                <Layers size={13} />
                <span>{viewMode === 'full' ? 'Paged View' : 'Full View'}</span>
              </button>
              <button
                type="button"
                className={`${styles.btn} t-tap`}
                onClick={handleCopy}
                title="Copy all un-clamped characters"
              >
                <span className="t-swap" aria-hidden="true">
                  <span data-on={!copied}><Copy size={13} /></span>
                  <span data-on={copied}><Check size={13} className="t-draw" /></span>
                </span>
                <span className="t-swap t-swap-label">
                  <span data-on={!copied}>Copy</span>
                  <span data-on={copied}>Copied</span>
                </span>
              </button>
              <button
                type="button"
                className={styles.btn}
                onClick={handleDownload}
                title="Download full content as text file"
              >
                <Download size={13} />
                <span>Save</span>
              </button>
              <button
                type="button"
                className={styles.closeBtn}
                onClick={() => setTarget(null)}
                aria-label="Close spill modal"
              >
                <X size={16} />
              </button>
            </div>
          </div>

          {/* Toolbar */}
          <div className={styles.toolbar}>
            <div className={styles.searchWrap}>
              <Search size={14} className="text-muted-foreground" />
              <input
                type="text"
                className={styles.searchInput}
                placeholder="Find in content..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
              />
            </div>

            <div className={styles.toolbarRight}>
              {viewMode === 'paged' && (
                <div className={styles.pagination}>
                  <button
                    type="button"
                    className={styles.pageBtn}
                    disabled={page === 0}
                    onClick={() => setPage((p) => Math.max(0, p - 1))}
                  >
                    <ChevronLeft size={12} />
                  </button>
                  <span>
                    Page {page + 1} of {totalPages}
                  </span>
                  <button
                    type="button"
                    className={styles.pageBtn}
                    disabled={page >= totalPages - 1}
                    onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))}
                  >
                    <ChevronRight size={12} />
                  </button>
                </div>
              )}
            </div>
          </div>

          {/* Content */}
          <div className={styles.content}>
            {loading ? (
              <div className={styles.empty}>Loading spilled content from storage…</div>
            ) : (
              displayedContent
            )}
          </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
