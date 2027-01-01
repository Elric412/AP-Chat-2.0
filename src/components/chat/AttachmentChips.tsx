/**
 * AttachmentChips
 * 
 * Displays inline attachment indicators in user message bubbles.
 * Shows thumbnail previews for images and type badges for other files.
 */

import { useEffect, useState } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import { Image, FileText, Music, Film, File, X } from 'lucide-react';
import type { ContentPart } from '../../types/messages';
import { backdropTransition, modalMotion } from '../../lib/motion';
import styles from './AttachmentChips.module.css';

interface AttachmentChipsProps {
  attachmentIds: string[];
  content: ContentPart[];
}

const ICON_MAP = {
  image: Image,
  audio: Music,
  video: Film,
  file: File,
  document: FileText,
} as const;

export function AttachmentChips({ attachmentIds, content }: AttachmentChipsProps): JSX.Element | null {
  const [lightboxPart, setLightboxPart] = useState<ContentPart | null>(null);
  const reduced = useReducedMotion();

  useEffect(() => {
    if (!lightboxPart) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setLightboxPart(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [lightboxPart]);

  if (attachmentIds.length === 0) return null;

  // Extract non-text content parts for display
  const mediaParts = content.filter((p) => p.type !== 'text' && p.type !== 'citation');

  if (mediaParts.length === 0) {
    // Fallback: show count badge
    return (
      <div className={styles.strip}>
        <span className={styles.chip}>
          <File size={12} />
          {attachmentIds.length} file{attachmentIds.length > 1 ? 's' : ''} attached
        </span>
      </div>
    );
  }

  return (
    <>
      <div className={styles.strip}>
        {mediaParts.map((part, i) => {
          const type = part.type as keyof typeof ICON_MAP;
          const Icon = ICON_MAP[type] ?? File;
          const label =
            part.type === 'image' ? (part as { altText?: string }).altText ?? 'Image preview' :
            part.type === 'file' ? (part as { fileName: string }).fileName :
            part.type === 'audio' ? 'Audio clip' :
            part.type === 'video' ? 'Video recording' : 'Attached file';

          return (
            <button
              key={`${type}-${i}`}
              className={styles.chip}
              data-type={type}
              onClick={() => setLightboxPart(part)}
              type="button"
              title={`View ${label}`}
            >
              <Icon size={12} />
              <span className={styles.chipLabel}>{label}</span>
            </button>
          );
        })}
      </div>

      <AnimatePresence>
        {lightboxPart && (
          <motion.div
            key="attachment-lightbox"
            className={styles.modalOverlay}
            onClick={() => setLightboxPart(null)}
            role="dialog"
            aria-modal="true"
            aria-label="Attachment preview"
            {...backdropTransition}
          >
            <motion.div
              className={styles.modalCard}
              onClick={(e) => e.stopPropagation()}
              initial={reduced ? { opacity: 0 } : modalMotion.initial}
              animate={modalMotion.animate}
              exit={reduced ? { opacity: 0, transition: { duration: 0.13 } } : modalMotion.exit}
            >
              <div className={styles.modalHeader}>
                <span className={styles.modalTitle}>
                  {lightboxPart.type === 'image' ? 'Image preview' :
                   lightboxPart.type === 'file' ? (lightboxPart as { fileName: string }).fileName :
                   'Attachment preview'}
                </span>
                <button
                  type="button"
                  className={styles.modalCloseBtn}
                  onClick={() => setLightboxPart(null)}
                  aria-label="Close preview"
                >
                  <X size={16} />
                </button>
              </div>
              <div className={styles.modalBody}>
                {lightboxPart.type === 'image' ? (
                  <div className={styles.imagePreviewWrapper}>
                    <img
                      src={(lightboxPart as { attachmentId: string }).attachmentId.startsWith('data:') ? (lightboxPart as { attachmentId: string }).attachmentId : undefined}
                      alt={(lightboxPart as { altText?: string }).altText ?? 'Attached preview'}
                      className={styles.fullPreviewImg}
                    />
                  </div>
                ) : (
                  <div className={styles.filePreviewWrapper}>
                    <FileText size={48} className={styles.largeFileIcon} />
                    <p className={styles.fileDetails}>
                      {lightboxPart.type === 'file' ? (lightboxPart as { fileName: string; mimeType: string }).fileName : 'Media attachment'}
                    </p>
                  </div>
                )}
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </>
  );
}
