"use client";

import { useState, useEffect, useMemo } from "react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import {
  IconFileCode,
  IconFileText,
  IconTerminal2,
  IconCopy,
  IconCheck,
  IconDownload,
  IconSearch,
  IconPhoto,
} from "@tabler/icons-react";
import type {
  SkillFileEntry,
  SkillFileKind,
  SkillProvenance,
  SkillResourceEntry,
} from "@/types/skills";
import type { SkillResourceSummary } from "@/builtins/resources";
import { apiClient } from "@/lib/api-client";
import { showToast } from "@/lib/toasts";

export interface InspectableSkill {
  id: string;
  name: string;
  files?: SkillFileEntry[];
  resources?: SkillResourceEntry[];
  resourceSummary?: SkillResourceSummary;
  ownerPluginId?: string;
  provenance?: SkillProvenance;
}

interface SkillFilesModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  skill: InspectableSkill | null;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const KIND_LABELS: Record<SkillFileKind, string> = {
  reference: "Reference",
  script: "Script",
  template: "Template",
  image: "Image",
  document: "Document",
  asset: "Asset",
  other: "File",
};

function getFileIcon(entry: SkillFileEntry) {
  if (entry.kind === "image") {
    return <IconPhoto size={15} className="text-muted-foreground shrink-0" />;
  }
  if (entry.isExecutable || entry.kind === "script" || /\.(sh|bash|py|m?js|ts)$/i.test(entry.path)) {
    return <IconTerminal2 size={15} className="text-amber-500 shrink-0" />;
  }
  if (/\.(json|ya?ml|toml|sql|xml|html|css)$/i.test(entry.path)) {
    return <IconFileCode size={15} className="text-blue-500 shrink-0" />;
  }
  return <IconFileText size={15} className="text-muted-foreground shrink-0" />;
}

