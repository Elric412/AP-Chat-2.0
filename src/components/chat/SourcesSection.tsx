/**
 * InlineCitationChip & SourcesSection
 *
 * Unobtrusive inline citations with expandable real-metadata inspection and a
 * compact Sources section for research-heavy / cited assistant replies.
 * Never invents missing metadata (dates, excerpts, claims).
 */

import { useState } from 'react';
import {
  BookOpen,
  ChevronDown,
  ExternalLink,
  FileText,
  FolderGit2,
  Globe,
  Newspaper,
} from 'lucide-react';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover';
import {
  formatSourceDate,
  sourceTypeLabel,
  type SourceType,
  type StructuredSource,
} from '../../lib/citations';
import styles from './SourcesSection.module.css';

function SourceTypeIcon({ type, size = 11 }: { type: SourceType; size?: number }): JSX.Element {
  switch (type) {
    case 'paper':
      return <BookOpen size={size} className={styles.inlineChipIcon} aria-hidden="true" />;
    case 'news':
      return <Newspaper size={size} className={styles.inlineChipIcon} aria-hidden="true" />;
    case 'repository':
      return <FolderGit2 size={size} className={styles.inlineChipIcon} aria-hidden="true" />;
    case 'documentation':
    case 'document':
      return <FileText size={size} className={styles.inlineChipIcon} aria-hidden="true" />;
    default:
      return <Globe size={size} className={styles.inlineChipIcon} aria-hidden="true" />;
  }
}

function faviconForDomain(domain: string | null): string | null {
  if (!domain) return null;
  return `https://www.google.com/s2/favicons?domain=${encodeURIComponent(domain)}&sz=32`;
}

