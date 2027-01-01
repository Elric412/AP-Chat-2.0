import { useCallback, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  BookOpen,
  FileArchive,
  Folder,
  Plus,
  Search,
  Trash2,
  Upload,
  X,
  Zap,
} from 'lucide-react';
import { SegmentedTabs, type SegmentedTabItem } from '../workspace/SegmentedTabs';
import { SkillCard } from '../skills/SkillCard';
import { SkillEditor } from '../skills/SkillEditor';
import { SkillIcon } from '../skills/SkillIcon';
import { SkillFilesModal } from '../whirl/skill-files-modal';
import { useAppStore } from '../../store';
import { useCustomSkills, type CustomSkill } from '../../lib/custom-skills';
import { uploadSkillArchive } from '../../lib/skill-uploader';
import { errorText } from '../../lib/integrations-data';
import { showToast } from '../../lib/toasts';
import type { SkillCategory, SkillLibraryMode } from '../../types/skills';
import styles from './SkillsWorkspace.module.css';

const MODE_TABS: ReadonlyArray<SegmentedTabItem<SkillLibraryMode>> = [
  { id: 'disabled', label: 'Disabled' },
  { id: 'all', label: 'All skills' },
  { id: 'custom', label: 'Custom selection' },
];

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

export function SkillsWorkspace(): JSX.Element {
  const skillConfig = useAppStore((s) => s.skillConfig);
  const setSkillMode = useAppStore((s) => s.setSkillMode);
  const setSkillStrategy = useAppStore((s) => s.setSkillStrategy);
  const skills = useAppStore((s) => s.skills);
  const setSkillEditorOpen = useAppStore((s) => s.setSkillEditorOpen);
  const skillEditorOpen = useAppStore((s) => s.skillEditorOpen);
  const getSkillTokenEstimate = useAppStore((s) => s.getSkillTokenEstimate);

  const [search, setSearch] = useState('');
  const [selectedCategory, setSelectedCategory] = useState<'all' | SkillCategory>('all');
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [isDragOver, setIsDragOver] = useState(false);
  const [inspectingFilesSkill, setInspectingFilesSkill] = useState<CustomSkill | null>(null);
  const dragDepthRef = useRef(0);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const {
    skills: customSkills,
    setSkillEnabled,
    removeSkill,
    registerImportedSkill,
    refreshSkills,
  } = useCustomSkills();

  const filteredCustomSkills = useMemo(() => {
    const list = customSkills ?? [];
    if (!search.trim()) return list;
    const q = search.toLowerCase();
    return list.filter(
      (s) =>
        s.name.toLowerCase().includes(q) ||
        (s.description && s.description.toLowerCase().includes(q)),
    );
  }, [customSkills, search]);

  const filteredSkills = useMemo(() => {
    const q = search.trim().toLowerCase();
    return skills.filter((s) => {
      if (selectedCategory !== 'all' && s.category !== selectedCategory) return false;
      if (!q) return true;
      return (
        s.name.toLowerCase().includes(q) ||
        s.tags.some((t) => t.toLowerCase().includes(q)) ||
        s.category.toLowerCase().includes(q)
      );
    });
  }, [skills, search, selectedCategory]);

  const availableCategories = useMemo(() => {
    const present = new Set<SkillCategory>();
    for (const skill of skills) present.add(skill.category);
    const items: Array<SegmentedTabItem<'all' | SkillCategory>> = [{ id: 'all', label: 'All' }];
    (Object.keys(CATEGORY_LABELS) as SkillCategory[]).forEach((cat) => {
      if (present.has(cat)) items.push({ id: cat, label: CATEGORY_LABELS[cat] });
    });
    return items;
  }, [skills]);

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
              `Imported "${res.skill.name}" (${res.fileCount} file${res.fileCount === 1 ? '' : 's'}).`,
            );
          } catch (err: unknown) {
            const msg = errorText(
              err,
              `Failed to import "${file.name}". Archive must be a valid .zip, .skill, or .rar containing SKILL.md.`,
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
    [registerImportedSkill, refreshSkills],
  );

  const handleFileChange = useCallback(
    async (e: React.ChangeEvent<HTMLInputElement>) => {
      const files = e.target.files ? Array.from(e.target.files) : [];
      if (files.length === 0) return;
      await processUploads(files);
      if (fileInputRef.current) fileInputRef.current.value = '';
    },
    [processUploads],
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
    [processUploads],
  );

  return (
    <div
      className={styles.root}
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
          <div className={styles.dropSub}>Accepts .zip, .skill, or .rar containing SKILL.md</div>
        </div>
      )}

      <div className={styles.controlStrip}>
        <div className={styles.controlLeft}>
          <SegmentedTabs
            tabs={MODE_TABS}
            value={skillConfig.mode}
            onChange={setSkillMode}
            layoutId="skills-mode-tabs"
            size="compact"
            ariaLabel="Skill injection mode"
          />
          <div className={styles.strategyNote}>
            <Zap size={13} aria-hidden="true" />
            <span>{skillConfig.strategy === 'single_pass' ? 'Single-pass' : 'Two-pass'}</span>
            <button
              type="button"
              className={styles.strategyToggle}
              onClick={() => setSkillStrategy(skillConfig.strategy === 'single_pass' ? 'two_pass' : 'single_pass')}
            >
              Switch
            </button>
            {tokenEst > 0 && (
              <span className={styles.tokenBadge}>~{tokenEst.toLocaleString()} tokens</span>
            )}
          </div>
        </div>

        <div className={styles.controlActions}>
          <button
            type="button"
            className={styles.ghostBtn}
            onClick={() => fileInputRef.current?.click()}
            disabled={uploading}
          >
            <Upload size={14} aria-hidden="true" />
            {uploading ? 'Importing…' : 'Upload (.zip/.rar)'}
          </button>
          <button
            type="button"
            className={styles.primaryBtn}
            onClick={() => setSkillEditorOpen(true, null)}
          >
            <Plus size={14} aria-hidden="true" />
            New skill
          </button>
        </div>
      </div>

      <div className={styles.filterBar}>
        <label className={styles.searchWrap}>
          <Search size={13} className={styles.searchIcon} aria-hidden="true" />
          <input
            className={styles.searchInput}
            type="text"
            placeholder="Search skills by name, tag, or category…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            aria-label="Search skills"
          />
        </label>
        <span className={styles.stats}>
          {totalSkillsCount} skills · {enabledCount} enabled
        </span>
      </div>

      {availableCategories.length > 2 && (
        <div className={styles.categoryRow}>
          <SegmentedTabs
            tabs={availableCategories}
            value={selectedCategory}
            onChange={setSelectedCategory}
            layoutId="skills-category-tabs"
            size="compact"
            ariaLabel="Filter skills by category"
          />
        </div>
      )}

      {uploadError && (
        <div className={styles.uploadError} role="alert">
          <AlertCircle size={15} style={{ flexShrink: 0, marginTop: 1 }} />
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

      {skillConfig.mode === 'disabled' && (
        <div className={styles.disabledBanner}>
          Skills are currently disabled. Switch mode above to <strong>All skills</strong> or{' '}
          <strong>Custom selection</strong> to inject instructions into conversations.
        </div>
      )}

      <div className={styles.skillSections} data-disabled={skillConfig.mode === 'disabled' ? true : undefined}>
        {filteredCustomSkills.length > 0 && selectedCategory === 'all' && (
          <section className={styles.categoryGroup}>
            <div className={styles.categoryHeader}>
              <span>Uploaded &amp; Custom</span>
              <span>{filteredCustomSkills.length}</span>
            </div>
            <div className={styles.grid}>
              {filteredCustomSkills.map((cs) => (
                <div
                  key={cs.id}
                  className={styles.customCard}
                  data-disabled={!cs.enabled}
                >
                  <SkillIcon skillId={cs.id} size={18} framed />
                  <div className={styles.customBody}>
                    <span className={styles.customName}>{cs.name}</span>
                    {cs.description && <span className={styles.customDesc}>{cs.description}</span>}
                  </div>
                  <div className={styles.customActions}>
                    {cs.files && cs.files.length > 0 && (
                      <button
                        type="button"
                        className={styles.filesBtn}
                        onClick={() => setInspectingFilesSkill(cs)}
                        title={`Inspect ${cs.files.length} companion file(s)`}
                      >
                        <Folder size={12} />
                        <span>{cs.files.length}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      className={styles.iconBtn}
                      onClick={() => {
                        removeSkill({ id: cs.id }).then(() => showToast(`${cs.name} removed.`)).catch(() => {});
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
          </section>
        )}

        {grouped.size === 0 && (selectedCategory !== 'all' || filteredCustomSkills.length === 0) && (
          <div className={styles.emptyStage}>
            <BookOpen size={22} aria-hidden="true" />
            <h3>{search ? 'No matching skills' : 'No skills in this view'}</h3>
            <p>
              Upload a <code>.zip</code>, <code>.skill</code>, or <code>.rar</code> package containing <code>SKILL.md</code>, or author a custom skill directly.
            </p>
          </div>
        )}

        {Array.from(grouped.entries()).map(([category, categorySkills]) => (
          <section key={category} className={styles.categoryGroup}>
            <div className={styles.categoryHeader}>
              <span>{CATEGORY_LABELS[category]}</span>
              <span>{categorySkills.length}</span>
            </div>
            <div className={styles.grid}>
              {categorySkills.map((skill) => (
                <SkillCard
                  key={skill.id}
                  skill={skill}
                  mode={skillConfig.mode}
                  isCustomSelected={skillConfig.customSelection.includes(skill.id)}
                />
              ))}
            </div>
          </section>
        ))}
      </div>

      {skillEditorOpen && <SkillEditor />}
      <SkillFilesModal
        open={inspectingFilesSkill !== null}
        onOpenChange={(isOpen) => {
          if (!isOpen) setInspectingFilesSkill(null);
        }}
        skill={inspectingFilesSkill}
      />
    </div>
  );
}