export function SkillFilesModal({
  open,
  onOpenChange,
  skill,
}: SkillFilesModalProps) {
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [fileContent, setFileContent] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [copied, setCopied] = useState(false);
  const [query, setQuery] = useState("");

  const files = useMemo(() => skill?.files ?? [], [skill]);
  const totalBytes = useMemo(
    () => skill?.resourceSummary?.totalBytes ?? files.reduce((sum, f) => sum + f.bytes, 0),
    [files, skill?.resourceSummary?.totalBytes],
  );
  const scriptCount = useMemo(
    () =>
      skill?.resourceSummary?.executableCount ??
      files.filter((f) => f.isExecutable || f.kind === "script").length,
    [files, skill?.resourceSummary?.executableCount],
  );
  const pluginLabel = skill?.provenance?.packageName || skill?.ownerPluginId;

  const filteredFiles = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return files;
    return files.filter(
      (f) => f.path.toLowerCase().includes(q) || (f.kind && f.kind.toLowerCase().includes(q)),
    );
  }, [files, query]);

  const selectedEntry = useMemo(
    () => files.find((f) => f.path === selectedFile) ?? null,
    [files, selectedFile],
  );

  // Reset or pre-select first file when modal opens
  useEffect(() => {
    const list = skill?.files || [];
    if (open && list.length > 0) {
      setSelectedFile(list[0].path);
      setQuery("");
    } else {
      setSelectedFile(null);
      setFileContent(null);
      setQuery("");
    }
  }, [open, skill]);

  // Load content when selected file changes
  useEffect(() => {
    if (!open || !skill || !selectedFile) {
      setFileContent(null);
      return;
    }

    const embedded = skill.resources?.find((r) => r.path === selectedFile);
    if (embedded) {
      setFileContent(embedded.content);
      setLoading(false);
      return;
    }

    const entry = skill.files?.find((f) => f.path === selectedFile);
    if (entry && !entry.isText) {
      setFileContent(null);
      setLoading(false);
      return;
    }

    setLoading(true);
    let cancelled = false;
    fetch(`/api/skills/${encodeURIComponent(skill.id)}/file?path=${encodeURIComponent(selectedFile)}`, {
      headers: apiClient.getAuthHeaders(),
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (cancelled) return;
        if (data && typeof data.content === "string") {
          setFileContent(data.content);
        } else {
          setFileContent("(Unable to read file content)");
        }
      })
      .catch(() => {
        if (!cancelled) setFileContent("(Network error loading file content)");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [open, skill, selectedFile]);

  const handleCopy = async () => {
    if (!fileContent) return;
    try {
      await navigator.clipboard.writeText(fileContent);
      setCopied(true);
      showToast("Copied to clipboard.");
      setTimeout(() => setCopied(false), 2000);
    } catch {
      showToast("Failed to copy.");
    }
  };

  const handleDownload = () => {
    if (fileContent === null || !selectedFile) return;
    const filename = selectedFile.split("/").pop() || "resource.txt";
    const blob = new Blob([fileContent], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-3xl sm:max-w-4xl h-[80vh] flex flex-col p-6 gap-4">
        <DialogHeader className="pb-2 border-b border-border/60">
          <DialogTitle className="text-base font-semibold">
            {skill?.name}
          </DialogTitle>
          <p className="text-xs text-muted-foreground mt-0.5 tabular-nums flex flex-wrap items-center gap-1.5">
            <span>
              {files.length} supporting file{files.length === 1 ? "" : "s"}
            </span>
            <span aria-hidden="true">·</span>
            <span>{formatBytes(totalBytes)}</span>
            {scriptCount > 0 && (
              <>
                <span aria-hidden="true">·</span>
                <span>
                  {scriptCount} script{scriptCount === 1 ? "" : "s"}
                </span>
              </>
            )}
            {pluginLabel && (
              <>
                <span aria-hidden="true">·</span>
                <span>Plugin: {pluginLabel}</span>
              </>
            )}
          </p>
        </DialogHeader>

        <div className="flex-1 flex flex-col sm:flex-row gap-4 min-h-0 overflow-hidden">
          {/* File sidebar list */}
          <div className="sm:w-64 shrink-0 flex flex-col border border-border/60 rounded-lg overflow-hidden bg-muted/20 max-h-48 sm:max-h-none">
            <div className="px-2.5 py-2 border-b border-border/40 flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-muted-foreground">
                Supporting files
              </span>
              <span className="text-[11px] font-mono tabular-nums text-muted-foreground">
                {filteredFiles.length}/{files.length}
              </span>
            </div>
            {files.length > 4 && (
              <div className="p-1.5 border-b border-border/40 relative">
                <IconSearch
                  size={13}
                  className="text-muted-foreground absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
                />
                <input
                  type="text"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Filter files…"
                  aria-label="Filter supporting files"
                  className="w-full h-7 pl-7 pr-2 text-xs bg-background border border-border/60 rounded-md outline-none focus:border-border"
                />
              </div>
            )}
            <div className="flex-1 overflow-y-auto divide-y divide-border/20 p-1">
              {filteredFiles.length === 0 ? (
                <div className="px-2.5 py-4 text-xs text-muted-foreground text-center">
                  No matching files
                </div>
              ) : (
                filteredFiles.map((f) => {
                  const isSelected = selectedFile === f.path;
                  return (
                    <button
                      key={f.path}
                      type="button"
                      onClick={() => setSelectedFile(f.path)}
                      className={`w-full flex items-center justify-between gap-2 px-2.5 py-2 rounded-md text-left transition-colors ${
                        isSelected
                          ? "bg-primary/15 text-primary font-medium"
                          : "hover:bg-muted/50 text-foreground"
                      }`}
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        {getFileIcon(f)}
                        <span className="truncate text-xs font-mono">{f.path}</span>
                      </div>
                      <span className="text-[10px] text-muted-foreground shrink-0 font-mono tabular-nums">
                        {formatBytes(f.bytes)}
                      </span>
                    </button>
                  );
                })
              )}
            </div>
          </div>

          {/* File Content Preview */}
          <div className="flex-1 flex flex-col border border-border/60 rounded-lg overflow-hidden bg-background min-h-0">
            <div className="flex items-center justify-between gap-2 px-3 py-2 border-b border-border/40 bg-muted/30">
              <div className="min-w-0 flex items-center gap-2">
                <span className="text-xs font-mono text-foreground truncate">
                  {selectedFile || "Select a file"}
                </span>
                {selectedEntry && (
                  <span className="text-[11px] text-muted-foreground shrink-0 hidden sm:inline">
                    {KIND_LABELS[selectedEntry.kind ?? "other"]}
                    {selectedEntry.isExecutable ? " · Executable" : ""}
                    {!selectedEntry.isText ? " · Binary" : ""}
                  </span>
                )}
              </div>
              {fileContent !== null && (
                <div className="flex items-center gap-1 shrink-0">
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-7 px-2 text-xs gap-1 text-muted-foreground hover:text-foreground"
                    onClick={handleCopy}
                  >
                    {copied ? <IconCheck size={14} className="text-emerald-500" /> : <IconCopy size={14} />}
                    <span>{copied ? "Copied" : "Copy"}</span>
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-7 px-2 text-xs gap-1 text-muted-foreground hover:text-foreground"
                    onClick={handleDownload}
                  >
                    <IconDownload size={14} />
                    <span>Download</span>
                  </Button>
                </div>
              )}
            </div>

            <div className="flex-1 p-3 overflow-auto bg-muted/10 font-mono text-xs leading-relaxed">
              {loading ? (
                <div className="h-full flex items-center justify-center gap-2 text-muted-foreground">
                  <Spinner size={16} />
                  <span>Loading file content…</span>
                </div>
              ) : selectedEntry && !selectedEntry.isText ? (
                <div className="h-full flex flex-col items-center justify-center gap-1 text-muted-foreground text-center px-4">
                  <span>Binary companion file ({formatBytes(selectedEntry.bytes)})</span>
                  <span className="text-[11px]">
                    Inline text preview is unavailable for binary assets.
                  </span>
                </div>
              ) : fileContent !== null ? (
                <pre className="whitespace-pre-wrap break-words">{fileContent}</pre>
              ) : (
                <div className="h-full flex items-center justify-center text-muted-foreground">
                  Select a supporting file to inspect its content
                </div>
              )}
            </div>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