export function InlineCitationChip({
  source,
  label,
  numeric = false,
}: {
  source: StructuredSource;
  label: string;
  numeric?: boolean;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const dateLabel = formatSourceDate(source.publishedAt, source.fetchedAt);
  const favicon = faviconForDomain(source.domain);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className={styles.inlineChip}
          data-numeric={numeric ? 'true' : undefined}
          aria-label={`Citation: ${source.title} (${source.publisher})`}
          aria-expanded={open}
        >
          {!numeric && <SourceTypeIcon type={source.sourceType} size={10} />}
          <span className={styles.inlineChipLabel}>{label}</span>
        </button>
      </PopoverTrigger>
      <PopoverContent
        side="top"
        align="center"
        sideOffset={6}
        collisionPadding={12}
        unstyled
        className={styles.popover}
      >
        <div className={styles.popoverMeta}>
          {favicon ? (
            <img
              src={favicon}
              alt=""
              className={styles.popoverFavicon}
              width={13}
              height={13}
              loading="lazy"
              referrerPolicy="no-referrer"
              onError={(e) => { (e.currentTarget as HTMLImageElement).style.display = 'none'; }}
            />
          ) : (
            <SourceTypeIcon type={source.sourceType} size={12} />
          )}
          <span className={styles.popoverPublisher}>{source.publisher}</span>
          <span className={styles.popoverDot} aria-hidden="true">·</span>
          <span>{sourceTypeLabel(source.sourceType)}</span>
          {dateLabel && (
            <>
              <span className={styles.popoverDot} aria-hidden="true">·</span>
              <span>{dateLabel}</span>
            </>
          )}
        </div>

        <p className={styles.popoverTitle}>{source.title}</p>

        {source.excerpt && (
          <blockquote className={styles.popoverExcerpt}>{source.excerpt}</blockquote>
        )}

        {source.claimSupported && (
          <p className={styles.popoverClaim}>
            <span className={styles.popoverClaimLabel}>
              {source.claimStatus ? `Claim (${source.claimStatus}):` : 'Supports:'}
            </span>
            {source.claimSupported}
          </p>
        )}

        {source.url && (
          <div className={styles.popoverFooter}>
            <span className={styles.popoverUrl} title={source.url}>
              {source.url.replace(/^https?:\/\//, '')}
            </span>
            <a
              href={source.url}
              target="_blank"
              rel="noopener noreferrer nofollow"
              className={styles.popoverOpenLink}
              onClick={() => setOpen(false)}
            >
              <span>Open</span>
              <ExternalLink size={11} aria-hidden="true" />
            </a>
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}

function SourceRow({ source }: { source: StructuredSource }): JSX.Element {
  const [showExcerpt, setShowExcerpt] = useState(false);
  const dateLabel = formatSourceDate(source.publishedAt, source.fetchedAt);
  const favicon = faviconForDomain(source.domain);
  const hasDetail = Boolean(source.excerpt || source.claimSupported);

  const innerContent = (
    <>
      <span className={styles.sourceIndex} aria-hidden="true">{source.index}</span>
      <span className={styles.sourceTitle}>{source.title}</span>
      {source.url && <ExternalLink size={11} className={styles.sourceExternal} aria-hidden="true" />}
    </>
  );

  return (
    <li className={styles.sourceItem}>
      <div className={styles.sourceHead}>
        {source.url ? (
          <a
            href={source.url}
            target="_blank"
            rel="noopener noreferrer nofollow"
            className={styles.sourceLink}
            aria-label={`Source ${source.index}: ${source.title}`}
          >
            {innerContent}
          </a>
        ) : (
          <div className={styles.sourceLink}>{innerContent}</div>
        )}
      </div>

      <div className={styles.sourceMetaRow}>
        {favicon ? (
          <img
            src={favicon}
            alt=""
            className={styles.sourceFavicon}
            width={11}
            height={11}
            loading="lazy"
            referrerPolicy="no-referrer"
            onError={(e) => { (e.currentTarget as HTMLImageElement).style.display = 'none'; }}
          />
        ) : (
          <SourceTypeIcon type={source.sourceType} size={10} />
        )}
        <span>{source.publisher}</span>
        <span className={styles.popoverDot} aria-hidden="true">·</span>
        <span>{sourceTypeLabel(source.sourceType)}</span>
        {dateLabel && (
          <>
            <span className={styles.popoverDot} aria-hidden="true">·</span>
            <span>{dateLabel}</span>
          </>
        )}
      </div>

      {hasDetail && (
        <>
          <button
            type="button"
            className={styles.sourceSnippetBtn}
            aria-expanded={showExcerpt}
            onClick={() => setShowExcerpt((prev) => !prev)}
          >
            {showExcerpt ? 'Hide excerpt' : 'Show excerpt'}
          </button>
          {showExcerpt && (
            <div className={styles.sourceDetails}>
              {source.excerpt && (
                <p className={styles.sourceSnippet}>{source.excerpt}</p>
              )}
              {source.claimSupported && (
                <p className={styles.sourceClaim}>
                  <span className={styles.sourceClaimLabel}>
                    {source.claimStatus ? `Claim (${source.claimStatus}): ` : 'Supports: '}
                  </span>
                  {source.claimSupported}
                </p>
              )}
            </div>
          )}
        </>
      )}
    </li>
  );
}

export function SourcesSection({
  sources,
  defaultOpen = false,
}: {
  sources: readonly StructuredSource[];
  defaultOpen?: boolean;
}): JSX.Element | null {
  const [open, setOpen] = useState(defaultOpen);
  if (sources.length === 0) return null;

  const uniqueTypes = Array.from(new Set(sources.map((s) => sourceTypeLabel(s.sourceType))));
  const typesHint = uniqueTypes.length > 0 && uniqueTypes.length <= 3
    ? uniqueTypes.join(', ')
    : null;

  return (
    <section className={styles.sourcesRoot} aria-label="Sources">
      <button
        type="button"
        className={styles.sourcesToggle}
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
      >
        <BookOpen size={13} aria-hidden="true" />
        <span>Sources</span>
        <span className={styles.sourcesCount}>{sources.length}</span>
        {typesHint && <span className={styles.sourcesTypes}>· {typesHint}</span>}
        <ChevronDown
          size={13}
          aria-hidden="true"
          className={styles.sourcesChevron}
          data-open={open ? 'true' : undefined}
        />
      </button>

      <div className={styles.sourcesDisclosure} data-open={open ? 'true' : undefined}>
        <div className={styles.sourcesDisclosureInner}>
          {open && (
            <ol className={styles.sourceList}>
              {sources.map((source) => (
                <SourceRow key={source.id} source={source} />
              ))}
            </ol>
          )}
        </div>
      </div>
    </section>
  );
}
