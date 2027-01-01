export type ArtifactType =
  | 'code'
  | 'markdown'
  | 'svg'
  | 'html'
  | 'table'
  | 'mermaid'
  | 'latex'
  | 'react'
  | 'image'
  | 'pdf'
  | 'archive';

export interface ArtifactVersion {
  id: string;
  content: string;
  createdAt: number;
  messageNodeId: string;
}

export interface Artifact {
  id: string;
  conversationId: string;
  messageNodeId: string;
  type: ArtifactType;
  title: string;
  language?: string;
  versions: ArtifactVersion[];
  activeVersionIndex: number;
  createdAt: number;
  updatedAt: number;
  /**
   * Source of this artifact. 'message' = detected in assistant text;
   * 'sandbox' = promoted from a sandbox VFS file (so the user can see,
   * preview, and download what the model actually built).
   */
  source?: 'message' | 'sandbox';
  /** For sandbox-sourced artifacts: the VFS path (used to dedupe → versions). */
  sandboxPath?: string;
  /** Download/preview filename (basename only — never an absolute host path). */
  fileName?: string;
  /** MIME type used for preview routing and the downloaded blob. */
  mimeType?: string;
  /** Byte size of the produced file. */
  size?: number;
  /** How `versions[].content` is encoded. Binaries are base64. */
  encoding?: 'utf8' | 'base64';
  /**
   * The durable server artifact this client artifact mirrors. Message
   * `artifactRefs` may hold either a local id or one of these, so a ref that
   * arrived from the server still resolves to this card.
   */
  externalId?: string;
  /** The task failed after this file was written; the card must say so. */
  incomplete?: boolean;
}
