"use client";

import { useState, useRef, useMemo } from "react";
import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronRight,
  FileArchive,
  FolderOpen,
  Pencil,
  Plus,
  Search,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { SegmentedTabs, type SegmentedTabItem } from "@/components/workspace/SegmentedTabs";
import { useCustomSkills, type CustomSkill } from "@/lib/custom-skills";
import { errorText } from "@/lib/integrations-data";
import { getAnimSpeedProfile, getWorkspaceMotion } from "@/lib/motion";
import { uploadSkillArchive } from "@/lib/skill-uploader";
import { showToast } from "@/lib/toasts";
import { useAppStore } from "@/store";
import type { Skill, SkillCategory, SkillLibraryMode, SkillSelectionStrategy } from "@/types/skills";
import { SkillIcon } from "../skills/SkillIcon";
import { CustomSkillForm } from "./custom-skill-form";
import { SkillFilesModal } from "./skill-files-modal";
import settingsStyles from "@/pages/SettingsPage.module.css";
import styles from "./SkillsCard.module.css";

type Confirming =
  | { kind: "builtin"; item: Skill }
  | { kind: "custom"; item: CustomSkill };

type CategoryFilter = "all" | "custom" | SkillCategory;

const MODE_TABS: ReadonlyArray<SegmentedTabItem<SkillLibraryMode>> = [
  { id: "all", label: "All Skills" },
  { id: "custom", label: "Custom" },
  { id: "disabled", label: "Disabled" },
];

const STRATEGY_TABS: ReadonlyArray<SegmentedTabItem<SkillSelectionStrategy>> = [
  { id: "single_pass", label: "Single-pass" },
  { id: "two_pass", label: "Two-pass" },
];

const CATEGORY_LABELS: Record<SkillCategory, string> = {
  frontend: "Frontend",
  backend: "Backend",
  data: "Data",
  devops: "DevOps",
  design: "Design",
  writing: "Writing",
  analysis: "Analysis",
  security: "Security",
  mobile: "Mobile",
  general: "General",
};

function estimateSkillTokens(instructions: string): number {
  return Math.max(12, Math.round(instructions.length / 4));
}

