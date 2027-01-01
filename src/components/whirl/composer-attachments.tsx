import React from "react";
import { IconFile, IconX, IconAlertCircle } from "@tabler/icons-react";
import type { AttachmentUpload, FileLike } from "@/lib/attachments";

function formatBytes(size: number | undefined): string | null {
  if (!size || !Number.isFinite(size) || size <= 0) return null;
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${Math.round(size / 1024)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

export function ComposerAttachments({
  drafts,
  rejectionFor,
  onRemove,
}: {
  drafts: AttachmentUpload[];
  rejectionFor?: (file: FileLike) => string | null;
  onRemove: (id: string) => void;
}) {
  if (drafts.length === 0) return null;

  return (
    <div className="flex flex-wrap gap-2 px-1 pt-0.5 pb-2.5">
      {drafts.map((draft) => {
        const rejection = rejectionFor?.(draft);
        const isError = draft.status === "error" || Boolean(rejection);
        const sizeLabel = formatBytes(draft.size);

        return (
          <div
            key={draft.id}
            className={`group flex items-center gap-1.5 rounded-lg border px-2 py-1 text-xs transition-colors ${
              isError
                ? "border-destructive/40 bg-destructive/10 text-destructive"
                : "border-border bg-card text-foreground"
            }`}
          >
            {isError ? (
              <IconAlertCircle size={14} className="shrink-0 text-destructive" />
            ) : draft.type.startsWith("image/") && draft.dataUrl ? (
              <img
                src={draft.dataUrl}
                alt=""
                className="size-5 shrink-0 rounded-xs object-cover outline outline-1 -outline-offset-1 outline-foreground/10"
              />
            ) : (
              <IconFile size={14} className="shrink-0 text-muted-foreground" />
            )}
            <span className="max-w-36 truncate">{draft.name}</span>
            {sizeLabel && (
              <span className="shrink-0 tabular-nums text-[10px] text-muted-foreground">
                {sizeLabel}
              </span>
            )}
            <button
              type="button"
              aria-label="Remove attachment"
              onClick={() => onRemove(draft.id)}
              className="relative flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-muted hover:text-foreground after:absolute after:-inset-2 after:content-[''] sm:after:hidden"
            >
              <IconX size={12} />
            </button>
          </div>
        );
      })}
    </div>
  );
}
