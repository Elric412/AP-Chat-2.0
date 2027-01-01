"use client";

import { useState } from "react";
import { Spinner } from "@/components/ui/spinner";
import type { CustomSkill } from "@/lib/custom-skills";
import { errorText } from "@/lib/integrations-data";
import { showToast } from "@/lib/toasts";
import styles from "./SkillsCard.module.css";

const MAX_NAME_LENGTH = 60;
const MAX_DESCRIPTION_LENGTH = 240;
const MAX_INSTRUCTIONS_LENGTH = 100_000;

export function CustomSkillForm({
  skill,
  onSave,
  onCancel,
}: {
  skill?: CustomSkill;
  onSave: (args: {
    name: string;
    description?: string;
    instructions: string;
  }) => Promise<void>;
  onCancel: () => void;
}) {
  const [name, setName] = useState(skill?.name ?? "");
  const [description, setDescription] = useState(skill?.description ?? "");
  const [instructions, setInstructions] = useState(skill?.instructions ?? "");
  const [saving, setSaving] = useState(false);

  const trimmedName = name.trim();
  const trimmedInstructions = instructions.trim();
  const canSubmit = trimmedName.length > 0 && trimmedInstructions.length > 0;

  const handleSave = async () => {
    if (!canSubmit || saving) return;
    setSaving(true);
    try {
      await onSave({
        name: trimmedName,
        description: description.trim() || undefined,
        instructions: trimmedInstructions,
      });
      onCancel();
    } catch (error) {
      showToast(errorText(error, "Couldn't save that skill. Try again."));
      setSaving(false);
    }
  };

  return (
    <div className={styles.skillForm}>
      <label className={styles.formField}>
        <div className={styles.formLabelRow}>
          <span className={styles.formLabel}>Name</span>
          <span className={styles.formCounter}>
            {name.length}/{MAX_NAME_LENGTH}
          </span>
        </div>
        <input
          type="text"
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder="Weekly report format"
          maxLength={MAX_NAME_LENGTH}
          className={styles.formInput}
        />
      </label>

      <label className={styles.formField}>
        <div className={styles.formLabelRow}>
          <span className={styles.formLabel}>Description</span>
          <span className={styles.formCounter}>
            {description.length}/{MAX_DESCRIPTION_LENGTH}
          </span>
        </div>
        <input
          type="text"
          value={description}
          onChange={(event) => setDescription(event.target.value)}
          placeholder="Optional — when should the assistant reach for this skill?"
          maxLength={MAX_DESCRIPTION_LENGTH}
          className={styles.formInput}
        />
        <p className={styles.formHint}>
          Shown in the lightweight catalog on each turn; full instructions load when relevant.
        </p>
      </label>

      <label className={styles.formField}>
        <div className={styles.formLabelRow}>
          <span className={styles.formLabel}>Instructions</span>
          <span className={styles.formCounter}>
            {instructions.length.toLocaleString("en-US")} chars
          </span>
        </div>
        <textarea
          value={instructions}
          onChange={(event) =>
            setInstructions(
              event.target.value.slice(0, MAX_INSTRUCTIONS_LENGTH),
            )
          }
          rows={6}
          maxLength={MAX_INSTRUCTIONS_LENGTH}
          placeholder="e.g. When asked for a weekly report, structure it as wins, blockers, and next week under 300 words."
          className={styles.formTextarea}
        />
      </label>

      {skill?.files && skill.files.length > 0 && (
        <div className={styles.companionList}>
          <div className={styles.formLabelRow}>
            <span className={styles.formLabel}>
              Companion files ({skill.files.length})
            </span>
            <span className={styles.formHint}>Loaded alongside SKILL.md</span>
          </div>
          <div className={styles.companionFilesWrap}>
            {skill.files.map((f) => (
              <span key={f.path} className={styles.companionFileItem}>
                {f.path} ({f.bytes < 1024 ? `${f.bytes}B` : `${(f.bytes / 1024).toFixed(1)}KB`})
              </span>
            ))}
          </div>
        </div>
      )}

      <div className={styles.formFooter}>
        <button
          type="button"
          className={styles.btnSecondary}
          disabled={saving}
          onClick={onCancel}
        >
          Cancel
        </button>
        <button
          type="button"
          className={styles.btnPrimary}
          disabled={!canSubmit || saving}
          onClick={() => void handleSave()}
        >
          {saving ? <Spinner /> : skill ? "Save changes" : "Add skill"}
        </button>
      </div>
    </div>
  );
}
