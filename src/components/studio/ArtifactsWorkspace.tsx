import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import {
  ArrowRight,
  Check,
  Code2,
  Copy,
  Download,
  Eye,
  FileArchive,
  FileText,
  Image as ImageIcon,
  Layers,
  Monitor,
  PanelRight,
  PenLine,
  RotateCw,
  Search,
  Smartphone,
  Tablet,
  Trash2,
} from 'lucide-react';
import { useAppStore } from '../../store';
import type { Artifact, ArtifactType } from '../../types/artifacts';
import { MessageContent } from '../chat/MessageContent';
import { SegmentedTabs, type SegmentedTabItem } from '../workspace/SegmentedTabs';
import {
  artifactDisplayName,
  artifactFormatLabel,
  artifactImageUrl,
  downloadArtifact,
} from '../../lib/artifact-delivery';
import { formatFileSize } from '../../lib/artifact-file';
import { isPreviewableArtifact } from '../../lib/artifact-sync';
import { withPreviewPolicy } from '../../lib/artifact-preview';
import { getAnimSpeedProfile } from '../../lib/motion';
import { soundManager } from '../../lib/sound';
import styles from './ArtifactsWorkspace.module.css';

type ArtifactCategory = 'all' | 'web' | 'docs' | 'code' | 'media';

const TYPE_ICONS: Record<ArtifactType, typeof Code2> = {
  code: Code2,
  markdown: FileText,
  svg: ImageIcon,
  html: FileText,
  table: Layers,
  mermaid: PenLine,
  latex: FileText,
  react: Code2,
  image: ImageIcon,
  pdf: FileText,
  archive: FileArchive,
};

function categoryOf(type: ArtifactType): Exclude<ArtifactCategory, 'all'> {
  if (type === 'html' || type === 'svg') return 'web';
  if (type === 'markdown' || type === 'pdf' || type === 'table' || type === 'latex') return 'docs';
  if (type === 'image' || type === 'archive') return 'media';
  return 'code';
}

interface ArtifactsWorkspaceProps {
  projectName?: string | null;
}

