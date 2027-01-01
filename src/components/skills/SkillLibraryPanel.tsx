/**
 * SkillLibraryPanel — Main skill management drawer
 */

import { useState, useMemo, useCallback, useRef } from 'react';
import { motion, AnimatePresence, useReducedMotion } from 'framer-motion';
import { X, Plus, Zap, Upload, Folder, Trash2, AlertCircle, FileArchive, Edit3 } from 'lucide-react';
import { createPortal } from 'react-dom';
import { useAppStore } from '../../store';
import { backdropTransition, drawerRightMotion } from '../../lib/motion';
import { SkillCard } from './SkillCard';
import { SkillEditor, type SkillEditorCustomSavePayload } from './SkillEditor';
import { SkillIcon } from './SkillIcon';
import { SkillFilesModal, type InspectableSkill } from '../whirl/skill-files-modal';
import { useCustomSkills, type CustomSkill } from '../../lib/custom-skills';
import { uploadSkillArchive } from '../../lib/skill-uploader';
import { errorText } from '../../lib/integrations-data';
import { showToast } from '../../lib/toasts';
import type { SkillCategory, SkillLibraryMode } from '../../types/skills';
import styles from './SkillLibraryPanel.module.css';

const MODE_LABELS: Record<SkillLibraryMode, string> = {
  disabled: 'Disabled',
  all: 'All Skills',
  custom: 'Custom',
};

const CATEGORY_LABELS: Record<SkillCategory, string> = {
  frontend: 'Frontend',
  backend: 'Backend',
  data: 'Data & Analytics',
  devops: 'DevOps',
  design: 'Design',
  writing: 'Writing',
  analysis: 'Analysis',
  security: 'Security',
  mobile: 'Mobile',
  general: 'General',
};

