/**
 * CanvasPanel
 * 
 * Side panel that renders detected artifacts (code, HTML, SVG,
 * markdown, mermaid, LaTeX) with version navigation and
 * copy/preview capabilities.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  X, Copy, Check, Code2, FileText, Image,
  Layers, Eye, PenLine, Terminal, Download,
  Monitor, Tablet, Smartphone, RotateCw, FileArchive,
  Maximize2, Minimize2, MoreHorizontal,
} from 'lucide-react';
import { useAppStore } from '../../store';
import type { Artifact, ArtifactType } from '../../types/artifacts';
import { SandboxOutputView } from '../sandbox/SandboxOutputView';
import { MessageContent } from '../chat/MessageContent';
import { artifactDisplayName, artifactImageUrl, downloadArtifact } from '../../lib/artifact-delivery';
import { formatFileSize } from '../../lib/artifact-file';
import { isPreviewableArtifact } from '../../lib/artifact-sync';
import { withPreviewPolicy } from '../../lib/artifact-preview';
import { useMediaQuery } from '../../hooks/use-media-query';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuItemIndicator,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu';
import styles from './CanvasPanel.module.css';

/** Stable empty array — never inline `[]` inside a store selector. */
const EMPTY_EXECUTIONS: never[] = [];

const COMPACT_HEADER_WIDTH = 640;

const TYPE_ICONS: Record<ArtifactType, typeof Code2> = {
  code: Code2,
  markdown: FileText,
  svg: Image,
  html: FileText,
  table: Layers,
  mermaid: PenLine,
  latex: FileText,
  react: Code2,
  image: Image,
  pdf: FileText,
  archive: FileArchive,
};

const TYPE_LABELS: Record<ArtifactType, string> = {
  code: 'Code',
  markdown: 'Markdown',
  svg: 'SVG',
  html: 'HTML',
  table: 'Table',
  mermaid: 'Mermaid',
  latex: 'LaTeX',
  react: 'React',
  image: 'Image',
  pdf: 'PDF',
  archive: 'Archive',
};