export function ArtifactsWorkspace({ projectName }: ArtifactsWorkspaceProps): JSX.Element {
  const navigate = useNavigate();
  const artifacts = useAppStore((s) => s.artifacts);
  const conversations = useAppStore((s) => s.conversations);
  const activeArtifactId = useAppStore((s) => s.activeArtifactId);
  const setActiveArtifact = useAppStore((s) => s.setActiveArtifact);
  const setCanvasOpen = useAppStore((s) => s.setCanvasOpen);
  const removeArtifact = useAppStore((s) => s.removeArtifact);
  const animSpeed = useAppStore((s) => s.animSpeed);
  const reduced = useReducedMotion();
  const profile = getAnimSpeedProfile(animSpeed);
  const isInstant = Boolean(reduced) || animSpeed === 'instant';

  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<ArtifactCategory>('all');
  const [scope, setScope] = useState<'all' | 'project'>('all');
  const [previewMode, setPreviewMode] = useState(true);
  const [deviceViewport, setDeviceViewport] = useState<'desktop' | 'tablet' | 'mobile'>('desktop');
  const [refreshKey, setRefreshKey] = useState(0);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!projectName && scope === 'project') {
      setScope('all');
    }
  }, [projectName, scope]);

  const conversationTitleById = useMemo(() => {
    const map = new Map<string, string>();
    for (const c of conversations) map.set(c.id, c.title || 'Untitled conversation');
    return map;
  }, [conversations]);

  const allArtifacts = useMemo(
    () => Array.from(artifacts.values() as Iterable<Artifact>).sort((a, b) => b.updatedAt - a.updatedAt),
    [artifacts],
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return allArtifacts.filter((artifact) => {
      if (category !== 'all' && categoryOf(artifact.type) !== category) return false;
      if (scope === 'project' && projectName) {
        const convTitle = conversationTitleById.get(artifact.conversationId) ?? '';
        const hay = `${artifact.title} ${artifact.sandboxPath ?? ''} ${convTitle}`.toLowerCase();
        if (!hay.includes(projectName.toLowerCase())) return false;
      }
      if (!q) return true;
      const convTitle = conversationTitleById.get(artifact.conversationId) ?? '';
      return `${artifact.title} ${artifactDisplayName(artifact)} ${artifact.type} ${convTitle}`
        .toLowerCase()
        .includes(q);
    });
  }, [allArtifacts, category, scope, projectName, query, conversationTitleById]);

  const selected = useMemo(() => {
    if (activeArtifactId) {
      const match = filtered.find((a) => a.id === activeArtifactId) ?? artifacts.get(activeArtifactId);
      if (match) return match;
    }
    return filtered[0] ?? null;
  }, [activeArtifactId, filtered, artifacts]);

  useEffect(() => {
    if (selected) {
      setPreviewMode(isPreviewableArtifact(selected.type));
    }
  }, [selected?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const categoryTabs: ReadonlyArray<SegmentedTabItem<ArtifactCategory>> = useMemo(
    () => [
      { id: 'all', label: 'All', count: allArtifacts.length },
      { id: 'web', label: 'Web', count: allArtifacts.filter((a) => categoryOf(a.type) === 'web').length },
      { id: 'docs', label: 'Docs', count: allArtifacts.filter((a) => categoryOf(a.type) === 'docs').length },
      { id: 'code', label: 'Code', count: allArtifacts.filter((a) => categoryOf(a.type) === 'code').length },
      { id: 'media', label: 'Files', count: allArtifacts.filter((a) => categoryOf(a.type) === 'media').length },
    ],
    [allArtifacts],
  );

  const scopeTabs: ReadonlyArray<SegmentedTabItem<'all' | 'project'>> = useMemo(() => {
    if (!projectName) return [];
    const matched = allArtifacts.filter((artifact) => {
      const convTitle = conversationTitleById.get(artifact.conversationId) ?? '';
      return `${artifact.title} ${artifact.sandboxPath ?? ''} ${convTitle}`
        .toLowerCase()
        .includes(projectName.toLowerCase());
    }).length;
    return [
      { id: 'all', label: 'All outputs', count: allArtifacts.length },
      { id: 'project', label: projectName, count: matched },
    ];
  }, [allArtifacts, conversationTitleById, projectName]);

  const activeContent = selected
    ? selected.versions[selected.activeVersionIndex]?.content ?? ''
    : '';
  const canPreview = Boolean(selected && isPreviewableArtifact(selected.type));
  const hasSubBar = Boolean(
    selected && (canPreview || selected.versions.length > 1),
  );

  const handleCopy = async () => {
    if (!activeContent) return;
    try {
      await navigator.clipboard.writeText(activeContent);
      setCopied(true);
      soundManager.play('ui.select');
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      /* clipboard denied */
    }
  };

  const handleOpenInCanvas = (artifact: Artifact) => {
    soundManager.play('ui.click');
    setActiveArtifact(artifact.id);
    setCanvasOpen(true);
    if (artifact.conversationId) {
      navigate(`/chat/${artifact.conversationId}`);
    } else {
      navigate('/');
    }
  };

  const enterSec = isInstant ? 0.001 : profile.enterMs / 1000;
  const exitSec = isInstant ? 0.001 : profile.exitMs / 1000;

  return (
    <div className={styles.workspace}>
      <div className={styles.toolbar}>
        <div className={styles.toolbarFilters}>
          <label className={styles.searchWrap}>
            <Search size={14} aria-hidden="true" />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search artifacts…"
              aria-label="Search artifacts"
            />
          </label>
          <SegmentedTabs
            tabs={categoryTabs}
            value={category}
            onChange={setCategory}
            layoutId="studio-artifacts-category"
            ariaLabel="Filter artifacts by type"
            size="compact"
          />
          {scopeTabs.length > 0 && (
            <SegmentedTabs
              tabs={scopeTabs}
              value={scope}
              onChange={setScope}
              layoutId="studio-artifacts-scope"
              ariaLabel="Filter artifacts by project context"
              size="compact"
            />
          )}
        </div>
      </div>

      {allArtifacts.length === 0 ? (
        <div className={styles.emptyStage}>
          <span className={styles.emptyIcon}>
            <Layers size={20} aria-hidden="true" />
          </span>
          <h2>No artifacts generated yet</h2>
          <p>
            Code files, HTML prototypes, SVG graphics, diagrams, documents, and binary deliverables produced in chat
            or sandbox runs appear here with live previews and version history.
          </p>
          <Link to="/" className={styles.primaryLink}>
            Open Chat <ArrowRight size={14} aria-hidden="true" />
          </Link>
        </div>
      ) : (
        <div className={styles.layout}>
          <aside className={styles.rail} aria-label="Generated artifacts">
            {filtered.length === 0 ? (
              <p className={styles.muted}>No artifacts match the current filters.</p>
            ) : (
              filtered.map((artifact) => {
                const isActive = selected?.id === artifact.id;
                const Icon = TYPE_ICONS[artifact.type] ?? Code2;
                const convTitle = conversationTitleById.get(artifact.conversationId);
                return (
                  <button
                    key={artifact.id}
                    type="button"
                    className={styles.artifactItem}
                    data-active={isActive}
                    onClick={() => {
                      if (artifact.id !== selected?.id) {
                        soundManager.play('ui.select');
                        setActiveArtifact(artifact.id);
                      }
                    }}
                  >
                    {isActive && (
                      <motion.span
                        layoutId="studio-artifact-active"
                        className={styles.activeEdge}
                        aria-hidden="true"
                        transition={isInstant ? { duration: 0.001 } : profile.spring}
                      />
                    )}
                    <span className={styles.itemIcon}>
                      <Icon size={14} aria-hidden="true" />
                    </span>
                    <span className={styles.itemBody}>
                      <span className={styles.itemTitle}>{artifactDisplayName(artifact)}</span>
                      <span className={styles.itemMeta}>
                        {artifactFormatLabel(artifact)}
                        {formatFileSize(artifact.size) ? ` · ${formatFileSize(artifact.size)}` : ''}
                        {artifact.versions.length > 1 ? ` · ${artifact.versions.length}v` : ''}
                      </span>
                      {convTitle && <span className={styles.itemMeta}>{convTitle}</span>}
                    </span>
                  </button>
                );
              })
            )}
          </aside>

          <section className={styles.inspector} aria-label="Artifact preview">
            {!selected ? (
              <div className={styles.emptyStage}>
                <h2>Select an artifact</h2>
                <p>Choose an output from the list to inspect its preview, source, or download versions.</p>
              </div>
            ) : (
              <AnimatePresence mode="wait" initial={false}>
                <motion.div
                  key={selected.id}
                  className={styles.inspectorInner}
                  initial={isInstant ? false : { opacity: 0, y: profile.travelPx * 0.6 }}
                  animate={{ opacity: 1, y: 0, transition: { duration: enterSec, ease: profile.easeOut } }}
                  exit={isInstant ? undefined : { opacity: 0, transition: { duration: exitSec, ease: profile.easeOut } }}
                >
                  <div className={styles.inspectorHead}>
                    <div className={styles.inspectorTitle}>
                      <h2 title={artifactDisplayName(selected)}>{artifactDisplayName(selected)}</h2>
                      <div className={styles.inspectorMeta}>
                        <span>{artifactFormatLabel(selected)}</span>
                        {formatFileSize(selected.size) && <span>· {formatFileSize(selected.size)}</span>}
                        {selected.incomplete && <span>· incomplete</span>}
                        {selected.conversationId && (
                          <span>
                            ·{' '}
                            <Link to={`/chat/${selected.conversationId}`}>
                              {conversationTitleById.get(selected.conversationId) ?? 'Open conversation'}
                            </Link>
                          </span>
                        )}
                      </div>
                    </div>

                    <div className={styles.inspectorActions}>
                      <button
                        type="button"
                        className={styles.iconBtn}
                        onClick={() => void handleCopy()}
                        title="Copy source"
                        aria-label="Copy source"
                      >
                        {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
                        <span className={styles.btnLabelSmHide}>{copied ? 'Copied' : 'Copy'}</span>
                      </button>
                      <button
                        type="button"
                        className={styles.iconBtn}
                        onClick={() => downloadArtifact(selected)}
                        title="Download artifact"
                        aria-label="Download artifact"
                      >
                        <Download size={14} aria-hidden="true" />
                        <span className={styles.btnLabelSmHide}>Download</span>
                      </button>
                      <button
                        type="button"
                        className={styles.primaryBtn}
                        onClick={() => handleOpenInCanvas(selected)}
                      >
                        <PanelRight size={14} aria-hidden="true" />
                        <span>Open in Canvas</span>
                      </button>
                      <button
                        type="button"
                        className={styles.dangerIconBtn}
                        onClick={() => removeArtifact(selected.id)}
                        title={`Delete ${artifactDisplayName(selected)}`}
                        aria-label={`Delete ${artifactDisplayName(selected)}`}
                      >
                        <Trash2 size={14} aria-hidden="true" />
                      </button>
                    </div>
                  </div>

                  {hasSubBar && (
                    <div className={styles.subBar}>
                      <div className={styles.subBarLeft}>
                        {canPreview && (
                          <div className={styles.segmentedMini} role="tablist" aria-label="View mode">
                            <button
                              type="button"
                              role="tab"
                              aria-selected={previewMode}
                              className={styles.miniTabBtn}
                              data-active={previewMode}
                              onClick={() => {
                                if (!previewMode) {
                                  soundManager.play('ui.select');
                                  setPreviewMode(true);
                                }
                              }}
                            >
                              {previewMode && (
                                <motion.span
                                  layoutId="artifact-view-mode"
                                  className={styles.miniTabIndicator}
                                  transition={isInstant ? { duration: 0.001 } : profile.spring}
                                  aria-hidden="true"
                                />
                              )}
                              <span className={styles.miniTabLabel}>
                                <Eye size={12} aria-hidden="true" />
                                Preview
                              </span>
                            </button>
                            <button
                              type="button"
                              role="tab"
                              aria-selected={!previewMode}
                              className={styles.miniTabBtn}
                              data-active={!previewMode}
                              onClick={() => {
                                if (previewMode) {
                                  soundManager.play('ui.select');
                                  setPreviewMode(false);
                                }
                              }}
                            >
                              {!previewMode && (
                                <motion.span
                                  layoutId="artifact-view-mode"
                                  className={styles.miniTabIndicator}
                                  transition={isInstant ? { duration: 0.001 } : profile.spring}
                                  aria-hidden="true"
                                />
                              )}
                              <span className={styles.miniTabLabel}>
                                <Code2 size={12} aria-hidden="true" />
                                Source
                              </span>
                            </button>
                          </div>
                        )}

                        {selected.versions.length > 1 && (
                          <div className={styles.segmentedMini} role="group" aria-label="Artifact versions">
                            {selected.versions.map((v, idx) => {
                              const activeVer = idx === selected.activeVersionIndex;
                              return (
                                <button
                                  key={v.id}
                                  type="button"
                                  className={styles.miniTabBtn}
                                  data-active={activeVer}
                                  onClick={() => {
                                    soundManager.play('ui.select');
                                    useAppStore.setState((state) => {
                                      const item = state.artifacts.get(selected.id);
                                      if (item) item.activeVersionIndex = idx;
                                    });
                                  }}
                                >
                                  {activeVer && (
                                    <motion.span
                                      layoutId="artifact-version-pill"
                                      className={styles.miniTabIndicator}
                                      transition={isInstant ? { duration: 0.001 } : profile.spring}
                                      aria-hidden="true"
                                    />
                                  )}
                                  <span className={styles.miniTabLabel}>v{idx + 1}</span>
                                </button>
                              );
                            })}
                          </div>
                        )}
                      </div>

                      {canPreview && previewMode && (
                        <div className={styles.subBarRight}>
                          <div className={styles.segmentedMini} role="group" aria-label="Preview viewport">
                            {(
                              [
                                { id: 'desktop', label: 'Desktop', icon: Monitor },
                                { id: 'tablet', label: 'Tablet', icon: Tablet },
                                { id: 'mobile', label: 'Mobile', icon: Smartphone },
                              ] as const
                            ).map((vp) => {
                              const activeVp = deviceViewport === vp.id;
                              return (
                                <button
                                  key={vp.id}
                                  type="button"
                                  className={styles.miniTabBtn}
                                  data-active={activeVp}
                                  onClick={() => {
                                    if (!activeVp) {
                                      soundManager.play('ui.select');
                                      setDeviceViewport(vp.id);
                                    }
                                  }}
                                  title={`${vp.label} viewport`}
                                >
                                  {activeVp && (
                                    <motion.span
                                      layoutId="artifact-viewport-pill"
                                      className={styles.miniTabIndicator}
                                      transition={isInstant ? { duration: 0.001 } : profile.spring}
                                      aria-hidden="true"
                                    />
                                  )}
                                  <span className={styles.miniTabLabel}>
                                    <vp.icon size={12} aria-hidden="true" />
                                    {vp.label}
                                  </span>
                                </button>
                              );
                            })}
                          </div>
                          <button
                            type="button"
                            className={styles.reloadBtn}
                            onClick={() => {
                              soundManager.play('ui.click');
                              setRefreshKey((k) => k + 1);
                            }}
                            title="Reload preview"
                            aria-label="Reload preview"
                          >
                            <RotateCw size={13} aria-hidden="true" />
                          </button>
                        </div>
                      )}
                    </div>
                  )}

                  <div className={styles.stage}>
                    <AnimatePresence mode="wait" initial={false}>
                      <motion.div
                        key={previewMode && canPreview ? 'preview' : 'source'}
                        initial={isInstant ? false : { opacity: 0 }}
                        animate={{ opacity: 1, transition: { duration: enterSec * 0.85, ease: profile.easeOut } }}
                        exit={isInstant ? undefined : { opacity: 0, transition: { duration: exitSec * 0.8, ease: profile.easeOut } }}
                      >
                        <ArtifactBody
                          artifact={selected}
                          content={activeContent}
                          previewMode={previewMode && canPreview}
                          deviceViewport={deviceViewport}
                          refreshKey={refreshKey}
                        />
                      </motion.div>
                    </AnimatePresence>
                  </div>
                </motion.div>
              </AnimatePresence>
            )}
          </section>
        </div>
      )}
    </div>
  );
}

function ArtifactBody({
  artifact,
  content,
  previewMode,
  deviceViewport,
  refreshKey,
}: {
  artifact: Artifact;
  content: string;
  previewMode: boolean;
  deviceViewport: 'desktop' | 'tablet' | 'mobile';
  refreshKey: number;
}): JSX.Element {
  if (previewMode) {
    const srcDoc = withPreviewPolicy(
      artifact.type === 'html' ? content : `<body>${content}</body>`,
      { enableStorageShim: true },
    );
    return (
      <div className={styles.viewportWrap} data-viewport={deviceViewport}>
        <iframe
          key={refreshKey}
          className={styles.previewFrame}
          srcDoc={srcDoc}
          sandbox="allow-scripts"
          referrerPolicy="no-referrer"
          title={`Preview: ${artifactDisplayName(artifact)}`}
        />
      </div>
    );
  }

  if (artifact.type === 'svg') {
    const srcDoc = withPreviewPolicy(
      `<div style="margin:0;display:flex;justify-content:center;align-items:center;min-height:100vh;background:#fff">${content}</div>`,
    );
    return (
      <iframe
        className={styles.previewFrame}
        srcDoc={srcDoc}
        sandbox=""
        referrerPolicy="no-referrer"
        title={`SVG preview: ${artifactDisplayName(artifact)}`}
      />
    );
  }

  if (artifact.type === 'image') {
    const src = artifactImageUrl(artifact);
    return src ? (
      <div className={styles.imageView}>
        <img src={src} alt={artifactDisplayName(artifact)} className={styles.imagePreview} decoding="async" />
      </div>
    ) : (
      <p className={styles.notice}>Image preview unavailable. Download the file instead.</p>
    );
  }

  if (artifact.type === 'pdf') {
    return <PdfFrame artifact={artifact} content={content} />;
  }

  if (artifact.type === 'archive') {
    return (
      <p className={styles.notice}>
        Archives cannot be previewed in place. Use Download to save {artifactDisplayName(artifact)}.
      </p>
    );
  }

  if (artifact.type === 'markdown') {
    return (
      <div className={styles.markdownView}>
        <MessageContent
          text={content}
          messageId={artifact.id}
          conversationId={artifact.conversationId}
          isStreaming={false}
        />
      </div>
    );
  }

  if (artifact.type === 'react') {
    return (
      <div>
        <p className={styles.notice}>React source — interactive preview requires a component runtime.</p>
        <pre className={styles.codeView}>{content}</pre>
      </div>
    );
  }

  return <pre className={styles.codeView}>{content}</pre>;
}

function PdfFrame({ artifact, content }: { artifact: Artifact; content: string }): JSX.Element {
  const [url, setUrl] = useState<string | null>(null);

  useEffect(() => {
    if (!content) return;
    const bytes =
      artifact.encoding === 'base64'
        ? Uint8Array.from(atob(content), (char) => char.charCodeAt(0))
        : new TextEncoder().encode(content);
    const blobUrl = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
    setUrl(blobUrl);
    return () => URL.revokeObjectURL(blobUrl);
  }, [content, artifact.encoding]);

  if (!url) {
    return <p className={styles.notice}>PDF preview unavailable. Use Download instead.</p>;
  }
  return <iframe className={styles.previewFrame} src={url} title={`PDF preview: ${artifactDisplayName(artifact)}`} />;
}
