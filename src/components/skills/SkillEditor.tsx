/**
 * SkillEditor — Create/edit skill modal with description and supporting files management
 */

import { useState, useMemo, useEffect, useRef, useCallback } from 'react';
import { motion } from 'framer-motion';
import { X, Plus, Upload, Trash2, FileText, Terminal, FileCode, Image as ImageIcon } from 'lucide-react';
import { createPortal } from 'react-dom';
import { useAppStore } from '../../store';
import type {
  CustomSkill,
  SkillCategory,
  SkillFileEntry,
  SkillFileKind,
  SkillResourceEntry,
} from '../../types/skills';
import {
  buildResourceSummaryFromFiles,
  classifySkillFileEntry,
  sanitizeSkillRelativePath,
} from '../../lib/skill-uploader';
import { detectMimeType, type SkillResourceSummary } from '../../builtins/resources';
import {
  SKILL_ICON_PRESETS,
  SkillIcon,
  resolveSkillIconKey,
  type SkillIconKey,
} from './SkillIcon';
import styles from './SkillEditor.module.css';

const CATEGORIES: { value: SkillCategory; label: string }[] = [
  { value: 'frontend', label: 'Frontend' },
  { value: 'backend', label: 'Backend' },
  { value: 'data', label: 'Data & Analytics' },
  { value: 'devops', label: 'DevOps' },
  { value: 'design', label: 'Design' },
  { value: 'writing', label: 'Writing' },
  { value: 'analysis', label: 'Analysis' },
  { value: 'security', label: 'Security' },
  { value: 'mobile', label: 'Mobile' },
  { value: 'general', label: 'General' },
];

const KIND_LABELS: Record<SkillFileKind, string> = {
  reference: 'Reference',
  script: 'Script',
  template: 'Template',
  image: 'Image',
  document: 'Document',
  asset: 'Asset',
  other: 'File',
};

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function byteLengthOf(text: string): number {
  return new TextEncoder().encode(text).length;
}

function fileIcon(entry: SkillFileEntry) {
  if (entry.kind === 'image') return <ImageIcon size={13} />;
  if (entry.isExecutable || entry.kind === 'script') return <Terminal size={13} />;
  if (/\.(json|ya?ml|toml|sql|xml|html|css)$/i.test(entry.path)) return <FileCode size={13} />;
  return <FileText size={13} />;
}

export interface SkillEditorCustomSavePayload {
  id: string;
  name: string;
  description?: string;
  instructions: string;
  files: SkillFileEntry[];
  resources: SkillResourceEntry[];
  resourceSummary?: SkillResourceSummary;
}

interface SkillEditorProps {
  /** When provided, edits an uploaded/custom skill instead of a store Skill. */
  customSkill?: CustomSkill | null;
  onSaveCustom?: (payload: SkillEditorCustomSavePayload) => void | Promise<void>;
  onClose?: () => void;
}

