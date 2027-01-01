"use client";

import { useRef } from "react";
import { IconFileFilled, IconPlus } from "@tabler/icons-react";

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { MicIcon } from "../icons/mic-icon";

const ITEM = "gap-2 px-2 py-1.5 cursor-pointer";

export function AttachMenu({
  onFiles,
  onVoice,
}: {
  onFiles: (files: FileList) => void;
  onVoice?: () => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label="Attach files or voice input"
          className="group flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full bg-foreground/[0.06] [@media(hover:hover)_and_(pointer:fine)]:hover:bg-foreground/10 text-foreground/80 [@media(hover:hover)_and_(pointer:fine)]:hover:text-foreground [@media(pointer:coarse)]:size-9 transition-[background-color,color,transform] duration-[140ms] [transition-timing-function:cubic-bezier(0.23,1,0.32,1)] active:scale-[0.96] active:duration-[80ms] motion-reduce:transform-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring-color)]"
        >
          <IconPlus
            size={16}
            stroke={2.2}
            className="transition-transform duration-[180ms] [transition-timing-function:cubic-bezier(0.23,1,0.32,1)] group-data-[state=open]:rotate-45 motion-reduce:transition-none"
          />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        side="top"
        align="start"
        sideOffset={10}
        className="min-w-48 p-1.5 rounded-2xl border border-border bg-popover shadow-xl text-foreground"
      >
        {onVoice && (
          <DropdownMenuItem className={ITEM} onClick={onVoice}>
            <MicIcon size={16} className="text-muted-foreground" aria-hidden="true" />
            Voice input
          </DropdownMenuItem>
        )}
        <DropdownMenuItem
          className={ITEM}
          onClick={() => inputRef.current?.click()}
        >
          <IconFileFilled size={15} className="text-muted-foreground" />
          Attach files
        </DropdownMenuItem>
      </DropdownMenuContent>
      <input
        ref={inputRef}
        type="file"
        multiple
        hidden
        onChange={(event) => {
          if (event.target.files?.length) onFiles(event.target.files);
          event.target.value = "";
        }}
      />
    </DropdownMenu>
  );
}