export function SkillsCard() {
  const skills = useAppStore((s) => s.skills);
  const skillConfig = useAppStore((s) => s.skillConfig);
  const setSkillMode = useAppStore((s) => s.setSkillMode);
  const setSkillStrategy = useAppStore((s) => s.setSkillStrategy);
  const toggleSkillEnabled = useAppStore((s) => s.toggleSkillEnabled);
  const toggleSkillCustomSelection = useAppStore((s) => s.toggleSkillCustomSelection);
  const getSkillTokenEstimate = useAppStore((s) => s.getSkillTokenEstimate);
  const animSpeed = useAppStore((s) => s.animSpeed);
  const reduced = useReducedMotion();

  const motionPresets = useMemo(
    () => getWorkspaceMotion(reduced ? "instant" : animSpeed),
    [animSpeed, reduced],
  );
  const profile = getAnimSpeedProfile(animSpeed);
  const isInstant = Boolean(reduced) || animSpeed === "instant";

  const {
    skills: customSkills,
    addSkill,
    updateSkill,
    setSkillEnabled,
    removeSkill,
    registerImportedSkill,
    refreshSkills,
  } = useCustomSkills();

  const [search, setSearch] = useState("");
  const [categoryFilter, setCategoryFilter] = useState<CategoryFilter>("all");
  const [editing, setEditing] = useState<string | null>(null);
  const [expandedBuiltinId, setExpandedBuiltinId] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<Confirming | null>(null);
  const [inspectingFilesSkill, setInspectingFilesSkill] = useState<CustomSkill | null>(null);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [isDragOver, setIsDragOver] = useState(false);
  const dragDepthRef = useRef(0);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const customList = useMemo(() => customSkills ?? [], [customSkills]);
  const builtinList = useMemo(() => skills.filter((s) => s.isBuiltin), [skills]);
  const loading = customSkills === undefined;

  const categoryTabs = useMemo(() => {
    const tabs: SegmentedTabItem<CategoryFilter>[] = [
      { id: "all", label: "All", count: builtinList.length + customList.length },
    ];
    if (customList.length > 0) {
      tabs.push({ id: "custom", label: "Custom", count: customList.length });
    }
    const counts = new Map<SkillCategory, number>();
    for (const skill of builtinList) {
      counts.set(skill.category, (counts.get(skill.category) ?? 0) + 1);
    }
    for (const [cat, label] of Object.entries(CATEGORY_LABELS) as Array<[SkillCategory, string]>) {
      const count = counts.get(cat) ?? 0;
      if (count > 0) {
        tabs.push({ id: cat, label, count });
      }
    }
    return tabs;
  }, [builtinList, customList.length]);

  const query = search.trim().toLowerCase();

  const filteredCustomSkills = useMemo(() => {
    if (categoryFilter !== "all" && categoryFilter !== "custom") return [];
    if (!query) return customList;
    return customList.filter(
      (s) =>
        s.name.toLowerCase().includes(query) ||
        (s.description?.toLowerCase().includes(query) ?? false),
    );
  }, [customList, categoryFilter, query]);

  const filteredBuiltinSkills = useMemo(() => {
    if (categoryFilter === "custom") return [];
    return builtinList.filter((s) => {
      if (categoryFilter !== "all" && s.category !== categoryFilter) return false;
      if (!query) return true;
      return (
        s.name.toLowerCase().includes(query) ||
        s.description.toLowerCase().includes(query) ||
        s.category.toLowerCase().includes(query) ||
        s.tags.some((t) => t.toLowerCase().includes(query))
      );
    });
  }, [builtinList, categoryFilter, query]);

  const activeBuiltinCount = useMemo(() => {
    if (skillConfig.mode === "disabled") return 0;
    if (skillConfig.mode === "all") return builtinList.filter((s) => s.enabled).length;
    return builtinList.filter((s) => s.enabled && skillConfig.customSelection.includes(s.id)).length;
  }, [builtinList, skillConfig.mode, skillConfig.customSelection]);

  const activeCustomCount = customList.filter((s) => s.enabled).length;
  const totalSkillsCount = builtinList.length + customList.length;
  const activeTotalCount = activeBuiltinCount + activeCustomCount;
  const tokenEstimate = skillConfig.mode !== "disabled" ? getSkillTokenEstimate() : 0;

  const toggleBuiltin = (item: Skill) => {
    const nextEnabled = !item.enabled;
    toggleSkillEnabled(item.id);
    showToast(`${item.name} ${nextEnabled ? "enabled" : "disabled"}.`);
  };

  const toggleCustom = (item: CustomSkill, nextEnabled: boolean) => {
    setSkillEnabled({ id: item.id, enabled: nextEnabled }).catch((error: unknown) =>
      showToast(errorText(error, "Couldn't update that skill. Try again.")),
    );
  };

  const confirmRemove = (target: Confirming) => {
    if (target.kind === "custom") {
      removeSkill({ id: target.item.id })
        .then(() => showToast(`${target.item.name} removed.`))
        .catch((error: unknown) =>
          showToast(errorText(error, "Couldn't remove that skill. Try again.")),
        );
    } else {
      toggleSkillEnabled(target.item.id);
      showToast(`${target.item.name} disabled.`);
    }
  };

  const processUploads = async (files: File[]) => {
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
            `Imported "${res.skill.name}" (${res.fileCount} file${res.fileCount === 1 ? "" : "s"}).`,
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
        const combined = errors.join(" ");
        setUploadError(combined);
        showToast(combined);
      }
    } finally {
      setUploading(false);
    }
  };

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files ? Array.from(e.target.files) : [];
    if (files.length === 0) return;
    await processUploads(files);
    if (fileInputRef.current) fileInputRef.current.value = "";
  };

  const handleDragEnter = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current += 1;
    setIsDragOver(true);
  };

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
  };

  const handleDragLeave = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setIsDragOver(false);
  };

  const handleDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current = 0;
    setIsDragOver(false);
    const files = e.dataTransfer.files ? Array.from(e.dataTransfer.files) : [];
    if (files.length > 0) await processUploads(files);
  };

  const noResults =
    !loading &&
    filteredCustomSkills.length === 0 &&
    filteredBuiltinSkills.length === 0;

  return (
    <div className={styles.root}>
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept=".zip,.skill,.rar,application/zip,application/x-zip-compressed,application/vnd.rar,application/x-rar-compressed"
        style={{ display: "none" }}
        onChange={handleFileChange}
      />

      <div className={styles.sectionBlock}>
        <div className={styles.postureHeader}>
          <div className={styles.postureTitleGroup}>
            <h3 className={styles.postureTitle}>Skills Library</h3>
            <p className={styles.postureSub}>
              Instruction packs and multi-file toolkits loaded on demand when a turn needs specialized rules.
            </p>
          </div>
          <span className={styles.summaryMeta}>
            <span
              className={styles.summaryDot}
              data-paused={skillConfig.mode === "disabled"}
              aria-hidden="true"
            />
            {activeTotalCount}/{totalSkillsCount} active ·{" "}
            {skillConfig.mode === "disabled"
              ? "Injection paused"
              : `~${tokenEstimate.toLocaleString()} tok catalog`}
          </span>
        </div>

        <div className={styles.postureGrid}>
          <div className={styles.controlCard}>
            <div>
              <div className={styles.controlLabel}>Injection mode</div>
              <div className={styles.controlHint}>
                {skillConfig.mode === "all" &&
                  "Every enabled skill is available for automatic or @mention selection."}
                {skillConfig.mode === "custom" &&
                  "Only skills marked Included below participate in prompt routing."}
                {skillConfig.mode === "disabled" &&
                  "Skill catalogs are withheld from model prompts across chats."}
              </div>
            </div>
            <SegmentedTabs
              size="compact"
              layoutId="settings-skills-mode"
              ariaLabel="Skill library injection mode"
              value={skillConfig.mode}
              onChange={(mode) => setSkillMode(mode)}
              tabs={MODE_TABS}
            />
          </div>

          <div className={styles.controlCard}>
            <div>
              <div className={styles.controlLabel}>Resolution strategy</div>
              <div className={styles.controlHint}>
                {skillConfig.strategy === "single_pass"
                  ? "Single-pass matches relevant skills directly in one lightweight step."
                  : "Two-pass ranks candidate descriptions first, then loads full instructions."}
              </div>
            </div>
            <SegmentedTabs
              size="compact"
              layoutId="settings-skills-strategy"
              ariaLabel="Skill selection strategy"
              value={skillConfig.strategy}
              onChange={(strategy) => setSkillStrategy(strategy)}
              tabs={STRATEGY_TABS}
            />
          </div>
        </div>
      </div>

      <div className={styles.sectionBlock}>
        <div className={styles.toolbar}>
          <div className={styles.searchWrap}>
            <Search size={14} className={styles.searchIcon} aria-hidden="true" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search skills by name, category, or tag"
              aria-label="Search skills"
              className={styles.searchInput}
            />
            {search && (
              <button
                type="button"
                className={styles.clearSearchBtn}
                onClick={() => setSearch("")}
                aria-label="Clear search"
              >
                <X size={13} aria-hidden="true" />
              </button>
            )}
          </div>

          <div className={styles.toolbarActions}>
            <button
              type="button"
              className={styles.btnSecondary}
              onClick={() => fileInputRef.current?.click()}
              disabled={uploading}
            >
              {uploading ? (
                <>
                  <Spinner size={13} />
                  <span>Importing…</span>
                </>
              ) : (
                <>
                  <Upload size={13} aria-hidden="true" />
                  <span>Upload archive</span>
                </>
              )}
            </button>
            <button
              type="button"
              className={styles.btnPrimary}
              onClick={() => setEditing(editing === "new" ? null : "new")}
            >
              {editing === "new" ? (
                <>
                  <X size={13} aria-hidden="true" />
                  <span>Close editor</span>
                </>
              ) : (
                <>
                  <Plus size={13} aria-hidden="true" />
                  <span>New skill</span>
                </>
              )}
            </button>
          </div>
        </div>

        <SegmentedTabs
          size="compact"
          layoutId="settings-skills-category"
          ariaLabel="Filter skills by category"
          value={categoryFilter}
          onChange={(next) => setCategoryFilter(next)}
          tabs={categoryTabs}
        />

        <AnimatePresence initial={false}>
          {uploadError && (
            <motion.div
              key="skill-upload-error"
              role="alert"
              className={styles.errorBanner}
              initial={isInstant ? false : { opacity: 0, y: -4 }}
              animate={{ opacity: 1, y: 0 }}
              exit={isInstant ? { opacity: 0 } : { opacity: 0, y: -4 }}
              transition={{ duration: isInstant ? 0.001 : 0.16, ease: profile.easeOut }}
            >
              <AlertCircle size={15} style={{ marginTop: 2, flexShrink: 0 }} aria-hidden="true" />
              <span style={{ flex: 1 }}>{uploadError}</span>
              <button
                type="button"
                onClick={() => setUploadError(null)}
                aria-label="Dismiss upload error"
                className={styles.errorDismiss}
              >
                <X size={13} aria-hidden="true" />
              </button>
            </motion.div>
          )}
        </AnimatePresence>

        {skillConfig.mode === "disabled" && (
          <div className={styles.pausedNote}>
            <span>Skill injection is paused. Switch mode above to activate these packs in chat.</span>
            <button
              type="button"
              className={settingsStyles.actionBtnSmall}
              onClick={() => setSkillMode("all")}
            >
              Enable All
            </button>
          </div>
        )}

        <div
          onDragEnter={handleDragEnter}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
          className={styles.libraryShell}
          data-drag-over={isDragOver}
        >
          <AnimatePresence>
            {isDragOver && (
              <motion.div
                key="drop-overlay"
                className={styles.dropOverlay}
                initial={isInstant ? false : { opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                transition={{ duration: isInstant ? 0.001 : 0.14, ease: profile.easeOut }}
              >
                <FileArchive size={30} style={{ color: "var(--color-info)" }} aria-hidden="true" />
                <div className={styles.dropTitle}>Drop skill package to import</div>
                <div className={styles.dropSub}>
                  Supports .zip, .skill, or .rar containing SKILL.md and companion files
                </div>
              </motion.div>
            )}
          </AnimatePresence>

          <AnimatePresence initial={false}>
            {editing === "new" && (
              <motion.div
                key="new-custom-skill"
                className={styles.formWrap}
                style={{ overflow: "hidden" }}
                initial={motionPresets.disclosure.initial}
                animate={motionPresets.disclosure.animate}
                exit={motionPresets.disclosure.exit}
              >
                <CustomSkillForm
                  onSave={async (args) => {
                    await addSkill(args);
                    showToast(`Skill "${args.name}" added.`);
                  }}
                  onCancel={() => setEditing(null)}
                />
              </motion.div>
            )}
          </AnimatePresence>

          {loading ? (
            <div>
              {Array.from({ length: 4 }).map((_, i) => (
                <div key={i} className={styles.skeletonRow}>
                  <Skeleton className="size-8 shrink-0 rounded-[8px]" />
                  <div className={styles.skeletonText}>
                    <div className={styles.skeletonTitleLine}>
                      <Skeleton className="h-[17px] w-28" />
                      <Skeleton className="h-[14px] w-24" />
                    </div>
                    <div className={styles.skeletonDescLines}>
                      <Skeleton className="h-[13px] w-[78%] max-w-[420px]" />
                      <Skeleton className="h-[13px] w-[52%] max-w-[260px]" />
                    </div>
                  </div>
                  <div className={styles.skeletonActions}>
                    <Skeleton className="size-[34px] rounded-[8px]" />
                    <Skeleton className="h-6 w-10 rounded-full" />
                  </div>
                </div>
              ))}
            </div>
          ) : noResults && editing !== "new" ? (
            <div className={styles.emptyState}>
              <p className={styles.emptyTitle}>
                {totalSkillsCount === 0
                  ? "No skills added yet"
                  : "No skills match your filter"}
              </p>
              <p className={styles.emptyDesc}>
                {totalSkillsCount === 0
                  ? "Write a custom skill or drop a .zip/.skill/.rar package here."
                  : "Clear your search or switch category to view available skills."}
              </p>
              {(search || categoryFilter !== "all") && (
                <button
                  type="button"
                  className={styles.btnSecondary}
                  onClick={() => {
                    setSearch("");
                    setCategoryFilter("all");
                  }}
                >
                  Clear filters
                </button>
              )}
            </div>
          ) : (
            <>
              {filteredCustomSkills.length > 0 && (
                <div className={styles.groupSection}>
                  <div className={styles.groupHeader}>
                    <span className={styles.groupLabel}>Custom &amp; Uploaded</span>
                    <span className={styles.groupCount}>
                      {filteredCustomSkills.filter((s) => s.enabled).length}/{filteredCustomSkills.length} enabled
                    </span>
                  </div>
                  <div className={styles.skillList}>
                    {filteredCustomSkills.map((item) => {
                      const isEditingRow = editing === item.id;
                      const fileCount = item.files?.length ?? 0;
                      return (
                        <div
                          key={item.id}
                          className={styles.skillRow}
                          data-enabled={item.enabled}
                        >
                          <div className={styles.skillRowMain}>
                            <div className={styles.skillIdentity}>
                              <SkillIcon skillId={item.id} icon="custom-core" size={18} framed />
                              <div className={styles.skillText}>
                                <div className={styles.skillTitleLine}>
                                  <span className={styles.skillName}>{item.name}</span>
                                  <span className={styles.skillMeta}>
                                    Custom
                                    {fileCount > 0 ? ` · ${fileCount} file${fileCount === 1 ? "" : "s"}` : ""}
                                    {` · ~${estimateSkillTokens(item.instructions)} tok`}
                                  </span>
                                </div>
                                {item.description && (
                                  <span className={styles.skillDesc}>{item.description}</span>
                                )}
                              </div>
                            </div>

                            <div className={styles.skillActions}>
                              {fileCount > 0 && (
                                <button
                                  type="button"
                                  className={styles.iconBtn}
                                  onClick={() => setInspectingFilesSkill(item)}
                                  title={`Inspect ${fileCount} companion files`}
                                  aria-label={`Inspect files for ${item.name}`}
                                >
                                  <FolderOpen size={14} aria-hidden="true" />
                                  <span>{fileCount}</span>
                                </button>
                              )}
                              <button
                                type="button"
                                className={styles.iconBtn}
                                aria-label={`Edit ${item.name}`}
                                aria-expanded={isEditingRow}
                                onClick={() => setEditing(isEditingRow ? null : item.id)}
                                title="Edit skill"
                              >
                                <Pencil size={14} aria-hidden="true" />
                              </button>
                              <button
                                type="button"
                                className={`${styles.iconBtn} ${styles.iconBtnDanger}`}
                                aria-label={`Delete ${item.name}`}
                                onClick={() => setConfirming({ kind: "custom", item })}
                                title="Delete skill"
                              >
                                <Trash2 size={14} aria-hidden="true" />
                              </button>
                              <button
                                type="button"
                                role="switch"
                                aria-checked={item.enabled}
                                aria-label={`Toggle ${item.name}`}
                                className={settingsStyles.toggle}
                                data-on={item.enabled}
                                onClick={() => toggleCustom(item, !item.enabled)}
                              >
                                <span className={settingsStyles.toggleDot} />
                              </button>
                            </div>
                          </div>

                          <AnimatePresence initial={false}>
                            {isEditingRow && (
                              <motion.div
                                key={`edit-${item.id}`}
                                className={styles.rowFormBox}
                                style={{ overflow: "hidden" }}
                                initial={motionPresets.disclosure.initial}
                                animate={motionPresets.disclosure.animate}
                                exit={motionPresets.disclosure.exit}
                              >
                                <CustomSkillForm
                                  skill={item}
                                  onSave={async (args) => {
                                    await updateSkill({
                                      id: item.id,
                                      name: args.name,
                                      description: args.description ?? "",
                                      instructions: args.instructions,
                                    });
                                    showToast(`Skill "${args.name}" updated.`);
                                  }}
                                  onCancel={() => setEditing(null)}
                                />
                              </motion.div>
                            )}
                          </AnimatePresence>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {filteredBuiltinSkills.length > 0 && (
                <div className={styles.groupSection}>
                  <div className={styles.groupHeader}>
                    <span className={styles.groupLabel}>Built-in Library</span>
                    <span className={styles.groupCount}>
                      {filteredBuiltinSkills.filter((s) => s.enabled).length}/{filteredBuiltinSkills.length} enabled
                    </span>
                  </div>
                  <div className={styles.skillList}>
                    {filteredBuiltinSkills.map((item) => {
                      const isExpanded = expandedBuiltinId === item.id;
                      const isIncludedInCustom = skillConfig.customSelection.includes(item.id);
                      const fileCount = item.files?.length ?? 0;
                      const rowEffective =
                        skillConfig.mode === "disabled"
                          ? false
                          : skillConfig.mode === "custom"
                            ? item.enabled && isIncludedInCustom
                            : item.enabled;

                      return (
                        <div
                          key={item.id}
                          className={styles.skillRow}
                          data-enabled={rowEffective}
                        >
                          <div className={styles.skillRowMain}>
                            <div className={styles.skillIdentity}>
                              <SkillIcon
                                icon={item.icon}
                                skillId={item.id}
                                category={item.category}
                                size={22}
                                framed
                              />
                              <div className={styles.skillText}>
                                <div className={styles.skillTitleLine}>
                                  <span className={styles.skillName}>{item.name}</span>
                                  <span className={styles.skillMeta}>
                                    {CATEGORY_LABELS[item.category] ?? item.category}
                                    {fileCount > 0 ? ` · ${fileCount} refs` : ""}
                                    {` · ~${estimateSkillTokens(item.instructions)} tok`}
                                  </span>
                                </div>
                                <span className={styles.skillDesc}>{item.description}</span>
                              </div>
                            </div>

                            <div className={styles.skillActions}>
                              {skillConfig.mode === "custom" && item.enabled && (
                                <button
                                  type="button"
                                  className={styles.includeBtn}
                                  aria-pressed={isIncludedInCustom}
                                  onClick={() => toggleSkillCustomSelection(item.id)}
                                >
                                  {isIncludedInCustom && <Check size={11} aria-hidden="true" />}
                                  <span>{isIncludedInCustom ? "Included" : "Include"}</span>
                                </button>
                              )}
                              <button
                                type="button"
                                className={styles.iconBtn}
                                aria-label={`Inspect ${item.name}`}
                                aria-expanded={isExpanded}
                                onClick={() => setExpandedBuiltinId(isExpanded ? null : item.id)}
                                title={isExpanded ? "Hide instructions" : "Preview instructions"}
                              >
                                {isExpanded ? (
                                  <ChevronDown size={14} aria-hidden="true" />
                                ) : (
                                  <ChevronRight size={14} aria-hidden="true" />
                                )}
                              </button>
                              <button
                                type="button"
                                role="switch"
                                aria-checked={item.enabled}
                                aria-label={`Toggle ${item.name}`}
                                className={settingsStyles.toggle}
                                data-on={item.enabled}
                                onClick={() => toggleBuiltin(item)}
                              >
                                <span className={settingsStyles.toggleDot} />
                              </button>
                            </div>
                          </div>

                          <AnimatePresence initial={false}>
                            {isExpanded && (
                              <motion.div
                                key={`preview-${item.id}`}
                                className={styles.previewBox}
                                style={{ overflow: "hidden" }}
                                initial={motionPresets.disclosure.initial}
                                animate={motionPresets.disclosure.animate}
                                exit={motionPresets.disclosure.exit}
                              >
                                {item.tags.length > 0 && (
                                  <span className={styles.skillMeta}>
                                    Tags: {item.tags.join(" · ")}
                                  </span>
                                )}
                                <pre className={styles.previewPre}>
                                  {item.instructions.slice(0, 1200)}
                                  {item.instructions.length > 1200 ? "\n…" : ""}
                                </pre>
                              </motion.div>
                            )}
                          </AnimatePresence>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </div>

      <ConfirmDialog
        open={confirming !== null}
        onOpenChange={(open) => {
          if (!open) setConfirming(null);
        }}
        title={`Remove ${confirming?.item.name ?? "this skill"}?`}
        message={
          confirming?.kind === "custom"
            ? "The AI will no longer know how to use this skill, and its instructions will be permanently removed."
            : "The AI will disable this skill. You can re-enable it at any time."
        }
        confirmLabel="Remove"
        destructive
        onConfirm={() => {
          if (confirming) confirmRemove(confirming);
          setConfirming(null);
        }}
      />

      <SkillFilesModal
        open={inspectingFilesSkill !== null}
        onOpenChange={(open) => {
          if (!open) setInspectingFilesSkill(null);
        }}
        skill={inspectingFilesSkill}
      />
    </div>
  );
}
