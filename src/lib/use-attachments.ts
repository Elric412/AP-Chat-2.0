import { useState, useCallback, useRef } from "react";
import type { AttachmentUpload } from "./attachments";

export type AttachmentLifecycleStatus = AttachmentUpload["status"];

export const VALID_ATTACHMENT_TRANSITIONS: Record<
  AttachmentLifecycleStatus,
  readonly AttachmentLifecycleStatus[]
> = {
  uploading: ["ready", "error"],
  ready: ["uploading", "error"],
  error: ["uploading", "ready"],
};

export function canTransitionAttachment(
  from: AttachmentLifecycleStatus,
  to: AttachmentLifecycleStatus,
): boolean {
  if (from === to) return true;
  return VALID_ATTACHMENT_TRANSITIONS[from]?.includes(to) ?? false;
}

export function useAttachments(_options?: { direct?: boolean }) {
  const [drafts, setDrafts] = useState<AttachmentUpload[]>([]);
  const draftsRef = useRef<AttachmentUpload[]>([]);
  draftsRef.current = drafts;

  const pendingReadsRef = useRef<Map<string, Promise<AttachmentUpload | null>>>(new Map());

  const addFiles = useCallback((files: FileList | File[]) => {
    const fileArray = Array.from(files);
    const newDrafts: AttachmentUpload[] = fileArray.map((file) => {
      const id = Math.random().toString(36).substring(2, 9);
      const isImage = file.type.startsWith("image/");
      const draft: AttachmentUpload = {
        id,
        name: file.name,
        type: file.type || "application/octet-stream",
        size: file.size,
        status: "uploading",
        file,
      };

      /*
       * Every file is read to a data URL, not just images. The data URL is the
       * only form of the payload that survives the run request's JSON body, so a
       * document that skipped this step reached the model as an empty file.
       */
      const readPromise = new Promise<AttachmentUpload | null>((resolveRead) => {
        const reader = new FileReader();
        reader.onload = () => {
          const dataUrl = reader.result as string;
          let resolvedDraft: AttachmentUpload | null = null;
          setDrafts((current) =>
            current.map((d) => {
              if (d.id !== id) return d;
              const nextStatus: AttachmentLifecycleStatus = canTransitionAttachment(d.status, "ready")
                ? "ready"
                : d.status;
              resolvedDraft = {
                ...d,
                status: nextStatus,
                dataUrl,
                ...(isImage ? { previewUrl: dataUrl } : {}),
              };
              return resolvedDraft;
            }),
          );
          pendingReadsRef.current.delete(id);
          resolveRead(resolvedDraft);
        };
        reader.onerror = () => {
          setDrafts((current) =>
            current.map((d) => {
              if (d.id !== id) return d;
              const nextStatus: AttachmentLifecycleStatus = canTransitionAttachment(d.status, "error")
                ? "error"
                : d.status;
              return { ...d, status: nextStatus, error: `Failed to read ${file.name}` };
            }),
          );
          pendingReadsRef.current.delete(id);
          resolveRead(null);
        };
        reader.readAsDataURL(file);
      });
      pendingReadsRef.current.set(id, readPromise);

      return draft;
    });

    setDrafts((prev) => {
      const next = [...prev, ...newDrafts];
      draftsRef.current = next;
      return next;
    });
  }, []);

  const remove = useCallback((id: string) => {
    pendingReadsRef.current.delete(id);
    setDrafts((prev) => {
      const next = prev.filter((d) => d.id !== id);
      draftsRef.current = next;
      return next;
    });
  }, []);

  const clear = useCallback(() => {
    pendingReadsRef.current.clear();
    draftsRef.current = [];
    setDrafts([]);
  }, []);

  const resolve = useCallback(async (): Promise<AttachmentUpload[]> => {
    const pending = Array.from(pendingReadsRef.current.entries());
    if (pending.length === 0) {
      return draftsRef.current;
    }
    const completed = await Promise.all(pending.map(([, p]) => p));
    const completedById = new Map<string, AttachmentUpload>();
    for (const item of completed) {
      if (item) completedById.set(item.id, item);
    }
    return draftsRef.current.map((d) => completedById.get(d.id) ?? d);
  }, []);

  return {
    drafts,
    addFiles,
    remove,
    clear,
    resolve,
  };
}