export function SkillLibraryPanel(): JSX.Element | null {
  const open = useAppStore((s) => s.skillPanelOpen);
  const setOpen = useAppStore((s) => s.setSkillPanelOpen);
  const skillConfig = useAppStore((s) => s.skillConfig);
  const setSkillMode = useAppStore((s) => s.setSkillMode);
  const setSkillStrategy = useAppStore((s) => s.setSkillStrategy);
  const skills = useAppStore((s) => s.skills);
  const setSkillEditorOpen = useAppStore((s) => s.setSkillEditorOpen);
  const skillEditorOpen = useAppStore((s) => s.skillEditorOpen);
  const getSkillTokenEstimate = useAppStore((s) => s.getSkillTokenEstimate);

  const [search, setSearch] = useState('');
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [isDragOver, setIsDragOver] = useState(false);
  const [inspectingFilesSkill, setInspectingFilesSkill] = useState<InspectableSkill | null>(null);
  const [editingCustomSkill, setEditingCustomSkill] = useState<CustomSkill | null>(null);
  const dragDepthRef = useRef(0);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const {
    skills: customSkills,
    updateSkill: updateCustomSkill,
    setSkillEnabled,
    removeSkill,
    registerImportedSkill,
    refreshSkills,
  } = useCustomSkills();

  const handleSaveCustomSkill = useCallback(
    async (payload: SkillEditorCustomSavePayload) => {
      try {
        await updateCustomSkill(payload);
        showToast(`Saved "${payload.name}".`);
      } catch (err) {
        showToast(errorText(err, 'Failed to save skill changes.'));
      }
    },
    [updateCustomSkill],
  );

  const filteredCustomSkills = useMemo(() => {
    const list = customSkills ?? [];
    if (!search.trim()) return list;
    const q = search.toLowerCase();
    return list.filter(
      (s) =>
        s.name.toLowerCase().includes(q) ||
        Boolean(s.description && s.description.toLowerCase().includes(q)) ||
        Boolean(s.files?.some((f) => f.path.toLowerCase().includes(q))),
    );
  }, [customSkills, search]);

  const filteredSkills = useMemo(() => {
    if (!search.trim()) return skills;
    const q = search.toLowerCase();
    return skills.filter(
      (s) =>
        s.name.toLowerCase().includes(q) ||
        s.description.toLowerCase().includes(q) ||
        s.tags.some((t) => t.toLowerCase().includes(q)) ||
        s.category.toLowerCase().includes(q) ||
        Boolean(s.ownerPluginId?.toLowerCase().includes(q)) ||
        Boolean(s.provenance?.packageName?.toLowerCase().includes(q)) ||
        Boolean(s.files?.some((f) => f.path.toLowerCase().includes(q))),
    );
  }, [skills, search]);

  const grouped = useMemo(() => {
    const map = new Map<SkillCategory, typeof filteredSkills>();
    for (const skill of filteredSkills) {
      const list = map.get(skill.category) ?? [];
      list.push(skill);
      map.set(skill.category, list);
    }
    return map;
  }, [filteredSkills]);

  const customList = customSkills ?? [];
  const totalSkillsCount = skills.length + customList.length;
  const enabledCount = skills.filter((s) => s.enabled).length + customList.filter((s) => s.enabled).length;
  const tokenEst = skillConfig.mode !== 'disabled' ? getSkillTokenEstimate() : 0;

  const processUploads = useCallback(
    async (files: File[]) => {
      if (files.length === 0) return;
      setUploading(true);
      setUploadError(null);
      const errors: string[] = [];
      let importedCount = 0;

      try {
        for (const file of files) {
          try {
            const res = await uploadSkillArchive(file);
            registerImportedSkill(res.skill);
            importedCount += 1;
            showToast(
              `Imported "${res.skill.name}" (${res.fileCount} file${res.fileCount === 1 ? '' : 's'}).`
            );
          } catch (err: unknown) {
            const msg = errorText(
              err,
              `Failed to import "${file.name}". Archive must be a valid .zip, .skill, or .rar containing SKILL.md.`
            );
            errors.push(files.length > 1 ? `${file.name}: ${msg}` : msg);
          }
        }

        if (importedCount > 0) {
          await refreshSkills();
        }
        if (errors.length > 0) {
          const combined = errors.join(' ');
          setUploadError(combined);
          showToast(combined);
        }
      } finally {
        setUploading(false);
      }
    },
    [registerImportedSkill, refreshSkills]
  );

  const handleFileChange = useCallback(
    async (e: React.ChangeEvent<HTMLInputElement>) => {
      const files = e.target.files ? Array.from(e.target.files) : [];
      if (files.length === 0) return;
      await processUploads(files);
      if (fileInputRef.current) fileInputRef.current.value = '';
    },
    [processUploads]
  );

  const handleDragEnter = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current += 1;
    setIsDragOver(true);
  }, []);

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
  }, []);

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setIsDragOver(false);
    }
  }, []);

  const handleDrop = useCallback(
    async (e: React.DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      dragDepthRef.current = 0;
      setIsDragOver(false);
      const files = e.dataTransfer.files ? Array.from(e.dataTransfer.files) : [];
      if (files.length > 0) {
        await processUploads(files);
      }
    },
    [processUploads]
  );

  const handleClose = useCallback(() => setOpen(false), [setOpen]);
  
  // Guard: don't close panel if skill editor is open (prevents accidental close on editor backdrop click)
  const handleBackdropClick = useCallback(() => {
    if (!skillEditorOpen && !editingCustomSkill) setOpen(false);
  }, [skillEditorOpen, editingCustomSkill, setOpen]);

  const reducedMotion = useReducedMotion();

  return createPortal(
    <>
      <AnimatePresence>
        {open && (
          <motion.div
            key="skill-library-overlay"
            className={styles.overlay}
            initial={backdropTransition.initial}
            animate={backdropTransition.animate}
            exit={backdropTransition.exit}
          >
            <div className={styles.backdrop} onClick={handleBackdropClick} aria-hidden="true" />
            <motion.div
              className={styles.panel}
              initial={reducedMotion ? { opacity: 0 } : drawerRightMotion.initial}
              animate={reducedMotion ? { opacity: 1, transition: { duration: 0.12 } } : drawerRightMotion.animate}
              exit={reducedMotion ? { opacity: 0, transition: { duration: 0.08 } } : drawerRightMotion.exit}
              role="dialog"
              aria-modal="true"
              aria-label="Skill Library"
            onDragEnter={handleDragEnter}
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onDrop={handleDrop}
          >
            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept=".zip,.skill,.rar,application/zip,application/x-zip-compressed,application/vnd.rar,application/x-rar-compressed"
              style={{ display: 'none' }}
              onChange={handleFileChange}
            />

            {isDragOver && (
              <div className={styles.dropOverlay}>
                <FileArchive size={32} />
                <div className={styles.dropTitle}>Drop skill package here</div>
                <div className={styles.dropSub}>
                  Accepts .zip, .skill, or .rar containing SKILL.md
                </div>
              </div>
            )}

            {/* Header */}
            <div className={styles.header}>
              <div className={styles.headerTop}>
                <h2 className={styles.title}>Skill Library</h2>
                <button className={styles.closeBtn} onClick={handleClose} type="button" aria-label="Close">
                  <X size={16} />
                </button>
              </div>

              {/* Mode toggle */}
              <div className={styles.modeToggle}>
                {(Object.keys(MODE_LABELS) as SkillLibraryMode[]).map((mode) => (
                  <button
                    key={mode}
                    className={styles.modeBtn}
                    data-active={skillConfig.mode === mode}
                    onClick={() => setSkillMode(mode)}
                    type="button"
                  >
                    {MODE_LABELS[mode]}
                  </button>
                ))}
              </div>

              {/* Strategy note */}
              <div className={styles.strategyNote}>
                <Zap size={12} />
                <span>
                  {skillConfig.strategy === 'single_pass' ? 'Single-pass' : 'Two-pass'} strategy
                </span>
                <button
                  className={styles.strategyToggle}
                  onClick={() => setSkillStrategy(skillConfig.strategy === 'single_pass' ? 'two_pass' : 'single_pass')}
                  type="button"
                >
                  Switch
                </button>
                {tokenEst > 0 && (
                  <span style={{ marginLeft: 'auto' }}>~{tokenEst.toLocaleString()} tokens</span>
                )}
              </div>
            </div>

            {/* Search */}
            <div className={styles.searchRow}>
              <input
                className={styles.searchInput}
                type="text"
                placeholder="Search skills…"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                aria-label="Search skills"
              />
            </div>

            {uploadError && (
              <div className={styles.uploadError} role="alert">
                <AlertCircle size={15} style={{ flexShrink: 0, marginTop: 2 }} />
                <span className={styles.uploadErrorText}>{uploadError}</span>
                <button
                  type="button"
                  className={styles.uploadErrorClose}
                  onClick={() => setUploadError(null)}
                  aria-label="Dismiss upload error"
                >
                  <X size={13} />
                </button>
              </div>
            )}

            {/* Skill list */}
            <div
              className={styles.skillList}
              data-disabled={skillConfig.mode === 'disabled' ? true : undefined}
            >
              <div className={skillConfig.mode === 'disabled' ? styles.disabledOverlay : undefined}>
                {filteredCustomSkills.length > 0 && (
                  <div className={styles.categoryGroup}>
                    <div className={styles.categoryHeader}>Uploaded &amp; Custom</div>
                    {filteredCustomSkills.map((cs) => (
                      <div
                        key={cs.id}
                        className={styles.customCard}
                        data-disabled={!cs.enabled}
                      >
                        <SkillIcon skillId={cs.id} size={18} framed />
                        <div className={styles.customBody}>
                          <span className={styles.customName}>{cs.name}</span>
                          {cs.description && (
                            <span className={styles.customDesc}>{cs.description}</span>
                          )}
                        </div>
                        <div className={styles.customActions}>
                          {cs.files && cs.files.length > 0 && (
                            <button
                              type="button"
                              className={styles.filesBtn}
                              onClick={() => setInspectingFilesSkill(cs)}
                              title={`Inspect ${cs.files.length} supporting file(s)`}
                              aria-label={`Inspect supporting files for ${cs.name}`}
                            >
                              <Folder size={12} />
                              <span>{cs.files.length}</span>
                            </button>
                          )}
                          <button
                            type="button"
                            className={styles.iconBtn}
                            onClick={() => setEditingCustomSkill(cs)}
                            aria-label={`Edit ${cs.name}`}
                          >
                            <Edit3 size={13} />
                          </button>
                          <button
                            type="button"
                            className={styles.iconBtn}
                            onClick={() => {
                              removeSkill({ id: cs.id }).then(() =>
                                showToast(`${cs.name} removed.`)
                              ).catch(() => {});
                            }}
                            aria-label={`Delete ${cs.name}`}
                          >
                            <Trash2 size={13} />
                          </button>
                          <button
                            type="button"
                            className={styles.customToggle}
                            data-on={cs.enabled}
                            onClick={() => {
                              setSkillEnabled({ id: cs.id, enabled: !cs.enabled }).catch(() => {});
                            }}
                            aria-label={cs.enabled ? `Disable ${cs.name}` : `Enable ${cs.name}`}
                          />
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                {grouped.size === 0 && filteredCustomSkills.length === 0 && (
                  <div className={styles.emptyState}>
                    {search ? 'No matching skills' : 'No skills available'}
                  </div>
                )}
                {Array.from(grouped.entries()).map(([category, categorySkills]) => (
                  <div key={category} className={styles.categoryGroup}>
                    <div className={styles.categoryHeader}>{CATEGORY_LABELS[category]}</div>
                    {categorySkills.map((skill) => (
                      <SkillCard
                        key={skill.id}
                        skill={skill}
                        mode={skillConfig.mode}
                        isCustomSelected={skillConfig.customSelection.includes(skill.id)}
                        onInspectFiles={(s) => setInspectingFilesSkill(s)}
                      />
                    ))}
                  </div>
                ))}
              </div>
            </div>

            {/* Footer */}
            <div className={styles.footer}>
              <span className={styles.footerStats}>
                {totalSkillsCount} skills · {enabledCount} enabled
              </span>
              <div className={styles.footerActions}>
                <button
                  className={styles.createBtn}
                  onClick={() => fileInputRef.current?.click()}
                  disabled={uploading}
                  type="button"
                >
                  <Upload size={14} />
                  {uploading ? 'Importing…' : 'Upload (.zip/.rar)'}
                </button>
                <button
                  className={styles.createBtn}
                  onClick={() => setSkillEditorOpen(true, null)}
                  type="button"
                >
                  <Plus size={14} />
                  New Skill
                </button>
              </div>
            </div>
          </motion.div>
        </motion.div>
        )}
      </AnimatePresence>

      {/* Editor modals */}
      {skillEditorOpen && <SkillEditor />}
      {editingCustomSkill && (
        <SkillEditor
          customSkill={editingCustomSkill}
          onSaveCustom={handleSaveCustomSkill}
          onClose={() => setEditingCustomSkill(null)}
        />
      )}
      <SkillFilesModal
        open={inspectingFilesSkill !== null}
        onOpenChange={(isOpen) => {
          if (!isOpen) setInspectingFilesSkill(null);
        }}
        skill={inspectingFilesSkill}
      />
    </>,
    document.body
  );
}