export function CanvasPanel(): JSX.Element | null {
  const canvasOpen = useAppStore((s) => s.canvasOpen);
  const setCanvasOpen = useAppStore((s) => s.setCanvasOpen);
  const artifacts = useAppStore((s) => s.artifacts);
  const activeArtifactId = useAppStore((s) => s.activeArtifactId);
  const setActiveArtifact = useAppStore((s) => s.setActiveArtifact);
  const activeConversationId = useAppStore((s) => s.activeConversationId);
  const sandboxExecutions = useAppStore((s) =>
    activeConversationId ? s.executions.get(activeConversationId) : undefined,
  ) ?? EMPTY_EXECUTIONS;

  const panelRef = useRef<HTMLDivElement>(null);
  const isNarrowViewport = useMediaQuery('(max-width: 768px)');
  const [panelWidth, setPanelWidth] = useState(0);
  const [copied, setCopied] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [previewMode, setPreviewMode] = useState(false);
  const [view, setView] = useState<'artifacts' | 'sandbox'>('artifacts');
  const [deviceViewport, setDeviceViewport] = useState<'desktop' | 'tablet' | 'mobile'>('desktop');
  const [refreshKey, setRefreshKey] = useState(0);
  const [fullscreen, setFullscreen] = useState(false);

  useEffect(() => {
    // Opening a deliverable shows the deliverable. A website artifact opened in
    // a source view is exactly the "look at the filesystem" experience this
    // panel exists to avoid; the code toggle is still one click away.
    const artifact = activeArtifactId ? useAppStore.getState().artifacts.get(activeArtifactId) : null;
    setPreviewMode(Boolean(artifact && isPreviewableArtifact(artifact.type)));
  }, [activeArtifactId]);

  useEffect(() => {
    const el = panelRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width ?? 0;
      if (width > 0) setPanelWidth(width);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [canvasOpen]);

  useEffect(() => {
    if (!reloading) return;
    const timer = window.setTimeout(() => setReloading(false), 260);
    return () => window.clearTimeout(timer);
  }, [reloading]);

  useEffect(() => {
    if (!fullscreen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setFullscreen(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [fullscreen]);

  const handleReload = useCallback(() => {
    setRefreshKey((k) => k + 1);
    setReloading(true);
  }, []);

  if (!canvasOpen) return null;

  const activeArtifact = activeArtifactId ? artifacts.get(activeArtifactId) : null;
  const allArtifacts: Artifact[] = Array.from(artifacts.values() as Iterable<Artifact>)
    .filter((artifact) => !activeConversationId || artifact.conversationId === activeConversationId)
    .sort((a, b) => a.createdAt - b.createdAt);
  const showSandboxTab = sandboxExecutions.length > 0;
  const effectiveView = showSandboxTab ? view : 'artifacts';

  const activeContent = activeArtifact
    ? activeArtifact.versions[activeArtifact.activeVersionIndex]?.content ?? ''
    : '';

  const handleCopy = async () => {
    if (!activeContent) return;
    try {
      await navigator.clipboard.writeText(activeContent);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch { /* noop */ }
  };

  const handleClose = () => setCanvasOpen(false);

  const handleDownload = () => {
    if (!activeArtifact) return;
    downloadArtifact(activeArtifact);
  };

  // Open a sandbox VFS file (by path) as an artifact in the Canvas.
  const handleOpenSandboxFile = (path: string) => {
    if (!activeConversationId) return;
    for (const a of artifacts.values() as Iterable<Artifact>) {
      if (a.source === 'sandbox' && a.conversationId === activeConversationId && a.sandboxPath === path) {
        setActiveArtifact(a.id);
        setView('artifacts');
        return;
      }
    }
  };

  const canPreview = Boolean(activeArtifact && isPreviewableArtifact(activeArtifact.type));
  const isCompactHeader = !fullscreen && (
    panelWidth > 0 ? panelWidth < COMPACT_HEADER_WIDTH : true
  ) || isNarrowViewport && !fullscreen;
  const showOverflowMenu = isCompactHeader && Boolean(activeArtifact);

  const subtitleParts = activeArtifact
    ? [
        TYPE_LABELS[activeArtifact.type],
        formatFileSize(activeArtifact.size),
        activeArtifact.versions.length > 1 ? `v${activeArtifact.activeVersionIndex + 1}` : null,
        activeArtifact.incomplete ? 'incomplete' : null,
      ].filter(Boolean)
    : [];

  return (
    <div
      ref={panelRef}
      className={styles.panel}
      data-fullscreen={fullscreen ? 'true' : undefined}
      data-compact-header={isCompactHeader ? 'true' : undefined}
    >
      <header className={styles.header}>
        <div className={styles.identity}>
          {activeArtifact ? (
            <>
              <TypeIcon type={activeArtifact.type} />
              <div className={styles.titleGroup}>
                <div className={styles.title} title={activeArtifact.title}>
                  {activeArtifact.title}
                </div>
                <div className={styles.subtitle}>{subtitleParts.join(' · ')}</div>
              </div>
            </>
          ) : (
            <div className={styles.titleGroup}>
              <div className={styles.title}>Canvas</div>
              <div className={styles.subtitle}>Artifacts</div>
            </div>
          )}
        </div>

        <div className={styles.headerActions}>
          {showSandboxTab && (
            <button
              className={`${styles.headerBtn} t-tap`}
              onClick={() => setView(effectiveView === 'sandbox' ? 'artifacts' : 'sandbox')}
              aria-label="Toggle sandbox view"
              aria-pressed={effectiveView === 'sandbox'}
              data-active={effectiveView === 'sandbox' ? 'true' : undefined}
              type="button"
              title={`${sandboxExecutions.length} execution${sandboxExecutions.length === 1 ? '' : 's'}`}
            >
              <Terminal size={14} aria-hidden="true" />
            </button>
          )}

          {canPreview && effectiveView === 'artifacts' && (
            <div className={styles.modeSwitch} role="group" aria-label="View mode">
              <button
                type="button"
                className={styles.modeBtn}
                data-active={previewMode ? 'true' : undefined}
                onClick={() => setPreviewMode(true)}
                aria-label="Preview rendered UI"
                aria-pressed={previewMode}
                title="Preview rendered UI"
              >
                <Eye size={13} aria-hidden="true" />
                {!isCompactHeader && <span>Preview</span>}
              </button>
              <button
                type="button"
                className={styles.modeBtn}
                data-active={!previewMode ? 'true' : undefined}
                onClick={() => setPreviewMode(false)}
                aria-label="Show source code"
                aria-pressed={!previewMode}
                title="Show source code"
              >
                <Code2 size={13} aria-hidden="true" />
                {!isCompactHeader && <span>Code</span>}
              </button>
            </div>
          )}

          {!isCompactHeader && canPreview && effectiveView === 'artifacts' && previewMode && (
            <>
              <span className={styles.headerDivider} aria-hidden="true" />
              <div className={styles.deviceGroup} role="group" aria-label="Preview viewport">
                <button
                  type="button"
                  className={styles.deviceBtn}
                  data-active={deviceViewport === 'desktop' ? 'true' : undefined}
                  onClick={() => setDeviceViewport('desktop')}
                  aria-label="Desktop viewport"
                  aria-pressed={deviceViewport === 'desktop'}
                  title="Desktop viewport (100%)"
                >
                  <Monitor size={13} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className={styles.deviceBtn}
                  data-active={deviceViewport === 'tablet' ? 'true' : undefined}
                  onClick={() => setDeviceViewport('tablet')}
                  aria-label="Tablet viewport"
                  aria-pressed={deviceViewport === 'tablet'}
                  title="Tablet viewport (768px)"
                >
                  <Tablet size={13} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className={styles.deviceBtn}
                  data-active={deviceViewport === 'mobile' ? 'true' : undefined}
                  onClick={() => setDeviceViewport('mobile')}
                  aria-label="Mobile viewport"
                  aria-pressed={deviceViewport === 'mobile'}
                  title="Mobile viewport (375px)"
                >
                  <Smartphone size={13} aria-hidden="true" />
                </button>
              </div>
              <button
                type="button"
                className={`${styles.headerBtn} t-tap`}
                onClick={handleReload}
                aria-label="Reload preview"
                title="Reload preview"
              >
                <RotateCw
                  size={13}
                  className={styles.reloadIcon}
                  data-spinning={reloading ? 'true' : undefined}
                  aria-hidden="true"
                />
              </button>
            </>
          )}

          {!isCompactHeader && effectiveView === 'artifacts' && activeArtifact && (
            <>
              <span className={styles.headerDivider} aria-hidden="true" />
              <button
                className={`${styles.headerBtn} t-tap`}
                onClick={handleDownload}
                aria-label="Download"
                type="button"
                title="Download file"
              >
                <Download size={14} aria-hidden="true" />
              </button>
            </>
          )}

          {effectiveView === 'artifacts' && activeArtifact && (
            <button
              className={`${styles.headerBtn} t-tap`}
              onClick={handleCopy}
              aria-label={copied ? 'Copied' : 'Copy'}
              type="button"
              title={copied ? 'Copied' : 'Copy code'}
            >
              <span className="t-swap" aria-hidden="true">
                <span data-on={!copied ? 'true' : undefined}>
                  <Copy size={14} />
                </span>
                <span data-on={copied ? 'true' : undefined}>
                  <Check size={14} className={`${styles.copiedIcon} t-draw`} />
                </span>
              </span>
            </button>
          )}

          {showOverflowMenu ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  className={`${styles.headerBtn} t-tap`}
                  aria-label="More preview actions"
                  title="More actions"
                >
                  <MoreHorizontal size={15} aria-hidden="true" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="end"
                sideOffset={6}
                collisionPadding={8}
                className={styles.overflowMenu}
              >
                {canPreview && effectiveView === 'artifacts' && previewMode && (
                  <>
                    <DropdownMenuItem onSelect={handleReload} className={styles.menuItem}>
                      <RotateCw size={14} className={styles.menuIcon} aria-hidden="true" />
                      <span className={styles.menuText}>Reload preview</span>
                    </DropdownMenuItem>
                    <DropdownMenuSeparator className={styles.menuSeparator} />
                    <DropdownMenuLabel className={styles.menuLabel}>Preview size</DropdownMenuLabel>
                    <DropdownMenuRadioGroup
                      value={deviceViewport}
                      onValueChange={(value) => setDeviceViewport(value as 'desktop' | 'tablet' | 'mobile')}
                    >
                      <DropdownMenuRadioItem value="desktop" hideIndicator className={styles.menuRadioItem}>
                        <Monitor size={14} className={styles.menuIcon} aria-hidden="true" />
                        <span className={styles.menuText}>Desktop</span>
                        <span className={styles.menuMeta}>
                          <span className={styles.menuHint}>100%</span>
                          <span className={styles.menuCheckSlot} aria-hidden="true">
                            <DropdownMenuItemIndicator>
                              <Check size={11} strokeWidth={2.5} />
                            </DropdownMenuItemIndicator>
                          </span>
                        </span>
                      </DropdownMenuRadioItem>
                      <DropdownMenuRadioItem value="tablet" hideIndicator className={styles.menuRadioItem}>
                        <Tablet size={14} className={styles.menuIcon} aria-hidden="true" />
                        <span className={styles.menuText}>Tablet</span>
                        <span className={styles.menuMeta}>
                          <span className={styles.menuHint}>768px</span>
                          <span className={styles.menuCheckSlot} aria-hidden="true">
                            <DropdownMenuItemIndicator>
                              <Check size={11} strokeWidth={2.5} />
                            </DropdownMenuItemIndicator>
                          </span>
                        </span>
                      </DropdownMenuRadioItem>
                      <DropdownMenuRadioItem value="mobile" hideIndicator className={styles.menuRadioItem}>
                        <Smartphone size={14} className={styles.menuIcon} aria-hidden="true" />
                        <span className={styles.menuText}>Mobile</span>
                        <span className={styles.menuMeta}>
                          <span className={styles.menuHint}>375px</span>
                          <span className={styles.menuCheckSlot} aria-hidden="true">
                            <DropdownMenuItemIndicator>
                              <Check size={11} strokeWidth={2.5} />
                            </DropdownMenuItemIndicator>
                          </span>
                        </span>
                      </DropdownMenuRadioItem>
                    </DropdownMenuRadioGroup>
                    <DropdownMenuSeparator className={styles.menuSeparator} />
                  </>
                )}
                {effectiveView === 'artifacts' && activeArtifact && (
                  <DropdownMenuItem onSelect={handleDownload} className={styles.menuItem}>
                    <Download size={14} className={styles.menuIcon} aria-hidden="true" />
                    <span className={styles.menuText}>Download file</span>
                  </DropdownMenuItem>
                )}
                <DropdownMenuItem
                  onSelect={() => setFullscreen((value) => !value)}
                  className={styles.menuItem}
                >
                  {fullscreen
                    ? <Minimize2 size={14} className={styles.menuIcon} aria-hidden="true" />
                    : <Maximize2 size={14} className={styles.menuIcon} aria-hidden="true" />}
                  <span className={styles.menuText}>{fullscreen ? 'Exit full screen' : 'Full screen'}</span>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : (
            <button
              className={`${styles.headerBtn} t-tap`}
              onClick={() => setFullscreen((value) => !value)}
              aria-label={fullscreen ? 'Exit full screen' : 'Full screen preview'}
              aria-pressed={fullscreen}
              title={fullscreen ? 'Exit full screen' : 'Full screen'}
              type="button"
            >
              {fullscreen ? <Minimize2 size={14} aria-hidden="true" /> : <Maximize2 size={14} aria-hidden="true" />}
            </button>
          )}

          <button
            className={`${styles.headerBtn} t-tap`}
            onClick={handleClose}
            aria-label="Close canvas"
            title="Close canvas"
            type="button"
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>
      </header>

      {effectiveView === 'sandbox' && activeConversationId ? (
        <div className={styles.contentArea}>
          <SandboxOutputView conversationId={activeConversationId} onOpenFile={handleOpenSandboxFile} />
        </div>
      ) : (
        <>
          {/* Artifact list */}
          {allArtifacts.length > 1 && (
            <div className={styles.artifactList}>
              {allArtifacts.map((a) => (
                <button
                  key={a.id}
                  className={styles.artifactListItem}
                  data-active={a.id === activeArtifactId}
                  onClick={() => setActiveArtifact(a.id)}
                  type="button"
                >
                  <span className={styles.artifactDot} data-type={a.type} />
                  {a.title}
                </button>
              ))}
            </div>
          )}

          {/* Version bar */}
          {activeArtifact && activeArtifact.versions.length > 1 && (
            <VersionBar artifact={activeArtifact} />
          )}

          {/* Content */}
          <div className={styles.contentArea}>
            {!activeArtifact ? (
              <EmptyCanvas />
            ) : previewMode && canPreview ? (
              <div className={styles.viewportContainer} data-viewport={deviceViewport}>
                <PreviewRenderer key={refreshKey} content={activeContent} type={activeArtifact.type} />
              </div>
            ) : activeArtifact.type === 'image' ? (
              <ImageRenderer artifact={activeArtifact} />
            ) : activeArtifact.type === 'pdf' ? (
              <PdfRenderer artifact={activeArtifact} />
            ) : activeArtifact.type === 'archive' ? (
              <div className={styles.emptyState}>
                <FileArchive size={28} className={styles.emptyIcon} />
                <div className={styles.emptyTitle}>Archive</div>
                <div className={styles.emptyDesc}>
                  Archives cannot be previewed in place. Use download to get {artifactDisplayName(activeArtifact)}.
                </div>
              </div>
            ) : activeArtifact.type === 'code' || activeArtifact.type === 'latex' ? (
              <CodeRenderer content={activeContent} />
            ) : activeArtifact.type === 'markdown' ? (
              <MarkdownRenderer
                content={activeContent}
                conversationId={activeArtifact.conversationId}
                messageId={activeArtifact.id}
              />
            ) : activeArtifact.type === 'mermaid' ? (
              <MermaidRenderer content={activeContent} />
            ) : activeArtifact.type === 'svg' ? (
              <SVGRenderer content={activeContent} />
            ) : activeArtifact.type === 'react' ? (
              <ReactRenderer content={activeContent} />
            ) : activeArtifact.type === 'html' ? (
              <CodeRenderer content={activeContent} />
            ) : (
              <CodeRenderer content={activeContent} />
            )}
          </div>
        </>
      )}
    </div>
  );
}


function TypeIcon({ type }: { type: ArtifactType }) {
  const Icon = TYPE_ICONS[type] ?? Code2;
  return (
    <div className={styles.typeIcon}>
      <Icon size={14} />
    </div>
  );
}

function VersionBar({ artifact }: { artifact: Artifact }) {
  return (
    <div className={styles.versionBar}>
      {artifact.versions.map((v, i) => (
        <button
          key={v.id}
          className={styles.versionChip}
          data-active={i === artifact.activeVersionIndex}
          onClick={() => {
            // Update active version index in-place via store
            useAppStore.setState((state) => {
              const a = state.artifacts.get(artifact.id);
              if (a) a.activeVersionIndex = i;
            });
          }}
          type="button"
        >
          v{i + 1}
        </button>
      ))}
    </div>
  );
}

function CodeRenderer({ content }: { content: string }) {
  return (
    <div className={styles.codeView}>
      <pre className={styles.codeBlock}>{content}</pre>
    </div>
  );
}

function MarkdownRenderer({
  content,
  conversationId,
  messageId,
}: {
  content: string;
  conversationId: string;
  messageId: string;
}) {
  // Prose, headings and code are rendered exactly as they are in the chat, so a
  // markdown deliverable reads as a document instead of raw source.
  return (
    <div className={styles.markdownView}>
      <MessageContent
        text={content}
        messageId={messageId}
        conversationId={conversationId}
        isStreaming={false}
      />
    </div>
  );
}

function ImageRenderer({ artifact }: { artifact: Artifact }) {
  const src = artifactImageUrl(artifact);
  if (!src) return <UnavailableFile />;
  return (
    <div className={styles.imageView}>
      <img src={src} alt={artifactDisplayName(artifact)} className={styles.imagePreview} decoding="async" />
    </div>
  );
}

function PdfRenderer({ artifact }: { artifact: Artifact }) {
  const content = artifact.versions[artifact.activeVersionIndex]?.content;
  const [url, setUrl] = useState<string | null>(null);

  useEffect(() => {
    if (!content) return;
    const bytes = artifact.encoding === 'base64'
      ? Uint8Array.from(atob(content), (char) => char.charCodeAt(0))
      : new TextEncoder().encode(content);
    const blobUrl = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
    setUrl(blobUrl);
    return () => URL.revokeObjectURL(blobUrl);
  }, [content, artifact.encoding]);

  if (!url) return <UnavailableFile />;
  return (
    <iframe
      className={styles.previewFrame}
      src={url}
      title={`PDF preview: ${artifactDisplayName(artifact)}`}
    />
  );
}

function UnavailableFile() {
  return (
    <div className={styles.emptyState}>
      <FileText size={28} className={styles.emptyIcon} />
      <div className={styles.emptyTitle}>Preview unavailable</div>
      <div className={styles.emptyDesc}>
        This file could not be rendered. Use download to get the original.
      </div>
    </div>
  );
}

function MermaidRenderer({ content }: { content: string }) {
  return (
    <div className={styles.renderView}>
      <pre className={styles.renderContent}>{content}</pre>
    </div>
  );
}

/* Generated markup is untrusted. The iframe has no same-origin access and the
   injected policy forbids network access and remote script/style loads, so a
   preview cannot read the app's storage or phone home with it. */
function SVGRenderer({ content }: { content: string }) {
  // Security: fully sandboxed (no scripts) — SVG display needs no JS, and
  // LLM-generated markup may carry inline event handlers.
  const srcDoc = withPreviewPolicy(
    `<div style="margin:0;display:flex;justify-content:center;align-items:center;min-height:100vh;background:#fff">${content}</div>`,
  );
  return (
    <iframe
      className={styles.previewFrame}
      srcDoc={srcDoc}
      sandbox=""
      referrerPolicy="no-referrer"
      title="SVG preview"
    />
  );
}

function PreviewRenderer({ content, type }: { content: string; type: ArtifactType }) {
  const srcDoc = withPreviewPolicy(
    type === 'html' ? content : `<body>${content}</body>`,
    { enableStorageShim: true },
  );
  return (
    <iframe
      className={styles.previewFrame}
      srcDoc={srcDoc}
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      title="Artifact preview"
    />
  );
}

function ReactRenderer({ content }: { content: string }) {
  // Executing generated JSX in the app would require a bundler and a React
  // runtime inside the frame. Until that exists, the Canvas shows the exact
  // source and says so instead of pretending a preview rendered.
  return (
    <div className={styles.codeView}>
      <div className={styles.previewNotice}>
        React source — preview requires a component runtime.
      </div>
      <pre className={styles.codeBlock}>{content}</pre>
    </div>
  );
}

function EmptyCanvas() {
  return (
    <div className={styles.emptyState}>
      <Layers size={32} className={styles.emptyIcon} />
      <div className={styles.emptyTitle}>No artifacts yet</div>
      <div className={styles.emptyDesc}>
        Code blocks, HTML, SVG, and diagrams from assistant responses will appear here.
      </div>
    </div>
  );
}