export function SkillEditor({
  customSkill,
  onSaveCustom,
  onClose,
}: SkillEditorProps = {}): JSX.Element {
  const editingSkillId = useAppStore((s) => s.editingSkillId);
  const skills = useAppStore((s) => s.skills);
  const setSkillEditorOpen = useAppStore((s) => s.setSkillEditorOpen);
  const createSkill = useAppStore((s) => s.createSkill);
  const updateSkill = useAppStore((s) => s.updateSkill);
  const resetBuiltinSkill = useAppStore((s) => s.resetBuiltinSkill);

  const isCustomMode = Boolean(customSkill && onSaveCustom);
  const storeSkill = !isCustomMode && editingSkillId
    ? skills.find((s) => s.id === editingSkillId) ?? null
    : null;
  const isEditing = isCustomMode || !!storeSkill;
  const activeId = isCustomMode ? customSkill!.id : storeSkill?.id;

  const [icon, setIcon] = useState<SkillIconKey>(() =>
    resolveSkillIconKey({
      icon: storeSkill?.icon,
      skillId: activeId,
      category: storeSkill?.category,
    }),
  );
  const [iconPickerOpen, setIconPickerOpen] = useState(false);
  const pickerRef = useRef<HTMLDivElement>(null);
  const fileUploadRef = useRef<HTMLInputElement>(null);

  const [name, setName] = useState(
    isCustomMode ? customSkill!.name : storeSkill?.name ?? '',
  );
  const [description, setDescription] = useState(
    isCustomMode ? customSkill!.description ?? '' : storeSkill?.description ?? '',
  );
  const [instructions, setInstructions] = useState(
    isCustomMode ? customSkill!.instructions : storeSkill?.instructions ?? '',
  );
  const [category, setCategory] = useState<SkillCategory>(storeSkill?.category ?? 'general');
  const [tagsStr, setTagsStr] = useState(storeSkill?.tags.join(', ') ?? '');

  // Supporting files state
  const [files, setFiles] = useState<SkillFileEntry[]>(() =>
    (isCustomMode ? customSkill!.files : storeSkill?.files)?.map((f) => ({ ...f })) ?? [],
  );
  const [resources, setResources] = useState<SkillResourceEntry[]>(() =>
    (isCustomMode ? customSkill!.resources : storeSkill?.resources)?.map((r) => ({ ...r })) ?? [],
  );
  const [selectedFilePath, setSelectedFilePath] = useState<string | null>(null);
  const [newFilePath, setNewFilePath] = useState('');
  const [fileError, setFileError] = useState<string | null>(null);

  useEffect(() => {
    if (!iconPickerOpen) return;
    const handlePointerDown = (event: PointerEvent) => {
      if (pickerRef.current && !pickerRef.current.contains(event.target as Node)) {
        setIconPickerOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        setIconPickerOpen(false);
      }
    };
    window.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [iconPickerOpen]);

  const resourceTokens = useMemo(
    () => resources.reduce((sum, r) => sum + Math.ceil(r.content.length / 4), 0),
    [resources],
  );
  const tokenEstimate = useMemo(
    () => Math.ceil(instructions.length / 4) + resourceTokens,
    [instructions, resourceTokens],
  );
  const canSave = name.trim().length > 0 && instructions.trim().length > 0;

  const selectedEntry = useMemo(
    () => files.find((f) => f.path === selectedFilePath) ?? null,
    [files, selectedFilePath],
  );
  const selectedResource = useMemo(
    () => resources.find((r) => r.path === selectedFilePath) ?? null,
    [resources, selectedFilePath],
  );

  const handleClose = useCallback(() => {
    if (onClose) {
      onClose();
    } else {
      setSkillEditorOpen(false);
    }
  }, [onClose, setSkillEditorOpen]);

  const handleAddTextFile = useCallback(() => {
    setFileError(null);
    const sanitized = sanitizeSkillRelativePath(newFilePath);
    if (!sanitized) {
      setFileError('Enter a valid relative path (e.g. references/guide.md).');
      return;
    }
    if (sanitized.toLowerCase() === 'skill.md') {
      setFileError('SKILL.md is edited in the Instructions field above.');
      return;
    }
    if (files.some((f) => f.path === sanitized)) {
      setFileError(`"${sanitized}" already exists.`);
      return;
    }
    const { entry, blocked } = classifySkillFileEntry(sanitized, 0, true);
    if (blocked) {
      setFileError(`"${sanitized}" is blocked by credential protection policy.`);
      return;
    }
    setFiles((prev) => [...prev, entry]);
    setResources((prev) => [...prev, { path: sanitized, bytes: 0, content: '' }]);
    setSelectedFilePath(sanitized);
    setNewFilePath('');
  }, [files, newFilePath]);

  const handleUploadSupportingFiles = useCallback(
    async (event: React.ChangeEvent<HTMLInputElement>) => {
      const picked = event.target.files ? Array.from(event.target.files) : [];
      if (picked.length === 0) return;
      setFileError(null);

      const decoder = new TextDecoder('utf-8', { fatal: false });
      const nextFiles = [...files];
      const nextResources = [...resources];
      let lastAdded: string | null = null;
      const errors: string[] = [];

      for (const file of picked) {
        const sanitized = sanitizeSkillRelativePath(file.name);
        if (!sanitized) {
          errors.push(`Invalid filename "${file.name}".`);
          continue;
        }
        const buf = new Uint8Array(await file.arrayBuffer());
        const bytes = buf.byteLength;
        const header = buf.subarray(0, Math.min(64, bytes));
        const mimeInfo = detectMimeType(sanitized, header);
        const decoded = !mimeInfo.isBinarySignature && bytes <= 512 * 1024 ? decoder.decode(buf) : null;
        const isText = decoded !== null && !decoded.includes('\uFFFD');
        const { entry, blocked } = classifySkillFileEntry(sanitized, bytes, isText, header);
        if (blocked) {
          errors.push(`Blocked credential-like file "${sanitized}".`);
          continue;
        }

        const targetPath = entry.kind === 'reference' || sanitized.includes('/')
          ? sanitized
          : entry.kind === 'script'
            ? `scripts/${sanitized}`
            : entry.kind === 'template'
              ? `templates/${sanitized}`
              : `references/${sanitized}`;

        const finalEntry: SkillFileEntry = { ...entry, path: targetPath };
        const existingIdx = nextFiles.findIndex((f) => f.path === targetPath);
        if (existingIdx >= 0) {
          nextFiles[existingIdx] = finalEntry;
        } else {
          nextFiles.push(finalEntry);
        }

        if (isText && decoded !== null) {
          const resIdx = nextResources.findIndex((r) => r.path === targetPath);
          const resEntry: SkillResourceEntry = { path: targetPath, bytes, content: decoded };
          if (resIdx >= 0) {
            nextResources[resIdx] = resEntry;
          } else {
            nextResources.push(resEntry);
          }
        }
        lastAdded = targetPath;
      }

      setFiles(nextFiles);
      setResources(nextResources);
      if (lastAdded) setSelectedFilePath(lastAdded);
      if (errors.length > 0) setFileError(errors.join(' '));
      if (fileUploadRef.current) fileUploadRef.current.value = '';
    },
    [files, resources],
  );

  const handleUpdateResourceContent = useCallback(
    (path: string, content: string) => {
      const bytes = byteLengthOf(content);
      setResources((prev) => {
        const idx = prev.findIndex((r) => r.path === path);
        if (idx >= 0) {
          const copy = [...prev];
          copy[idx] = { path, bytes, content };
          return copy;
        }
        return [...prev, { path, bytes, content }];
      });
      setFiles((prev) => prev.map((f) => (f.path === path ? { ...f, bytes, isText: true } : f)));
    },
    [],
  );

  const handleRemoveFile = useCallback((path: string) => {
    setFiles((prev) => prev.filter((f) => f.path !== path));
    setResources((prev) => prev.filter((r) => r.path !== path));
    setSelectedFilePath((prev) => (prev === path ? null : prev));
  }, []);

  const handleSave = () => {
    if (!canSave) return;
    const trimmedName = name.trim();
    const trimmedDescription = description.trim();
    const trimmedInstructions = instructions.trim();
    const tags = tagsStr.split(',').map((t) => t.trim()).filter(Boolean);
    const resourceSummary = files.length > 0
      ? buildResourceSummaryFromFiles(files, activeId || 'custom-skill')
      : undefined;

    if (isCustomMode && customSkill && onSaveCustom) {
      void onSaveCustom({
        id: customSkill.id,
        name: trimmedName,
        description: trimmedDescription || undefined,
        instructions: trimmedInstructions,
        files,
        resources,
        resourceSummary,
      });
      handleClose();
      return;
    }

    const finalDescription = trimmedDescription || trimmedName;
    if (storeSkill && editingSkillId) {
      updateSkill(editingSkillId, {
        icon,
        name: trimmedName,
        description: finalDescription,
        instructions: trimmedInstructions,
        category,
        tags,
        files,
        resources,
        resourceSummary,
      });
    } else {
      createSkill({
        icon,
        name: trimmedName,
        description: finalDescription,
        instructions: trimmedInstructions,
        category,
        tags,
        enabled: true,
        ...(files.length > 0 ? { files, resources, resourceSummary } : {}),
      });
    }
    handleClose();
  };

  return createPortal(
    <motion.div
      className={styles.overlay}
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      onClick={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
    >
      <div className={styles.backdrop} onClick={(e) => { e.stopPropagation(); handleClose(); }} onMouseDown={(e) => e.stopPropagation()} aria-hidden="true" />
      <motion.div
        className={styles.editor}
        initial={{ opacity: 0, scale: 0.96, y: 12 }}
        animate={{ opacity: 1, scale: 1, y: 0 }}
        transition={{ duration: 0.25, ease: [0.16, 1, 0.3, 1] }}
        role="dialog"
        aria-modal="true"
        aria-label={isEditing ? 'Edit Skill' : 'Create Skill'}
      >
        <div className={styles.editorHeader}>
          <h3 className={styles.editorTitle}>{isEditing ? 'Edit Skill' : 'New Skill'}</h3>
          <button className={styles.closeBtn} onClick={handleClose} type="button" aria-label="Close">
            <X size={16} />
          </button>
        </div>

        <div className={styles.editorBody}>
          {/* Icon + Name */}
          <div className={styles.field}>
            <label className={styles.fieldLabel}>{isCustomMode ? 'Name' : 'Name & Icon'}</label>
            <div className={styles.fieldRow}>
              {!isCustomMode && (
                <div className={styles.iconPicker} ref={pickerRef}>
                  <button
                    type="button"
                    className={styles.iconTrigger}
                    onClick={() => setIconPickerOpen((prev) => !prev)}
                    aria-label="Skill icon"
                    aria-expanded={iconPickerOpen}
                    aria-haspopup="listbox"
                  >
                    <SkillIcon icon={icon} size={18} framed className={styles.iconTriggerWell} />
                  </button>
                  {iconPickerOpen && (
                    <div
                      className={styles.iconPopover}
                      role="listbox"
                      aria-label="Choose skill icon"
                    >
                      {SKILL_ICON_PRESETS.map((preset) => {
                        const active = icon === preset.id;
                        return (
                          <button
                            key={preset.id}
                            type="button"
                            role="option"
                            aria-selected={active}
                            aria-label={preset.label}
                            title={preset.label}
                            data-active={active}
                            className={styles.iconOption}
                            onClick={() => {
                              setIcon(preset.id);
                              setIconPickerOpen(false);
                            }}
                          >
                            <SkillIcon icon={preset.id} size={18} framed />
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
              <input
                className={styles.input}
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Skill name"
                maxLength={60}
                aria-label="Skill name"
              />
            </div>
          </div>

          {/* Description */}
          <div className={styles.field}>
            <label className={styles.fieldLabel}>Description</label>
            <textarea
              className={styles.textarea}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="When should this skill be used? Clear descriptions improve routing accuracy."
              maxLength={240}
              aria-label="Skill description"
            />
            <div className={styles.tagsHint}>
              {description.length}/240 characters
            </div>
          </div>

          {/* Category + Tags (store skills only) */}
          {!isCustomMode && (
            <div className={styles.field}>
              <div className={styles.fieldRow}>
                <div>
                  <label className={styles.fieldLabel}>Category</label>
                  <select
                    className={styles.select}
                    value={category}
                    onChange={(e) => setCategory(e.target.value as SkillCategory)}
                    aria-label="Skill category"
                  >
                    {CATEGORIES.map((c) => (
                      <option key={c.value} value={c.value}>{c.label}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className={styles.fieldLabel}>Tags</label>
                  <input
                    className={styles.input}
                    value={tagsStr}
                    onChange={(e) => setTagsStr(e.target.value)}
                    placeholder="react, css, api"
                    aria-label="Skill tags"
                  />
                  <div className={styles.tagsHint}>Comma-separated keywords</div>
                </div>
              </div>
            </div>
          )}

          {/* Instructions */}
          <div className={styles.field}>
            <label className={styles.fieldLabel}>Instructions (SKILL.md)</label>
            <textarea
              className={styles.instructionsArea}
              value={instructions}
              onChange={(e) => setInstructions(e.target.value)}
              placeholder="Expert-level instructions for the LLM. Be specific and actionable."
              aria-label="Skill instructions"
            />
            <div className={styles.tokenHint}>
              ~{tokenEstimate.toLocaleString()} tokens total
              {resourceTokens > 0 ? ` (includes ~${resourceTokens.toLocaleString()} from supporting files)` : ''}
            </div>
          </div>

          {/* Supporting Files */}
          <div className={styles.field}>
            <div className={styles.sectionHeader}>
              <label className={styles.fieldLabel}>
                Supporting Files{files.length > 0 ? ` (${files.length})` : ''}
              </label>
              <div className={styles.sectionActions}>
                <input
                  ref={fileUploadRef}
                  type="file"
                  multiple
                  className={styles.hiddenInput}
                  onChange={handleUploadSupportingFiles}
                  aria-label="Upload supporting files"
                />
                <button
                  type="button"
                  className={styles.subtleBtn}
                  onClick={() => fileUploadRef.current?.click()}
                >
                  <Upload size={12} />
                  <span>Upload</span>
                </button>
              </div>
            </div>

            <div className={styles.addFileRow}>
              <input
                className={styles.filePathInput}
                value={newFilePath}
                onChange={(e) => {
                  setNewFilePath(e.target.value);
                  if (fileError) setFileError(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                    e.preventDefault();
                    handleAddTextFile();
                  }
                }}
                placeholder="references/guide.md or scripts/check.py"
                aria-label="New supporting file path"
              />
              <button
                type="button"
                className={styles.subtleBtn}
                onClick={handleAddTextFile}
              >
                <Plus size={12} />
                <span>Add</span>
              </button>
            </div>

            {fileError && (
              <div className={styles.fileError} role="alert">
                {fileError}
              </div>
            )}

            {files.length > 0 && (
              <div className={styles.filesList}>
                {files.map((entry) => {
                  const isSelected = selectedFilePath === entry.path;
                  return (
                    <div
                      key={entry.path}
                      className={styles.fileItem}
                      data-active={isSelected}
                    >
                      <button
                        type="button"
                        className={styles.fileSelectBtn}
                        onClick={() => setSelectedFilePath(isSelected ? null : entry.path)}
                      >
                        <span className={styles.fileIcon}>{fileIcon(entry)}</span>
                        <span className={styles.fileName}>{entry.path}</span>
                        <span className={styles.fileMeta}>
                          {KIND_LABELS[entry.kind ?? 'other']}
                          {entry.isExecutable ? ' · Executable' : ''}
                          {' · '}
                          {formatBytes(entry.bytes)}
                        </span>
                      </button>
                      <button
                        type="button"
                        className={styles.fileDeleteBtn}
                        onClick={() => handleRemoveFile(entry.path)}
                        aria-label={`Remove ${entry.path}`}
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  );
                })}
              </div>
            )}

            {selectedEntry && (
              <div className={styles.fileEditorBox}>
                <div className={styles.fileEditorHeader}>
                  <span className={styles.fileEditorPath}>{selectedEntry.path}</span>
                  <span className={styles.fileMeta}>
                    {selectedResource ? `${formatBytes(selectedEntry.bytes)}` : selectedEntry.isText ? 'External / not inline' : 'Binary asset'}
                  </span>
                </div>
                {selectedEntry.isText && selectedResource ? (
                  <textarea
                    className={styles.fileContentArea}
                    value={selectedResource.content}
                    onChange={(e) => handleUpdateResourceContent(selectedEntry.path, e.target.value)}
                    placeholder="Write supporting reference notes, template text, or script code…"
                    aria-label={`Content of ${selectedEntry.path}`}
                  />
                ) : (
                  <div className={styles.fileReadonlyNote}>
                    {selectedEntry.isText
                      ? 'This file is referenced on disk and is not embedded inline in the browser.'
                      : 'Binary companion assets cannot be edited as text.'}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>

        <div className={styles.editorFooter}>
          {!isCustomMode && storeSkill?.isBuiltin && (
            <button
              className={styles.resetBtn}
              onClick={() => { resetBuiltinSkill(storeSkill.id); handleClose(); }}
              type="button"
            >
              Reset to default
            </button>
          )}
          <button className={styles.cancelBtn} onClick={handleClose} type="button">Cancel</button>
          <button className={styles.saveBtn} onClick={handleSave} disabled={!canSave} type="button">
            {isEditing ? 'Save Changes' : 'Create Skill'}
          </button>
        </div>
      </motion.div>
    </motion.div>,
    document.body,
  );
}
