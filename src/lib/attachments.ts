import type { ComposerModel } from "./models";

export type FileLike = {
  name: string;
  size: number;
  type: string;
};

export type AttachmentUpload = {
  id: string;
  name: string;
  type: string;
  size: number;
  status: "uploading" | "ready" | "error";
  error?: string;
  url?: string;
  dataUrl?: string;
  previewUrl?: string;
  file?: File;
};

export function getAttachmentType(file: FileLike): string {
  return file.type || "application/octet-stream";
}

export function directAttachmentRejection(type: string, _name: string): string | null {
  if (type.startsWith("image/") || type.startsWith("text/") || type === "application/pdf") {
    return null;
  }
  return "Unsupported file type";
}

export function attachmentRejectionReason(
  file: FileLike,
  model?: ComposerModel,
  _isFree?: boolean
): string | null {
  const maxBytes = 20 * 1024 * 1024; // 20 MB
  if (file.size > maxBytes) {
    return "File exceeds 20MB limit";
  }
  if (file.type.startsWith("image/") && model && !model.vision && model.key !== "Auto") {
    return `${model.name} does not support image inputs`;
  }
  return null;
}
