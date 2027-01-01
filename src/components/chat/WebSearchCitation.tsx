/**
 * WebSearchCitation
 * 
 * Renders web search results as rich citation cards with favicons,
 * expandable snippets, and smooth animations.
 */

import { useState } from 'react';
import { motion, AnimatePresence, useReducedMotion } from 'framer-motion';
import { ExternalLink, Globe, ChevronDown, Search } from 'lucide-react';
import { EASE_OUT, EASE_SILK } from '../../lib/motion';
import type { WebSearchResult } from '../../types/messages';
import { normalizeUrl } from '../../web/url-policy';
import styles from './WebSearchCitation.module.css';

interface WebSearchCitationProps {
  result: WebSearchResult;
  index: number;
}

export function WebSearchCitation({ result, index }: WebSearchCitationProps): JSX.Element {
  const [expanded, setExpanded] = useState(false);
  const reduced = useReducedMotion();

  const domain = (() => {
    try { return new URL(result.url).hostname.replace('www.', ''); }
    catch { return result.source; }
  })();

  const faviconUrl = (() => {
    try { return `https://www.google.com/s2/favicons?domain=${new URL(result.url).hostname}&sz=32`; }
    catch { return null; }
  })();

  const safeHref = normalizeUrl(result.url) ?? undefined;

  return (
    <motion.div
      className={styles.citation}
      initial={reduced ? { opacity: 0 } : { opacity: 0, y: 6, scale: 0.985 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      transition={
        reduced
          ? { duration: 0.1 }
          : { delay: Math.min(index, 6) * 0.035, duration: 0.18, ease: EASE_OUT }
      }
    >
      <a
        className={styles.citationLink}
        href={safeHref}
        target="_blank"
        rel="noopener noreferrer"
        aria-label={`Citation ${index + 1}: ${result.title}`}
      >
        <div className={styles.indexBadge} aria-hidden="true">{index + 1}</div>
        <div className={styles.body}>
          <div className={styles.titleRow}>
            <span className={styles.title}>{result.title || domain}</span>
            <ExternalLink size={12} className={styles.externalIcon} aria-hidden="true" />
          </div>
          <div className={styles.sourceRow}>
            {faviconUrl ? (
              <img
                src={faviconUrl}
                alt=""
                className={styles.favicon}
                width={12}
                height={12}
                loading="lazy"
                onError={(e) => { (e.target as HTMLImageElement).style.display = 'none'; }}
              />
            ) : (
              <Globe size={10} aria-hidden="true" />
            )}
            <span className={styles.domain}>{domain}</span>
            {result.fetchedAt && (
              <span className={styles.fetchedAt}>
                {new Date(result.fetchedAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}
              </span>
            )}
          </div>
        </div>
      </a>
      {result.snippet && (
        <button
          className={styles.expandBtn}
          onClick={() => setExpanded(!expanded)}
          type="button"
          aria-expanded={expanded}
          aria-label={expanded ? 'Collapse snippet' : 'Expand snippet'}
        >
          <motion.span
            animate={{ rotate: expanded ? 180 : 0 }}
            transition={reduced ? { duration: 0.001 } : { duration: expanded ? 0.18 : 0.12, ease: EASE_OUT }}
          >
            <ChevronDown size={12} />
          </motion.span>
        </button>
      )}
      <AnimatePresence initial={false}>
        {expanded && result.snippet && (
          <motion.p
            className={styles.snippet}
            initial={reduced ? { opacity: 0 } : { height: 0, opacity: 0 }}
            animate={reduced ? { opacity: 1, transition: { duration: 0.1 } } : { height: 'auto', opacity: 1, transition: { height: { duration: 0.2, ease: EASE_SILK }, opacity: { duration: 0.16, ease: EASE_OUT } } }}
            exit={reduced ? { opacity: 0, transition: { duration: 0.08 } } : { height: 0, opacity: 0, transition: { height: { duration: 0.14, ease: EASE_OUT }, opacity: { duration: 0.09, ease: EASE_OUT } } }}
          >
            {result.snippet}
          </motion.p>
        )}
      </AnimatePresence>
    </motion.div>
  );
}

/** Renders a list of citations grouped together */
interface WebSearchCitationsProps {
  results: WebSearchResult[];
}

export function WebSearchCitations({ results }: WebSearchCitationsProps): JSX.Element | null {
  const [collapsed, setCollapsed] = useState(false);
  const reduced = useReducedMotion();

  if (results.length === 0) return null;

  return (
    <motion.div
      className={styles.citationList}
      role="list"
      aria-label="Search citations"
      initial={reduced ? { opacity: 0 } : { opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={reduced ? { duration: 0.1 } : { duration: 0.2, ease: EASE_OUT }}
    >
      <button
        className={styles.citationHeader}
        onClick={() => setCollapsed(!collapsed)}
        aria-expanded={!collapsed}
        type="button"
      >
        <span className={styles.citationHeaderIcon}>
          <Search size={11} aria-hidden="true" />
        </span>
        <span>Sources ({results.length})</span>
        <motion.span
          className={styles.collapseIcon}
          animate={{ rotate: collapsed ? -90 : 0 }}
          transition={reduced ? { duration: 0.001 } : { duration: collapsed ? 0.12 : 0.18, ease: EASE_OUT }}
        >
          <ChevronDown size={12} />
        </motion.span>
      </button>
      <AnimatePresence initial={false}>
        {!collapsed && (
          <motion.div
            className={styles.citationItems}
            initial={reduced ? { opacity: 0 } : { height: 0, opacity: 0 }}
            animate={reduced ? { opacity: 1, transition: { duration: 0.1 } } : { height: 'auto', opacity: 1, transition: { height: { duration: 0.22, ease: EASE_SILK }, opacity: { duration: 0.16, ease: EASE_OUT } } }}
            exit={reduced ? { opacity: 0, transition: { duration: 0.08 } } : { height: 0, opacity: 0, transition: { height: { duration: 0.14, ease: EASE_OUT }, opacity: { duration: 0.09, ease: EASE_OUT } } }}
          >
            {results.map((result, i) => (
              <WebSearchCitation key={result.url + i} result={result} index={i} />
            ))}
          </motion.div>
        )}
      </AnimatePresence>
    </motion.div>
  );
}
